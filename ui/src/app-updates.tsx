import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import { useActiveQueryClient } from "./panel-helpers";

declare global {
  interface Window {
    cageWindowVisible?: boolean;
  }
}

export type AppUpdatePhase =
  | "idle"
  | "checking"
  | "downloading"
  | "downloaded"
  | "verifying"
  | "installing"
  | "available"
  | "ready"
  | "current"
  | "failed"
  | "waiting"
  | "manual";

export interface AppUpdateState {
  phase: AppUpdatePhase | (string & {});
  message?: string;
  latestVersion?: string;
  retryAt?: string;
  retryable?: boolean;
  totalBytes?: number;
  receivedBytes?: number;
}

export interface UseAppUpdatesResult {
  state: AppUpdateState;
  run: (operation: "check" | "install" | "status", options?: { manual?: boolean }) => Promise<void>;
  available: boolean;
  startupFailure: string;
  coolingDown: boolean;
}

const ACTIVE_PHASES = new Set(["checking", "downloading", "downloaded", "verifying", "installing"]);
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;
const RETRY_INTERVAL = 5 * 60 * 1000;
const IDLE_STATE: AppUpdateState = { phase: "idle", message: "" };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Tracks native desktop application update status and triggers periodic update checks. */
export function useAppUpdates(): UseAppUpdatesResult {
  const activeQueryClient = useActiveQueryClient();
  const available = nativeAvailable();
  const [startupFailure, setStartupFailure] = useState("");
  const [retryClock, setRetryClock] = useState<number>(Date.now);
  const requestPending = useRef(false);
  const lastCheck = useRef(0);
  const initialChecked = useRef(false);

  const statusQuery = useQuery<AppUpdateState>(
    {
      queryKey: queryKeys.appUpdates.all(),
      enabled: available,
      initialData: IDLE_STATE,
      queryFn: async () => {
        const next = await native<AppUpdateState>("appUpdate", { operation: "status" });
        return next?.phase ? next : IDLE_STATE;
      },
      retry: false,
      staleTime: Number.POSITIVE_INFINITY,
    },
    activeQueryClient,
  );

  const state = statusQuery.data ?? IDLE_STATE;
  const current = useRef<AppUpdateState>(state);
  current.current = state;

  const retryAt = Date.parse(state.retryAt || "");
  const coolingDown = state.phase === "failed" && retryAt > retryClock;

  const updateMutation = useMutation<
    AppUpdateState | undefined,
    Error,
    "check" | "install" | "status"
  >(
    {
      mutationFn: (operation) => native<AppUpdateState>("appUpdate", { operation }),
      onSuccess: (next) => {
        if (next?.phase) {
          current.current = next;
          activeQueryClient.setQueryData(queryKeys.appUpdates.all(), next);
        }
      },
      onError: (error) => {
        const next: AppUpdateState = {
          ...current.current,
          phase: "failed",
          message: errorMessage(error),
          retryable: true,
        };
        current.current = next;
        activeQueryClient.setQueryData(queryKeys.appUpdates.all(), next);
      },
    },
    activeQueryClient,
  );

  const mutateRef = useRef(updateMutation.mutateAsync);
  mutateRef.current = updateMutation.mutateAsync;

  const run = useCallback(
    async (operation: "check" | "install" | "status", options?: { manual?: boolean }) => {
      if (!available || requestPending.current || ACTIVE_PHASES.has(current.current.phase)) {
        return;
      }
      if (
        !options?.manual &&
        (operation === "check" || operation === "install") &&
        Date.parse(current.current.retryAt || "") > Date.now()
      ) {
        return;
      }
      requestPending.current = true;
      if (operation === "check") lastCheck.current = Date.now();
      if (operation === "install") {
        const optimistic: AppUpdateState = { ...current.current, phase: "checking" };
        current.current = optimistic;
        activeQueryClient.setQueryData(queryKeys.appUpdates.all(), optimistic);
      }
      try {
        await mutateRef.current(operation);
      } catch {
        // Handled by mutation onError.
      } finally {
        requestPending.current = false;
      }
    },
    [available, activeQueryClient],
  );

  useEffect(() => {
    if (!statusQuery.error) return;
    const failedState: AppUpdateState = {
      phase: "failed",
      message: errorMessage(statusQuery.error),
      retryable: true,
    };
    current.current = failedState;
    activeQueryClient.setQueryData(queryKeys.appUpdates.all(), failedState);
  }, [statusQuery.error, activeQueryClient]);

  useEffect(() => {
    if (!available || initialChecked.current || !statusQuery.isFetched) return;
    initialChecked.current = true;
    const next = statusQuery.data;
    if (next?.phase === "failed") {
      setStartupFailure(next.message || "上次应用更新未完成");
    }
    if (!next || ["idle", "current", "failed", "waiting", "manual"].includes(next.phase)) {
      void run("check");
    }
  }, [available, statusQuery.isFetched, statusQuery.data, run]);

  useEffect(() => {
    if (!coolingDown) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const remaining = retryAt - Date.now();
      if (remaining <= 0) {
        setRetryClock(Date.now());
        return;
      }
      timer = setTimeout(
        () => {
          setRetryClock(Date.now());
          if (retryAt > Date.now()) schedule();
        },
        Math.min(60000, remaining),
      );
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [coolingDown, retryAt]);

  useEffect(() => {
    if (!available) return;
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<AppUpdateState | undefined>).detail;
      if (detail?.phase) {
        current.current = detail;
        activeQueryClient.setQueryData(queryKeys.appUpdates.all(), detail);
      }
    };
    const check = () => {
      if (document.visibilityState === "hidden" || window.cageWindowVisible === false) return;
      const phase = current.current.phase;
      const interval = phase === "failed" || phase === "waiting" ? RETRY_INTERVAL : CHECK_INTERVAL;
      const parsedRetry = Date.parse(current.current.retryAt || "");
      const deadline =
        phase === "failed" && Number.isFinite(parsedRetry)
          ? parsedRetry
          : lastCheck.current + interval;
      if (
        ["idle", "current", "failed", "waiting", "available", "manual"].includes(phase) &&
        Date.now() >= deadline
      ) {
        void run("check");
      }
    };
    window.addEventListener("cage-app-update", receive);
    window.addEventListener("focus", check);
    window.addEventListener("cage-window-visibility", check);
    document.addEventListener("visibilitychange", check);
    const timer = setInterval(check, 60 * 1000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("cage-app-update", receive);
      window.removeEventListener("focus", check);
      window.removeEventListener("cage-window-visibility", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [available, activeQueryClient, run]);

  useEffect(() => {
    if (!startupFailure) return;
    const timer = setTimeout(() => setStartupFailure(""), 8000);
    return () => clearTimeout(timer);
  }, [startupFailure]);

  return { state, run, available, startupFailure, coolingDown };
}

export interface AppUpdateButtonProps {
  updates: UseAppUpdatesResult;
}

/** Renders the circular native app update indicator button and transient error banner. */
export function AppUpdateButton({ updates }: AppUpdateButtonProps) {
  const { state, run, available, startupFailure, coolingDown } = updates;
  const busy = ACTIVE_PHASES.has(state.phase);
  const failed = state.phase === "failed";
  // A platform that installs packages itself reports "manual" with the newer
  // version; the button then opens the release page instead of installing.
  const manual = state.phase === "manual";
  const visible = Boolean(
    state.latestVersion &&
      ["available", "ready", "failed", "manual", ...ACTIVE_PHASES].includes(state.phase),
  );
  const announcedFailure = useRef("");
  const [failure, setFailure] = useState("");

  useEffect(() => {
    if (failed && visible && state.message && announcedFailure.current !== state.message) {
      announcedFailure.current = state.message;
      setFailure(state.message);
    }
    if (!failed) {
      announcedFailure.current = "";
      setFailure("");
    }
  }, [failed, visible, state.message]);

  useEffect(() => {
    if (!failure) return;
    const timer = setTimeout(() => setFailure(""), 8000);
    return () => clearTimeout(timer);
  }, [failure]);

  if (!available || (!visible && !startupFailure)) return null;

  const downloading = state.phase === "downloading";
  const totalBytes = state.totalBytes ?? 0;
  const percent =
    totalBytes > 0
      ? Math.max(0, Math.min(100, Math.floor(((state.receivedBytes || 0) / totalBytes) * 100)))
      : null;

  const label = downloading
    ? `正在下载更新${percent === null ? "" : ` ${percent}%`}`
    : state.phase === "verifying" || state.phase === "downloaded"
      ? "正在验证更新"
      : state.phase === "installing"
        ? "正在安装更新，完成后自动重启"
        : state.phase === "checking"
          ? "正在准备更新"
          : coolingDown || failed
            ? "重试更新"
            : manual
              ? "查看新版本"
              : "下载更新";

  const hint = coolingDown
    ? `${state.message || "更新源请求受限"}（将于 ${new Date(state.retryAt || "").toLocaleString()} 后恢复自动检查，点击可立即手动重试）`
    : failed
      ? `${state.message || "更新未完成"}，点击重试`
      : busy
        ? label
        : manual
          ? `新版本 ${state.latestVersion} 已发布。${state.message ? `${state.message.trim().replace(/[。.!！]+$/, "")}。` : ""}点击打开发布页面。`
          : `更新至 ${state.latestVersion}。请先保存工作，点击后将自动停止环境、安装并重启。`;

  const showDownloadPercent = downloading && percent !== null;
  const circumference = 2 * Math.PI * 15;
  const miniCircumference = 2 * Math.PI * 6;

  return (
    <>
      {visible && (
        <button
          type="button"
          className={`app-update-button relative border-0 rounded-full cursor-[var(--control-cursor,default)] focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2 disabled:opacity-100 disabled:cursor-progress ${
            showDownloadPercent
              ? "flex-none h-[26px] min-h-[26px] px-2.5 inline-flex items-center justify-center gap-1.5"
              : "flex-[0_0_24px] w-6 h-6 min-h-6 p-0 grid place-items-center"
          } ${
            failed
              ? "bg-danger text-[var(--danger-ink,#ffffff)] hover:enabled:brightness-95"
              : "bg-focus text-accent-ink hover:enabled:bg-[color-mix(in_srgb,var(--focus)_85%,var(--strong))]"
          }${busy ? " busy" : ""}${failed ? " failed" : ""}`}
          aria-label={label}
          title={hint}
          disabled={busy}
          onClick={() => {
            setFailure("");
            if (manual) {
              void native("appReference", { kind: "releases" }).catch((error: unknown) =>
                setFailure(errorMessage(error)),
              );
            } else {
              void run("install", { manual: true });
            }
          }}
        >
          {showDownloadPercent ? (
            <>
              <svg
                className="app-update-ring w-3.5 h-3.5 shrink-0 -rotate-90"
                viewBox="0 0 16 16"
                role="progressbar"
                aria-label="更新下载进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
              >
                <circle
                  className="app-update-ring-track fill-none stroke-[color-mix(in_srgb,currentColor_28%,transparent)]"
                  strokeWidth={2}
                  cx="8"
                  cy="8"
                  r="6"
                />
                <circle
                  className="app-update-ring-value fill-none stroke-current transition-[stroke-dashoffset] duration-180 linear motion-reduce:transition-none"
                  strokeWidth={2}
                  strokeLinecap="round"
                  cx="8"
                  cy="8"
                  r="6"
                  strokeDasharray={miniCircumference}
                  strokeDashoffset={miniCircumference * (1 - percent / 100)}
                />
              </svg>
              <span className="app-update-percent text-xs font-mono font-medium tabular-nums leading-none">
                {percent}%
              </span>
            </>
          ) : busy ? (
            <svg
              className="app-update-ring absolute inset-0 w-full h-full indeterminate animate-spin motion-reduce:animate-none"
              viewBox="0 0 36 36"
              role="progressbar"
              aria-label={label}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <g transform="rotate(-90 18 18)">
                <circle
                  className="app-update-ring-track fill-none stroke-[color-mix(in_srgb,currentColor_28%,transparent)]"
                  strokeWidth={2}
                  cx="18"
                  cy="18"
                  r="15"
                />
                <circle
                  className="app-update-ring-value fill-none stroke-current transition-[stroke-dashoffset] duration-180 linear motion-reduce:transition-none"
                  strokeWidth={2}
                  strokeLinecap="round"
                  cx="18"
                  cy="18"
                  r="15"
                  strokeDasharray={circumference}
                  strokeDashoffset={circumference * 0.75}
                />
              </g>
            </svg>
          ) : failed ? (
            <RefreshCw size={13} strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <ArrowDownToLine size={13} strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>
      )}
      {(failure || startupFailure) && (
        <div
          className="app-update-error fixed left-3.5 bottom-3.5 z-[60] max-w-[min(340px,calc(100vw-28px))] px-3 py-2 border border-line rounded-md bg-paper dark:bg-chrome text-ink shadow-popover text-sm leading-[1.45]"
          role="alert"
        >
          {(() => {
            const rawMessage = (failure || startupFailure).trim();
            if (!visible) return rawMessage;
            const trimmed = rawMessage.replace(/[。.!！]+$/, "");
            return `${trimmed}${coolingDown ? "。自动检查冷却中，可点击更新按钮手动重试。" : "。可点击更新按钮重试。"}`;
          })()}
        </div>
      )}
    </>
  );
}
