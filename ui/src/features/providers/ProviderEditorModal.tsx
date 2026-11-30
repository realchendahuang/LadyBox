import { Check, Eye, EyeOff, LoaderCircle, Lock, RotateCcw, Trash2, Unplug } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { InlineSelect } from "../../inline-select";
import { Modal } from "../../modal";
import {
  BTN_BASE,
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_TEXT,
  ERROR_BANNER,
  INPUT_MD,
  SWITCH_BASE,
} from "../../panel-helpers";
import { SettingsCollapsible, SettingsSegmented } from "../settings/SettingsPrimitives";
import {
  countModelOverrides,
  formatCategoryLabel,
  formatEffectiveRouteLabel,
  formatLatencyMs,
  parseProviderBaseUrl,
} from "./providerHelpers";
import { ProviderIconBadge } from "./providerIcons";
import type {
  ClaudeProviderDraft,
  ClaudeProviderPreset,
  ClaudeProviderRecord,
  ClaudeProviderTestResult,
  ProviderAuthMode,
  ProviderNetworkMode,
  ProviderPresetCategory,
} from "./types";

const AUTH_MODE_OPTIONS: ReadonlyArray<{ value: ProviderAuthMode; label: string }> = [
  { value: "auth_token", label: "Bearer Token" },
  { value: "api_key", label: "Anthropic Key" },
];

const CLOUD_NETWORK_OPTIONS: ReadonlyArray<{
  value: ProviderNetworkMode;
  label: string;
}> = [
  { value: "auto", label: "自动" },
  { value: "direct", label: "直连该接口" },
  { value: "proxy", label: "经代理" },
];

const PRESET_GROUP_ORDER: readonly ProviderPresetCategory[] = ["local", "cn", "global", "custom"];

function buildInitialDraft(
  editing: ClaudeProviderRecord | null,
  initialPreset: ClaudeProviderPreset | null,
): ClaudeProviderDraft {
  if (editing) {
    return {
      name: editing.name,
      preset_id: editing.preset_id || "",
      icon_key: editing.icon_key || "",
      base_url: editing.base_url,
      auth_mode: editing.auth_mode === "api_key" ? "api_key" : "auth_token",
      network_mode:
        editing.network_mode === "direct" || editing.network_mode === "proxy"
          ? editing.network_mode
          : "auto",
      api_key: "",
      clear_api_key: false,
      default_model: editing.default_model || "",
      opus_model: editing.opus_model || "",
      sonnet_model: editing.sonnet_model || "",
      haiku_model: editing.haiku_model || "",
      small_fast_model: editing.small_fast_model || "",
      disable_nonessential_traffic: editing.disable_nonessential_traffic ?? true,
      extra_env: editing.extra_env ? { ...editing.extra_env } : undefined,
    };
  }
  if (initialPreset) {
    const isCustom = initialPreset.id === "custom" || initialPreset.category === "custom";
    return {
      name: isCustom ? "" : initialPreset.name,
      preset_id: initialPreset.id,
      icon_key: initialPreset.icon_key || initialPreset.id,
      base_url: initialPreset.default_base_url || "",
      auth_mode: initialPreset.auth_mode === "api_key" ? "api_key" : "auth_token",
      network_mode: "auto",
      api_key: "",
      clear_api_key: false,
      default_model: initialPreset.default_models?.default_model || "",
      opus_model: initialPreset.default_models?.opus_model || "",
      sonnet_model: initialPreset.default_models?.sonnet_model || "",
      haiku_model: initialPreset.default_models?.haiku_model || "",
      small_fast_model: initialPreset.default_models?.small_fast_model || "",
      disable_nonessential_traffic: true,
    };
  }
  return {
    name: "",
    preset_id: "custom",
    icon_key: "custom",
    base_url: "",
    auth_mode: "auth_token",
    network_mode: "auto",
    api_key: "",
    clear_api_key: false,
    default_model: "",
    opus_model: "",
    sonnet_model: "",
    haiku_model: "",
    small_fast_model: "",
    disable_nonessential_traffic: true,
  };
}

export interface ProviderEditorModalProps {
  mode: "create" | "edit";
  editing: ClaudeProviderRecord | null;
  initialPreset: ClaudeProviderPreset | null;
  presets: readonly ClaudeProviderPreset[];
  saving?: boolean;
  onClose: () => void;
  onSave: (draft: ClaudeProviderDraft, options: { activateAfterSave: boolean }) => Promise<void>;
  onTestDraft: (
    draft: ClaudeProviderDraft,
    providerId?: string,
  ) => Promise<ClaudeProviderTestResult>;
}

/** Modal form for creating or editing a custom Claude Code provider with live endpoint probing. */
export function ProviderEditorModal({
  mode,
  editing,
  initialPreset,
  presets,
  saving = false,
  onClose,
  onSave,
  onTestDraft,
}: ProviderEditorModalProps) {
  const [draft, setDraft] = useState<ClaudeProviderDraft>(() =>
    buildInitialDraft(editing, initialPreset),
  );
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ClaudeProviderTestResult | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<readonly string[]>([]);
  const [showAllModels, setShowAllModels] = useState(false);
  const [error, setError] = useState("");
  const submittingRef = useRef(false);
  const probeSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      probeSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    probeSeqRef.current += 1;
    setDraft(buildInitialDraft(editing, initialPreset));
    setShowKey(false);
    setTesting(false);
    setTestResult(null);
    setDiscoveredModels([]);
    setShowAllModels(false);
    setError("");
  }, [editing, initialPreset]);

  const parsedUrl = useMemo(() => parseProviderBaseUrl(draft.base_url), [draft.base_url]);
  const activePreset = useMemo(
    () => presets.find((item) => item.id === draft.preset_id),
    [presets, draft.preset_id],
  );

  const groupedPresets = useMemo(() => {
    return PRESET_GROUP_ORDER.map((category) => ({
      category,
      label: formatCategoryLabel(category),
      items: presets.filter((item) => item.category === category),
    })).filter((group) => group.items.length > 0);
  }, [presets]);

  const { discoveredModelOptions, presetReferenceOptions } = useMemo(() => {
    const discovered: string[] = [];
    const seen = new Set<string>();
    const appendTo = (target: string[], value: string | undefined) => {
      const trimmed = (value || "").trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      target.push(trimmed);
    };
    for (const model of discoveredModels) appendTo(discovered, model);
    const presetRefs: string[] = [];
    for (const model of activePreset?.suggested_models ?? []) appendTo(presetRefs, model);
    appendTo(presetRefs, activePreset?.default_models?.default_model);
    if (discovered.length === 0) {
      appendTo(presetRefs, draft.default_model);
    }
    return {
      discoveredModelOptions: discovered,
      presetReferenceOptions: presetRefs,
    };
  }, [discoveredModels, activePreset, draft.default_model]);

  const renderModelOptions = () => {
    if (discoveredModelOptions.length > 0) {
      return (
        <>
          <optgroup label="接口返回">
            {discoveredModelOptions.map((modelId) => (
              <option key={`discovered:${modelId}`} value={modelId} />
            ))}
          </optgroup>
          {presetReferenceOptions.length > 0 && (
            <optgroup label="预设参考">
              {presetReferenceOptions.map((modelId) => (
                <option key={`preset:${modelId}`} value={modelId} />
              ))}
            </optgroup>
          )}
        </>
      );
    }
    return presetReferenceOptions.map((modelId) => <option key={modelId} value={modelId} />);
  };

  const overrideCount = useMemo(() => countModelOverrides(draft), [draft]);

  const update = (patch: Partial<ClaudeProviderDraft>) => {
    setDraft((prev) => {
      const next = { ...prev, ...patch };
      if ("api_key" in patch && (patch.api_key || "").length > 0) {
        next.clear_api_key = false;
      }
      return next;
    });
    if ("api_key" in patch && !(patch.api_key || "").length) {
      setShowKey(false);
    }
    setError("");
    if (
      "base_url" in patch ||
      "api_key" in patch ||
      "clear_api_key" in patch ||
      "auth_mode" in patch ||
      "network_mode" in patch
    ) {
      probeSeqRef.current += 1;
      setTesting(false);
      setTestResult(null);
      setDiscoveredModels([]);
      setShowAllModels(false);
    }
  };

  const applyPreset = (presetId: string) => {
    const preset = presets.find((item) => item.id === presetId);
    if (!preset) return;
    const isCustom = preset.id === "custom" || preset.category === "custom";
    probeSeqRef.current += 1;
    setTesting(false);
    setDraft((prev) => ({
      ...prev,
      name: isCustom ? prev.name : preset.name,
      preset_id: preset.id,
      icon_key: preset.icon_key || preset.id,
      base_url: preset.default_base_url || (isCustom ? prev.base_url : ""),
      auth_mode: preset.auth_mode === "api_key" ? "api_key" : "auth_token",
      network_mode: "auto",
      default_model: preset.default_models?.default_model || "",
      opus_model: preset.default_models?.opus_model || "",
      sonnet_model: preset.default_models?.sonnet_model || "",
      haiku_model: preset.default_models?.haiku_model || "",
      small_fast_model: preset.default_models?.small_fast_model || "",
    }));
    setTestResult(null);
    setDiscoveredModels([]);
    setShowAllModels(false);
    setError("");
  };

  const handleTest = async () => {
    const trimmedUrl = draft.base_url.trim();
    if (!trimmedUrl) {
      setError("请先填写接口地址（Base URL）再测试连接。");
      return;
    }
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      setError("接口地址需以 http:// 或 https:// 开头。");
      return;
    }
    const seq = ++probeSeqRef.current;
    setError("");
    setTesting(true);
    try {
      const result = await onTestDraft(
        {
          ...draft,
          base_url: trimmedUrl,
          network_mode: parsedUrl.isLoopback ? "auto" : draft.network_mode,
        },
        editing?.id,
      );
      if (!mountedRef.current || probeSeqRef.current !== seq) return;
      setTestResult(result);
      const list = Array.isArray(result.models) ? result.models.filter(Boolean) : [];
      setDiscoveredModels(list);
      setShowAllModels(false);
      if (result.ok && list.length > 0) {
        setDraft((prev) =>
          prev.default_model?.trim() ? prev : { ...prev, default_model: list[0] || "" },
        );
      }
    } catch (err) {
      if (!mountedRef.current || probeSeqRef.current !== seq) return;
      setTestResult({
        ok: false,
        latency_ms: 0,
        models: [],
        message: err instanceof Error ? err.message : String(err),
      });
      setDiscoveredModels([]);
    } finally {
      if (mountedRef.current && probeSeqRef.current === seq) {
        setTesting(false);
      }
    }
  };

  const handleSubmit = async (
    event?: React.FormEvent,
    options?: { activateAfterSave?: boolean },
  ) => {
    event?.preventDefault();
    if (saving || submittingRef.current) return;
    const trimmedName = draft.name.trim();
    const trimmedUrl = draft.base_url.trim();
    if (!trimmedName) {
      setError("请填写供应商显示名称。");
      return;
    }
    if (!trimmedUrl || !/^https?:\/\//i.test(trimmedUrl)) {
      setError("请填写以 http:// 或 https:// 开头的有效接口地址。");
      return;
    }
    setError("");
    const shouldActivate = mode === "create" ? Boolean(options?.activateAfterSave ?? true) : false;
    submittingRef.current = true;
    try {
      await onSave(
        {
          ...draft,
          name: trimmedName,
          base_url: trimmedUrl,
          network_mode: parsedUrl.isLoopback ? "auto" : draft.network_mode,
          default_model: draft.default_model?.trim() || "",
          opus_model: draft.opus_model?.trim() || "",
          sonnet_model: draft.sonnet_model?.trim() || "",
          haiku_model: draft.haiku_model?.trim() || "",
          small_fast_model: draft.small_fast_model?.trim() || "",
        },
        { activateAfterSave: shouldActivate },
      );
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      submittingRef.current = false;
    }
  };

  const hasTypedKey = Boolean(draft.api_key && draft.api_key.length > 0);
  const keyConfigured = Boolean(
    (draft.api_key && draft.api_key.trim().length > 0) ||
      (mode === "edit" && editing?.has_api_key && !draft.clear_api_key),
  );
  const cloudNetworkValue: ProviderNetworkMode =
    draft.network_mode === "direct" || draft.network_mode === "proxy" ? draft.network_mode : "auto";
  const quickModels = showAllModels ? discoveredModels : discoveredModels.slice(0, 6);
  const effectiveRouteLabel = formatEffectiveRouteLabel(testResult?.effective_route);

  return (
    <Modal
      title={mode === "edit" ? `编辑供应商 · ${editing?.name || ""}` : "添加模型供应商"}
      wide
      onClose={saving ? undefined : onClose}
      footer={
        <>
          <button type="button" className={BTN_BASE} onClick={onClose} disabled={saving}>
            取消
          </button>
          {mode === "create" ? (
            <>
              <button
                type="button"
                className={BTN_BASE}
                disabled={saving}
                onClick={() => void handleSubmit(undefined, { activateAfterSave: false })}
              >
                仅保存
              </button>
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={saving}
                onClick={() => void handleSubmit(undefined, { activateAfterSave: true })}
              >
                {saving && <LoaderCircle size={13} className="spin" aria-hidden="true" />}
                <span>{saving ? "保存中…" : "保存并启用"}</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className={BTN_PRIMARY}
              disabled={saving}
              onClick={() => void handleSubmit(undefined, { activateAfterSave: false })}
            >
              {saving && <LoaderCircle size={13} className="spin" aria-hidden="true" />}
              <span>{saving ? "保存中…" : "保存修改"}</span>
            </button>
          )}
        </>
      }
    >
      <form
        className="modal-body space-y-5"
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
      >
        {/* Preset selector in create mode */}
        {mode === "create" && presets.length > 0 && (
          <div className="flex items-center gap-3 p-3 rounded-lg border border-ds-card-border bg-chrome/65 dark:bg-chrome-dark/65">
            <ProviderIconBadge
              iconKey={draft.icon_key}
              presetId={draft.preset_id}
              name={draft.name || activePreset?.name}
              baseUrl={draft.base_url}
              boxSize="md"
              isAddCustom={draft.preset_id === "custom" && !draft.name}
            />
            <div className="min-w-0 flex-1 grid gap-1">
              <label
                htmlFor="provider-preset-select"
                className="text-xs font-medium text-muted leading-none"
              >
                快速套用预设模板
              </label>
              <InlineSelect
                id="provider-preset-select"
                aria-label="选择预设模板"
                value={draft.preset_id || "custom"}
                disabled={saving}
                onValueChange={applyPreset}
              >
                {groupedPresets.map((group) => (
                  <optgroup key={group.category} label={group.label}>
                    {group.items.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </InlineSelect>
            </div>
          </div>
        )}

        {/* Basic connection & auth fields */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div className="grid gap-1.5">
            <label htmlFor="provider-name" className="text-xs font-medium text-strong">
              显示名称
            </label>
            <input
              id="provider-name"
              type="text"
              value={draft.name}
              onChange={(event) => update({ name: event.target.value })}
              placeholder="输入供应商名称"
              maxLength={80}
              disabled={saving}
              className={INPUT_MD}
            />
          </div>

          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-strong">认证方式</span>
            <SettingsSegmented
              ariaLabel="认证方式"
              value={draft.auth_mode}
              options={AUTH_MODE_OPTIONS}
              disabled={saving}
              onChange={(next) => update({ auth_mode: next })}
              className="w-full h-control-md p-0.5 justify-between [&>button]:flex-1 [&>button]:min-h-0 [&>button]:h-full"
            />
          </div>

          <div className="sm:col-span-2 grid gap-1.5">
            <label htmlFor="provider-base-url" className="text-xs font-medium text-strong">
              接口地址（Base URL）
            </label>
            <input
              id="provider-base-url"
              type="url"
              value={draft.base_url}
              onChange={(event) => update({ base_url: event.target.value })}
              placeholder="https://api.example.com/anthropic 或 http://127.0.0.1:端口"
              spellCheck={false}
              autoComplete="off"
              disabled={saving}
              className={`${INPUT_MD} font-mono text-xs`}
            />
          </div>

          <div className="sm:col-span-2 grid gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="provider-api-key" className="text-xs font-medium text-strong">
                {draft.auth_mode === "api_key" ? "Anthropic API Key" : "API Key / Auth Token"}
              </label>
              <div className="flex items-center gap-2.5 text-xs">
                <span className="inline-flex items-center gap-1.5 text-muted">
                  <span
                    className={`w-[6px] h-[6px] rounded-full ${
                      keyConfigured ? "bg-success" : "bg-subtle/60"
                    }`}
                    aria-hidden="true"
                  />
                  <span>
                    {draft.clear_api_key
                      ? "保存时将清除密钥"
                      : keyConfigured
                        ? "密钥已配置"
                        : "未配置"}
                  </span>
                </span>
                {mode === "edit" && editing?.has_api_key && (
                  <button
                    type="button"
                    className={BTN_TEXT}
                    disabled={saving}
                    onClick={() =>
                      update({
                        clear_api_key: !draft.clear_api_key,
                        api_key: "",
                      })
                    }
                  >
                    {draft.clear_api_key ? (
                      <>
                        <RotateCcw size={11} aria-hidden="true" />
                        <span>保留原密钥</span>
                      </>
                    ) : (
                      <>
                        <Trash2 size={11} aria-hidden="true" />
                        <span>清除密钥</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            <div className="relative">
              <input
                id="provider-api-key"
                type={showKey ? "text" : "password"}
                value={draft.api_key ?? ""}
                onChange={(event) => update({ api_key: event.target.value })}
                placeholder={
                  mode === "edit" && editing?.has_api_key && !draft.clear_api_key
                    ? "已配置（留空保持不变）"
                    : parsedUrl.isLoopback
                      ? "本机网关可留空，或填写访问令牌"
                      : "sk-..."
                }
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                className={`${INPUT_MD} font-mono text-xs pr-9`}
              />
              <button
                type="button"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded-xs border-0 bg-transparent text-muted hover:enabled:text-strong hover:enabled:bg-hover cursor-[var(--control-cursor,pointer)] disabled:opacity-35 disabled:cursor-default"
                aria-label={showKey ? "隐藏密钥" : "显示密钥"}
                title={hasTypedKey ? (showKey ? "隐藏密钥" : "显示密钥") : "输入密钥后可切换显示"}
                disabled={saving || !hasTypedKey}
                onClick={() => setShowKey((prev) => !prev)}
              >
                {showKey ? (
                  <EyeOff size={14} strokeWidth={1.65} aria-hidden="true" />
                ) : (
                  <Eye size={14} strokeWidth={1.65} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          <div className="sm:col-span-2 grid gap-1.5">
            <span className="text-xs font-medium text-strong">出站方式</span>
            {parsedUrl.isLoopback ? (
              <div
                role="status"
                className="rounded-md border border-[color-mix(in_srgb,var(--claude-sky)_34%,var(--line))] bg-[color-mix(in_srgb,var(--claude-sky)_10%,var(--claude-bg-elevated))] px-3 py-2.5 space-y-1 text-xs leading-[1.55]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-strong">
                    <Lock
                      size={12}
                      strokeWidth={1.75}
                      className="text-[color-mix(in_srgb,var(--claude-sky)_50%,var(--ink))]"
                      aria-hidden="true"
                    />
                    本机桥接（自动锁定）
                  </span>
                  <span className="text-[color-mix(in_srgb,var(--claude-sky)_50%,var(--ink))] font-medium">
                    免外网代理
                  </span>
                </div>
              </div>
            ) : (
              <SettingsSegmented
                ariaLabel="出站方式"
                value={cloudNetworkValue}
                options={CLOUD_NETWORK_OPTIONS}
                disabled={saving}
                onChange={(next) => update({ network_mode: next })}
                className="h-control-md p-0.5 [&>button]:min-h-0 [&>button]:h-full"
              />
            )}
          </div>
        </div>

        {/* Model Configuration + Live Probe */}
        <div className="pt-4 border-t border-ds-hairline space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-[13px] font-medium text-strong">模型配置</h3>
            <button
              type="button"
              className={BTN_QUIET}
              disabled={testing || saving}
              onClick={() => void handleTest()}
            >
              {testing ? (
                <LoaderCircle size={12} className="spin" aria-hidden="true" />
              ) : (
                <Unplug size={12} strokeWidth={1.65} aria-hidden="true" />
              )}
              <span>{testing ? "正在探测…" : "测试并获取模型列表"}</span>
            </button>
          </div>

          {testResult && (
            <div
              role={testResult.ok ? "status" : "alert"}
              className={
                testResult.ok
                  ? "flex items-center gap-2 rounded-md border border-[color-mix(in_srgb,var(--success)_38%,var(--line))] bg-[color-mix(in_srgb,var(--success)_10%,var(--claude-bg-elevated))] px-3 py-2 text-xs text-[color-mix(in_srgb,var(--success)_52%,var(--ink))] leading-[1.5]"
                  : `${ERROR_BANNER} mt-0`
              }
            >
              {testResult.ok && (
                <Check size={13} strokeWidth={2.2} className="shrink-0" aria-hidden="true" />
              )}
              <span className="min-w-0 break-words">
                {testResult.ok
                  ? [
                      "已连通",
                      formatLatencyMs(testResult.latency_ms),
                      effectiveRouteLabel,
                      discoveredModels.length > 0
                        ? `获取到 ${discoveredModels.length} 个模型，可在下方下拉选择`
                        : "接口未返回模型清单，可手动填写模型 ID",
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : testResult.message || "连接测试失败，请检查地址与密钥。"}
              </span>
            </div>
          )}

          <div className="grid gap-1.5">
            <label htmlFor="provider-default-model" className="text-xs font-medium text-strong">
              默认模型
            </label>
            <InlineSelect
              id="provider-default-model"
              editable
              aria-label="默认模型"
              value={draft.default_model ?? ""}
              placeholder="例如 claude-sonnet-4-6"
              disabled={saving}
              className="w-full text-xs [&_input]:font-mono [&_input]:text-xs"
              popupClassName="font-mono text-xs"
              onValueChange={(next) => update({ default_model: next })}
            >
              {renderModelOptions()}
            </InlineSelect>

            {quickModels.length > 0 && (
              <fieldset
                className="m-0 p-0 border-0 flex items-center flex-wrap gap-1.5 pt-0.5"
                aria-label="快捷选用模型"
              >
                {quickModels.map((modelId) => {
                  const selected = draft.default_model === modelId;
                  return (
                    <button
                      key={modelId}
                      type="button"
                      disabled={saving}
                      onClick={() => update({ default_model: modelId })}
                      className={`px-2 py-0.5 rounded-[5px] border font-mono text-[11px] max-w-full truncate cursor-[var(--control-cursor,pointer)] transition-colors ${
                        selected
                          ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--line))] bg-[var(--ds-brand-soft)] text-strong font-medium"
                          : "border-ds-card-border bg-chrome/70 text-muted hover:text-strong hover:border-[var(--claude-border-strong)]"
                      }`}
                      title={modelId}
                    >
                      {modelId}
                    </button>
                  );
                })}
                {discoveredModels.length > 6 && (
                  <button
                    type="button"
                    className={BTN_TEXT}
                    disabled={saving}
                    onClick={() => setShowAllModels((prev) => !prev)}
                  >
                    {showAllModels ? "收起列表" : `展开全部（${discoveredModels.length}）`}
                  </button>
                )}
              </fieldset>
            )}
          </div>

          <SettingsCollapsible
            title="高级模型映射与选项"
            badge={overrideCount > 0 ? `${overrideCount} 项映射` : undefined}
            defaultOpen={false}
          >
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <label htmlFor="provider-opus-model" className="text-xs font-medium text-strong">
                    Opus 模型
                  </label>
                  <InlineSelect
                    id="provider-opus-model"
                    editable
                    aria-label="Opus 模型"
                    value={draft.opus_model ?? ""}
                    placeholder="留空跟随默认模型"
                    disabled={saving}
                    className="w-full [&_input]:font-mono [&_input]:text-xs"
                    popupClassName="font-mono text-xs"
                    onValueChange={(next) => update({ opus_model: next })}
                  >
                    {renderModelOptions()}
                  </InlineSelect>
                </div>

                <div className="grid gap-1.5">
                  <label
                    htmlFor="provider-sonnet-model"
                    className="text-xs font-medium text-strong"
                  >
                    Sonnet 模型
                  </label>
                  <InlineSelect
                    id="provider-sonnet-model"
                    editable
                    aria-label="Sonnet 模型"
                    value={draft.sonnet_model ?? ""}
                    placeholder="留空跟随默认模型"
                    disabled={saving}
                    className="w-full [&_input]:font-mono [&_input]:text-xs"
                    popupClassName="font-mono text-xs"
                    onValueChange={(next) => update({ sonnet_model: next })}
                  >
                    {renderModelOptions()}
                  </InlineSelect>
                </div>

                <div className="grid gap-1.5">
                  <label htmlFor="provider-haiku-model" className="text-xs font-medium text-strong">
                    Haiku 模型
                  </label>
                  <InlineSelect
                    id="provider-haiku-model"
                    editable
                    aria-label="Haiku 模型"
                    value={draft.haiku_model ?? ""}
                    placeholder="留空跟随默认模型"
                    disabled={saving}
                    className="w-full [&_input]:font-mono [&_input]:text-xs"
                    popupClassName="font-mono text-xs"
                    onValueChange={(next) => update({ haiku_model: next })}
                  >
                    {renderModelOptions()}
                  </InlineSelect>
                </div>

                <div className="grid gap-1.5">
                  <label
                    htmlFor="provider-small-fast-model"
                    className="text-xs font-medium text-strong"
                  >
                    轻量快速模型
                  </label>
                  <InlineSelect
                    id="provider-small-fast-model"
                    editable
                    aria-label="轻量快速模型"
                    value={draft.small_fast_model ?? ""}
                    placeholder="留空跟随默认模型"
                    disabled={saving}
                    className="w-full [&_input]:font-mono [&_input]:text-xs"
                    popupClassName="font-mono text-xs"
                    onValueChange={(next) => update({ small_fast_model: next })}
                  >
                    {renderModelOptions()}
                  </InlineSelect>
                </div>
              </div>

              <div className="flex items-center justify-between gap-4 pt-3 border-t border-ds-hairline/80">
                <label
                  htmlFor="provider-disable-telemetry"
                  className="block text-xs font-medium text-strong min-w-0"
                >
                  关闭非必要遥测与检查
                </label>
                <input
                  id="provider-disable-telemetry"
                  type="checkbox"
                  role="switch"
                  aria-label="关闭非必要遥测与检查"
                  aria-checked={draft.disable_nonessential_traffic}
                  checked={draft.disable_nonessential_traffic}
                  disabled={saving}
                  onChange={(event) =>
                    update({ disable_nonessential_traffic: event.target.checked })
                  }
                  className={SWITCH_BASE}
                />
              </div>
            </div>
          </SettingsCollapsible>
        </div>

        {error && (
          <div role="alert" className={ERROR_BANNER}>
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}
