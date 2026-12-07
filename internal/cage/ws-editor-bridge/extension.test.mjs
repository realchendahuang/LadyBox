import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import companionPkg from "./extension.js";

const { createCompanion, socketBasename, normalizeFolder } = companionPkg;

function createMockVscode(options = {}) {
  const executed = [];
  const configUpdates = [];
  const configValues = { ...(options.configValues ?? {}) };
  let activated = false;
  const commands = options.commands ?? [
    "workbench.action.closeSidebar",
    "workbench.action.closePanel",
    "workbench.action.closeAuxiliaryBar",
    "workbench.action.terminal.toggleTerminal",
    "workbench.action.terminal.new",
    "workbench.view.explorer",
    "claude-vscode.editor.open",
    "claude-vscode.newConversation",
  ];
  return {
    executed,
    configUpdates,
    configValues,
    isActivated: () => activated,
    ConfigurationTarget: { Global: 1 },
    workspace: {
      workspaceFolders: options.folder ? [{ uri: { fsPath: options.folder } }] : [],
      getConfiguration: () => ({
        get: (key) => configValues[key],
        update: async (key, value, target) => {
          configValues[key] = value;
          configUpdates.push({ key, value, target });
        },
      }),
    },
    window: {
      activeTextEditor: options.activeFile ? { document: { uri: { fsPath: options.activeFile } } } : null,
    },
    extensions: {
      getExtension: (id) =>
        id === "anthropic.claude-code"
          ? {
              get isActive() {
                return activated;
              },
              activate: async () => {
                activated = true;
              },
            }
          : undefined,
    },
    commands: {
      getCommands: async () => commands,
      executeCommand: async (command, ...args) => {
        executed.push({ command, args });
      },
    },
  };
}

function rpcCall(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sockPath, () => {
      const wire = typeof payload === "string" ? payload : JSON.stringify(payload);
      client.write(`${wire}\n`);
    });
    let data = "";
    client.on("data", (chunk) => {
      data += chunk.toString("utf8");
      const idx = data.indexOf("\n");
      if (idx !== -1) {
        const line = data.slice(0, idx);
        client.end();
        resolve(JSON.parse(line));
      }
    });
    client.on("error", reject);
  });
}

test("socketBasename normalizes trailing slashes consistently", () => {
  assert.equal(normalizeFolder("/home/devuser/Workspace/"), "/home/devuser/Workspace");
  assert.equal(socketBasename("/home/devuser/Workspace/"), socketBasename("/home/devuser/Workspace"));
  assert.equal(socketBasename(""), "default.sock");
});

test("companion pure startup, NDJSON socket RPCs, 0600 permissions, and cleanup", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-editor-bridge-"));
  const vscode = createMockVscode({
    folder: "/home/devuser/Projects/demo",
    activeFile: "/home/devuser/Projects/demo/main.ts",
  });
  const companion = createCompanion(vscode, { runtimeDir });

  try {
    await companion.start();
    const stat = fs.statSync(companion.sockPath);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.ok(vscode.isActivated());
    assert.deepEqual(
      vscode.executed.map((item) => item.command),
      [
        "workbench.action.closeSidebar",
        "workbench.action.closePanel",
        "workbench.action.closeAuxiliaryBar",
        "claude-vscode.editor.open",
      ],
    );

    const latestLink = path.join(runtimeDir, "latest.sock");
    assert.ok(fs.lstatSync(latestLink).isSymbolicLink());

    const ping = await rpcCall(companion.sockPath, { id: 1, method: "ping" });
    assert.equal(ping.ok, true);
    assert.equal(ping.id, 1);
    assert.equal(ping.mode, "pure");
    assert.equal(ping.folder, "/home/devuser/Projects/demo");

    const openReply = await rpcCall(companion.sockPath, {
      id: 2,
      method: "openSession",
      params: { sessionId: "550e8400-e29b-41d4-a716-446655440000", prompt: "continue" },
    });
    assert.equal(openReply.ok, true);
    assert.deepEqual(vscode.executed.at(-1), {
      command: "claude-vscode.editor.open",
      args: ["550e8400-e29b-41d4-a716-446655440000", "continue"],
    });

    const newReply = await rpcCall(companion.sockPath, { id: 3, method: "newSession" });
    assert.equal(newReply.ok, true);
    assert.equal(vscode.executed.at(-1).command, "claude-vscode.newConversation");

    assert.equal(vscode.configValues["window.commandCenter"], false);
    assert.equal(vscode.configValues["workbench.layoutControl.enabled"], false);
    assert.equal(vscode.configValues["workbench.navigationControl.enabled"], false);

    const ideMode = await rpcCall(companion.sockPath, {
      id: 4,
      method: "setLayoutMode",
      params: { mode: "ide" },
    });
    assert.equal(ideMode.ok, true);
    assert.equal(ideMode.mode, "ide");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runtimeDir, "mode.json"), "utf8")), {
      mode: "ide",
    });
    assert.ok(
      vscode.configUpdates.some(
        (u) => u.key === "workbench.statusBar.visible" && u.value === true,
      ),
    );
    assert.equal(vscode.configValues["window.commandCenter"], true);
    assert.equal(vscode.configValues["workbench.layoutControl.enabled"], true);
    assert.equal(vscode.configValues["workbench.navigationControl.enabled"], true);
    assert.equal(vscode.executed.at(-1).command, "workbench.view.explorer");

    const toggleTerm = await rpcCall(companion.sockPath, { id: 5, method: "toggleTerminal" });
    assert.equal(toggleTerm.ok, true);
    assert.equal(vscode.executed.at(-1).command, "workbench.action.terminal.toggleTerminal");

    const newTerm = await rpcCall(companion.sockPath, { id: 6, method: "newTerminal" });
    assert.equal(newTerm.ok, true);
    assert.equal(vscode.executed.at(-1).command, "workbench.action.terminal.new");

    const themeReply = await rpcCall(companion.sockPath, {
      id: 5,
      method: "syncTheme",
      params: { variant: "light", colorTheme: "Default Light Modern" },
    });
    assert.equal(themeReply.ok, true);
    assert.deepEqual(vscode.configUpdates.at(-1), {
      key: "workbench.colorTheme",
      value: "Default Light Modern",
      target: 1,
    });

    const ctxReply = await rpcCall(companion.sockPath, { id: 6, method: "getActiveContext" });
    assert.equal(ctxReply.ok, true);
    assert.equal(ctxReply.activeFile, "/home/devuser/Projects/demo/main.ts");
    assert.equal(ctxReply.mode, "ide");
    assert.equal(ctxReply.hasClaudeExtension, true);

    const badJson = await rpcCall(companion.sockPath, "{broken");
    assert.equal(badJson.ok, false);
    assert.equal(badJson.error, "invalid_json");

    const badSession = await rpcCall(companion.sockPath, {
      method: "openSession",
      params: { sessionId: "../escape" },
    });
    assert.equal(badSession.ok, false);
    assert.equal(badSession.error, "invalid_session_id");

    const unknown = await rpcCall(companion.sockPath, { method: "nope" });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, "unknown_method");
  } finally {
    await companion.stop();
    assert.equal(fs.existsSync(companion.sockPath), false);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test("syncTheme applies validated colorCustomizations and preserves non-managed keys", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-eb-"));
  const vscode = createMockVscode({
    folder: "/home/devuser/Projects/demo",
    configValues: {
      "workbench.colorCustomizations": {
        "editorCursor.foreground": "#ff0000",
        "editor.background": "#000000",
      },
    },
  });
  const companion = createCompanion(vscode, { runtimeDir });

  try {
    await companion.start();
    const darkReply = await rpcCall(companion.sockPath, {
      id: 10,
      method: "syncTheme",
      params: {
        variant: "dark",
        colorTheme: "Default Dark Modern",
        colors: {
          surface: "#1f1e1c",
          chrome: "#1a1918",
          border: "#2e2c29",
          accent: "#d97757",
        },
      },
    });
    assert.equal(darkReply.ok, true);
    assert.equal(darkReply.colorCustomizations["editor.background"], "#1f1e1c");
    assert.equal(darkReply.colorCustomizations["sideBar.background"], "#1a1918");
    assert.equal(darkReply.colorCustomizations["panel.background"], "#1f1e1c");
    assert.equal(darkReply.colorCustomizations["editorGroup.border"], "#2e2c29");
    assert.equal(darkReply.colorCustomizations.focusBorder, "#d97757");

    const updated = vscode.configValues["workbench.colorCustomizations"];
    assert.equal(updated["editorCursor.foreground"], "#ff0000");
    assert.equal(updated["editor.background"], "#1f1e1c");
    assert.equal(updated["sideBar.background"], "#1a1918");
    assert.equal(updated["editorGroup.border"], "#2e2c29");

    // Light warm parchment theme + invalid color rejection
    const lightReply = await rpcCall(companion.sockPath, {
      id: 11,
      method: "syncTheme",
      params: {
        variant: "light",
        colors: {
          surface: "#faf9f5",
          chrome: "#f3f1eb",
          border: "javascript:alert(1)",
          accent: "#c96442",
        },
      },
    });
    assert.equal(lightReply.ok, true);
    assert.equal(lightReply.colorTheme, "Default Light Modern");
    assert.equal(lightReply.colorCustomizations["editor.background"], "#faf9f5");
    assert.equal(lightReply.colorCustomizations["sideBar.background"], "#f3f1eb");
    assert.equal(lightReply.colorCustomizations["editorGroup.border"], undefined);
    assert.equal(lightReply.colorCustomizations["button.background"], "#c96442");
  } finally {
    await companion.stop();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test("pure mode sets showTabs=none, deduplicates Claude tabs, and preserves split Diff title bar", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-eb-tabs-"));
  const tabA = { label: "Claude Code", isActive: true, input: { viewType: "claude-vscode.panel" } };
  const tabB = { label: "Claude Code", isActive: false, input: { viewType: "claude-vscode.panel" } };
  const groups = [{ tabs: [tabA, tabB] }];
  const closedTabs = [];
  let tabGroupChangeCb = null;

  const vscode = createMockVscode({ folder: "/home/devuser/Projects/demo" });
  vscode.window.tabGroups = {
    get all() {
      return groups;
    },
    close: async (tabs) => {
      const list = Array.isArray(tabs) ? tabs : [tabs];
      for (const tab of list) {
        closedTabs.push(tab);
        for (const g of groups) {
          const idx = g.tabs.indexOf(tab);
          if (idx >= 0) g.tabs.splice(idx, 1);
        }
      }
      return true;
    },
    onDidChangeTabGroups: (cb) => {
      tabGroupChangeCb = cb;
      return { dispose: () => { tabGroupChangeCb = null; } };
    },
  };
  const origExec = vscode.commands.executeCommand;
  vscode.commands.executeCommand = async (command, ...args) => {
    await origExec(command, ...args);
    if (command === "claude-vscode.newConversation" || command === "claude-vscode.editor.open") {
      const fresh = { label: "Claude Code", isActive: true, input: { viewType: "claude-vscode.panel" } };
      for (const t of groups[0].tabs) t.isActive = false;
      groups[0].tabs.push(fresh);
    }
  };

  const companion = createCompanion(vscode, { runtimeDir });
  try {
    await companion.start();
    // Startup in pure mode sets showTabs=none and deduplicates pre-existing Claude tabs without opening a duplicate.
    assert.equal(vscode.configValues["workbench.editor.showTabs"], "none");
    assert.equal(groups[0].tabs.length, 1);
    assert.equal(groups[0].tabs[0], tabA);
    assert.deepEqual(closedTabs, [tabB]);
    assert.equal(
      vscode.executed.filter((item) => item.command === "claude-vscode.editor.open").length,
      0,
    );

    // newSession in pure mode prunes old Claude tab so only 1 remains.
    const newReply = await rpcCall(companion.sockPath, { id: 20, method: "newSession" });
    assert.equal(newReply.ok, true);
    assert.equal(groups[0].tabs.length, 1);
    assert.notEqual(groups[0].tabs[0], tabA);

    // Opening a split Diff group switches showTabs to "multiple" so right-hand Diff/file pane shows all tabs + close buttons.
    groups.push({ tabs: [{ label: "app.ts (Diff)", isActive: true, input: { viewType: "diff" } }] });
    tabGroupChangeCb?.();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(vscode.configValues["workbench.editor.showTabs"], "multiple");

    // Closing split Diff group restores showTabs back to "none".
    groups.pop();
    tabGroupChangeCb?.();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(vscode.configValues["workbench.editor.showTabs"], "none");
  } finally {
    await companion.stop();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test("old extensionHost stop does not unlink newer live folder socket or foreign latest.sock (P0-1)", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-eb-p01-"));
  const folderA = "/home/devuser/Projects/alpha";
  const folderB = "/home/devuser/Projects/beta";
  const vscode1 = createMockVscode({ folder: folderA });
  const vscode2 = createMockVscode({ folder: folderA });
  const vscodeB = createMockVscode({ folder: folderB });
  const oldHost = createCompanion(vscode1, { runtimeDir });
  const newHost = createCompanion(vscode2, { runtimeDir });
  const otherHost = createCompanion(vscodeB, { runtimeDir });

  try {
    await oldHost.start();
    const ino1 = fs.lstatSync(oldHost.sockPath).ino;
    assert.equal(fs.readlinkSync(path.join(runtimeDir, "latest.sock")), path.basename(oldHost.sockPath));

    // Within 45s grace period, a fresh extensionHost takes over the same folder socket.
    await newHost.start();
    const ino2 = fs.lstatSync(newHost.sockPath).ino;
    assert.notEqual(ino2, ino1);

    // 45s later, oldHost exits and calls stop() — MUST NOT remove newHost's socket or latest.sock.
    await oldHost.stop();
    assert.equal(fs.existsSync(newHost.sockPath), true);
    assert.equal(fs.lstatSync(newHost.sockPath).ino, ino2);
    assert.equal(fs.readlinkSync(path.join(runtimeDir, "latest.sock")), path.basename(newHost.sockPath));

    const pingAfterOldStop = await rpcCall(newHost.sockPath, { id: 101, method: "ping" });
    assert.equal(pingAfterOldStop.ok, true);
    assert.equal(pingAfterOldStop.folder, folderA);

    // Another folder updates latest.sock; stopping newHost must unlink only folder A's socket and preserve latest.sock -> folder B.
    await otherHost.start();
    assert.equal(fs.readlinkSync(path.join(runtimeDir, "latest.sock")), path.basename(otherHost.sockPath));
    await newHost.stop();
    assert.equal(fs.existsSync(newHost.sockPath), false);
    assert.equal(fs.readlinkSync(path.join(runtimeDir, "latest.sock")), path.basename(otherHost.sockPath));

    // Stopping the last owner cleans up both its socket and dangling latest.sock.
    await otherHost.stop();
    assert.equal(fs.existsSync(otherHost.sockPath), false);
    assert.equal(fs.existsSync(path.join(runtimeDir, "latest.sock")), false);
  } finally {
    await oldHost.stop();
    await newHost.stop();
    await otherHost.stop();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test("pure mode newSession -> reopen historical session A never kills awakened session A even with fresh tab wrapper objects (P0-2)", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-eb-p02-"));
  // Backing store simulating VS Code's tabGroups.all returning brand-new wrapper objects on every read.
  const backingTabs = [
    { id: "session-a", label: "历史会话 A", isActive: true, viewType: "claude-vscode.panel" },
  ];
  const closedIds = [];
  const tabChangeListeners = new Set();

  function emitTabChange() {
    for (const cb of tabChangeListeners) cb();
  }

  const vscode = createMockVscode({ folder: "/home/devuser/Projects/demo" });
  vscode.window.tabGroups = {
    get activeTabGroup() {
      return { viewColumn: 1, isActive: true };
    },
    get all() {
      // Fresh wrapper object on EVERY read (mirrors real VS Code Extension Host API)
      return [
        {
          viewColumn: 1,
          isActive: true,
          tabs: backingTabs.map((t) => ({
            _id: t.id,
            label: t.label,
            isActive: t.isActive,
            input: { viewType: t.viewType },
          })),
        },
      ];
    },
    close: async (tabs) => {
      const list = Array.isArray(tabs) ? tabs : [tabs];
      for (const tab of list) {
        closedIds.push(tab._id);
        const idx = backingTabs.findIndex((t) => t.id === tab._id);
        if (idx >= 0) backingTabs.splice(idx, 1);
      }
      emitTabChange();
      return true;
    },
    onDidChangeTabs: (cb) => {
      tabChangeListeners.add(cb);
      return { dispose: () => tabChangeListeners.delete(cb) };
    },
    onDidChangeTabGroups: (cb) => {
      tabChangeListeners.add(cb);
      return { dispose: () => tabChangeListeners.delete(cb) };
    },
  };

  const origExec = vscode.commands.executeCommand;
  vscode.commands.executeCommand = async (command, ...args) => {
    await origExec(command, ...args);
    if (command === "claude-vscode.newConversation") {
      // Simulate real claude-vscode async creation of Untitled tab after executeCommand resolves.
      setTimeout(() => {
        for (const t of backingTabs) t.isActive = false;
        backingTabs.push({ id: "untitled-1", label: "Untitled", isActive: true, viewType: "claude-vscode.panel" });
        emitTabChange();
      }, 25);
    } else if (command === "claude-vscode.editor.open" && args[0] === "6e50e877") {
      // Simulate hasPanelForSession revealing existing session-a asynchronously if still open,
      // or reopening it if previously closed.
      setTimeout(() => {
        const existing = backingTabs.find((t) => t.id === "session-a");
        for (const t of backingTabs) t.isActive = false;
        if (existing) {
          existing.isActive = true;
        } else {
          backingTabs.push({ id: "session-a", label: "历史会话 A", isActive: true, viewType: "claude-vscode.panel" });
        }
        emitTabChange();
      }, 25);
    }
  };

  const companion = createCompanion(vscode, { runtimeDir, tabSettleTimeoutMs: 300 });
  try {
    await companion.start();
    assert.deepEqual(backingTabs.map((t) => t.id), ["session-a"]);

    // Step 1: Click "新建对话" — waits for async Untitled tab, keeps Untitled, prunes session-a.
    const newReply = await rpcCall(companion.sockPath, { id: 30, method: "newSession" });
    assert.equal(newReply.ok, true);
    assert.deepEqual(backingTabs.map((t) => ({ id: t.id, active: t.isActive })), [
      { id: "untitled-1", active: true },
    ]);

    // Step 2: Re-inject exact P0-2 pre-condition where both session-a (inactive) and untitled-1 (active) coexist,
    // then click historical session A — must awaken session-a and close ONLY untitled-1!
    backingTabs.unshift({ id: "session-a", label: "历史会话 A", isActive: false, viewType: "claude-vscode.panel" });
    closedIds.length = 0;

    const reopenReply = await rpcCall(companion.sockPath, {
      id: 31,
      method: "openSession",
      params: { sessionId: "6e50e877" },
    });
    assert.equal(reopenReply.ok, true);
    assert.deepEqual(backingTabs.map((t) => ({ id: t.id, active: t.isActive })), [
      { id: "session-a", active: true },
    ]);
    assert.deepEqual(closedIds, ["untitled-1"]);

    // Step 3: Safety check — if VS Code hasn't flipped active tab before timeout, NEVER kill inactive historical tab!
    backingTabs.push({ id: "untitled-2", label: "Untitled", isActive: true, viewType: "claude-vscode.panel" });
    backingTabs[0].isActive = false;
    closedIds.length = 0;

    const slowReply = await rpcCall(companion.sockPath, {
      id: 32,
      method: "openSession",
      params: { sessionId: "slow-unsettled-session" },
    });
    assert.equal(slowReply.ok, true);
    assert.deepEqual(closedIds, []);
    assert.equal(backingTabs.some((t) => t.id === "session-a"), true);
  } finally {
    await companion.stop();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test("handleMethod exception returns ok:false without poisoning subsequent IPC requests on same socket", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-err-"));
  let failUpdates = false;
  const mockVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: "/workspace/err-test" } }],
      getConfiguration() {
        return {
          get: () => undefined,
          async update() {
            if (failUpdates) {
              throw new Error("settings_write_denied");
            }
          },
        };
      },
    },
    window: { activeTextEditor: null, tabGroups: { all: [] } },
    commands: {
      async getCommands() {
        return [];
      },
      async executeCommand() {},
    },
    extensions: { getExtension: () => null },
  };

  const companion = createCompanion(mockVscode, { runtimeDir });

  try {
    await companion.start();
    failUpdates = true;

    // Send a failing request followed immediately by a valid ping on the SAME socket connection.
    const replies = await new Promise((resolve, reject) => {
      const conn = net.createConnection(companion.sockPath);
      let buf = "";
      const out = [];
      conn.on("connect", () => {
        conn.write(`${JSON.stringify({ id: 101, method: "syncTheme", params: { variant: "dark" } })}\n`);
        conn.write(`${JSON.stringify({ id: 102, method: "ping" })}\n`);
      });
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        while (buf.includes("\n")) {
          const idx = buf.indexOf("\n");
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) out.push(JSON.parse(line));
          if (out.length === 2) {
            conn.destroy();
            resolve(out);
            return;
          }
        }
      });
      conn.on("error", reject);
    });

    assert.equal(replies[0].id, 101);
    assert.equal(replies[0].ok, false);
    assert.equal(replies[0].error, "settings_write_denied");
    assert.equal(replies[1].id, 102);
    assert.equal(replies[1].ok, true);
    assert.equal(replies[1].folder, "/workspace/err-test");
  } finally {
    await companion.stop();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test("syncTheme applies validated typography for editor, terminal, chat, and markdown preview and clears font overrides on empty string", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-t-"));
  const vscode = createMockVscode({ folder: "/workspace/typo-test" });
  const companion = createCompanion(vscode, { runtimeDir });

  try {
    await companion.start();
    const res1 = await rpcCall(companion.sockPath, {
      id: 201,
      method: "syncTheme",
      params: {
        variant: "dark",
        typography: {
          codeFontSize: 15,
          codeFontFamily: "JetBrains Mono",
          claudeFontSize: 16,
          claudeFontFamily: "PingFang SC",
        },
      },
    });
    assert.equal(res1.ok, true);
    assert.deepEqual(res1.typography, {
      codeFontSize: 15,
      codeFontFamily: "JetBrains Mono",
      claudeFontSize: 16,
      claudeFontFamily: "PingFang SC",
    });
    assert.equal(vscode.configValues["editor.fontSize"], 15);
    assert.equal(vscode.configValues["terminal.integrated.fontSize"], 15);
    assert.equal(vscode.configValues["editor.fontFamily"], "JetBrains Mono");
    assert.equal(vscode.configValues["terminal.integrated.fontFamily"], "JetBrains Mono");
    assert.equal(vscode.configValues["chat.editor.fontSize"], 16);
    assert.equal(vscode.configValues["markdown.preview.fontSize"], 16);
    assert.equal(vscode.configValues["markdown.preview.fontFamily"], "PingFang SC");

    // Empty font family clears custom overrides back to undefined, and unsafe CSS tokens are ignored.
    const res2 = await rpcCall(companion.sockPath, {
      id: 202,
      method: "syncTheme",
      params: {
        variant: "dark",
        typography: {
          codeFontSize: 99,
          codeFontFamily: "",
          claudeFontSize: 14,
          claudeFontFamily: "Inter; color: red",
        },
      },
    });
    assert.equal(res2.ok, true);
    assert.equal(vscode.configValues["editor.fontSize"], 15);
    assert.equal(vscode.configValues["editor.fontFamily"], undefined);
    assert.equal(vscode.configValues["terminal.integrated.fontFamily"], undefined);
    assert.equal(vscode.configValues["chat.editor.fontSize"], 14);
    assert.equal(vscode.configValues["markdown.preview.fontFamily"], "PingFang SC");
  } finally {
    await companion.stop();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});
