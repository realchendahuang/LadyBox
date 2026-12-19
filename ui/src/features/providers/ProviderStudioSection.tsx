import {
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ToneAlert,
  ToneBadge,
  ToneButton,
  ToneEmptyState,
  ToneInput,
  ToneSkeleton,
} from "../../components/tone";
import { isImeComposing } from "../../panel-helpers";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";
import { SettingsPageHeader, useSettingsSearchTarget } from "../settings/SettingsPrimitives";
import { ProviderCard } from "./ProviderCard";
import { ProviderEditorModal } from "./ProviderEditorModal";
import { formatNetworkModeLabel } from "./providerHelpers";
import { OfficialSubscriptionIcon, ProviderIconBadge } from "./providerIcons";
import { ProviderPresetBar } from "./ProviderPresetBar";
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
            <ToneButton
              variant="ghost"
              size="icon-sm"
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
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              disabled={mutationBusy}
              onClick={() => openCreate(null)}
            >
              <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>添加供应商</span>
            </ToneButton>
          </>
        }
      />

      {/* Current active mode summary bar */}
      <section
        ref={modelsSearch.ref}
        aria-label="当前运行模式"
        data-settings-search-id="providers.models"
        data-settings-search-highlighted={modelsSearch.highlighted ? "true" : undefined}
        className={`tone-card flex flex-wrap items-center justify-between gap-3 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-4 py-3.5 transition-[border-color,background-color] duration-[var(--tone-dur-micro)] ${
          modelsSearch.highlighted ? "ring-2 ring-[var(--tone-accent)]/45 ring-inset" : ""
        } ${
          usingCustomProvider
            ? activeProxyOffline
              ? "!border-[var(--tone-warning-border)]"
              : "!border-[var(--tone-border-strong)]"
            : ""
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {usingCustomProvider && activeProvider ? (
            <ProviderIconBadge
              iconKey={activeProvider.icon_key}
              presetId={activeProvider.preset_id}
              name={activeProvider.name}
              baseUrl={activeProvider.base_url}
              boxSize="md"
              active
              minimal
            />
          ) : (
            <span className="inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]">
              <OfficialSubscriptionIcon size={15} />
            </span>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {usingCustomProvider ? (
                activeProxyOffline ? (
                  <AlertTriangle
                    size={13}
                    strokeWidth={1.5}
                    className="shrink-0 text-[var(--tone-warning)]"
                    aria-hidden="true"
                  />
                ) : (
                  <CheckCircle2
                    size={13}
                    strokeWidth={1.5}
                    className="shrink-0 text-[var(--tone-success)]"
                    aria-hidden="true"
                  />
                )
              ) : officialSignedOut || officialLoading ? (
                <CircleDashed
                  size={13}
                  strokeWidth={1.5}
                  className="shrink-0 text-[var(--tone-ink-faint)]"
                  aria-hidden="true"
                />
              ) : (
                <CheckCircle2
                  size={13}
                  strokeWidth={1.5}
                  className="shrink-0 text-[var(--tone-success)]"
                  aria-hidden="true"
                />
              )}
              <span className="truncate text-[13.5px] font-medium text-[var(--tone-ink)]">
                {usingCustomProvider && activeProvider
                  ? `自定义供应商 · ${activeProvider.name}`
                  : "官方 Claude 订阅"}
              </span>
              {!usingCustomProvider && officialSignedOut && (
                <ToneBadge tone="neutral">未登录</ToneBadge>
              )}
              {usingCustomProvider && activeNetworkBadge && (
                <ToneBadge tone={activeNetworkBadge.isLocal ? "info" : "neutral"}>
                  {activeNetworkBadge.label}
                </ToneBadge>
              )}
            </div>
            {usingCustomProvider &&
              activeProvider &&
              (activeProvider.default_model || bridgeError) && (
                <p className="tone-wrap-phrase m-0 mt-0.5 text-[length:var(--tone-text-caption)] leading-[1.5] text-[var(--tone-ink-muted)]">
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
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {setupProxy && onConfigureProxy ? (
                <ToneButton variant="secondary" size="xs" onClick={onConfigureProxy}>
                  去配置代理
                </ToneButton>
              ) : onOpenAccounts ? (
                <ToneButton variant="secondary" size="xs" onClick={onOpenAccounts}>
                  前往登录账号
                </ToneButton>
              ) : null}
            </div>
          )}

        {activeMode === "provider" && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {vmRunning === false && !bridgeRunning && onStartEnvironment && (
              <ToneButton
                variant="primary"
                size="xs"
                disabled={mutationBusy || environmentBusy}
                onClick={() => void onStartEnvironment()}
              >
                <Power size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>立即启动环境</span>
              </ToneButton>
            )}
            <ToneButton
              variant="ghost"
              size="xs"
              loading={deactivating}
              disabled={mutationBusy}
              onClick={() => void handleDeactivate()}
            >
              {!deactivating && <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />}
              <span>{deactivating ? "正在切回…" : "切回官方订阅"}</span>
            </ToneButton>
          </div>
        )}
      </section>

      {effectiveWarning && (
        <ToneAlert
          tone="warning"
          className="text-xs"
          action={
            onConfigureProxy ? (
              <ToneButton variant="secondary" size="xs" onClick={onConfigureProxy}>
                去配置代理
              </ToneButton>
            ) : undefined
          }
        >
          <span className="tone-wrap-phrase">{effectiveWarning}</span>
        </ToneAlert>
      )}

      {(actionError || loadError) && (
        <ToneAlert tone="destructive">{actionError || loadError}</ToneAlert>
      )}

      {/* Configured providers section */}
      <section
        ref={customSearch.ref}
        data-settings-search-id="providers.custom"
        data-settings-search-highlighted={customSearch.highlighted ? "true" : undefined}
        className={`tone-settings-section rounded-[var(--tone-radius-xl)] ${
          customSearch.highlighted ? "-m-2 p-2 ring-2 ring-[var(--tone-accent)]/45 ring-inset" : ""
        }`}
        aria-label="已配置供应商"
      >
        <div className="mb-3 flex min-h-[28px] flex-wrap items-center justify-between gap-2.5 px-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-[var(--tone-ink-muted)]">
              已配置供应商
            </h3>
            {!loading && <ToneBadge tone="neutral">{providers.length}</ToneBadge>}
          </div>

          {providers.length >= 5 && (
            <ToneInput
              size="sm"
              type="search"
              value={searchQuery}
              aria-label="筛选已配置供应商"
              placeholder="筛选供应商…"
              leadingIcon={<Search size={13} strokeWidth={1.5} aria-hidden="true" />}
              clearable
              onClear={() => setSearchQuery("")}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  (event.nativeEvent.isComposing || isImeComposing(event))
                ) {
                  event.preventDefault();
                }
              }}
              wrapperClassName="w-[216px] max-w-full"
            />
          )}
        </div>

        {loading && providers.length === 0 ? (
          <div
            role="status"
            aria-busy="true"
            aria-label="正在加载供应商配置"
            className="grid grid-cols-1 gap-3 @[680px]:grid-cols-2"
          >
            {[0, 1].map((key) => (
              <div
                key={key}
                className="tone-card space-y-3 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
              >
                <div className="flex items-center gap-2.5">
                  <ToneSkeleton className="h-[30px] w-[30px] rounded-[var(--tone-radius-sm)]" />
                  <div className="flex-1 space-y-1.5">
                    <ToneSkeleton className="h-3.5 w-1/2 rounded-[var(--tone-radius-sm)]" />
                    <ToneSkeleton className="h-3 w-2/3 rounded-[var(--tone-radius-sm)]" />
                  </div>
                </div>
                <ToneSkeleton className="h-6 w-3/4 rounded-[var(--tone-radius-sm)]" />
              </div>
            ))}
          </div>
        ) : providers.length === 0 ? (
          <div className="flex items-center gap-3 rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)]/75 px-4 py-3">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)]">
              <Server size={15} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
            </span>
            <strong className="text-xs font-medium text-[var(--tone-ink)]">暂无自定义供应商</strong>
          </div>
        ) : filteredProviders.length === 0 ? (
          <ToneEmptyState
            compact
            illustration="search"
            title={`未找到匹配「${searchQuery}」的供应商`}
            action={
              <ToneButton variant="ghost" size="sm" onClick={() => setSearchQuery("")}>
                清空筛选
              </ToneButton>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 @[680px]:grid-cols-2">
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
                  onNotify={onNotify}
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
    </div>
  );
}
