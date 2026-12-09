import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCleanChromeUserAgent,
  buildProxyConfig,
  buildSecChUaHeaders,
  buildUserAgentMetadata,
  checkedBrowserURL,
  CHROMIUM_ANTI_LEAK_SWITCHES,
  DEAD_PROXY_RULES,
  evaluateIsolatedRequest,
  evaluateWorkbenchRequest,
  expandAcceptLanguages,
  fileCommandProtectsQuit,
  formatAcceptLanguageHeader,
  ISOLATED_PROXY_BYPASS_RULES,
  isControlledMainFrameURL,
  isControlledSubframeURL,
  isControlledWorkbenchPermissionOrigin,
  isLoopbackOrLocalHost,
  isRoutableExternalURL,
  isSplashPageURL,
  isTrustedMainWindowSender,
  normalizeRuntimePolicy,
  parseBrowserSettingsURL,
  partitionForAccount,
  partitionForAudit,
  partitionForIncognito,
  partitionForLogin,
  proxyUsernameForPartition,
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
  assert.equal(map.get("disable-features"), "AsyncDns,DnsOverHttps");
  assert.ok(map.has("disable-backgrounding-occluded-windows"));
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
  assert.equal(meta.architecture, "arm");
  assert.ok(meta.brands.every((b) => !/electron|ladybox/i.test(b.brand)));

  const chHeaders = buildSecChUaHeaders("148.0.1.2");
  assert.ok(!/electron|ladybox/i.test(chHeaders["Sec-CH-UA"]));
  assert.ok(chHeaders["Sec-CH-UA"].includes('"Google Chrome";v="148"'));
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
});
