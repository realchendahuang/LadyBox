import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { apiClient, unwrapApi } from "./api";
import { Modal } from "./modal";
import { BTN_BASE, ERROR_BANNER, useActiveQueryClient } from "./panel-helpers";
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

export interface DeviceCheckEntry {
  id: string;
  title: string;
  state: string;
  evidence: string;
}

export interface DeviceCheckReport {
  target: "browser" | "desktop" | (string & {});
  checked_at: string;
  renderer_class?: string;
  browser?: {
    user_agent: string;
    webgl: { renderer?: string };
    screen: { width: number; height: number; pixel_ratio: number };
    viewport: { width: number; height: number };
  };
  checks: DeviceCheckEntry[];
}

export interface DeviceChecksProps {
  target?: "browser" | "desktop";
  disabled?: boolean;
  compact?: boolean;
}

/** Runs on-demand device/GPU/WebGL fingerprint checks for browser or Claude Desktop. */
export function DeviceChecks({ target, disabled = false, compact = false }: DeviceChecksProps) {
  const activeQueryClient = useActiveQueryClient();
  const [report, setReport] = useState<DeviceCheckReport | null>(null);
  const [error, setError] = useState("");

  const checkMutation = useMutation<DeviceCheckReport, Error, "browser" | "desktop">(
    {
      mutationFn: async (selected) =>
        (await unwrapApi(
          apiClient.POST("/api/environment/device-check", { body: { target: selected } }),
          "/environment/device-check",
          "POST",
        )) as unknown as DeviceCheckReport,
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
      className={`device-checks my-2.5 px-4 py-3.5 border border-ds-card-border rounded-lg bg-ds-card text-sm${compact ? " device-checks--compact" : ""}`}
      aria-label="设备配置与渲染检测"
    >
      <div className="device-check-header flex items-center justify-between flex-wrap gap-2">
        <div>
          <h4 className="m-0 text-base font-semibold text-strong">设备配置与渲染检测</h4>
        </div>
        <div className="device-check-actions flex flex-wrap gap-1.5">
          {(!target || target === "browser") && (
            <button
              type="button"
              className={`${BTN_BASE} min-h-control-sm px-2.5 py-0.5 text-xs`}
              disabled={busy || disabled}
              onClick={() => checkMutation.mutate("browser")}
            >
              {busy ? "正在检测…" : "检测浏览器"}
            </button>
          )}
          {(!target || target === "desktop") && (
            <button
              type="button"
              className={`${BTN_BASE} min-h-control-sm px-2.5 py-0.5 text-xs`}
              disabled={busy || disabled}
              onClick={() => checkMutation.mutate("desktop")}
            >
              {busy ? "正在检测…" : "检测 Claude Desktop"}
            </button>
          )}
        </div>
      </div>
      {error && (
        <p className={`device-check-error ${ERROR_BANNER} mt-2 mb-0`} role="alert">
          <SafetyMessage message={error} />
        </p>
      )}
      {report && (
        <div className="device-check-report mt-2 pt-2 border-t border-line" aria-live="polite">
          <div className="device-check-meta flex justify-between flex-wrap gap-1.5 text-xs text-muted">
            <span>
              {report.target === "desktop" ? "Claude Desktop" : "浏览器"} ·{" "}
              {new Date(report.checked_at).toLocaleTimeString("zh-CN")}
            </span>
            {report.renderer_class && (
              <span>图形环境：{RENDERER_LABELS[report.renderer_class] || "未观测"}</span>
            )}
          </div>
          {report.browser && (
            <details className="device-check-raw my-1.5 text-xs">
              <summary className="cursor-pointer text-muted">查看浏览器观测参数</summary>
              <dl className="mt-1.5 mb-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-[3px]">
                <dt className="text-muted">User Agent</dt>
                <dd className="m-0 break-words">{report.browser.user_agent}</dd>
                <dt className="text-muted">图形渲染器</dt>
                <dd className="m-0 break-words">{report.browser.webgl.renderer || "未观测"}</dd>
                <dt className="text-muted">屏幕 / 视口</dt>
                <dd className="m-0 break-words">
                  {report.browser.screen.width}×{report.browser.screen.height} (@
                  {report.browser.screen.pixel_ratio}x) · 视口 {report.browser.viewport.width}×
                  {report.browser.viewport.height}
                </dd>
              </dl>
            </details>
          )}
          <ul className="device-check-results list-none p-0 mt-2 mb-0 grid gap-1.5">
            {report.checks.map((check) => (
              <li
                key={check.id}
                data-state={check.state}
                className="border border-ds-card-border rounded-md px-3 py-2 bg-paper"
              >
                <div className="device-check-title flex items-center justify-between gap-2">
                  <strong className="text-strong font-medium">{check.title}</strong>
                  <span
                    className={`text-xs ${
                      check.state === "failed" ? "text-danger font-semibold" : "text-muted"
                    }`}
                  >
                    {CHECK_LABELS[check.state] || "未观测"}
                  </span>
                </div>
                <p className="mt-[3px] mb-0 text-xs text-muted break-words">{check.evidence}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export interface DeviceCheckButtonProps {
  target?: "browser" | "desktop";
  disabled?: boolean;
}

/** Renders a button that opens the DeviceChecks panel inside a modal dialog. */
export function DeviceCheckButton({
  target = "desktop",
  disabled = false,
}: DeviceCheckButtonProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={BTN_BASE} disabled={disabled} onClick={() => setOpen(true)}>
        检测环境
      </button>
      {open && (
        <Modal title="设备配置与渲染检测" onClose={() => setOpen(false)}>
          <div className="modal-body">
            <DeviceChecks target={target} />
          </div>
        </Modal>
      )}
    </>
  );
}
