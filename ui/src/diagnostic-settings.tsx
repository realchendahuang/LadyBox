import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, LoaderCircle } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, useState } from "react";
import { api, native, nativeAvailable } from "./api";
import { reportDiagnostic } from "./api/diagnostics";
import { queryKeys } from "./api/query-client";
import {
  BTN_BASE,
  BTN_PRIMARY,
  CARD_SURFACE,
  ERROR_BANNER,
  FIELD_HELP,
  useActiveQueryClient,
} from "./panel-helpers";
import { runtimeURL, useClientContextStore } from "./stores";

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
  const remote = useClientContextStore((state) => state.context.mode === "remote");
  const [notice, setNotice] = useState("");
  const [exportError, setExportError] = useState("");

  const diagnosticsQuery = useQuery<DiagnosticsInfo>(
    {
      queryKey: queryKeys.diagnostics.all(),
      queryFn: ({ signal }) =>
        api<DiagnosticsInfo>("/diagnostics", undefined, undefined, {}, { signal }),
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

  return (
    <section
      className={`settings-group diagnostics-group mt-3 ${CARD_SURFACE}`}
      aria-label="日志与诊断"
    >
      <h3 className="m-0 mb-1.5 text-md font-semibold text-strong">日志与诊断</h3>
      {info && Number.isFinite(info.bytes) && Number.isFinite(info.files) && (
        <div className="setting-summary-row flex flex-row items-center justify-between gap-2.5 py-2 mb-3 border-y border-ds-hairline text-sm text-ink">
          <span>{remote ? "服务器" : "本机"}日志占用</span>
          <strong className="m-0 text-strong font-medium">
            {((info.bytes ?? 0) / 1024 / 1024).toFixed(1)} MiB · {info.files} 个文件
          </strong>
        </div>
      )}
      <div className="storage-actions flex flex-wrap items-center gap-2 mt-2">
        <button
          type="button"
          className={BTN_BASE}
          disabled={busy}
          onClick={() => exportMutation.mutate()}
        >
          {busy ? (
            <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" />
          ) : (
            <ArrowDownToLine size={14} />
          )}
          {busy ? "正在导出…" : remote ? "导出服务器诊断包" : "导出诊断包"}
        </button>
      </div>
      {notice && (
        <p role="status" className={`${FIELD_HELP} mt-2 mb-0`}>
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className={`${ERROR_BANNER} mt-2 mb-0`}>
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
