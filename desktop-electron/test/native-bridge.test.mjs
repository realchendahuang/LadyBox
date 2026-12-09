import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyQuarantineAttr, HostDownloadManager } from "../src/downloads.mjs";
import { extractExtensionZip } from "../src/extensions.mjs";
import { setupApplicationMenus } from "../src/menu.mjs";
import {
  NativeBridgeController,
  resolveCageBinary,
  resolveInitialWindowAppearance,
} from "../src/native-bridge.mjs";

test("NativeBridgeController handles notify action, validates inputs, and dispatches ladybox:notification-click on click", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "ladybox-nb-test-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const shownNotifications = [];
  class FakeNotification extends EventEmitter {
    static isSupported() {
      return true;
    }
    constructor(opts) {
      super();
      this.title = opts.title;
      this.body = opts.body;
      this.shown = false;
      shownNotifications.push(this);
    }
    show() {
      this.shown = true;
    }
  }

  let showWindowCalls = 0;
  const executedScripts = [];
  const fakeMainWindow = {
    isDestroyed: () => false,
    webContents: {
      getURL: () => "http://localhost:17777/#workspace",
      async executeJavaScript(script) {
        executedScripts.push(script);
      },
    },
  };

  const bridge = new NativeBridgeController({
    stateDir,
    getMainWindow: () => fakeMainWindow,
    getExpectedPort: () => 17777,
    onShowMainWindow: () => {
      showWindowCalls += 1;
    },
    electron: {
      Notification: FakeNotification,
      app: { focus() {} },
      clipboard: { readText: () => "", writeText() {} },
    },
  });

  const mainFrame = {};
  const validEvent = {
    sender: { mainFrame, getURL: () => "http://localhost:17777/" },
    senderFrame: { url: "http://localhost:17777/" },
  };
  validEvent.sender.mainFrame = validEvent.senderFrame;

  // Reject missing/empty id or title
  await assert.rejects(
    () => bridge.handle(validEvent, { action: "notify", id: "  ", title: "Claude", body: "done" }),
    /通知参数无效/,
  );
  await assert.rejects(
    () => bridge.handle(validEvent, { action: "notify", id: "n1", title: "", body: "done" }),
    /通知参数无效/,
  );

  // Valid notify creates and shows native Notification, retaining it until click/close
  const ok = await bridge.handle(validEvent, {
    action: "notify",
    id: "notif-1",
    title: "Claude 待确认权限",
    body: "需要允许运行测试命令",
    project: "/Users/dev/project\"quote",
    session_id: "sess-123\u2028line",
  });
  assert.equal(ok, true);
  assert.equal(shownNotifications.length, 1);
  assert.equal(shownNotifications[0].shown, true);
  assert.equal(shownNotifications[0].title, "Claude 待确认权限");
  assert.equal(bridge.activeNotifications.size, 1);

  // Clicking the notification restores the main window and dispatches safely escaped CustomEvent
  shownNotifications[0].emit("click");
  assert.equal(showWindowCalls, 1);
  assert.equal(bridge.activeNotifications.size, 0);
  assert.equal(executedScripts.length, 1);
  assert.match(executedScripts[0], /CustomEvent\("ladybox:notification-click"/);
  assert.ok(!executedScripts[0].includes("\u2028"), "U+2028 line separator must be escaped");
  assert.ok(executedScripts[0].includes('\\u2028'));
  assert.ok(executedScripts[0].includes('\\"quote'));
});

test("setupApplicationMenus wires Command+K in View menu and embedded WebContentsView forwards Meta+K to commandPalette", async (t) => {
  let capturedTemplate = null;
  let blurred = 0;
  const actions = [];

  setupApplicationMenus({
    getMainWindow: () => null,
    browserManager: {
      blur() {
        blurred += 1;
      },
    },
    onAction: (cmd) => actions.push(cmd),
    onEditAction: () => {},
    onReloadWorkbench: () => {},
    onZoom: () => {},
    onExportDiagnostics: () => {},
    onCheckUpdate: () => {},
    onCompleteUpdate: () => {},
    onShowMainWindow: () => {},
    onQuitRequest: () => {},
    getControllerNeedsUpdate: () => false,
    electron: {
      app: { dock: null, showAboutPanel() {} },
      Menu: {
        buildFromTemplate(tpl) {
          if (!capturedTemplate) capturedTemplate = tpl;
          return tpl;
        },
        setApplicationMenu() {},
      },
      shell: { openExternal: async () => {} },
    },
  });

  assert.ok(Array.isArray(capturedTemplate));
  const viewMenu = capturedTemplate.find((m) => m.label === "显示");
  assert.ok(viewMenu);
  const cmdKItem = viewMenu.submenu.find((item) => item.accelerator === "Command+K");
  assert.ok(cmdKItem, "expected Command+K item in 显示 menu");
  assert.equal(cmdKItem.label, "全局命令面板…");
  cmdKItem.click();
  assert.equal(blurred, 1);
  assert.deepEqual(actions, ["commandPalette"]);

  // Also verify HostBrowserManager forwards Meta+K from embedded WebContentsView to commandPalette.
  const { HostBrowserManager } = await import("../src/browser-manager.mjs");
  const stateDir = mkdtempSync(join(tmpdir(), "ladybox-bmk-test-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const nativeActions = [];
  let createdWc = null;
  const bm = new HostBrowserManager({
    stateDir,
    onNativeAction: (a) => nativeActions.push(a),
    electron: {
      app: { on() {}, getPath: () => stateDir, quit() {} },
      session: {
        fromPartition: () => ({
          setSpellCheckerEnabled() {},
          setUserAgent() {},
          setPermissionRequestHandler() {},
          setPermissionCheckHandler() {},
          setProxy: async () => {},
          webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {} },
        }),
      },
      WebContentsView: class {
        constructor() {
          const em = new EventEmitter();
          createdWc = {
            id: 1,
            on: (ev, fn) => em.on(ev, fn),
            once: (ev, fn) => em.once(ev, fn),
            emit: (ev, ...args) => em.emit(ev, ...args),
            setWindowOpenHandler() {},
            loadURL: async () => {},
            isDestroyed: () => false,
            close() {},
            debugger: { isAttached: () => false, attach() {}, detach() {}, on() {} },
          };
          this.webContents = createdWc;
        }
      },
    },
    emulation: { attach: async () => {}, detach() {}, updatePolicy: async () => {} },
    downloads: { attachSession() {}, setDownloadsDir() {}, snapshot: () => [], cancelAll() {} },
    extensions: { restoreForSession: async () => {} },
  });
  t.after(() => bm.shutdown());

  await bm.ensureInitialTab();
  let prevented = false;
  createdWc.emit(
    "before-input-event",
    { preventDefault() { prevented = true; } },
    { type: "keyDown", meta: true, control: false, alt: false, shift: false, key: "k" },
  );
  assert.equal(prevented, true);
  assert.deepEqual(nativeActions, ["commandPalette"]);
});

test("resolveInitialWindowAppearance defaults to system theme and respects dark/light background colors", () => {
  const darkNativeTheme = { themeSource: "light", shouldUseDarkColors: true };
  const initialDark = resolveInitialWindowAppearance(
    { mode: "system", translucent: false, lightBackground: "#ffffff", darkBackground: "#09090b" },
    darkNativeTheme,
  );
  assert.equal(darkNativeTheme.themeSource, "system");
  assert.equal(initialDark.mode, "system");
  assert.equal(initialDark.backgroundColor, "#09090b");
  assert.equal(initialDark.vibrancy, undefined);

  const lightNativeTheme = { themeSource: "dark", shouldUseDarkColors: false };
  const initialLight = resolveInitialWindowAppearance(
    { mode: "system", translucent: false, lightBackground: "#ffffff", darkBackground: "#09090b" },
    lightNativeTheme,
  );
  assert.equal(lightNativeTheme.themeSource, "system");
  assert.equal(initialLight.backgroundColor, "#ffffff");

  const defaultTranslucent = resolveInitialWindowAppearance(undefined, darkNativeTheme);
  assert.equal(defaultTranslucent.mode, "system");
  assert.equal(defaultTranslucent.vibrancy, "sidebar");
  assert.equal(defaultTranslucent.backgroundColor, "#00000000");
});

test("resolveCageBinary ignores CAGE_BINARY env override when packaged and NativeBridgeController fails closed without senderFrame", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-bin-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const spoofBin = join(root, "spoof-cage");
  const resourcesDir = join(root, "Resources");
  const bundledBin = join(resourcesDir, "cage");
  mkdirSync(resourcesDir, { recursive: true });
  writeFileSync(spoofBin, "#!/bin/sh\n");
  writeFileSync(bundledBin, "#!/bin/sh\n");

  // Packaged: ignores CAGE_BINARY and uses bundled Resources/cage only
  assert.equal(
    resolveCageBinary({
      electron: { app: { isPackaged: true } },
      env: { CAGE_BINARY: spoofBin },
      resourcesPath: resourcesDir,
    }),
    bundledBin,
  );
  // Packaged with missing bundled binary: does NOT fall back to CAGE_BINARY or dev _output/bin/cage
  assert.equal(
    resolveCageBinary({
      electron: { app: { isPackaged: true } },
      env: { CAGE_BINARY: spoofBin },
      resourcesPath: join(root, "MissingResources"),
    }),
    "",
  );
  // Unpackaged dev mode: honors CAGE_BINARY override
  assert.equal(
    resolveCageBinary({
      electron: { app: { isPackaged: false } },
      env: { CAGE_BINARY: spoofBin },
      resourcesPath: resourcesDir,
    }),
    spoofBin,
  );

  // NativeBridgeController.handle must reject null/missing senderFrame
  const bridge = new NativeBridgeController({
    stateDir: root,
    getMainWindow: () => null,
    getExpectedPort: () => 17777,
    electron: { clipboard: { readText: () => "", writeText() {} } },
  });
  await assert.rejects(
    () => bridge.handle({ sender: { getURL: () => "http://localhost:17777/" }, senderFrame: null }, { action: "clipboardRead" }),
    /请求来源无效/,
  );
});

test("HostDownloadManager deduplicates attachSession, applies quarantine synchronously before saved, and Save-As fallback quarantines copy", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-dl-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stateDir = join(root, "state");
  const downloadsDir = join(root, "Downloads");
  mkdirSync(downloadsDir, { recursive: true });

  // 1. Verify applyQuarantineAttr uses `--` separator (prevents dash-prefixed filename flag injection)
  const recordedCalls = [];
  applyQuarantineAttr("/tmp/-evil-flag.dmg", {
    runSync: (exe, args, opts) => {
      recordedCalls.push({ exe, args, opts });
    },
  });
  if (process.platform === "darwin") {
    assert.equal(recordedCalls.length, 1);
    assert.equal(recordedCalls[0].exe, "/usr/bin/xattr");
    assert.equal(recordedCalls[0].args[0], "-w");
    assert.equal(recordedCalls[0].args[1], "com.apple.quarantine");
    assert.match(recordedCalls[0].args[2], /^0081;[0-9a-f]+;LadyBox;$/);
    assert.equal(recordedCalls[0].args[3], "--");
    assert.equal(recordedCalls[0].args[4], "/tmp/-evil-flag.dmg");
  }

  // 2. Real quarantine check synchronously BEFORE `saved` state is published + attachSession deduplication
  let sawQuarantineOnSaved = false;
  let sawQuarantineOnStaging = false;
  const dm = new HostDownloadManager({
    stateDir,
    changed: () => {
      const snap = dm.snapshot();
      const saved = snap.find((r) => r.state === "saved");
      if (saved && !sawQuarantineOnSaved && process.platform === "darwin") {
        const destAttr = execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", "--", saved.path], {
          encoding: "utf8",
        }).trim();
        const stagingAttr = execFileSync(
          "/usr/bin/xattr",
          ["-p", "com.apple.quarantine", "--", dm.sourcePath(saved.id)],
          { encoding: "utf8" },
        ).trim();
        sawQuarantineOnSaved = destAttr.includes("LadyBox");
        sawQuarantineOnStaging = stagingAttr.includes("LadyBox");
      }
    },
  });
  dm.setDownloadsDir(downloadsDir);

  const fakeSession = new EventEmitter();
  dm.attachSession(fakeSession);
  dm.attachSession(fakeSession); // Duplicate call MUST be a no-op

  let savedPath = "";
  const fakeItem = new EventEmitter();
  fakeItem.getFilename = () => "-report.txt";
  fakeItem.getMimeType = () => "text/plain";
  fakeItem.getTotalBytes = () => 12;
  fakeItem.getReceivedBytes = () => 12;
  fakeItem.setSavePath = (p) => {
    savedPath = p;
  };
  fakeItem.cancel = () => {};

  fakeSession.emit("will-download", {}, fakeItem);
  assert.equal(dm.records.size, 1, "duplicate attachSession must not create duplicate download records");
  writeFileSync(savedPath, "hello world!");
  fakeItem.emit("done", {}, "completed");

  const [rec] = dm.snapshot();
  assert.equal(rec.state, "saved");
  if (process.platform === "darwin") {
    assert.equal(sawQuarantineOnSaved, true, "com.apple.quarantine must exist synchronously when saved fires");
    assert.equal(sawQuarantineOnStaging, true, "staging file must also be quarantined synchronously");
  }

  // 3. Save-As fallback in NativeBridgeController MUST synchronously quarantine copied target
  const saveAsDest = join(root, "-saved-as.txt");
  const bridge = new NativeBridgeController({
    stateDir,
    getMainWindow: () => ({ isDestroyed: () => false }),
    getExpectedPort: () => 17777,
    browserManager: { downloads: dm, masked: false, setMasked: async () => {} },
    electron: {
      dialog: {
        showSaveDialog: async () => ({ canceled: false, filePath: saveAsDest }),
      },
      clipboard: { readText: () => "", writeText() {} },
    },
  });
  // Force runFileCommand to fail so saveBrowserDownload takes the local staging fallback branch
  bridge.runFileCommand = async () => {
    throw new Error("guest unavailable");
  };
  const frame = { url: "http://localhost:17777/" };
  const validEvent = { sender: { mainFrame: frame, getURL: () => frame.url }, senderFrame: frame };
  const saveRes = await bridge.handle(validEvent, {
    action: "saveBrowserDownload",
    id: rec.id,
    name: "-saved-as.txt",
  });
  assert.deepEqual(saveRes, { ok: true, path: saveAsDest });
  assert.equal(readFileSync(saveAsDest, "utf8"), "hello world!");
  if (process.platform === "darwin") {
    const saveAsAttr = execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", "--", saveAsDest], {
      encoding: "utf8",
    }).trim();
    assert.match(saveAsAttr, /^0081;[0-9a-f]+;LadyBox;$/);
  }
});

test("extractExtensionZip enforces streaming decompressed size limit even when ZIP header file_size is forged", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-ext-zip-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Valid extension ZIP extracts cleanly
  const validZip = join(root, "valid.zip");
  const validOut = join(root, "valid-out");
  mkdirSync(validOut, { recursive: true });
  execFileSync("/usr/bin/python3", [
    "-c",
    `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("manifest.json", '{"manifest_version":3,"name":"TestExt","version":"1.0.0"}')
    zf.writestr("bg.js", "console.log('ok');")
`,
    validZip,
  ]);
  const meta = await extractExtensionZip(validZip, validOut, { maxExtractedBytes: 64 * 1024 });
  assert.equal(meta.name, "TestExt");
  assert.equal(existsSync(join(validOut, "bg.js")), true);

  // 2. Forged-header Zip Bomb: actual deflate stream expands to 256 KiB while header claims 16 bytes
  const bombZip = join(root, "bomb.zip");
  const bombOut = join(root, "bomb-out");
  mkdirSync(bombOut, { recursive: true });
  execFileSync("/usr/bin/python3", [
    "-c",
    `
import struct, sys, zipfile
p = sys.argv[1]
with zipfile.ZipFile(p, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("manifest.json", '{"manifest_version":3,"name":"Bomb","version":"1.0.0"}')
    zf.writestr("bomb.bin", b"\\x00" * (256 * 1024))
data = bytearray(open(p, "rb").read())
# Patch uncompressed file_size (262144 = 0x00040000) in local header and central directory to 16 bytes
needle = struct.pack("<I", 256 * 1024)
patched = struct.pack("<I", 16)
count = data.count(needle)
assert count >= 2, f"expected >=2 size headers, got {count}"
data = data.replace(needle, patched)
open(p, "wb").write(data)
`,
    bombZip,
  ]);

  await assert.rejects(
    () => extractExtensionZip(bombZip, bombOut, { maxExtractedBytes: 64 * 1024 }),
    /128 MB/,
  );

  // 3. Backslash path traversal rejected
  const bsZip = join(root, "bs.zip");
  const bsOut = join(root, "bs-out");
  mkdirSync(bsOut, { recursive: true });
  execFileSync("/usr/bin/python3", [
    "-c",
    `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as zf:
    zf.writestr("..\\\\escape.txt", "nope")
`,
    bsZip,
  ]);
  await assert.rejects(() => extractExtensionZip(bsZip, bsOut), /非法路径/);
});
