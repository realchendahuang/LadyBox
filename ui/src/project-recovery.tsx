import { ToneButton } from "./components/tone";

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
    <div className="project-recovery-actions mt-1.5 flex flex-wrap items-center gap-1.5">
      {["environment-update", "environment-restart"].includes(recovery) && onSettings && (
        <ToneButton
          type="button"
          size="xs"
          variant="secondary"
          disabled={disabled}
          onClick={() => onSettings(targetSection)}
        >
          {recovery === "environment-update" ? "查看环境组件" : "打开环境设置"}
        </ToneButton>
      )}
      {recovery === "project-directory" && onSettings && (
        <ToneButton
          type="button"
          size="xs"
          variant="secondary"
          disabled={disabled}
          onClick={() => onSettings(targetSection)}
        >
          查看诊断记录
        </ToneButton>
      )}
      <ToneButton type="button" size="xs" variant="secondary" disabled={disabled} onClick={onRetry}>
        重新连接项目
      </ToneButton>
    </div>
  );
}
