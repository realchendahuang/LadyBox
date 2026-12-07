import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { apiClient, unwrapApi } from "./api";
import type { components } from "./api/schema";
import { BTN_BASE, ERROR_BANNER, STATUS_BADGE, useActiveQueryClient } from "./panel-helpers";
import { SafetyMessage } from "./safety-message";

const CHECK_LABELS: Record<string, string> = {
  passed: "通过",
  failed: "未通过",
  unknown: "未观测",
  warning: "需关注",
  observed: "已观测",
};

const RENDERER_LABELS: Record<string, string> = {
  software: "软件渲染",
  "virtual-gpu": "虚拟 GPU",
  "driver-reported": "驱动报告的渲染器",
  unobserved: "未观测",
};

export type DeviceCheckEntry = components["schemas"]["DeviceCheckItem"];
export type DeviceCheckReport = components["schemas"]["DeviceCheckReport"];

export interface DeviceChecksProps {
  target?: "browser";
  disabled?: boolean;
  compact?: boolean;
}

/** Runs on-demand device/GPU/WebGL fingerprint checks for the isolated browser. */
export function DeviceChecks({ disabled = false, compact = false }: DeviceChecksProps) {
  const activeQueryClient = useActiveQueryClient();
  const [report, setReport] = useState<DeviceCheckReport | null>(null);
  const [error, setError] = useState("");

  const checkMutation = useMutation<DeviceCheckReport, Error, "browser">(
    {
      mutationFn: async (selected) =>
        unwrapApi(
          apiClient.POST("/api/environment/device-check", { body: { target: selected } }),
          "/environment/device-check",
          "POST",
        ),
      onMutate: () => {
        setError("");
        setReport(null);
      },
      onSuccess: (next) => setReport(next),
      onError: (failure) => setError(failure instanceof Error ? failure.message : String(failure)),
    },
    activeQueryClient,
  );

  const busy = checkMutation.isPending;

  return (
    <section
      className={`device-checks dh-card bg-[var(--tone-bg-surface)] border border-[var(--tone-border)] rounded-[20px] tn-prose-cjk px-5 py-3.5 text-sm${compact ? " device-checks--compact" : " my-2.5"}`}
      aria-label="设备配置与渲染检测"
    >
      <div className="device-check-header flex items-center justify-between flex-wrap gap-2">
        <div>
          <h4 className="m-0 text-[13.5px] font-medium text-[var(--tone-ink)]">设备与渲染检测</h4>
        </div>
        <div className="device-check-actions flex flex-wrap gap-1.5">
          <button
            type="button"
            className={`${BTN_BASE} h-8 px-3.5 text-xs`}
            disabled={busy || disabled}
            onClick={() => checkMutation.mutate("browser")}
          >
            {busy ? "正在检测…" : "检测浏览器"}
          </button>
        </div>
      </div>
      {error && (
        <p className={`device-check-error ${ERROR_BANNER} mt-2 mb-0`} role="alert">
          <SafetyMessage message={error} />
        </p>
      )}
      {report && (
        <div
          className="device-check-report mt-2 pt-2 border-t border-[var(--tone-border)]"
          aria-live="polite"
        >
          <div className="device-check-meta flex justify-between flex-wrap gap-1.5 text-xs text-muted font-sans tone-tabular tabular-nums">
            <span>隔离浏览器 · {new Date(report.checked_at).toLocaleTimeString("zh-CN")}</span>
            {report.renderer_class && (
              <span>{RENDERER_LABELS[report.renderer_class] || "未观测"}</span>
            )}
          </div>
          {report.browser && (
            <details className="device-check-raw my-1.5 text-xs">
              <summary className="cursor-[var(--control-cursor,default)] text-muted">
                观测参数
              </summary>
              <dl className="mt-1.5 mb-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-[3px]">
                <dt className="text-muted">浏览器标识（User Agent）</dt>
                <dd className="m-0 break-words">{report.browser.user_agent || "未观测"}</dd>
                <dt className="text-muted">图形渲染器</dt>
                <dd className="m-0 break-words">{report.browser.webgl_renderer || "未观测"}</dd>
                <dt className="text-muted">屏幕 / 视口</dt>
                <dd className="m-0 break-words font-sans tone-tabular tabular-nums">
                  {report.browser.screen_width}×{report.browser.screen_height} (@
                  {report.browser.device_pixel_ratio || 1}x) · {report.browser.inner_width}×
                  {report.browser.inner_height}
                </dd>
              </dl>
            </details>
          )}
          <ul className="device-check-results list-none p-0 mt-2 mb-0 grid gap-1.5">
            {(report.checks ?? []).map((check) => {
              const status = check.status || "unknown";
              const statusColor =
                status === "failed"
                  ? "text-[var(--tone-danger-ink)] font-semibold"
                  : status === "warning"
                    ? "text-[var(--tone-warning-ink)] font-semibold"
                    : status === "passed"
                      ? "text-[var(--tone-success-ink)] font-medium"
                      : "text-muted";
              const dotColor =
                status === "failed"
                  ? "bg-[var(--tone-danger)]"
                  : status === "warning"
                    ? "bg-[var(--tone-warning)]"
                    : status === "passed"
                      ? "bg-[var(--tone-success)]"
                      : "bg-[var(--tone-ink-faint)]";
              return (
                <li
                  key={check.id}
                  data-state={status}
                  className="border border-[var(--tone-glass-nested-border)] rounded-md px-3 py-2 bg-[var(--tone-glass-nested-bg)]"
                >
                  <div className="device-check-title flex items-center justify-between gap-2">
                    <strong className="text-strong font-medium">{check.title}</strong>
                    <span className={`${STATUS_BADGE} ${statusColor}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} aria-hidden="true" />
                      {CHECK_LABELS[status] || "未观测"}
                    </span>
                  </div>
                  <p className="dh-wrap-phrase mt-[3px] mb-0 text-xs text-muted break-words">
                    {check.evidence}
                  </p>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
