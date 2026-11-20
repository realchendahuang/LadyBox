import {
  ArrowDownToLine,
  Box,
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
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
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
  disconnected?: boolean;
}

/** Displays multi-stage guest image/package/tool setup transfer progress and recovery actions. */
export function SetupProgress({
  job,
  onDetails,
  onStop,
  onRetry,
  disconnected = false,
}: SetupProgressProps) {
  const { phase, label, received, total, bytes_per_second, operation, system } = job.setup_progress;
  const isNative = job.kind === "guest-install";
  const isWindows = isNative && system === "windows-11";
  const stage = SETUP_STAGES.find(([key]) => key === phase);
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
  const waitingForWindows = isWindows && operation === "oobe";
  const canContinue = failed || (waitingForWindows && !job.running);
  const meter = knownSize
    ? `${formatBytes(received)} / ${formatBytes(total)}`
    : hasBytes
      ? `已接收 ${formatBytes(received)}`
      : "";

  return (
    <section
      className={`setup-progress mt-3 mx-auto px-4 py-3.5 sm:px-5 sm:py-4 bg-ds-card border border-ds-card-border rounded-lg text-left min-w-0${failed ? " setup-progress-failed" : ""}`}
      aria-label="环境安装进度"
    >
      <ol className="setup-stages grid grid-cols-4 gap-2 m-0 p-0 list-none" aria-label="安装阶段">
        {SETUP_STAGES.map(([key, name]) => (
          <li
            key={key}
            aria-current={key === phase ? "step" : undefined}
            className={`border-t-2 pt-1.5 text-xs leading-[1.35] ${
              key === phase ? "text-strong font-semibold border-focus" : "text-muted border-line"
            }`}
          >
            {isNative && key === "image"
              ? "安装材料"
              : isNative && key === "packages"
                ? "系统安装"
                : name}
          </li>
        ))}
      </ol>
      <div className="setup-transfer mt-4 mb-3.5">
        <div className="setup-transfer-heading flex items-center gap-2.5">
          <span className="setup-transfer-icon w-[30px] h-[30px] grid place-items-center flex-none rounded-sm text-focus bg-ds-brand-soft">
            <Icon size={16} aria-hidden="true" />
          </span>
          <div className="setup-transfer-description flex-1 min-w-0">
            <h2 className="text-base font-semibold leading-[1.4] text-strong m-0 break-words">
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
            <strong className="setup-transfer-number text-[16px] font-semibold text-strong tabular-nums">
              {percent}
              <small className="text-xs pl-px">%</small>
            </strong>
          )}
        </div>
        {!failed && !waitingForWindows && (
          <div
            role="progressbar"
            aria-label={label || stage?.[1] || "当前操作"}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            aria-valuetext={knownSize ? `${percent}%，${meter}` : meter || undefined}
            className={`setup-meter h-1.5 overflow-hidden mt-2.5 rounded-pill bg-chrome-dark${
              knownSize ? "" : " setup-meter-active"
            }`}
          >
            <span
              className="block h-full rounded-[inherit] bg-focus transition-[width] duration-200 ease-out motion-reduce:transition-none"
              style={knownSize ? { width: `${(received / total) * 100}%` } : undefined}
            />
          </div>
        )}
        {isWindows && operation === "account" && (
          <p className="setup-transfer-hint text-muted text-xs leading-normal mt-1.5 mb-0">
            为虚拟 Windows 设置本地管理员名称和密码，安装后用此账户登录并继续。
          </p>
        )}
        {waitingForWindows && (
          <p className="setup-transfer-hint text-muted text-xs leading-normal mt-1.5 mb-0">
            在虚拟机连接（VMConnect）窗口完成 Windows 初始设置并登录桌面，再返回 Lady Box 继续。
          </p>
        )}
        {isWindows && operation === "credentials" && (
          <p className="setup-transfer-hint text-muted text-xs leading-normal mt-1.5 mb-0">
            在 PowerShell 安装窗口输入客机管理员账户，请保持该窗口开启直至完成。
          </p>
        )}
        {isWindows && operation && ["media", "tools", "services"].includes(operation) && (
          <p className="setup-transfer-hint text-muted text-xs leading-normal mt-1.5 mb-0">
            请保持 PowerShell 安装窗口开启，组件安装完成后会自动关闭。
          </p>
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
      <div className="setup-transfer-actions flex items-center justify-between gap-2 pt-3 border-t border-ds-hairline">
        <button
          className={`${BTN_TEXT} text-sm min-h-control-md`}
          type="button"
          onClick={onDetails}
        >
          操作详情
        </button>
        {canContinue ? (
          <button
            type="button"
            className={`${BTN_PRIMARY} text-sm min-h-control-md`}
            onClick={onRetry}
            disabled={disconnected}
          >
            {waitingForWindows && !failed ? "已进入桌面，继续安装" : "继续安装"}
          </button>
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
