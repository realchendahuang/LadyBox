import { randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import http from "node:http";
import { EXTENSION_UPLOAD_LIMIT } from "./extensions.mjs";
import { validateHostHeader } from "./policy.mjs";

const UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;
const LEGACY_VNC_NOOP_ROUTES = Object.freeze(
  new Set([
    "/visibility",
    "/resize",
    "/wheel",
    "/insert-text",
    "/paste-text",
    "/paste-image",
    "/copy-context",
    "/copy",
    "/cut",
    "/key",
  ]),
);

/**
 * Localhost-only Host Browser Control HTTP server.
 * Security invariants (#11):
 * - Bound strictly to 127.0.0.1:0 (ephemeral random port)
 * - Strict `Host: 127.0.0.1:<port>` verification (anti-DNS-rebinding)
 * - Rejects any request carrying an `Origin` header (403)
 * - Constant-time `Authorization: Bearer <64-hex-token>` verification (401)
 */
export class HostControlServer {
  constructor({ browserManager }) {
    this.browserManager = browserManager;
    this.token = randomBytes(32).toString("hex");
    this.port = 0;
    this.server = null;
  }

  get url() {
    return this.port > 0 ? `http://127.0.0.1:${this.port}` : "";
  }

  async start() {
    if (this.server) return { url: this.url, port: this.port, token: this.token };
    this.server = http.createServer((req, res) => {
      void this._handleRequest(req, res);
    });
    this.server.keepAliveTimeout = 65_000;
    this.server.headersTimeout = 66_000;
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    return { url: this.url, port: this.port, token: this.token };
  }

  async close() {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    try {
      srv.close();
      srv.closeAllConnections?.();
    } catch {}
  }

  _checkAuth(req, res) {
    if (!validateHostHeader(req.headers.host, this.port)) {
      res.writeHead(403);
      res.end("{}");
      return false;
    }
    if (req.headers.origin) {
      res.writeHead(403);
      res.end("{}");
      return false;
    }
    const auth = Buffer.from(String(req.headers.authorization || ""));
    const expected = Buffer.from(`Bearer ${this.token}`);
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.writeHead(401);
      res.end("{}");
      return false;
    }
    return true;
  }

  async _readJSONBody(req, maxBytes) {
    const chunks = [];
    let bodyBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bodyBytes += buf.length;
      if (bodyBytes > maxBytes) {
        throw new Error("Request too large");
      }
      chunks.push(buf);
    }
    const text = chunks.length ? Buffer.concat(chunks, bodyBytes).toString("utf8") : "";
    return text ? JSON.parse(text) : {};
  }

  async _handleRequest(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    if (!this._checkAuth(req, res)) return;

    const bm = this.browserManager;
    try {
      const route = new URL(req.url || "/", `http://127.0.0.1:${this.port}`);
      const pathname = route.pathname;

      if (req.method === "GET" && pathname === "/health") {
        res.end(JSON.stringify({ ready: true, mode: "host-native", engine: "chromium" }));
        return;
      }

      if (req.method === "GET" && pathname === "/tabs") {
        await bm.ensureInitialTab();
        res.end(JSON.stringify(bm.publicState()));
        return;
      }

      if (req.method === "GET" && pathname === "/events") {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();
        bm.subscribeEvents(res);
        return;
      }

      if (req.method === "GET" && pathname === "/download-file") {
        const source = bm.downloads.sourceFile(route.searchParams.get("id") || "");
        const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat = await handle.stat();
        if (!stat.isFile()) {
          await handle.close();
          throw new Error("下载文件不可用");
        }
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", String(stat.size));
        const stream = handle.createReadStream();
        res.on("close", () => stream.destroy());
        stream.on("error", () => res.destroy());
        stream.pipe(res);
        return;
      }

      if (req.method === "POST" && pathname === "/extensions-upload") {
        if (Number(req.headers["content-length"]) > EXTENSION_UPLOAD_LIMIT) {
          throw new Error("扩展 ZIP 不能超过 32 MB");
        }
        const out = await bm.uploadExtension(req);
        res.end(JSON.stringify(out));
        return;
      }

      if (req.method === "POST" && pathname === "/upload-file") {
        if (Number(req.headers["content-length"]) > UPLOAD_LIMIT) {
          throw new Error("每个文件不能超过 2 GB");
        }
        const out = await bm.receiveUploadFile(
          route.searchParams.get("id") || "",
          route.searchParams.get("name") || "",
          req,
        );
        res.end(JSON.stringify(out));
        return;
      }

      if (req.method !== "POST") {
        res.writeHead(404);
        res.end("{}");
        return;
      }

      // Short-circuit deprecated VNC input/display routes BEFORE buffering request bodies
      // (avoiding multi-megabyte JSON buffering/parsing for discarded payloads).
      if (LEGACY_VNC_NOOP_ROUTES.has(pathname)) {
        req.resume();
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (pathname === "/ime") {
        req.resume();
        res.end(JSON.stringify({ available: false }));
        return;
      }

      const input = await this._readJSONBody(req, 256 * 1024);

      let result;
      switch (pathname) {
        case "/runtime-policy":
          result = await bm.applyRuntimePolicy(input);
          break;
        case "/account-cleanup":
          result = await bm.cleanupAccount(input.account_id);
          break;
        case "/audit":
          result = await bm.runAudit(input);
          break;
        case "/capture-feedback":
          result = await bm.captureFeedback(input);
          break;
        case "/login-open":
          result = await bm.openLogin(input.login, input.url, input.account_id);
          break;
        case "/login-finish":
          result = await bm.finishLogin(input.login);
          break;
        case "/open-isolated-chrome":
          result = await bm.openInIsolatedChrome(input.url, input.account_id);
          break;
        case "/new":
          result = await bm.newTab(input.url || undefined, input.incognito === true);
          break;
        case "/activate":
          result = await bm.activateTab(input.id);
          break;
        case "/close":
          result = await bm.closeTab(input.id);
          break;
        case "/navigate":
          result = await bm.navigateTab(input.id, input.url);
          break;
        case "/reload":
          result = await bm.reloadTab(input.id);
          break;
        case "/stop":
          result = await bm.stopTab(input.id);
          break;
        case "/back":
          result = await bm.goBack(input.id);
          break;
        case "/forward":
          result = await bm.goForward(input.id);
          break;
        case "/split":
          result = await bm.setSplit(input);
          break;
        case "/homepage":
          result = await bm.setHomepage(input.url);
          break;
        case "/settings":
          result = await bm.openBrowserSettings(input.mode || "general");
          break;
        case "/internal-page":
          throw new Error("宿主原生浏览器不支持内部 chrome:// 页面，请在工作台设置中操作");
        case "/info":
          result = await bm.getInfo();
          break;
        case "/cookies":
          result = await bm.handleCookies(input);
          break;
        case "/extensions":
          result = await bm.handleExtensions(input);
          break;
        case "/download-retry":
          result = bm.downloads.retry(input.id);
          break;
        case "/upload-start":
          result = bm.startUpload(input);
          break;
        case "/upload-finish":
          result = await bm.finishUpload(input.id);
          break;
        case "/upload-cancel":
          bm.cancelUpload(input.id);
          result = { ok: true };
          break;
        case "/desktop-focus":
          bm.broadcastState(false, true);
          result = { ok: true };
          break;
        default:
          throw new Error("Unknown browser action");
      }

      res.end(JSON.stringify(result ?? { ok: true }));
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(400);
      }
      res.end(JSON.stringify({ error: error?.message || "Browser command failed" }));
    }
  }
}
