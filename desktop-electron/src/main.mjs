import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
  systemPreferences,
} from "electron";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, join } from "node:path";
import { HostBrowserManager } from "./browser-manager.mjs";
import { HostControlServer } from "./control-server.mjs";
import { finalizeQuarantinedFile } from "./downloads.mjs";
import { setupApplicationMenus } from "./menu.mjs";
import {
  applyWindowAppearance,
  NativeBridgeController,
  recordNativeDiagnostic,
  resolveCageBinary,
  resolveInitialWindowAppearance,
} from "./native-bridge.mjs";
import {
  buildCleanChromeUserAgent,
  CHROMIUM_ANTI_LEAK_SWITCHES,
  DEAD_PROXY_RULES,
  DEFAULT_PAGE_ZOOM,
  evaluateWorkbenchRequest,
  isControlledMainFrameURL,
  isControlledSubframeURL,
  isControlledWorkbenchPermissionOrigin,
  isRoutableExternalURL,
  isSensitiveAuthURL,
  isSplashPageURL,
  isTrustedMainWindowSender,
  nextPageZoom,
  normalizedWindowTitle,
  readBootLocaleAndTimezone,
  resolveDesktopEnvironment,
  sanitizeDownloadName,
  WORKBENCH_ALLOWED_PERMISSIONS,
} from "./policy.mjs";
import {
  AppUpdateController,
  buildReleaseTagUrl,
  buildUpdateNotification,
  RELEASES_BASE_URL,
} from "./updater.mjs";

// ---- 1. Pin environment & apply mandatory Chromium anti-leak switches BEFORE whenReady() ----
const desktopEnv = resolveDesktopEnvironment();
if (desktopEnv.normalizeHome && desktopEnv.homeDir) {
  process.env.HOME = desktopEnv.homeDir;
}
const configPath = desktopEnv.configPath;
process.env.LADYBOX_CONFIG = configPath;
process.env.AGENT_VM_NOTIFY = "0";

// Lock process-level TZ / locale and Chromium --lang / --accept-lang switches
// BEFORE app.whenReady() so Renderer/Worker processes inherit non-host defaults
// even when CDP emulation is detached (zero-CDP leak baseline).
const bootLocale = readBootLocaleAndTimezone(configPath);
process.env.TZ = bootLocale.timezone;
process.env.LANG = bootLocale.locale;
process.env.LC_ALL = bootLocale.locale;
process.env.LANGUAGE = bootLocale.language;
app.commandLine.appendSwitch("lang", bootLocale.language);
app.commandLine.appendSwitch("accept-lang", bootLocale.acceptLanguages);

for (const [flag, value] of CHROMIUM_ANTI_LEAK_SWITCHES) {
  if (value !== undefined) {
    app.commandLine.appendSwitch(flag, value);
  } else {
    app.commandLine.appendSwitch(flag);
  }
}

app.setName("LadyBox");
// Strip LadyBox/Electron markers from Electron's process-wide fallback User-Agent
// so internal/worker/pre-session requests never leak embedded runtime tokens.
app.userAgentFallback = buildCleanChromeUserAgent(app.userAgentFallback, process.versions.chrome);

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
  process.exit(0);
}

// ---- 2. Global Desktop Shell State ----
const stateDir = desktopEnv.stateDir;
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const boundsFile = join(stateDir, "window-bounds.json");

let mainWindow = null;
let browserManager = null;
let controlServer = null;
let nativeBridge = null;
let appUpdater = null;

let expectedPort = 0;
let expectedIdePort = 0;
let controllerNeedsUpdate = false;
let isBootstrapping = false;
let bootstrapGeneration = 0;
let workbenchReadyReceived = false;
let webContentCrashCount = 0;
let lastWebContentCrashAt = 0;
let pendingOpenProjectPath = null;
let wakeTimer = null;
let suspendedAt = 0;
let screenLockedAt = 0;
const UNLOCK_RECHECK_THRESHOLD_MS = 5 * 60 * 1000;
const WAKE_ONLINE_BACKOFF_MS = [600, 1000, 1500, 2000, 2500];

// Quit protection state
let allowQuit = false;
let nativeQuitConfirmed = false;
let quitConfirmationInProgress = false;
let quitDispatchTimer = null;
let quitDispatchActive = false;
const activeWorkbenchDownloads = new Set();

const SYSTEM_WAKE_SCRIPT = `(async () => {
  const suspendedMs = typeof window.__cageLastSuspendedMs === 'number' && window.__cageLastSuspendedMs >= 0
    ? window.__cageLastSuspendedMs
    : 0;
  const wakeEvt = typeof CustomEvent === 'function'
    ? new CustomEvent('cage-system-wake', { detail: { suspendedMs } })
    : new Event('cage-system-wake');
  window.dispatchEvent(wakeEvt);
  try {
    const ctxRes = await fetch('/api/client/context', { credentials: 'same-origin' });
    if (!ctxRes.ok) return;
    const ctx = await ctxRes.json();
    const connId = ctx?.connection_id || '';
    if (!connId) return;
    const headers = { 'X-Cage-Connection': connId };
    const statusRes = await fetch('/api/status', { credentials: 'same-origin', headers });
    if (!statusRes.ok) return;
    const status = await statusRes.json();
    if (!status?.vm_running || status?.job?.running) return;
    const safety = status?.safety || {};
    const gate = safety?.gate || null;
    const gateMode = typeof gate?.mode === 'string' ? gate.mode.toLowerCase() : '';
    const hasSafetyError = Boolean(safety?.error || status?.network_error || gate?.fault);
    let paused = false;
    if (typeof safety?.network_paused === 'boolean') {
      paused = safety.network_paused;
    } else if (typeof status?.network_paused === 'boolean') {
      paused = status.network_paused;
    } else if (typeof safety?.paused === 'boolean') {
      paused = safety.paused;
    } else if (typeof gate?.paused === 'boolean') {
      paused = gate.paused;
    } else if (gateMode === 'paused' || gate?.reason_code === 'manual_pause') {
      paused = true;
    } else if (gateMode === 'closed' && !hasSafetyError) {
      const gateReason = typeof gate?.reason === 'string' ? gate.reason : '';
      paused = /(?:手动暂停|manual(?:ly)?\\s*paused?)/i.test(gateReason);
    }
    if (paused) return;
    let proxyConfigured;
    if (typeof safety?.proxy_configured === 'boolean') {
      proxyConfigured = safety.proxy_configured;
    } else {
      const proxyRes = await fetch('/api/proxy', { credentials: 'same-origin', headers });
      if (!proxyRes.ok) return;
      const proxy = await proxyRes.json();
      proxyConfigured = Boolean(proxy?.active);
    }
    if (!proxyConfigured) return;
    if (gateMode === 'checking') return;
    // Always re-verify exit IP, clock skew, and proxy continuity on macOS wake
    // even if the pre-sleep gate.until lease has not yet expired.
    await fetch('/api/safety/check', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}'
    });
  } catch {}
})();`;

function loadSavedBounds() {
  try {
    if (existsSync(boundsFile)) {
      const parsed = JSON.parse(readFileSync(boundsFile, "utf8"));
      if (
        Number.isFinite(parsed?.width) &&
        Number.isFinite(parsed?.height) &&
        parsed.width >= 900 &&
        parsed.height >= 560
      ) {
        return parsed;
      }
    }
  } catch {}
  return null;
}

function saveBounds(win) {
  if (!win || win.isDestroyed() || win.isFullScreen() || win.isMinimized()) return;
  try {
    writeFileSync(boundsFile, JSON.stringify(win.getBounds()), { mode: 0o600 });
  } catch {}
}

function clampBoundsToDisplays(rect) {
  const displays = screen.getAllDisplays();
  if (!displays.length) return rect;
  const visible = displays.some((d) => {
    const wa = d.workArea;
    const overlapW = Math.min(rect.x + rect.width, wa.x + wa.width) - Math.max(rect.x, wa.x);
    const overlapH = Math.min(rect.y + rect.height, wa.y + wa.height) - Math.max(rect.y, wa.y);
    return overlapW >= 160 && overlapH >= 100;
  });
  if (visible) return rect;
  const primary = screen.getPrimaryDisplay().workArea;
  const width = Math.min(Math.max(rect.width, 900), primary.width);
  const height = Math.min(Math.max(rect.height, 560), primary.height);
  return {
    x: primary.x + Math.round((primary.width - width) / 2),
    y: primary.y + Math.round((primary.height - height) / 2),
    width,
    height,
  };
}

function escapeScriptJSON(obj) {
  return JSON.stringify(obj).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function evalInWorkbench(script) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve(undefined);
  if (!isControlledMainFrameURL(mainWindow.webContents.getURL(), expectedPort)) {
    return Promise.resolve(undefined);
  }
  return mainWindow.webContents.executeJavaScript(script).catch(() => undefined);
}

function publishWindowVisibility(forceHidden = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const visible = !forceHidden && mainWindow.isVisible() && !mainWindow.isMinimized();
  browserManager?.setWindowVisible(visible);
  void evalInWorkbench(
    `window.cageWindowVisible = ${visible ? "true" : "false"}; window.dispatchEvent(new Event('cage-window-visibility'));`,
  );
}

function syncTitlebarState(fullScreen) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const isFull = typeof fullScreen === "boolean" ? fullScreen : mainWindow.isFullScreen();
  const script = isFull
    ? "window.cageFullScreen = true; if (document.documentElement) delete document.documentElement.dataset.macosTitlebar;"
    : "window.cageFullScreen = false; if (document.documentElement) document.documentElement.dataset.macosTitlebar = 'inline';";
  void evalInWorkbench(script);
}

function syncWindowTitle(webTitle) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const resolved = normalizedWindowTitle(webTitle ?? mainWindow.webContents.getTitle(), controllerNeedsUpdate);
  if (resolved && mainWindow.getTitle() !== resolved) {
    mainWindow.setTitle(resolved);
  }
}

function dispatchExternalURL(rawUrl) {
  const json = escapeScriptJSON({ url: rawUrl });
  void evalInWorkbench(`window.dispatchEvent(new CustomEvent("cage-open-external-url", { detail: ${json} }));`);
}

function dispatchOpenProjectPath(folderPath) {
  const json = escapeScriptJSON({ path: folderPath });
  void evalInWorkbench(`(() => {
    const detail = ${json};
    window.__cagePendingOpenProjectPath = detail.path;
    window.dispatchEvent(new CustomEvent('cage-open-project-path', { detail }));
    if (typeof window.__cagePendingOpenProjectPath === 'string' && window.__cagePendingOpenProjectPath.length > 0) {
      window.cageNativeAction?.('openProject');
    }
  })();`);
}

function dispatchNativeDownloadEvent({ status, filename, suggestedFilename, error }) {
  const payload = { status, filename, suggestedFilename: suggestedFilename || filename };
  if (error) payload.error = error;
  const json = escapeScriptJSON(payload);
  void evalInWorkbench(`window.dispatchEvent(new CustomEvent('cage-native-download', { detail: ${json} }));`);
}

function triggerWorkbenchAction(name) {
  void evalInWorkbench(`window.cageNativeAction?.(${JSON.stringify(name)})`);
}

function triggerWorkbenchEdit(command, fallbackMethod) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  void evalInWorkbench(`window.cageEditAction?.(${JSON.stringify(command)}) ?? false`).then((handled) => {
    if (handled === true || !mainWindow || mainWindow.isDestroyed()) return;
    if (typeof mainWindow.webContents[fallbackMethod] === "function") {
      mainWindow.webContents[fallbackMethod]();
    }
  });
}

async function routeZoomAction(command, deltaSteps) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // If an embedded isolated browser view holds focus, zoom that browser tab directly!
  if (browserManager?.hasFocusedEmbeddedView?.()) {
    const current = await browserManager.getZoom();
    const next = deltaSteps === 0 ? DEFAULT_PAGE_ZOOM : nextPageZoom(current, deltaSteps);
    await browserManager.setZoom(next);
    return;
  }
  const route = await evalInWorkbench(`(async () => {
    try {
      const handled = await window.cageNativeAction?.(${JSON.stringify(command)});
      if (handled === true) return 'handled';
    } catch {}
    const active = document.activeElement;
    if (active && typeof active.closest === 'function' && active.closest('.xterm')) return 'terminal';
    return 'page';
  })()`);
  if (route === "handled") return;
  if (route === "terminal") {
    const key = deltaSteps === 0 ? "0" : deltaSteps < 0 ? "-" : "=";
    const code = deltaSteps === 0 ? "Digit0" : deltaSteps < 0 ? "Minus" : "Equal";
    void evalInWorkbench(`(() => {
      const active = document.activeElement;
      if (!active || !active.closest?.('.xterm')) return false;
      active.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', code: '${code}', metaKey: true, bubbles: true, cancelable: true }));
      return true;
    })()`);
    return;
  }
  const current = mainWindow.webContents.getZoomFactor() || DEFAULT_PAGE_ZOOM;
  const next = deltaSteps === 0 ? DEFAULT_PAGE_ZOOM : nextPageZoom(current, deltaSteps);
  mainWindow.webContents.setZoomFactor(next);
}

// ---- 3. Splash Overlay Helpers ----
const SPLASH_FILE_PATH = join(import.meta.dirname, "splash.html");

async function showSplashState(state) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  await browserManager?.setVisible(false);
  if (!isSplashPageURL(mainWindow.webContents.getURL(), SPLASH_FILE_PATH)) {
    await mainWindow.loadFile(SPLASH_FILE_PATH).catch(() => {});
  }
  await mainWindow.webContents
    .executeJavaScript(`window.__setSplashState?.(${escapeScriptJSON(state)})`)
    .catch(() => {});
}

// ---- 4. Workbench Entry Bootstrap (`cage desktop --json`) ----
function requestDesktopEntry(options = [], timeoutMs = 20_000) {
  const bin = resolveCageBinary();
  if (!bin) {
    return Promise.reject(new Error("应用组件不完整，请重新安装 LadyBox。"));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const env = {
      ...process.env,
      LADYBOX_CONFIG: configPath,
      CAGE_DESKTOP_OWNER_PID: String(process.pid),
      CAGE_HOST_BROWSER_URL: controlServer?.url || "",
      CAGE_HOST_BROWSER_TOKEN: controlServer?.token || "",
      CAGE_HOST_BROWSER_MODE: "electron",
      AGENT_VM_NOTIFY: "0",
    };
    const child = spawn(bin, ["desktop", "--json", ...options], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill("SIGKILL");
          } catch {}
        }, 2000).unref?.();
      } catch {}
    }, timeoutMs);

    child.stdout.on("data", (c) => chunks.push(c));
    child.once("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectPromise(
          new Error(
            `启动工作台响应超时（超过 ${Math.round(timeoutMs / 1000)} 秒）。您的本地数据与配置均安全保留，请点击「重试连接」；若持续超时，可导出诊断包排查。`,
          ),
        );
        return;
      }
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const message = result.message || "本机工作台未能按预期启动，请点击「重试连接」。";
        if (code !== 0 || typeof result.status !== "string") {
          rejectPromise(new Error(message));
          return;
        }
        const rawIdePort = Number(result.ide_port) || 0;
        const idePort = rawIdePort >= 1024 && rawIdePort <= 65535 ? rawIdePort : 0;
        if (result.status === "upgrade_pending") {
          resolvePromise({ status: "upgrade_pending", url: null, idePort: 0, message });
          return;
        }
        const url = new URL(String(result.url || ""));
        if (url.protocol !== "http:" || url.hostname !== "localhost" || !url.port || !url.hash) {
          rejectPromise(new Error(message));
          return;
        }
        resolvePromise({ status: result.status, url, idePort, message: "" });
      } catch {
        rejectPromise(new Error("本机工作台未能按预期启动，请点击「重试连接」。"));
      }
    });
  });
}

async function bootstrap({ options = [], heading, detail, force = false } = {}) {
  if (isBootstrapping && !force) return;
  isBootstrapping = true;
  bootstrapGeneration += 1;
  const gen = bootstrapGeneration;
  workbenchReadyReceived = false;
  nativeBridge?.setConnectionId("local");

  const isUpdate = options.includes("--complete-update");
  try {
    await showSplashState({
      loading: true,
      title: heading || (isUpdate ? "正在切换到新版后台" : "正在启动 LadyBox"),
      detail:
        detail ||
        (isUpdate
          ? "正在安全停止现有隔离环境并完成更新，项目文件与设置会保留…"
          : "正在连接本机工作台，请稍候…"),
    });
    if (bootstrapGeneration !== gen) return;

    const entry = await requestDesktopEntry(options, isUpdate ? 60_000 : 20_000);
    if (bootstrapGeneration !== gen) return;

    controllerNeedsUpdate = entry.status !== "ready";
    rebuildMenus();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(controllerNeedsUpdate ? "LadyBox（更新待完成）" : "LadyBox");
    }
    if (entry.url) {
      expectedPort = Number(entry.url.port);
      expectedIdePort = entry.idePort !== expectedPort ? entry.idePort : 0;
      const loadUrl = new URL(entry.url.href);
      loadUrl.searchParams.set("_lb_nonce", randomUUID().replace(/-/g, "").slice(0, 12));
      await mainWindow?.loadURL(loadUrl.href);
    } else {
      await showSplashState({
        loading: false,
        title: "已有新版 LadyBox 待切换",
        detail:
          entry.message ||
          "检测到上一版本的隔离环境仍在运行。请先保存文件后切换至新版后台，或继续打开现有环境。",
        completeUpdate: true,
        existing: true,
      });
    }
  } catch (error) {
    if (bootstrapGeneration !== gen) return;
    recordNativeDiagnostic(`Workbench startup failed: ${error?.message || error}`);
    const msg = String(error?.message || "");
    const hasChinese = /[\u4e00-\u9fff]/.test(msg);
    await showSplashState({
      loading: false,
      title: "暂时未能打开 LadyBox 工作台",
      detail: hasChinese
        ? msg
        : "本机服务尚未完成初始化。您的项目文件与配置均安全保留，请点击「重试连接」；若持续异常，可导出诊断包排查。",
      retry: true,
      diagnostics: true,
    }).catch(() => {});
  } finally {
    if (bootstrapGeneration === gen) {
      isBootstrapping = false;
    }
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    void bootstrap();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  app.focus({ steal: true });
  publishWindowVisibility();
}

function rebuildMenus() {
  setupApplicationMenus({
    getMainWindow: () => mainWindow,
    browserManager,
    onAction: (name) => triggerWorkbenchAction(name),
    onEditAction: (cmd, fallback) => triggerWorkbenchEdit(cmd, fallback),
    onReloadWorkbench: () => {
      if (!mainWindow || mainWindow.isDestroyed() || isBootstrapping) return;
      if (isControlledMainFrameURL(mainWindow.webContents.getURL(), expectedPort)) {
        mainWindow.webContents.reload();
      } else {
        void bootstrap();
      }
    },
    onZoom: (cmd, delta) => void routeZoomAction(cmd, delta),
    onExportDiagnostics: () => void nativeBridge?.exportDiagnosticsInteractive(),
    onCheckUpdate: async () => {
      showMainWindow();
      if (!appUpdater) return;
      const current = appUpdater.getState();
      const shouldStartCheck =
        !appUpdater.isBusy &&
        !appUpdater.hasPreparedUpdate &&
        current.phase !== "ready";
      let state = shouldStartCheck
        ? appUpdater.handle("check", { manual: true })
        : appUpdater.handle("status");
      if (state.phase === "checking") {
        state = await appUpdater.waitForSettled(30_000);
      }
      if (!mainWindow || mainWindow.isDestroyed()) return;

      const releasesUrl = RELEASES_BASE_URL;
      const targetReleaseUrl = buildReleaseTagUrl(state.latestVersion, releasesUrl);
      const showBox = (opts) =>
        nativeBridge?._withNativePanel
          ? nativeBridge._withNativePanel(() => dialog.showMessageBox(mainWindow, opts))
          : dialog.showMessageBox(mainWindow, opts);

      if (state.phase === "available" || state.phase === "ready") {
        const ver = state.latestVersion ? `v${state.latestVersion}` : "新版本";
        const preSuffix = state.prerelease ? "（测试版）" : "";
        if (state.phase === "available" && state.installMode === "manual") {
          const reasonDetail =
            state.manualReason === "dmg"
              ? `当前运行 v${state.currentVersion}（磁盘映像中直接运行）。请先将 LadyBox 拖入应用程序目录，或前往 GitHub Releases 下载最新安装包。`
              : state.manualReason === "dev"
                ? `当前运行本地开发构建 v${state.currentVersion}，不支持应用内覆盖安装；可前往 GitHub Releases 查看并下载安装包。`
                : `当前运行开源自签名版 v${state.currentVersion}（无 Apple Developer ID 公证），请前往 GitHub Releases 下载 ${ver} 安装包并校验 SHA256SUMS 后覆盖升级，配置与虚拟机数据均会完整保留。`;
          const choice = await showBox({
            type: "info",
            title: "发现新版本",
            message: `发现 LadyBox ${ver}${preSuffix}`,
            detail: reasonDetail,
            buttons: [`前往下载 ${ver}`, "稍后"],
            defaultId: 0,
            cancelId: 1,
          });
          if (choice.response === 0) {
            void shell.openExternal(targetReleaseUrl);
          }
          return;
        }
        const choice = await showBox({
          type: "info",
          title: "发现新版本",
          message: `发现 LadyBox ${ver}${preSuffix}`,
          detail:
            state.phase === "ready"
              ? "新版本已下载并通过签名验证，点击即可停止隔离环境并自动完成安装与重启。您的配置与项目文件会完整保留。"
              : `当前运行 v${state.currentVersion}；点击即可下载、校验 Apple 签名并原子替换重启，配置与项目文件会完整保留。`,
          buttons: [state.phase === "ready" ? "立即安装并重启" : "立即下载并安装", "查看发布页", "稍后"],
          defaultId: 0,
          cancelId: 2,
        });
        if (choice.response === 0) {
          appUpdater.handle("install", { manual: true });
        } else if (choice.response === 1) {
          void shell.openExternal(targetReleaseUrl);
        }
        return;
      }

      if (["downloading", "downloaded", "verifying", "installing"].includes(state.phase)) {
        const total = Number(state.totalBytes) || 0;
        const received = Number(state.receivedBytes) || 0;
        const pct = total > 0 ? `（${Math.min(100, Math.floor((received / total) * 100))}%）` : "";
        const canCancel = state.phase !== "installing";
        const choice = await showBox({
          type: "info",
          title: "正在更新 LadyBox",
          message: `${state.message || "正在处理应用更新"}${pct}`,
          detail: "可在工作台顶栏更新按钮或「设置 → 关于」查看实时进度。",
          buttons: canCancel ? ["继续后台更新", "取消更新"] : ["好"],
          defaultId: 0,
          cancelId: 0,
        });
        if (canCancel && choice.response === 1) {
          appUpdater.handle("cancel");
        }
        return;
      }

      if (state.phase === "checking") {
        await showBox({
          type: "info",
          title: "正在检查更新",
          message: "仍在后台检查更新",
          detail: "网络连接较慢，检查仍在进行中。完成后会在工作台顶栏或「设置 → 关于」中提示。",
          buttons: ["好"],
          defaultId: 0,
          cancelId: 0,
        });
        return;
      }

      if (state.phase === "waiting") {
        const choice = await showBox({
          type: "warning",
          title: "暂无法连接更新源",
          message: `当前运行 LadyBox v${state.currentVersion}`,
          detail: state.message || "主机网络暂不可达或所选代理未就绪，请检查网络后重试或前往 GitHub Releases 查看。",
          buttons: ["重试检查", "打开 Releases", "好"],
          defaultId: 0,
          cancelId: 2,
        });
        if (choice.response === 0) {
          appUpdater.handle("check", { manual: true });
        } else if (choice.response === 1) {
          void shell.openExternal(releasesUrl);
        }
        return;
      }

      if (state.phase === "failed") {
        const choice = await showBox({
          type: "warning",
          title: "检查或安装更新未完成",
          message: `当前运行 LadyBox v${state.currentVersion}`,
          detail: state.message || "未能完成更新检查，请检查网络连接后重试或前往 GitHub Releases 手动下载。",
          buttons: ["重试检查", "打开 Releases", "好"],
          defaultId: 0,
          cancelId: 2,
        });
        if (choice.response === 0) {
          appUpdater.handle("check", { manual: true });
        } else if (choice.response === 1) {
          void shell.openExternal(releasesUrl);
        }
        return;
      }

      if (state.phase !== "current") {
        await showBox({
          type: "info",
          title: "软件更新",
          message: `当前运行 LadyBox v${state.currentVersion}`,
          detail: state.message || "本次更新检查已中止，可随时重新检查。",
          buttons: ["好"],
          defaultId: 0,
          cancelId: 0,
        });
        return;
      }

      const choice = await showBox({
        type: "info",
        title: "软件更新",
        message: `LadyBox v${state.currentVersion} 已是最新版本`,
        detail: state.message || "当前更新通道暂无更高版本发布。",
        buttons: ["查看 Releases", "好"],
        defaultId: 1,
        cancelId: 1,
      });
      if (choice.response === 0) {
        void shell.openExternal(releasesUrl);
      }
    },
    onCompleteUpdate: async () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const choice = await dialog.showMessageBox(mainWindow, {
        type: "warning",
        title: "保存文件后完成更新",
        message: "保存文件后完成更新",
        detail:
          "这会停止现有隔离环境和终端任务，再切换到新版后台。您的项目文件与登录状态会完整保留，请先保存编辑器中未保存的修改。",
        buttons: ["已保存，停止并更新", "继续当前工作"],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice.response === 0) {
        void bootstrap({ options: ["--complete-update"], force: true });
      }
    },
    onShowMainWindow: () => showMainWindow(),
    onQuitRequest: () => app.quit(),
    getControllerNeedsUpdate: () => controllerNeedsUpdate,
    appVersion: appUpdater?.getState?.().currentVersion || app.getVersion(),
  });
}

// ---- 5. Main Window Creation & Security Policies ----
function setupWorkbenchSessionSecurity() {
  const defaultSes = session.defaultSession;
  try {
    defaultSes.setSpellCheckerEnabled(false);
  } catch {}
  try {
    defaultSes.setDevicePermissionHandler?.(() => false);
  } catch {}
  // Bind workbench defaultSession to dead loopback sinkhole (bypassing only local
  // workbench/IDE servers) so even C++ network-service internal probes can never escape.
  void defaultSes
    .setProxy({
      mode: "fixed_servers",
      proxyRules: DEAD_PROXY_RULES,
      proxyBypassRules: "localhost,127.0.0.1",
    })
    .catch(() => {});

  defaultSes.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = details?.requestingUrl || wc?.getURL?.() || "";
    const allowed =
      wc === mainWindow?.webContents &&
      WORKBENCH_ALLOWED_PERMISSIONS.has(permission) &&
      isControlledWorkbenchPermissionOrigin(origin, expectedPort, expectedIdePort);
    callback(allowed);
  });

  defaultSes.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    const origin = requestingOrigin || wc?.getURL?.() || "";
    return (
      wc === mainWindow?.webContents &&
      WORKBENCH_ALLOWED_PERMISSIONS.has(permission) &&
      isControlledWorkbenchPermissionOrigin(origin, expectedPort, expectedIdePort)
    );
  });

  defaultSes.webRequest.onBeforeRequest((details, callback) => {
    const verdict = evaluateWorkbenchRequest(details.url, {
      expectedPort,
      expectedIdePort,
      splashPath: SPLASH_FILE_PATH,
    });
    callback(verdict.allow ? {} : { cancel: true });
  });
}

function setupWorkbenchDownloads() {
  session.defaultSession.on("will-download", async (_event, item) => {
    const url = item.getURL();
    const isControlled =
      isControlledSubframeURL(url, expectedPort, expectedIdePort) ||
      url.startsWith("data:") ||
      (expectedPort > 0 && url.startsWith(`blob:http://localhost:${expectedPort}/`));
    if (!isControlled) {
      item.cancel();
      return;
    }
    const suggested = sanitizeDownloadName(item.getFilename(), item.getMimeType());
    const win = mainWindow;
    if (!win || win.isDestroyed() || nativeBridge?.nativeFilePanelOpen) {
      item.cancel();
      dispatchNativeDownloadEvent({
        status: "failed",
        filename: suggested,
        suggestedFilename: suggested,
        error: "请先完成当前文件窗口，再重新保存文件",
      });
      return;
    }

    let stagingDir = "";
    try {
      stagingDir = join(os.tmpdir(), `ladybox-download-${randomUUID()}`);
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      const stagingPath = join(stagingDir, suggested);
      item.setSavePath(stagingPath);
      activeWorkbenchDownloads.add(item);

      const saveRes = await nativeBridge._withNativePanel(() =>
        dialog.showSaveDialog(win, {
          title: "保存文件",
          buttonLabel: "保存",
          defaultPath: suggested,
        }),
      );

      if (saveRes.canceled || !saveRes.filePath) {
        activeWorkbenchDownloads.delete(item);
        item.cancel();
        rmSync(stagingDir, { recursive: true, force: true });
        dispatchNativeDownloadEvent({ status: "canceled", filename: suggested, suggestedFilename: suggested });
        return;
      }

      const finalPath = saveRes.filePath;
      let finalized = false;
      const finalize = (state) => {
        if (finalized) return;
        finalized = true;
        activeWorkbenchDownloads.delete(item);
        if (state === "completed") {
          try {
            finalizeQuarantinedFile(stagingPath, finalPath);
            dispatchNativeDownloadEvent({
              status: "saved",
              filename: basename(finalPath),
              suggestedFilename: suggested,
            });
          } catch (err) {
            recordNativeDiagnostic(`Download finalization failed: ${err?.message || err}`);
            dispatchNativeDownloadEvent({
              status: "failed",
              filename: basename(finalPath),
              suggestedFilename: suggested,
              error: "文件写入目标位置或设置隔离属性失败，请检查目录权限或磁盘空间。",
            });
          }
        } else if (state !== "cancelled") {
          dispatchNativeDownloadEvent({
            status: "failed",
            filename: suggested,
            suggestedFilename: suggested,
            error: `未能保存「${suggested}」，请重试或检查目标目录权限。`,
          });
        }
        rmSync(stagingDir, { recursive: true, force: true });
      };

      if (item.getState() === "completed" || item.getState() === "interrupted" || item.getState() === "cancelled") {
        finalize(item.getState());
      } else {
        item.once("done", (_e, state) => finalize(state));
      }
    } catch (err) {
      activeWorkbenchDownloads.delete(item);
      try {
        item.cancel();
      } catch {}
      if (stagingDir) {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch {}
      }
      recordNativeDiagnostic(`Workbench download failed: ${err?.message || err}`);
      dispatchNativeDownloadEvent({
        status: "failed",
        filename: suggested,
        suggestedFilename: suggested,
        error: String(err?.message || `未能保存「${suggested}」，请重试。`).slice(0, 300),
      });
    }
  });
}

function createMainWindow() {
  const savedAppearance = nativeBridge.loadSavedAppearance();
  const initialAppearance = resolveInitialWindowAppearance(savedAppearance);
  const savedBounds = loadSavedBounds();
  const primaryWA = screen.getPrimaryDisplay().workArea;
  const initialBounds = savedBounds
    ? clampBoundsToDisplays(savedBounds)
    : {
        width: Math.min(1200, Math.max(900, Math.floor(primaryWA.width * 0.92))),
        height: Math.min(780, Math.max(560, Math.floor(primaryWA.height * 0.9))),
      };

  const win = new BrowserWindow({
    ...initialBounds,
    minWidth: 900,
    minHeight: 560,
    title: "LadyBox",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 13 },
    vibrancy: initialAppearance.vibrancy,
    visualEffectState: "followWindow",
    transparent: false,
    backgroundColor: initialAppearance.backgroundColor,
    show: true,
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  if (!savedBounds) {
    win.center();
  }
  applyWindowAppearance(win, savedAppearance);
  mainWindow = win;

  const wc = win.webContents;

  // Enforce strict workbench navigation boundaries; route IDE external links to isolated browser.
  wc.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  wc.on("will-navigate", (event, url) => {
    if (isSplashPageURL(url, SPLASH_FILE_PATH)) return;
    if (isControlledMainFrameURL(url, expectedPort)) return;
    event.preventDefault();
    if (isRoutableExternalURL(url, expectedPort, expectedIdePort)) {
      dispatchExternalURL(url);
    }
  });

  wc.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) return;
    const url = event.url;
    if (isControlledSubframeURL(url, expectedPort, expectedIdePort)) return;
    event.preventDefault();
    if (isRoutableExternalURL(url, expectedPort, expectedIdePort)) {
      dispatchExternalURL(url);
    }
  });

  wc.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
    if (isMainFrame) {
      if (isSplashPageURL(url, SPLASH_FILE_PATH) || isControlledMainFrameURL(url, expectedPort)) return;
    } else if (isControlledSubframeURL(url, expectedPort, expectedIdePort)) {
      return;
    }
    event.preventDefault();
    if (isRoutableExternalURL(url, expectedPort, expectedIdePort)) {
      dispatchExternalURL(url);
    }
  });

  wc.setWindowOpenHandler(({ url }) => {
    if (isRoutableExternalURL(url, expectedPort, expectedIdePort)) {
      dispatchExternalURL(url);
    }
    return { action: "deny" };
  });

  wc.on("did-finish-load", () => {
    const currentUrl = wc.getURL();
    if (currentUrl.startsWith("file://")) {
      // Wire splash buttons safely.
      void wc
        .executeJavaScript(`window.__splashAction = (action) => window.webkit?.messageHandlers?.cageTitlebar?.postMessage({ splashAction: action });`)
        .catch(() => {});
      return;
    }
    syncTitlebarState();
    publishWindowVisibility();
    syncWindowTitle();
  });

  wc.on("page-title-updated", (_event, title) => {
    syncWindowTitle(title);
  });

  wc.on("did-fail-load", (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
    if (validatedURL?.startsWith("file://")) return;
    recordNativeDiagnostic(`Workbench navigation failed (${errorCode}): ${validatedURL}`);
    void showSplashState({
      loading: false,
      title: "暂时未能打开 LadyBox 工作台",
      detail:
        "工作台界面未能完成本地加载。\n您的项目文件与配置均安全保留，后台隔离环境不会因此自动停止。请点击「重试连接」，或导出诊断包排查。",
      retry: true,
      diagnostics: true,
    });
  });

  wc.on("render-process-gone", (_event, details) => {
    recordNativeDiagnostic(`Renderer process terminated: ${details?.reason}`);
    const now = Date.now();
    if (now - lastWebContentCrashAt > 60_000) webContentCrashCount = 0;
    lastWebContentCrashAt = now;
    webContentCrashCount += 1;
    if (webContentCrashCount <= 1) {
      void bootstrap({
        heading: "页面已自动恢复",
        detail: "正在重新连接本机工作台，您的隔离环境与项目文件未受影响…",
        force: true,
      });
    } else {
      bootstrapGeneration += 1;
      isBootstrapping = false;
      void showSplashState({
        loading: false,
        title: "工作台页面意外中断",
        detail:
          "页面渲染进程短时间内连续退出，已暂停自动重载以免反复闪烁。后台隔离环境与您的项目文件未受影响，请点击「重试连接」或导出诊断包。",
        retry: true,
        diagnostics: true,
      });
    }
  });

  // Window lifecycle events
  win.on("resize", () => saveBounds(win));
  win.on("move", () => saveBounds(win));
  win.on("enter-full-screen", () => syncTitlebarState(true));
  win.on("leave-full-screen", () => {
    syncTitlebarState(false);
    const clamped = clampBoundsToDisplays(win.getBounds());
    win.setBounds(clamped);
  });
  win.on("minimize", () => publishWindowVisibility(true));
  win.on("restore", () => publishWindowVisibility(false));
  win.on("show", () => publishWindowVisibility(false));
  win.on("focus", () => publishWindowVisibility(false));
  win.on("hide", () => {
    if (!win.isVisible() || win.isMinimized()) {
      publishWindowVisibility(true);
    }
  });
  win.on("blur", () => {
    void evalInWorkbench("window.dispatchEvent(new Event('cage-window-deactivated'));");
  });
  win.on("close", (event) => {
    if (!allowQuit && process.platform === "darwin") {
      // Keep app alive in Dock when closing main window (standard macOS behavior).
      event.preventDefault();
      publishWindowVisibility(true);
      win.hide();
    }
  });

  return win;
}

// ---- 6. IPC Registration ----
function assertMainWindowSender(event) {
  if (!isTrustedMainWindowSender(event, mainWindow, expectedPort)) {
    throw new Error("未授权的 IPC 调用来源");
  }
}

function registerIpcHandlers() {
  ipcMain.handle("ladybox:browser:setBounds", (event, rect) => {
    assertMainWindowSender(event);
    return browserManager.setBounds(rect);
  });
  ipcMain.handle("ladybox:browser:setVisible", (event, visible) => {
    assertMainWindowSender(event);
    return browserManager.setVisible(visible);
  });
  ipcMain.handle("ladybox:browser:setMasked", (event, masked, opts) => {
    assertMainWindowSender(event);
    return browserManager.setMasked(masked, opts);
  });
  ipcMain.handle("ladybox:browser:captureSnapshot", (event) => {
    assertMainWindowSender(event);
    return browserManager.captureSnapshot();
  });
  ipcMain.handle("ladybox:browser:focus", (event) => {
    assertMainWindowSender(event);
    return browserManager.focus();
  });
  ipcMain.handle("ladybox:browser:blur", (event) => {
    assertMainWindowSender(event);
    return browserManager.blur();
  });
  ipcMain.handle("ladybox:browser:setZoom", (event, factor) => {
    assertMainWindowSender(event);
    return browserManager.setZoom(factor);
  });
  ipcMain.handle("ladybox:browser:getZoom", (event) => {
    assertMainWindowSender(event);
    return browserManager.getZoom();
  });
  ipcMain.handle("ladybox:browser:openDevTools", (event, mode) => {
    assertMainWindowSender(event);
    return browserManager.openDevTools(mode);
  });
  ipcMain.handle("ladybox:browser:findInPage", (event, text, opts) => {
    assertMainWindowSender(event);
    return browserManager.findInPage(text, opts);
  });
  ipcMain.handle("ladybox:browser:stopFindInPage", (event) => {
    assertMainWindowSender(event);
    return browserManager.stopFindInPage();
  });

  ipcMain.handle("cage:native", (event, payload) => {
    assertMainWindowSender(event);
    return nativeBridge.handle(event, payload);
  });

  ipcMain.on("cage:connection", (event, payload) => {
    if (!isTrustedMainWindowSender(event, mainWindow, expectedPort)) return;
    if (payload && typeof payload === "object") {
      nativeBridge.setConnectionId(payload.connection_id ?? payload.connectionId ?? "");
    }
  });

  ipcMain.on("cage:titlebar", (event, payload) => {
    if (
      !isTrustedMainWindowSender(event, mainWindow, expectedPort, {
        allowSplash: true,
        splashPath: SPLASH_FILE_PATH,
      })
    ) {
      return;
    }
    if (payload?.splashAction) {
      switch (payload.splashAction) {
        case "retry":
          webContentCrashCount = 0;
          void bootstrap({ force: true });
          break;
        case "existing":
          webContentCrashCount = 0;
          void bootstrap({ options: ["--existing"], force: true });
          break;
        case "completeUpdate":
          void bootstrap({ options: ["--complete-update"], force: true });
          break;
        case "exportDiagnostics":
          void nativeBridge.exportDiagnosticsInteractive();
          break;
        default:
          break;
      }
      return;
    }
    if (payload?.gesture === "doubleClick" && !mainWindow.isFullScreen()) {
      const pref =
        process.platform === "darwin"
          ? systemPreferences.getUserDefault("AppleActionOnDoubleClick", "string") || "Maximize"
          : "Maximize";
      if (pref === "Minimize") {
        mainWindow.minimize();
      } else if (pref !== "None") {
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        else mainWindow.maximize();
      }
    }
  });
}

// ---- 7. Quit Protection Flow ----
let updaterTerminationInProgress = false;

function hasQuitProtectingWork() {
  return (
    activeWorkbenchDownloads.size > 0 ||
    (browserManager?.downloads?.activeCount || 0) > 0 ||
    (nativeBridge?.fileCommandTracker?.quitProtectingCount || 0) > 0 ||
    Boolean(nativeBridge?.nativeFilePanelOpen) ||
    Boolean(appUpdater?.isBusy && !appUpdater?.installationCommitted)
  );
}

function finalizeQuit({ committedUpdate = false } = {}) {
  clearTimeout(quitDispatchTimer);
  quitDispatchActive = false;
  allowQuit = true;
  for (const item of activeWorkbenchDownloads) {
    try {
      item.cancel();
    } catch {}
  }
  activeWorkbenchDownloads.clear();
  nativeBridge?.fileCommandTracker?.terminateAll(true);
  browserManager?.shutdown();
  void controlServer?.close();
  if (!committedUpdate) {
    appUpdater?.cancelForTermination();
  }
  app.quit();
}

function cleanupAndQuitNow({ committedUpdate = false } = {}) {
  if (!committedUpdate && appUpdater?.hasPendingTerminationWork?.()) {
    if (updaterTerminationInProgress) return;
    updaterTerminationInProgress = true;
    void appUpdater.prepareForTermination().finally(() => {
      updaterTerminationInProgress = false;
      finalizeQuit({ committedUpdate: false });
    });
    return;
  }
  finalizeQuit({ committedUpdate });
}

async function presentNativeQuitConfirmation(timedOut) {
  if (quitConfirmationInProgress) {
    showMainWindow();
    return;
  }
  if (!hasQuitProtectingWork() && !timedOut) {
    cleanupAndQuitNow();
    return;
  }
  quitConfirmationInProgress = true;
  showMainWindow();
  try {
    const details = [];
    if (timedOut) details.push("工作台界面暂时无响应。");
    if (hasQuitProtectingWork()) {
      details.push("检测到仍有未完成的应用更新、文件下载、传输任务或系统文件窗口。");
      details.push("立即退出会中止这些操作并清理临时文件；已在后台运行的隔离环境会保留。");
    } else {
      details.push("立即退出将关闭桌面窗口；已在后台运行的隔离环境会保留，下次打开会自动重连。");
    }
    const res = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: "确认退出 LadyBox？",
      message: "确认退出 LadyBox？",
      detail: details.join("\n\n"),
      buttons: ["继续保留", "中止并退出"],
      defaultId: 0,
      cancelId: 0,
    });
    if (res.response === 1) {
      nativeQuitConfirmed = true;
      cleanupAndQuitNow();
    }
  } finally {
    quitConfirmationInProgress = false;
  }
}

// ---- 8. App Lifecycle Hooks ----
app.on("open-url", (event) => {
  // Refuse unsolicited OS custom-scheme launches on macOS to prevent external link injection.
  event.preventDefault();
});

app.on("open-file", (event, filePath) => {
  event.preventDefault();
  try {
    if (!statSync(filePath).isDirectory()) return;
  } catch {
    return;
  }
  if (app.isReady()) {
    showMainWindow();
    if (workbenchReadyReceived && mainWindow && !mainWindow.isDestroyed()) {
      dispatchOpenProjectPath(filePath);
    } else {
      pendingOpenProjectPath = filePath;
    }
  } else {
    pendingOpenProjectPath = filePath;
  }
});

app.on("second-instance", () => {
  showMainWindow();
});

app.on("activate", () => {
  showMainWindow();
});

app.on("hide", () => {
  publishWindowVisibility(true);
});

app.on("show", () => {
  publishWindowVisibility(false);
});

app.on("window-all-closed", () => {
  // On macOS, stay running in the Dock matching applicationShouldTerminateAfterLastWindowClosed = false.
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", (event) => {
  if (allowQuit) {
    nativeBridge?.fileCommandTracker?.terminateAll(true);
    browserManager?.shutdown();
    void controlServer?.close();
    return;
  }
  if (appUpdater?.installationCommitted) {
    event.preventDefault();
    cleanupAndQuitNow({ committedUpdate: true });
    return;
  }
  event.preventDefault();
  if (quitDispatchActive || updaterTerminationInProgress) return;
  if (hasQuitProtectingWork() && !nativeQuitConfirmed) {
    void presentNativeQuitConfirmation(false);
    return;
  }
  if (
    appUpdater?.awaitingInitialWorkbench ||
    !mainWindow ||
    mainWindow.isDestroyed() ||
    !mainWindow.isVisible() ||
    !isControlledMainFrameURL(mainWindow.webContents.getURL(), expectedPort)
  ) {
    cleanupAndQuitNow();
    return;
  }

  quitDispatchActive = true;
  quitDispatchTimer = setTimeout(() => {
    if (!quitDispatchActive) return;
    quitDispatchActive = false;
    recordNativeDiagnostic("Quit request to workbench timed out after 3s");
    void presentNativeQuitConfirmation(true);
  }, 3000);

  void evalInWorkbench(`(async () => {
    if (typeof window.cageNativeAction !== 'function') return false;
    try {
      const result = await window.cageNativeAction('quit');
      return result !== false && result !== undefined;
    } catch { return false; }
  })()`).then((handled) => {
    if (!quitDispatchActive) return;
    clearTimeout(quitDispatchTimer);
    quitDispatchActive = false;
    if (handled === true) return;
    if (hasQuitProtectingWork() && !nativeQuitConfirmed) {
      void presentNativeQuitConfirmation(false);
    } else {
      cleanupAndQuitNow();
    }
  });
});

// ---- 9. App Ready Entrypoint ----
app.whenReady().then(async () => {
  browserManager = new HostBrowserManager({
    stateDir,
    bootLocale,
    getMainWindow: () => mainWindow,
    getHostControlPort: () => controlServer?.port || 0,
    onNativeAction: (cmd) => triggerWorkbenchAction(cmd),
    onDiagnostic: (msg) => recordNativeDiagnostic(msg),
    onStateChange: (evt) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("ladybox:browser:stateChange", evt);
      }
    },
  });

  // Defensive web-contents-created hook: ensure any child WebContents created inside an
  // active business isolated partition immediately inherits its owning account's CDP emulation
  // overrides (#9), while excluding audit windows (bare no-CDP check) and internal utility partitions.
  app.on("web-contents-created", (_event, wc) => {
    if (wc.session && browserManager.shouldAutoAttachEmulation(wc.session)) {
      const initialUrl = wc.getURL?.() || "";
      const suspended =
        isSensitiveAuthURL(initialUrl) || browserManager.hasPendingSensitivePopup(wc.session);
      const sessionPolicy = browserManager.resolvePolicyForSession(wc.session);
      void browserManager.emulation
        .attach(wc, sessionPolicy, { suspended, accountId: sessionPolicy.account_id })
        .catch(() => {});
    }
  });

  controlServer = new HostControlServer({ browserManager });
  await controlServer.start();

  let lastNotifiedUpdateKey = "";
  let lastLoggedUpdateFailure = "";
  const activeUpdateNotifications = new Set();
  appUpdater = new AppUpdateController({
    configPath,
    onChange: (state) => {
      if (state.phase === "failed") {
        const msg = String(state.message || "").trim() || "unknown error";
        if (msg !== lastLoggedUpdateFailure) {
          lastLoggedUpdateFailure = msg;
          recordNativeDiagnostic(`App update failed: ${msg}`);
        }
      } else {
        lastLoggedUpdateFailure = "";
      }
      const json = escapeScriptJSON(state);
      void evalInWorkbench(`window.dispatchEvent(new CustomEvent('cage-app-update',{detail:${json}}));`);

      const notifInfo = buildUpdateNotification(state);
      if (
        notifInfo &&
        notifInfo.notifyKey !== lastNotifiedUpdateKey &&
        mainWindow &&
        !mainWindow.isFocused() &&
        Notification.isSupported()
      ) {
        lastNotifiedUpdateKey = notifInfo.notifyKey;
        const n = new Notification({
          title: notifInfo.title,
          body: notifInfo.body,
        });
        activeUpdateNotifications.add(n);
        n.on("click", () => {
          activeUpdateNotifications.delete(n);
          showMainWindow();
        });
        n.on("close", () => {
          activeUpdateNotifications.delete(n);
        });
        n.show();
      }
    },
    onCommitQuit: () => {
      cleanupAndQuitNow({ committedUpdate: true });
    },
    onReconnect: () => {
      webContentCrashCount = 0;
      void bootstrap({ force: true });
    },
    confirmStop: async (version, detail) => {
      showMainWindow();
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      const runDialog = () =>
        dialog.showMessageBox(mainWindow, {
          type: "warning",
          title: version ? `安装 LadyBox v${version}` : "安装 LadyBox 更新",
          message: version ? `停止隔离环境并安装 LadyBox v${version}？` : "停止隔离环境并安装更新？",
          detail: `${detail}\n\n请先保存编辑器中未保存的修改；您的配置、共享项目与虚拟磁盘都会完整保留。`,
          buttons: ["停止环境并安装", "稍后安装"],
          defaultId: 0,
          cancelId: 1,
        });
      const choice = nativeBridge?._withNativePanel
        ? await nativeBridge._withNativePanel(runDialog)
        : await runDialog();
      return choice.response === 0;
    },
  });

  nativeBridge = new NativeBridgeController({
    stateDir,
    getMainWindow: () => mainWindow,
    getExpectedPort: () => expectedPort,
    getControllerNeedsUpdate: () => controllerNeedsUpdate,
    browserManager,
    appUpdater,
    onWorkbenchReady: () => {
      workbenchReadyReceived = true;
      webContentCrashCount = 0;
      publishWindowVisibility();
      syncWindowTitle();
      if (pendingOpenProjectPath) {
        const path = pendingOpenProjectPath;
        pendingOpenProjectPath = null;
        dispatchOpenProjectPath(path);
      }
    },
    onAppearanceChanged: (stored) => {
      applyWindowAppearance(mainWindow, stored);
    },
    onRefreshSession: async () => {
      const entry = await requestDesktopEntry(controllerNeedsUpdate ? ["--existing"] : []);
      if (entry.url) return { url: entry.url.href };
      throw new Error(entry.message || "工作台会话恢复失败，请重新连接后重试。");
    },
    onReconnect: () => {
      webContentCrashCount = 0;
      void bootstrap({ force: true });
    },
    onShowMainWindow: () => showMainWindow(),
    onQuitNow: () => {
      if (quitDispatchActive) {
        clearTimeout(quitDispatchTimer);
        quitDispatchActive = false;
      }
      if (hasQuitProtectingWork() && !nativeQuitConfirmed) {
        void presentNativeQuitConfirmation(false);
        return;
      }
      cleanupAndQuitNow();
    },
  });

  registerIpcHandlers();
  setupWorkbenchSessionSecurity();
  setupWorkbenchDownloads();

  nativeTheme.on("updated", () => {
    applyWindowAppearance(mainWindow, nativeBridge.loadSavedAppearance());
  });

  const scheduleWakeRecheck = (elapsedSuspendedMs = 0) => {
    clearTimeout(wakeTimer);
    const safeSuspendedMs = Math.max(0, Math.round(Number(elapsedSuspendedMs) || 0));
    void browserManager?.onHostPowerResume({ suspendedMs: safeSuspendedMs });

    let attempt = 0;
    const runCheck = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const isOnline = typeof net?.isOnline === "function" ? net.isOnline() : true;
      if (!isOnline && attempt < WAKE_ONLINE_BACKOFF_MS.length) {
        const delay = WAKE_ONLINE_BACKOFF_MS[attempt++];
        wakeTimer = setTimeout(runCheck, delay);
        wakeTimer.unref?.();
        return;
      }
      recordNativeDiagnostic(
        `System woke from sleep (${safeSuspendedMs}ms, online=${isOnline}); refreshing status and re-verifying exit safety`,
      );
      publishWindowVisibility();
      void evalInWorkbench(`window.__cageLastSuspendedMs = ${safeSuspendedMs}; ${SYSTEM_WAKE_SCRIPT}`);
    };

    wakeTimer = setTimeout(runCheck, WAKE_ONLINE_BACKOFF_MS[attempt++]);
    wakeTimer.unref?.();
  };

  powerMonitor.on("suspend", () => {
    suspendedAt = Date.now();
    clearTimeout(wakeTimer);
    recordNativeDiagnostic("System suspending; severing isolated browser connections");
    void browserManager?.onHostPowerSuspend();
  });

  powerMonitor.on("resume", () => {
    const elapsed = suspendedAt > 0 ? Math.max(0, Date.now() - suspendedAt) : 0;
    suspendedAt = 0;
    scheduleWakeRecheck(elapsed);
  });

  powerMonitor.on("lock-screen", () => {
    screenLockedAt = Date.now();
  });

  powerMonitor.on("unlock-screen", () => {
    const elapsed = screenLockedAt > 0 ? Math.max(0, Date.now() - screenLockedAt) : 0;
    screenLockedAt = 0;
    if (elapsed >= UNLOCK_RECHECK_THRESHOLD_MS) {
      scheduleWakeRecheck(elapsed);
    }
  });

  screen.on("display-metrics-changed", () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFullScreen()) {
      mainWindow.setBounds(clampBoundsToDisplays(mainWindow.getBounds()));
    }
  });

  createMainWindow();
  rebuildMenus();
  await bootstrap();
});
