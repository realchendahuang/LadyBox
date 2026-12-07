"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const MAX_LINE_BYTES = 64 * 1024;
const SESSION_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function sanitizeHexColor(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed : "";
}

function sanitizeFontSize(value, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded >= min && rounded <= max ? rounded : null;
}

function sanitizeFontFamily(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length > 200 || /[;{}<>\\()\r\n]/.test(trimmed)) return null;
  let dq = 0;
  let sq = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return null;
    if (code === 34) dq += 1;
    else if (code === 39) sq += 1;
  }
  if (dq % 2 !== 0 || sq % 2 !== 0) return null;
  return trimmed;
}

function sanitizeTypography(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const codeFontSize = sanitizeFontSize(raw.codeFontSize, 10, 24);
  if (codeFontSize !== null) out.codeFontSize = codeFontSize;
  const claudeFontSize = sanitizeFontSize(raw.claudeFontSize, 11, 22);
  if (claudeFontSize !== null) out.claudeFontSize = claudeFontSize;
  if (Object.prototype.hasOwnProperty.call(raw, "codeFontFamily")) {
    const codeFontFamily = sanitizeFontFamily(raw.codeFontFamily);
    if (codeFontFamily !== null) out.codeFontFamily = codeFontFamily;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "claudeFontFamily")) {
    const claudeFontFamily = sanitizeFontFamily(raw.claudeFontFamily);
    if (claudeFontFamily !== null) out.claudeFontFamily = claudeFontFamily;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function buildThemeColorCustomizations(rawColors) {
  if (!rawColors || typeof rawColors !== "object" || Array.isArray(rawColors)) {
    return null;
  }
  const surface = sanitizeHexColor(rawColors.surface ?? rawColors.paper);
  const chrome = sanitizeHexColor(rawColors.chrome ?? rawColors.sidebar);
  const border = sanitizeHexColor(rawColors.border ?? rawColors.line);
  const accent = sanitizeHexColor(rawColors.accent);
  const out = {};
  if (surface) {
    out["editor.background"] = surface;
    out["editorPane.background"] = surface;
    out["tab.activeBackground"] = surface;
    out["panel.background"] = surface;
    out["terminal.background"] = surface;
    out["breadcrumb.background"] = surface;
    out["editorGroupHeader.tabsBackground"] = chrome || surface;
    out["editorGroupHeader.noTabsBackground"] = chrome || surface;
  }
  if (chrome) {
    out["sideBar.background"] = chrome;
    out["sideBarSectionHeader.background"] = chrome;
    out["activityBar.background"] = chrome;
    out["statusBar.background"] = chrome;
    out["titleBar.activeBackground"] = chrome;
    out["titleBar.inactiveBackground"] = chrome;
    out["tab.inactiveBackground"] = chrome;
    out["editorGroupHeader.tabsBackground"] = chrome;
    out["editorGroupHeader.noTabsBackground"] = chrome;
  }
  if (border) {
    out["editorGroup.border"] = border;
    out["sideBar.border"] = border;
    out["activityBar.border"] = border;
    out["panel.border"] = border;
    out["statusBar.border"] = border;
    out["titleBar.border"] = border;
    out["tab.border"] = border;
    out["editorGroupHeader.tabsBorder"] = border;
  }
  if (accent) {
    out.focusBorder = accent;
    out["button.background"] = accent;
    out["tab.activeBorderTop"] = accent;
    out["activityBarBadge.background"] = accent;
    out["progressBar.background"] = accent;
    out["textLink.foreground"] = accent;
    out["textLink.activeForeground"] = accent;
  }
  return Object.keys(out).length > 0 ? out : null;
}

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

function isClaudeTab(tab) {
  if (!tab || typeof tab !== "object") return false;
  const viewType = typeof tab.input?.viewType === "string" ? tab.input.viewType.toLowerCase() : "";
  if (viewType && (viewType.includes("claude") || viewType.includes("anthropic"))) {
    return true;
  }
  const label = typeof tab.label === "string" ? tab.label.trim() : "";
  return /^claude(?:\s+code)?$/i.test(label);
}

function collectClaudeTabEntries(vscode) {
  const tabGroups = vscode?.window?.tabGroups;
  const groups = tabGroups?.all;
  if (!Array.isArray(groups)) return [];
  const activeGroup = tabGroups?.activeTabGroup ?? null;
  const entries = [];
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex];
    if (!group || !Array.isArray(group.tabs)) continue;
    const isActiveGroup = Boolean(
      group.isActive ||
        (activeGroup &&
          (group === activeGroup ||
            (group.viewColumn !== undefined && group.viewColumn === activeGroup.viewColumn))),
    );
    for (let tabIndex = 0; tabIndex < group.tabs.length; tabIndex += 1) {
      const tab = group.tabs[tabIndex];
      if (isClaudeTab(tab)) {
        entries.push({
          tab,
          groupIndex,
          tabIndex,
          isActiveGroup,
          sig: `${groupIndex}:${tabIndex}:${String(tab.input?.viewType ?? "")}:${String(tab.label ?? "")}`,
        });
      }
    }
  }
  return entries;
}

function collectClaudeTabs(vscode) {
  return collectClaudeTabEntries(vscode).map((entry) => entry.tab);
}

function snapshotClaudeTabState(vscode) {
  const entries = collectClaudeTabEntries(vscode);
  const activeEntry =
    entries.find((entry) => entry.isActiveGroup && entry.tab.isActive) ??
    entries.find((entry) => entry.tab.isActive) ??
    null;
  return {
    count: entries.length,
    activeSig: activeEntry ? activeEntry.sig : "",
  };
}

function hasClaudeTabTransitioned(before, after) {
  if (after.count === 0) return false;
  if (after.count > before.count) {
    return after.activeSig !== "" && (after.activeSig !== before.activeSig || before.count === 0);
  }
  return after.activeSig !== "" && after.activeSig !== before.activeSig;
}

async function waitForClaudeTabTransition(vscode, before, { timeoutMs = 600, isStale = () => false } = {}) {
  if (isStale()) return { changed: false, stale: true };
  const initial = snapshotClaudeTabState(vscode);
  if (hasClaudeTabTransitioned(before, initial)) {
    return { changed: true, stale: false };
  }
  const tabGroups = vscode?.window?.tabGroups;
  if (!tabGroups || timeoutMs <= 0) {
    return { changed: initial.count > before.count && initial.activeSig !== "", stale: false };
  }
  return await new Promise((resolve) => {
    let settled = false;
    const disposables = [];
    let pollTimer = null;
    let deadlineTimer = null;

    function finish(result) {
      if (settled) return;
      settled = true;
      if (pollTimer !== null) clearInterval(pollTimer);
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      for (const d of disposables) {
        try {
          if (d && typeof d.dispose === "function") d.dispose();
        } catch {
          // ignore dispose error
        }
      }
      resolve(result);
    }

    function check() {
      if (isStale()) {
        finish({ changed: false, stale: true });
        return;
      }
      const current = snapshotClaudeTabState(vscode);
      if (hasClaudeTabTransitioned(before, current)) {
        finish({ changed: true, stale: false });
      }
    }

    if (typeof tabGroups.onDidChangeTabs === "function") {
      try {
        disposables.push(tabGroups.onDidChangeTabs(check));
      } catch {
        // ignore listener registration failure
      }
    }
    if (typeof tabGroups.onDidChangeTabGroups === "function") {
      try {
        disposables.push(tabGroups.onDidChangeTabGroups(check));
      } catch {
        // ignore listener registration failure
      }
    }

    pollTimer = setInterval(check, 25);
    if (typeof pollTimer.unref === "function") pollTimer.unref();

    deadlineTimer = setTimeout(() => {
      if (isStale()) {
        finish({ changed: false, stale: true });
        return;
      }
      const current = snapshotClaudeTabState(vscode);
      const changed =
        hasClaudeTabTransitioned(before, current) ||
        (current.count > before.count && current.activeSig !== "");
      finish({ changed, stale: false });
    }, timeoutMs);
    if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();
  });
}

async function pruneDuplicateClaudeTabs(
  vscode,
  { requireActive = false, preferNotSig = "" } = {},
) {
  const tabGroups = vscode?.window?.tabGroups;
  if (!tabGroups || typeof tabGroups.close !== "function") return 0;
  const entries = collectClaudeTabEntries(vscode);
  if (entries.length <= 1) return 0;

  const activeEntries = entries.filter((entry) => entry.tab.isActive);
  if (requireActive && activeEntries.length === 0) {
    return 0;
  }

  let survivor =
    activeEntries.find((entry) => entry.isActiveGroup && (!preferNotSig || entry.sig !== preferNotSig)) ??
    activeEntries.find((entry) => entry.isActiveGroup) ??
    (preferNotSig ? activeEntries.find((entry) => entry.sig !== preferNotSig) : null) ??
    activeEntries[activeEntries.length - 1] ??
    null;

  if (!survivor) {
    if (requireActive) return 0;
    survivor = entries[entries.length - 1];
  }

  const extras = entries
    .filter((entry) => entry !== survivor && !entry.tab.isActive)
    .map((entry) => entry.tab);
  // If multiple groups each have an active Claude tab, close only non-survivor duplicates in other groups.
  const crossGroupExtras = entries
    .filter((entry) => entry !== survivor && entry.tab.isActive && entry.groupIndex !== survivor.groupIndex)
    .map((entry) => entry.tab);
  const toClose = [...extras, ...crossGroupExtras];
  if (toClose.length === 0) return 0;
  try {
    await tabGroups.close(toClose, true);
    return toClose.length;
  } catch {
    return 0;
  }
}

function createCompanion(vscode, options = {}) {
  const runtimeDir = options.runtimeDir || "/run/workbench-ide";
  const folder = normalizeFolder(
    options.folder ?? vscode?.workspace?.workspaceFolders?.[0]?.uri?.fsPath ?? "",
  );
  const modePath = path.join(runtimeDir, "mode.json");
  const baseSock = socketBasename(folder);
  const sockPath = path.join(runtimeDir, baseSock);
  const tabSettleTimeoutMs =
    typeof options.tabSettleTimeoutMs === "number" && options.tabSettleTimeoutMs >= 0
      ? options.tabSettleTimeoutMs
      : 600;

  let server = null;
  let boundInode = null;
  let boundDev = null;
  let currentMode = readModeFile(modePath);
  let tabGroupListener = null;
  let explorerFollowupTimer = null;
  let sessionOpSeq = 0;
  let sessionOpQueue = Promise.resolve();

  function clearExplorerFollowup() {
    if (explorerFollowupTimer !== null) {
      clearTimeout(explorerFollowupTimer);
      explorerFollowupTimer = null;
    }
  }

  function runSessionOp(fn) {
    const mySeq = ++sessionOpSeq;
    const isStale = () => mySeq !== sessionOpSeq;
    const next = sessionOpQueue.then(
      () => fn(isStale),
      () => fn(isStale),
    );
    sessionOpQueue = next.catch(() => {});
    return next;
  }

  async function syncPureTabBarPolicy() {
    if (currentMode !== "pure") return;
    const cfg = vscode?.workspace?.getConfiguration?.();
    const target = vscode?.ConfigurationTarget?.Global ?? true;
    if (!cfg || typeof cfg.update !== "function") return;
    const groups = vscode?.window?.tabGroups?.all;
    const hasSplitGroups = Array.isArray(groups) && groups.length > 1;
    const desired = hasSplitGroups ? "multiple" : "none";
    const current = typeof cfg.get === "function" ? cfg.get("workbench.editor.showTabs") : undefined;
    if (current !== desired) {
      await cfg.update("workbench.editor.showTabs", desired, target);
    }
  }

  async function applyLayoutSettings(mode) {
    clearExplorerFollowup();
    const cfg = vscode?.workspace?.getConfiguration?.();
    const target = vscode?.ConfigurationTarget?.Global ?? true;
    if (cfg && typeof cfg.update === "function") {
      if (mode === "pure") {
        await cfg.update("workbench.activityBar.location", "hidden", target);
        await cfg.update("workbench.statusBar.visible", false, target);
        const groups = vscode?.window?.tabGroups?.all;
        const hasSplitGroups = Array.isArray(groups) && groups.length > 1;
        await cfg.update("workbench.editor.showTabs", hasSplitGroups ? "multiple" : "none", target);
        await cfg.update("breadcrumbs.enabled", false, target);
        await cfg.update("window.menuBarVisibility", "hidden", target);
        await cfg.update("window.commandCenter", false, target);
        await cfg.update("workbench.layoutControl.enabled", false, target);
        await cfg.update("workbench.navigationControl.enabled", false, target);
      } else {
        await cfg.update("workbench.activityBar.location", "default", target);
        await cfg.update("workbench.statusBar.visible", true, target);
        await cfg.update("workbench.editor.showTabs", "multiple", target);
        await cfg.update("breadcrumbs.enabled", true, target);
        await cfg.update("window.commandCenter", true, target);
        await cfg.update("workbench.layoutControl.enabled", true, target);
        await cfg.update("workbench.navigationControl.enabled", true, target);
      }
    }
    if (mode === "pure") {
      await safeExecuteCommand(vscode, "workbench.action.closeSidebar");
      await safeExecuteCommand(vscode, "workbench.action.closePanel");
      await safeExecuteCommand(vscode, "workbench.action.closeAuxiliaryBar");
      await pruneDuplicateClaudeTabs(vscode, { requireActive: true });
    } else {
      await safeExecuteCommand(vscode, "workbench.view.explorer");
      // VS Code layout updates from hidden -> default activity bar can apply asynchronously;
      // issue one gentle follow-up so the Explorer file tree reliably expands in-place.
      explorerFollowupTimer = setTimeout(() => {
        explorerFollowupTimer = null;
        if (currentMode === "ide") {
          void safeExecuteCommand(vscode, "workbench.view.explorer");
        }
      }, 180);
      if (typeof explorerFollowupTimer.unref === "function") {
        explorerFollowupTimer.unref();
      }
    }
  }

  async function openClaudeEditor(sessionId, prompt, isStale = () => false) {
    await ensureClaudeExtensionActive(vscode);
    const before = snapshotClaudeTabState(vscode);
    if (currentMode === "pure" && sessionId === undefined && prompt === undefined && before.count > 0) {
      await pruneDuplicateClaudeTabs(vscode, { requireActive: true });
      return true;
    }
    const args = [];
    if (sessionId !== undefined || prompt !== undefined) {
      args.push(sessionId);
    }
    if (prompt !== undefined) {
      args.push(prompt);
    }
    if (await hasCommand(vscode, "claude-vscode.editor.open")) {
      await safeExecuteCommand(vscode, "claude-vscode.editor.open", ...args);
      if (currentMode === "pure" && !isStale()) {
        const settle = await waitForClaudeTabTransition(vscode, before, {
          timeoutMs: tabSettleTimeoutMs,
          isStale,
        });
        if (settle.changed && !settle.stale && currentMode === "pure") {
          await pruneDuplicateClaudeTabs(vscode, {
            requireActive: true,
            preferNotSig: before.activeSig,
          });
        }
      }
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
        const invoked = await runSessionOp((isStale) => openClaudeEditor(sessionId, prompt, isStale));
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
        const invoked = await runSessionOp(async (isStale) => {
          await ensureClaudeExtensionActive(vscode);
          if (currentMode === "pure") {
            // Safely clear any already-inactive duplicate Claude tabs before creating a new one.
            await pruneDuplicateClaudeTabs(vscode, { requireActive: true });
          }
          const before = snapshotClaudeTabState(vscode);
          if (!prompt && (await hasCommand(vscode, "claude-vscode.newConversation"))) {
            await safeExecuteCommand(vscode, "claude-vscode.newConversation");
            if (currentMode === "pure" && !isStale()) {
              const settle = await waitForClaudeTabTransition(vscode, before, {
                timeoutMs: tabSettleTimeoutMs,
                isStale,
              });
              if (settle.changed && !settle.stale && currentMode === "pure") {
                await pruneDuplicateClaudeTabs(vscode, {
                  requireActive: true,
                  preferNotSig: before.activeSig,
                });
              }
            }
            return true;
          }
          return await openClaudeEditor(undefined, prompt, isStale);
        });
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

      case "toggleTerminal": {
        await safeExecuteCommand(vscode, "workbench.action.terminal.toggleTerminal");
        return { ok: true };
      }

      case "newTerminal": {
        await safeExecuteCommand(vscode, "workbench.action.terminal.new");
        return { ok: true };
      }

      case "syncTheme": {
        const rawVariant = params?.variant ?? params?.kind;
        const variant = rawVariant === "light" ? "light" : rawVariant === "dark" ? "dark" : "";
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
        const customizations = buildThemeColorCustomizations(params?.colors);
        const typography = sanitizeTypography(params?.typography);
        const cfg = vscode?.workspace?.getConfiguration?.();
        const target = vscode?.ConfigurationTarget?.Global ?? true;
        if (cfg && typeof cfg.update === "function") {
          await cfg.update("window.autoDetectColorScheme", false, target);
          await cfg.update("workbench.colorTheme", requestedTheme, target);
          if (customizations) {
            const existing =
              typeof cfg.get === "function" ? cfg.get("workbench.colorCustomizations") : null;
            const merged =
              existing && typeof existing === "object" && !Array.isArray(existing)
                ? { ...existing, ...customizations }
                : customizations;
            await cfg.update("workbench.colorCustomizations", merged, target);
          }
          if (typography) {
            if (typeof typography.codeFontSize === "number") {
              await cfg.update("editor.fontSize", typography.codeFontSize, target);
              await cfg.update("terminal.integrated.fontSize", typography.codeFontSize, target);
            }
            if (typeof typography.claudeFontSize === "number") {
              await cfg.update("chat.editor.fontSize", typography.claudeFontSize, target);
              await cfg.update("markdown.preview.fontSize", typography.claudeFontSize, target);
            }
            if (typeof typography.codeFontFamily === "string") {
              const nextCodeFont = typography.codeFontFamily || undefined;
              await cfg.update("editor.fontFamily", nextCodeFont, target);
              await cfg.update("terminal.integrated.fontFamily", nextCodeFont, target);
            }
            if (typeof typography.claudeFontFamily === "string") {
              const nextClaudeFont = typography.claudeFontFamily || undefined;
              await cfg.update("markdown.preview.fontFamily", nextClaudeFont, target);
            }
          }
        }
        const reply = { ok: true, variant, colorTheme: requestedTheme };
        if (customizations) {
          reply.colorCustomizations = customizations;
        }
        if (typography) {
          reply.typography = typography;
        }
        return reply;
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
    try {
      const result = await handleMethod(method, request.params || {});
      return id !== undefined ? { id, ...result } : result;
    } catch (err) {
      const message =
        err && typeof err.message === "string" && err.message.trim()
          ? err.message.trim()
          : "internal_error";
      return id !== undefined ? { id, ok: false, error: message } : { ok: false, error: message };
    }
  }

  async function start() {
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(runtimeDir, 0o700);
    // Bind on a unique short temp path, tighten mode to 0600, then atomically rename onto
    // sockPath. This prevents a zero-gap window on takeover AND ensures libuv's server.close()
    // never unlinks a newer extensionHost's socket when an old grace-period host shuts down.
    const tmpSock = path.join(runtimeDir, `.s-${crypto.randomBytes(3).toString("hex")}`);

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
            processing = processing
              .then(async () => {
                const reply = await processLine(text);
                if (!socket.destroyed) {
                  socket.write(`${JSON.stringify(reply)}\n`);
                }
              })
              .catch(() => {});
          }
        });

        socket.on("error", () => {});
      });

      srv.once("error", (err) => {
        try {
          if (fs.existsSync(tmpSock)) fs.unlinkSync(tmpSock);
        } catch {
          // ignore cleanup failure
        }
        reject(err);
      });
      srv.listen(tmpSock, () => {
        srv.removeAllListeners("error");
        try {
          fs.chmodSync(tmpSock, 0o600);
          fs.renameSync(tmpSock, sockPath);
          const stat = fs.lstatSync(sockPath);
          boundInode = stat.ino;
          boundDev = stat.dev;
          updateLatestSymlink(runtimeDir, baseSock);
          server = srv;
          resolve();
        } catch (err) {
          try {
            if (fs.existsSync(tmpSock)) fs.unlinkSync(tmpSock);
          } catch {
            // ignore cleanup failure
          }
          srv.close(() => reject(err));
        }
      });
    });

    if (typeof vscode?.window?.tabGroups?.onDidChangeTabGroups === "function") {
      tabGroupListener = vscode.window.tabGroups.onDidChangeTabGroups(() => {
        void syncPureTabBarPolicy();
      });
    }

    if (currentMode === "pure") {
      await applyLayoutSettings("pure");
    }
    await openClaudeEditor(undefined, undefined);
  }

  async function stop() {
    clearExplorerFollowup();
    sessionOpSeq += 1;
    if (tabGroupListener && typeof tabGroupListener.dispose === "function") {
      try {
        tabGroupListener.dispose();
      } catch {
        // ignore dispose error
      }
      tabGroupListener = null;
    }
    const ownedInode = boundInode;
    const ownedDev = boundDev;
    boundInode = null;
    boundDev = null;
    if (server) {
      const closing = server;
      server = null;
      await new Promise((resolve) => closing.close(() => resolve()));
    }
    if (ownedInode !== null) {
      try {
        const currentStat = fs.lstatSync(sockPath);
        if (currentStat.ino === ownedInode && currentStat.dev === ownedDev) {
          fs.unlinkSync(sockPath);
          const latestLink = path.join(runtimeDir, "latest.sock");
          try {
            if (fs.readlinkSync(latestLink) === baseSock) {
              fs.unlinkSync(latestLink);
            }
          } catch {
            // latest.sock missing or points elsewhere
          }
        }
      } catch {
        // best-effort cleanup (already replaced or removed)
      }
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
