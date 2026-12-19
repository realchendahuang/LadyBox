import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32 as zlibCrc32, deflateRawSync } from "node:zlib";
import {
  applyQuarantineAttr,
  copyQuarantinedFileAtomic,
  finalizeQuarantinedFile,
  HostDownloadManager,
} from "../src/downloads.mjs";
import { extractExtensionZip } from "../src/extensions.mjs";
import { setupApplicationMenus } from "../src/menu.mjs";
import {
  applyWindowAppearance,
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
  let capturedAboutOptions = null;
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
    appVersion: "0.1.11-rc.1",
    electron: {
      app: {
        dock: null,
        showAboutPanel() {},
        setAboutPanelOptions(opts) {
          capturedAboutOptions = opts;
        },
      },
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

  assert.deepEqual(capturedAboutOptions, {
    applicationName: "LadyBox",
    applicationVersion: "0.1.11-rc.1",
    version: "",
    copyright: "Copyright © 2026 LadyBox. All rights reserved.",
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

test("resolveInitialWindowAppearance defaults to system theme and respects dark/light Radix Sand background colors", (t) => {
  const darkNativeTheme = { themeSource: "light", shouldUseDarkColors: true };
  const initialDark = resolveInitialWindowAppearance(
    { mode: "system", translucent: false, lightBackground: "#fdfdfc", darkBackground: "#101010" },
    darkNativeTheme,
  );
  assert.equal(darkNativeTheme.themeSource, "system");
  assert.equal(initialDark.mode, "system");
  assert.equal(initialDark.backgroundColor, "#101010");
  assert.equal(initialDark.vibrancy, undefined);

  const lightNativeTheme = { themeSource: "dark", shouldUseDarkColors: false };
  const initialLight = resolveInitialWindowAppearance(
    { mode: "system", translucent: false, lightBackground: "#fdfdfc", darkBackground: "#101010" },
    lightNativeTheme,
  );
  assert.equal(lightNativeTheme.themeSource, "system");
  assert.equal(initialLight.backgroundColor, "#fdfdfc");

  // Omitted backgrounds fall back to Radix Sand Light (#fdfdfc) / Dark (#101010)
  const fallbackDark = resolveInitialWindowAppearance({ mode: "system", translucent: false }, darkNativeTheme);
  assert.equal(fallbackDark.backgroundColor, "#101010");
  const fallbackLight = resolveInitialWindowAppearance({ mode: "system", translucent: false }, lightNativeTheme);
  assert.equal(fallbackLight.backgroundColor, "#fdfdfc");

  const defaultTranslucent = resolveInitialWindowAppearance(undefined, darkNativeTheme);
  assert.equal(defaultTranslucent.mode, "system");
  assert.equal(defaultTranslucent.vibrancy, "sidebar");
  assert.equal(defaultTranslucent.backgroundColor, "#00000000");

  // loadSavedAppearance and applyWindowAppearance also default to Radix Sand fallbacks
  const stateDir = mkdtempSync(join(tmpdir(), "ladybox-appearance-test-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const bridge = new NativeBridgeController({
    stateDir,
    getMainWindow: () => null,
    getExpectedPort: () => 17777,
  });
  assert.deepEqual(bridge.loadSavedAppearance(), {
    mode: "system",
    translucent: true,
    lightBackground: "#fdfdfc",
    darkBackground: "#101010",
  });

  const applied = [];
  const fakeWin = {
    isDestroyed: () => false,
    setBackgroundColor(color) {
      applied.push(color);
    },
    setVibrancy() {},
  };
  applyWindowAppearance(fakeWin, { mode: "light", translucent: false }, lightNativeTheme);
  applyWindowAppearance(fakeWin, { mode: "dark", translucent: false }, darkNativeTheme);
  assert.deepEqual(applied, ["#fdfdfc", "#101010"]);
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

  // 4. Save-As fallback cleans up temp file and never leaves unquarantined destination if applyQuarantine fails
  const failedDir = join(root, "quarantine-fail-dir");
  mkdirSync(failedDir, { recursive: true });
  const failedDest = join(failedDir, "must-not-exist.txt");
  const failingBridge = new NativeBridgeController({
    stateDir,
    getMainWindow: () => ({ isDestroyed: () => false }),
    getExpectedPort: () => 17777,
    browserManager: { downloads: dm, masked: false, setMasked: async () => {} },
    applyQuarantine: () => {
      throw new Error("xattr failed");
    },
    electron: {
      dialog: {
        showSaveDialog: async () => ({ canceled: false, filePath: failedDest }),
      },
      clipboard: { readText: () => "", writeText() {} },
    },
  });
  failingBridge.runFileCommand = async () => {
    throw new Error("guest unavailable");
  };
  await assert.rejects(
    () =>
      failingBridge.handle(validEvent, {
        action: "saveBrowserDownload",
        id: rec.id,
        name: "must-not-exist.txt",
      }),
    /xattr failed/,
  );
  assert.equal(existsSync(failedDest), false, "destination file must not be left behind if quarantine fails");
  assert.deepEqual(readdirSync(failedDir), [], "temp file must be cleaned up after quarantine failure");

  // 5. Workbench download finalization applies quarantine and removes destination on failure
  const wbStageDir = join(root, "wb-stage");
  const wbDestDir = join(root, "wb-dest");
  mkdirSync(wbStageDir, { recursive: true });
  mkdirSync(wbDestDir, { recursive: true });
  const wbStageFile = join(wbStageDir, "artifact.sh");
  const wbDestFile = join(wbDestDir, "artifact.sh");
  writeFileSync(wbStageFile, "#!/bin/sh\necho hi\n");
  finalizeQuarantinedFile(wbStageFile, wbDestFile);
  assert.equal(existsSync(wbDestFile), true);
  if (process.platform === "darwin") {
    const wbAttr = execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", "--", wbDestFile], {
      encoding: "utf8",
    }).trim();
    assert.match(wbAttr, /^0081;[0-9a-f]+;LadyBox;$/);
  }
  const wbStageFail = join(wbStageDir, "bad.sh");
  const wbDestFail = join(wbDestDir, "bad.sh");
  writeFileSync(wbStageFail, "payload");
  assert.throws(
    () =>
      finalizeQuarantinedFile(wbStageFail, wbDestFail, {
        applyQuarantine: () => {
          throw new Error("quarantine denied");
        },
      }),
    /quarantine denied/,
  );
  assert.equal(existsSync(wbDestFail), false);
  assert.throws(
    () =>
      copyQuarantinedFileAtomic(wbDestFile, wbDestFail, {
        applyQuarantine: () => {
          throw new Error("quarantine denied");
        },
      }),
    /quarantine denied/,
  );
  assert.equal(existsSync(wbDestFail), false);
});

function buildSyntheticZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data ?? "", "utf8");
    const method = item.method ?? 8;
    const payload = method === 8 ? deflateRawSync(raw) : raw;
    const crc = (item.crc32 !== undefined ? item.crc32 : zlibCrc32(raw)) >>> 0;
    const uncompressedSize = item.claimedUncompressedSize ?? raw.length;
    const externalAttr = item.externalAttr ?? (item.name.endsWith("/") ? 0o040755 << 16 : 0o100644 << 16);
    const flags = item.flags ?? 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0314, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(uncompressedSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(externalAttr >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("extractExtensionZip natively extracts Store/Deflate ZIPs via node:zlib and blocks zip-bomb, zip-slip, symlinks, special files, and corrupt archives", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-ext-zip-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Valid extension ZIP (mixed Store + Deflate + nested folder) extracts cleanly
  const validZip = join(root, "valid.zip");
  const validOut = join(root, "valid-out");
  mkdirSync(validOut, { recursive: true });
  writeFileSync(
    validZip,
    buildSyntheticZip([
      { name: "ext-root/", data: "", method: 0 },
      {
        name: "ext-root/manifest.json",
        data: JSON.stringify({
          manifest_version: 3,
          name: "TestExt",
          version: "1.0.0",
          description: "Native zlib test",
          permissions: ["storage"],
          host_permissions: ["https://example.com/*"],
        }),
        method: 8,
      },
      { name: "ext-root/bg.js", data: "console.log('ok');", method: 0 },
    ]),
  );
  const meta = await extractExtensionZip(validZip, validOut, { maxExtractedBytes: 64 * 1024 });
  assert.equal(meta.name, "TestExt");
  assert.equal(meta.relative, "ext-root");
  assert.deepEqual(meta.permissions, ["storage"]);
  assert.equal(readFileSync(join(validOut, "ext-root", "bg.js"), "utf8"), "console.log('ok');");

  // 2. Forged-header Zip Bomb: actual deflate stream expands to 256 KiB while header claims 16 bytes
  const bombZip = join(root, "bomb.zip");
  const bombOut = join(root, "bomb-out");
  mkdirSync(bombOut, { recursive: true });
  writeFileSync(
    bombZip,
    buildSyntheticZip([
      { name: "manifest.json", data: '{"manifest_version":3,"name":"Bomb","version":"1.0.0"}', method: 8 },
      { name: "bomb.bin", data: Buffer.alloc(256 * 1024, 0), method: 8, claimedUncompressedSize: 16 },
    ]),
  );
  await assert.rejects(
    () => extractExtensionZip(bombZip, bombOut, { maxExtractedBytes: 64 * 1024 }),
    /128 MB/,
  );

  // 3. Zip-slip path traversal (../, ..\, and leading /) rejected
  for (const [idx, badName] of ["../escape.txt", "..\\escape.txt", "/etc/passwd", "sub/../../escape.txt"].entries()) {
    const zPath = join(root, `slip-${idx}.zip`);
    const zOut = join(root, `slip-out-${idx}`);
    mkdirSync(zOut, { recursive: true });
    writeFileSync(zPath, buildSyntheticZip([{ name: badName, data: "nope", method: 0 }]));
    await assert.rejects(() => extractExtensionZip(zPath, zOut), /非法路径/);
  }

  // 4. Symlink entry rejected
  const linkZip = join(root, "symlink.zip");
  const linkOut = join(root, "symlink-out");
  mkdirSync(linkOut, { recursive: true });
  writeFileSync(
    linkZip,
    buildSyntheticZip([
      { name: "manifest.json", data: '{"manifest_version":3,"name":"Sym","version":"1.0.0"}', method: 0 },
      { name: "evil-link", data: "/etc/passwd", method: 0, externalAttr: (0o120777 << 16) >>> 0 },
    ]),
  );
  await assert.rejects(() => extractExtensionZip(linkZip, linkOut), /符号链接/);

  // 5. Special UNIX file type (FIFO) rejected
  const fifoZip = join(root, "fifo.zip");
  const fifoOut = join(root, "fifo-out");
  mkdirSync(fifoOut, { recursive: true });
  writeFileSync(
    fifoZip,
    buildSyntheticZip([{ name: "pipe", data: "", method: 0, externalAttr: (0o010644 << 16) >>> 0 }]),
  );
  await assert.rejects(() => extractExtensionZip(fifoZip, fifoOut), /不支持的文件类型/);

  // 6. Corrupted CRC-32 and truncated/invalid ZIP rejected
  const badCrcZip = join(root, "bad-crc.zip");
  const badCrcOut = join(root, "bad-crc-out");
  mkdirSync(badCrcOut, { recursive: true });
  writeFileSync(
    badCrcZip,
    buildSyntheticZip([
      { name: "manifest.json", data: '{"manifest_version":3,"name":"Crc","version":"1.0.0"}', method: 8, crc32: 0xdeadbeef },
    ]),
  );
  await assert.rejects(() => extractExtensionZip(badCrcZip, badCrcOut), /校验失败|已损坏/);

  const corruptZip = join(root, "corrupt.zip");
  const corruptOut = join(root, "corrupt-out");
  mkdirSync(corruptOut, { recursive: true });
  writeFileSync(corruptZip, Buffer.from("not a zip archive at all"));
  await assert.rejects(() => extractExtensionZip(corruptZip, corruptOut), /格式无效|已损坏/);

  // 7. Forbidden high-risk permissions (proxy, privacy, nativeMessaging, debugger, vpnProvider) rejected
  for (const perm of ["proxy", "privacy", "nativeMessaging", "debugger", "vpnProvider"]) {
    const riskZip = join(root, `risk-${perm}.zip`);
    const riskOut = join(root, `risk-out-${perm}`);
    mkdirSync(riskOut, { recursive: true });
    writeFileSync(
      riskZip,
      buildSyntheticZip([
        {
          name: "manifest.json",
          data: JSON.stringify({
            manifest_version: 3,
            name: `Risk-${perm}`,
            version: "1.0.0",
            permissions: ["storage", perm],
          }),
          method: 8,
        },
      ]),
    );
    await assert.rejects(() => extractExtensionZip(riskZip, riskOut), /禁止的高危权限/);
  }

  // Optional forbidden permissions are also rejected
  const optRiskZip = join(root, "risk-optional.zip");
  const optRiskOut = join(root, "risk-optional-out");
  mkdirSync(optRiskOut, { recursive: true });
  writeFileSync(
    optRiskZip,
    buildSyntheticZip([
      {
        name: "manifest.json",
        data: JSON.stringify({
          manifest_version: 3,
          name: "OptRisk",
          version: "1.0.0",
          permissions: ["storage"],
          optional_permissions: ["privacy"],
        }),
        method: 8,
      },
    ]),
  );
  await assert.rejects(() => extractExtensionZip(optRiskZip, optRiskOut), /禁止的高危权限/);
});
