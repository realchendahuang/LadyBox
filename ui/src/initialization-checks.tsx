import { MacOSLogin } from "./macos-login";
import { BTN_BASE, BTN_PRIMARY, FIELD_HELP } from "./panel-helpers";
import { SafetyMessage } from "./safety-message";

export interface InitializationCheckItem {
  id?: string;
  title?: string;
  state?: string;
  evidence?: string;
  remedy?: string;
  [key: string]: unknown;
}

export interface InitializationProjectError {
  path?: string;
  recovery?: string;
  message?: string;
  [key: string]: unknown;
}

export interface InitializationChecksStatus {
  guest_system?: string;
  workspace?: string;
  ready?: boolean;
  network_error?: string;
  project_errors?: InitializationProjectError[];
  job?: {
    running?: boolean;
    message?: string;
    error?: string;
    recovery?: string;
    workspace?: string;
    log?: string;
    [key: string]: unknown;
  };
  safety?: {
    error?: string;
    report?: {
      checks?: InitializationCheckItem[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface InitializationRecoveryInfo {
  recovery?: string;
  message?: string;
  workspace?: string;
  path?: string;
  [key: string]: unknown;
}

export interface InitializationChecksProps {
  status: InitializationChecksStatus;
  busy?: boolean;
  onWorkspace: (workspace: string) => void | Promise<void>;
  onCheck: () => void | Promise<void>;
  onStart: () => void | Promise<void>;
  onRestart: () => void | Promise<void>;
  onUpdate: () => void | Promise<void>;
  onDiagnostics: () => void | Promise<void>;
}

export interface InitializationDetailsProps {
  status?: InitializationChecksStatus | null;
}

const CHECK_STATE_LABELS: Record<string, string> = {
  passed: "已通过",
  failed: "未通过",
  unknown: "尚未完成",
};

const APPROVAL_PATH_CLASS =
  "macos-approval-path my-2 px-2.5 py-1.5 border border-ds-card-border rounded-xs bg-ds-card font-mono text-[11.5px] [overflow-wrap:anywhere] text-muted";

// Recovery codes come from the operation that failed. Project status also
// supports restoring the flow after the in-memory job has been replaced.
export function initializationRecovery(
  status?: InitializationChecksStatus | null,
): InitializationRecoveryInfo | null {
  if (status?.guest_system !== "macos") return null;
  const workspace = status.workspace;
  const failure = status.project_errors?.find((item) => item.path === workspace);
  if (failure) return { ...failure, workspace };
  if (status.job?.error && status.job.recovery) {
    return {
      recovery: status.job.recovery,
      message: status.job.error,
      workspace: status.job.workspace || workspace,
    };
  }
  return { workspace };
}

export function InitializationChecks({
  status,
  busy = false,
  onWorkspace,
  onCheck,
  onStart,
  onRestart,
  onUpdate,
  onDiagnostics,
}: InitializationChecksProps) {
  const recovery = initializationRecovery(status);
  const code = recovery?.recovery;
  const workspaceChecked =
    !code &&
    status.safety?.report?.checks?.some(
      (check) => check.id === "filesystem_boundary" && check.state === "passed",
    );
  const needsWorkspaceApproval =
    code === "project-approval" || (!code && Boolean(recovery?.workspace) && !workspaceChecked);
  const errorText = recovery?.message || status.job?.error || status.safety?.error;
  const isRestartOrUpdate = code === "environment-update" || code === "environment-restart";

  return (
    <section
      className="initialization-notice px-4 py-3.5 my-2.5 border border-ds-card-border rounded-lg bg-paper [overflow-wrap:anywhere] text-base [&_h2]:text-md [&_h2]:font-semibold [&_h2]:mt-0 [&_h2]:mb-1.5 [&_h2]:mx-0 [&_h2]:text-strong [&_p]:my-1 [&_p]:mx-0 [&>button]:mt-2 [&>button]:mr-2 [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:text-xs"
      aria-label="完成安装检查"
    >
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
        {errorText ? (
          <SafetyMessage message={errorText} />
        ) : recovery?.workspace ? (
          "系统已安装，接下来确认共享工作区访问并检查代理出口与环境隔离。"
        ) : (
          "系统已安装，接下来检查代理出口和环境隔离。"
        )}
      </p>
      {recovery?.workspace && <p className={APPROVAL_PATH_CLASS}>{recovery.workspace}</p>}
      {code === "project-approval" && (
        <p className={FIELD_HELP}>
          打开授权窗口后点击 Use Project（使用项目），验证通过后自动继续联网检查。
        </p>
      )}
      {code === "filesystem-permission" && (
        <p className={FIELD_HELP}>
          在虚拟 Mac 中同时打开 macFUSE 和 macFUSE (local) 两个开关后返回继续。
        </p>
      )}
      <div className="initialization-recovery flex gap-2 flex-wrap items-center mt-2.5">
        {code === "guest-login" && <MacOSLogin disabled={busy} onSessionClosed={onCheck} />}
        {code === "filesystem-permission" && (
          <MacOSLogin maintenance="projects" disabled={busy} onSessionClosed={onCheck} />
        )}
        {isRestartOrUpdate ? (
          <>
            {code === "environment-update" && (
              <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={onUpdate}>
                同步环境组件
              </button>
            )}
            <button
              type="button"
              className={code === "environment-restart" ? BTN_PRIMARY : BTN_BASE}
              disabled={busy}
              onClick={code === "environment-restart" ? onRestart : onStart}
            >
              {code === "environment-restart" ? "保存后重启并检查" : "重新连接并检查"}
            </button>
          </>
        ) : needsWorkspaceApproval ? (
          <>
            <button
              type="button"
              className={BTN_PRIMARY}
              disabled={busy || !status.ready}
              onClick={() => {
                if (recovery?.workspace) void onWorkspace(recovery.workspace);
              }}
            >
              {code === "project-approval" ? "打开工作区授权" : "连接工作区并继续检查"}
            </button>
            <button
              type="button"
              className={BTN_BASE}
              disabled={busy || !status.ready}
              onClick={onCheck}
            >
              运行网络与隔离检查
            </button>
          </>
        ) : (
          <button
            type="button"
            className={BTN_PRIMARY}
            disabled={busy || !status.ready}
            onClick={onCheck}
          >
            运行网络与隔离检查
          </button>
        )}
        {code === "project-directory" && (
          <button type="button" className={BTN_BASE} disabled={busy} onClick={onDiagnostics}>
            查看诊断记录
          </button>
        )}
      </div>
    </section>
  );
}

export function InitializationDetails({ status }: InitializationDetailsProps) {
  const job = status?.job ?? {};
  const reasons = [
    ...new Set(
      [job.error, status?.safety?.error, status?.network_error].filter((reason): reason is string =>
        Boolean(reason),
      ),
    ),
  ];
  const checks = status?.safety?.report?.checks ?? [];

  return (
    <div className="modal-body">
      <p>
        {job.running ? "当前操作" : "最近一次操作"}：{job.message || "尚未开始"}
      </p>
      {reasons.map((reason) => (
        <p key={reason} role="alert">
          <SafetyMessage message={reason} />
        </p>
      ))}
      {checks.length > 0 && (
        <>
          <h3>最近一次检查结果</h3>
          <ol className="initialization-checks pl-[18px] text-sm [&>li]:my-1.5 [&>li]:mx-0 [&>li>p]:my-0.5 [&>li>p]:mx-0">
            {checks.map((check, index) => (
              <li key={check.id || index}>
                <strong>
                  {check.title} · {(check.state && CHECK_STATE_LABELS[check.state]) || "尚未完成"}
                </strong>
                <p>{check.evidence}</p>
                {check.state !== "passed" && check.remedy && <p>{check.remedy}</p>}
              </li>
            ))}
          </ol>
        </>
      )}
      <h3>操作记录</h3>
      <pre className="job-log font-mono text-[11px] leading-[1.55] text-ink bg-chrome border border-line rounded-sm px-3 py-2.5 mt-2.5 mx-0 mb-0 h-[54dvh] max-h-[520px] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
        {job.log || "暂无日志"}
      </pre>
    </div>
  );
}
