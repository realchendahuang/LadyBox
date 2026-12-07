import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
  systemPreferences,
} from "electron";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, join } from "node:path";
import { HostBrowserManager } from "./browser-manager.mjs";
import { HostControlServer } from "./control-server.mjs";
import { setupApplicationMenus } from "./menu.mjs";
import {
  applyWindowAppearance,
  NativeBridgeController,
  recordNativeDiagnostic,
  resolveCageBinary,
  resolveInitialWindowAppearance,
} from "./native-bridge.mjs";
import {
  CHROMIUM_ANTI_LEAK_SWITCHES,
  DEFAULT_PAGE_ZOOM,
  isControlledMainFrameURL,
  isControlledSubframeURL,
  isRoutableExternalURL,
  isSplashPageURL,
  isTrustedMainWindowSender,
  nextPageZoom,
  normalizedWindowTitle,
  resolveDesktopEnvironment,
  sanitizeDownloadName,
} from "./policy.mjs";
import { AppUpdateController } from "./updater.mjs";

// ---- 1. Pin environment & apply mandatory Chromium anti-leak switches BEFORE whenReady() ----
const desktopEnv = resolveDesktopEnvironment();
if (desktopEnv.normalizeHome && desktopEnv.homeDir) {
  process.env.HOME = desktopEnv.homeDir;
}
const configPath = desktopEnv.configPath;
process.env.LADYBOX_CONFIG = configPath;
process.env.AGENT_VM_NOTIFY = "0";

for (const [flag, value] of CHROMIUM_ANTI_LEAK_SWITCHES) {
  if (value !== undefined) {
    app.commandLine.appendSwitch(flag, value);
  } else {
    app.commandLine.appendSwitch(flag);
  }
}

app.setName("LadyBox");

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

// Quit protection state
let allowQuit = false;
let nativeQuitConfirmed = false;
let quitConfirmationInProgress = false;
let quitDispatchTimer = null;
let quitDispatchActive = false;
const activeWorkbenchDownloads = new Set();

const SYSTEM_WAKE_SCRIPT = `(async () => {
  window.dispatchEvent(new Event('cage-system-wake'));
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
    const gateReason = typeof gate?.reason === 'string' ? gate.reason : '';
    const paused = Boolean(safety?.network_paused || status?.network_paused || gateReason.includes('已手动暂停外网'));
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
    const gateMode = gate?.mode || '';
    if (gateMode === 'checking') return;
    const gateUntil = Date.parse(gate?.until || '');
    const gateOpen = gateMode === 'open' && (!Number.isFinite(gateUntil) || gateUntil > Date.now());
    const hasSafetyError = Boolean(safety?.error || status?.network_error);
    if (!gateOpen || hasSafetyError) {
      await fetch('/api/safety/check', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: '{}'
      });
    }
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

async function bootstrap({ options = [], heading, detail } = {}) {
  if (isBootstrapping) return;
  isBootstrapping = true;
  bootstrapGeneration += 1;
  const gen = bootstrapGeneration;
  workbenchReadyReceived = false;
  nativeBridge?.setConnectionId("local");

  const isUpdate = options.includes("--complete-update");
  await showSplashState({
    loading: true,
    title: heading || (isUpdate ? "正在切换到新版后台" : "正在启动 LadyBox"),
    detail:
      detail ||
      (isUpdate
        ? "正在安全停止现有隔离环境并完成更新，项目文件与设置会保留…"
        : "正在连接本机工作台，请稍候…"),
  });

  try {
    const entry = await requestDesktopEntry(options, isUpdate ? 60_000 : 20_000);
    if (bootstrapGeneration !== gen) return;
    isBootstrapping = false;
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
    isBootstrapping = false;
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
    });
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
      const state = appUpdater.handle("check");
      const choice = await dialog.showMessageBox(mainWindow, {
        type: "info",
        title: "软件更新",
        message: `当前运行 LadyBox ${state.currentVersion}`,
        detail:
          state.message ||
          "当前版本请前往 GitHub Releases 下载最新 Apple Silicon macOS 安装包（.dmg）升级，个人数据与虚拟磁盘会完整保留。",
        buttons: ["打开 Releases", "好"],
        defaultId: 1,
        cancelId: 1,
      });
      if (choice.response === 0) {
        void shell.openExternal("https://github.com/realchendahuang/LadyBox/releases");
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
        void bootstrap({ options: ["--complete-update"] });
      }
    },
    onShowMainWindow: () => showMainWindow(),
    onQuitRequest: () => app.quit(),
    getControllerNeedsUpdate: () => controllerNeedsUpdate,
  });
}

// ---- 5. Main Window Creation & Security Policies ----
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

    const stagingDir = join(os.tmpdir(), `ladybox-download-${randomUUID()}`);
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
    const finalize = (state) => {
      activeWorkbenchDownloads.delete(item);
      if (state === "completed") {
        try {
          try {
            renameSync(stagingPath, finalPath);
          } catch {
            copyFileSync(stagingPath, finalPath);
          }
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
            error: "文件写入目标位置失败，请检查目录权限或磁盘空间。",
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
    isBootstrapping = false;

    if (webContentCrashCount <= 1) {
      void bootstrap({
        heading: "页面已自动恢复",
        detail: "正在重新连接本机工作台，您的隔离环境与项目文件未受影响…",
      });
    } else {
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
      // Keep app alive in Dock when closing main window, matching Cage.swift.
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
          void bootstrap();
          break;
        case "existing":
          webContentCrashCount = 0;
          void bootstrap({ options: ["--existing"] });
          break;
        case "completeUpdate":
          void bootstrap({ options: ["--complete-update"] });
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
function hasQuitProtectingWork() {
  return (
    activeWorkbenchDownloads.size > 0 ||
    (browserManager?.downloads?.activeCount || 0) > 0 ||
    (nativeBridge?.fileCommandTracker?.quitProtectingCount || 0) > 0 ||
    Boolean(nativeBridge?.nativeFilePanelOpen)
  );
}

function cleanupAndQuitNow() {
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
  appUpdater?.cancelForTermination();
  app.quit();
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
      details.push("检测到仍有未完成的文件下载、传输任务或系统文件窗口。");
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
  event.preventDefault();
  if (quitDispatchActive) return;
  if (hasQuitProtectingWork() && !nativeQuitConfirmed) {
    void presentNativeQuitConfirmation(false);
    return;
  }
  if (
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
    getMainWindow: () => mainWindow,
    getHostControlPort: () => controlServer?.port || 0,
    onNativeAction: (cmd) => triggerWorkbenchAction(cmd),
    onStateChange: (evt) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("ladybox:browser:stateChange", evt);
      }
    },
  });

  // Defensive web-contents-created hook: ensure any child WebContents created inside an
  // isolated partition immediately inherits CDP emulation overrides (#9).
  app.on("web-contents-created", (_event, wc) => {
    if (wc.session && wc.session !== session.defaultSession) {
      void browserManager.emulation.attach(wc, browserManager.getPolicy()).catch(() => {});
    }
  });

  controlServer = new HostControlServer({ browserManager });
  await controlServer.start();

  appUpdater = new AppUpdateController({
    onChange: (state) => {
      const json = escapeScriptJSON(state);
      void evalInWorkbench(`window.dispatchEvent(new CustomEvent('cage-app-update',{detail:${json}}));`);
      if (state.phase === "ready" && mainWindow && !mainWindow.isFocused() && Notification.isSupported()) {
        new Notification({
          title: "LadyBox 更新已准备就绪",
          body: state.latestVersion
            ? `LadyBox ${state.latestVersion} 已通过签名验证，点击返回窗口确认安装。`
            : "新版本已通过验证，点击返回窗口确认安装。",
        }).show();
      }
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
      void bootstrap();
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
  setupWorkbenchDownloads();

  nativeTheme.on("updated", () => {
    applyWindowAppearance(mainWindow, nativeBridge.loadSavedAppearance());
  });

  powerMonitor.on("resume", () => {
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      recordNativeDiagnostic("System woke from sleep; refreshing status and checking network if configured");
      publishWindowVisibility();
      void evalInWorkbench(SYSTEM_WAKE_SCRIPT);
    }, 1000);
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
