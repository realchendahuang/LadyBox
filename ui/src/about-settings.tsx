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
  const coolingDown = retryAt > clock;

  useEffect(() => {
    if (!coolingDown) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.min(60000, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [coolingDown, retryAt]);

  const check = () => {
    if (busy || retryAt > Date.now()) return;
    checkMutation.mutate();
  };

  return (
    <section className="about-settings space-y-8" aria-label="关于 Lady Box">
      <SettingsPageHeader
        title="关于"
        subtitle="查看当前桌面端构建版本并检查上游源码与发行版更新"
      />

      <SettingsGroup ariaLabel="版本信息" searchId="about.updates">
        <div className="flex items-center justify-between gap-5 px-5 py-5">
          <div className="flex items-center gap-4 min-w-0">
            <div className="flex-none w-12 h-12 rounded-[13px] border border-ds-hairline/80 bg-chrome/60 p-1 shadow-xs flex items-center justify-center">
              <img src={logo} alt="" className="w-10 h-10 object-contain rounded-[9px]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5 flex-wrap">
                <strong className="font-serif text-[18px] font-medium tracking-[-0.012em] text-strong">
                  LadyBox
                </strong>
                <span className="px-2 py-0.5 rounded-pill border border-ds-hairline bg-chrome/70 text-xs font-mono tabular-nums text-muted">
                  {loading ? "读取中" : build?.version ? `v${build.version}` : "—"}
                </span>
                {build?.commit && (
                  <code
                    className="select-text text-2xs px-1.5 py-0.5 rounded-[5px] bg-chrome-dark/70 border border-ds-hairline font-mono text-muted"
                    title={build.commit}
                  >
                    {build.commit.slice(0, 12)}
                  </code>
                )}
              </div>
              <div className="text-xs text-muted mt-1 tabular-nums">
                {result?.checkedAt
                  ? `上次检查于 ${new Date(result.checkedAt).toLocaleTimeString()}`
                  : "独立隔离的 Claude 桌面工作台"}
              </div>
            </div>
          </div>

          <button
            type="button"
            className={`${BTN_QUIET} h-8 px-3`}
            onClick={check}
            disabled={busy || coolingDown}
          >
            {busy ? (
              <LoaderCircle
                size={13}
                strokeWidth={1.65}
                className="spin motion-reduce:animate-none"
              />
            ) : (
              <RefreshCw size={13} strokeWidth={1.65} />
            )}
            {busy ? "检查中" : coolingDown ? "等待重试" : "检查更新"}
          </button>
        </div>

        {result?.source && (
          <SettingsRow
            label="源码"
            meta={
              result.source.error
                ? result.source.error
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
              result.release.error
                ? result.release.error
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
