import {
  ArrowDownToLine,
  Box,
  Check,
  Layers3,
  type LucideIcon,
  PackageOpen,
  SlidersHorizontal,
} from "lucide-react";
import { BTN_BASE, BTN_PRIMARY, BTN_TEXT } from "./panel-helpers";
import { SafetyMessage } from "./safety-message";

const SETUP_STAGES: ReadonlyArray<readonly [string, string, LucideIcon]> = [
  ["image", "系统镜像", ArrowDownToLine],
  ["packages", "系统软件", Layers3],
  ["tools", "开发工具", PackageOpen],
  ["services", "环境服务", SlidersHorizontal],
];

function formatBytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let current = value;
  let unit = 0;
  while (current >= 1024 && unit < units.length - 1) {
    current /= 1024;
    unit++;
  }
  return `${Number(current.toFixed(unit && current < 100 ? 1 : 0))} ${units[unit]}`;
}

export interface SetupProgressDetails {
  phase?: string;
  label?: string;
  received?: number;
  total?: number;
  bytes_per_second?: number;
  operation?: string;
  system?: string;
}

export interface SetupProgressJob {
  kind?: string;
  running?: boolean;
  error?: string;
  setup_progress: SetupProgressDetails;
}

export interface SetupProgressProps {
  job: SetupProgressJob;
  onDetails: () => void;
  onStop: () => void;
  onRetry: () => void;
  onConfigureProxy?: () => void;
  disconnected?: boolean;
}

/** Displays multi-stage guest image/package/tool setup transfer progress and recovery actions. */
export function SetupProgress({
  job,
  onDetails,
  onStop,
  onRetry,
  onConfigureProxy,
  disconnected = false,
}: SetupProgressProps) {
  const { phase, label, received, total, bytes_per_second, operation } = job.setup_progress;
  const stageIndex = SETUP_STAGES.findIndex(([key]) => key === phase);
  const stage = stageIndex >= 0 ? SETUP_STAGES[stageIndex] : undefined;
  const Icon = stage?.[2] || Box;
  const hasBytes = typeof received === "number" && Number.isFinite(received) && received >= 0;
  const knownSize =
    hasBytes &&
    typeof total === "number" &&
    Number.isFinite(total) &&
    total > 0 &&
    received <= total;
  const percent = knownSize ? Math.floor((received / total) * 100) : null;
  const failed = Boolean(job.error);
  const meter = knownSize
    ? `${formatBytes(received)} / ${formatBytes(total)}`
    : hasBytes
      ? `已接收 ${formatBytes(received)}`
      : "";

  return (
    <section
      className={`setup-progress mx-auto px-5 py-4 bg-ds-card border border-ds-card-border rounded-lg text-left min-w-0${failed ? " setup-progress-failed" : ""}`}
      aria-label="环境安装进度"
    >
      <ol className="setup-stages grid grid-cols-4 gap-2 m-0 p-0 list-none" aria-label="安装阶段">
        {SETUP_STAGES.map(([key, name], index) => {
          const isCurrent = key === phase;
          const isDone = stageIndex > index;
          return (
            <li
              key={key}
              aria-current={isCurrent ? "step" : undefined}
              data-stage-state={
                isDone ? "done" : isCurrent ? (failed ? "failed" : "current") : "pending"
              }
              className={`border-t-2 pt-1.5 text-xs leading-[1.35] flex items-center gap-1 ${
                isCurrent
                  ? failed
                    ? "text-danger font-medium border-danger"
                    : "text-strong font-medium border-button"
                  : isDone
                    ? "text-ink border-success"
                    : "text-muted border-line"
              }`}
            >
              {isDone && (
                <Check
                  size={12}
                  strokeWidth={2}
                  className="text-success shrink-0"
                  aria-hidden="true"
                />
              )}
              <span className="truncate">{name}</span>
            </li>
          );
        })}
      </ol>
      <div className="setup-transfer mt-4 mb-3.5">
        <div className="setup-transfer-heading flex items-center gap-2.5">
          <span className="setup-transfer-icon w-[30px] h-[30px] grid place-items-center flex-none rounded-md text-strong bg-ds-brand-soft">
            <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
          </span>
          <div className="setup-transfer-description flex-1 min-w-0">
            <h2 className="text-base font-medium leading-[1.4] text-strong m-0 break-words">
              {label || stage?.[1] || "正在准备环境"}
            </h2>
            {meter && (
              <span className="setup-transfer-bytes text-xs text-muted tabular-nums">{meter}</span>
            )}
            {hasBytes &&
              operation !== "verify" &&
              typeof bytes_per_second === "number" &&
              Number.isFinite(bytes_per_second) &&
              bytes_per_second > 0 && (
                <span className="setup-transfer-bytes text-xs text-muted tabular-nums">
                  {" "}
                  · {formatBytes(bytes_per_second)}/s
                </span>
              )}
          </div>
          {knownSize && (
            <strong className="setup-transfer-number font-serif text-[18px] font-medium text-strong tabular-nums">
              {percent}
              <small className="font-sans text-xs pl-px">%</small>
            </strong>
          )}
        </div>
        {!failed && (
          <div
            role="progressbar"
            aria-label={label || stage?.[1] || "当前操作"}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            aria-valuetext={knownSize ? `${percent}%，${meter}` : meter || undefined}
            className={`setup-meter h-1.5 overflow-hidden mt-2.5 rounded-full bg-chrome-dark${
              knownSize ? "" : " setup-meter-active"
            }`}
          >
            <span
              className="block h-full rounded-[inherit] bg-focus transition-[width] duration-200 ease-out motion-reduce:transition-none"
              style={knownSize ? { width: `${(received / total) * 100}%` } : undefined}
            />
          </div>
        )}
        {failed && (
          <p
            className="setup-transfer-error text-danger text-sm leading-normal break-words mt-2.5 mb-0"
            role="alert"
          >
            <SafetyMessage message={job.error} />
          </p>
        )}
      </div>
      <div className="setup-transfer-actions flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-ds-hairline">
        <button
          className={`${BTN_TEXT} text-sm min-h-control-md`}
          type="button"
          onClick={onDetails}
        >
          操作详情
        </button>
        {failed ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {onConfigureProxy && (
              <button
                type="button"
                className={`${BTN_BASE} text-sm min-h-control-md`}
                onClick={onConfigureProxy}
              >
                配置代理
              </button>
            )}
            <button
              type="button"
              className={`${BTN_PRIMARY} text-sm min-h-control-md`}
              onClick={onRetry}
              disabled={disconnected}
            >
              继续安装
            </button>
          </div>
        ) : (
          <button
            type="button"
            className={`${BTN_BASE} text-sm min-h-control-md`}
            onClick={onStop}
            disabled={disconnected}
          >
            停止安装
          </button>
        )}
      </div>
    </section>
  );
}
