import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  buildChromiumAntiLeakArgs,
  buildCleanChromeUserAgent,
  buildProxyConfig,
  buildSecChUaHeaders,
  buildSecChUaHighEntropyHeaders,
  buildUserAgentMetadata,
  checkedBrowserURL,
  CHROMIUM_ANTI_LEAK_SWITCHES,
  CHROMIUM_SHARED_ANTI_LEAK_SWITCHES,
  DEAD_PROXY_RULES,
  evaluateIsolatedPermission,
  evaluateIsolatedRequest,
  evaluateWorkbenchRequest,
  expandAcceptLanguages,
  FAIL_CLOSED_REASONS,
  fileCommandProtectsQuit,
  formatAcceptLanguageHeader,
  ISOLATED_PROXY_BYPASS_RULES,
  isAllowedIsolatedNavigationURL,
  isControlledMainFrameURL,
  isControlledSubframeURL,
  isControlledWorkbenchPermissionOrigin,
  isIsolatedSecurePermissionOrigin,
  isLoopbackOrLocalHost,
  isOAuthPopupURL,
  isRoutableExternalURL,
  isSensitiveAuthURL,
  isSplashPageURL,
  isTrustedMainWindowSender,
  mapFailClosedReason,
  normalizeRuntimePolicy,
  parseBrowserSettingsURL,
  partitionForAccount,
  partitionForAudit,
  partitionForIncognito,
  partitionForLogin,
  proxyUsernameForPartition,
  readBootLocaleAndTimezone,
  resolveAccountPolicyFromRuntime,
  resolveDesktopEnvironment,
  resolveLoginAccountId,
  sanitizeDownloadName,
  validateAccountId,
  validateHostHeader,
  validateLoginRequest,
  DESKTOP_LOGIN_SENTINEL,
} from "../src/policy.mjs";

test("CHROMIUM_ANTI_LEAK_SWITCHES locks DNS, QUIC, WebRTC, AutomationControlled, and silent networking", () => {
  const map = new Map(CHROMIUM_ANTI_LEAK_SWITCHES);
  assert.equal(
    map.get("host-resolver-rules"),
    "MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost",
  );
  assert.ok(map.has("disable-quic"));
  assert.equal(map.get("force-webrtc-ip-handling-policy"), "disable_non_proxied_udp");
  assert.ok(map.has("enforce-webrtc-ip-permission-check"));
  assert.equal(map.get("disable-blink-features"), "AutomationControlled");
  assert.ok(map.has("disable-background-networking"));
  assert.ok(map.has("disable-component-update"));
  assert.ok(map.has("disable-domain-reliability"));
  assert.ok(map.has("no-pings"));
  assert.ok(map.has("use-mock-keychain"));
  assert.ok(map.has("disable-speech-api"));
  assert.equal(map.get("disable-features"), "AsyncDns,DnsOverHttps,MediaRouter,DialMediaRouteProvider");
  assert.ok(map.has("disable-backgrounding-occluded-windows"));

  const sharedArgs = buildChromiumAntiLeakArgs(CHROMIUM_SHARED_ANTI_LEAK_SWITCHES);
  assert.ok(sharedArgs.includes("--disable-blink-features=AutomationControlled"));
  assert.ok(sharedArgs.includes("--disable-component-update"));
  assert.ok(sharedArgs.includes("--no-pings"));
  assert.ok(sharedArgs.includes("--disable-quic"));
  assert.ok(sharedArgs.includes("--use-mock-keychain"));
  assert.ok(sharedArgs.includes("--disable-speech-api"));
  assert.ok(sharedArgs.includes("--disable-features=AsyncDns,DnsOverHttps,MediaRouter,DialMediaRouteProvider"));
  assert.equal(sharedArgs.includes("--disable-backgrounding-occluded-windows"), false);
});

test("partition naming enforces persistent accounts and ephemeral incognito/login/audit", () => {
  const acct = "0123456789abcdef01234567";
  assert.equal(validateAccountId(acct), acct);
  assert.equal(validateAccountId("../escape"), "default");
  assert.equal(partitionForAccount(acct), `persist:ladybox-acct-${acct}`);
  assert.equal(partitionForAccount("default"), "persist:ladybox-acct-default");
  assert.ok(!partitionForIncognito(acct, 2).startsWith("persist:"));
  assert.ok(!partitionForLogin("abc12345-1234-5678-90ab-cdef12345678").startsWith("persist:"));
  assert.ok(!partitionForAudit("audit-123").startsWith("persist:"));

  assert.equal(proxyUsernameForPartition({ kind: "account", accountId: acct }), acct);
  assert.equal(proxyUsernameForPartition({ kind: "incognito", accountId: acct, epoch: 3 }), `incognito:${acct}:3`);
  assert.equal(proxyUsernameForPartition({ kind: "login", accountId: acct, loginId: "login-99" }), "login:login-99");
  assert.equal(
    proxyUsernameForPartition({ kind: "audit", accountId: acct, auditId: "abcdef1234567890xxxx" }),
    `audit:${acct}:abcdef1234567890`,
  );
});

test("buildProxyConfig enforces Fail-Closed sinkhole except when open or checking", () => {
  const closed = normalizeRuntimePolicy({ proxy_enabled: false, proxy_port: 54321, egress_open: false });
  assert.deepEqual(buildProxyConfig(closed), {
    mode: "fixed_servers",
    proxyRules: DEAD_PROXY_RULES,
    proxyBypassRules: ISOLATED_PROXY_BYPASS_RULES,
  });

  const gateClosed = normalizeRuntimePolicy({ proxy_enabled: true, proxy_port: 54321, egress_open: false, egress_checking: false });
  assert.equal(buildProxyConfig(gateClosed).proxyRules, DEAD_PROXY_RULES);

  const checking = normalizeRuntimePolicy({ proxy_enabled: true, proxy_port: 54321, egress_open: false, egress_checking: true });
  assert.deepEqual(buildProxyConfig(checking), {
    mode: "fixed_servers",
    proxyRules: "http://127.0.0.1:54321",
    proxyBypassRules: "<-loopback>",
  });

  const open = normalizeRuntimePolicy({ proxy_enabled: true, proxy_port: 54321, egress_open: true });
  assert.equal(buildProxyConfig(open).proxyRules, "http://127.0.0.1:54321");
  assert.equal(buildProxyConfig(open).proxyBypassRules, "<-loopback>");
});

test("evaluateIsolatedRequest blocks Fail-Closed egress, host ports, and local networks while allowing egress_checking probe & OAuth loopback", () => {
  const baseClosed = normalizeRuntimePolicy({
    proxy_enabled: false,
    egress_open: false,
    workbench_port: 17777,
    ide_port: 18443,
  });
  assert.equal(evaluateIsolatedRequest("https://example.com/", baseClosed, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("wss://example.com/ws", baseClosed, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://192.0.2.254/egress", baseClosed, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("file:///etc/passwd", baseClosed, 19999).allow, false);

  const checking = normalizeRuntimePolicy({
    proxy_enabled: true,
    proxy_port: 54321,
    egress_open: false,
    egress_checking: true,
    workbench_port: 17777,
    ide_port: 18443,
  });
  assert.equal(evaluateIsolatedRequest("http://192.0.2.254/", checking, 19999).allow, true);
  assert.equal(evaluateIsolatedRequest("http://192.0.2.254/egress", checking, 19999).allow, true);
  assert.equal(evaluateIsolatedRequest("https://claude.ai/", checking, 19999).allow, false);

  const open = normalizeRuntimePolicy({
    proxy_enabled: true,
    proxy_port: 54321,
    egress_open: true,
    allowed_local_ports: [54545, 17777, 18443, 19999, 54321],
    workbench_port: 17777,
    ide_port: 18443,
  });
  assert.equal(evaluateIsolatedRequest("https://claude.ai/", open, 19999).allow, true);
  assert.equal(evaluateIsolatedRequest("wss://claude.ai/ws", open, 19999).allow, true);
  // Allowed VM OAuth loopback port passes (then routed through Go proxy -> AF_VSOCK).
  assert.equal(evaluateIsolatedRequest("http://localhost:54545/callback", open, 19999).allow, true);
  assert.equal(evaluateIsolatedRequest("http://127.0.0.1:54545/callback", open, 19999).allow, true);
  // Host management ports are ALWAYS denied even if listed in allowed_local_ports.
  assert.equal(evaluateIsolatedRequest("http://localhost:17777/api/status", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://127.0.0.1:18443/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://127.0.0.1:19999/tabs", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://127.0.0.1:54321/", open, 19999).allow, false);
  // Non-whitelisted loopback / local / IPv6 variants (including trailing dots and IPv4-translated IPv6) are denied.
  assert.equal(evaluateIsolatedRequest("http://127.0.0.2:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://[::1]:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://0.0.0.0:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://sub.localhost:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://localhost.:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://sub.localhost.:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://[::ffff:0:127.0.0.1]:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://[::ffff:127.0.0.1]:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://[0:0:0:0:ffff:0:7f00:1]:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://[fe80::1]:8080/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://printer.local/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://printer.local./", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://metadata.internal/", open, 19999).allow, false);
  assert.equal(evaluateIsolatedRequest("http://metadata.internal./", open, 19999).allow, false);

  assert.equal(isLoopbackOrLocalHost("localhost."), true);
  assert.equal(isLoopbackOrLocalHost("::ffff:0:127.0.0.1"), true);
  assert.equal(isLoopbackOrLocalHost("::ffff:0:7f00:1"), true);
  assert.equal(isLoopbackOrLocalHost("0:0:0:0:0:ffff:127.0.0.1"), true);
  assert.equal(isLoopbackOrLocalHost("64:ff9b::127.0.0.1"), true);
  assert.equal(isLoopbackOrLocalHost("example.com"), false);
  assert.equal(isLoopbackOrLocalHost("2606:4700:4700::1111"), false);
});

test("User-Agent and Sec-CH-UA completely strip Electron and LadyBox markers", () => {
  const ua = buildCleanChromeUserAgent("Mozilla/5.0 LadyBox/1.0 Electron/45.6.1 Chrome/148.0.0.0", "148.0.1.2");
  assert.ok(ua.includes("Chrome/148.0.1.2"));
  assert.ok(!/electron|ladybox/i.test(ua));

  const meta = buildUserAgentMetadata("148.0.1.2", "15.2.0");
  assert.equal(meta.platform, "macOS");
  assert.equal(meta.architecture, process.arch === "arm64" ? "arm" : "x86");
  assert.equal(buildUserAgentMetadata("148.0.1.2", "15.2.0", "arm64").architecture, "arm");
  assert.equal(buildUserAgentMetadata("148.0.1.2", "15.2.0", "x64").architecture, "x86");
  assert.ok(meta.brands.every((b) => !/electron|ladybox/i.test(b.brand)));

  const chHeaders = buildSecChUaHeaders("148.0.1.2");
  assert.ok(!/electron|ladybox/i.test(chHeaders["Sec-CH-UA"]));
  assert.ok(chHeaders["Sec-CH-UA"].includes('"Google Chrome";v="148"'));
  assert.equal("Sec-CH-UA-Full-Version-List" in chHeaders, false);

  const heHeaders = buildSecChUaHighEntropyHeaders("148.0.1.2", "15.2.0");
  assert.ok(heHeaders["Sec-CH-UA-Full-Version-List"].includes('"Google Chrome";v="148.0.1.2"'));
  assert.equal(heHeaders["Sec-CH-UA-Platform-Version"], '"15.2.0"');

  assert.equal(isSensitiveAuthURL("https://accounts.google.com/v3/signin/identifier"), true);
  assert.equal(isSensitiveAuthURL("http://accounts.google.com/v3/signin/identifier"), false);
  assert.equal(isSensitiveAuthURL("https://example.com/"), false);
  assert.equal(isOAuthPopupURL("https://accounts.google.com/o/oauth2/v2/auth"), true);
  assert.equal(isOAuthPopupURL("https://claude.ai/oauth/authorize"), true);
  assert.equal(isOAuthPopupURL("https://example.com/blog"), false);
});

test("URL, Host header, login allowlist, and filename sanitization policies", () => {
  assert.equal(validateHostHeader("127.0.0.1:45678", 45678), true);
  assert.equal(validateHostHeader("localhost:45678", 45678), false);
  assert.equal(validateHostHeader("evil.com:45678", 45678), false);

  assert.equal(checkedBrowserURL("https://example.com/path"), "https://example.com/path");
  assert.equal(checkedBrowserURL("ladybox://settings#privacy"), "ladybox://settings#privacy");
  assert.equal(checkedBrowserURL("cage://settings#about"), "ladybox://settings#about");
  assert.equal(checkedBrowserURL("cage://settings"), "ladybox://settings#general");
  assert.equal(parseBrowserSettingsURL("ladybox://settings#extensions"), "extensions");
  assert.equal(parseBrowserSettingsURL("cage://settings#appearance"), "appearance");
  assert.equal(parseBrowserSettingsURL("cage://settings#unknown"), null);
  assert.throws(() => checkedBrowserURL("ladybox://settings#unknown"));
  assert.throws(() => checkedBrowserURL("https://user:pass@example.com/"));
  assert.throws(() => checkedBrowserURL("file:///etc/hosts"));

  assert.equal(
    validateLoginRequest("0123456789abcdef0123", "https://claude.ai/oauth/authorize").hostname,
    "claude.ai",
  );
  assert.throws(() => validateLoginRequest("0123456789abcdef0123", "https://evil.example/oauth"));
  assert.throws(() => validateLoginRequest("bad", "https://claude.ai/"));

  assert.equal(sanitizeDownloadName("../../CON.txt", ""), "_CON.txt");
  assert.equal(sanitizeDownloadName(".hidden", ""), "hidden");
  assert.equal(sanitizeDownloadName("", "image/png"), "download.png");

  assert.equal(expandAcceptLanguages("zh-CN"), "zh-CN,zh,en-US,en");
  assert.equal(formatAcceptLanguageHeader("zh-CN"), "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7");

  assert.equal(isControlledMainFrameURL("http://localhost:17777/#abc", 17777), true);
  assert.equal(isControlledMainFrameURL("http://127.0.0.1:17777/#abc", 17777), false);
  assert.equal(isControlledSubframeURL("http://localhost:18443/ide", 17777, 18443), true);
  assert.equal(isRoutableExternalURL("https://github.com/org/repo", 17777, 18443), true);
  assert.equal(isRoutableExternalURL("http://localhost:17777/foo", 17777, 18443), false);

  assert.equal(fileCommandProtectsQuit(["diagnostics", "--json", "/tmp/a.zip"]), true);
  assert.equal(fileCommandProtectsQuit(["browser-file", "--connection", "local", "save", "id"]), true);
  assert.equal(fileCommandProtectsQuit(["browser-file", "reveal", "id"]), false);

  const acctA = "0123456789abcdef01234567";
  const acctB = "fedcba9876543210fedcba98";
  assert.equal(resolveLoginAccountId(acctB, acctA, "term-1234567890abcdef"), acctB);
  assert.equal(resolveLoginAccountId("default", acctA, "term-1234567890abcdef"), "default");
  assert.equal(resolveLoginAccountId(undefined, acctA, acctB), acctB);
  assert.equal(resolveLoginAccountId(undefined, acctA, "term-1234567890abcdef"), acctA);
  assert.equal(resolveLoginAccountId(undefined, "default", DESKTOP_LOGIN_SENTINEL), "");
  assert.equal(resolveLoginAccountId(null, acctA, acctB), "");
  assert.throws(() => resolveLoginAccountId("../evil", acctA, "term-1234567890abcdef"));
  assert.throws(() => resolveLoginAccountId(DESKTOP_LOGIN_SENTINEL, acctA, "term-1234567890abcdef"));
});

test("isTrustedMainWindowSender enforces mainWindow, mainFrame, controlled origin, and exact splash path", () => {
  const splashPath = "/Applications/LadyBox.app/Contents/Resources/app/src/splash.html";
  const splashUrl = `file://${splashPath}`;
  const mainFrame = { url: "http://localhost:17777/#boot" };
  const ideSubframe = { url: "http://localhost:18443/?folder=/workspace" };
  const splashMainFrame = { url: splashUrl };
  const fakeSplashFrame = { url: "file:///tmp/evil/splash.html" };

  const webContents = {
    mainFrame,
    getURL: () => mainFrame.url,
  };
  const mainWindow = {
    webContents,
    isDestroyed: () => false,
  };

  assert.equal(isSplashPageURL(splashUrl, splashPath), true);
  assert.equal(isSplashPageURL("file:///tmp/evil/splash.html", splashPath), false);
  assert.equal(isSplashPageURL("https://example.com/splash.html", splashPath), false);

  assert.equal(
    isTrustedMainWindowSender({ sender: webContents, senderFrame: mainFrame }, mainWindow, 17777),
    true,
  );
  assert.equal(
    isTrustedMainWindowSender({ sender: webContents, senderFrame: ideSubframe }, mainWindow, 17777),
    false,
  );
  assert.equal(
    isTrustedMainWindowSender({ sender: {}, senderFrame: mainFrame }, mainWindow, 17777),
    false,
  );
  // Fail closed when senderFrame is null/undefined
  assert.equal(
    isTrustedMainWindowSender({ sender: webContents, senderFrame: null }, mainWindow, 17777),
    false,
  );
  assert.equal(
    isTrustedMainWindowSender({ sender: webContents }, mainWindow, 17777),
    false,
  );

  const splashWindow = {
    webContents: { mainFrame: splashMainFrame, getURL: () => splashUrl },
    isDestroyed: () => false,
  };
  assert.equal(
    isTrustedMainWindowSender(
      { sender: splashWindow.webContents, senderFrame: splashMainFrame },
      splashWindow,
      17777,
    ),
    false,
  );
  assert.equal(
    isTrustedMainWindowSender(
      { sender: splashWindow.webContents, senderFrame: splashMainFrame },
      splashWindow,
      17777,
      { allowSplash: true, splashPath },
    ),
    true,
  );
  const fakeSplashWindow = {
    webContents: { mainFrame: fakeSplashFrame, getURL: () => fakeSplashFrame.url },
    isDestroyed: () => false,
  };
  assert.equal(
    isTrustedMainWindowSender(
      { sender: fakeSplashWindow.webContents, senderFrame: fakeSplashFrame },
      fakeSplashWindow,
      17777,
      { allowSplash: true, splashPath },
    ),
    false,
  );
});

test("resolveDesktopEnvironment ignores sandboxed HOME overrides on macOS unless LADYBOX_CONFIG is explicit", () => {
  const realHome = "/Users/alice";
  const sandboxHome = "/Users/alice/.sandbox-profiles/demo/home";

  const normal = resolveDesktopEnvironment({
    env: { HOME: sandboxHome },
    platform: "darwin",
    getPasswdHome: () => realHome,
    getEnvHome: () => sandboxHome,
  });
  assert.equal(normal.homeDir, realHome);
  assert.equal(normal.configPath, "/Users/alice/.ladybox/config.json");
  assert.equal(normal.profileDir, "/Users/alice/.ladybox");
  assert.equal(normal.stateDir, "/Users/alice/.ladybox/host-browser");
  assert.equal(normal.normalizeHome, true);

  const explicit = resolveDesktopEnvironment({
    env: { HOME: sandboxHome, LADYBOX_CONFIG: "/tmp/custom-profile/config.json" },
    platform: "darwin",
    getPasswdHome: () => realHome,
    getEnvHome: () => sandboxHome,
  });
  assert.equal(explicit.homeDir, sandboxHome);
  assert.equal(explicit.configPath, "/tmp/custom-profile/config.json");
  assert.equal(explicit.profileDir, "/tmp/custom-profile");
  assert.equal(explicit.stateDir, "/tmp/custom-profile/host-browser");
  assert.equal(explicit.normalizeHome, false);

  const allowEnv = resolveDesktopEnvironment({
    env: { HOME: sandboxHome, LADYBOX_ALLOW_ENV_HOME: "1" },
    platform: "darwin",
    getPasswdHome: () => realHome,
    getEnvHome: () => sandboxHome,
  });
  assert.equal(allowEnv.homeDir, sandboxHome);
  assert.equal(allowEnv.configPath, `${sandboxHome}/.ladybox/config.json`);
  assert.equal(allowEnv.normalizeHome, false);
});

test("evaluateWorkbenchRequest and isControlledWorkbenchPermissionOrigin enforce defaultSession allowlist", () => {
  const splashPath = "/Applications/LadyBox.app/Contents/Resources/app/src/splash.html";
  const opts = { expectedPort: 17777, expectedIdePort: 18443, splashPath };

  assert.equal(evaluateWorkbenchRequest("http://localhost:17777/api/status", opts).allow, true);
  assert.equal(evaluateWorkbenchRequest("ws://localhost:17777/ws/terminal", opts).allow, true);
  assert.equal(evaluateWorkbenchRequest("http://localhost:18443/ide/", opts).allow, true);
  assert.equal(evaluateWorkbenchRequest("ws://localhost:18443/stable", opts).allow, true);
  assert.equal(evaluateWorkbenchRequest("blob:http://localhost:17777/1234", opts).allow, true);
  assert.equal(evaluateWorkbenchRequest(`file://${splashPath}`, opts).allow, true);
  assert.equal(
    evaluateWorkbenchRequest("file:///Applications/LadyBox.app/Contents/Resources/app/src/crest.webp", opts).allow,
    true,
  );
  assert.equal(evaluateWorkbenchRequest("about:blank", opts).allow, true);
  assert.equal(evaluateWorkbenchRequest("data:image/png;base64,AAAA", opts).allow, true);

  assert.equal(evaluateWorkbenchRequest("https://example.com/pixel.png", opts).allow, false);
  assert.equal(evaluateWorkbenchRequest("wss://evil.example/ws", opts).allow, false);
  assert.equal(evaluateWorkbenchRequest("http://127.0.0.1:17777/api/status", opts).allow, false);
  assert.equal(evaluateWorkbenchRequest("http://localhost:9999/other", opts).allow, false);
  assert.equal(evaluateWorkbenchRequest("file:///etc/passwd", opts).allow, false);
  assert.equal(evaluateWorkbenchRequest("blob:https://example.com/uuid", opts).allow, false);

  assert.equal(isControlledWorkbenchPermissionOrigin("http://localhost:17777", 17777, 18443), true);
  assert.equal(isControlledWorkbenchPermissionOrigin("http://localhost:18443/ide", 17777, 18443), true);
  assert.equal(isControlledWorkbenchPermissionOrigin("https://example.com", 17777, 18443), false);
  assert.equal(isControlledWorkbenchPermissionOrigin("http://localhost:9999", 17777, 18443), false);
  assert.equal(isControlledWorkbenchPermissionOrigin("", 17777, 18443), false);

  const permPolicy = normalizeRuntimePolicy({
    allowed_local_ports: [3000],
    workbench_port: 17777,
    ide_port: 18443,
    proxy_port: 54321,
  });
  assert.equal(isIsolatedSecurePermissionOrigin("https://claude.ai/", permPolicy, 19999), true);
  assert.equal(isIsolatedSecurePermissionOrigin("http://127.0.0.1:3000/app", permPolicy, 19999), true);
  assert.equal(isIsolatedSecurePermissionOrigin("http://127.0.0.1:17777/", permPolicy, 19999), false);
  assert.equal(isIsolatedSecurePermissionOrigin("http://example.com/", permPolicy, 19999), false);
  assert.equal(isIsolatedSecurePermissionOrigin("about:blank", permPolicy, 19999), false);
  assert.equal(isIsolatedSecurePermissionOrigin("data:text/html,x", permPolicy, 19999), false);
  assert.equal(isIsolatedSecurePermissionOrigin("file:///etc/hosts", permPolicy, 19999), false);

  const mockWc = { getURL: () => "https://claude.ai/chats", isDestroyed: () => false };
  assert.equal(
    evaluateIsolatedPermission({
      wc: mockWc,
      permission: "clipboard-sanitized-write",
      details: { requestingUrl: "https://claude.ai/chats", isMainFrame: true },
      policy: permPolicy,
      hostControlPort: 19999,
    }),
    true,
  );
  assert.equal(
    evaluateIsolatedPermission({
      wc: mockWc,
      permission: "clipboard-sanitized-write",
      details: { requestingUrl: "https://evil.example/iframe", isMainFrame: false },
      policy: permPolicy,
      hostControlPort: 19999,
    }),
    false,
  );
});

test("SYSTEM_WAKE_SCRIPT prioritizes structured network_paused fields over fragile text matching", async () => {
  const mainSrc = readFileSync(join(import.meta.dirname, "..", "src", "main.mjs"), "utf8");
  const match = /const SYSTEM_WAKE_SCRIPT = `([\s\S]*?)`;/.exec(mainSrc);
  assert.ok(match, "SYSTEM_WAKE_SCRIPT must exist in main.mjs");
  // Unescape JS template literal escapes (\\s -> \s)
  const scriptCode = match[1].replace(/\\\\/g, "\\");

  const runWakeWithStatus = async (statusPayload) => {
    let safetyCheckCalled = false;
    const sandbox = {
      Event: class FakeEvent {
        constructor(type) {
          this.type = type;
        }
      },
      window: {
        dispatchEvent() {},
      },
      fetch: async (url) => {
        if (url === "/api/client/context") {
          return { ok: true, json: async () => ({ connection_id: "conn-1" }) };
        }
        if (url === "/api/status") {
          return { ok: true, json: async () => statusPayload };
        }
        if (url === "/api/proxy") {
          return { ok: true, json: async () => ({ active: true }) };
        }
        if (url === "/api/safety/check") {
          safetyCheckCalled = true;
          return { ok: true, json: async () => ({ ok: true }) };
        }
        return { ok: false, json: async () => ({}) };
      },
      Date,
      Number,
      Boolean,
    };
    await vm.runInNewContext(scriptCode, sandbox);
    return safetyCheckCalled;
  };

  // 1. Structured safety.network_paused=true skips check even with empty/English reason
  assert.equal(
    await runWakeWithStatus({
      vm_running: true,
      safety: { network_paused: true, proxy_configured: true, gate: { mode: "closed", reason: "" } },
    }),
    false,
  );

  // 2. Structured status.network_paused=true skips check
  assert.equal(
    await runWakeWithStatus({
      vm_running: true,
      network_paused: true,
      safety: { proxy_configured: true, gate: { mode: "closed", reason: "" } },
    }),
    false,
  );

  // 3. Explicit safety.network_paused=false takes precedence even if legacy gate.reason has stale pause text
  assert.equal(
    await runWakeWithStatus({
      vm_running: true,
      safety: {
        network_paused: false,
        proxy_configured: true,
        gate: { mode: "closed", reason: "已手动暂停外网" },
      },
    }),
    true,
  );

  // 4. Structured gate.mode === 'paused' skips check
  assert.equal(
    await runWakeWithStatus({
      vm_running: true,
      safety: { proxy_configured: true, gate: { mode: "paused", reason: "" } },
    }),
    false,
  );

  // 5. Clock skew / sleep expiry closed gate triggers wake safety check
  assert.equal(
    await runWakeWithStatus({
      vm_running: true,
      safety: {
        proxy_configured: true,
        gate: { mode: "closed", fault: false, reason: "检测到系统休眠或时钟跳变，外网已关闭，等待重新检查" },
      },
    }),
    true,
  );

  // 6. Open gate with unexpired gate.until STILL forces safety check on macOS wake (anti-IP-drift)
  assert.equal(
    await runWakeWithStatus({
      vm_running: true,
      safety: {
        network_paused: false,
        proxy_configured: true,
        gate: { mode: "open", until: new Date(Date.now() + 60_000).toISOString(), fault: false },
      },
    }),
    true,
  );

  // 7. Dispatches CustomEvent('cage-system-wake', { detail: { suspendedMs } }) when CustomEvent is available
  let dispatchedWakeEvent = null;
  await vm.runInNewContext(scriptCode, {
    CustomEvent: class FakeCustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    Event: class FakeEvent {
      constructor(type) {
        this.type = type;
      }
    },
    window: {
      __cageLastSuspendedMs: 42000,
      dispatchEvent(ev) {
        dispatchedWakeEvent = ev;
      },
    },
    fetch: async () => ({ ok: false, json: async () => ({}) }),
    Date,
    Number,
    Boolean,
  });
  assert.equal(dispatchedWakeEvent?.type, "cage-system-wake");
  assert.equal(dispatchedWakeEvent?.detail?.suspendedMs, 42000);

  // 8. Verify main.mjs enforces defaultSession sinkhole, webview/open-url guards, and full powerMonitor lifecycle
  assert.ok(mainSrc.includes('proxyBypassRules: "localhost,127.0.0.1"'));
  assert.ok(mainSrc.includes('wc.on("will-attach-webview"'));
  assert.ok(mainSrc.includes('app.on("open-url"'));
  assert.ok(mainSrc.includes('powerMonitor.on("suspend"'));
  assert.ok(mainSrc.includes('powerMonitor.on("resume"'));
  assert.ok(mainSrc.includes('powerMonitor.on("lock-screen"'));
  assert.ok(mainSrc.includes('powerMonitor.on("unlock-screen"'));
  assert.ok(mainSrc.includes("net?.isOnline"));
});

test("readBootLocaleAndTimezone parses valid config and safely degrades on missing or corrupt input", () => {
  const valid = readBootLocaleAndTimezone("/tmp/config.json", {
    readFile: () =>
      JSON.stringify({
        timezone: "America/Los_Angeles",
        browser_language: "en-US",
        locale: "en_US.UTF-8",
      }),
  });
  assert.deepEqual(valid, {
    timezone: "America/Los_Angeles",
    language: "en-US",
    acceptLanguages: "en-US,en",
    locale: "en_US.UTF-8",
  });

  const derivedLocale = readBootLocaleAndTimezone("/tmp/config.json", {
    readFile: () => JSON.stringify({ timezone: "Asia/Tokyo", browser_language: "ja-JP" }),
  });
  assert.deepEqual(derivedLocale, {
    timezone: "Asia/Tokyo",
    language: "ja-JP",
    acceptLanguages: "ja-JP,ja,en-US,en",
    locale: "ja_JP.UTF-8",
  });

  const invalid = readBootLocaleAndTimezone("/tmp/config.json", {
    readFile: () => JSON.stringify({ timezone: "Mars/Olympus", browser_language: "not a lang!", locale: "bad locale" }),
  });
  assert.deepEqual(invalid, {
    timezone: "UTC",
    language: "en-US",
    acceptLanguages: "en-US,en",
    locale: "en_US.UTF-8",
  });

  const missing = readBootLocaleAndTimezone("/nonexistent/config.json", {
    readFile: () => {
      throw new Error("ENOENT");
    },
  });
  assert.deepEqual(missing, {
    timezone: "UTC",
    language: "en-US",
    acceptLanguages: "en-US,en",
    locale: "en_US.UTF-8",
  });

  // Verify main.mjs sets TZ/LANG/LC_ALL/LANGUAGE and --lang/--accept-lang BEFORE app.whenReady()
  const mainSrc = readFileSync(join(import.meta.dirname, "..", "src", "main.mjs"), "utf8");
  const whenReadyIdx = mainSrc.indexOf("app.whenReady().then(");
  assert.ok(whenReadyIdx > 0);
  const preReady = mainSrc.slice(0, whenReadyIdx);
  assert.ok(preReady.includes("readBootLocaleAndTimezone(configPath)"));
  assert.ok(preReady.includes("process.env.TZ = bootLocale.timezone"));
  assert.ok(preReady.includes("process.env.LANG = bootLocale.locale"));
  assert.ok(preReady.includes("process.env.LC_ALL = bootLocale.locale"));
  assert.ok(preReady.includes("process.env.LANGUAGE = bootLocale.language"));
  assert.ok(preReady.includes('app.commandLine.appendSwitch("lang", bootLocale.language)'));
  assert.ok(preReady.includes('app.commandLine.appendSwitch("accept-lang", bootLocale.acceptLanguages)'));
  assert.ok(mainSrc.includes("browserManager.shouldAutoAttachEmulation(wc.session)"));
});

test("normalizeRuntimePolicy and resolveAccountPolicyFromRuntime isolate per-account timezone and language", () => {
  const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const acctB = "bbbbbbbbbbbbbbbbbbbbbbbb";
  const pol = normalizeRuntimePolicy({
    account_id: acctA,
    timezone: "UTC",
    language: "en-US",
    account_policies: {
      [acctA]: { timezone: "America/Los_Angeles", language: "en-US" },
      [acctB]: { timezone: "Asia/Tokyo", language: "ja-JP", accept_languages: "ja-JP,ja" },
      "../invalid": { timezone: "Asia/Shanghai", language: "zh-CN" },
    },
  });

  assert.equal("../invalid" in pol.account_policies, false);
  assert.equal(pol.account_policies[acctA].timezone, "America/Los_Angeles");
  assert.equal(pol.account_policies[acctB].accept_languages, "ja-JP,ja,en-US,en");

  const resolvedA = resolveAccountPolicyFromRuntime(pol, acctA);
  assert.equal(resolvedA.account_id, acctA);
  assert.equal(resolvedA.timezone, "America/Los_Angeles");
  assert.equal(resolvedA.language, "en-US");
  assert.equal(resolvedA.accept_languages, "en-US,en");

  const resolvedB = resolveAccountPolicyFromRuntime(pol, acctB);
  assert.equal(resolvedB.account_id, acctB);
  assert.equal(resolvedB.timezone, "Asia/Tokyo");
  assert.equal(resolvedB.language, "ja-JP");
  assert.equal(resolvedB.accept_languages, "ja-JP,ja,en-US,en");

  const resolvedDefault = resolveAccountPolicyFromRuntime(pol, "default");
  assert.equal(resolvedDefault.timezone, "UTC");
  assert.equal(resolvedDefault.language, "en-US");

  // Partial account_policies update preserves other accounts, and top-level switch caches active account
  const step1 = normalizeRuntimePolicy({
    account_id: acctA,
    timezone: "America/New_York",
    language: "en-US",
  });
  assert.equal(step1.account_policies[acctA].timezone, "America/New_York");
  const step2 = normalizeRuntimePolicy(
    {
      account_id: acctB,
      timezone: "Asia/Tokyo",
      language: "ja-JP",
    },
    step1,
  );
  assert.equal(resolveAccountPolicyFromRuntime(step2, acctA).timezone, "America/New_York");
  assert.equal(resolveAccountPolicyFromRuntime(step2, acctA).language, "en-US");
  assert.equal(resolveAccountPolicyFromRuntime(step2, acctB).timezone, "Asia/Tokyo");
  assert.equal(resolveAccountPolicyFromRuntime(step2, acctB).language, "ja-JP");

  const step3 = normalizeRuntimePolicy(
    {
      account_id: acctB,
      account_policies: {
        [acctA]: { timezone: "Europe/Berlin", language: "de-DE" },
      },
    },
    step2,
  );
  assert.equal(resolveAccountPolicyFromRuntime(step3, acctA).timezone, "Europe/Berlin");
  assert.equal(resolveAccountPolicyFromRuntime(step3, acctA).language, "de-DE");
  assert.equal(resolveAccountPolicyFromRuntime(step3, acctB).timezone, "Asia/Tokyo");
  assert.equal(resolveAccountPolicyFromRuntime(step3, acctB).language, "ja-JP");

  // Authoritative account_policies snapshot drops unbound accounts so they never stay stuck on a stale country
  const boundState = normalizeRuntimePolicy({
    account_id: acctB,
    timezone: "Asia/Tokyo",
    language: "ja-JP",
    account_policies: {
      default: { timezone: "Asia/Tokyo", language: "ja-JP" },
      [acctA]: { timezone: "America/Los_Angeles", language: "en-US" },
      [acctB]: { timezone: "Asia/Tokyo", language: "ja-JP" },
    },
  });
  assert.equal(resolveAccountPolicyFromRuntime(boundState, acctA).timezone, "America/Los_Angeles");

  const afterUnbindA = normalizeRuntimePolicy(
    {
      account_id: acctB,
      timezone: "Asia/Tokyo",
      language: "ja-JP",
      account_policies: {
        default: { timezone: "Asia/Tokyo", language: "ja-JP" },
        [acctB]: { timezone: "Asia/Tokyo", language: "ja-JP" },
      },
    },
    boundState,
  );
  assert.equal(acctA in afterUnbindA.account_policies, false);
  assert.equal(resolveAccountPolicyFromRuntime(afterUnbindA, acctA).timezone, "Asia/Tokyo");
  assert.equal(resolveAccountPolicyFromRuntime(afterUnbindA, acctA).language, "ja-JP");
});

test("mapFailClosedReason and isAllowedIsolatedNavigationURL enforce canonical reasons and scheme allowlist", () => {
  assert.equal(mapFailClosedReason("fail_closed"), FAIL_CLOSED_REASONS.GATE_CLOSED);
  assert.equal(mapFailClosedReason("host_port_blocked"), FAIL_CLOSED_REASONS.HOST_PORT_BLOCKED);
  assert.equal(mapFailClosedReason("loopback_blocked"), FAIL_CLOSED_REASONS.PRIVATE_NETWORK_BLOCKED);
  assert.equal(mapFailClosedReason("unsupported_scheme"), FAIL_CLOSED_REASONS.SCHEME_BLOCKED);
  assert.equal(mapFailClosedReason("proxy_apply_failed"), FAIL_CLOSED_REASONS.PROXY_APPLY_FAILED);
  assert.equal(mapFailClosedReason("wake_recheck"), FAIL_CLOSED_REASONS.WAKE_RECHECK);

  assert.equal(isAllowedIsolatedNavigationURL("https://claude.ai/chats"), true);
  assert.equal(isAllowedIsolatedNavigationURL("http://localhost:3000/"), true);
  assert.equal(isAllowedIsolatedNavigationURL("about:blank"), true);
  assert.equal(
    isAllowedIsolatedNavigationURL(
      "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/options.html",
      "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html",
    ),
    true,
  );
  assert.equal(
    isAllowedIsolatedNavigationURL(
      "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/options.html",
      "https://evil.example/",
    ),
    false,
  );
  assert.equal(isAllowedIsolatedNavigationURL("file:///etc/passwd"), false);
  assert.equal(isAllowedIsolatedNavigationURL("mailto:user@example.com"), false);
  assert.equal(isAllowedIsolatedNavigationURL("slack://open"), false);
  assert.equal(isAllowedIsolatedNavigationURL("vscode://file/etc/hosts"), false);
  assert.equal(isAllowedIsolatedNavigationURL("javascript:alert(1)"), false);
  assert.equal(isAllowedIsolatedNavigationURL("data:text/html,<h1>x</h1>"), false);
});
