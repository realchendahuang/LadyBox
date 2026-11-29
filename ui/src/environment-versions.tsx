import { useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowUpCircle,
  Braces,
  Clock,
  Code2,
  GitBranch,
  GitPullRequest,
  Globe,
  Hexagon,
  Layers,
  type LucideIcon,
  Package,
  Puzzle,
  RefreshCw,
  Shield,
  Terminal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { queryKeys } from "./api/query-client";
import {
  formatShortRequired,
  formatShortVersion,
  useSettingsSearchTarget,
} from "./features/settings/SettingsPrimitives";
import { BTN_PRIMARY, BTN_QUIET, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

const COMPONENT_LABELS: Record<string, string> = {
  current: "已同步",
  update_required: "发现更新",
  stopped: "环境休眠中",
  unknown: "未确认",
};

const TOOL_SPECS: ReadonlyArray<readonly [string, string, LucideIcon]> = [
  ["chromium", "浏览器", Globe],
  ["claude", "Claude Code", Terminal],
  ["code-server", "Claude IDE 引擎", Code2],
  ["claude-ext", "Claude IDE 扩展", Puzzle],
  ["mise", "工具版本管理器", Layers],
  ["node", "Node.js", Hexagon],
  ["python", "Python", Braces],
  ["git", "Git", GitBranch],
  ["gh", "GitHub CLI", GitPullRequest],
  ["proxy", "代理核心", Shield],
];

export interface ToolVersionEntry {
  current?: string;
  required?: string;
}

export interface EnvironmentVersionsData {
  controller?: { version?: string };
  components?: { status?: string; update_required?: boolean };
  tools?: Record<string, ToolVersionEntry | undefined>;
  tools_update_allowed?: boolean;
  error?: string;
}

export interface EnvironmentVersionsProps {
  status: {
    vm_running?: boolean;
    job?: { running?: boolean };
  };
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Displays guest toolchain inventory in a scannable bento grid with integrated update controls. */
export function EnvironmentVersions({ status, onConfirm }: EnvironmentVersionsProps) {
  const activeQueryClient = useActiveQueryClient();
  const [actionError, setActionError] = useState("");
  const { ref, highlighted } = useSettingsSearchTarget<HTMLElement>("maintenance.versions");

  const versionsQuery = useQuery<EnvironmentVersionsData>(
    {
      queryKey: queryKeys.environment.versions(),
      queryFn: ({ signal }) =>
        unwrapApi(
          apiClient.GET("/api/environment/versions", { signal }),
          "/environment/versions",
          "GET",
        ),
    },
    activeQueryClient,
  );

  const prevSync = useRef<{ vm?: boolean; running?: boolean }>({
    vm: status.vm_running,
    running: status.job?.running,
  });

  useEffect(() => {
    if (
      prevSync.current.vm === status.vm_running &&
      prevSync.current.running === status.job?.running
    ) {
      return;
    }
    prevSync.current = { vm: status.vm_running, running: status.job?.running };
    void activeQueryClient.invalidateQueries({ queryKey: queryKeys.environment.versions() });
  }, [status.vm_running, status.job?.running, activeQueryClient]);

  const updateMutation = useMutation<unknown, Error, boolean>(
    {
      mutationFn: (tools) =>
        tools
          ? unwrapApi(apiClient.POST("/api/environment/tools"), "/environment/tools", "POST")
          : unwrapApi(apiClient.POST("/api/environment/update"), "/environment/update", "POST"),
      onMutate: () => setActionError(""),
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const data = versionsQuery.data;
  const loading = versionsQuery.isFetching;
  const busy = Boolean(status.job?.running) || updateMutation.isPending;
  const error = actionError || (versionsQuery.error ? getErrorMessage(versionsQuery.error) : "");

  const update = async (tools: boolean) => {
    if (
      !(await onConfirm({
        title: tools ? "更新环境工具？" : "更新环境组件？",
        body: "浏览器会短暂重启；终端、项目文件和登录状态保留。",
        confirm: tools ? "更新工具" : "更新组件",
      }))
    ) {
      return;
    }
    updateMutation.mutate(tools);
  };

  const componentStatus = data?.components?.status;
  const statusLabel =
    (componentStatus && COMPONENT_LABELS[componentStatus]) || (loading ? "读取中" : "未确认");
  const visibleTools = data?.tools ? TOOL_SPECS.filter(([key]) => Boolean(data.tools?.[key])) : [];

  return (
    <section
      ref={ref}
      data-settings-search-id="maintenance.versions"
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      aria-label="环境版本"
      className="environment-versions settings-group space-y-3"
    >
      <div className="flex items-center justify-between gap-3 px-1 min-h-[22px]">
        <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-muted">运行时与工具链</h3>
        {data?.controller?.version && (
          <span className="text-xs font-mono tabular-nums text-subtle">
            控制服务 v{data.controller.version}
          </span>
        )}
      </div>

      <div
        className={`rounded-[16px] border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs overflow-hidden ${
          highlighted ? "ring-2 ring-inset ring-focus/45" : ""
        }`}
      >
        {/* Integrated Header Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-ds-hairline/80">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex-none w-9 h-9 rounded-[10px] border border-ds-hairline/80 bg-chrome/65 dark:bg-chrome-dark/65 flex items-center justify-center text-accent">
              <Package size={16} strokeWidth={1.55} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[14px] font-medium text-strong">隔离客机组件</span>
                <span
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-pill text-[11px] font-medium border ${
                    componentStatus === "current"
                      ? "text-[var(--claude-mineral-deep)] dark:text-[var(--claude-cactus)] bg-[color-mix(in_srgb,var(--claude-mineral)_13%,transparent)] border-[color-mix(in_srgb,var(--claude-mineral)_26%,transparent)]"
                      : componentStatus === "update_required"
                        ? "text-[var(--claude-clay-ink)] bg-[color-mix(in_srgb,var(--claude-clay)_13%,transparent)] border-[color-mix(in_srgb,var(--claude-clay)_26%,transparent)]"
                        : "text-muted bg-chrome-dark/70 border-ds-hairline"
                  }`}
                >
                  {componentStatus === "current" && (
                    <span className="w-1.5 h-1.5 rounded-full bg-success" aria-hidden="true" />
                  )}
                  {statusLabel}
                </span>
              </div>
              <div className="mt-0.5 text-xs text-muted tabular-nums">
                {visibleTools.length > 0
                  ? `受管 ${visibleTools.length} 项核心工具`
                  : loading
                    ? "正在读取组件清单…"
                    : "等待读取组件清单"}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 flex-none">
            <button
              type="button"
              className={`${BTN_QUIET} h-8 px-3`}
              disabled={loading || busy}
              onClick={() => {
                setActionError("");
                void versionsQuery.refetch();
              }}
            >
              <RefreshCw
                size={12}
                strokeWidth={1.65}
                className={loading ? "spin motion-reduce:animate-none" : undefined}
                aria-hidden="true"
              />
              {loading ? "读取中" : "刷新"}
            </button>
            {data?.components?.update_required && (
              <button
                type="button"
                className={`${BTN_PRIMARY} min-h-control-md h-8 px-3.5 py-1 text-xs`}
                disabled={busy || !status.vm_running}
                onClick={() => update(false)}
              >
                <ArrowUpCircle size={13} strokeWidth={1.65} aria-hidden="true" />
                更新组件
              </button>
            )}
            <button
              type="button"
              className={`${BTN_QUIET} h-8 px-3`}
              disabled={busy || !data?.tools_update_allowed}
              title={!data?.tools_update_allowed ? "启动隔离环境后可检查并更新客机工具" : undefined}
              onClick={() => update(true)}
            >
              <ArrowUpCircle size={12} strokeWidth={1.65} aria-hidden="true" />
              更新工具
            </button>
          </div>
        </div>

        {/* Helpful contextual notice when VM is stopped */}
        {componentStatus === "stopped" && (
          <div className="flex items-center gap-2 px-5 py-2.5 bg-chrome/55 dark:bg-chrome-dark/55 border-b border-ds-hairline/75 text-xs text-muted">
            <Clock
              size={13}
              strokeWidth={1.65}
              className="text-subtle flex-none"
              aria-hidden="true"
            />
            <span>以下为当前版本对应的预期基线，启动隔离环境后将自动核对客机实时版本。</span>
          </div>
        )}

        {/* 2-Column Bento Toolchain Grid */}
        {visibleTools.length > 0 ? (
          <div className="grid grid-cols-2 max-[640px]:grid-cols-1 gap-3 p-4">
            {visibleTools.map(([key, name, Icon]) => {
              const entry = data?.tools?.[key];
              const rawCurrent = entry?.current?.trim();
              const currentText = rawCurrent ? formatShortVersion(key, rawCurrent) : "";
              const requiredText = formatShortRequired(entry?.required);
              return (
                <div
                  key={key}
                  className="flex items-center gap-3 rounded-[11px] border border-ds-hairline/85 bg-paper/75 dark:bg-chrome-dark/45 px-3.5 py-3 hover:border-ds-card-border transition-colors duration-[80ms]"
                >
                  <div className="flex-none w-8 h-8 rounded-[8px] border border-ds-hairline/80 bg-[var(--claude-bg-elevated)] flex items-center justify-center text-muted">
                    <Icon size={14} strokeWidth={1.6} aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-medium text-strong truncate">{name}</span>
                      <span
                        className="flex-none px-1.5 py-0.5 rounded-[5px] bg-chrome/80 dark:bg-chrome-dark/85 border border-ds-hairline/70 font-mono text-[11px] tabular-nums text-muted"
                        title={entry?.required ? `受管目标：${entry.required}` : undefined}
                      >
                        {requiredText}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 min-w-0">
                      {currentText ? (
                        <>
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-success flex-none"
                            aria-hidden="true"
                          />
                          <span
                            className="font-mono text-xs tabular-nums text-ink truncate"
                            title={rawCurrent}
                          >
                            {currentText}
                          </span>
                        </>
                      ) : (
                        <span className="text-xs text-subtle truncate">
                          {componentStatus === "stopped" ? "待启动检测" : "未检测到"}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="px-5 py-6 text-xs text-muted text-center" role="status">
            {loading ? "正在获取组件清单…" : "暂无可展示的工具信息"}
          </div>
        )}
      </div>

      {(error || data?.error) && (
        <p role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={error || data?.error} />
        </p>
      )}
    </section>
  );
}
