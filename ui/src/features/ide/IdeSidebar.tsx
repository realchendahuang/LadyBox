import {
  ArrowRightLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderMinus,
  FolderOpen,
  LoaderCircle,
  MessageSquarePlus,
  MoreHorizontal,
  PencilLine,
  Pin,
  PinOff,
  Plus,
  Power,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  SquareTerminal,
  Trash2,
  UsersRound,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ClaudeAccountProfile, ClaudeExitNode } from "../../claude-accounts";
import { ToneGlassSurface, ToneKbd, TonePortal, ToneProgressiveBlur } from "../../components/tone";
import { isKeyboardModality } from "../../focus-modality";
import { reducedMotionMode, useReducedMotionActive } from "../../motion";
import { isImeComposing } from "../../panel-helpers";
import { BTN_ICON, GLASS_ELEVATED } from "../../panel-ui";
import { useWorkbenchStore } from "../../stores";
import { useAppearanceStore } from "../../stores/appearance";
import { useIdeStore } from "../../stores/ide";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import { useWindowVisibility } from "../../window-visibility";
import { projectName } from "../../workspace-state";
import { getBoxTimePhase, getBoxWhisper } from "../box-status/boxAmbiance";
import { selectSpriteImage } from "../box-status/boxAssets";
import { playBoxSound } from "../box-status/boxSound";
import {
  type LadyBoxPlayfulPose,
  type LadyBoxSpriteId,
  pickTapPose,
} from "../box-status/boxStateMachine";
import { collectProviderModelCandidates } from "../providers/providerHelpers";
import { ProviderIconBadge } from "../providers/providerIcons";
import type {
  ClaudeProviderPreset,
  ClaudeProviderRecord,
  ProviderActiveMode,
} from "../providers/types";
import {
  type IdeProjectSessions,
  type IdeSessionActivity,
  type IdeSessionManageAction,
  type IdeSessionSummary,
  type IdeStatus,
  summarizeAccountQuota,
} from "./useIdeWorkspace";

const SESSION_PREVIEW_LIMIT = 6;

function getEnabledMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
    ),
  );
}

function handleMenuArrowNavigation(
  event: ReactKeyboardEvent<HTMLDivElement>,
  container: HTMLElement | null,
  onClose: () => void,
): void {
  const items = getEnabledMenuItems(container);
  if (!items.length) return;
  const currentIndex = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === "ArrowDown") {
    event.preventDefault();
    items[(currentIndex + 1 + items.length) % items.length]?.focus();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    items[(currentIndex - 1 + items.length) % items.length]?.focus();
  } else if (event.key === "Home") {
    event.preventDefault();
    items[0]?.focus();
  } else if (event.key === "End") {
    event.preventDefault();
    items.at(-1)?.focus();
  } else if (event.key === "Tab") {
    onClose();
  }
}

function formatRelativeTime(timestampSeconds: number): string {
  if (!Number.isFinite(timestampSeconds) || timestampSeconds <= 0) return "";
  const ms = timestampSeconds > 1_000_000_000_000 ? timestampSeconds : timestampSeconds * 1000;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" }).format(ms);
}

function accountGuestId(account: ClaudeAccountProfile): string {
  if (account.source === "default") return "default";
  return account.profile_id || account.id;
}

function resolveExitNodeLabel(boundRaw: string, exitNodes: readonly ClaudeExitNode[]): string {
  const matched = exitNodes.find((node) => node.id === boundRaw || node.name === boundRaw);
  if (matched) return matched.name;
  if (/^[0-9a-f]{24,}$/i.test(boundRaw)) return "已绑定节点（当前订阅未找到）";
  return boundRaw;
}

function resolveSessionActivity(sess: IdeSessionSummary): IdeSessionActivity {
  if (
    sess.activity === "waiting_permission" ||
    sess.activity === "completed" ||
    sess.activity === "running"
  ) {
    return sess.activity;
  }
  if (sess.active || sess.running) return "running";
  return sess.activity || "idle";
}

function sessionDisplayTitle(sess: IdeSessionSummary): string {
  return sess.custom_title?.trim() || sess.title;
}

export interface IdeSidebarProps {
  projects: readonly IdeProjectSessions[];
  activeProject: string;
  activeSessionId: string;
  ideStatus: IdeStatus | undefined;
  accounts: readonly ClaudeAccountProfile[];
  exitNodes?: readonly ClaudeExitNode[];
  accountSignedIn?: boolean;
  providers?: readonly ClaudeProviderRecord[];
  presets?: readonly ClaudeProviderPreset[];
  activeMode?: ProviderActiveMode;
  activeProviderId?: string;
  activeProviderName?: string;
  activeProviderModel?: string;
  providerSwitching?: boolean;
  modelSwitching?: boolean;
  sessionsLoading?: boolean;
  sessionsError?: string;
  busy?: boolean;
  onNewConversation: (project?: string) => void;
  onSelectProject: (project: string) => void;
  onSelectSession: (project: string, sessionId: string) => void;
  onManageSession?: (
    project: string,
    sessionId: string,
    action: IdeSessionManageAction,
    title?: string,
  ) => unknown;
  onOpenHandoff?: () => void;
  onRefreshSessions: () => void;
  onOpenProject: () => void;
  onCreateProject?: () => void;
  onManageProject?: (project: string, action?: "edit" | "remove") => void;
  onSwitchAccount: (accountId: string) => void;
  onActivateProvider?: (providerId: string) => void;
  onSwitchProviderModel?: (providerId: string, model: string) => void;
  onRefreshProviders?: () => void;
  onManageAccounts: () => void;
  onManageProviders?: () => void;
  onOpenProjectTerminal?: (project: string) => void;
  onStopEnvironment?: () => void;
  onOpenSettings: () => void;
}

export function IdeSidebar({
  projects,
  activeProject,
  activeSessionId,
  ideStatus,
  accounts,
  exitNodes = [],
  accountSignedIn,
  providers = [],
  presets = [],
  activeMode,
  activeProviderId = "",
  activeProviderName = "",
  activeProviderModel = "",
  providerSwitching = false,
  modelSwitching = false,
  sessionsLoading = false,
  sessionsError = "",
  busy = false,
  onNewConversation,
  onSelectProject,
  onSelectSession,
  onManageSession,
  onOpenHandoff,
  onRefreshSessions,
  onOpenProject,
  onCreateProject,
  onManageProject,
  onSwitchAccount,
  onActivateProvider,
  onSwitchProviderModel,
  onRefreshProviders,
  onManageAccounts,
  onManageProviders,
  onOpenProjectTerminal,
  onStopEnvironment,
  onOpenSettings,
}: IdeSidebarProps) {
  const collapsedProjects = useIdeStore((state) => state.collapsedProjects);
  const toggleProjectCollapsed = useIdeStore((state) => state.toggleProjectCollapsed);
  const appearance = useAppearanceStore((state) => state.appearance);
  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const storeWindowVisible = useWorkbenchStore((state) => state.windowVisible);
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const managementPage = useWorkbenchStore((state) => state.managementPage);
  const openManagementPage = useWorkbenchStore((state) => state.openManagementPage);
  const nativeWindowVisible = useWindowVisibility();
  const allowPulse =
    storeWindowVisible && nativeWindowVisible && !settingsOpen && !managementPage && !reducedMotion;

  const [companionTapCount, setCompanionTapCount] = useState(0);
  const [companionTapPose, setCompanionTapPose] = useState<LadyBoxPlayfulPose | null>(null);
  const [companionCelebrating, setCompanionCelebrating] = useState(false);
  const prevRunningSessionIdsRef = useRef<Set<string> | null>(null);

  const [expandedAll, setExpandedAll] = useState<Record<string, boolean>>({});
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [projectMenu, setProjectMenu] = useState<{
    workspace: string;
    name: string;
    x: number;
    y: number;
  } | null>(null);
  const [sessionMenu, setSessionMenu] = useState<{
    project: string;
    sessionId: string;
    title: string;
    pinned: boolean;
    x: number;
    y: number;
  } | null>(null);
  const [renamingSession, setRenamingSession] = useState<{
    project: string;
    sessionId: string;
    initialTitle: string;
  } | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const accountMenuId = useId();
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameCancelRef = useRef(false);
  const accountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const sessionMenuRef = useRef<HTMLDivElement | null>(null);
  const hasDefaultAccountEntry = accounts.some((item) => item.source === "default");

  useNativeOverlayMask(accountMenuOpen || Boolean(projectMenu) || Boolean(sessionMenu));

  // Derive live companion mood from active Claude sessions across all authorized projects.
  let waitingPermissionTarget: { workspace: string; sessionId: string } | null = null;
  let runningSessionCount = 0;
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.activity === "waiting_permission" && !waitingPermissionTarget) {
        waitingPermissionTarget = { workspace: proj.workspace, sessionId: sess.id };
      }
      if (sess.activity === "running") {
        runningSessionCount += 1;
      }
    }
  }

  useEffect(() => {
    const currentRunning = new Set<string>();
    const currentCompleted = new Set<string>();
    for (const proj of projects) {
      for (const sess of proj.sessions) {
        const key = `${proj.workspace}:${sess.id}`;
        if (sess.activity === "running") currentRunning.add(key);
        if (sess.activity === "completed") currentCompleted.add(key);
      }
    }
    const prevRunning = prevRunningSessionIdsRef.current;
    prevRunningSessionIdsRef.current = currentRunning;
    if (!prevRunning) return undefined;
    let justCompleted = false;
    for (const key of prevRunning) {
      if (!currentRunning.has(key) && currentCompleted.has(key)) {
        justCompleted = true;
        break;
      }
    }
    if (!justCompleted) return undefined;
    setCompanionCelebrating(true);
    const timer = window.setTimeout(() => setCompanionCelebrating(false), 4500);
    return () => window.clearTimeout(timer);
  }, [projects]);

  useEffect(() => {
    if (!companionTapPose) return undefined;
    const timer = window.setTimeout(() => setCompanionTapPose(null), 4500);
    return () => window.clearTimeout(timer);
  }, [companionTapPose]);

  const companionSprite: LadyBoxSpriteId = waitingPermissionTarget
    ? "peeking"
    : runningSessionCount > 0
      ? "working"
      : companionCelebrating
        ? "celebrating"
        : (companionTapPose ?? "ready_idle");

  const companionDotColor = waitingPermissionTarget
    ? "var(--tone-warning)"
    : runningSessionCount > 0 || companionCelebrating
      ? "var(--tone-success)"
      : "var(--tone-accent)";

  const companionCaption = waitingPermissionTarget
    ? "有操作等你确认"
    : runningSessionCount > 0
      ? runningSessionCount > 1
        ? `${runningSessionCount} 个任务进行中`
        : "正在盒子里干活"
      : companionCelebrating
        ? "任务刚完成 ✦"
        : companionTapPose
          ? getBoxWhisper(companionTapPose)
          : getBoxTimePhase() === "night"
            ? "夜深暖灯守护中"
            : "盒子待命中";

  const handleCompanionInteract = () => {
    if (waitingPermissionTarget) {
      playBoxSound("tap", appearance.soundEffects);
      onSelectSession(waitingPermissionTarget.workspace, waitingPermissionTarget.sessionId);
      return;
    }
    const nextTap = companionTapCount + 1;
    setCompanionTapCount(nextTap);
    setCompanionCelebrating(false);
    setCompanionTapPose(pickTapPose(nextTap));
    playBoxSound(nextTap % 5 === 0 ? "combo" : "tap", appearance.soundEffects);
  };

  useEffect(() => {
    if (!renamingSession) return;
    renameCancelRef.current = false;
    const frameId = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frameId);
  }, [renamingSession]);

  useEffect(() => {
    if (!accountMenuOpen && !projectMenu && !sessionMenu) return undefined;
    const frameId = requestAnimationFrame(() => {
      if (accountMenuOpen) {
        if (isKeyboardModality()) {
          (getEnabledMenuItems(accountMenuRef.current)[0] ?? accountMenuRef.current)?.focus();
        } else {
          accountMenuRef.current?.focus();
        }
      } else if (projectMenu) {
        if (isKeyboardModality()) {
          (getEnabledMenuItems(projectMenuRef.current)[0] ?? projectMenuRef.current)?.focus();
        } else {
          projectMenuRef.current?.focus();
        }
      } else if (sessionMenu) {
        if (isKeyboardModality()) {
          (getEnabledMenuItems(sessionMenuRef.current)[0] ?? sessionMenuRef.current)?.focus();
        } else {
          sessionMenuRef.current?.focus();
        }
      }
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const restoreAccount = accountMenuOpen;
        setAccountMenuOpen(false);
        setProjectMenu(null);
        setSessionMenu(null);
        if (restoreAccount) accountTriggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [accountMenuOpen, projectMenu, sessionMenu]);

  const openProjectContextMenu = (
    workspace: string,
    name: string,
    clientX: number,
    clientY: number,
  ) => {
    setAccountMenuOpen(false);
    setSessionMenu(null);
    const maxX = Math.max(8, (typeof window !== "undefined" ? window.innerWidth : 1024) - 176);
    const maxY = Math.max(8, (typeof window !== "undefined" ? window.innerHeight : 768) - 136);
    setProjectMenu({
      workspace,
      name,
      x: Math.max(8, Math.min(clientX, maxX)),
      y: Math.max(8, Math.min(clientY, maxY)),
    });
  };

  const openSessionContextMenu = (
    project: string,
    sess: IdeSessionSummary,
    clientX: number,
    clientY: number,
  ) => {
    setAccountMenuOpen(false);
    setProjectMenu(null);
    const maxX = Math.max(8, (typeof window !== "undefined" ? window.innerWidth : 1024) - 160);
    const maxY = Math.max(8, (typeof window !== "undefined" ? window.innerHeight : 768) - 128);
    setSessionMenu({
      project,
      sessionId: sess.id,
      title: sessionDisplayTitle(sess),
      pinned: Boolean(sess.pinned),
      x: Math.max(8, Math.min(clientX, maxX)),
      y: Math.max(8, Math.min(clientY, maxY)),
    });
  };

  const commitSessionRename = () => {
    if (!renamingSession) return;
    const { project, sessionId, initialTitle } = renamingSession;
    const trimmed = renameDraft.trim();
    setRenamingSession(null);
    if (!trimmed || trimmed === initialTitle) return;
    void onManageSession?.(project, sessionId, "rename", trimmed);
  };

  const activeAccountId = ideStatus?.active_account_id || "default";
  const activeAccount = accounts.find((item) => accountGuestId(item) === activeAccountId);
  const officialAccountSignedIn =
    accountSignedIn ?? accounts.some((item) => item.status !== "signed_out");
  const defaultAccountLabel = officialAccountSignedIn ? "默认账号" : "默认账号（未登录）";
  const activeAccountLabel = activeAccount
    ? activeAccount.label || activeAccount.email
    : activeAccountId === "default"
      ? defaultAccountLabel
      : "Claude 账号";

  const isProviderMode = activeMode === "provider";
  const activeProvider = isProviderMode
    ? (providers.find((item) => item.id === activeProviderId) ?? null)
    : null;
  const resolvedProviderName = activeProvider?.name || activeProviderName;
  const resolvedProviderModel = activeProvider?.default_model || activeProviderModel;
  const candidateModels = useMemo(
    () => collectProviderModelCandidates(activeProvider, presets, resolvedProviderModel),
    [activeProvider, presets, resolvedProviderModel],
  );
  const normalizedFilter = filterQuery.trim().toLowerCase();

  return (
    <aside
      className="ide-sidebar flex w-[248px] flex-none flex-col bg-transparent px-2.5 select-none"
      aria-label="Claude 项目与对话"
    >
      <div className="flex-none pt-0.5 pb-2.5">
        <button
          type="button"
          className="dh-press tone-glass-lens tone-glass-interactive flex h-8 w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-md px-2.5 text-sm font-medium text-strong disabled:cursor-default disabled:opacity-45"
          disabled={busy || !activeProject}
          onClick={() => onNewConversation()}
          title={activeProject ? "新建对话 ⌘N" : "请先添加项目"}
        >
          <span className="flex min-w-0 items-center gap-2">
            <MessageSquarePlus
              size={15}
              strokeWidth={1.5}
              absoluteStrokeWidth
              className="flex-none text-strong"
              aria-hidden="true"
            />
            <span className="truncate">新建对话</span>
          </span>
          <ToneKbd className="shrink-0">⌘N</ToneKbd>
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ToneProgressiveBlur
          edge="top"
          height={16}
          intensity="subtle"
          className="absolute inset-x-0 top-0 z-10"
        />
        <div className="tone-scrollbar min-h-0 flex-1 [scrollbar-width:thin] overflow-x-clip overflow-y-auto pt-4 pb-3">
          <div className="flex h-6 items-center justify-between pr-0.5 pl-2 text-xs font-medium text-muted">
            <span>项目</span>
            <span className="flex items-center gap-0.5">
              {projects.length > 0 && (
                <button
                  type="button"
                  className={`${BTN_ICON} h-[22px] min-h-[22px] w-[22px] ${
                    filterOpen || normalizedFilter
                      ? "bg-[var(--tone-bg-hover)] text-strong"
                      : "text-muted"
                  }`}
                  aria-label="筛选对话"
                  title="筛选对话"
                  aria-pressed={filterOpen}
                  onClick={() => {
                    setFilterOpen((open) => {
                      const next = !open;
                      if (next) {
                        requestAnimationFrame(() => filterInputRef.current?.focus());
                      } else {
                        setFilterQuery("");
                      }
                      return next;
                    });
                  }}
                >
                  <Search size={12} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                className={`${BTN_ICON} h-[22px] min-h-[22px] w-[22px] text-muted`}
                onClick={onRefreshSessions}
                disabled={sessionsLoading}
                aria-label="刷新对话列表"
                title="刷新对话列表"
              >
                <RefreshCw
                  size={12}
                  strokeWidth={1.5}
                  className={sessionsLoading ? "spin" : ""}
                  aria-hidden="true"
                />
              </button>
              <button
                type="button"
                className={`${BTN_ICON} h-[22px] min-h-[22px] w-[22px] text-muted`}
                onClick={onCreateProject ?? onOpenProject}
                disabled={busy}
                aria-label="添加项目"
                title="添加项目"
              >
                <Plus size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </span>
          </div>

          {filterOpen && (
            <div className="mx-1 mt-1 mb-1.5 flex h-[26px] items-center gap-1.5 rounded-md border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] px-2 transition-[border-color] duration-[var(--tone-dur-micro)] focus-within:!border-[var(--tone-accent)]">
              <Search
                size={12}
                strokeWidth={1.5}
                className="shrink-0 text-muted"
                aria-hidden="true"
              />
              <input
                ref={filterInputRef}
                type="text"
                value={filterQuery}
                onChange={(event) => setFilterQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !isImeComposing(event)) {
                    event.preventDefault();
                    event.stopPropagation();
                    setFilterQuery("");
                    setFilterOpen(false);
                  } else if (event.key === "Enter" && isImeComposing(event)) {
                    event.preventDefault();
                  }
                }}
                aria-label="搜索项目或对话"
                placeholder="筛选对话…"
                spellCheck={false}
                className="min-w-0 flex-1 border-0 bg-transparent text-xs text-ink outline-none placeholder:text-[var(--tone-ink-faint)]"
              />
              {filterQuery && (
                <button
                  type="button"
                  className={`${BTN_ICON} h-4 min-h-4 w-4 text-muted`}
                  aria-label="清空筛选"
                  onClick={() => {
                    setFilterQuery("");
                    filterInputRef.current?.focus();
                  }}
                >
                  <X size={11} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {sessionsError && (
            <p
              role="alert"
              className="mx-1 mt-1 mb-2 rounded-sm border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-2 text-xs leading-snug text-muted"
            >
              {sessionsError}
            </p>
          )}

          <div className="mt-1 space-y-0.5">
            {projects.map((proj) => {
              const isActiveProject = proj.workspace === activeProject;
              const displayName = proj.name || projectName(proj.workspace);
              const orderedSessions = [...proj.sessions].sort(
                (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)),
              );
              const filteredSessions = normalizedFilter
                ? orderedSessions.filter((sess) => {
                    const title = sessionDisplayTitle(sess).toLowerCase();
                    const summary = (sess.activity_summary ?? "").toLowerCase();
                    return title.includes(normalizedFilter) || summary.includes(normalizedFilter);
                  })
                : orderedSessions;
              const projectMatchesFilter =
                !normalizedFilter ||
                displayName.toLowerCase().includes(normalizedFilter) ||
                filteredSessions.length > 0;
              if (!projectMatchesFilter) return null;

              const collapsed = normalizedFilter
                ? false
                : Boolean(collapsedProjects[proj.workspace]);
              const showAll = Boolean(normalizedFilter || expandedAll[proj.workspace]);
              const visibleSessions = showAll
                ? filteredSessions
                : filteredSessions.slice(0, SESSION_PREVIEW_LIMIT);

              return (
                <section key={proj.workspace} aria-label={`项目 ${displayName}`}>
                  <div
                    className={`group flex items-center rounded-md transition-colors duration-[60ms] hover:bg-[var(--tone-glass-nested-fill)] ${
                      isActiveProject
                        ? "ide-sidebar-selected tone-glass-pill-active font-medium text-strong"
                        : "text-ink"
                    }`}
                  >
                    <button
                      type="button"
                      className="flex h-sidebar-row w-5 items-center justify-center border-0 bg-transparent p-0 text-muted"
                      aria-label={collapsed ? `展开 ${displayName}` : `收起 ${displayName}`}
                      aria-expanded={!collapsed}
                      onClick={() => toggleProjectCollapsed(proj.workspace)}
                    >
                      {collapsed ? (
                        <ChevronRight size={13} strokeWidth={1.5} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={13} strokeWidth={1.5} aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="flex h-sidebar-row min-h-sidebar-row min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent pr-1 text-left text-sm text-inherit"
                      title={proj.workspace}
                      onClick={() => onSelectProject(proj.workspace)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        openProjectContextMenu(
                          proj.workspace,
                          displayName,
                          event.clientX,
                          event.clientY,
                        );
                      }}
                    >
                      {!collapsed ? (
                        <FolderOpen
                          size={14}
                          strokeWidth={1.5}
                          className="flex-none text-muted"
                          aria-hidden="true"
                        />
                      ) : (
                        <Folder
                          size={14}
                          strokeWidth={1.5}
                          className="flex-none text-muted"
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{displayName}</span>
                    </button>
                    {onOpenProjectTerminal && (
                      <button
                        type="button"
                        className={`${BTN_ICON} h-[22px] min-h-[22px] w-[22px] text-muted opacity-0 transition-opacity duration-[60ms] group-hover:opacity-100 focus-visible:opacity-100`}
                        aria-label={`在 ${displayName} 打开终端`}
                        title="打开内置终端"
                        onClick={() => onOpenProjectTerminal(proj.workspace)}
                      >
                        <SquareTerminal size={12.5} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${BTN_ICON} h-[22px] min-h-[22px] w-[22px] text-muted opacity-0 transition-opacity duration-[60ms] group-hover:opacity-100 focus-visible:opacity-100`}
                      aria-label={`在 ${displayName} 新建对话`}
                      title="新建对话"
                      onClick={() => onNewConversation(proj.workspace)}
                    >
                      <Plus size={13} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`${BTN_ICON} mr-0.5 h-[22px] min-h-[22px] w-[22px] text-muted opacity-0 transition-opacity duration-[60ms] group-hover:opacity-100 focus-visible:opacity-100 ${
                        projectMenu?.workspace === proj.workspace
                          ? "bg-[var(--tone-bg-hover)] text-strong opacity-100"
                          : ""
                      }`}
                      aria-label={`管理项目 ${displayName}`}
                      title="更多操作"
                      aria-haspopup="menu"
                      aria-expanded={projectMenu?.workspace === proj.workspace}
                      onClick={(event) => {
                        event.stopPropagation();
                        const rect = event.currentTarget.getBoundingClientRect();
                        openProjectContextMenu(
                          proj.workspace,
                          displayName,
                          rect.right - 160,
                          rect.bottom + 4,
                        );
                      }}
                    >
                      <MoreHorizontal size={13} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                  </div>

                  {!collapsed && visibleSessions.length === 0 && (
                    <div className="py-1 pr-2 pl-7 text-xs text-subtle">
                      {normalizedFilter ? "无匹配对话" : "暂无历史对话"}
                    </div>
                  )}

                  {!collapsed && visibleSessions.length > 0 && (
                    <div className="space-y-px py-0.5 pr-0.5 pl-5">
                      {visibleSessions.map((sess) => {
                        const isCurrent = isActiveProject && activeSessionId === sess.id;
                        const relTime = formatRelativeTime(sess.updated_at);
                        const title = sessionDisplayTitle(sess);
                        const activity = resolveSessionActivity(sess);
                        const isRenaming =
                          renamingSession?.project === proj.workspace &&
                          renamingSession.sessionId === sess.id;
                        const menuActive =
                          sessionMenu?.project === proj.workspace &&
                          sessionMenu.sessionId === sess.id;

                        if (isRenaming) {
                          return (
                            <form
                              key={sess.id}
                              className="flex items-center px-1.5 py-0.5"
                              onSubmit={(event) => {
                                event.preventDefault();
                                commitSessionRename();
                              }}
                            >
                              <input
                                ref={renameInputRef}
                                type="text"
                                aria-label="重命名对话标题"
                                value={renameDraft}
                                onChange={(event) => setRenameDraft(event.target.value)}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter" && isImeComposing(event)) {
                                    event.preventDefault();
                                  } else if (event.key === "Escape" && !isImeComposing(event)) {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    renameCancelRef.current = true;
                                    setRenamingSession(null);
                                  }
                                }}
                                onBlur={() => {
                                  if (!renameCancelRef.current) {
                                    commitSessionRename();
                                  }
                                }}
                                className="h-[24px] w-full rounded-sm border !border-[var(--tone-accent)] border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] px-1.5 text-xs text-ink outline-none"
                              />
                            </form>
                          );
                        }

                        return (
                          <div
                            key={sess.id}
                            className={`group/session relative flex items-center rounded-md transition-colors duration-[60ms] ${
                              isCurrent
                                ? "ide-sidebar-selected tone-glass-pill-active font-medium text-strong"
                                : "bg-transparent text-ink hover:bg-[var(--tone-glass-nested-fill)]"
                            }`}
                          >
                            <button
                              type="button"
                              aria-current={isCurrent ? "page" : undefined}
                              className={`flex min-h-[28px] min-w-0 flex-1 items-center gap-1.5 pl-2 ${
                                onManageSession ? "pr-6 group-hover/session:pr-6" : "pr-2"
                              } cursor-[var(--control-cursor,pointer)] rounded-md border-0 bg-transparent py-1 text-left text-xs text-inherit`}
                              onClick={() => onSelectSession(proj.workspace, sess.id)}
                              onContextMenu={(event) => {
                                if (!onManageSession) return;
                                event.preventDefault();
                                openSessionContextMenu(
                                  proj.workspace,
                                  sess,
                                  event.clientX,
                                  event.clientY,
                                );
                              }}
                              title={
                                sess.activity_summary
                                  ? `${title} · ${sess.activity_summary}`
                                  : title
                              }
                            >
                              {sess.pinned && (
                                <Pin
                                  size={11}
                                  strokeWidth={1.5}
                                  className="flex-none text-[var(--tone-accent)]"
                                  aria-label="已置顶"
                                />
                              )}
                              <span className="min-w-0 flex-1 truncate">{title}</span>
                              {activity === "waiting_permission" && (
                                <span
                                  role="status"
                                  aria-label="待确认"
                                  className="inline-flex flex-none items-center gap-1 rounded-full border border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] px-1.5 py-0.5 text-[10px] leading-none font-medium text-[var(--tone-warning-ink)]"
                                >
                                  <span
                                    className="h-1.5 w-1.5 rounded-full bg-[var(--tone-warning)]"
                                    aria-hidden="true"
                                  />
                                  待确认
                                </span>
                              )}
                              {activity === "running" && (
                                <span
                                  className={`h-1.5 w-1.5 rounded-full ${
                                    sess.active
                                      ? "bg-[var(--tone-success)]"
                                      : "bg-[var(--tone-accent)]"
                                  } ${allowPulse ? "dh-dot-pulse" : ""} flex-none`}
                                  role="status"
                                  aria-label={sess.active ? "运行中" : "后台运行中"}
                                  title={sess.active ? "运行中" : "后台运行中"}
                                />
                              )}
                              {activity === "completed" && (
                                <Check
                                  size={11}
                                  strokeWidth={1.5}
                                  className="flex-none text-[var(--tone-success)]"
                                  role="status"
                                  aria-label="已完成"
                                />
                              )}
                              {relTime && activity !== "waiting_permission" && (
                                <span
                                  className={`tone-tabular flex-none font-sans text-xs text-subtle tabular-nums ${
                                    onManageSession
                                      ? "group-focus-within/session:opacity-0 group-hover/session:opacity-0"
                                      : ""
                                  }`}
                                >
                                  {relTime}
                                </span>
                              )}
                            </button>

                            {onManageSession && (
                              <button
                                type="button"
                                className={`${BTN_ICON} absolute right-0.5 h-[22px] min-h-[22px] w-[22px] text-muted opacity-0 transition-opacity duration-[60ms] group-hover/session:opacity-100 focus-visible:opacity-100 ${
                                  menuActive
                                    ? "bg-[var(--tone-bg-hover)] text-strong opacity-100"
                                    : ""
                                }`}
                                aria-label="对话更多操作"
                                title="对话操作"
                                aria-haspopup="menu"
                                aria-expanded={menuActive}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  const rect = event.currentTarget.getBoundingClientRect();
                                  openSessionContextMenu(
                                    proj.workspace,
                                    sess,
                                    rect.right - 144,
                                    rect.bottom + 4,
                                  );
                                }}
                              >
                                <MoreHorizontal size={12.5} strokeWidth={1.5} aria-hidden="true" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                      {!normalizedFilter && filteredSessions.length > SESSION_PREVIEW_LIMIT && (
                        <button
                          type="button"
                          className="tone-tabular w-full rounded-xs border-0 bg-transparent px-2 py-1 text-left font-sans text-xs text-muted tabular-nums transition-colors duration-[60ms] hover:text-strong"
                          onClick={() =>
                            setExpandedAll((prev) => ({
                              ...prev,
                              [proj.workspace]: !showAll,
                            }))
                          }
                        >
                          {showAll ? "收起对话" : `查看全部（${filteredSessions.length}）`}
                        </button>
                      )}
                    </div>
                  )}
                </section>
              );
            })}

            {projects.length === 0 && (
              <button
                type="button"
                className="dh-press tone-hover-card mt-1.5 grid w-full cursor-[var(--control-cursor,default)] gap-1 rounded-lg border border-dashed border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-2.5 text-left disabled:opacity-50"
                disabled={busy}
                onClick={onCreateProject ?? onOpenProject}
              >
                <span className="flex items-center gap-1.5 text-xs font-medium text-strong">
                  <FolderOpen
                    size={13}
                    strokeWidth={1.5}
                    className="flex-none text-strong"
                    aria-hidden="true"
                  />
                  <span>添加第一个项目</span>
                </span>
              </button>
            )}
          </div>
        </div>
        <ToneProgressiveBlur
          edge="bottom"
          height={20}
          intensity="subtle"
          className="absolute inset-x-0 bottom-0 z-10"
        />
      </div>

      {sessionMenu && onManageSession && (
        <TonePortal>
          <div
            className="fixed inset-0 z-[45] bg-transparent"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.stopPropagation();
              setSessionMenu(null);
            }}
          />
          <ToneGlassSurface
            ref={sessionMenuRef}
            tabIndex={-1}
            variant="elevated"
            rounded="lg"
            className={`${GLASS_ELEVATED} fixed z-[46] w-36 space-y-0.5 border-[var(--tone-border-strong)] p-1 focus:outline-none`}
            style={{ left: sessionMenu.x, top: sessionMenu.y }}
            role="menu"
            aria-label="对话操作菜单"
            onKeyDown={(event) =>
              handleMenuArrowNavigation(event, sessionMenuRef.current, () => setSessionMenu(null))
            }
          >
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
              onClick={() => {
                const { project, sessionId, pinned } = sessionMenu;
                setSessionMenu(null);
                void onManageSession(project, sessionId, pinned ? "unpin" : "pin");
              }}
            >
              {sessionMenu.pinned ? (
                <PinOff size={13} strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <Pin size={13} strokeWidth={1.5} aria-hidden="true" />
              )}
              <span>{sessionMenu.pinned ? "取消置顶" : "置顶对话"}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
              onClick={() => {
                const { project, sessionId, title } = sessionMenu;
                setSessionMenu(null);
                setRenameDraft(title);
                setRenamingSession({ project, sessionId, initialTitle: title });
              }}
            >
              <PencilLine size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>重命名</span>
            </button>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-danger)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
              onClick={() => {
                const { project, sessionId } = sessionMenu;
                setSessionMenu(null);
                void onManageSession(project, sessionId, "delete");
              }}
            >
              <Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>删除对话</span>
            </button>
          </ToneGlassSurface>
        </TonePortal>
      )}

      {projectMenu && (
        <>
          <div
            className="fixed inset-0 z-[39] bg-transparent"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.stopPropagation();
              setProjectMenu(null);
            }}
          />
          <ToneGlassSurface
            ref={projectMenuRef}
            tabIndex={-1}
            variant="elevated"
            rounded="lg"
            className={`${GLASS_ELEVATED} fixed z-40 w-44 space-y-0.5 border-[var(--tone-border-strong)] p-1 focus:outline-none`}
            style={{ left: projectMenu.x, top: projectMenu.y }}
            role="menu"
            aria-label={`项目 ${projectMenu.name} 操作菜单`}
            onKeyDown={(event) =>
              handleMenuArrowNavigation(event, projectMenuRef.current, () => setProjectMenu(null))
            }
          >
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
              onClick={() => {
                const target = projectMenu.workspace;
                setProjectMenu(null);
                onNewConversation(target);
              }}
            >
              <MessageSquarePlus size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>新建对话</span>
            </button>
            {onOpenProjectTerminal && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
                onClick={() => {
                  const target = projectMenu.workspace;
                  setProjectMenu(null);
                  onOpenProjectTerminal(target);
                }}
              >
                <SquareTerminal size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>打开内置终端</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
              onClick={() => {
                const target = projectMenu.workspace;
                setProjectMenu(null);
                if (onManageProject) onManageProject(target, "edit");
                else onOpenProject();
              }}
            >
              <PencilLine size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>编辑项目…</span>
            </button>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-danger)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
              onClick={() => {
                const target = projectMenu.workspace;
                setProjectMenu(null);
                if (onManageProject) onManageProject(target, "remove");
                else onOpenProject();
              }}
            >
              <FolderMinus size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>移除项目…</span>
            </button>
          </ToneGlassSurface>
        </>
      )}

      {/* Mini LadyBox desktop companion reacting live to Claude Code session states */}
      <div className="flex-none border-t border-[var(--tone-border)] pt-2 pb-1.5">
        <div className="group/companion tone-hover-card flex items-center gap-2 rounded-lg border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-1.5 transition-colors duration-150">
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-[var(--control-cursor,pointer)] items-center gap-2 border-0 bg-transparent p-0 text-left focus-visible:outline-none"
            onClick={handleCompanionInteract}
            aria-label="LadyBox 迷你伴侣"
            title={waitingPermissionTarget ? "点击跳转至待确认会话" : "轻敲迷你玻璃盒互动"}
          >
            <span className="relative flex h-9 w-9 flex-none items-center justify-center overflow-hidden rounded-md border border-[color-mix(in_srgb,var(--tone-warning)_32%,var(--tone-glass-nested-border))] bg-[var(--tone-glass-nested-bg)]">
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-0.5 left-0.5 h-1.5 w-1.5 rounded-tl-[2px] border-t border-l border-[color-mix(in_srgb,var(--tone-warning)_65%,var(--tone-border-strong))]"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute right-0.5 bottom-0.5 h-1.5 w-1.5 rounded-br-[2px] border-r border-b border-[color-mix(in_srgb,var(--tone-warning)_65%,var(--tone-border-strong))]"
              />
              <img
                src={selectSpriteImage(companionSprite, { animated: allowPulse })}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="h-8 w-8 object-contain select-none"
              />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  className={`inline-block h-1.5 w-1.5 flex-none rounded-full ${
                    (runningSessionCount > 0 || Boolean(waitingPermissionTarget)) && allowPulse
                      ? "dh-dot-pulse"
                      : ""
                  }`}
                  style={{ backgroundColor: companionDotColor }}
                  aria-hidden="true"
                />
                <span className="truncate text-xs font-medium text-strong">LadyBox</span>
              </span>
              <span className="truncate text-[11px] leading-tight text-muted">
                {companionCaption}
              </span>
            </span>
          </button>

          <div className="flex flex-none items-center gap-0.5">
            <button
              type="button"
              className={`${BTN_ICON} h-6 min-h-6 w-6 flex-none text-muted hover:text-strong`}
              aria-label="打开 LadyBox 状态与分享"
              title="环境状态与分享"
              onClick={() => openManagementPage("box-status")}
            >
              <ArrowUpRight size={13} strokeWidth={1.5} aria-hidden="true" />
            </button>
            {onStopEnvironment && (
              <button
                type="button"
                className={`${BTN_ICON} h-6 min-h-6 w-6 flex-none text-muted hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]`}
                aria-label="停止虚拟机"
                title="手动停止虚拟机"
                disabled={busy}
                onClick={onStopEnvironment}
              >
                <Power size={12.5} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="relative flex-none space-y-0.5 border-t border-[var(--tone-border-subtle)] pt-1.5 pb-2.5">
        {accountMenuOpen && (
          <>
            <div
              className="fixed inset-0 z-[39] bg-transparent"
              aria-hidden="true"
              onPointerDown={(event) => {
                event.stopPropagation();
                setAccountMenuOpen(false);
              }}
            />
            <ToneGlassSurface
              ref={accountMenuRef}
              id={accountMenuId}
              tabIndex={-1}
              variant="elevated"
              rounded="lg"
              className={`${GLASS_ELEVATED} absolute right-0 bottom-full left-0 z-40 mb-1.5 max-h-[min(360px,55vh)] space-y-0.5 overflow-y-auto border-[var(--tone-border-strong)] p-1 focus:outline-none`}
              role="menu"
              aria-label="切换 Claude 账号与模型供应商"
              onKeyDown={(event) =>
                handleMenuArrowNavigation(event, accountMenuRef.current, () =>
                  setAccountMenuOpen(false),
                )
              }
            >
              {isProviderMode &&
                activeProvider &&
                onSwitchProviderModel &&
                candidateModels.length > 1 && (
                  <>
                    <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-subtle">
                      <span>当前模型</span>
                      <span className="text-[10px] font-normal text-muted">无需重启</span>
                    </div>
                    {candidateModels.slice(0, 8).map((modelId) => {
                      const selected = resolvedProviderModel === modelId;
                      return (
                        <button
                          key={modelId}
                          type="button"
                          role="menuitem"
                          tabIndex={-1}
                          disabled={modelSwitching}
                          className={`flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-sm border-0 px-2.5 py-1.5 text-left text-xs focus-visible:outline-none disabled:opacity-50 ${
                            selected
                              ? "bg-[var(--tone-bg-selected)] font-medium text-strong"
                              : "bg-transparent text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                          }`}
                          onClick={() => {
                            setAccountMenuOpen(false);
                            if (!selected) {
                              onSwitchProviderModel(activeProvider.id, modelId);
                            }
                          }}
                          title={modelId}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-1.5">
                            <Sparkles
                              size={11.5}
                              strokeWidth={1.5}
                              className="shrink-0 text-muted"
                              aria-hidden="true"
                            />
                            <span className="truncate font-mono text-[11px]">{modelId}</span>
                          </span>
                          {selected && (
                            <Check
                              size={12}
                              strokeWidth={1.5}
                              absoluteStrokeWidth
                              className="shrink-0 text-[var(--tone-success-ink)]"
                              aria-label="当前模型"
                            />
                          )}
                        </button>
                      );
                    })}
                    <div className="my-1 border-t border-[var(--tone-border-subtle)]" />
                  </>
                )}

              <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-subtle">
                Claude 官方订阅
              </div>
              {!hasDefaultAccountEntry && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={`flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-sm border-0 px-2.5 py-1.5 text-left text-xs focus-visible:outline-none ${
                    !isProviderMode && activeAccountId === "default"
                      ? "bg-[var(--tone-bg-selected)] font-medium text-strong"
                      : "bg-transparent text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                  }`}
                  onClick={() => {
                    setAccountMenuOpen(false);
                    onSwitchAccount("default");
                  }}
                >
                  <span className="truncate">{defaultAccountLabel}</span>
                  {!isProviderMode && activeAccountId === "default" && (
                    <span className="shrink-0 font-medium text-strong">当前</span>
                  )}
                </button>
              )}
              {accounts.map((acc) => {
                const targetGuestId = accountGuestId(acc);
                const selected = !isProviderMode && activeAccountId === targetGuestId;
                const boundExitLabel = acc.bound_exit_node
                  ? resolveExitNodeLabel(acc.bound_exit_node, exitNodes)
                  : "";
                const quota = summarizeAccountQuota(acc);
                const quotaToneClass =
                  quota.severity === "danger"
                    ? "text-[var(--tone-danger-ink)]"
                    : quota.severity === "warning"
                      ? "text-[var(--tone-warning-ink)]"
                      : "text-muted";
                return (
                  <button
                    key={acc.id}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={`flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-sm border-0 px-2.5 py-1.5 text-left text-xs focus-visible:outline-none ${
                      selected
                        ? "bg-[var(--tone-bg-selected)] font-medium text-strong"
                        : "bg-transparent text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                    }`}
                    onClick={() => {
                      setAccountMenuOpen(false);
                      onSwitchAccount(acc.source === "default" ? "default" : acc.id);
                    }}
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{acc.label || acc.email || "默认账号"}</span>
                      {boundExitLabel && (
                        <span className="truncate text-xs text-muted" title={boundExitLabel}>
                          绑定节点：{boundExitLabel}
                        </span>
                      )}
                    </span>
                    <span className="flex flex-none items-center gap-1.5">
                      {quota.fiveHourRemain !== null && (
                        <span
                          className={`tone-tabular font-sans text-[11px] tabular-nums ${quotaToneClass}`}
                        >
                          5h {quota.fiveHourRemain}%
                        </span>
                      )}
                      {selected && <span className="font-medium text-strong">当前</span>}
                    </span>
                  </button>
                );
              })}

              <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

              <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-subtle">
                自定义供应商
              </div>
              {providers.length === 0 ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  title="配置自定义供应商"
                  className="flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-1.5 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-[var(--tone-accent-ink)] hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
                  onClick={() => {
                    setAccountMenuOpen(false);
                    if (onManageProviders) onManageProviders();
                    else onOpenSettings();
                  }}
                >
                  <Plus size={12} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                  <span>添加自定义供应商</span>
                </button>
              ) : (
                providers.map((provider) => {
                  const selected = isProviderMode && activeProviderId === provider.id;
                  return (
                    <button
                      key={provider.id}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      disabled={providerSwitching}
                      className={`flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-sm border-0 px-2.5 py-1.5 text-left text-xs focus-visible:outline-none disabled:opacity-50 ${
                        selected
                          ? "bg-[var(--tone-bg-selected)] font-medium text-strong"
                          : "bg-transparent text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                      }`}
                      onClick={() => {
                        setAccountMenuOpen(false);
                        onActivateProvider?.(provider.id);
                      }}
                    >
                      <ProviderIconBadge
                        iconKey={provider.icon_key}
                        presetId={provider.preset_id}
                        name={provider.name}
                        baseUrl={provider.base_url}
                        boxSize="xs"
                        active={selected}
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{provider.name}</span>
                        {provider.default_model && (
                          <span className="truncate font-mono text-[11px] text-muted">
                            {provider.default_model}
                          </span>
                        )}
                      </span>
                      {selected && (
                        <span className="flex-none font-medium text-[var(--tone-success-ink)]">
                          当前
                        </span>
                      )}
                    </button>
                  );
                })
              )}

              <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

              {onOpenHandoff && activeProject && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-1.5 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
                  onClick={() => {
                    setAccountMenuOpen(false);
                    onOpenHandoff();
                  }}
                >
                  <ArrowRightLeft size={12.5} strokeWidth={1.5} aria-hidden="true" />
                  <span>上下文接力…</span>
                </button>
              )}
              {onManageProviders && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="w-full cursor-[var(--control-cursor,pointer)] rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-muted hover:bg-[var(--tone-bg-hover)] hover:text-strong focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
                  onClick={() => {
                    setAccountMenuOpen(false);
                    onManageProviders();
                  }}
                >
                  管理供应商…
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="w-full cursor-[var(--control-cursor,pointer)] rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-muted hover:bg-[var(--tone-bg-hover)] hover:text-strong focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none"
                onClick={() => {
                  setAccountMenuOpen(false);
                  onManageAccounts();
                }}
              >
                管理 Claude 账号…
              </button>
            </ToneGlassSurface>
          </>
        )}

        <button
          ref={accountTriggerRef}
          type="button"
          className="flex h-control-sm min-h-control-sm w-full cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-md border-0 bg-transparent px-2 text-xs text-ink transition-colors duration-[60ms] hover:bg-[var(--tone-bg-hover)]"
          onClick={() => {
            setProjectMenu(null);
            setSessionMenu(null);
            setAccountMenuOpen((open) => {
              const next = !open;
              if (next) onRefreshProviders?.();
              return next;
            });
          }}
          aria-haspopup="menu"
          aria-expanded={accountMenuOpen}
          aria-controls={accountMenuOpen ? accountMenuId : undefined}
          title={
            isProviderMode && resolvedProviderName
              ? `${resolvedProviderName}${resolvedProviderModel ? ` · ${resolvedProviderModel}` : ""}`
              : activeAccountLabel
          }
        >
          {providerSwitching ? (
            <LoaderCircle
              size={14}
              strokeWidth={1.5}
              className="spin flex-none text-muted"
              aria-hidden="true"
            />
          ) : isProviderMode && resolvedProviderName ? (
            <ProviderIconBadge
              iconKey={activeProvider?.icon_key}
              presetId={activeProvider?.preset_id}
              name={resolvedProviderName}
              baseUrl={activeProvider?.base_url}
              boxSize="xs"
              active
            />
          ) : (
            <UsersRound
              size={14}
              strokeWidth={1.5}
              className="flex-none text-muted"
              aria-hidden="true"
            />
          )}
          <span className="flex-1 truncate text-left">
            {isProviderMode && resolvedProviderName ? resolvedProviderName : activeAccountLabel}
          </span>
          {isProviderMode && resolvedProviderName && (
            <span
              className="h-1.5 w-1.5 flex-none rounded-full bg-[var(--tone-success)]"
              aria-hidden="true"
            />
          )}
        </button>

        <button
          type="button"
          className="flex h-control-sm min-h-control-sm w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-md border-0 bg-transparent px-2 text-xs text-ink transition-colors duration-[60ms] hover:bg-[var(--tone-bg-hover)]"
          onClick={onOpenSettings}
          aria-label="设置"
          title="设置 ⌘,"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Settings
              size={14}
              strokeWidth={1.5}
              className="flex-none text-muted"
              aria-hidden="true"
            />
            <span className="truncate">设置</span>
          </span>
          <ToneKbd className="shrink-0">⌘,</ToneKbd>
        </button>
      </div>
    </aside>
  );
}
