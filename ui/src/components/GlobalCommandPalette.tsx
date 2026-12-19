import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import {
  ArrowRightLeft,
  Camera,
  FolderGit2,
  GitCompareArrows,
  Globe2,
  MessageSquare,
  MessageSquarePlus,
  Plug,
  Power,
  Search,
  SlidersHorizontal,
  SquareCode,
  SquareTerminal,
  Star,
  UsersRound,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ClaudeAccountProfile } from "../claude-accounts";
import type { IdeProjectsSessionsResponse } from "../features/ide/useIdeWorkspace";
import { collectProviderModelCandidates } from "../features/providers/providerHelpers";
import type { ClaudeProvidersState, ProviderActiveMode } from "../features/providers/types";
import {
  filterSettingsSearchItems,
  type SettingsSearchSelection,
} from "../features/settings/settingsCatalog";
import { isKeyboardModality } from "../focus-modality";
import { normalizeClaudeActivity } from "../hooks/useClaudeNotifications";
import { isImeComposing } from "../panel-helpers";
import { primaryModifier } from "../platform";
import { useNativeOverlayMask } from "../stores";
import { type ProjectGroup, projectName } from "../workspace-state";
import {
  TONE_ICON_STROKE,
  ToneBadge,
  ToneButton,
  ToneGlassSurface,
  ToneInput,
  ToneKbd,
  ToneSpinner,
  useModalStack,
  useToneBasePortal,
  useToneMotionEnabled,
} from "./tone";
import { WarmRayMark } from "./WarmRayMark";

export interface PaletteSessionRecord {
  id: string;
  title: string;
  updated_at: number;
  running?: boolean;
  active?: boolean;
  activity?: string;
  activity_summary?: string;
  pinned?: boolean;
  custom_title?: string;
}

export interface GlobalCommandPaletteProps {
  open: boolean;
  running: boolean;
  ready: boolean;
  busy: boolean;
  workspaceReady: boolean;
  ideLayoutMode?: "pure" | "ide";
  browserDrawerOpen?: boolean;
  hostNativeBrowser?: boolean;
  activeProject?: string;
  activeSessionId?: string;
  projects: readonly string[];
  groups: readonly ProjectGroup[];
  sessionsData?: IdeProjectsSessionsResponse;
  claudeAccounts: readonly ClaudeAccountProfile[];
  activeAccountId?: string;
  providersState?: ClaudeProvidersState;
  activeMode?: ProviderActiveMode;
  activeProviderId?: string;
  onClose: () => void;
  onSelectProject: (project: string) => void;
  onSelectSession: (project: string, sessionId: string) => void;
  onSwitchAccount: (accountId: string) => void;
  onActivateProvider: (providerId: string) => void;
  onSwitchProviderModel?: (providerId: string, model: string) => void;
  onNewConversation: () => void;
  onToggleIdeMode: () => void;
  onToggleTerminal: () => void;
  onToggleBrowser: () => void;
  onCaptureBrowserFeedback: () => void;
  onToggleDiffDrawer: () => void;
  onOpenHandoff: () => void;
  onOpenProjectDialog: () => void;
  onStartEnvironment: () => void;
  onStopEnvironment: () => void;
  onSelectSetting: (selection: SettingsSearchSelection) => void;
}

type CommandGroupKey = "actions" | "sessions" | "accounts" | "settings";

interface CommandItem {
  id: string;
  group: CommandGroupKey;
  groupLabel: string;
  label: string;
  keywords: string;
  icon: ReactNode;
  trailing?: ReactNode;
  shortcut?: string;
  execute: () => void;
}

const GROUP_ORDER: readonly { key: CommandGroupKey; title: string }[] = [
  { key: "actions", title: "工作区操作" },
  { key: "sessions", title: "项目与对话" },
  { key: "accounts", title: "账号与模型" },
  { key: "settings", title: "设置" },
];

function toUnixSeconds(timestamp: number | undefined): number {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return 0;
  return timestamp > 1e11 ? Math.floor(timestamp / 1000) : Math.floor(timestamp);
}

export function formatPaletteRelativeTime(
  updatedAt: number | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const sec = toUnixSeconds(updatedAt);
  if (sec <= 0) return "";
  const elapsed = Math.max(0, nowSec - sec);
  if (elapsed < 60) return "刚刚";
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}分钟前`;
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)}小时前`;
  return `${Math.floor(elapsed / 86400)}天前`;
}

export function remainingQuotaPercent(usedPercentage: number | undefined): number | null {
  if (typeof usedPercentage !== "number" || !Number.isFinite(usedPercentage)) return null;
  const clampedUsed = Math.max(0, Math.min(100, usedPercentage));
  return Math.round(100 - clampedUsed);
}

function quotaToneClass(usedPercentage: number | undefined): string {
  if (typeof usedPercentage !== "number" || !Number.isFinite(usedPercentage)) {
    return "text-[var(--tone-ink-muted)]";
  }
  if (usedPercentage >= 95) return "text-[var(--tone-danger-ink)] font-medium";
  if (usedPercentage >= 80) return "text-[var(--tone-warning-ink)] font-medium";
  return "text-[var(--tone-ink-secondary)]";
}

const MODAL_DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';

const DIALOG_FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]),button:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"]):not([data-base-ui-focus-guard])';

function getDialogFocusables(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return [...container.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR)].filter(
    (node) => !node.closest('[hidden], [aria-hidden="true"]'),
  );
}

function matchesTokens(haystack: string, rawQuery: string): boolean {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) return true;
  const lower = haystack.toLowerCase();
  return trimmed.split(/\s+/).every((part) => lower.includes(part));
}

/**
 * Tone UI v1.3 pure-CSS floating glass Global `⌘K` Command Palette built on Base UI Dialog.
 * Provides 0ms synchronous open/focus, opaque inner results surface, CJK IME safety,
 * and unified search across workspace actions, projects, Claude sessions, accounts/providers, and settings.
 */
export function GlobalCommandPalette({
  open,
  running,
  ready,
  busy,
  workspaceReady,
  ideLayoutMode = "pure",
  browserDrawerOpen = false,
  hostNativeBrowser = false,
  activeProject = "",
  activeSessionId = "",
  projects,
  groups,
  sessionsData,
  claudeAccounts,
  activeAccountId = "default",
  providersState,
  activeMode = "subscription",
  activeProviderId = "",
  onClose,
  onSelectProject,
  onSelectSession,
  onSwitchAccount,
  onActivateProvider,
  onSwitchProviderModel,
  onNewConversation,
  onToggleIdeMode,
  onToggleTerminal,
  onToggleBrowser,
  onCaptureBrowserFeedback,
  onToggleDiffDrawer,
  onOpenHandoff,
  onOpenProjectDialog,
  onStartEnvironment,
  onStopEnvironment,
  onSelectSetting,
}: GlobalCommandPaletteProps) {
  useNativeOverlayMask(open);
  const portal = useToneBasePortal();
  const { isTop } = useModalStack(open);
  const isTopRef = useRef(isTop);
  isTopRef.current = isTop;
  const motionEnabled = useToneMotionEnabled();
  const paletteId = useId();
  const listboxId = `${paletteId}-listbox`;
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [inputEl, setInputEl] = useState<HTMLInputElement | null>(null);
  const setInputRef = useCallback((node: HTMLInputElement | null) => {
    inputRef.current = node;
    setInputEl(node);
  }, []);
  const listRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const openedSessionRef = useRef(false);

  const closePalette = useCallback(
    (restoreFocus = true) => {
      skipFocusRestoreRef.current = !restoreFocus;
      onClose();
    },
    [onClose],
  );

  // Synchronous 0ms input focus on open + clean reset on close.
  useLayoutEffect(() => {
    if (!open) {
      openedSessionRef.current = false;
      setQuery("");
      setActiveIndex(0);
      if (!skipFocusRestoreRef.current && isKeyboardModality()) {
        const prev = previousFocusRef.current;
        if (prev?.isConnected) {
          prev.focus();
        }
      }
      previousFocusRef.current = null;
      skipFocusRestoreRef.current = false;
      return;
    }
    if (!openedSessionRef.current) {
      openedSessionRef.current = true;
      previousFocusRef.current =
        typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      skipFocusRestoreRef.current = false;
    }
    inputEl?.focus({ preventScroll: true });
  }, [open, inputEl]);

  // Global capture listener for Escape, Mod+K toggle, and cage-close-modal while open.
  useEffect(() => {
    if (!open) return undefined;
    const isTopDialog = () => {
      if (!isTopRef.current) return false;
      const node = dialogRef.current;
      if (!node) return true;
      const allDialogs = [...document.querySelectorAll(MODAL_DIALOG_SELECTOR)];
      const ownIdx = allDialogs.indexOf(node);
      return (
        ownIdx < 0 ||
        !allDialogs.slice(ownIdx + 1).some((other) => !other.hasAttribute("data-tone-modal-stack"))
      );
    };
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (!isTopDialog()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        closePalette(true);
        return;
      }
      if (
        primaryModifier(event) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closePalette(true);
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const nodes = getDialogFocusables(dialogRef.current);
        if (!nodes.length) {
          event.preventDefault();
          dialogRef.current.focus();
          return;
        }
        const index =
          document.activeElement instanceof HTMLElement
            ? nodes.indexOf(document.activeElement)
            : -1;
        if (event.shiftKey && index <= 0) {
          event.preventDefault();
          nodes.at(-1)?.focus();
        } else if (!event.shiftKey && (index === nodes.length - 1 || index < 0)) {
          event.preventDefault();
          nodes[0]?.focus();
        }
      }
    };
    const onCloseModal = () => {
      if (isTopDialog()) {
        closePalette(true);
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    document.addEventListener("cage-close-modal", onCloseModal);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown, true);
      document.removeEventListener("cage-close-modal", onCloseModal);
    };
  }, [open, closePalette]);

  const items = useMemo<CommandItem[]>(() => {
    if (!open) return [];
    const nowSec = Math.floor(Date.now() / 1000);
    const all: CommandItem[] = [];

    // 1. Workspace & Environment Actions
    if (workspaceReady) {
      all.push(
        {
          id: "action:new-conversation",
          group: "actions",
          groupLabel: "工作区操作",
          label: "新建对话",
          keywords: "new conversation chat claude 新建对话 新会话",
          icon: (
            <MessageSquarePlus
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          ),
          shortcut: "⌘N",
          execute: onNewConversation,
        },
        {
          id: "action:toggle-ide-mode",
          group: "actions",
          groupLabel: "工作区操作",
          label: "切换纯对话 / 完整 IDE",
          keywords: "toggle pure chat full ide mode 切换纯对话 完整 IDE 编辑器",
          icon: (
            <SquareCode
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          ),
          trailing: (
            <span className="text-xs text-[var(--tone-ink-muted)]">
              {ideLayoutMode === "ide" ? "完整 IDE" : "纯对话"}
            </span>
          ),
          shortcut: "⌘⇧E",
          execute: onToggleIdeMode,
        },
        {
          id: "action:toggle-terminal",
          group: "actions",
          groupLabel: "工作区操作",
          label: "打开 / 关闭终端",
          keywords: "toggle open close terminal shell 打开 关闭 终端 命令行",
          icon: (
            <SquareTerminal
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          ),
          shortcut: "⌘J",
          execute: onToggleTerminal,
        },
        {
          id: "action:capture-browser",
          group: "actions",
          groupLabel: "工作区操作",
          label: "截当前页发给 Claude",
          keywords: "capture screenshot console error browser claude 截图 报错 发给网页 捕获",
          icon: (
            <Camera
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          ),
          execute: onCaptureBrowserFeedback,
        },
        {
          id: "action:git-diff",
          group: "actions",
          groupLabel: "工作区操作",
          label: "查看 Git 改动",
          keywords: "git diff status changes revert 查看改动 代码变更 还原",
          icon: (
            <GitCompareArrows
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          ),
          execute: onToggleDiffDrawer,
        },
        {
          id: "action:handoff",
          group: "actions",
          groupLabel: "工作区操作",
          label: "生成上下文接力",
          keywords: "context handoff summary switch account provider 上下文接力 切号续写 摘要",
          icon: (
            <ArrowRightLeft
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
          ),
          execute: onOpenHandoff,
        },
      );
    }

    if (running && ready) {
      all.push({
        id: "action:toggle-browser",
        group: "actions",
        groupLabel: "工作区操作",
        label: browserDrawerOpen ? "收起内置浏览器" : "打开内置浏览器",
        keywords:
          "open close collapse toggle browser drawer isolated 打开 收起 关闭 内置浏览器 隔离浏览器 网页",
        icon: (
          <Globe2 size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
        ),
        trailing: browserDrawerOpen ? (
          <span className="text-xs text-[var(--tone-ink-muted)]">已展开</span>
        ) : undefined,
        execute: onToggleBrowser,
      });
    }

    if (running && !busy) {
      all.push({
        id: "action:open-project",
        group: "actions",
        groupLabel: "工作区操作",
        label: "打开项目…",
        keywords: "open add authorize project folder 打开项目 添加项目 文件夹",
        icon: (
          <FolderGit2
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
        shortcut: "⌘O",
        execute: onOpenProjectDialog,
      });
    }

    if (!busy) {
      all.push(
        running
          ? {
              id: "action:stop-env",
              group: "actions",
              groupLabel: "工作区操作",
              label: "停止隔离环境",
              keywords: "stop shutdown vm environment 停止隔离环境 关闭虚拟机 启动 停止",
              icon: (
                <Power
                  size={14}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              ),
              execute: onStopEnvironment,
            }
          : {
              id: "action:start-env",
              group: "actions",
              groupLabel: "工作区操作",
              label: "启动隔离环境",
              keywords: "start boot vm environment 启动隔离环境 开启虚拟机 启动 停止",
              icon: (
                <Power
                  size={14}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              ),
              execute: onStartEnvironment,
            },
      );
    }

    // 2. Authorized Projects + All Claude Sessions Across Projects
    const projectSet = new Set<string>(projects);
    for (const p of sessionsData?.projects ?? []) {
      if (p.workspace) projectSet.add(p.workspace);
    }

    for (const workspace of projectSet) {
      if (!workspace) continue;
      const name =
        sessionsData?.projects.find((p) => p.workspace === workspace)?.name ||
        projectName(workspace, groups as ProjectGroup[]) ||
        workspace;
      const isCurrentProject = workspace === activeProject;
      all.push({
        id: `project:${workspace}`,
        group: "sessions",
        groupLabel: "项目与对话",
        label: name,
        keywords: `project 项目 ${name} ${workspace}`,
        icon: (
          <FolderGit2
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
        trailing: isCurrentProject ? (
          <span className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)] px-1.5 py-0.5 text-xs font-medium text-[var(--tone-accent-ink)]">
            当前项目
          </span>
        ) : (
          <span className="max-w-[180px] truncate font-mono text-xs text-[var(--tone-ink-muted)]">
            {workspace}
          </span>
        ),
        execute: () => onSelectProject(workspace),
      });
    }

    const flatSessions: Array<{
      workspace: string;
      projectLabel: string;
      session: PaletteSessionRecord;
    }> = [];
    for (const proj of sessionsData?.projects ?? []) {
      const projLabel =
        proj.name || projectName(proj.workspace, groups as ProjectGroup[]) || proj.workspace;
      for (const sess of proj.sessions as readonly PaletteSessionRecord[]) {
        if (!sess.id) continue;
        flatSessions.push({ workspace: proj.workspace, projectLabel: projLabel, session: sess });
      }
    }
    flatSessions.sort((a, b) => {
      const pinDiff = Number(Boolean(b.session.pinned)) - Number(Boolean(a.session.pinned));
      if (pinDiff !== 0) return pinDiff;
      return toUnixSeconds(b.session.updated_at) - toUnixSeconds(a.session.updated_at);
    });

    for (const { workspace, projectLabel, session } of flatSessions) {
      const title = (session.custom_title || session.title || "未命名对话").trim();
      const activity = normalizeClaudeActivity(session);
      const relTime = formatPaletteRelativeTime(session.updated_at, nowSec);
      const isCurrentSession = workspace === activeProject && session.id === activeSessionId;

      all.push({
        id: `session:${workspace}:${session.id}`,
        group: "sessions",
        groupLabel: "项目与对话",
        label: title,
        keywords: `session chat 对话 会话 ${title} ${projectLabel} ${workspace} ${session.pinned ? "pinned 置顶" : ""} ${activity}`,
        icon: (
          <MessageSquare
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
        trailing: (
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {session.pinned && (
              <Star
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="shrink-0 fill-current text-[var(--tone-warning)]"
                aria-label="已置顶"
              />
            )}
            {activity === "waiting_permission" && (
              <ToneBadge tone="warning" size="sm">
                待确认
              </ToneBadge>
            )}
            {activity === "running" && (
              <ToneBadge
                tone="accent"
                size="sm"
                icon={<ToneSpinner size={12} animated={motionEnabled} />}
              >
                运行中
              </ToneBadge>
            )}
            {activity === "completed" && (
              <ToneBadge tone="success" size="sm">
                已完成
              </ToneBadge>
            )}
            <span className="max-w-[110px] truncate rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-muted)] px-1.5 py-0.5 text-xs text-[var(--tone-ink-secondary)]">
              {projectLabel}
            </span>
            {relTime && (
              <span className="tone-tabular text-xs text-[var(--tone-ink-muted)] tabular-nums">
                {relTime}
              </span>
            )}
            {isCurrentSession && (
              <span className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)] px-1.5 py-0.5 text-xs font-medium text-[var(--tone-accent-ink)]">
                当前
              </span>
            )}
          </span>
        ),
        execute: () => onSelectSession(workspace, session.id),
      });
    }

    // 3. Official Claude Accounts (with 5h / 7d remaining %) & Custom Model Providers
    for (const account of claudeAccounts) {
      if (account.archived) continue;
      const switchId = account.source === "default" || !account.id ? "default" : account.id;
      const displayName = (account.label || account.email || "默认账号").trim();
      const used5h = account.quota?.five_hour?.used_percentage;
      const used7d = account.quota?.seven_day?.used_percentage;
      const rem5h = remainingQuotaPercent(used5h);
      const rem7d = remainingQuotaPercent(used7d);
      const isCurrentAccount =
        activeMode === "subscription" &&
        (activeAccountId === switchId ||
          (Boolean(account.profile_id) && activeAccountId === account.profile_id));

      all.push({
        id: `account:${switchId}`,
        group: "accounts",
        groupLabel: "账号与模型",
        label: displayName,
        keywords: `claude account 账号 切换账号 额度 ${displayName} ${account.email || ""} ${account.plan || ""}`,
        icon: (
          <UsersRound
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
        trailing: (
          <span className="tone-tabular inline-flex shrink-0 items-center gap-1.5 tabular-nums">
            {rem5h !== null && (
              <span className={`text-xs ${quotaToneClass(used5h)}`}>5h 余 {rem5h}%</span>
            )}
            {rem7d !== null && (
              <span className={`text-xs ${quotaToneClass(used7d)}`}>7d 余 {rem7d}%</span>
            )}
            {isCurrentAccount && (
              <span className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)] px-1.5 py-0.5 text-xs font-medium text-[var(--tone-accent-ink)]">
                当前
              </span>
            )}
          </span>
        ),
        execute: () => onSwitchAccount(switchId),
      });
    }

    if (activeMode === "provider" && activeProviderId && onSwitchProviderModel) {
      const currentProvider = (providersState?.providers ?? []).find(
        (item) => item.id === activeProviderId,
      );
      if (currentProvider) {
        const models = collectProviderModelCandidates(
          currentProvider,
          providersState?.presets ?? [],
          currentProvider.default_model,
        );
        for (const modelId of models.slice(0, 12)) {
          const isCurrentModel = currentProvider.default_model === modelId;
          all.push({
            id: `provider-model:${currentProvider.id}:${modelId}`,
            group: "accounts",
            groupLabel: "账号与模型",
            label: `切换模型 · ${modelId}`,
            keywords: `model 模型 热切 切换模型 ${modelId} ${currentProvider.name}`,
            icon: <WarmRayMark size={14} />,
            trailing: (
              <span className="inline-flex shrink-0 items-center gap-1.5">
                <span className="max-w-[120px] truncate text-xs text-[var(--tone-ink-muted)]">
                  {currentProvider.name}
                </span>
                {isCurrentModel ? (
                  <span className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)] px-1.5 py-0.5 text-xs font-medium text-[var(--tone-accent-ink)]">
                    当前
                  </span>
                ) : (
                  <span className="text-xs text-[var(--tone-success-ink)]">无需重启</span>
                )}
              </span>
            ),
            execute: () => {
              if (!isCurrentModel) {
                onSwitchProviderModel(currentProvider.id, modelId);
              }
            },
          });
        }
      }
    }

    for (const provider of providersState?.providers ?? []) {
      const isCurrentProvider = activeMode === "provider" && activeProviderId === provider.id;
      all.push({
        id: `provider:${provider.id}`,
        group: "accounts",
        groupLabel: "账号与模型",
        label: provider.name,
        keywords: `provider 模型供应商 切换模型 ${provider.name} ${provider.default_model || ""} ${provider.base_url || ""}`,
        icon: (
          <Plug size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
        ),
        trailing: (
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {provider.default_model && (
              <span className="max-w-[150px] truncate font-mono text-xs text-[var(--tone-ink-muted)]">
                {provider.default_model}
              </span>
            )}
            {isCurrentProvider && (
              <span className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)] px-1.5 py-0.5 text-xs font-medium text-[var(--tone-accent-ink)]">
                当前
              </span>
            )}
          </span>
        ),
        execute: () => onActivateProvider(provider.id),
      });
    }

    const filteredMain = all.filter((item) =>
      matchesTokens(`${item.label} ${item.groupLabel} ${item.keywords}`, query),
    );

    // 4. Shared Settings Catalog
    const matchingSettings = filterSettingsSearchItems(query, { hostNativeBrowser });
    for (const entry of matchingSettings) {
      filteredMain.push({
        id: `setting:${entry.section}:${entry.setting || "root"}`,
        group: "settings",
        groupLabel: "设置",
        label: entry.label,
        keywords: entry.keywords,
        icon: (
          <SlidersHorizontal
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
        trailing: (
          <span className="shrink-0 text-xs text-[var(--tone-ink-muted)]">
            {entry.sectionLabel}
          </span>
        ),
        execute: () => onSelectSetting({ section: entry.section, setting: entry.setting }),
      });
    }

    return filteredMain;
  }, [
    open,
    workspaceReady,
    ideLayoutMode,
    running,
    ready,
    browserDrawerOpen,
    busy,
    projects,
    sessionsData,
    groups,
    activeProject,
    activeSessionId,
    motionEnabled,
    claudeAccounts,
    activeMode,
    activeAccountId,
    providersState?.providers,
    providersState?.presets,
    activeProviderId,
    query,
    hostNativeBrowser,
    onNewConversation,
    onToggleIdeMode,
    onToggleTerminal,
    onCaptureBrowserFeedback,
    onToggleDiffDrawer,
    onOpenHandoff,
    onToggleBrowser,
    onOpenProjectDialog,
    onStopEnvironment,
    onStartEnvironment,
    onSelectProject,
    onSelectSession,
    onSwitchAccount,
    onActivateProvider,
    onSwitchProviderModel,
    onSelectSetting,
  ]);

  const safeActiveIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0;

  useEffect(() => {
    if (!open || items.length === 0) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-index="${safeActiveIndex}"]`,
    );
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [open, safeActiveIndex, items.length]);

  const runItem = useCallback(
    (item: CommandItem | undefined) => {
      if (!item) return;
      closePalette(false);
      item.execute();
    },
    [closePalette],
  );

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || isImeComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePalette(true);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (items.length ? (prev + 1) % items.length : 0));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (items.length ? (prev - 1 + items.length) % items.length : 0));
      return;
    }
    if (event.key === "Home" && items.length > 0) {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End" && items.length > 0) {
      event.preventDefault();
      setActiveIndex(items.length - 1);
      return;
    }
    if (event.key === "Enter" && items[safeActiveIndex]) {
      event.preventDefault();
      runItem(items[safeActiveIndex]);
    }
  };

  // Group items in canonical section order while preserving flat navigation indices.
  let runningIndex = 0;
  const groupedSections = open
    ? GROUP_ORDER.map((section) => {
        const groupItems = items.filter((item) => item.group === section.key);
        const indexed = groupItems.map((item) => ({
          item,
          index: runningIndex++,
        }));
        return { ...section, entries: indexed };
      }).filter((section) => section.entries.length > 0)
    : [];

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      {open && (
        <BaseDialog.Root
          open
          modal={false}
          disablePointerDismissal
          onOpenChange={(_next, details) => {
            details.cancel();
          }}
        >
          <BaseDialog.Portal container={portal.container}>
            <div
              data-tone-portal-layer="true"
              {...portal.attrs}
              className={portal.className || undefined}
              style={{
                display: "contents",
                ...(portal.inlineVars as CSSProperties),
              }}
            >
              <BaseDialog.Viewport
                data-testid="global-command-palette-scrim"
                data-macos-no-drag="true"
                className="tone-modal-scrim macos-titlebar-no-drag fixed inset-0 z-tone-modal flex items-start justify-center overscroll-contain bg-[var(--tone-scrim)] px-4 pt-[min(12vh,84px)]"
              >
                <div
                  aria-hidden="true"
                  className="fixed inset-0"
                  onPointerDown={() => closePalette(false)}
                />
                <BaseDialog.Popup
                  ref={dialogRef}
                  initialFocus={false}
                  finalFocus={false}
                  aria-modal="true"
                  aria-label="全局命令面板"
                  data-slot="command-palette"
                  data-tone-modal-stack="true"
                  data-macos-no-drag="true"
                  render={
                    <ToneGlassSurface
                      tier="floating"
                      rounded="xl"
                      className="tn-prose-cjk tone-focus relative z-10 flex w-full max-w-[580px] flex-col gap-2 overflow-visible border p-2.5 text-[var(--tone-ink)]"
                    />
                  }
                >
                  {/* ToneInput search header with native focus ring contract */}
                  <div className="relative z-10">
                    <ToneInput
                      ref={setInputRef}
                      type="text"
                      size="md"
                      data-slot="command-input"
                      aria-controls={listboxId}
                      aria-activedescendant={
                        items.length > 0 ? `${paletteId}-opt-${safeActiveIndex}` : undefined
                      }
                      value={query}
                      onChange={(event) => {
                        setQuery(event.target.value);
                        setActiveIndex(0);
                      }}
                      onKeyDown={handleInputKeyDown}
                      placeholder="搜索项目、对话、账号、操作或设置…"
                      aria-label="搜索全局命令"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                      leadingIcon={
                        <Search
                          size={15}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          aria-hidden="true"
                        />
                      }
                      trailing={
                        query ? (
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            aria-label="清空搜索词"
                            onClick={() => {
                              setQuery("");
                              setActiveIndex(0);
                              inputRef.current?.focus({ preventScroll: true });
                            }}
                            className="h-6 min-h-6 w-6 rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                          >
                            <X
                              size={13}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          </ToneButton>
                        ) : (
                          <ToneKbd>Esc</ToneKbd>
                        )
                      }
                      className="h-10 rounded-[var(--tone-radius-lg)] bg-[var(--tone-glass-nested-bg)] shadow-none sm:text-[13px]"
                    />
                  </div>

                  {/* Clean architectural results surface */}
                  <div
                    ref={listRef}
                    id={listboxId}
                    role="listbox"
                    aria-label="命令结果"
                    className="tone-scrollbar relative z-10 max-h-[min(420px,62vh)] space-y-2 overflow-y-auto overscroll-contain rounded-[var(--tone-radius-lg)] bg-[var(--tone-glass-nested-bg)] p-1.5"
                  >
                    {groupedSections.length === 0 ? (
                      <div className="py-8 text-center text-xs text-[var(--tone-ink-muted)]">
                        无匹配结果
                      </div>
                    ) : (
                      groupedSections.map((section) => (
                        <div key={section.key} className="space-y-0.5">
                          <div className="px-2.5 pt-1 pb-0.5 text-xs font-medium text-[var(--tone-ink-muted)] select-none">
                            {section.title}
                          </div>
                          {section.entries.map(({ item, index }) => {
                            const active = index === safeActiveIndex;
                            return (
                              <ToneButton
                                key={item.id}
                                id={`${paletteId}-opt-${index}`}
                                variant="ghost"
                                size="sm"
                                role="option"
                                data-slot="command-item"
                                data-state={active ? "active" : "inactive"}
                                aria-selected={active}
                                data-palette-index={index}
                                onMouseEnter={() => setActiveIndex(index)}
                                onClick={() => runItem(item)}
                                className={`h-auto w-full justify-between gap-2.5 rounded-[var(--tone-radius-md)] border-0 px-2.5 py-2 text-left text-[13px] transition-[transform,background-color,color] duration-[120ms] ease-[var(--tone-ease-out)] ${
                                  active
                                    ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                                    : "bg-transparent font-normal text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  <span
                                    className={
                                      active
                                        ? "shrink-0 text-[var(--tone-accent)]"
                                        : "shrink-0 text-[var(--tone-ink-muted)]"
                                    }
                                  >
                                    {item.icon}
                                  </span>
                                  <span className="truncate">{item.label}</span>
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5">
                                  {item.trailing}
                                  {item.shortcut && <ToneKbd>{item.shortcut}</ToneKbd>}
                                </span>
                              </ToneButton>
                            );
                          })}
                        </div>
                      ))
                    )}
                  </div>
                </BaseDialog.Popup>
              </BaseDialog.Viewport>
            </div>
          </BaseDialog.Portal>
        </BaseDialog.Root>
      )}
    </>
  );
}
