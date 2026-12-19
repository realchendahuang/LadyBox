import { createHash } from "node:crypto";

function cookieKey(cookie) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        cookie.name,
        cookie.domain || "",
        cookie.path || "/",
        cookie.partitionKey || null,
        Boolean(cookie.partitionKeyOpaque),
      ]),
    )
    .digest("hex");
}

function cookieMatchesHost(cookie, hostname) {
  const domain = String(cookie.domain || "").toLowerCase();
  const host = String(hostname || "").toLowerCase();
  if (!domain || !host) return false;
  if (domain.startsWith(".")) {
    return host === domain.slice(1) || host.endsWith(domain);
  }
  return host === domain;
}

function buildCookieRemovalURL(cookie) {
  const domain = String(cookie.domain || "").replace(/^\./, "");
  const scheme = cookie.secure ? "https" : "http";
  const path = cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
  return `${scheme}://${domain}${path}`;
}

function normalizePartitionKey(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || undefined;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const out = {};
    if (typeof raw.topLevelSite === "string" && raw.topLevelSite.trim()) {
      out.topLevelSite = raw.topLevelSite.trim();
    }
    if (typeof raw.hasCrossSiteAncestor === "boolean") {
      out.hasCrossSiteAncestor = raw.hasCrossSiteAncestor;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

function normalizeElectronCookie(c) {
  const name = String(c.name || "");
  const value = String(c.value || "");
  const domain = String(c.domain || "");
  const path = String(c.path || "/");
  const sameSiteMap = {
    unspecified: "",
    no_restriction: "None",
    lax: "Lax",
    strict: "Strict",
  };
  const partitionKey = normalizePartitionKey(c.partitionKey);
  return {
    name,
    value,
    domain,
    path,
    expires: c.session || typeof c.expirationDate !== "number" ? -1 : c.expirationDate,
    session: Boolean(c.session),
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    sameSite: sameSiteMap[c.sameSite] ?? String(c.sameSite || ""),
    partitionKey,
    partitionKeyOpaque: Boolean(c.partitionKeyOpaque),
    size: Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8"),
  };
}

/**
 * Implements `POST /cookies` contract compatible with internal/cage/browser-cookies.mjs.
 */
export async function handleSessionCookies(ses, tab, input = {}) {
  if (!tab || tab.login) {
    throw new Error("当前标签不可管理 Cookie");
  }
  if (typeof input.url === "string" && input.url !== "" && input.url !== tab.url) {
    throw new Error("网页已切换，请重新打开 Cookie 管理");
  }
  const { mode = "list", scope = "site", query = "", page = 0 } = input;
  if (
    !["list", "details", "delete", "clear"].includes(mode) ||
    !["site", "all"].includes(scope) ||
    typeof query !== "string" ||
    query.length > 200 ||
    !Number.isInteger(page) ||
    page < 0
  ) {
    throw new Error("Cookie 操作无效");
  }

  let hostname = "";
  if (scope === "site") {
    let url;
    try {
      url = new URL(tab.url);
    } catch {
      throw new Error("当前页面没有网站 Cookie，请选择所有网站");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("当前页面没有网站 Cookie，请选择所有网站");
    }
    hostname = url.hostname;
  }

  const readAll = async () => {
    const raw = await ses.cookies.get({});
    return raw
      .map(normalizeElectronCookie)
      .filter((cookie) => !hostname || cookieMatchesHost(cookie, hostname));
  };

  let cookies = await readAll();

  const removeOne = async (cookie) => {
    const removalUrl = buildCookieRemovalURL(cookie);
    await ses.cookies.remove(removalUrl, cookie.name);
  };

  if (mode === "delete" || mode === "details") {
    const target = cookies.find((c) => cookieKey(c) === input.cookieKey);
    if (!target) {
      throw new Error("Cookie 已变化，请刷新列表");
    }
    if (mode === "details") {
      return { value: target.value };
    }
    await removeOne(target);
    cookies = await readAll();
  } else if (mode === "clear") {
    const origins = new Set();
    const pushOrigin = (rawUrl) => {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          origins.add(parsed.origin);
        }
      } catch {}
    };
    if (scope === "site") {
      pushOrigin(tab.url);
      for (const cookie of cookies) {
        await removeOne(cookie).catch(() => {});
      }
      for (const origin of origins) {
        await ses.clearStorageData({ origin }).catch(() => {});
      }
    } else {
      await ses.clearStorageData({
        storages: [
          "cookies",
          "filesystem",
          "indexdb",
          "localstorage",
          "shadercache",
          "websql",
          "serviceworkers",
          "cachestorage",
        ],
      });
      await ses.clearCache?.().catch(() => {});
      await ses.clearAuthCache?.().catch(() => {});
      await ses.clearCodeCaches?.({}).catch(() => {});
    }
    cookies = await readAll();
  }

  const search = query.toLowerCase();
  cookies = cookies
    .filter((c) => `${c.domain}\n${c.name}`.toLowerCase().includes(search))
    .sort(
      (a, b) =>
        a.domain.localeCompare(b.domain) ||
        a.name.localeCompare(b.name) ||
        a.path.localeCompare(b.path),
    );

  const current = Math.min(page, Math.max(0, Math.ceil(cookies.length / 50) - 1));
  return {
    total: cookies.length,
    page: current,
    hostname,
    incognito: Boolean(tab.incognito),
    cookies: cookies.slice(current * 50, (current + 1) * 50).map(({ value, ...rest }) => ({
      key: cookieKey(rest),
      ...rest,
    })),
  };
}
