import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, ExternalLink, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import { ToneGlass, TonePortal } from "./components/tone";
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
  | "waiting";

export type AppUpdateInstallMode = "auto" | "manual";

export type AppUpdateManualReason = "adhoc" | "dev" | "dmg" | "";

export type AppUpdateChannel = "stable" | "prerelease";

export interface AppUpdateState {
  phase: AppUpdatePhase | (string & {});
  message?: string;
  latestVersion?: string;
  prerelease?: boolean;
  channel?: AppUpdateChannel | (string & {});
  installMode?: AppUpdateInstallMode;
  manualReason?: AppUpdateManualReason | (string & {});
  retryAt?: string;
  retryable?: boolean;
  totalBytes?: number;
  receivedBytes?: number;
}

export type AppUpdateOperation = "check" | "install" | "status" | "cancel";

export interface UseAppUpdatesResult {
  state: AppUpdateState;
  run: (operation: AppUpdateOperation, options?: { manual?: boolean }) => Promise<void>;
  available: boolean;
  startupFailure: string;
  coolingDown: boolean;
  installingPreflight?: boolean;
}

const ACTIVE_PHASES = new Set(["checking", "downloading", "downloaded", "verifying", "installing"]);
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;
const RETRY_INTERVAL = 5 * 60 * 1000;
const IDLE_STATE: AppUpdateState = { phase: "idle", message: "" };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const RELEASES_BASE_URL = "https://github.com/realchendahuang/LadyBox/releases";
const CANONICAL_TAG_RE =
  /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

/** Normalizes a version string to always display with a single lowercase `v` prefix. */
export function formatUpdateVersion(version?: string): string {
  const trimmed = (version || "").trim();
  if (!trimmed) return "";
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

/** Validates and normalizes a release version into a strict SemVer 2.0 `vX.Y.Z[-pre]` tag. */
export function normalizeReleaseTag(version?: string): string {
  const formatted = formatUpdateVersion(version);
  return CANONICAL_TAG_RE.test(formatted) ? formatted : "";
}

/** Opens either the exact GitHub release tag page or the releases index in the external browser. */
export async function openReleaseDownload(version?: string): Promise<void> {
  const tag = normalizeReleaseTag(version);
  if (nativeAvailable()) {
    await native("appReference", tag ? { kind: "releases", tag } : { kind: "releases" });
    return;
  }
  const url = tag ? `${RELEASES_BASE_URL}/tag/${tag}` : RELEASES_BASE_URL;
  window.open(url, "_blank", "noopener,noreferrer");
}

/** Tracks native desktop application update status and triggers periodic update checks. */
export function useAppUpdates(): UseAppUpdatesResult {
  const activeQueryClient = useActiveQueryClient();
  const available = nativeAvailable();
  const [startupFailure, setStartupFailure] = useState("");
  const [installingPreflight, setInstallingPreflight] = useState(false);
  const [retryClock, setRetryClock] = useState<number>(Date.now);
  const requestPending = useRef(false);
  const cancelPending = useRef(false);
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
    { operation: AppUpdateOperation; manual?: boolean }
  >(
    {
      mutationFn: ({ operation, manual }) =>
        native<AppUpdateState>("appUpdate", manual ? { operation, manual: true } : { operation }),
      onSuccess: (next) => {
        if (next?.phase) {
          if (next.phase !== "checking") {
            setInstallingPreflight(false);
          }
          current.current = next;
          activeQueryClient.setQueryData(queryKeys.appUpdates.all(), next);
        }
      },
      onError: (error) => {
        setInstallingPreflight(false);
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
    async (operation: AppUpdateOperation, options?: { manual?: boolean }) => {
      if (!available) return;
      if (operation === "cancel") {
        if (cancelPending.current || current.current.phase === "installing") {
          return;
        }
        cancelPending.current = true;
        setInstallingPreflight(false);
        try {
          await mutateRef.current({ operation: "cancel" });
        } catch {
          // Handled by mutation onError.
        } finally {
          cancelPending.current = false;
        }
        return;
      }
      if (requestPending.current || ACTIVE_PHASES.has(current.current.phase)) {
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
      if (operation === "check") {
        lastCheck.current = Date.now();
        setInstallingPreflight(false);
      }
      if (operation === "install") {
        setInstallingPreflight(true);
        const optimistic: AppUpdateState = { ...current.current, phase: "checking" };
        current.current = optimistic;
        activeQueryClient.setQueryData(queryKeys.appUpdates.all(), optimistic);
      }
      try {
        await mutateRef.current({ operation, manual: options?.manual });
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
    if (!next || ["idle", "current", "failed", "waiting"].includes(next.phase)) {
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
        if (detail.phase !== "checking") {
          setInstallingPreflight(false);
        }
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
        ["idle", "current", "failed", "waiting", "available"].includes(phase) &&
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

  return { state, run, available, startupFailure, coolingDown, installingPreflight };
}

export interface AppUpdateButtonProps {
  updates: UseAppUpdatesResult;
}

/** Renders the circular native app update indicator button and transient error banner. */
export function AppUpdateButton({ updates }: AppUpdateButtonProps) {
  const { state, run, available, startupFailure, coolingDown, installingPreflight } = updates;
  const busy = ACTIVE_PHASES.has(state.phase);
  const failed = state.phase === "failed";
  const visible = Boolean(
    state.latestVersion && ["available", "ready", "failed", ...ACTIVE_PHASES].includes(state.phase),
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
  const isManualBuild = state.installMode === "manual";
  const manualDownload = isManualBuild && (state.phase === "available" || state.phase === "ready");
  const totalBytes = state.totalBytes ?? 0;
  const percent =
    totalBytes > 0
      ? Math.max(0, Math.min(100, Math.floor(((state.receivedBytes || 0) / totalBytes) * 100)))
      : null;

  const formattedVersion = formatUpdateVersion(state.latestVersion);
  const versionWithChannel = state.prerelease ? `${formattedVersion} 测试版` : formattedVersion;

  const label = downloading
    ? `正在下载更新${percent === null ? "" : ` ${percent}%`}`
    : state.phase === "verifying" || state.phase === "downloaded"
      ? "正在验证更新"
      : state.phase === "installing"
        ? "正在安装更新，完成后自动重启"
        : state.phase === "checking"
          ? installingPreflight
            ? "正在准备更新"
            : "正在检查更新"
          : coolingDown || failed
            ? isManualBuild
              ? "重试检查"
              : "重试更新"
            : manualDownload
              ? "前往下载更新"
              : "下载更新";

  const hint = coolingDown
    ? `${state.message || "更新源请求受限"}（点击立即重试）`
    : failed
      ? `${state.message || "更新未完成"}，点击重试`
      : busy
        ? label
        : manualDownload
          ? `发现 ${versionWithChannel}（点击前往 GitHub Releases 下载安装包覆盖升级）`
          : `更新至 ${versionWithChannel}（安装后自动重启）`;

  const showDownloadPercent = downloading && percent !== null;
  const circumference = 2 * Math.PI * 15;
  const miniCircumference = 2 * Math.PI * 6;

  return (
    <>
      {visible && (
        <button
          type="button"
          className={`app-update-button tone-focus tone-pressable relative cursor-[var(--control-cursor,default)] rounded-full border-0 transition-[background-color,color,opacity,box-shadow] duration-[var(--tone-dur-micro)] disabled:cursor-progress disabled:opacity-100 ${
            showDownloadPercent
              ? "inline-flex h-[26px] min-h-[26px] flex-none items-center justify-center gap-1.5 px-2.5"
              : "grid h-6 min-h-6 w-6 flex-[0_0_24px] place-items-center p-0"
          } ${
            failed
              ? "bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)] hover:enabled:opacity-90"
              : "bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] hover:enabled:bg-[var(--tone-primary-hover)]"
          }${busy ? " busy" : ""}${failed ? " failed" : ""}`}
          aria-label={label}
          title={hint}
          disabled={busy}
          onClick={() => {
            setFailure("");
            if (manualDownload) {
              void openReleaseDownload(state.latestVersion).catch((err) => {
                setFailure(errorMessage(err));
              });
              return;
            }
            if (isManualBuild) {
              void run("check", { manual: true });
              return;
            }
            void run("install", { manual: true });
          }}
        >
          {showDownloadPercent ? (
            <>
              <svg
                className="app-update-ring h-3.5 w-3.5 shrink-0 -rotate-90"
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
                  className="app-update-ring-value linear fill-none stroke-current transition-[stroke-dashoffset] duration-180 motion-reduce:transition-none"
                  strokeWidth={2}
                  strokeLinecap="round"
                  cx="8"
                  cy="8"
                  r="6"
                  strokeDasharray={miniCircumference}
                  strokeDashoffset={miniCircumference * (1 - percent / 100)}
                />
              </svg>
              <span className="app-update-percent tone-tabular font-sans text-xs leading-none font-medium tabular-nums">
                {percent}%
              </span>
            </>
          ) : busy ? (
            <svg
              className="app-update-ring indeterminate absolute inset-0 h-full w-full animate-spin motion-reduce:animate-none"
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
                  className="app-update-ring-value linear fill-none stroke-current transition-[stroke-dashoffset] duration-180 motion-reduce:transition-none"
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
            <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
          ) : manualDownload ? (
            <ExternalLink size={12} strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <ArrowDownToLine size={13} strokeWidth={1.5} aria-hidden="true" />
          )}
        </button>
      )}
      {(failure || startupFailure) && (
        <TonePortal>
          <ToneGlass
            as="div"
            tier="floating"
            rounded="xl"
            className="app-update-error fixed bottom-3.5 left-3.5 z-[var(--tone-z-toast)] max-w-[min(340px,calc(100vw-28px))] px-3.5 py-2.5 text-sm leading-[1.45] text-[var(--tone-ink)]"
            role="alert"
          >
            {(() => {
              const rawMessage = (failure || startupFailure).trim();
              if (!visible) return rawMessage;
              const trimmed = rawMessage.replace(/[。.!！]+$/, "");
              return `${trimmed}${coolingDown ? "。自动检查冷却中，可点击更新按钮手动重试。" : "。可点击更新按钮重试。"}`;
            })()}
          </ToneGlass>
        </TonePortal>
      )}
    </>
  );
}
