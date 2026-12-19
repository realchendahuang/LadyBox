import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { apiClient, unwrapApi } from "./api";
import type { components } from "./api/schema";
import {
  ToneAlert,
  ToneBadge,
  ToneButton,
  ToneCollapsible,
  ToneDescriptions,
} from "./components/tone";
import { useActiveQueryClient } from "./panel-helpers";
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
      className={`device-checks tn-prose-cjk rounded-[var(--tone-radius-xl)] px-5 py-3.5 text-sm ${
        compact
          ? "device-checks--compact bg-[var(--tone-bg-subtle)]/70"
          : "tone-card my-2.5 border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
      }`}
      aria-label="设备配置与渲染检测"
    >
      <div className="device-check-header flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="m-0 text-[13.5px] font-medium text-[var(--tone-ink)]">设备与渲染检测</h4>
        </div>
        <div className="device-check-actions flex flex-wrap gap-1.5">
          <ToneButton
            type="button"
            size="sm"
            variant="secondary"
            loading={busy}
            disabled={busy || disabled}
            onClick={() => checkMutation.mutate("browser")}
          >
            {busy ? "正在检测…" : "检测浏览器"}
          </ToneButton>
        </div>
      </div>
      {error && (
        <ToneAlert tone="destructive" className="device-check-error mt-2">
          <SafetyMessage message={error} />
        </ToneAlert>
      )}
      {report && (
        <div
          className="device-check-report mt-2 border-t border-[var(--tone-border)] pt-2"
          aria-live="polite"
        >
          <div className="device-check-meta tone-tabular flex flex-wrap justify-between gap-1.5 font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
            <span>隔离浏览器 · {new Date(report.checked_at).toLocaleTimeString("zh-CN")}</span>
            {report.renderer_class && (
              <span>{RENDERER_LABELS[report.renderer_class] || "未观测"}</span>
            )}
          </div>
          {report.browser && (
            <ToneCollapsible
              variant="subtle"
              className="device-check-raw my-1.5 text-xs"
              trigger="观测参数"
            >
              <ToneDescriptions
                bordered={false}
                compact
                columns={1}
                items={[
                  {
                    id: "user-agent",
                    label: "浏览器标识（User Agent）",
                    value: report.browser.user_agent || "未观测",
                  },
                  {
                    id: "webgl-renderer",
                    label: "图形渲染器",
                    value: report.browser.webgl_renderer || "未观测",
                  },
                  {
                    id: "screen-viewport",
                    label: "屏幕 / 视口",
                    mono: true,
                    value: `${report.browser.screen_width}×${report.browser.screen_height} (@${report.browser.device_pixel_ratio || 1}x) · ${report.browser.inner_width}×${report.browser.inner_height}`,
                  },
                ]}
              />
            </ToneCollapsible>
          )}
          <ul className="device-check-results mt-2 mb-0 grid list-none gap-1.5 p-0">
            {(report.checks ?? []).map((check) => {
              const status = check.status || "unknown";
              const badgeTone =
                status === "failed"
                  ? "destructive"
                  : status === "warning"
                    ? "warning"
                    : status === "passed"
                      ? "success"
                      : "neutral";
              return (
                <li
                  key={check.id}
                  data-state={status}
                  className={`rounded-[var(--tone-radius-md)] px-3 py-2 ${
                    compact ? "bg-[var(--tone-bg-surface)]" : "bg-[var(--tone-bg-subtle)]"
                  }`}
                >
                  <div className="device-check-title flex items-center justify-between gap-2">
                    <strong className="font-medium text-[var(--tone-ink)]">{check.title}</strong>
                    <ToneBadge tone={badgeTone}>{CHECK_LABELS[status] || "未观测"}</ToneBadge>
                  </div>
                  <p className="tone-wrap-phrase mt-[3px] mb-0 text-[length:var(--tone-text-caption)] break-words text-[var(--tone-ink-muted)]">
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
