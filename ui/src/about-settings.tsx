import { useMutation, useQuery } from "@tanstack/react-query";
import { ExternalLink, LoaderCircle, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { queryKeys } from "./api/query-client";
import {
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
} from "./features/settings/SettingsPrimitives";
import logo from "./logo.png";
import { BTN_QUIET, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";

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
  checkedAt?: string;
  source?: AboutCheckItem;
  release?: AboutCheckItem;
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
  onError: (message: string) => void;
  children: ReactNode;
}

function RepositoryLink({ kind, onError, children }: RepositoryLinkProps) {
  const url = `${REPOSITORY_URL}/${kind === "source" ? "commits/main" : "releases"}`;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-accent text-xs hover:underline whitespace-nowrap"
      onClick={async (event) => {
        if (!nativeAvailable()) return;
        event.preventDefault();
        try {
          await native("appReference", { kind });
        } catch (error) {
          onError(getErrorMessage(error));
        }
      }}
    >
      {children}
      <ExternalLink size={11} strokeWidth={1.65} aria-hidden="true" />
    </a>
  );
}

/** Displays compact Lady Box version metadata and checks upstream source/release updates. */
export function AboutSettings() {
  const activeQueryClient = useActiveQueryClient();
  const [result, setResult] = useState<AboutCheckResult | null>(null);
  const [actionError, setActionError] = useState("");
  const [clock, setClock] = useState<number>(Date.now);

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
          activeQueryClient.setQueryData(queryKeys.client.about(), next.build);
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

  const build = result?.build ?? buildQuery.data ?? null;
  const loading = buildQuery.isPending;
  const busy = checkMutation.isPending;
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
    checkMutation.mutate();
  };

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
          <div className="flex items-center gap-4 min-w-0">
            <div className="flex-none w-12 h-12 rounded-lg border border-ds-hairline/80 bg-chrome/60 p-1 shadow-xs flex items-center justify-center">
              <img src={logo} alt="" className="w-10 h-10 object-contain rounded-md" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5 flex-wrap">
                <strong className="font-serif text-[18px] font-medium tracking-[-0.012em] text-strong">
                  LadyBox
                </strong>
                <span className="px-2 py-0.5 rounded-full border border-ds-hairline bg-chrome/70 text-xs font-mono tabular-nums text-muted">
                  {loading ? "读取中" : build?.version ? `v${build.version}` : "—"}
                </span>
                {build?.commit && (
                  <code
                    className="select-text text-2xs px-1.5 py-0.5 rounded-xs bg-chrome-dark/70 border border-ds-hairline font-mono text-muted"
                    title={build.commit}
                  >
                    {build.commit.slice(0, 12)}
                  </code>
                )}
              </div>
              {result?.checkedAt && (
                <div className="text-xs text-muted mt-1 tabular-nums">
                  {new Date(result.checkedAt).toLocaleTimeString()}
                </div>
              )}
            </div>
          </div>

          <button type="button" className={`${BTN_QUIET} h-8 px-3`} onClick={check} disabled={busy}>
            {busy ? (
              <LoaderCircle
                size={13}
                strokeWidth={1.65}
                className="spin motion-reduce:animate-none"
              />
            ) : (
              <RefreshCw size={13} strokeWidth={1.65} />
            )}
            {busy ? "检查中" : coolingDown ? "重试检查" : "检查更新"}
          </button>
        </div>

        {(sharedCheckError || cooldownHint) && (
          <div
            role={sharedCheckError ? "alert" : "status"}
            className={`px-5 py-3 text-xs leading-[1.55] space-y-1 ${
              sharedCheckError
                ? "bg-[color-mix(in_srgb,var(--danger)_6%,var(--paper))] text-danger"
                : "bg-chrome/50 text-muted"
            }`}
          >
            {sharedCheckError && <p className="m-0">{sharedCheckError}</p>}
            {cooldownHint && <p className="m-0 text-muted tabular-nums">{cooldownHint}</p>}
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
                      result.release.version,
                    ]
                      .filter(Boolean)
                      .join(" · ")
            }
          >
            <RepositoryLink kind="releases" onError={setActionError}>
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
