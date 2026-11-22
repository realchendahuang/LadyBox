import { useMutation } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  Check,
  Cpu,
  Globe,
  Globe2,
  Info,
  LoaderCircle,
  type LucideIcon,
  Package,
  Palette,
  RotateCcw,
  Shield,
  SlidersHorizontal,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import type { EnvironmentStorageStatus } from "./environment-storage";
import { type ExitLocationObservation, type ExitPolicy, ExitPolicyFields } from "./exit-policy";
import {
  SettingsCollapsible,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsSearchTargetProvider,
  SettingsSegmented,
  useSettingsSearchTarget,
} from "./features/settings/SettingsPrimitives";
import { SettingsSearch, type SettingsSearchSelection } from "./features/settings/SettingsSearch";
import { InlineSelect } from "./inline-select";
import {
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_TEXT,
  ERROR_BANNER,
  INPUT_BASE,
  SWITCH_BASE,
  useActiveQueryClient,
} from "./panel-helpers";
import { shortcut } from "./platform";
import type { ProxySettingsStatus } from "./proxy-settings";
import { SafetyMessage } from "./safety-message";
import { canonicalExitPolicy } from "./safety-state";
import {
  type ConfirmDialogOptions,
  type ConfirmDialogResult,
  type IdeLruLimit,
  useIdeStore,
  type WorkspaceMode,
} from "./stores";

const AboutSettings = lazy(() =>
  import("./about-settings").then((mod) => ({ default: mod.AboutSettings })),
);
const AppearanceSettings = lazy(() =>
  import("./appearance-settings").then((mod) => ({ default: mod.AppearanceSettings })),
);
const ArchivedSessions = lazy(() =>
  import("./cli-sessions").then((mod) => ({ default: mod.ArchivedSessions })),
);
const DiagnosticSettings = lazy(() =>
  import("./diagnostic-settings").then((mod) => ({ default: mod.DiagnosticSettings })),
);
const EnvironmentCache = lazy(() =>
  import("./environment-cache").then((mod) => ({ default: mod.EnvironmentCache })),
);
const EnvironmentStorage = lazy(() =>
  import("./environment-storage").then((mod) => ({ default: mod.EnvironmentStorage })),
);
const EnvironmentVersions = lazy(() =>
  import("./environment-versions").then((mod) => ({ default: mod.EnvironmentVersions })),
);
const ProxySettings = lazy(() =>
  import("./proxy-settings").then((mod) => ({ default: mod.ProxySettings })),
);
const ResourceSettings = lazy(() =>
  import("./resources").then((mod) => ({ default: mod.ResourceSettings })),
);

export type SettingsSectionId =
  | "general"
  | "appearance"
  | "region"
  | "network"
  | "resources"
  | "maintenance"
  | "archived-sessions"
  | "about";

export interface SettingsValues {
  keyboard?: string;
  dns_url?: string;
  timezone?: string;
  locale?: string;
  browser_language?: string;
  auto_timezone?: boolean;
  exit_policy?: ExitPolicy;
  block_hosting_asn?: boolean;
  claude_terminal_command?: string;
  clock_12_hour?: boolean;
  balanced_display?: boolean;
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
  can_restore?: boolean;
  local_vm_storage?: boolean;
  environment_update_required?: boolean;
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

const SECTION_GROUPS: ReadonlyArray<{
  id: string;
  label: string;
  items: ReadonlyArray<readonly [SettingsSectionId, string, LucideIcon]>;
}> = [
  {
    id: "basics",
    label: "基础设置",
    items: [
      ["general", "通用", SlidersHorizontal],
      ["appearance", "外观", Palette],
      ["region", "时区与语言", Globe],
    ],
  },
  {
    id: "network",
    label: "网络与安全",
    items: [["network", "网络与代理", Shield]],
  },
  {
    id: "data",
    label: "环境与数据",
    items: [
      ["resources", "资源与存储", Cpu],
      ["maintenance", "组件与清理", Package],
      ["archived-sessions", "归档会话", Archive],
    ],
  },
];

const WORKSPACE_MODE_OPTIONS: ReadonlyArray<{ value: WorkspaceMode; label: string }> = [
  { value: "claude", label: "Claude 纯净" },
  { value: "classic", label: "经典终端" },
];

const LRU_LIMIT_OPTIONS: ReadonlyArray<{ value: "1" | "2" | "3"; label: string }> = [
  { value: "1", label: "1 个" },
  { value: "2", label: "2 个" },
  { value: "3", label: "3 个" },
];

const KEYBOARD_OPTIONS: ReadonlyArray<{ value: "mac" | "native"; label: string }> = [
  { value: "mac", label: "Mac" },
  { value: "native", label: "客机原生" },
];

const CLOCK_FORMAT_OPTIONS: ReadonlyArray<{ value: "24" | "12"; label: string }> = [
  { value: "24", label: "24 小时" },
  { value: "12", label: "12 小时" },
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

const WORKBENCH_SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
  ["新建对话", "⌘N"],
  ["切换 IDE", "⌘⇧E"],
  ["打开项目", "⌘O"],
  ["设置", "⌘,"],
  ["新建终端", "⌘⇧↵"],
  ["新建网页", "⌘T"],
  ["关闭标签", "⌘W"],
  ["切换标签", "⌘1–9"],
];

/** Resolves legacy and deep-linked settings section identifiers into active sections. */
export function resolveInitialSection(
  initial: string | undefined,
  status: Pick<SettingsStatus, "storage_recovery" | "environment_update_required">,
): SettingsSectionId {
  switch (initial) {
    case "keyboard":
    case "general":
      return "general";
    case "project":
      if (status.storage_recovery?.required) return "resources";
      if (status.environment_update_required) return "maintenance";
      return "resources";
    case "appearance":
    case "region":
    case "network":
    case "resources":
    case "maintenance":
    case "archived-sessions":
    case "about":
      return initial;
    default:
      return "general";
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ProxySearchTargetBlock({ children }: { children: React.ReactNode }) {
  const { ref, highlighted } = useSettingsSearchTarget<HTMLDivElement>("network.proxy");
  return (
    <div
      ref={ref}
      data-settings-search-id="network.proxy"
      data-settings-search-highlighted={highlighted ? "true" : undefined}
      className={highlighted ? "rounded-xl ring-1 ring-strong/20" : undefined}
    >
      {children}
    </div>
  );
}

/** Full-screen workspace, appearance, region, network, resources, and maintenance settings overlay. */
export function SettingsPanel({
  current,
  status,
  onClose,
  onSaved,
  onConfirm,
  initialSection = "general",
}: SettingsPanelProps) {
  const activeQueryClient = useActiveQueryClient();
  const workspaceMode = useIdeStore((state) => state.workspaceMode);
  const lruLimit = useIdeStore((state) => state.lruLimit);
  const setWorkspaceMode = useIdeStore((state) => state.setWorkspaceMode);
  const setLruLimit = useIdeStore((state) => state.setLruLimit);

  const [proxyDirty, setProxyDirty] = useState(false);
  const [resourceDirty, setResourceDirty] = useState(false);
  const [draft, setDraft] = useState<SettingsValues>({ ...current });
  const [section, setSection] = useState<SettingsSectionId>(() =>
    resolveInitialSection(initialSection, status),
  );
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
    ["dns_url", "timezone", "locale", "browser_language", "auto_timezone", "exit_policy"] as const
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

  const update = <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    if (key === "dns_url") setProbe(null);
    setError("");
  };

  const resetDraft = () => {
    setDraft({ ...current });
    setProbe(null);
    setProbeFailed(false);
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
        body: "当前环境不会改变，关闭后将丢弃未保存修改。",
        confirm: "放弃修改",
      }))
    ) {
      onClose();
    }
  };

  const selectSection = async (nextId: SettingsSectionId): Promise<boolean> => {
    if (
      nextId !== section &&
      proxyDirty &&
      !(await onConfirm({
        title: "放弃尚未应用的代理修改？",
        body: "当前代理仍按已应用的链路运行，离开将丢弃这次选择。",
        confirm: "放弃修改",
      }))
    ) {
      return false;
    }
    setSection(nextId);
    return true;
  };

  useEffect(() => {
    if (jobId && status.job?.id === jobId && !status.job.running) {
      setJobId("");
      if (status.job.error || status.job.canceled) {
        if (status.job.settings_saved) void onSaved();
        setError(status.job.error || status.job.message || "");
      } else {
        void onSaved();
        if (!proxyDirty) onClose();
      }
    }
  }, [status.job, jobId, onSaved, onClose, proxyDirty]);

  const check = async () => {
    setProbeFailed(false);
    setError("");
    try {
      const result = await probeMutation.mutateAsync(draft);
      setProbe(result);
      if (draft.auto_timezone) {
        setDraft((prev) => ({ ...prev, timezone: result.timezone }));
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
        body: "当前终端会话会结束，浏览器的页面和登录状态将保留。",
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

  const restoreConfig = async () => {
    if (
      busy ||
      !(await onConfirm({
        title: "恢复上一份配置？",
        body: "会停止当前环境并恢复上次应用前的设置。",
        confirm: "恢复并重启",
      }))
    ) {
      return;
    }
    try {
      const result = await restoreMutation.mutateAsync();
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
  const skipScrollTopRef = useRef(false);
  const [searchTarget, setSearchTarget] = useState<string | null>(null);
  const searchTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!section) return;
    if (skipScrollTopRef.current) {
      skipScrollTopRef.current = false;
      return;
    }
    contentRef.current?.scrollTo?.(0, 0);
  }, [section]);

  const handleSearchSelect = async (selection: SettingsSearchSelection) => {
    const nextSection = resolveInitialSection(selection.section, status);
    skipScrollTopRef.current = Boolean(selection.setting);
    const moved = await selectSection(nextSection);
    if (!moved) {
      skipScrollTopRef.current = false;
      return;
    }
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    if (selection.setting) {
      setSearchTarget(selection.setting);
      searchTimerRef.current = window.setTimeout(() => {
        setSearchTarget(null);
      }, 2200);
    } else {
      setSearchTarget(null);
    }
  };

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

  const localeValue = draft.locale ?? "en_US.UTF-8";
  const browserLangValue = draft.browser_language ?? "en-US";
  const activeKeyboard = draft.keyboard === "native" ? "native" : "mac";
  const showFooter = changed || proxyDirty || Boolean(status.job?.running);

  const renderNavItem = (id: SettingsSectionId, label: string, Icon: LucideIcon) => {
    const selected = section === id;
    return (
      <button
        type="button"
        key={id}
        className={`flex items-center justify-start w-full h-8 px-2.5 gap-2 border-0 rounded-md text-sm cursor-[var(--control-cursor,pointer)] [&_svg]:flex-none ${
          selected
            ? "selected bg-selected text-strong font-medium [&_svg]:text-strong"
            : "bg-transparent text-muted hover:not-disabled:bg-hover hover:not-disabled:text-strong [&_svg]:text-muted"
        }`}
        aria-current={selected ? "page" : undefined}
        onClick={() => {
          setSearchTarget(null);
          void selectSection(id);
        }}
      >
        <Icon size={15} />
        <span className="truncate">{label}</span>
      </button>
    );
  };

  return (
    <SettingsSearchTargetProvider value={searchTarget}>
      <section
        className="settings-page fixed inset-0 z-20 flex bg-sidebar text-base"
        aria-label="设置"
      >
        <aside className="settings-sidebar w-[244px] flex-[0_0_244px] max-[760px]:w-[192px] max-[760px]:basis-[192px] flex flex-col px-2.5 pb-3 pt-3 select-none overflow-y-auto">
          <button
            id="settings-back"
            type="button"
            aria-label="返回工作台"
            className="back-to-workspace flex items-center justify-between w-full h-8 px-2.5 mb-2 border-0 rounded-md bg-hover/70 hover:bg-selected text-xs font-medium text-muted hover:text-strong cursor-[var(--control-cursor,pointer)]"
            onClick={() => void close()}
          >
            <span className="inline-flex items-center gap-1.5">
              <ArrowLeft size={14} />
              返回工作台
            </span>
            <kbd className="text-2xs px-1.5 py-0.5 rounded-xs border border-ds-card-border bg-paper/70 text-subtle font-sans">
              Esc
            </kbd>
          </button>

          <div className="mb-3">
            <SettingsSearch onSelect={(selection) => void handleSearchSelect(selection)} />
          </div>

          <nav aria-label="设置导航" className="flex flex-col flex-1 min-h-0">
            <div className="space-y-4">
              {SECTION_GROUPS.map((group) => (
                <section key={group.id} aria-labelledby={`settings-nav-group-${group.id}`}>
                  <div
                    id={`settings-nav-group-${group.id}`}
                    className="px-2.5 pb-1 text-xs font-medium text-muted"
                  >
                    {group.label}
                  </div>
                  <div className="space-y-0.5">
                    {group.items.map(([id, label, Icon]) => renderNavItem(id, label, Icon))}
                  </div>
                </section>
              ))}
            </div>

            <div className="mt-auto pt-2 border-t border-ds-hairline/70">
              {renderNavItem("about", "关于", Info)}
            </div>
          </nav>
        </aside>

        <div className="settings-main flex-1 min-w-0 min-h-0 flex flex-col pt-1.5 pr-1.5 pb-1.5 pl-0">
          <div className="settings-panel-frame relative flex-1 min-h-0 flex flex-col rounded-xl border border-ds-card-border bg-paper overflow-hidden">
            <div className="h-8 flex-none macos-titlebar-drag" />
            <div
              className="settings-content flex-1 min-w-0 min-h-0 overflow-y-auto [scrollbar-gutter:stable] px-8 pb-10 pt-0 max-[760px]:px-5 max-[760px]:pb-7"
              ref={contentRef}
            >
              <div
                key={section}
                className="settings-section-stage mx-auto w-full max-w-[780px] space-y-7"
              >
                {section === "general" && (
                  <>
                    <SettingsPageHeader title="通用" />

                    <SettingsGroup title="Claude 工作区">
                      <SettingsRow label="默认模式" searchId="general.workspaceMode">
                        <SettingsSegmented
                          ariaLabel="默认工作区模式"
                          value={workspaceMode}
                          options={WORKSPACE_MODE_OPTIONS}
                          onChange={(next) => setWorkspaceMode(next, true)}
                        />
                      </SettingsRow>
                      <SettingsRow label="项目保活" searchId="general.lruLimit">
                        <SettingsSegmented
                          ariaLabel="多项目内存保活上限"
                          value={String(lruLimit) as "1" | "2" | "3"}
                          options={LRU_LIMIT_OPTIONS}
                          onChange={(next) => setLruLimit(Number(next) as IdeLruLimit)}
                        />
                      </SettingsRow>
                    </SettingsGroup>

                    <SettingsGroup title="交互与终端">
                      <SettingsRow
                        label="启动命令"
                        htmlFor="settings-claude-command"
                        searchId="general.claudeCommand"
                      >
                        <input
                          id="settings-claude-command"
                          aria-label="Claude 终端启动命令"
                          value={draft.claude_terminal_command ?? "claude"}
                          onChange={(e) => update("claude_terminal_command", e.target.value)}
                          placeholder="claude"
                          maxLength={4096}
                          spellCheck={false}
                          autoComplete="off"
                          disabled={busy}
                          className={`${INPUT_BASE} w-[220px] max-w-full h-[30px] px-2.5 text-xs font-mono`}
                        />
                      </SettingsRow>

                      <SettingsRow label="键盘映射" searchId="general.keyboard">
                        <SettingsSegmented
                          ariaLabel="键盘映射"
                          value={activeKeyboard}
                          options={KEYBOARD_OPTIONS}
                          disabled={busy}
                          onChange={(next) => update("keyboard", next)}
                        />
                      </SettingsRow>

                      <SettingsRow label="时间格式" searchId="general.clockFormat">
                        <SettingsSegmented
                          ariaLabel="时间显示格式"
                          value={draft.clock_12_hour ? "12" : "24"}
                          options={CLOCK_FORMAT_OPTIONS}
                          disabled={busy}
                          onChange={(next) => update("clock_12_hour", next === "12")}
                        />
                      </SettingsRow>

                      {typeof current.balanced_display === "boolean" && (
                        <SettingsRow label="优先流畅" searchId="general.balancedDisplay">
                          <input
                            type="checkbox"
                            role="switch"
                            aria-label="优先流畅"
                            aria-checked={Boolean(draft.balanced_display)}
                            checked={Boolean(draft.balanced_display)}
                            disabled={busy}
                            onChange={(event) => update("balanced_display", event.target.checked)}
                            className={SWITCH_BASE}
                          />
                        </SettingsRow>
                      )}
                    </SettingsGroup>

                    <SettingsCollapsible title="快捷键" searchId="general.shortcuts">
                      <div className="grid grid-cols-2 max-[560px]:grid-cols-1 gap-x-6 gap-y-2 text-xs">
                        {WORKBENCH_SHORTCUTS.map(([label, key]) => (
                          <div
                            key={label}
                            className="flex items-center justify-between gap-2 py-1 text-ink"
                          >
                            <span className="text-muted">{label}</span>
                            <kbd className="px-1.5 py-0.5 border border-ds-card-border rounded-xs bg-paper text-2xs font-mono tabular-nums text-strong">
                              {shortcut(key)}
                            </kbd>
                          </div>
                        ))}
                      </div>
                    </SettingsCollapsible>
                  </>
                )}

                {section === "appearance" && (
                  <Suspense fallback={null}>
                    <AppearanceSettings />
                  </Suspense>
                )}

                {section === "region" && (
                  <>
                    <SettingsPageHeader title="时区与语言" />

                    <SettingsGroup ariaLabel="时区与语言">
                      <SettingsRow label="自动时区" searchId="region.autoTimezone">
                        <div className="flex items-center gap-2.5">
                          {draft.auto_timezone && (
                            <span className="inline-flex items-center gap-1.5 text-xs text-muted">
                              <span className="tabular-nums">
                                {probe ? probe.timezone : "未检测"}
                              </span>
                              <button
                                type="button"
                                className={BTN_QUIET}
                                onClick={() => void check()}
                                disabled={busy}
                              >
                                检测
                              </button>
                            </span>
                          )}
                          <input
                            type="checkbox"
                            role="switch"
                            aria-label="自动时区"
                            aria-checked={Boolean(draft.auto_timezone)}
                            checked={Boolean(draft.auto_timezone)}
                            disabled={busy}
                            onChange={(e) => update("auto_timezone", e.target.checked)}
                            className={SWITCH_BASE}
                          />
                        </div>
                      </SettingsRow>

                      <SettingsRow label="系统时区" searchId="region.timezone">
                        <InlineSelect
                          editable
                          aria-label={draft.auto_timezone ? "将应用的时区" : "系统时区"}
                          value={draft.timezone ?? "Etc/UTC"}
                          disabled={busy || Boolean(draft.auto_timezone)}
                          className="w-[220px] max-w-full text-sm"
                          onValueChange={(next) => update("timezone", next)}
                        >
                          {zones.map((zone) => (
                            <option key={zone} value={zone} />
                          ))}
                        </InlineSelect>
                      </SettingsRow>

                      <SettingsRow label="系统语言" searchId="region.locale">
                        <InlineSelect
                          aria-label="系统语言"
                          value={localeValue}
                          disabled={busy}
                          className="w-[220px] max-w-full text-sm"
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
                      </SettingsRow>

                      <SettingsRow label="网页语言" searchId="region.browserLanguage">
                        <InlineSelect
                          aria-label="网页首选语言"
                          value={browserLangValue}
                          disabled={busy}
                          className="w-[220px] max-w-full text-sm"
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
                      </SettingsRow>
                    </SettingsGroup>
                  </>
                )}

                {section === "network" && (
                  <>
                    <SettingsPageHeader title="网络与代理" />

                    <Suspense fallback={null}>
                      <ProxySearchTargetBlock>
                        <ProxySettings
                          hideHeading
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
                      </ProxySearchTargetBlock>
                    </Suspense>

                    <fieldset disabled={busy} className="m-0 p-0 border-0 min-w-0">
                      <SettingsGroup title="DNS 与出口" ariaLabel="IP 变化规则">
                        <SettingsRow
                          label="加密 DNS"
                          htmlFor="settings-dns-url"
                          searchId="network.dnsUrl"
                        >
                          <div className="flex items-center gap-1.5 w-[340px] max-w-full">
                            <input
                              id="settings-dns-url"
                              aria-label="加密 DNS"
                              value={draft.dns_url ?? ""}
                              onChange={(e) => update("dns_url", e.target.value)}
                              spellCheck="false"
                              className={`${INPUT_BASE} flex-1 min-w-0 h-[30px] px-2.5 text-xs font-mono`}
                            />
                            <button
                              type="button"
                              className={BTN_QUIET}
                              disabled={busy}
                              onClick={() => void check()}
                            >
                              {probing ? (
                                <LoaderCircle size={12} className="spin" />
                              ) : (
                                <Globe2 size={12} />
                              )}
                              验证
                            </button>
                          </div>
                        </SettingsRow>

                        <ExitPolicyFields
                          embedded
                          value={draft.exit_policy}
                          onChange={(value) => update("exit_policy", value)}
                          observation={probe}
                          currentLocation={currentLoc}
                          onProbe={() => void check()}
                          busy={busy}
                          probing={probing}
                        />

                        <SettingsRow label="拦截机房 / VPN" searchId="network.blockHostingAsn">
                          <input
                            role="switch"
                            aria-label="拦截机房 / VPN"
                            aria-checked={Boolean(draft.block_hosting_asn)}
                            type="checkbox"
                            checked={Boolean(draft.block_hosting_asn)}
                            onChange={(e) => update("block_hosting_asn", e.target.checked)}
                            className={SWITCH_BASE}
                          />
                        </SettingsRow>
                      </SettingsGroup>
                    </fieldset>
                  </>
                )}

                {section === "resources" && (
                  <>
                    <SettingsPageHeader
                      title="资源与存储"
                      actions={
                        status.can_restore ? (
                          <button
                            type="button"
                            className={BTN_QUIET}
                            disabled={busy}
                            onClick={() => void restoreConfig()}
                          >
                            <RotateCcw size={12} />
                            恢复上一配置
                          </button>
                        ) : null
                      }
                    />

                    <Suspense fallback={null}>
                      <ResourceSettings
                        status={status}
                        onConfirm={onConfirm}
                        onDirtyChange={setResourceDirty}
                      />
                      {(status.local_vm_storage || status.storage_recovery?.required) && (
                        <EnvironmentStorage status={status} onConfirm={onConfirm} />
                      )}
                    </Suspense>
                  </>
                )}

                {section === "maintenance" && (
                  <>
                    <SettingsPageHeader title="组件与清理" />

                    <Suspense fallback={null}>
                      {!status.storage_recovery?.required && (
                        <>
                          <EnvironmentVersions status={status} onConfirm={onConfirm} />
                          <EnvironmentCache status={status} onConfirm={onConfirm} />
                        </>
                      )}
                      <DiagnosticSettings />
                    </Suspense>
                  </>
                )}

                {section === "archived-sessions" && (
                  <Suspense fallback={null}>
                    <ArchivedSessions ready={Boolean(status.ready && !busy)} />
                  </Suspense>
                )}

                {section === "about" && (
                  <Suspense fallback={null}>
                    <AboutSettings />
                  </Suspense>
                )}

                {error && (
                  <div role="alert" className={ERROR_BANNER}>
                    <SafetyMessage message={error} />
                    {probeFailed && draft.auto_timezone && (
                      <button
                        type="button"
                        className={`${BTN_TEXT} text-xs mt-1`}
                        disabled={busy}
                        onClick={() => {
                          setDraft((prev) => ({
                            ...prev,
                            auto_timezone: false,
                          }));
                          setProbeFailed(false);
                          setError("");
                          setSection("region");
                        }}
                      >
                        手动设置时区
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {showFooter && (
              <footer className="settings-footer border-t border-ds-hairline py-2.5 px-8 max-[760px]:px-5 flex items-center gap-2.5 bg-paper/95 backdrop-blur-sm flex-none">
                <span className="mr-auto text-xs text-muted truncate">
                  {status.job?.running
                    ? status.job.message
                    : proxyDirty
                      ? "代理修改待应用"
                      : environmentChanged && status.vm_running
                        ? "需重启环境以生效"
                        : "有未保存修改"}
                </span>

                {proxyDirty && !changed && (
                  <button
                    type="button"
                    className={BTN_TEXT}
                    onClick={() =>
                      contentRef.current
                        ?.querySelector(".proxy-route")
                        ?.scrollIntoView({ behavior: "smooth", block: "nearest" })
                    }
                  >
                    定位到代理
                  </button>
                )}

                {changed && !busy && (
                  <button type="button" className={BTN_QUIET} onClick={resetDraft}>
                    放弃
                  </button>
                )}

                {changed && (
                  <button
                    type="button"
                    className={`${BTN_PRIMARY} min-h-control-sm h-7 px-3 py-1 text-xs font-medium`}
                    disabled={busy}
                    onClick={() => void save()}
                  >
                    {busy ? <LoaderCircle size={12} className="spin" /> : <Check size={12} />}
                    {environmentChanged && status.vm_running ? "保存并重启" : "保存设置"}
                  </button>
                )}
              </footer>
            )}
          </div>
        </div>
      </section>
    </SettingsSearchTargetProvider>
  );
}
