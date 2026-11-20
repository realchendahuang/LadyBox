import { type MutableRefObject, useEffect } from "react";
import { native } from "../api";
import { primaryModifier } from "../platform";
import { isRemoteClient, useOverlayStore, useWorkbenchStore, type WorkspaceTab } from "../stores";
import type { TerminalControls, WorkbenchRemoteHandle, WorkbenchStatus } from "../types/workbench";

export interface UseWorkbenchKeyboardOptions {
  status: WorkbenchStatus | undefined;
  current: WorkspaceTab | undefined;
  switchTabs: WorkspaceTab[];
  active: string;
  busy: boolean;
  running: boolean;
  terminal: boolean;
  showHome: boolean;
  macGuest: boolean;
  projectsAvailable: boolean;
  storageRecovery: boolean;
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
  terminalControlsRef: MutableRefObject<Map<string, TerminalControls>>;
  quitAfterStopRef: MutableRefObject<{ id: string | null } | null>;
  newPage: () => Promise<unknown>;
  openBrowserPage: (url?: string, incognito?: boolean) => Promise<unknown>;
  newTerminalHere: () => void;
  closeTab: (tab: WorkspaceTab) => Promise<void>;
  selectTab: (id: string, focusContent?: boolean) => Promise<void>;
  stopAndQuit: () => Promise<void>;
}

/**
 * Registers global keyboard shortcuts, desktop menu bridges (`window.cageWorkbenchAction`),
 * and clipboard/edit command bridges (`window.cageEditAction`).
 */
export function useWorkbenchKeyboard({
  status,
  current,
  switchTabs,
  active,
  busy,
  running,
  terminal,
  showHome,
  macGuest,
  projectsAvailable,
  storageRecovery,
  remoteRef,
  terminalControlsRef,
  quitAfterStopRef,
  newPage,
  openBrowserPage,
  newTerminalHere,
  closeTab,
  selectTab,
  stopAndQuit,
}: UseWorkbenchKeyboardOptions): void {
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const managementPage = useWorkbenchStore((state) => state.managementPage);
  const desktopOpen = useWorkbenchStore((state) => state.desktopOpen);
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const fatal = useWorkbenchStore((state) => state.fatal);
  const openSettings = useWorkbenchStore((state) => state.openSettings);
  const setDesktopOpen = useWorkbenchStore((state) => state.setDesktopOpen);

  const dialog = useOverlayStore((state) => state.dialog);
  const projectDialog = useOverlayStore((state) => state.projectDialog);
  const rename = useOverlayStore((state) => state.rename);
  const transfer = useOverlayStore((state) => state.transfer);
  const details = useOverlayStore((state) => state.details);
  const safetyOpen = useOverlayStore((state) => state.safetyOpen);
  const terminalChoice = useOverlayStore((state) => state.terminalChoice);
  const finishDialog = useOverlayStore((state) => state.finishDialog);
  const setDialog = useOverlayStore((state) => state.setDialog);
  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      // Workbench shortcuts can stop the event before remote input sees it.
      window.dispatchEvent(new Event("cage-input-interrupted"));
      if (document.querySelector("[data-environment-dialog]") || !primaryModifier(event)) return;
      const k = event.key.toLowerCase();
      if (document.querySelector("[data-browser-dialog], .mac-login-fullscreen")) {
        if (k === "w") {
          event.preventDefault();
          event.stopImmediatePropagation();
          document.dispatchEvent(new Event("cage-close-modal"));
        }
        return;
      }
      if (dialog) {
        if (k === "w") {
          event.preventDefault();
          event.stopImmediatePropagation();
          void finishDialog(false);
        }
        return;
      }
      if (k === "," && !projectDialog && !rename) {
        event.preventDefault();
        event.stopImmediatePropagation();
        openSettings();
        return;
      }
      if (
        settingsOpen ||
        managementPage ||
        transfer ||
        details ||
        safetyOpen ||
        projectDialog ||
        terminalChoice ||
        rename
      ) {
        if (k === "w") {
          event.preventDefault();
          event.stopImmediatePropagation();
          document.dispatchEvent(new Event("cage-close-modal"));
        }
        return;
      }
      const targetElement = event.target instanceof Element ? event.target : null;
      // The guest owns Chrome's address bar, tabs and browser shortcuts.
      if (
        macGuest &&
        !showHome &&
        !desktopOpen &&
        !terminal &&
        targetElement?.closest(".mac-claude-frame")
      ) {
        return;
      }
      let handle: (() => unknown) | undefined;
      if (k === "o") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.shiftKey) {
          document.dispatchEvent(new Event("cage-show-favorites"));
          return;
        }
        if (projectsAvailable && !busy && running) openProjectDialog("");
        return;
      }
      if (k === "t" && !event.shiftKey) handle = newPage;
      if (k === "n" && event.shiftKey) handle = () => openBrowserPage(undefined, true);
      if (k === "d") handle = () => document.dispatchEvent(new Event("cage-add-favorite"));
      if (k === "enter" && event.shiftKey) handle = newTerminalHere;
      if (k === "l") {
        handle = () => {
          const tabElement = [...document.querySelectorAll<HTMLElement>("[data-browser-tab]")].find(
            (node) => node.dataset.browserTab === active,
          );
          const input = tabElement?.querySelector<HTMLInputElement>(".address-bar input");
          input?.focus();
          input?.select();
        };
      }
      if (k === "w" && current && !desktopOpen) handle = () => closeTab(current);
      if (/^[1-9]$/.test(k)) {
        const tab = k === "9" ? switchTabs.at(-1) : switchTabs[Number(k) - 1];
        if (tab) handle = () => selectTab(tab.id);
      }
      if (event.shiftKey && ["[", "]", "{", "}"].includes(k) && switchTabs.length > 0) {
        const direction = ["[", "{"].includes(k) ? -1 : 1;
        const at = switchTabs.findIndex((t) => t.id === active);
        const tab = switchTabs[(at + direction + switchTabs.length) % switchTabs.length];
        if (tab) handle = () => selectTab(tab.id);
      }
      if (handle) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!busy && (status?.ready || (running && k === "enter") || (k === "w" && terminal))) {
          void handle();
        }
      }
    };

    window.addEventListener("keydown", key, true);

    window.cageEditAction = (command: string) => {
      if (document.querySelector(".mac-login-fullscreen")) return false;
      if (
        settingsOpen ||
        managementPage ||
        transfer ||
        dialog ||
        details ||
        safetyOpen ||
        projectDialog ||
        terminalChoice ||
        rename ||
        showHome
      ) {
        return false;
      }
      if (terminal && current) {
        return terminalControlsRef.current.get(current.id)?.edit(command) || false;
      }
      return remoteRef.current?.edit(command) || false;
    };

    window.cageWorkbenchAction = async (command: string) => {
      window.dispatchEvent(new Event("cage-input-interrupted"));
      if (document.querySelector(".mac-login-fullscreen")) {
        if (command === "closeTab" || command === "quit") {
          document.dispatchEvent(new Event("cage-close-modal"));
        }
        if (command !== "quit") return;
      }
      if (document.querySelector("[data-environment-dialog]")) {
        if (command === "closeTab") document.dispatchEvent(new Event("cage-close-modal"));
        return;
      }
      if (command === "settings") {
        if (!projectDialog && !rename && !dialog) openSettings();
        return;
      }
      if (storageRecovery && ["openProject", "newTab", "newTerminal"].includes(command)) {
        openSettings("project");
        return;
      }
      if (command === "openProject") {
        if (
          projectsAvailable &&
          !busy &&
          running &&
          !settingsOpen &&
          !managementPage &&
          !dialog &&
          !projectDialog &&
          !rename
        ) {
          openProjectDialog("");
        }
        return;
      }
      if (
        (settingsOpen || managementPage || dialog || projectDialog || terminalChoice || rename) &&
        ["newTab", "newTerminal"].includes(command)
      ) {
        return;
      }
      if (command === "newTab" && status?.ready) await newPage();
      if (command === "newTerminal" && status?.vm_running) newTerminalHere();
      if (command === "closeTab") {
        if (document.querySelector("[data-browser-dialog], .mac-login-fullscreen")) {
          document.dispatchEvent(new Event("cage-close-modal"));
          return;
        }
        if (dialog) {
          void finishDialog(false);
        } else if (
          settingsOpen ||
          managementPage ||
          transfer ||
          details ||
          safetyOpen ||
          projectDialog ||
          terminalChoice ||
          rename
        ) {
          document.dispatchEvent(new Event("cage-close-modal"));
        } else if (desktopOpen) {
          setDesktopOpen(false);
        } else if (macGuest && current && !terminal && !showHome) {
          remoteRef.current?.closeNativeTab?.();
        } else if (current) {
          await closeTab(current);
        }
      }
      if (command === "quit") {
        if (quitAfterStopRef.current) return;
        if (isRemoteClient()) {
          await native("quitNow");
          return;
        }
        if (status && !connectionError && !status.vm_running && !busy) {
          await native("quitNow");
          return;
        }
        if (connectionError || fatal) {
          setDialog({
            title: "退出 Lady Box",
            body: "工作台连接已中断，暂时无法确认环境状态。仍在运行的后台任务会继续。",
            confirm: "仅退出桌面应用",
            pending: false,
            error: "",
            resolve: (confirmed) => {
              if (confirmed) void native("quitNow");
            },
          });
          return;
        }
        setDialog({
          title: "退出 Lady Box",
          body: "退出前请保存文件和设置。可以保留环境，让后台任务继续运行；下次打开会重新连接。",
          confirm: "停止环境并退出",
          secondary: "保留运行并退出",
          pending: false,
          error: "",
          resolve: async (result) => {
            if (result === "secondary") {
              await native("quitNow");
            } else if (result) {
              await stopAndQuit();
            }
          },
        });
      }
    };

    return () => {
      window.removeEventListener("keydown", key, true);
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
    current,
    switchTabs,
    busy,
    running,
    active,
    connectionError,
    fatal,
    projectDialog,
    rename,
    showHome,
    macGuest,
    desktopOpen,
    terminal,
    projectsAvailable,
    storageRecovery,
    terminalChoice,
    remoteRef,
    terminalControlsRef,
    quitAfterStopRef,
    openSettings,
    setDesktopOpen,
    finishDialog,
    setDialog,
    openProjectDialog,
    newPage,
    openBrowserPage,
    newTerminalHere,
    closeTab,
    selectTab,
    stopAndQuit,
  ]);
}
