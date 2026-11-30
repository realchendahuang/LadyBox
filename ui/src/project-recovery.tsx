import { BTN_BASE } from "./panel-ui";

export function recoverySettingsSection(recovery: string): string {
  if (recovery === "project-directory" || recovery === "environment-update") {
    return "maintenance";
  }
  return "project";
}

export interface ProjectRecoveryProps {
  recovery: string;
  disabled?: boolean;
  onRetry: () => void;
  onSettings?: (section: string) => void;
}

export function ProjectRecovery({ recovery, disabled, onRetry, onSettings }: ProjectRecoveryProps) {
  const targetSection = recoverySettingsSection(recovery);
  return (
    <div className="project-recovery-actions flex flex-wrap gap-1.5 items-center mt-1.5">
      {["environment-update", "environment-restart"].includes(recovery) && onSettings && (
        <button
          type="button"
          className={BTN_BASE}
          disabled={disabled}
          onClick={() => onSettings(targetSection)}
        >
          {recovery === "environment-update" ? "查看环境组件" : "打开环境设置"}
        </button>
      )}
      {recovery === "project-directory" && onSettings && (
        <button
          type="button"
          className={BTN_BASE}
          disabled={disabled}
          onClick={() => onSettings(targetSection)}
        >
          查看诊断记录
        </button>
      )}
      <button type="button" className={BTN_BASE} disabled={disabled} onClick={onRetry}>
        重新连接项目
      </button>
    </div>
  );
}
