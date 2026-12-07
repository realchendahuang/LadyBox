// Ephemeral logins use a disposable BrowserContext; active-account logins reuse
// the running persistent Chromium profile while keeping OAuth URLs redacted.
export const DESKTOP_LOGIN_SENTINEL = "d35c70900000000000000001";

const OFFICIAL_LOGIN_HOSTS = [
  "claude.ai",
  "claude.com",
  "console.anthropic.com",
  "platform.claude.com",
  "platform.anthropic.com",
];

export function shouldUsePersistentLoginProfile(input = {}, activeProfileAccount = "default") {
  const active = typeof activeProfileAccount === "string" ? activeProfileAccount.trim() : "";
  if (active !== "default" && !/^[0-9a-f]{24}$/.test(active)) {
    return false;
  }
  if (input?.account_id === null) {
    return false;
  }
  if (input?.account_id !== undefined) {
    if (typeof input.account_id !== "string") {
      throw new Error("账号标识无效");
    }
    const trimmed = input.account_id.trim();
    if (trimmed !== "") {
      if ((trimmed !== "default" && !/^[0-9a-f]{24}$/.test(trimmed)) || trimmed === DESKTOP_LOGIN_SENTINEL) {
        throw new Error("账号标识无效");
      }
      return trimmed === active;
    }
  }
  if (typeof input?.login === "string" && /^[0-9a-f]{24}$/.test(input.login) && input.login !== DESKTOP_LOGIN_SENTINEL) {
    return input.login === active;
  }
  return false;
}

export class LoginBrowser {
  constructor(cdp) {
    this.cdp = cdp;
    this.contexts = new Map();
    this.persistentTabs = new Map();
  }

  tab(raw, previous) {
    const isPersistentLogin =
      this.persistentTabs.has(raw.targetId) ||
      Boolean(raw.openerId && this.persistentTabs.has(raw.openerId));
    if (!previous?.login && !this.contexts.has(raw.browserContextId) && !isPersistentLogin) return raw;
    if (raw.openerId && this.persistentTabs.has(raw.openerId) && !this.persistentTabs.has(raw.targetId)) {
      const parent = this.persistentTabs.get(raw.openerId);
      this.persistentTabs.set(raw.targetId, { login: parent.login, expiry: null });
    }
    let origin = "about:blank";
    try {
      const url = new URL(raw.url);
      if (["https:", "http:"].includes(url.protocol)) origin = url.origin;
    } catch {}
    return { ...raw, login: true, url: origin, title: "账号授权" };
  }

  async open(login, address, activate, { persistent = false } = {}) {
    if (typeof login !== "string" || !/^[a-f0-9-]{16,64}$/.test(login)) throw new Error("登录任务无效");
    const url = new URL(address);
    if (url.protocol !== "https:" || url.username || url.password ||
        !OFFICIAL_LOGIN_HOSTS.includes(url.hostname))
      throw new Error("仅可打开官方登录地址");
    await this.finish(login);
    if (persistent) {
      const { targetId } = await this.cdp("Target.createTarget", { url: "about:blank", background: false });
      const expiry = setTimeout(() => this.closePersistentLogin(login).catch(() => {}), 15 * 60_000);
      expiry.unref?.();
      this.persistentTabs.set(targetId, { login, expiry });
      try {
        const sessionId = await activate({ targetId, type: "page", url: url.href });
        await this.cdp("Page.navigate", { url: url.href }, sessionId);
        return { id: targetId };
      } catch {
        await this.closePersistentLogin(login);
        throw new Error("登录页面未能打开");
      }
    }
    const { browserContextId } = await this.cdp("Target.createBrowserContext", { disposeOnDetach: true });
    const expiry = setTimeout(() => this.close(browserContextId).catch(() => {}), 15 * 60_000);
    expiry.unref?.();
    this.contexts.set(browserContextId, { login, expiry });
    try {
      const { targetId } = await this.cdp("Target.createTarget", { browserContextId, url: "about:blank", newWindow: true });
      const sessionId = await activate({ targetId, browserContextId, type: "page", url: url.href });
      await this.cdp("Page.navigate", { url: url.href }, sessionId);
      return { id: targetId };
    } catch {
      await this.close(browserContextId);
      throw new Error("临时登录页面未能打开");
    }
  }

  async finish(login) {
    for (const [id, entry] of [...this.contexts]) {
      if (entry.login === login) await this.close(id);
    }
    await this.closePersistentLogin(login);
  }

  async closePersistentLogin(login) {
    const toClose = [];
    for (const [targetId, entry] of [...this.persistentTabs]) {
      if (entry.login !== login) continue;
      if (entry.expiry) clearTimeout(entry.expiry);
      this.persistentTabs.delete(targetId);
      toClose.push(targetId);
    }
    for (const targetId of toClose) {
      await this.cdp("Target.closeTarget", { targetId }).catch(() => {});
    }
  }

  forgetTarget(targetId) {
    const entry = this.persistentTabs.get(targetId);
    if (!entry) return;
    this.persistentTabs.delete(targetId);
    if (entry.expiry) {
      const stillOpen = [...this.persistentTabs.values()].some(item => item.login === entry.login);
      if (!stillOpen) clearTimeout(entry.expiry);
    }
  }

  async close(id) {
    const entry = this.contexts.get(id);
    if (!entry) return;
    await this.cdp("Target.disposeBrowserContext", { browserContextId: id });
    clearTimeout(entry.expiry);
    this.contexts.delete(id);
  }
}
