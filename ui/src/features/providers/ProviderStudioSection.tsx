import {
  AlertTriangle,
  LoaderCircle,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence } from "../../motion";
import {
  BTN_ICON,
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_TEXT,
  ERROR_BANNER,
  isImeComposing,
} from "../../panel-helpers";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";
import { SettingsPageHeader, useSettingsSearchTarget } from "../settings/SettingsPrimitives";
import { ProviderCard } from "./ProviderCard";
import { ProviderEditorModal } from "./ProviderEditorModal";
import { ProviderPresetBar } from "./ProviderPresetBar";
import { formatNetworkModeLabel } from "./providerHelpers";
import { OfficialSubscriptionIcon, ProviderIconBadge } from "./providerIcons";
import type {
  ClaudeProviderActivateResponse,
  ClaudeProviderDraft,
  ClaudeProviderPreset,
  ClaudeProviderRecord,
  ClaudeProvidersState,
  ClaudeProviderTestResult,
} from "./types";

export interface ProviderStudioSectionProps {
  state: ClaudeProvidersState | undefined;
  loading?: boolean;
  refreshing?: boolean;
  loadError?: string;
  activationWarning?: string;
  setupProxy?: boolean;
  vmRunning?: boolean;
  environmentBusy?: boolean;
  officialAccountCount?: number | null;
  onStartEnvironment?: () => void | Promise<void>;
  onConfigureProxy?: () => void;
  onOpenAccounts?: () => void;
  onRefresh: () => unknown;
  onCreate: (draft: ClaudeProviderDraft) => Promise<ClaudeProviderRecord>;
  onUpdate: (id: string, draft: ClaudeProviderDraft) => Promise<ClaudeProviderRecord>;
  onDelete: (id: string) => Promise<void>;
  onActivate: (id: string) => Promise<void> | Promise<ClaudeProviderActivateResponse>;
  onDeactivate: () => Promise<void>;
  onTestSaved: (id: string, signal?: AbortSignal) => Promise<ClaudeProviderTestResult>;
  onTestDraft: (
    draft: ClaudeProviderDraft,
    providerId?: string,
    signal?: AbortSignal,
  ) => Promise<ClaudeProviderTestResult>;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onNotify?: (message: string) => void;
  onCloseSettings?: () => void;
}

type EditorState =
  | { open: false }
  | {
      open: true;
      mode: "create";
      preset: ClaudeProviderPreset | null;
      editing: null;
    }
  | {
      open: true;
      mode: "edit";
      preset: null;
      editing: ClaudeProviderRecord;
    };

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extractActivationWarning(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const candidate = result as Partial<ClaudeProviderActivateResponse>;
  if (typeof candidate.warning === "string" && candidate.warning.trim()) {
    return candidate.warning.trim();
  }
  if (candidate.proxy_offline) {
    return "当前离线，启用代理后可连通。";
  }
  return "";
}

/** Studio management surface for custom Claude Code API providers inside Settings. */
export function ProviderStudioSection({
  state,
  loading = false,
  refreshing = false,
  loadError = "",
  activationWarning = "",
  setupProxy = false,
  vmRunning,
  environmentBusy = false,
  officialAccountCount,
  onStartEnvironment,
  onConfigureProxy,
  onOpenAccounts,
  onRefresh,
  onCreate,
  onUpdate,
  onDelete,
  onActivate,
  onDeactivate,
  onTestSaved,
  onTestDraft,
  onConfirm,
  onNotify,
  onCloseSettings,
}: ProviderStudioSectionProps) {
  const [editor, setEditor] = useState<EditorState>({ open: false });
  const [saving, setSaving] = useState(false);
  const [activatingId, setActivatingId] = useState("");
  const [deactivating, setDeactivating] = useState(false);
  const [deletingId, setDeletingId] = useState("");
  const [testingIds, setTestingIds] = useState<Readonly<Record<string, boolean>>>({});
  const [testResults, setTestResults] = useState<
    Readonly<Record<string, ClaudeProviderTestResult>>
  >({});
  const [searchQuery, setSearchQuery] = useState("");
  const [actionError, setActionError] = useState("");
  const [localWarning, setLocalWarning] = useState("");
  const [clearedPropWarning, setClearedPropWarning] = useState("");
  const customSearch = useSettingsSearchTarget<HTMLElement>("providers.custom");
  const modelsSearch = useSettingsSearchTarget<HTMLElement>("providers.models");
  const savingRef = useRef(false);
  const actionLockRef = useRef(false);
  const mountedRef = useRef(true);
  const testAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const prevSetupProxyRef = useRef(setupProxy);
  const activationWarningRef = useRef(activationWarning);
  activationWarningRef.current = activationWarning;

  useEffect(() => {
    mountedRef.current = true;
    const controllers = testAbortControllersRef.current;
    return () => {
      mountedRef.current = false;
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
    };
  }, []);

  useEffect(() => {
    const wasOffline = prevSetupProxyRef.current;
    prevSetupProxyRef.current = setupProxy;
    if (!setupProxy) {
      setLocalWarning("");
      if (wasOffline && activationWarningRef.current) {
        setClearedPropWarning(activationWarningRef.current);
      }
    } else {
      setClearedPropWarning("");
    }
  }, [setupProxy]);

  const providers = state?.providers ?? [];
  const presets = state?.presets ?? [];
  const activeMode = state?.active_mode ?? "subscription";
  const activeProviderId = state?.active_provider_id ?? "";
  const bridgeRunning = Boolean(state?.bridge_running);
  const bridgeError = state?.bridge_error || "";

  const activeProvider = useMemo(
    () =>
      activeMode === "provider"
        ? (providers.find((item) => item.id === activeProviderId) ?? null)
        : null,
    [activeMode, providers, activeProviderId],
  );

  const filteredProviders = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return providers;
    return providers.filter((item) =>
      `${item.name} ${item.base_url} ${item.default_model || ""} ${item.preset_id || ""}`
        .toLowerCase()
        .includes(needle),
    );
  }, [providers, searchQuery]);

  const mutationBusy = Boolean(saving || activatingId || deactivating || deletingId);

  const openCreate = (preset: ClaudeProviderPreset | null = null) => {
    setActionError("");
    setEditor({ open: true, mode: "create", preset, editing: null });
  };

  const openEdit = (provider: ClaudeProviderRecord) => {
    setActionError("");
    setEditor({ open: true, mode: "edit", preset: null, editing: provider });
  };

  const handleSave = async (
    draft: ClaudeProviderDraft,
    options: { activateAfterSave: boolean },
  ) => {
    if (savingRef.current || actionLockRef.current) return;
    savingRef.current = true;
    actionLockRef.current = true;
    setSaving(true);
    setActionError("");
    setLocalWarning("");
    try {
      if (editor.open && editor.mode === "edit" && editor.editing) {
        await onUpdate(editor.editing.id, draft);
        setEditor({ open: false });
        onNotify?.(`已更新供应商「${draft.name}」`);
      } else {
        const created = await onCreate(draft);
        setEditor({ open: false });
        if (options.activateAfterSave && created.id) {
          setActivatingId(created.id);
          try {
            const activateResult = await onActivate(created.id);
            const warning = extractActivationWarning(activateResult);
            if (warning) {
              setLocalWarning(warning);
              onNotify?.(`已添加并启用「${created.name || draft.name}」（需先开启代理）`);
            } else if (vmRunning === false) {
              onNotify?.(`已添加并预配「${created.name || draft.name}」，启动环境后自动生效`);
            } else {
              onNotify?.(`已添加并启用「${created.name || draft.name}」`);
              onCloseSettings?.();
            }
          } catch (err) {
            setActionError(
              `已添加「${created.name || draft.name}」，但启用失败：${getErrorMessage(err)}`,
            );
          } finally {
            setActivatingId("");
          }
        } else {
          onNotify?.(`已添加供应商「${created.name || draft.name}」`);
        }
      }
    } finally {
      savingRef.current = false;
      actionLockRef.current = false;
      setSaving(false);
    }
  };

  const handleActivate = async (provider: ClaudeProviderRecord) => {
    if (mutationBusy || actionLockRef.current) return;
    actionLockRef.current = true;
    setActivatingId(provider.id);
    setActionError("");
    setLocalWarning("");
    try {
      const activateResult = await onActivate(provider.id);
      const warning = extractActivationWarning(activateResult);
      if (warning) {
        setLocalWarning(warning);
        onNotify?.(`已切换至自定义供应商「${provider.name}」（需先开启代理）`);
      } else if (vmRunning === false) {
        onNotify?.(`已预配自定义供应商「${provider.name}」，启动环境后自动生效`);
      } else {
        onNotify?.(`已切换至自定义供应商「${provider.name}」`);
      }
    } catch (err) {
      setActionError(getErrorMessage(err));
    } finally {
      actionLockRef.current = false;
      setActivatingId("");
    }
  };

  const handleDeactivate = async () => {
    if (mutationBusy || actionLockRef.current) return;
    actionLockRef.current = true;
    setDeactivating(true);
    setActionError("");
    setLocalWarning("");
    try {
      await onDeactivate();
      onNotify?.("已切回官方 Claude 订阅模式");
    } catch (err) {
      setActionError(getErrorMessage(err));
    } finally {
      actionLockRef.current = false;
      setDeactivating(false);
    }
  };

  const abortCardTest = (providerId: string) => {
    const controller = testAbortControllersRef.current.get(providerId);
    if (controller) {
      controller.abort();
      testAbortControllersRef.current.delete(providerId);
    }
    if (mountedRef.current) {
      setTestingIds((prev) => {
        if (!prev[providerId]) return prev;
        const next = { ...prev };
        delete next[providerId];
        return next;
      });
    }
  };

  const handleTestCard = async (provider: ClaudeProviderRecord) => {
    if (testingIds[provider.id] || testAbortControllersRef.current.has(provider.id)) return;
    const controller = new AbortController();
    testAbortControllersRef.current.set(provider.id, controller);
    setTestingIds((prev) => ({ ...prev, [provider.id]: true }));
    setActionError("");
    try {
      const result = await onTestSaved(provider.id, controller.signal);
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        testAbortControllersRef.current.get(provider.id) !== controller
      ) {
        return;
      }
      setTestResults((prev) => ({ ...prev, [provider.id]: result }));
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        testAbortControllersRef.current.get(provider.id) !== controller
      ) {
        return;
      }
      setTestResults((prev) => ({
        ...prev,
        [provider.id]: {
          ok: false,
          latency_ms: 0,
          models: [],
          message: getErrorMessage(err),
        },
      }));
    } finally {
      if (testAbortControllersRef.current.get(provider.id) === controller) {
        testAbortControllersRef.current.delete(provider.id);
      }
      if (mountedRef.current) {
        setTestingIds((prev) => {
          if (!prev[provider.id]) return prev;
          const next = { ...prev };
          delete next[provider.id];
          return next;
        });
      }
    }
  };

  const handleTestDraft = async (draft: ClaudeProviderDraft, providerId?: string) => {
    const result = await onTestDraft(draft, providerId);
    if (mountedRef.current && providerId) {
      setTestResults((prev) => ({ ...prev, [providerId]: result }));
    }
    return result;
  };

  const handleDelete = async (provider: ClaudeProviderRecord) => {
    if (mutationBusy || actionLockRef.current) return;
    const isActive = activeMode === "provider" && activeProviderId === provider.id;
    const confirmed = await onConfirm({
      title: `删除供应商「${provider.name}」？`,
      body: isActive ? "删除后将自动切回官方订阅。" : "将移除该供应商及已保存密钥。",
      confirm: "确认删除",
      danger: true,
    });
    if (!confirmed || !mountedRef.current || actionLockRef.current) return;

    abortCardTest(provider.id);
    actionLockRef.current = true;
    setDeletingId(provider.id);
    setActionError("");
    if (isActive) setLocalWarning("");
    try {
      await onDelete(provider.id);
      if (!mountedRef.current) return;
      setTestResults((prev) => {
        if (!(provider.id in prev)) return prev;
        const next = { ...prev };
        delete next[provider.id];
        return next;
      });
      onNotify?.(
        isActive
          ? `已删除「${provider.name}」，并切回官方 Claude 订阅`
          : `已删除供应商「${provider.name}」`,
      );
    } catch (err) {
      if (mountedRef.current) setActionError(getErrorMessage(err));
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) setDeletingId("");
    }
  };

  const activeNetworkBadge = activeProvider
    ? formatNetworkModeLabel(
        activeProvider.network_mode,
        activeProvider.base_url,
        activeProvider.target_kind,
      )
    : null;
  const activeProxyOffline = Boolean(
    activeMode === "provider" &&
      activeProvider &&
      activeProvider.network_mode === "proxy" &&
      !activeNetworkBadge?.isLocal &&
      setupProxy,
  );
  const visiblePropWarning =
    activationWarning && activationWarning !== clearedPropWarning ? activationWarning : "";
  const effectiveWarning =
    localWarning ||
    visiblePropWarning ||
    (activeProxyOffline ? "当前离线，需启用代理节点后连通。" : "");

  const officialSignedOut = officialAccountCount === 0;
  const officialLoading = officialAccountCount === null;
  const usingCustomProvider = activeMode === "provider" && Boolean(activeProvider);

  return (
    <div className="provider-studio @container space-y-7">
      <SettingsPageHeader
        title="模型供应商"
        actions={
          <>
            <button
              type="button"
              className={BTN_ICON}
              aria-label="刷新供应商列表"
              title="刷新供应商列表"
              disabled={loading || refreshing}
              onClick={() => void onRefresh()}
            >
              <RefreshCw
                size={14}
                strokeWidth={1.5}
                className={refreshing ? "spin" : ""}
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              className={`${BTN_PRIMARY} min-h-control-md h-8 px-3.5 text-xs`}
              disabled={mutationBusy}
              onClick={() => openCreate(null)}
            >
              <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>添加供应商</span>
            </button>
          </>
        }
      />

      {/* Current active mode summary bar */}
      <section
        ref={modelsSearch.ref}
        aria-label="当前运行模式"
        data-settings-search-id="providers.models"
        data-settings-search-highlighted={modelsSearch.highlighted ? "true" : undefined}
        className={`tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] rounded-[var(--tone-radius-xl,12px)] px-4 py-3.5 flex flex-wrap items-center justify-between gap-3 transition-[border-color,background-color] duration-[var(--tone-dur-micro,110ms)] ${
          modelsSearch.highlighted
            ? "ring-2 ring-inset ring-[var(--tone-accent,var(--dh-accent))]/45"
            : ""
        } ${
          usingCustomProvider
            ? activeProxyOffline
              ? "!border-[var(--tone-warning-border,var(--dh-warning-border))] !bg-[var(--tone-warning-soft,var(--dh-warning-soft))]"
              : "!border-[var(--tone-border-strong,var(--dh-border-strong))]"
            : ""
        }`}
      >
        <div className="flex items-center gap-3 min-w-0 flex-1">
          {usingCustomProvider && activeProvider ? (
            <ProviderIconBadge
              iconKey={activeProvider.icon_key}
              presetId={activeProvider.preset_id}
              name={activeProvider.name}
              baseUrl={activeProvider.base_url}
              boxSize="md"
              active
            />
          ) : (
            <span className="inline-flex items-center justify-center w-[30px] h-[30px] rounded-[var(--tone-radius-md,8px)] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] border border-[var(--tone-border,var(--dh-border))] shrink-0">
              <OfficialSubscriptionIcon size={15} />
            </span>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  usingCustomProvider
                    ? activeProxyOffline
                      ? "bg-[var(--tone-warning,var(--dh-warning))]"
                      : "bg-[var(--tone-success,var(--dh-success))]"
                    : officialSignedOut || officialLoading
                      ? "bg-[var(--tone-ink-faint,var(--dh-ink-faint))]/75"
                      : "bg-[var(--tone-success,var(--dh-success))]"
                }`}
                aria-hidden="true"
              />
              <span className="text-[13.5px] font-medium text-[var(--tone-ink,var(--dh-ink))] truncate">
                {usingCustomProvider && activeProvider
                  ? `自定义供应商 · ${activeProvider.name}`
                  : "官方 Claude 订阅"}
              </span>
              {!usingCustomProvider && officialSignedOut && (
                <span className="inline-flex items-center h-5 px-2 rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] text-[11px] font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                  未登录
                </span>
              )}
              {usingCustomProvider && activeNetworkBadge && (
                <span className="inline-flex items-center h-5 px-2 rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] text-[11px] font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                  {activeNetworkBadge.label}
                </span>
              )}
            </div>
            {usingCustomProvider &&
              activeProvider &&
              (activeProvider.default_model || bridgeError) && (
                <p className="m-0 mt-0.5 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tone-wrap-phrase dh-wrap-phrase leading-[1.5]">
                  {[
                    activeProvider.default_model ? `${activeProvider.default_model}` : "",
                    bridgeError ? `桥接异常：${bridgeError}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}
          </div>
        </div>

        {!usingCustomProvider &&
          officialSignedOut &&
          (setupProxy ? onConfigureProxy : onOpenAccounts) && (
            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              {setupProxy && onConfigureProxy ? (
                <button
                  type="button"
                  className={`${BTN_QUIET} h-7 px-2.5 text-xs shrink-0`}
                  onClick={onConfigureProxy}
                >
                  去配置代理
                </button>
              ) : onOpenAccounts ? (
                <button
                  type="button"
                  className={`${BTN_QUIET} h-7 px-2.5 text-xs shrink-0`}
                  onClick={onOpenAccounts}
                >
                  前往登录账号
                </button>
              ) : null}
            </div>
          )}

        {activeMode === "provider" && (
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {vmRunning === false && !bridgeRunning && onStartEnvironment && (
              <button
                type="button"
                className={`${BTN_PRIMARY} min-h-control-sm h-7 px-3 text-xs shrink-0`}
                disabled={mutationBusy || environmentBusy}
                onClick={() => void onStartEnvironment()}
              >
                <Power size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>立即启动环境</span>
              </button>
            )}
            <button
              type="button"
              className={BTN_QUIET}
              disabled={mutationBusy}
              onClick={() => void handleDeactivate()}
            >
              {deactivating ? (
                <LoaderCircle size={12} strokeWidth={1.5} className="spin" aria-hidden="true" />
              ) : (
                <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
              )}
              <span>{deactivating ? "正在切回…" : "切回官方订阅"}</span>
            </button>
          </div>
        )}
      </section>

      {effectiveWarning && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--tone-radius-xl,12px)] border border-[var(--tone-warning-border,var(--dh-warning-border))] bg-[var(--tone-warning-soft,var(--dh-warning-soft))] px-3.5 py-2.5 text-xs text-[var(--tone-ink,var(--dh-ink))] leading-[1.55]"
        >
          <span className="inline-flex items-start gap-2 min-w-0 flex-1">
            <AlertTriangle
              size={14}
              strokeWidth={1.5}
              className="text-[var(--tone-warning,var(--dh-warning))] shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <span className="tone-wrap-phrase dh-wrap-phrase">{effectiveWarning}</span>
          </span>
          {onConfigureProxy && (
            <button
              type="button"
              className={`${BTN_QUIET} h-7 px-2.5 text-xs shrink-0`}
              onClick={onConfigureProxy}
            >
              去配置代理
            </button>
          )}
        </div>
      )}

      {(actionError || loadError) && (
        <div role="alert" className={`${ERROR_BANNER} mt-0`}>
          {actionError || loadError}
        </div>
      )}

      {/* Configured providers section */}
      <section
        ref={customSearch.ref}
        data-settings-search-id="providers.custom"
        data-settings-search-highlighted={customSearch.highlighted ? "true" : undefined}
        className={`settings-group rounded-[var(--tone-radius-xl,12px)] ${
          customSearch.highlighted
            ? "ring-2 ring-inset ring-[var(--tone-accent,var(--dh-accent))]/45 p-2 -m-2"
            : ""
        }`}
        aria-label="已配置供应商"
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-1 mb-3 min-h-[28px]">
          <div className="flex items-center gap-2 min-w-0">
            <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
              已配置供应商
            </h3>
            {!loading && (
              <span className="px-2 py-px rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] text-[var(--tone-ink-muted,var(--dh-ink-muted))] font-sans tone-tabular dh-tabular tabular-nums text-[11px]">
                {providers.length}
              </span>
            )}
          </div>

          {providers.length >= 5 && (
            <div className="relative flex items-center w-[216px] max-w-full">
              <Search
                size={13}
                strokeWidth={1.5}
                className="pointer-events-none absolute left-2.5 text-[var(--tone-ink-faint,var(--dh-ink-faint))]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={searchQuery}
                aria-label="筛选已配置供应商"
                placeholder="筛选供应商…"
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    (event.nativeEvent.isComposing || isImeComposing(event))
                  ) {
                    event.preventDefault();
                  }
                }}
                className="w-full h-7 pl-7 pr-7 rounded-[var(--tone-radius-md,8px)] border border-[var(--tone-border,var(--dh-border))] bg-[var(--tone-bg-input,var(--dh-bg-input))] text-xs text-[var(--tone-ink,var(--dh-ink))] placeholder:text-[var(--tone-ink-faint,var(--dh-ink-faint))] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro,110ms)] hover:border-[var(--tone-border-hover,var(--dh-border-hover))] focus-visible:outline-none focus-visible:border-[var(--tone-accent,var(--dh-accent))] focus-visible:shadow-[var(--tone-shadow-focus,var(--dh-shadow-focus))] [&::-webkit-search-cancel-button]:appearance-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空供应商筛选"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-1.5 inline-flex items-center justify-center w-5 h-5 rounded-[var(--tone-radius-xs,4px)] border-0 bg-transparent text-[var(--tone-ink-muted,var(--dh-ink-muted))] hover:text-[var(--tone-ink,var(--dh-ink))] hover:bg-[var(--tone-bg-hover,var(--dh-bg-hover))] cursor-[var(--control-cursor,pointer)]"
                >
                  <X size={12} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>

        {loading && providers.length === 0 ? (
          <div
            role="status"
            aria-busy="true"
            aria-label="正在加载供应商配置"
            className="grid grid-cols-1 @[680px]:grid-cols-2 gap-3"
          >
            {[0, 1].map((key) => (
              <div key={key} className="dh-card p-4 space-y-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-[30px] h-[30px] rounded-md dh-skeleton" />
                  <div className="flex-1 space-y-1.5">
                    <div className="h-3.5 w-1/2 rounded-sm dh-skeleton" />
                    <div className="h-3 w-2/3 rounded-sm dh-skeleton" />
                  </div>
                </div>
                <div className="h-6 w-3/4 rounded-sm dh-skeleton" />
              </div>
            ))}
          </div>
        ) : providers.length === 0 ? (
          <div className="border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] rounded-[var(--tone-radius-xl,12px)] !border-dashed px-4 py-3 flex items-center gap-3">
            <span className="inline-flex items-center justify-center w-8 h-8 rounded-[var(--tone-radius-md,8px)] bg-[var(--tone-glass-nested-bg)] border border-[var(--tone-glass-nested-border)] text-[var(--tone-ink-muted,var(--dh-ink-muted))] shrink-0">
              <Server size={15} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
            </span>
            <strong className="text-xs font-medium text-[var(--tone-ink,var(--dh-ink))]">
              暂无自定义供应商
            </strong>
          </div>
        ) : filteredProviders.length === 0 ? (
          <div className="tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] rounded-[var(--tone-radius-xl,12px)] py-6 px-4 text-center space-y-1.5">
            <p className="m-0 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
              未找到匹配「{searchQuery}」的供应商
            </p>
            <button type="button" className={BTN_TEXT} onClick={() => setSearchQuery("")}>
              清空筛选
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 @[680px]:grid-cols-2 gap-3">
            {filteredProviders.map((provider) => {
              const isActive = activeMode === "provider" && activeProviderId === provider.id;
              return (
                <ProviderCard
                  key={provider.id}
                  provider={provider}
                  active={isActive}
                  activating={activatingId === provider.id}
                  testing={Boolean(testingIds[provider.id])}
                  busy={mutationBusy}
                  latestTest={testResults[provider.id]}
                  onActivate={(item) => void handleActivate(item)}
                  onTest={(item) => void handleTestCard(item)}
                  onEdit={openEdit}
                  onDelete={(item) => void handleDelete(item)}
                />
              );
            })}
          </div>
        )}
      </section>

      {/* Quick preset templates */}
      <ProviderPresetBar
        presets={presets}
        disabled={mutationBusy}
        onSelectPreset={(preset) => openCreate(preset)}
      />

      {/* Create / Edit modal */}
      <AnimatePresence>
        {editor.open && (
          <ProviderEditorModal
            key={
              editor.mode === "edit"
                ? `edit-${editor.editing.id}`
                : `create-${editor.preset?.id ?? "blank"}`
            }
            mode={editor.mode}
            editing={editor.editing}
            initialPreset={editor.preset}
            presets={presets}
            saving={saving}
            onClose={() => setEditor({ open: false })}
            onSave={handleSave}
            onTestDraft={handleTestDraft}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
