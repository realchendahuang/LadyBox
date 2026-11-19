import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, LoaderCircle, ShieldCheck } from "lucide-react";
import { api, native, nativeAvailable } from "./api";
import { isRemoteClient } from "./client-context.mjs";
import { GuestSystemPicker, HostCloneSummary, validGuestChoice } from "./guest-system-picker";
import { InitializationStorage } from "./initialization-storage";
import { GuestProfileOptions, guestOptionsForSystem } from "./guest-profile";
import { ProxySettings } from "./proxy-settings";
import { SetupProgress } from "./setup-progress";
import { DiagnosticSettings } from "./diagnostics.jsx";
import { MacOSFirstSetup } from "./macos-first-setup";
import { InitializationProjectApproval } from "./macos-project-approval";
import { InitializationChecks, InitializationDetails } from "./initialization-checks";
import { MacOSLogin } from "./macos-login";
import { Modal } from "./modal";
import { SafetyMessage } from "./safety-message";
import { bindDetectedMacOSExit } from "./safety";
import { needsProxySetup } from "./onboarding-state.mjs";
import { networkState } from "./safety-state.mjs";
import { useSSHNavigation } from "./remote-hosts";
import logo from "./logo.png";
import { AnimatedDisclosure, AnimatedPill, AnimatedView, LayoutGroup } from "./motion";
import "./initialization.css";

const steps = [["system", "系统与存储"], ["proxy", "网络代理"], ["install", "安装与检查"]];

export function InitializationFrame({ children, stepLabel = "首次设置", extra }) {
  return (
    <main className="initialization">
      <header className="initialization-brand">
        <img src={logo} alt="" />
        <strong>LadyBox</strong>
        <span>{stepLabel}</span>
        {extra && <div className="initialization-brand-extra">{extra}</div>}
      </header>
      {children}
    </main>
  );
}

export function InitializationGate({ children }) {
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const remote = isRemoteClient();
  useEffect(() => {
    if (remote) return;
    let live = true;
    setError("");
    (async () => {
      const next = await api("/environment/initialization");
      if (next.required && !next.tracked && !next.started && !next.initial_mac_setup) await api("/environment/initialization", { action: "begin" });
      if (live) setState(next);
    })().catch(error => { if (live) setError(error.message); });
    return () => { live = false; };
  }, [remote, attempt]);
  useEffect(() => {
    if (error && nativeAvailable()) native("workbenchReady").catch(() => {});
  }, [error]);
  if (remote) return children;
  if (state?.initial_mac_setup) return <MacOSFirstSetup onComplete={() => retry(value => value + 1)} />;
  if (error) return (
    <InitializationFrame>
      <section className="initialization-content">
        <div className="initialization-title"><h1>继续准备 Lady Box</h1></div>
        <div className="initialization-notice" role="alert">
          <p><SafetyMessage message={error} /></p>
          <button className="primary" onClick={() => retry(value => value + 1)}>重新连接</button>
        </div>
        <DiagnosticSettings />
      </section>
    </InitializationFrame>
  );
  if (!state) return (
    <InitializationFrame>
      <section className="initialization-content">
        <div className="initialization-title"><h1>正在读取环境状态</h1></div>
        <p className="initialization-loading" role="status"><LoaderCircle size={15} className="spin" />正在检查已有配置和安装进度…</p>
      </section>
    </InitializationFrame>
  );
  return state.required ? <Initialization initial={state} onComplete={() => setState({ required: false })} /> : children;
}

function Initialization({ initial, onComplete }) {
  const navigation = useSSHNavigation();
  const [step, setStep] = useState(initial.started || initial.guest_system ? "install" : "system");
  const [status, setStatus] = useState(null);
  const [proxy, setProxy] = useState(null);
  const [choice, setChoice] = useState(undefined);
  const [guestProfile, setGuestProfile] = useState(null);
  const [storage, setStorage] = useState(null);
  const [pending, setPending] = useState(null);
  const [macRecovery, setMacRecovery] = useState(null);
  const [recoveryError, setRecoveryError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [details, setDetails] = useState(false);
  const [help, setHelp] = useState(false);
  const [dialog, setDialog] = useState(null);
  const [approvalWorkspace, setApprovalWorkspace] = useState("");
  const [proxyDirty, setProxyDirty] = useState(false);
  const alive = useRef(true);
  const pollNow = useRef(null);
  const activation = useRef(false);
  const actionPending = useRef(false);
  const restored = useRef(false);
  const job = status?.job || {};
  const busy = submitting || Boolean(job.running);
  const network = networkState(status);
  const exitCandidate = status?.guest_system === "macos" && status.safety?.macos_exit_candidate?.ip;
  const needsExitRestart = status?.guest_system === "macos" && status.safety?.error === "已保存固定出口。请重启 macOS 客机，登录后重新检测。";
  const ready = Boolean(status?.ready && status.vm_running && !busy && !job.error && !needsExitRestart && network.mode === "open");
  const confirm = options => new Promise(resolve => setDialog({ ...options, resolve }));
  const settleDialog = value => { dialog?.resolve(value); setDialog(null); };

  useEffect(() => {
    alive.current = true;
    let timer, polling = false;
    async function poll() {
      if (polling || !alive.current) return;
      clearTimeout(timer);
      polling = true;
      try {
        const next = await api("/status");
        if (!alive.current) return;
        setStatus(next);
        setConnectionError("");
        const nativeGuest = /^(macos|windows)/.test(next.guest_system || initial.guest_system || "");
        const results = await Promise.allSettled([
          api("/proxy"),
          nativeGuest ? Promise.resolve(null) : api("/environment/guest-systems"),
        ]);
        if (!alive.current) return;
        if (results[0].status === "fulfilled") setProxy(results[0].value);
        else setConnectionError(results[0].reason.message);
        if (results[1].status === "fulfilled") {
          const install = results[1].value;
          if (install?.pending?.system === "macos" && !install?.activate) {
            try { setMacRecovery(await api("/macos/install-recovery")); setRecoveryError(""); }
            catch (error) { if (alive.current) { setMacRecovery(null); setRecoveryError(error.message); } }
          } else { setMacRecovery(null); setRecoveryError(""); }
          setPending(install?.pending || null);
          if (!restored.current) {
            restored.current = true;
            if (initial.started && !initial.prepared && !nativeGuest && !install?.pending && !next.job?.running && !next.job?.setup_progress && !next.ready) setStep("system");
          }
          if (install?.activate && !activation.current) {
            activation.current = true;
            setStep("install");
            try {
              await api("/environment/guest-systems/activate", {});
              await native("reconnect");
            } catch (error) {
              activation.current = false;
              if (alive.current) setError(error.message);
            }
          }
        } else setConnectionError(results[1].reason.message);
        if (next.job?.running && ["start", "guest-install", "safety"].includes(next.job.kind)) setStep("install");
      } catch (error) { if (alive.current) setConnectionError(error.message); }
      finally {
        polling = false;
        if (alive.current) timer = setTimeout(poll, 1200);
      }
    }
    pollNow.current = poll;
    poll();
    if (nativeAvailable()) native("workbenchReady").catch(() => {});
    window.cageWorkbenchAction = async action => { if (action === "quit") await native("quitNow"); };
    return () => { alive.current = false; clearTimeout(timer); pollNow.current = null; delete window.cageWorkbenchAction; };
  }, []);

  async function run(operation) {
    if (actionPending.current) return;
    actionPending.current = true;
    setSubmitting(true); setError("");
    try { await operation(); }
    catch (error) { if (alive.current) setError(error.message); }
    finally { actionPending.current = false; if (alive.current) { setSubmitting(false); pollNow.current?.(); } }
  }
  const nativeGuest = /^(macos|windows)/.test(status?.guest_system || initial.guest_system || "");
  function startOptions() {
    if (nativeGuest) return {};
    if (pending) return { guest_system: pending.system };
    const preferences = guestProfile ? { guest_profile: guestOptionsForSystem(guestProfile, choice?.guest_system) } : {};
    if (!choice) return job.setup_progress?.system ? { guest_system: job.setup_progress.system } : preferences;
    return { guest_system: choice.guest_system, media: choice.media, sha256: choice.sha256, clone_key: choice.clone_key, editor_terms: choice.editor_terms, ...preferences };
  }
  async function install() {
    if (needsProxySetup(null, status, proxy)) { setError("请先选择并应用代理节点。"); setStep("proxy"); return; }
    await run(async () => {
      await api("/environment/initialization", { action: "install" });
      const accepted = await api("/start", startOptions());
      if (!alive.current) return;
      setStep("install");
      setStatus(current => ({ ...current, job: { ...accepted, running: true, kind: accepted.kind || "start", message: accepted.message || "正在准备客机环境…" } }));
    });
  }
  async function stop() {
    if (!await confirm({ title: "停止当前安装？", body: "安装进度、已下载文件和虚拟磁盘会保留。你可以在此界面继续安装。", confirm: "停止安装" })) return;
    await run(async () => { const accepted = await api("/stop", {}); setStatus(current => ({ ...current, job: { ...accepted, running: true } })); });
  }
  async function enter() {
    await run(async () => { await api("/environment/initialization", { action: "complete" }); if (alive.current) onComplete(); });
  }
  async function waitForJob(accepted, kind) {
    if (!accepted.id) throw new Error("操作未返回任务编号，请核对状态后重试。");
    while (alive.current) {
      const next = await api("/status");
      if (!alive.current) break;
      setStatus(next);
      const current = next.job;
      if (current?.id !== accepted.id || current.kind !== kind) throw new Error("操作状态已变化，请核对状态后重试。");
      if (current.error || current.canceled) throw new Error(current.error || "操作已取消，请核对状态后重试。");
      if (!current.running) return next;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    throw new Error("初始化页面已关闭，操作未继续。");
  }
  async function bindExit() {
    await run(async () => {
      const accepted = await bindDetectedMacOSExit(exitCandidate, confirm);
      if (!accepted) return;
      await waitForJob(accepted, "settings");
    });
  }
  async function restart() {
    await run(async () => {
      const running = status.vm_running;
      if (!await confirm({ title: running ? "重启虚拟 Mac 并检查？" : "启动客机并重新检测？", body: "请先保存文件。当前终端会话会结束，浏览器登录和项目文件会保留。重新检测通过前，外网保持关闭。", confirm: running ? "重启并检查" : "启动并检测" })) return;
      const current = await api("/status");
      if (!alive.current) return;
      if (current.job?.running) throw new Error("其他操作仍在进行，请等待完成后重试。");
      if (current.vm_running) {
        const stopped = await waitForJob(await api("/stop", {}), "stop");
        if (stopped.vm_running) throw new Error("客机尚未停止，请核对状态后重试。");
      }
      if (!alive.current) return;
      const accepted = await api("/start", {});
      if (!accepted.id) throw new Error("启动请求未返回任务编号，请核对状态后重试。");
      setStatus(current => ({ ...current, job: { ...accepted, running: true, kind: "start", message: accepted.message || "正在启动并检查客机…" } }));
    });
  }
  async function checkNetwork() {
    await run(async () => {
      const accepted = await api("/safety/check", {});
      setStatus(current => ({ ...current, job: { ...accepted, running: true, kind: "safety", message: "正在检查代理出口和环境隔离…" } }));
    });
  }
  async function back() {
    if (step === "proxy" && proxyDirty && !await confirm({ title: "放弃尚未应用的代理修改？", body: "已经保存并应用的代理会保留，当前未应用的表单修改会丢弃。", confirm: "放弃修改" })) return;
    setProxyDirty(false);
    setStep(step === "install" ? "proxy" : pending || nativeGuest ? "install" : "system");
  }
  async function nextFromSystem() {
    await run(async () => {
      const directory = storage.directory.trim();
      if (directory !== storage.location.directory) {
        const accepted = await api("/environment/storage", { directory, previous: storage.location.directory, migrate: false });
        let job;
        do {
          await new Promise(resolve => setTimeout(resolve, 300));
          if (!alive.current) return;
          const next = await api("/status");
          setStatus(next); job = next.job;
          if (job.id !== accepted.id) throw new Error("存储操作状态已变化，请核对目录后重试。");
        } while (job.running);
        if (job.error) throw new Error(job.error);
        const location = await api("/environment/storage");
        if (location.directory !== directory) throw new Error("存储目录尚未保存，请重新选择后重试。");
        setStorage({ location, directory: location.directory });
      }
      setStep("proxy");
    });
  }
  const failed = Boolean(job.error || error);
  const networkPending = Boolean(status?.ready && status.vm_running && network.mode !== "open");
  const progress = !status?.ready && job.setup_progress ? { ...job, setup_progress: job.setup_progress } : null;
  const title = step === "system" ? "为 Lady Box 准备独立环境" : step === "proxy" ? "连接你的网络代理" : ready ? "Lady Box 已准备就绪" : !busy && networkPending ? "环境已启动，等待联网检查" : failed ? "继续完成环境安装" : busy ? "正在准备你的环境" : "安装并检查客机环境";
  const index = steps.findIndex(([key]) => key === step);
  const stepTracker = useRef({ index, direction: 1 });
  if (stepTracker.current.index !== index) {
    stepTracker.current = {
      index,
      direction: index > stepTracker.current.index ? 1 : -1,
    };
  }
  const hasMacRecoveryPanel = pending?.system === "macos" && (macRecovery || recoveryError);
  const showGenericOperation = !progress && !hasMacRecoveryPanel && (busy || (!networkPending && !(status?.guest_system === "macos" && status.vm_running && !status.ready)));

  return (
    <InitializationFrame
      extra={
        <div className="initialization-top-links">
          {navigation && !busy && <button type="button" className="text-button" onClick={() => navigation.open()}>只连接 SSH 主机</button>}
          <button type="button" className="text-button" aria-expanded={help} onClick={() => setHelp(!help)}>日志与诊断</button>
        </div>
      }
    >
      <section className="initialization-content">
        <LayoutGroup id="initialization-steps">
          <ol className="initialization-steps" aria-label="初始化步骤">
            {steps.map(([key, label], position) => (
              <li key={key} aria-current={step === key ? "step" : undefined}>
                {step === key && (
                  <AnimatedPill layoutId="init-step-pill" className="motion-pill init-step-pill" />
                )}
                <span>{position < index ? <Check size={12} /> : position + 1}</span>
                {label}
              </li>
            ))}
          </ol>
        </LayoutGroup>
        <div className="initialization-title">
          <h1>{title}</h1>
        </div>
        {connectionError && (
          <div className="initialization-notice" role="alert">
            <p><SafetyMessage message={connectionError} /></p>
            <button onClick={() => pollNow.current?.()}>重新连接</button>
          </div>
        )}
        {!status ? (
          <p className="initialization-loading" role="status"><LoaderCircle size={15} className="spin" />正在读取安装状态…</p>
        ) : (
          <>
            <AnimatedView
              viewKey={step}
              direction={stepTracker.current.direction}
              variant="slide"
              className="initialization-stage"
            >
              {step === "system" && (
                <div className="initialization-card">
                  <GuestSystemPicker system={choice} onChange={setChoice} preserveOnUnmount deferMatch />
                  <InitializationStorage value={storage} onChange={setStorage} disabled={busy} />
                  <GuestProfileOptions value={guestProfile} onChange={setGuestProfile} disabled={busy} system={choice?.guest_system} />
                </div>
              )}
              {step === "proxy" && (
                <>
                  {choice?.clone && !needsProxySetup(null, status, proxy) && <HostCloneSummary pending={choice.pending} onChange={setChoice} />}
                  <ProxySettings
                    initializing
                    status={status}
                    onConfirm={confirm}
                    onDirty={setProxyDirty}
                    onApplied={async () => {
                      setProxy(await api("/proxy"));
                      pollNow.current?.();
                    }}
                  />
                </>
              )}
              {step === "install" && (
                ready ? (
                  <div className="initialization-ready">
                    <ShieldCheck size={28} />
                    <h2>环境已就绪</h2>
                  </div>
                ) : (
                  <>
                    {exitCandidate && (
                      <section className="initialization-notice" aria-label="确认固定出口">
                        <button disabled={busy || Boolean(connectionError)} onClick={bindExit}>绑定检测到的固定出口 {exitCandidate}</button>
                      </section>
                    )}
                    {needsExitRestart && (
                      <section className="initialization-notice" aria-label="固定出口已保存">
                        <p>需重启客机以验证固定出口</p>
                        <button className="primary" disabled={busy || Boolean(connectionError)} onClick={restart}>
                          {status.vm_running ? "重启客机并重新检测" : "启动客机并重新检测"}
                        </button>
                      </section>
                    )}
                    {progress && (
                      <SetupProgress
                        job={progress}
                        onDetails={() => setDetails(true)}
                        onStop={stop}
                        onRetry={needsExitRestart ? restart : install}
                        disconnected={Boolean(connectionError) || submitting}
                      />
                    )}
                    {showGenericOperation && (
                      <div className="initialization-operation" role="status">
                        <div className="initialization-operation-row">
                          {busy && <LoaderCircle size={16} className="spin" />}
                          <p>{job.message || (status.vm_running ? "等待网络与连接检查" : "继续未完成的安装")}</p>
                        </div>
                        <div className="initialization-recovery">
                          {!busy && !job.error && !needsExitRestart && (
                            <button className="primary" disabled={Boolean(connectionError)} onClick={install}>
                              {status.ready ? "重新启动并检查" : "继续安装"}
                            </button>
                          )}
                          {busy && <button onClick={stop} disabled={submitting}>停止安装</button>}
                        </div>
                      </div>
                    )}
                    {pending?.system === "macos" && macRecovery?.available && (
                      <section className="initialization-notice" aria-label="恢复 macOS 组件安装">
                        <h2>继续安装 macFUSE</h2>
                        <p>需完成客机管理员授权（用户名 <code>wssetup</code>，密码可在恢复画面中点击「填写授权密码」或「查看授权密码」获取）</p>
                        <div className="initialization-recovery">
                          {!macRecovery.running && (
                            <button className="primary" disabled={busy} onClick={() => run(() => api("/macos/install-recovery", { action: "start" }))}>启动恢复客机</button>
                          )}
                          {macRecovery.running && (
                            <MacOSLogin
                              initialSetup
                              installRecovery
                              managedCredential={Boolean(macRecovery.managed_credential)}
                              label="打开恢复画面"
                              setupHint="先登录客机普通账户（可在上方点击「查看授权密码」），再点击「打开 Apple Installer」。管理员用户名填 wssetup，选中密码框后可点击「填写授权密码」；系统提示时选择允许。"
                              setupStatus="安装完成后返回 Lady Box 继续置备。"
                              setupActions={<button disabled={busy} onClick={() => run(() => api("/macos/install-recovery", { action: "resume" }))}>打开 Apple Installer</button>}
                              onSettings={() => setHelp(true)}
                            />
                          )}
                        </div>
                      </section>
                    )}
                    {pending?.system === "macos" && macRecovery && !macRecovery.available && macRecovery.can_prepare && (
                      <section className="initialization-notice" aria-label="macOS 安装恢复">
                        <p>检测到未完成的 macOS 安装</p>
                        <button className="primary" disabled={busy} onClick={() => run(async () => { await api("/macos/install-recovery", { action: "prepare" }); pollNow.current?.(); })}>准备恢复入口</button>
                      </section>
                    )}
                    {pending?.system === "macos" && macRecovery && !macRecovery.available && !macRecovery.can_prepare && (
                      <section className="initialization-notice" aria-label="macOS 恢复入口不可用">
                        <p>检测到未完成的 macOS 安装，恢复入口准备中</p>
                        <div className="initialization-recovery">
                          <button disabled={busy} onClick={() => setDetails(true)}>查看操作详情</button>
                          <button className="primary" disabled={busy || Boolean(connectionError)} onClick={install}>继续原安装</button>
                        </div>
                      </section>
                    )}
                    {pending?.system === "macos" && recoveryError && (
                      <section className="initialization-notice" role="alert" aria-label="恢复状态读取失败">
                        <p>暂时无法读取 macOS 恢复状态：<SafetyMessage message={recoveryError} /></p>
                        <button disabled={busy} onClick={() => pollNow.current?.()}>重新检查</button>
                      </section>
                    )}
                    {job.error && !progress && !networkPending && (
                      <div className="initialization-notice" role="alert">
                        <p><SafetyMessage message={job.error} /></p>
                        {!needsExitRestart && (
                          <button className="primary" disabled={busy || Boolean(connectionError)} onClick={install}>继续安装</button>
                        )}
                      </div>
                    )}
                    {status.guest_system === "macos" && status.vm_running && !status.ready && !busy && (
                      <section className="initialization-notice">
                        <h2>连接虚拟 Mac</h2>
                        <p>{status.environment_update_error || "客机已启动，等待工作台连接"}</p>
                        <div className="initialization-recovery">
                          <MacOSLogin onSessionClosed={() => pollNow.current?.()} />
                          <button disabled={Boolean(connectionError)} onClick={install}>重新连接并检查</button>
                        </div>
                      </section>
                    )}
                    {status.ready && network.mode !== "open" && !busy && !needsExitRestart && (
                      status.guest_system === "macos" ? (
                        <InitializationChecks
                          status={status}
                          busy={Boolean(connectionError)}
                          onWorkspace={setApprovalWorkspace}
                          onCheck={checkNetwork}
                          onStart={install}
                          onRestart={restart}
                          onUpdate={() => run(() => api("/environment/update", {}))}
                          onDiagnostics={() => setHelp(true)}
                        />
                      ) : (
                        <section className="initialization-notice" aria-label="完成安装检查">
                          <h2>完成联网与隔离检查</h2>
                          {(status.safety?.error || job.error || status.network_error) && (
                            <p role="alert">
                              <SafetyMessage message={status.safety?.error || job.error || status.network_error} />
                            </p>
                          )}
                          <div className="initialization-recovery">
                            <button className="primary" disabled={Boolean(connectionError)} onClick={checkNetwork}>运行网络与隔离检查</button>
                          </div>
                        </section>
                      )
                    )}
                    <div className="initialization-sub-actions">
                      <button className="text-button" onClick={() => setStep("proxy")} disabled={busy}>检查 Lady Box 代理配置</button>
                      {!progress && <button className="text-button" onClick={() => setDetails(true)}>查看操作详情</button>}
                    </div>
                  </>
                )
              )}
            </AnimatedView>
            {error && <p className="initialization-notice" role="alert"><SafetyMessage message={error} /></p>}
            <footer className="initialization-actions">
              {step === "system" ? <span /> : <button className="text-button" disabled={busy} onClick={back}><ChevronLeft size={14} />上一步</button>}
              {step === "system" && (
                <button
                  className="primary"
                  disabled={busy || !storage?.directory.trim() || choice === undefined || (!choice?.clone && !validGuestChoice(choice)) || (choice?.clone && choice.guest_system === "windows-11" && !choice.editor_terms) || Boolean(connectionError)}
                  onClick={nextFromSystem}
                >
                  {submitting && <LoaderCircle size={14} className="spin" />}下一步：配置代理
                </button>
              )}
              {step === "proxy" && (
                <button
                  className="primary"
                  disabled={busy || proxyDirty || (!nativeGuest && !pending && !validGuestChoice(choice)) || needsProxySetup(null, status, proxy) || Boolean(connectionError)}
                  onClick={install}
                >
                  {submitting ? <LoaderCircle size={14} className="spin" /> : null}开始安装
                </button>
              )}
              {step === "install" && ready && (
                <button className="primary" disabled={submitting || Boolean(connectionError)} onClick={enter}>进入工作台</button>
              )}
            </footer>
          </>
        )}
        <AnimatedDisclosure open={help}><DiagnosticSettings /></AnimatedDisclosure>
      </section>
      {approvalWorkspace && (
        <InitializationProjectApproval
          workspace={approvalWorkspace}
          jobRunning={Boolean(job.running)}
          onClose={() => { setApprovalWorkspace(""); pollNow.current?.(); }}
          onApproved={() => { setApprovalWorkspace(""); void checkNetwork(); }}
        />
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
              <button onClick={() => settleDialog(false)}>取消</button>
              <button className="primary" onClick={() => settleDialog(true)}>{dialog.confirm}</button>
            </>
          }
        >
          <div className="modal-body"><p>{dialog.body}</p></div>
        </Modal>
      )}
    </InitializationFrame>
  );
}
