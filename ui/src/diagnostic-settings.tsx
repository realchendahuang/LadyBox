import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, Stethoscope } from "lucide-react";
import { useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { httpErrorMessage } from "./api/errors";
import { queryKeys } from "./api/query-client";
import { ToneAlert, ToneBadge, ToneButton } from "./components/tone";
import { useSettingsSearchTarget } from "./features/settings/SettingsPrimitives";
import { useActiveQueryClient } from "./panel-helpers";
import { runtimeURL } from "./stores";

export { DiagnosticBoundary, type DiagnosticBoundaryProps } from "./components/DiagnosticBoundary";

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
      className={`diagnostics-group tone-card flex h-full flex-col overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] ${
        highlighted ? "ring-2 ring-[var(--tone-accent)]/45 ring-inset" : ""
      }`}
    >
      <div className="flex flex-1 flex-col p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 flex-none items-center justify-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]">
              <Stethoscope size={16} strokeWidth={1.5} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-[14px] font-medium text-[var(--tone-ink)]">
                本机诊断日志
              </div>
              <div className="mt-0.5 text-xs leading-[1.4] text-[var(--tone-ink-muted)]">
                自动脱敏，不含 API Key 与代理密码
              </div>
            </div>
          </div>

          {sizeBadge && <ToneBadge tone="neutral">{sizeBadge}</ToneBadge>}
        </div>

        <div className="mt-auto flex flex-wrap items-center justify-end gap-2 pt-4">
          <ToneButton
            type="button"
            size="sm"
            variant="secondary"
            loading={busy}
            disabled={busy}
            onClick={() => exportMutation.mutate()}
          >
            <ArrowDownToLine size={13} strokeWidth={1.5} aria-hidden="true" />
            {busy ? "导出中" : "导出诊断包"}
          </ToneButton>
        </div>
      </div>

      {notice && (
        <p
          role="status"
          className="m-0 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 py-3 text-xs text-[var(--tone-ink-muted)]"
        >
          {notice}
        </p>
      )}
      {error && (
        <div className="m-4 mt-0">
          <ToneAlert tone="destructive">{error}</ToneAlert>
        </div>
      )}
    </section>
  );
}
