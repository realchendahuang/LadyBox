import { useMutation } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  Check,
  Clock3,
  Globe2,
  Info,
  LoaderCircle,
  type LucideIcon,
  Palette,
  RotateCcw,
  Settings,
  Smartphone,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AboutSettings } from "./about-settings";
import { api } from "./api";
import { AppearanceSettings } from "./appearance-settings";
import { ArchivedSessions } from "./cli-sessions";
import { DiagnosticSettings } from "./diagnostic-settings";
import { EnvironmentCache } from "./environment-cache";
import { EnvironmentStorage, type EnvironmentStorageStatus } from "./environment-storage";
import { EnvironmentVersions } from "./environment-versions";
import { type ExitLocationObservation, type ExitPolicy, ExitPolicyFields } from "./exit-policy";
import { InlineSelect } from "./inline-select";
import { MacOSLogin } from "./macos-login";
import { ScreenSharingChecks, type ScreenSharingStatus } from "./macos-screen-sharing";
import { MobilePairSettings } from "./mobile-pair-settings";
import { AnimatedPill, AnimatedView, LayoutGroup, MOTION_EASE, m } from "./motion";
import {
  BTN_BASE,
  BTN_PRIMARY,
  BTN_TEXT,
  CARD_SURFACE,
  ERROR_BANNER,
  FIELD_HELP,
  INLINE_INFO,
  INPUT_BASE,
  SWITCH_BASE,
  useActiveQueryClient,
} from "./panel-helpers";
import { shortcut } from "./platform";
import { ProxySettings, type ProxySettingsStatus } from "./proxy-settings";
import { ResourceSettings } from "./resources";
import { SafetyMessage } from "./safety-message";
import { canonicalExitPolicy } from "./safety-state";
import {
  type ConfirmDialogOptions,
  type ConfirmDialogResult,
  clientKeyboard,
  type KeyboardMode,
  saveClientKeyboard,
  useClientContextStore,
} from "./stores";

export type SettingsSectionId =
  | "keyboard"
  | "appearance"
  | "archived-sessions"
  | "network"
  | "region"
  | "mobile"
  | "project"
  | "about";

type EnvFilterId = "all" | "resources" | "components" | "diagnostics";

export interface SettingsValues {
  keyboard?: string;
  dns_url?: string;
  timezone?: string;
  locale?: string;
  browser_language?: string;
  auto_timezone?: boolean;
  auto_language?: boolean;
  exit_policy?: ExitPolicy;
  block_hosting_asn?: boolean;
  claude_terminal_command?: string;
  clock_12_hour?: boolean;
  balanced_display?: boolean;
  project_file_cache?: boolean;
  mobile_relay?: string;
  browser_home_url?: string;
  workspace?: string;
  [key: string]: unknown;
}

export interface SettingsProbeResult extends ExitLocationObservation {
  timezone: string;
  suggested_locale?: string;
  suggested_browser_language?: string;
}

export interface SettingsStatus extends EnvironmentStorageStatus, ProxySettingsStatus {
  ready?: boolean;
  vm_running?: boolean;
  guest_system?: string;
  can_restore?: boolean;
  local_vm_storage?: boolean;
  location?: ExitLocationObservation;
  job?: {
    id?: string;
    running?: boolean;
    kind?: string;
    error?: string;
    canceled?: boolean;
    message?: string;
    settings_saved?: boolean;
  };
}

export interface SettingsPanelProps {
  current: SettingsValues;
  status: SettingsStatus;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  initialSection?: SettingsSectionId | (string & {});
}

const SECTION_GROUPS: ReadonlyArray<
  readonly [string, ReadonlyArray<readonly [SettingsSectionId, string, LucideIcon]>]
> = [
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
    "系统与维护",
    [
      ["project", "环境与恢复", RotateCcw],
      ["about", "关于", Info],
    ],
  ],
];

const ENV_SUB_TABS: ReadonlyArray<readonly [EnvFilterId, string]> = [
  ["all", "全部"],
  ["resources", "资源与存储"],
  ["components", "版本与缓存"],
  ["diagnostics", "权限与诊断"],
];

const PRESET_LOCALES: ReadonlyArray<readonly [string, string]> = [
  ["en_US.UTF-8", "English (United States)"],
  ["zh_CN.UTF-8", "简体中文"],
  ["zh_TW.UTF-8", "繁體中文"],
  ["ja_JP.UTF-8", "日本語"],
  ["de_DE.UTF-8", "Deutsch"],
  ["fr_FR.UTF-8", "Français"],
];

const PRESET_BROWSER_LANGUAGES: ReadonlyArray<readonly [string, string]> = [
  ["en-US", "English (United States)"],
  ["zh-CN", "简体中文"],
  ["zh-TW", "繁體中文"],
  ["ja-JP", "日本語"],
  ["de-DE", "Deutsch"],
  ["fr-FR", "Français"],
];

const KEYBOARD_CHOICES: ReadonlyArray<readonly ["mac" | "native", string]> = [
  ["mac", "Mac 快捷键"],
  ["native", "客机原生快捷键"],
];

const WORKBENCH_SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
  ["打开项目", "⌘O"],
  ["新建网页", "⌘T"],
  ["新建终端", "⌘⇧↵"],
  ["地址栏", "⌘L"],
  ["关闭当前标签", "⌘W"],
  ["切换标签", "⌘1–9"],
  ["设置", "⌘,"],
];

const FOOTER_HIDDEN_SECTIONS = new Set<string>([
  "appearance",
  "browser",
  "mobile",
  "archived-sessions",
  "project",
  "about",
]);

const FIELD_LABEL_CLASS = "flex flex-col gap-[5px] text-sm font-semibold mb-3 text-strong";

const SETTINGS_INPUT_CLASS = `${INPUT_BASE} w-full h-[var(--s-control)] min-h-[var(--s-control)] px-[11px] text-base font-normal text-strong transition-[border-color,box-shadow] duration-120 ease-out focus-visible:outline-none focus-visible:border-focus focus-visible:shadow-[0_0_0_2px_color-mix(in_srgb,var(--focus)_16%,transparent)] placeholder:text-[color-mix(in_srgb,var(--muted)_75%,transparent)]`;

const TOGGLE_LABEL_CLASS =
  "toggle-row flex items-center justify-between gap-4 mt-0 mx-0 mb-2.5 pt-1 px-0 pb-2.5 [&>span]:flex [&>span]:flex-col [&_strong]:text-base [&_strong]:font-medium [&_strong]:text-strong [&_small]:mt-0.5 [&_small]:text-xs [&_small]:leading-[1.45] [&_small]:text-muted";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Full-screen workspace, network, region, environment, and recovery settings overlay. */
export function SettingsPanel({
  current,
  status,
  onClose,
  onSaved,
  onConfirm,
  initialSection = "keyboard",
}: SettingsPanelProps) {
  const activeQueryClient = useActiveQueryClient();
  const remoteClient = useClientContextStore((s) => s.context.mode === "remote");
  const [localKeyboard, setLocalKeyboard] = useState<string>(() =>
    clientKeyboard(
      current.keyboard === "native" ? ("native" as KeyboardMode) : ("mac" as KeyboardMode),
    ),
  );
  const [proxyDirty, setProxyDirty] = useState(false);
  const [resourceDirty, setResourceDirty] = useState(false);
  const [envFilter, setEnvFilter] = useState<EnvFilterId>("all");
  const [draft, setDraft] = useState<SettingsValues>({ ...current });
  const [section, setSection] = useState<string>(initialSection);
  const [probe, setProbe] = useState<SettingsProbeResult | null>(null);
  const [probeFailed, setProbeFailed] = useState(false);
  const [error, setError] = useState("");
  const [jobId, setJobId] = useState("");

  const probeMutation = useMutation<SettingsProbeResult, Error, SettingsValues>(
    {
      mutationFn: (payload) => api<SettingsProbeResult>("/settings/probe", payload),
    },
    activeQueryClient,
  );

  const saveMutation = useMutation<{ id?: string }, Error, Record<string, unknown>>(
    {
      mutationFn: (payload) => api<{ id?: string }>("/settings", payload),
    },
    activeQueryClient,
  );

  const restoreMutation = useMutation<{ id?: string }, Error, void>(
    {
      mutationFn: () => api<{ id?: string }>("/restore", {}),
    },
    activeQueryClient,
  );

  const probing = probeMutation.isPending;
  const submitting = saveMutation.isPending || restoreMutation.isPending;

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

  const environmentChanged = (
    [
      "dns_url",
      "timezone",
      "locale",
      "browser_language",
      "auto_timezone",
      "auto_language",
      "exit_policy",
    ] as const
  ).some((key) =>
    key === "exit_policy"
      ? JSON.stringify(canonicalExitPolicy(draft.exit_policy)) !==
        JSON.stringify(canonicalExitPolicy(current.exit_policy))
      : draft[key] !== current[key],
  );

  const busy =
    Boolean(status.job?.running) ||
    Boolean(status.storage_recovery?.required) ||
    probing ||
    submitting ||
    Boolean(jobId);

  const linuxGuest = !/^(windows|macos)/.test(status.guest_system || "");

  const update = <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    if (key === "dns_url") setProbe(null);
    setError("");
  };

  const close = async () => {
    if (submitting) return;
    if (status.job?.running && jobId) {
      onClose();
      return;
    }
    if (
      (!changed && !proxyDirty && !resourceDirty) ||
      (await onConfirm({
        title: "放弃尚未保存的修改？",
        body: "当前环境不会改变。关闭后会丢弃这次表单修改。",
        confirm: "放弃修改",
      }))
    ) {
      onClose();
    }
  };

  useEffect(() => {
    if (jobId && status.job?.id === jobId && !status.job.running) {
      setJobId("");
      if (status.job.error || status.job.canceled) {
        if (status.job.settings_saved) void onSaved();
        setError(status.job.error || status.job.message || "");
      } else {
        void onSaved();
        if (!proxyDirty && section !== "mobile") onClose();
      }
    }
  }, [status.job, jobId, onSaved, onClose, proxyDirty, section]);

  const check = async () => {
    setProbeFailed(false);
    setError("");
    try {
      const result = await probeMutation.mutateAsync(draft);
      setProbe(result);
      if (draft.auto_timezone) {
        setDraft((prev) => ({ ...prev, timezone: result.timezone }));
      }
      if (draft.auto_language && result.suggested_locale) {
        setDraft((prev) => ({
          ...prev,
          locale: result.suggested_locale,
          browser_language: result.suggested_browser_language,
        }));
      }
    } catch (err) {
      setError(getErrorMessage(err));
      setProbeFailed(true);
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
    ) {
      return;
    }
    setError("");
    try {
      const payload = { ...draft };
      delete payload.browser_home_url;
      const result = await saveMutation.mutateAsync(payload);
      if (result.id) setJobId(result.id);
    } catch (err) {
      setError(getErrorMessage(err));
    }
  };

  const zones = useMemo(
    () => [
      ...new Set(
        ["Etc/UTC", current.timezone, ...(Intl.supportedValuesOf?.("timeZone") || [])].filter(
          (z): z is string => Boolean(z),
        ),
      ),
    ],
    [current.timezone],
  );

  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (section) contentRef.current?.scrollTo?.(0, 0);
  }, [section]);

  const currentLoc = probe ?? status.location ?? null;
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.getElementById("settings-back")?.focus();
    const dismiss = (event: Event) => {
      if (document.querySelector('[role="dialog"]')) return;
      if (
        event.type === "cage-close-modal" ||
        (event instanceof KeyboardEvent && event.key === "Escape")
      ) {
        event.preventDefault();
        void closeRef.current();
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

  const showEnvPart = (part: EnvFilterId) => envFilter === "all" || envFilter === part;
  const localeValue = draft.locale ?? "en_US.UTF-8";
  const browserLangValue = draft.browser_language ?? "en-US";
  const activeKeyboard = remoteClient ? localKeyboard : draft.keyboard;
  const showFooter = !FOOTER_HIDDEN_SECTIONS.has(section) || (changed && section !== "mobile");

  return (
    <m.section
      className="settings-page fixed inset-0 z-20 flex bg-paper leading-[1.5] text-base [--s-radius:var(--radius-lg)] [--s-control:32px] [--s-gutter:max(32px,calc((100%-700px)/2))] max-[960px]:[--s-gutter:20px] max-[680px]:[--s-gutter:14px]"
      aria-label="设置"
      initial={{ opacity: 0, y: 10, scale: 0.992 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.2, ease: MOTION_EASE }}
    >
      <aside className="settings-sidebar w-[204px] flex-[0_0_204px] max-[960px]:w-[172px] max-[960px]:basis-[172px] max-[680px]:w-[148px] max-[680px]:basis-[148px] max-[680px]:py-2.5 max-[680px]:px-1.5 max-[520px]:w-[136px] max-[520px]:basis-[136px] bg-sidebar border-r border-ds-hairline flex flex-col py-3.5 px-2.5 overflow-y-auto">
        <button
          id="settings-back"
          type="button"
          className="back-to-workspace inline-flex items-center self-start min-h-[28px] py-1 px-2.5 gap-1.5 rounded-[10px] border-0 bg-transparent text-sm text-muted cursor-pointer hover:not-disabled:bg-hover hover:not-disabled:text-strong"
          onClick={() => void close()}
        >
          <ArrowLeft size={14} />
          返回工作台
        </button>
        <h2 className="mt-3 mx-2.5 mb-2 max-[520px]:mx-1.5 text-base font-semibold text-strong">
          设置
        </h2>
        <LayoutGroup id="settings-sidebar-nav">
          <nav aria-label="设置分组" className="flex flex-col gap-2.5">
            {SECTION_GROUPS.map(([groupTitle, items]) => (
              <div className="settings-nav-section flex flex-col gap-0.5" key={groupTitle}>
                <span
                  className="settings-nav-group pt-1 px-2.5 pb-0.5 text-xs font-semibold tracking-[0.02em] text-muted"
                  aria-hidden="true"
                >
                  {groupTitle}
                </span>
                {items.map(([id, label, Icon]) => {
                  const selected = section === id;
                  return (
                    <button
                      type="button"
                      key={id}
                      className={`relative isolate flex items-center justify-start min-h-[30px] py-[5px] px-2.5 max-[520px]:py-1 max-[520px]:px-1.5 gap-2 max-[520px]:gap-1.5 border-0 rounded-[10px] text-base max-[520px]:text-xs cursor-pointer [&_svg]:flex-none ${
                        selected
                          ? "selected font-medium text-strong bg-selected has-[.motion-pill]:bg-transparent [&_svg]:text-strong"
                          : "bg-transparent text-ink hover:not-disabled:bg-hover [&_svg]:text-muted"
                      }`}
                      aria-current={selected ? "page" : undefined}
                      onClick={async () => {
                        if (
                          id !== section &&
                          proxyDirty &&
                          !(await onConfirm({
                            title: "放弃尚未应用的代理修改？",
                            body: "当前代理仍按已应用的链路运行。离开会丢弃这次节点选择。",
                            confirm: "放弃修改",
                          }))
                        ) {
                          return;
                        }
                        setSection(id);
                      }}
                    >
                      {selected && (
                        <AnimatedPill
                          layoutId="settings-nav-pill"
                          className="motion-pill settings-nav-pill"
                        />
                      )}
                      <Icon size={14} />
                      {label}
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
        </LayoutGroup>
      </aside>

      <div className="settings-main flex-1 min-w-0 flex flex-col">
        <div
          className={`settings-content flex-1 min-w-0 min-h-0 overflow-auto text-base pt-6 pb-12 max-[680px]:pt-4 [&_.field-row]:grid [&_.field-row]:grid-cols-2 [&_.field-row]:gap-2.5 max-[640px]:[&_.field-row]:grid-cols-1 [&_.inline-select-trigger]:h-[var(--s-control)] [&_.inline-select-trigger]:min-h-[var(--s-control)] [&_.inline-select-trigger]:px-[11px] [&_.inline-select-trigger]:border [&_.inline-select-trigger]:border-ds-card-border [&_.inline-select-trigger]:rounded-sm [&_.inline-select-trigger]:text-base [&_.inline-select-trigger]:font-normal [&_.inline-select-trigger]:text-strong [&_.section-title]:mt-0 [&_.section-title]:mx-0 [&_.section-title]:mb-[18px] [&_.section-title]:pb-3 [&_.section-title]:border-b [&_.section-title]:border-ds-hairline [&_.section-title_h3]:m-0 [&_.section-title_h3]:text-lg [&_.section-title_h3]:font-semibold [&_.section-title_h3]:tracking-[-0.015em] [&_.section-title_h3]:leading-[1.3] [&_.section-title_h3]:text-strong ${
            section === "archived-sessions"
              ? "settings-content--archives px-[var(--s-gutter)] max-[720px]:px-[18px] max-[520px]:px-3"
              : section === "mobile"
                ? "settings-content--remote px-[clamp(16px,3vw,40px)]"
                : "px-[var(--s-gutter)] max-[720px]:px-[18px] max-[520px]:px-3"
          }`}
          ref={contentRef}
        >
          <AnimatedView viewKey={section} variant="rise" className="settings-section-stage">
            {section === "appearance" && <AppearanceSettings />}
            {section === "about" && <AboutSettings />}
            {section === "archived-sessions" && (
              <ArchivedSessions ready={Boolean(status.ready && !busy)} />
            )}

            <fieldset
              className="settings-fields border-0 p-0 m-0 min-w-0 [&_h4]:mt-[18px] [&_h4]:mx-0 [&_h4]:mb-2 [&_h4]:text-md [&_h4]:font-semibold [&_h4]:leading-[1.35] [&_h4]:text-strong"
              disabled={busy && !(section === "project" && status.storage_recovery?.required)}
            >
              {section === "mobile" &&
                (remoteClient ? (
                  <section className="section-title">
                    <h3>连接这台电脑</h3>
                    <p className={FIELD_HELP}>仅支持在本机环境管理手机配对</p>
                  </section>
                ) : (
                  <MobilePairSettings
                    relay={draft.mobile_relay ?? ""}
                    savedRelay={current.mobile_relay ?? ""}
                    onChange={(value) => update("mobile_relay", value)}
                    onSaveRelay={() => void save()}
                    savingRelay={submitting || Boolean(jobId)}
                    onConfirm={onConfirm}
                  />
                ))}

              {section === "network" && (
                <>
                  <ProxySettings
                    onDirty={setProxyDirty}
                    status={status}
                    onConfirm={onConfirm}
                    onApplied={async () => {
                      setProbe(null);
                      const applied = await api<SettingsValues>("/settings");
                      if (
                        JSON.stringify(canonicalExitPolicy(applied.exit_policy)) !==
                        JSON.stringify(canonicalExitPolicy(current.exit_policy))
                      ) {
                        setDraft((prev) => ({
                          ...prev,
                          exit_policy: applied.exit_policy,
                        }));
                      }
                      await onSaved();
                    }}
                  />

                  <div className={`network-dns-block ${CARD_SURFACE} mt-3.5 px-[18px] py-4`}>
                    <label
                      htmlFor="settings-dns-url"
                      className="block mb-1.5 text-sm font-semibold text-strong"
                    >
                      加密 DNS
                    </label>
                    <div className="dns-inline-row flex items-center gap-2">
                      <input
                        id="settings-dns-url"
                        value={draft.dns_url ?? ""}
                        onChange={(e) => update("dns_url", e.target.value)}
                        spellCheck="false"
                        className={`${SETTINGS_INPUT_CLASS} flex-1 min-w-0`}
                      />
                      <button
                        type="button"
                        className={BTN_BASE}
                        disabled={busy}
                        onClick={() => void check()}
                      >
                        {probing ? (
                          <LoaderCircle size={13} className="spin" />
                        ) : (
                          <Globe2 size={13} />
                        )}
                        验证出口
                      </button>
                    </div>
                  </div>

                  <section
                    className={`network-exit-policy ${CARD_SURFACE} mt-3.5 px-[18px] py-4 [&_.section-title]:mb-3 [&_.section-title]:pb-2 [&_.section-title_h3]:text-md [&_.section-title_h3]:font-semibold`}
                    aria-label="IP 变化规则"
                  >
                    <ExitPolicyFields
                      value={draft.exit_policy}
                      onChange={(value) => update("exit_policy", value)}
                      observation={probe}
                      currentLocation={currentLoc}
                      onProbe={() => void check()}
                      busy={busy}
                      probing={probing}
                    />
                    <label className={TOGGLE_LABEL_CLASS}>
                      <span>
                        <strong>将机房 / VPN 出口视为阻断项</strong>
                        <small className={FIELD_HELP}>
                          开启后，当出口 IP 命中已知云厂商或机房/VPN ASN 时拒绝放行外网
                        </small>
                      </span>
                      <input
                        role="switch"
                        aria-checked={Boolean(draft.block_hosting_asn)}
                        type="checkbox"
                        checked={Boolean(draft.block_hosting_asn)}
                        onChange={(e) => update("block_hosting_asn", e.target.checked)}
                        className={SWITCH_BASE}
                      />
                    </label>
                  </section>
                </>
              )}

              {section === "region" && (
                <>
                  <div className="section-title">
                    <h3>时区与语言</h3>
                  </div>

                  <label className={TOGGLE_LABEL_CLASS}>
                    <span>
                      <strong>跟随出口 IP 的时区</strong>
                    </span>
                    <input
                      role="switch"
                      aria-checked={Boolean(draft.auto_timezone)}
                      type="checkbox"
                      checked={Boolean(draft.auto_timezone)}
                      onChange={(e) => update("auto_timezone", e.target.checked)}
                      className={SWITCH_BASE}
                    />
                  </label>

                  <div className={FIELD_LABEL_CLASS}>
                    <span>{draft.auto_timezone ? "将应用的时区" : "系统时区"}</span>
                    <InlineSelect
                      editable
                      aria-label={draft.auto_timezone ? "将应用的时区" : "系统时区"}
                      value={draft.timezone ?? "Etc/UTC"}
                      disabled={Boolean(draft.auto_timezone)}
                      onValueChange={(next) => update("timezone", next)}
                    >
                      {zones.map((zone) => (
                        <option key={zone} value={zone} />
                      ))}
                    </InlineSelect>
                  </div>

                  {draft.auto_timezone && (
                    <div
                      className={`${INLINE_INFO} items-center gap-2 -mt-1 mx-0 mb-3 py-[7px] px-2.5 text-xs leading-[1.45]`}
                    >
                      <Clock3 size={14} />
                      <span>{probe ? `出口建议时区：${probe.timezone}` : "未检测出口时区"}</span>
                      <button
                        type="button"
                        className={`${BTN_TEXT} text-xs min-h-[22px]`}
                        onClick={() => void check()}
                        disabled={busy}
                      >
                        现在检测
                      </button>
                    </div>
                  )}

                  <label className={TOGGLE_LABEL_CLASS}>
                    <span>
                      <strong>跟随出口地区的语言建议</strong>
                    </span>
                    <input
                      role="switch"
                      aria-checked={Boolean(draft.auto_language)}
                      type="checkbox"
                      checked={Boolean(draft.auto_language)}
                      onChange={(e) => update("auto_language", e.target.checked)}
                      className={SWITCH_BASE}
                    />
                  </label>

                  {draft.auto_language && (
                    <div
                      className={`${INLINE_INFO} items-center gap-2 -mt-1 mx-0 mb-3 py-[7px] px-2.5 text-xs leading-[1.45]`}
                    >
                      <Globe2 size={14} />
                      <span>
                        {currentLoc?.suggested_locale
                          ? `地区建议：${currentLoc.suggested_locale} / ${currentLoc.suggested_browser_language}`
                          : "未检测地区建议"}
                      </span>
                      <button
                        type="button"
                        className={`${BTN_TEXT} text-xs min-h-[22px]`}
                        onClick={() => void check()}
                        disabled={busy}
                      >
                        现在检测
                      </button>
                    </div>
                  )}

                  <div className="field-row">
                    <div className={FIELD_LABEL_CLASS}>
                      <span>系统语言</span>
                      <InlineSelect
                        aria-label="系统语言"
                        value={localeValue}
                        disabled={Boolean(draft.auto_language)}
                        onValueChange={(next) => update("locale", next)}
                      >
                        {PRESET_LOCALES.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                        {!PRESET_LOCALES.some(([value]) => value === localeValue) && (
                          <option value={localeValue}>{localeValue}</option>
                        )}
                      </InlineSelect>
                    </div>

                    <div className={FIELD_LABEL_CLASS}>
                      <span>网页首选语言</span>
                      <InlineSelect
                        aria-label="网页首选语言"
                        value={browserLangValue}
                        disabled={Boolean(draft.auto_language)}
                        onValueChange={(next) => update("browser_language", next)}
                      >
                        {PRESET_BROWSER_LANGUAGES.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                        {!PRESET_BROWSER_LANGUAGES.some(
                          ([value]) => value === browserLangValue,
                        ) && <option value={browserLangValue}>{browserLangValue}</option>}
                      </InlineSelect>
                    </div>
                  </div>
                </>
              )}

              {section === "keyboard" && (
                <>
                  <div className="section-title">
                    <h3>通用</h3>
                  </div>

                  <div className="field-row">
                    <label className={FIELD_LABEL_CLASS}>
                      Claude 终端启动命令
                      <input
                        value={draft.claude_terminal_command ?? "claude"}
                        onChange={(e) => update("claude_terminal_command", e.target.value)}
                        placeholder="claude"
                        maxLength={4096}
                        spellCheck="false"
                        autoComplete="off"
                        className={SETTINGS_INPUT_CLASS}
                      />
                    </label>

                    <div className={FIELD_LABEL_CLASS}>
                      <span>时间显示格式</span>
                      <InlineSelect
                        aria-label="时间显示格式"
                        value={draft.clock_12_hour ? "12" : "24"}
                        onValueChange={(next) => update("clock_12_hour", next === "12")}
                      >
                        <option value="24">24 小时制</option>
                        <option value="12">12 小时制（AM/PM）</option>
                      </InlineSelect>
                    </div>
                  </div>

                  {typeof current.balanced_display === "boolean" && (
                    <label className={TOGGLE_LABEL_CLASS}>
                      <span>
                        <strong>优先流畅</strong>
                      </span>
                      <input
                        type="checkbox"
                        role="switch"
                        aria-checked={Boolean(draft.balanced_display)}
                        checked={Boolean(draft.balanced_display)}
                        onChange={(event) => update("balanced_display", event.target.checked)}
                        className={SWITCH_BASE}
                      />
                    </label>
                  )}

                  {typeof current.project_file_cache === "boolean" && linuxGuest && (
                    <label className={TOGGLE_LABEL_CLASS}>
                      <span>
                        <strong>项目文件缓存</strong>
                      </span>
                      <input
                        type="checkbox"
                        role="switch"
                        aria-checked={Boolean(draft.project_file_cache)}
                        checked={Boolean(draft.project_file_cache)}
                        onChange={(event) => update("project_file_cache", event.target.checked)}
                        className={SWITCH_BASE}
                      />
                    </label>
                  )}

                  <h4>键盘习惯</h4>
                  <div className="choice-list grid grid-cols-2 gap-2 mb-2.5 max-[640px]:grid-cols-1">
                    {KEYBOARD_CHOICES.map(([value, title]) => {
                      const isChecked = activeKeyboard === value;
                      return (
                        <label
                          className={`choice flex items-start gap-2.5 py-3 px-3.5 border rounded-lg cursor-pointer transition-[border-color,background-color] duration-120 ease-out ${
                            isChecked
                              ? "checked border-focus bg-ds-brand-soft shadow-[inset_0_0_0_1px_var(--focus)]"
                              : "border-ds-card-border bg-paper hover:bg-hover"
                          }`}
                          key={value}
                        >
                          <input
                            type="radio"
                            name="keyboard"
                            value={value}
                            checked={isChecked}
                            onChange={() => {
                              if (!remoteClient) {
                                update("keyboard", value);
                                return;
                              }
                              try {
                                saveClientKeyboard(value);
                                setLocalKeyboard(value);
                                setError("");
                              } catch {
                                setError("未能保存本机键盘习惯，请检查本地存储空间。");
                              }
                            }}
                            className="w-3.5 h-3.5 mt-0.5 flex-none accent-accent"
                          />
                          <span>
                            <strong className="block text-base font-semibold text-strong mb-0.5">
                              {title}
                            </strong>
                          </span>
                        </label>
                      );
                    })}
                  </div>

                  <h4>工作台快捷键</h4>
                  <div className="shortcut-list border border-ds-card-border rounded-lg bg-ds-card overflow-hidden">
                    {WORKBENCH_SHORTCUTS.map(([label, key]) => (
                      <div
                        key={label}
                        className="flex justify-between items-center min-h-[34px] py-1.5 px-3.5 border-b border-ds-hairline last:border-b-0 text-sm text-ink"
                      >
                        <span>{label}</span>
                        <kbd className="py-0.5 px-2 border border-ds-card-border rounded-xs bg-paper text-xs tabular-nums text-strong">
                          {shortcut(key)}
                        </kbd>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {section === "project" && (
                <>
                  <div className="section-title section-title--with-bar flex items-start justify-between flex-wrap gap-2.5">
                    <div>
                      <h3>环境与恢复</h3>
                    </div>
                    <LayoutGroup id="env-filter-pills">
                      <fieldset
                        className="env-filter-pills inline-flex min-w-0 m-0 gap-0.5 p-[3px] border border-ds-card-border rounded-pill bg-ds-control-bg"
                        aria-label="环境设置筛选"
                      >
                        {ENV_SUB_TABS.map(([id, label]) => {
                          const pressed = envFilter === id;
                          return (
                            <button
                              key={id}
                              type="button"
                              aria-pressed={pressed}
                              onClick={() => setEnvFilter(id)}
                              className={`relative isolate min-h-[24px] py-0.5 px-[11px] border-0 rounded-pill text-xs cursor-pointer ${
                                pressed
                                  ? "bg-paper text-strong font-semibold shadow-xs has-[.motion-pill]:bg-transparent has-[.motion-pill]:shadow-none"
                                  : "bg-transparent text-muted"
                              }`}
                            >
                              {pressed && (
                                <AnimatedPill
                                  layoutId="env-filter-pill"
                                  className="motion-pill motion-pill--surface"
                                />
                              )}
                              {label}
                            </button>
                          );
                        })}
                      </fieldset>
                    </LayoutGroup>
                  </div>

                  <div
                    className={`env-workspace-strip ${CARD_SURFACE} flex items-center justify-between flex-wrap gap-2 py-2.5 px-3.5 mb-3.5 text-sm`}
                  >
                    <span>
                      当前项目：
                      <strong className="text-strong font-semibold [overflow-wrap:anywhere]">
                        {current.workspace || "尚未选择项目"}
                      </strong>
                    </span>
                    {status.can_restore && (
                      <button
                        type="button"
                        className={`${BTN_TEXT} text-sm`}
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
                              const result = await restoreMutation.mutateAsync();
                              if (result.id) setJobId(result.id);
                            } catch (err) {
                              setError(getErrorMessage(err));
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
                          <ResourceSettings
                            status={status}
                            onConfirm={onConfirm}
                            onDirtyChange={setResourceDirty}
                          />
                        )}
                        {status.local_vm_storage && !remoteClient && (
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
                          <section
                            className={`env-card ${CARD_SURFACE} mt-3 px-[18px] py-4 [&>h4]:mt-0`}
                            aria-label="客机系统权限"
                          >
                            <h4>客机系统权限</h4>
                            <div className="project-recovery-actions flex flex-wrap gap-2 mt-2">
                              <MacOSLogin
                                maintenance="projects"
                                label="文件共享权限"
                                disabled={!status.ready || busy}
                              />
                              <MacOSLogin
                                maintenance="screen"
                                label="屏幕录制权限"
                                disabled={!status.ready || busy}
                              />
                              <MacOSLogin
                                maintenance="input"
                                label="辅助功能权限"
                                disabled={!status.ready || busy}
                              />
                            </div>
                          </section>
                        )}
                        {status.guest_system === "macos" && !remoteClient && (
                          <MacOSScreenSharingSettings
                            disabled={!status.ready || busy}
                            onError={setError}
                          />
                        )}
                        <DiagnosticSettings />
                      </>
                    )}
                  </AnimatedView>
                </>
              )}
            </fieldset>

            {error && (
              <div role="alert" className={`${ERROR_BANNER} mt-3 text-sm`}>
                <SafetyMessage message={error} />
                {probeFailed && (draft.auto_timezone || draft.auto_language) && (
                  <button
                    type="button"
                    className={`${BTN_TEXT} text-sm mt-1`}
                    disabled={busy}
                    onClick={() => {
                      setDraft((prev) => ({
                        ...prev,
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

        {showFooter && (
          <footer className="settings-footer border-t border-line py-2.5 px-[var(--s-gutter)] max-[720px]:px-4 max-[720px]:flex-wrap max-[520px]:py-2 max-[520px]:px-3 max-[520px]:gap-1.5 flex items-center gap-2 bg-[color-mix(in_srgb,var(--paper)_94%,transparent)] backdrop-blur-sm flex-none">
            {(status.job?.running ||
              proxyDirty ||
              (changed && environmentChanged && status.vm_running)) && (
              <span className="save-note mr-auto text-sm text-muted max-[720px]:max-w-full max-[720px]:basis-full">
                {status.job?.running
                  ? status.job.message
                  : proxyDirty
                    ? "代理修改待应用，请点击「应用代理」"
                    : "网络和系统设置需要重启"}
              </span>
            )}
            {proxyDirty && !changed && (
              <button
                type="button"
                className={`${BTN_TEXT} text-sm`}
                onClick={() =>
                  contentRef.current
                    ?.querySelector(".proxy-route")
                    ?.scrollIntoView({ behavior: "smooth", block: "nearest" })
                }
              >
                定位到代理
              </button>
            )}
            <button type="button" className={BTN_BASE} onClick={() => void close()}>
              返回工作台
            </button>
            <button
              type="button"
              className={`${BTN_PRIMARY} font-medium`}
              disabled={!changed || busy}
              onClick={() => void save()}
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

interface MacOSScreenSharingSettingsProps {
  disabled: boolean;
  onError: (message: string) => void;
}

function MacOSScreenSharingSettings({ disabled, onError }: MacOSScreenSharingSettingsProps) {
  const activeQueryClient = useActiveQueryClient();
  const [sharingStatus, setSharingStatus] = useState<ScreenSharingStatus | null>(null);

  const actionMutation = useMutation<
    ScreenSharingStatus | null,
    Error,
    "check" | "open" | "enable"
  >(
    {
      mutationFn: (action) =>
        api<ScreenSharingStatus | null>("/environment/macos-screen-sharing", {
          action,
        }),
      onMutate: () => {
        onError("");
      },
      onSuccess: (result, action) => {
        if (action !== "open") setSharingStatus(result);
      },
      onError: (err) => {
        onError(getErrorMessage(err));
      },
    },
    activeQueryClient,
  );

  const sharingBusy = actionMutation.isPending ? actionMutation.variables : "";

  return (
    <section
      className={`env-card ${CARD_SURFACE} mt-3 px-[18px] py-4 [&>h4]:mt-0`}
      aria-label="客机屏幕共享"
    >
      <h4>客机屏幕共享</h4>
      <ScreenSharingChecks status={sharingStatus} />
      <div className="project-recovery-actions flex flex-wrap gap-2 mt-2">
        <button
          type="button"
          className={BTN_BASE}
          disabled={disabled || Boolean(sharingBusy)}
          onClick={() => actionMutation.mutate("check")}
        >
          {sharingBusy === "check" ? <LoaderCircle size={13} className="spin" /> : null}
          检查屏幕共享状态
        </button>
        <button
          type="button"
          className={BTN_BASE}
          disabled={disabled || Boolean(sharingBusy)}
          onClick={() => actionMutation.mutate("open")}
        >
          {sharingBusy === "open" ? <LoaderCircle size={13} className="spin" /> : null}
          打开客机屏幕共享
        </button>
        <button
          type="button"
          className={BTN_BASE}
          disabled={disabled || Boolean(sharingBusy)}
          onClick={() => actionMutation.mutate("enable")}
        >
          {sharingBusy === "enable" ? <LoaderCircle size={13} className="spin" /> : null}
          重新启用屏幕共享服务
        </button>
        <MacOSLogin
          maintenance="sharing"
          label="打开屏幕共享设置"
          disabled={disabled || Boolean(sharingBusy)}
        />
      </div>
    </section>
  );
}
