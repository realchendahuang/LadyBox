import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setupApplicationMenus } from "../src/menu.mjs";
import { NativeBridgeController, resolveInitialWindowAppearance } from "../src/native-bridge.mjs";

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
