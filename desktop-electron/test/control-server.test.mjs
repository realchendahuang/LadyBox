import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { HostControlServer } from "../src/control-server.mjs";

function makeMockBrowserManager() {
  let activePolicy = { account_id: "default" };
  let lastLoginOpen = null;
  let lastLoginFinish = null;
  let lastNewTab = null;
  let tabs = [{ id: "t1", title: "Example", url: "https://example.com/", loading: false, incognito: false, login: false, kind: "web" }];
  return {
    getLastLoginOpen: () => lastLoginOpen,
    getLastLoginFinish: () => lastLoginFinish,
    getLastNewTab: () => lastNewTab,
    async ensureInitialTab() {},
    publicState() {
      return {
        active: tabs[0]?.id || "",
        split: null,
        back: false,
        forward: false,
        capabilities: { mode: "host-native", extensions: true, internalPages: false },
        downloads: [],
        uploads: [],
        tabs,
      };
    },
    subscribeEvents(res) {
      res.write(`data: ${JSON.stringify(this.publicState())}\n\n`);
      res.end();
    },
    async applyRuntimePolicy(input) {
      activePolicy = { ...activePolicy, ...input };
      return { ok: true, account_id: activePolicy.account_id };
    },
    async cleanupAccount(accountId) {
      return { ok: true, cleaned: accountId };
    },
    async openLogin(login, url, accountId) {
      lastLoginOpen = { login, url, accountId };
      return { id: "t-login" };
    },
    async finishLogin(login) {
      lastLoginFinish = login;
      return { ok: true };
    },
    async captureFeedback(input) {
      return {
        png_base64: "iVBORw0KGgo=",
        url: "http://localhost:3000/",
        title: "Demo",
        viewport: { width: 1280, height: 800 },
        console_errors: [],
        captured_at: 1700000000000,
        requested_tab: input.tab_id || input.id || "",
      };
    },
    async newTab(url, incognito, accountId) {
      lastNewTab = { url, incognito, accountId };
      const id = `t${tabs.length + 1}`;
      tabs.push({ id, url: url || "https://www.bing.com/", incognito, login: false, loading: false, title: "New", kind: "web" });
      return { id, ...(incognito ? { incognito: true } : {}), ...(accountId ? { account_id: accountId } : {}) };
    },
    async getInfo() {
      return { product: "Chrome/148.0.0.0", protocolVersion: "1.3", mode: "host-native", hostEmbedded: true };
    },
    async runAudit(input) {
      return {
        timezone: input.timezone || "America/Los_Angeles",
        expected_timezone: input.timezone || "America/Los_Angeles",
        language: "en-US",
        languages: ["en-US", "en"],
        platform: "MacIntel",
        mode: "host-native",
        proxy_enforced: true,
        dns_local_blocked: true,
        webrtc_policy: "disable_non_proxied_udp",
        quic_disabled: true,
      };
    },
    downloads: {
      retry: () => ({ ok: true }),
      sourceFile: () => { throw new Error("missing"); },
    },
    broadcastState() {},
  };
}

function rawRequest({ port, method = "GET", path = "/health", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("HostControlServer enforces Host, Origin, and Bearer token authentication", async () => {
  const mockBM = makeMockBrowserManager();
  const srv = new HostControlServer({ browserManager: mockBM });
  const { port, token } = await srv.start();
  try {
    // Reject missing auth -> 401
    const noAuth = await rawRequest({ port, path: "/health", headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(noAuth.status, 401);

    // Reject Origin header -> 403
    const withOrigin = await rawRequest({
      port,
      path: "/health",
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        Origin: "https://evil.example",
      },
    });
    assert.equal(withOrigin.status, 403);

    // Reject DNS-rebinding Host header -> 403
    const badHost = await rawRequest({
      port,
      path: "/health",
      headers: {
        Host: `rebind.attacker.example:${port}`,
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(badHost.status, 403);

    // Valid GET /health
    const okHealth = await rawRequest({
      port,
      path: "/health",
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` },
    });
    assert.equal(okHealth.status, 200);
    assert.equal(JSON.parse(okHealth.body).mode, "host-native");

    // Valid GET /tabs
    const tabsRes = await rawRequest({
      port,
      path: "/tabs",
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` },
    });
    assert.equal(tabsRes.status, 200);
    const tabsJson = JSON.parse(tabsRes.body);
    assert.equal(tabsJson.capabilities.mode, "host-native");
    assert.equal(tabsJson.tabs.length, 1);

    // Valid POST /runtime-policy
    const polBody = JSON.stringify({ account_id: "0123456789abcdef01234567", egress_open: true });
    const polRes = await rawRequest({
      port,
      method: "POST",
      path: "/runtime-policy",
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: polBody,
    });
    assert.equal(polRes.status, 200);
    assert.equal(JSON.parse(polRes.body).account_id, "0123456789abcdef01234567");

    // Valid POST /account-cleanup
    const cleanRes = await rawRequest({
      port,
      method: "POST",
      path: "/account-cleanup",
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ account_id: "0123456789abcdef01234567" }),
    });
    assert.equal(cleanRes.status, 200);
    assert.equal(JSON.parse(cleanRes.body).cleaned, "0123456789abcdef01234567");

    // Valid POST /audit
    const auditRes = await rawRequest({
      port,
      method: "POST",
      path: "/audit",
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ timezone: "Asia/Tokyo", network: false, device: true }),
    });
    assert.equal(auditRes.status, 200);
    const auditJson = JSON.parse(auditRes.body);
    assert.equal(auditJson.mode, "host-native");
    assert.equal(auditJson.dns_local_blocked, true);
    assert.equal(auditJson.quic_disabled, true);
    assert.equal(auditJson.webrtc_policy, "disable_non_proxied_udp");

    // Valid POST /login-open forwards account_id to HostBrowserManager.openLogin
    const loginOpenRes = await rawRequest({
      port,
      method: "POST",
      path: "/login-open",
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        login: "0123456789abcdef01234567",
        url: "https://claude.ai/oauth/authorize?state=abc",
        account_id: "0123456789abcdef01234567",
      }),
    });
    assert.equal(loginOpenRes.status, 200);
    assert.deepEqual(mockBM.getLastLoginOpen(), {
      login: "0123456789abcdef01234567",
      url: "https://claude.ai/oauth/authorize?state=abc",
      accountId: "0123456789abcdef01234567",
    });

    const loginFinishRes = await rawRequest({
      port,
      method: "POST",
      path: "/login-finish",
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ login: "0123456789abcdef01234567" }),
    });
    assert.equal(loginFinishRes.status, 200);
    assert.equal(mockBM.getLastLoginFinish(), "0123456789abcdef01234567");

    // Valid POST /new forwards account_id to prevent cross-account ws-open leaks
    const newTabRes = await rawRequest({
      port,
      method: "POST",
      path: "/new",
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        url: "https://billing.example.com/session",
        incognito: false,
        account_id: "0123456789abcdef01234567",
      }),
    });
    assert.equal(newTabRes.status, 200);
    assert.deepEqual(mockBM.getLastNewTab(), {
      url: "https://billing.example.com/session",
      incognito: false,
      accountId: "0123456789abcdef01234567",
    });

    const capRes = await rawRequest({
      port,
      method: "POST",
      path: "/capture-feedback",
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tab_id: "t1" }),
    });
    assert.equal(capRes.status, 200);
    assert.equal(JSON.parse(capRes.body).requested_tab, "t1");

    // Legacy VNC routes must short-circuit BEFORE _readJSONBody (never buffering or parsing large bodies)
    let readJsonCalls = 0;
    const origReadJSONBody = srv._readJSONBody.bind(srv);
    srv._readJSONBody = async (...args) => {
      readJsonCalls += 1;
      return origReadJSONBody(...args);
    };
    const hugeNonJson = "x".repeat(512 * 1024);
    for (const legacyPath of [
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
    ]) {
      const legacyRes = await rawRequest({
        port,
        method: "POST",
        path: legacyPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: legacyPath === "/paste-image" || legacyPath === "/paste-text" ? hugeNonJson : "{invalid",
      });
      assert.equal(legacyRes.status, 200, `${legacyPath} should return 200`);
      assert.deepEqual(JSON.parse(legacyRes.body), { ok: true });
    }
    const imeRes = await rawRequest({
      port,
      method: "POST",
      path: "/ime",
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{invalid",
    });
    assert.equal(imeRes.status, 200);
    assert.deepEqual(JSON.parse(imeRes.body), { available: false });
    assert.equal(readJsonCalls, 0, "legacy VNC routes must never invoke _readJSONBody");

    // Removed external host browser route must be rejected with 400 Unknown browser action
    const removedExternalRoute = `/${["open", "isolated", "chrome"].join("-")}`;
    const removedRes = await rawRequest({
      port,
      method: "POST",
      path: removedExternalRoute,
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: "https://example.com/" }),
    });
    assert.equal(removedRes.status, 400);
  } finally {
    await srv.close();
  }
});
