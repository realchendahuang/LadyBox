import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { queryKeys } from "./api/query-client";
import {
  formatShortRequired,
  formatShortVersion,
  SettingsGroup,
} from "./features/settings/SettingsPrimitives";
import { BTN_PRIMARY, BTN_QUIET, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

const COMPONENT_LABELS: Record<string, string> = {
  current: "已同步",
  update_required: "需更新",
  stopped: "已停止",
  unknown: "未确认",
};

const TOOL_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["chromium", "浏览器"],
  ["claude", "Claude Code"],
  ["code-server", "Claude IDE 引擎"],
  ["claude-ext", "Claude IDE 扩展"],
  ["mise", "工具版本管理器"],
  ["node", "Node.js"],
  ["python", "Python"],
  ["git", "Git"],
  ["gh", "GitHub CLI"],
  ["proxy", "代理核心"],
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

/** Shows guest tool/component versions and provides component/tool update triggers. */
export function EnvironmentVersions({ status, onConfirm }: EnvironmentVersionsProps) {
  const activeQueryClient = useActiveQueryClient();
  const [actionError, setActionError] = useState("");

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

  const headerActions = (
    <div className="flex flex-wrap items-center gap-1.5">
      <span
        className={`px-2 py-0.5 rounded-md text-2xs font-medium ${
          componentStatus === "current"
            ? "text-success bg-[color-mix(in_srgb,var(--success)_12%,transparent)]"
            : componentStatus === "update_required"
              ? "text-warning bg-[color-mix(in_srgb,var(--warning)_14%,transparent)]"
              : "text-muted bg-ds-control-bg"
        }`}
      >
        {statusLabel}
      </span>
      <button
        type="button"
        className={BTN_QUIET}
        disabled={loading || busy}
        onClick={() => {
          setActionError("");
          void versionsQuery.refetch();
        }}
      >
        {loading ? "读取中" : "刷新"}
      </button>
      {data?.components?.update_required && (
        <button
          type="button"
          className={`${BTN_PRIMARY} min-h-control-sm h-7 px-3 py-1 text-xs`}
          disabled={busy || !status.vm_running}
          onClick={() => update(false)}
        >
          更新组件
        </button>
      )}
      <button
        type="button"
        className={BTN_QUIET}
        disabled={busy || !data?.tools_update_allowed}
        onClick={() => update(true)}
      >
        更新工具
      </button>
    </div>
  );

  return (
    <div className="environment-versions space-y-3">
      <SettingsGroup
        title="环境组件"
        ariaLabel="环境版本"
        searchId="maintenance.versions"
        action={headerActions}
      >
        <table className="environment-tool-table w-full border-collapse text-xs">
          <thead>
            <tr className="border-b border-ds-hairline bg-chrome-dark/45 text-muted">
              <th className="py-2 px-4 font-medium text-left">组件</th>
              <th className="py-2 px-4 font-medium text-left">当前</th>
              <th className="py-2 px-4 font-medium text-right">受管</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ds-hairline">
            <tr>
              <td className="py-2 px-4 font-medium text-strong whitespace-nowrap">控制服务</td>
              <td className="py-2 px-4 font-mono tabular-nums text-ink">
                {data?.controller?.version || "—"}
              </td>
              <td className="py-2 px-4 font-mono tabular-nums text-muted text-right">—</td>
            </tr>
            {data?.tools &&
              TOOL_NAMES.filter(([key]) => data.tools?.[key]).map(([key, name]) => {
                const entry = data.tools?.[key];
                const currentText = formatShortVersion(key, entry?.current);
                const requiredText = formatShortRequired(entry?.required);
                return (
                  <tr key={key}>
                    <td className="py-2 px-4 font-medium text-strong whitespace-nowrap">{name}</td>
                    <td
                      className="py-2 px-4 font-mono tabular-nums text-ink break-words"
                      title={entry?.current || undefined}
                    >
                      {currentText}
                    </td>
                    <td
                      className="py-2 px-4 font-mono tabular-nums text-muted text-right break-words"
                      title={entry?.required || undefined}
                    >
                      {requiredText}
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </SettingsGroup>

      {(error || data?.error) && (
        <p role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={error || data?.error} />
        </p>
      )}
    </div>
  );
}
