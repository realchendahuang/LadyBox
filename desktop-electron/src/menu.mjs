import { createRequire } from "node:module";

const _require = createRequire(import.meta.url);
const defaultElectron = (() => {
  try {
    const mod = _require("electron");
    return typeof mod === "object" && mod !== null ? mod : null;
  } catch {
    return null;
  }
})();

/**
 * Builds the Apple HIG 6-menu bar & Dock menu for macOS.
 * Edit shortcuts route natively to whichever WebContents currently holds focus
 * (embedded isolated browser WebContentsView OR main workbench UI).
 */
export function setupApplicationMenus({
  getMainWindow,
  browserManager,
  onAction,
  onEditAction,
  onReloadWorkbench,
  onZoom,
  onExportDiagnostics,
  onCheckUpdate,
  onCompleteUpdate,
  onShowMainWindow,
  onQuitRequest,
  getControllerNeedsUpdate,
  appVersion = "",
  electron = defaultElectron,
}) {
  const { app, Menu, shell } = electron || {};
  if (appVersion && typeof app?.setAboutPanelOptions === "function") {
    app.setAboutPanelOptions({
      applicationName: "LadyBox",
      applicationVersion: String(appVersion),
      version: "",
      copyright: "Copyright © 2026 LadyBox. All rights reserved.",
    });
  }
  const sendEdit = (roleMethod, command) => {
    const embedded = browserManager?.hasFocusedEmbeddedView?.();
    if (embedded && !embedded.isDestroyed()) {
      if (typeof embedded[roleMethod] === "function") {
        embedded[roleMethod]();
      }
      return;
    }
    onEditAction(command, roleMethod);
  };

  const template = [
    // 1. Application menu
    {
      label: "LadyBox",
      submenu: [
        {
          label: "关于 LadyBox",
          click: () => app.showAboutPanel(),
        },
        {
          label: "检查应用更新…",
          click: () => onCheckUpdate(),
        },
        {
          label: "完成待安装更新…",
          visible: Boolean(getControllerNeedsUpdate?.()),
          click: () => onCompleteUpdate(),
        },
        { type: "separator" },
        {
          label: "设置…",
          accelerator: "Command+,",
          click: () => onAction("settings"),
        },
        { type: "separator" },
        { role: "services", label: "服务" },
        { type: "separator" },
        { role: "hide", label: "隐藏 LadyBox" },
        { role: "hideOthers", label: "隐藏其他" },
        { role: "unhide", label: "显示全部" },
        { type: "separator" },
        {
          label: "退出 LadyBox…",
          accelerator: "Command+Q",
          click: () => onQuitRequest(),
        },
      ],
    },
    // 2. File menu
    {
      label: "文件",
      submenu: [
        {
          label: "新建对话",
          accelerator: "Command+N",
          click: () => onAction("newConversation"),
        },
        {
          label: "打开项目…",
          accelerator: "Command+O",
          click: () => onAction("openProject"),
        },
        { type: "separator" },
        {
          label: "新建网页",
          accelerator: "Command+T",
          click: () => onAction("newTab"),
        },
        {
          label: "新建无痕网页",
          accelerator: "Command+Shift+N",
          click: () => onAction("newIncognitoTab"),
        },
        {
          label: "聚焦地址栏",
          accelerator: "Command+L",
          click: () => {
            void browserManager?.blur?.();
            onAction("focusAddressBar");
          },
        },
        {
          label: "页内查找",
          accelerator: "Command+F",
          click: () => {
            void browserManager?.blur?.();
            onAction("findInPage");
          },
        },
        {
          label: "网页开发者工具",
          accelerator: "Alt+Command+I",
          click: () => onAction("openBrowserDevTools"),
        },
        {
          label: "新建终端",
          accelerator: "Command+Shift+Return",
          click: () => onAction("newTerminal"),
        },
        {
          label: "关闭当前标签",
          accelerator: "Command+W",
          click: () => onAction("closeTab"),
        },
        { type: "separator" },
        {
          label: "关闭窗口（保留环境）",
          accelerator: "Command+Shift+W",
          click: () => {
            const win = getMainWindow?.();
            if (win && !win.isDestroyed()) win.close();
          },
        },
      ],
    },
    // 3. Edit menu
    {
      label: "编辑",
      submenu: [
        { label: "撤销", accelerator: "Command+Z", click: () => sendEdit("undo", "undo") },
        { label: "重做", accelerator: "Command+Shift+Z", click: () => sendEdit("redo", "redo") },
        { type: "separator" },
        { label: "剪切", accelerator: "Command+X", click: () => sendEdit("cut", "cut") },
        { label: "复制", accelerator: "Command+C", click: () => sendEdit("copy", "copy") },
        { label: "粘贴", accelerator: "Command+V", click: () => sendEdit("paste", "paste") },
        { label: "全选", accelerator: "Command+A", click: () => sendEdit("selectAll", "selectAll") },
      ],
    },
    // 4. View menu
    {
      label: "显示",
      submenu: [
        {
          label: "全局命令面板…",
          accelerator: "Command+K",
          click: () => {
            void browserManager?.blur?.();
            onAction("commandPalette");
          },
        },
        { type: "separator" },
        {
          label: "显示/隐藏侧栏",
          accelerator: "Command+B",
          click: () => onAction("toggleSidebar"),
        },
        {
          label: "显示/隐藏终端面板",
          accelerator: "Command+J",
          click: () => onAction("toggleTerminal"),
        },
        {
          label: "切换完整 IDE",
          accelerator: "Command+Shift+E",
          click: () => onAction("toggleIdeMode"),
        },
        { type: "separator" },
        {
          label: "重新加载",
          accelerator: "Command+R",
          click: () => onAction("reload"),
        },
        {
          label: "重载应用界面",
          accelerator: "Command+Option+R",
          click: () => onReloadWorkbench(),
        },
        { type: "separator" },
        {
          label: "实际大小",
          accelerator: "Command+0",
          click: () => onZoom("zoomReset", 0),
        },
        {
          label: "放大",
          accelerator: "Command+=",
          click: () => onZoom("zoomIn", 1),
        },
        {
          label: "缩小",
          accelerator: "Command+-",
          click: () => onZoom("zoomOut", -1),
        },
        { type: "separator" },
        {
          role: "togglefullscreen",
          label: "进入全屏",
          accelerator: "Control+Command+F",
        },
      ],
    },
    // 5. Window menu
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        { type: "separator" },
        { role: "front", label: "前置全部窗口" },
      ],
    },
    // 6. Help menu
    {
      label: "帮助",
      submenu: [
        {
          label: "LadyBox 使用文档",
          click: () => void shell.openExternal("https://ladybox.chendahuang.com/docs/"),
        },
        {
          label: "版本发布说明",
          click: () => void shell.openExternal("https://github.com/realchendahuang/LadyBox/releases"),
        },
        {
          label: "问题反馈…",
          click: () => void shell.openExternal("https://github.com/realchendahuang/LadyBox/issues"),
        },
        { type: "separator" },
        {
          label: "导出诊断包…",
          click: () => onExportDiagnostics(),
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));

  if (process.platform === "darwin" && app.dock) {
    const dockMenu = Menu.buildFromTemplate([
      {
        label: "打开 LadyBox 窗口",
        click: () => onShowMainWindow(),
      },
      {
        label: "打开项目…",
        click: () => {
          onShowMainWindow();
          onAction("openProject");
        },
      },
      {
        label: "新建终端",
        click: () => {
          onShowMainWindow();
          onAction("newTerminal");
        },
      },
      {
        label: "打开设置…",
        click: () => {
          onShowMainWindow();
          onAction("settings");
        },
      },
      { type: "separator" },
      {
        label: "检查应用更新…",
        click: () => onCheckUpdate(),
      },
    ]);
    app.dock.setMenu(dockMenu);
  }
}
