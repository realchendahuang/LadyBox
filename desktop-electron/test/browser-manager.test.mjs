import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EmulationController } from "../src/emulation.mjs";
import { HostBrowserManager } from "../src/browser-manager.mjs";
import { DEAD_PROXY_RULES, DESKTOP_LOGIN_SENTINEL, partitionForAccount, partitionForAudit, partitionForLogin } from "../src/policy.mjs";

function createFakeElectron(userDataDir) {
  let nextWcId = 1;
  const sessions = new Map();
  const appEvents = new EventEmitter();

  function getOrCreateSession(partition) {
    if (!sessions.has(partition)) {
      const ses = {
        partition,
        proxyConfigs: [],
        userAgents: [],
        clearStorageCalls: 0,
        clearCacheCalls: 0,
        clearAuthCacheCalls: 0,
        clearHostResolverCacheCalls: 0,
        clearCodeCachesCalls: 0,
        closeConnectionsCalls: 0,
        spellCheckerEnabled: true,
        beforeRequestHook: null,
        beforeSendHeadersHook: null,
        permissionRequestHandler: null,
        permissionCheckHandler: null,
        devicePermissionHandler: null,
        bluetoothPairingHandler: null,
        usbProtectedClassesHandler: null,
        failNextSetProxy: false,
        cookieJar: [],
        cookies: {
          async get() {
            return [...ses.cookieJar];
          },
          async remove(_url, name) {
            ses.cookieJar = ses.cookieJar.filter((item) => item.name !== name);
          },
        },
        setSpellCheckerEnabled(v) {
          this.spellCheckerEnabled = v;
        },
        setUserAgent(ua, lang) {
          this.userAgents.push({ ua, lang });
        },
        setPermissionRequestHandler(fn) {
          this.permissionRequestHandler = fn;
        },
        setPermissionCheckHandler(fn) {
          this.permissionCheckHandler = fn;
        },
        setDevicePermissionHandler(fn) {
          this.devicePermissionHandler = fn;
        },
        setBluetoothPairingHandler(fn) {
          this.bluetoothPairingHandler = fn;
        },
        setUSBProtectedClassesHandler(fn) {
          this.usbProtectedClassesHandler = fn;
        },
        async setProxy(cfg) {
          if (this.failNextSetProxy) {
            this.failNextSetProxy = false;
            throw new Error("proxy bind failed");
          }
          this.proxyConfigs.push(cfg);
        },
        async closeAllConnections() {
          this.closeConnectionsCalls += 1;
        },
        async clearHostResolverCache() {
          this.clearHostResolverCacheCalls += 1;
        },
        async clearAuthCache() {
          this.clearAuthCacheCalls += 1;
        },
        async clearStorageData() {
          this.clearStorageCalls += 1;
          this.cookieJar = [];
        },
        async clearCache() {
          this.clearCacheCalls += 1;
        },
        async clearCodeCaches() {
          this.clearCodeCachesCalls += 1;
        },
        webRequest: {
          onBeforeRequest(fn) {
            ses.beforeRequestHook = fn;
          },
          onBeforeSendHeaders(fn) {
            ses.beforeSendHeadersHook = fn;
          },
        },
      };
      sessions.set(partition, ses);
    }
    return sessions.get(partition);
  }

  class FakeWebContentsView {
    constructor({ webPreferences }) {
      const id = nextWcId++;
      const emitter = new EventEmitter();
      const loadedUrls = [];
      let currentUrl = "about:blank";
      let destroyed = false;
      let windowOpenHandler = null;
      this.webContents = {
        id,
        session: webPreferences.session,
        loadedUrls,
        getURL: () => currentUrl,
        setURL(nextUrl) {
          currentUrl = nextUrl;
        },
        debugger: {
          isAttached: () => false,
          attach: () => {},
          detach: () => {},
          on: () => {},
          sendCommand: async () => ({}),
        },
        on: (ev, fn) => emitter.on(ev, fn),
        once: (ev, fn) => emitter.once(ev, fn),
        emit: (ev, ...args) => {
          if (ev === "did-navigate" && typeof args[1] === "string") {
            currentUrl = args[1];
          } else if (ev === "did-navigate-in-page" && typeof args[1] === "string" && args[2] !== false) {
            currentUrl = args[1];
          }
          return emitter.emit(ev, ...args);
        },
        setWindowOpenHandler(fn) {
          windowOpenHandler = fn;
        },
        triggerPopup(url) {
          return windowOpenHandler ? windowOpenHandler({ url }) : null;
        },
        async loadURL(url) {
          currentUrl = url;
          loadedUrls.push(url);
        },
        stopCalls: 0,
        stop() {
          this.stopCalls += 1;
        },
        async capturePage() {
          const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
          return {
            isEmpty: () => false,
            toPNG: () => fakePng,
            toJPEG: () => fakePng,
            getSize: () => ({ width: 1280, height: 800 }),
          };
        },
        isDestroyed: () => destroyed,
        close() {
          if (destroyed) return;
          destroyed = true;
          emitter.emit("destroyed");
        },
        canGoBack: () => false,
        canGoForward: () => false,
        setZoomFactor() {},
        getZoomFactor: () => 1,
        focus() {},
      };
    }
    setBounds() {}
    setVisible() {}
    setBorderRadius() {}
  }

  const app = {
    on: (ev, fn) => appEvents.on(ev, fn),
    getPath(name) {
      if (name === "userData") return userDataDir;
      return userDataDir;
    },
    quit() {},
    simulateProxyLogin(webContents, host, port) {
      let result = null;
      const event = {
        prevented: false,
        preventDefault() {
          this.prevented = true;
        },
      };
      appEvents.emit("login", event, webContents, {}, { isProxy: true, host, port }, (username, password) => {
        result = { username, password, prevented: event.prevented };
      });
      return result;
    },
  };

  return {
    app,
    session: {
      fromPartition: (partition) => getOrCreateSession(partition),
    },
    WebContentsView: FakeWebContentsView,
    sessions,
    net: null,
    nativeImage: null,
  };
}

function makeManagerHarness(
  t,
  {
    onNativeAction = () => {},
    onStateChange = () => {},
    onDiagnostic = () => {},
    bootLocale = null,
    maxTabs = undefined,
    broadcastCoalesceMs = undefined,
    emulationOverride = null,
    initialPolicy = undefined,
    electronOverrides = {},
    precreateStateDirs = [],
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "ladybox-bm-test-"));
  const stateDir = join(root, "state");
  const userDataDir = join(root, "userData");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  for (const rel of precreateStateDirs) {
    mkdirSync(join(stateDir, rel), { recursive: true });
  }
  const fakeElectron = Object.assign(createFakeElectron(userDataDir), electronOverrides);
  const attachedEmulation = [];
  const emulationEvents = [];
  const fakeEmulation = emulationOverride || {
    async attach(wc, policy, opts = {}) {
      attachedEmulation.push({
        wcId: wc.id,
        accountId: opts?.accountId || policy.account_id,
        timezone: policy.timezone,
        language: policy.language,
        suspended: Boolean(opts?.suspended),
      });
      emulationEvents.push({ type: "attach", wcId: wc.id, suspended: Boolean(opts?.suspended) });
    },
    suspendForAuth(wc) {
      emulationEvents.push({ type: "suspend", wcId: wc.id });
    },
    async resumeFromAuth(wc) {
      emulationEvents.push({ type: "resume", wcId: wc.id });
    },
    detach(wc) {
      emulationEvents.push({ type: "detach", wcId: wc?.id });
    },
    async updatePolicy() {},
  };
  const fakeDownloads = {
    attachSession() {},
    setDownloadsDir() {},
    snapshot: () => [],
    cancelAll() {},
    retry: () => ({ ok: true }),
  };
  const fakeExtensions = {
    async restoreForSession() {},
    async request() {
      return { extensions: [] };
    },
    async upload() {
      return { ok: true };
    },
  };
  const bm = new HostBrowserManager({
    stateDir,
    userDataDir,
    electron: fakeElectron,
    emulation: fakeEmulation,
    downloads: fakeDownloads,
    extensions: fakeExtensions,
    getMainWindow: () => null,
    getHostControlPort: () => 19999,
    onNativeAction,
    onStateChange,
    onDiagnostic,
    bootLocale,
    ...(initialPolicy !== undefined ? { initialPolicy } : {}),
    ...(maxTabs !== undefined ? { maxTabs } : {}),
    ...(broadcastCoalesceMs !== undefined ? { broadcastCoalesceMs } : {}),
  });
  t.after(() => {
    bm.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  return { bm, fakeElectron, stateDir, userDataDir, attachedEmulation, emulationEvents };
}

test("openLogin reuses persistent account partition across OAuth and preserves cookies on finishLogin", async (t) => {
  const { bm, fakeElectron } = makeManagerHarness(t);
  const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa";

  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "secret-proxy-token",
    egress_open: true,
    timezone: "America/Los_Angeles",
    language: "en-US",
  });

  // Initial normal browsing tab on Account A (e.g. user logged into claude.ai).
  const normalTab = await bm.newTab("https://claude.ai/chats", false);
  const acctPartition = partitionForAccount(acctA);
  const acctSes = fakeElectron.sessions.get(acctPartition);
  assert.ok(acctSes, "expected persistent partition for Account A");

  // Trigger OAuth login for Account A: must open inside the SAME persistent partition.
  const loginId = "111111111111111111111111";
  const oauthRes = await bm.openLogin(
    loginId,
    "https://claude.ai/oauth/authorize?client_id=claude-code&state=secret-state",
    acctA,
  );
  const oauthTab = bm.tabs.get(oauthRes.id);
  assert.ok(oauthTab);
  assert.equal(oauthTab.partition, acctPartition);
  assert.equal(oauthTab.persistentAccount, true);
  assert.equal(oauthTab.meta.kind, "account");
  assert.equal(oauthTab.meta.accountId, acctA);

  // Proxy authentication for the OAuth tab authenticates as Account A (never an unmapped login:* user).
  const auth = fakeElectron.app.simulateProxyLogin(oauthTab.wc, "127.0.0.1", 54321);
  assert.deepEqual(auth, {
    username: acctA,
    password: "secret-proxy-token",
    prevented: true,
  });

  // Public tab state redacts OAuth query parameters to origin and shows title "账号授权".
  const pubDuring = bm.publicState();
  const pubOauth = pubDuring.tabs.find((item) => item.id === oauthRes.id);
  assert.equal(pubOauth.title, "账号授权");
  assert.equal(pubOauth.url, "https://claude.ai");

  // Reset closeAllConnections counter from initial applyRuntimePolicy before finishing OAuth.
  const closesBeforeFinish = acctSes.closeConnectionsCalls;

  // Finishing OAuth closes ONLY the OAuth tab; storage & connections in Account A stay intact!
  await bm.finishLogin(loginId);
  assert.equal(bm.tabs.has(oauthRes.id), false);
  assert.equal(bm.tabs.has(normalTab.id), true);
  assert.equal(bm.activeId, normalTab.id, "closing OAuth tab should restore Account A's active tab");
  assert.equal(acctSes.clearStorageCalls, 0, "persistent account storage MUST NOT be cleared on finishLogin");
  assert.equal(
    acctSes.closeConnectionsCalls,
    closesBeforeFinish,
    "persistent account connections MUST NOT be severed on finishLogin",
  );
  assert.equal(
    bm.configuredSessions.has(acctPartition),
    true,
    "persistent account session must stay configured after finishLogin",
  );
});

test("cross-account OAuth login isolates Account B from active Account A and cleanupAccount wipes cancelled drafts", async (t) => {
  const { bm, fakeElectron, userDataDir } = makeManagerHarness(t);
  const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const acctB = "bbbbbbbbbbbbbbbbbbbbbbbb";

  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-xyz",
    egress_open: true,
  });

  const tabA = bm._tabsForActiveAccount()[0];
  assert.ok(tabA);

  // While Account A is active in the browser, start OAuth login for brand-new Account B.
  const loginB = await bm.openLogin(
    acctB,
    "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fcallback",
    acctB,
  );
  const tabB = bm.tabs.get(loginB.id);
  assert.equal(tabB.partition, partitionForAccount(acctB));
  assert.notEqual(tabB.partition, tabA.partition);

  // Account B's OAuth tab authenticates to HostBrowserProxy strictly as acctB (routing to acctB's exit node & netns).
  const authB = fakeElectron.app.simulateProxyLogin(tabB.wc, "127.0.0.1", 54321);
  assert.equal(authB.username, acctB);

  // While open, the OAuth tab is visible in publicState() so the user can complete authorization,
  // and cannot be split-viewed with Account A's tab because their partitions differ.
  assert.equal(bm.activeId, loginB.id);
  assert.ok(bm.publicState().tabs.some((item) => item.id === loginB.id));
  await assert.rejects(() => bm.setSplit({ left: tabA.id, right: loginB.id, id: loginB.id }), /不同浏览会话不能分屏/);

  // Simulate on-disk Chromium Partition directory for draft Account B, then cancel/cleanup Account B.
  const partDirB = join(userDataDir, "Partitions", `ladybox-acct-${acctB}`);
  mkdirSync(partDirB, { recursive: true });
  writeFileSync(join(partDirB, "Cookies"), "draft-cookie");

  await bm.cleanupAccount(acctB);
  const sesB = fakeElectron.sessions.get(partitionForAccount(acctB));
  assert.equal(bm.tabs.has(loginB.id), false);
  assert.equal(bm.loginSessions.has(acctB), false);
  assert.equal(bm.configuredSessions.has(partitionForAccount(acctB)), false);
  assert.equal(sesB.clearStorageCalls, 1);
  assert.equal(sesB.clearCacheCalls, 1);
  assert.equal(existsSync(partDirB), false);

  // Account A remains untouched and active.
  const sesA = fakeElectron.sessions.get(partitionForAccount(acctA));
  assert.equal(sesA.clearStorageCalls, 0);
  assert.equal(bm.activeId, tabA.id);
});

test("unscoped fallback login still uses ephemeral partitionForLogin and wipes storage on finishLogin", async (t) => {
  const { bm, fakeElectron } = makeManagerHarness(t);
  await bm.applyRuntimePolicy({
    account_id: "default",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-ephemeral",
    egress_open: true,
  });

  // Unscoped desktop sentinel without account_id stays ephemeral.
  const res = await bm.openLogin(DESKTOP_LOGIN_SENTINEL, "https://claude.ai/oauth/authorize?state=ephemeral");
  const tab = bm.tabs.get(res.id);
  const expectedPartition = partitionForLogin(DESKTOP_LOGIN_SENTINEL);
  assert.equal(tab.partition, expectedPartition);
  assert.equal(tab.persistentAccount, false);
  assert.equal(tab.meta.kind, "login");

  const auth = fakeElectron.app.simulateProxyLogin(tab.wc, "127.0.0.1", 54321);
  assert.equal(auth.username, `login:${DESKTOP_LOGIN_SENTINEL}`);

  const ephSes = fakeElectron.sessions.get(expectedPartition);
  await bm.finishLogin(DESKTOP_LOGIN_SENTINEL);
  assert.equal(ephSes.closeConnectionsCalls, 1);
  assert.equal(ephSes.clearStorageCalls, 1);
  assert.equal(bm.configuredSessions.has(expectedPartition), false);
  assert.equal( fakeElectron.sessions.get(partitionForAccount("default")).clearStorageCalls, 0 );
});

test("captureFeedback records bounded console warnings/errors + did-fail-load, strips internal/secret URLs, and blocks OAuth/settings/cross-account tabs", async (t) => {
  const { bm } = makeManagerHarness(t);
  const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const acctB = "bbbbbbbbbbbbbbbbbbbbbbbb";

  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-cap",
    egress_open: true,
  });
  await bm.setBounds({ x: 0, y: 0, width: 1440, height: 900 });

  const devTabRes = await bm.newTab("http://localhost:3000/app?token=super-secret&tab=1", false);
  const devTab = bm.tabs.get(devTabRes.id);
  devTab.wc.emit("page-title-updated", {}, "Local App");

  // Info/debug messages are ignored; warning/error (both Electron 45 object event and legacy args) are recorded.
  devTab.wc.emit("console-message", { level: "info", message: "benign log", lineNumber: 1, sourceId: "http://localhost:3000/main.js" });
  for (let i = 1; i <= 55; i++) {
    devTab.wc.emit("console-message", {
      level: i % 2 === 0 ? "warning" : "error",
      message: `Issue #${i}`,
      lineNumber: i,
      sourceId: i === 55 ? "chrome-extension://abcdef/inject.js" : "http://localhost:3000/src/App.tsx?api_key=secret123",
    });
  }
  // Benign ERR_ABORTED (-3) is ignored; real load error is captured.
  devTab.wc.emit("did-fail-load", {}, -3, "ERR_ABORTED", "http://localhost:3000/aborted", true);
  devTab.wc.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "http://localhost:3000/api/data?code=secretcode", false);

  const feedback = await bm.captureFeedback({ tab_id: devTabRes.id });
  assert.ok(feedback.png_base64.length > 0);
  assert.equal(feedback.url, "http://localhost:3000/app?token=[REDACTED]&tab=1");
  assert.equal(feedback.title, "Local App");
  assert.deepEqual(feedback.viewport, { width: 1440, height: 900 });
  assert.equal(feedback.console_errors.length, 50, "ring buffer must cap at 50 entries");
  // Oldest 6 (Issues #1..#6) evicted after 55 console + 1 did-fail-load = 56 total.
  assert.equal(feedback.console_errors[0].message, "Issue #7");
  // Issue #55 had chrome-extension:// source -> stripped to "".
  const extEntry = feedback.console_errors[feedback.console_errors.length - 2];
  assert.equal(extEntry.message, "Issue #55");
  assert.equal(extEntry.source, "");
  // Issue #54 had ?api_key=secret123 -> redacted in source.
  const appEntry = feedback.console_errors[feedback.console_errors.length - 3];
  assert.equal(appEntry.source, "http://localhost:3000/src/App.tsx?api_key=[REDACTED]");
  // Last entry is did-fail-load with ?code= redacted.
  const loadEntry = feedback.console_errors[feedback.console_errors.length - 1];
  assert.equal(loadEntry.level, "error");
  assert.match(loadEntry.message, /ERR_CONNECTION_REFUSED/);
  assert.equal(loadEntry.source, "http://localhost:3000/api/data?code=[REDACTED]");

  // Settings tab and OAuth login tab must refuse screenshot capture.
  const settingsTab = await bm.openBrowserSettings("privacy");
  await assert.rejects(() => bm.captureFeedback({ tab_id: settingsTab.id }), /设置页不支持截图反馈/);

  const oauthTab = await bm.openLogin(acctA, "https://claude.ai/oauth/authorize?state=s1", acctA);
  await assert.rejects(() => bm.captureFeedback({ tab_id: oauthTab.id }), /账号授权页不支持截图反馈/);
  await bm.finishLogin(acctA);

  // Switch active account to acctB: acctB must NOT be able to capture acctA's background tab.
  await bm.applyRuntimePolicy({
    account_id: acctB,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-cap",
    egress_open: true,
  });
  await assert.rejects(() => bm.captureFeedback({ tab_id: devTabRes.id }), /Tab no longer exists/);
});

test("handleCookies supports session-level normal/private queries without tab URL collisions and stopTab stops active navigation", async (t) => {
  const { bm, fakeElectron } = makeManagerHarness(t);
  await bm.applyRuntimePolicy({
    account_id: "default",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-cookies",
    egress_open: true,
  });

  const normalSes = fakeElectron.sessions.get(partitionForAccount("default"));
  normalSes.cookieJar.push({
    name: "sid",
    value: "secret-123",
    domain: ".claude.ai",
    path: "/",
    session: true,
    secure: true,
    httpOnly: true,
    sameSite: "lax",
  });

  // Session-level normal cookies work even if URL is empty or no settings tab exists.
  const listed = await bm.handleCookies({
    id: "__session__:normal",
    url: "",
    mode: "list",
    scope: "all",
    query: "",
    page: 0,
  });
  assert.equal(listed.total, 1);
  assert.equal(listed.incognito, false);
  assert.equal(listed.cookies[0].name, "sid");

  // Private session without any open incognito tab returns clean empty list instead of throwing 400.
  const emptyPrivate = await bm.handleCookies({
    id: "__session__:private",
    mode: "list",
    scope: "all",
    query: "",
    page: 0,
  });
  assert.equal(emptyPrivate.total, 0);
  assert.equal(emptyPrivate.incognito, true);
  assert.deepEqual(emptyPrivate.cookies, []);

  // Tab-scoped call with empty url string (from Go JSON omitempty / legacy payload) succeeds.
  const tab = bm._tabsForActiveAccount()[0];
  const viaTab = await bm.handleCookies({
    id: tab.id,
    url: "",
    mode: "list",
    scope: "all",
    query: "",
    page: 0,
  });
  assert.equal(viaTab.total, 1);

  // stopTab invokes webContents.stop() cleanly.
  await bm.stopTab(tab.id);
  assert.equal(tab.wc.stopCalls, 1);
});

test("isolated session permissions fail-closed (require live secure non-cross-origin wc) and app.on('login') never falls back on null webContents", async (t) => {
  const { bm, fakeElectron } = makeManagerHarness(t);
  await bm.applyRuntimePolicy({
    account_id: "aaaaaaaaaaaaaaaaaaaaaaaa",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-perm",
    egress_open: true,
    allowed_local_ports: [3000],
    workbench_port: 17777,
    ide_port: 18443,
  });

  const ses = fakeElectron.sessions.get(partitionForAccount("aaaaaaaaaaaaaaaaaaaaaaaa"));
  assert.ok(ses.permissionRequestHandler);
  assert.ok(ses.permissionCheckHandler);

  const checkReq = (wc, perm, details) => {
    let granted = null;
    ses.permissionRequestHandler(
      wc,
      perm,
      (ok) => {
        granted = ok;
      },
      details,
    );
    return granted;
  };
  const makeWc = (url, overrides = {}) => ({
    session: ses,
    isDestroyed: () => false,
    getURL: () => url,
    ...overrides,
  });

  const secureWc = makeWc("https://claude.ai/chats");
  const allowedLocalWc = makeWc("http://127.0.0.1:3000/app");
  const blockedLocalWc = makeWc("http://127.0.0.1:4000/app");
  const workbenchWc = makeWc("http://127.0.0.1:17777/");
  const httpWc = makeWc("http://example.com/");
  const aboutWc = makeWc("about:blank");
  const dataWc = makeWc("data:text/html,<h1>x</h1>");
  const fileWc = makeWc("file:///etc/passwd");
  const destroyedWc = makeWc("https://claude.ai/chats", { isDestroyed: () => true });
  const foreignSesWc = makeWc("https://claude.ai/chats", { session: {} });

  // Null / destroyed / mismatched-session WebContents MUST fail closed even for allowlisted permissions
  for (const perm of ["clipboard-sanitized-write", "fullscreen", "pointerLock", "mediaKeySystem"]) {
    assert.equal(checkReq(null, perm), false, `null wc must deny ${perm}`);
    assert.equal(ses.permissionCheckHandler(null, perm, "https://claude.ai"), false, `check null wc must deny ${perm}`);
    assert.equal(checkReq(destroyedWc, perm), false, `destroyed wc must deny ${perm}`);
    assert.equal(checkReq(foreignSesWc, perm), false, `foreign session wc must deny ${perm}`);
  }

  // Sensitive and unknown permissions MUST fail closed even on secure https: origins
  for (const denied of [
    "clipboard-read",
    "media",
    "geolocation",
    "notifications",
    "openExternal",
    "hid",
    "usb",
    "display-capture",
    "unknown-future-permission",
  ]) {
    assert.equal(
      checkReq(secureWc, denied, { requestingUrl: "https://claude.ai/chats", isMainFrame: true }),
      false,
      `request handler must deny ${denied}`,
    );
    assert.equal(
      ses.permissionCheckHandler(secureWc, denied, "https://claude.ai"),
      false,
      `check handler must deny ${denied}`,
    );
  }

  // Allowlisted permissions pass on secure https: and explicitly allowed local dev port (same-origin)
  for (const allowed of ["clipboard-sanitized-write", "fullscreen", "pointerLock", "mediaKeySystem"]) {
    assert.equal(
      checkReq(secureWc, allowed, { requestingUrl: "https://claude.ai/chats", isMainFrame: true }),
      true,
      `request handler must allow ${allowed} on https:`,
    );
    assert.equal(
      ses.permissionCheckHandler(secureWc, allowed, "https://claude.ai"),
      true,
      `check handler must allow ${allowed} on https:`,
    );
    assert.equal(
      checkReq(allowedLocalWc, allowed, { requestingUrl: "http://127.0.0.1:3000/app", isMainFrame: true }),
      true,
      `request handler must allow ${allowed} on allowed local dev port`,
    );
    assert.equal(
      ses.permissionCheckHandler(allowedLocalWc, allowed, "http://127.0.0.1:3000"),
      true,
      `check handler must allow ${allowed} on allowed local dev port`,
    );
    // Same-origin subframe on https: is allowed
    assert.equal(
      checkReq(secureWc, allowed, { requestingUrl: "https://claude.ai/embed", isMainFrame: false }),
      true,
      `same-origin https subframe must allow ${allowed}`,
    );
  }

  // Insecure HTTP, unapproved local ports, host ports, about:/data:/file:, and cross-origin/opaque subframes MUST fail closed
  for (const perm of ["clipboard-sanitized-write", "pointerLock", "mediaKeySystem", "fullscreen"]) {
    for (const badWc of [httpWc, aboutWc, dataWc, fileWc, blockedLocalWc, workbenchWc]) {
      assert.equal(
        checkReq(badWc, perm, { requestingUrl: badWc.getURL(), isMainFrame: true }),
        false,
        `must deny ${perm} for ${badWc.getURL()}`,
      );
      assert.equal(
        ses.permissionCheckHandler(badWc, perm, badWc.getURL()),
        false,
        `check must deny ${perm} for ${badWc.getURL()}`,
      );
    }
    // Cross-origin subframe
    assert.equal(
      checkReq(secureWc, perm, { requestingUrl: "https://tracker.evil.com/frame", isMainFrame: false }),
      false,
      `cross-origin subframe must deny ${perm}`,
    );
    assert.equal(
      ses.permissionCheckHandler(secureWc, perm, "https://tracker.evil.com", { isMainFrame: false }),
      false,
      `check cross-origin subframe must deny ${perm}`,
    );
    // Subframe without requestingUrl / opaque origin
    assert.equal(
      checkReq(secureWc, perm, { isMainFrame: false }),
      false,
      `subframe missing requestingUrl must deny ${perm}`,
    );
    assert.equal(
      ses.permissionCheckHandler(secureWc, perm, "null", { isMainFrame: false }),
      false,
      `opaque sandboxed subframe must deny ${perm}`,
    );
  }

  // app.on('login') with webContents === null MUST fail closed (no fallback to active account exit)
  const nullAuth = fakeElectron.app.simulateProxyLogin(null, "127.0.0.1", 54321);
  assert.deepEqual(nullAuth, { username: undefined, password: undefined, prevented: true });

  // Untracked webContents (e.g. defaultSession) MUST also fail closed
  const untrackedAuth = fakeElectron.app.simulateProxyLogin({ id: 999999, session: {} }, "127.0.0.1", 54321);
  assert.deepEqual(untrackedAuth, { username: undefined, password: undefined, prevented: true });
});

test("HostBrowserManager enforces max tab cap and standardizes ladybox://settings# with cage://settings# alias", async (t) => {
  const { bm } = makeManagerHarness(t, { maxTabs: 3 });
  await bm.applyRuntimePolicy({
    account_id: "default",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-cap",
    egress_open: true,
  });

  // Tab 1 created automatically by applyRuntimePolicy
  assert.equal(bm.tabs.size, 1);
  const tab2 = await bm.newTab("https://example.com/2", false);
  assert.equal(bm.tabs.size, 2);

  // Legacy cage://settings#privacy opens canonical ladybox://settings#privacy (tab 3)
  const settingsRes = await bm.newTab("cage://settings#privacy", false);
  assert.equal(settingsRes.kind, "browser-settings");
  assert.equal(settingsRes.url, "ladybox://settings#privacy");
  assert.equal(bm.tabs.size, 3);

  // 4th tab exceeds maxTabs=3 and must be rejected
  await assert.rejects(() => bm.newTab("https://example.com/4", false), /标签页数量已达上限/);

  // Popup at cap must also be denied without exceeding cap
  const t2 = bm.tabs.get(tab2.id);
  const popupResult = t2.wc.triggerPopup("https://example.com/popup");
  assert.deepEqual(popupResult, { action: "deny" });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bm.tabs.size, 3);

  // Navigating to ladybox://settings#about or legacy cage://settings#extensions updates existing settings tab
  await bm.navigateTab(tab2.id, "ladybox://settings#about");
  assert.equal(bm.tabs.get(settingsRes.id).url, "ladybox://settings#about");
  await bm.navigateTab(tab2.id, "cage://settings#extensions");
  assert.equal(bm.tabs.get(settingsRes.id).url, "ladybox://settings#extensions");

  // Homepage still rejects settings URLs
  await assert.rejects(() => bm.setHomepage("ladybox://settings#general"), /HTTP\(S\)/);
});

test("external site favicons are fetched strictly through isolated tab session and encoded to data:image/png;base64", async (t) => {
  const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const requests = [];
  let responseMode = "png";

  const fakeNet = {
    request(opts) {
      const req = new EventEmitter();
      req.aborted = false;
      req.abort = () => {
        req.aborted = true;
      };
      req.followRedirect = () => {
        req.followed = true;
      };
      req.end = () => {
        const entry = { opts, auth: null, req };
        requests.push(entry);
        queueMicrotask(() => {
          // Simulate proxy 407 auth challenge to verify per-request isolated account credentials
          req.emit("login", { isProxy: true, host: "127.0.0.1", port: 54321 }, (user, pass) => {
            entry.auth = { user, pass };
          });
          if (responseMode === "redirect-loopback") {
            req.emit("redirect", 302, "GET", "http://127.0.0.1:17777/secret.png");
            return;
          }
          const res = new EventEmitter();
          res.statusCode = 200;
          res.resume = () => {};
          if (responseMode === "svg-disguised") {
            res.headers = { "content-type": "image/png" };
            req.emit("response", res);
            res.emit("data", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
            res.emit("end");
            return;
          }
          res.headers = { "content-type": "image/png" };
          req.emit("response", res);
          res.emit("data", PNG_1X1);
          res.emit("end");
        });
      };
      return req;
    },
  };

  const fakeNativeImage = {
    createFromBuffer(buf) {
      const isPng = buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return {
        isEmpty: () => !isPng,
        resize: () => ({ toPNG: () => PNG_1X1 }),
        toPNG: () => PNG_1X1,
      };
    },
  };

  const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const { bm } = makeManagerHarness(t, {
    electronOverrides: { net: fakeNet, nativeImage: fakeNativeImage },
  });

  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-fav",
    egress_open: true,
  });

  const tabRes = await bm.newTab("https://example.com/", false);
  const tab = bm.tabs.get(tabRes.id);

  // 1. SVG URL skipped, PNG fetched strictly via tab.wc.session with acctA proxy credentials -> PNG data URL
  tab.wc.emit("page-favicon-updated", {}, [
    "https://example.com/icon.svg",
    "https://cdn.example.com/favicon.png",
  ]);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].opts.url, "https://cdn.example.com/favicon.png");
  assert.equal(requests[0].opts.session, tab.wc.session);
  assert.equal(requests[0].opts.credentials, "omit");
  assert.deepEqual(requests[0].auth, { user: acctA, pass: "tok-fav" });
  assert.match(tab.favicon, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
  assert.ok(!tab.favicon.startsWith("http"));

  // 2. Disguised SVG payload is rejected and never exposed
  tab.favicon = "";
  responseMode = "svg-disguised";
  tab.wc.emit("page-favicon-updated", {}, ["https://evil.example/fake.png"]);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(tab.favicon, "");

  // 3. Redirect to host loopback is aborted
  responseMode = "redirect-loopback";
  tab.wc.emit("page-favicon-updated", {}, ["https://evil.example/redir.png"]);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(requests.at(-1).req.aborted, true);
  assert.equal(tab.favicon, "");

  // 4. When egress is closed, no favicon network request is sent at all
  const countBeforeClosed = requests.length;
  responseMode = "png";
  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-fav",
    egress_open: false,
  });
  tab.wc.emit("page-favicon-updated", {}, ["https://example.com/favicon.png"]);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(requests.length, countBeforeClosed);
  assert.equal(tab.favicon, "");
});

test("sensitive auth URLs emit secure-login-recommended, suspend/resume CDP, and recursively bound non-sensitive OAuth popups", async (t) => {
  const stateEvents = [];
  const { bm, fakeElectron, attachedEmulation, emulationEvents } = makeManagerHarness(t, {
    onStateChange: (evt) => stateEvents.push(evt),
  });
  const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa";

  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-auth",
    egress_open: true,
    timezone: "America/Los_Angeles",
  });

  // 1. Opening a tab directly to a sensitive Google auth URL attaches with { suspended: true }
  const authTabRes = await bm.newTab("https://accounts.google.com/v3/signin/identifier", false);
  const authTab = bm.tabs.get(authTabRes.id);
  const authAttach = attachedEmulation.find((a) => a.wcId === authTab.wc.id);
  assert.equal(authAttach?.suspended, true, "sensitive initial tab URL must attach CDP suspended");

  // Subframe navigation to non-sensitive URL must NOT prematurely resume CDP
  emulationEvents.length = 0;
  authTab.wc.emit("did-navigate-in-page", {}, "https://gstatic.com/iframe", false);
  assert.equal(emulationEvents.some((e) => e.type === "resume"), false);

  // Main-frame navigation leaving sensitive auth resumes CDP
  authTab.wc.emit("did-navigate", {}, "https://claude.ai/chats");
  assert.equal(emulationEvents.some((e) => e.type === "resume" && e.wcId === authTab.wc.id), true);

  // Sensitive Google OAuth popup from a tab MUST be denied and emit secure-login-recommended (never external browser)
  stateEvents.length = 0;
  const googlePopupRes = authTab.wc.triggerPopup("https://accounts.google.com/o/oauth2/v2/auth");
  assert.deepEqual(googlePopupRes, { action: "deny" });
  assert.deepEqual(stateEvents.at(-1), {
    type: "secure-login-recommended",
    url: "https://claude.ai/chats",
    accountId: acctA,
    reason: "google_oauth_popup",
  });

  // Navigating back into sensitive auth via will-navigate / did-start-navigation / did-redirect-navigation suspends CDP
  for (const ev of ["will-navigate", "did-start-navigation", "did-redirect-navigation", "did-navigate-in-page"]) {
    emulationEvents.length = 0;
    if (ev === "did-navigate-in-page") {
      authTab.wc.emit(ev, {}, "https://accounts.google.com/o/oauth2/v2/auth", true);
    } else if (ev === "will-navigate") {
      authTab.wc.emit(ev, {}, "https://accounts.google.com/o/oauth2/v2/auth");
    } else {
      authTab.wc.emit(ev, {}, "https://accounts.google.com/o/oauth2/v2/auth", false, true);
    }
    assert.equal(
      emulationEvents.some((e) => e.type === "suspend" && e.wcId === authTab.wc.id),
      true,
      `${ev} entering sensitive auth must suspend CDP`,
    );
  }
  // Main tab directly hitting Google sign-in rejected also emits secure-login-recommended
  stateEvents.length = 0;
  authTab.wc.emit("did-navigate", {}, "https://accounts.google.com/v3/signin/rejected?hl=en");
  assert.deepEqual(stateEvents.at(-1), {
    type: "secure-login-recommended",
    url: "https://accounts.google.com/v3/signin/rejected?hl=en",
    accountId: acctA,
    reason: "google_signin_rejected",
  });
  authTab.wc.emit("did-navigate", {}, "https://claude.ai/login");

  // 2. Recursive OAuth popup lifecycle (level-1 -> level-2 nested non-sensitive popup, plus Google rejection)
  const makeFakePopupWin = (wcId, initialUrl) => {
    const emitter = new EventEmitter();
    let destroyed = false;
    let windowOpenHandler = null;
    let url = initialUrl;
    const popupWc = {
      id: wcId,
      session: authTab.wc.session,
      getURL: () => url,
      on: (ev, fn) => emitter.on(ev, fn),
      once: (ev, fn) => emitter.once(ev, fn),
      emit: (ev, ...args) => {
        if ((ev === "did-navigate" || ev === "did-navigate-in-page") && typeof args[1] === "string") {
          url = args[1];
        }
        return emitter.emit(ev, ...args);
      },
      setWindowOpenHandler(fn) {
        windowOpenHandler = fn;
      },
      triggerPopup(u) {
        return windowOpenHandler ? windowOpenHandler({ url: u }) : null;
      },
      isDestroyed: () => destroyed,
    };
    const win = {
      webContents: popupWc,
      destroyed: false,
      isDestroyed: () => win.destroyed,
      close() {
        win.destroy();
      },
      destroy() {
        if (win.destroyed) return;
        win.destroyed = true;
        destroyed = true;
        emitter.emit("destroyed");
      },
    };
    return win;
  };

  // Level-1 popup opens to Auth0 (not sensitive -> attached active), then redirects to Google -> suspended
  const level1Open = authTab.wc.triggerPopup("https://auth0.com/authorize?client_id=1");
  assert.equal(level1Open.action, "allow");
  const popup1Win = makeFakePopupWin(9001, "https://auth0.com/authorize?client_id=1");
  emulationEvents.length = 0;
  authTab.wc.emit("did-create-window", popup1Win, { url: "https://auth0.com/authorize?client_id=1" });
  assert.equal(bm.oauthPopups.has(9001), true);
  assert.equal(bm.wcMeta.get(9001)?.accountId, acctA);
  assert.deepEqual(emulationEvents[0], { type: "attach", wcId: 9001, suspended: false });

  popup1Win.webContents.emit("did-redirect-navigation", {}, "https://accounts.google.com/o/oauth2/auth", false, true);
  assert.equal(emulationEvents.some((e) => e.type === "suspend" && e.wcId === 9001), true);

  // Nested Google Sign-In popup inside level-1 popup MUST be denied and emit secure-login-recommended
  stateEvents.length = 0;
  const nestedGoogle = popup1Win.webContents.triggerPopup("https://accounts.google.com/v3/signin/identifier");
  assert.deepEqual(nestedGoogle, { action: "deny" });
  assert.deepEqual(stateEvents.at(-1), {
    type: "secure-login-recommended",
    url: "https://claude.ai/login",
    accountId: acctA,
    reason: "google_oauth_popup",
  });

  // Level-2 nested non-sensitive OAuth popup (GitHub) is still allowed and recursively bound
  const level2Open = popup1Win.webContents.triggerPopup("https://github.com/login/oauth/authorize");
  assert.equal(level2Open.action, "allow");
  const popup2Win = makeFakePopupWin(9002, "https://github.com/login/oauth/authorize");
  emulationEvents.length = 0;
  popup1Win.webContents.emit("did-create-window", popup2Win, {
    url: "https://github.com/login/oauth/authorize",
  });
  assert.equal(bm.oauthPopups.has(9002), true, "nested level-2 OAuth popup must be tracked in oauthPopups");
  assert.equal(bm.wcMeta.get(9002)?.accountId, acctA, "nested level-2 OAuth popup must inherit wcMeta");
  assert.deepEqual(emulationEvents[0], { type: "attach", wcId: 9002, suspended: false });

  // Proxy login on level-2 popup authenticates as acctA
  const nestedProxyAuth = fakeElectron.app.simulateProxyLogin(popup2Win.webContents, "127.0.0.1", 54321);
  assert.equal(nestedProxyAuth.username, acctA);

  // If Google rejects sign-in inside popup1, close popup1 and emit google_signin_rejected
  stateEvents.length = 0;
  popup1Win.webContents.emit("did-navigate", {}, "https://accounts.google.com/v3/signin/rejected?hl=en");
  assert.equal(popup1Win.destroyed, true);
  assert.deepEqual(stateEvents.at(-1), {
    type: "secure-login-recommended",
    url: "https://claude.ai/login",
    accountId: acctA,
    reason: "google_signin_rejected",
  });

  // cleanupAccount destroys remaining level-2 popup and cleans up tracking maps
  await bm.cleanupAccount(acctA);
  assert.equal(popup2Win.destroyed, true);
  assert.equal(bm.oauthPopups.size, 0);
  assert.equal(bm.wcMeta.has(9001), false);
  assert.equal(bm.wcMeta.has(9002), false);
});

test("EmulationController attach(suspended), suspendForAuth, and resumeFromAuth toggle CDP debugger cleanly", async () => {
  const ctrl = new EmulationController({ chromeVersion: "148.0.0.0" });
  const emitter = new EventEmitter();
  const dbgEmitter = new EventEmitter();
  let attached = false;
  const commands = [];
  const wc = {
    id: 77,
    isDestroyed: () => false,
    isDevToolsOpened: () => false,
    on: (ev, fn) => emitter.on(ev, fn),
    once: (ev, fn) => emitter.once(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true;
      },
      detach: () => {
        attached = false;
        dbgEmitter.emit("detach", {}, "canceled_by_user");
      },
      on: (ev, fn) => dbgEmitter.on(ev, fn),
      off: (ev, fn) => dbgEmitter.off(ev, fn),
      sendCommand: async (method, params) => {
        commands.push({ method, params });
        return {};
      },
    },
  };
  const policy = { timezone: "America/Los_Angeles", language: "en-US", accept_languages: "en-US,en" };

  // Suspended attach keeps debugger detached
  await ctrl.attach(wc, policy, { suspended: true });
  assert.equal(attached, false);
  assert.equal(commands.length, 0);

  // Resuming attaches debugger and applies overrides
  await ctrl.resumeFromAuth(wc);
  assert.equal(attached, true);
  assert.ok(commands.some((c) => c.method === "Emulation.setTimezoneOverride"));

  // Suspending detaches debugger and prevents re-attach
  ctrl.suspendForAuth(wc);
  assert.equal(attached, false);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(attached, false, "suspended webContents must not auto-reattach CDP");

  // Resuming re-attaches cleanly
  await ctrl.resumeFromAuth(wc);
  assert.equal(attached, true);

  // Explicit detach MUST permanently stop auto-reattach even after 120ms timer or devtools-closed
  const cmdsBeforeDetach = commands.length;
  ctrl.detach(wc);
  assert.equal(attached, false);
  emitter.emit("devtools-closed");
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(attached, false, "explicitly detached webContents must never resurrect CDP after 120ms");
  assert.equal(commands.length, cmdsBeforeDetach);
});

test("HostBrowserManager coalesces high-frequency non-structural broadcastState updates while flushing structural/forced updates immediately", async (t) => {
  const { bm } = makeManagerHarness(t, { broadcastCoalesceMs: 35 });
  await bm.applyRuntimePolicy({
    account_id: "default",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-sse",
    egress_open: true,
  });

  const writes = [];
  const sseRes = new EventEmitter();
  sseRes.write = (chunk) => writes.push(chunk);
  sseRes.end = () => {};
  bm.subscribeEvents(sseRes);
  assert.equal(writes.length, 1, "initial subscribe sends snapshot immediately");
  writes.length = 0;

  const tab = bm._tabsForActiveAccount()[0];
  // Burst of rapid non-structural tab updates
  tab.wc.emit("did-start-loading");
  tab.wc.emit("page-title-updated", {}, "Title 1");
  tab.wc.emit("page-title-updated", {}, "Title 2");
  tab.wc.emit("did-navigate", {}, "https://example.com/page");
  tab.wc.emit("did-stop-loading");

  assert.equal(writes.length, 0, "high-frequency non-structural updates must be coalesced");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(writes.length, 1, "coalesced burst must flush as a single SSE payload");
  const parsed = JSON.parse(writes[0].replace(/^data:\s*/, ""));
  assert.equal(parsed.tabs[0].title, "Title 2");
  assert.equal(parsed.tabs[0].url, "https://example.com/page");
  assert.equal(parsed.tabs[0].loading, false);

  // Structural tab creation and forced broadcast flush immediately without waiting for coalesce window
  writes.length = 0;
  tab.wc.emit("page-title-updated", {}, "Pending Before Structural");
  assert.equal(writes.length, 0);
  const second = await bm.newTab("https://example.com/second", false);
  assert.equal(writes.length, 1, "structural newTab must flush immediately");
  assert.equal(JSON.parse(writes[0].replace(/^data:\s*/, "")).tabs.length, 2);

  writes.length = 0;
  await bm.closeTab(second.id);
  assert.equal(writes.length, 1, "structural closeTab must flush immediately");

  writes.length = 0;
  bm.broadcastState(false, false, { force: true });
  assert.equal(writes.length, 1, "forced broadcastState must flush immediately");
});

test("partition Preferences are atomically prewritten before fromPartition and per-account policies stay isolated on account switch", async (t) => {
  const prevTz = process.env.TZ;
  t.after(() => {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  });

  const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const acctB = "bbbbbbbbbbbbbbbbbbbbbbbb";
  const prefsObservedBeforeFromPartition = new Map();
  const realEmulation = new EmulationController({ chromeVersion: "148.0.0.0" });

  const { bm, fakeElectron, userDataDir } = makeManagerHarness(t, {
    emulationOverride: realEmulation,
  });

  // Preserve an existing custom key inside Account A's Preferences file to verify merge safety
  const partDirA = join(userDataDir, "Partitions", `ladybox-acct-${acctA}`);
  mkdirSync(partDirA, { recursive: true });
  writeFileSync(join(partDirA, "Preferences"), JSON.stringify({ custom_flag: true }), "utf8");

  // Intercept fromPartition to confirm Preferences already exists with anti-leak fields BEFORE Chromium loads it
  const origFromPartition = fakeElectron.session.fromPartition.bind(fakeElectron.session);
  fakeElectron.session.fromPartition = (partition) => {
    if (partition.startsWith("persist:")) {
      const p = join(userDataDir, "Partitions", partition.slice("persist:".length), "Preferences");
      if (existsSync(p)) {
        prefsObservedBeforeFromPartition.set(partition, JSON.parse(readFileSync(p, "utf8")));
      }
    }
    return origFromPartition(partition);
  };

  // Instrument debugger commands on created views to verify per-account CDP isolation
  const cdpByWc = new Map();
  const OrigView = fakeElectron.WebContentsView;
  fakeElectron.WebContentsView = class TrackedView extends OrigView {
    constructor(opts) {
      super(opts);
      let attached = false;
      const cmds = [];
      cdpByWc.set(this.webContents.id, cmds);
      this.webContents.isDevToolsOpened = () => false;
      this.webContents.debugger = {
        isAttached: () => attached,
        attach: () => {
          attached = true;
        },
        detach: () => {
          attached = false;
        },
        on: () => {},
        sendCommand: async (method, params) => {
          cmds.push({ method, params });
          return {};
        },
      };
    }
  };

  const basePolicies = {
    [acctA]: { timezone: "America/Los_Angeles", language: "en-US", accept_languages: "en-US,en" },
    [acctB]: { timezone: "Asia/Tokyo", language: "ja-JP", accept_languages: "ja-JP,ja,en-US,en" },
  };

  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-iso",
    egress_open: true,
    timezone: "UTC",
    language: "en-US",
    account_policies: basePolicies,
  });

  const partA = partitionForAccount(acctA);
  const preA = prefsObservedBeforeFromPartition.get(partA);
  assert.ok(preA, "Preferences must be prewritten BEFORE session.fromPartition()");
  assert.equal(preA.custom_flag, true);
  assert.equal(preA.intl.accept_languages, "en-US,en");
  assert.equal(preA.intl.selected_languages, "en-US,en");
  assert.equal(preA.translate.enabled, false);
  assert.deepEqual(preA.spellcheck.dictionaries, []);
  assert.equal(preA.credentials_enable_service, false);
  assert.equal(preA.profile.password_manager_enabled, false);
  assert.equal(process.env.TZ, "America/Los_Angeles");

  const sesA = fakeElectron.sessions.get(partA);
  const tabA = bm._tabsForActiveAccount()[0];
  const closesABeforeSwitch = sesA.closeConnectionsCalls;

  const inspectAcceptLanguage = (ses) => {
    let out = null;
    ses.beforeSendHeadersHook({ requestHeaders: { "Accept-Language": "zh-CN" } }, (res) => {
      out = res.requestHeaders["Accept-Language"];
    });
    return out;
  };
  assert.equal(inspectAcceptLanguage(sesA), "en-US,en;q=0.9");

  // Switch active account from A -> B
  await bm.applyRuntimePolicy({
    account_id: acctB,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-iso",
    egress_open: true,
    timezone: "UTC",
    language: "en-US",
    account_policies: basePolicies,
  });

  const partB = partitionForAccount(acctB);
  const sesB = fakeElectron.sessions.get(partB);
  const preB = prefsObservedBeforeFromPartition.get(partB);
  assert.equal(preB?.intl?.accept_languages, "ja-JP,ja,en-US,en");
  assert.equal(process.env.TZ, "Asia/Tokyo", "switching active account must synchronize process.env.TZ");

  // Background Account A MUST NOT have connections severed or headers/CDP polluted by Account B
  assert.equal(
    sesA.closeConnectionsCalls,
    closesABeforeSwitch,
    "switching active account must not sever unchanged background Account A connections",
  );
  assert.equal(inspectAcceptLanguage(sesA), "en-US,en;q=0.9");
  assert.equal(inspectAcceptLanguage(sesB), "ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7");

  const tabACmds = cdpByWc.get(tabA.wc.id) || [];
  assert.equal(
    tabACmds.some((c) => c.method === "Emulation.setTimezoneOverride" && c.params?.timezoneId === "Asia/Tokyo"),
    false,
    "Account A's EmulationController must never receive Account B's timezone",
  );

  // Updating Account A's own language updates ONLY Account A's Preferences, UA, connections, and CDP
  const closesBBeforeAUpdate = sesB.closeConnectionsCalls;
  await bm.applyRuntimePolicy({
    account_id: acctB,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-iso",
    egress_open: true,
    timezone: "UTC",
    language: "en-US",
    account_policies: {
      [acctA]: { timezone: "Europe/Paris", language: "fr-FR", accept_languages: "fr-FR,fr,en-US,en" },
      [acctB]: basePolicies[acctB],
    },
  });
  assert.equal(sesA.closeConnectionsCalls, closesABeforeSwitch + 1);
  assert.equal(sesB.closeConnectionsCalls, closesBBeforeAUpdate);
  assert.equal(inspectAcceptLanguage(sesA), "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7");
  assert.equal(inspectAcceptLanguage(sesB), "ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7");
  const updatedPrefsA = JSON.parse(readFileSync(join(partDirA, "Preferences"), "utf8"));
  assert.equal(updatedPrefsA.intl.accept_languages, "fr-FR,fr,en-US,en");
  assert.equal(
    tabACmds.some((c) => c.method === "Emulation.setTimezoneOverride" && c.params?.timezoneId === "Europe/Paris"),
    true,
  );

  // cleanupAccount removes stale account_policies entry for deleted account
  await bm.cleanupAccount(acctA);
  assert.equal(acctA in bm.policy.account_policies, false);

  // Synchronizing process.env.TZ repairs drift even when timezone equals prev.timezone
  process.env.TZ = "UTC";
  await bm.applyRuntimePolicy({
    account_id: acctB,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-iso",
    egress_open: true,
  });
  assert.equal(process.env.TZ, "Asia/Tokyo", "process.env.TZ must resync even when policy timezone did not change");
});

test("legacy external browser directory is silently removed on startup, cleanupAccount, and shutdown, favicon decode reuses one locked session, and shouldAutoAttachEmulation excludes audit & utility partitions", async (t) => {
  const legacyDirName = ["isolated", "chrome"].join("-");
  let tabJsInjected = false;
  let utilityWindowCreated = 0;

  const PNG_1X1_URL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  class FakeUtilityBrowserWindow {
    constructor() {
      utilityWindowCreated += 1;
      this.destroyed = false;
      this.webContents = {
        executeJavaScript: async () => PNG_1X1_URL,
      };
    }
    async loadURL() {}
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  }

  const fakeNativeImageEmpty = {
    createFromBuffer() {
      return { isEmpty: () => true };
    },
  };

  const { bm, fakeElectron, stateDir } = makeManagerHarness(t, {
    precreateStateDirs: [legacyDirName],
    electronOverrides: {
      BrowserWindow: FakeUtilityBrowserWindow,
      nativeImage: fakeNativeImageEmpty,
    },
  });

  // 1. Removed on startup
  const legacyPath = join(stateDir, legacyDirName);
  assert.equal(existsSync(legacyPath), false, "legacy external browser directory must be cleaned on startup");

  // 2. Removed on cleanupAccount
  mkdirSync(join(legacyPath, "default"), { recursive: true });
  await bm.cleanupAccount("default");
  assert.equal(existsSync(legacyPath), false, "legacy external browser directory must be cleaned on cleanupAccount");

  // 3. Favicon fallback decodes in utility BrowserWindow reusing a single locked partition (zero session leak)
  await bm.applyRuntimePolicy({
    account_id: "default",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-util",
    egress_open: true,
  });
  const tab = bm._tabsForActiveAccount()[0];
  tab.wc.executeJavaScript = async () => {
    tabJsInjected = true;
    return PNG_1X1_URL;
  };
  const encoded1 = await bm._encodeFaviconBufferToPngDataUrl(tab, Buffer.from([0x00, 0x00, 0x01, 0x00]), "image/x-icon");
  const encoded2 = await bm._encodeFaviconBufferToPngDataUrl(tab, Buffer.from([0x00, 0x00, 0x01, 0x00]), "image/x-icon");
  assert.equal(tabJsInjected, false, "favicon decoding must NEVER inject executeJavaScript into user target tab");
  assert.equal(utilityWindowCreated, 2);
  assert.equal(encoded1, PNG_1X1_URL);
  assert.equal(encoded2, PNG_1X1_URL);

  const decoderPartitions = [...fakeElectron.sessions.keys()].filter((k) => k.startsWith("ladybox-favicon-decode"));
  assert.deepEqual(decoderPartitions, ["ladybox-favicon-decode"], "must reuse one fixed favicon decoder partition");
  const decoderSes = fakeElectron.sessions.get("ladybox-favicon-decode");
  assert.equal(decoderSes.proxyConfigs.length, 1);
  assert.equal(decoderSes.proxyConfigs[0].proxyRules, DEAD_PROXY_RULES);
  let blockedExternal = null;
  let allowedBlank = null;
  decoderSes.beforeRequestHook({ url: "https://evil.example/leak" }, (res) => {
    blockedExternal = res;
  });
  decoderSes.beforeRequestHook({ url: "about:blank" }, (res) => {
    allowedBlank = res;
  });
  assert.deepEqual(blockedExternal, { cancel: true });
  assert.deepEqual(allowedBlank, {});

  // 4. shouldAutoAttachEmulation allows business partitions and excludes audit & utility partitions
  const acctSes = fakeElectron.sessions.get(partitionForAccount("default"));
  const auditSes = await bm.prepareIsolatedSession(partitionForAudit("test-audit-1"), {
    kind: "audit",
    accountId: "default",
    auditId: "test-audit-1",
  });
  assert.equal(bm.shouldAutoAttachEmulation(acctSes), true);
  assert.equal(bm.shouldAutoAttachEmulation(auditSes), false);
  assert.equal(bm.shouldAutoAttachEmulation(decoderSes), false);
  assert.equal(bm.shouldAutoAttachEmulation({}), false);

  // 5. Removed on shutdown
  mkdirSync(join(legacyPath, "default"), { recursive: true });
  bm.shutdown();
  assert.equal(existsSync(legacyPath), false, "legacy external browser directory must be cleaned on shutdown");
});

test("newTab honors explicit account_id without cross-account session contamination and emits background-account-tab-opened", async (t) => {
  const stateEvents = [];
  const { bm, fakeElectron } = makeManagerHarness(t, {
    onStateChange: (evt) => stateEvents.push(evt),
  });
  const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const acctB = "bbbbbbbbbbbbbbbbbbbbbbbb";

  await bm.applyRuntimePolicy({
    account_id: acctB,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-xacct",
    egress_open: true,
    timezone: "Asia/Tokyo",
    language: "ja-JP",
    account_policies: {
      default: { timezone: "Asia/Tokyo", language: "ja-JP" },
      [acctA]: { timezone: "America/Los_Angeles", language: "en-US" },
      [acctB]: { timezone: "Asia/Tokyo", language: "ja-JP" },
    },
  });

  const activeBTab = bm._tabsForActiveAccount()[0];
  assert.ok(activeBTab);
  stateEvents.length = 0;

  // VM terminal running acctA invokes POST /new with account_id=acctA while acctB is active
  const created = await bm.newTab("https://billing.example.com/pay?token=secret123", false, acctA);
  assert.equal(created.account_id, acctA);
  assert.equal(created.background, true);

  const tabA = bm.tabs.get(created.id);
  assert.ok(tabA);
  assert.equal(tabA.accountId, acctA);
  assert.equal(tabA.partition, partitionForAccount(acctA));
  assert.equal(bm.activeId, activeBTab.id, "background account tab must NOT steal active account B view");
  assert.equal(
    bm.publicState().tabs.some((item) => item.id === created.id),
    false,
    "account A tab must NOT leak into account B public tab list",
  );

  // Proxy authentication for the background tab uses acctA, NEVER active acctB
  const auth = fakeElectron.app.simulateProxyLogin(tabA.wc, "127.0.0.1", 54321);
  assert.equal(auth.username, acctA);
  assert.equal(auth.password, "tok-xacct");

  const bgEvent = stateEvents.find((e) => e.type === "background-account-tab-opened");
  assert.ok(bgEvent);
  assert.equal(bgEvent.accountId, acctA);
  assert.equal(bgEvent.tabId, created.id);
  assert.ok(bgEvent.url.includes("token=[REDACTED]"));

  // Invalid account_id is rejected fail-closed
  await assert.rejects(() => bm.newTab("https://example.com/", false, "../evil"), /账号标识无效/);
});

test("power suspend/resume, setProxy failure reporting, device/webview/scheme guards, unbind sync, bootLocale drift, and CHIPS/cache cookie wipe", async (t) => {
  const stateEvents = [];
  const diagnostics = [];
  const { bm, fakeElectron } = makeManagerHarness(t, {
    onStateChange: (evt) => stateEvents.push(evt),
    onDiagnostic: (msg) => diagnostics.push(msg),
    bootLocale: { timezone: "America/Los_Angeles", language: "en-US" },
  });
  const acctA = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const acctB = "bbbbbbbbbbbbbbbbbbbbbbbb";

  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-hard",
    egress_open: true,
    timezone: "America/Los_Angeles",
    language: "en-US",
    workbench_port: 17777,
    account_policies: {
      default: { timezone: "America/Los_Angeles", language: "en-US" },
      [acctA]: { timezone: "America/Los_Angeles", language: "en-US" },
      [acctB]: { timezone: "Asia/Tokyo", language: "ja-JP" },
    },
  });
  assert.equal(bm.isBootRestartRequired(), false);

  const tabA = bm._tabsForActiveAccount()[0];
  const sesA = fakeElectron.sessions.get(partitionForAccount(acctA));

  // 1. Device permission handlers deny peripheral enumeration
  assert.equal(typeof sesA.devicePermissionHandler, "function");
  assert.equal(sesA.devicePermissionHandler({}), false);
  let pairingConfirmed = true;
  sesA.bluetoothPairingHandler({}, (res) => {
    pairingConfirmed = res.confirmed;
  });
  assert.equal(pairingConfirmed, false);

  // 2. will-attach-webview & peripheral selectors & non-HTTP(S) will-navigate are blocked
  let webviewPrevented = false;
  tabA.wc.emit("will-attach-webview", { preventDefault() { webviewPrevented = true; } });
  assert.equal(webviewPrevented, true);

  for (const evName of ["select-bluetooth-device", "select-usb-device", "select-hid-device", "select-serial-port"]) {
    let prevented = false;
    let selected = "unchanged";
    tabA.wc.emit(evName, { preventDefault() { prevented = true; } }, [], (id) => { selected = id; });
    assert.equal(prevented, true, `${evName} must call preventDefault`);
    assert.equal(selected, "", `${evName} must pass empty device id`);
  }

  stateEvents.length = 0;
  let schemePrevented = false;
  tabA.wc.emit("will-navigate", { preventDefault() { schemePrevented = true; } }, "slack://open?team=1");
  assert.equal(schemePrevented, true);
  assert.deepEqual(stateEvents.at(-1), {
    type: "fail-closed-blocked",
    blocked: true,
    reason: "scheme_blocked",
    url: "slack://open?team=1",
  });

  // 3. onBeforeRequest emits canonical fail-closed reasons (host_port_blocked, private_network_blocked, wake_recheck)
  stateEvents.length = 0;
  sesA.beforeRequestHook({ resourceType: "mainFrame", url: "http://127.0.0.1:17777/api/status" }, () => {});
  assert.equal(stateEvents.at(-1)?.reason, "host_port_blocked");

  stateEvents.length = 0;
  sesA.beforeRequestHook({ resourceType: "mainFrame", url: "http://127.0.0.1:9876/" }, () => {});
  assert.equal(stateEvents.at(-1)?.reason, "private_network_blocked");

  // 4. Power suspend/resume severs connections, clears DNS cache, emits host-resume-recheck, and tags wake_recheck
  const closesBeforePower = sesA.closeConnectionsCalls;
  const dnsBeforePower = sesA.clearHostResolverCacheCalls;
  stateEvents.length = 0;
  await bm.onHostPowerSuspend();
  assert.equal(sesA.closeConnectionsCalls, closesBeforePower + 1);
  await bm.onHostPowerResume({ suspendedMs: 12345 });
  assert.equal(sesA.closeConnectionsCalls, closesBeforePower + 2);
  assert.equal(sesA.clearHostResolverCacheCalls, dnsBeforePower + 1);
  assert.deepEqual(stateEvents.at(-1), { type: "host-resume-recheck", suspendedMs: 12345 });

  // Closing gate while wakeRecheckPending tags mainFrame block as wake_recheck
  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-hard",
    egress_open: false,
  });
  stateEvents.length = 0;
  sesA.beforeRequestHook({ resourceType: "mainFrame", url: "https://claude.ai/" }, () => {});
  assert.equal(stateEvents.at(-1)?.reason, "wake_recheck");

  // 5. setProxy failure is NEVER swallowed silently: logs diagnostic, emits proxy_apply_failed, and severs conns
  sesA.failNextSetProxy = true;
  const closesBeforeFail = sesA.closeConnectionsCalls;
  stateEvents.length = 0;
  diagnostics.length = 0;
  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54322,
    proxy_token: "tok-hard-2",
    egress_open: true,
  });
  assert.equal(diagnostics.length > 0, true);
  assert.equal(
    stateEvents.some((e) => e.type === "fail-closed-blocked" && e.blocked === true && e.reason === "proxy_apply_failed"),
    true,
  );
  assert.equal(
    stateEvents.some((e) => e.type === "fail-closed-blocked" && e.blocked === false),
    false,
    "must not clear fail-closed-blocked when setProxy failed",
  );
  assert.equal(sesA.closeConnectionsCalls, closesBeforeFail + 1);
  assert.ok(sesA.clearAuthCacheCalls >= 1);
  assert.ok(sesA.clearHostResolverCacheCalls >= dnsBeforePower + 2);

  // 6. Unbinding acctA from US -> global JP immediately updates acctA and flags boot_restart_required
  await bm.applyRuntimePolicy({
    account_id: acctA,
    proxy_enabled: true,
    proxy_port: 54322,
    proxy_token: "tok-hard-2",
    egress_open: true,
    timezone: "Asia/Tokyo",
    language: "ja-JP",
    account_policies: {
      default: { timezone: "Asia/Tokyo", language: "ja-JP" },
    },
  });
  assert.equal(bm.resolveAccountPolicy(acctA).timezone, "Asia/Tokyo");
  assert.equal(bm.resolveAccountPolicy(acctA).language, "ja-JP");
  assert.equal(bm.isBootRestartRequired(), true);

  // 7. CHIPS partitioned cookies preserved and scope="all" clear wipes HTTP cache, auth cache, and code caches
  sesA.cookieJar = [
    {
      name: "chips_tok",
      value: "v1",
      domain: ".claude.ai",
      path: "/",
      secure: true,
      partitionKey: { topLevelSite: "https://claude.ai", hasCrossSiteAncestor: false },
      partitionKeyOpaque: false,
    },
  ];
  const listed = await bm.handleCookies({ id: "__session__:normal", mode: "list", scope: "all" });
  assert.deepEqual(listed.cookies[0].partitionKey, {
    topLevelSite: "https://claude.ai",
    hasCrossSiteAncestor: false,
  });
  const cacheBefore = sesA.clearCacheCalls;
  const authBefore = sesA.clearAuthCacheCalls;
  const codeBefore = sesA.clearCodeCachesCalls;
  await bm.handleCookies({ id: "__session__:normal", mode: "clear", scope: "all" });
  assert.equal(sesA.clearCacheCalls, cacheBefore + 1);
  assert.equal(sesA.clearAuthCacheCalls, authBefore + 1);
  assert.equal(sesA.clearCodeCachesCalls, codeBefore + 1);
});
