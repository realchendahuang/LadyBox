import { useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowUpCircle,
  Braces,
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
import {
  BTN_PRIMARY,
  BTN_QUIET,
  ERROR_BANNER,
  STATUS_BADGE,
  useActiveQueryClient,
} from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

const COMPONENT_LABELS: Record<string, string> = {
  current: "已同步",
  update_required: "发现更新",
  stopped: "环境未启动",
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
  tools_update_reason?: string;
  error?: string;
}

export interface EnvironmentVersionsProps {
  status: {
    vm_running?: boolean;
    job?: { running?: boolean };
  };
  setupProxy?: boolean;
  onConfigureProxy?: () => void;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Displays guest toolchain inventory in a scannable bento grid with integrated update controls. */
export function EnvironmentVersions({ status, setupProxy, onConfirm }: EnvironmentVersionsProps) {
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
  const offlineNoProxy = setupProxy === true;
  const toolsUpdateAllowed = Boolean(data?.tools_update_allowed) && !offlineNoProxy;

  return (
    <section
      ref={ref}
      data-settings-search-id="maintenance.versions"
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      aria-label="环境版本"
      className="environment-versions settings-group space-y-3"
    >
      <div className="flex min-h-[22px] items-center justify-between gap-3 px-1">
        <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
          运行时与工具链
        </h3>
        {data?.controller?.version && (
          <span className="tone-tabular dh-tabular font-sans text-xs text-[var(--tone-ink-faint,var(--dh-ink-faint))] tabular-nums">
            控制服务 v{data.controller.version}
          </span>
        )}
      </div>

      <div
        className={`tone-card dh-card overflow-hidden border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] ${
          highlighted ? "ring-2 ring-[var(--tone-accent,var(--dh-accent))]/45 ring-inset" : ""
        }`}
      >
        {/* Integrated Header Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--tone-border,var(--dh-border))] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 flex-none items-center justify-center rounded-[var(--tone-radius-md,8px)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] text-[var(--tone-ink,var(--dh-ink))]">
              <Package size={16} strokeWidth={1.5} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[14px] font-medium text-[var(--tone-ink,var(--dh-ink))]">
                  隔离环境组件
                </span>
                <span
                  className={`${STATUS_BADGE} rounded-full px-2 py-0.5 ${
                    componentStatus === "current"
                      ? "bg-[var(--tone-success-soft,var(--dh-success-soft))] text-[var(--tone-success-ink,var(--dh-success-ink))]"
                      : componentStatus === "update_required"
                        ? "bg-[var(--tone-warning-soft,var(--dh-warning-soft))] text-[var(--tone-warning-ink,var(--dh-warning-ink))]"
                        : "bg-[var(--tone-bg-muted,var(--dh-bg-muted))] text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      componentStatus === "current"
                        ? "bg-[var(--tone-success,var(--dh-success))]"
                        : componentStatus === "update_required"
                          ? "bg-[var(--tone-warning,var(--dh-warning))]"
                          : "bg-[var(--tone-ink-faint,var(--dh-ink-faint))]"
                    }`}
                    aria-hidden="true"
                  />
                  {statusLabel}
                </span>
              </div>
              {visibleTools.length > 0 && (
                <div className="tone-tabular dh-tabular mt-0.5 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
                  {`${visibleTools.length} 项`}
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-none flex-wrap items-center gap-2">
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
                strokeWidth={1.5}
                className={loading ? "spin motion-reduce:animate-none" : undefined}
                aria-hidden="true"
              />
              {loading ? "读取中" : "刷新"}
            </button>
            {data?.components?.update_required && (
              <button
                type="button"
                className={`${BTN_PRIMARY} h-8 min-h-control-md px-3.5 py-1 text-xs`}
                disabled={busy || !status.vm_running}
                onClick={() => update(false)}
              >
                <ArrowUpCircle size={13} strokeWidth={1.5} aria-hidden="true" />
                更新组件
              </button>
            )}
            <button
              type="button"
              className={`${BTN_QUIET} h-8 px-3`}
              disabled={busy || !toolsUpdateAllowed}
              title={
                !toolsUpdateAllowed
                  ? data?.tools_update_reason || "当前不可在线更新工具，请检查网络代理配置"
                  : "通过隔离环境在线升级 Claude Code、浏览器与开发工具"
              }
              onClick={() => update(true)}
            >
              <ArrowUpCircle size={12} strokeWidth={1.5} aria-hidden="true" />
              更新工具
            </button>
          </div>
        </div>

        {/* 2-Column Bento Toolchain Grid */}
        {visibleTools.length > 0 ? (
          <div className="grid grid-cols-2 gap-3 p-4 max-[640px]:grid-cols-1">
            {visibleTools.map(([key, name, Icon]) => {
              const entry = data?.tools?.[key];
              const rawCurrent = entry?.current?.trim();
              const currentText = rawCurrent ? formatShortVersion(key, rawCurrent) : "";
              const requiredText = formatShortRequired(entry?.required);
              return (
                <div
                  key={key}
                  className="tone-hover-card dh-hover-card flex items-center gap-3 rounded-[var(--tone-radius-lg,10px)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] px-3.5 py-3"
                >
                  <div className="flex h-8 w-8 flex-none items-center justify-center rounded-[var(--tone-radius-md,8px)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-fill)] text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                    <Icon size={14} strokeWidth={1.5} aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-[var(--tone-ink,var(--dh-ink))]">
                        {name}
                      </span>
                      <span
                        className="tone-tabular dh-tabular flex-none rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] px-1.5 py-0.5 font-sans text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums"
                        title={entry?.required ? `受管目标：${entry.required}` : undefined}
                      >
                        {requiredText}
                      </span>
                    </div>
                    <div className="mt-1 flex min-w-0 items-center gap-1.5">
                      {currentText ? (
                        <>
                          <span
                            className="h-1.5 w-1.5 flex-none rounded-full bg-[var(--tone-success,var(--dh-success))]"
                            aria-hidden="true"
                          />
                          <span
                            className="tone-tabular dh-tabular truncate font-sans text-xs text-[var(--tone-ink,var(--dh-ink))] tabular-nums"
                            title={rawCurrent}
                          >
                            {currentText}
                          </span>
                        </>
                      ) : (
                        <span className="truncate text-xs text-[var(--tone-ink-faint,var(--dh-ink-faint))]">
                          {key === "proxy"
                            ? setupProxy === false
                              ? "未运行"
                              : setupProxy || entry?.required
                                ? "离线未启用"
                                : "未检测到"
                            : componentStatus === "stopped"
                              ? "待启动检测"
                              : "未检测到"}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div
            className="px-5 py-6 text-center text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
            role="status"
          >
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
