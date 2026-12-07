import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, LoaderCircle, Stethoscope } from "lucide-react";
import { useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { httpErrorMessage } from "./api/errors";
import { queryKeys } from "./api/query-client";
import { useSettingsSearchTarget } from "./features/settings/SettingsPrimitives";
import { BTN_QUIET, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";
import { runtimeURL } from "./stores";

export {
  DiagnosticBoundary,
  type DiagnosticBoundaryProps,
} from "./components/DiagnosticBoundary";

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
            setNotice("诊断包已保存");
          }
          return;
        }
        const response = await fetch(runtimeURL("/diagnostics/export"));
        if (!response.ok) {
          throw new Error(
            httpErrorMessage(
              "/diagnostics/export",
              response.status,
              await response.text(),
              response.headers.get("content-type") || "",
              "GET",
            ),
          );
        }
        if (!response.headers.get("content-type")?.startsWith("application/zip")) {
          throw new Error("当前后台不支持诊断导出，请重新打开 LadyBox");
        }
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement("a");
        link.href = url;
        link.download = "ladybox-diagnostics.zip";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        setNotice("诊断包已下载");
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
      ? `${((info.bytes ?? 0) / 1024 / 1024).toFixed(1)} MB · ${info.files} 个文件`
      : null;

  return (
    <section
      ref={ref}
      data-settings-search-id="maintenance.diagnostics"
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      aria-label="日志与诊断"
      className={`diagnostics-group tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] h-full flex flex-col overflow-hidden ${
        highlighted ? "ring-2 ring-inset ring-[var(--tone-accent,var(--dh-accent))]/45" : ""
      }`}
    >
      <div className="p-5 flex-1 flex flex-col">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex-none w-9 h-9 rounded-[12px] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] flex items-center justify-center text-[var(--tone-ink,var(--dh-ink))]">
              <Stethoscope size={16} strokeWidth={1.5} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-[var(--tone-ink,var(--dh-ink))] truncate">
                本机诊断日志
              </div>
              <div className="text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] mt-0.5 leading-[1.4]">
                自动脱敏，不含 API Key 与代理密码
              </div>
            </div>
          </div>

          {sizeBadge && (
            <span className="flex-none px-2 py-0.5 rounded-full text-xs font-sans tone-tabular dh-tabular tabular-nums text-[var(--tone-ink-muted,var(--dh-ink-muted))] bg-[var(--tone-bg-muted,var(--dh-bg-muted))]">
              {sizeBadge}
            </span>
          )}
        </div>

        <div className="mt-auto pt-4 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            className={`${BTN_QUIET} h-8 px-3`}
            disabled={busy}
            onClick={() => exportMutation.mutate()}
          >
            {busy ? (
              <LoaderCircle
                size={13}
                strokeWidth={1.5}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <ArrowDownToLine size={13} strokeWidth={1.5} aria-hidden="true" />
            )}
            {busy ? "导出中" : "导出诊断包"}
          </button>
        </div>
      </div>

      {notice && (
        <p
          role="status"
          className="m-0 border-t border-[var(--tone-border-subtle,var(--dh-border-subtle))] px-5 py-3 bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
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
