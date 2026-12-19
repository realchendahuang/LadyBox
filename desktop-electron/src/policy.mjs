import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

export const BUNDLE_ID = "io.github.realchendahuang.ladybox";
export const BROWSER_SETTINGS_URL_PREFIX = "ladybox://settings#";
export const BROWSER_SETTINGS_SECTIONS = Object.freeze(
  new Set(["general", "appearance", "privacy", "extensions", "about"]),
);
export const ISOLATED_ALLOWED_PERMISSIONS = Object.freeze(
  new Set(["clipboard-sanitized-write", "fullscreen", "pointerLock", "mediaKeySystem"]),
);
export const WORKBENCH_ALLOWED_PERMISSIONS = Object.freeze(
  new Set(["clipboard-sanitized-write", "clipboard-read", "fullscreen"]),
);
export const MAX_EXTERNAL_URL_LENGTH = 8192;
export const DEFAULT_PAGE_ZOOM = 1.0;
export const MIN_PAGE_ZOOM = 0.5;
export const MAX_PAGE_ZOOM = 2.0;
export const PAGE_ZOOM_STEP = 0.1;
export const FORBIDDEN_EXTENSION_PERMISSIONS = Object.freeze(
  new Set(["proxy", "privacy", "nativeMessaging", "debugger", "vpnProvider"]),
);

export const FAIL_CLOSED_REASONS = Object.freeze({
  GATE_CLOSED: "gate_closed",
  HOST_PORT_BLOCKED: "host_port_blocked",
  PRIVATE_NETWORK_BLOCKED: "private_network_blocked",
  PROXY_APPLY_FAILED: "proxy_apply_failed",
  WAKE_RECHECK: "wake_recheck",
  SCHEME_BLOCKED: "scheme_blocked",
});

/**
 * Maps internal `evaluateIsolatedRequest` verdict reasons to the canonical
 * cross-layer `fail-closed-blocked` UI event reason enum.
 */
export function mapFailClosedReason(verdictReason = "") {
  switch (verdictReason) {
    case "host_port_blocked":
      return FAIL_CLOSED_REASONS.HOST_PORT_BLOCKED;
    case "loopback_blocked":
      return FAIL_CLOSED_REASONS.PRIVATE_NETWORK_BLOCKED;
    case "unsupported_scheme":
    case "invalid_url":
    case "scheme_blocked":
      return FAIL_CLOSED_REASONS.SCHEME_BLOCKED;
    case "proxy_apply_failed":
      return FAIL_CLOSED_REASONS.PROXY_APPLY_FAILED;
    case "wake_recheck":
      return FAIL_CLOSED_REASONS.WAKE_RECHECK;
    case "fail_closed":
    case "probe_blocked":
    case "gate_closed":
    default:
      return FAIL_CLOSED_REASONS.GATE_CLOSED;
  }
}

/**
 * Enforces an explicit navigation scheme allowlist for isolated WebContents
 * (`will-navigate`), preventing macOS LaunchServices / custom protocol escapes.
 * Permits only `http:`, `https:`, `about:blank`, and same-origin `chrome-extension:`
 * navigations initiated from an already-open extension page.
 */
export function isAllowedIsolatedNavigationURL(rawUrl, currentUrl = "") {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed === "about:blank") return true;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto === "http:" || proto === "https:") {
    return true;
  }
  if (proto === "chrome-extension:" && typeof currentUrl === "string" && currentUrl.trim()) {
    try {
      const cur = new URL(currentUrl.trim());
      if (cur.protocol.toLowerCase() === "chrome-extension:" && cur.origin === parsed.origin) {
        return true;
      }
    } catch {}
  }
  return false;
}

export const DEAD_PROXY_RULES = "http://127.0.0.1:1";
export const ISOLATED_PROXY_BYPASS_RULES = "<-loopback>";
export const DIAGNOSTIC_PROBE_HOST = "192.0.2.254";
export const DIAGNOSTIC_PROBE_HOSTS = new Set(["192.0.2.254", "198.18.0.254"]);
export const OFFICIAL_LOGIN_HOSTS = new Set([
  "claude.ai",
  "claude.com",
  "console.anthropic.com",
  "platform.claude.com",
  "platform.anthropic.com",
]);

/**
 * Shared Chromium network/privacy anti-leak switches enforced by the embedded
 * Electron runtime before app.whenReady().
 * Note: `EXCLUDE localhost` is required because the workbench main UI loads
 * `http://localhost:<expectedPort>`. All non-loopback domains are forced to
 * `~NOTFOUND` so local DNS resolution is completely disabled and external
 * domains can only be resolved remotely via Go's Fail-Closed proxy gateway.
 */
export const CHROMIUM_SHARED_ANTI_LEAK_SWITCHES = Object.freeze([
  ["host-resolver-rules", "MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost"],
  ["disable-quic"],
  ["force-webrtc-ip-handling-policy", "disable_non_proxied_udp"],
  ["enforce-webrtc-ip-permission-check"],
  ["disable-blink-features", "AutomationControlled"],
  ["disable-background-networking"],
  ["disable-component-update"],
  ["disable-domain-reliability"],
  ["no-pings"],
  ["use-mock-keychain"],
  ["disable-speech-api"],
  ["disable-features", "AsyncDns,DnsOverHttps,MediaRouter,DialMediaRouteProvider"],
]);

/**
 * Formats `[flag, value?]` switch tuples into `--flag` / `--flag=value` CLI flags.
 */
export function buildChromiumAntiLeakArgs(switches = CHROMIUM_SHARED_ANTI_LEAK_SWITCHES) {
  return switches.map(([flag, value]) => (value !== undefined ? `--${flag}=${value}` : `--${flag}`));
}

/**
 * Mandatory Chromium command-line switches applied BEFORE app.whenReady().
 */
export const CHROMIUM_ANTI_LEAK_SWITCHES = Object.freeze([
  ...CHROMIUM_SHARED_ANTI_LEAK_SWITCHES,
  // Prevent macOS occlusion tracker in Electron 45 from freezing WebContentsView
  // compositor surfaces to white; background zero-power gating is still enforced
  // via publishWindowVisibility -> removeChildView.
  ["disable-backgrounding-occluded-windows"],
]);

const ACCOUNT_ID_RE = /^(?:default|[0-9a-f]{24})$/;
export const DESKTOP_LOGIN_SENTINEL = "d35c70900000000000000001";
const CONNECTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const LOGIN_ID_RE = /^[a-f0-9-]{16,64}$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const CONTROL_OR_BIDI_RE = /[\x00-\x1f\x7f-\x9f]|\p{Cf}/gu;
const WINDOWS_FORBIDDEN_RE = /[\\:*?"<>|]/g;

export function validateAccountId(raw) {
  if (typeof raw !== "string") return "default";
  const trimmed = raw.trim();
  return ACCOUNT_ID_RE.test(trimmed) ? trimmed : "default";
}

export function isStrictAccountId(raw) {
  return typeof raw === "string" && ACCOUNT_ID_RE.test(raw.trim());
}

export function partitionForAccount(accountId) {
  return `persist:ladybox-acct-${validateAccountId(accountId)}`;
}

export function partitionForIncognito(accountId, epoch) {
  const safeEpoch = String(epoch || "1").replace(/[^A-Za-z0-9_-]/g, "");
  return `ladybox-incognito-${validateAccountId(accountId)}-${safeEpoch}`;
}

export function partitionForLogin(loginId) {
  const safe = String(loginId || "").replace(/[^a-f0-9-]/gi, "");
  return `ladybox-login-${safe}`;
}

/**
 * Resolves which persistent account partition ("default" or 24-hex) an OAuth
 * login request belongs to, or returns "" when the login must stay inside an
 * ephemeral `partitionForLogin(loginId)` session.
 */
export function resolveLoginAccountId(rawAccountId, policyAccountId = "", loginId = "") {
  if (rawAccountId === null) {
    return "";
  }
  if (rawAccountId !== undefined) {
    if (typeof rawAccountId !== "string") {
      throw new Error("账号标识无效");
    }
    const trimmed = rawAccountId.trim();
    if (trimmed !== "") {
      if (!isStrictAccountId(trimmed) || trimmed === DESKTOP_LOGIN_SENTINEL) {
        throw new Error("账号标识无效");
      }
      return trimmed;
    }
  }
  if (typeof loginId === "string" && /^[0-9a-f]{24}$/.test(loginId) && loginId !== DESKTOP_LOGIN_SENTINEL) {
    return loginId;
  }
  if (loginId === DESKTOP_LOGIN_SENTINEL) {
    return "";
  }
  if (typeof policyAccountId === "string" && isStrictAccountId(policyAccountId) && policyAccountId.trim() !== DESKTOP_LOGIN_SENTINEL) {
    return policyAccountId.trim();
  }
  return "";
}

export function partitionForAudit(auditId) {
  const safe = String(auditId || "").replace(/[^a-f0-9-]/gi, "");
  return `ladybox-audit-${safe}`;
}

/**
 * Computes the Proxy-Authorization username expected by Go's HostBrowserProxy (#8/#10):
 * - Account partition: "<accountId>" ("default" or 24-hex)
 * - Incognito partition: "incognito:<accountId>:<epoch>"
 * - OAuth login partition: "login:<loginId>"
 * - Diagnostic audit partition: "audit:<accountId>:<shortId>"
 */
export function proxyUsernameForPartition(meta) {
  if (!meta || typeof meta !== "object") return "default";
  const accountId = validateAccountId(meta.accountId);
  switch (meta.kind) {
    case "incognito":
      return `incognito:${accountId}:${String(meta.epoch || "1")}`;
    case "login":
      return `login:${String(meta.loginId || accountId)}`;
    case "audit":
      return `audit:${accountId}:${String(meta.auditId || "probe").slice(0, 16)}`;
    default:
      return accountId;
  }
}

export function isValidLoopbackPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

const BCP47_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const POSIX_LOCALE_RE = /^[A-Za-z]{2,3}(?:_[A-Za-z0-9]{2,8})?(?:\.[A-Za-z0-9_-]+)?$/;

function isValidIanaTimezone(raw) {
  if (typeof raw !== "string") return false;
  const tz = raw.trim();
  if (!tz || tz.length > 128 || /[\x00-\x1f\x7f\s]/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz }).resolvedOptions();
    return true;
  } catch {
    return false;
  }
}

/**
 * Synchronously reads `~/.ladybox/config.json` BEFORE `app.whenReady()` so the
 * main process can lock `process.env.TZ`/`LANG`/`LC_ALL`/`LANGUAGE` and Chromium
 * `--lang`/`--accept-lang` switches before any Renderer or Worker spawns.
 * Safely degrades to `UTC` + `en-US` + `en_US.UTF-8` on missing/corrupt config.
 */
export function readBootLocaleAndTimezone(configPath, { readFile = readFileSync } = {}) {
  const fallback = {
    timezone: "UTC",
    language: "en-US",
    acceptLanguages: "en-US,en",
    locale: "en_US.UTF-8",
  };
  if (typeof configPath !== "string" || !configPath.trim()) {
    return fallback;
  }
  try {
    const raw = readFile(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fallback;
    }

    const timezone = isValidIanaTimezone(parsed.timezone) ? parsed.timezone.trim() : fallback.timezone;

    const rawLang =
      typeof parsed.browser_language === "string" && parsed.browser_language.trim()
        ? parsed.browser_language.trim()
        : typeof parsed.language === "string" && parsed.language.trim()
          ? parsed.language.trim()
          : "";
    const firstLang = rawLang ? rawLang.split(",")[0].split(";")[0].trim() : "";
    const language = BCP47_TAG_RE.test(firstLang) ? firstLang : fallback.language;
    const acceptLanguages = expandAcceptLanguages(rawLang && BCP47_TAG_RE.test(firstLang) ? rawLang : language);

    const rawLocale = typeof parsed.locale === "string" ? parsed.locale.trim() : "";
    let locale = fallback.locale;
    if (rawLocale && POSIX_LOCALE_RE.test(rawLocale)) {
      locale = rawLocale;
    } else if (language.includes("-")) {
      const [base, ...rest] = language.split("-");
      const region = rest.find((seg) => seg.length === 2 || /^\d{3}$/.test(seg));
      locale = region ? `${base.toLowerCase()}_${region.toUpperCase()}.UTF-8` : fallback.locale;
    }

    return {
      timezone,
      language,
      acceptLanguages,
      locale,
    };
  } catch {
    return fallback;
  }
}

export function normalizeRuntimePolicy(raw = {}, prev = {}) {
  const prevAccountPolicies =
    prev?.account_policies && typeof prev.account_policies === "object" && !Array.isArray(prev.account_policies)
      ? Object.fromEntries(
          Object.entries(prev.account_policies).map(([k, v]) => [k, v && typeof v === "object" ? { ...v } : v]),
        )
      : {};
  const base = {
    account_id: "default",
    proxy_enabled: false,
    proxy_host: "127.0.0.1",
    proxy_port: 0,
    proxy_token: "",
    proxy_url: "",
    egress_open: false,
    egress_checking: false,
    timezone: "",
    language: "en-US",
    accept_languages: "en-US,en",
    probe_url: `http://${DIAGNOSTIC_PROBE_HOST}/`,
    allowed_local_ports: [],
    workbench_port: 0,
    ide_port: 0,
    downloads_dir: "",
    ...prev,
    account_policies: prevAccountPolicies,
  };

  const next = { ...base };
  if (typeof raw.account_id === "string" && isStrictAccountId(raw.account_id)) {
    next.account_id = raw.account_id.trim();
  }
  if (typeof raw.proxy_enabled === "boolean") {
    next.proxy_enabled = raw.proxy_enabled;
  }
  if (typeof raw.proxy_host === "string") {
    const h = raw.proxy_host.trim().toLowerCase();
    if (h === "127.0.0.1" || h === "localhost") next.proxy_host = "127.0.0.1";
  }
  if (Number.isInteger(raw.proxy_port) && raw.proxy_port >= 0 && raw.proxy_port <= 65535) {
    next.proxy_port = raw.proxy_port;
  }
  if (typeof raw.proxy_token === "string") {
    next.proxy_token = raw.proxy_token.trim();
  }
  if (typeof raw.proxy_url === "string") {
    const trimmed = raw.proxy_url.trim();
    if (!trimmed) {
      next.proxy_url = "";
    } else {
      try {
        const parsed = new URL(trimmed);
        if (
          parsed.protocol === "http:" &&
          (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
          parsed.port
        ) {
          const parsedPort = Number(parsed.port);
          if (isValidLoopbackPort(parsedPort)) {
            next.proxy_host = "127.0.0.1";
            next.proxy_port = parsedPort;
            next.proxy_url = `http://127.0.0.1:${parsedPort}`;
          }
        }
      } catch {
        // Ignore malformed proxy_url; fail-closed will engage.
      }
    }
  }
  if (next.proxy_port > 0 && isValidLoopbackPort(next.proxy_port)) {
    next.proxy_url = `http://127.0.0.1:${next.proxy_port}`;
  } else {
    next.proxy_port = 0;
    next.proxy_url = "";
  }
  if (typeof raw.egress_open === "boolean") {
    next.egress_open = raw.egress_open;
  }
  if (typeof raw.egress_checking === "boolean") {
    next.egress_checking = raw.egress_checking;
  }
  if (typeof raw.timezone === "string" && raw.timezone.trim().length <= 128) {
    next.timezone = raw.timezone.trim();
  }
  if (typeof raw.language === "string" && raw.language.trim()) {
    next.language = raw.language.trim().split(",")[0].trim() || "en-US";
  }
  if (typeof raw.accept_languages === "string" && raw.accept_languages.trim()) {
    next.accept_languages = expandAcceptLanguages(raw.accept_languages);
  } else if (typeof raw.language === "string" && raw.language.trim()) {
    next.accept_languages = expandAcceptLanguages(raw.language);
  }
  const hasExplicitAccountPolicies = Boolean(
    raw.account_policies && typeof raw.account_policies === "object" && !Array.isArray(raw.account_policies),
  );
  // When raw.account_policies is explicitly supplied (authoritative snapshot from Go),
  // replace rather than merge-keep deleted keys so accounts whose exit node was unbound
  // immediately revert to following the active global timezone/language instead of staying
  // locked on a stale country. Partial updates omitting account_policies preserve previous entries.
  const mergedAccountPolicies = hasExplicitAccountPolicies ? {} : { ...prevAccountPolicies };
  const explicitRawAccounts = new Set();
  if (hasExplicitAccountPolicies) {
    for (const [rawAcctId, entry] of Object.entries(raw.account_policies)) {
      if (!isStrictAccountId(rawAcctId) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
        continue;
      }
      const acctId = rawAcctId.trim();
      explicitRawAccounts.add(acctId);
      const prevEntry = prevAccountPolicies[acctId] || {};
      const tz =
        typeof entry.timezone === "string" && entry.timezone.trim().length <= 128
          ? entry.timezone.trim()
          : prevEntry.timezone || "";
      const lang =
        typeof entry.language === "string" && entry.language.trim()
          ? entry.language.trim().split(",")[0].trim() || ""
          : prevEntry.language || "";
      const acceptLangs =
        typeof entry.accept_languages === "string" && entry.accept_languages.trim()
          ? expandAcceptLanguages(entry.accept_languages)
          : typeof entry.language === "string" && entry.language.trim()
            ? expandAcceptLanguages(entry.language)
            : prevEntry.accept_languages || (lang ? expandAcceptLanguages(lang) : "");
      mergedAccountPolicies[acctId] = {
        timezone: tz,
        language: lang,
        accept_languages: acceptLangs,
      };
    }
  }
  // Cache the active account's effective top-level timezone/language into account_policies
  // ONLY for partial updates where account_policies was omitted (so legacy callers that switch
  // accounts via top-level fields without an authoritative account_policies map keep isolation).
  // When raw.account_policies IS explicitly provided, unbound accounts intentionally remain
  // absent from account_policies so they immediately track top-level global timezone/language.
  const activeAcct = next.account_id;
  if (!hasExplicitAccountPolicies && !explicitRawAccounts.has(activeAcct)) {
    const prevActiveEntry = mergedAccountPolicies[activeAcct] || {};
    const hasTopTz = typeof raw.timezone === "string" && raw.timezone.trim().length > 0;
    const hasTopLang = typeof raw.language === "string" && raw.language.trim().length > 0;
    const hasTopAccept = typeof raw.accept_languages === "string" && raw.accept_languages.trim().length > 0;
    const effectiveTz = hasTopTz ? next.timezone : prevActiveEntry.timezone || next.timezone;
    const effectiveLang = hasTopLang ? next.language : prevActiveEntry.language || next.language;
    const effectiveAccept = hasTopAccept
      ? next.accept_languages
      : hasTopLang
        ? expandAcceptLanguages(effectiveLang)
        : prevActiveEntry.accept_languages || next.accept_languages;
    if (effectiveTz || effectiveLang || effectiveAccept) {
      mergedAccountPolicies[activeAcct] = {
        timezone: effectiveTz,
        language: effectiveLang,
        accept_languages: effectiveAccept,
      };
    }
  }
  next.account_policies = mergedAccountPolicies;
  if (typeof raw.probe_url === "string" && raw.probe_url.trim()) {
    try {
      const parsed = new URL(raw.probe_url.trim());
      if (parsed.protocol === "http:" && DIAGNOSTIC_PROBE_HOSTS.has(parsed.hostname)) {
        next.probe_url = parsed.href;
      }
    } catch {
      // Keep default probe_url
    }
  }
  if (Array.isArray(raw.allowed_local_ports)) {
    next.allowed_local_ports = [
      ...new Set(
        raw.allowed_local_ports
          .map((p) => Number(p))
          .filter((p) => isValidLoopbackPort(p)),
      ),
    ];
  }
  if (Number.isInteger(raw.workbench_port) && raw.workbench_port >= 0 && raw.workbench_port <= 65535) {
    next.workbench_port = raw.workbench_port;
  }
  if (Number.isInteger(raw.ide_port) && raw.ide_port >= 0 && raw.ide_port <= 65535) {
    next.ide_port = raw.ide_port;
  }
  if (typeof raw.downloads_dir === "string") {
    next.downloads_dir = raw.downloads_dir.trim();
  }
  return next;
}

/**
 * Resolves the effective timezone/language/accept_languages policy for a specific
 * account, consulting `policy.account_policies[accountId]` before falling back to
 * top-level defaults so background accounts never inherit the active account's
 * locale/timezone on switch.
 */
export function resolveAccountPolicyFromRuntime(policy = {}, accountId = "") {
  const safeAccount = validateAccountId(accountId || policy?.account_id);
  const override =
    policy?.account_policies && typeof policy.account_policies === "object"
      ? policy.account_policies[safeAccount]
      : null;
  const timezone =
    (override && typeof override.timezone === "string" && override.timezone.trim()) ||
    (typeof policy?.timezone === "string" ? policy.timezone.trim() : "");
  const language =
    (override && typeof override.language === "string" && override.language.trim()) ||
    (typeof policy?.language === "string" && policy.language.trim()) ||
    "en-US";
  const accept_languages =
    (override && typeof override.accept_languages === "string" && override.accept_languages.trim()
      ? expandAcceptLanguages(override.accept_languages)
      : "") ||
    (override && typeof override.language === "string" && override.language.trim()
      ? expandAcceptLanguages(override.language)
      : "") ||
    (typeof policy?.accept_languages === "string" && policy.accept_languages.trim()
      ? expandAcceptLanguages(policy.accept_languages)
      : expandAcceptLanguages(language));

  return {
    ...policy,
    account_id: safeAccount,
    timezone,
    language,
    accept_languages,
  };
}

/**
 * Returns the Electron `session.setProxy()` config for isolated browser partitions.
 *
 * Fail-Closed invariant:
 * - Active Go proxy ONLY when `proxy_enabled && (egress_open || egress_checking) && valid loopback port`.
 * - During `egress_checking`, we MUST keep pointing at Go's proxy so `192.0.2.254` diagnostic
 *   probes and `SetFault(true)` 503 drills execute through EgressGate.
 * - Otherwise, bind to dead loopback sinkhole `http://127.0.0.1:1` with `<-loopback>` so NO
 *   traffic (HTTP/HTTPS/WS/WSS/SW/preconnect) can ever reach the host network directly.
 */
export function buildProxyConfig(policy) {
  const canUseGoProxy =
    Boolean(policy?.proxy_enabled) &&
    (Boolean(policy?.egress_open) || Boolean(policy?.egress_checking)) &&
    isValidLoopbackPort(policy?.proxy_port);

  if (canUseGoProxy) {
    return {
      mode: "fixed_servers",
      proxyRules: `http://127.0.0.1:${policy.proxy_port}`,
      proxyBypassRules: ISOLATED_PROXY_BYPASS_RULES,
    };
  }
  return {
    mode: "fixed_servers",
    proxyRules: DEAD_PROXY_RULES,
    proxyBypassRules: ISOLATED_PROXY_BYPASS_RULES,
  };
}

function parseIPv4Octets(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const out = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIPv6Groups(raw) {
  if (typeof raw !== "string" || !raw.includes(":")) return null;
  // Strip optional zone id (%en0)
  const zoneIdx = raw.indexOf("%");
  const addr = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;
  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIPv4Octets(tok);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isIPv4LoopbackOrUnspecified(hi, lo) {
  const firstOctet = (hi >> 8) & 0xff;
  return firstOctet === 127 || (hi === 0 && lo === 0);
}

export function isLoopbackOrLocalHost(hostname) {
  const raw = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const host = raw.replace(/\.+$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0:0:0:0:0:0:0:0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (/^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host)) {
    return true;
  }
  const v6 = parseIPv6Groups(host);
  if (v6) {
    const allZeroPrefix6 =
      v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0;
    // Unspecified :: or loopback ::1
    if (allZeroPrefix6 && v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)) {
      return true;
    }
    // IPv4-compatible ::w.x.y.z
    if (allZeroPrefix6 && isIPv4LoopbackOrUnspecified(v6[6], v6[7])) {
      return true;
    }
    // IPv4-mapped ::ffff:w.x.y.z
    if (
      v6[0] === 0 &&
      v6[1] === 0 &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0 &&
      v6[5] === 0xffff &&
      isIPv4LoopbackOrUnspecified(v6[6], v6[7])
    ) {
      return true;
    }
    // IPv4-translated ::ffff:0:w.x.y.z (RFC 2765 / SIIT)
    if (
      v6[0] === 0 &&
      v6[1] === 0 &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0xffff &&
      v6[5] === 0 &&
      isIPv4LoopbackOrUnspecified(v6[6], v6[7])
    ) {
      return true;
    }
    // NAT64 well-known prefix 64:ff9b::w.x.y.z
    if (
      v6[0] === 0x0064 &&
      v6[1] === 0xff9b &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0 &&
      v6[5] === 0 &&
      isIPv4LoopbackOrUnspecified(v6[6], v6[7])
    ) {
      return true;
    }
    // Link-local fe80::/10
    if ((v6[0] & 0xffc0) === 0xfe80) {
      return true;
    }
  }
  return false;
}

/**
 * Defense-in-depth `webRequest.onBeforeRequest` evaluator for isolated partitions.
 * Blocks host loopback/management ports, enforces Fail-Closed when egress is closed,
 * and allows `192.0.2.254` ONLY while `egress_checking` is true.
 */
export function evaluateIsolatedRequest(rawUrl, policy = {}, hostControlPort = 0) {
  if (typeof rawUrl !== "string" || !rawUrl) {
    return { allow: false, reason: "invalid_url" };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allow: false, reason: "invalid_url" };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (
    protocol === "about:" ||
    protocol === "data:" ||
    protocol === "blob:" ||
    protocol === "devtools:" ||
    protocol === "chrome-extension:"
  ) {
    return { allow: true, reason: "internal_scheme" };
  }

  if (protocol !== "http:" && protocol !== "https:" && protocol !== "ws:" && protocol !== "wss:") {
    return { allow: false, reason: "unsupported_scheme" };
  }

  const host = parsed.hostname.toLowerCase();
  const port = parsed.port
    ? Number(parsed.port)
    : protocol === "https:" || protocol === "wss:"
      ? 443
      : 80;

  // Check loopback / local host rules FIRST (even when egress is open).
  if (isLoopbackOrLocalHost(host)) {
    if (!isValidLoopbackPort(port)) {
      return { allow: false, reason: "loopback_blocked" };
    }
    const forbiddenPorts = new Set(
      [policy.workbench_port, policy.ide_port, policy.proxy_port, hostControlPort].filter(
        (p) => Number.isInteger(p) && p > 0,
      ),
    );
    if (forbiddenPorts.has(port)) {
      return { allow: false, reason: "host_port_blocked" };
    }
    const allowedPorts = Array.isArray(policy.allowed_local_ports) ? policy.allowed_local_ports : [];
    const canRouteViaProxy =
      Boolean(policy.proxy_enabled) &&
      (Boolean(policy.egress_open) || Boolean(policy.egress_checking)) &&
      isValidLoopbackPort(policy.proxy_port);
    if (allowedPorts.includes(port) && canRouteViaProxy) {
      return { allow: true, reason: "allowed_vm_loopback" };
    }
    return { allow: false, reason: "loopback_blocked" };
  }

  // Diagnostic probe target (192.0.2.254 / 198.18.0.254): allowed ONLY during egress_checking via Go proxy.
  if (DIAGNOSTIC_PROBE_HOSTS.has(host)) {
    if (
      Boolean(policy.egress_checking) &&
      Boolean(policy.proxy_enabled) &&
      isValidLoopbackPort(policy.proxy_port)
    ) {
      return { allow: true, reason: "egress_probe" };
    }
    return { allow: false, reason: "probe_blocked" };
  }

  // External traffic: strict Fail-Closed unless proxy is enabled, valid, and gate is open.
  if (
    !policy.proxy_enabled ||
    !policy.egress_open ||
    !isValidLoopbackPort(policy.proxy_port)
  ) {
    return { allow: false, reason: "fail_closed" };
  }

  return { allow: true, reason: "egress_open" };
}

export function expandAcceptLanguages(language = "en-US") {
  const raw = String(language || "en-US").trim();
  const tags = raw
    .split(",")
    .map((item) => item.split(";")[0].trim())
    .filter(Boolean);
  const primary = tags[0] || "en-US";
  const base = primary.split("-")[0].toLowerCase();
  const out = [];
  const push = (tag) => {
    if (tag && !out.some((existing) => existing.toLowerCase() === tag.toLowerCase())) {
      out.push(tag);
    }
  };
  for (const tag of tags) push(tag);
  if (primary.includes("-")) push(base);
  if (base !== "en") {
    push("en-US");
    push("en");
  }
  return out.join(",");
}

export function formatAcceptLanguageHeader(acceptLanguages = "en-US,en") {
  const tags = expandAcceptLanguages(acceptLanguages).split(",").filter(Boolean);
  if (tags.length <= 1) return tags[0] || "en-US";
  return tags
    .map((tag, idx) => {
      if (idx === 0) return tag;
      const q = Math.max(0.1, Number((1 - idx * 0.1).toFixed(1)));
      return `${tag};q=${q}`;
    })
    .join(",");
}

let cachedMacOSPlatformVersion = "";

export function detectMacOSPlatformVersion() {
  if (cachedMacOSPlatformVersion) return cachedMacOSPlatformVersion;
  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("/usr/bin/sw_vers", ["-productVersion"], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const parts = raw.split(".").map((n) => Number.parseInt(n, 10));
      if (Number.isFinite(parts[0]) && parts[0] > 0) {
        const major = parts[0];
        const minor = Number.isFinite(parts[1]) ? parts[1] : 0;
        const patch = Number.isFinite(parts[2]) ? parts[2] : 0;
        cachedMacOSPlatformVersion = `${major}.${minor}.${patch}`;
        return cachedMacOSPlatformVersion;
      }
    } catch {}
  }
  try {
    // Fallback Darwin major -> macOS major mapping (Darwin 23=14, 24=15, 25+=26+)
    const parts = os.release().split(".").map((n) => Number.parseInt(n, 10));
    const darwinMajor = Number.isFinite(parts[0]) ? parts[0] : 24;
    const macMajor = darwinMajor >= 25 ? darwinMajor + 1 : darwinMajor >= 20 ? darwinMajor - 9 : 14;
    const macMinor = Number.isFinite(parts[1]) ? parts[1] : 0;
    cachedMacOSPlatformVersion = `${macMajor}.${macMinor}.0`;
    return cachedMacOSPlatformVersion;
  } catch {
    return "15.0.0";
  }
}

// Mirrors Chromium's GenerateBrandVersionList (components/embedder_support/user_agent_utils.cc)
// so GREASE brand, version, and ordering stay consistent with the embedded Chromium major version.
const GREASE_CHARS = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
const GREASE_VERSIONS = ["8", "99", "24"];
const GREASE_ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

export function buildChromiumBrandLists(chromeVersion = "134.0.0.0") {
  const fullVersion = String(chromeVersion || "134.0.0.0").trim();
  const majorStr = fullVersion.split(".")[0] || "134";
  const seed = Number.parseInt(majorStr, 10) || 134;
  const greaseBrand = `Not${GREASE_CHARS[seed % GREASE_CHARS.length]}A${GREASE_CHARS[(seed + 1) % GREASE_CHARS.length]}Brand`;
  const greaseVersion = GREASE_VERSIONS[seed % GREASE_VERSIONS.length];
  const order = GREASE_ORDERS[seed % GREASE_ORDERS.length];

  const baseBrands = [
    { brand: greaseBrand, version: greaseVersion },
    { brand: "Chromium", version: majorStr },
    { brand: "Google Chrome", version: majorStr },
  ];
  const baseFull = [
    { brand: greaseBrand, version: `${greaseVersion}.0.0.0` },
    { brand: "Chromium", version: fullVersion },
    { brand: "Google Chrome", version: fullVersion },
  ];

  const brands = new Array(3);
  const fullVersionList = new Array(3);
  for (let i = 0; i < 3; i += 1) {
    brands[order[i]] = baseBrands[i];
    fullVersionList[order[i]] = baseFull[i];
  }
  return { fullVersion, major: majorStr, brands, fullVersionList };
}

export function buildCleanChromeUserAgent(rawUA = "", chromeVersion = "") {
  const verMatch =
    (typeof chromeVersion === "string" && chromeVersion.trim()) ||
    String(rawUA).match(/Chrome\/([0-9.]+)/)?.[1] ||
    "134.0.0.0";
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${verMatch} Safari/537.36`;
}

export function buildUserAgentMetadata(
  chromeVersion = "134.0.0.0",
  platformVersion = detectMacOSPlatformVersion(),
  arch = process.arch,
) {
  const { fullVersion, brands, fullVersionList } = buildChromiumBrandLists(chromeVersion);
  return {
    brands,
    fullVersionList,
    fullVersion,
    platform: "macOS",
    platformVersion,
    architecture: arch === "arm64" ? "arm" : "x86",
    bitness: "64",
    model: "",
    mobile: false,
    wow64: false,
  };
}

function formatBrandListHeader(list) {
  return list.map((item) => `"${item.brand}";v="${item.version}"`).join(", ");
}

/**
 * Low-entropy Sec-CH-UA headers (only sent on secure contexts where Chromium emits them).
 */
export function buildSecChUaHeaders(chromeVersion = "134.0.0.0") {
  const meta = buildUserAgentMetadata(chromeVersion);
  return {
    "Sec-CH-UA": formatBrandListHeader(meta.brands),
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"macOS"',
  };
}

/**
 * High-entropy Sec-CH-UA headers — ONLY used to sanitize headers that Chromium
 * already decided to send after an explicit `Accept-CH` negotiation. Never
 * inject these unconditionally on first requests.
 */
export function buildSecChUaHighEntropyHeaders(
  chromeVersion = "134.0.0.0",
  platformVersion = detectMacOSPlatformVersion(),
) {
  const meta = buildUserAgentMetadata(chromeVersion, platformVersion);
  return {
    "Sec-CH-UA-Full-Version-List": formatBrandListHeader(meta.fullVersionList),
    "Sec-CH-UA-Full-Version": `"${meta.fullVersion}"`,
    "Sec-CH-UA-Platform-Version": `"${meta.platformVersion}"`,
    "Sec-CH-UA-Arch": `"${meta.architecture}"`,
    "Sec-CH-UA-Bitness": `"${meta.bitness}"`,
    "Sec-CH-UA-Model": '""',
    "Sec-CH-UA-WoW64": "?0",
  };
}

const SENSITIVE_AUTH_HOSTS = new Set([
  "accounts.google.com",
  "accounts.youtube.com",
  "myaccount.google.com",
  "ogs.google.com",
  "gds.google.com",
]);

const OAUTH_POPUP_HOSTS = new Set([
  "accounts.google.com",
  "appleid.apple.com",
  "login.microsoftonline.com",
  "login.live.com",
  "github.com",
  "auth0.com",
]);

/**
 * Returns true for strict identity-provider origins (notably Google Sign-In)
 * where keeping an active CDP `debugger.attach()` session triggers anti-automation
 * sign-in rejection (`accounts.google.com/v3/signin/rejected`).
 */
export function isSensitiveAuthURL(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return SENSITIVE_AUTH_HOSTS.has(host) || host.endsWith(".accounts.google.com");
  } catch {
    return false;
  }
}

/**
 * Returns true when Google explicitly rejected sign-in inside the embedded browser
 * (`https://accounts.google.com/v3/signin/rejected?...`).
 */
export function isGoogleSignInRejectedURL(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return (
      (host === "accounts.google.com" || host.endsWith(".accounts.google.com")) &&
      parsed.pathname.toLowerCase().includes("/signin/rejected")
    );
  } catch {
    return false;
  }
}

/**
 * Returns true when a popup URL represents a standard third-party OAuth sign-in
 * flow that relies on `window.opener` / `postMessage` to complete.
 */
export function isOAuthPopupURL(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (SENSITIVE_AUTH_HOSTS.has(host) || OAUTH_POPUP_HOSTS.has(host)) return true;
    if (host.endsWith(".auth0.com") || host.endsWith(".okta.com")) return true;
    const path = parsed.pathname.toLowerCase();
    return path.includes("/oauth") || path.includes("/signin") || path.includes("/authorize");
  } catch {
    return false;
  }
}

export function parseBrowserSettingsURL(value) {
  if (typeof value !== "string") return null;
  const match = /^(?:ladybox|cage):\/\/settings(?:#(general|appearance|privacy|extensions|about))?\/?$/i.exec(
    value.trim(),
  );
  if (!match) return null;
  return (match[1] || "general").toLowerCase();
}

export function checkedBrowserURL(value) {
  if (typeof value !== "string") {
    throw new Error("Only HTTP(S) URLs and supported browser pages are accepted");
  }
  const trimmed = value.trim();
  if (trimmed === "about:blank") return trimmed;
  const settingsSection = parseBrowserSettingsURL(trimmed);
  if (settingsSection) {
    return `${BROWSER_SETTINGS_URL_PREFIX}${settingsSection}`;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const url = new URL(trimmed);
    if (url.username || url.password) {
      throw new Error("Only HTTP(S) URLs without credentials are accepted");
    }
    return url.href;
  }
  throw new Error("Only HTTP(S) URLs and supported browser pages are accepted");
}

export function validateLoginRequest(login, address) {
  if (typeof login !== "string" || !LOGIN_ID_RE.test(login)) {
    throw new Error("登录任务无效");
  }
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Error("仅可打开官方登录地址");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !OFFICIAL_LOGIN_HOSTS.has(url.hostname.toLowerCase())
  ) {
    throw new Error("仅可打开官方登录地址");
  }
  return url;
}

export function validateHostHeader(hostHeader, expectedPort) {
  if (typeof hostHeader !== "string" || !Number.isInteger(expectedPort) || expectedPort <= 0) {
    return false;
  }
  return hostHeader.trim().toLowerCase() === `127.0.0.1:${expectedPort}`;
}

export function validatedConnectionID(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "disconnected" || Buffer.byteLength(trimmed, "utf8") > 128) {
    return null;
  }
  return CONNECTION_ID_RE.test(trimmed) ? trimmed : null;
}

export function sanitizedConnectionID(raw) {
  return validatedConnectionID(raw) ?? "local";
}

export function parseHexColor(hexString) {
  if (typeof hexString !== "string" || !HEX_COLOR_RE.test(hexString)) return null;
  const value = Number.parseInt(hexString.slice(1), 16);
  const r = ((value >> 16) & 0xff) / 255;
  const g = ((value >> 8) & 0xff) / 255;
  const b = (value & 0xff) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return { hex: hexString.toLowerCase(), isDark: luminance < 0.45 };
}

export function normalizedWindowTitle(webTitle, controllerNeedsUpdate) {
  if (typeof webTitle !== "string") return null;
  const raw = webTitle.trim();
  if (!raw) return null;
  const baseTitle = raw.slice(0, 200);
  if (controllerNeedsUpdate) {
    return baseTitle.endsWith("（更新待完成）") ? baseTitle : `${baseTitle}（更新待完成）`;
  }
  return baseTitle;
}

export function nextPageZoom(current, deltaSteps) {
  const raw = Number(current || DEFAULT_PAGE_ZOOM) + Number(deltaSteps || 0) * PAGE_ZOOM_STEP;
  const clamped = Math.min(Math.max(raw, MIN_PAGE_ZOOM), MAX_PAGE_ZOOM);
  return Math.round(clamped * 100) / 100;
}

export function isControlledMainFrameURL(rawUrl, expectedPort) {
  if (!Number.isInteger(expectedPort) || expectedPort <= 0 || !rawUrl) return false;
  try {
    const url = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
    return (
      url.protocol === "http:" &&
      url.hostname.toLowerCase() === "localhost" &&
      !url.username &&
      !url.password &&
      Number(url.port) === expectedPort
    );
  } catch {
    return false;
  }
}

export function isSplashPageURL(rawUrl, splashPath) {
  if (typeof rawUrl !== "string" || !rawUrl || typeof splashPath !== "string" || !splashPath) {
    return false;
  }
  try {
    const expected = pathToFileURL(resolve(splashPath));
    const actual = new URL(rawUrl);
    return actual.protocol === "file:" && actual.pathname === expected.pathname;
  } catch {
    return false;
  }
}

export function isTrustedMainWindowSender(
  event,
  mainWindow,
  expectedPort,
  { allowSplash = false, splashPath = "" } = {},
) {
  if (!event || !mainWindow || mainWindow.isDestroyed?.()) return false;
  const mainWebContents = mainWindow.webContents;
  if (!mainWebContents || event.sender !== mainWebContents) return false;
  if (
    !event.senderFrame ||
    !mainWebContents.mainFrame ||
    event.senderFrame !== mainWebContents.mainFrame
  ) {
    return false;
  }
  const senderUrl = event.senderFrame.url || "";
  if (isControlledMainFrameURL(senderUrl, expectedPort)) return true;
  if (allowSplash && isSplashPageURL(senderUrl, splashPath)) return true;
  return false;
}

/**
 * Defense-in-depth `webRequest.onBeforeRequest` allowlist for the main workbench
 * `defaultSession`. Permits only the local workbench/IDE loopback servers,
 * bundled splash files, and non-network internal schemes (about/data/blob/devtools).
 */
export function evaluateWorkbenchRequest(
  rawUrl,
  { expectedPort = 0, expectedIdePort = 0, splashPath = "" } = {},
) {
  if (typeof rawUrl !== "string" || !rawUrl) {
    return { allow: false, reason: "invalid_url" };
  }
  if (rawUrl === "about:blank" || rawUrl === "about:srcdoc") {
    return { allow: true, reason: "internal_scheme" };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allow: false, reason: "invalid_url" };
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "data:" || protocol === "devtools:") {
    return { allow: true, reason: "internal_scheme" };
  }
  if (protocol === "blob:") {
    if (
      (expectedPort > 0 && rawUrl.startsWith(`blob:http://localhost:${expectedPort}/`)) ||
      (expectedIdePort > 0 && rawUrl.startsWith(`blob:http://localhost:${expectedIdePort}/`))
    ) {
      return { allow: true, reason: "controlled_blob" };
    }
    return { allow: false, reason: "untrusted_blob" };
  }
  if (protocol === "file:") {
    if (!splashPath) return { allow: false, reason: "file_blocked" };
    const splashDir = dirname(resolve(splashPath));
    const allowedFiles = new Set([
      pathToFileURL(resolve(splashPath)).pathname,
      pathToFileURL(join(splashDir, "crest.webp")).pathname,
    ]);
    if (allowedFiles.has(parsed.pathname)) {
      return { allow: true, reason: "splash_asset" };
    }
    return { allow: false, reason: "file_blocked" };
  }
  if (protocol === "http:" || protocol === "ws:") {
    if (parsed.hostname.toLowerCase() !== "localhost" || parsed.username || parsed.password) {
      return { allow: false, reason: "external_blocked" };
    }
    const port = Number(parsed.port);
    if ((expectedPort > 0 && port === expectedPort) || (expectedIdePort > 0 && port === expectedIdePort)) {
      return { allow: true, reason: "controlled_local" };
    }
    return { allow: false, reason: "port_blocked" };
  }
  return { allow: false, reason: "unsupported_scheme" };
}

export function isControlledWorkbenchPermissionOrigin(rawOrigin, expectedPort, expectedIdePort) {
  if (typeof rawOrigin !== "string" || !rawOrigin) return false;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "http:" || parsed.hostname.toLowerCase() !== "localhost" || parsed.username || parsed.password) {
      return false;
    }
    const port = Number(parsed.port);
    return (expectedPort > 0 && port === expectedPort) || (expectedIdePort > 0 && port === expectedIdePort);
  } catch {
    return false;
  }
}

/**
 * Returns true ONLY for trustworthy secure origins allowed to receive
 * `ISOLATED_ALLOWED_PERMISSIONS` inside an isolated browser partition:
 * - Public `https:` origins (excluding unapproved loopback/host ports)
 * - Explicitly allowlisted local dev ports on `http://127.0.0.1:<allowed>` or
 *   `http://localhost:<allowed>` (never host management/proxy/control ports)
 * Rejects plain `http:` external origins, `about:`, `data:`, `file:`, `blob:`, etc.
 */
export function isIsolatedSecurePermissionOrigin(rawUrl, policy = {}, hostControlPort = 0) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || !parsed.hostname) return false;
  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port ? Number(parsed.port) : protocol === "https:" ? 443 : 80;

  const forbiddenPorts = new Set(
    [policy.workbench_port, policy.ide_port, policy.proxy_port, hostControlPort].filter(
      (p) => Number.isInteger(p) && p > 0,
    ),
  );
  const allowedPorts = Array.isArray(policy.allowed_local_ports) ? policy.allowed_local_ports : [];

  if (protocol === "https:") {
    if (isLoopbackOrLocalHost(host)) {
      return isValidLoopbackPort(port) && !forbiddenPorts.has(port) && allowedPorts.includes(port);
    }
    return true;
  }

  if (protocol === "http:") {
    const cleanHost = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (cleanHost !== "127.0.0.1" && cleanHost !== "localhost") {
      return false;
    }
    return isValidLoopbackPort(port) && !forbiddenPorts.has(port) && allowedPorts.includes(port);
  }

  return false;
}

/**
 * Strict permission evaluator for isolated browser partitions (both
 * `setPermissionRequestHandler` and `setPermissionCheckHandler`).
 * Fails closed on null/destroyed WebContents, mismatched sessions, non-secure
 * contexts (`http:` external / `about:` / `data:` / `file:`), and cross-origin
 * or opaque subframes.
 */
export function evaluateIsolatedPermission({
  wc,
  expectedSession = null,
  permission,
  requestingOrigin = "",
  details = null,
  policy = {},
  hostControlPort = 0,
} = {}) {
  if (!ISOLATED_ALLOWED_PERMISSIONS.has(permission)) return false;
  if (!wc || wc.isDestroyed?.()) return false;
  if (expectedSession && wc.session && wc.session !== expectedSession) return false;

  const topUrl = (typeof wc.getURL === "function" ? wc.getURL() : "") || details?.embeddingOrigin || "";
  if (!isIsolatedSecurePermissionOrigin(topUrl, policy, hostControlPort)) {
    return false;
  }

  const reqUrl =
    details?.requestingUrl ||
    details?.securityOrigin ||
    requestingOrigin ||
    (details?.isMainFrame === false ? "" : topUrl);
  if (!isIsolatedSecurePermissionOrigin(reqUrl, policy, hostControlPort)) {
    return false;
  }

  try {
    const topOrigin = new URL(topUrl).origin;
    const reqOrigin = new URL(reqUrl).origin;
    if (topOrigin !== reqOrigin) {
      return false;
    }
  } catch {
    return false;
  }

  return true;
}

export function isControlledSubframeURL(rawUrl, expectedPort, expectedIdePort) {
  if (!rawUrl) return false;
  if (rawUrl === "about:blank" || rawUrl === "about:srcdoc") return true;
  if (
    expectedIdePort > 0 &&
    typeof rawUrl === "string" &&
    rawUrl.startsWith(`blob:http://localhost:${expectedIdePort}/`)
  ) {
    return true;
  }
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" || url.hostname.toLowerCase() !== "localhost" || url.username || url.password) {
      return false;
    }
    const port = Number(url.port);
    return (expectedPort > 0 && port === expectedPort) || (expectedIdePort > 0 && port === expectedIdePort);
  } catch {
    return false;
  }
}

export function isRoutableExternalURL(rawUrl, expectedPort, expectedIdePort) {
  if (typeof rawUrl !== "string" || !rawUrl || Buffer.byteLength(rawUrl, "utf8") > MAX_EXTERNAL_URL_LENGTH) {
    return false;
  }
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (!url.hostname) return false;
    if (url.protocol === "http:" && url.hostname.toLowerCase() === "localhost") {
      const port = Number(url.port);
      if (port === expectedPort || (expectedIdePort > 0 && port === expectedIdePort)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isWindowsReservedName(name) {
  const dot = name.indexOf(".");
  const stem = (dot >= 0 ? name.slice(0, dot) : name).replace(/[. ]+$/, "");
  return WINDOWS_RESERVED_RE.test(stem);
}

function truncateUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

export function isValidDownloadName(name) {
  if (typeof name !== "string" || !name || name.length > 1024 || Buffer.byteLength(name, "utf8") > 255) {
    return false;
  }
  if (basename(name) !== name || name === "." || name === ".." || name.includes("/")) return false;
  if (/[. ]$/.test(name)) return false;
  if (/[\x00-\x1f\x7f-\x9f\\:*?"<>|]|\p{Cf}/u.test(name)) return false;
  return !isWindowsReservedName(name);
}

export function sanitizeDownloadName(suggested, mimeType = "") {
  const raw = typeof suggested === "string" ? basename(suggested.replace(/\\/g, "/")) : "";
  let cleaned = raw
    .replace(CONTROL_OR_BIDI_RE, "")
    .replace(WINDOWS_FORBIDDEN_RE, "_")
    .replace(/[. ]+$/, "")
    .trim();
  while (cleaned.startsWith(".")) cleaned = cleaned.slice(1);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    switch (String(mimeType || "").toLowerCase()) {
      case "image/png":
        cleaned = "download.png";
        break;
      case "image/jpeg":
        cleaned = "download.jpg";
        break;
      case "image/webp":
        cleaned = "download.webp";
        break;
      case "application/json":
        cleaned = "download.json";
        break;
      case "application/zip":
        cleaned = "download.zip";
        break;
      default:
        cleaned = "download";
    }
  }
  if (isWindowsReservedName(cleaned)) cleaned = "_" + cleaned;
  if (Buffer.byteLength(cleaned, "utf8") > 255) {
    const dot = cleaned.lastIndexOf(".");
    let ext = dot > 0 ? cleaned.slice(dot) : "";
    let root = dot > 0 ? cleaned.slice(0, dot) : cleaned;
    if (Buffer.byteLength(ext, "utf8") >= 255) {
      ext = "";
      root = cleaned;
    }
    root = truncateUtf8Bytes(root, 255 - Buffer.byteLength(ext, "utf8")).replace(/[. ]+$/, "");
    cleaned = (root || "download") + ext;
  }
  return isValidDownloadName(cleaned) ? cleaned : "download";
}

export function fileCommandProtectsQuit(args = []) {
  if (!Array.isArray(args) || !args.length) return false;
  const command = args[0];
  const positional = [];
  for (let i = 1; i < args.length; ) {
    const arg = args[i];
    if (arg === "--connection") {
      i += 2;
      continue;
    }
    if (String(arg).startsWith("--")) {
      i += 1;
      continue;
    }
    positional.push(arg);
    i += 1;
  }
  switch (command) {
    case "diagnostics":
    case "upload-files":
      return true;
    case "browser-file":
      return positional[0] === "save";
    case "clipboard-files":
      return positional[0] === "send" || positional[0] === "receive";
    default:
      return false;
  }
}

/**
 * Resolves the canonical desktop profile paths and home directory on startup.
 * On macOS, native apps resolve the user's real home directory via passwd
 * (matching FileManager.default.homeDirectoryForCurrentUser and Chromium's
 * userData path), rather than inherited shell $HOME overrides from IDE
 * sandboxes or multi-profile wrappers (e.g. ~/.sandbox-profiles/<name>/home).
 */
export function resolveDesktopEnvironment({
  env = process.env,
  platform = process.platform,
  getPasswdHome = () => {
    try {
      return os.userInfo().homedir;
    } catch {
      return "";
    }
  },
  getEnvHome = () => os.homedir(),
} = {}) {
  const rawExplicitConfig = typeof env?.LADYBOX_CONFIG === "string" ? env.LADYBOX_CONFIG.trim() : "";
  const explicitConfig = rawExplicitConfig ? resolve(rawExplicitConfig) : "";
  const allowEnvHome = env?.LADYBOX_ALLOW_ENV_HOME === "1";
  const passwdHome = platform === "darwin" ? String(getPasswdHome() || "").trim() : "";
  const usePasswdHome = Boolean(!explicitConfig && !allowEnvHome && passwdHome && isAbsolute(passwdHome));
  const homeDir = usePasswdHome ? passwdHome : String(getEnvHome() || passwdHome || "").trim();
  const configPath = explicitConfig || join(homeDir, ".ladybox", "config.json");
  const profileDir = dirname(configPath);
  const stateDir = join(profileDir, "host-browser");

  return {
    homeDir,
    configPath,
    profileDir,
    stateDir,
    normalizeHome: usePasswdHome,
  };
}
