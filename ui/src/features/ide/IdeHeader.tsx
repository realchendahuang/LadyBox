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
  Sparkles,
  SquareTerminal,
  UsersRound,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ClaudeAccountProfile, ClaudeExitNode } from "../../claude-accounts";
import { ToneGlassBar, ToneGlassSurface, TonePortal } from "../../components/tone";
import { WarmRayMark } from "../../components/WarmRayMark";
import { isKeyboardModality } from "../../focus-modality";
import { BTN_ICON, GLASS_ELEVATED } from "../../panel-ui";
import type { IdeLayoutMode } from "../../stores/ide";
import { useNativeOverlayMask } from "../../stores/native-overlay";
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
  onOpenSettings: () => void;
}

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
  onOpenSettings,
}: IdeHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<{ top: number; right: number } | null>(null);
  const [accountDropdownOpen, setAccountDropdownOpen] = useState(false);
  const [accountDropdownPos, setAccountDropdownPos] = useState<{
    top: number;
    left: number;
  } | null>(null);

  const menuId = useId();
  const accountMenuId = useId();
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const accountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const accountDropdownRef = useRef<HTMLDivElement | null>(null);

  useNativeOverlayMask(menuOpen || accountDropdownOpen);

  useLayoutEffect(() => {
    if (!menuOpen) {
      setMenuPosition(null);
      return undefined;
    }
    const updatePosition = () => {
      const rect = menuTriggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setMenuPosition({
        top: Math.round(rect.bottom + 4),
        right: Math.max(8, Math.round(window.innerWidth - rect.right)),
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [menuOpen]);

  useLayoutEffect(() => {
    if (!accountDropdownOpen) {
      setAccountDropdownPos(null);
      return undefined;
    }
    const updatePosition = () => {
      const rect = accountTriggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const maxLeft = Math.max(8, window.innerWidth - 268);
      setAccountDropdownPos({
        top: Math.round(rect.bottom + 4),
        left: Math.max(8, Math.min(Math.round(rect.left), maxLeft)),
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [accountDropdownOpen]);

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
  ) => {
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
  const showUnifiedDropdown = accountDropdownOpen && (showProviderPill || showAccountPill);
  const activeAccountLabel = activeAccount
    ? activeAccount.label || activeAccount.email || "默认账号"
    : "默认账号";
  const activeQuota = summarizeAccountQuota(activeAccount);
  const activeQuotaToneClass =
    activeQuota.severity === "danger"
      ? "text-[var(--tone-danger-ink)]"
      : activeQuota.severity === "warning"
        ? "text-[var(--tone-warning-ink)]"
        : "text-muted";
  const activeAccountDotClass =
    activeQuota.severity === "danger"
      ? "bg-[var(--tone-danger)]"
      : activeQuota.severity === "warning"
        ? "bg-[var(--tone-warning)]"
        : "bg-[var(--tone-success)]";

  return (
    <ToneGlassBar
      as="header"
      edge="bottom"
      className="ide-header min-h-workbench-header h-workbench-header flex items-center justify-between gap-2 px-3 flex-none select-none relative z-20"
    >
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <nav className="flex items-center gap-1.5 min-w-0 text-sm" aria-label="当前工作区位置">
          <span className="font-medium text-muted truncate max-w-[180px]" title={projLabel}>
            {projLabel}
          </span>
          <span className="text-subtle">/</span>
          <span className="font-medium text-strong truncate max-w-[320px]" title={convLabel}>
            {convLabel}
          </span>
        </nav>

        {(showProviderPill || showAccountPill) && (
          <div className="relative flex-none max-w-[min(420px,42vw)]">
            {showProviderPill ? (
              <button
                ref={accountTriggerRef}
                type="button"
                disabled={sourceBusy}
                onClick={() => {
                  if (!hasProviderDropdownActions) {
                    (onManageProviders ?? onOpenSettings)();
                    return;
                  }
                  setMenuOpen(false);
                  setAccountDropdownOpen((open) => !open);
                }}
                aria-haspopup={hasProviderDropdownActions ? "menu" : undefined}
                aria-expanded={hasProviderDropdownActions ? accountDropdownOpen : undefined}
                aria-controls={
                  hasProviderDropdownActions && accountDropdownOpen ? accountMenuId : undefined
                }
                className="dh-press tone-glass-lens tone-glass-interactive inline-flex items-center gap-1.5 h-6 min-w-0 max-w-full px-2 rounded-full text-xs text-strong cursor-[var(--control-cursor,pointer)] disabled:opacity-50"
                title={`${activeProviderName}${activeProviderModel ? ` · ${activeProviderModel}` : ""}（点击切换模型或供应商）`}
                aria-label={`当前模型供应商 ${activeProviderName}${activeProviderModel ? ` ${activeProviderModel}` : ""}`}
              >
                {sourceBusy ? (
                  <LoaderCircle
                    size={12}
                    strokeWidth={1.5}
                    className="spin text-muted shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-[var(--tone-success)] shrink-0"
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
                <span className="font-medium truncate max-w-[160px]">{activeProviderName}</span>
                {activeProviderModel && (
                  <>
                    <span className="text-subtle shrink-0 max-[900px]:hidden" aria-hidden="true">
                      ·
                    </span>
                    <span className="font-mono text-[11px] text-muted truncate max-w-[180px] max-[900px]:hidden">
                      {activeProviderModel}
                    </span>
                  </>
                )}
                {hasProviderDropdownActions && (
                  <ChevronDown
                    size={11}
                    strokeWidth={1.5}
                    className="text-muted shrink-0"
                    aria-hidden="true"
                  />
                )}
              </button>
            ) : (
              <button
                ref={accountTriggerRef}
                type="button"
                disabled={sourceBusy}
                onClick={() => {
                  setMenuOpen(false);
                  setAccountDropdownOpen((open) => !open);
                }}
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
                className="dh-press tone-glass-lens tone-glass-interactive inline-flex items-center gap-1.5 h-6 px-2 rounded-full text-xs text-strong cursor-[var(--control-cursor,pointer)] disabled:opacity-50"
              >
                {sourceBusy ? (
                  <LoaderCircle size={12} strokeWidth={1.5} className="spin text-muted shrink-0" />
                ) : (
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${activeAccountDotClass}`}
                    aria-hidden="true"
                  />
                )}
                <span className="font-medium truncate max-w-[132px]">{activeAccountLabel}</span>
                {activeQuota.fiveHourRemain !== null && (
                  <>
                    <span className="text-subtle shrink-0" aria-hidden="true">
                      ·
                    </span>
                    <span
                      className={`font-sans tone-tabular tabular-nums font-medium shrink-0 ${activeQuotaToneClass}`}
                    >
                      5h {activeQuota.fiveHourRemain}%
                    </span>
                  </>
                )}
                <ChevronDown
                  size={11}
                  strokeWidth={1.5}
                  className="text-muted shrink-0"
                  aria-hidden="true"
                />
              </button>
            )}

            {showUnifiedDropdown && (
              <TonePortal>
                <div
                  className="fixed inset-0 z-[49] bg-transparent"
                  aria-hidden="true"
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    setAccountDropdownOpen(false);
                  }}
                />
                <ToneGlassSurface
                  ref={accountDropdownRef}
                  id={accountMenuId}
                  tabIndex={-1}
                  variant="elevated"
                  rounded="lg"
                  style={
                    accountDropdownPos
                      ? { top: accountDropdownPos.top, left: accountDropdownPos.left }
                      : undefined
                  }
                  className={`${GLASS_ELEVATED} fixed z-50 w-72 p-1 border-[var(--tone-border-strong)] max-h-[min(420px,68vh)] overflow-y-auto space-y-0.5 focus:outline-none`}
                  role="menu"
                  aria-label={showProviderPill ? "快速切换模型与供应商" : "快速切换 Claude 账号"}
                  onKeyDown={(event) =>
                    handleContainerKeyDown(event, accountDropdownRef.current, () =>
                      setAccountDropdownOpen(false),
                    )
                  }
                >
                  {showProviderPill &&
                    onSwitchProviderModel &&
                    activeProviderId &&
                    candidateModels.length > 0 && (
                      <>
                        <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-subtle">
                          <span>快速切换模型</span>
                          <span className="text-[10px] font-normal text-muted">无需重启</span>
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
                              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-sm text-xs border-0 text-left cursor-[var(--control-cursor,pointer)] focus-visible:outline-none disabled:opacity-50 ${
                                selected
                                  ? "bg-[var(--tone-bg-selected)] text-strong font-medium"
                                  : "bg-transparent text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                              }`}
                              onClick={() => {
                                setAccountDropdownOpen(false);
                                if (!selected) {
                                  onSwitchProviderModel(activeProviderId, modelId);
                                }
                              }}
                              title={modelId}
                            >
                              <span className="flex items-center gap-1.5 min-w-0 flex-1">
                                <Sparkles
                                  size={11.5}
                                  strokeWidth={1.5}
                                  className="text-muted shrink-0"
                                  aria-hidden="true"
                                />
                                <span className="font-mono text-[11.5px] truncate">{modelId}</span>
                              </span>
                              {selected && (
                                <Check
                                  size={12}
                                  strokeWidth={1.5}
                                  absoluteStrokeWidth
                                  className="text-[var(--tone-success-ink)] shrink-0"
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
                          <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-subtle">
                            Claude 官方订阅
                          </div>
                        )}
                        {!hasDefaultEntry && (
                          <button
                            type="button"
                            role="menuitem"
                            tabIndex={-1}
                            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-sm text-xs border-0 text-left cursor-[var(--control-cursor,pointer)] focus-visible:outline-none ${
                              activeMode !== "provider" && activeAccountId === "default"
                                ? "bg-[var(--tone-bg-selected)] text-strong font-medium"
                                : "bg-transparent text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                            }`}
                            onClick={() => {
                              setAccountDropdownOpen(false);
                              onSwitchAccount("default");
                            }}
                          >
                            <span className="flex items-center gap-1.5 min-w-0 truncate">
                              <UsersRound size={12.5} strokeWidth={1.5} aria-hidden="true" />
                              <span className="truncate">默认账号</span>
                            </span>
                            {activeMode !== "provider" && activeAccountId === "default" && (
                              <span className="text-strong font-medium shrink-0">当前</span>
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
                                : "text-muted";

                          return (
                            <button
                              key={acc.id}
                              type="button"
                              role="menuitem"
                              tabIndex={-1}
                              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-sm text-xs border-0 text-left cursor-[var(--control-cursor,pointer)] focus-visible:outline-none ${
                                selected
                                  ? "bg-[var(--tone-bg-selected)] text-strong font-medium"
                                  : "bg-transparent text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
                              }`}
                              onClick={() => {
                                setAccountDropdownOpen(false);
                                onSwitchAccount(acc.source === "default" ? "default" : acc.id);
                              }}
                            >
                              <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                                <span className="truncate">
                                  {acc.label || acc.email || "默认账号"}
                                </span>
                                {exitLabel && (
                                  <span className="truncate text-[11px] text-muted">
                                    {exitLabel}
                                  </span>
                                )}
                              </span>
                              <span className="flex items-center gap-1.5 font-sans tone-tabular tabular-nums shrink-0">
                                {quota.fiveHourRemain !== null && (
                                  <span className={`text-[11px] ${quotaTone}`}>
                                    5h {quota.fiveHourRemain}%
                                  </span>
                                )}
                                {quota.sevenDayRemain !== null && (
                                  <span className="text-[11px] text-muted">
                                    7d {quota.sevenDayRemain}%
                                  </span>
                                )}
                                {selected && <span className="text-strong font-medium">当前</span>}
                              </span>
                            </button>
                          );
                        })}
                      </>
                    )}

                  {onActivateProvider && providers.length > 0 && (
                    <>
                      <div className="my-1 border-t border-[var(--tone-border-subtle)]" />
                      <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-subtle">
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
                            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-sm text-xs border-0 text-left cursor-[var(--control-cursor,pointer)] focus-visible:outline-none disabled:opacity-50 ${
                              selected
                                ? "bg-[var(--tone-bg-selected)] text-strong font-medium"
                                : "bg-transparent text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)]"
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
                            <span className="min-w-0 flex-1 flex flex-col">
                              <span className="truncate">{provider.name}</span>
                              {provider.default_model && (
                                <span className="truncate text-[11px] font-mono text-muted">
                                  {provider.default_model}
                                </span>
                              )}
                            </span>
                            {selected && (
                              <span className="text-[var(--tone-success-ink)] font-medium shrink-0">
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
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:enabled:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none bg-transparent border-0 cursor-[var(--control-cursor,pointer)] disabled:opacity-45 disabled:cursor-default"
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
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-muted hover:text-strong hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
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
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-muted hover:text-strong hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none bg-transparent border-0 cursor-[var(--control-cursor,pointer)]"
                      onClick={() => {
                        setAccountDropdownOpen(false);
                        onManageAccounts();
                      }}
                    >
                      <UsersRound size={12.5} strokeWidth={1.5} aria-hidden="true" />
                      <span>管理 Claude 账号…</span>
                    </button>
                  )}
                </ToneGlassSurface>
              </TonePortal>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center gap-1.5 flex-none">
        {onToggleDiffDrawer && diffSummary && diffSummary.dirty_count > 0 && (
          <button
            type="button"
            onClick={onToggleDiffDrawer}
            aria-pressed={diffDrawerOpen}
            aria-label={`查看 Git 改动：${diffSummary.dirty_count} 文件 +${diffSummary.insertions} -${diffSummary.deletions}`}
            title="查看 Git 改动"
            className={`dh-press inline-flex items-center gap-1.5 h-7 px-2.5 rounded-sm text-xs font-medium font-sans tone-tabular tabular-nums whitespace-nowrap cursor-[var(--control-cursor,pointer)] ${
              diffDrawerOpen
                ? "tone-glass-pill-active text-strong"
                : "tone-glass-lens tone-glass-interactive text-ink"
            }`}
          >
            <GitBranch size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>{diffSummary.dirty_count} 文件</span>
            <span className="text-[var(--tone-success-ink)]">+{diffSummary.insertions}</span>
            <span className="text-[var(--tone-danger-ink)]">-{diffSummary.deletions}</span>
          </button>
        )}

        {onAttachImage && (
          <button
            type="button"
            className="dh-press tone-glass-lens tone-glass-interactive inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-sm text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,pointer)] disabled:opacity-45 text-ink hover:enabled:text-strong"
            disabled={!activeProject || attaching}
            onClick={onAttachImage}
            aria-label="贴图"
            title="粘贴图片或选择文件附加给 Claude"
          >
            {attaching ? (
              <LoaderCircle size={13} strokeWidth={1.5} className="spin" aria-hidden="true" />
            ) : (
              <ImagePlus size={13} strokeWidth={1.5} aria-hidden="true" />
            )}
            <span>贴图</span>
          </button>
        )}

        {onToggleTerminal && (
          <button
            type="button"
            className="dh-press tone-glass-lens tone-glass-interactive inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-sm text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,pointer)] disabled:opacity-45 text-ink hover:enabled:text-strong"
            disabled={!activeProject}
            onClick={onToggleTerminal}
            title="终端 ⌘J"
          >
            <SquareTerminal size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>终端</span>
          </button>
        )}

        <button
          type="button"
          className={`dh-press inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-sm text-xs font-medium whitespace-nowrap cursor-[var(--control-cursor,pointer)] disabled:opacity-45 transition-[background-color,border-color,color,box-shadow] duration-[var(--tone-dur-instant)] ${
            layoutMode === "ide"
              ? "bg-[var(--tone-primary)] hover:enabled:bg-[var(--tone-primary-hover)] border border-transparent text-[var(--tone-ink-on-primary)] shadow-[var(--tone-shadow-xs)]"
              : "tone-glass-lens tone-glass-interactive text-ink hover:enabled:text-strong"
          }`}
          disabled={modePending || !activeProject}
          onClick={onToggleLayoutMode}
          aria-pressed={layoutMode === "ide"}
          title={layoutMode === "pure" ? "切换 IDE ⌘⇧E" : "纯净对话 ⌘⇧E"}
        >
          {layoutMode === "pure" ? (
            <>
              <Code2 size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>切换 IDE</span>
            </>
          ) : (
            <>
              <WarmRayMark size={13} className="text-current" />
              <span>纯净对话</span>
            </>
          )}
        </button>

        <div className="relative">
          <button
            ref={menuTriggerRef}
            type="button"
            className={`${BTN_ICON} w-7 h-7 min-h-7 text-muted`}
            onClick={() => {
              setAccountDropdownOpen(false);
              setMenuOpen((open) => !open);
            }}
            aria-label="工作区菜单"
            title="工作区菜单"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
          >
            <MoreHorizontal size={15} strokeWidth={1.5} aria-hidden="true" />
          </button>

          {menuOpen &&
            (() => {
              const menuOverlay = (
                <>
                  <div
                    className="fixed inset-0 z-[49] bg-transparent"
                    aria-hidden="true"
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      setMenuOpen(false);
                    }}
                  />
                  <ToneGlassSurface
                    ref={menuRef}
                    id={menuId}
                    tabIndex={-1}
                    variant="elevated"
                    rounded="lg"
                    style={
                      menuPosition
                        ? { top: menuPosition.top, right: menuPosition.right }
                        : undefined
                    }
                    className={`${GLASS_ELEVATED} fixed z-50 w-52 p-1 border-[var(--tone-border-strong)] focus:outline-none`}
                    role="menu"
                    aria-label="工作区菜单"
                    onKeyDown={(event) =>
                      handleContainerKeyDown(event, menuRef.current, () => setMenuOpen(false))
                    }
                  >
                    {onToggleDiffDrawer && (
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={-1}
                        disabled={!activeProject}
                        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:enabled:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)] disabled:opacity-45 disabled:cursor-default"
                        onClick={() => {
                          setMenuOpen(false);
                          onToggleDiffDrawer();
                        }}
                      >
                        <GitBranch size={13} strokeWidth={1.5} aria-hidden="true" />
                        <span>查看 Git 改动</span>
                      </button>
                    )}
                    {onOpenHandoff && (
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={-1}
                        disabled={!activeProject}
                        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:enabled:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)] disabled:opacity-45 disabled:cursor-default"
                        onClick={() => {
                          setMenuOpen(false);
                          onOpenHandoff();
                        }}
                      >
                        <ArrowRightLeft size={13} strokeWidth={1.5} aria-hidden="true" />
                        <span>上下文接力…</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      disabled={!activeProject}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:enabled:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)] disabled:opacity-45 disabled:cursor-default"
                      onClick={() => {
                        setMenuOpen(false);
                        onReloadViewport();
                      }}
                    >
                      <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
                      <span>重新连接当前视图</span>
                    </button>
                    {onManageProviders && (
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={-1}
                        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)]"
                        onClick={() => {
                          setMenuOpen(false);
                          onManageProviders();
                        }}
                      >
                        <Plug size={13} strokeWidth={1.5} aria-hidden="true" />
                        <span>管理模型供应商</span>
                      </button>
                    )}
                    {onNewTerminal && (
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={-1}
                        disabled={!activeProject}
                        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:enabled:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)] disabled:opacity-45 disabled:cursor-default"
                        onClick={() => {
                          setMenuOpen(false);
                          onNewTerminal();
                        }}
                      >
                        <SquareTerminal size={13} strokeWidth={1.5} aria-hidden="true" />
                        <span>新建内置终端</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left whitespace-nowrap text-ink hover:bg-[var(--tone-bg-hover)] focus-visible:bg-[var(--tone-bg-hover)] focus-visible:outline-none bg-transparent border-0 transition-colors duration-[60ms] cursor-[var(--control-cursor,pointer)]"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenSettings();
                      }}
                    >
                      <Settings size={13} strokeWidth={1.5} aria-hidden="true" />
                      <span>打开设置</span>
                    </button>
                  </ToneGlassSurface>
                </>
              );
              return <TonePortal>{menuOverlay}</TonePortal>;
            })()}
        </div>
      </div>
    </ToneGlassBar>
  );
}
