import { useMutation, useQuery } from "@tanstack/react-query";
import { ExternalLink, LoaderCircle, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { api, native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import {
  BTN_BASE,
  ERROR_BANNER,
  FOOTNOTE_TEXT,
  SECTION_HEADING,
  SECTION_TITLE,
  useActiveQueryClient,
} from "./panel-helpers";

const REPOSITORY_URL = "https://github.com/realchendahuang/LadyBox";

const SOURCE_MESSAGES: Record<string, string> = {
  current: "已与主分支同步",
  available: "主分支有新提交",
  ahead: "当前构建的提交领先于主分支",
  diverged: "当前构建与主分支存在分叉，请核对差异",
  unknown: "此构建缺少提交信息，无法核对是否最新",
};

const RELEASE_MESSAGES: Record<string, string> = {
  current: "已是最新发行版（含预发行）",
  available: "发现新发行版",
  ahead: "当前版本高于最新发行版",
  unknown: "当前版本无法比较，请核对发行说明",
  missing: "暂无可比较的公开发行版",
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
      className="inline-flex items-center gap-1 text-accent text-xs mt-1.5 hover:underline"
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
      <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

interface CheckResultProps {
  label: string;
  item?: AboutCheckItem;
  source?: boolean;
  onError: (message: string) => void;
}

function CheckResult({ label, item, source = false, onError }: CheckResultProps) {
  const statusMap = source ? SOURCE_MESSAGES : RELEASE_MESSAGES;
  return (
    <section
      className="about-result p-3.5 px-4 border border-ds-card-border rounded-lg bg-ds-card min-w-0"
      aria-label={label}
    >
      <h4 className="m-0 mb-1 text-base font-semibold text-strong">{label}</h4>
      {!item ? (
        <p className={`${FOOTNOTE_TEXT} my-1`}>尚未检查</p>
      ) : (
        <>
          <p className={item.error ? ERROR_BANNER : "my-1 text-sm text-strong font-medium"}>
            {item.error || statusMap[item.status] || item.status}
          </p>
          {item.retryAt && (
            <p className={`${FOOTNOTE_TEXT} my-1`}>
              可于 {new Date(item.retryAt).toLocaleString()} 后重试
            </p>
          )}
          {source && item.commit && (
            <p className="my-1 text-muted text-xs break-words">
              主分支提交{" "}
              <code
                className="select-text text-xs px-1.5 py-0.5 rounded-xs bg-paper font-mono"
                title={item.commit}
              >
                {item.commit.slice(0, 12)}
              </code>
            </p>
          )}
          {source && item.status === "available" && (item.aheadBy ?? 0) > 0 && (
            <p className={`${FOOTNOTE_TEXT} my-1`}>主分支新增 {item.aheadBy} 个提交</p>
          )}
          {!source && item.version && (
            <p className="my-1 text-muted text-xs break-words">
              {item.version} · {item.prerelease ? "预发行版" : "正式版"}
            </p>
          )}
          <RepositoryLink kind={source ? "source" : "releases"} onError={onError}>
            {source ? "查看源码提交" : "查看发行说明与下载"}
          </RepositoryLink>
        </>
      )}
    </section>
  );
}

/** Displays Lady Box version metadata and checks upstream source/release updates. */
export function AboutSettings() {
  const activeQueryClient = useActiveQueryClient();
  const [result, setResult] = useState<AboutCheckResult | null>(null);
  const [actionError, setActionError] = useState("");
  const [clock, setClock] = useState<number>(Date.now);

  const buildQuery = useQuery<AboutBuildInfo>(
    {
      queryKey: queryKeys.client.about(),
      queryFn: ({ signal }) =>
        api<AboutBuildInfo>("/client/about", undefined, undefined, {}, { signal }),
    },
    activeQueryClient,
  );

  const checkMutation = useMutation<AboutCheckResult, Error, void>(
    {
      mutationFn: () => api<AboutCheckResult>("/client/about", {}),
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
    <section className="about-settings" aria-label="关于 Lady Box">
      <div className={SECTION_TITLE}>
        <h3 className={SECTION_HEADING}>关于</h3>
      </div>
      <dl className="about-build my-3.5 border border-ds-card-border rounded-lg bg-ds-card overflow-hidden">
        <div className="flex items-baseline justify-between gap-3 px-4 py-2.5 border-b border-ds-hairline text-base">
          <dt className="min-w-[5.5em] text-muted">软件版本</dt>
          <dd className="m-0 text-strong font-medium break-words">
            {loading ? "正在读取…" : build?.version || "未知"}
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-3 px-4 py-2.5 text-base">
          <dt className="min-w-[5.5em] text-muted">构建提交</dt>
          <dd className="m-0 text-strong font-medium break-words">
            {build?.commit ? (
              <code
                className="select-text text-xs px-1.5 py-0.5 rounded-xs bg-paper font-mono"
                title={build.commit}
              >
                {build.commit.slice(0, 12)}
              </code>
            ) : loading ? (
              "正在读取…"
            ) : (
              "未记录"
            )}
          </dd>
        </div>
      </dl>
      <div className="about-check-actions flex flex-wrap items-center gap-2.5 mt-3">
        <button
          type="button"
          className={`${BTN_BASE} secondary-button`}
          onClick={check}
          disabled={busy || coolingDown}
        >
          {busy ? (
            <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" />
          ) : (
            <RefreshCw size={14} />
          )}
          {busy ? "正在检查…" : coolingDown ? "等待重试" : "检测更新"}
        </button>
        {result?.checkedAt && (
          <span className={`${FOOTNOTE_TEXT} m-0`}>
            检查时间：{new Date(result.checkedAt).toLocaleString()}
          </span>
        )}
      </div>

      {error && (
        <p className={ERROR_BANNER} role="alert">
          {error}
        </p>
      )}
      <div
        className="about-results grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4"
        aria-live="polite"
        aria-busy={busy}
      >
        <CheckResult label="源码更新" item={result?.source} source onError={setActionError} />
        <CheckResult
          label="发行版更新（含预发行）"
          item={result?.release}
          onError={setActionError}
        />
      </div>
    </section>
  );
}
