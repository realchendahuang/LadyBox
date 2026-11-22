import { useQuery } from "@tanstack/react-query";
import { Check, ChevronLeft, LoaderCircle, ShieldCheck } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { api, native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import { DiagnosticSettings } from "./diagnostic-settings";
import { type GuestProfileData, GuestProfileOptions } from "./guest-profile";
import { type InitializationChecksStatus, InitializationDetails } from "./initialization-checks";
import { InitializationStorage, type InitializationStorageValue } from "./initialization-storage";
import logo from "./logo.png";
import { Modal } from "./modal";
import { AnimatedView } from "./motion";
import { needsProxySetup, type ProxySetupState } from "./onboarding-state";
import { BTN_BASE, BTN_PRIMARY, BTN_TEXT, useActiveQueryClient } from "./panel-helpers";
import { ProxySettings } from "./proxy-settings";
import { SafetyMessage } from "./safety-message";
import { networkState, type SafetyStatusInput } from "./safety-state";
import { SetupProgress, type SetupProgressJob } from "./setup-progress";
import type { ConfirmDialogOptions } from "./stores";

declare global {
  interface Window {
    cageWorkbenchAction?: (action: string) => Promise<void> | void;
  }
}

type InitStep = "system" | "proxy" | "install";

const STEPS: ReadonlyArray<readonly [InitStep, string]> = [
  ["system", "存储位置"],
  ["proxy", "网络代理"],
  ["install", "安装环境"],
];

interface InitializationGateState {
  required?: boolean;
  tracked?: boolean;
  started?: boolean;
  prepared?: boolean;
}

interface InitializationJob {
  id?: string;
  kind?: string;
  running?: boolean;
  canceled?: boolean;
  error?: string;
  message?: string;
  recovery?: string;
  workspace?: string;
  log?: string;
  setup_progress?: SetupProgressJob["setup_progress"] | null;
  [key: string]: unknown;
}

interface InitializationStatus extends InitializationChecksStatus, SafetyStatusInput {
  vm_running?: boolean;
  environment_update_error?: string;
  job?: InitializationJob;
  safety?: InitializationChecksStatus["safety"] & SafetyStatusInput["safety"];
}

interface PendingDialogState extends ConfirmDialogOptions {
  resolve: (value: boolean) => void;
}

const FRAME_NOTICE_CLASS =
  "initialization-notice px-4 py-3.5 my-2.5 border border-ds-card-border rounded-xl bg-ds-card [overflow-wrap:anywhere] text-base [&_h2]:text-md [&_h2]:font-semibold [&_h2]:mt-0 [&_h2]:mb-1.5 [&_h2]:mx-0 [&_h2]:text-strong [&_p]:my-1 [&_p]:mx-0 [&>button]:mt-2 [&>button]:mr-2 [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:text-xs";

const INIT_BUTTON_EFFECTS =
  "[&_button]:transition-[background-color,transform] [&_button]:duration-120 [&_button:active:not(:disabled)]:translate-y-px [&_button:focus-visible]:outline-2 [&_button:focus-visible]:outline-focus [&_button:focus-visible]:outline-offset-2 motion-reduce:[&_button]:transition-none";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface InitializationFrameProps {
  children?: ReactNode;
  stepLabel?: string;
  extra?: ReactNode;
}

/** Provides the top brand bar and spacious centered canvas for initial onboarding flows. */
export function InitializationFrame({ children, stepLabel, extra }: InitializationFrameProps) {
  return (
    <main
      className={`initialization flex-1 w-full min-w-0 h-full min-h-0 flex flex-col overflow-hidden bg-paper text-ink text-base ${INIT_BUTTON_EFFECTS} [&_.proxy-manager]:m-0 [&_.settings-group]:mt-3.5 [&_.settings-group]:px-[18px] [&_.settings-group]:py-4 [&_.settings-group]:border [&_.settings-group]:border-ds-card-border [&_.settings-group]:rounded-xl [&_.settings-group]:bg-ds-card [&_.job-log]:whitespace-pre-wrap [&_.job-log]:[overflow-wrap:anywhere] [&_.job-log]:text-xs`}
    >
      <header className="initialization-brand flex items-center gap-2 h-12 px-5 max-[600px]:px-3 shrink-0 bg-transparent">
        <img src={logo} alt="" className="w-5 h-5 object-contain flex-none" />
        <strong className="text-base font-semibold tracking-[-0.015em] text-strong">LadyBox</strong>
        {stepLabel && (
          <span className="pl-2 border-l border-line text-muted text-sm">{stepLabel}</span>
        )}
        {extra && (
          <div className="initialization-brand-extra ml-auto flex items-center gap-3">{extra}</div>
        )}
      </header>
      <div className="flex-1 min-h-0 overflow-y-auto px-6 py-8 max-[600px]:px-4 flex flex-col items-center">
        {children}
      </div>
    </main>
  );
}

export interface InitializationGateProps {
  children: ReactNode;
}

/** Routes local desktop sessions through initial guest setup before mounting the workbench. */
export function InitializationGate({ children }: InitializationGateProps) {
  const activeQueryClient = useActiveQueryClient();

  const initQuery = useQuery<InitializationGateState>(
    {
      queryKey: queryKeys.environment.initialization(),
      retry: false,
      queryFn: async () => {
        const next = await api<InitializationGateState>("/environment/initialization");
        if (next.required && !next.tracked && !next.started) {
          await api("/environment/initialization", { action: "begin" });
        }
        return next;
      },
    },
    activeQueryClient,
  );

  const errorMessage = initQuery.error ? getErrorMessage(initQuery.error) : "";

  useEffect(() => {
    if (errorMessage && nativeAvailable()) {
      native("workbenchReady").catch(() => {});
    }
  }, [errorMessage]);

  const state = initQuery.data;

  if (errorMessage) {
    return (
      <InitializationFrame>
        <section className="initialization-content my-auto w-full max-w-[480px] leading-[1.5] animate-[initialization-enter_140ms_ease-out] motion-reduce:animate-none">
          <div className="initialization-title mb-6">
            <h1 className="text-[24px] leading-[1.25] font-semibold tracking-[-0.02em] m-0 text-strong">
              继续准备 Lady Box
            </h1>
          </div>
          <div className={FRAME_NOTICE_CLASS} role="alert">
            <p>
              <SafetyMessage message={errorMessage} />
            </p>
            <button type="button" className={BTN_PRIMARY} onClick={() => void initQuery.refetch()}>
              重新连接
            </button>
          </div>
        </section>
      </InitializationFrame>
    );
  }

  if (!state) {
    return (
      <InitializationFrame>
        <section className="initialization-content my-auto w-full max-w-[480px] leading-[1.5] animate-[initialization-enter_140ms_ease-out] motion-reduce:animate-none">
          <p
            className="initialization-loading flex items-center justify-center gap-2 text-muted text-sm"
            role="status"
          >
            <LoaderCircle size={15} className="spin" />
            正在读取环境状态…
          </p>
        </section>
      </InitializationFrame>
    );
  }

  return state.required ? (
    <Initialization
      initial={state}
      onComplete={() => {
        activeQueryClient.setQueryData<InitializationGateState>(
          queryKeys.environment.initialization(),
          { required: false },
        );
      }}
    />
  ) : (
    children
  );
}

interface InitializationProps {
  initial: InitializationGateState;
  onComplete: () => void;
}

function Initialization({ initial, onComplete }: InitializationProps) {
  const activeQueryClient = useActiveQueryClient();
  const [step, setStep] = useState<InitStep>(initial.started ? "install" : "system");
  const [guestProfile, setGuestProfile] = useState<GuestProfileData | null>(null);
  const [storage, setStorage] = useState<InitializationStorageValue | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [details, setDetails] = useState(false);
  const [help, setHelp] = useState(false);
  const [guestOptionsOpen, setGuestOptionsOpen] = useState(false);
  const [dialog, setDialog] = useState<PendingDialogState | null>(null);
  const [proxyDirty, setProxyDirty] = useState(false);

  const alive = useRef(true);
  const actionPending = useRef(false);
  const restored = useRef(false);

  useEffect(() => {
    alive.current = true;
    if (nativeAvailable()) {
      native("workbenchReady").catch(() => {});
    }
    window.cageWorkbenchAction = async (action: string) => {
      if (action === "quit") await native("quitNow");
    };
    return () => {
      alive.current = false;
      delete window.cageWorkbenchAction;
    };
  }, []);

  const statusQuery = useQuery<InitializationStatus>(
    {
      queryKey: queryKeys.status(),
      queryFn: ({ signal }) =>
        api<InitializationStatus>("/status", undefined, undefined, {}, { signal }),
      refetchInterval: 1200,
    },
    activeQueryClient,
  );

  const status = statusQuery.data ?? null;

  const proxyQuery = useQuery<ProxySetupState>(
    {
      queryKey: queryKeys.proxy(),
      queryFn: ({ signal }) => api<ProxySetupState>("/proxy", undefined, undefined, {}, { signal }),
      refetchInterval: 1200,
    },
    activeQueryClient,
  );

  const proxy = proxyQuery.data ?? null;

  const pollNow = async () => {
    await Promise.allSettled([statusQuery.refetch(), proxyQuery.refetch()]);
  };

  useEffect(() => {
    if (!status) return;
    if (status.job?.running && status.job.kind && ["start", "safety"].includes(status.job.kind)) {
      setStep("install");
    }
  }, [status]);

  useEffect(() => {
    if (restored.current || !status) return;
    restored.current = true;
    if (
      initial.started &&
      !initial.prepared &&
      !status.job?.running &&
      !status.job?.setup_progress &&
      !status.ready
    ) {
      setStep("system");
    }
  }, [initial.prepared, initial.started, status]);

  const job: InitializationJob = status?.job ?? {};
  const busy = submitting || Boolean(job.running);
  const network = networkState(status);
  const ready = Boolean(
    status?.ready && status.vm_running && !busy && !job.error && network.mode === "open",
  );

  const connectionFailure = statusQuery.error ?? proxyQuery.error;
  const connectionError = connectionFailure ? getErrorMessage(connectionFailure) : "";

  const confirm = (options: ConfirmDialogOptions) =>
    new Promise<boolean>((resolve) => setDialog({ ...options, resolve }));

  const settleDialog = (value: boolean) => {
    dialog?.resolve(value);
    setDialog(null);
  };

  async function run(operation: () => Promise<void>) {
    if (actionPending.current) return;
    actionPending.current = true;
    setSubmitting(true);
    setError("");
    try {
      await operation();
    } catch (err) {
      if (alive.current) setError(getErrorMessage(err));
    } finally {
      actionPending.current = false;
      if (alive.current) {
        setSubmitting(false);
        void pollNow();
      }
    }
  }

  function startOptions(): Record<string, unknown> {
    return guestProfile ? { guest_profile: guestProfile } : {};
  }

  async function install() {
    if (needsProxySetup(null, status, proxy)) {
      setError("请先选择并应用代理节点。");
      setStep("proxy");
      return;
    }
    await run(async () => {
      await api("/environment/initialization", { action: "install" });
      const accepted = await api<InitializationJob>("/start", startOptions());
      if (!alive.current) return;
      setStep("install");
      activeQueryClient.setQueryData<InitializationStatus>(queryKeys.status(), (current) => ({
        ...current,
        job: {
          ...accepted,
          running: true,
          kind: accepted.kind || "start",
          message: accepted.message || "正在准备客机环境…",
        },
      }));
    });
  }

  async function stop() {
    if (
      !(await confirm({
        title: "停止当前安装？",
        body: "安装进度、已下载文件和虚拟磁盘会保留。你可以在此界面继续安装。",
        confirm: "停止安装",
      }))
    ) {
      return;
    }
    await run(async () => {
      const accepted = await api<InitializationJob>("/stop", {});
      activeQueryClient.setQueryData<InitializationStatus>(queryKeys.status(), (current) => ({
        ...current,
        job: { ...accepted, running: true },
      }));
    });
  }

  async function enter() {
    await run(async () => {
      await api("/environment/initialization", { action: "complete" });
      if (alive.current) onComplete();
    });
  }

  async function checkNetwork() {
    await run(async () => {
      const accepted = await api<InitializationJob>("/safety/check", {});
      activeQueryClient.setQueryData<InitializationStatus>(queryKeys.status(), (current) => ({
        ...current,
        job: {
          ...accepted,
          running: true,
          kind: "safety",
          message: "正在检查代理出口和环境隔离…",
        },
      }));
    });
  }

  async function back() {
    if (
      step === "proxy" &&
      proxyDirty &&
      !(await confirm({
        title: "放弃尚未应用的代理修改？",
        body: "已经保存并应用的代理会保留，当前未应用的表单修改会丢弃。",
        confirm: "放弃修改",
      }))
    ) {
      return;
    }
    setProxyDirty(false);
    setStep(step === "install" ? "proxy" : "system");
  }

  async function nextFromSystem() {
    if (!storage) return;
    await run(async () => {
      const directory = storage.directory.trim();
      const previousDirectory = storage.location.directory ?? "";
      if (directory !== previousDirectory) {
        const accepted = await api<{ id?: string }>("/environment/storage", {
          directory,
          previous: previousDirectory,
          migrate: false,
        });
        let nextJob: InitializationJob | undefined;
        do {
          await new Promise((resolve) => setTimeout(resolve, 300));
          if (!alive.current) return;
          const next = await api<InitializationStatus>("/status");
          activeQueryClient.setQueryData(queryKeys.status(), next);
          nextJob = next.job;
          if (nextJob?.id !== accepted.id) {
            throw new Error("存储操作状态已变化，请核对目录后重试。");
          }
        } while (nextJob?.running);
        if (nextJob?.error) throw new Error(nextJob.error);
        const location = await api<InitializationStorageValue["location"]>("/environment/storage");
        if (location.directory !== directory) {
          throw new Error("存储目录尚未保存，请重新选择后重试。");
        }
        setStorage({ location, directory: location.directory });
      }
      setStep("proxy");
    });
  }

  const failed = Boolean(job.error || error);
  const networkPending = Boolean(status?.ready && status.vm_running && network.mode !== "open");
  const progress: SetupProgressJob | null =
    !status?.ready && job.setup_progress
      ? {
          kind: job.kind,
          running: job.running,
          error: job.error,
          setup_progress: job.setup_progress,
        }
      : null;

  const title =
    step === "system"
      ? "选择存储位置"
      : step === "proxy"
        ? "选择网络代理"
        : ready
          ? "已准备就绪"
          : !busy && networkPending
            ? "等待联网检查"
            : failed
              ? "安装未完成"
              : busy
                ? "正在安装环境"
                : "安装与检查";

  const index = STEPS.findIndex(([key]) => key === step);
  const stepTracker = useRef({ index, direction: 1 });
  if (stepTracker.current.index !== index) {
    stepTracker.current = {
      index,
      direction: index > stepTracker.current.index ? 1 : -1,
    };
  }

  const showGenericOperation = !progress && (busy || !networkPending);

  return (
    <InitializationFrame
      extra={
        <div className="initialization-top-links ml-auto flex items-center gap-3">
          <button
            type="button"
            className={`${BTN_TEXT} text-xs text-muted hover:text-ink min-h-[26px]`}
            aria-expanded={help}
            onClick={() => setHelp(!help)}
          >
            日志与诊断
          </button>
        </div>
      }
    >
      <section className="initialization-content my-auto w-full max-w-[500px] leading-[1.5] animate-[initialization-enter_140ms_ease-out] motion-reduce:animate-none">
        <nav aria-label="初始化步骤" className="mb-8">
          <ol className="initialization-steps flex items-center gap-3 max-[600px]:gap-2 max-[600px]:flex-wrap m-0 p-0 list-none text-xs">
            {STEPS.map(([key, label], position) => {
              const current = step === key;
              const done = position < index;
              return (
                <Fragment key={key}>
                  {position > 0 && <li aria-hidden="true" className="w-4 h-px bg-line shrink-0" />}
                  <li
                    aria-current={current ? "step" : undefined}
                    className={`flex items-center gap-1.5 whitespace-nowrap ${
                      current ? "text-strong font-medium" : done ? "text-ink" : "text-muted"
                    }`}
                  >
                    <span
                      className={`grid place-items-center w-[18px] h-[18px] rounded-full border text-2xs tabular-nums flex-none ${
                        current
                          ? "bg-button text-button-ink border-button font-semibold"
                          : done
                            ? "border-line text-strong"
                            : "border-line text-muted"
                      }`}
                    >
                      {done ? <Check size={11} /> : position + 1}
                    </span>
                    <span>{label}</span>
                  </li>
                </Fragment>
              );
            })}
          </ol>
        </nav>

        <div className="initialization-title mb-6">
          <h1 className="text-[24px] leading-[1.25] font-semibold tracking-[-0.02em] m-0 text-strong">
            {title}
          </h1>
        </div>

        {connectionError && (
          <div className={FRAME_NOTICE_CLASS} role="alert">
            <p>
              <SafetyMessage message={connectionError} />
            </p>
            <button type="button" className={BTN_BASE} onClick={() => void pollNow()}>
              重新连接
            </button>
          </div>
        )}

        {!status ? (
          <p
            className="initialization-loading flex items-center gap-2 text-muted text-sm py-4"
            role="status"
          >
            <LoaderCircle size={15} className="spin" />
            正在读取状态…
          </p>
        ) : (
          <>
            <AnimatedView
              viewKey={step}
              direction={stepTracker.current.direction}
              variant="slide"
              className="initialization-stage min-w-0 motion-reduce:animate-none"
            >
              {step === "system" && (
                <div className="initialization-card p-5 border border-ds-card-border rounded-xl bg-ds-card shadow-xs">
                  <InitializationStorage value={storage} onChange={setStorage} disabled={busy} />
                </div>
              )}

              {step === "proxy" && (
                <ProxySettings
                  initializing
                  hideHeading
                  status={status}
                  onConfirm={confirm}
                  onDirty={setProxyDirty}
                  onApplied={async () => {
                    await activeQueryClient.invalidateQueries({
                      queryKey: queryKeys.proxy(),
                    });
                    await pollNow();
                  }}
                />
              )}

              {step === "install" &&
                (ready ? (
                  <div className="initialization-ready px-6 py-8 border border-ds-card-border rounded-xl bg-ds-card text-center [&>svg]:mx-auto [&>svg]:text-success">
                    <ShieldCheck size={28} />
                    <h2 className="mt-2.5 mb-0 text-md font-semibold text-strong">环境已就绪</h2>
                  </div>
                ) : (
                  <>
                    {progress && (
                      <SetupProgress
                        job={progress}
                        onDetails={() => setDetails(true)}
                        onStop={stop}
                        onRetry={install}
                        disconnected={Boolean(connectionError) || submitting}
                      />
                    )}

                    {showGenericOperation && (
                      <div
                        className="initialization-operation p-5 bg-ds-card border border-ds-card-border rounded-xl"
                        role="status"
                      >
                        <div className="initialization-operation-row flex items-center gap-2">
                          {busy && <LoaderCircle size={16} className="spin" />}
                          <p className="m-0 text-base">
                            {job.message ||
                              (status.vm_running ? "等待网络与连接检查" : "继续未完成的安装")}
                          </p>
                        </div>
                        <div className="initialization-recovery flex gap-2 flex-wrap items-center mt-3">
                          {!busy && !job.error && (
                            <button
                              type="button"
                              className={BTN_PRIMARY}
                              disabled={Boolean(connectionError)}
                              onClick={install}
                            >
                              {status.ready ? "重新启动并检查" : "继续安装"}
                            </button>
                          )}
                          {busy && (
                            <button
                              type="button"
                              className={BTN_BASE}
                              onClick={stop}
                              disabled={submitting}
                            >
                              停止安装
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {job.error && !progress && !networkPending && (
                      <div className={FRAME_NOTICE_CLASS} role="alert">
                        <p>
                          <SafetyMessage message={job.error} />
                        </p>
                        <button
                          type="button"
                          className={BTN_PRIMARY}
                          disabled={busy || Boolean(connectionError)}
                          onClick={install}
                        >
                          继续安装
                        </button>
                      </div>
                    )}

                    {status.ready && network.mode !== "open" && !busy && (
                      <section className={FRAME_NOTICE_CLASS} aria-label="完成安装检查">
                        <h2>完成联网与隔离检查</h2>
                        {(status.safety?.error || job.error || status.network_error) && (
                          <p role="alert">
                            <SafetyMessage
                              message={status.safety?.error || job.error || status.network_error}
                            />
                          </p>
                        )}
                        <div className="initialization-recovery flex gap-2 flex-wrap items-center mt-2.5">
                          <button
                            type="button"
                            className={BTN_PRIMARY}
                            disabled={Boolean(connectionError)}
                            onClick={checkNetwork}
                          >
                            运行网络与隔离检查
                          </button>
                        </div>
                      </section>
                    )}

                    <div className="initialization-sub-actions flex gap-4 flex-wrap mt-3 text-muted text-xs">
                      <button
                        type="button"
                        className={BTN_TEXT}
                        onClick={() => setStep("proxy")}
                        disabled={busy}
                      >
                        检查代理
                      </button>
                      {!progress && (
                        <button type="button" className={BTN_TEXT} onClick={() => setDetails(true)}>
                          查看详情
                        </button>
                      )}
                    </div>
                  </>
                ))}
            </AnimatedView>

            {error && (
              <p className={FRAME_NOTICE_CLASS} role="alert">
                <SafetyMessage message={error} />
              </p>
            )}

            <footer className="initialization-actions flex justify-between gap-3 items-center pt-6 mt-2 [&_button]:min-h-control-lg [&_button]:px-4">
              {step === "system" ? (
                <button
                  type="button"
                  className={`${BTN_TEXT} text-xs text-muted hover:text-ink !px-1`}
                  disabled={busy}
                  onClick={() => setGuestOptionsOpen(true)}
                >
                  高级选项
                </button>
              ) : (
                <button
                  type="button"
                  className={`${BTN_TEXT} !px-1`}
                  disabled={busy}
                  onClick={back}
                >
                  <ChevronLeft size={14} />
                  上一步
                </button>
              )}
              {step === "system" && (
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  disabled={busy || !storage?.directory.trim() || Boolean(connectionError)}
                  onClick={nextFromSystem}
                >
                  {submitting && <LoaderCircle size={14} className="spin" />}
                  下一步
                </button>
              )}
              {step === "proxy" && (
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  disabled={
                    busy ||
                    proxyDirty ||
                    needsProxySetup(null, status, proxy) ||
                    Boolean(connectionError)
                  }
                  onClick={install}
                >
                  {submitting ? <LoaderCircle size={14} className="spin" /> : null}
                  开始安装
                </button>
              )}
              {step === "install" && ready && (
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  disabled={submitting || Boolean(connectionError)}
                  onClick={enter}
                >
                  进入工作台
                </button>
              )}
            </footer>
          </>
        )}
      </section>

      {guestOptionsOpen && (
        <Modal
          title="初始设备配置"
          onClose={() => setGuestOptionsOpen(false)}
          footer={
            <button
              type="button"
              className={BTN_PRIMARY}
              onClick={() => setGuestOptionsOpen(false)}
            >
              完成
            </button>
          }
        >
          <GuestProfileOptions value={guestProfile} onChange={setGuestProfile} disabled={busy} />
        </Modal>
      )}

      {help && (
        <Modal title="日志与诊断" onClose={() => setHelp(false)}>
          <div className="modal-body">
            <DiagnosticSettings />
          </div>
        </Modal>
      )}

      {details && (
        <Modal title="初始化操作详情" onClose={() => setDetails(false)}>
          <InitializationDetails status={status} />
        </Modal>
      )}

      {dialog && (
        <Modal
          compact
          title={dialog.title}
          onClose={() => settleDialog(false)}
          footer={
            <>
              <button type="button" className={BTN_BASE} onClick={() => settleDialog(false)}>
                取消
              </button>
              <button type="button" className={BTN_PRIMARY} onClick={() => settleDialog(true)}>
                {dialog.confirm}
              </button>
            </>
          }
        >
          <div className="modal-body">
            <p>{dialog.body}</p>
          </div>
        </Modal>
      )}
    </InitializationFrame>
  );
}
