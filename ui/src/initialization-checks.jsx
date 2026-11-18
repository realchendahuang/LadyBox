import React from "react";
import { MacOSLogin } from "./macos-login";
import { SafetyMessage } from "./safety-message";

// Recovery codes come from the operation that failed. Project status also
// supports restoring the flow after the in-memory job has been replaced.
export function initializationRecovery(status) {
  if (status?.guest_system !== "macos") return null;
  const workspace = status.workspace;
  const failure = status.project_errors?.find(item => item.path === workspace);
  if (failure) return { ...failure, workspace };
  if (status.job?.error && status.job.recovery) return { recovery: status.job.recovery, message: status.job.error, workspace: status.job.workspace || workspace };
  return { workspace };
}

export function InitializationChecks({ status, busy, onWorkspace, onCheck, onStart, onRestart, onUpdate, onDiagnostics }) {
  const recovery = initializationRecovery(status);
  const code = recovery?.recovery;
  const workspaceChecked = !code && status.safety?.report?.checks?.some(check => check.id === "filesystem_boundary" && check.state === "passed");
  const needsWorkspaceApproval = code === "project-approval" || (!code && Boolean(recovery?.workspace) && !workspaceChecked);
  const errorText = recovery?.message || status.job?.error || status.safety?.error;
  return (
    <section className="initialization-notice" aria-label="完成安装检查">
      <h2>
        {code === "project-approval"
          ? "允许虚拟 Mac 访问工作区"
          : code === "guest-login"
            ? "先登录虚拟 Mac"
            : code === "filesystem-permission"
              ? "先启用文件共享权限"
              : "完成联网与隔离检查"}
      </h2>
      <p role={errorText ? "alert" : undefined}>
        {errorText ? <SafetyMessage message={errorText} /> : (recovery?.workspace ? "系统已安装，接下来确认共享工作区访问并检查代理出口与环境隔离。" : "系统已安装，接下来检查代理出口和环境隔离。")}
      </p>
      {recovery?.workspace && <p className="macos-approval-path">{recovery.workspace}</p>}
      {code === "project-approval" && <p className="field-help">打开授权窗口后点击 Use Project（使用项目），验证通过后自动继续联网检查。</p>}
      {code === "filesystem-permission" && <p className="field-help">在虚拟 Mac 中同时打开 macFUSE 和 macFUSE (local) 两个开关后返回继续。</p>}
      <div className="initialization-recovery">
        {code === "guest-login" && <MacOSLogin disabled={busy} onSessionClosed={onCheck} />}
        {code === "filesystem-permission" && <MacOSLogin maintenance="projects" disabled={busy} onSessionClosed={onCheck} />}
        {["environment-update", "environment-restart"].includes(code) ? (
          <>
            {code === "environment-update" && <button className="primary" disabled={busy} onClick={onUpdate}>同步环境组件</button>}
            <button className={code === "environment-restart" ? "primary" : ""} disabled={busy} onClick={code === "environment-restart" ? onRestart : onStart}>
              {code === "environment-restart" ? "保存后重启并检查" : "重新连接并检查"}
            </button>
          </>
        ) : needsWorkspaceApproval ? (
          <>
            <button className="primary" disabled={busy || !status.ready} onClick={() => onWorkspace(recovery.workspace)}>
              {code === "project-approval" ? "打开工作区授权" : "连接工作区并继续检查"}
            </button>
            <button disabled={busy || !status.ready} onClick={onCheck}>运行网络与隔离检查</button>
          </>
        ) : (
          <button className="primary" disabled={busy || !status.ready} onClick={onCheck}>
            运行网络与隔离检查
          </button>
        )}
        {code === "project-directory" && <button disabled={busy} onClick={onDiagnostics}>查看诊断记录</button>}
      </div>
      <p className="mac-setup-retention">检查通过前客机外网保持关闭，已有安装与文件保留。</p>
    </section>
  );
}

export function InitializationDetails({ status }) {
  const job = status?.job || {};
  const reasons = [...new Set([job.error, status?.safety?.error, status?.network_error].filter(Boolean))];
  const checks = status?.safety?.report?.checks || [];
  const labels = { passed: "已通过", failed: "未通过", unknown: "尚未完成" };
  return (
    <div className="modal-body">
      <p>{job.running ? "当前操作" : "最近一次操作"}：{job.message || "尚未开始"}</p>
      {reasons.map(reason => <p key={reason} role="alert"><SafetyMessage message={reason} /></p>)}
      {checks.length > 0 && (
        <>
          <h3>最近一次检查结果</h3>
          <ol className="initialization-checks">
            {checks.map(check => (
              <li key={check.id}>
                <strong>{check.title} · {labels[check.state] || "尚未完成"}</strong>
                <p>{check.evidence}</p>
                {check.state !== "passed" && check.remedy && <p>{check.remedy}</p>}
              </li>
            ))}
          </ol>
        </>
      )}
      <h3>操作记录</h3>
      <pre className="job-log">{job.log || "当前操作没有额外日志。失败原因显示在上方，完整记录可在「日志与诊断」中导出。"}</pre>
    </div>
  );
}
