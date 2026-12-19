import { RefreshCw, Square } from "lucide-react";
import { memo } from "react";
import { ToneButton, ToneInput } from "../../components/tone";
import { isImeComposing } from "../../panel-helpers";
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
export const ProxyDiagnosticsTab = memo(function ProxyDiagnosticsTab({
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
        <div className="tone-tabular mb-2 font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
          核心 {proxy.version}
        </div>
      )}
      <div
        className="proxy-diagnostics tone-code-surface tone-scrollbar tone-tabular mb-2.5 max-h-[200px] overflow-y-auto px-3 py-2.5 leading-[1.55] [overflow-wrap:anywhere] tabular-nums"
        role="log"
      >
        {logs.length === 0 ? (
          <div className="text-[var(--tone-ink-faint)]">暂无代理核心日志</div>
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
      <div className="proxy-port-row flex flex-wrap items-end gap-2.5">
        <label
          htmlFor="proxy-diagnostics-port"
          className="mb-0 flex w-[140px] flex-col gap-[5px] text-xs font-medium text-[var(--tone-ink)]"
        >
          独立代理端口
          <ToneInput
            id="proxy-diagnostics-port"
            size="sm"
            type="number"
            min="1024"
            max="65535"
            value={port}
            onChange={(e) => onPortChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.nativeEvent.isComposing || isImeComposing(e))) {
                e.preventDefault();
              }
            }}
            className="tone-tabular font-sans font-normal tabular-nums"
          />
        </label>
        <div className="proxy-toolbar m-0 flex flex-wrap items-center gap-1.5">
          <ToneButton
            variant="secondary"
            size="sm"
            disabled={busy || !hasSelectedNode}
            title={restartDisabledReason}
            onClick={async () => {
              if (
                Number(port) !== proxy.port &&
                status.vm_running &&
                !(await onConfirm({
                  title: "更换代理端口并重启环境？",
                  body: "端口变更需重启环境生效。",
                  confirm: "更换并重启",
                }))
              ) {
                return;
              }
              onMutate("restart", { port: Number(port) });
            }}
          >
            <RefreshCw size={13} strokeWidth={1.5} />
            应用端口并重启核心
          </ToneButton>
          <ToneButton
            variant="ghost"
            size="sm"
            className="hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-[var(--tone-danger-ink)]"
            disabled={busy || !proxy.running}
            title={stopDisabledReason}
            onClick={() => onMutate("stop")}
          >
            <Square size={13} strokeWidth={1.5} />
            停止核心
          </ToneButton>
        </div>
      </div>
    </>
  );
});
