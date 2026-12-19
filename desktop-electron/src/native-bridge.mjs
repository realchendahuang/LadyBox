import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { applyQuarantineAttr, copyQuarantinedFileAtomic } from "./downloads.mjs";
import {
  fileCommandProtectsQuit,
  isControlledMainFrameURL,
  parseHexColor,
  sanitizedConnectionID,
  validatedConnectionID,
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

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const TERMINAL_ID_RE = /^[a-f0-9]{16}$/;
const RELEASE_TAG_RE =
  /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const MAX_UPLOAD_FILES = 100;
const MAX_UPLOAD_FILE_SIZE = 2 * 1024 * 1024 * 1024;
const MAX_CLIPBOARD_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_CLIPBOARD_IMAGE_PIXELS = 40_000_000;
const MAX_THEME_BYTES = 256 * 1024;
const DEFAULT_LIGHT_BACKGROUND = "#fdfdfc";
const DEFAULT_DARK_BACKGROUND = "#101010";

export function resolveCageBinary({
  electron = defaultElectron,
  env = process.env,
  resourcesPath = process.resourcesPath || "",
  exists = existsSync,
} = {}) {
  const isPackaged = Boolean(electron?.app?.isPackaged);
  if (!isPackaged && env?.CAGE_BINARY && exists(env.CAGE_BINARY)) {
    return env.CAGE_BINARY;
  }
  if (resourcesPath) {
    const bundled = join(resourcesPath, "cage");
    if (exists(bundled)) return bundled;
  }
  if (!isPackaged) {
    const devBin = resolve(import.meta.dirname, "../../_output/bin/cage");
    if (exists(devBin)) return devBin;
  }
  return "";
}

export function recordNativeDiagnostic(message) {
  const bin = resolveCageBinary();
  if (!bin) return;
  try {
    const child = spawn(bin, ["diagnostic-event"], { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => {});
    child.stdin.end(JSON.stringify({ source: "native", message: String(message || "").slice(0, 4096) }));
  } catch {}
}

async function readPasteboardFilePaths(clipboard = defaultElectron?.clipboard) {
  if (process.platform !== "darwin" || !clipboard) return [];
  try {
    const buf = clipboard.readBuffer("NSFilenamesPboardType");
    if (!buf || buf.length === 0) return [];
    const { stdout } = await new Promise((resolvePromise, rejectPromise) => {
      const proc = execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], {
        maxBuffer: 2 << 20,
        timeout: 3000,
      }, (err, stdoutStr) => {
        if (err) rejectPromise(err);
        else resolvePromise({ stdout: stdoutStr });
      });
      proc.stdin?.end(buf);
    });
    const parsed = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === "string" && p.length > 0) : [];
  } catch {
    return [];
  }
}

function writePasteboardFilePaths(paths, clipboard = defaultElectron?.clipboard) {
  if (process.platform !== "darwin" || !clipboard || !Array.isArray(paths) || !paths.length) return false;
  try {
    const escapeXml = (s) =>
      String(s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
    const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><array>${paths
      .map((p) => `<string>${escapeXml(p)}</string>`)
      .join("")}</array></plist>\n`;
    clipboard.clear();
    clipboard.writeBuffer("NSFilenamesPboardType", Buffer.from(plist, "utf8"));
    return true;
  } catch {
    return false;
  }
}

export class ActiveProcessTracker {
  constructor() {
    this.entries = new Map();
    this.terminated = false;
  }

  register(proc, protectsQuit) {
    if (this.terminated) return null;
    const id = randomUUID();
    this.entries.set(id, { proc, protectsQuit: Boolean(protectsQuit) });
    return id;
  }

  unregister(id) {
    this.entries.delete(id);
  }

  get quitProtectingCount() {
    let n = 0;
    for (const entry of this.entries.values()) {
      if (entry.protectsQuit && entry.proc.exitCode === null && !entry.proc.killed) {
        n++;
      }
    }
    return n;
  }

  terminateAll(markTerminated = true) {
    if (markTerminated) this.terminated = true;
    const procs = [...this.entries.values()].map((e) => e.proc);
    this.entries.clear();
    for (const proc of procs) {
      try {
        proc.kill("SIGTERM");
        setTimeout(() => {
          try {
            if (proc.exitCode === null) proc.kill("SIGKILL");
          } catch {}
        }, 2000).unref?.();
      } catch {}
    }
  }
}

export class NativeBridgeController {
  constructor({
    stateDir,
    getMainWindow,
    getExpectedPort,
    getControllerNeedsUpdate,
    browserManager,
    appUpdater,
    onWorkbenchReady,
    onAppearanceChanged,
    onRefreshSession,
    onReconnect,
    onQuitNow,
    onShowMainWindow,
    electron = defaultElectron,
    applyQuarantine = applyQuarantineAttr,
  }) {
    this.electron = electron;
    this.applyQuarantine = applyQuarantine;
    this.stateDir = stateDir;
    this.appearanceFile = join(stateDir, "desktop-appearance.json");
    this.getMainWindow = getMainWindow;
    this.getExpectedPort = getExpectedPort;
    this.getControllerNeedsUpdate = getControllerNeedsUpdate;
    this.browserManager = browserManager;
    this.appUpdater = appUpdater;
    this.onWorkbenchReady = onWorkbenchReady;
    this.onAppearanceChanged = onAppearanceChanged;
    this.onRefreshSession = onRefreshSession;
    this.onReconnect = onReconnect;
    this.onQuitNow = onQuitNow;
    this.onShowMainWindow = onShowMainWindow;

    this.activeConnectionId = "local";
    this.nativeFilePanelOpen = false;
    this.fileSelections = new Map();
    this.fileCommandTracker = new ActiveProcessTracker();
    this.activeNotifications = new Set();

    // Clipboard sync state
    this.clipboardGeneration = 0;
    this.clipboardRevisionCounter = 1;
    this.lastClipboardDigest = "";
  }

  loadSavedAppearance() {
    try {
      if (existsSync(this.appearanceFile)) {
        return JSON.parse(readFileSync(this.appearanceFile, "utf8"));
      }
    } catch {}
    return {
      mode: "system",
      translucent: true,
      lightBackground: DEFAULT_LIGHT_BACKGROUND,
      darkBackground: DEFAULT_DARK_BACKGROUND,
    };
  }

  saveAppearance(stored) {
    try {
      writeFileSync(this.appearanceFile, JSON.stringify(stored), { mode: 0o600 });
    } catch {}
  }

  setConnectionId(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed || trimmed === "disconnected") {
      this.activeConnectionId = "local";
    } else {
      const valid = validatedConnectionID(trimmed);
      if (valid) this.activeConnectionId = valid;
    }
  }

  _computeClipboardRevision() {
    const clipboard = this.electron?.clipboard;
    const h = createHash("sha256");
    try {
      const filesBuf =
        process.platform === "darwin" && clipboard ? clipboard.readBuffer("NSFilenamesPboardType") : Buffer.alloc(0);
      if (filesBuf && filesBuf.length > 0) {
        h.update("files:");
        h.update(filesBuf);
      } else {
        const img = clipboard?.readImage?.();
        if (img && !img.isEmpty()) {
          h.update("img:");
          h.update(img.toBitmap().subarray(0, 4096));
          h.update(String(img.getSize().width) + "x" + String(img.getSize().height));
        } else {
          h.update("text:");
          h.update(clipboard?.readText?.() || "");
        }
      }
    } catch {}
    const digest = h.digest("hex");
    if (digest !== this.lastClipboardDigest) {
      this.lastClipboardDigest = digest;
      this.clipboardRevisionCounter += 1;
    }
    return this.clipboardRevisionCounter;
  }

  runFileCommand(args, { replyLimit = 65536, timeoutMs = 1800_000 } = {}) {
    const bin = resolveCageBinary();
    if (!bin) {
      return Promise.reject(new Error("无法找到文件传递组件"));
    }
    const protectsQuit = fileCommandProtectsQuit(args);
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(bin, args, { stdio: ["ignore", "pipe", "ignore"] });
      const trackedId = this.fileCommandTracker.register(child, protectsQuit);
      if (!trackedId) {
        try {
          child.kill("SIGTERM");
        } catch {}
        rejectPromise(new Error("应用正在退出"));
        return;
      }

      const chunks = [];
      let total = 0;
      let overflow = false;
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        total += chunk.length;
        if (total <= replyLimit) {
          chunks.push(chunk);
        } else {
          overflow = true;
        }
      });

      child.once("error", (err) => {
        clearTimeout(timer);
        this.fileCommandTracker.unregister(trackedId);
        rejectPromise(err);
      });

      child.once("close", (code) => {
        clearTimeout(timer);
        this.fileCommandTracker.unregister(trackedId);
        if (overflow) {
          rejectPromise(new Error("文件操作未返回有效结果"));
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (code === 0) resolvePromise(parsed);
          else rejectPromise(new Error(parsed?.message || "文件操作失败"));
        } catch {
          rejectPromise(new Error("文件操作未返回有效结果"));
        }
      });
    });
  }

  _rememberFiles(filePaths) {
    if (!Array.isArray(filePaths) || filePaths.length === 0 || filePaths.length > MAX_UPLOAD_FILES) {
      throw new Error("请选择 1 至 100 个文件");
    }
    for (const p of filePaths) {
      const lst = lstatSync(p);
      if (!lst.isFile() || lst.isSymbolicLink()) {
        throw new Error("请选择普通文件，暂不支持文件夹或链接");
      }
      if (lst.size > MAX_UPLOAD_FILE_SIZE) {
        throw new Error("每个文件不能超过 2 GB");
      }
    }
    const now = Date.now();
    for (const [key, entry] of this.fileSelections.entries()) {
      if (entry.expires <= now) this.fileSelections.delete(key);
    }
    if (this.fileSelections.size >= 16) {
      const oldestKey = this.fileSelections.keys().next().value;
      if (oldestKey) this.fileSelections.delete(oldestKey);
    }
    const id = randomUUID();
    this.fileSelections.set(id, { paths: filePaths, expires: now + 600_000 });
    return { fileSelection: id, count: filePaths.length };
  }

  async _withNativePanel(fn) {
    if (this.nativeFilePanelOpen) {
      throw new Error("请先完成当前文件窗口");
    }
    this.nativeFilePanelOpen = true;
    // Temporarily mask embedded WebContentsView while native OS modal sheet is open.
    const wasMasked = this.browserManager?.masked;
    if (this.browserManager && !wasMasked) {
      await this.browserManager.setMasked(true, { captureSnapshot: false }).catch(() => {});
    }
    try {
      return await fn();
    } finally {
      this.nativeFilePanelOpen = false;
      if (this.browserManager && !wasMasked) {
        await this.browserManager.setMasked(false).catch(() => {});
      }
    }
  }

  async exportDiagnosticsInteractive() {
    const { dialog, shell } = this.electron || {};
    const win = this.getMainWindow?.();
    if (!win || win.isDestroyed() || !dialog) return;
    const result = await this._withNativePanel(() =>
      dialog.showSaveDialog(win, {
        title: "导出诊断包",
        defaultPath: "ladybox-diagnostics.zip",
        filters: [{ name: "ZIP Archive", extensions: ["zip"] }],
      }),
    );
    if (result.canceled || !result.filePath) return;
    const conn = sanitizedConnectionID(this.activeConnectionId);
    try {
      await this.runFileCommand(["diagnostics", "--json", "--connection", conn, result.filePath]);
      const choice = await dialog.showMessageBox(win, {
        type: "info",
        title: "诊断包已导出",
        message: "诊断包已导出",
        detail: `已保存到 ${basename(result.filePath)}，不包含敏感密钥。`,
        buttons: ["在访达中显示", "好"],
        defaultId: 1,
      });
      if (choice.response === 0) {
        shell.showItemInFolder(result.filePath);
      }
    } catch (error) {
      await dialog.showMessageBox(win, {
        type: "warning",
        title: "未能导出诊断包",
        message: "未能导出诊断包",
        detail: error?.message || "导出失败",
        buttons: ["好"],
      });
    }
  }

  async handle(event, body) {
    const expectedPort = this.getExpectedPort?.() || 0;
    const isMainFrame = Boolean(
      event?.senderFrame && event?.sender?.mainFrame && event.senderFrame === event.sender.mainFrame,
    );
    const senderUrl = event?.senderFrame?.url || "";
    if (!isMainFrame || !isControlledMainFrameURL(senderUrl, expectedPort) || !body || typeof body !== "object") {
      throw new Error("请求来源无效");
    }
    const action = body.action;
    if (typeof action !== "string") {
      throw new Error("请求来源无效");
    }
    if (typeof body.connection_id === "string") {
      const valid = validatedConnectionID(body.connection_id);
      if (valid) this.activeConnectionId = valid;
    }

    const win = this.getMainWindow?.();
    const conn = sanitizedConnectionID(body.connection_id ?? this.activeConnectionId);
    const { clipboard, dialog, nativeImage, shell } = this.electron || {};

    switch (action) {
      case "remoteInput":
        return { available: false };

      case "exportDiagnostics": {
        const res = await this._withNativePanel(() =>
          dialog.showSaveDialog(win, {
            title: "导出诊断包",
            defaultPath: "ladybox-diagnostics.zip",
            filters: [{ name: "ZIP Archive", extensions: ["zip"] }],
          }),
        );
        if (res.canceled || !res.filePath) return { canceled: true };
        return this.runFileCommand(["diagnostics", "--json", "--connection", conn, res.filePath]);
      }

      case "workbenchReady":
        if (this.getControllerNeedsUpdate?.()) {
          throw new Error("后台版本尚未同步，更新未完成");
        }
        this.appUpdater?.markLaunchReady();
        this.onWorkbenchReady?.();
        return true;

      case "appReference": {
        let path = null;
        if (body.kind === "source") {
          if (body.tag !== undefined) throw new Error("未知的项目页面");
          path = "commits/main";
        } else if (body.kind === "releases") {
          if (body.tag !== undefined && body.tag !== "") {
            if (typeof body.tag !== "string" || !RELEASE_TAG_RE.test(body.tag.trim())) {
              throw new Error("发行版本标识无效");
            }
            path = `releases/tag/${body.tag.trim()}`;
          } else {
            path = "releases";
          }
        }
        if (!path) throw new Error("未知的项目页面");
        await shell.openExternal(`https://github.com/realchendahuang/LadyBox/${path}`);
        return true;
      }

      case "appUpdate":
        if (!["status", "check", "install", "cancel"].includes(body.operation)) {
          throw new Error("更新操作无效");
        }
        return this.appUpdater.handle(body.operation, { manual: body.manual === true });

      case "appearance": {
        const mode = body.mode;
        const background = body.background;
        if (!["system", "light", "dark"].includes(mode) || !parseHexColor(background)) {
          throw new Error("外观参数无效");
        }
        const stored = this.loadSavedAppearance();
        const translucent = Boolean(body.translucent);
        const parsed = parseHexColor(background);
        const variant =
          body.variant === "dark" || body.variant === "light"
            ? body.variant
            : mode === "dark"
              ? "dark"
              : mode === "light"
                ? "light"
                : parsed?.isDark
                  ? "dark"
                  : "light";
        stored.mode = mode;
        stored.background = background;
        stored.translucent = translucent;
        if (variant === "dark") {
          stored.darkBackground = background;
          stored.lightBackground = stored.lightBackground || DEFAULT_LIGHT_BACKGROUND;
        } else {
          stored.lightBackground = background;
          stored.darkBackground = stored.darkBackground || DEFAULT_DARK_BACKGROUND;
        }
        this.saveAppearance(stored);
        this.onAppearanceChanged?.(stored);
        return true;
      }

      case "clipboardRead":
        return clipboard.readText() || "";

      case "clipboardWrite":
        if (typeof body.text !== "string") throw new Error("缺少文本");
        clipboard.writeText(body.text);
        this._computeClipboardRevision();
        return true;

      case "clipboardRevision":
        return this._computeClipboardRevision();

      case "clipboardSyncCancel":
        this.clipboardGeneration += 1;
        return true;

      case "clipboardSyncRelease":
        if (typeof body.files !== "string" || !UUID_RE.test(body.files)) {
          throw new Error("剪贴板文件标识无效");
        }
        return this.runFileCommand(["clipboard-files", "--json", "--connection", conn, "release", body.files]);

      case "clipboardSyncRead": {
        const revision = this._computeClipboardRevision();
        const filePaths = await readPasteboardFilePaths(clipboard);
        if (filePaths.length > 0) {
          const gen = this.clipboardGeneration;
          const payload = await this.runFileCommand([
            "clipboard-files",
            "--json",
            "--connection",
            conn,
            "send",
            ...filePaths,
          ]);
          if ((gen !== this.clipboardGeneration || this._computeClipboardRevision() !== revision) && payload?.files) {
            void this.runFileCommand([
              "clipboard-files",
              "--json",
              "--connection",
              conn,
              "release",
              payload.files,
            ]).catch(() => {});
          }
          return { ...payload, revision };
        }
        const img = clipboard.readImage();
        if (img && !img.isEmpty()) {
          const size = img.getSize();
          const png = img.toPNG();
          if (size.width <= 0 || size.height <= 0 || size.width * size.height > MAX_CLIPBOARD_IMAGE_PIXELS || png.length > MAX_CLIPBOARD_IMAGE_BYTES) {
            throw new Error("图片不能超过 20 MB 或 4000 万像素");
          }
          return { revision, png: png.toString("base64") };
        }
        return { revision, text: clipboard.readText() || "" };
      }

      case "clipboardSyncWrite": {
        const gen = this.clipboardGeneration;
        const expectedRev = Number.isInteger(body.revision) ? body.revision : null;
        if (typeof body.files === "string" && UUID_RE.test(body.files)) {
          const res = await this.runFileCommand([
            "clipboard-files",
            "--json",
            "--connection",
            conn,
            "receive",
            body.files,
          ]);
          const paths = Array.isArray(res?.paths) ? res.paths : null;
          if (!paths) throw new Error("剪贴板文件读取失败");
          if (gen !== this.clipboardGeneration || (expectedRev !== null && this._computeClipboardRevision() !== expectedRev)) {
            return { superseded: true, revision: this._computeClipboardRevision() };
          }
          if (!writePasteboardFilePaths(paths, clipboard)) throw new Error("剪贴板写入失败");
          return { revision: this._computeClipboardRevision() };
        }
        if (gen !== this.clipboardGeneration || (expectedRev !== null && this._computeClipboardRevision() !== expectedRev)) {
          return { superseded: true, revision: this._computeClipboardRevision() };
        }
        if (typeof body.png === "string") {
          const buf = Buffer.from(body.png, "base64");
          if (buf.length > MAX_CLIPBOARD_IMAGE_BYTES) throw new Error("剪贴板内容格式或大小无效");
          const img = nativeImage.createFromBuffer(buf);
          const sz = img.getSize();
          if (img.isEmpty() || sz.width * sz.height > MAX_CLIPBOARD_IMAGE_PIXELS) {
            throw new Error("剪贴板内容格式或大小无效");
          }
          clipboard.writeImage(img);
        } else if (typeof body.text === "string" && Buffer.byteLength(body.text, "utf8") <= 2 * 1024 * 1024) {
          clipboard.writeText(body.text);
        } else {
          throw new Error("剪贴板内容格式或大小无效");
        }
        return { revision: this._computeClipboardRevision() };
      }

      case "clipboardReadContent": {
        const filePaths = await readPasteboardFilePaths(clipboard);
        if (filePaths.length > 0) {
          return this._rememberFiles(filePaths);
        }
        const img = clipboard.readImage();
        if (img && !img.isEmpty()) {
          const size = img.getSize();
          const png = img.toPNG();
          if (size.width <= 0 || size.height <= 0 || size.width * size.height > MAX_CLIPBOARD_IMAGE_PIXELS || png.length > MAX_CLIPBOARD_IMAGE_BYTES) {
            throw new Error("图片不能超过 20 MB 或 4000 万像素");
          }
          return { png: png.toString("base64") };
        }
        return { text: clipboard.readText() || "" };
      }

      case "chooseUploadFiles": {
        const res = await this._withNativePanel(() =>
          dialog.showOpenDialog(win, {
            title: "选择本机文件",
            buttonLabel: "选择",
            properties: body.multiple ? ["openFile", "multiSelections"] : ["openFile"],
          }),
        );
        if (res.canceled || !res.filePaths.length) return { canceled: true };
        return this._rememberFiles(res.filePaths);
      }

      case "uploadHostFiles": {
        const { selection, target, id } = body;
        if (
          typeof selection !== "string" ||
          !["browser", "desktop", "terminal"].includes(target) ||
          typeof id !== "string" ||
          (target === "terminal" ? !TERMINAL_ID_RE.test(id) : !UUID_RE.test(id))
        ) {
          throw new Error("文件选择已过期，请重新复制或选择文件");
        }
        const entry = this.fileSelections.get(selection);
        this.fileSelections.delete(selection);
        if (!entry || entry.expires <= Date.now()) {
          throw new Error("文件选择已过期，请重新复制或选择文件");
        }
        return this.runFileCommand(["upload-files", "--json", "--connection", conn, target, id, ...entry.paths]);
      }

      case "saveBrowserDownload": {
        const id = body.id;
        if (typeof id !== "string" || !UUID_RE.test(id)) {
          throw new Error("下载标识无效");
        }
        const res = await this._withNativePanel(() =>
          dialog.showSaveDialog(win, {
            title: "将下载另存为到本机",
            buttonLabel: "保存",
            defaultPath: basename(String(body.name || "download")),
          }),
        );
        if (res.canceled || !res.filePath) return { canceled: true };
        try {
          return await this.runFileCommand([
            "browser-file",
            "--json",
            "--connection",
            conn,
            "save",
            id,
            res.filePath,
          ]);
        } catch (err) {
          // Fallback to host download manager staging if record lives locally in Electron.
          const src = this.browserManager?.downloads?.sourceFile?.(id);
          if (src) {
            copyQuarantinedFileAtomic(src, res.filePath, { applyQuarantine: this.applyQuarantine });
            return { ok: true, path: res.filePath };
          }
          throw err;
        }
      }

      case "browserDownloadAction": {
        const { id, operation } = body;
        if (typeof id !== "string" || !UUID_RE.test(id) || !["open", "reveal", "save"].includes(operation)) {
          throw new Error("下载操作无效");
        }
        if (operation === "save") {
          return this.handle(event, { ...body, action: "saveBrowserDownload" });
        }
        try {
          return await this.runFileCommand(["browser-file", "--json", "--connection", conn, operation, id]);
        } catch (err) {
          const rec = this.browserManager?.downloads?.records?.get(id);
          if (rec?.path && existsSync(rec.path)) {
            if (operation === "reveal") shell.showItemInFolder(rec.path);
            else await shell.openPath(rec.path);
            return { ok: true, path: rec.path };
          }
          throw err;
        }
      }

      case "desktopFileAction": {
        if (typeof body.id !== "string" || !UUID_RE.test(body.id)) {
          throw new Error("文件打开标识无效");
        }
        return this.runFileCommand(["desktop-file", "--json", "--connection", conn, body.id]);
      }

      case "importTheme": {
        const res = await this._withNativePanel(() =>
          dialog.showOpenDialog(win, {
            buttonLabel: "导入主题",
            filters: [{ name: "JSON", extensions: ["json"] }],
            properties: ["openFile"],
          }),
        );
        if (res.canceled || !res.filePaths.length) return "";
        const filePath = res.filePaths[0];
        const st = statSync(filePath);
        if (st.size > MAX_THEME_BYTES) {
          throw new Error("请选择不超过 256 KB 的 UTF-8 JSON 主题文件");
        }
        return readFileSync(filePath, "utf8");
      }

      case "exportTheme": {
        if (typeof body.text !== "string" || Buffer.byteLength(body.text, "utf8") > MAX_THEME_BYTES) {
          throw new Error("主题文件格式无效");
        }
        let doc;
        try {
          doc = JSON.parse(body.text);
        } catch {
          throw new Error("主题文件格式无效");
        }
        if (doc?.format !== "cage-theme" || doc?.version !== 1) {
          throw new Error("主题文件格式无效");
        }
        const res = await this._withNativePanel(() =>
          dialog.showSaveDialog(win, {
            buttonLabel: "导出主题",
            defaultPath: basename(String(body.filename || "LadyBox.ladybox-theme.json")),
            filters: [{ name: "JSON", extensions: ["json"] }],
          }),
        );
        if (res.canceled || !res.filePath) return false;
        writeFileSync(res.filePath, body.text, "utf8");
        return true;
      }

      case "chooseFolder": {
        const storage = body.purpose === "environmentStorage";
        const res = await this._withNativePanel(() =>
          dialog.showOpenDialog(win, {
            buttonLabel: storage ? "选择文件夹" : "共享此项目",
            message: storage
              ? "请选择用于保存镜像和虚拟磁盘的空文件夹。"
              : "仅此文件夹会与 LadyBox 共享。请选择具体项目。",
            properties: ["openDirectory", "createDirectory"],
          }),
        );
        if (res.canceled || !res.filePaths.length) return "";
        return res.filePaths[0];
      }

      case "refreshSession":
        return this.onRefreshSession?.();

      case "reconnect":
        this.onReconnect?.();
        return true;

      case "quitNow":
        this.onQuitNow?.();
        return true;

      case "notify": {
        if (
          typeof body.id !== "string" ||
          typeof body.title !== "string" ||
          typeof body.body !== "string"
        ) {
          throw new Error("通知参数无效");
        }
        const id = body.id.trim().slice(0, 128);
        const title = body.title.trim().slice(0, 256);
        const messageBody = body.body.slice(0, 1024);
        if (!id || !title) {
          throw new Error("通知参数无效");
        }
        const project = typeof body.project === "string" ? body.project.trim() : "";
        const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";

        const NotificationCtor = this.electron?.Notification;
        if (NotificationCtor && NotificationCtor.isSupported?.()) {
          if (this.activeNotifications.size >= 32) {
            const oldest = this.activeNotifications.values().next().value;
            if (oldest) this.activeNotifications.delete(oldest);
          }
          const notif = new NotificationCtor({ title, body: messageBody });
          this.activeNotifications.add(notif);
          notif.on?.("close", () => {
            this.activeNotifications.delete(notif);
          });
          notif.on?.("click", () => {
            this.activeNotifications.delete(notif);
            if (this.onShowMainWindow) {
              this.onShowMainWindow();
            } else {
              const targetWin = this.getMainWindow?.();
              if (targetWin && !targetWin.isDestroyed?.()) {
                if (targetWin.isMinimized?.()) targetWin.restore?.();
                targetWin.show?.();
                targetWin.focus?.();
              }
              this.electron?.app?.focus?.({ steal: true });
            }
            if (project || sessionId) {
              const targetWin = this.getMainWindow?.();
              const currentPort = this.getExpectedPort?.() || 0;
              const currentUrl = targetWin?.webContents?.getURL?.() || "";
              if (
                targetWin &&
                !targetWin.isDestroyed?.() &&
                isControlledMainFrameURL(currentUrl, currentPort)
              ) {
                const detail = {};
                if (project) detail.project = project;
                if (sessionId) detail.sessionId = sessionId;
                const safeJSON = JSON.stringify(detail)
                  .replace(/\u2028/g, "\\u2028")
                  .replace(/\u2029/g, "\\u2029");
                void targetWin.webContents
                  .executeJavaScript(
                    `window.dispatchEvent(new CustomEvent("ladybox:notification-click", { detail: ${safeJSON} }));`,
                  )
                  .catch(() => {});
              }
            }
          });
          notif.show();
        }
        return true;
      }

      default:
        throw new Error("未知操作");
    }
  }
}

export function resolveInitialWindowAppearance(
  appearance,
  nativeTheme = defaultElectron?.nativeTheme,
) {
  const mode = ["system", "light", "dark"].includes(appearance?.mode) ? appearance.mode : "system";
  if (nativeTheme) {
    nativeTheme.themeSource = mode;
  }
  const translucent = appearance?.translucent !== false;
  const lightHex = parseHexColor(appearance?.lightBackground)?.hex || DEFAULT_LIGHT_BACKGROUND;
  const darkHex = parseHexColor(appearance?.darkBackground)?.hex || DEFAULT_DARK_BACKGROUND;
  const effectiveDark =
    mode === "dark" || (mode === "system" && Boolean(nativeTheme?.shouldUseDarkColors));
  return {
    mode,
    translucent,
    vibrancy: translucent ? "sidebar" : undefined,
    backgroundColor: translucent ? "#00000000" : effectiveDark ? darkHex : lightHex,
  };
}

export function applyWindowAppearance(win, appearance, nativeTheme = defaultElectron?.nativeTheme) {
  if (!win || win.isDestroyed() || !nativeTheme) return;
  const mode = appearance?.mode || "system";
  nativeTheme.themeSource = ["system", "light", "dark"].includes(mode) ? mode : "system";
  const translucent = appearance?.translucent !== false;
  const lightHex = parseHexColor(appearance?.lightBackground)?.hex || DEFAULT_LIGHT_BACKGROUND;
  const darkHex = parseHexColor(appearance?.darkBackground)?.hex || DEFAULT_DARK_BACKGROUND;

  if (translucent) {
    win.setBackgroundColor("#00000000");
    if (process.platform === "darwin") {
      win.setVibrancy("sidebar");
    }
  } else {
    if (process.platform === "darwin") {
      win.setVibrancy(null);
    }
    const effectiveDark =
      mode === "dark" || (mode === "system" && nativeTheme.shouldUseDarkColors);
    win.setBackgroundColor(effectiveDark ? darkHex : lightHex);
  }
}
