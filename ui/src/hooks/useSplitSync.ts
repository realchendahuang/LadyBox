import { type MutableRefObject, useCallback, useEffect, useRef } from "react";
import { api } from "../api";
import {
  type PaneSide,
  splitTab,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../stores";
import type { SplitDragController } from "../workspace-tabs";

interface ViewBeforeBrowserState {
  layout: { active: string; other?: string; side?: PaneSide };
  home: boolean;
  desktopOpen: boolean;
  selectedProject: string;
}

export interface UseSplitSyncOptions {
  tabs: WorkspaceTab[];
  webPanes: WorkspaceTab[];
  dualBrowser: boolean;
  leftId: string;
  rightId: string;
  split: boolean;
  busy: boolean;
  running: boolean;
  ready: boolean;
  browserAvailable: boolean;
  showHome: boolean;
  desktopOpen: boolean;
  workspaceBoxRef: MutableRefObject<HTMLElement | null>;
  selectTab: (id: string, focusContent?: boolean) => Promise<void>;
}

export interface UseSplitSyncResult {
  browserDismissedRef: MutableRefObject<boolean>;
  closeBrowser: () => void;
  splitDrag: SplitDragController;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Synchronizes dual-browser split commands (/browser/split), mixed-pane activation,
 * browser dismissal return destinations, and workspace drag-drop splitting.
 */
export function useSplitSync({
  tabs,
  webPanes,
  dualBrowser,
  leftId,
  rightId,
  split,
  busy,
  running,
  ready,
  browserAvailable,
  showHome,
  desktopOpen,
  workspaceBoxRef,
  selectTab,
}: UseSplitSyncOptions): UseSplitSyncResult {
  const layout = useWorkspaceStore((state) => state.layout);
  const browser = useWorkspaceStore((state) => state.browser);
  const setBrowser = useWorkspaceStore((state) => state.setBrowser);
  const setLayout = useWorkspaceStore((state) => state.setLayout);
  const setDropSide = useWorkspaceStore((state) => state.setDropSide);

  const selectedProject = useWorkbenchStore((state) => state.selectedProject);
  const setHome = useWorkbenchStore((state) => state.setHome);
  const setDesktopOpen = useWorkbenchStore((state) => state.setDesktopOpen);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);

  const notify = useOverlayStore((state) => state.notify);

  const viewBeforeBrowserRef = useRef<ViewBeforeBrowserState | null>(null);
  const browserDismissedRef = useRef(false);
  const browserVisible = !desktopOpen && !showHome && webPanes.length > 0;
  const browserWasVisibleRef = useRef(false);

  const closeBrowser = useCallback(() => {
    const previous = viewBeforeBrowserRef.current;
    const currentLayout = useWorkspaceStore.getState().layout;
    const currentTabs = useWorkspaceStore.getState().tabs;
    browserDismissedRef.current = true;
    const available = (id: string | undefined): id is string =>
      Boolean(id) && currentTabs.some((tab) => tab.id === id);
    const restored = previous?.layout;
    const restoredId = [restored?.active, restored?.other].find(available);
    setLayout(
      restoredId && restored
        ? {
            ...restored,
            active: restoredId,
            other:
              restored.other && restored.other !== restoredId && available(restored.other)
                ? restored.other
                : undefined,
          }
        : { active: currentLayout.active },
    );
    setHome(Boolean(previous?.home || (!previous?.desktopOpen && !restoredId)));
    setDesktopOpen(Boolean(previous?.desktopOpen));
    if (previous?.selectedProject) setSelectedProject(previous.selectedProject);
  }, [setLayout, setHome, setDesktopOpen, setSelectedProject]);

  useEffect(() => {
    // Preserve return destination until the last browser tab removal completes.
    if (browserWasVisibleRef.current && !tabs.some((tab) => tab.kind !== "terminal")) {
      closeBrowser();
    } else if (!browserVisible) {
      viewBeforeBrowserRef.current = {
        layout,
        home: showHome,
        desktopOpen,
        selectedProject,
      };
    }
    browserWasVisibleRef.current = browserVisible;
  }, [browserVisible, layout, showHome, desktopOpen, selectedProject, tabs, closeBrowser]);

  const splitQueueRef = useRef<Promise<void>>(Promise.resolve());
  const requestedSplitRef = useRef(false);
  const nativeSplit = browser.split;
  const activeRef = useRef(layout.active);
  activeRef.current = layout.active;

  const needsSplitTeardown = Boolean(!leftId && nativeSplit);
  useEffect(() => {
    if (!ready || !browserAvailable) {
      requestedSplitRef.current = false;
      return undefined;
    }
    if (!leftId && !requestedSplitRef.current && !needsSplitTeardown) return undefined;
    requestedSplitRef.current = Boolean(leftId);
    let cancelled = false;
    const apply = async () => {
      if (cancelled) return;
      const id = activeRef.current;
      try {
        const result = await api<{ split?: typeof browser.split }>("/browser/split", {
          left: leftId,
          right: rightId,
          id: leftId ? (id === rightId ? rightId : leftId) : id,
        });
        if (!cancelled) {
          setBrowser((previous) => ({ ...previous, split: result.split }));
        }
      } catch {
        if (!cancelled) {
          const currentTabs = useWorkspaceStore.getState().tabs;
          notify(
            currentTabs.some((tab) => [leftId, rightId].includes(tab.id) && tab.incognito)
              ? "无痕标签可与终端分屏；两个网页分屏目前仅支持普通标签。"
              : "无法调整浏览器分屏。请确认环境组件已更新，两个网页属于同一浏览器配置，且客机 Chromium 为 155 或更高版本。",
          );
          setLayout((previous) => ({ active: previous.active }));
        }
      }
    };
    splitQueueRef.current = splitQueueRef.current.then(apply);
    return () => {
      cancelled = true;
    };
  }, [leftId, rightId, ready, browserAvailable, needsSplitTeardown, notify, setBrowser, setLayout]);

  const mixedBrowserId = split && !dualBrowser ? webPanes[0]?.id : undefined;
  useEffect(() => {
    if (ready && mixedBrowserId && mixedBrowserId !== browser.active) {
      api("/browser/activate", { id: mixedBrowserId }).catch((error: unknown) =>
        notify(getErrorMessage(error)),
      );
    }
  }, [mixedBrowserId, ready, browser.active, notify]);

  const destination = useCallback(
    (id: string, x: number, y: number): PaneSide | null => {
      const box = workspaceBoxRef.current?.getBoundingClientRect();
      if (
        !box ||
        busy ||
        !running ||
        desktopOpen ||
        tabs.length < 2 ||
        document.elementFromPoint(x, y)?.closest(".chrome") ||
        !tabs.some((tab) => tab.id === id) ||
        tabs.find((tab) => tab.id === id)?.kind === "browser-settings" ||
        tabs.find((tab) => tab.id === activeRef.current)?.kind === "browser-settings" ||
        x < box.left ||
        x > box.right ||
        y < box.top ||
        y > box.bottom
      ) {
        return null;
      }
      const splitRatio = dualBrowser && nativeSplit?.fraction ? nativeSplit.fraction : 0.5;
      return x < box.left + box.width * splitRatio ? "left" : "right";
    },
    [workspaceBoxRef, busy, running, desktopOpen, tabs, dualBrowser, nativeSplit?.fraction],
  );

  const splitDrag: SplitDragController = {
    clear: () => setDropSide(null),
    hover: (id, x, y) => {
      const side = destination(id, x, y);
      setDropSide(side);
      return side;
    },
    drop: (id, x, y) => {
      const side = destination(id, x, y);
      if (!side) return false;
      setLayout((previous) => splitTab(previous, tabs, id, side));
      void selectTab(id);
      return true;
    },
  };

  return {
    browserDismissedRef,
    closeBrowser,
    splitDrag,
  };
}
