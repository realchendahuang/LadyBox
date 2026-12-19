import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { handleSessionCookies } from "./cookies.mjs";
import { HostDownloadManager } from "./downloads.mjs";
import { EmulationController } from "./emulation.mjs";
import { HostExtensionsManager } from "./extensions.mjs";
import {
  BROWSER_SETTINGS_SECTIONS,
  BROWSER_SETTINGS_URL_PREFIX,
  buildCleanChromeUserAgent,
  buildProxyConfig,
  buildSecChUaHeaders,
  buildSecChUaHighEntropyHeaders,
  checkedBrowserURL,
  DEAD_PROXY_RULES,
  DEFAULT_PAGE_ZOOM,
  evaluateIsolatedPermission,
  evaluateIsolatedRequest,
  expandAcceptLanguages,
  FAIL_CLOSED_REASONS,
  formatAcceptLanguageHeader,
  ISOLATED_PROXY_BYPASS_RULES,
  isAllowedIsolatedNavigationURL,
  isGoogleSignInRejectedURL,
  isOAuthPopupURL,
  isSensitiveAuthURL,
  isStrictAccountId,
  isValidDownloadName,
  mapFailClosedReason,
  MAX_PAGE_ZOOM,
  MIN_PAGE_ZOOM,
  normalizeRuntimePolicy,
  parseBrowserSettingsURL,
  partitionForAccount,
  partitionForIncognito,
  partitionForLogin,
  proxyUsernameForPartition,
  resolveAccountPolicyFromRuntime,
  resolveLoginAccountId,
  validateAccountId,
  validateLoginRequest,
} from "./policy.mjs";

const _require = createRequire(import.meta.url);
const defaultElectron = (() => {
  try {
    const mod = _require("electron");
    return typeof mod === "object" && mod !== null ? mod : null;
  } catch {
    return null;
  }
})();

const UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;
const LEGACY_EXTERNAL_BROWSER_DIR = ["isolated", "chrome"].join("-");
const FAVICON_DECODER_PARTITION = "ladybox-favicon-decode";
const LOGIN_TTL_MS = 15 * 60 * 1000;
export const MAX_TOTAL_TABS = 40;
const MAX_OAUTH_POPUP_DEPTH = 4;
const DEFAULT_BROADCAST_COALESCE_MS = 40;
const MAX_TAB_CONSOLE_ERRORS = 50;
const MAX_CONSOLE_MESSAGE_LENGTH = 1000;
const MAX_CONSOLE_SOURCE_LENGTH = 512;
const MAX_FAVICON_FETCH_BYTES = 512 * 1024;
const MAX_FAVICON_DATA_URL_LENGTH = 8192;
const MAX_FAVICON_REDIRECTS = 3;
const FAVICON_FETCH_TIMEOUT_MS = 8000;
const PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
const RASTER_DATA_URL_RE =
  /^data:(image\/(?:png|jpeg|jpg|webp|gif|bmp|x-icon|vnd\.microsoft\.icon|avif));base64,([A-Za-z0-9+/=\s]+)$/i;
const ALLOWED_RASTER_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/avif",
]);
const SETTINGS_SECTIONS = BROWSER_SETTINGS_SECTIONS;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|access[_-]?token|auth[_-]?token|refresh[_-]?token|api[_-]?key|apikey|key|secret|password|session[_-]?key|cf[_-]?clearance|csrf[_-]?token|code|state)=)[^&#\s"']+/gi;

function sanitizePublicURLForFeedback(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return "about:blank";
  const trimmed = rawUrl.trim();
  if (trimmed === "about:blank") return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    parsed.username = "";
    parsed.password = "";
    return parsed.href.replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]");
  } catch {
    return "";
  }
}

function sanitizeConsoleSource(rawSource) {
  if (typeof rawSource !== "string" || !rawSource.trim()) return "";
  const cleaned = sanitizePublicURLForFeedback(rawSource);
  return cleaned ? cleaned.slice(0, MAX_CONSOLE_SOURCE_LENGTH) : "";
}

function displayTitleForTab(tab) {
  if (tab.kind === "browser-settings") return "设置";
  if (tab.login) return "账号授权";
  if (!tab.url || tab.url === "about:blank") return "新标签页";
  const title = (tab.title || "").trim();
  if (!title || title === tab.url || title === tab.url.replace(/^https?:\/\//, "")) {
    try {
      return new URL(tab.url).hostname || "新标签页";
    } catch {
      return "新标签页";
    }
  }
  return title.slice(0, 160);
}

function publicURLForTab(tab) {
  if (tab.login) {
    try {
      const parsed = new URL(tab.url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {}
    return "about:blank";
  }
  return tab.url || "about:blank";
}

function clampRect(raw) {
  if (!raw || typeof raw !== "object") return null;
  const x = Math.max(0, Math.round(Number(raw.x) || 0));
  const y = Math.max(0, Math.round(Number(raw.y) || 0));
  const width = Math.max(0, Math.round(Number(raw.width) || 0));
  const height = Math.max(0, Math.round(Number(raw.height) || 0));
  return { x, y, width, height };
}

export class HostBrowserManager {
  constructor({
    stateDir,
    getMainWindow,
    getHostControlPort,
    onNativeAction = () => {},
    onStateChange = () => {},
    onDiagnostic = () => {},
    bootLocale = null,
    electron = defaultElectron,
    emulation = null,
    downloads = null,
    extensions = null,
    auditRunner = null,
    initialPolicy = {},
    maxTabs = MAX_TOTAL_TABS,
    broadcastCoalesceMs = DEFAULT_BROADCAST_COALESCE_MS,
  }) {
    if (!electron?.app || !electron?.session || !electron?.WebContentsView) {
      throw new Error("Electron runtime APIs are required");
    }
    this.electron = electron;
    this.auditRunner = auditRunner;
    this.maxTabs = Math.max(1, Number(maxTabs) || MAX_TOTAL_TABS);
    this.stateDir = stateDir;
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this._cleanupLegacyExternalBrowserDir();
    this.homepageFile = join(this.stateDir, "homepage.json");
    this.uploadDir = join(this.stateDir, "uploads");
    rmSync(this.uploadDir, { recursive: true, force: true });
    mkdirSync(this.uploadDir, { recursive: true, mode: 0o700 });

    this.getMainWindow = getMainWindow;
    this.getHostControlPort = getHostControlPort;
    this.onNativeAction = onNativeAction;
    this.onStateChange = onStateChange;
    this.onDiagnostic = onDiagnostic;
    this.bootLocale =
      bootLocale && typeof bootLocale === "object"
        ? {
            timezone: typeof bootLocale.timezone === "string" ? bootLocale.timezone.trim() : "",
            language: typeof bootLocale.language === "string" ? bootLocale.language.trim() : "",
          }
        : null;
    this.wakeRecheckPending = false;

    this.chromeVersion = process.versions.chrome || "134.0.0.0";
    this.cleanUA = buildCleanChromeUserAgent("", this.chromeVersion);
    this.secChUaHeaders = buildSecChUaHeaders(this.chromeVersion);
    this.secChUaHighEntropyHeaders = buildSecChUaHighEntropyHeaders(this.chromeVersion);
    this.emulation = emulation || new EmulationController({ chromeVersion: this.chromeVersion });
    this.oauthPopups = new Map(); // webContentsId -> { win, wc, accountId }
    this._pendingSensitiveWebContents = new Map(); // session -> Array<() => void>

    this.policy = normalizeRuntimePolicy(initialPolicy);
    this.homeURL = "https://www.bing.com/";
    try {
      const saved = JSON.parse(readFileSync(this.homepageFile, "utf8"));
      if (saved?.url) this.homeURL = checkedBrowserURL(saved.url);
    } catch {}

    this.tabs = new Map(); // tabId -> tab object
    this.activeId = "";
    this.activeByAccount = new Map(); // accountId -> tabId
    this.splitView = null; // { left, right, fraction, history } | null
    this.incognitoEpoch = 0;
    this.incognitoByAccount = new Map(); // accountId -> { partition, epoch }
    this.loginSessions = new Map(); // loginId -> { partition, expiry, accountId }

    this.configuredSessions = new Map(); // partition -> { ses, meta }
    this.wcMeta = new Map(); // webContentsId -> meta (for app.on('login') proxy auth)
    this._faviconDecoderSession = null;

    // Viewport composition state
    this.bounds = { x: 0, y: 0, width: 0, height: 0, borderRadius: 0, split: null };
    this.viewportVisible = false;
    this.windowVisible = true;
    this.masked = false;
    this.maskOpSeq = 0;
    this.attachedViews = new Set();

    // SSE subscribers
    this.sseClients = new Set();
    this._broadcastCoalesceMs = Number.isFinite(broadcastCoalesceMs)
      ? Math.max(0, Math.trunc(broadcastCoalesceMs))
      : DEFAULT_BROADCAST_COALESCE_MS;
    this._broadcastTimer = null;
    this._pendingBroadcastFocus = false;
    this._pendingBroadcastDesktopFocus = false;
    this.heartbeatTimer = setInterval(() => {
      for (const res of this.sseClients) {
        try {
          res.write(": heartbeat\n\n");
        } catch {}
      }
    }, 10000);
    this.heartbeatTimer.unref?.();

    // Downloads & extensions & uploads
    this.downloads =
      downloads ||
      new HostDownloadManager({
        stateDir: this.stateDir,
        changed: () => this.broadcastState(),
      });
    this.extensions = extensions || new HostExtensionsManager({ stateDir: this.stateDir });
    this.uploadRequests = new Map();
    this.retainedUploads = new Map();

    // Serialize tab mutations
    this._mutations = Promise.resolve();
    this._setupProxyAuthHandler();
  }

  _mutate(fn) {
    const next = this._mutations.then(fn);
    this._mutations = next.catch(() => {});
    return next;
  }

  _setupProxyAuthHandler() {
    this.electron.app.on("login", (event, webContents, _details, authInfo, callback) => {
      if (!authInfo?.isProxy) return;
      if (
        authInfo.host !== "127.0.0.1" ||
        !this.policy.proxy_port ||
        authInfo.port !== this.policy.proxy_port ||
        !this.policy.proxy_token
      ) {
        return;
      }
      // Fail closed when webContents is null (background/unassociated request) or untracked:
      // NEVER blindly fall back to the active account's exit node.
      let meta = webContents ? this.wcMeta.get(webContents.id) || null : null;
      if (!meta && webContents?.session) {
        for (const entry of this.configuredSessions.values()) {
          if (entry.ses === webContents.session) {
            meta = entry.meta;
            break;
          }
        }
      }
      if (!meta) {
        event.preventDefault();
        callback();
        return;
      }
      event.preventDefault();
      callback(proxyUsernameForPartition(meta), this.policy.proxy_token);
    });
  }

  _cleanupLegacyExternalBrowserDir() {
    try {
      const legacyDir = join(this.stateDir, LEGACY_EXTERNAL_BROWSER_DIR);
      if (existsSync(legacyDir)) {
        rmSync(legacyDir, { recursive: true, force: true });
      }
    } catch {}
  }

  getPolicy() {
    return {
      ...this.policy,
      account_policies: this.policy.account_policies ? { ...this.policy.account_policies } : {},
    };
  }

  resolveAccountPolicy(accountId = this.policy.account_id) {
    return resolveAccountPolicyFromRuntime(this.policy, accountId);
  }

  resolvePolicyForSession(ses) {
    if (ses) {
      for (const entry of this.configuredSessions.values()) {
        if (entry.ses === ses) {
          return this.resolveAccountPolicy(entry.meta?.accountId);
        }
      }
    }
    return this.resolveAccountPolicy(this.policy.account_id);
  }

  /**
   * Returns true ONLY for active business isolated partitions (account / incognito / login),
   * explicitly excluding `audit` windows (which must run bare no-CDP baseline first) and
   * internal utility partitions (e.g. `ladybox-favicon-decode`).
   */
  shouldAutoAttachEmulation(ses) {
    if (!ses) return false;
    for (const entry of this.configuredSessions.values()) {
      if (entry.ses === ses) {
        return entry.meta?.kind !== "audit";
      }
    }
    return false;
  }

  _prewritePartitionPreferences(partition, accountPolicy) {
    if (typeof partition !== "string" || !partition.startsWith("persist:")) {
      return;
    }
    const partitionDirName = partition.slice("persist:".length);
    if (!partitionDirName || partitionDirName.includes("/") || partitionDirName.includes("\\")) {
      return;
    }
    try {
      const userDataDir = this.electron?.app?.getPath?.("userData");
      if (!userDataDir) return;
      const partDir = join(userDataDir, "Partitions", partitionDirName);
      mkdirSync(partDir, { recursive: true, mode: 0o700 });
      const prefsPath = join(partDir, "Preferences");
      let prefs = {};
      if (existsSync(prefsPath)) {
        try {
          const parsed = JSON.parse(readFileSync(prefsPath, "utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            prefs = parsed;
          }
        } catch {
          prefs = {};
        }
      }
      const acceptLanguages = expandAcceptLanguages(
        accountPolicy?.accept_languages || accountPolicy?.language || "en-US",
      );
      prefs.intl = {
        ...(prefs.intl && typeof prefs.intl === "object" && !Array.isArray(prefs.intl) ? prefs.intl : {}),
        accept_languages: acceptLanguages,
        selected_languages: acceptLanguages,
      };
      prefs.translate = {
        ...(prefs.translate && typeof prefs.translate === "object" && !Array.isArray(prefs.translate)
          ? prefs.translate
          : {}),
        enabled: false,
      };
      prefs.spellcheck = {
        ...(prefs.spellcheck && typeof prefs.spellcheck === "object" && !Array.isArray(prefs.spellcheck)
          ? prefs.spellcheck
          : {}),
        dictionaries: [],
      };
      prefs.credentials_enable_service = false;
      prefs.profile = {
        ...(prefs.profile && typeof prefs.profile === "object" && !Array.isArray(prefs.profile)
          ? prefs.profile
          : {}),
        password_manager_enabled: false,
      };

      const tmpPath = join(partDir, `Preferences.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
      try {
        writeFileSync(tmpPath, JSON.stringify(prefs), { mode: 0o600 });
        renameSync(tmpPath, prefsPath);
      } catch (err) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {}
        throw err;
      }
    } catch {}
  }

  isBootRestartRequired(accountPolicy = this.resolveAccountPolicy(this.policy.account_id)) {
    if (!this.bootLocale) return false;
    const bootTz = this.bootLocale.timezone || "";
    const targetTz = typeof accountPolicy?.timezone === "string" ? accountPolicy.timezone.trim() : "";
    if (bootTz && targetTz && bootTz !== targetTz) {
      return true;
    }
    const bootLang = (this.bootLocale.language || "").toLowerCase();
    const targetLang =
      typeof accountPolicy?.language === "string" ? accountPolicy.language.trim().toLowerCase() : "";
    if (bootLang && targetLang && bootLang !== targetLang) {
      return true;
    }
    return false;
  }

  async _applySessionProxyOrFailClosed(ses, proxyConfig, partition) {
    try {
      await ses.setProxy(proxyConfig);
      return true;
    } catch (err) {
      this.onDiagnostic(`Isolated session setProxy failed (${partition}): ${err?.message || err}`);
      this.onStateChange({
        type: "fail-closed-blocked",
        blocked: true,
        reason: FAIL_CLOSED_REASONS.PROXY_APPLY_FAILED,
        url: "",
      });
      try {
        await ses.closeAllConnections?.();
      } catch {}
      return false;
    }
  }

  async onHostPowerSuspend() {
    this.wakeRecheckPending = true;
    for (const { ses } of this.configuredSessions.values()) {
      try {
        await ses.closeAllConnections?.();
      } catch {}
    }
  }

  async onHostPowerResume({ suspendedMs = 0 } = {}) {
    this.wakeRecheckPending = true;
    for (const { ses } of this.configuredSessions.values()) {
      try {
        await ses.closeAllConnections?.();
      } catch {}
      try {
        await ses.clearHostResolverCache?.();
      } catch {}
    }
    this.onStateChange({
      type: "host-resume-recheck",
      suspendedMs: Math.max(0, Math.round(Number(suspendedMs) || 0)),
    });
  }

  async prepareIsolatedSession(partition, meta) {
    const accountPolicy = this.resolveAccountPolicy(meta?.accountId);
    let entry = this.configuredSessions.get(partition);
    if (entry) {
      entry.meta = { ...entry.meta, ...meta };
      const effectivePolicy = this.resolveAccountPolicy(entry.meta?.accountId);
      const acceptLangs = expandAcceptLanguages(effectivePolicy.accept_languages);
      this._prewritePartitionPreferences(partition, effectivePolicy);
      entry.ses.setUserAgent(this.cleanUA, acceptLangs);
      await this._applySessionProxyOrFailClosed(entry.ses, buildProxyConfig(this.policy), partition);
      return entry.ses;
    }

    // Atomically pre-write partition Preferences BEFORE Chromium initializes the partition
    // so language/translation/spellcheck/password-manager never fall back to host OS defaults.
    this._prewritePartitionPreferences(partition, accountPolicy);

    const ses = this.electron.session.fromPartition(partition);
    entry = { ses, meta };
    this.configuredSessions.set(partition, entry);

    // Anti-leak session hardening: disable spellcheck dictionary downloads,
    // deny geolocation/notifications/external protocol/peripheral leaks, strip Electron UA.
    try {
      ses.setSpellCheckerEnabled(false);
    } catch {}
    try {
      ses.setDevicePermissionHandler?.(() => false);
    } catch {}
    try {
      ses.setBluetoothPairingHandler?.((_details, callback) => {
        try {
          callback({ confirmed: false });
        } catch {}
      });
    } catch {}
    try {
      ses.setUSBProtectedClassesHandler?.((details) =>
        Array.isArray(details?.protectedClasses) ? details.protectedClasses : [],
      );
    } catch {}
    ses.setUserAgent(this.cleanUA, expandAcceptLanguages(accountPolicy.accept_languages));

    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      const allowed = evaluateIsolatedPermission({
        wc,
        expectedSession: ses,
        permission,
        details,
        policy: this.policy,
        hostControlPort: this.getHostControlPort?.() || 0,
      });
      callback(allowed);
    });
    ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
      return evaluateIsolatedPermission({
        wc,
        expectedSession: ses,
        permission,
        requestingOrigin,
        details,
        policy: this.policy,
        hostControlPort: this.getHostControlPort?.() || 0,
      });
    });

    // Defense-in-depth Fail-Closed request firewall + anti-loopback-escape lock.
    ses.webRequest.onBeforeRequest((details, callback) => {
      const hostControlPort = this.getHostControlPort?.() || 0;
      const verdict = evaluateIsolatedRequest(details.url, this.policy, hostControlPort);
      if (!verdict.allow) {
        if (details.resourceType === "mainFrame" && meta.kind !== "audit") {
          const reason =
            this.wakeRecheckPending && verdict.reason === "fail_closed"
              ? FAIL_CLOSED_REASONS.WAKE_RECHECK
              : mapFailClosedReason(verdict.reason);
          this.onStateChange({
            type: "fail-closed-blocked",
            blocked: true,
            reason,
            url: sanitizePublicURLForFeedback(details.url) || "",
          });
        }
        callback({ cancel: true });
        return;
      }
      callback({});
    });

    // Strip Electron/LadyBox from User-Agent & Client Hints and align Accept-Language
    // strictly to this session's owning account policy (never cross-contaminating accounts).
    // Only replace Sec-CH-UA* headers that Chromium actually emitted for this request
    // (never unconditionally inject high-entropy Sec-CH-UA-Full-Version-List before Accept-CH).
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = { ...details.requestHeaders };
      const findHeaderKeyCI = (name) => {
        const lower = name.toLowerCase();
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === lower) return existing;
        }
        return null;
      };
      const setHeaderCI = (name, value) => {
        const existing = findHeaderKeyCI(name);
        if (existing) delete headers[existing];
        headers[name] = value;
      };
      const currentEntry = this.configuredSessions.get(partition) || entry;
      const sessionPolicy = this.resolveAccountPolicy(currentEntry?.meta?.accountId);
      setHeaderCI("User-Agent", this.cleanUA);
      setHeaderCI("Accept-Language", formatAcceptLanguageHeader(sessionPolicy.accept_languages));
      for (const [key, val] of Object.entries(this.secChUaHeaders)) {
        if (findHeaderKeyCI(key)) {
          setHeaderCI(key, val);
        }
      }
      for (const [key, val] of Object.entries(this.secChUaHighEntropyHeaders)) {
        if (findHeaderKeyCI(key)) {
          setHeaderCI(key, val);
        }
      }
      callback({ requestHeaders: headers });
    });

    if (meta.kind !== "audit") {
      this.downloads.attachSession(ses);
    }

    await this._applySessionProxyOrFailClosed(ses, buildProxyConfig(this.policy), partition);
    if (meta.kind === "account") {
      await this.extensions.restoreForSession(ses).catch(() => {});
    }
    return ses;
  }

  registerAuditWebContents(wc, meta) {
    if (wc) this.wcMeta.set(wc.id, meta);
  }

  unregisterAuditWebContents(wc) {
    if (wc) this.wcMeta.delete(wc.id);
  }

  async releaseIsolatedSession(partition) {
    const entry = this.configuredSessions.get(partition);
    this.configuredSessions.delete(partition);
    if (entry?.ses) {
      try {
        await entry.ses.closeAllConnections();
        await entry.ses.clearStorageData();
      } catch {}
    }
  }

  async applyRuntimePolicy(rawPolicy) {
    return this._mutate(async () => {
      const prev = this.policy;
      const next = normalizeRuntimePolicy(rawPolicy, prev);
      this.policy = next;

      if (next.downloads_dir) {
        this.downloads.setDownloadsDir(next.downloads_dir);
      }

      const proxyChanged =
        prev.proxy_enabled !== next.proxy_enabled ||
        prev.proxy_port !== next.proxy_port ||
        prev.proxy_token !== next.proxy_token ||
        prev.egress_open !== next.egress_open ||
        prev.egress_checking !== next.egress_checking;
      const accountChanged = prev.account_id !== next.account_id;
      const shouldSeverGlobal =
        (prev.egress_open && !next.egress_open) ||
        prev.proxy_port !== next.proxy_port ||
        prev.proxy_token !== next.proxy_token;

      // Keep process-wide TZ synchronized with the active account's timezone so
      // newly spawned Renderer/Worker processes start with the right TZ without CDP.
      const nextActivePolicy = resolveAccountPolicyFromRuntime(next, next.account_id);
      if (nextActivePolicy.timezone && process.env.TZ !== nextActivePolicy.timezone) {
        process.env.TZ = nextActivePolicy.timezone;
      }

      const proxyConfig = buildProxyConfig(next);
      const prewrittenPartitions = new Set();
      let allProxiesApplied = true;

      if (next.egress_open) {
        this.wakeRecheckPending = false;
      }

      for (const [partition, { ses, meta }] of this.configuredSessions.entries()) {
        const prevAcctPolicy = resolveAccountPolicyFromRuntime(prev, meta?.accountId);
        const nextAcctPolicy = resolveAccountPolicyFromRuntime(next, meta?.accountId);
        const localeChanged =
          prevAcctPolicy.language !== nextAcctPolicy.language ||
          prevAcctPolicy.accept_languages !== nextAcctPolicy.accept_languages;
        const tzChanged = prevAcctPolicy.timezone !== nextAcctPolicy.timezone;

        if (localeChanged) {
          try {
            ses.setUserAgent(this.cleanUA, expandAcceptLanguages(nextAcctPolicy.accept_languages));
            this._prewritePartitionPreferences(partition, nextAcctPolicy);
            prewrittenPartitions.add(partition);
          } catch {}
        }

        const applied = await this._applySessionProxyOrFailClosed(ses, proxyConfig, partition);
        if (!applied) {
          allProxiesApplied = false;
        }
        if (proxyChanged || shouldSeverGlobal || localeChanged || tzChanged) {
          try {
            await ses.clearHostResolverCache?.();
          } catch {}
          try {
            await ses.clearAuthCache?.();
          } catch {}
        }
        if (applied && (shouldSeverGlobal || localeChanged || tzChanged)) {
          try {
            await ses.closeAllConnections?.();
          } catch {}
        }
      }

      // Ensure active account's persistent partition Preferences are prewritten even if
      // its session has not been initialized yet (or when its locale changed).
      const activePartition = partitionForAccount(next.account_id);
      if (!prewrittenPartitions.has(activePartition)) {
        this._prewritePartitionPreferences(activePartition, nextActivePolicy);
      }

      await this.emulation.updatePolicy((accountId) => this.resolveAccountPolicy(accountId));

      if (allProxiesApplied && proxyChanged && next.egress_open) {
        this.onStateChange({ type: "fail-closed-blocked", blocked: false });
      }

      if (accountChanged) {
        this.splitView = null;
        const targetTabs = this._tabsForActiveAccount();
        const remembered = this.activeByAccount.get(next.account_id);
        if (
          remembered &&
          this.tabs.has(remembered) &&
          this.tabs.get(remembered).accountId === next.account_id
        ) {
          this.activeId = remembered;
        } else {
          const ownTab = targetTabs.find((t) => t.accountId === next.account_id);
          this.activeId = ownTab?.id || targetTabs[0]?.id || "";
        }
        this._syncAttachedViews();
        this.broadcastState(false, false, { immediate: true });
      }

      if (next.egress_open) {
        const currentTabs = this._tabsForActiveAccount();
        if (currentTabs.length === 0) {
          await this._createTabInternal({ url: this.homeURL, incognito: false, activate: true });
        } else if (
          currentTabs.length === 1 &&
          currentTabs[0].url === "about:blank" &&
          !currentTabs[0].login &&
          !currentTabs[0].incognito
        ) {
          currentTabs[0].url = this.homeURL;
          void currentTabs[0].wc.loadURL(this.homeURL).catch(() => {});
          this.broadcastState();
        }
      }

      return { ok: true, account_id: next.account_id };
    });
  }

  async cleanupAccount(rawAccountId) {
    if (!isStrictAccountId(rawAccountId)) {
      throw new Error("账号标识无效");
    }
    const accountId = validateAccountId(rawAccountId);
    return this._mutate(async () => {
      const partition = partitionForAccount(accountId);
      for (const [loginId, loginEntry] of [...this.loginSessions.entries()]) {
        if (loginEntry.accountId === accountId) {
          clearTimeout(loginEntry.expiry);
          this.loginSessions.delete(loginId);
        }
      }
      for (const [id, tab] of [...this.tabs.entries()]) {
        if (tab.accountId === accountId) {
          this._destroyTabSync(id);
        }
      }
      for (const [popupWcId, popupEntry] of [...this.oauthPopups.entries()]) {
        if (popupEntry.accountId === accountId) {
          this.oauthPopups.delete(popupWcId);
          this.wcMeta.delete(popupWcId);
          try {
            if (popupEntry.wc && !popupEntry.wc.isDestroyed?.()) {
              this.emulation.detach(popupEntry.wc);
            }
            if (!popupEntry.win?.isDestroyed?.()) {
              popupEntry.win.destroy();
            }
          } catch {}
        }
      }
      this.activeByAccount.delete(accountId);
      if (this.policy?.account_policies && accountId in this.policy.account_policies) {
        delete this.policy.account_policies[accountId];
      }
      await this._pruneIncognitoIfEmpty(accountId, true);

      const entry = this.configuredSessions.get(partition);
      const ses = entry?.ses || this.electron.session.fromPartition(partition);
      try {
        await ses.closeAllConnections();
        await ses.clearCache();
        await ses.clearStorageData();
      } catch {}
      this.configuredSessions.delete(partition);

      try {
        const partDir = join(this.electron.app.getPath("userData"), "Partitions", `ladybox-acct-${accountId}`);
        if (existsSync(partDir)) {
          rmSync(partDir, { recursive: true, force: true });
        }
      } catch {}
      this._cleanupLegacyExternalBrowserDir();

      this._syncAttachedViews();
      this.broadcastState(false, false, { immediate: true });
      return { ok: true };
    });
  }

  _tabBelongsToActiveAccount(tab) {
    if (!tab) return false;
    return tab.accountId === this.policy.account_id || Boolean(tab.login);
  }

  _tabsForActiveAccount() {
    return [...this.tabs.values()].filter((tab) => this._tabBelongsToActiveAccount(tab));
  }

  async ensureInitialTab() {
    return this._mutate(async () => {
      if (this._tabsForActiveAccount().length === 0) {
        const initialUrl = this.policy.egress_open ? this.homeURL : "about:blank";
        await this._createTabInternal({ url: initialUrl, incognito: false, activate: true });
      }
    });
  }

  async _createTabInternal({
    url = this.homeURL,
    incognito = false,
    login = false,
    loginId = "",
    persistentAccount = false,
    activate = true,
    accountId = this.policy.account_id,
    kind = "web",
    settingsSection = "",
  }) {
    if ((!login && this.tabs.size >= this.maxTabs) || this.tabs.size >= this.maxTabs + 4) {
      throw new Error(`标签页数量已达上限（最多 ${this.maxTabs} 个），请先关闭部分标签页`);
    }
    const safeAccount = validateAccountId(accountId);
    let partition;
    let meta;
    if (login && !persistentAccount) {
      partition = partitionForLogin(loginId);
      meta = { kind: "login", accountId: safeAccount, loginId };
    } else if (incognito) {
      let inc = this.incognitoByAccount.get(safeAccount);
      if (!inc) {
        this.incognitoEpoch += 1;
        inc = {
          partition: partitionForIncognito(safeAccount, this.incognitoEpoch),
          epoch: this.incognitoEpoch,
        };
        this.incognitoByAccount.set(safeAccount, inc);
      }
      partition = inc.partition;
      meta = { kind: "incognito", accountId: safeAccount, epoch: inc.epoch };
    } else {
      partition = partitionForAccount(safeAccount);
      meta = { kind: "account", accountId: safeAccount };
    }

    const ses = await this.prepareIsolatedSession(partition, meta);
    const initialSuspended = kind !== "browser-settings" && isSensitiveAuthURL(url);
    const releasePending = initialSuspended ? this._markPendingSensitiveWebContents(ses) : null;
    let view;
    try {
      view = new this.electron.WebContentsView({
        webPreferences: {
          session: ses,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          spellcheck: false,
          backgroundThrottling: true,
        },
      });
    } finally {
      releasePending?.();
    }
    const wc = view.webContents;
    this.wcMeta.set(wc.id, meta);

    const id = randomUUID();
    const tab = {
      id,
      accountId: safeAccount,
      partition,
      meta,
      incognito: Boolean(incognito),
      login: Boolean(login),
      loginId: loginId || "",
      persistentAccount: Boolean(persistentAccount),
      kind,
      settingsSection,
      view,
      wc,
      url: kind === "browser-settings" ? `${BROWSER_SETTINGS_URL_PREFIX}${settingsSection || "general"}` : url,
      title: "",
      favicon: "",
      faviconSeq: 0,
      loading: false,
      documentSeq: 0,
      back: false,
      forward: false,
      zoomFactor: DEFAULT_PAGE_ZOOM,
      consoleErrors: [],
    };

    this._bindWebContentsEvents(tab);
    this.tabs.set(id, tab);

    // Initialize renderer with local about:blank first so CDP emulation overrides
    // resolve immediately BEFORE any external network navigation begins, keeping
    // JS navigator.userAgentData 100% consistent with HTTP Sec-CH-UA headers.
    await wc.loadURL("about:blank").catch(() => {});
    await this.emulation.attach(wc, this.resolveAccountPolicy(safeAccount), {
      suspended: initialSuspended,
      accountId: safeAccount,
    });

    if (activate && (safeAccount === this.policy.account_id || login)) {
      this.activeId = id;
      if (safeAccount === this.policy.account_id && !login) {
        this.activeByAccount.set(safeAccount, id);
      }
      this._syncAttachedViews();
    }

    if (kind !== "browser-settings" && url && url !== "about:blank") {
      void wc.loadURL(url).catch(() => {});
    }

    this.broadcastState(activate, false, { immediate: true });
    return tab;
  }

  _markPendingSensitiveWebContents(ses) {
    if (!ses) return () => {};
    let queue = this._pendingSensitiveWebContents.get(ses);
    if (!queue) {
      queue = [];
      this._pendingSensitiveWebContents.set(ses, queue);
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      const list = this._pendingSensitiveWebContents.get(ses);
      if (!list) return;
      const idx = list.indexOf(release);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) this._pendingSensitiveWebContents.delete(ses);
    };
    const timer = setTimeout(release, 2000);
    timer.unref?.();
    queue.push(release);
    return release;
  }

  _consumePendingSensitiveWebContents(ses) {
    const list = this._pendingSensitiveWebContents.get(ses);
    if (!list || list.length === 0) return false;
    const release = list[0];
    release();
    return true;
  }

  hasPendingSensitivePopup(ses) {
    const list = this._pendingSensitiveWebContents.get(ses);
    return Boolean(list && list.length > 0);
  }

  _bindIsolatedWebContentsSecurity(wc, tab = null) {
    if (!wc) return;
    wc.on("will-attach-webview", (event) => {
      event?.preventDefault?.();
    });
    for (const selectorEvent of [
      "select-bluetooth-device",
      "select-usb-device",
      "select-hid-device",
      "select-serial-port",
    ]) {
      wc.on(selectorEvent, (event, _arg, callback) => {
        event?.preventDefault?.();
        if (typeof callback === "function") {
          try {
            callback("");
          } catch {}
        }
      });
    }
    wc.on("will-navigate", (event, navUrl) => {
      const currentUrl = wc.getURL?.() || tab?.url || "";
      if (!isAllowedIsolatedNavigationURL(navUrl, currentUrl)) {
        event?.preventDefault?.();
        this.onStateChange({
          type: "fail-closed-blocked",
          blocked: true,
          reason: FAIL_CLOSED_REASONS.SCHEME_BLOCKED,
          url: typeof navUrl === "string" ? navUrl.slice(0, 512) : "",
        });
      }
    });
  }

  _bindAuthEmulationHooks(wc) {
    if (!wc) return;
    const resolveNav = (event, argUrl, argIsMainFrame) => {
      const navUrl =
        typeof argUrl === "string" ? argUrl : typeof event?.url === "string" ? event.url : "";
      const isMainFrame =
        typeof argIsMainFrame === "boolean"
          ? argIsMainFrame
          : typeof event?.isMainFrame === "boolean"
            ? event.isMainFrame
            : true;
      return { navUrl, isMainFrame };
    };
    const onEnteringNav = (event, argUrl, _isInPlace, argIsMainFrame) => {
      const { navUrl, isMainFrame } = resolveNav(event, argUrl, argIsMainFrame);
      if (!isMainFrame || !navUrl) return;
      if (isSensitiveAuthURL(navUrl)) {
        this.emulation.suspendForAuth?.(wc);
      }
    };
    const onCommittedNav = (event, argUrl, argIsMainFrame) => {
      const { navUrl, isMainFrame } = resolveNav(event, argUrl, argIsMainFrame);
      if (!isMainFrame || !navUrl || navUrl === "about:blank") return;
      if (isSensitiveAuthURL(navUrl)) {
        this.emulation.suspendForAuth?.(wc);
      } else {
        void this.emulation.resumeFromAuth?.(wc);
      }
    };

    wc.on("will-navigate", (event, url) => onEnteringNav(event, url, false, true));
    wc.on("did-start-navigation", (event, url, isInPlace, isMainFrame) =>
      onEnteringNav(event, url, isInPlace, isMainFrame),
    );
    wc.on("did-redirect-navigation", (event, url, isInPlace, isMainFrame) =>
      onEnteringNav(event, url, isInPlace, isMainFrame),
    );
    wc.on("did-navigate", (event, url) => onCommittedNav(event, url, true));
    wc.on("did-navigate-in-page", (event, url, isMainFrame) => onCommittedNav(event, url, isMainFrame));
  }

  _bindOAuthPopupWindow(tab, popupWin, details = null, depth = 0) {
    const popupWc = popupWin?.webContents;
    if (!popupWc || popupWc.isDestroyed?.()) return;
    const popupSession = popupWc.session || tab.wc.session;
    const consumedPending = this._consumePendingSensitiveWebContents(popupSession);
    const initialUrl = (typeof details?.url === "string" && details.url) || popupWc.getURL?.() || "";
    const initialSuspended = consumedPending || isSensitiveAuthURL(initialUrl);

    this.wcMeta.set(popupWc.id, tab.meta);
    this.oauthPopups.set(popupWc.id, { win: popupWin, wc: popupWc, accountId: tab.accountId });
    // Keep popup UA/Client Hints/timezone consistent with the parent tab's isolated session,
    // while keeping CDP detached on sensitive IdP origins (e.g. Google Sign-In).
    void this.emulation.attach(popupWc, this.resolveAccountPolicy(tab.accountId), {
      suspended: initialSuspended,
      accountId: tab.accountId,
    });
    this._bindIsolatedWebContentsSecurity(popupWc, tab);
    this._bindAuthEmulationHooks(popupWc);

    // If Google rejects sign-in inside the embedded Electron popup (via full nav,
    // redirect, or SPA history.pushState did-navigate-in-page), immediately close the
    // dead-end popup and recommend switching to the in-VM Secure Login Pod (never
    // spawning any external host browser).
    let handedOff = false;
    const triggerHandoff = (reason = "google_signin_rejected") => {
      if (handedOff) return;
      handedOff = true;
      const sourceUrl =
        tab.kind !== "browser-settings" && /^https?:\/\//i.test(tab.url || "")
          ? tab.url
          : "https://accounts.google.com/";
      try {
        if (!popupWin.isDestroyed?.()) popupWin.close();
      } catch {}
      this.onStateChange({
        type: "secure-login-recommended",
        url: sourceUrl,
        accountId: tab.accountId,
        reason,
      });
    };
    const maybeHandoffRejectedGooglePopup = (navUrl) => {
      if (!handedOff && isGoogleSignInRejectedURL(navUrl)) {
        triggerHandoff("google_signin_rejected");
      }
    };
    popupWc.on("did-navigate", (_ev, popupUrl) => maybeHandoffRejectedGooglePopup(popupUrl));
    popupWc.on("did-navigate-in-page", (_ev, popupUrl) => maybeHandoffRejectedGooglePopup(popupUrl));
    popupWc.on("did-redirect-navigation", (_ev, popupUrl) => maybeHandoffRejectedGooglePopup(popupUrl));
    popupWc.on("page-title-updated", (_ev, title) => {
      if (handedOff) return;
      const currentUrl = popupWc.getURL?.() || "";
      if (
        isGoogleSignInRejectedURL(currentUrl) ||
        (isSensitiveAuthURL(currentUrl) && /couldn.?t sign you in|无法登录/i.test(String(title || "")))
      ) {
        triggerHandoff("google_signin_rejected");
      }
    });

    popupWc.setWindowOpenHandler(({ url }) => {
      if (depth < MAX_OAUTH_POPUP_DEPTH && url && /^https?:\/\//i.test(url)) {
        const verdict = evaluateIsolatedRequest(url, this.policy, this.getHostControlPort?.() || 0);
        if (verdict.allow && isSensitiveAuthURL(url)) {
          const sourceUrl =
            tab.kind !== "browser-settings" && /^https?:\/\//i.test(tab.url || "")
              ? tab.url
              : url;
          this.onStateChange({
            type: "secure-login-recommended",
            url: sourceUrl,
            accountId: tab.accountId,
            reason: "google_oauth_popup",
          });
          return { action: "deny" };
        }
        if (verdict.allow && isOAuthPopupURL(url)) {
          return {
            action: "allow",
            overrideBrowserWindowOptions: {
              parent: popupWin,
              width: 520,
              height: 680,
              show: true,
              autoHideMenuBar: true,
              webPreferences: {
                session: popupSession,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                spellcheck: false,
              },
            },
          };
        }
      }
      return { action: "deny" };
    });

    // Recursively bind nested OAuth popups so they inherit wcMeta, oauthPopups
    // tracking, auth CDP suspension, and cleanupAccount destruction.
    popupWc.on("did-create-window", (childPopupWin, childDetails) => {
      this._bindOAuthPopupWindow(tab, childPopupWin, childDetails, depth + 1);
    });

    popupWc.once("destroyed", () => {
      this.emulation.detach(popupWc);
      this.wcMeta.delete(popupWc.id);
      this.oauthPopups.delete(popupWc.id);
    });
  }

  _bindWebContentsEvents(tab) {
    const { wc, id } = tab;

    const refreshHistory = () => {
      if (wc.isDestroyed()) return;
      tab.back = wc.navigationHistory?.canGoBack?.() ?? wc.canGoBack();
      tab.forward = wc.navigationHistory?.canGoForward?.() ?? wc.canGoForward();
    };

    // Allow controlled OAuth sign-in popups (preserving window.opener for postMessage callbacks)
    // inside the exact same isolated session; open all other target=_blank links as tabs.
    // For Google Sign-In popups (accounts.google.com), Google hard-blocks embedded Electron
    // windows, so deny the popup and emit `secure-login-recommended` for the in-VM Secure Login Pod
    // (never spawning any external host browser).
    wc.setWindowOpenHandler(({ url }) => {
      if (url && /^https?:\/\//i.test(url)) {
        const verdict = evaluateIsolatedRequest(url, this.policy, this.getHostControlPort?.() || 0);
        if (verdict.allow && isSensitiveAuthURL(url)) {
          const sourceUrl =
            tab.kind !== "browser-settings" && /^https?:\/\//i.test(tab.url || "")
              ? tab.url
              : url;
          this.onStateChange({
            type: "secure-login-recommended",
            url: sourceUrl,
            accountId: tab.accountId,
            reason: "google_oauth_popup",
          });
          return { action: "deny" };
        }
        if (verdict.allow && isOAuthPopupURL(url)) {
          return {
            action: "allow",
            overrideBrowserWindowOptions: {
              parent: this.getMainWindow?.() || undefined,
              width: 520,
              height: 680,
              show: true,
              autoHideMenuBar: true,
              webPreferences: {
                session: wc.session,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                spellcheck: false,
              },
            },
          };
        }
        void this._mutate(async () => {
          await this._createTabInternal({
            url: checkedBrowserURL(url),
            incognito: tab.incognito,
            login: tab.login,
            loginId: tab.loginId,
            persistentAccount: tab.persistentAccount,
            accountId: tab.accountId,
            activate: true,
          });
        }).catch(() => {});
      }
      return { action: "deny" };
    });

    this._bindIsolatedWebContentsSecurity(wc, tab);
    this._bindAuthEmulationHooks(wc);

    // Also emit `secure-login-recommended` if Google rejects sign-in directly inside
    // a main tab (in-page redirect / full navigation) instead of only in OAuth popups.
    let mainTabRejectedSignaled = false;
    const maybeRecommendOnMainTabGoogleRejection = (navUrl) => {
      if (!navUrl || navUrl === "about:blank") return;
      if (isGoogleSignInRejectedURL(navUrl)) {
        if (mainTabRejectedSignaled) return;
        mainTabRejectedSignaled = true;
        this.onStateChange({
          type: "secure-login-recommended",
          url: navUrl,
          accountId: tab.accountId,
          reason: "google_signin_rejected",
        });
      } else if (!isSensitiveAuthURL(navUrl)) {
        mainTabRejectedSignaled = false;
      }
    };
    wc.on("did-redirect-navigation", (_ev, navUrl, _isInPlace, isMainFrame) => {
      if (isMainFrame !== false) maybeRecommendOnMainTabGoogleRejection(navUrl);
    });

    wc.on("did-create-window", (popupWin, details) => {
      this._bindOAuthPopupWindow(tab, popupWin, details, 0);
    });

    // Forward app-level shortcuts (Cmd+L, Cmd+F, Opt+Cmd+I, Cmd+T, Cmd+W, etc.) to main workbench UI,
    // while letting native editing shortcuts (Cmd+C/V/X/A/Z/Shift+Z) stay in the page.
    wc.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || !input.meta || input.control) return;
      const key = String(input.key || "").toLowerCase();
      if (input.alt && !input.shift && key === "i") {
        event.preventDefault();
        this.onNativeAction("openBrowserDevTools");
        return;
      }
      if (input.alt) return;
      if (!input.shift) {
        switch (key) {
          case "l":
            event.preventDefault();
            this.blur();
            this.onNativeAction("focusAddressBar");
            return;
          case "f":
            event.preventDefault();
            this.blur();
            this.onNativeAction("findInPage");
            return;
          case "k":
            event.preventDefault();
            this.blur();
            this.onNativeAction("commandPalette");
            return;
          case "t":
            event.preventDefault();
            this.onNativeAction("newTab");
            return;
          case "w":
            event.preventDefault();
            this.onNativeAction("closeTab");
            return;
          case "r":
            event.preventDefault();
            this.onNativeAction("reload");
            return;
          case ",":
            event.preventDefault();
            this.onNativeAction("settings");
            return;
          case "b":
            event.preventDefault();
            this.onNativeAction("toggleSidebar");
            return;
          case "j":
            event.preventDefault();
            this.onNativeAction("toggleTerminal");
            return;
          case "o":
            event.preventDefault();
            this.onNativeAction("openProject");
            return;
          case "n":
            event.preventDefault();
            this.onNativeAction("newConversation");
            return;
          case "q":
            event.preventDefault();
            this.electron.app.quit();
            return;
          default:
            break;
        }
      } else {
        if (key === "e") {
          event.preventDefault();
          this.onNativeAction("toggleIdeMode");
          return;
        }
        if (key === "n") {
          event.preventDefault();
          this.onNativeAction("newIncognitoTab");
          return;
        }
      }
    });

    wc.on("did-start-loading", () => {
      tab.loading = true;
      if (id === this.activeId) {
        this.onStateChange({ type: "loading", loading: true });
      }
      this.broadcastState();
    });

    wc.on("did-stop-loading", () => {
      tab.loading = false;
      refreshHistory();
      if (id === this.activeId) {
        this.onStateChange({ type: "loading", loading: false });
      }
      this.broadcastState();
    });

    wc.on("page-title-updated", (_ev, title) => {
      tab.title = String(title || "");
      const currentUrl = wc.getURL?.() || tab.url || "";
      if (
        !mainTabRejectedSignaled &&
        (isGoogleSignInRejectedURL(currentUrl) ||
          (isSensitiveAuthURL(currentUrl) && /couldn.?t sign you in|无法登录/i.test(String(title || ""))))
      ) {
        mainTabRejectedSignaled = true;
        this.onStateChange({
          type: "secure-login-recommended",
          url: currentUrl,
          accountId: tab.accountId,
          reason: "google_signin_rejected",
        });
      }
      this.broadcastState();
    });

    wc.on("did-navigate", (_ev, url) => {
      if (tab.kind !== "browser-settings") {
        tab.url = url;
      }
      tab.documentSeq += 1;
      tab.favicon = "";
      this._cancelUploadsForTab(id);
      refreshHistory();
      maybeRecommendOnMainTabGoogleRejection(url);
      this.broadcastState();
    });

    wc.on("did-navigate-in-page", (_ev, url, isMainFrame) => {
      if (isMainFrame && tab.kind !== "browser-settings") {
        tab.url = url;
      }
      if (isMainFrame !== false) {
        maybeRecommendOnMainTabGoogleRejection(url);
      }
      refreshHistory();
      this.broadcastState();
    });

    wc.on("page-favicon-updated", (_ev, favicons) => {
      if (Array.isArray(favicons) && favicons.length > 0) {
        void this._refreshTabFavicon(tab, favicons);
      }
    });

    wc.on("console-message", (event, legacyLevel, legacyMessage, legacyLine, legacySourceId) => {
      const hasObj = event && typeof event === "object" && ("level" in event || "message" in event);
      const rawLevel = hasObj ? event.level : legacyLevel;
      let normLevel = "";
      if (rawLevel === "error" || rawLevel === 3) normLevel = "error";
      else if (rawLevel === "warning" || rawLevel === "warn" || rawLevel === 2) normLevel = "warning";
      if (!normLevel) return;

      const rawMsg = hasObj && typeof event.message === "string" ? event.message : String(legacyMessage ?? "");
      const rawLine =
        hasObj && Number.isFinite(event.lineNumber) ? event.lineNumber : Number(legacyLine) || 0;
      const rawSource =
        hasObj && typeof event.sourceId === "string" ? event.sourceId : String(legacySourceId ?? "");
      this._pushTabConsoleEntry(tab, {
        level: normLevel,
        message: rawMsg,
        source: rawSource,
        line: Math.max(0, Math.trunc(rawLine)),
        timestamp: Date.now(),
      });
    });

    wc.on("did-fail-load", (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // Ignore benign ERR_ABORTED (-3) triggered on normal rapid navigations/redirects.
      if (errorCode === -3) return;
      const desc = String(errorDescription || errorCode || "load_failed").trim();
      this._pushTabConsoleEntry(tab, {
        level: "error",
        message: `Failed to load resource: ${desc}${isMainFrame === false ? " (subframe)" : ""}`,
        source: String(validatedURL || ""),
        line: 0,
        timestamp: Date.now(),
      });
    });

    wc.on("focus", () => {
      if (this.splitView && [this.splitView.left, this.splitView.right].includes(id) && this.activeId !== id) {
        this.activeId = id;
        this.activeByAccount.set(tab.accountId, id);
        this.broadcastState(true);
      }
      this.onStateChange({ type: "focus" });
    });

    wc.on("blur", () => {
      this.onStateChange({ type: "blur" });
    });

    wc.once("destroyed", () => {
      this.wcMeta.delete(wc.id);
      this.emulation.detach(wc);
    });
  }

  async _refreshTabFavicon(tab, rawFavicons) {
    if (!tab || tab.kind === "browser-settings" || tab.login || tab.wc.isDestroyed()) return;
    const candidates = rawFavicons
      .filter((item) => typeof item === "string" && item.trim().length > 0 && item.trim().length <= 2048)
      .map((item) => item.trim())
      .filter((item) => !/^data:image\/svg\+xml/i.test(item) && !/\.svg(?:[?#]|$)/i.test(item))
      .slice(0, 3);
    if (!candidates.length) return;

    const docSeq = tab.documentSeq;
    const reqSeq = (tab.faviconSeq || 0) + 1;
    tab.faviconSeq = reqSeq;
    const isStillValid = () =>
      this.tabs.get(tab.id) === tab &&
      !tab.wc.isDestroyed() &&
      tab.documentSeq === docSeq &&
      tab.faviconSeq === reqSeq;

    for (const candidate of candidates) {
      if (!isStillValid()) return;
      let dataUrl = "";
      try {
        const dataMatch = RASTER_DATA_URL_RE.exec(candidate);
        if (dataMatch) {
          const mime = dataMatch[1].toLowerCase();
          const b64 = dataMatch[2].replace(/\s+/g, "");
          if (Math.ceil((b64.length * 3) / 4) <= MAX_FAVICON_FETCH_BYTES) {
            const buf = Buffer.from(b64, "base64");
            if (buf.length > 0 && buf.length <= MAX_FAVICON_FETCH_BYTES) {
              dataUrl = await this._encodeFaviconBufferToPngDataUrl(tab, buf, mime);
            }
          }
        } else if (/^https?:\/\//i.test(candidate)) {
          const fetched = await this._fetchFaviconViaIsolatedSession(tab, candidate);
          if (fetched && isStillValid()) {
            dataUrl = await this._encodeFaviconBufferToPngDataUrl(tab, fetched.buf, fetched.mime);
          }
        }
      } catch {
        dataUrl = "";
      }

      if (!isStillValid()) return;
      if (dataUrl && PNG_DATA_URL_RE.test(dataUrl) && dataUrl.length <= MAX_FAVICON_DATA_URL_LENGTH) {
        if (tab.favicon !== dataUrl) {
          tab.favicon = dataUrl;
          this.broadcastState();
        }
        return;
      }
    }
  }

  _fetchFaviconViaIsolatedSession(tab, rawUrl) {
    const netApi = this.electron?.net;
    if (!netApi || typeof netApi.request !== "function" || !tab?.wc?.session) {
      return Promise.resolve(null);
    }
    const hostControlPort = this.getHostControlPort?.() || 0;
    const initialVerdict = evaluateIsolatedRequest(rawUrl, this.policy, hostControlPort);
    if (!initialVerdict.allow) {
      return Promise.resolve(null);
    }

    return new Promise((resolvePromise) => {
      let settled = false;
      let redirects = 0;
      let req = null;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      };

      const timer = setTimeout(() => {
        try {
          req?.abort?.();
        } catch {}
        done(null);
      }, FAVICON_FETCH_TIMEOUT_MS);
      timer.unref?.();

      try {
        req = netApi.request({
          url: rawUrl,
          session: tab.wc.session,
          credentials: "omit",
          redirect: "manual",
        });
      } catch {
        done(null);
        return;
      }

      req.on("login", (authInfo, callback) => {
        if (
          authInfo?.isProxy &&
          authInfo.host === "127.0.0.1" &&
          this.policy.proxy_port > 0 &&
          authInfo.port === this.policy.proxy_port &&
          this.policy.proxy_token
        ) {
          callback(proxyUsernameForPartition(tab.meta), this.policy.proxy_token);
        } else {
          callback();
        }
      });

      req.on("redirect", (_statusCode, _method, redirectUrl) => {
        redirects += 1;
        const verdict =
          redirects <= MAX_FAVICON_REDIRECTS
            ? evaluateIsolatedRequest(redirectUrl, this.policy, this.getHostControlPort?.() || 0)
            : { allow: false };
        if (!verdict.allow) {
          try {
            req.abort();
          } catch {}
          done(null);
          return;
        }
        req.followRedirect();
      });

      req.on("response", (res) => {
        const status = Number(res.statusCode) || 0;
        if (status < 200 || status >= 300) {
          res.resume?.();
          done(null);
          return;
        }
        const rawCt = Array.isArray(res.headers?.["content-type"])
          ? res.headers["content-type"][0]
          : res.headers?.["content-type"] || "";
        const mime = String(rawCt).split(";")[0].trim().toLowerCase();
        if (mime && (mime.includes("svg") || mime.startsWith("text/") || mime.includes("html") || mime.includes("xml"))) {
          res.resume?.();
          done(null);
          return;
        }
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > MAX_FAVICON_FETCH_BYTES) {
            try {
              req.abort();
            } catch {}
            done(null);
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (total === 0) {
            done(null);
            return;
          }
          done({
            buf: Buffer.concat(chunks, total),
            mime: ALLOWED_RASTER_MIMES.has(mime) ? mime : "image/x-icon",
          });
        });
        res.on("error", () => done(null));
      });

      req.on("error", () => done(null));
      req.end();
    });
  }

  async _encodeFaviconBufferToPngDataUrl(tab, buf, mime = "image/png") {
    if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_FAVICON_FETCH_BYTES) {
      return "";
    }
    // Reject SVG/HTML/XML payloads by content sniff regardless of Content-Type.
    const head = buf.subarray(0, Math.min(256, buf.length)).toString("utf8");
    if (/^\s*(?:<\?xml|<svg|<!doctype\s+(?:svg|html)|<html)/i.test(head)) {
      return "";
    }

    const nativeImage = this.electron?.nativeImage;
    if (nativeImage && typeof nativeImage.createFromBuffer === "function") {
      try {
        const img = nativeImage.createFromBuffer(buf);
        if (img && !img.isEmpty()) {
          for (const dim of [32, 24, 16]) {
            const resized = typeof img.resize === "function" ? img.resize({ width: dim, height: dim }) : img;
            const png = resized?.toPNG?.();
            if (png && png.length > 0) {
              const dataUrl = `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
              if (PNG_DATA_URL_RE.test(dataUrl) && dataUrl.length <= MAX_FAVICON_DATA_URL_LENGTH) {
                return dataUrl;
              }
            }
          }
        }
      } catch {}
    }

    // Fallback for ICO/WebP/GIF/AVIF/BMP: decode inside an offline hidden utility
    // BrowserWindow (zero network access, zero executeJavaScript injection into the
    // user's target webpage so anti-bot canvas toDataURL hooks are never triggered).
    return this._decodeFaviconInUtilityWindow(buf, ALLOWED_RASTER_MIMES.has(mime) ? mime : "image/x-icon");
  }

  async _getFaviconDecoderSession() {
    if (this._faviconDecoderSession) {
      return this._faviconDecoderSession;
    }
    const sessionApi = this.electron?.session;
    if (typeof sessionApi?.fromPartition !== "function") {
      return null;
    }
    const ses = sessionApi.fromPartition(FAVICON_DECODER_PARTITION);
    try {
      ses.webRequest?.onBeforeRequest?.((details, callback) => {
        callback(details?.url === "about:blank" ? {} : { cancel: true });
      });
    } catch {}
    try {
      await ses.setProxy?.({
        mode: "fixed_servers",
        proxyRules: DEAD_PROXY_RULES,
        proxyBypassRules: ISOLATED_PROXY_BYPASS_RULES,
      });
    } catch {}
    this._faviconDecoderSession = ses;
    return ses;
  }

  async _decodeFaviconInUtilityWindow(buf, safeMime) {
    const BrowserWindowCtor = this.electron?.BrowserWindow;
    if (typeof BrowserWindowCtor !== "function") {
      return "";
    }
    const ses = await this._getFaviconDecoderSession();
    if (!ses) {
      return "";
    }
    let win = null;
    try {
      win = new BrowserWindowCtor({
        show: false,
        width: 32,
        height: 32,
        webPreferences: {
          session: ses,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          spellcheck: false,
        },
      });
      await win.loadURL("about:blank");
      const b64 = buf.toString("base64");
      const result = await Promise.race([
        win.webContents.executeJavaScript(
          `(async () => {
            try {
              const raw = atob(${JSON.stringify(b64)});
              const bytes = new Uint8Array(raw.length);
              for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
              const blob = new Blob([bytes], { type: ${JSON.stringify(safeMime)} });
              const bmp = await createImageBitmap(blob);
              try {
                for (const dim of [32, 24, 16]) {
                  const canvas = document.createElement("canvas");
                  canvas.width = dim;
                  canvas.height = dim;
                  const ctx = canvas.getContext("2d");
                  if (!ctx) return "";
                  ctx.drawImage(bmp, 0, 0, dim, dim);
                  const out = canvas.toDataURL("image/png");
                  if (out.length <= ${MAX_FAVICON_DATA_URL_LENGTH}) return out;
                }
                return "";
              } finally {
                bmp.close?.();
              }
            } catch {
              return "";
            }
          })()`,
          false,
        ),
        new Promise((resolve) => {
          const t = setTimeout(() => resolve(""), 2500);
          t.unref?.();
        }),
      ]);
      if (typeof result === "string" && PNG_DATA_URL_RE.test(result) && result.length <= MAX_FAVICON_DATA_URL_LENGTH) {
        return result;
      }
    } catch {
      return "";
    } finally {
      try {
        if (win && !win.isDestroyed?.()) {
          win.destroy();
        }
      } catch {}
      try {
        await ses.clearStorageData?.();
      } catch {}
    }
    return "";
  }

  _pushTabConsoleEntry(tab, { level, message, source, line, timestamp }) {
    if (!tab || tab.kind === "browser-settings" || tab.login) return;
    const text = String(message || "").replace(/\r\n/g, "\n").trim().slice(0, MAX_CONSOLE_MESSAGE_LENGTH);
    if (!text) return;
    if (!Array.isArray(tab.consoleErrors)) {
      tab.consoleErrors = [];
    }
    tab.consoleErrors.push({
      level: level === "warning" ? "warning" : "error",
      message: text,
      source: sanitizeConsoleSource(source),
      line: Number.isFinite(line) && line > 0 ? Math.trunc(line) : 0,
      timestamp: Number.isFinite(timestamp) && timestamp > 0 ? Math.trunc(timestamp) : Date.now(),
    });
    if (tab.consoleErrors.length > MAX_TAB_CONSOLE_ERRORS) {
      tab.consoleErrors.splice(0, tab.consoleErrors.length - MAX_TAB_CONSOLE_ERRORS);
    }
  }

  _destroyTabSync(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    this.tabs.delete(id);
    this._cancelUploadsForTab(id, true);

    const win = this.getMainWindow?.();
    if (win && !win.isDestroyed() && this.attachedViews.has(tab.view)) {
      try {
        win.contentView.removeChildView(tab.view);
      } catch {}
      this.attachedViews.delete(tab.view);
    }

    if (this.splitView && (this.splitView.left === id || this.splitView.right === id)) {
      this.splitView = null;
    }

    this.emulation.detach(tab.wc);
    this.wcMeta.delete(tab.wc.id);
    try {
      if (!tab.wc.isDestroyed()) {
        tab.wc.close();
      }
    } catch {}

    if (this.activeId === id) {
      const remembered = this.activeByAccount.get(this.policy.account_id);
      const remaining = this._tabsForActiveAccount();
      if (
        remembered &&
        remembered !== id &&
        this.tabs.has(remembered) &&
        this.tabs.get(remembered).accountId === this.policy.account_id
      ) {
        this.activeId = remembered;
      } else {
        const ownRemaining = remaining.find((t) => t.accountId === this.policy.account_id);
        this.activeId = ownRemaining?.id || remaining[0]?.id || "";
      }
      const nextTab = this.activeId ? this.tabs.get(this.activeId) : null;
      if (nextTab && nextTab.accountId === this.policy.account_id && !nextTab.login) {
        this.activeByAccount.set(this.policy.account_id, this.activeId);
      } else if (!nextTab) {
        this.activeByAccount.delete(this.policy.account_id);
      }
    }

    if (tab.incognito) {
      void this._pruneIncognitoIfEmpty(tab.accountId);
    }
  }

  async _pruneIncognitoIfEmpty(accountId, force = false) {
    const safeAccount = validateAccountId(accountId);
    const inc = this.incognitoByAccount.get(safeAccount);
    if (!inc) return;
    if (!force) {
      const hasAny = [...this.tabs.values()].some((t) => t.incognito && t.accountId === safeAccount);
      if (hasAny) return;
    }
    this.incognitoByAccount.delete(safeAccount);
    await this.releaseIsolatedSession(inc.partition);
  }

  // ---- Viewport Composition & Zero-Occlusion Masking ----

  _shouldShowViews() {
    return (
      this.viewportVisible &&
      this.windowVisible &&
      !this.masked &&
      this.bounds.width > 0 &&
      this.bounds.height > 0
    );
  }

  _desiredViewsAndRects() {
    if (!this._shouldShowViews()) return [];
    const activeTab = this.tabs.get(this.activeId);
    if (!activeTab || !this._tabBelongsToActiveAccount(activeTab) || activeTab.kind === "browser-settings") {
      return [];
    }
    const radius = Math.max(0, Math.round(Number(this.bounds.borderRadius) || 0));
    if (
      this.splitView &&
      this.tabs.has(this.splitView.left) &&
      this.tabs.has(this.splitView.right)
    ) {
      const leftTab = this.tabs.get(this.splitView.left);
      const rightTab = this.tabs.get(this.splitView.right);
      let leftRect = clampRect(this.bounds.split?.left);
      let rightRect = clampRect(this.bounds.split?.right);
      if (!leftRect || !rightRect) {
        const frac = Number(this.splitView.fraction) > 0 && Number(this.splitView.fraction) < 1
          ? this.splitView.fraction
          : 0.5;
        const leftW = Math.max(1, Math.round(this.bounds.width * frac));
        const rightW = Math.max(1, this.bounds.width - leftW);
        leftRect = { x: this.bounds.x, y: this.bounds.y, width: leftW, height: this.bounds.height };
        rightRect = { x: this.bounds.x + leftW, y: this.bounds.y, width: rightW, height: this.bounds.height };
      }
      return [
        { view: leftTab.view, rect: leftRect, radius },
        { view: rightTab.view, rect: rightRect, radius },
      ];
    }
    return [
      {
        view: activeTab.view,
        rect: {
          x: this.bounds.x,
          y: this.bounds.y,
          width: this.bounds.width,
          height: this.bounds.height,
        },
        radius,
      },
    ];
  }

  _syncAttachedViews() {
    const win = this.getMainWindow?.();
    if (!win || win.isDestroyed()) return;

    const desired = this._desiredViewsAndRects();
    const desiredSet = new Set(desired.map((item) => item.view));

    for (const view of [...this.attachedViews]) {
      if (!desiredSet.has(view)) {
        try {
          win.contentView.removeChildView(view);
        } catch {}
        this.attachedViews.delete(view);
      }
    }

    for (const { view, rect, radius } of desired) {
      if (view.webContents.isDestroyed()) continue;
      if (!this.attachedViews.has(view)) {
        try {
          win.contentView.addChildView(view);
          this.attachedViews.add(view);
        } catch {}
      }
      try {
        view.setBounds(rect);
        if (typeof view.setVisible === "function") {
          view.setVisible(true);
        }
        if (typeof view.setBorderRadius === "function") {
          view.setBorderRadius(radius);
        }
      } catch {}
    }
  }

  setWindowVisible(visible) {
    this.windowVisible = Boolean(visible);
    this._syncAttachedViews();
  }

  async setBounds(rect) {
    const clamped = clampRect(rect);
    if (!clamped) return;
    this.bounds = {
      ...clamped,
      slot: rect.slot || this.bounds.slot || "main",
      borderRadius: Number.isFinite(Number(rect.borderRadius)) ? Number(rect.borderRadius) : 0,
      split: rect.split || null,
    };
    this._syncAttachedViews();
  }

  async setVisible(visible) {
    this.viewportVisible = Boolean(visible);
    this._syncAttachedViews();
  }

  async captureSnapshot() {
    const activeTab = this.tabs.get(this.activeId);
    if (!activeTab || activeTab.wc.isDestroyed() || !this.attachedViews.has(activeTab.view)) {
      return null;
    }
    if (this.bounds.width <= 0 || this.bounds.height <= 0) {
      return null;
    }
    try {
      const image = await activeTab.wc.capturePage();
      if (image && !image.isEmpty()) {
        const jpeg = image.toJPEG(85);
        if (jpeg && jpeg.length > 0) {
          return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
        }
      }
    } catch {
      // Electron 45 WebContentsView.capturePage() can fail on macOS with
      // "Current display surface not available for capture"; fall through to CDP.
    }
    try {
      if (activeTab.wc.debugger.isAttached()) {
        const res = await Promise.race([
          activeTab.wc.debugger.sendCommand("Page.captureScreenshot", {
            format: "jpeg",
            quality: 85,
          }),
          new Promise((resolve) => {
            const t = setTimeout(() => resolve(null), 500);
            t.unref?.();
          }),
        ]);
        if (res && typeof res.data === "string" && res.data.length > 0) {
          return `data:image/jpeg;base64,${res.data}`;
        }
      }
    } catch {}
    return null;
  }

  async setMasked(masked, opts = {}) {
    const nextMasked = Boolean(masked);
    const seq = ++this.maskOpSeq;

    if (!nextMasked) {
      this.masked = false;
      this._syncAttachedViews();
      return { ok: true, snapshot: null };
    }

    let snapshot = null;
    if (opts?.captureSnapshot !== false && !this.masked) {
      snapshot = await this.captureSnapshot();
      // If an unmask arrived while capturePage was running, abort masking.
      if (seq !== this.maskOpSeq) {
        return { ok: true, snapshot: null };
      }
    }

    this.masked = true;
    this._syncAttachedViews();
    const win = this.getMainWindow?.();
    if (win && !win.isDestroyed()) {
      win.webContents.focus();
    }
    return { ok: true, snapshot };
  }

  async focus() {
    const activeTab = this.tabs.get(this.activeId);
    if (activeTab && !activeTab.wc.isDestroyed() && this.attachedViews.has(activeTab.view)) {
      activeTab.wc.focus();
    }
  }

  async blur() {
    const win = this.getMainWindow?.();
    if (win && !win.isDestroyed()) {
      win.webContents.focus();
    }
  }

  async setZoom(factor) {
    const activeTab = this.tabs.get(this.activeId);
    if (!activeTab || activeTab.wc.isDestroyed()) return;
    const clamped = Math.min(Math.max(Number(factor) || DEFAULT_PAGE_ZOOM, MIN_PAGE_ZOOM), MAX_PAGE_ZOOM);
    const rounded = Math.round(clamped * 100) / 100;
    activeTab.zoomFactor = rounded;
    activeTab.wc.setZoomFactor(rounded);
    this.onStateChange({ type: "zoom", zoom: rounded });
  }

  async getZoom() {
    const activeTab = this.tabs.get(this.activeId);
    if (!activeTab || activeTab.wc.isDestroyed()) return DEFAULT_PAGE_ZOOM;
    return activeTab.zoomFactor || activeTab.wc.getZoomFactor() || DEFAULT_PAGE_ZOOM;
  }

  async openDevTools(mode = "detach") {
    const activeTab = this.tabs.get(this.activeId);
    if (!activeTab || activeTab.wc.isDestroyed()) return;
    if (activeTab.wc.isDevToolsOpened()) {
      activeTab.wc.closeDevTools();
    } else {
      const validMode = ["detach", "bottom", "right", "undocked"].includes(mode) ? mode : "detach";
      activeTab.wc.openDevTools({ mode: validMode });
    }
  }

  async findInPage(text, opts = {}) {
    const activeTab = this.tabs.get(this.activeId);
    if (!activeTab || activeTab.wc.isDestroyed() || !text) return;
    activeTab.wc.findInPage(String(text), {
      forward: opts.forward !== false,
      findNext: Boolean(opts.findNext),
      matchCase: Boolean(opts.matchCase),
    });
  }

  async stopFindInPage() {
    const activeTab = this.tabs.get(this.activeId);
    if (!activeTab || activeTab.wc.isDestroyed()) return;
    activeTab.wc.stopFindInPage("clearSelection");
  }

  hasFocusedEmbeddedView() {
    for (const view of this.attachedViews) {
      if (!view.webContents.isDestroyed() && view.webContents.isFocused()) {
        return view.webContents;
      }
    }
    return null;
  }

  // ---- Go Control Plane API Implementation ----

  publicState() {
    const accountTabs = this._tabsForActiveAccount();
    const activeTab = this.tabs.get(this.activeId);
    const validActive = activeTab && this._tabBelongsToActiveAccount(activeTab) ? activeTab : null;

    return {
      active: validActive ? validActive.id : "",
      split: this.splitView,
      back: Boolean(validActive?.back),
      forward: Boolean(validActive?.forward),
      capabilities: {
        mode: "host-native",
        extensions: true,
        internalPages: false,
      },
      downloads: this.downloads.snapshot(),
      uploads: this._uploadsSnapshot(),
      tabs: accountTabs.map((t) => ({
        id: t.id,
        incognito: Boolean(t.incognito),
        login: Boolean(t.login),
        title: displayTitleForTab(t),
        url: publicURLForTab(t),
        document: String(t.documentSeq || ""),
        favicon: t.favicon || "",
        loading: Boolean(t.loading),
        kind: t.kind || "web",
      })),
    };
  }

  _flushBroadcastState() {
    if (this._broadcastTimer) {
      clearTimeout(this._broadcastTimer);
      this._broadcastTimer = null;
    }
    const focus = this._pendingBroadcastFocus;
    const desktopFocus = this._pendingBroadcastDesktopFocus;
    this._pendingBroadcastFocus = false;
    this._pendingBroadcastDesktopFocus = false;
    if (this.sseClients.size === 0) return;
    const payload = `data: ${JSON.stringify({ ...this.publicState(), focus, desktopFocus })}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(payload);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  broadcastState(focus = false, desktopFocus = false, { force = false, immediate = false } = {}) {
    this._pendingBroadcastFocus = this._pendingBroadcastFocus || Boolean(focus);
    this._pendingBroadcastDesktopFocus = this._pendingBroadcastDesktopFocus || Boolean(desktopFocus);

    const flushImmediately =
      Boolean(force) ||
      Boolean(immediate) ||
      Boolean(focus) ||
      Boolean(desktopFocus) ||
      this._broadcastCoalesceMs <= 0;

    if (flushImmediately) {
      this._flushBroadcastState();
      return;
    }

    if (this.sseClients.size === 0) {
      this._pendingBroadcastFocus = false;
      this._pendingBroadcastDesktopFocus = false;
      return;
    }

    if (this._broadcastTimer) {
      return;
    }
    this._broadcastTimer = setTimeout(() => {
      this._broadcastTimer = null;
      this._flushBroadcastState();
    }, this._broadcastCoalesceMs);
    this._broadcastTimer.unref?.();
  }

  subscribeEvents(res) {
    this.sseClients.add(res);
    res.write(`data: ${JSON.stringify(this.publicState())}\n\n`);
    res.on("close", () => this.sseClients.delete(res));
  }

  async newTab(url, incognito = false, rawAccountId = undefined) {
    return this._mutate(async () => {
      const settingsSection = parseBrowserSettingsURL(url);
      if (settingsSection) {
        return this._openBrowserSettingsInternal(settingsSection);
      }
      let targetAccountId = this.policy.account_id;
      if (rawAccountId !== undefined && rawAccountId !== null) {
        if (typeof rawAccountId !== "string") {
          throw new Error("账号标识无效");
        }
        const trimmed = rawAccountId.trim();
        if (trimmed !== "") {
          if (!isStrictAccountId(trimmed)) {
            throw new Error("账号标识无效");
          }
          targetAccountId = trimmed;
        }
      }
      const address = url ? checkedBrowserURL(url) : this.homeURL;
      const isActiveAccount = targetAccountId === this.policy.account_id;
      const tab = await this._createTabInternal({
        url: address,
        incognito: Boolean(incognito),
        accountId: targetAccountId,
        activate: isActiveAccount,
      });
      if (!isActiveAccount) {
        this.onStateChange({
          type: "background-account-tab-opened",
          accountId: targetAccountId,
          tabId: tab.id,
          url: sanitizePublicURLForFeedback(address) || address,
        });
      }
      return {
        id: tab.id,
        ...(incognito ? { incognito: true } : {}),
        ...(!isActiveAccount ? { account_id: targetAccountId, background: true } : {}),
      };
    });
  }

  async activateTab(id) {
    return this._mutate(async () => {
      const tab = this.tabs.get(id);
      if (!tab || !this._tabBelongsToActiveAccount(tab)) {
        throw new Error("Tab no longer exists");
      }
      this.activeId = id;
      if (tab.accountId === this.policy.account_id && !tab.login) {
        this.activeByAccount.set(tab.accountId, id);
      }
      this._syncAttachedViews();
      this.broadcastState(true, false, { immediate: true });
      return { ok: true };
    });
  }

  async closeTab(id) {
    return this._mutate(async () => {
      const targetId = id || this.activeId;
      if (!this.tabs.has(targetId)) {
        throw new Error("Tab no longer exists");
      }
      this._destroyTabSync(targetId);
      this._syncAttachedViews();
      this.broadcastState(false, false, { immediate: true });
      return { ok: true };
    });
  }

  async navigateTab(id, rawUrl) {
    return this._mutate(async () => {
      const settingsSection = parseBrowserSettingsURL(rawUrl);
      if (settingsSection) {
        await this._openBrowserSettingsInternal(settingsSection);
        return { ok: true };
      }
      const tab = this._resolveTab(id);
      const url = checkedBrowserURL(rawUrl);
      if (tab.kind === "browser-settings") {
        tab.kind = "web";
      }
      tab.url = url;
      void tab.wc.loadURL(url).catch(() => {});
      this._syncAttachedViews();
      this.broadcastState();
      return { ok: true };
    });
  }

  async reloadTab(id) {
    return this._mutate(async () => {
      const tab = this._resolveTab(id);
      tab.wc.reload();
      return { ok: true };
    });
  }

  async stopTab(id) {
    return this._mutate(async () => {
      const tab = this._resolveTab(id);
      if (typeof tab.wc.stop === "function") {
        tab.wc.stop();
      }
      return { ok: true };
    });
  }

  async goBack(id) {
    return this._mutate(async () => {
      const tab = this._resolveTab(id);
      if (tab.wc.navigationHistory?.canGoBack?.()) {
        tab.wc.navigationHistory.goBack();
      } else if (tab.wc.canGoBack()) {
        tab.wc.goBack();
      }
      return { ok: true };
    });
  }

  async goForward(id) {
    return this._mutate(async () => {
      const tab = this._resolveTab(id);
      if (tab.wc.navigationHistory?.canGoForward?.()) {
        tab.wc.navigationHistory.goForward();
      } else if (tab.wc.canGoForward()) {
        tab.wc.goForward();
      }
      return { ok: true };
    });
  }

  async setSplit({ left, right, id }) {
    return this._mutate(async () => {
      if (!left) {
        this.splitView = null;
        if (id && this.tabs.has(id)) {
          this.activeId = id;
          this.activeByAccount.set(this.policy.account_id, id);
        }
        this._syncAttachedViews();
        this.broadcastState(false, false, { immediate: true });
        return { split: null };
      }
      if (!this.tabs.has(left) || !this.tabs.has(right) || left === right || ![left, right].includes(id)) {
        throw new Error("Invalid split tabs");
      }
      const leftTab = this.tabs.get(left);
      const rightTab = this.tabs.get(right);
      if (leftTab.partition !== rightTab.partition) {
        throw new Error("不同浏览会话不能分屏");
      }
      if (leftTab.incognito || rightTab.incognito) {
        throw new Error("无痕标签暂不支持双网页分屏");
      }
      if (leftTab.kind === "browser-settings" || rightTab.kind === "browser-settings") {
        throw new Error("设置页请在单个浏览器窗格内使用");
      }
      this.splitView = {
        left,
        right,
        fraction: 0.5,
        history: {
          [left]: { back: leftTab.back, forward: leftTab.forward },
          [right]: { back: rightTab.back, forward: rightTab.forward },
        },
      };
      this.activeId = id;
      this.activeByAccount.set(this.policy.account_id, id);
      this._syncAttachedViews();
      this.broadcastState(false, false, { immediate: true });
      return { split: this.splitView };
    });
  }

  async setHomepage(rawUrl) {
    return this._mutate(async () => {
      const url = checkedBrowserURL(rawUrl);
      if (url === "about:blank" || parseBrowserSettingsURL(url)) {
        throw new Error("Homepage must be an HTTP(S) URL");
      }
      writeFileSync(this.homepageFile, JSON.stringify({ url }), { mode: 0o600 });
      this.homeURL = url;
      for (const tab of this._tabsForActiveAccount()) {
        if (tab.url === "about:blank" && !tab.login) {
          tab.url = url;
          void tab.wc.loadURL(url).catch(() => {});
        }
      }
      return { ok: true };
    });
  }

  async _openBrowserSettingsInternal(section = "general") {
    const existing = this._tabsForActiveAccount().find((t) => t.kind === "browser-settings");
    if (existing) {
      existing.settingsSection = section;
      existing.url = `${BROWSER_SETTINGS_URL_PREFIX}${section}`;
      this.activeId = existing.id;
      this.activeByAccount.set(existing.accountId, existing.id);
      this._syncAttachedViews();
      this.broadcastState(true);
      return { id: existing.id, kind: "browser-settings", title: "设置", url: existing.url };
    }
    const created = await this._createTabInternal({
      url: `${BROWSER_SETTINGS_URL_PREFIX}${section}`,
      kind: "browser-settings",
      settingsSection: section,
      activate: true,
    });
    return { id: created.id, kind: "browser-settings", title: "设置", url: created.url };
  }

  async openBrowserSettings(section = "general") {
    if (!SETTINGS_SECTIONS.has(section)) {
      throw new Error("设置分类无效");
    }
    return this._mutate(() => this._openBrowserSettingsInternal(section));
  }

  async openLogin(login, rawUrl, rawAccountId) {
    const parsed = validateLoginRequest(login, rawUrl);
    const resolvedAccountId = resolveLoginAccountId(rawAccountId, this.policy.account_id, login);
    return this._mutate(async () => {
      await this._finishLoginInternal(login);
      const persistent = Boolean(resolvedAccountId);
      const accountId = persistent ? resolvedAccountId : validateAccountId(this.policy.account_id);
      const partition = persistent ? partitionForAccount(accountId) : partitionForLogin(login);
      const expiry = setTimeout(() => {
        void this.finishLogin(login).catch(() => {});
      }, LOGIN_TTL_MS);
      expiry.unref?.();
      this.loginSessions.set(login, { partition, expiry, accountId, persistent });

      const tab = await this._createTabInternal({
        url: parsed.href,
        login: true,
        loginId: login,
        persistentAccount: persistent,
        accountId,
        activate: true,
      });
      return { id: tab.id };
    });
  }

  async finishLogin(login) {
    return this._mutate(async () => {
      await this._finishLoginInternal(login);
      return { ok: true };
    });
  }

  async _finishLoginInternal(login) {
    const entry = this.loginSessions.get(login);
    if (!entry) return;
    clearTimeout(entry.expiry);
    this.loginSessions.delete(login);
    for (const [id, tab] of [...this.tabs.entries()]) {
      if (tab.login && tab.loginId === login) {
        this._destroyTabSync(id);
      }
    }
    if (!entry.persistent) {
      const sesEntry = this.configuredSessions.get(entry.partition);
      this.configuredSessions.delete(entry.partition);
      if (sesEntry?.ses) {
        try {
          await sesEntry.ses.closeAllConnections();
          await sesEntry.ses.clearStorageData();
        } catch {}
      }
    }
    this._syncAttachedViews();
    this.broadcastState(false, false, { immediate: true });
  }

  async handleCookies(input) {
    return this._mutate(async () => {
      const safeAccount = validateAccountId(this.policy.account_id);
      if (input.id === "__session__:normal") {
        const partition = partitionForAccount(safeAccount);
        const ses = await this.prepareIsolatedSession(partition, {
          kind: "account",
          accountId: safeAccount,
        });
        return handleSessionCookies(
          ses,
          { incognito: false, login: false, url: "" },
          { ...input, scope: "all", url: undefined },
        );
      }
      if (input.id === "__session__:private") {
        const inc = this.incognitoByAccount.get(safeAccount);
        if (!inc) {
          return {
            total: 0,
            page: 0,
            hostname: "",
            incognito: true,
            cookies: [],
          };
        }
        const ses = await this.prepareIsolatedSession(inc.partition, {
          kind: "incognito",
          accountId: safeAccount,
          epoch: inc.epoch,
        });
        return handleSessionCookies(
          ses,
          { incognito: true, login: false, url: "" },
          { ...input, scope: "all", url: undefined },
        );
      }
      const tab = this._resolveTab(input.id);
      const ses = tab.wc.session;
      return handleSessionCookies(ses, { ...tab, url: publicURLForTab(tab) }, input);
    });
  }

  async handleExtensions(input) {
    return this._mutate(async () => {
      const accountSessions = [];
      for (const { ses, meta } of this.configuredSessions.values()) {
        if (meta.kind === "account") accountSessions.push(ses);
      }
      if (!accountSessions.length) {
        const defaultSes = await this.prepareIsolatedSession(
          partitionForAccount(this.policy.account_id),
          { kind: "account", accountId: this.policy.account_id },
        );
        accountSessions.push(defaultSes);
      }
      const result = await this.extensions.request(input, accountSessions);
      if (input.mode === "options" && result.url) {
        const tab = await this._createTabInternal({ url: result.url, activate: true });
        return { id: tab.id, url: result.url, kind: "web", title: "扩展选项" };
      }
      return result;
    });
  }

  async uploadExtension(stream) {
    return this._mutate(() => this.extensions.upload(stream));
  }

  async getInfo() {
    return {
      product: `Chrome/${this.chromeVersion}`,
      protocolVersion: "1.3",
      hostEmbedded: true,
      mode: "host-native",
      electronVersion: process.versions.electron || "",
      chromeVersion: this.chromeVersion,
    };
  }

  async runAudit(input = {}) {
    if (input.timezone !== undefined && (typeof input.timezone !== "string" || input.timezone.length > 128)) {
      throw new Error("诊断时区无效");
    }
    const runner = this.auditRunner || (await import("./audit.mjs")).runHostBrowserAudit;
    const activePolicy = this.resolveAccountPolicy(this.policy.account_id);
    return runner({
      browserManager: this,
      network: input.network === true,
      expectedTimezone: input.timezone || activePolicy.timezone || "",
      device: input.device === true,
    });
  }

  async captureFeedback(input = {}) {
    const requestedId =
      typeof input?.tab_id === "string" && input.tab_id.trim()
        ? input.tab_id.trim()
        : typeof input?.id === "string" && input.id.trim()
          ? input.id.trim()
          : "";
    return this._mutate(async () => {
      const tab = this._resolveTab(requestedId);
      if (!this._tabBelongsToActiveAccount(tab)) {
        throw new Error("Tab no longer exists");
      }
      if (tab.kind === "browser-settings") {
        throw new Error("设置页不支持截图反馈，请切换到网页标签");
      }
      if (tab.login) {
        throw new Error("账号授权页不支持截图反馈");
      }
      if (tab.wc.isDestroyed()) {
        throw new Error("Tab no longer exists");
      }

      let pngBase64 = "";
      let imgWidth = 0;
      let imgHeight = 0;
      try {
        if (typeof tab.wc.capturePage === "function") {
          const image = await tab.wc.capturePage();
          if (image && !image.isEmpty?.()) {
            const png = image.toPNG?.();
            if (png && png.length > 0) {
              pngBase64 = Buffer.from(png).toString("base64");
            }
            const sz = image.getSize?.();
            if (sz && sz.width > 0 && sz.height > 0) {
              imgWidth = Math.round(sz.width);
              imgHeight = Math.round(sz.height);
            }
          }
        }
      } catch {}

      if (!pngBase64) {
        try {
          if (tab.wc.debugger?.isAttached?.()) {
            const res = await tab.wc.debugger.sendCommand("Page.captureScreenshot", { format: "png" });
            if (res && typeof res.data === "string" && res.data.length > 0) {
              pngBase64 = res.data;
            }
          }
        } catch {}
      }

      if (!pngBase64) {
        throw new Error("当前标签页尚未完成渲染，请确认页面可见后重试");
      }

      let viewportWidth = Math.round(Number(this.bounds.width) || 0);
      let viewportHeight = Math.round(Number(this.bounds.height) || 0);
      if ((viewportWidth <= 0 || viewportHeight <= 0) && typeof tab.wc.executeJavaScript === "function") {
        try {
          const vp = await tab.wc.executeJavaScript(
            "({ width: Math.round(window.innerWidth || 0), height: Math.round(window.innerHeight || 0) })",
            false,
          );
          if (vp?.width > 0 && vp?.height > 0) {
            viewportWidth = vp.width;
            viewportHeight = vp.height;
          }
        } catch {}
      }
      if (viewportWidth <= 0 || viewportHeight <= 0) {
        viewportWidth = imgWidth;
        viewportHeight = imgHeight;
      }

      const safeUrl = sanitizePublicURLForFeedback(tab.url) || "about:blank";
      const consoleErrors = Array.isArray(tab.consoleErrors)
        ? tab.consoleErrors.map((entry) => ({ ...entry }))
        : [];

      return {
        png_base64: pngBase64,
        url: safeUrl,
        title: displayTitleForTab(tab),
        viewport: {
          width: Math.max(0, viewportWidth),
          height: Math.max(0, viewportHeight),
        },
        console_errors: consoleErrors,
        captured_at: Date.now(),
      };
    });
  }

  // ---- Upload flow compatibility (drop/paste into embedded page) ----

  _uploadsSnapshot() {
    return [...this.uploadRequests.values()].map(({ id, tabId, multiple, kind }) => ({
      id,
      tabId,
      multiple,
      kind,
    }));
  }

  startUpload(input = {}) {
    const tab = this._resolveTab(input.id);
    if (tab.id !== this.activeId) {
      throw new Error("文件接收网页已切换，请返回原网页重试");
    }
    const { kind, x, y } = input;
    if (!["drop", "paste"].includes(kind)) {
      throw new Error("文件传递方式无效");
    }
    if (kind === "drop" && ![x, y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) {
      throw new Error("拖入位置无效");
    }
    this._cancelUploadsForTab(tab.id, false);
    const id = randomUUID();
    this.uploadRequests.set(id, {
      id,
      tabId: tab.id,
      kind,
      x,
      y,
      multiple: true,
      files: [],
      busy: false,
    });
    this.broadcastState();
    return { id };
  }

  async receiveUploadFile(id, name, stream) {
    const request = this.uploadRequests.get(id);
    if (!request) {
      throw new Error("上传窗口已关闭或网页已刷新，请重新点击网页的上传按钮");
    }
    if (!isValidDownloadName(name)) {
      throw new Error("文件名无效");
    }
    if (request.busy || request.files.length >= (request.multiple ? 100 : 1)) {
      throw new Error("请选择允许数量的文件");
    }
    request.busy = true;
    const dir = join(this.uploadDir, id, randomUUID());
    const filePath = join(dir, name);
    let handle;
    let size = 0;
    let accepted = false;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      handle = await open(filePath, "wx", 0o600);
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > UPLOAD_LIMIT) throw new Error("每个文件不能超过 2 GB");
        if (this.uploadRequests.get(id) !== request) throw new Error("上传已取消");
        await handle.writeFile(buf);
      }
      await handle.close();
      handle = null;
      if (this.uploadRequests.get(id) !== request) throw new Error("上传已取消");
      request.files.push(filePath);
      accepted = true;
      return { ok: true, name, size };
    } finally {
      await handle?.close();
      if (!accepted) await rm(dir, { recursive: true, force: true });
      request.busy = false;
    }
  }

  async finishUpload(id) {
    const request = this.uploadRequests.get(id);
    if (!request) {
      throw new Error("上传窗口已关闭或网页已刷新，请重新点击网页的上传按钮");
    }
    const tab = this.tabs.get(request.tabId);
    if (!tab || tab.id !== this.activeId) {
      throw new Error("文件接收网页已切换，请返回原网页重试");
    }
    if (request.busy || !request.files.length) {
      throw new Error("请先选择并传递文件");
    }
    request.busy = true;
    try {
      const viewport = await tab.wc.executeJavaScript(
        `(() => {
          const e = document.activeElement, r = e?.getBoundingClientRect();
          return {
            width: innerWidth, height: innerHeight,
            x: r?.width ? Math.max(0, Math.min(innerWidth - 1, r.left + r.width / 2)) : innerWidth / 2,
            y: r?.height ? Math.max(0, Math.min(innerHeight - 1, r.top + r.height / 2)) : innerHeight / 2,
          };
        })()`,
        true,
      );
      const x = request.kind === "drop" ? Math.min(viewport.width - 1, request.x * viewport.width) : viewport.x;
      const y = request.kind === "drop" ? Math.min(viewport.height - 1, request.y * viewport.height) : viewport.y;
      if (tab.wc.debugger.isAttached()) {
        for (const type of ["dragEnter", "dragOver", "drop"]) {
          await tab.wc.debugger.sendCommand("Input.dispatchDragEvent", {
            type,
            x,
            y,
            data: { items: [], files: request.files, dragOperationsMask: 1 },
          });
        }
      }
      this.uploadRequests.delete(id);
      const retained = this.retainedUploads.get(request.tabId) || [];
      retained.push(id);
      this.retainedUploads.set(request.tabId, retained);
      this.broadcastState();
      return { ok: true };
    } catch (error) {
      this.cancelUpload(id);
      throw error;
    }
  }

  cancelUpload(id) {
    if (!this.uploadRequests.delete(id)) return;
    void rm(join(this.uploadDir, id), { recursive: true, force: true }).catch(() => {});
    this.broadcastState();
  }

  _cancelUploadsForTab(tabId, removeRetained = true) {
    for (const req of this.uploadRequests.values()) {
      if (req.tabId === tabId) this.cancelUpload(req.id);
    }
    if (removeRetained) {
      for (const id of this.retainedUploads.get(tabId) || []) {
        void rm(join(this.uploadDir, id), { recursive: true, force: true }).catch(() => {});
      }
      this.retainedUploads.delete(tabId);
    }
  }

  _resolveTab(id) {
    const targetId = id || this.activeId;
    const tab = this.tabs.get(targetId);
    if (!tab) throw new Error("Tab no longer exists");
    return tab;
  }

  shutdown() {
    clearInterval(this.heartbeatTimer);
    if (this._broadcastTimer) {
      clearTimeout(this._broadcastTimer);
      this._broadcastTimer = null;
    }
    this._pendingBroadcastFocus = false;
    this._pendingBroadcastDesktopFocus = false;
    for (const list of [...this._pendingSensitiveWebContents.values()]) {
      for (const release of [...list]) {
        release();
      }
    }
    this._pendingSensitiveWebContents.clear();
    this.downloads.cancelAll();
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {}
    }
    this.sseClients.clear();
    for (const entry of this.loginSessions.values()) {
      clearTimeout(entry.expiry);
    }
    this.loginSessions.clear();
    for (const [popupWcId, popupEntry] of [...this.oauthPopups.entries()]) {
      this.oauthPopups.delete(popupWcId);
      this.wcMeta.delete(popupWcId);
      try {
        if (popupEntry.wc && !popupEntry.wc.isDestroyed?.()) {
          this.emulation.detach(popupEntry.wc);
        }
        if (!popupEntry.win?.isDestroyed?.()) {
          popupEntry.win.destroy();
        }
      } catch {}
    }
    for (const id of [...this.tabs.keys()]) {
      this._destroyTabSync(id);
    }
    this._cleanupLegacyExternalBrowserDir();
    try {
      rmSync(this.uploadDir, { recursive: true, force: true });
    } catch {}
  }
}
