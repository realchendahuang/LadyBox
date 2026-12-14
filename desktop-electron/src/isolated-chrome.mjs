import { execFile, spawn } from "node:child_process";
import { constants, accessSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { basename, join } from "node:path";
import {
  buildChromiumAntiLeakArgs,
  checkedBrowserURL,
  evaluateIsolatedRequest,
  expandAcceptLanguages,
  ISOLATED_PROXY_BYPASS_RULES,
  isLoopbackOrLocalHost,
  isValidLoopbackPort,
  validateAccountId,
} from "./policy.mjs";

/**
 * Supported external browsers capable of strict per-process profile + proxy isolation
 * on macOS.
 *
 * Intentionally excluded:
 * - Safari.app: macOS Safari does not support per-process proxy or profile isolation
 *   without mutating system-wide network preferences (violates Fail-Closed isolation).
 * - Arc.app: macOS Arc ignores or merges `--user-data-dir` / `--proxy-server` into
 *   the running personal instance on several versions, risking real-IP/cookie leaks.
 */
const MACOS_BROWSER_SPECS = Object.freeze([
  { id: "chrome", name: "Google Chrome", engine: "chromium", app: "Google Chrome.app", bin: "Google Chrome" },
  { id: "chrome-beta", name: "Google Chrome Beta", engine: "chromium", app: "Google Chrome Beta.app", bin: "Google Chrome Beta" },
  { id: "chrome-canary", name: "Google Chrome Canary", engine: "chromium", app: "Google Chrome Canary.app", bin: "Google Chrome Canary" },
  { id: "brave", name: "Brave Browser", engine: "chromium", app: "Brave Browser.app", bin: "Brave Browser" },
  { id: "brave-beta", name: "Brave Browser Beta", engine: "chromium", app: "Brave Browser Beta.app", bin: "Brave Browser Beta" },
  { id: "edge", name: "Microsoft Edge", engine: "chromium", app: "Microsoft Edge.app", bin: "Microsoft Edge" },
  { id: "vivaldi", name: "Vivaldi", engine: "chromium", app: "Vivaldi.app", bin: "Vivaldi" },
  { id: "opera", name: "Opera", engine: "chromium", app: "Opera.app", bin: "Opera" },
  { id: "chromium", name: "Chromium", engine: "chromium", app: "Chromium.app", bin: "Chromium" },
  { id: "firefox", name: "Firefox", engine: "firefox", app: "Firefox.app", bin: "firefox" },
  {
    id: "firefox-dev",
    name: "Firefox Developer Edition",
    engine: "firefox",
    app: "Firefox Developer Edition.app",
    bin: "firefox",
  },
  { id: "firefox-nightly", name: "Firefox Nightly", engine: "firefox", app: "Firefox Nightly.app", bin: "firefox" },
  { id: "librewolf", name: "LibreWolf", engine: "firefox", app: "LibreWolf.app", bin: "librewolf" },
  { id: "zen", name: "Zen Browser", engine: "firefox", app: "Zen Browser.app", bin: "zen" },
  { id: "zen-short", name: "Zen Browser", engine: "firefox", app: "Zen.app", bin: "zen" },
]);

const CUSTOM_BROWSER_ENV = "LADYBOX_ISOLATED_BROWSER";
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const STRIPPED_PROXY_ENV_VARS = Object.freeze([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
]);

/**
 * Strictly validates an HTTP CONNECT authority (`host:port` or `[ipv6]:port`).
 * Rejects control characters, whitespace, userinfo (`@`), and path/query/fragment injection.
 */
export function parseConnectAuthority(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 512) return null;
  if (/[\x00-\x20\x7f@/?#\\]/.test(raw)) return null;
  let host = "";
  let portStr = "";
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]");
    if (closeIdx <= 1 || raw[closeIdx + 1] !== ":") return null;
    host = raw.slice(0, closeIdx + 1);
    portStr = raw.slice(closeIdx + 2);
  } else {
    const colonIdx = raw.indexOf(":");
    if (colonIdx <= 0 || colonIdx !== raw.lastIndexOf(":")) return null;
    host = raw.slice(0, colonIdx);
    portStr = raw.slice(colonIdx + 1);
    if (!/^[A-Za-z0-9.-]+$/.test(host) || host.startsWith(".") || host.includes("..")) {
      return null;
    }
  }
  if (!/^[1-9][0-9]{0,4}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let parsed;
  try {
    parsed = new URL(`https://${host}:${port}/`);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return null;
  }
  return {
    authority: `${host}:${port}`,
    host: parsed.hostname,
    port,
    targetUrl: `https://${host}:${port}/`,
  };
}

function isExecutableFile(filePath, existsFn = existsSync) {
  if (typeof filePath !== "string" || !filePath) return false;
  if (existsFn !== existsSync) {
    return Boolean(existsFn(filePath));
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function inferBrowserEngine(pathOrName) {
  const lower = String(pathOrName || "").toLowerCase();
  if (
    lower.includes("firefox") ||
    lower.includes("librewolf") ||
    lower.includes("waterfox") ||
    lower.includes("floorp") ||
    /(?:^|[/\s_-])zen(?:\.app|$|[/\s_-])/.test(lower)
  ) {
    return "firefox";
  }
  return "chromium";
}

function resolveAppBundleExecutable(rawPath, existsFn = existsSync) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return null;
  if (trimmed.endsWith(".app") || trimmed.endsWith(".app/")) {
    const appDir = trimmed.replace(/\/+$/, "");
    const plistPath = join(appDir, "Contents", "Info.plist");
    try {
      if (existsFn(plistPath)) {
        const plistText = readFileSync(plistPath, "utf8");
        const match = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/i.exec(plistText);
        if (match?.[1]) {
          const candidate = join(appDir, "Contents", "MacOS", match[1].trim());
          if (isExecutableFile(candidate, existsFn)) {
            const name = basename(appDir, ".app");
            return {
              id: "custom",
              name,
              engine: inferBrowserEngine(`${appDir} ${match[1]}`),
              path: candidate,
            };
          }
        }
      }
    } catch {}
    const fallbackName = basename(appDir, ".app");
    const fallbackBin = join(appDir, "Contents", "MacOS", fallbackName);
    if (isExecutableFile(fallbackBin, existsFn)) {
      return {
        id: "custom",
        name: fallbackName,
        engine: inferBrowserEngine(appDir),
        path: fallbackBin,
      };
    }
    return null;
  }
  if (!isExecutableFile(trimmed, existsFn)) return null;
  const name = basename(trimmed);
  return {
    id: "custom",
    name,
    engine: inferBrowserEngine(trimmed),
    path: trimmed,
  };
}

function buildDefaultBrowserCandidates(homeDir = os.homedir()) {
  const roots = ["/Applications", join(homeDir, "Applications")];
  const out = [];
  for (const spec of MACOS_BROWSER_SPECS) {
    for (const root of roots) {
      out.push({
        id: spec.id,
        name: spec.name,
        engine: spec.engine,
        path: join(root, spec.app, "Contents", "MacOS", spec.bin),
      });
    }
  }
  return out;
}

/**
 * Discovers all supported, isolatable external browsers installed on the host
 * (honoring optional `LADYBOX_ISOLATED_BROWSER` override first).
 */
export function discoverInstalledBrowsers({
  candidates = null,
  existsFn = existsSync,
  customBrowserPath = process.env[CUSTOM_BROWSER_ENV] || "",
  homeDir = os.homedir(),
} = {}) {
  const found = [];
  const seenPaths = new Set();

  if (typeof customBrowserPath === "string" && customBrowserPath.trim()) {
    const resolved = resolveAppBundleExecutable(customBrowserPath, existsFn);
    if (resolved && !seenPaths.has(resolved.path)) {
      seenPaths.add(resolved.path);
      found.push(resolved);
    }
  }

  const list = Array.isArray(candidates) ? candidates : buildDefaultBrowserCandidates(homeDir);
  for (const candidate of list) {
    const p = typeof candidate === "string" ? candidate : candidate?.path;
    if (typeof p !== "string" || !p || seenPaths.has(p)) continue;
    if (!isExecutableFile(p, existsFn)) continue;
    seenPaths.add(p);
    found.push({
      id: (typeof candidate === "object" && candidate?.id) || inferBrowserEngine(p),
      name: (typeof candidate === "object" && candidate?.name) || basename(p),
      engine: (typeof candidate === "object" && candidate?.engine) || inferBrowserEngine(p),
      path: p,
    });
  }
  return found;
}

/**
 * Returns the highest-priority installed isolatable browser `{ id, name, engine, path }`, or null.
 */
export function findInstalledChromeInfo(candidates = null, existsFn = existsSync, customBrowserPath = undefined) {
  const installed = discoverInstalledBrowsers({
    candidates,
    existsFn,
    customBrowserPath: customBrowserPath === undefined ? process.env[CUSTOM_BROWSER_ENV] || "" : customBrowserPath,
  });
  return installed[0] || null;
}

export function findInstalledChromeBinary(candidates = null, existsFn = existsSync) {
  return findInstalledChromeInfo(candidates, existsFn)?.path || null;
}

/**
 * Builds mandatory anti-leak command-line flags for an isolated Chromium-based
 * external browser instance bound to a per-account Fail-Closed local proxy bridge.
 */
export function buildIsolatedChromeArgs({ profileDir, bridgePort, language = "", url = "" }) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--proxy-server=http://127.0.0.1:${bridgePort}`,
    `--proxy-bypass-list=${ISOLATED_PROXY_BYPASS_RULES}`,
    ...buildChromiumAntiLeakArgs(),
    "--no-first-run",
    "--no-default-browser-check",
  ];
  const lang = typeof language === "string" ? language.trim() : "";
  if (lang) {
    args.push(`--lang=${lang}`);
  }
  if (url) {
    args.push(url);
  }
  return args;
}

/**
 * Generates strict Fail-Closed Firefox `user.js` preferences locking all HTTP/HTTPS,
 * DNS, WebRTC, and localhost OAuth callback traffic through the local proxy bridge.
 */
export function buildIsolatedFirefoxUserJs({ bridgePort, acceptLanguages = "en-US,en" }) {
  const safePort = Number(bridgePort) || 1;
  const safeLangs = expandAcceptLanguages(acceptLanguages || "en-US,en");
  const lines = [
    "// Managed by LadyBox — Fail-Closed per-account isolated Firefox profile",
    'user_pref("network.proxy.type", 1);',
    'user_pref("network.proxy.http", "127.0.0.1");',
    `user_pref("network.proxy.http_port", ${safePort});`,
    'user_pref("network.proxy.ssl", "127.0.0.1");',
    `user_pref("network.proxy.ssl_port", ${safePort});`,
    'user_pref("network.proxy.share_proxy_settings", true);',
    'user_pref("network.proxy.no_proxies_on", "");',
    'user_pref("network.proxy.allow_hijacking_localhost", true);',
    'user_pref("network.proxy.failover_direct", false);',
    'user_pref("network.proxy.socks_remote_dns", true);',
    'user_pref("network.trr.mode", 5);',
    'user_pref("network.http.http3.enable", false);',
    'user_pref("network.dns.disableIPv6", true);',
    'user_pref("network.dns.disablePrefetch", true);',
    'user_pref("network.prefetch-next", false);',
    'user_pref("network.predictor.enabled", false);',
    'user_pref("media.peerconnection.ice.proxy_only_if_behind_proxy", true);',
    'user_pref("media.peerconnection.ice.default_address_only", true);',
    'user_pref("media.peerconnection.ice.no_host", true);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("datareporting.healthreport.uploadEnabled", false);',
    'user_pref("toolkit.telemetry.enabled", false);',
    'user_pref("toolkit.telemetry.unified", false);',
    `user_pref("intl.accept_languages", ${JSON.stringify(safeLangs)});`,
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Builds command-line flags for an isolated Gecko/Firefox instance.
 * Combined with `MOZ_NO_REMOTE=1`, `--new-instance --profile` guarantees it
 * NEVER sends URLs into the user's personal Firefox.
 */
export function buildIsolatedFirefoxArgs({ profileDir, url = "" }) {
  const args = ["--new-instance", "--profile", profileDir];
  if (url) {
    args.push(url);
  }
  return args;
}

function waitForChildExit(child, timeoutMs = 1500) {
  if (!child || child.exitCode !== null || child.killed) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    child.once?.("exit", finish);
    child.once?.("error", finish);
  });
}

function focusMacOSProcessByPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform !== "darwin") return;
  try {
    execFile(
      "/usr/bin/osascript",
      [
        "-e",
        `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`,
      ],
      { timeout: 2500 },
      () => {},
    );
  } catch {}
}

/**
 * Per-account loopback-only HTTP/CONNECT proxy bridge that forwards traffic from
 * an isolated external browser process to Go's authenticated HostBrowserProxy,
 * injecting `Proxy-Authorization: Basic <accountId>:<proxy_token>` while preserving
 * strict Fail-Closed invariants.
 */
export class AccountProxyBridge {
  constructor({
    accountId,
    getPolicy,
    getHostControlPort,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  }) {
    this.accountId = validateAccountId(accountId);
    this.getPolicy = getPolicy;
    this.getHostControlPort = getHostControlPort;
    this.connectTimeoutMs = Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0
      ? Math.trunc(connectTimeoutMs)
      : DEFAULT_CONNECT_TIMEOUT_MS;
    this.idleTimeoutMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
      ? Math.trunc(idleTimeoutMs)
      : DEFAULT_IDLE_TIMEOUT_MS;
    this.server = null;
    this.port = 0;
    this._startPromise = null;
    this.activeSockets = new Set();
  }

  _trackSocket(sock) {
    if (!sock) return;
    this.activeSockets.add(sock);
    sock.once("close", () => {
      this.activeSockets.delete(sock);
    });
  }

  _resolveUpstream(targetUrl) {
    const policy = this.getPolicy?.() || {};
    if (
      !policy.proxy_enabled ||
      !policy.egress_open ||
      !isValidLoopbackPort(policy.proxy_port) ||
      !policy.proxy_token
    ) {
      return { ok: false, status: 503, reason: "fail_closed" };
    }
    // Never allow requests targeting loopback on this bridge's own listener port.
    try {
      const parsed = new URL(targetUrl);
      const targetPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
      if (this.port > 0 && isLoopbackOrLocalHost(parsed.hostname) && targetPort === this.port) {
        return { ok: false, status: 403, reason: "bridge_port_blocked" };
      }
    } catch {
      return { ok: false, status: 400, reason: "invalid_url" };
    }
    const hostControlPort = this.getHostControlPort?.() || 0;
    const verdict = evaluateIsolatedRequest(targetUrl, policy, hostControlPort);
    if (!verdict.allow) {
      return { ok: false, status: 403, reason: verdict.reason || "blocked" };
    }
    const auth = Buffer.from(`${this.accountId}:${policy.proxy_token}`, "utf8").toString("base64");
    return {
      ok: true,
      proxyPort: policy.proxy_port,
      proxyAuth: `Basic ${auth}`,
    };
  }

  async start() {
    if (this.server && this.port > 0) return this.port;
    if (this._startPromise) return this._startPromise;
    this._startPromise = (async () => {
      const server = http.createServer((req, res) => {
        this._handleHttpRequest(req, res);
      });
      server.keepAliveTimeout = Math.min(this.idleTimeoutMs, 60_000);
      server.headersTimeout = Math.min(this.idleTimeoutMs + 1000, 61_000);
      server.on("connect", (req, clientSocket, head) => {
        this._handleConnect(req, clientSocket, head);
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const addr = server.address();
      this.server = server;
      this.port = typeof addr === "object" && addr ? addr.port : 0;
      return this.port;
    })();
    try {
      return await this._startPromise;
    } finally {
      this._startPromise = null;
    }
  }

  _isLoopbackPeer(sock) {
    const addr = sock?.remoteAddress || "";
    return addr === "127.0.0.1" || addr === "::ffff:127.0.0.1" || addr === "::1";
  }

  _handleConnect(req, clientSocket, head) {
    this._trackSocket(clientSocket);
    clientSocket.on("error", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    if (!this._isLoopbackPeer(clientSocket)) {
      clientSocket.destroy();
      return;
    }
    const parsedAuthority = parseConnectAuthority(String(req.url || ""));
    if (!parsedAuthority) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    const { authority, targetUrl } = parsedAuthority;
    const upstreamInfo = this._resolveUpstream(targetUrl);
    if (!upstreamInfo.ok) {
      const text =
        upstreamInfo.status === 503
          ? "Service Unavailable"
          : upstreamInfo.status === 400
            ? "Bad Request"
            : "Forbidden";
      clientSocket.end(`HTTP/1.1 ${upstreamInfo.status} ${text}\r\nConnection: close\r\n\r\n`);
      return;
    }

    const upstream = net.connect({ host: "127.0.0.1", port: upstreamInfo.proxyPort });
    this._trackSocket(upstream);

    let headerBuf = Buffer.alloc(0);
    const earlyClientChunks = [];
    let earlyClientBytes = 0;
    let established = false;
    let cleaned = false;

    let connectTimer = null;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(connectTimer);
      earlyClientChunks.length = 0;
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    const onEarlyClientData = (chunk) => {
      if (established || cleaned) return;
      earlyClientBytes += chunk.length;
      if (earlyClientBytes > 65536) {
        cleanup();
        return;
      }
      earlyClientChunks.push(chunk);
    };
    const onEarlyClientEnd = () => {
      if (!established) cleanup();
    };

    connectTimer = setTimeout(() => {
      if (!upstream.destroyed) upstream.destroy();
      if (!established && !clientSocket.destroyed) {
        try {
          clientSocket.end("HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n", cleanup);
          return;
        } catch {}
      }
      cleanup();
    }, this.connectTimeoutMs);
    connectTimer.unref?.();

    upstream.setTimeout(this.idleTimeoutMs, cleanup);
    clientSocket.setTimeout(this.idleTimeoutMs, cleanup);

    upstream.on("error", () => {
      if (!upstream.destroyed) upstream.destroy();
      if (!established && !clientSocket.destroyed) {
        try {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n", cleanup);
          return;
        } catch {}
      }
      cleanup();
    });
    upstream.on("close", cleanup);
    clientSocket.on("error", cleanup);
    clientSocket.on("close", cleanup);
    clientSocket.on("data", onEarlyClientData);
    clientSocket.on("end", onEarlyClientEnd);

    upstream.once("connect", () => {
      if (cleaned) return;
      upstream.write(
        `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: ${upstreamInfo.proxyAuth}\r\nProxy-Connection: Keep-Alive\r\n\r\n`,
      );
    });

    const onUpstreamData = (chunk) => {
      if (established || cleaned) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf("\r\n\r\n");
      if (idx === -1) {
        if (headerBuf.length > 16384) {
          cleanup();
        }
        return;
      }
      clearTimeout(connectTimer);
      const headerPart = headerBuf.subarray(0, idx).toString("latin1");
      const rest = headerBuf.subarray(idx + 4);
      const statusLine = headerPart.split("\r\n")[0] || "";
      if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
        if (!upstream.destroyed) upstream.destroy();
        if (!clientSocket.destroyed) {
          try {
            clientSocket.end(`${headerPart}\r\n\r\n`, cleanup);
            return;
          } catch {}
        }
        cleanup();
        return;
      }
      established = true;
      upstream.off("data", onUpstreamData);
      clientSocket.off("data", onEarlyClientData);
      clientSocket.off("end", onEarlyClientEnd);
      if (clientSocket.destroyed || upstream.destroyed) {
        cleanup();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (rest.length > 0) {
        clientSocket.write(rest);
      }
      if (head && head.length > 0) {
        upstream.write(head);
      }
      for (const early of earlyClientChunks) {
        upstream.write(early);
      }
      earlyClientChunks.length = 0;
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    };

    upstream.on("data", onUpstreamData);
  }

  _handleHttpRequest(req, res) {
    this._trackSocket(req.socket);
    if (!this._isLoopbackPeer(req.socket)) {
      req.socket.destroy();
      return;
    }
    const rawUrl = String(req.url || "").trim();
    if (!/^https?:\/\//i.test(rawUrl) || /[\x00-\x1f\x7f]/.test(rawUrl)) {
      res.writeHead(400, { Connection: "close" });
      res.end("Bad Request");
      return;
    }
    const upstreamInfo = this._resolveUpstream(rawUrl);
    if (!upstreamInfo.ok) {
      res.writeHead(upstreamInfo.status, { Connection: "close" });
      res.end(upstreamInfo.reason);
      return;
    }

    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    headers["proxy-authorization"] = upstreamInfo.proxyAuth;

    let proxyResRef = null;
    let cleaned = false;
    let proxyReq = null;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (proxyReq && !proxyReq.destroyed) proxyReq.destroy();
      if (proxyResRef && !proxyResRef.destroyed) proxyResRef.destroy();
      if (!res.destroyed && !res.writableFinished) res.destroy();
      if (!req.destroyed) req.destroy();
    };

    proxyReq = http.request(
      {
        host: "127.0.0.1",
        port: upstreamInfo.proxyPort,
        agent: false,
        method: req.method,
        path: rawUrl,
        headers,
        timeout: this.connectTimeoutMs,
      },
      (proxyRes) => {
        if (cleaned) {
          proxyRes.destroy();
          return;
        }
        proxyResRef = proxyRes;
        proxyReq.setTimeout(this.idleTimeoutMs);
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.on("error", cleanup);
        proxyRes.pipe(res);
      },
    );

    proxyReq.on("socket", (sock) => {
      this._trackSocket(sock);
      sock.setTimeout(this.idleTimeoutMs, cleanup);
    });
    proxyReq.on("timeout", () => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(504, { Connection: "close" });
        res.end("Gateway Timeout");
      }
      cleanup();
    });
    proxyReq.on("error", () => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { Connection: "close" });
        res.end("Bad Gateway");
      }
      cleanup();
    });
    req.on("error", cleanup);
    req.on("aborted", cleanup);
    res.on("error", cleanup);
    res.on("close", () => {
      if (!res.writableFinished) {
        cleanup();
      }
    });
    req.pipe(proxyReq);
  }

  severAllConnections() {
    for (const sock of [...this.activeSockets]) {
      try {
        sock.destroy();
      } catch {}
    }
    this.activeSockets.clear();
  }

  async close() {
    this.severAllConnections();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    try {
      srv.close();
      srv.closeAllConnections?.();
    } catch {}
  }
}

/**
 * Manages per-account isolated external browsers (Chromium family + Firefox/Gecko family)
 * backed by Fail-Closed per-account proxy bridges (RFC 8252 compliant channel for
 * Google Sign-In / OAuth flows across diverse user environments).
 */
export class IsolatedChromeController {
  constructor({
    stateDir,
    getPolicy,
    getHostControlPort,
    findBrowser = null,
    findBinary = null,
    discoverBrowsers = null,
    spawnFn = spawn,
    focusPidFn = focusMacOSProcessByPid,
  }) {
    this.rootDir = join(stateDir, "isolated-chrome");
    this.getPolicy = getPolicy;
    this.getHostControlPort = getHostControlPort;
    this.spawnFn = spawnFn;
    this.focusPidFn = focusPidFn;
    this._discoverBrowsers = discoverBrowsers;
    this._findBrowser = findBrowser;
    this._findBinary = findBinary;
    this.accounts = new Map(); // accountId -> { bridge, children: Map<ChildProcess, { engine, pid }> }
  }

  _resolveBrowser(preferredId = "") {
    if (typeof this._findBrowser === "function") {
      return this._findBrowser(preferredId);
    }
    if (typeof this._findBinary === "function") {
      const p = this._findBinary();
      if (!p) return null;
      return {
        id: inferBrowserEngine(p),
        name: basename(p),
        engine: inferBrowserEngine(p),
        path: p,
      };
    }
    const list =
      typeof this._discoverBrowsers === "function"
        ? this._discoverBrowsers()
        : discoverInstalledBrowsers();
    if (!Array.isArray(list) || list.length === 0) return null;
    if (preferredId) {
      const matched = list.find((b) => b.id === preferredId || b.path === preferredId);
      if (matched) return matched;
    }
    return list[0];
  }

  _listInstalledBrowsers() {
    if (typeof this._discoverBrowsers === "function") {
      return this._discoverBrowsers();
    }
    if (typeof this._findBrowser === "function" || typeof this._findBinary === "function") {
      const b = this._resolveBrowser();
      return b ? [b] : [];
    }
    return discoverInstalledBrowsers();
  }

  getStatus(accountId = "") {
    const installed = this._listInstalledBrowsers();
    const browser = installed[0] || null;
    const safeAccount = validateAccountId(accountId || this.getPolicy?.()?.account_id || "default");
    const entry = this.accounts.get(safeAccount);
    const running = Boolean(entry && entry.children.size > 0);
    return {
      available: Boolean(browser),
      browserName: browser?.name || "",
      engine: browser?.engine || "",
      binaryPath: browser?.path || "",
      running,
      installedBrowsers: installed.map((b) => ({
        id: b.id,
        name: b.name,
        engine: b.engine,
        path: b.path,
      })),
    };
  }

  async open({ url = "", accountId = "", preferredBrowser = "" } = {}) {
    const browser = this._resolveBrowser(preferredBrowser);
    if (!browser?.path) {
      throw new Error(
        "未检测到支持独立隔离的外部浏览器（Chrome / Brave / Edge / Firefox / Vivaldi 等）。Safari 无法按进程隔离代理，请改用邮箱/密码登录，或安装上述任意浏览器后重试",
      );
    }

    const policy = this.getPolicy?.() || {};
    if (!policy.proxy_enabled || !policy.egress_open || !isValidLoopbackPort(policy.proxy_port)) {
      throw new Error("外网门禁未开启或代理未就绪，请先连接代理后再打开隔离外部浏览器");
    }

    const safeAccount = validateAccountId(accountId || policy.account_id || "default");
    let targetUrl = "https://accounts.google.com/";
    if (typeof url === "string" && url.trim() && url.trim() !== "about:blank") {
      const checked = checkedBrowserURL(url.trim());
      if (!/^https?:\/\//i.test(checked)) {
        throw new Error("仅支持在隔离外部浏览器中打开 HTTP(S) 网页");
      }
      targetUrl = checked;
    }

    let entry = this.accounts.get(safeAccount);
    if (!entry) {
      const bridge = new AccountProxyBridge({
        accountId: safeAccount,
        getPolicy: this.getPolicy,
        getHostControlPort: this.getHostControlPort,
      });
      await bridge.start();
      entry = { bridge, children: new Map() };
      this.accounts.set(safeAccount, entry);
    } else if (!entry.bridge.port) {
      await entry.bridge.start();
    }

    const engine = browser.engine === "firefox" ? "firefox" : "chromium";
    const profileDir = join(this.rootDir, safeAccount, engine);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    // Firefox enforces an exclusive profile lock (`parent.lock`) when `-no-remote` is used.
    // Never omit `-no-remote` (which could leak the URL into the user's personal Firefox);
    // instead, focus the already-running isolated Firefox window for this account cleanly.
    if (engine === "firefox") {
      for (const meta of entry.children.values()) {
        if (meta.engine === "firefox" && Number.isInteger(meta.pid) && meta.pid > 0) {
          this.focusPidFn?.(meta.pid);
          return {
            ok: true,
            account_id: safeAccount,
            browser_name: browser.name,
            engine,
            url: targetUrl,
            bridge_port: entry.bridge.port,
            reused_window: true,
          };
        }
      }
      const userJsPath = join(profileDir, "user.js");
      writeFileSync(
        userJsPath,
        buildIsolatedFirefoxUserJs({
          bridgePort: entry.bridge.port,
          acceptLanguages: policy.accept_languages || policy.language || "en-US,en",
        }),
        { mode: 0o600 },
      );
    }

    const args =
      engine === "firefox"
        ? buildIsolatedFirefoxArgs({ profileDir, url: targetUrl })
        : buildIsolatedChromeArgs({
            profileDir,
            bridgePort: entry.bridge.port,
            language: policy.language || "en-US",
            url: targetUrl,
          });

    const env = { ...process.env };
    for (const key of STRIPPED_PROXY_ENV_VARS) {
      delete env[key];
    }
    if (typeof policy.timezone === "string" && policy.timezone.trim()) {
      env.TZ = policy.timezone.trim();
    }
    if (engine === "firefox") {
      env.MOZ_NO_REMOTE = "1";
    }

    let child;
    try {
      child = this.spawnFn(browser.path, args, {
        env,
        stdio: "ignore",
        detached: false,
      });
    } catch (error) {
      if (entry.children.size === 0 && this.accounts.get(safeAccount) === entry) {
        void entry.bridge.close();
      }
      throw error;
    }
    entry.children.set(child, { engine, pid: Number(child?.pid) || 0 });
    const onChildEnded = () => {
      if (!entry.children.delete(child)) return;
      if (entry.children.size === 0 && this.accounts.get(safeAccount) === entry) {
        void entry.bridge.close();
      }
    };
    child.once("exit", onChildEnded);
    child.once("error", onChildEnded);

    return {
      ok: true,
      account_id: safeAccount,
      browser_name: browser.name,
      engine,
      url: targetUrl,
      bridge_port: entry.bridge.port,
      reused_window: false,
    };
  }

  onPolicyUpdated(prev, next) {
    const shouldSever =
      (prev?.egress_open && !next?.egress_open) ||
      (prev?.proxy_enabled && !next?.proxy_enabled) ||
      prev?.account_id !== next?.account_id ||
      prev?.proxy_port !== next?.proxy_port ||
      prev?.proxy_token !== next?.proxy_token;
    if (!shouldSever) return;
    for (const entry of this.accounts.values()) {
      entry.bridge.severAllConnections();
    }
  }

  async cleanupAccount(rawAccountId) {
    const safeAccount = validateAccountId(rawAccountId);
    const entry = this.accounts.get(safeAccount);
    this.accounts.delete(safeAccount);
    if (entry) {
      const exits = [];
      for (const child of [...entry.children.keys()]) {
        exits.push(waitForChildExit(child, 1500));
        try {
          child.kill("SIGTERM");
        } catch {}
      }
      entry.children.clear();
      await Promise.allSettled(exits);
      await entry.bridge.close();
    }
    try {
      const accountDir = join(this.rootDir, safeAccount);
      if (existsSync(accountDir)) {
        rmSync(accountDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
      }
    } catch {}
  }

  async closeAll() {
    const exits = [];
    for (const entry of [...this.accounts.values()]) {
      for (const child of [...entry.children.keys()]) {
        exits.push(waitForChildExit(child, 1500));
        try {
          child.kill("SIGTERM");
        } catch {}
      }
      entry.children.clear();
      await entry.bridge.close();
    }
    this.accounts.clear();
    await Promise.allSettled(exits);
  }
}
