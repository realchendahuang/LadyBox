import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, ExternalLink, LoaderCircle, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { queryKeys } from "./api/query-client";
import {
  type AppUpdateChannel,
  formatUpdateVersion,
  openReleaseDownload,
  type UseAppUpdatesResult,
} from "./app-updates";
import {
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsSegmented,
} from "./features/settings/SettingsPrimitives";
import logo from "./logo.png";
import { BTN_PRIMARY, BTN_QUIET, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";

const REPOSITORY_URL = "https://github.com/realchendahuang/LadyBox";

const SOURCE_MESSAGES: Record<string, string> = {
  current: "已与主分支同步",
  available: "主分支有新提交",
  ahead: "当前构建的提交领先于主分支",
  diverged: "当前构建与主分支存在分叉，请核对差异",
  unknown: "缺少提交信息",
};

const RELEASE_MESSAGES: Record<string, string> = {
  current: "已是最新版",
  available: "发现新发行版",
  ahead: "高于最新发行版",
  unknown: "无法比较",
  missing: "暂无公开发行版",
};

export interface AboutBuildInfo {
  version?: string;
  commit?: string;
  updateChannel?: AppUpdateChannel | (string & {});
}

export interface AboutCheckItem {
  status: string;
  error?: string;
  retryAt?: string;
  commit?: string;
  aheadBy?: number;
  version?: string;
  prerelease?: boolean;
}

export interface AboutCheckResult {
  build?: AboutBuildInfo;
  updateChannel?: AppUpdateChannel | (string & {});
  checkedAt?: string;
  source?: AboutCheckItem;
  release?: AboutCheckItem;
}

const UPDATE_CHANNEL_OPTIONS = [
  { value: "stable", label: "正式版" },
  { value: "prerelease", label: "测试版" },
] as const;

function resolveUpdateChannel(explicit?: string, version?: string): AppUpdateChannel {
  if (explicit === "stable" || explicit === "prerelease") {
    return explicit;
  }
  return (version || "").includes("-") ? "prerelease" : "stable";
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Formats remaining update cooldown duration into readable Chinese text. */
export function formatCooldownRemaining(remainingMs: number): string {
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  if (totalSeconds >= 3600) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  }
  if (totalSeconds >= 60) {
    const minutes = Math.ceil(totalSeconds / 60);
    return `${minutes} 分钟`;
  }
  return `${totalSeconds} 秒`;
}

interface RepositoryLinkProps {
  kind: "source" | "releases";
  tag?: string;
  onError: (message: string) => void;
  children: ReactNode;
}

function RepositoryLink({ kind, tag, onError, children }: RepositoryLinkProps) {
  const normalizedTag = kind === "releases" && tag ? formatUpdateVersion(tag) : "";
  const url = `${REPOSITORY_URL}/${
    kind === "source"
      ? "commits/main"
      : normalizedTag
        ? `releases/tag/${normalizedTag}`
        : "releases"
  }`;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs whitespace-nowrap text-[var(--tone-accent-ink,var(--dh-accent-ink))] hover:underline"
      onClick={async (event) => {
        if (!nativeAvailable()) return;
        event.preventDefault();
        try {
          await native("appReference", normalizedTag ? { kind, tag: normalizedTag } : { kind });
        } catch (error) {
          onError(getErrorMessage(error));
        }
      }}
    >
      {children}
      <ExternalLink size={11} strokeWidth={1.5} aria-hidden="true" />
    </a>
  );
}

export interface AboutSettingsProps {
  appUpdates?: UseAppUpdatesResult;
}

const NATIVE_UPDATE_ACTIVE_PHASES = new Set([
  "checking",
  "downloading",
  "downloaded",
  "verifying",
  "installing",
]);

/** Displays compact LadyBox version metadata, native app updater controls, and upstream source/release checks. */
export function AboutSettings({ appUpdates }: AboutSettingsProps = {}) {
  const activeQueryClient = useActiveQueryClient();
  const [result, setResult] = useState<AboutCheckResult | null>(null);
  const [actionError, setActionError] = useState("");
  const [clock, setClock] = useState<number>(Date.now);
  const [localInstallPreflight, setLocalInstallPreflight] = useState(false);

  const buildQuery = useQuery<AboutBuildInfo>(
    {
      queryKey: queryKeys.client.about(),
      queryFn: ({ signal }) =>
        unwrapApi(apiClient.GET("/api/client/about", { signal }), "/client/about", "GET"),
    },
    activeQueryClient,
  );

  const checkMutation = useMutation<AboutCheckResult, Error, void>(
    {
      mutationFn: () => unwrapApi(apiClient.POST("/api/client/about"), "/client/about", "POST"),
      onMutate: () => {
        setActionError("");
        setResult(null);
      },
      onSuccess: (next) => {
        if (next.build) {
          activeQueryClient.setQueryData(queryKeys.client.about(), {
            ...next.build,
            updateChannel: next.updateChannel ?? next.build.updateChannel,
          });
        }
        setResult(next);
        setClock(Date.now());
      },
      onError: (failure) => {
        setActionError(getErrorMessage(failure));
      },
    },
    activeQueryClient,
  );

  const channelMutation = useMutation<AboutBuildInfo, Error, AppUpdateChannel>(
    {
      mutationFn: (updateChannel) =>
        unwrapApi(
          apiClient.PUT("/api/client/about", { body: { updateChannel } }),
          "/client/about",
          "PUT",
        ),
      onMutate: () => {
        setActionError("");
      },
      onSuccess: (next) => {
        activeQueryClient.setQueryData(queryKeys.client.about(), next);
        if (appUpdates?.available) {
          void appUpdates.run("check", { manual: true });
        }
        if (result) {
          checkMutation.mutate();
        }
      },
      onError: (failure) => {
        setActionError(getErrorMessage(failure));
      },
    },
    activeQueryClient,
  );

  const build = buildQuery.data ?? result?.build ?? null;
  const activeChannel = resolveUpdateChannel(
    buildQuery.data?.updateChannel ?? result?.updateChannel ?? appUpdates?.state?.channel,
    build?.version,
  );
  const loading = buildQuery.isPending;
  const busy = checkMutation.isPending;
  const switchingChannel = channelMutation.isPending;
  const error = actionError || (buildQuery.error ? getErrorMessage(buildQuery.error) : "");

  const retryAt = Math.max(
    Date.parse(result?.source?.retryAt || "") || 0,
    Date.parse(result?.release?.retryAt || "") || 0,
  );
  const remainingMs = Math.max(0, retryAt - clock);
  const coolingDown = remainingMs > 0;

  useEffect(() => {
    if (!coolingDown) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const remaining = retryAt - Date.now();
      if (remaining <= 0) {
        setClock(Date.now());
        return;
      }
      const delay = remaining <= 60_000 ? Math.min(1000, remaining) : Math.min(60_000, remaining);
      timer = setTimeout(() => {
        setClock(Date.now());
        if (retryAt > Date.now()) schedule();
      }, delay);
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [coolingDown, retryAt]);

  const check = () => {
    if (busy) return;
    setLocalInstallPreflight(false);
    checkMutation.mutate();
    if (appUpdates?.available) {
      void appUpdates.run("check", { manual: true });
    }
  };

  const triggerInstall = () => {
    if (!appUpdates) return;
    if (appUpdates.state.phase === "available" && appUpdates.state.installMode === "manual") {
      setActionError("");
      void openReleaseDownload(appUpdates.state.latestVersion).catch((failure) => {
        setActionError(getErrorMessage(failure));
      });
      return;
    }
    setLocalInstallPreflight(true);
    void appUpdates.run("install", { manual: true });
  };

  const nativeUpdateState = appUpdates?.available ? appUpdates.state : null;
  const nativePhase = nativeUpdateState?.phase;
  useEffect(() => {
    if (nativePhase !== "checking") {
      setLocalInstallPreflight(false);
    }
  }, [nativePhase]);

  const nativeInstallPreflight = Boolean(
    nativeUpdateState?.phase === "checking" &&
    (appUpdates?.installingPreflight !== undefined
      ? appUpdates.installingPreflight
      : localInstallPreflight || Boolean(nativeUpdateState.latestVersion && !busy)),
  );
  const nativeCheckingOnly = Boolean(
    nativeUpdateState?.phase === "checking" && !nativeInstallPreflight,
  );
  const nativeUpdateCancelable = Boolean(
    appUpdates &&
    (nativeUpdateState?.phase === "downloading" || nativeUpdateState?.phase === "verifying"),
  );
  const nativeUpdateActive = Boolean(
    nativeUpdateState && NATIVE_UPDATE_ACTIVE_PHASES.has(nativeUpdateState.phase),
  );
  const nativeUpdateReady = Boolean(
    nativeUpdateState &&
    (nativeUpdateState.phase === "available" || nativeUpdateState.phase === "ready"),
  );
  const nativeManualDownload = Boolean(
    nativeUpdateState?.phase === "available" && nativeUpdateState.installMode === "manual",
  );
  const nativeFormattedLatest = formatUpdateVersion(nativeUpdateState?.latestVersion);
  const nativePrereleaseTag = nativeUpdateState?.prerelease ? "测试版" : "";
  const nativeDownloadPct =
    nativeUpdateState?.phase === "downloading" &&
    typeof nativeUpdateState.totalBytes === "number" &&
    nativeUpdateState.totalBytes > 0 &&
    typeof nativeUpdateState.receivedBytes === "number"
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round((nativeUpdateState.receivedBytes / nativeUpdateState.totalBytes) * 100),
          ),
        )
      : null;

  const sourceError = result?.source?.error?.trim() || "";
  const releaseError = result?.release?.error?.trim() || "";
  const sharedCheckError =
    sourceError && releaseError && sourceError === releaseError ? sourceError : "";
  const cooldownHint = coolingDown ? `重试冷却：${formatCooldownRemaining(remainingMs)}` : "";

  return (
    <section className="about-settings space-y-8" aria-label="关于 LadyBox">
      <SettingsPageHeader title="关于" />

      <SettingsGroup ariaLabel="版本信息" searchId="about.updates">
        <div className="flex items-center justify-between gap-5 px-5 py-5">
          <div className="flex min-w-0 items-center gap-4">
            <div className="flex h-12 w-12 flex-none items-center justify-center rounded-[var(--tone-radius-lg,10px)] border border-[var(--tone-border,var(--dh-border))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] p-1 shadow-[var(--tone-shadow-xs,var(--dh-shadow-xs))]">
              <img src={logo} alt="" className="h-10 w-10 rounded-md object-contain" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <strong className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--tone-ink,var(--dh-ink))]">
                  LadyBox
                </strong>
                <span className="tone-tabular dh-tabular rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] px-2 py-0.5 font-sans text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
                  {loading ? "读取中" : build?.version ? formatUpdateVersion(build.version) : "—"}
                </span>
                {build?.commit && (
                  <code
                    className="tone-tabular dh-tabular rounded-[var(--tone-radius-xs,4px)] border border-[var(--tone-border,var(--dh-border))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] px-1.5 py-0.5 font-mono text-2xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums select-text"
                    title={build.commit}
                  >
                    {build.commit.slice(0, 12)}
                  </code>
                )}
              </div>
              {result?.checkedAt && (
                <div className="tone-tabular dh-tabular mt-1 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
                  {new Date(result.checkedAt).toLocaleTimeString()}
                </div>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {nativeUpdateReady && appUpdates && (
              <button
                type="button"
                className={`${BTN_PRIMARY} h-8 px-3 text-xs`}
                disabled={nativeUpdateActive}
                onClick={triggerInstall}
              >
                {nativeManualDownload ? (
                  <>
                    <ExternalLink size={13} strokeWidth={1.5} aria-hidden="true" />
                    {nativeFormattedLatest ? `前往下载 ${nativeFormattedLatest}` : "前往下载更新"}
                  </>
                ) : (
                  <>
                    <ArrowDownToLine size={13} strokeWidth={1.5} aria-hidden="true" />
                    {nativeFormattedLatest ? `更新至 ${nativeFormattedLatest}` : "立即安装更新"}
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              className={`${BTN_QUIET} h-8 px-3`}
              onClick={check}
              disabled={busy || nativeUpdateActive || switchingChannel}
            >
              {busy || nativeCheckingOnly ? (
                <LoaderCircle
                  size={13}
                  strokeWidth={1.5}
                  className="spin motion-reduce:animate-none"
                />
              ) : (
                <RefreshCw size={13} strokeWidth={1.5} />
              )}
              {busy || nativeCheckingOnly ? "检查中" : coolingDown ? "重试检查" : "检查更新"}
            </button>
          </div>
        </div>

        <SettingsRow
          label="更新通道"
          searchId="about.channel"
          meta={
            activeChannel === "prerelease"
              ? "抢先体验测试版，正式版发布时自动转正"
              : "仅接收稳定正式版，自动跳过测试版"
          }
        >
          <SettingsSegmented
            ariaLabel="更新通道"
            value={activeChannel}
            options={UPDATE_CHANNEL_OPTIONS}
            disabled={loading || switchingChannel || nativeUpdateActive}
            onChange={(next) => {
              if (next !== activeChannel) {
                channelMutation.mutate(next);
              }
            }}
          />
        </SettingsRow>

        {nativeUpdateState &&
          nativeUpdateState.phase !== "idle" &&
          (nativeUpdateState.phase !== "checking" || nativeInstallPreflight) && (
            <SettingsRow
              label="桌面应用更新"
              meta={
                nativeInstallPreflight
                  ? "正在准备下载更新…"
                  : nativeUpdateState.phase === "downloading"
                    ? `正在下载新版本${nativeDownloadPct !== null ? `（${nativeDownloadPct}%）` : "…"}`
                    : nativeUpdateState.phase === "downloaded"
                      ? "安装包已下载，正在准备校验…"
                      : nativeUpdateState.phase === "verifying"
                        ? "正在校验安装包签名…"
                        : nativeUpdateState.phase === "installing"
                          ? "正在安装更新，即将自动重启…"
                          : nativeUpdateState.phase === "current"
                            ? activeChannel === "prerelease"
                              ? "当前已是测试版通道最新版本"
                              : "当前已是最新桌面版本"
                            : nativeManualDownload
                              ? nativeUpdateState.manualReason === "dmg"
                                ? `发现新${nativePrereleaseTag || "版本"}${nativeFormattedLatest ? ` ${nativeFormattedLatest}` : ""} · 请先拖入应用程序目录或前往下载安装包`
                                : nativeUpdateState.manualReason === "dev"
                                  ? `发现新${nativePrereleaseTag || "版本"}${nativeFormattedLatest ? ` ${nativeFormattedLatest}` : ""} · 本地开发构建不支持自动覆盖，可前往发布页下载`
                                  : `发现新${nativePrereleaseTag || "版本"}${nativeFormattedLatest ? ` ${nativeFormattedLatest}` : ""} · 当前为开源自签名版，下载安装包覆盖升级即可保留全部数据`
                              : nativeUpdateState.phase === "available" ||
                                  nativeUpdateState.phase === "ready"
                                ? `发现新${nativePrereleaseTag || "版本"}${nativeFormattedLatest ? ` ${nativeFormattedLatest}` : ""}，可一键安装并重启`
                                : nativeUpdateState.message || "更新检查暂不可用"
              }
            >
              {nativeUpdateState.phase === "downloading" ? (
                <div className="flex items-center gap-2">
                  {nativeDownloadPct !== null && (
                    <div className="h-1.5 w-32 overflow-hidden rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))]">
                      <div
                        className="h-full rounded-full bg-[var(--tone-accent,var(--dh-accent))] transition-[width] duration-150"
                        style={{ width: `${nativeDownloadPct}%` }}
                      />
                    </div>
                  )}
                  {nativeUpdateCancelable && (
                    <button
                      type="button"
                      className={`${BTN_QUIET} h-7 px-2.5 text-xs`}
                      onClick={() => void appUpdates?.run("cancel")}
                    >
                      取消
                    </button>
                  )}
                </div>
              ) : nativeUpdateState.phase === "verifying" && nativeUpdateCancelable ? (
                <button
                  type="button"
                  className={`${BTN_QUIET} h-7 px-2.5 text-xs`}
                  onClick={() => void appUpdates?.run("cancel")}
                >
                  取消
                </button>
              ) : nativeUpdateState.phase === "failed" && appUpdates ? (
                nativeUpdateState.latestVersion ? (
                  <button
                    type="button"
                    className={`${BTN_QUIET} h-7 px-2.5 text-xs`}
                    onClick={triggerInstall}
                  >
                    重试安装
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`${BTN_QUIET} h-7 px-2.5 text-xs`}
                    disabled={busy}
                    onClick={check}
                  >
                    重试检查
                  </button>
                )
              ) : (
                <span className="text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                  {nativeUpdateState.phase === "current"
                    ? "最新"
                    : nativeUpdateActive
                      ? "进行中"
                      : nativeManualDownload
                        ? nativePrereleaseTag || "手动更新"
                        : nativeUpdateReady
                          ? nativePrereleaseTag || "就绪"
                          : "待重试"}
                </span>
              )}
            </SettingsRow>
          )}

        {(sharedCheckError || cooldownHint) && (
          <div
            role={sharedCheckError ? "alert" : "status"}
            className={`space-y-1 px-5 py-3 text-xs leading-[1.55] ${
              sharedCheckError
                ? "bg-[var(--tone-danger-soft,var(--dh-danger-soft))] text-[var(--tone-danger-ink,var(--dh-danger-ink))]"
                : "bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
            }`}
          >
            {sharedCheckError && <p className="m-0">{sharedCheckError}</p>}
            {cooldownHint && (
              <p className="tone-tabular dh-tabular m-0 text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
                {cooldownHint}
              </p>
            )}
          </div>
        )}

        {result?.source && (
          <SettingsRow
            label="源码"
            meta={
              sharedCheckError
                ? undefined
                : sourceError
                  ? sourceError
                  : [
                      SOURCE_MESSAGES[result.source.status] || result.source.status,
                      result.source.commit ? result.source.commit.slice(0, 12) : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")
            }
          >
            <RepositoryLink kind="source" onError={setActionError}>
              提交记录
            </RepositoryLink>
          </SettingsRow>
        )}

        {result?.release && (
          <SettingsRow
            label="发行版"
            meta={
              sharedCheckError
                ? undefined
                : releaseError
                  ? releaseError
                  : [
                      RELEASE_MESSAGES[result.release.status] || result.release.status,
                      result.release.version ? formatUpdateVersion(result.release.version) : "",
                      result.release.prerelease ? "测试版" : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")
            }
          >
            <RepositoryLink kind="releases" tag={result.release.version} onError={setActionError}>
              发行说明
            </RepositoryLink>
          </SettingsRow>
        )}
      </SettingsGroup>

      {error && (
        <p className={ERROR_BANNER} role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
