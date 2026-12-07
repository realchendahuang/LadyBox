import assert from "node:assert/strict";
import test from "node:test";
import { DESKTOP_LOGIN_SENTINEL, LoginBrowser, shouldUsePersistentLoginProfile } from "./browser-login.mjs";

test("login redirects and popups stay private, closing one login leaves the other open", async () => {
  const closed = [];
  let contexts = 0;
  const browser = new LoginBrowser(async (method, params, sessionId) => {
    if (method === "Target.createBrowserContext") return { browserContextId: String(++contexts) };
    if (method === "Target.createTarget") {
      assert.equal(params.url, "about:blank", "login must be prepared before navigation");
      return { targetId: "tab-" + params.browserContextId };
    }
    if (method === "Page.navigate") assert.equal(sessionId, "prepared-page");
    if (method === "Target.disposeBrowserContext") closed.push(params.browserContextId);
  });
  const page = { url: "https://claude.ai/oauth/authorize?state=secret", title: "secret" };
  assert.equal(browser.tab(page), page);
  for (const id of ["a", "b"]) {
    await browser.open(id.repeat(24), page.url, async tab => {
      assert.equal(browser.tab(tab).url, "https://claude.ai");
      return "prepared-page";
    });
  }
  const popup = { ...page, targetId: "popup", browserContextId: "1", url: "http://localhost:9123/callback?code=secret" };
  const privateTab = browser.tab(popup);
  assert.equal(privateTab.title, "账号授权");
  assert.equal(privateTab.url, "http://localhost:9123");
  await browser.finish("a".repeat(24));
  assert.deepEqual(closed, ["1"]);
  assert.equal(browser.tab(popup, privateTab).url, privateTab.url);
  await browser.finish("b".repeat(24));
  assert.deepEqual(closed, ["1", "2"]);
});

test("VNC active-account login reuses persistent profile while cross-account login stays ephemeral", async () => {
  const acctA = "a".repeat(24);
  const acctB = "b".repeat(24);

  // Active profile matching: same account -> persistent; different account or sentinel -> ephemeral.
  assert.equal(shouldUsePersistentLoginProfile({ login: "1234567890abcdef", account_id: "default" }, "default"), true);
  assert.equal(shouldUsePersistentLoginProfile({ login: acctA, account_id: acctA }, acctA), true);
  assert.equal(shouldUsePersistentLoginProfile({ login: acctA }, acctA), true);
  assert.equal(shouldUsePersistentLoginProfile({ login: acctB, account_id: acctB }, acctA), false);
  assert.equal(shouldUsePersistentLoginProfile({ login: "1234567890abcdef", account_id: "default" }, acctA), false);
  assert.equal(shouldUsePersistentLoginProfile({ login: DESKTOP_LOGIN_SENTINEL }, "default"), false);
  assert.throws(() => shouldUsePersistentLoginProfile({ login: acctA, account_id: "../escape" }, acctA));

  const createdContexts = [];
  const disposedContexts = [];
  const closedTargets = [];
  let seq = 0;

  const browser = new LoginBrowser(async (method, params, sessionId) => {
    if (method === "Target.createBrowserContext") {
      const id = `ctx-${++seq}`;
      createdContexts.push(id);
      return { browserContextId: id };
    }
    if (method === "Target.createTarget") {
      return { targetId: `target-${++seq}` };
    }
    if (method === "Page.navigate") {
      assert.equal(sessionId, "sid-ok");
      return {};
    }
    if (method === "Target.closeTarget") {
      closedTargets.push(params.targetId);
      return {};
    }
    if (method === "Target.disposeBrowserContext") {
      disposedContexts.push(params.browserContextId);
      return {};
    }
  });

  const oauthURL = "https://claude.ai/oauth/authorize?client_id=claude-code&state=secret";

  // 1. Same active account (acctA) opens directly in persistent profile (zero BrowserContext created/disposed).
  const openSame = await browser.open(
    acctA,
    oauthURL,
    async (tab) => {
      const sanitized = browser.tab(tab);
      assert.equal(sanitized.login, true);
      assert.equal(sanitized.url, "https://claude.ai");
      assert.equal(sanitized.title, "账号授权");
      return "sid-ok";
    },
    { persistent: shouldUsePersistentLoginProfile({ login: acctA, account_id: acctA }, acctA) },
  );
  assert.equal(createdContexts.length, 0);

  // Popup opened from the persistent login tab is also redacted and closed on finish().
  const popup = browser.tab({
    targetId: "persistent-popup",
    openerId: openSame.id,
    url: "http://localhost:45678/callback?code=top-secret",
  });
  assert.equal(popup.login, true);
  assert.equal(popup.url, "http://localhost:45678");

  await browser.finish(acctA);
  assert.deepEqual(closedTargets, [openSame.id, "persistent-popup"]);
  assert.equal(disposedContexts.length, 0, "persistent profile context must never be disposed");

  // 2. Different account (acctB while acctA is active) MUST use ephemeral BrowserContext.
  await browser.open(
    acctB,
    oauthURL,
    async () => "sid-ok",
    { persistent: shouldUsePersistentLoginProfile({ login: acctB, account_id: acctB }, acctA) },
  );
  assert.equal(createdContexts.length, 1);
  await browser.finish(acctB);
  assert.deepEqual(disposedContexts, [createdContexts[0]]);
});
