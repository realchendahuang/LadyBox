import { useMutation } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  Cpu,
  Globe,
  Globe2,
  Info,
  LoaderCircle,
  type LucideIcon,
  Palette,
  Plug,
  Power,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  UsersRound,
  Wrench,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import type { ClaudeAccountsTabLike, UseClaudeAccountsResult } from "./claude-accounts";
import type { EnvironmentStorageStatus } from "./environment-storage";
import { type ExitLocationObservation, type ExitPolicy, ExitPolicyFields } from "./exit-policy";
import type { UseClaudeProvidersResult } from "./features/providers/useClaudeProviders";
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
import { isKeyboardModality } from "./focus-modality";
import { InlineSelect } from "./inline-select";
import { AnimatedPill, AnimatedView, LayoutGroup, MOTION_EASE, m } from "./motion";
import {
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_TEXT,
  ERROR_BANNER,
  INPUT_BASE,
  SWITCH_BASE,
  useActiveQueryClient,
} from "./panel-helpers";
import type { ProxySettingsStatus } from "./proxy-settings";
import { SafetyMessage } from "./safety-message";
import { canonicalExitPolicy } from "./safety-state";
import {
  type ConfirmDialogOptions,
  type ConfirmDialogResult,
  type IdeLruLimit,
  useIdeStore,
} from "./stores";

const AboutSettings = lazy(() =>
  import("./about-settings").then((mod) => ({ default: mod.AboutSettings })),
);
const AppearanceSettings = lazy(() =>
  import("./appearance-settings").then((mod) => ({ default: mod.AppearanceSettings })),
);
const ClaudeAccountsPanel = lazy(() =>
  import("./claude-accounts").then((mod) => ({ default: mod.ClaudeAccountsPanel })),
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
const ProviderStudioPanel = lazy(() =>
  import("./features/providers/ProviderStudioPanel").then((mod) => ({
    default: mod.ProviderStudioPanel,
  })),
);
const ResourceSettings = lazy(() =>
  import("./resources").then((mod) => ({ default: mod.ResourceSettings })),
);

export type SettingsSectionId =
  | "general"
  | "appearance"
  | "region"
  | "claude-accounts"
  | "providers"
  | "network"
  | "resources"
  | "maintenance"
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
  clock_12_hour?: boolean;
  balanced_display?: boolean;
  lock_standard_resolution?: boolean;
  idle_suspend_minutes?: number;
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
  setupProxy?: boolean;
  autoOpenAddSource?: boolean;
  onStartEnvironment?: () => void | Promise<void>;
  claudeProfiles?: UseClaudeAccountsResult;
  claudeProviders?: UseClaudeProvidersResult;
  tabs?: ClaudeAccountsTabLike[];
  onLoginClaudeAccount?: (id?: string) => Promise<unknown>;
  onNotify?: (message: string) => void;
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
    id: "preferences",
    label: "偏好设置",
    items: [
      ["general", "通用", SlidersHorizontal],
      ["appearance", "外观", Palette],
      ["region", "语言与时区", Globe],
    ],
  },
  {
    id: "environment",
    label: "隔离环境",
    items: [
      ["claude-accounts", "Claude 账号", UsersRound],
      ["providers", "模型供应商", Plug],
      ["network", "网络与代理", Shield],
      ["resources", "资源与存储", Cpu],
      ["maintenance", "维护与诊断", Wrench],
    ],
  },
];

const LRU_LIMIT_OPTIONS: ReadonlyArray<{ value: "1" | "2" | "3"; label: string }> = [
  { value: "1", label: "1 个" },
  { value: "2", label: "2 个" },
  { value: "3", label: "3 个" },
];

const IDLE_SUSPEND_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "0", label: "关闭" },
  { value: "15", label: "15 分钟" },
  { value: "30", label: "30 分钟" },
  { value: "60", label: "60 分钟" },
];

const KEYBOARD_OPTIONS: ReadonlyArray<{ value: "mac" | "native"; label: string }> = [
  { value: "mac", label: "Mac" },
  { value: "native", label: "环境原生" },
];

const CLOCK_FORMAT_OPTIONS: ReadonlyArray<{ value: "24" | "12"; label: string }> = [
  { value: "24", label: "24 小时" },
  { value: "12", label: "12 小时" },
];

const PRESET_LOCALES: ReadonlyArray<readonly [string, string]> = [
  ["en_US.UTF-8", "English (US)"],
  ["zh_CN.UTF-8", "简体中文"],
  ["zh_TW.UTF-8", "繁體中文"],
  ["ja_JP.UTF-8", "日本語"],
  ["de_DE.UTF-8", "Deutsch"],
  ["fr_FR.UTF-8", "Français"],
];

const PRESET_BROWSER_LANGUAGES: ReadonlyArray<readonly [string, string]> = [
  ["en-US", "English (US)"],
  ["zh-CN", "简体中文"],
  ["zh-TW", "繁體中文"],
  ["ja-JP", "日本語"],
  ["de-DE", "Deutsch"],
  ["fr-FR", "Français"],
];

export interface WorkbenchShortcutItem {
  label: string;
  keyText: string;
}

export interface WorkbenchShortcutGroup {
  scope: "common" | "workspace" | "browser";
  title: string;
  items: ReadonlyArray<WorkbenchShortcutItem>;
}

export const WORKBENCH_SHORTCUT_GROUPS: ReadonlyArray<WorkbenchShortcutGroup> = [
  {
    scope: "common",
    title: "通用",
    items: [
      { label: "打开 / 关闭设置", keyText: "⌘," },
      { label: "搜索设置", keyText: "⌘K" },
      { label: "显示 / 隐藏侧栏", keyText: "⌘B" },
      { label: "打开项目", keyText: "⌘O" },
      { label: "缩放（放大 / 缩小 / 重置）", keyText: "⌘±0" },
      { label: "关闭窗口（保留环境）", keyText: "⇧⌘W" },
      { label: "重载应用界面", keyText: "⌥⌘R" },
    ],
  },
  {
    scope: "workspace",
    title: "工作区与内置终端",
    items: [
      { label: "新建对话", keyText: "⌘N" },
      { label: "切换完整 IDE / 纯净对话", keyText: "⌘⇧E" },
      { label: "显示 / 隐藏内置终端", keyText: "⌘J" },
      { label: "新建内置终端", keyText: "⌘⇧↵" },
    ],
  },
  {
    scope: "browser",
    title: "隔离浏览器抽屉",
    items: [
      { label: "新建网页", keyText: "⌘T" },
      { label: "新建无痕网页", keyText: "⌘⇧N" },
      { label: "聚焦地址栏", keyText: "⌘L" },
      { label: "刷新当前网页", keyText: "⌘R" },
      { label: "关闭当前网页", keyText: "⌘W" },
    ],
  },
];

/** Returns workbench shortcut groups for macOS. */
export function getVisibleWorkbenchShortcuts() {
  return WORKBENCH_SHORTCUT_GROUPS;
}

function SettingsSectionFallback() {
  return (
    <div role="status" className="space-y-5 py-2" aria-busy="true" aria-label="正在加载设置模块">
      <div className="h-7 w-40 rounded-md bg-chrome-dark/55 animate-pulse motion-reduce:animate-none" />
      <div className="rounded-lg border border-ds-card-border bg-[var(--claude-bg-elevated)] p-5 space-y-3.5">
        <div className="h-4 w-1/3 rounded-sm bg-chrome-dark/50 animate-pulse motion-reduce:animate-none" />
        <div className="h-9 w-full rounded-md bg-chrome-dark/40 animate-pulse motion-reduce:animate-none" />
        <div className="h-9 w-5/6 rounded-md bg-chrome-dark/35 animate-pulse motion-reduce:animate-none" />
      </div>
    </div>
  );
}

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
    case "accounts":
    case "claude-accounts":
      return "claude-accounts";
    case "providers":
      return "providers";
    case "appearance":
    case "region":
    case "network":
    case "resources":
    case "maintenance":
    case "about":
      return initial;
    default:
      return "general";
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeIdleSuspendMinutes(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function serializeSettingsValues(values: SettingsValues): string {
  return JSON.stringify({
    ...values,
    idle_suspend_minutes: normalizeIdleSuspendMinutes(values.idle_suspend_minutes),
    browser_home_url: undefined,
    exit_policy: canonicalExitPolicy(values.exit_policy),
  });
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
  setupProxy,
  autoOpenAddSource = false,
  onStartEnvironment,
  claudeProfiles,
  claudeProviders,
  tabs = [],
  onLoginClaudeAccount,
  onNotify,
  onClose,
  onSaved,
  onConfirm,
  initialSection = "general",
}: SettingsPanelProps) {
  const activeQueryClient = useActiveQueryClient();
  const lruLimit = useIdeStore((state) => state.lruLimit);
  const setLruLimit = useIdeStore((state) => state.setLruLimit);

  const [proxyDirty, setProxyDirty] = useState(false);
  const [proxyAutoAdd, setProxyAutoAdd] = useState(Boolean(autoOpenAddSource));
  const [resourceDirty, setResourceDirty] = useState(false);
  const [cacheExpanded, setCacheExpanded] = useState(false);
  const [draft, setDraft] = useState<SettingsValues>({ ...current });
  const [section, setSection] = useState<SettingsSectionId>(() =>
    resolveInitialSection(initialSection, status),
  );
  const prevInitialSectionRef = useRef(initialSection);

  useEffect(() => {
    if (prevInitialSectionRef.current !== initialSection) {
      prevInitialSectionRef.current = initialSection;
      setSection(resolveInitialSection(initialSection, status));
    }
  }, [initialSection, status]);

  useEffect(() => {
    if (autoOpenAddSource) setProxyAutoAdd(true);
  }, [autoOpenAddSource]);
  const [probe, setProbe] = useState<SettingsProbeResult | null>(null);
  const [probeFailed, setProbeFailed] = useState(false);
  const [error, setError] = useState("");
  const [jobId, setJobId] = useState("");
  const previousJobIdRef = useRef("");
  const statusJobIdRef = useRef(status.job?.id ?? "");
  statusJobIdRef.current = status.job?.id ?? "";
  const submittingActionRef = useRef(false);

  const clearProviderActivationWarning = claudeProviders?.clearActivationWarning;
  useEffect(() => {
    if (setupProxy === false) {
      clearProviderActivationWarning?.();
    }
  }, [setupProxy, clearProviderActivationWarning]);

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

  const currentSnapshot = useMemo(() => serializeSettingsValues(current), [current]);
  const draftSnapshot = useMemo(() => serializeSettingsValues(draft), [draft]);
  const changed = draftSnapshot !== currentSnapshot;
  const lastSyncedSnapshotRef = useRef(currentSnapshot);
  const syncOnNextCurrentRef = useRef(false);

  useEffect(() => {
    if (currentSnapshot === lastSyncedSnapshotRef.current) return;
    const isDraftClean = draftSnapshot === lastSyncedSnapshotRef.current;
    if (isDraftClean || syncOnNextCurrentRef.current) {
      syncOnNextCurrentRef.current = false;
      lastSyncedSnapshotRef.current = currentSnapshot;
      setDraft({ ...current });
    }
  }, [current, currentSnapshot, draftSnapshot]);

  const environmentChanged = (
    ["dns_url", "timezone", "locale", "browser_language", "auto_timezone"] as const
  ).some((key) => draft[key] !== current[key]);

  const busy =
    Boolean(status.job?.running) ||
    Boolean(status.storage_recovery?.required) ||
    probing ||
    submitting ||
    Boolean(jobId);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const update = <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    if (key === "dns_url") setProbe(null);
    setError("");
  };

  const resetDraft = () => {
    lastSyncedSnapshotRef.current = currentSnapshot;
    syncOnNextCurrentRef.current = false;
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
    if (
      nextId !== section &&
      resourceDirty &&
      !(await onConfirm({
        title: "放弃尚未保存的资源配额修改？",
        body: "离开当前分栏将丢弃未保存的内存与 CPU 配额调整。",
        confirm: "放弃修改",
      }))
    ) {
      return false;
    }
    setSection(nextId);
    return true;
  };

  useEffect(() => {
    if (!jobId) return;
    if (status.job?.id === jobId) {
      previousJobIdRef.current = "";
      if (!status.job.running) {
        setJobId("");
        if (status.job.error || status.job.canceled) {
          if (status.job.settings_saved) {
            syncOnNextCurrentRef.current = true;
            void onSaved();
          }
          setError(status.job.error || status.job.message || "");
        } else {
          syncOnNextCurrentRef.current = true;
          void onSaved();
          if (!proxyDirty) onClose();
        }
      }
      return;
    }
    if (
      status.job?.id &&
      status.job.id !== jobId &&
      (status.job.id !== previousJobIdRef.current || status.job.running)
    ) {
      previousJobIdRef.current = "";
      setJobId("");
      setError("当前配置任务已被新操作替代，请查看最新状态。");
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
    if (busyRef.current || submittingActionRef.current) return;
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
    if (busyRef.current || submittingActionRef.current) return;
    submittingActionRef.current = true;
    setError("");
    const prevJobId = statusJobIdRef.current;
    try {
      const payload = { ...draft };
      delete payload.browser_home_url;
      const result = await saveMutation.mutateAsync(payload);
      if (result.id) {
        previousJobIdRef.current = prevJobId;
        setJobId(result.id);
      }
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      submittingActionRef.current = false;
    }
  };

  const restoreConfig = async () => {
    if (
      busyRef.current ||
      submittingActionRef.current ||
      !(await onConfirm({
        title: "恢复上一份配置？",
        body: "会停止当前环境并恢复上次应用前的设置。",
        confirm: "恢复并重启",
      }))
    ) {
      return;
    }
    if (busyRef.current || submittingActionRef.current) return;
    submittingActionRef.current = true;
    setError("");
    const prevJobId = statusJobIdRef.current;
    try {
      const result = await restoreMutation.mutateAsync();
      if (result.id) {
        previousJobIdRef.current = prevJobId;
        setJobId(result.id);
      }
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      submittingActionRef.current = false;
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
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (isKeyboardModality()) {
      document.getElementById("settings-back")?.focus();
    } else {
      panelRef.current?.focus({ preventScroll: true });
    }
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
      if (isKeyboardModality() && previous?.isConnected) {
        previous.focus();
      }
    };
  }, []);

  const localeValue = draft.locale ?? "en_US.UTF-8";
  const browserLangValue = draft.browser_language ?? "en-US";
  const activeKeyboard = draft.keyboard === "native" ? "native" : "mac";
  const activeIdleSuspendMinutes = normalizeIdleSuspendMinutes(draft.idle_suspend_minutes);
  const idleSuspendOptions = useMemo(() => {
    const activeVal = String(activeIdleSuspendMinutes);
    if (IDLE_SUSPEND_OPTIONS.some((opt) => opt.value === activeVal)) {
      return IDLE_SUSPEND_OPTIONS;
    }
    return [
      ...IDLE_SUSPEND_OPTIONS,
      { value: activeVal, label: `${activeIdleSuspendMinutes} 分钟` },
    ];
  }, [activeIdleSuspendMinutes]);
  const showFooter = changed || proxyDirty || resourceDirty || Boolean(status.job?.running);

  const renderNavItem = (id: SettingsSectionId, label: string, Icon: LucideIcon) => {
    const selected = section === id;
    return (
      <button
        type="button"
        key={id}
        className={`relative z-0 flex items-center justify-start w-full h-9 px-3 gap-2.5 border-0 rounded-md text-[13.5px] cursor-[var(--control-cursor,pointer)] transition-colors duration-[80ms] [&_svg]:flex-none ${
          selected
            ? "selected text-strong font-medium [&_svg]:text-accent"
            : "bg-transparent text-muted hover:not-disabled:bg-hover/70 hover:not-disabled:text-strong [&_svg]:text-subtle hover:not-disabled:[&_svg]:text-muted"
        }`}
        aria-current={selected ? "page" : undefined}
        onClick={() => {
          setSearchTarget(null);
          void selectSection(id);
        }}
      >
        {selected && (
          <AnimatedPill layoutId="settings-sidebar-active" className="motion-pill--elevated" />
        )}
        <Icon size={15} strokeWidth={1.55} className="relative z-10" aria-hidden="true" />
        <span className="relative z-10 truncate">{label}</span>
      </button>
    );
  };

  return (
    <SettingsSearchTargetProvider value={searchTarget}>
      <m.section
        ref={panelRef}
        tabIndex={-1}
        className="settings-page fixed inset-0 z-20 flex bg-sidebar text-base outline-none focus:outline-none focus-visible:outline-none"
        aria-label="设置"
        initial={{ opacity: 0, scale: 0.992 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.992 }}
        transition={{ duration: 0.14, ease: MOTION_EASE }}
      >
        <aside className="settings-sidebar w-[264px] flex-[0_0_264px] max-[800px]:w-[216px] max-[800px]:basis-[216px] flex flex-col px-3.5 pb-4 pt-4 select-none overflow-y-auto">
          <button
            id="settings-back"
            type="button"
            aria-label="返回工作台"
            className="back-to-workspace claude-spring-press flex items-center justify-between w-full h-8 px-3 rounded-md border-0 bg-transparent hover:bg-hover/75 text-xs font-medium text-muted hover:text-strong cursor-[var(--control-cursor,pointer)]"
            onClick={() => void close()}
          >
            <span className="inline-flex items-center gap-2">
              <ArrowLeft size={14} strokeWidth={1.6} aria-hidden="true" />
              返回工作台
            </span>
            <kbd className="text-2xs px-1.5 py-0.5 rounded-xs bg-chrome-dark/70 text-subtle font-mono tabular-nums">
              Esc
            </kbd>
          </button>

          <div className="px-3 mt-3.5 mb-3">
            <h1 className="font-serif m-0 text-[21px] leading-[1.2] font-medium tracking-[-0.015em] text-strong">
              设置
            </h1>
          </div>

          <div className="mb-5">
            <SettingsSearch onSelect={(selection) => void handleSearchSelect(selection)} />
          </div>

          <LayoutGroup id="settings-sidebar-nav">
            <nav aria-label="设置导航" className="flex flex-col flex-1 min-h-0">
              <div className="space-y-6">
                {SECTION_GROUPS.map((group) => (
                  <section key={group.id} aria-labelledby={`settings-nav-group-${group.id}`}>
                    <div
                      id={`settings-nav-group-${group.id}`}
                      className="px-3 pb-1.5 text-xs font-medium tracking-[0.02em] text-subtle"
                    >
                      {group.label}
                    </div>
                    <div className="space-y-1">
                      {group.items.map(([id, label, Icon]) => renderNavItem(id, label, Icon))}
                    </div>
                  </section>
                ))}
              </div>

              <div className="mt-auto pt-4 border-t border-ds-hairline/75">
                {renderNavItem("about", "关于", Info)}
              </div>
            </nav>
          </LayoutGroup>
        </aside>

        <div className="settings-main flex-1 min-w-0 min-h-0 flex flex-col pt-2 pr-2 pb-2 pl-0">
          <div className="settings-panel-frame relative flex-1 min-h-0 flex flex-col rounded-xl border border-ds-card-border bg-paper shadow-xs overflow-hidden">
            <div className="h-9 flex-none macos-titlebar-drag" />
            <div
              className="settings-content tn-prose-cjk flex-1 min-w-0 min-h-0 overflow-y-auto [scrollbar-gutter:stable] px-12 pb-16 pt-1 max-[920px]:px-8 max-[640px]:px-5 max-[640px]:pb-10"
              ref={contentRef}
            >
              <AnimatedView
                viewKey={section}
                variant="rise"
                className="settings-section-stage mx-auto w-full max-w-[820px] space-y-8"
              >
                {section === "general" && (
                  <>
                    <SettingsPageHeader title="通用" />

                    <SettingsGroup title="工作区">
                      <SettingsRow label="项目保活" searchId="general.lruLimit">
                        <SettingsSegmented
                          ariaLabel="多项目内存保活上限"
                          value={String(lruLimit) as "1" | "2" | "3"}
                          options={LRU_LIMIT_OPTIONS}
                          onChange={(next) => setLruLimit(Number(next) as IdeLruLimit)}
                        />
                      </SettingsRow>

                      <SettingsRow
                        label="闲置自动休眠"
                        meta="无活动且低负载时自动保存内存状态并休眠"
                        searchId="general.idleSuspend"
                      >
                        <SettingsSegmented
                          ariaLabel="闲置自动休眠"
                          value={String(activeIdleSuspendMinutes)}
                          options={idleSuspendOptions}
                          disabled={busy}
                          onChange={(next) => update("idle_suspend_minutes", Number(next))}
                        />
                      </SettingsRow>
                    </SettingsGroup>

                    <SettingsGroup title="交互与显示">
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

                      <SettingsRow
                        label="锁定标准显示器分辨率（1920×1080）"
                        searchId="general.lockStandardResolution"
                      >
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label="锁定标准显示器分辨率"
                          aria-checked={Boolean(draft.lock_standard_resolution)}
                          checked={Boolean(draft.lock_standard_resolution)}
                          disabled={busy}
                          onChange={(event) =>
                            update("lock_standard_resolution", event.target.checked)
                          }
                          className={SWITCH_BASE}
                        />
                      </SettingsRow>
                    </SettingsGroup>

                    <SettingsCollapsible title="快捷键" searchId="general.shortcuts">
                      <div className="space-y-4">
                        {getVisibleWorkbenchShortcuts().map((group) => (
                          <div key={group.scope} className="space-y-2">
                            <div className="text-2xs font-medium tracking-[0.02em] text-subtle">
                              {group.title}
                            </div>
                            <div className="grid grid-cols-2 max-[560px]:grid-cols-1 gap-2 text-xs">
                              {group.items.map(({ label, keyText }) => (
                                <div
                                  key={`${group.scope}-${label}`}
                                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-md bg-chrome/55 dark:bg-chrome-dark/55 border border-ds-hairline/65 text-ink"
                                >
                                  <span className="text-muted">{label}</span>
                                  <kbd className="px-2 py-0.5 border border-ds-card-border rounded-xs bg-[var(--claude-bg-elevated)] text-2xs font-mono tabular-nums text-strong shadow-xs whitespace-nowrap">
                                    {keyText}
                                  </kbd>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </SettingsCollapsible>
                  </>
                )}

                {section === "appearance" && (
                  <Suspense fallback={<SettingsSectionFallback />}>
                    <AppearanceSettings />
                  </Suspense>
                )}

                {section === "region" && (
                  <>
                    <SettingsPageHeader title="语言与时区" />

                    <SettingsGroup ariaLabel="语言与时区">
                      <SettingsRow label="自动时区" searchId="region.autoTimezone">
                        <div className="flex items-center gap-2.5">
                          {draft.auto_timezone && (
                            <span className="inline-flex items-center gap-2 text-xs text-muted">
                              <span className="tabular-nums font-mono">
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

                      <SettingsRow label="系统时区" searchId="region.timezone" responsiveStack>
                        <div className="flex flex-col items-start @[640px]:items-end gap-1.5 w-full @[640px]:w-auto">
                          <div className="w-full @[640px]:w-[280px] max-w-full">
                            <InlineSelect
                              editable
                              aria-label={draft.auto_timezone ? "将应用的时区" : "系统时区"}
                              value={draft.timezone ?? "Etc/UTC"}
                              disabled={busy || Boolean(draft.auto_timezone)}
                              className="w-full text-sm"
                              popupClassName="timezone-select-popup text-sm overflow-y-auto overflow-x-hidden [&_[role=option]]:min-w-0 [&_[role=option]>span]:min-w-0 [&_[role=option]>span]:truncate"
                              onValueChange={(next) => update("timezone", next)}
                            >
                              {zones.map((zone) => (
                                <option key={zone} value={zone} />
                              ))}
                            </InlineSelect>
                          </div>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <button
                              type="button"
                              className={BTN_QUIET}
                              disabled={busy}
                              onClick={() => {
                                setDraft((prev) => ({
                                  ...prev,
                                  auto_timezone: false,
                                  timezone: "Asia/Singapore",
                                }));
                                setProbeFailed(false);
                                setError("");
                              }}
                            >
                              安全东八区 · 新加坡
                            </button>
                            <button
                              type="button"
                              className={BTN_QUIET}
                              disabled={busy}
                              onClick={() => {
                                setDraft((prev) => ({
                                  ...prev,
                                  auto_timezone: false,
                                  timezone: "Asia/Taipei",
                                }));
                                setProbeFailed(false);
                                setError("");
                              }}
                            >
                              安全东八区 · 台北
                            </button>
                          </div>
                        </div>
                      </SettingsRow>

                      <SettingsRow label="系统语言" searchId="region.locale" responsiveStack>
                        <InlineSelect
                          aria-label="系统语言"
                          value={localeValue}
                          disabled={busy}
                          className="w-full @[640px]:w-[280px] max-w-full text-sm"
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

                      <SettingsRow
                        label="网页语言"
                        searchId="region.browserLanguage"
                        responsiveStack
                      >
                        <InlineSelect
                          aria-label="网页首选语言"
                          value={browserLangValue}
                          disabled={busy}
                          className="w-full @[640px]:w-[280px] max-w-full text-sm"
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

                {section === "claude-accounts" && (
                  <>
                    <SettingsPageHeader title="Claude 账号" />
                    {claudeProfiles ? (
                      <Suspense fallback={<SettingsSectionFallback />}>
                        <ClaudeAccountsPanel
                          store={claudeProfiles}
                          tabs={tabs}
                          onConfirm={onConfirm}
                          running={Boolean(status.vm_running)}
                          environmentBusy={busy}
                          setupProxy={setupProxy}
                          onStartEnvironment={onStartEnvironment}
                          onConfigureProxy={() => {
                            setProxyAutoAdd(true);
                            void selectSection("network");
                          }}
                          activeProviderName={
                            claudeProviders?.state?.active_mode === "provider"
                              ? claudeProviders.state.providers.find(
                                  (item) => item.id === claudeProviders.state?.active_provider_id,
                                )?.name || ""
                              : ""
                          }
                          onOpenProviders={() => void selectSection("providers")}
                          login={async (id) => onLoginClaudeAccount?.(id)}
                        />
                      </Suspense>
                    ) : (
                      <p className="text-sm text-muted m-0">当前上下文未连接账号管理服务。</p>
                    )}
                  </>
                )}

                {section === "providers" && (
                  <Suspense fallback={<SettingsSectionFallback />}>
                    <ProviderStudioPanel
                      store={claudeProviders}
                      setupProxy={setupProxy}
                      vmRunning={Boolean(status.vm_running)}
                      environmentBusy={busy}
                      officialAccountCount={
                        claudeProfiles
                          ? claudeProfiles.accounts === null
                            ? claudeProfiles.detected
                              ? 1
                              : null
                            : claudeProfiles.accounts.filter(
                                (item) =>
                                  !item.archived &&
                                  !item.banned &&
                                  item.status !== "signed_out" &&
                                  item.status !== "pending",
                              ).length + (claudeProfiles.detected ? 1 : 0)
                          : undefined
                      }
                      onStartEnvironment={onStartEnvironment}
                      onConfigureProxy={() => {
                        setProxyAutoAdd(true);
                        void selectSection("network");
                      }}
                      onOpenAccounts={() => void selectSection("claude-accounts")}
                      onConfirm={onConfirm}
                      onNotify={onNotify}
                      onCloseSettings={onClose}
                    />
                  </Suspense>
                )}

                {section === "network" && (
                  <>
                    <SettingsPageHeader title="网络与代理" />

                    {!status.vm_running && setupProxy === true && (
                      <div
                        role="status"
                        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-ds-card-border bg-ds-card px-4 py-3 text-sm text-strong"
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <Globe2
                            size={15}
                            strokeWidth={1.65}
                            className="text-accent shrink-0"
                            aria-hidden="true"
                          />
                          <span>未配置代理</span>
                        </div>
                        {onStartEnvironment && (
                          <button
                            type="button"
                            className={`${BTN_QUIET} min-h-control-md h-8 px-3 text-xs shrink-0`}
                            disabled={busy}
                            onClick={() => void onStartEnvironment()}
                          >
                            <Power size={13} strokeWidth={1.65} aria-hidden="true" />
                            <span>直接启动离线环境</span>
                          </button>
                        )}
                      </div>
                    )}

                    {!status.vm_running && setupProxy === false && (
                      <div
                        role="status"
                        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-success/35 bg-success/10 px-4 py-3 text-sm text-strong"
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <Check
                            size={15}
                            strokeWidth={2}
                            className="text-success shrink-0"
                            aria-hidden="true"
                          />
                          <span>代理已就绪</span>
                        </div>
                        {onStartEnvironment && (
                          <button
                            type="button"
                            className={`${BTN_PRIMARY} min-h-control-md h-8 px-3.5 text-xs shrink-0`}
                            disabled={busy}
                            onClick={() => void onStartEnvironment()}
                          >
                            <Power size={13} strokeWidth={1.65} aria-hidden="true" />
                            <span>立即启动环境</span>
                          </button>
                        )}
                      </div>
                    )}

                    <Suspense fallback={<SettingsSectionFallback />}>
                      <ProxySearchTargetBlock>
                        <ProxySettings
                          hideHeading
                          autoTimezone={Boolean(current.auto_timezone)}
                          autoOpenAddSource={proxyAutoAdd}
                          onAutoOpenHandled={() => setProxyAutoAdd(false)}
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
                          responsiveStack
                        >
                          <div className="flex items-center gap-2 w-full @[640px]:w-[356px] max-w-full">
                            <input
                              id="settings-dns-url"
                              aria-label="加密 DNS"
                              value={draft.dns_url ?? ""}
                              onChange={(e) => update("dns_url", e.target.value)}
                              spellCheck="false"
                              className={`${INPUT_BASE} flex-1 min-w-0 h-8 px-3 text-xs font-mono`}
                            />
                            <button
                              type="button"
                              className={`${BTN_QUIET} h-8 px-3 shrink-0`}
                              disabled={busy}
                              onClick={() => void check()}
                            >
                              {probing ? (
                                <LoaderCircle size={12} className="spin" />
                              ) : (
                                <Globe2 size={12} strokeWidth={1.65} />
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
                            <RotateCcw size={12} strokeWidth={1.65} />
                            恢复上一配置
                          </button>
                        ) : null
                      }
                    />

                    <Suspense fallback={<SettingsSectionFallback />}>
                      <ResourceSettings
                        status={status}
                        onConfirm={onConfirm}
                        onDirtyChange={setResourceDirty}
                      />
                      {(status.local_vm_storage || status.storage_recovery?.required) && (
                        <EnvironmentStorage
                          status={status}
                          setupProxy={setupProxy}
                          onConfigureProxy={() => {
                            setProxyAutoAdd(true);
                            void selectSection("network");
                          }}
                          onStartEnvironment={onStartEnvironment}
                          onConfirm={onConfirm}
                        />
                      )}
                    </Suspense>
                  </>
                )}

                {section === "maintenance" && (
                  <>
                    <SettingsPageHeader title="维护与诊断" />

                    <Suspense fallback={<SettingsSectionFallback />}>
                      {!status.storage_recovery?.required && (
                        <EnvironmentVersions
                          status={status}
                          setupProxy={setupProxy}
                          onConfirm={onConfirm}
                        />
                      )}

                      <section className="settings-group" aria-label="维护与排障工具">
                        <div className="flex items-center justify-between gap-3 px-1 mb-3 min-h-[22px]">
                          <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-muted">
                            清理与诊断
                          </h3>
                        </div>
                        <div className="grid grid-cols-2 max-[680px]:grid-cols-1 gap-4 items-stretch">
                          {!status.storage_recovery?.required && (
                            <div
                              className={
                                cacheExpanded ? "col-span-2 max-[680px]:col-span-1" : "min-w-0"
                              }
                            >
                              <EnvironmentCache
                                status={status}
                                onConfirm={onConfirm}
                                onExpandedChange={setCacheExpanded}
                              />
                            </div>
                          )}
                          <div
                            className={
                              status.storage_recovery?.required || cacheExpanded
                                ? "col-span-2 max-[680px]:col-span-1"
                                : "min-w-0"
                            }
                          >
                            <DiagnosticSettings />
                          </div>
                        </div>
                      </section>
                    </Suspense>
                  </>
                )}

                {section === "about" && (
                  <Suspense fallback={<SettingsSectionFallback />}>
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
              </AnimatedView>
            </div>

            {showFooter && (
              <footer className="settings-footer border-t border-ds-hairline py-3 px-12 max-[920px]:px-8 max-[640px]:px-5 flex items-center gap-2.5 bg-[var(--claude-bg-elevated)]/95 backdrop-blur-sm flex-none">
                <span className="mr-auto text-xs text-muted truncate">
                  {status.job?.running
                    ? status.job.message
                    : changed
                      ? environmentChanged && status.vm_running
                        ? "需重启环境以生效"
                        : "有未保存修改"
                      : proxyDirty
                        ? "代理修改待应用"
                        : "算力配额修改待保存"}
                </span>

                {proxyDirty && !changed && (
                  <button
                    type="button"
                    className={BTN_TEXT}
                    onClick={() =>
                      contentRef.current
                        ?.querySelector(".proxy-apply-bar, .proxy-route")
                        ?.scrollIntoView({ behavior: "smooth", block: "nearest" })
                    }
                  >
                    定位到代理
                  </button>
                )}

                {resourceDirty && !changed && !proxyDirty && (
                  <button
                    type="button"
                    className={BTN_TEXT}
                    onClick={() =>
                      contentRef.current
                        ?.querySelector(".resource-save-bar")
                        ?.scrollIntoView({ behavior: "smooth", block: "nearest" })
                    }
                  >
                    定位到保存栏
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
                    className={`${BTN_PRIMARY} min-h-control-sm h-8 px-3.5 py-1 text-xs font-medium`}
                    disabled={busy}
                    onClick={() => void save()}
                  >
                    {busy ? (
                      <LoaderCircle size={12} className="spin" />
                    ) : (
                      <Check size={12} strokeWidth={1.8} />
                    )}
                    {environmentChanged && status.vm_running ? "保存并重启" : "保存设置"}
                  </button>
                )}
              </footer>
            )}
          </div>
        </div>
      </m.section>
    </SettingsSearchTargetProvider>
  );
}
