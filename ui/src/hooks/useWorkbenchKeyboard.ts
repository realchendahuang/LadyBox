import { type MutableRefObject, useEffect, useRef } from "react";
import { native } from "../api";
import { primaryModifier } from "../platform";
import { useOverlayStore, useWorkbenchStore, type WorkspaceTab } from "../stores";
import type { WorkbenchRemoteHandle, WorkbenchStatus } from "../types/workbench";

declare global {
  interface Window {
    __cagePendingOpenProjectPath?: string;
  }
}

export interface UseWorkbenchKeyboardOptions {
  status: WorkbenchStatus | undefined;
  busy: boolean;
  running: boolean;
  storageRecovery: boolean;
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
  quitAfterStopRef: MutableRefObject<{ id: string | null } | null>;
  stopAndQuit: () => Promise<void>;
  workspaceActive?: boolean;
  ideLayoutMode?: "pure" | "ide";
  browserDrawerOpen?: boolean;
  activeDrawerBrowserTab?: WorkspaceTab;
  ideOrigin?: string;
  onToggleSidebar?: () => void;
  onToggleTerminal?: () => void;
  onNewTerminal?: () => void;
  onNewConversation?: () => void;
  onToggleIdeMode?: () => void;
  onNewDrawerTab?: () => unknown;
  onNewDrawerIncognitoTab?: () => unknown;
  onCloseDrawerTab?: (tab: WorkspaceTab) => unknown;
  onReloadBrowser?: (tabId: string) => unknown;
}

const LOCALHOST_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i;

function consumePendingOpenProjectPath(): string {
  if (typeof window === "undefined") return "";
  const raw = window.__cagePendingOpenProjectPath;
  if (typeof raw !== "string") return "";
  delete window.__cagePendingOpenProjectPath;
  return raw.trim();
}

/**
 * Registers global keyboard shortcuts, desktop menu bridges (`window.cageWorkbenchAction`),
 * code-server iframe shortcut bridge (`ladybox:shortcut`), Dock folder drop bridge,
 * and clipboard/edit command bridges (`window.cageEditAction`).
 */
export function useWorkbenchKeyboard({
  status,
  busy,
  running,
  storageRecovery,
  remoteRef,
  quitAfterStopRef,
  stopAndQuit,
  workspaceActive = false,
  ideLayoutMode = "pure",
  browserDrawerOpen = false,
  activeDrawerBrowserTab,
  ideOrigin = "",
  onToggleSidebar,
  onToggleTerminal,
  onNewTerminal,
  onNewConversation,
  onToggleIdeMode,
  onNewDrawerTab,
  onNewDrawerIncognitoTab,
  onCloseDrawerTab,
  onReloadBrowser,
}: UseWorkbenchKeyboardOptions): void {
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const managementPage = useWorkbenchStore((state) => state.managementPage);
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const fatal = useWorkbenchStore((state) => state.fatal);
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed);
  const openSettings = useWorkbenchStore((state) => state.openSettings);
  const closeSettings = useWorkbenchStore((state) => state.closeSettings);
  const setManagementPage = useWorkbenchStore((state) => state.setManagementPage);
  const setSidebarCollapsed = useWorkbenchStore((state) => state.setSidebarCollapsed);

  const dialog = useOverlayStore((state) => state.dialog);
  const projectDialog = useOverlayStore((state) => state.projectDialog);
  const transfer = useOverlayStore((state) => state.transfer);
  const details = useOverlayStore((state) => state.details);
  const safetyOpen = useOverlayStore((state) => state.safetyOpen);
  const finishDialog = useOverlayStore((state) => state.finishDialog);
  const confirm = useOverlayStore((state) => state.confirm);
  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);
  const newDrawerTabInFlightRef = useRef(false);
  const closeDrawerTabInFlightRef = useRef(false);

  useEffect(() => {
    const runNewDrawerTab = async () => {
      if (!onNewDrawerTab || newDrawerTabInFlightRef.current) return;
      newDrawerTabInFlightRef.current = true;
      try {
        await onNewDrawerTab();
      } finally {
        newDrawerTabInFlightRef.current = false;
      }
    };

    const runCloseDrawerTab = async (tab: WorkspaceTab) => {
      if (!onCloseDrawerTab || closeDrawerTabInFlightRef.current) return;
      closeDrawerTabInFlightRef.current = true;
      try {
        await onCloseDrawerTab(tab);
      } finally {
        closeDrawerTabInFlightRef.current = false;
      }
    };

    const hasTopDialog = () => Boolean(document.querySelector('[role="dialog"]'));
    const hasBlockingOverlay = () =>
      hasTopDialog() ||
      settingsOpen ||
      Boolean(managementPage) ||
      Boolean(transfer) ||
      Boolean(dialog) ||
      details ||
      safetyOpen ||
      Boolean(projectDialog);

    const toggleSidebar = () => {
      if (onToggleSidebar) {
        onToggleSidebar();
      } else {
        setSidebarCollapsed(!sidebarCollapsed, true);
      }
    };

    const openDroppedProjectPath = (rawPath: string) => {
      const target = rawPath.trim();
      if (!target) return;
      if (storageRecovery) {
        openSettings("project");
        return;
      }
      if (useOverlayStore.getState().dialog) return;
      if (useWorkbenchStore.getState().settingsOpen) closeSettings();
      if (useWorkbenchStore.getState().managementPage) setManagementPage("");
      openProjectDialog(target);
    };

    const pendingOnMount = consumePendingOpenProjectPath();
    if (pendingOnMount) {
      openDroppedProjectPath(pendingOnMount);
    }

    const onOpenProjectPathEvent = (event: Event) => {
      const detail = (event as CustomEvent<string | { path?: unknown } | undefined>).detail;
      const eventPath =
        typeof detail === "string"
          ? detail.trim()
          : detail && typeof detail === "object" && typeof detail.path === "string"
            ? detail.path.trim()
            : "";
      const consumedPending = consumePendingOpenProjectPath();
      const targetPath = eventPath || consumedPending;
      if (targetPath) {
        openDroppedProjectPath(targetPath);
      }
    };

    const onIdeMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; action?: unknown } | null | undefined;
      if (!data || typeof data !== "object" || data.type !== "ladybox:shortcut") return;
      if (ideOrigin) {
        if (event.origin !== ideOrigin) return;
      } else if (!event.origin || !LOCALHOST_ORIGIN_RE.test(event.origin)) {
        return;
      }
      const action = typeof data.action === "string" ? data.action : "";
      if (!action) return;
      window.dispatchEvent(new Event("cage-input-interrupted"));
      if (action === "settings") {
        const liveOverlay = useOverlayStore.getState();
        const liveWorkbench = useWorkbenchStore.getState();
        if (!liveOverlay.projectDialog && !liveOverlay.dialog && !hasTopDialog()) {
          if (liveWorkbench.settingsOpen) {
            document.dispatchEvent(new Event("cage-close-modal"));
          } else {
            openSettings();
          }
        }
        return;
      }
      if (action === "toggleSidebar") {
        if (!hasTopDialog() && !settingsOpen && !managementPage && !dialog) {
          toggleSidebar();
        }
        return;
      }
      if (action === "toggleTerminal") {
        if (workspaceActive && !hasBlockingOverlay() && !busy && status?.ready) {
          onToggleTerminal?.();
        }
        return;
      }
      if (action === "openProject") {
        if (storageRecovery) {
          openSettings("project");
          return;
        }
        if (!busy && running && !hasBlockingOverlay()) {
          openProjectDialog("");
        }
        return;
      }
      if (action === "newTerminal") {
        if (storageRecovery) {
          openSettings("project");
          return;
        }
        if (workspaceActive && !hasBlockingOverlay() && !busy && status?.ready) {
          onNewTerminal?.();
        }
        return;
      }
      if (action === "closeTab") {
        if (
          document.querySelector("[data-environment-dialog]") ||
          document.querySelector("[data-browser-dialog]")
        ) {
          document.dispatchEvent(new Event("cage-close-modal"));
          return;
        }
        if (dialog) {
          void finishDialog(false);
          return;
        }
        if (hasBlockingOverlay()) {
          document.dispatchEvent(new Event("cage-close-modal"));
          return;
        }
        if (workspaceActive && browserDrawerOpen && !busy && activeDrawerBrowserTab) {
          void runCloseDrawerTab(activeDrawerBrowserTab).catch(() => {});
        }
        return;
      }
      if (action === "newTab") {
        if (storageRecovery) {
          openSettings("project");
          return;
        }
        if (
          workspaceActive &&
          browserDrawerOpen &&
          !hasBlockingOverlay() &&
          !busy &&
          status?.ready
        ) {
          void runNewDrawerTab().catch(() => {});
        }
        return;
      }
      if (!workspaceActive || hasBlockingOverlay() || busy || !status?.ready) return;
      if (action === "newConversation") {
        onNewConversation?.();
      } else if (action === "toggleIdeMode") {
        onToggleIdeMode?.();
      }
    };

    const key = (event: KeyboardEvent) => {
      // Workbench shortcuts can stop the event before remote input sees it.
      window.dispatchEvent(new Event("cage-input-interrupted"));
      if (document.querySelector("[data-environment-dialog]") || !primaryModifier(event)) return;
      const k = event.key.toLowerCase();
      const plainMod = !event.shiftKey && !event.altKey;
      const shiftMod = event.shiftKey && !event.altKey;
      if (document.querySelector("[data-browser-dialog]")) {
        if (k === "w" && plainMod) {
          event.preventDefault();
          event.stopImmediatePropagation();
          document.dispatchEvent(new Event("cage-close-modal"));
        }
        return;
      }
      if (dialog) {
        if (k === "w" && plainMod) {
          event.preventDefault();
          event.stopImmediatePropagation();
          void finishDialog(false);
        }
        return;
      }
      if (k === "," && plainMod && !projectDialog && !hasTopDialog()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (settingsOpen) {
          document.dispatchEvent(new Event("cage-close-modal"));
        } else {
          openSettings();
        }
        return;
      }
      if (hasBlockingOverlay()) {
        if (k === "w" && plainMod) {
          event.preventDefault();
          event.stopImmediatePropagation();
          document.dispatchEvent(new Event("cage-close-modal"));
        }
        return;
      }
      if (k === "b" && plainMod) {
        event.preventDefault();
        event.stopImmediatePropagation();
        toggleSidebar();
        return;
      }
      if (k === "o" && plainMod) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!busy && running) openProjectDialog("");
        return;
      }
      if (!workspaceActive) return;

      let handle: (() => unknown) | undefined;
      if (k === "enter" && shiftMod && onNewTerminal) {
        handle = onNewTerminal;
      } else if (k === "j" && plainMod && onToggleTerminal) {
        handle = onToggleTerminal;
      } else if (k === "n" && plainMod && onNewConversation) {
        handle = onNewConversation;
      } else if (k === "e" && shiftMod && onToggleIdeMode) {
        handle = onToggleIdeMode;
      } else if (browserDrawerOpen) {
        if (k === "t" && plainMod && onNewDrawerTab) {
          handle = () => runNewDrawerTab().catch(() => {});
        } else if (k === "n" && shiftMod && onNewDrawerIncognitoTab) {
          handle = () => Promise.resolve(onNewDrawerIncognitoTab()).catch(() => {});
        } else if (k === "w" && plainMod && activeDrawerBrowserTab && onCloseDrawerTab) {
          handle = () => runCloseDrawerTab(activeDrawerBrowserTab).catch(() => {});
        } else if (k === "r" && plainMod && activeDrawerBrowserTab && onReloadBrowser) {
          handle = () => onReloadBrowser(activeDrawerBrowserTab.id);
        } else if (k === "l" && plainMod) {
          handle = () => {
            const input = document.querySelector<HTMLInputElement>(
              '.ide-browser-drawer input[aria-label="抽屉浏览器地址栏"]',
            );
            input?.focus();
            input?.select();
          };
        }
      }
      if (handle) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.repeat && ["t", "w", "n", "enter", "j"].includes(k)) {
          return;
        }
        if (!busy && status?.ready) {
          void handle();
        }
      }
    };

    window.addEventListener("keydown", key, true);
    window.addEventListener("message", onIdeMessage);
    window.addEventListener("cage-open-project-path", onOpenProjectPathEvent);

    window.cageEditAction = (command: string) => {
      if (hasBlockingOverlay()) {
        return false;
      }
      return remoteRef.current?.edit(command) || false;
    };

    const handleWorkbenchAction = async (command: string): Promise<boolean | undefined> => {
      window.dispatchEvent(new Event("cage-input-interrupted"));
      if (command === "zoomIn" || command === "zoomOut" || command === "zoomReset") {
        // Defer to native shell pageZoom.
        return false;
      }
      if (command === "quit") {
        if (quitAfterStopRef.current) {
          void confirm({
            title: "正在停止环境",
            body: "隔离环境仍在停止中。可以继续等待停止完成后自动退出，或立即仅退出桌面应用（后台停止任务会继续完成）。",
            confirm: "继续等待",
            secondary: "仅退出桌面应用",
          }).then((choice) => {
            if (choice === "secondary") {
              quitAfterStopRef.current = null;
              useOverlayStore.getState().setQuitting(null);
              void native("quitNow");
            }
          });
          return true;
        }
        if (status && !connectionError && !status.vm_running && !busy) {
          await native("quitNow");
          return true;
        }
        if (connectionError || fatal || !status) {
          void confirm({
            title: "退出 LadyBox",
            body:
              connectionError || fatal
                ? "工作台连接已中断，暂时无法确认环境状态。仍在运行的后台任务会继续。"
                : "工作台正在连接中，暂时无法确认环境状态。仍在运行的后台任务会继续。",
            confirm: "仅退出桌面应用",
          }).then((confirmed) => {
            if (confirmed) void native("quitNow");
          });
          return true;
        }
        const activeJobKind = status?.job?.running ? status.job.kind || "" : "";
        const quitDialogCopy =
          activeJobKind === "storage"
            ? {
                title: "正在调整环境存储，确认退出？",
                body: "当前正在执行环境存储迁移或维护任务。此时停止环境可能中断磁盘写入并导致存储异常，建议等待完成，或选择「保留运行并退出」让后台继续完成。",
                danger: true,
              }
            : activeJobKind === "snapshot"
              ? {
                  title: "正在执行环境快照任务，确认退出？",
                  body: "当前正在创建或恢复环境快照。此时停止环境会中断快照写入并可能留下不完整状态，建议等待完成，或选择「保留运行并退出」让后台继续执行。",
                  danger: true,
                }
              : activeJobKind === "update" || activeJobKind === "environment-update"
                ? {
                    title: "正在更新环境组件，确认退出？",
                    body: "当前正在更新隔离环境组件。此时停止环境会中断升级流程，建议等待更新完成，或选择「保留运行并退出」让后台继续执行。",
                    danger: true,
                  }
                : {
                    title: "退出 LadyBox",
                    body: "退出前请保存文件和设置。可以保留环境，让后台任务继续运行；下次打开会重新连接。",
                    danger: false,
                  };
        void confirm({
          title: quitDialogCopy.title,
          body: quitDialogCopy.body,
          confirm: "停止环境并退出",
          secondary: "保留运行并退出",
          danger: quitDialogCopy.danger,
        }).then(async (result) => {
          if (result === "secondary") {
            await native("quitNow");
          } else if (result) {
            await stopAndQuit();
          }
        });
        return true;
      }
      if (document.querySelector("[data-environment-dialog]")) {
        if (command === "closeTab") document.dispatchEvent(new Event("cage-close-modal"));
        return true;
      }
      if (command === "reload") {
        if (hasBlockingOverlay() || busy) return true;
        if (
          workspaceActive &&
          browserDrawerOpen &&
          activeDrawerBrowserTab &&
          status?.ready &&
          onReloadBrowser
        ) {
          await onReloadBrowser(activeDrawerBrowserTab.id);
        }
        return true;
      }
      if (command === "settings") {
        if (!projectDialog && !dialog && !hasTopDialog()) {
          if (settingsOpen) {
            document.dispatchEvent(new Event("cage-close-modal"));
          } else {
            openSettings();
          }
        }
        return true;
      }
      if (command === "toggleSidebar") {
        if (!hasTopDialog() && !settingsOpen && !managementPage && !dialog) {
          toggleSidebar();
        }
        return true;
      }
      if (command === "toggleTerminal") {
        if (workspaceActive && !hasBlockingOverlay() && !busy && status?.ready) {
          onToggleTerminal?.();
        }
        return true;
      }
      if (command === "newConversation") {
        if (workspaceActive && !hasBlockingOverlay() && !busy && status?.ready) {
          onNewConversation?.();
        }
        return true;
      }
      if (command === "toggleIdeMode") {
        if (workspaceActive && !hasBlockingOverlay() && !busy && status?.ready) {
          onToggleIdeMode?.();
        }
        return true;
      }
      if (storageRecovery && ["openProject", "newTab", "newTerminal"].includes(command)) {
        openSettings("project");
        return true;
      }
      if (command === "openProject") {
        const pendingPath = consumePendingOpenProjectPath();
        if (pendingPath) {
          openDroppedProjectPath(pendingPath);
          return true;
        }
        const liveOverlay = useOverlayStore.getState();
        const liveWorkbench = useWorkbenchStore.getState();
        if (
          !busy &&
          running &&
          !hasTopDialog() &&
          !liveWorkbench.settingsOpen &&
          !liveWorkbench.managementPage &&
          !liveOverlay.dialog &&
          !liveOverlay.projectDialog
        ) {
          openProjectDialog("");
        }
        return true;
      }
      if (hasBlockingOverlay() && ["newTab", "newTerminal"].includes(command)) {
        return true;
      }
      if (command === "newTab") {
        if (workspaceActive) {
          if (!browserDrawerOpen) {
            return ideLayoutMode !== "ide";
          }
          if (!busy && status?.ready && onNewDrawerTab) {
            await runNewDrawerTab();
          }
        }
        return true;
      }
      if (command === "newTerminal") {
        if (workspaceActive && !busy && status?.ready) {
          onNewTerminal?.();
        }
        return true;
      }
      if (command === "closeTab") {
        if (document.querySelector("[data-browser-dialog]")) {
          document.dispatchEvent(new Event("cage-close-modal"));
          return true;
        }
        if (dialog) {
          void finishDialog(false);
          return true;
        }
        if (hasBlockingOverlay()) {
          document.dispatchEvent(new Event("cage-close-modal"));
          return true;
        }
        if (workspaceActive) {
          if (!browserDrawerOpen) {
            return ideLayoutMode !== "ide";
          }
          if (!busy && activeDrawerBrowserTab && onCloseDrawerTab) {
            await runCloseDrawerTab(activeDrawerBrowserTab);
          }
        }
        return true;
      }
      return undefined;
    };

    window.cageWorkbenchAction = handleWorkbenchAction as unknown as Window["cageWorkbenchAction"];

    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("message", onIdeMessage);
      window.removeEventListener("cage-open-project-path", onOpenProjectPathEvent);
      delete window.cageWorkbenchAction;
      delete window.cageEditAction;
    };
  }, [
    status,
    settingsOpen,
    managementPage,
    safetyOpen,
    details,
    transfer,
    dialog,
    busy,
    running,
    connectionError,
    fatal,
    sidebarCollapsed,
    projectDialog,
    storageRecovery,
    remoteRef,
    quitAfterStopRef,
    openSettings,
    closeSettings,
    setManagementPage,
    setSidebarCollapsed,
    finishDialog,
    confirm,
    openProjectDialog,
    stopAndQuit,
    workspaceActive,
    ideLayoutMode,
    browserDrawerOpen,
    activeDrawerBrowserTab,
    ideOrigin,
    onToggleSidebar,
    onToggleTerminal,
    onNewTerminal,
    onNewConversation,
    onToggleIdeMode,
    onNewDrawerTab,
    onNewDrawerIncognitoTab,
    onCloseDrawerTab,
    onReloadBrowser,
  ]);
}
