import type { QueryClient } from "@tanstack/react-query";
import { type MutableRefObject, useCallback } from "react";
import { api, native } from "../api";
import { queryKeys } from "../api/query-client";
import type { UseClaudeAccountsResult } from "../claude-accounts";
import { type CLISession, sessionsChanged } from "../cli-sessions";
import { type StopStatusSnapshot, stopAndExit } from "../quit";
import type { CLISessionEntry } from "../session-order";
import {
  type ProjectGroup,
  projectName,
  tabName,
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceMetadata,
  type WorkspaceTab,
} from "../stores";
import type { TerminalApiItem } from "../types/workbench";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface UseTerminalActionsOptions {
  queryClient: QueryClient;
  claudeProfiles: UseClaudeAccountsResult;
  tabs: WorkspaceTab[];
  displayTabs: WorkspaceTab[];
  metadata: WorkspaceMetadata;
  tabLayoutKey: string;
  groups: ProjectGroup[];
  workspace: string;
  contentWorkspace: string;
  active: string;
  other?: WorkspaceTab;
  split: boolean;
  setupProgress: boolean;
  terminalTriggerRef: MutableRefObject<HTMLButtonElement | null>;
  startingRef: MutableRefObject<boolean>;
  quitAfterStopRef: MutableRefObject<{ id: string | null } | null>;
  sessionOpenRequestRef: MutableRefObject<{ id: string; controller: AbortController } | null>;
  action: <T = unknown>(path: string, body?: Record<string, unknown>) => Promise<T | null>;
  select: (id: string, focusContent?: boolean) => Promise<void>;
  refreshStatus: () => Promise<void>;
}

/** Provides terminal/CLI session lifecycle, tab metadata/closing, and VM start/stop/quit actions. */
export function useTerminalActions({
  queryClient,
  claudeProfiles,
  tabs,
  displayTabs,
  metadata,
  tabLayoutKey,
  groups,
  workspace,
  contentWorkspace,
  active,
  other,
  split,
  setupProgress,
  terminalTriggerRef,
  startingRef,
  quitAfterStopRef,
  sessionOpenRequestRef,
  action,
  select,
  refreshStatus,
}: UseTerminalActionsOptions) {
  const setManagementPage = useWorkbenchStore((state) => state.setManagementPage);
  const setHome = useWorkbenchStore((state) => state.setHome);
  const setSelectedProject = useWorkbenchStore((state) => state.setSelectedProject);
  const setOpeningSession = useWorkbenchStore((state) => state.setOpeningSession);
  const setSessionOpenError = useWorkbenchStore((state) => state.setSessionOpenError);
  const setStartRequest = useWorkbenchStore((state) => state.setStartRequest);

  const setTabs = useWorkspaceStore((state) => state.setTabs);
  const setLayout = useWorkspaceStore((state) => state.setLayout);
  const setActive = useWorkspaceStore((state) => state.setActive);
  const removeTabFromStore = useWorkspaceStore((state) => state.removeTab);
  const changeTabMetadataInStore = useWorkspaceStore((state) => state.changeTabMetadata);
  const reorderTabsInStore = useWorkspaceStore((state) => state.reorderTabs);

  const notify = useOverlayStore((state) => state.notify);
  const confirm = useOverlayStore((state) => state.confirm);
  const openProjectDialog = useOverlayStore((state) => state.openProjectDialog);
  const openRename = useOverlayStore((state) => state.openRename);
  const setQuitting = useOverlayStore((state) => state.setQuitting);
  const setTerminalChoice = useOverlayStore((state) => state.setTerminalChoice);
  const toggleTerminalChoice = useOverlayStore((state) => state.toggleTerminalChoice);

  const startEnvironment = useCallback(
    async (options: Record<string, unknown> = {}) => {
      if (startingRef.current) return;
      startingRef.current = true;
      setStartRequest({ id: null });
      try {
        const result = await action<{ id?: string }>("/start", options);
        setStartRequest(result ? { id: result.id ?? null } : null);
        if (result) void refreshStatus();
      } finally {
        startingRef.current = false;
      }
    },
    [startingRef, action, refreshStatus, setStartRequest],
  );

  const showTerminal = useCallback(
    (result: TerminalApiItem) => {
      setManagementPage("");
      const tab: WorkspaceTab = {
        ...result,
        id: `terminal:${result.id}`,
        sessionId: result.id,
        terminalKind: result.kind,
        kind: "terminal",
      };
      setTabs((list) => [
        ...list.filter(
          (t) =>
            t.id !== tab.id && (!tab.cli_session_id || t.cli_session_id !== tab.cli_session_id),
        ),
        tab,
      ]);
      if (result.workspace) setSelectedProject(result.workspace);
      setHome(false);
      setActive(tab.id);
    },
    [setManagementPage, setTabs, setSelectedProject, setHome, setActive],
  );

  const createTerminal = useCallback(
    async (path: string, kind: string, loginAccountId?: string) => {
      setTerminalChoice(null);
      const result = await api<TerminalApiItem>("/terminals", {
        workspace: path,
        kind,
        ...(loginAccountId ? { claude_account_id: loginAccountId } : {}),
      });
      showTerminal(result);
      sessionsChanged();
      if (
        kind === "claude" &&
        result.claude_account_id &&
        !claudeProfiles.accounts?.some((profile) => profile.id === result.claude_account_id)
      ) {
        claudeProfiles.load();
      }
    },
    [setTerminalChoice, showTerminal, claudeProfiles],
  );

  const newTerminal = useCallback(
    (path = workspace, anchor: HTMLElement | null = terminalTriggerRef.current) => {
      if (!path) {
        openProjectDialog("");
        return;
      }
      toggleTerminalChoice(path, anchor);
    },
    [workspace, terminalTriggerRef, openProjectDialog, toggleTerminalChoice],
  );

  const newTerminalHere = useCallback(
    (event?: { currentTarget?: EventTarget | null }) => {
      const target =
        event?.currentTarget instanceof HTMLElement && event.currentTarget.tagName === "BUTTON"
          ? event.currentTarget
          : terminalTriggerRef.current;
      newTerminal(contentWorkspace, target);
    },
    [newTerminal, contentWorkspace, terminalTriggerRef],
  );

  const openSessionTerminal = useCallback(
    async (session: Pick<CLISession, "id" | "running">) => {
      if (session.running) return;
      if (sessionOpenRequestRef.current?.id === session.id) return;
      sessionOpenRequestRef.current?.controller.abort();
      const controller = new AbortController();
      const request = { id: session.id, controller };
      sessionOpenRequestRef.current = request;
      setOpeningSession(session.id);
      setSessionOpenError(null);
      const timer = setTimeout(
        () =>
          controller.abort(
            new Error("打开会话超时，历史已保留。请重新打开；若仍失败，请在设置中导出诊断包。"),
          ),
        60000,
      );
      try {
        const view = await api<{ desktop_terminal_id?: string }>(
          `/cli/sessions/${session.id}/open`,
          {},
          undefined,
          {},
          { signal: controller.signal },
        );
        const terminals = await api<TerminalApiItem[]>(
          "/terminals",
          undefined,
          undefined,
          {},
          { signal: controller.signal },
        );
        if (sessionOpenRequestRef.current !== request) return;
        const found = terminals.find(
          (item) => item.id === view.desktop_terminal_id && item.cli_session_id === session.id,
        );
        if (!found) throw new Error("终端状态已变化，请重新打开会话");
        showTerminal(found);
        sessionsChanged();
      } catch (error) {
        const errorCode =
          typeof error === "object" && error && "code" in error
            ? (error as { code?: string }).code
            : undefined;
        if (sessionOpenRequestRef.current === request && errorCode !== "connection_changed") {
          const reason = controller.signal.aborted ? controller.signal.reason : error;
          setSessionOpenError({
            id: session.id,
            message: getErrorMessage(reason),
          });
        }
      } finally {
        clearTimeout(timer);
        if (sessionOpenRequestRef.current === request) {
          sessionOpenRequestRef.current = null;
          setOpeningSession("");
        }
      }
    },
    [sessionOpenRequestRef, setOpeningSession, setSessionOpenError, showTerminal],
  );

  const archiveSession = useCallback(
    async (session: { id: string; title?: string }, anchor?: HTMLElement | null) => {
      await confirm({
        title: "归档这段会话？",
        body: "归档会关闭关联终端。历史将保留，可从设置中的已归档会话恢复。",
        confirm: "归档会话",
        pendingLabel: "正在归档…",
        anchor,
        submit: async () => {
          await api(`/cli/sessions/${session.id}/archive`, {});
          setTabs((list) => list.filter((tab) => tab.cli_session_id !== session.id));
          sessionsChanged();
          void refreshStatus();
        },
      });
    },
    [confirm, setTabs, refreshStatus],
  );

  const pinSession = useCallback(
    async (session: Pick<CLISessionEntry, "id" | "pinned">) => {
      try {
        await api(`/cli/sessions/${session.id}/metadata`, { pinned: !session.pinned });
        sessionsChanged();
      } catch (error) {
        notify(getErrorMessage(error));
      }
    },
    [notify],
  );

  const closeTab = useCallback(
    async (tab: WorkspaceTab, anchor?: HTMLElement | null) => {
      if (tab.cli_session_id) {
        await archiveSession({ id: tab.cli_session_id, title: tab.title }, anchor);
        return;
      }
      if (tab.kind === "terminal") {
        if (
          !tab.closed &&
          !(await confirm({
            title: "关闭这个终端会话？",
            body: "该终端中的交互命令可能被中断。网页和其他终端不受影响。",
            confirm: "关闭终端",
          }))
        ) {
          return;
        }
        try {
          await api(`/terminals/${tab.sessionId}`, undefined, "DELETE");
        } catch (error) {
          notify(getErrorMessage(error));
          return;
        }
      } else {
        if (!(await action("/browser/close", { id: tab.id }))) return;
      }

      removeTabFromStore(tab.id);

      const remainingTabs = tabs.filter((item) => item.id !== tab.id);
      if (tab.kind !== "terminal" && !remainingTabs.some((item) => item.kind !== "terminal")) {
        return;
      }
      if (split && other && (tab.id === active || tab.id === other.id)) {
        const remaining = tab.id === active ? other.id : active;
        setLayout({ active: remaining });
        await select(remaining);
      } else if (active === tab.id) {
        const group = displayTabs.filter((item) =>
          tab.kind === "terminal"
            ? item.kind === "terminal" && item.workspace === tab.workspace
            : item.kind !== "terminal",
        );
        const at = group.findIndex((item) => item.id === tab.id);
        const next = group[at + 1] || group[at - 1];
        if (next) await select(next.id);
        else setActive("");
      }
    },
    [
      archiveSession,
      confirm,
      notify,
      action,
      removeTabFromStore,
      tabs,
      split,
      other,
      active,
      setLayout,
      select,
      displayTabs,
      setActive,
    ],
  );

  const stop = useCallback(async () => {
    if (
      await confirm({
        title: setupProgress ? "停止安装环境？" : "停止当前环境？",
        body: setupProgress
          ? "当前安装任务会停止。下次启动环境时可以继续安装。"
          : "请先保存文件。当前终端会话会结束，浏览器登录和项目文件会保留。",
        confirm: setupProgress ? "停止安装" : "停止环境",
      })
    ) {
      await action("/stop");
    }
  }, [confirm, setupProgress, action]);

  const cancelAutomaticExit = useCallback(() => {
    quitAfterStopRef.current = null;
    setQuitting(null);
  }, [quitAfterStopRef, setQuitting]);

  const stopAndQuit = useCallback(async () => {
    const request = { id: null };
    quitAfterStopRef.current = request;
    setQuitting({ error: "" });
    try {
      await stopAndExit({
        stop: () => api<{ id?: string }>("/stop", {}),
        readStatus: () => api<StopStatusSnapshot>("/status"),
        exit: () => native("quitNow"),
        isCancelled: () => quitAfterStopRef.current !== request,
        onStatus: (nextStatus) => {
          queryClient.setQueryData(queryKeys.status(), (previous: unknown) =>
            previous && typeof previous === "object"
              ? { ...(previous as Record<string, unknown>), ...nextStatus }
              : nextStatus,
          );
        },
      });
    } catch (error) {
      if (quitAfterStopRef.current === request) {
        quitAfterStopRef.current = null;
        setQuitting({ error: getErrorMessage(error) });
      }
    }
  }, [quitAfterStopRef, setQuitting, queryClient]);

  const project = projectName(contentWorkspace, groups);

  const renameTab = useCallback(
    (tab: WorkspaceTab) => {
      openRename({
        id: tab.id,
        title: tabName({ ...tab, incognito: false }, metadata, project),
      });
    },
    [openRename, metadata, project],
  );

  const updateSharedMetadata = useCallback(
    async (tab: WorkspaceTab, changes: Record<string, unknown>) => {
      const updated = await api<TerminalApiItem>(`/terminals/${tab.sessionId}/metadata`, changes);
      setTabs((list) =>
        list.map((item) =>
          item.id === tab.id
            ? {
                ...item,
                title: updated.title,
                custom_title: updated.custom_title,
                pinned: updated.pinned,
                metadata_set: true,
              }
            : item,
        ),
      );
    },
    [setTabs],
  );

  const changeTabMetadata = useCallback(
    (next: WorkspaceMetadata) => {
      if (!changeTabMetadataInStore(tabLayoutKey, next)) {
        notify("未能保存界面偏好，请检查本地存储空间。");
      }
    },
    [changeTabMetadataInStore, tabLayoutKey, notify],
  );

  const pinTab = useCallback(
    (id: string) => {
      const tab = tabs.find((item) => item.id === id);
      const entry = metadata[id];
      const isPinned = Boolean(
        typeof entry === "object" && !Array.isArray(entry) && "pinned" in entry
          ? entry.pinned
          : false,
      );
      if (tab?.cli_session_id) {
        void updateSharedMetadata(tab, { pinned: !isPinned }).catch((error: unknown) =>
          notify(getErrorMessage(error)),
        );
        return;
      }
      changeTabMetadata({
        ...metadata,
        [id]: {
          ...(typeof entry === "object" && !Array.isArray(entry) ? entry : {}),
          pinned: !isPinned,
        },
      });
    },
    [tabs, metadata, updateSharedMetadata, notify, changeTabMetadata],
  );

  const reorder = useCallback(
    (from: string, to: string | null, scopeOrder?: readonly string[]) => {
      if (!to && !scopeOrder) return;
      if (
        !reorderTabsInStore(
          tabLayoutKey,
          displayTabs,
          from,
          to ?? from,
          scopeOrder ? [...scopeOrder] : undefined,
        )
      ) {
        notify("未能保存界面偏好，请检查本地存储空间。");
      }
    },
    [reorderTabsInStore, tabLayoutKey, displayTabs, notify],
  );

  return {
    startEnvironment,
    showTerminal,
    createTerminal,
    newTerminal,
    newTerminalHere,
    openSessionTerminal,
    archiveSession,
    pinSession,
    closeTab,
    stop,
    cancelAutomaticExit,
    stopAndQuit,
    renameTab,
    updateSharedMetadata,
    changeTabMetadata,
    pinTab,
    reorder,
  };
}
