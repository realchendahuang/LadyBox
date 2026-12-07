// Chromium is controlled through inherited pipes, never an exposed CDP port.
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
const runFile = promisify(execFile);
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, rmSync, constants } from "node:fs";
import { open } from "node:fs/promises";
import http from "node:http";
import { auditBrowser } from "./browser-audit.mjs";
import { LoginBrowser, shouldUsePersistentLoginProfile } from "./browser-login.mjs";
import { PrivateBrowser } from "./browser-private.mjs";
import { browserCookies } from "./browser-cookies.mjs";
import { BrowserExtensions, extensionUploadLimit } from "./browser-extensions.mjs";
import { BrowserClipboard } from "./browser-clipboard.mjs";
import { BrowserVisibility } from "./browser-visibility.mjs";
import { BrowserWheel, createPointerProbe } from "./browser-wheel.mjs";
import { BrowserInput } from "./browser-input.mjs";
import { createDisplaySettings, displayDensity } from "./display-density.mjs";
import { DownloadManager } from "./browser-downloads.mjs";
import { UploadManager, uploadLimit } from "./browser-uploads.mjs";
import { createHash, timingSafeEqual } from "node:crypto";

const MAX_TAB_CONSOLE_ERRORS = 50;
const MAX_CONSOLE_MESSAGE_LENGTH = 1000;
const MAX_CONSOLE_SOURCE_LENGTH = 512;
const SENSITIVE_FEEDBACK_QUERY_RE =
  /([?&](?:token|access[_-]?token|auth[_-]?token|refresh[_-]?token|api[_-]?key|apikey|key|secret|password|session[_-]?key|cf[_-]?clearance|csrf[_-]?token|code|state)=)[^&#\s"']+/gi;

export function sanitizeFeedbackURL(rawUrl) {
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
    return parsed.href.replace(SENSITIVE_FEEDBACK_QUERY_RE, "$1[REDACTED]");
  } catch {
    return "";
  }
}

function isLocalDevURL(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

function formatRemoteObjectArg(arg) {
  if (!arg || typeof arg !== "object") return "";
  if (typeof arg.value === "string") return arg.value;
  if (arg.value !== undefined) {
    try {
      return JSON.stringify(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  if (typeof arg.description === "string" && arg.description) return arg.description;
  if (typeof arg.unserializableValue === "string") return arg.unserializableValue;
  return arg.type ? `[${arg.type}]` : "";
}

export class BrowserFeedbackTracker {
  constructor({ maxEntries = MAX_TAB_CONSOLE_ERRORS } = {}) {
    this.maxEntries = maxEntries;
    this.byTab = new Map();
    this.runtimeEnabledSessions = new Set();
  }

  push(tabId, { level, message, source = "", line = 0, timestamp = Date.now() }) {
    if (!tabId) return;
    const normLevel = level === "warning" || level === "warn" ? "warning" : level === "error" ? "error" : "";
    if (!normLevel) return;
    const text = String(message || "").replace(/\r\n/g, "\n").trim().slice(0, MAX_CONSOLE_MESSAGE_LENGTH);
    if (!text) return;
    const safeSource = sanitizeFeedbackURL(source);
    const list = this.byTab.get(tabId) || [];
    list.push({
      level: normLevel,
      message: text,
      source: safeSource && safeSource !== "about:blank" ? safeSource.slice(0, MAX_CONSOLE_SOURCE_LENGTH) : "",
      line: Number.isFinite(line) && line > 0 ? Math.trunc(line) : 0,
      timestamp: Number.isFinite(timestamp) && timestamp > 0 ? Math.trunc(timestamp) : Date.now(),
    });
    if (list.length > this.maxEntries) {
      list.splice(0, list.length - this.maxEntries);
    }
    this.byTab.set(tabId, list);
  }

  handleCDPEvent(tabId, method, params = {}) {
    if (!tabId) return;
    if (method === "Runtime.consoleAPICalled") {
      const type = String(params.type || "");
      if (type !== "error" && type !== "warning" && type !== "warn") return;
      const args = Array.isArray(params.args) ? params.args : [];
      const message = args.map(formatRemoteObjectArg).filter(Boolean).join(" ");
      const frame = params.stackTrace?.callFrames?.[0];
      this.push(tabId, {
        level: type === "error" ? "error" : "warning",
        message,
        source: frame?.url || "",
        line: Number.isFinite(frame?.lineNumber) ? frame.lineNumber + 1 : 0,
        timestamp: Number.isFinite(params.timestamp) ? Math.round(params.timestamp) : Date.now(),
      });
      return;
    }
    if (method === "Runtime.exceptionThrown") {
      const details = params.exceptionDetails || {};
      const excDesc = details.exception?.description || details.exception?.value || "";
      const baseText = String(details.text || "Uncaught exception").trim();
      const message = excDesc && !String(excDesc).startsWith(baseText) ? `${baseText}: ${excDesc}` : String(excDesc || baseText);
      const frame = details.stackTrace?.callFrames?.[0];
      this.push(tabId, {
        level: "error",
        message,
        source: details.url || frame?.url || "",
        line: Number.isFinite(details.lineNumber)
          ? details.lineNumber + 1
          : Number.isFinite(frame?.lineNumber)
            ? frame.lineNumber + 1
            : 0,
        timestamp: Number.isFinite(params.timestamp) ? Math.round(params.timestamp) : Date.now(),
      });
      return;
    }
    if (method === "Log.entryAdded") {
      const entry = params.entry || {};
      if (entry.level !== "error" && entry.level !== "warning") return;
      this.push(tabId, {
        level: entry.level,
        message: entry.text || "",
        source: entry.url || "",
        line: Number.isFinite(entry.lineNumber) ? entry.lineNumber : 0,
        timestamp: Number.isFinite(entry.timestamp) ? Math.round(entry.timestamp) : Date.now(),
      });
    }
  }

  async syncRuntimeForURL(cdp, sessionId, url) {
    if (!sessionId) return;
    // Never enable Runtime domain on external websites (preserves anti-Turnstile stealth);
    // enable it strictly on localhost/127.0.0.1 dev previews for rich console.error capture.
    if (isLocalDevURL(url)) {
      if (!this.runtimeEnabledSessions.has(sessionId)) {
        this.runtimeEnabledSessions.add(sessionId);
        await cdp("Runtime.enable", {}, sessionId).catch(() => {
          this.runtimeEnabledSessions.delete(sessionId);
        });
      }
    } else if (this.runtimeEnabledSessions.has(sessionId)) {
      this.runtimeEnabledSessions.delete(sessionId);
      await cdp("Runtime.disable", {}, sessionId).catch(() => {});
    }
  }

  forgetSession(sessionId) {
    if (sessionId) this.runtimeEnabledSessions.delete(sessionId);
  }

  forgetTab(tabId) {
    if (tabId) this.byTab.delete(tabId);
  }

  entries(tabId) {
    const list = this.byTab.get(tabId);
    return Array.isArray(list) ? list.map((item) => ({ ...item })) : [];
  }

  async capture({ cdp, getSession, tab, displayTitle }) {
    if (!tab) throw new Error("Tab no longer exists");
    if (tab.login) throw new Error("账号授权页不支持截图反馈");
    const safeUrl = sanitizeFeedbackURL(tab.url);
    if (!safeUrl) {
      throw new Error("设置页或内部页面不支持截图反馈，请切换到网页标签");
    }
    const sid = await getSession(tab.targetId);
    const [shot, metrics] = await Promise.all([
      cdp("Page.captureScreenshot", { format: "png" }, sid, 15000),
      cdp("Page.getLayoutMetrics", {}, sid).catch(() => null),
    ]);
    if (!shot?.data || typeof shot.data !== "string") {
      throw new Error("当前标签页尚未完成渲染，请确认页面可见后重试");
    }
    const vp = metrics?.cssLayoutViewport || metrics?.layoutViewport || {};
    return {
      png_base64: shot.data,
      url: safeUrl,
      title: typeof displayTitle === "function" ? displayTitle(tab) : String(tab.title || ""),
      viewport: {
        width: Math.max(0, Math.round(Number(vp.clientWidth) || 0)),
        height: Math.max(0, Math.round(Number(vp.clientHeight) || 0)),
      },
      console_errors: this.entries(tab.targetId),
      captured_at: Date.now(),
    };
  }
}

if (!process.env.LADYBOX_BROWSER_AGENT_TEST_IMPORT) {
const config = JSON.parse(
  readFileSync("/etc/workbench/browser-control.json", "utf8"),
);
let runtimeProfile = null;
try {
  runtimeProfile = JSON.parse(readFileSync("/etc/workbench/profile.json", "utf8"));
} catch {}
const displayScale = config.display_scale === 1.5 ? 1.5 : 2;
// Started before Chromium, which then opens at this density.
const displaySettings = createDisplaySettings({ file: "/home/webuser/.cache/ws-display/xsettings.conf", initial: displayScale });
process.on("exit", () => displaySettings.close());
let activeProfileAccount = "default";
try {
  const rawAcct = readFileSync("/etc/workbench/browser-account", "utf8").trim();
  if (rawAcct === "default" || /^[0-9a-f]{24}$/.test(rawAcct)) {
    activeProfileAccount = rawAcct;
  }
} catch {}
const profilesRoot = "/home/webuser/profiles";
const profileDir = `${profilesRoot}/${activeProfileAccount}`;
try {
  mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });
  // Seamless one-time migration of legacy /home/webuser/profile -> /home/webuser/profiles/default
  if (activeProfileAccount === "default" && !existsSync(profileDir) && existsSync("/home/webuser/profile")) {
    renameSync("/home/webuser/profile", profileDir);
  }
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
} catch {}

const legacySelectionFile = "/home/webuser/workbench-state.json";
const selectionFile = `${profileDir}/workbench-state.json`;
if (activeProfileAccount === "default" && !existsSync(selectionFile) && existsSync(legacySelectionFile)) {
  try { renameSync(legacySelectionFile, selectionFile); } catch {}
}
const homepageFile = "/home/webuser/homepage.json";
let homeURL = "https://www.bing.com/";
try {
  homeURL = checkedURL(JSON.parse(readFileSync(homepageFile, "utf8")).url);
} catch {}
let restoreURL = "";
try {
  restoreURL = JSON.parse(readFileSync(selectionFile, "utf8")).url || "";
} catch {}
function rememberSelection() {
  const tab = targets.get(activeId);
  if (tab && !tab.login && !tab.incognito)
    try {
      writeFileSync(selectionFile, JSON.stringify({ url: tab.url }), {
        mode: 0o600,
      });
    } catch {}
}
const downloadPath = "/home/webuser/Downloads";
mkdirSync(downloadPath, { recursive: true });
const snapLauncher = "/usr/local/lib/workbench-browser/chromium";
const snapBrowser = existsSync(snapLauncher);
const debianChromiumInstalled = existsSync("/usr/bin/chromium");
const googleChromeInstalled = existsSync("/opt/google/chrome/google-chrome");
const browserBinary = snapBrowser
  ? snapLauncher
  : (debianChromiumInstalled ? "/usr/bin/chromium" : (googleChromeInstalled ? "/usr/bin/google-chrome-stable" : "/usr/bin/chromium"));
const splitDirectory = snapBrowser ? "/var/snap/chromium/common/workbench-extension" : "/usr/local/lib/ws-panes";
const extensionId = createHash("sha256").update(splitDirectory).digest("hex").slice(0, 32)
  .replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
const splitURL = `chrome-extension://${extensionId}/control.html`;
const settingsURL = `chrome-extension://${extensionId}/settings.html`;
const extensionRepairURL = "chrome://extensions/?ws-extension-repair";
const isSettingsTab = tab => tab.url === settingsURL || tab.url.startsWith(settingsURL + "#");
const publicURL = tab => isSettingsTab(tab) ? "cage://settings" + new URL(tab.url).hash : tab.url;
let splitView = null, splitSession, splitTarget, splitOpening, resizeTimer;
const favicons = new Map(), faviconRequests = new Map(), documents = new Map();

function isBrowserTab(target) {
  return target.type === "page" && target.url !== splitURL &&
    target.url !== extensionRepairURL &&
    !target.url.startsWith("devtools://") && !auditExclusions.has(target.browserContextId) &&
    !auditExclusions.has(target.targetId) && !auditExclusions.has(target.url);
}

function expandAcceptLanguages(language = "en-US") {
  const raw = String(language || "en-US").trim();
  const tags = raw.split(",").map(item => item.split(";")[0].trim()).filter(Boolean);
  const primary = tags[0] || "en-US";
  const base = primary.split("-")[0].toLowerCase();
  const out = [];
  const push = tag => { if (tag && !out.some(existing => existing.toLowerCase() === tag.toLowerCase())) out.push(tag); };
  for (const tag of tags) push(tag);
  if (primary.includes("-")) push(base);
  if (base !== "en") {
    push("en-US");
    push("en");
  }
  return out.join(",");
}

const primaryBrowserLanguage = (process.env.WS_LANGUAGE || "en-US").split(",")[0].trim() || "en-US";
const acceptBrowserLanguages = expandAcceptLanguages(process.env.WS_LANGUAGE || "en-US");

const defaultWindowSizeFlag = "--window-size=1440,900";
const lockStandardRes = process.env.CAGE_LOCK_STANDARD_RESOLUTION === "1";
const windowSizeFlag = lockStandardRes
  ? "--window-size=1920,1040"
  : Number.isInteger(runtimeProfile?.browser_width) && runtimeProfile.browser_width >= 800 &&
    Number.isInteger(runtimeProfile?.browser_height) && runtimeProfile.browser_height >= 600
    ? `--window-size=${runtimeProfile.browser_width},${runtimeProfile.browser_height}`
    : defaultWindowSizeFlag;
const extraProfileFlags = Array.isArray(runtimeProfile?.graphics_flags)
  ? runtimeProfile.graphics_flags.filter(f => typeof f === "string" && f.startsWith("--"))
  : [];

const flags = [
  `--load-extension=${splitDirectory}`,
  `--user-data-dir=${profileDir}`,
  "--remote-debugging-pipe",
  // The pipe carries user interaction. Set this before any document is created
  // so normal pages, login popups and private contexts share the native getter.
  "--disable-blink-features=AutomationControlled",
  // Run in a standard desktop window (never --start-fullscreen Kiosk) so
  // outerHeight/innerHeight/availHeight match real desktop browsers.
  "--no-first-run",
  "--restore-last-session",
  "--no-default-browser-check",
  "--disable-quic",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--enforce-webrtc-ip-permission-check",
  "--disable-session-crashed-bubble",
  "--num-raster-threads=2",
  windowSizeFlag,
  ...(displaySettings.available ? [] : [`--force-device-scale-factor=${displayScale}`]),
  `--lang=${primaryBrowserLanguage}`,
];
for (const f of extraProfileFlags) {
  if (!flags.includes(f)) flags.push(f);
}
const freshProfile = !existsSync(`${profileDir}/Default/Sessions`);
if (freshProfile) flags.push("about:blank");
const chrome = spawn(browserBinary, flags, {
  stdio: ["ignore", "ignore", "inherit", "pipe", "pipe"],
});
let sequence = 0,
  buffer = Buffer.alloc(0),
  activeId = "",
  ready = false;
let shuttingDown = false;
const events = new Set();
let navigation = { id: "", back: false, forward: false }, navigationSequence = 0;
// Context IDs and unique blank-page URLs are registered before target creation.
const auditExclusions = new Set();
const auditCreations = new Set(), deferredTargetInfo = new Map();
const loginBrowser = new LoginBrowser(cdp);
const privateBrowser = new PrivateBrowser(cdp, downloadPath);
const browserExtensions = new BrowserExtensions({ directory: "/home/webuser", cdp, control: splitController, protectedID: extensionId });
const pending = new Map(),
  targets = new Map(),
  sessions = new Map();
const closingTargets = new Map();
const homepageRedirects = new Map();
const isNativeNewTab = url => /^chrome:\/\/(newtab|new-tab-page|new-tab-page-third-party)\/?(?:[?#].*)?$/.test(url);
// Developer tools share the window with the page they inspect, or cover it.
const inspectors = new Set();
const pointerProbe = createPointerProbe();
process.on("exit", () => { pointerProbe.close(); });
// A scrolled distance goes to the one page that fills the window. Two panes,
// developer tools and a hidden window keep the wheel steps of the display.
const browserWheel = new BrowserWheel({
  cdp,
  pointer: pointerProbe,
  target: async () => {
    if (!ready || !targets.has(activeId) || splitView || inspectors.size || !visibility.visible) return null;
    return session(activeId).catch(() => null);
  },
});
const browserInput = new BrowserInput({
  cdp,
  getSession: session,
  getActiveId: () => activeId,
  targets,
});
let browserVNCViewers = false;
function canHideBrowser() {
  // Legacy viewers connect directly to the loopback VNC server. Keep their
  // window visible after the last managed workbench viewer disconnects.
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const entries = readFileSync(file, "utf8").trim().split("\n").slice(1);
    if (entries.some(line => {
      const fields = line.trim().split(/\s+/);
      return fields[3] === "01" && fields[1].endsWith(":3E1C");
    })) { browserVNCViewers = true; return false; }
  }
  browserVNCViewers = false;
  return true;
}
const visibility = new BrowserVisibility(cdp, () => [...targets.keys()], canHideBrowser);
let checkingBrowserViewers = false;
setInterval(() => {
  if (!ready || visibility.visible || checkingBrowserViewers) return;
  const previous = browserVNCViewers;
  try { canHideBrowser(); } catch { return; }
  if (previous === browserVNCViewers) return;
  checkingBrowserViewers = true;
  void visibility.set(false).catch(() => {}).finally(() => { checkingBrowserViewers = false; });
}, 1000).unref();
const browserClipboard = new BrowserClipboard(cdp, ({ id, text, context }) => {
  if (id !== activeId || !targets.has(id)) return;
  const payload = "event: clipboard\ndata: " + JSON.stringify({ id, text, context }) + "\n\n";
  for (const stream of events) stream.write(payload);
}, { source: clipboardSource });
async function clipboardSource() {
  const { browserContextId } = await cdp("Target.createBrowserContext", { disposeOnDetach: true });
  auditExclusions.add(browserContextId);
  try {
    const origin = "http://127.0.0.1:18500";
    await cdp("Browser.grantPermissions", { browserContextId, origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
    const { targetId } = await cdp("Target.createTarget", { browserContextId, url: origin, hidden: true, background: true });
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    for (let attempt = 0; attempt < 40; attempt++) {
      const ready = await cdp("Runtime.evaluate", { expression: "!!navigator.clipboard", returnByValue: true }, sessionId);
      if (ready.result?.value) return sessionId;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Clipboard source page unavailable");
  } catch (error) {
    await cdp("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
    auditExclusions.delete(browserContextId);
    throw error;
  }
}
const downloads = new DownloadManager({
  directory: "/home/webuser",
  changed: () => broadcastState(),
  cancel: id => cdp("Browser.cancelDownload", { guid: id }),
  save: async (id, name) => {
    let output;
    try {
      output = (await runFile("/usr/bin/sudo", ["/usr/local/bin/ws-save-download", id, name], { maxBuffer: 16384 })).stdout;
    } catch (error) {
      output = error.stdout || '{"ok":false,"error":"下载保存未完成，请检查共享目录后重试。"}';
    }
    return JSON.parse(output);
  },
});
const uploadDirectory = snapBrowser ? "/home/webuser/snap/chromium/common/uploads" : `${profileDir}/.ws-uploads`;
rmSync(uploadDirectory, { recursive: true, force: true });
const uploadSessions = new Map();
const feedbackTracker = new BrowserFeedbackTracker();
const uploads = new UploadManager({ directory: uploadDirectory, cdp, changed: () => broadcastState() });
function cdp(method, params = {}, sessionId, timeout = 4500) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Browser command timed out: ${method}`));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    chrome.stdio[3].write(
      JSON.stringify({
        id,
        method,
        params,
        ...(sessionId ? { sessionId } : {}),
      }) + "\0",
    );
  });
}

function updateTargetInfo(t) {
  if (t.url.startsWith("devtools://")) inspectors.add(t.targetId);
  else inspectors.delete(t.targetId);
  if (!isBrowserTab(t)) return;
  const fresh = !targets.has(t.targetId);
  targets.set(t.targetId, privateBrowser.tab(loginBrowser.tab(t, targets.get(t.targetId))));
  if (isNativeNewTab(t.url)) void restoreHomepage(t.targetId).catch(error => console.error("Could not open homepage:", error.message));
  if (fresh) void session(t.targetId).catch(() => {});
  if (t.targetId === activeId) rememberSelection();
  broadcastState();
  if (!activeId) activeId = t.targetId;
  if (ready && fresh && t.openerId)
    void activate(t.targetId, true).catch(() => {});
  else if (ready && fresh && !visibility.visible)
    void visibility.set(false).catch(() => {});
}

function restoreHomepage(id) {
  if (homepageRedirects.has(id)) return homepageRedirects.get(id);
  const pending = mutate(async () => {
    if (!isNativeNewTab(targets.get(id)?.url)) return;
    await cdp("Page.navigate", { url: homeURL }, await session(id));
  }).finally(() => homepageRedirects.delete(id));
  homepageRedirects.set(id, pending);
  return pending;
}

async function auditCDP(method, params, ...args) {
  if (method !== "Target.createTarget" || params.browserContextId)
    return cdp(method, params, ...args);
  // Chromium initially announces a background tab as about:blank, before its
  // diagnostic URL or creation reply. Delay classification until its ID is known.
  let complete;
  const creating = new Promise(resolve => { complete = resolve; });
  auditCreations.add(creating);
  try {
    const result = await cdp(method, params, ...args);
    auditExclusions.add(result.targetId);
    return result;
  } finally {
    auditCreations.delete(creating);
    if (!auditCreations.size) {
      for (const t of deferredTargetInfo.values()) updateTargetInfo(t);
      deferredTargetInfo.clear();
    }
    complete();
  }
}
chrome.stdio[4].on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  let end;
  while ((end = buffer.indexOf(0)) >= 0) {
    const raw = buffer.subarray(0, end);
    buffer = buffer.subarray(end + 1);
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      continue;
    }
    if (event.id) {
      const call = pending.get(event.id);
      if (!call) continue;
      pending.delete(event.id);
      clearTimeout(call.timer);
      event.error
        ? call.reject(new Error(event.error.message))
        : call.resolve(event.result);
      continue;
    }
    const p = event.params || {};
    browserClipboard.event(event);
    if (event.sessionId === splitSession && event.method === "Runtime.bindingCalled" &&
        p.name === "cageFaviconChanged") refreshFavicon(p.payload);
    if (event.sessionId === splitSession && event.method === "Runtime.bindingCalled" &&
        p.name === "cagePaneActivated" && splitView &&
        [splitView.left, splitView.right].includes(p.payload) && p.payload !== activeId) {
      activeId = p.payload;
      rememberSelection();
      broadcastState(true);
    }
    if (event.sessionId === splitSession && event.method === "Runtime.bindingCalled" &&
        p.name === "cagePaneSeparated" && splitView && [splitView.left, splitView.right].includes(p.payload)) {
      splitView = null;
      broadcastState();
    }
    if (splitView && ["Page.frameResized", "Page.frameNavigated", "Page.navigatedWithinDocument"].includes(event.method))
      scheduleSplitMeasure();
    if (
      event.method === "Target.targetCreated" ||
      event.method === "Target.targetInfoChanged"
    ) {
      const t = p.targetInfo;
      if (auditCreations.size) deferredTargetInfo.set(t.targetId, t);
      else updateTargetInfo(t);
    }
    if (event.method === "Target.targetDestroyed") {
      auditExclusions.delete(p.targetId);
      deferredTargetInfo.delete(p.targetId);
      inspectors.delete(p.targetId);
      if (p.targetId === splitTarget) {
        splitTarget = null; splitSession = null;
        if (!shuttingDown) void mutate(async () => {
          await cdp("Extensions.loadUnpacked", { path: splitDirectory });
          await splitController();
        }).catch(() => {});
      }
      closingTargets.get(p.targetId)?.();
      loginBrowser.forgetTarget(p.targetId);
      if (!targets.has(p.targetId)) continue;
      const wasPrivate = targets.get(p.targetId).incognito;
      targets.delete(p.targetId);
      browserClipboard.detachTab(p.targetId);
      favicons.delete(p.targetId);
      documents.delete(p.targetId);
      faviconRequests.delete(p.targetId);
      if (splitView && [splitView.left, splitView.right].includes(p.targetId)) splitView = null;
      uploads.cancelTab(p.targetId);
      feedbackTracker.forgetTab(p.targetId);
      for (const [sid, tab] of uploadSessions) if (tab === p.targetId) { uploadSessions.delete(sid); feedbackTracker.forgetSession(sid); }
      sessions.get(p.targetId)?.then(sid => { browserWheel.forget(sid); browserInput.forget(sid); }, () => {});
      sessions.delete(p.targetId);
      if (wasPrivate) void mutate(() => privateBrowser.prune()).catch(() => {});
      if (activeId === p.targetId) {
        activeId = [...targets.keys()][0] || "";
        if (activeId) void activate(activeId).catch(() => {});
      }
      broadcastState();
    }
    if (event.method === "Browser.downloadWillBegin")
      downloads.begin(p.guid, p.suggestedFilename);
    if (event.method === "Browser.downloadProgress") downloads.progress(p);
    const uploadTab = uploadSessions.get(event.sessionId);
    if (uploadTab && (event.method === "Runtime.consoleAPICalled" || event.method === "Runtime.exceptionThrown" || event.method === "Log.entryAdded")) {
      const tabObj = targets.get(uploadTab);
      if (tabObj && !tabObj.login && !isSettingsTab(tabObj)) {
        feedbackTracker.handleCDPEvent(uploadTab, event.method, p);
      }
    }
    if (uploadTab && event.method === "Page.frameNavigated" && !p.frame?.parentId) {
      void feedbackTracker.syncRuntimeForURL(cdp, event.sessionId, p.frame?.url || "");
      documents.set(uploadTab, p.frame.loaderId);
      favicons.delete(uploadTab);
      faviconRequests.delete(uploadTab);
      broadcastState();
    }
    if (uploadTab && event.method === "Page.loadEventFired") refreshFavicon(uploadTab);
    if (uploadTab === activeId && (
      event.method === "Page.loadEventFired" ||
      event.method === "Page.navigatedWithinDocument" ||
      (event.method === "Page.frameNavigated" && !p.frame?.parentId)
    )) void refreshNavigation();
    if (uploadTab && event.method === "Page.fileChooserOpened")
      void uploads.opened(uploadTab, event.sessionId, p).catch(() => {});
    if (uploadTab && event.method === "Page.frameNavigated" && !p.frame?.parentId)
      uploads.cancelTab(uploadTab);
  }
});
chrome.on("exit", () => {
  ready = false;
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    p.reject(new Error("Browser stopped"));
  }
  pending.clear();
  process.exit(shuttingDown ? 0 : 1);
});
for (const channel of chrome.stdio.slice(3))
  channel.on("error", () => {
    if (!shuttingDown) process.exit(1);
  });
async function session(id) {
  if (!targets.has(id)) throw new Error("Tab no longer exists");
  if (!sessions.has(id))
    sessions.set(
      id,
      cdp("Target.attachToTarget", { targetId: id, flatten: true }).then(async (r) => {
        uploadSessions.set(r.sessionId, id);
        await cdp("Page.enable", {}, r.sessionId);
        await cdp("Log.enable", {}, r.sessionId).catch(() => {});
        await feedbackTracker.syncRuntimeForURL(cdp, r.sessionId, targets.get(id)?.url || "");
        await cdp("Page.setInterceptFileChooserDialog", { enabled: true }, r.sessionId);
        await browserClipboard.attach(r.sessionId, id).then(result => {
          if (result?.skipped.length) console.warn("Browser copy observer skipped a modified or replaced document; reload the page to enable copy buttons.");
        }).catch(() => console.warn("Browser copy observer unavailable for this page."));
        return r.sessionId;
      }).catch(error => { sessions.delete(id); throw error; }),
    );
  return sessions.get(id);
}
function scheduleSplitMeasure() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(async () => {
    const pair = splitView;
    if (!pair) return;
    try {
      const pages = await Promise.all([pair.left, pair.right].map(async id => {
        const sid = await session(id);
        const [metrics, history] = await Promise.all([
          cdp("Page.getLayoutMetrics", {}, sid), cdp("Page.getNavigationHistory", {}, sid),
        ]);
        return { width: metrics.cssLayoutViewport.clientWidth, back: history.currentIndex > 0,
          forward: history.currentIndex < history.entries.length - 1 };
      }));
      if (pair !== splitView) return;
      const fraction = pages[0].width / (pages[0].width + pages[1].width);
      if (fraction > 0 && fraction < 1) pair.fraction = fraction;
      pair.history = Object.fromEntries([pair.left, pair.right].map((id, index) =>
        [id, { back: pages[index].back, forward: pages[index].forward }]));
      broadcastState();
    } catch { /* A closing tab may already have lost its renderer. */ }
  }, 80);
}

async function splitController(repair = false) {
  if (repair) {
    const previous = splitTarget;
    splitTarget = null; splitSession = null;
    if (previous) await cdp("Target.closeTarget", { targetId: previous }).catch(() => {});
  }
  if (splitSession) return splitSession;
  if (splitOpening) return splitOpening;
  splitOpening = (async () => {
    const { extensions } = await cdp("Extensions.getExtensions").catch(() => ({ extensions: [] }));
    if (repair || extensions.some(item => item.id === extensionId && !item.enabled)) {
      const { targetId } = await cdp("Target.createTarget", { url: extensionRepairURL, hidden: true, background: true });
      try {
        const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
        await cdp("Runtime.evaluate", { expression: `new Promise(resolve => document.readyState === 'complete' ? resolve() : addEventListener('load', resolve, {once:true}))`, awaitPromise: true }, sessionId);
        const result = await cdp("Runtime.evaluate", { expression: `chrome.management.setEnabled(${JSON.stringify(extensionId)}, true).then(() => true)`, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
        if (result.exceptionDetails || result.result?.value !== true) throw new Error("浏览器组件未能恢复，请重启环境");
      } finally { await cdp("Target.closeTarget", { targetId }).catch(() => {}); }
    }
    return openSplitController();
  })().finally(() => { splitOpening = null; });
  return splitOpening;
}

async function openSplitController() {
  const { targetId } = await cdp("Target.createTarget", { url: splitURL, hidden: true, background: true });
  splitTarget = targetId;
  try {
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    await cdp("Runtime.enable", {}, sessionId);
    await cdp("Runtime.addBinding", { name: "cagePaneActivated" }, sessionId);
    await cdp("Runtime.addBinding", { name: "cagePaneSeparated" }, sessionId);
    await cdp("Runtime.addBinding", { name: "cageFaviconChanged" }, sessionId);
    const loaded = await cdp("Runtime.evaluate", { awaitPromise: true, returnByValue: true,
      expression: `new Promise(resolve => {
        const ready = () => resolve(typeof setCageSplit === "function");
        document.readyState !== "complete" ? addEventListener("DOMContentLoaded", ready, { once: true }) : ready();
      })` }, sessionId);
    if (!loaded.result.value) throw new Error("Split controller unavailable");
    splitSession = sessionId;
    for (const id of targets.keys()) refreshFavicon(id);
    return sessionId;
  } catch (error) {
    if (splitTarget === targetId) splitTarget = null;
    await cdp("Target.closeTarget", { targetId }).catch(() => {});
    throw error;
  }
}

function refreshFavicon(id) {
  if (!targets.has(id) || !splitSession) return;
  const request = {};
  faviconRequests.set(id, request);
  void cdp("Runtime.evaluate", {
    expression: `readCageFavicon(${JSON.stringify(id)})`, awaitPromise: true, returnByValue: true,
  }, splitSession).then(({ result }) => {
    if (faviconRequests.get(id) !== request) return;
    const icon = result.value;
    if (!icon || icon.url !== targets.get(id)?.url || typeof icon.favicon !== "string" ||
        icon.favicon.length > 8192 || (icon.favicon && !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(icon.favicon))) return;
    if ((favicons.get(id) || "") === icon.favicon) return;
    favicons.set(id, icon.favicon);
    broadcastState();
  }).catch(() => {}).finally(() => {
    if (faviconRequests.get(id) === request) faviconRequests.delete(id);
  });
}

async function setSplit({ left, right, id }) {
  if (left && (!targets.has(left) || !targets.has(right) || left === right ||
      ![left, right].includes(id))) throw new Error("Invalid split tabs");
  if (left && targets.get(left).browserContextId !== targets.get(right).browserContextId)
    throw new Error("不同浏览会话不能分屏");
  if (left && (targets.get(left).incognito || targets.get(right).incognito))
    throw new Error("无痕标签暂不支持双网页分屏");
  if (left && [left, right].some(id => isSettingsTab(targets.get(id))))
    throw new Error("设置页请在单个浏览器窗格内使用");
  const sid = await splitController();
  const result = await cdp("Runtime.evaluate", { awaitPromise: true, returnByValue: true,
    expression: `setCageSplit(${JSON.stringify(left || "")}, ${JSON.stringify(right || "")})`,
  }, sid);
  splitView = null;
  if (result.exceptionDetails) {
    broadcastState();
    throw new Error("Cannot split these Chromium tabs");
  }
  if (left) {
    splitView = { left, right, fraction: 0.5 };
    scheduleSplitMeasure();
  }
  if (id && targets.has(id)) await activate(id);
  else broadcastState();
  return { split: splitView };
}

async function activate(id, focus = false) {
  if (!targets.has(id)) throw new Error("Tab no longer exists");
  // Restored background tabs may have no live renderer until activated.
  // Page.enable must not block the command that wakes that renderer.
  await visibility.activate(id);
  await session(id);
  activeId = id;
  void refreshNavigation();
  rememberSelection();
  broadcastState(focus);
}
function checkedURL(value) {
  if (value === "about:blank") return value;
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value);
    if (url.username || url.password) throw new Error("Only HTTP(S) URLs without credentials are accepted");
    return url.href;
  }
  if (value === "chrome://extensions/" || value === "chrome://settings/content" || value === "chrome://settings/clearBrowserData") return value;
  if (/^chrome:\/\/extensions\/\?id=[a-p]{32}$/.test(value)) return value;
  if (value === settingsURL || value.startsWith(settingsURL + "#")) return value;
  throw new Error("Only HTTP(S) URLs and supported browser pages are accepted");
}
async function newTab(url = homeURL, incognito = false) {
  const address = checkedURL(url);
  if (incognito) {
    const result = await privateBrowser.open("about:blank", async tab => {
      targets.set(tab.targetId, tab);
      await activate(tab.targetId, true);
    });
    await cdp("Page.navigate", { url: address }, await session(result.id));
    return result;
  }
  const { targetId } = await cdp("Target.createTarget", {
    url: "about:blank",
    background: false,
  });
  // The response and discovery event may arrive in either order.
  if (!targets.has(targetId))
    targets.set(targetId, { targetId, type: "page", url: "about:blank", title: "" });
  await activate(targetId, true);
  await cdp("Page.navigate", { url: address }, await session(targetId));
  return { id: targetId };
}
async function browserSettings(section = "general") {
  if (!["general", "appearance", "privacy", "extensions", "about"].includes(section)) throw new Error("设置分类无效");
  const url = settingsURL + "#" + section;
  const existing = [...targets.values()].find(isSettingsTab);
  if (existing) {
    await cdp("Page.navigate", { url }, await session(existing.targetId));
    existing.url = url;
    await activate(existing.targetId, true);
    return { id: existing.targetId, kind: "browser-settings", title: "设置", url: publicURL(existing) };
  }
  const result = await newTab(url);
  const created = targets.get(result.id);
  if (created) created.url = url;
  return { ...result, kind: "browser-settings", title: "设置", url: "cage://settings#" + section };
}
async function tabState() {
  await Promise.allSettled([...auditCreations]);
  const { targetInfos } = await cdp("Target.getTargets");
  for (const tab of targetInfos)
    if (isBrowserTab(tab))
      targets.set(tab.targetId, privateBrowser.tab(loginBrowser.tab(tab, targets.get(tab.targetId))));
  await refreshNavigation();
  return publicState();
}
async function refreshNavigation() {
  const id = activeId, sequence = ++navigationSequence;
  if (!targets.has(id)) return;
  try {
    const history = await cdp("Page.getNavigationHistory", {}, await session(id));
    // A slow response for an earlier navigation must not replace newer state.
    if (id !== activeId || sequence !== navigationSequence || !targets.has(id)) return;
    navigation = {
      id,
      back: history.currentIndex > 0,
      forward: history.currentIndex < history.entries.length - 1,
    };
    broadcastState();
  } catch {
    // Keep the last confirmed state while the browser is temporarily unavailable.
  }
}
function displayTitle(tab) {
  if (isSettingsTab(tab)) return "设置";
  if (tab.login) return "账号授权";
  if (tab.url === "about:blank") return "新标签页";
  const title = tab.title;
  if (
    !title ||
    title === tab.url ||
    title === tab.url.replace(/^https?:\/\//, "")
  ) {
    try {
      return new URL(tab.url).hostname;
    } catch {
      return "新标签页";
    }
  }
  return title.slice(0, 160);
}
function publicState() {
  return {
    active: activeId,
    split: splitView,
    back: navigation.id === activeId && targets.has(activeId) && navigation.back,
    forward: navigation.id === activeId && targets.has(activeId) && navigation.forward,
    downloads: downloads.snapshot(),
    uploads: uploads.snapshot(),
    tabs: [...targets.values()].map((t) => ({
      id: t.targetId,
      incognito: Boolean(t.incognito),
      login: Boolean(t.login),
      title: displayTitle(t),
      url: publicURL(t),
      document: documents.get(t.targetId) || "",
      favicon: favicons.get(t.targetId) || "",
      kind: isSettingsTab(t) ? "browser-settings" : "web",
    })),
  };
}
function broadcastState(focus = false, desktopFocus = false) {
  const payload =
    "data: " + JSON.stringify({ ...publicState(), focus, desktopFocus }) + "\n\n";
  for (const stream of events) stream.write(payload);
}
setInterval(() => {
  for (const stream of events) stream.write(": heartbeat\n\n");
}, 10000).unref();
let displaySize = "";
let displayOutput = "";
function findConnectedOutput(stdout) {
  const match = stdout.match(/^([^\s]+)\s+connected\b/m);
  return match ? match[1] : "VNC-0";
}
async function resizeDisplay(width, height, density) {
  if (lockStandardRes) {
    return { ok: true, locked: true };
  }
  // A viewer that names no density sized its display for the configured one.
  const scale = density === undefined || !displaySettings.available ? displayScale : displayDensity(density);
  if (
    scale === null ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 160 * scale ||
    height < 240 * scale ||
    width > 8192 ||
    height > 8192
  )
    throw new Error("Invalid display size");
  const result = { ok: true, ...(displaySettings.available ? { scale: displaySettings.set(scale) } : {}) };
  const name = `mode-${width}x${height}`;
  if (displaySize === name && displayOutput) {
    // A viewer attaching at an unchanged size still restores the full rate.
    await runFile("/usr/bin/xrandr", ["--output", displayOutput, "--mode", name]).catch(() => {});
    return result;
  }
  const { stdout } = await runFile("/usr/bin/xrandr", ["--query"]);
  displayOutput = findConnectedOutput(stdout);
  const modePattern = new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}(?:\\s|$)`, "m");
  if (!modePattern.test(stdout)) {
    const rate = (((width + 32) * (height + 8) * 60) / 1000000).toFixed(3);
    await runFile("/usr/bin/xrandr", [
      "--newmode",
      name,
      rate,
      String(width),
      String(width + 8),
      String(width + 16),
      String(width + 32),
      String(height),
      String(height + 1),
      String(height + 2),
      String(height + 8),
      "+HSync",
      "-VSync",
    ]);
    await runFile("/usr/bin/xrandr", ["--addmode", displayOutput, name]);
  }
  await runFile("/usr/bin/xrandr", ["--output", displayOutput, "--mode", name]);
  displaySize = name;
  for (const old of stdout.matchAll(/^\s+((?:mode|ws)-\d+x\d+)/gm))
    if (old[1] !== name) {
      await runFile("/usr/bin/xrandr", ["--delmode", displayOutput, old[1]]).catch(
        () => {},
      );
      await runFile("/usr/bin/xrandr", ["--rmmode", old[1]]).catch(() => {});
    }
  return result;
}
let mutations = Promise.resolve();
function mutate(fn) {
  const result = mutations.then(fn);
  mutations = result.catch(() => {});
  return result;
}

function pasteImage(png) {
  if (typeof png !== "string" || png.length > 27962028) throw new Error("Image too large");
  const data = Buffer.from(png, "base64");
  if (!data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error("Invalid PNG");
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/local/bin/ws-image-input", ["paste"], {
      stdio: ["pipe", "ignore", "ignore"], timeout: 15000,
    });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error("Image paste failed")));
    child.stdin.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json");
  const auth = Buffer.from(req.headers.authorization || ""),
    expected = Buffer.from("Bearer " + config.token);
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
    res.writeHead(401);
    res.end("{}");
    return;
  }
  if (req.headers.origin) {
    res.writeHead(403);
    res.end("{}");
    return;
  }
  try {
    if (!ready) throw new Error("Browser is starting");
    const route = new URL(req.url, "http://localhost");
    if (req.method === "POST" && route.pathname === "/extensions-upload") {
      if (Number(req.headers["content-length"]) > extensionUploadLimit) throw new Error("扩展 ZIP 不能超过 32 MB");
      res.end(JSON.stringify(await mutate(() => browserExtensions.upload(req))));
      return;
    }
    if (req.method === "POST" && route.pathname === "/upload-file") {
      if (Number(req.headers["content-length"]) > uploadLimit) throw new Error("每个文件不能超过 2 GB");
      res.end(JSON.stringify(await uploads.receive(route.searchParams.get("id"), route.searchParams.get("name"), req)));
      return;
    }
    if (req.method === "GET" && route.pathname === "/download-file") {
      const source = downloads.sourceFile(route.searchParams.get("id"));
      const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await file.stat();
      if (!stat.isFile()) { await file.close(); throw new Error("下载文件不可用"); }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", stat.size);
      const stream = file.createReadStream();
      res.on("close", () => stream.destroy());
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return;
    }
    if (req.method === "GET" && req.url === "/health") {
      res.end('{"ready":true}');
      return;
    }
    if (req.method === "GET" && req.url === "/events") {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();
      events.add(res);
      res.write("data: " + JSON.stringify(publicState()) + "\n\n");
      res.on("close", () => events.delete(res));
      return;
    }
    if (req.method === "GET" && req.url === "/tabs") {
      res.end(JSON.stringify(await tabState()));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(404);
      res.end("{}");
      return;
    }
    const maxBodyBytes = req.url === "/paste-image" ? 28 * 1024 * 1024 : req.url === "/paste-text" ? 12 * 1024 * 1024 + 4096 : 65536;
    const chunks = [];
    let bodyBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bodyBytes += buf.length;
      if (bodyBytes > maxBodyBytes) throw new Error("Request too large");
      chunks.push(buf);
    }
    const text = chunks.length ? Buffer.concat(chunks, bodyBytes).toString("utf8") : "";
    const input = JSON.parse(text || "{}");
    // Ahead of the queue below: a scroll does not wait for a tab operation.
    if (req.url === "/wheel") { res.end(JSON.stringify(await browserWheel.deliver(input))); return; }
    if (req.url === "/desktop-focus") {
      broadcastState(false, true);
      res.end('{"ok":true}');
      return;
    }
    if (req.url === "/upload-start" || req.url === "/upload-finish") {
      const result = await mutate(async () => {
        const tabId = req.url === "/upload-start" ? input.id : uploads.request(input.id).tabId;
        if (!targets.has(tabId) || activeId !== tabId) throw new Error("文件接收网页已切换，请返回原网页重试");
        return req.url === "/upload-start"
          ? uploads.start(tabId, await session(tabId), input)
          : uploads.finish(input.id);
      });
      res.end(JSON.stringify(result)); return;
    }
    if (req.url === "/upload-cancel") { uploads.cancel(input.id); res.end('{"ok":true}'); return; }
    if (req.url === "/download-retry") {
      res.end(JSON.stringify(downloads.retry(input.id)));
      return;
    }
    if (req.url === "/audit") {
      if (typeof input.timezone !== "string" || input.timezone.length > 128) throw new Error("诊断时区无效");
      const auditResult = await auditBrowser(auditCDP, auditExclusions, input.network === true, input.timezone, input.device === true);
      res.end(JSON.stringify({
        webrtc_policy: flags.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp") ? "disable_non_proxied_udp" : "default",
        quic_disabled: flags.includes("--disable-quic"),
        ...auditResult,
      }));
      return;
    }
    const result = await mutate(async () => {
      if (req.url === "/login-open") {
        const persistent = shouldUsePersistentLoginProfile(input, activeProfileAccount);
        return loginBrowser.open(input.login, input.url, async tab => {
          if (!targets.has(tab.targetId)) targets.set(tab.targetId, loginBrowser.tab(tab));
          await activate(tab.targetId, true);
          return session(tab.targetId);
        }, { persistent });
      }
      if (req.url === "/login-finish") {
        await loginBrowser.finish(input.login);
        return { ok: true };
      }
      if (req.url === "/capture-feedback") {
        const requestedId = (typeof input.tab_id === "string" && input.tab_id.trim()) || (typeof input.id === "string" && input.id.trim()) || activeId;
        const tab = targets.get(requestedId);
        if (!tab || isSettingsTab(tab)) {
          throw new Error(tab ? "设置页不支持截图反馈，请切换到网页标签" : "Tab no longer exists");
        }
        return feedbackTracker.capture({ cdp, getSession: session, tab, displayTitle });
      }
      if (req.url === "/homepage") {
        const url = checkedURL(input.url);
        if (url === "about:blank") throw new Error("Homepage must be an HTTP(S) URL");
        writeFileSync(homepageFile, JSON.stringify({ url }), { mode: 0o600 });
        homeURL = url;
        for (const tab of targets.values()) {
          if (tab.url === "about:blank" || isNativeNewTab(tab.url)) {
            const sid = await session(tab.targetId);
            await cdp("Page.navigate", { url: homeURL }, sid);
          }
        }
        return { ok: true };
      }
      if (req.url === "/split") return setSplit(input);
      if (req.url === "/settings") return browserSettings(input.mode || "general");
      if (req.url === "/info") {
        const { product, protocolVersion } = await cdp("Browser.getVersion");
        return { product, protocolVersion };
      }
      if (req.url === "/extensions") {
        const result = await browserExtensions.request(input);
        if (input.mode === "options" && result.url) {
          if (!result.url.startsWith(`chrome-extension://${input.id}/`)) throw new Error("扩展设置地址无效");
          const { targetId } = await cdp("Target.createTarget", { url: result.url });
          if (!targets.has(targetId)) targets.set(targetId, { targetId, type: "page", url: result.url });
          await activate(targetId, true);
          return { id: targetId, url: result.url, kind: "web", title: "扩展选项" };
        }
        return result;
      }
      if (req.url === "/internal-page") {
        const destinations = { extensions: "chrome://extensions/", permissions: "chrome://settings/content", clear: "chrome://settings/clearBrowserData" };
        let url = destinations[input.mode];
        if (input.mode === "extensions" && input.id) {
          if (!/^[a-p]{32}$/.test(input.id)) throw new Error("扩展标识无效");
          url += "?id=" + input.id;
        }
        if (!url) throw new Error("内部页面无效");
        return { ...await newTab(url), url, kind: "web", title: "浏览器设置" };
      }
      if (req.url === "/visibility") {
        await visibility.set(input.visible);
        return { ok: true };
      }
      if (req.url === "/resize")
        return resizeDisplay(input.width, input.height, input.scale);
      if (req.url === "/new") return newTab(input.url || undefined, input.incognito === true);
      if (req.url === "/ime") {
        if (!["browser", "desktop"].includes(input.target)) throw new Error("Input target is invalid");
        if (input.target === "desktop") {
          if (input.mode === "status" || input.mode === "cancel") return { available: false };
          throw new Error("Desktop IME target unavailable");
        }
        if (input.mode !== "cancel" &&
            (input.id !== activeId || !targets.has(input.id))) throw new Error("Input target changed");
        return browserInput.ime(input);
      }
      if (req.url === "/cookies" && (input.id === "__session__:normal" || input.id === "__session__:private")) {
        const wantPrivate = input.id === "__session__:private";
        const candidate = [...targets.values()].find(t => !t.login && Boolean(t.incognito) === wantPrivate);
        if (!candidate) {
          return { total: 0, page: 0, hostname: "", incognito: wantPrivate, cookies: [] };
        }
        return browserCookies(cdp, session, { ...candidate, url: publicURL(candidate) }, { ...input, scope: "all", url: undefined });
      }
      const id = input.id || activeId;
      if (!targets.has(id)) throw new Error("Tab no longer exists");
      switch (req.url) {
        case "/cookies": return browserCookies(cdp, session, { ...targets.get(id), url: publicURL(targets.get(id)) }, input);
        case "/copy-context": {
          if (!/^[a-f0-9]{32}$/.test(input.context || "") || id !== activeId)
            throw new Error("Copy target changed");
          const ids = splitView ? [splitView.left, splitView.right] : [id];
          for (const tab of ids) {
            await session(tab);
            await browserClipboard.setContext(tab, input.context);
          }
          break;
        }
        case "/paste-image":
          if (input.id !== activeId) throw new Error("Image target changed");
          await pasteImage(input.png);
          break;
        case "/paste-text": {
          if (input.id !== activeId || typeof input.text !== "string" || Buffer.byteLength(input.text) > 2 * 1024 * 1024)
            throw new Error("Input target or text is invalid");
          const field = await browserInput.caretStatus(id);
          if (!field.available || field.context !== input.context || input.id !== activeId) throw new Error("Input target changed");
          await browserInput.insertText(id, input.text);
          break;
        }
        case "/insert-text":
          if (input.id !== activeId || typeof input.text !== "string" ||
              !input.text || Buffer.byteLength(input.text, "utf8") > 8192)
            throw new Error("Input target or text is invalid");
          await browserInput.insertText(id, input.text);
          break;
        case "/key":
          if (input.id !== activeId) throw new Error("Input target changed");
          await browserInput.dispatchKey(id, input);
          break;
        case "/activate":
          await activate(id);
          break;
        case "/close": {
          const wasPrivate = targets.get(id).incognito;
          let timer;
          const closed = new Promise((resolve, reject) => {
            closingTargets.set(id, resolve);
            timer = setTimeout(() => reject(new Error("标签尚未关闭，请重试")), 4500);
          });
          // Keep consecutive close/new commands ordered after target destruction.
          closed.catch(() => {});
          try {
            await cdp("Target.closeTarget", { targetId: id });
            await closed;
            if (wasPrivate) await privateBrowser.prune();
          } finally { clearTimeout(timer); closingTargets.delete(id); }
          break;
        }
        case "/navigate":
          await cdp(
            "Page.navigate",
            { url: checkedURL(input.url) },
            await session(id),
          );
          break;
        case "/reload":
          await cdp("Page.reload", {}, await session(id));
          break;
        case "/stop":
          await cdp("Page.stopLoading", {}, await session(id));
          break;
        case "/back":
        case "/forward": {
          const sid = await session(id),
            h = await cdp("Page.getNavigationHistory", {}, sid),
            entry = h.entries[h.currentIndex + (req.url === "/back" ? -1 : 1)];
          if (entry)
            await cdp(
              "Page.navigateToHistoryEntry",
              { entryId: entry.id },
              sid,
            );
          break;
        }
        default:
          throw new Error("Unknown browser action");
      }
      return { ok: true };
    });
    res.end(JSON.stringify(result));
  } catch (error) {
    res.writeHead(400);
    res.end(JSON.stringify({ error: error.message }));
  }
});
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.listen(18500, "127.0.0.1");
(async () => {
  // A cold guest can spend several seconds initializing the sandbox and fonts.
  // Keep ordinary commands bounded separately from this initial handshake.
  await cdp("Browser.getVersion", {}, undefined, 30000);
  await cdp("Target.setDiscoverTargets", { discover: true });
  const { targetInfos } = await cdp("Target.getTargets");
  for (const t of targetInfos) {
    if (t.url.startsWith("devtools://")) inspectors.add(t.targetId);
    if (isBrowserTab(t)) targets.set(t.targetId, t);
  }
  await cdp("Browser.setDownloadBehavior", {
    behavior: "allowAndName",
    downloadPath,
    eventsEnabled: true,
  });
  if (!targets.size) await newTab();
  else
    await activate(
      [...targets.values()].find((t) => t.url === restoreURL)?.targetId ||
        [...targets.keys()][0],
    );
  await setSplit({}).catch(() => {});
  await browserExtensions.restore();
  for (const tab of targets.values()) if (isNativeNewTab(tab.url)) await restoreHomepage(tab.targetId);
  if (freshProfile && activeId && targets.get(activeId)?.url === "about:blank")
    await cdp("Page.navigate", { url: homeURL }, await session(activeId));
  ready = true;
})().catch(error => {
  if (shuttingDown) {
    process.exit(0);
  }
  console.error("Browser startup failed:", error.message);
  process.exit(1);
});
function handleShutdownSignal() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const res of events) {
    try {
      res.end();
    } catch {}
  }
  events.clear();
  server.close();
  if (typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
  cdp("Browser.close").catch(() => {});
  setTimeout(() => process.exit(0), 2000);
}
process.on("SIGTERM", handleShutdownSignal);
process.on("SIGINT", handleShutdownSignal);
}
