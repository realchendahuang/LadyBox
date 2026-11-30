import { RefreshCw, Square } from "lucide-react";
import { BTN_BASE, INPUT_BASE } from "../../panel-helpers";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";
import type { ProxySettingsStatus, ProxyView } from "./types";

export interface ProxyDiagnosticsTabProps {
  proxy: ProxyView;
  status: ProxySettingsStatus;
  logs: string[];
  port: string;
  busy: boolean;
  hasSelectedNode: boolean;
  onPortChange: (value: string) => void;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onMutate: (action: string, input?: Record<string, unknown>) => void;
}

/** Shows Mihomo proxy core logs and port/lifecycle controls. */
export function ProxyDiagnosticsTab({
  proxy,
  status,
  logs,
  port,
  busy,
  hasSelectedNode,
  onPortChange,
  onConfirm,
  onMutate,
}: ProxyDiagnosticsTabProps) {
  const restartDisabledReason = busy
    ? "当前有任务正在执行，请稍候"
    : !hasSelectedNode
      ? "请先在「节点」中选择并应用一个代理节点"
      : undefined;
  const stopDisabledReason = busy
    ? "当前有任务正在执行，请稍候"
    : !proxy.running
      ? "内置代理核心当前未运行"
      : undefined;

  return (
    <>
      {proxy.version && (
        <div className="text-xs text-muted mb-2 font-mono">核心 {proxy.version}</div>
      )}
      <div
        className="proxy-diagnostics max-h-[200px] overflow-y-auto px-3 py-2.5 border border-ds-card-border rounded-md bg-ds-card font-mono text-[11px] leading-[1.55] mb-2.5 [overflow-wrap:anywhere]"
        role="log"
      >
        {logs.length === 0 ? (
          <div className="text-subtle">暂无代理核心日志</div>
        ) : (
          (() => {
            const counts = new Map<string, number>();
            return logs.map((line) => {
              const count = (counts.get(line) ?? 0) + 1;
              counts.set(line, count);
              return <div key={`${line.slice(0, 48)}#${count}`}>{line}</div>;
            });
          })()
        )}
      </div>
      <div className="proxy-port-row flex items-end flex-wrap gap-2.5">
        <label className="flex flex-col gap-[5px] text-sm font-medium mb-0 text-ink w-[140px]">
          独立代理端口
          <input
            type="number"
            min="1024"
            max="65535"
            value={port}
            onChange={(e) => onPortChange(e.target.value)}
            className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
          />
        </label>
        <div className="proxy-toolbar flex items-center gap-1.5 m-0 flex-wrap">
          <button
            type="button"
            className={BTN_BASE}
            disabled={busy || !hasSelectedNode}
            title={restartDisabledReason}
            onClick={async () => {
              if (
                Number(port) !== proxy.port &&
                status.vm_running &&
                !(await onConfirm({
                  title: "更换代理端口并重启环境？",
                  body: "端口变化需要重启环境，当前终端会结束。",
                  confirm: "更换并重启",
                }))
              ) {
                return;
              }
              onMutate("restart", { port: Number(port) });
            }}
          >
            <RefreshCw size={13} />
            应用端口并重启核心
          </button>
          <button
            type="button"
            className={BTN_BASE}
            disabled={busy || !proxy.running}
            title={stopDisabledReason}
            onClick={() => onMutate("stop")}
          >
            <Square size={13} />
            停止核心
          </button>
        </div>
      </div>
    </>
  );
}
