import { useMutation } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  Cpu,
  Globe,
  Globe2,
  Info,
  type LucideIcon,
  Palette,
  Plug,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  UsersRound,
  Wrench,
} from "lucide-react";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import type { UseAppUpdatesResult } from "./app-updates";
import type { ClaudeAccountsTabLike, UseClaudeAccountsResult } from "./claude-accounts";
import {
  ToneAlert,
  ToneButton,
  ToneFluidToolbar,
  ToneInput,
  ToneKbd,
  ToneSelect,
  ToneShortcutSheet,
  ToneSkeleton,
  ToneSwitch,
} from "./components/tone";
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
import { VirtualGitIdentityGroup } from "./features/settings/VirtualGitIdentityGroup";
import { isKeyboardModality } from "./focus-modality";
import { InlineSelect } from "./inline-select";
import { AnimatedPill, AnimatedView, LayoutGroup, MOTION_EASE, m } from "./motion";
import { isHostNativeBrowserMode } from "./native-browser";
import { useActiveQueryClient } from "./panel-helpers";
import type { ProxySettingsStatus } from "./proxy-settings";
import { SafetyMessage } from "./safety-message";
import { canonicalExitPolicy } from "./safety-state";
import {
  type ConfirmDialogOptions,
  type ConfirmDialogResult,
  IDE_LRU_LIMIT_UNLIMITED,
  type IdeLruLimit,
  useIdeStore,
  type WorkspaceTab,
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
const BrowserSettingsSection = lazy(() =>
  import("./features/browser/BrowserSettingsSection").then((mod) => ({
    default: mod.BrowserSettingsSection,
  })),
);

export type SettingsSectionId =
  | "general"
  | "appearance"
  | "region"
  | "claude-accounts"
  | "providers"
  | "browser"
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
  auto_browser_language?: boolean;
  exit_policy?: ExitPolicy;
  block_hosting_asn?: boolean;
  clock_12_hour?: boolean;
  balanced_display?: boolean;
  lock_standard_resolution?: boolean;
  idle_suspend_minutes?: number;
  quit_behavior?: "ask" | "stop" | "keep" | (string & {});
  notify_waiting_permission?: boolean;
  notify_completed?: boolean;
  auto_start_environment?: boolean;
  default_ide_mode?: "pure" | "ide" | (string & {});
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
  browser_mode?: "host-native" | "vnc" | (string & {});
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
  onStopEnvironment?: () => void | Promise<void>;
  claudeProfiles?: UseClaudeAccountsResult;
  claudeProviders?: UseClaudeProvidersResult;
  appUpdates?: UseAppUpdatesResult;
  globalPaletteActive?: boolean;
  tabs?: ClaudeAccountsTabLike[];
  browserTabs?: readonly WorkspaceTab[];
  onBrowserSaved?: (next: { browser_home_url: string; [key: string]: unknown }) => void;
  onBrowserInternal?: (mode: string, id?: string) => Promise<unknown> | unknown;
  onBrowserOpenPage?: (page: {
    url?: string;
    kind?: string;
    id?: string;
  }) => Promise<unknown> | unknown;
  onLoginClaudeAccount?: (id?: string) => Promise<unknown>;
  onNotify?: (message: string) => void;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  initialSection?: SettingsSectionId | (string & {});
  initialIntent?: string;
  navigationSeq?: number;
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
      ["appearance", "外观与字体", Palette],
      ["region", "语言与时区", Globe],
    ],
  },
  {
    id: "environment",
    label: "隔离环境",
    items: [
      ["claude-accounts", "Claude 账号", UsersRound],
      ["providers", "模型供应商", Plug],
      ["browser", "浏览器", Globe2],
      ["network", "网络与代理", Shield],
      ["resources", "资源与存储", Cpu],
      ["maintenance", "维护与诊断", Wrench],
    ],
  },
];

type LruLimitOptionValue = `${IdeLruLimit}`;

const LRU_LIMIT_OPTIONS: ReadonlyArray<{ value: LruLimitOptionValue; label: string }> = [
  { value: "1", label: "1 个" },
  { value: "2", label: "2 个" },
  { value: "3", label: "3 个" },
  { value: "5", label: "5 个" },
  { value: "8", label: "8 个" },
  { value: `${IDE_LRU_LIMIT_UNLIMITED}`, label: "不限" },
];

const LRU_LIMIT_DESCRIPTIONS: Record<IdeLruLimit, string> = {
  1: "仅保留当前项目，切换时重载",
  2: "默认 · 保留 2 个项目，切回免重载",
  3: "同时保留 3 个项目，切回免重载",
  5: "同时保留 5 个项目，内存占用较高",
  8: "同时保留 8 个项目，适合大内存",
  0: "不回收已打开项目，持续占用内存",
};

const IDLE_SUSPEND_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "0", label: "关闭" },
  { value: "15", label: "15 分钟" },
  { value: "30", label: "30 分钟" },
  { value: "60", label: "60 分钟" },
  { value: "120", label: "120 分钟" },
];

const DEFAULT_IDE_MODE_OPTIONS: ReadonlyArray<{ value: "pure" | "ide"; label: string }> = [
  { value: "pure", label: "纯净对话" },
  { value: "ide", label: "完整 IDE" },
];

const QUIT_BEHAVIOR_OPTIONS: ReadonlyArray<{ value: "ask" | "stop" | "keep"; label: string }> = [
  { value: "ask", label: "每次询问" },
  { value: "stop", label: "停止环境并退出" },
  { value: "keep", label: "保留运行并退出" },
];

const DOH_PRESETS: ReadonlyArray<{ label: string; url: string }> = [
  { label: "Cloudflare", url: "https://1.1.1.1/dns-query" },
  { label: "Google", url: "https://dns.google/dns-query" },
  { label: "Quad9", url: "https://dns.quad9.net/dns-query" },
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
      { label: "页内查找", keyText: "⌘F" },
      { label: "刷新当前网页", keyText: "⌘R" },
      { label: "关闭当前网页", keyText: "⌘W" },
      { label: "网页开发者工具", keyText: "⌥⌘I" },
    ],
  },
];

/** Returns workbench shortcut groups for macOS. */
export function getVisibleWorkbenchShortcuts() {
  return WORKBENCH_SHORTCUT_GROUPS;
}

const WORKBENCH_SHORTCUT_SHEET_ITEMS: ReadonlyArray<{
  id: string;
  keys: string;
  label: string;
  group: string;
}> = [
  { id: "wb-settings", keys: "mod+,", label: "打开 / 关闭设置", group: "通用" },
  { id: "wb-search", keys: "mod+k", label: "搜索设置", group: "通用" },
  { id: "wb-sidebar", keys: "mod+b", label: "显示 / 隐藏侧栏", group: "通用" },
  { id: "wb-open", keys: "mod+o", label: "打开项目", group: "通用" },
  { id: "wb-zoom", keys: "mod+0", label: "缩放（放大 / 缩小 / 重置）", group: "通用" },
  { id: "wb-close-win", keys: "shift+mod+w", label: "关闭窗口（保留环境）", group: "通用" },
  { id: "wb-reload-ui", keys: "alt+mod+r", label: "重载应用界面", group: "通用" },
  { id: "wb-new-chat", keys: "mod+n", label: "新建对话", group: "工作区与内置终端" },
  {
    id: "wb-toggle-ide",
    keys: "mod+shift+e",
    label: "切换完整 IDE / 纯净对话",
    group: "工作区与内置终端",
  },
  { id: "wb-terminal", keys: "mod+j", label: "显示 / 隐藏内置终端", group: "工作区与内置终端" },
  { id: "wb-new-term", keys: "mod+shift+enter", label: "新建内置终端", group: "工作区与内置终端" },
  { id: "wb-browser-tab", keys: "mod+t", label: "新建网页", group: "隔离浏览器抽屉" },
  { id: "wb-browser-incog", keys: "mod+shift+n", label: "新建无痕网页", group: "隔离浏览器抽屉" },
  { id: "wb-browser-url", keys: "mod+l", label: "聚焦地址栏", group: "隔离浏览器抽屉" },
  { id: "wb-browser-find", keys: "mod+f", label: "页内查找", group: "隔离浏览器抽屉" },
  { id: "wb-browser-reload", keys: "mod+r", label: "刷新当前网页", group: "隔离浏览器抽屉" },
  { id: "wb-browser-close", keys: "mod+w", label: "关闭当前网页", group: "隔离浏览器抽屉" },
  {
    id: "wb-browser-devtools",
    keys: "alt+mod+i",
    label: "网页开发者工具",
    group: "隔离浏览器抽屉",
  },
];

function SettingsSectionFallback() {
  return (
    <div role="status" className="space-y-5 py-2" aria-busy="true" aria-label="正在加载设置模块">
      <ToneSkeleton className="h-7 w-40" rounded="md" />
      <div className="tone-card space-y-3.5 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-5">
        <ToneSkeleton className="h-4 w-1/3" rounded="sm" />
        <ToneSkeleton className="h-9 w-full" rounded="md" />
        <ToneSkeleton className="h-9 w-5/6" rounded="md" />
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
    case "browser":
    case "browser-settings":
      return "browser";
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

function normalizeQuitBehavior(value: unknown): "ask" | "stop" | "keep" {
  return value === "stop" || value === "keep" ? value : "ask";
}

function normalizeDefaultIdeMode(value: unknown): "pure" | "ide" {
  return value === "ide" ? "ide" : "pure";
}

function serializeSettingsValues(values: SettingsValues): string {
  return JSON.stringify({
    ...values,
    idle_suspend_minutes: normalizeIdleSuspendMinutes(values.idle_suspend_minutes),
    quit_behavior: normalizeQuitBehavior(values.quit_behavior),
    default_ide_mode: normalizeDefaultIdeMode(values.default_ide_mode),
    notify_waiting_permission: values.notify_waiting_permission !== false,
    notify_completed: values.notify_completed !== false,
    auto_start_environment: Boolean(values.auto_start_environment),
    auto_browser_language: Boolean(values.auto_browser_language),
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
      className={
        highlighted
          ? "rounded-[var(--tone-radius-lg)] ring-1 ring-[var(--tone-accent)]/35"
          : undefined
      }
    >
      {children}
    </div>
  );
}

interface SettingsSidebarProps {
  section: SettingsSectionId;
  hostNativeBrowser: boolean;
  globalPaletteActive: boolean;
  onClose: () => void;
  onSelectSection: (id: SettingsSectionId) => void;
  onSearchSelect: (selection: SettingsSearchSelection) => void;
}

const SettingsSidebar = memo(function SettingsSidebar({
  section,
  hostNativeBrowser,
  globalPaletteActive,
  onClose,
  onSelectSection,
  onSearchSelect,
}: SettingsSidebarProps) {
  const renderNavItem = (id: SettingsSectionId, label: string, Icon: LucideIcon) => {
    const selected = section === id;
    return (
      <div key={id} className="relative">
        {selected && (
          <AnimatedPill
            layoutId="settings-sidebar-active"
            className="motion-pill--subtle !z-0 !rounded-[var(--tone-radius-md)]"
          />
        )}
        <ToneButton
          type="button"
          variant="ghost"
          size="sm"
          className={`tone-nav-item relative z-10 h-9 w-full justify-start gap-2.5 rounded-[var(--tone-radius-md)] border-0 border-transparent bg-transparent px-3 text-[13.5px] shadow-none [&_svg]:flex-none ${
            selected
              ? "selected font-medium text-[var(--tone-ink)] hover:bg-transparent [&_svg]:text-[var(--tone-accent-ink)]"
              : "font-normal text-[var(--tone-ink-muted)] hover:not-disabled:bg-[var(--tone-bg-hover)] hover:not-disabled:text-[var(--tone-ink)] [&_svg]:text-[var(--tone-ink-faint)] hover:not-disabled:[&_svg]:text-[var(--tone-ink-muted)]"
          }`}
          aria-current={selected ? "page" : undefined}
          onClick={() => onSelectSection(id)}
        >
          <Icon size={15} strokeWidth={1.5} aria-hidden="true" />
          <span className="truncate">{label}</span>
        </ToneButton>
      </div>
    );
  };

  return (
    <aside className="settings-sidebar tone-scrollbar flex w-[248px] flex-[0_0_248px] flex-col overflow-y-auto border-r border-[var(--tone-rail)] bg-[var(--tone-bg-sidebar)] px-3.5 pt-4 pb-4 select-none max-[800px]:w-[212px] max-[800px]:basis-[212px]">
      <div className="sticky top-0 z-10 -mx-1 bg-transparent px-1 pb-3">
        <ToneButton
          id="settings-back"
          type="button"
          variant="ghost"
          size="sm"
          aria-label="返回工作台"
          className="back-to-workspace h-8 w-full justify-between rounded-[var(--tone-radius-md)] border-0 border-transparent bg-transparent px-3 text-xs font-medium text-[var(--tone-ink-muted)] shadow-none hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
          onClick={onClose}
        >
          <span className="inline-flex items-center gap-2">
            <ArrowLeft size={14} strokeWidth={1.5} aria-hidden="true" />
            返回工作台
          </span>
          <ToneKbd>Esc</ToneKbd>
        </ToneButton>

        <div className="mt-3 mb-2.5 px-3">
          <h1 className="m-0 text-[21px] leading-[1.28] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            设置
          </h1>
        </div>

        <SettingsSearch
          hostNativeBrowser={hostNativeBrowser}
          globalPaletteActive={globalPaletteActive}
          onSelect={onSearchSelect}
        />
      </div>

      <LayoutGroup id="settings-sidebar-nav">
        <nav aria-label="设置导航" className="mt-2 flex min-h-0 flex-1 flex-col">
          <div className="space-y-6">
            {SECTION_GROUPS.map((group) => (
              <section key={group.id} aria-labelledby={`settings-nav-group-${group.id}`}>
                <div
                  id={`settings-nav-group-${group.id}`}
                  className="px-3 pb-1.5 text-xs font-medium tracking-[0.02em] text-[var(--tone-ink-faint)]"
                >
                  {group.label}
                </div>
                <div className="space-y-1">
                  {group.items.map(([id, label, Icon]) => renderNavItem(id, label, Icon))}
                </div>
              </section>
            ))}
          </div>

          <div className="mt-auto border-t border-[var(--tone-border-subtle)] pt-4">
            {renderNavItem("about", "关于", Info)}
          </div>
        </nav>
      </LayoutGroup>
    </aside>
  );
});

/** Full-screen workspace, appearance, region, network, resources, and maintenance settings overlay. */
export function SettingsPanel({
  current,
  status,
  setupProxy,
  autoOpenAddSource = false,
  onStartEnvironment,
  onStopEnvironment,
  claudeProfiles,
  claudeProviders,
  appUpdates,
  globalPaletteActive = false,
  tabs = [],
  browserTabs = [],
  onBrowserSaved,
  onBrowserInternal,
  onBrowserOpenPage,
  onLoginClaudeAccount,
  onNotify,
  onClose,
  onSaved,
  onConfirm,
  initialSection = "general",
  initialIntent = "",
  navigationSeq,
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
  const statusRef = useRef(status);
  statusRef.current = status;
  const prevNavRef = useRef({
    section: initialSection,
    intent: initialIntent,
    seq: navigationSeq,
  });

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
    const isDraftAlreadyMatched = draftSnapshot === currentSnapshot;
    if (isDraftClean || isDraftAlreadyMatched || syncOnNextCurrentRef.current) {
      syncOnNextCurrentRef.current = false;
      lastSyncedSnapshotRef.current = currentSnapshot;
      if (!isDraftAlreadyMatched) {
        setDraft({ ...current });
      }
    }
  }, [current, currentSnapshot, draftSnapshot]);

  const environmentChanged = (
    [
      "dns_url",
      "timezone",
      "locale",
      "browser_language",
      "auto_timezone",
      "auto_browser_language",
    ] as const
  ).some((key) => Boolean(draft[key]) !== Boolean(current[key]) || draft[key] !== current[key]);

  const busy =
    Boolean(status.job?.running) ||
    Boolean(status.storage_recovery?.required) ||
    probing ||
    submitting ||
    Boolean(jobId);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const update = useCallback(<K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => {
    syncOnNextCurrentRef.current = false;
    setDraft((prev) => ({ ...prev, [key]: value }));
    if (key === "dns_url") setProbe(null);
    setError("");
  }, []);

  const resetDraft = useCallback(() => {
    lastSyncedSnapshotRef.current = currentSnapshot;
    syncOnNextCurrentRef.current = false;
    setDraft({ ...current });
    setProbe(null);
    setProbeFailed(false);
    setError("");
  }, [current, currentSnapshot]);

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
    if (nextId !== section) {
      setProxyDirty(false);
      setResourceDirty(false);
    }
    setSection(nextId);
    return true;
  };
  const selectSectionRef = useRef(selectSection);
  selectSectionRef.current = selectSection;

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
      if (draft.auto_timezone && result.timezone) {
        setDraft((prev) => ({ ...prev, timezone: result.timezone }));
      }
      if (draft.auto_browser_language && result.suggested_browser_language) {
        setDraft((prev) => ({
          ...prev,
          browser_language: result.suggested_browser_language,
        }));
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
  const [searchTarget, setSearchTarget] = useState<string | null>(() =>
    initialIntent?.includes(".") ? initialIntent : null,
  );
  const searchTimerRef = useRef<number | null>(null);

  const initialMountIntentRef = useRef(initialIntent);
  useEffect(() => {
    if (initialMountIntentRef.current?.includes(".")) {
      searchTimerRef.current = window.setTimeout(() => {
        setSearchTarget(null);
      }, 2200);
    }
    return () => {
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const prev = prevNavRef.current;
    const seqChanged = navigationSeq !== undefined && prev.seq !== navigationSeq;
    const sectionChanged = prev.section !== initialSection;
    const intentChanged = prev.intent !== initialIntent;
    if (!seqChanged && !sectionChanged && !intentChanged) return undefined;
    prevNavRef.current = { section: initialSection, intent: initialIntent, seq: navigationSeq };

    const targetSection = resolveInitialSection(initialSection, statusRef.current);
    const nextTarget = initialIntent?.includes(".") ? initialIntent : null;
    let canceled = false;

    void (async () => {
      if (nextTarget) skipScrollTopRef.current = true;
      const moved = await selectSectionRef.current(targetSection);
      if (canceled || !moved) {
        skipScrollTopRef.current = false;
        return;
      }
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
      if (nextTarget) {
        setSearchTarget(nextTarget);
        searchTimerRef.current = window.setTimeout(() => {
          setSearchTarget(null);
        }, 2200);
      } else {
        setSearchTarget(null);
      }
    })();

    return () => {
      canceled = true;
    };
  }, [initialSection, initialIntent, navigationSeq]);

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
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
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
  const activeQuitBehavior = normalizeQuitBehavior(draft.quit_behavior);
  const activeDefaultIdeMode = normalizeDefaultIdeMode(draft.default_ide_mode);
  const notifyWaitingPermission = draft.notify_waiting_permission !== false;
  const notifyCompleted = draft.notify_completed !== false;
  const hostNativeBrowser = isHostNativeBrowserMode(status);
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
  const [shortcutSheetOpen, setShortcutSheetOpen] = useState(false);

  const handleSidebarClose = useCallback(() => {
    void closeRef.current();
  }, []);

  const handleSidebarSelect = useCallback((id: SettingsSectionId) => {
    setSearchTarget(null);
    void selectSectionRef.current(id);
  }, []);

  const handleSearchSelectRef = useRef(handleSearchSelect);
  handleSearchSelectRef.current = handleSearchSelect;
  const handleSidebarSearch = useCallback((selection: SettingsSearchSelection) => {
    void handleSearchSelectRef.current(selection);
  }, []);

  return (
    <SettingsSearchTargetProvider value={searchTarget}>
      <m.section
        ref={panelRef}
        tabIndex={-1}
        className="settings-page fixed inset-0 z-[var(--tone-z-sticky)] flex min-h-dvh bg-[var(--tone-bg)] text-base text-[var(--tone-ink)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tone-accent)]/40 focus-visible:ring-inset"
        aria-label="设置"
        initial={{ opacity: 0, scale: 0.992 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.992 }}
        transition={{ duration: 0.14, ease: MOTION_EASE }}
      >
        <SettingsSidebar
          section={section}
          hostNativeBrowser={hostNativeBrowser}
          globalPaletteActive={globalPaletteActive}
          onClose={handleSidebarClose}
          onSelectSection={handleSidebarSelect}
          onSearchSelect={handleSidebarSearch}
        />

        <div className="settings-main flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="settings-panel-frame relative flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="macos-titlebar-drag absolute inset-x-0 top-0 z-tone-header h-9" />
            <div
              className="settings-content tn-prose-cjk tone-scrollbar min-h-0 min-w-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto px-12 pt-[48px] pb-20 max-[920px]:px-8 max-[640px]:px-5 max-[640px]:pb-16"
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
                      <SettingsRow
                        label="默认工作区视图"
                        meta="打开项目时的默认布局，按 ⌘⇧E 可随时切换"
                        searchId="general.defaultIdeMode"
                      >
                        <SettingsSegmented
                          ariaLabel="默认工作区视图"
                          value={activeDefaultIdeMode}
                          options={DEFAULT_IDE_MODE_OPTIONS}
                          disabled={busy}
                          onChange={(next) => update("default_ide_mode", next)}
                        />
                      </SettingsRow>

                      <SettingsRow
                        label="同时驻留项目"
                        meta={LRU_LIMIT_DESCRIPTIONS[lruLimit]}
                        searchId="general.lruLimit"
                        responsiveStack
                      >
                        <SettingsSegmented
                          ariaLabel="同时驻留项目数量"
                          value={String(lruLimit) as LruLimitOptionValue}
                          options={LRU_LIMIT_OPTIONS}
                          onChange={(next) => setLruLimit(Number(next) as IdeLruLimit)}
                        />
                      </SettingsRow>

                      <SettingsRow
                        label="闲置自动休眠"
                        meta="无活跃任务达到时长后自动休眠释放内存"
                        searchId="general.idleSuspend"
                        responsiveStack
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

                    <SettingsGroup title="应用行为与通知">
                      <SettingsRow
                        label="退出应用默认行为"
                        meta="按 ⌘Q 退出时对隔离环境的处理方式"
                        searchId="general.quitBehavior"
                        responsiveStack
                      >
                        <SettingsSegmented
                          ariaLabel="退出应用默认行为"
                          value={activeQuitBehavior}
                          options={QUIT_BEHAVIOR_OPTIONS}
                          disabled={busy}
                          onChange={(next) => update("quit_behavior", next)}
                        />
                      </SettingsRow>

                      <SettingsRow label="启动时自动拉起环境" searchId="general.autoStart">
                        <ToneSwitch
                          ariaLabel="启动时自动拉起环境"
                          checked={Boolean(draft.auto_start_environment)}
                          disabled={busy}
                          onCheckedChange={(checked) => update("auto_start_environment", checked)}
                        />
                      </SettingsRow>

                      <SettingsRow
                        label="Claude 等待确认通知"
                        meta="后台请求工具权限时发送系统通知"
                        searchId="general.notifyWaiting"
                      >
                        <ToneSwitch
                          ariaLabel="Claude 等待确认通知"
                          checked={notifyWaitingPermission}
                          disabled={busy}
                          onCheckedChange={(checked) =>
                            update("notify_waiting_permission", checked)
                          }
                        />
                      </SettingsRow>

                      <SettingsRow
                        label="Claude 回复完成通知"
                        meta="后台完成回复时发送系统通知"
                        searchId="general.notifyCompleted"
                      >
                        <ToneSwitch
                          ariaLabel="Claude 回复完成通知"
                          checked={notifyCompleted}
                          disabled={busy}
                          onCheckedChange={(checked) => update("notify_completed", checked)}
                        />
                      </SettingsRow>
                    </SettingsGroup>

                    <SettingsGroup title="交互与显示">
                      <SettingsRow label="时间格式" searchId="general.clockFormat">
                        <SettingsSegmented
                          ariaLabel="时间显示格式"
                          value={draft.clock_12_hour ? "12" : "24"}
                          options={CLOCK_FORMAT_OPTIONS}
                          disabled={busy}
                          onChange={(next) => update("clock_12_hour", next === "12")}
                        />
                      </SettingsRow>

                      {!hostNativeBrowser && (
                        <SettingsRow
                          label="键盘映射"
                          meta="在 VNC 浏览器中将 Command 映射为 Linux 快捷键"
                          searchId="general.keyboard"
                        >
                          <SettingsSegmented
                            ariaLabel="键盘映射"
                            value={activeKeyboard}
                            options={KEYBOARD_OPTIONS}
                            disabled={busy}
                            onChange={(next) => update("keyboard", next)}
                          />
                        </SettingsRow>
                      )}

                      {!hostNativeBrowser && typeof current.balanced_display === "boolean" && (
                        <SettingsRow
                          label="优先流畅"
                          meta="自动平衡 VNC 画面清晰度与帧率"
                          searchId="general.balancedDisplay"
                        >
                          <ToneSwitch
                            ariaLabel="优先流畅"
                            checked={Boolean(draft.balanced_display)}
                            disabled={busy}
                            onCheckedChange={(checked) => update("balanced_display", checked)}
                          />
                        </SettingsRow>
                      )}

                      {!hostNativeBrowser && (
                        <SettingsRow
                          label="锁定标准显示器分辨率（1920×1080）"
                          meta="固定 VNC 分辨率以减少页面指纹差异"
                          searchId="general.lockStandardResolution"
                        >
                          <ToneSwitch
                            ariaLabel="锁定标准显示器分辨率"
                            checked={Boolean(draft.lock_standard_resolution)}
                            disabled={busy}
                            onCheckedChange={(checked) =>
                              update("lock_standard_resolution", checked)
                            }
                          />
                        </SettingsRow>
                      )}
                    </SettingsGroup>

                    <SettingsCollapsible title="快捷键" searchId="general.shortcuts">
                      <div className="space-y-4">
                        <div className="flex justify-end">
                          <ToneButton
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => setShortcutSheetOpen(true)}
                          >
                            打开速查表
                          </ToneButton>
                        </div>
                        {getVisibleWorkbenchShortcuts().map((group) => (
                          <div key={group.scope} className="space-y-2">
                            <div className="text-xs font-medium tracking-[0.02em] text-[var(--tone-ink-faint)]">
                              {group.title}
                            </div>
                            <div className="grid grid-cols-2 gap-2 text-xs max-[560px]:grid-cols-1">
                              {group.items.map(({ label, keyText }) => (
                                <div
                                  key={`${group.scope}-${label}`}
                                  className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-[var(--tone-ink)]"
                                >
                                  <span className="text-[var(--tone-ink-muted)]">{label}</span>
                                  <ToneKbd>{keyText}</ToneKbd>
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
                      <SettingsRow
                        label="自动时区"
                        meta="跟随代理出口所在地自动同步时区"
                        searchId="region.autoTimezone"
                      >
                        <div className="flex items-center gap-2.5">
                          {draft.auto_timezone && (
                            <span className="inline-flex items-center gap-1.5 text-xs text-[var(--tone-ink-muted)]">
                              <span className="tone-tabular font-mono tabular-nums">
                                {probe ? probe.timezone : "未检测"}
                              </span>
                              <ToneButton
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => void check()}
                                disabled={busy}
                              >
                                检测
                              </ToneButton>
                            </span>
                          )}
                          <ToneSwitch
                            ariaLabel="自动时区"
                            checked={Boolean(draft.auto_timezone)}
                            disabled={busy}
                            onCheckedChange={(checked) => update("auto_timezone", checked)}
                          />
                        </div>
                      </SettingsRow>

                      <SettingsRow
                        label="系统时区"
                        meta="安全东八区（新加坡 / 台北）与北京时间同区"
                        searchId="region.timezone"
                        responsiveStack
                      >
                        <div className="flex w-full flex-col items-start gap-1.5 @[640px]:w-auto @[640px]:items-end">
                          <div className="w-full max-w-full @[640px]:w-[280px]">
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
                          <div className="flex flex-wrap items-center gap-1">
                            <ToneButton
                              type="button"
                              size="xs"
                              variant="ghost"
                              className={`h-6 rounded-full px-2.5 text-xs ${
                                !draft.auto_timezone && draft.timezone === "Asia/Singapore"
                                  ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                                  : ""
                              }`}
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
                            </ToneButton>
                            <ToneButton
                              type="button"
                              size="xs"
                              variant="ghost"
                              className={`h-6 rounded-full px-2.5 text-xs ${
                                !draft.auto_timezone && draft.timezone === "Asia/Taipei"
                                  ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                                  : ""
                              }`}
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
                            </ToneButton>
                          </div>
                        </div>
                      </SettingsRow>

                      <SettingsRow
                        label="系统语言"
                        meta="仅影响隔离环境内终端语言（LC_ALL）"
                        searchId="region.locale"
                        responsiveStack
                      >
                        <ToneSelect
                          size="sm"
                          mobileSheet={false}
                          ariaLabel="系统语言"
                          value={localeValue}
                          disabled={busy}
                          className="w-full max-w-full @[640px]:w-[280px]"
                          triggerClassName="text-sm"
                          options={[
                            ...PRESET_LOCALES.map(([value, label]) => ({ value, label })),
                            ...(!PRESET_LOCALES.some(([value]) => value === localeValue)
                              ? [{ value: localeValue, label: localeValue }]
                              : []),
                          ]}
                          onValueChange={(next) => update("locale", next)}
                        />
                      </SettingsRow>

                      <SettingsRow
                        label="网页语言"
                        meta="隔离浏览器发送给网站的 Accept-Language"
                        searchId="region.browserLanguage"
                        responsiveStack
                      >
                        <div className="flex w-full flex-col items-start gap-1.5 @[640px]:w-auto @[640px]:items-end">
                          <ToneSelect
                            size="sm"
                            mobileSheet={false}
                            ariaLabel="网页首选语言"
                            value={browserLangValue}
                            disabled={busy || Boolean(draft.auto_browser_language)}
                            className="w-full max-w-full @[640px]:w-[280px]"
                            triggerClassName="text-sm"
                            options={[
                              ...PRESET_BROWSER_LANGUAGES.map(([value, label]) => ({
                                value,
                                label,
                              })),
                              ...(!PRESET_BROWSER_LANGUAGES.some(
                                ([value]) => value === browserLangValue,
                              )
                                ? [{ value: browserLangValue, label: browserLangValue }]
                                : []),
                            ]}
                            onValueChange={(next) => update("browser_language", next)}
                          />
                          {currentLoc?.suggested_browser_language &&
                            currentLoc.suggested_browser_language !== browserLangValue &&
                            !draft.auto_browser_language && (
                              <ToneButton
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                onClick={() =>
                                  update(
                                    "browser_language",
                                    currentLoc.suggested_browser_language || "en-US",
                                  )
                                }
                              >
                                采用出口推荐（{currentLoc.suggested_browser_language}）
                              </ToneButton>
                            )}
                        </div>
                      </SettingsRow>

                      <SettingsRow
                        label="自动同步网页语言"
                        meta="切换代理出口时自动匹配地区语言"
                        searchId="region.autoBrowserLanguage"
                      >
                        <ToneSwitch
                          ariaLabel="自动同步网页语言"
                          checked={Boolean(draft.auto_browser_language)}
                          disabled={busy}
                          onCheckedChange={(checked) => update("auto_browser_language", checked)}
                        />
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
                      <p className="m-0 text-sm text-[var(--tone-ink-muted)]">
                        当前上下文未连接账号管理服务。
                      </p>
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

                {section === "browser" && (
                  <Suspense fallback={<SettingsSectionFallback />}>
                    <BrowserSettingsSection
                      currentHome={current.browser_home_url}
                      tabs={browserTabs}
                      ready={Boolean(status.ready)}
                      onSaved={(next) => {
                        onBrowserSaved?.(next);
                        void onSaved();
                      }}
                      onInternal={async (mode, id) => {
                        onClose();
                        await onBrowserInternal?.(mode, id);
                      }}
                      onOpenPage={async (page) => {
                        onClose();
                        await onBrowserOpenPage?.(page);
                      }}
                      onConfirm={async (options) => (await onConfirm(options)) === true}
                    />
                  </Suspense>
                )}

                {section === "network" && (
                  <>
                    <SettingsPageHeader title="网络与代理" />

                    <Suspense fallback={<SettingsSectionFallback />}>
                      <ProxySearchTargetBlock>
                        <ProxySettings
                          hideHeading
                          setupProxy={setupProxy}
                          environmentBusy={busy}
                          onStartEnvironment={onStartEnvironment}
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

                    <fieldset disabled={busy} className="m-0 min-w-0 border-0 p-0">
                      <SettingsGroup title="DNS 与出口" ariaLabel="IP 变化规则">
                        <SettingsRow
                          label="加密 DNS"
                          meta="环境内 DNS 查询均经代理转发至此 DoH 地址"
                          htmlFor="settings-dns-url"
                          searchId="network.dnsUrl"
                          responsiveStack
                        >
                          <div className="flex w-full max-w-full flex-col items-start gap-1.5 @[640px]:w-[356px] @[640px]:items-end">
                            <ToneInput
                              id="settings-dns-url"
                              size="sm"
                              aria-label="加密 DNS"
                              value={draft.dns_url ?? ""}
                              onChange={(e) => update("dns_url", e.target.value)}
                              spellCheck={false}
                              className="w-full font-mono text-xs"
                            />
                            <div className="flex flex-wrap items-center gap-1">
                              {DOH_PRESETS.map((preset) => {
                                const active = (draft.dns_url ?? "").trim() === preset.url;
                                return (
                                  <ToneButton
                                    key={preset.label}
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    className={`h-6 rounded-full px-2.5 text-xs ${
                                      active
                                        ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                                        : ""
                                    }`}
                                    disabled={busy}
                                    onClick={() => update("dns_url", preset.url)}
                                  >
                                    {preset.label}
                                  </ToneButton>
                                );
                              })}
                            </div>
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

                        <SettingsRow
                          label="拦截机房 / VPN 出口"
                          meta="开启后仅放行住宅或非机房原生 IP；普通机房 / 云服务器节点将被直接拦截断网"
                          searchId="network.blockHostingAsn"
                        >
                          <ToneSwitch
                            ariaLabel="拦截机房 / VPN 出口"
                            checked={Boolean(draft.block_hosting_asn)}
                            disabled={busy}
                            onCheckedChange={(checked) => update("block_hosting_asn", checked)}
                          />
                        </SettingsRow>
                      </SettingsGroup>
                    </fieldset>

                    <VirtualGitIdentityGroup
                      ready={Boolean(status.ready)}
                      disabled={busy}
                      onNotify={onNotify}
                    />
                  </>
                )}

                {section === "resources" && (
                  <>
                    <SettingsPageHeader title="资源与存储" />

                    <Suspense fallback={<SettingsSectionFallback />}>
                      <ResourceSettings
                        status={status}
                        onConfirm={onConfirm}
                        onStopEnvironment={onStopEnvironment}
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
                        <div className="mb-3 flex min-h-[22px] items-center justify-between gap-3 px-1">
                          <h3 className="m-0 text-[length:var(--tone-text-caption)] leading-[1.35] font-medium text-[var(--tone-ink-muted)]">
                            清理与诊断
                          </h3>
                        </div>
                        <div className="grid grid-cols-2 items-stretch gap-4 max-[680px]:grid-cols-1">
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
                      <SettingsGroup title="配置回退" ariaLabel="配置回退">
                        <SettingsRow
                          label="恢复上一份环境配置"
                          meta={
                            status.can_restore
                              ? "回退至上次保存前的网络与地区配置，不影响项目与账号"
                              : "暂无可恢复的历史备份"
                          }
                          searchId="maintenance.restore"
                          responsiveStack
                        >
                          <ToneButton
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busy || !status.can_restore}
                            onClick={() => void restoreConfig()}
                          >
                            <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
                            恢复上一配置
                          </ToneButton>
                        </SettingsRow>
                      </SettingsGroup>
                    </Suspense>
                  </>
                )}

                {section === "about" && (
                  <Suspense fallback={<SettingsSectionFallback />}>
                    <AboutSettings appUpdates={appUpdates} />
                  </Suspense>
                )}

                {error && (
                  <ToneAlert
                    tone="destructive"
                    role="alert"
                    action={
                      probeFailed && draft.auto_timezone ? (
                        <ToneButton
                          type="button"
                          size="xs"
                          variant="ghost"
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
                        </ToneButton>
                      ) : undefined
                    }
                  >
                    <SafetyMessage message={error} />
                  </ToneAlert>
                )}
              </AnimatedView>
            </div>

            <ToneFluidToolbar
              open={showFooter}
              ariaLabel="未保存修改操作栏"
              className="settings-footer absolute bottom-3 left-1/2 z-[var(--tone-z-dock)] max-w-[calc(100%-32px)] -translate-x-1/2"
            >
              <span className="truncate px-1.5 text-xs text-[var(--tone-ink-muted)]">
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
                <ToneButton
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="rounded-full"
                  onClick={() =>
                    contentRef.current
                      ?.querySelector(".proxy-apply-bar, .proxy-route")
                      ?.scrollIntoView({ behavior: "smooth", block: "nearest" })
                  }
                >
                  定位到代理
                </ToneButton>
              )}

              {resourceDirty && !changed && !proxyDirty && (
                <ToneButton
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="rounded-full"
                  onClick={() =>
                    contentRef.current
                      ?.querySelector(".resource-save-bar")
                      ?.scrollIntoView({ behavior: "smooth", block: "nearest" })
                  }
                >
                  定位到保存栏
                </ToneButton>
              )}

              {changed && !busy && (
                <ToneButton
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="rounded-full"
                  onClick={resetDraft}
                >
                  放弃
                </ToneButton>
              )}

              {changed && (
                <ToneButton
                  type="button"
                  size="sm"
                  variant="primary"
                  loading={busy}
                  disabled={busy}
                  className="h-7 min-h-control-sm rounded-full px-3.5 py-1 text-xs font-medium"
                  onClick={() => void save()}
                >
                  <Check size={12} strokeWidth={1.5} />
                  {environmentChanged && status.vm_running ? "保存并重启" : "保存设置"}
                </ToneButton>
              )}
            </ToneFluidToolbar>
          </div>
        </div>
        <ToneShortcutSheet
          open={shortcutSheetOpen}
          onClose={() => setShortcutSheetOpen(false)}
          extraShortcuts={WORKBENCH_SHORTCUT_SHEET_ITEMS}
        />
      </m.section>
    </SettingsSearchTargetProvider>
  );
}
