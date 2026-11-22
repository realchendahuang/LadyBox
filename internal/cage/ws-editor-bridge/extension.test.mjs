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
  let activated = false;
  const commands = options.commands ?? [
    "workbench.action.closeSidebar",
    "workbench.action.closePanel",
    "workbench.action.closeAuxiliaryBar",
    "workbench.view.explorer",
    "claude-vscode.editor.open",
    "claude-vscode.newConversation",
  ];
  return {
    executed,
    configUpdates,
    isActivated: () => activated,
    ConfigurationTarget: { Global: 1 },
    workspace: {
      workspaceFolders: options.folder ? [{ uri: { fsPath: options.folder } }] : [],
      getConfiguration: () => ({
        update: async (key, value, target) => {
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
    assert.equal(vscode.executed.at(-1).command, "workbench.view.explorer");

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
