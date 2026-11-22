import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, LoaderCircle } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { reportDiagnostic } from "./api/diagnostics";
import { queryKeys } from "./api/query-client";
import { SettingsGroup, SettingsRow } from "./features/settings/SettingsPrimitives";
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

  const meta =
    info && Number.isFinite(info.bytes) && Number.isFinite(info.files)
      ? `${((info.bytes ?? 0) / 1024 / 1024).toFixed(1)} MiB · ${info.files} 个文件`
      : undefined;

  return (
    <div className="diagnostics-group space-y-3">
      <SettingsGroup title="日志与诊断" ariaLabel="日志与诊断" searchId="maintenance.diagnostics">
        <SettingsRow label="本机日志" meta={meta}>
          <button
            type="button"
            className={BTN_QUIET}
            disabled={busy}
            onClick={() => exportMutation.mutate()}
          >
            {busy ? (
              <LoaderCircle size={13} className="animate-spin motion-reduce:animate-none" />
            ) : (
              <ArrowDownToLine size={13} />
            )}
            {busy ? "导出中" : "导出诊断包"}
          </button>
        </SettingsRow>
        {notice && (
          <p role="status" className="m-0 px-4 py-2 text-xs text-muted">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className={`${ERROR_BANNER} m-2`}>
            {error}
          </p>
        )}
      </SettingsGroup>
    </div>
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
      <main className="diagnostic-fallback p-7 max-w-[560px] mx-auto my-10 grid gap-3.5 bg-paper text-ink border border-ds-card-border rounded-xl shadow-modal">
        <h2 className="m-0 text-lg font-semibold text-strong">工作台显示遇到异常</h2>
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
