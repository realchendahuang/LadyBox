import type { QueryClient } from "@tanstack/react-query";
import { type MutableRefObject, useCallback, useRef } from "react";
import { api, native } from "../api";
import { queryKeys } from "../api/query-client";
import { type StopStatusSnapshot, stopAndExit } from "../quit";
import {
  useOverlayStore,
  useWorkbenchStore,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../stores";
import type { WorkbenchStatus } from "../types/workbench";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface UseEnvironmentActionsOptions {
  queryClient: QueryClient;
  setupProgress: boolean;
  startingRef: MutableRefObject<boolean>;
  quitAfterStopRef: MutableRefObject<{ id: string | null } | null>;
  action: <T = unknown>(
    path: string,
    body?: Record<string, unknown>,
    method?: string,
  ) => Promise<T | null>;
  refreshStatus: () => Promise<void>;
}

/**
 * Environment lifecycle actions (start, stop, restart, quit-after-stop) and
 * isolated browser tab closing for the unified code-server workbench.
 */
export function useEnvironmentActions({
  queryClient,
  setupProgress,
  startingRef,
  quitAfterStopRef,
  action,
  refreshStatus,
}: UseEnvironmentActionsOptions) {
  const setStartRequest = useWorkbenchStore((state) => state.setStartRequest);
  const setTabs = useWorkspaceStore((state) => state.setTabs);
  const setBrowser = useWorkspaceStore((state) => state.setBrowser);
  const confirm = useOverlayStore((state) => state.confirm);
  const setQuitting = useOverlayStore((state) => state.setQuitting);

  const restartingRef = useRef(false);
  const stoppingRef = useRef(false);
  const closingTabRef = useRef(false);

  const startEnvironment = useCallback(
    async (options: Record<string, unknown> = {}) => {
      if (startingRef.current) return;
      startingRef.current = true;
      const previousJobId =
        queryClient.getQueryData<WorkbenchStatus>(queryKeys.status())?.job?.id ?? "";
      setStartRequest({ id: null });
      try {
        const result = await action<{ id?: string }>("/start", options);
        if (!result?.id) {
          setStartRequest(null);
        } else {
          const latestStatus = queryClient.getQueryData<WorkbenchStatus>(queryKeys.status());
          const latestJob = latestStatus?.job;
          const alreadyAdoptedOrSuperseded = Boolean(
            latestJob?.id &&
              (latestJob.id === result.id || latestJob.running || latestJob.id !== previousJobId),
          );
          setStartRequest(alreadyAdoptedOrSuperseded ? null : { id: result.id });
        }
        if (result) void refreshStatus();
      } catch (error) {
        setStartRequest(null);
        throw error;
      } finally {
        startingRef.current = false;
      }
    },
    [startingRef, queryClient, action, refreshStatus, setStartRequest],
  );

  const closeTab = useCallback(
    async (tab: WorkspaceTab) => {
      if (closingTabRef.current) return;
      closingTabRef.current = true;
      try {
        if (!(await action("/browser/close", { id: tab.id }))) return;
        setTabs((previous) => previous.filter((item) => item.id !== tab.id));
        setBrowser((previous) => {
          const nextTabs = (previous.tabs ?? []).filter((item) => item.id !== tab.id);
          return {
            ...previous,
            tabs: nextTabs,
            active: previous.active === tab.id ? nextTabs.at(-1)?.id || "" : previous.active,
          };
        });
      } finally {
        closingTabRef.current = false;
      }
    },
    [action, setTabs, setBrowser],
  );

  const stop = useCallback(async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    try {
      const ok = await confirm({
        title: setupProgress ? "停止环境安装？" : "停止隔离环境？",
        body: setupProgress
          ? "已下载的镜像与数据会保留，下次启动会继续。"
          : "正在运行的工作区、终端进程与隔离浏览器会关闭，项目文件和历史对话不受影响。",
        confirm: setupProgress ? "停止安装" : "停止环境",
        pendingLabel: "正在停止…",
      });
      if (ok !== true) return;
      await action("/stop", {});
      void refreshStatus();
    } finally {
      stoppingRef.current = false;
    }
  }, [confirm, setupProgress, action, refreshStatus]);

  const restartEnvironment = useCallback(async () => {
    if (restartingRef.current) return;
    restartingRef.current = true;
    try {
      const ok = await confirm({
        title: "重启隔离环境以切换原生直通挂载？",
        body: "将安全重启隔离环境以应用原生 virtiofs 高速挂载。重启期间工作区会短暂断开并在几秒内自动恢复。",
        confirm: "立即重启",
        pendingLabel: "正在重启…",
      });
      if (ok !== true) return;
      await action("/restart", {});
      void refreshStatus();
    } finally {
      restartingRef.current = false;
    }
  }, [confirm, action, refreshStatus]);

  const cancelAutomaticExit = useCallback(() => {
    quitAfterStopRef.current = null;
    setQuitting(null);
  }, [quitAfterStopRef, setQuitting]);

  const stopAndQuit = useCallback(async () => {
    const request: { id: string | null } = { id: null };
    quitAfterStopRef.current = request;
    setQuitting({ error: "" });
    try {
      const completed = await stopAndExit({
        stop: async () => {
          const job = await api<{ id?: string }>("/stop", {});
          if (job.id && quitAfterStopRef.current === request) {
            request.id = job.id;
          }
          return job;
        },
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
      if (completed && quitAfterStopRef.current === request) {
        quitAfterStopRef.current = null;
        setQuitting(null);
      }
    } catch (error) {
      if (quitAfterStopRef.current === request) {
        quitAfterStopRef.current = null;
        setQuitting({ error: getErrorMessage(error) });
      }
    }
  }, [quitAfterStopRef, setQuitting, queryClient]);

  return {
    startEnvironment,
    closeTab,
    stop,
    restartEnvironment,
    cancelAutomaticExit,
    stopAndQuit,
  };
}
