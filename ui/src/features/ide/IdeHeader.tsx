import {
  ArrowRightLeft,
  Check,
  ChevronDown,
  Code2,
  GitBranch,
  ImagePlus,
  LoaderCircle,
  MoreHorizontal,
  Plug,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
  UsersRound,
  WifiOff,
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
import { ToneBadge, ToneButton, TonePopover } from "../../components/tone";
import { WarmRayMark } from "../../components/WarmRayMark";
import { isKeyboardModality } from "../../focus-modality";
import type { IdeLayoutMode } from "../../stores/ide";
import { projectName } from "../../workspace-state";
import { collectProviderModelCandidates } from "../providers/providerHelpers";
import { ProviderIcon, ProviderIconBadge } from "../providers/providerIcons";
import type {
  ClaudeProviderPreset,
  ClaudeProviderRecord,
  ProviderActiveMode,
} from "../providers/types";
import { type IdeDiffResponse, summarizeAccountQuota } from "./useIdeWorkspace";

function getEnabledMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
    ),
  );
}

function accountGuestId(account: ClaudeAccountProfile): string {
  if (account.source === "default") return "default";
  return account.profile_id || account.id;
}

function resolveExitNodeLabel(boundRaw: string, exitNodes: readonly ClaudeExitNode[]): string {
  const matched = exitNodes.find((node) => node.id === boundRaw || node.name === boundRaw);
  if (matched) return matched.name;
  if (/^[0-9a-f]{24,}$/i.test(boundRaw)) return "已绑定节点";
  return boundRaw;
}

export interface IdeHeaderProps {
  activeProject: string;
  activeProjectName?: string;
  activeSessionTitle?: string;
  activeMode?: ProviderActiveMode;
  activeAccountId?: string;
  accountSignedIn?: boolean;
  accounts?: readonly ClaudeAccountProfile[];
  exitNodes?: readonly ClaudeExitNode[];
  accountSwitching?: boolean;
  activeProviderId?: string;
  activeProviderName?: string;
  activeProviderModel?: string;
  activeProviderIconKey?: string;
  activeProviderPresetId?: string;
  activeProviderBaseUrl?: string;
  providers?: readonly ClaudeProviderRecord[];
  presets?: readonly ClaudeProviderPreset[];
  providerSwitching?: boolean;
  modelSwitching?: boolean;
  diffSummary?: Pick<IdeDiffResponse, "dirty_count" | "insertions" | "deletions"> | null;
  diffDrawerOpen?: boolean;
  attaching?: boolean;
  layoutMode: IdeLayoutMode;
  modePending?: boolean;
  setupProxy?: boolean;
  isOffline?: boolean;
  onToggleLayoutMode: () => void;
  onToggleTerminal?: () => void;
  onNewTerminal?: () => void;
  onAttachImage?: () => void;
  onToggleDiffDrawer?: () => void;
  onOpenHandoff?: () => void;
  onSwitchAccount?: (accountId: string) => void;
  onActivateProvider?: (providerId: string) => void;
  onSwitchProviderModel?: (providerId: string, model: string) => void;
  onManageAccounts?: () => void;
  onReloadViewport: () => void;
  onManageProviders?: () => void;
  onConfigureProxy?: () => void;
  onOpenSafety?: () => void;
  onOpenSettings: () => void;
}

const MENU_ITEM_BASE =
  "tone-focus flex w-full cursor-[var(--control-cursor,pointer)] items-center gap-2 rounded-[var(--tone-radius-sm)] border-0 bg-transparent px-2.5 py-1.5 text-left text-xs whitespace-nowrap text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-instant)] hover:enabled:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] disabled:cursor-default disabled:opacity-45";

const MENU_KBD_CLASS =
  "tone-tabular shrink-0 border-0 bg-transparent px-0 font-mono text-xs leading-none font-normal text-[var(--tone-ink-faint)] shadow-none select-none";

export function IdeHeader({
  activeProject,
  activeProjectName,
  activeSessionTitle,
  activeMode = "subscription",
  activeAccountId = "default",
  accountSignedIn = false,
  accounts = [],
  exitNodes = [],
  accountSwitching = false,
  activeProviderId = "",
  activeProviderName = "",
  activeProviderModel = "",
  activeProviderIconKey,
  activeProviderPresetId,
  activeProviderBaseUrl,
  providers = [],
  presets = [],
  providerSwitching = false,
  modelSwitching = false,
  diffSummary,
  diffDrawerOpen = false,
  attaching = false,
  layoutMode,
  modePending = false,
  setupProxy = false,
  isOffline = false,
  onToggleLayoutMode,
  onToggleTerminal,
  onNewTerminal,
  onAttachImage,
  onToggleDiffDrawer,
  onOpenHandoff,
  onSwitchAccount,
  onActivateProvider,
  onSwitchProviderModel,
  onManageAccounts,
  onReloadViewport,
  onManageProviders,
  onConfigureProxy,
  onOpenSafety,
  onOpenSettings,
}: IdeHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [accountDropdownOpen, setAccountDropdownOpen] = useState(false);

  const menuId = useId();
  const accountMenuId = useId();
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const accountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const accountDropdownRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen && !accountDropdownOpen) return undefined;
    const activeContainer = menuOpen ? menuRef.current : accountDropdownRef.current;
    const activeTrigger = menuOpen ? menuTriggerRef.current : accountTriggerRef.current;
    const frameId = requestAnimationFrame(() => {
      if (isKeyboardModality()) {
        (getEnabledMenuItems(activeContainer)[0] ?? activeContainer)?.focus();
      } else {
        activeContainer?.focus();
      }
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        setAccountDropdownOpen(false);
        activeTrigger?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen, accountDropdownOpen]);

  const handleContainerKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    container: HTMLElement | null,
    close: () => void,
    trigger: HTMLElement | null,
  ) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      trigger?.focus();
      return;
    }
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
      close();
    }
  };

  const projLabel =
    activeProjectName || (activeProject ? projectName(activeProject) : "未选择项目");
  const convLabel = activeSessionTitle || "新对话";
  const showProviderPill = activeMode === "provider" && Boolean(activeProviderName);
  const activeProviderRecord = useMemo(
    () =>
      showProviderPill ? (providers.find((item) => item.id === activeProviderId) ?? null) : null,
    [showProviderPill, providers, activeProviderId],
  );
  const candidateModels = useMemo(
    () => collectProviderModelCandidates(activeProviderRecord, presets, activeProviderModel),
    [activeProviderRecord, presets, activeProviderModel],
  );
  const hasProviderDropdownActions = Boolean(
    onSwitchProviderModel || onActivateProvider || onSwitchAccount || onManageProviders,
  );
  const sourceBusy = accountSwitching || providerSwitching || modelSwitching;

  const hasDefaultEntry = accounts.some((item) => item.source === "default");
  const activeAccount = accounts.find((item) => accountGuestId(item) === activeAccountId) ?? null;
  const officialSignedIn = accountSignedIn || accounts.some((item) => item.status !== "signed_out");
  const showAccountPill =
    activeMode !== "provider" &&
    Boolean(onSwitchAccount) &&
    (accounts.length > 0 || officialSignedIn);
  const activeAccountLabel = activeAccount
    ? activeAccount.label || activeAccount.email || "默认账号"
    : "默认账号";
  const activeQuota = summarizeAccountQuota(activeAccount);
  const activeQuotaToneClass =
    activeQuota.severity === "danger"
      ? "text-[var(--tone-danger-ink)]"
      : activeQuota.severity === "warning"
        ? "text-[var(--tone-warning-ink)]"
        : "text-[var(--tone-ink-muted)]";
  const activeAccountDotClass =
    activeQuota.severity === "danger"
      ? "bg-[var(--tone-danger)]"
      : activeQuota.severity === "warning"
        ? "bg-[var(--tone-warning)]"
        : "bg-[var(--tone-success)]";

  const pillTriggerClass =
    "tone-pressable tone-focus inline-flex h-6 max-w-full min-w-0 cursor-[var(--control-cursor,pointer)] items-center gap-1.5 rounded-full border border-transparent bg-transparent px-2 text-xs text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] aria-expanded:bg-[var(--tone-bg-active)] aria-expanded:text-[var(--tone-ink)] disabled:opacity-50";

  const providerTriggerButton = (
    <button
      ref={accountTriggerRef}
      type="button"
      disabled={sourceBusy}
      onClick={
        !hasProviderDropdownActions
          ? () => {
              (onManageProviders ?? onOpenSettings)();
            }
          : undefined
      }
      aria-haspopup={hasProviderDropdownActions ? "menu" : undefined}
      aria-expanded={hasProviderDropdownActions ? accountDropdownOpen : undefined}
      aria-controls={hasProviderDropdownActions && accountDropdownOpen ? accountMenuId : undefined}
      className={pillTriggerClass}
      title={`${activeProviderName}${activeProviderModel ? ` · ${activeProviderModel}` : ""}（点击切换模型或供应商）`}
      aria-label={`当前模型供应商 ${activeProviderName}${activeProviderModel ? ` ${activeProviderModel}` : ""}`}
    >
      {sourceBusy ? (
        <LoaderCircle
          size={12}
          strokeWidth={1.5}
          className="spin shrink-0 text-[var(--tone-ink-muted)]"
          aria-hidden="true"
        />
      ) : (
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-success)]"
          aria-hidden="true"
        />
      )}
      <ProviderIcon
        iconKey={activeProviderIconKey}
        presetId={activeProviderPresetId}
        name={activeProviderName}
        baseUrl={activeProviderBaseUrl}
        size={12}
      />
      <span className="max-w-[160px] truncate font-medium">{activeProviderName}</span>
      {activeProviderModel && (
        <>
          <span
            className="shrink-0 text-[var(--tone-ink-faint)] max-[900px]:hidden"
            aria-hidden="true"
          >
            ·
          </span>
          <span className="max-w-[180px] truncate font-mono text-xs text-[var(--tone-ink-muted)] max-[900px]:hidden">
            {activeProviderModel}
          </span>
        </>
      )}
      {hasProviderDropdownActions && (
        <ChevronDown
          size={11}
          strokeWidth={1.5}
          className="shrink-0 text-[var(--tone-ink-muted)]"
          aria-hidden="true"
        />
      )}
    </button>
  );

  const accountTriggerButton = (
    <button
      ref={accountTriggerRef}
      type="button"
      disabled={sourceBusy}
      aria-haspopup="menu"
      aria-expanded={accountDropdownOpen}
      aria-controls={accountDropdownOpen ? accountMenuId : undefined}
      aria-label={`当前 Claude 账号 ${activeAccountLabel}${
        activeQuota.fiveHourRemain !== null ? ` · 5h ${activeQuota.fiveHourRemain}%` : ""
      }`}
      title={
        activeQuota.fiveHourRemain !== null && activeQuota.fiveHourUsed !== null
          ? `${activeAccountLabel} · 5h 剩余 ${activeQuota.fiveHourRemain}%（已用 ${activeQuota.fiveHourUsed}%）`
          : activeAccountLabel
      }
      className={pillTriggerClass}
    >
      {sourceBusy ? (
        <LoaderCircle
          size={12}
          strokeWidth={1.5}
          className="spin shrink-0 text-[var(--tone-ink-muted)]"
        />
      ) : (
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${activeAccountDotClass}`}
          aria-hidden="true"
        />
      )}
      <span className="max-w-[132px] truncate font-medium">{activeAccountLabel}</span>
      {activeQuota.fiveHourRemain !== null && (
        <>
          <span className="shrink-0 text-[var(--tone-ink-faint)]" aria-hidden="true">
            ·
          </span>
          <span
            className={`tone-tabular shrink-0 font-sans font-medium tabular-nums ${activeQuotaToneClass}`}
          >
            5h {activeQuota.fiveHourRemain}%
          </span>
        </>
      )}
      <ChevronDown
        size={11}
        strokeWidth={1.5}
        className="shrink-0 text-[var(--tone-ink-muted)]"
        aria-hidden="true"
      />
    </button>
  );

  return (
    <header className="ide-header relative z-20 flex h-workbench-header min-h-workbench-header flex-none items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-3 select-none">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <nav className="flex min-w-0 items-center gap-1.5 text-sm" aria-label="当前工作区位置">
          <span
            className="max-w-[180px] truncate font-medium text-[var(--tone-ink-muted)]"
            title={projLabel}
          >
            {projLabel}
          </span>
          <span className="text-[var(--tone-ink-faint)]">/</span>
          <span
            className="max-w-[320px] truncate font-medium text-[var(--tone-ink)]"
            title={convLabel}
          >
            {convLabel}
          </span>
        </nav>

        {(showProviderPill || showAccountPill) && (
          <div className="relative max-w-[min(420px,42vw)] flex-none">
            {showProviderPill && !hasProviderDropdownActions ? (
              providerTriggerButton
            ) : (
              <TonePopover
                open={accountDropdownOpen}
                onOpenChange={(next) => {
                  if (next) setMenuOpen(false);
                  setAccountDropdownOpen(next);
                }}
                side="bottom"
                align="start"
                sideOffset={4}
                locale="zh"
                className="w-72 min-w-[288px] p-1"
                trigger={showProviderPill ? providerTriggerButton : accountTriggerButton}
              >
                <div
                  ref={accountDropdownRef}
                  id={accountMenuId}
                  tabIndex={-1}
                  className="tone-scrollbar tone-focus max-h-[min(420px,68vh)] space-y-0.5 overflow-y-auto"
                  role="menu"
                  aria-label={showProviderPill ? "快速切换模型与供应商" : "快速切换 Claude 账号"}
                  onKeyDown={(event) =>
                    handleContainerKeyDown(
                      event,
                      accountDropdownRef.current,
                      () => setAccountDropdownOpen(false),
                      accountTriggerRef.current,
                    )
                  }
                >
                  {showProviderPill &&
                    onSwitchProviderModel &&
                    activeProviderId &&
                    candidateModels.length > 0 && (
                      <>
                        <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-0.5 text-xs font-medium text-[var(--tone-ink-faint)]">
                          <span>快速切换模型</span>
                          <ToneBadge tone="neutral" variant="soft" className="px-1.5 py-0">
                            无需重启
                          </ToneBadge>
                        </div>
                        {candidateModels.slice(0, 12).map((modelId) => {
                          const selected = activeProviderModel === modelId;
                          return (
                            <button
                              key={modelId}
                              type="button"
                              role="menuitem"
                              tabIndex={-1}
                              disabled={modelSwitching}
                              className={`tone-focus flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] border-0 px-2.5 py-1.5 text-left text-xs disabled:opacity-50 ${
                                selected
                                  ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                                  : "bg-transparent text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                              }`}
                              onClick={() => {
                                setAccountDropdownOpen(false);
                                if (!selected) {
                                  onSwitchProviderModel(activeProviderId, modelId);
                                }
                              }}
                              title={modelId}
                            >
                              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                                <Sparkles
                                  size={12}
                                  strokeWidth={1.5}
                                  className="shrink-0 text-[var(--tone-ink-muted)]"
                                  aria-hidden="true"
                                />
                                <span className="truncate font-mono text-xs">{modelId}</span>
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

                  {onSwitchAccount &&
                    (accounts.length > 0 || officialSignedIn || showAccountPill) && (
                      <>
                        {(providers.length > 0 || showProviderPill) && (
                          <div className="px-2.5 pt-1 pb-0.5 text-xs font-medium text-[var(--tone-ink-faint)]">
                            Claude 官方订阅
                          </div>
                        )}
                        {!hasDefaultEntry && (
                          <button
                            type="button"
                            role="menuitem"
                            tabIndex={-1}
                            className={`tone-focus flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] border-0 px-2.5 py-1.5 text-left text-xs ${
                              activeMode !== "provider" && activeAccountId === "default"
                                ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                                : "bg-transparent text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                            }`}
                            onClick={() => {
                              setAccountDropdownOpen(false);
                              onSwitchAccount("default");
                            }}
                          >
                            <span className="flex min-w-0 items-center gap-1.5 truncate">
                              <UsersRound size={12.5} strokeWidth={1.5} aria-hidden="true" />
                              <span className="truncate">默认账号</span>
                            </span>
                            {activeMode !== "provider" && activeAccountId === "default" && (
                              <span className="shrink-0 font-medium text-[var(--tone-ink)]">
                                当前
                              </span>
                            )}
                          </button>
                        )}

                        {accounts.map((acc) => {
                          const guestId = accountGuestId(acc);
                          const selected = activeMode !== "provider" && activeAccountId === guestId;
                          const quota = summarizeAccountQuota(acc);
                          const exitLabel = acc.bound_exit_node
                            ? resolveExitNodeLabel(acc.bound_exit_node, exitNodes)
                            : "";
                          const quotaTone =
                            quota.severity === "danger"
                              ? "text-[var(--tone-danger-ink)]"
                              : quota.severity === "warning"
                                ? "text-[var(--tone-warning-ink)]"
                                : "text-[var(--tone-ink-muted)]";

                          return (
                            <button
                              key={acc.id}
                              type="button"
                              role="menuitem"
                              tabIndex={-1}
                              className={`tone-focus flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] border-0 px-2.5 py-1.5 text-left text-xs ${
                                selected
                                  ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                                  : "bg-transparent text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                              }`}
                              onClick={() => {
                                setAccountDropdownOpen(false);
                                onSwitchAccount(acc.source === "default" ? "default" : acc.id);
                              }}
                            >
                              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span className="truncate">
                                  {acc.label || acc.email || "默认账号"}
                                </span>
                                {exitLabel && (
                                  <span className="truncate text-xs text-[var(--tone-ink-muted)]">
                                    {exitLabel}
                                  </span>
                                )}
                              </span>
                              <span className="tone-tabular flex shrink-0 items-center gap-1.5 font-sans tabular-nums">
                                {quota.fiveHourRemain !== null && (
                                  <span className={`text-xs ${quotaTone}`}>
                                    5h {quota.fiveHourRemain}%
                                  </span>
                                )}
                                {quota.sevenDayRemain !== null && (
                                  <span className="text-xs text-[var(--tone-ink-muted)]">
                                    7d {quota.sevenDayRemain}%
                                  </span>
                                )}
                                {selected && (
                                  <span className="font-medium text-[var(--tone-ink)]">当前</span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </>
                    )}

                  {onActivateProvider && providers.length > 0 && (
                    <>
                      <div className="my-1 border-t border-[var(--tone-border-subtle)]" />
                      <div className="px-2.5 pt-1 pb-0.5 text-xs font-medium text-[var(--tone-ink-faint)]">
                        自定义供应商
                      </div>
                      {providers.map((provider) => {
                        const selected =
                          activeMode === "provider" && activeProviderId === provider.id;
                        return (
                          <button
                            key={provider.id}
                            type="button"
                            role="menuitem"
                            tabIndex={-1}
                            disabled={providerSwitching}
                            className={`tone-focus flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] border-0 px-2.5 py-1.5 text-left text-xs disabled:opacity-50 ${
                              selected
                                ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                                : "bg-transparent text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                            }`}
                            onClick={() => {
                              setAccountDropdownOpen(false);
                              if (!selected) {
                                onActivateProvider(provider.id);
                              }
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
                                <span className="truncate font-mono text-xs text-[var(--tone-ink-muted)]">
                                  {provider.default_model}
                                </span>
                              )}
                            </span>
                            {selected && (
                              <span className="shrink-0 font-medium text-[var(--tone-success-ink)]">
                                当前
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </>
                  )}

                  <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

                  {onOpenHandoff && (
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      disabled={!activeProject}
                      className={MENU_ITEM_BASE}
                      onClick={() => {
                        setAccountDropdownOpen(false);
                        onOpenHandoff();
                      }}
                    >
                      <ArrowRightLeft size={12.5} strokeWidth={1.5} aria-hidden="true" />
                      <span>上下文接力</span>
                    </button>
                  )}

                  {onManageProviders && (
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      className={`${MENU_ITEM_BASE} text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]`}
                      onClick={() => {
                        setAccountDropdownOpen(false);
                        onManageProviders();
                      }}
                    >
                      <Plug size={12.5} strokeWidth={1.5} aria-hidden="true" />
                      <span>管理模型供应商…</span>
                    </button>
                  )}

                  {onManageAccounts && (
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      className={`${MENU_ITEM_BASE} text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]`}
                      onClick={() => {
                        setAccountDropdownOpen(false);
                        onManageAccounts();
                      }}
                    >
                      <UsersRound size={12.5} strokeWidth={1.5} aria-hidden="true" />
                      <span>管理 Claude 账号…</span>
                    </button>
                  )}
                </div>
              </TonePopover>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-none items-center gap-1">
        {onToggleDiffDrawer && diffSummary && diffSummary.dirty_count > 0 && (
          <ToneButton
            variant="ghost"
            size="xs"
            onClick={onToggleDiffDrawer}
            aria-pressed={diffDrawerOpen}
            aria-label={`查看 Git 改动：${diffSummary.dirty_count} 文件 +${diffSummary.insertions} -${diffSummary.deletions}`}
            title="查看 Git 改动"
            className="tone-tabular h-7 px-2 text-xs whitespace-nowrap tabular-nums aria-pressed:bg-[var(--tone-bg-active)] aria-pressed:font-medium aria-pressed:text-[var(--tone-ink)]"
          >
            <GitBranch size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>{diffSummary.dirty_count} 文件</span>
            <span className="text-[var(--tone-success-ink)]">+{diffSummary.insertions}</span>
            <span className="text-[var(--tone-danger-ink)]">-{diffSummary.deletions}</span>
          </ToneButton>
        )}

        {layoutMode === "ide" && (
          <ToneButton
            variant="ghost"
            size="xs"
            className="h-7 px-2 text-xs whitespace-nowrap"
            disabled={modePending || !activeProject}
            onClick={onToggleLayoutMode}
            title="返回纯净对话 ⌘⇧E"
          >
            <WarmRayMark size={13} className="text-current" />
            <span>纯净对话</span>
          </ToneButton>
        )}

        <div className="relative">
          <TonePopover
            open={menuOpen}
            onOpenChange={(next) => {
              if (next) setAccountDropdownOpen(false);
              setMenuOpen(next);
            }}
            side="bottom"
            align="end"
            sideOffset={4}
            locale="zh"
            className="w-56 min-w-[224px] p-1"
            trigger={
              <ToneButton
                ref={menuTriggerRef}
                variant="ghost"
                size="icon-sm"
                className="h-7 w-7 enabled:text-[var(--tone-ink-muted)] enabled:hover:text-[var(--tone-ink)] aria-expanded:bg-[var(--tone-bg-active)] aria-expanded:text-[var(--tone-ink)]"
                aria-label="工作区菜单"
                title="工作区菜单"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-controls={menuOpen ? menuId : undefined}
              >
                <MoreHorizontal size={15} strokeWidth={1.5} aria-hidden="true" />
              </ToneButton>
            }
          >
            <div
              ref={menuRef}
              id={menuId}
              tabIndex={-1}
              className="tone-focus space-y-0.5"
              role="menu"
              aria-label="工作区菜单"
              onKeyDown={(event) =>
                handleContainerKeyDown(
                  event,
                  menuRef.current,
                  () => setMenuOpen(false),
                  menuTriggerRef.current,
                )
              }
            >
              {onAttachImage && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={!activeProject || attaching}
                  className={MENU_ITEM_BASE}
                  onClick={() => {
                    setMenuOpen(false);
                    onAttachImage();
                  }}
                >
                  {attaching ? (
                    <LoaderCircle
                      size={13}
                      strokeWidth={1.5}
                      className="spin shrink-0"
                      aria-hidden="true"
                    />
                  ) : (
                    <ImagePlus
                      size={13}
                      strokeWidth={1.5}
                      className="shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate">附加图片或文件…</span>
                </button>
              )}

              {onToggleTerminal && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={!activeProject}
                  aria-label="终端 ⌘J"
                  className={MENU_ITEM_BASE}
                  onClick={() => {
                    setMenuOpen(false);
                    onToggleTerminal();
                  }}
                >
                  <SquareTerminal
                    size={13}
                    strokeWidth={1.5}
                    className="shrink-0"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">终端</span>
                  <kbd className={MENU_KBD_CLASS}>⌘J</kbd>
                </button>
              )}

              {onNewTerminal && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={!activeProject}
                  className={MENU_ITEM_BASE}
                  onClick={() => {
                    setMenuOpen(false);
                    onNewTerminal();
                  }}
                >
                  <SquareTerminal
                    size={13}
                    strokeWidth={1.5}
                    className="shrink-0"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">新建内置终端</span>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={modePending || !activeProject}
                aria-label={layoutMode === "pure" ? "切换完整 IDE ⌘⇧E" : "返回纯净对话 ⌘⇧E"}
                className={MENU_ITEM_BASE}
                onClick={() => {
                  setMenuOpen(false);
                  onToggleLayoutMode();
                }}
              >
                {layoutMode === "pure" ? (
                  <Code2 size={13} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                ) : (
                  <WarmRayMark size={13} className="shrink-0 text-current" />
                )}
                <span className="min-w-0 flex-1 truncate">
                  {layoutMode === "pure" ? "切换完整 IDE" : "返回纯净对话"}
                </span>
                <kbd className={MENU_KBD_CLASS}>⌘⇧E</kbd>
              </button>

              <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

              {onToggleDiffDrawer && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={!activeProject}
                  className={MENU_ITEM_BASE}
                  onClick={() => {
                    setMenuOpen(false);
                    onToggleDiffDrawer();
                  }}
                >
                  <GitBranch size={13} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">查看 Git 改动</span>
                </button>
              )}

              {onOpenHandoff && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={!activeProject}
                  className={MENU_ITEM_BASE}
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenHandoff();
                  }}
                >
                  <ArrowRightLeft
                    size={13}
                    strokeWidth={1.5}
                    className="shrink-0"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">上下文接力…</span>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={!activeProject}
                className={MENU_ITEM_BASE}
                onClick={() => {
                  setMenuOpen(false);
                  onReloadViewport();
                }}
              >
                <RefreshCw size={13} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">重新连接当前视图</span>
              </button>

              <div className="my-1 border-t border-[var(--tone-border-subtle)]" />

              {onManageProviders && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={MENU_ITEM_BASE}
                  onClick={() => {
                    setMenuOpen(false);
                    onManageProviders();
                  }}
                >
                  <Plug size={13} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">管理模型供应商…</span>
                </button>
              )}

              {onManageAccounts && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={MENU_ITEM_BASE}
                  onClick={() => {
                    setMenuOpen(false);
                    onManageAccounts();
                  }}
                >
                  <UsersRound size={13} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">管理 Claude 账号…</span>
                </button>
              )}

              {setupProxy && onConfigureProxy && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={MENU_ITEM_BASE}
                  onClick={() => {
                    setMenuOpen(false);
                    onConfigureProxy();
                  }}
                >
                  <WifiOff size={13} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">配置代理…</span>
                </button>
              )}

              {!setupProxy && isOffline && onOpenSafety && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={MENU_ITEM_BASE}
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSafety();
                  }}
                >
                  <ShieldCheck
                    size={13}
                    strokeWidth={1.5}
                    className="shrink-0"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">查看网络检查</span>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-label="打开设置 ⌘,"
                className={MENU_ITEM_BASE}
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSettings();
                }}
              >
                <Settings size={13} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">打开设置</span>
                <kbd className={MENU_KBD_CLASS}>⌘,</kbd>
              </button>
            </div>
          </TonePopover>
        </div>
      </div>
    </header>
  );
}
