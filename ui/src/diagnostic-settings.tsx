import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, LoaderCircle, Stethoscope } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { reportDiagnostic } from "./api/diagnostics";
import { queryKeys } from "./api/query-client";
import { useSettingsSearchTarget } from "./features/settings/SettingsPrimitives";
import { BTN_PRIMARY, BTN_QUIET, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";
import { runtimeURL } from "./stores";

export interface DiagnosticsInfo {
  bytes?: number;
  files?: number;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Displays local or server diagnostic log stats and exports redacted diagnostic archives. */
export function DiagnosticSettings() {
  const activeQueryClient = useActiveQueryClient();
  const { ref, highlighted } = useSettingsSearchTarget<HTMLElement>("maintenance.diagnostics");
  const [notice, setNotice] = useState("");
  const [exportError, setExportError] = useState("");

  const diagnosticsQuery = useQuery<DiagnosticsInfo>(
    {
      queryKey: queryKeys.diagnostics.all(),
      queryFn: ({ signal }) =>
        unwrapApi(apiClient.GET("/api/diagnostics", { signal }), "/diagnostics", "GET"),
    },
    activeQueryClient,
  );

  const exportMutation = useMutation<void, Error, void>(
    {
      mutationFn: async () => {
        if (nativeAvailable()) {
          const result = await native<{ canceled?: boolean }>("exportDiagnostics");
          if (!result?.canceled) {
            setNotice("诊断包已保存。分享前请检查其中内容。");
          }
          return;
        }
        const response = await fetch(runtimeURL("/diagnostics/export"));
        if (!response.ok) {
          throw new Error((await response.text()).trim() || "诊断包导出失败");
        }
        if (!response.headers.get("content-type")?.startsWith("application/zip")) {
          throw new Error("当前后台不支持诊断导出，请重新打开 Lady Box");
        }
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement("a");
        link.href = url;
        link.download = "cage-diagnostics.zip";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        setNotice("诊断包已下载。分享前请检查其中内容。");
      },
      onMutate: () => {
        setExportError("");
        setNotice("");
      },
      onError: (failure) => {
        setExportError(getErrorMessage(failure));
      },
    },
    activeQueryClient,
  );

  const info = diagnosticsQuery.data;
  const busy = exportMutation.isPending;
  const error =
    exportError || (diagnosticsQuery.error ? getErrorMessage(diagnosticsQuery.error) : "");

  const sizeBadge =
    info && Number.isFinite(info.bytes) && Number.isFinite(info.files)
      ? `${((info.bytes ?? 0) / 1024 / 1024).toFixed(1)} MiB · ${info.files} 个文件`
      : null;

  return (
    <section
      ref={ref}
      data-settings-search-id="maintenance.diagnostics"
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      aria-label="日志与诊断"
      className={`diagnostics-group h-full flex flex-col rounded-[16px] border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs overflow-hidden ${
        highlighted ? "ring-2 ring-inset ring-focus/45" : ""
      }`}
    >
      <div className="p-5 flex-1 flex flex-col">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex-none w-9 h-9 rounded-[10px] border border-ds-hairline/80 bg-chrome/65 dark:bg-chrome-dark/65 flex items-center justify-center text-accent">
              <Stethoscope size={16} strokeWidth={1.55} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-strong truncate">本机诊断日志</div>
              <div className="text-2xs text-subtle mt-0.5">控制面与客机运行记录</div>
            </div>
          </div>

          {sizeBadge && (
            <span className="flex-none px-2 py-0.5 rounded-pill text-[11px] font-mono tabular-nums text-muted bg-chrome-dark/70 border border-ds-hairline">
              {sizeBadge}
            </span>
          )}
        </div>

        <p className="m-0 mt-3 text-xs leading-[1.6] text-muted">
          打包导出已自动脱敏的本机运行与网络诊断日志，便于快速排查启动、代理或终端异常。
        </p>

        <div className="mt-auto pt-4 flex flex-wrap items-center justify-between gap-2">
          <span className="text-2xs text-subtle">自动脱敏敏感凭据</span>
          <button
            type="button"
            className={`${BTN_QUIET} h-8 px-3`}
            disabled={busy}
            onClick={() => exportMutation.mutate()}
          >
            {busy ? (
              <LoaderCircle size={13} className="animate-spin motion-reduce:animate-none" />
            ) : (
              <ArrowDownToLine size={13} strokeWidth={1.65} />
            )}
            {busy ? "导出中" : "导出诊断包"}
          </button>
        </div>
      </div>

      {notice && (
        <p
          role="status"
          className="m-0 border-t border-ds-hairline/80 px-5 py-3 bg-chrome/45 text-xs text-muted"
        >
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className={`${ERROR_BANNER} m-4 mt-0`}>
          {error}
        </p>
      )}
    </section>
  );
}

export interface DiagnosticBoundaryProps {
  children: ReactNode;
}

interface DiagnosticBoundaryState {
  failed: boolean;
}

/** Top-level React error boundary that captures crash stacks and offers diagnostics export. */
export class DiagnosticBoundary extends Component<
  DiagnosticBoundaryProps,
  DiagnosticBoundaryState
> {
  override state: DiagnosticBoundaryState = { failed: false };

  static getDerivedStateFromError(): DiagnosticBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    reportDiagnostic(
      "react",
      new Error(`${error.message}\n${error.stack || ""}\n${info.componentStack || ""}`),
    );
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="diagnostic-fallback tn-prose-cjk p-7 max-w-[560px] mx-auto my-10 grid gap-3.5 bg-paper text-ink border border-ds-card-border rounded-[16px] shadow-modal">
        <h2 className="font-serif m-0 text-[20px] font-medium tracking-[-0.01em] text-strong">
          工作台显示遇到异常
        </h2>
        <p className="m-0 text-muted text-sm">
          后台任务仍可继续运行。可以导出诊断包，再重新加载界面。
        </p>
        <DiagnosticSettings />
        <button
          type="button"
          className={`${BTN_PRIMARY} justify-self-start`}
          onClick={() => location.reload()}
        >
          重新加载界面
        </button>
      </main>
    );
  }
}
