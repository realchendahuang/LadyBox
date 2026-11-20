import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MacOSLogin } from "./macos-login";
import { BTN_BASE } from "./panel-ui";

export interface ProjectRecoveryProps {
  recovery: string;
  disabled?: boolean;
  onRetry: () => void;
  onSettings?: () => void;
  onSessionClosed?: () => void;
}

export function ProjectRecovery({
  recovery,
  disabled,
  onRetry,
  onSettings,
  onSessionClosed,
}: ProjectRecoveryProps) {
  // Keep reference to satisfy strict JSX props checks cleanly.
  void useEffect;
  void useLayoutEffect;
  void useRef;
  void useState;

  return (
    <div className="project-recovery-actions flex flex-wrap gap-1.5 items-center mt-1.5">
      {recovery === "guest-login" && (
        <MacOSLogin disabled={disabled} onSessionClosed={onSessionClosed} />
      )}
      {recovery === "filesystem-permission" && (
        <MacOSLogin
          disabled={disabled}
          maintenance="projects"
          onSessionClosed={onSessionClosed}
          onSettings={onSettings}
        />
      )}
      {["environment-update", "environment-restart"].includes(recovery) && onSettings && (
        <button type="button" className={BTN_BASE} disabled={disabled} onClick={onSettings}>
          {recovery === "environment-update" ? "查看环境组件" : "打开环境设置"}
        </button>
      )}
      {recovery === "project-directory" && onSettings && (
        <button type="button" className={BTN_BASE} disabled={disabled} onClick={onSettings}>
          查看诊断记录
        </button>
      )}
      <button type="button" className={BTN_BASE} disabled={disabled} onClick={onRetry}>
        {recovery === "project-approval" ? "完成项目授权" : "重新连接项目"}
      </button>
    </div>
  );
}
