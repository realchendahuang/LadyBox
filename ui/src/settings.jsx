import { MobilePairSettings } from "./mobile-pair-settings";
import { ArchivedSessions } from "./cli-sessions";
import { PasswordVaultSettings } from "./password-vault";
import { InlineSelect } from "./inline-select";
import { clientKeyboard, isRemoteClient, saveClientKeyboard } from "./client-context.mjs";
import { shortcut, usesControl } from "./platform.mjs";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Globe2,
  Clock3,
  Check,
  LoaderCircle,
  RotateCcw,
  ArrowLeft,
  Settings,
  Palette,
  UserRound,
  Archive,
  Info,
  Smartphone,
  KeyRound,
} from "lucide-react";
import { api } from "./api";
import "./settings.css";
import { SafetyMessage } from "./safety-message";
import { AppearanceSettings } from "./appearance-settings";
import { ProxySettings } from "./proxy-settings";
import { ExitPolicyFields } from "./exit-policy";
import { canonicalExitPolicy } from "./safety-state.mjs";
import { EnvironmentVersions } from "./environment-versions";
import { EnvironmentStorage } from "./environment-storage";
import { EnvironmentCache } from "./environment-cache";
import { ResourceSettings } from "./resources";
import { DiagnosticSettings } from "./diagnostics.jsx";
import { MacOSLogin } from "./macos-login";
import { ScreenSharingChecks } from "./macos-screen-sharing";
import { AccountSettings } from "./account";
import { AboutSettings } from "./about-settings";
import { AnimatedPill, AnimatedView, LayoutGroup, MOTION_EASE, m } from "./motion";

const sectionGroups = [
  [
    "工作区",
    [
      ["keyboard", "通用", Settings],
      ["appearance", "外观", Palette],
      ["archived-sessions", "已归档会话", Archive],
    ],
  ],
  [
    "网络与远程",
    [
      ["network", "网络与代理", Globe2],
      ["region", "时区与语言", Clock3],
      ["mobile", "远程连接", Smartphone],
    ],
  ],
  [
    "账户与凭据",
    [
      ["account", "账户", UserRound],
      ["vault", "密码保险箱", KeyRound],
    ],
  ],
  [
    "系统与维护",
    [
      ["project", "环境与恢复", RotateCcw],
      ["about", "关于", Info],
    ],
  ],
];

const envSubTabs = [
  ["all", "全部"],
  ["resources", "资源与存储"],
  ["components", "版本与缓存"],
  ["diagnostics", "权限与诊断"],
];

export function SettingsPanel({
  current,
  status,
  onClose,
  onSaved,
  onConfirm,
  initialSection = "keyboard",
}) {
  const [localKeyboard, setLocalKeyboard] = useState(() => clientKeyboard(current.keyboard));
  const [accountDirty, setAccountDirty] = useState(false);
  const [proxyDirty, setProxyDirty] = useState(false);
  const [resourceDirty, setResourceDirty] = useState(false);
  const [envFilter, setEnvFilter] = useState("all");
  const [draft, setDraft] = useState({ ...current }),
    [section, setSection] = useState(initialSection),
    [probe, setProbe] = useState(null),
    [probing, setProbing] = useState(false),
    [probeFailed, setProbeFailed] = useState(false),
    [error, setError] = useState(""),
    [jobId, setJobId] = useState(""),
    [submitting, setSubmitting] = useState(false);

  const changed =
    JSON.stringify({
      ...draft,
      browser_home_url: undefined,
      exit_policy: canonicalExitPolicy(draft.exit_policy),
    }) !==
    JSON.stringify({
      ...current,
      browser_home_url: undefined,
      exit_policy: canonicalExitPolicy(current.exit_policy),
    });

  const environmentChanged = [
    "dns_url",
    "timezone",
    "locale",
    "browser_language",
    "auto_timezone",
    "auto_language",
    "exit_policy",
  ].some((k) =>
    k === "exit_policy"
      ? JSON.stringify(canonicalExitPolicy(draft[k])) !==
        JSON.stringify(canonicalExitPolicy(current[k]))
      : draft[k] !== current[k],
  );

  const busy =
    Boolean(status.job?.running) ||
    Boolean(status.storage_recovery?.required) ||
    probing ||
    submitting ||
    Boolean(jobId);

  const linuxGuest = !/^(windows|macos)/.test(status.guest_system || "");

  const update = (key, value) => {
    setDraft((p) => ({ ...p, [key]: value }));
    if (["dns_url"].includes(key)) setProbe(null);
    setError("");
  };

  const close = async () => {
    if (submitting) return;
    if (status.job?.running && jobId) {
      onClose();
      return;
    }
    if (
      (!changed && !accountDirty && !proxyDirty && !resourceDirty) ||
      (await onConfirm({
        title: "放弃尚未保存的修改？",
        body: "当前环境不会改变。关闭后会丢弃这次表单修改。",
        confirm: "放弃修改",
      }))
    )
      onClose();
  };

  useEffect(() => {
    if (jobId && status.job?.id === jobId && !status.job.running) {
      setJobId("");
      if (status.job.error || status.job.canceled) {
        if (status.job.settings_saved) onSaved();
        setError(status.job.error || status.job.message);
      } else {
        onSaved();
        if (!proxyDirty && section !== "mobile") onClose();
      }
    }
  }, [status.job, jobId]);

  const check = async () => {
    setProbing(true);
    setProbeFailed(false);
    setError("");
    try {
      const result = await api("/settings/probe", draft);
      setProbe(result);
      if (draft.auto_timezone)
        setDraft((previous) => ({ ...previous, timezone: result.timezone }));
      if (draft.auto_language && result.suggested_locale)
        setDraft((previous) => ({
          ...previous,
          locale: result.suggested_locale,
          browser_language: result.suggested_browser_language,
        }));
    } catch (e) {
      setError(e.message);
      setProbeFailed(true);
    } finally {
      setProbing(false);
    }
  };

  const save = async () => {
    if (busy) return;
    if (
      environmentChanged &&
      status.vm_running &&
      !(await onConfirm({
        title: "应用设置并重启环境？",
        body: "请先保存编辑器中的文件。当前终端会话会结束，浏览器的页面和登录状态将保留。",
        confirm: "保存并重启",
      }))
    )
      return;
    setError("");
    setSubmitting(true);
    try {
      const payload = { ...draft };
      delete payload.browser_home_url;
      const result = await api("/settings", payload);
      setJobId(result.id);
    } catch (e) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  };

  const zones = useMemo(
    () => [
      ...new Set([
        "Etc/UTC",
        current.timezone,
        ...(Intl.supportedValuesOf?.("timeZone") || []),
      ]),
    ],
    [],
  );

  const contentRef = useRef();
  useEffect(() => {
    contentRef.current?.scrollTo(0, 0);
  }, [section]);

  const currentLoc = probe || status.location;
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    const previous = document.activeElement;
    document.getElementById("settings-back")?.focus();
    const dismiss = (event) => {
      if (document.querySelector('[role="dialog"]')) return;
      if (event.type === "cage-close-modal" || event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
      }
    };
    document.addEventListener("keydown", dismiss);
    document.addEventListener("cage-close-modal", dismiss);
    return () => {
      document.removeEventListener("keydown", dismiss);
      document.removeEventListener("cage-close-modal", dismiss);
      previous?.focus?.();
    };
  }, []);

  const showEnvPart = (part) => envFilter === "all" || envFilter === part;

  return (
    <m.section
      className="settings-page"
      aria-label="设置"
      initial={{ opacity: 0, y: 10, scale: 0.992 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.2, ease: MOTION_EASE }}
    >
      <aside className="settings-sidebar">
        <button
          id="settings-back"
          className="back-to-workspace"
          onClick={close}
        >
          <ArrowLeft size={14} />
          返回工作台
        </button>
        <h2>设置</h2>
        <LayoutGroup id="settings-sidebar-nav">
          <nav aria-label="设置分组">
            {sectionGroups.map(([groupTitle, items]) => (
              <div className="settings-nav-section" key={groupTitle}>
                <span className="settings-nav-group" aria-hidden="true">{groupTitle}</span>
                {items.map(([id, label, Icon]) => (
                  <button
                    key={id}
                    className={section === id ? "selected" : ""}
                    aria-current={section === id ? "page" : undefined}
                    onClick={async () => {
                      if (id !== section && accountDirty && !(await onConfirm({ title: "放弃尚未保存的修改？", body: "已保存的资料和密码保持不变。", confirm: "放弃修改" }))) return;
                      if (id !== section && proxyDirty && !(await onConfirm({ title: "放弃尚未应用的代理修改？", body: "当前代理仍按已应用的链路运行。离开会丢弃这次节点选择。", confirm: "放弃修改" }))) return;
                      setSection(id);
                    }}
                  >
                    {section === id && (
                      <AnimatedPill layoutId="settings-nav-pill" className="motion-pill settings-nav-pill" />
                    )}
                    <Icon size={14} />
                    {label}
                  </button>
                ))}
              </div>
            ))}
          </nav>
        </LayoutGroup>
      </aside>
      <div className="settings-main">
        <div
          className={
            section === "archived-sessions"
              ? "settings-content settings-content--archives"
              : section === "mobile"
                ? "settings-content settings-content--remote"
                : "settings-content"
          }
          ref={contentRef}
        >
          <AnimatedView viewKey={section} variant="rise" className="settings-section-stage">
          {section === "appearance" && <AppearanceSettings />}
          {section === "about" && <AboutSettings />}
          {section === "archived-sessions" && <ArchivedSessions ready={status.ready && !busy} />}
          {section === "vault" && <PasswordVaultSettings onConfirm={onConfirm} onDirty={setAccountDirty} />}
          {section === "account" && <AccountSettings busy={busy} onDirty={setAccountDirty} />}
          <fieldset className="settings-fields" disabled={busy && !(section === "project" && status.storage_recovery?.required)}>
            {section === "mobile" && (
              isRemoteClient() ? (
                <section className="section-title">
                  <h3>连接这台电脑</h3>
                  <p>请先切换到本机环境，再生成或管理手机配对码。</p>
                </section>
              ) : (
                <MobilePairSettings
                  relay={draft.mobile_relay ?? ""}
                  savedRelay={current.mobile_relay ?? ""}
                  onChange={(value) => update("mobile_relay", value)}
                  onSaveRelay={save}
                  savingRelay={submitting || Boolean(jobId)}
                  onConfirm={onConfirm}
                />
              )
            )}
            {section === "network" && (
              <>
                <ProxySettings
                  onDirty={setProxyDirty}
                  status={status}
                  onConfirm={onConfirm}
                  onApplied={async () => {
                    setProbe(null);
                    const applied = await api("/settings");
                    if (
                      JSON.stringify(canonicalExitPolicy(applied.exit_policy)) !==
                      JSON.stringify(canonicalExitPolicy(current.exit_policy))
                    ) {
                      setDraft((previous) => ({ ...previous, exit_policy: applied.exit_policy }));
                    }
                    await onSaved();
                  }}
                />
                <div className="network-dns-block">
                  <label htmlFor="settings-dns-url">加密 DNS</label>
                  <div className="dns-inline-row">
                    <input
                      id="settings-dns-url"
                      value={draft.dns_url}
                      onChange={(e) => update("dns_url", e.target.value)}
                      spellCheck="false"
                    />
                    <button type="button" disabled={busy} onClick={check}>
                      {probing ? <LoaderCircle size={13} className="spin" /> : <Globe2 size={13} />}
                      验证出口
                    </button>
                  </div>
                  <p className="field-help">代理不可用时自动阻断外网；修改 DNS 或出口规则后保存生效。</p>
                </div>
                <section className="network-exit-policy" aria-label="IP 变化规则">
                  <ExitPolicyFields
                    value={draft.exit_policy}
                    onChange={(value) => update("exit_policy", value)}
                    observation={probe}
                    currentLocation={currentLoc}
                    onProbe={check}
                    busy={busy}
                    probing={probing}
                  />
                </section>
              </>
            )}
            {section === "region" && (
              <>
                <div className="section-title">
                  <h3>时区与语言</h3>
                  <p>同步作用于客机系统、CLI 与内置浏览器。</p>
                </div>
                {!draft.auto_timezone && !draft.auto_language && (
                  <p className="field-help">
                    手动指定时区与语言；所有出口仍须确认非中国大陆地区。
                  </p>
                )}
                <label className="toggle-row">
                  <span>
                    <strong>跟随出口 IP 的时区</strong>
                    <small>启动或应用设置时查询更新，不中断运行中任务。</small>
                  </span>
                  <input
                    role="switch"
                    type="checkbox"
                    checked={draft.auto_timezone}
                    onChange={(e) => update("auto_timezone", e.target.checked)}
                  />
                </label>
                <label>
                  {draft.auto_timezone ? "将应用的时区" : "系统时区"}
                  <InlineSelect
                    editable
                    aria-label={draft.auto_timezone ? "将应用的时区" : "系统时区"}
                    value={draft.timezone}
                    disabled={draft.auto_timezone}
                    onValueChange={(next) => update("timezone", next)}
                  >
                    {zones.map((zone) => (
                      <option key={zone} value={zone} />
                    ))}
                  </InlineSelect>
                </label>
                {draft.auto_timezone && (
                  <div className="inline-info">
                    <Clock3 size={14} />
                    <span>
                      {probe
                        ? `出口建议时区：${probe.timezone}（保存时应用）`
                        : "保存时经代理查询所在地；失败则保留原配置。"}
                    </span>
                    <button type="button" className="text-button" onClick={check} disabled={busy}>
                      现在检测
                    </button>
                  </div>
                )}
                <label className="toggle-row">
                  <span>
                    <strong>跟随出口地区的语言建议</strong>
                    <small>按出口地区更新系统与浏览器首选语言。</small>
                  </span>
                  <input
                    role="switch"
                    type="checkbox"
                    checked={Boolean(draft.auto_language)}
                    onChange={(e) => update("auto_language", e.target.checked)}
                  />
                </label>
                {draft.auto_language && (
                  <div className="inline-info">
                    <Globe2 size={14} />
                    <span>
                      {currentLoc?.suggested_locale
                        ? `地区建议：${currentLoc.suggested_locale} / ${currentLoc.suggested_browser_language}`
                        : "检测出口后获取地区建议，或关闭自动手动选择。"}
                    </span>
                    <button type="button" className="text-button" onClick={check} disabled={busy}>
                      现在检测
                    </button>
                  </div>
                )}
                <div className="field-row">
                  <label>
                    系统语言
                    <InlineSelect
                      aria-label="系统语言"
                      value={draft.locale}
                      disabled={draft.auto_language}
                      onValueChange={(next) => update("locale", next)}
                    >
                      {[
                        ["en_US.UTF-8", "English (United States)"],
                        ["zh_CN.UTF-8", "简体中文"],
                        ["zh_TW.UTF-8", "繁體中文"],
                        ["ja_JP.UTF-8", "日本語"],
                        ["de_DE.UTF-8", "Deutsch"],
                        ["fr_FR.UTF-8", "Français"],
                      ].map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                      {![
                        "en_US.UTF-8",
                        "zh_CN.UTF-8",
                        "zh_TW.UTF-8",
                        "ja_JP.UTF-8",
                        "de_DE.UTF-8",
                        "fr_FR.UTF-8",
                      ].includes(draft.locale) && (
                        <option value={draft.locale}>{draft.locale}</option>
                      )}
                    </InlineSelect>
                  </label>
                  <label>
                    网页首选语言
                    <InlineSelect
                      aria-label="网页首选语言"
                      value={draft.browser_language}
                      disabled={draft.auto_language}
                      onValueChange={(next) => update("browser_language", next)}
                    >
                      {[
                        ["en-US", "English (United States)"],
                        ["zh-CN", "简体中文"],
                        ["zh-TW", "繁體中文"],
                        ["ja-JP", "日本語"],
                        ["de-DE", "Deutsch"],
                        ["fr-FR", "Français"],
                      ].map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                      {![
                        "en-US",
                        "zh-CN",
                        "zh-TW",
                        "ja-JP",
                        "de-DE",
                        "fr-FR",
                      ].includes(draft.browser_language) && (
                        <option value={draft.browser_language}>
                          {draft.browser_language}
                        </option>
                      )}
                    </InlineSelect>
                  </label>
                </div>
              </>
            )}
            {section === "keyboard" && (
              <>
                <div className="section-title">
                  <h3>通用</h3>
                  <p>配置工作台启动命令、快捷键映射与显示偏好。</p>
                </div>
                <div className="field-row">
                  <label>
                    Claude 终端启动命令
                    <input
                      value={draft.claude_terminal_command ?? "claude"}
                      onChange={(e) => update("claude_terminal_command", e.target.value)}
                      placeholder="claude"
                      maxLength={4096}
                      spellCheck="false"
                      autoComplete="off"
                    />
                  </label>
                  <label>
                    时间显示格式
                    <InlineSelect
                      aria-label="时间显示格式"
                      value={draft.clock_12_hour ? "12" : "24"}
                      onValueChange={(next) => update("clock_12_hour", next === "12")}
                    >
                      <option value="24">24 小时制</option>
                      <option value="12">12 小时制（AM/PM）</option>
                    </InlineSelect>
                  </label>
                </div>
                <p className="field-help">
                  新建“Claude 终端”时在项目目录执行此命令（如 <code>claude --continue</code>），留空默认 <code>claude</code>。
                </p>
                {typeof current.balanced_display === "boolean" && (
                  <label className="toggle-row">
                    <span>
                      <strong>优先流畅</strong>
                      <small>适度降低远程画面分辨率并减少动效（下次启动生效）。</small>
                    </span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={draft.balanced_display}
                      onChange={(event) => update("balanced_display", event.target.checked)}
                    />
                  </label>
                )}
                {typeof current.project_file_cache === "boolean" && linuxGuest && (
                  <label className="toggle-row">
                    <span>
                      <strong>项目文件缓存</strong>
                      <small>减少文件读取往返（本机改动最多 20 秒同步，下次启动生效）。</small>
                    </span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={draft.project_file_cache}
                      onChange={(event) => update("project_file_cache", event.target.checked)}
                    />
                  </label>
                )}
                <h4>键盘习惯</h4>
                <div className="choice-list">
                  {[
                    [
                      "mac",
                      "Mac 快捷键",
                      "使用 ⌘ 操作网页与编辑器（Linux/Windows 客机自动映射为 Ctrl）。",
                    ],
                    [
                      "native",
                      "客机原生快捷键",
                      "直接使用客机系统的 Control / Command 组合键。",
                    ],
                  ].map(([value, title, help]) => (
                    <label
                      className={`choice ${(isRemoteClient() ? localKeyboard : draft.keyboard) === value ? "checked" : ""}`}
                      key={value}
                    >
                      <input
                        type="radio"
                        name="keyboard"
                        value={value}
                        checked={(isRemoteClient() ? localKeyboard : draft.keyboard) === value}
                        onChange={() => {
                          if (!isRemoteClient()) { update("keyboard", value); return; }
                          try { saveClientKeyboard(value); setLocalKeyboard(value); setError(""); }
                          catch { setError("未能保存本机键盘习惯，请检查本地存储空间。"); }
                        }}
                      />
                      <span>
                        <strong>{title}</strong>
                        <small>{help}</small>
                      </span>
                    </label>
                  ))}
                </div>
                <p className="field-help">
                  终端复制粘贴使用 {usesControl ? "Ctrl+Shift+C / V" : "⌘C / ⌘V"}，Ctrl+C 保持中断命令。
                  {isRemoteClient() && " 键盘习惯仅保存在当前客户端。"}
                </p>
                <h4>工作台快捷键</h4>
                <div className="shortcut-list">
                  {[
                    ["打开项目", "⌘O"],
                    ["新建网页", "⌘T"],
                    ["新建终端", "⌘⇧↵"],
                    ["地址栏", "⌘L"],
                    ["关闭当前标签", "⌘W"],
                    ["切换标签", "⌘1–9"],
                    ["设置", "⌘,"],
                  ].map(([label, key]) => (
                    <div key={label}>
                      <span>{label}</span>
                      <kbd>{shortcut(key)}</kbd>
                    </div>
                  ))}
                </div>
              </>
            )}
            {section === "project" && (
              <>
                <div className="section-title section-title--with-bar">
                  <div>
                    <h3>环境与恢复</h3>
                    <p>{isRemoteClient() ? "管理云端环境资源、组件版本与诊断日志。" : "管理虚拟磁盘位置、计算资源、组件版本与诊断日志。"}</p>
                  </div>
                  <LayoutGroup id="env-filter-pills">
                    <div className="env-filter-pills" role="group" aria-label="环境设置筛选">
                      {envSubTabs.map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          aria-pressed={envFilter === id}
                          onClick={() => setEnvFilter(id)}
                        >
                          {envFilter === id && (
                            <AnimatedPill
                              layoutId="env-filter-pill"
                              className="motion-pill motion-pill--surface"
                            />
                          )}
                          {label}
                        </button>
                      ))}
                    </div>
                  </LayoutGroup>
                </div>
                <div className="env-workspace-strip">
                  <span>当前项目：<strong>{current.workspace || "尚未选择项目"}</strong></span>
                  {status.can_restore && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={async () => {
                        if (
                          await onConfirm({
                            title: "恢复上一份配置？",
                            body: "会停止当前环境并恢复上次应用前的设置。已经结束的终端进程无法恢复。",
                            confirm: "恢复并重启",
                          })
                        ) {
                          try {
                            const result = await api("/restore", {});
                            setJobId(result.id);
                          } catch (e) {
                            setError(e.message);
                          }
                        }
                      }}
                    >
                      <RotateCcw size={13} />
                      恢复上一份配置
                    </button>
                  )}
                </div>
                <AnimatedView viewKey={envFilter} variant="rise" className="env-filter-stage">
                {showEnvPart("resources") && (
                  <>
                    {!status.storage_recovery?.required && (
                      <ResourceSettings status={status} onConfirm={onConfirm} onDirtyChange={setResourceDirty} />
                    )}
                    {status.local_vm_storage && !isRemoteClient() && (
                      <EnvironmentStorage status={status} onConfirm={onConfirm} />
                    )}
                  </>
                )}
                {showEnvPart("components") && !status.storage_recovery?.required && (
                  <>
                    <EnvironmentVersions status={status} onConfirm={onConfirm} />
                    <EnvironmentCache status={status} onConfirm={onConfirm} />
                  </>
                )}
                {showEnvPart("diagnostics") && (
                  <>
                    {status.guest_system === "macos" && (
                      <section className="env-card" aria-label="客机系统权限">
                        <h4>客机系统权限</h4>
                        <p className="field-help">在受限客机窗口中修复授权，完成后自动重连。</p>
                        <div className="project-recovery-actions">
                          <MacOSLogin maintenance="projects" label="文件共享权限" disabled={!status.ready || busy} />
                          <MacOSLogin maintenance="screen" label="屏幕录制权限" disabled={!status.ready || busy} />
                          <MacOSLogin maintenance="input" label="辅助功能权限" disabled={!status.ready || busy} />
                        </div>
                      </section>
                    )}
                    {status.guest_system === "macos" && !isRemoteClient() && (
                      <MacOSScreenSharingSettings disabled={!status.ready || busy} onError={setError} />
                    )}
                    <DiagnosticSettings />
                  </>
                )}
                </AnimatedView>
              </>
            )}
          </fieldset>
          {error && (
            <div role="alert" className="error-message">
              <SafetyMessage message={error} />
              {probeFailed && (draft.auto_timezone || draft.auto_language) && (
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    setDraft((previous) => ({
                      ...previous,
                      auto_timezone: false,
                      auto_language: false,
                    }));
                    setProbeFailed(false);
                    setError("");
                    setSection("region");
                  }}
                >
                  手动设置时区和语言
                </button>
              )}
            </div>
          )}
          </AnimatedView>
        </div>
        {(!["appearance", "browser", "account", "vault", "mobile", "archived-sessions", "project", "about"].includes(section) || (changed && section !== "mobile")) && (
          <footer className="settings-footer">
            <span className="save-note">
              {status.job?.running
                ? status.job.message
                : proxyDirty
                  ? "代理修改待应用，请点击「应用代理」"
                  : changed
                    ? environmentChanged && status.vm_running
                      ? "网络和系统设置需要重启"
                      : "有尚未保存的修改"
                    : "没有未保存的修改"}
            </span>
            {proxyDirty && !changed && (
              <button
                type="button"
                className="text-button"
                onClick={() => contentRef.current?.querySelector(".proxy-route")?.scrollIntoView({ behavior: "smooth", block: "nearest" })}
              >
                定位到代理
              </button>
            )}
            <button onClick={close}>返回工作台</button>
            <button
              className="primary"
              disabled={!changed || busy}
              onClick={save}
            >
              {busy ? <LoaderCircle size={13} className="spin" /> : <Check size={13} />}{" "}
              {environmentChanged && status.vm_running ? "保存并重启" : "保存设置"}
            </button>
          </footer>
        )}
      </div>
    </m.section>
  );
}

function MacOSScreenSharingSettings({ disabled, onError }) {
  const [sharingBusy, setSharingBusy] = useState("");
  const [sharingStatus, setSharingStatus] = useState(null);
  async function run(action) {
    setSharingBusy(action);
    onError("");
    try {
      const result = await api("/environment/macos-screen-sharing", { action });
      if (action !== "open") setSharingStatus(result);
    } catch (error) {
      onError(error.message);
    } finally {
      setSharingBusy("");
    }
  }
  return (
    <section className="env-card" aria-label="客机屏幕共享">
      <h4>客机屏幕共享</h4>
      <p className="field-help">通过本机 SSH 环回连接客机屏幕共享（重新启用服务或修改系统共享开关前需先暂停外网）。</p>
      <ScreenSharingChecks status={sharingStatus} />
      <div className="project-recovery-actions">
        <button
          type="button"
          disabled={disabled || Boolean(sharingBusy)}
          onClick={() => run("check")}
        >
          {sharingBusy === "check" ? <LoaderCircle size={13} className="spin" /> : null}
          检查屏幕共享状态
        </button>
        <button
          type="button"
          disabled={disabled || Boolean(sharingBusy)}
          onClick={() => run("open")}
        >
          {sharingBusy === "open" ? <LoaderCircle size={13} className="spin" /> : null}
          打开客机屏幕共享
        </button>
        <button
          type="button"
          disabled={disabled || Boolean(sharingBusy)}
          onClick={() => run("enable")}
        >
          {sharingBusy === "enable" ? <LoaderCircle size={13} className="spin" /> : null}
          重新启用屏幕共享服务
        </button>
        <MacOSLogin maintenance="sharing" label="打开屏幕共享设置" disabled={disabled || Boolean(sharingBusy)} />
      </div>
    </section>
  );
}
