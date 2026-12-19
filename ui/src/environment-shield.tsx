import { Shield, ShieldCheck } from "lucide-react";

export interface EnvironmentShieldProps {
  healthy?: boolean;
  className?: string;
  size?: number;
}

/** Displays the guest environment network-health shield indicator. */
export function EnvironmentShield({
  healthy = false,
  className = "",
  size = 20,
}: EnvironmentShieldProps) {
  const Icon = healthy ? ShieldCheck : Shield;
  return (
    <Icon
      size={size}
      className={`environment-shield shrink-0 ${healthy ? "healthy text-[var(--tone-success)]" : ""} ${className}`.trim()}
      role="img"
      aria-label={healthy ? "环境运行正常，网络检查通过" : "LadyBox 环境"}
      strokeWidth={1.5}
      absoluteStrokeWidth
    />
  );
}
