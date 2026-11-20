import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { queryKeys } from "./api/query-client";
import {
  BTN_BASE,
  BTN_PRIMARY,
  CARD_SURFACE,
  ERROR_BANNER,
  SUMMARY_ROW,
  useActiveQueryClient,
} from "./panel-helpers";
import { SafetyMessage } from "./safety-message";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

const COMPONENT_LABELS: Record<string, string> = {
  current: "已同步",
  update_required: "需要更新",
  stopped: "环境已停止",
  unknown: "暂时无法确认",
};

const TOOL_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["chromium", "浏览器"],
  ["code_server", "文件编辑器"],
  ["claude", "Claude Code"],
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
  maintenance?: { native?: boolean; guest_system?: string };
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
        api<EnvironmentVersionsData>("/environment/versions", undefined, undefined, {}, { signal }),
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
      mutationFn: (tools) => api(tools ? "/environment/tools" : "/environment/update", {}),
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
        body: data?.maintenance?.native
          ? `请先保存内容并结束正在运行的终端和 Claude Code 轮次。更新会重启浏览器、编辑器和文件共享连接，聊天历史、项目文件与登录资料会保留。${
              data.maintenance.guest_system === "windows-11"
                ? "请在系统提示中确认主机管理授权，并验证已绑定客机的管理员账户。"
                : ""
            }`
          : "请先保存浏览器和编辑器中的内容。浏览器、编辑器会短暂重启，编辑器内的终端可能结束；工作台终端、项目文件和登录状态会保留。",
        confirm: tools ? "更新工具" : "更新组件",
      }))
    ) {
      return;
    }
    updateMutation.mutate(tools);
  };

  const componentStatus = data?.components?.status;

  return (
    <section className={`environment-versions mt-3 ${CARD_SURFACE}`} aria-label="环境版本">
      <h4 className="mt-0 mb-2 text-md font-semibold text-strong">版本与组件</h4>
      <div className={SUMMARY_ROW}>
        <span>控制服务</span>
        <strong className="font-semibold text-strong">{data?.controller?.version || "—"}</strong>
      </div>
      <div className={SUMMARY_ROW}>
        <span>环境组件</span>
        <strong className="font-semibold text-strong">
          {(componentStatus && COMPONENT_LABELS[componentStatus]) ||
            (loading ? "正在读取…" : "暂时无法确认")}
        </strong>
      </div>
      {data?.tools && (
        <table className="environment-tool-table w-full my-2 border-collapse text-sm">
          <thead>
            <tr>
              <th className="py-1.5 pr-2 pl-0 border-b border-line text-xs font-medium text-muted text-left">
                工具
              </th>
              <th className="py-1.5 pr-2 pl-0 border-b border-line text-xs font-medium text-muted text-left">
                当前版本
              </th>
              <th className="py-1.5 pr-2 pl-0 border-b border-line text-xs font-medium text-muted text-left">
                受管版本
              </th>
            </tr>
          </thead>
          <tbody>
            {TOOL_NAMES.filter(([key]) => data.tools?.[key]).map(([key, name]) => {
              const entry = data.tools?.[key];
              return (
                <tr key={key}>
                  <td className="py-1.5 pr-2 pl-0 border-b border-line align-middle text-strong font-medium whitespace-nowrap">
                    {name}
                  </td>
                  <td className="py-1.5 pr-2 pl-0 border-b border-line align-middle break-words">
                    {entry?.current || "—"}
                  </td>
                  <td className="py-1.5 pr-2 pl-0 border-b border-line align-middle break-words">
                    {entry?.required || "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {(error || data?.error) && (
        <p role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={error || data?.error} />
        </p>
      )}
      <div className="environment-version-actions flex flex-wrap items-center gap-2 my-2.5">
        <button
          type="button"
          className={BTN_BASE}
          disabled={loading || busy}
          onClick={() => {
            setActionError("");
            void versionsQuery.refetch();
          }}
        >
          {loading ? "正在读取…" : "刷新版本"}
        </button>
        {data?.components?.update_required && (
          <button
            type="button"
            className={BTN_PRIMARY}
            disabled={busy || !status.vm_running}
            onClick={() => update(false)}
          >
            更新环境组件
          </button>
        )}
        <button
          type="button"
          className={BTN_BASE}
          disabled={busy || !data?.tools_update_allowed}
          onClick={() => update(true)}
        >
          更新环境工具
        </button>
      </div>
    </section>
  );
}
