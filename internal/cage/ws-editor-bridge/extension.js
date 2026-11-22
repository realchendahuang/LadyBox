"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const MAX_LINE_BYTES = 64 * 1024;
const SESSION_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

function normalizeFolder(folder) {
  if (!folder || typeof folder !== "string") return "";
  let clean = path.posix.normalize(folder.trim());
  if (clean.length > 1 && clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  return clean;
}

function socketBasename(folder) {
  const norm = normalizeFolder(folder);
  if (!norm) return "default.sock";
  const digest = crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
  return `folder-${digest}.sock`;
}

function readModeFile(modePath) {
  try {
    const data = JSON.parse(fs.readFileSync(modePath, "utf8"));
    return data && data.mode === "ide" ? "ide" : "pure";
  } catch {
    return "pure";
  }
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tempPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.chmodSync(tempPath, 0o600);
  fs.renameSync(tempPath, filePath);
}

function updateLatestSymlink(runtimeDir, targetBasename) {
  const linkPath = path.join(runtimeDir, "latest.sock");
  const tempLink = path.join(runtimeDir, `.latest-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  try {
    fs.symlinkSync(targetBasename, tempLink);
    fs.renameSync(tempLink, linkPath);
  } catch {
    try {
      fs.unlinkSync(tempLink);
    } catch {
      // ignore cleanup failure
    }
  }
}

async function safeExecuteCommand(vscode, command, ...args) {
  if (!vscode?.commands?.executeCommand) return undefined;
  try {
    return await vscode.commands.executeCommand(command, ...args);
  } catch {
    return undefined;
  }
}

async function hasCommand(vscode, command) {
  if (!vscode?.commands?.getCommands) return true;
  try {
    const commands = await vscode.commands.getCommands(true);
    return Array.isArray(commands) && commands.includes(command);
  } catch {
    return false;
  }
}

async function ensureClaudeExtensionActive(vscode) {
  const ext = vscode?.extensions?.getExtension?.("anthropic.claude-code");
  if (!ext) return false;
  if (!ext.isActive && typeof ext.activate === "function") {
    try {
      await ext.activate();
    } catch {
      return false;
    }
  }
  return true;
}

function createCompanion(vscode, options = {}) {
  const runtimeDir = options.runtimeDir || "/run/workbench-ide";
  const folder = normalizeFolder(
    options.folder ?? vscode?.workspace?.workspaceFolders?.[0]?.uri?.fsPath ?? "",
  );
  const modePath = path.join(runtimeDir, "mode.json");
  const baseSock = socketBasename(folder);
  const sockPath = path.join(runtimeDir, baseSock);

  let server = null;
  let currentMode = readModeFile(modePath);

  async function applyLayoutSettings(mode) {
    const cfg = vscode?.workspace?.getConfiguration?.();
    const target = vscode?.ConfigurationTarget?.Global ?? true;
    if (cfg && typeof cfg.update === "function") {
      if (mode === "pure") {
        await cfg.update("workbench.activityBar.location", "hidden", target);
        await cfg.update("workbench.statusBar.visible", false, target);
        await cfg.update("workbench.editor.showTabs", "single", target);
        await cfg.update("breadcrumbs.enabled", false, target);
        await cfg.update("window.menuBarVisibility", "hidden", target);
      } else {
        await cfg.update("workbench.activityBar.location", "default", target);
        await cfg.update("workbench.statusBar.visible", true, target);
        await cfg.update("workbench.editor.showTabs", "multiple", target);
        await cfg.update("breadcrumbs.enabled", true, target);
      }
    }
    if (mode === "pure") {
      await safeExecuteCommand(vscode, "workbench.action.closeSidebar");
      await safeExecuteCommand(vscode, "workbench.action.closePanel");
      await safeExecuteCommand(vscode, "workbench.action.closeAuxiliaryBar");
    } else {
      await safeExecuteCommand(vscode, "workbench.view.explorer");
    }
  }

  async function openClaudeEditor(sessionId, prompt) {
    await ensureClaudeExtensionActive(vscode);
    const args = [];
    if (sessionId !== undefined || prompt !== undefined) {
      args.push(sessionId);
    }
    if (prompt !== undefined) {
      args.push(prompt);
    }
    if (await hasCommand(vscode, "claude-vscode.editor.open")) {
      await safeExecuteCommand(vscode, "claude-vscode.editor.open", ...args);
      return true;
    }
    return false;
  }

  async function handleMethod(method, params) {
    switch (method) {
      case "ping":
        return {
          ok: true,
          pid: process.pid,
          folder,
          mode: currentMode,
          socket: sockPath,
        };

      case "openSession": {
        const sessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
        if (!SESSION_ID_RE.test(sessionId)) {
          return { ok: false, error: "invalid_session_id" };
        }
        const prompt =
          typeof params?.prompt === "string" && params.prompt.length > 0
            ? params.prompt
            : undefined;
        const invoked = await openClaudeEditor(sessionId, prompt);
        if (!invoked) {
          return { ok: false, error: "claude_extension_unavailable" };
        }
        return { ok: true, sessionId };
      }

      case "newSession": {
        const prompt =
          typeof params?.prompt === "string" && params.prompt.length > 0
            ? params.prompt
            : undefined;
        await ensureClaudeExtensionActive(vscode);
        if (!prompt && (await hasCommand(vscode, "claude-vscode.newConversation"))) {
          await safeExecuteCommand(vscode, "claude-vscode.newConversation");
          return { ok: true };
        }
        const invoked = await openClaudeEditor(undefined, prompt);
        if (!invoked) {
          return { ok: false, error: "claude_extension_unavailable" };
        }
        return { ok: true };
      }

      case "setLayoutMode": {
        const mode = params?.mode;
        if (mode !== "pure" && mode !== "ide") {
          return { ok: false, error: "invalid_mode" };
        }
        currentMode = mode;
        writeJsonAtomic(modePath, { mode });
        await applyLayoutSettings(mode);
        return { ok: true, mode };
      }

      case "syncTheme": {
        const variant = params?.variant === "light" ? "light" : params?.variant === "dark" ? "dark" : "";
        if (!variant) {
          return { ok: false, error: "invalid_variant" };
        }
        const fallbackTheme = variant === "light" ? "Default Light Modern" : "Default Dark Modern";
        const requestedTheme =
          typeof params?.colorTheme === "string" &&
          params.colorTheme.trim().length > 0 &&
          params.colorTheme.trim().length <= 128
            ? params.colorTheme.trim()
            : fallbackTheme;
        const cfg = vscode?.workspace?.getConfiguration?.();
        const target = vscode?.ConfigurationTarget?.Global ?? true;
        if (cfg && typeof cfg.update === "function") {
          await cfg.update("workbench.colorTheme", requestedTheme, target);
        }
        return { ok: true, variant, colorTheme: requestedTheme };
      }

      case "getActiveContext": {
        const activeFile = vscode?.window?.activeTextEditor?.document?.uri?.fsPath || "";
        const hasClaudeExtension =
          Boolean(vscode?.extensions?.getExtension?.("anthropic.claude-code")) ||
          (await hasCommand(vscode, "claude-vscode.editor.open"));
        return {
          ok: true,
          folder,
          activeFile,
          mode: currentMode,
          hasClaudeExtension,
        };
      }

      default:
        return { ok: false, error: "unknown_method" };
    }
  }

  async function processLine(line) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return { ok: false, error: "invalid_json" };
    }
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      return { ok: false, error: "invalid_request" };
    }
    const id = typeof request.id === "string" || typeof request.id === "number" ? request.id : undefined;
    const method = typeof request.method === "string" ? request.method : "";
    const result = await handleMethod(method, request.params || {});
    return id !== undefined ? { id, ...result } : result;
  }

  async function start() {
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(runtimeDir, 0o700);
    try {
      if (fs.existsSync(sockPath)) {
        fs.unlinkSync(sockPath);
      }
    } catch {
      // ignore missing/locked cleanup error before bind attempt
    }

    await new Promise((resolve, reject) => {
      const srv = net.createServer((socket) => {
        let buffer = Buffer.alloc(0);
        let processing = Promise.resolve();

        socket.on("data", (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length > MAX_LINE_BYTES * 2) {
            socket.end(`${JSON.stringify({ ok: false, error: "payload_too_large" })}\n`);
            buffer = Buffer.alloc(0);
            return;
          }
          while (true) {
            const newlineIdx = buffer.indexOf(0x0a);
            if (newlineIdx === -1) break;
            const rawLine = buffer.subarray(0, newlineIdx);
            buffer = buffer.subarray(newlineIdx + 1);
            if (rawLine.length > MAX_LINE_BYTES) {
              socket.write(`${JSON.stringify({ ok: false, error: "payload_too_large" })}\n`);
              continue;
            }
            const text = rawLine.toString("utf8").trim();
            if (!text) continue;
            processing = processing.then(async () => {
              const reply = await processLine(text);
              if (!socket.destroyed) {
                socket.write(`${JSON.stringify(reply)}\n`);
              }
            });
          }
        });

        socket.on("error", () => {});
      });

      srv.once("error", reject);
      srv.listen(sockPath, () => {
        srv.removeListener("error", reject);
        fs.chmodSync(sockPath, 0o600);
        updateLatestSymlink(runtimeDir, baseSock);
        server = srv;
        resolve();
      });
    });

    if (currentMode === "pure") {
      await safeExecuteCommand(vscode, "workbench.action.closeSidebar");
      await safeExecuteCommand(vscode, "workbench.action.closePanel");
      await safeExecuteCommand(vscode, "workbench.action.closeAuxiliaryBar");
    }
    await openClaudeEditor(undefined, undefined);
  }

  async function stop() {
    if (server) {
      const closing = server;
      server = null;
      await new Promise((resolve) => closing.close(() => resolve()));
    }
    try {
      if (fs.existsSync(sockPath)) {
        fs.unlinkSync(sockPath);
      }
    } catch {
      // best-effort cleanup
    }
  }

  return {
    sockPath,
    start,
    stop,
    handleMethod,
  };
}

let activeCompanion = null;

async function activate(context) {
  let vscode = null;
  try {
    vscode = require("vscode");
  } catch {
    vscode = null;
  }
  activeCompanion = createCompanion(vscode);
  await activeCompanion.start();
  if (context && Array.isArray(context.subscriptions)) {
    context.subscriptions.push({
      dispose: () => {
        void deactivate();
      },
    });
  }
}

async function deactivate() {
  if (activeCompanion) {
    const current = activeCompanion;
    activeCompanion = null;
    await current.stop();
  }
}

module.exports = {
  activate,
  deactivate,
  createCompanion,
  normalizeFolder,
  socketBasename,
};
