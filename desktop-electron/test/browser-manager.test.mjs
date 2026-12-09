import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HostBrowserManager } from "../src/browser-manager.mjs";
import { DESKTOP_LOGIN_SENTINEL, partitionForAccount, partitionForLogin } from "../src/policy.mjs";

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
        closeConnectionsCalls: 0,
        spellCheckerEnabled: true,
        beforeRequestHook: null,
        beforeSendHeadersHook: null,
        permissionRequestHandler: null,
        permissionCheckHandler: null,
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
        async setProxy(cfg) {
          this.proxyConfigs.push(cfg);
        },
        async closeAllConnections() {
          this.closeConnectionsCalls += 1;
        },
        async clearStorageData() {
          this.clearStorageCalls += 1;
          this.cookieJar = [];
        },
        async clearCache() {
          this.clearCacheCalls += 1;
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
      let destroyed = false;
      let windowOpenHandler = null;
      this.webContents = {
        id,
        session: webPreferences.session,
        loadedUrls,
        debugger: {
          isAttached: () => false,
          attach: () => {},
          detach: () => {},
          on: () => {},
          sendCommand: async () => ({}),
        },
        on: (ev, fn) => emitter.on(ev, fn),
        once: (ev, fn) => emitter.once(ev, fn),
        emit: (ev, ...args) => emitter.emit(ev, ...args),
        setWindowOpenHandler(fn) {
          windowOpenHandler = fn;
        },
        triggerPopup(url) {
          return windowOpenHandler ? windowOpenHandler({ url }) : null;
        },
        async loadURL(url) {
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

function makeManagerHarness(t, { onNativeAction = () => {}, maxTabs = undefined, electronOverrides = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ladybox-bm-test-"));
  const stateDir = join(root, "state");
  const userDataDir = join(root, "userData");
  mkdirSync(userDataDir, { recursive: true });
  const fakeElectron = Object.assign(createFakeElectron(userDataDir), electronOverrides);
  const attachedEmulation = [];
  const fakeEmulation = {
    async attach(wc, policy) {
      attachedEmulation.push({ wcId: wc.id, accountId: policy.account_id, timezone: policy.timezone });
    },
    detach() {},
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
    ...(maxTabs !== undefined ? { maxTabs } : {}),
  });
  t.after(() => {
    bm.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  return { bm, fakeElectron, userDataDir, attachedEmulation };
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

test("isolated session permissions fail-closed (denies clipboard-read & media) and app.on('login') never falls back on null webContents", async (t) => {
  const { bm, fakeElectron } = makeManagerHarness(t);
  await bm.applyRuntimePolicy({
    account_id: "aaaaaaaaaaaaaaaaaaaaaaaa",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "tok-perm",
    egress_open: true,
  });

  const ses = fakeElectron.sessions.get(partitionForAccount("aaaaaaaaaaaaaaaaaaaaaaaa"));
  assert.ok(ses.permissionRequestHandler);
  assert.ok(ses.permissionCheckHandler);

  const checkReq = (perm) => {
    let granted = null;
    ses.permissionRequestHandler(null, perm, (ok) => {
      granted = ok;
    });
    return granted;
  };

  // Sensitive and unknown permissions MUST fail closed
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
    assert.equal(checkReq(denied), false, `request handler must deny ${denied}`);
    assert.equal(ses.permissionCheckHandler(null, denied), false, `check handler must deny ${denied}`);
  }

  // Strictly allowlisted permissions pass
  for (const allowed of ["clipboard-sanitized-write", "fullscreen", "pointerLock", "mediaKeySystem"]) {
    assert.equal(checkReq(allowed), true, `request handler must allow ${allowed}`);
    assert.equal(ses.permissionCheckHandler(null, allowed), true, `check handler must allow ${allowed}`);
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
