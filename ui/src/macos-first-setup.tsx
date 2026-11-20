import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import { DiagnosticSettings } from "./diagnostic-settings";
import logo from "./logo.png";
import { MacOSLogin } from "./macos-login";
import { type ScreenSharingCheckItem, ScreenSharingChecks } from "./macos-screen-sharing";
import { Modal } from "./modal";
import { BTN_BASE, BTN_PRIMARY, BTN_TEXT } from "./panel-ui";

interface SetupStep {
  id: "screen" | "input" | "projects" | "sharing";
  label: string;
  hint: string;
}

const steps: readonly SetupStep[] = [
  {
    id: "screen",
    label: "窗口录制",
    hint: "打开 Workspace Window 的窗口录制开关。如果提示「退出并重新打开」，按提示操作。",
  },
  {
    id: "input",
    label: "辅助功能",
    hint: "打开 Workspace Window 的辅助功能开关，允许 Lady Box 操作客机窗口。",
  },
  {
    id: "projects",
    label: "文件系统扩展",
    hint: "打开 macFUSE 和 macFUSE (local) 两个开关，用于在客机中访问你选择的项目。",
  },
  {
    id: "sharing",
    label: "屏幕共享",
    hint: "在「系统设置 → 通用 → 共享」中打开「屏幕共享」，允许当前客机普通账户访问后点击「已开启，重新检查」。",
  },
];

interface FirstSetupPermissions {
  screen?: boolean;
  input?: boolean;
  projects?: boolean;
  sharing?: boolean;
  project_install_required?: boolean;
  managed_credential?: boolean;
  projects_error?: string;
  sharing_checks?: ScreenSharingCheckItem[];
  sharing_summary?: string;
  error?: string;
}

interface FirstSetupStatus {
  vm_running?: boolean;
  ready?: boolean;
  environment_update_error?: string;
  job?: {
    running?: boolean;
    message?: string;
    error?: string;
    canceled?: boolean;
    log?: string;
  };
}

interface ControlState {
  active: boolean;
  inFlight: boolean;
  started: boolean;
  finished: boolean;
  measured: boolean;
  waitingSince: number;
  requested: string;
  pending: string;
}

export interface MacOSFirstSetupProps {
  onComplete?: () => Promise<void> | void;
}

function errorMessage(error: unknown, fallback = "操作失败"): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || fallback);
}

export function MacOSFirstSetup({ onComplete }: MacOSFirstSetupProps) {
  const queryClient = useQueryClient();
  const [permissionPage, setPermissionPage] = useState<SetupStep["id"]>("screen");
  const [state, setState] = useState<FirstSetupStatus | null>(null);
  const [permissions, setPermissions] = useState<FirstSetupPermissions>({});
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [desktopWaiting, setDesktopWaiting] = useState(false);
  const [completionFailed, setCompletionFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [diagnostics, setDiagnostics] = useState(false);
  const [details, setDetails] = useState(false);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const control = useRef<ControlState>({
    active: false,
    inFlight: false,
    started: false,
    finished: false,
    measured: false,
    waitingSince: 0,
    requested: "",
    pending: "",
  });

  const actionMutation = useMutation({
    mutationFn: async (action: string): Promise<FirstSetupPermissions> => {
      const lifecycle = action === "start" || action === "stop";
      const signal = AbortSignal.timeout(action === "finish" ? 60000 : 30000);
      let result: FirstSetupPermissions;
      try {
        result = await api<FirstSetupPermissions>(
          lifecycle ? `/${action}` : "/macos/first-setup",
          action === "start" ? { guest_system: "macos" } : action === "stop" ? {} : { action },
          undefined,
          {},
          { signal },
        );
      } catch (caught) {
        if (signal.aborted) {
          throw new Error("等待客机响应超时。请重新检查状态，确认刚才的操作是否已完成后继续。");
        }
        if (caught instanceof ApiError && caught.status === 410) {
          await onCompleteRef.current?.();
        }
        throw caught;
      }
      if (result.error) throw new Error(result.error);
      return result;
    },
  });

  const requestRef = useRef(actionMutation.mutateAsync);
  requestRef.current = actionMutation.mutateAsync;

  const check = useCallback(async () => {
    const c = control.current;
    if (c.inFlight || !c.active) return;
    c.inFlight = true;
    setBusy(true);
    try {
      const next = await queryClient.fetchQuery<FirstSetupStatus>({
        queryKey: queryKeys.status(),
        queryFn: () =>
          api<FirstSetupStatus>(
            "/status",
            undefined,
            undefined,
            {},
            {
              signal: AbortSignal.timeout(15000),
            },
          ),
        staleTime: 0,
      });
      if (!c.active) return;
      setState(next);
      if (
        !next.vm_running &&
        !next.job?.running &&
        !next.job?.error &&
        !next.job?.canceled &&
        !c.started
      ) {
        c.started = true;
        setBusy(true);
        try {
          await requestRef.current("start");
        } catch (caught) {
          if (c.active) setError(errorMessage(caught));
        }
        return;
      }
      if (!next.ready || next.job?.running) {
        setReadError("");
        setDesktopWaiting(false);
        return;
      }
      let measured: FirstSetupPermissions;
      try {
        measured = await requestRef.current("permissions");
      } catch (caught) {
        c.waitingSince ||= Date.now();
        if (!c.measured && Date.now() - c.waitingSince < 5 * 60 * 1000) {
          if (c.active) {
            setReadError("");
            setDesktopWaiting(true);
          }
          return;
        }
        if (c.active) setDesktopWaiting(false);
        throw caught;
      }
      if (!c.active) return;
      c.measured = true;
      setDesktopWaiting(false);
      setReadError("");
      setPermissions(measured);
      const pending = steps.find(({ id }) => !measured[id]);
      const requestKey =
        pending?.id === "projects"
          ? `projects:${Boolean(measured.project_install_required)}`
          : pending?.id || "";
      if (pending && c.pending !== pending.id) {
        c.pending = pending.id;
        setPermissionPage(pending.id);
      }
      if (measured.managed_credential && pending && c.requested !== requestKey) {
        c.requested = requestKey;
        setPermissionPage(pending.id);
        setBusy(true);
        try {
          await requestRef.current(pending.id);
          setError("");
        } catch (caught) {
          if (c.active) setError(errorMessage(caught));
        }
      }
      if (!pending && !c.finished) {
        c.finished = true;
        setBusy(true);
        try {
          await requestRef.current("finish");
          if (c.active) await onCompleteRef.current?.();
        } catch (caught) {
          if (c.active) {
            setCompletionFailed(true);
            setError(errorMessage(caught));
          }
        }
      }
    } catch (caught) {
      if (c.active) {
        const timeout = caught instanceof Error && caught.name === "TimeoutError";
        setReadError(
          timeout ? "读取客机状态超时。请重新检查状态；已有安装进度会保留。" : errorMessage(caught),
        );
      }
    } finally {
      c.inFlight = false;
      if (c.active) setBusy(false);
    }
  }, [queryClient]);

  useEffect(() => {
    const c = control.current;
    c.active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      await check();
      if (c.active) timer = setTimeout(() => void poll(), 2000);
    }
    void poll();
    window.cageWorkbenchAction = async (command: string) => {
      if (command === "closeTab") document.dispatchEvent(new Event("cage-close-modal"));
      if (command === "quit") await native("quitNow");
    };
    window.cageEditAction = () => false;
    if (nativeAvailable()) native("workbenchReady").catch(() => {});
    return () => {
      c.active = false;
      if (timer) clearTimeout(timer);
      delete window.cageWorkbenchAction;
      delete window.cageEditAction;
    };
  }, [check]);

  async function act(action: string) {
    const c = control.current;
    if (c.inFlight) return;
    c.inFlight = true;
    if (action === "stop") c.started = true;
    if (steps.some(({ id }) => id === action)) {
      const stepId = action as SetupStep["id"];
      setPermissionPage(stepId);
      c.requested =
        stepId === "projects"
          ? `projects:${Boolean(permissions.project_install_required)}`
          : stepId;
    }
    setBusy(true);
    setError("");
    try {
      await requestRef.current(action);
      if (action === "finish") {
        await onCompleteRef.current?.();
        setCompletionFailed(false);
      }
    } catch (caught) {
      if (action === "finish") setCompletionFailed(true);
      setError(errorMessage(caught));
    } finally {
      c.inFlight = false;
      if (c.active) {
        setBusy(false);
        void check();
      }
    }
  }

  const pending = steps.find(({ id }) => !permissions[id]);
  const selected = steps.find(({ id }) => id === permissionPage) ?? steps[0];
  const projectInstallation =
    permissionPage === "projects" && Boolean(permissions.project_install_required);
  const selectedHint = projectInstallation
    ? "先在客机中完成 macFUSE 安装与管理员授权，完成后打开文件系统扩展设置并开启两个开关。"
    : selected?.hint || "";
  const running = Boolean(state?.job?.running);
  const canOperate = Boolean(state?.vm_running && !running && !busy);
  const canFinish = Boolean(state?.ready && !pending && !readError);
  const progress = !state
    ? "正在读取安装进度…"
    : running
      ? state.job?.message || "正在启动和配置虚拟 Mac…"
      : !state.vm_running
        ? "虚拟 Mac 尚未启动，可从已有磁盘继续。"
        : !state.ready
          ? "虚拟 Mac 已启动，正在等待客机连接。若停在登录画面，请打开客机画面完成登录。"
          : desktopWaiting
            ? "虚拟 Mac 正在完成首次登录并启动桌面（约 1–3 分钟），就绪后自动打开首项授权。"
            : readError
              ? "暂时无法确认权限状态，恢复连接后会继续检查。"
              : pending
                ? `当前请确认「${pending.label}」，验证通过后自动继续。`
                : completionFailed
                  ? "四项权限已验证，收尾未完成，请重试完成设置。"
                  : "四项权限已验证，正在保存设置。";

  const sharingControls = (
    <>
      <button
        type="button"
        className={BTN_BASE}
        disabled={!canOperate}
        onClick={() => void act("sharing")}
      >
        {busy ? "正在处理…" : "打开屏幕共享设置"}
      </button>
      <button
        type="button"
        className={BTN_PRIMARY}
        disabled={!canOperate}
        onClick={() => void act("confirm-sharing")}
      >
        {busy ? "正在检查…" : "已开启，重新检查"}
      </button>
    </>
  );

  const controls =
    pending?.id === "sharing" ? (
      sharingControls
    ) : (
      <button
        type="button"
        className={BTN_PRIMARY}
        disabled={!canOperate}
        onClick={() => void act(pending?.id || permissionPage)}
      >
        {busy
          ? "正在处理…"
          : projectInstallation
            ? "打开 macFUSE 安装器"
            : `打开${pending?.label || selected?.label || ""}`}
      </button>
    );

  const failure =
    error ||
    readError ||
    (!running ? state?.job?.error : undefined) ||
    (!state?.ready ? state?.environment_update_error : undefined);

  return (
    <main className="initialization h-full min-h-0 overflow-auto bg-paper text-ink text-base">
      <header className="initialization-brand flex items-center gap-2 min-h-[46px] px-5 border-b border-ds-hairline bg-sidebar max-[600px]:px-3">
        <img className="w-5 h-5 bg-transparent p-0 rounded-none" src={logo} alt="" />
        <strong className="text-base font-semibold text-strong">LadyBox</strong>
        <span className="pl-2 border-l border-line text-muted text-sm">macOS 系统权限</span>
        <div className="initialization-brand-extra ml-auto flex items-center gap-3">
          <button type="button" className={BTN_TEXT} onClick={() => setDetails(true)}>
            查看操作详情
          </button>
          <button type="button" className={BTN_TEXT} onClick={() => setDiagnostics(!diagnostics)}>
            日志与诊断
          </button>
        </div>
      </header>
      <section className="initialization-content mac-setup-content w-[min(560px,calc(100%-32px))] mx-auto mt-6 mb-10 leading-normal max-[600px]:w-[calc(100%-24px)] max-[600px]:mt-4">
        <div className="initialization-title">
          <h1 className="text-lg font-semibold leading-[1.3] tracking-[-0.015em] text-strong m-0">
            完成虚拟 Mac 的系统授权
          </h1>
        </div>
        <ol
          className="mac-setup-checklist grid grid-cols-2 gap-1.5 list-none p-0 my-3 max-[520px]:grid-cols-1"
          aria-label="系统授权进度"
        >
          {steps.map(({ id, label }, index) => (
            <li
              key={id}
              className="flex items-center gap-2 px-2.5 py-2 border border-ds-card-border rounded-md text-muted text-sm transition-[background,color] duration-150 aria-[current]:text-strong aria-[current]:bg-ds-brand-soft aria-[current]:border-focus"
              data-complete={Boolean(permissions[id])}
              aria-current={pending?.id === id ? "step" : undefined}
            >
              <span
                className={`mac-setup-marker grid place-items-center w-5 h-5 border rounded-full text-xs flex-none ${
                  permissions[id]
                    ? "text-success border-[color-mix(in_srgb,var(--success)_45%,var(--line))]"
                    : "border-line"
                }`}
              >
                {permissions[id] ? <Check size={13} aria-hidden="true" /> : index + 1}
              </span>
              <span>{label}</span>
              <small className="ml-auto text-xs">
                {permissions[id] ? "已验证" : pending?.id === id ? "等待确认" : "待确认"}
              </small>
            </li>
          ))}
        </ol>
        <section
          className="initialization-operation mac-setup-task px-[18px] py-4 bg-ds-card border border-ds-card-border rounded-lg"
          aria-label="当前设置步骤"
        >
          <h2 className="mt-0 mb-1.5 text-md font-semibold text-strong">
            {!state?.ready ? "连接虚拟 Mac" : pending ? `确认${pending.label}` : "完成系统设置"}
          </h2>
          <p className="my-1 text-sm flex items-center gap-1.5" role="status">
            {busy && <LoaderCircle size={14} className="spin" aria-hidden="true" />} {progress}
          </p>
          {pending && state?.ready && (
            <>
              <p className="my-1 text-sm">{selectedHint}</p>
              {pending.id === "projects" && permissions.projects_error && (
                <p className="my-1 text-sm text-danger">{permissions.projects_error}</p>
              )}
              {pending.id === "sharing" && (
                <ScreenSharingChecks
                  checks={permissions.sharing_checks}
                  summary={permissions.sharing_summary}
                />
              )}
            </>
          )}
          <div className="initialization-recovery flex gap-2 flex-wrap items-center mt-2.5">
            {state && !running && (!state.ready || state.job?.error) && (
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={busy}
                onClick={() => void act("start")}
              >
                继续启动并连接
              </button>
            )}
            {pending && state?.ready && controls}
            {completionFailed && (
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={busy || !canFinish}
                onClick={() => void act("finish")}
              >
                重试完成设置
              </button>
            )}
            <button
              type="button"
              className={BTN_BASE}
              disabled={busy || running}
              onClick={() => void check()}
            >
              重新检查状态
            </button>
            {state?.vm_running && (
              <MacOSLogin
                initialSetup
                autoOpen={Boolean(permissions.managed_credential)}
                managedCredential={Boolean(permissions.managed_credential)}
                disabled={!canOperate}
                label="打开客机系统设置"
                setupActions={controls}
                setupHint={`${selectedHint} 管理员用户名填 wssetup；选中密码框后可点击「填写授权密码」。`}
                setupStatus={failure || progress}
                setupError={Boolean(failure)}
              />
            )}
          </div>
          {running && (
            <button
              type="button"
              className={`${BTN_BASE} mt-2`}
              disabled={busy}
              onClick={() => void act("stop")}
            >
              停止当前操作，保留进度
            </button>
          )}
        </section>
        {failure && (
          <section
            className="initialization-notice px-4 py-3.5 my-2.5 border border-ds-card-border rounded-lg bg-paper [overflow-wrap:anywhere] text-base"
            role="alert"
          >
            <h2 className="text-md font-semibold mt-0 mb-1.5 text-strong">这一步尚未完成</h2>
            <p className="my-1">{failure}</p>
          </section>
        )}
        <details className="mac-setup-help mt-3 border-t border-line pt-2.5 text-sm">
          <summary className="cursor-pointer font-medium text-strong">
            管理员密码与找不到设置页时的帮助
          </summary>
          <p className="my-2 text-muted">
            管理员用户名填 <strong>wssetup</strong>，选中密码框后点击「填写授权密码」。
          </p>
          <div className="initialization-recovery flex gap-2 flex-wrap items-center mt-2.5">
            {steps.map(({ id, label }) => (
              <button
                type="button"
                className={BTN_BASE}
                key={id}
                disabled={!canOperate}
                onClick={() => void act(id)}
              >
                重新打开{label}
              </button>
            ))}
          </div>
        </details>
        {diagnostics && <DiagnosticSettings />}
        {details && (
          <Modal title="系统设置操作详情" onClose={() => setDetails(false)}>
            <div className="modal-body grid gap-2 text-sm text-ink">
              <p className="m-0">{progress}</p>
              {failure && (
                <p className="m-0 text-danger" role="alert">
                  {failure}
                </p>
              )}
              <pre className="job-log whitespace-pre-wrap [overflow-wrap:anywhere] text-xs font-mono m-0 p-2.5 rounded-sm bg-surface border border-line max-h-[45vh] overflow-auto">
                {state?.job?.log || "暂无日志"}
              </pre>
            </div>
          </Modal>
        )}
      </section>
    </main>
  );
}
