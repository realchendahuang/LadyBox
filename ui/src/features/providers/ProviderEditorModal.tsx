import { ChevronRight, Eye, EyeOff, Lock, RotateCcw, Trash2, Unplug } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ToneAlert,
  ToneBadge,
  ToneButton,
  ToneInput,
  ToneSegmentedControl,
  ToneSwitch,
} from "../../components/tone";
import { InlineSelect } from "../../inline-select";
import { Modal } from "../../modal";
import { isImeComposing } from "../../panel-helpers";
import {
  countModelOverrides,
  formatCategoryLabel,
  formatEffectiveRouteLabel,
  formatLatencyMs,
  getAnthropicBaseUrlHint,
  isAnthropicOfficialUrl,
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

function resolvePresetNetworkMode(preset: ClaudeProviderPreset | null): ProviderNetworkMode {
  const mode = preset?.default_network_mode;
  if (mode === "direct" || mode === "proxy" || mode === "auto") {
    return mode;
  }
  if (preset?.category === "global") return "proxy";
  if (preset?.category === "cn" || preset?.category === "local") return "direct";
  return "auto";
}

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
      cached_models: editing.cached_models ? [...editing.cached_models] : undefined,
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
      network_mode: resolvePresetNetworkMode(initialPreset),
      api_key: "",
      clear_api_key: false,
      default_model: initialPreset.default_models?.default_model || "",
      opus_model: initialPreset.default_models?.opus_model || "",
      sonnet_model: initialPreset.default_models?.sonnet_model || "",
      haiku_model: initialPreset.default_models?.haiku_model || "",
      small_fast_model: initialPreset.default_models?.small_fast_model || "",
      disable_nonessential_traffic: true,
      extra_env:
        initialPreset.default_extra_env && Object.keys(initialPreset.default_extra_env).length > 0
          ? { ...initialPreset.default_extra_env }
          : undefined,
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
  const [discoveredModels, setDiscoveredModels] = useState<readonly string[]>(
    () => editing?.cached_models ?? [],
  );
  const [showAllModels, setShowAllModels] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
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
    setDiscoveredModels(editing?.cached_models ?? []);
    setShowAllModels(false);
    setAdvancedOpen(false);
    setError("");
  }, [editing, initialPreset]);

  const parsedUrl = useMemo(() => parseProviderBaseUrl(draft.base_url), [draft.base_url]);
  const baseUrlHint = useMemo(() => getAnthropicBaseUrlHint(draft.base_url), [draft.base_url]);
  const isAnthropicOfficial = useMemo(
    () => isAnthropicOfficialUrl(draft.base_url),
    [draft.base_url],
  );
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
      network_mode: resolvePresetNetworkMode(preset),
      default_model: preset.default_models?.default_model || "",
      opus_model: preset.default_models?.opus_model || "",
      sonnet_model: preset.default_models?.sonnet_model || "",
      haiku_model: preset.default_models?.haiku_model || "",
      small_fast_model: preset.default_models?.small_fast_model || "",
      extra_env:
        preset.default_extra_env && Object.keys(preset.default_extra_env).length > 0
          ? { ...preset.default_extra_env }
          : undefined,
      cached_models: undefined,
    }));
    setTestResult(null);
    setDiscoveredModels([]);
    setShowAllModels(false);
    setError("");
  };

  const updateExtraEnv = (key: string, value: string) => {
    setDraft((prev) => {
      const next = { ...(prev.extra_env ?? {}) };
      const trimmed = value.trim();
      if (trimmed) {
        next[key] = trimmed;
      } else {
        delete next[key];
      }
      return {
        ...prev,
        extra_env: Object.keys(next).length > 0 ? next : {},
      };
    });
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
        setDraft((prev) => ({
          ...prev,
          cached_models: [...list],
          default_model: prev.default_model?.trim() ? prev.default_model : list[0] || "",
        }));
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
    const numericExtraFields: ReadonlyArray<readonly [string, string]> = [
      ["API_TIMEOUT_MS", "API 超时 (ms)"],
      ["CLAUDE_CODE_MAX_OUTPUT_TOKENS", "最大输出 Token"],
      ["MAX_THINKING_TOKENS", "思考预算 Token"],
    ];
    for (const [envKey, label] of numericExtraFields) {
      const rawVal = draft.extra_env?.[envKey]?.trim();
      if (rawVal && !/^[1-9]\d*$/.test(rawVal)) {
        setError(`${label}必须为正整数。`);
        return;
      }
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
      seamless
      onClose={saving ? undefined : onClose}
      footer={
        <>
          <ToneButton
            variant="ghost"
            size="md"
            className="mr-auto -ml-1.5"
            onClick={onClose}
            disabled={saving}
          >
            取消
          </ToneButton>
          {mode === "create" ? (
            <>
              <ToneButton
                variant="secondary"
                size="md"
                disabled={saving}
                onClick={() => void handleSubmit(undefined, { activateAfterSave: false })}
              >
                仅保存
              </ToneButton>
              <ToneButton
                variant="primary"
                size="md"
                loading={saving}
                disabled={saving}
                onClick={() => void handleSubmit(undefined, { activateAfterSave: true })}
              >
                <span>{saving ? "保存中…" : "保存并启用"}</span>
              </ToneButton>
            </>
          ) : (
            <ToneButton
              variant="primary"
              size="md"
              loading={saving}
              disabled={saving}
              onClick={() => void handleSubmit(undefined, { activateAfterSave: false })}
            >
              <span>{saving ? "保存中…" : "保存修改"}</span>
            </ToneButton>
          )}
        </>
      }
    >
      <form
        className="modal-body space-y-4"
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.nativeEvent.isComposing || isImeComposing(event))) {
            event.preventDefault();
          }
        }}
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
      >
        {/* Compact preset selector bar in create mode */}
        {mode === "create" && presets.length > 0 && (
          <div className="flex items-center gap-2.5 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2.5 py-2">
            <ProviderIconBadge
              iconKey={draft.icon_key}
              presetId={draft.preset_id}
              name={draft.name || activePreset?.name}
              baseUrl={draft.base_url}
              boxSize="sm"
              isAddCustom={draft.preset_id === "custom" && !draft.name}
            />
            <label
              htmlFor="provider-preset-select"
              className="shrink-0 text-xs font-medium text-[var(--tone-ink-muted)]"
            >
              预设模板
            </label>
            <InlineSelect
              id="provider-preset-select"
              aria-label="选择预设模板"
              value={draft.preset_id || "custom"}
              disabled={saving}
              className="min-w-0 flex-1 text-xs"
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
        )}

        {/* Basic connection & auth fields */}
        <div className="grid grid-cols-1 gap-x-3 gap-y-3.5 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <label
              htmlFor="provider-name"
              className="text-xs font-medium text-[var(--tone-ink-secondary)]"
            >
              显示名称
            </label>
            <ToneInput
              id="provider-name"
              size="sm"
              type="text"
              value={draft.name}
              onChange={(event) => update({ name: event.target.value })}
              placeholder="输入供应商名称"
              maxLength={80}
              disabled={saving}
            />
          </div>

          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-[var(--tone-ink-secondary)]">认证方式</span>
            <ToneSegmentedControl
              ariaLabel="认证方式"
              value={draft.auth_mode}
              options={AUTH_MODE_OPTIONS.map((opt) => ({ ...opt, disabled: saving }))}
              fullWidth
              onChange={(next) => update({ auth_mode: next })}
            />
          </div>

          <div className="grid gap-1.5 sm:col-span-2">
            <label
              htmlFor="provider-base-url"
              className="text-xs font-medium text-[var(--tone-ink-secondary)]"
            >
              接口地址（Base URL）
            </label>
            <ToneInput
              id="provider-base-url"
              size="sm"
              type="url"
              value={draft.base_url}
              onChange={(event) => update({ base_url: event.target.value })}
              placeholder="https://api.example.com 或 http://127.0.0.1:3425"
              spellCheck={false}
              autoComplete="off"
              disabled={saving}
              className="font-mono text-xs"
            />
            {baseUrlHint && (
              <p className="m-0 text-xs leading-[1.45] text-[var(--tone-warning-ink)]">
                {baseUrlHint}
              </p>
            )}
          </div>

          <div className="grid gap-1.5 sm:col-span-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="provider-api-key"
                className="text-xs font-medium text-[var(--tone-ink-secondary)]"
              >
                {draft.auth_mode === "api_key" ? "Anthropic API Key" : "API Key / Auth Token"}
              </label>
              <div className="flex items-center gap-2.5 text-xs">
                <span className="inline-flex items-center gap-1.5 text-[var(--tone-ink-muted)]">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      keyConfigured ? "bg-[var(--tone-success)]" : "bg-[var(--tone-ink-faint)]/60"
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
                  <ToneButton
                    variant="ghost"
                    size="xs"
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
                        <RotateCcw size={11} strokeWidth={1.5} aria-hidden="true" />
                        <span>保留原密钥</span>
                      </>
                    ) : (
                      <>
                        <Trash2 size={11} strokeWidth={1.5} aria-hidden="true" />
                        <span>清除密钥</span>
                      </>
                    )}
                  </ToneButton>
                )}
              </div>
            </div>

            <div className="relative">
              <ToneInput
                id="provider-api-key"
                size="sm"
                type={showKey ? "text" : "password"}
                value={draft.api_key ?? ""}
                onChange={(event) => update({ api_key: event.target.value })}
                placeholder={
                  mode === "edit" && editing?.has_api_key && !draft.clear_api_key
                    ? "已配置（留空保持不变）"
                    : parsedUrl.isLoopback
                      ? "可选令牌"
                      : "sk-..."
                }
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                className="font-mono text-xs"
                trailing={
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    className="h-6 w-6"
                    aria-label={showKey ? "隐藏密钥" : "显示密钥"}
                    title={
                      hasTypedKey ? (showKey ? "隐藏密钥" : "显示密钥") : "输入密钥后可切换显示"
                    }
                    disabled={saving || !hasTypedKey}
                    onClick={() => setShowKey((prev) => !prev)}
                  >
                    {showKey ? (
                      <EyeOff size={14} strokeWidth={1.5} aria-hidden="true" />
                    ) : (
                      <Eye size={14} strokeWidth={1.5} aria-hidden="true" />
                    )}
                  </ToneButton>
                }
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2.5 pt-0.5 sm:col-span-2">
            <span className="shrink-0 text-xs font-medium text-[var(--tone-ink-secondary)]">
              出站方式
            </span>
            {parsedUrl.isLoopback ? (
              <div
                role="status"
                className="inline-flex items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-info-border)] bg-[var(--tone-info-soft)] px-2.5 py-1 text-xs leading-[1.4]"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-strong">
                  <Lock
                    size={12}
                    strokeWidth={1.5}
                    className="text-[var(--tone-info-ink)]"
                    aria-hidden="true"
                  />
                  本机桥接（自动锁定）
                </span>
                <span className="text-[var(--tone-info-ink)]/60" aria-hidden="true">
                  ·
                </span>
                <span className="font-medium text-[var(--tone-info-ink)]">免代理</span>
              </div>
            ) : (
              <ToneSegmentedControl
                ariaLabel="出站方式"
                value={cloudNetworkValue}
                options={CLOUD_NETWORK_OPTIONS.map((opt) => ({ ...opt, disabled: saving }))}
                onChange={(next) => update({ network_mode: next })}
              />
            )}
            {!parsedUrl.isLoopback && isAnthropicOfficial && cloudNetworkValue !== "proxy" && (
              <p className="m-0 w-full text-xs leading-[1.45] text-[var(--tone-warning-ink)]">
                官方 Anthropic 接口建议选择「经代理」，避免受限地区宿主机 IP 直连触发风控。
              </p>
            )}
          </div>
        </div>

        {/* Model Configuration + Live Probe */}
        <div className="space-y-3 border-t border-[var(--tone-border-subtle)] pt-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-xs font-semibold tracking-[0.01em] text-[var(--tone-ink-secondary)]">
              模型配置
            </h3>
            <ToneButton
              variant="secondary"
              size="xs"
              loading={testing}
              disabled={testing || saving}
              onClick={() => void handleTest()}
            >
              {!testing && <Unplug size={12} strokeWidth={1.5} aria-hidden="true" />}
              <span>{testing ? "正在探测…" : "测试并获取模型列表"}</span>
            </ToneButton>
          </div>

          {testResult && (
            <ToneAlert
              tone={testResult.ok ? "success" : "destructive"}
              className="tone-tabular text-xs tabular-nums"
            >
              <span className="min-w-0 break-words">
                {testResult.ok
                  ? [
                      "已连通",
                      formatLatencyMs(testResult.latency_ms),
                      effectiveRouteLabel,
                      discoveredModels.length > 0
                        ? `获取到 ${discoveredModels.length} 个模型`
                        : "未返回模型列表",
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : testResult.message || "连接测试失败"}
              </span>
            </ToneAlert>
          )}

          <div className="grid gap-1.5">
            <label
              htmlFor="provider-default-model"
              className="text-xs font-medium text-[var(--tone-ink-secondary)]"
            >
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
                className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0 pt-0.5"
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
                      className={`tone-pressable tone-focus max-w-full cursor-[var(--control-cursor,pointer)] truncate rounded-[var(--tone-radius-sm)] border px-2 py-0.5 font-mono text-xs transition-[border-color,background-color,color] duration-[var(--tone-dur-instant)] ${
                        selected
                          ? "border-[var(--tone-primary)] bg-[var(--tone-primary)] font-medium text-[var(--tone-ink-on-primary)]"
                          : "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-muted hover:border-[var(--tone-border-hover)] hover:text-strong"
                      }`}
                      title={modelId}
                    >
                      {modelId}
                    </button>
                  );
                })}
                {discoveredModels.length > 6 && (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    disabled={saving}
                    onClick={() => setShowAllModels((prev) => !prev)}
                  >
                    {showAllModels ? "收起列表" : `展开全部（${discoveredModels.length}）`}
                  </ToneButton>
                )}
              </fieldset>
            )}
          </div>

          {/* Lightweight inline disclosure for advanced overrides */}
          <div className="pt-0.5">
            <button
              type="button"
              data-no-press="true"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="-mx-2 flex w-[calc(100%+16px)] cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border-0 bg-transparent px-2 py-1.5 text-xs font-medium text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] focus-visible:shadow-[var(--tone-shadow-focus)] focus-visible:outline-none"
            >
              <span className="inline-flex items-center gap-1.5">
                <ChevronRight
                  size={14}
                  strokeWidth={1.5}
                  className={`transition-transform duration-[var(--tone-dur-control)] ${
                    advancedOpen ? "rotate-90" : ""
                  }`}
                  aria-hidden="true"
                />
                <span>高级模型映射与选项</span>
              </span>
              {overrideCount > 0 && <ToneBadge tone="neutral">{overrideCount} 项映射</ToneBadge>}
            </button>

            {advancedOpen && (
              <div className="mt-2 space-y-3.5 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/70 p-3.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="grid gap-1.5">
                    <label
                      htmlFor="provider-opus-model"
                      className="text-xs font-medium text-[var(--tone-ink-secondary)]"
                    >
                      Opus 模型
                    </label>
                    <InlineSelect
                      id="provider-opus-model"
                      editable
                      aria-label="Opus 模型"
                      value={draft.opus_model ?? ""}
                      placeholder={
                        isAnthropicOfficial ? "留空使用官方默认档位" : "留空自动跟随默认模型"
                      }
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
                      className="text-xs font-medium text-[var(--tone-ink-secondary)]"
                    >
                      Sonnet 模型
                    </label>
                    <InlineSelect
                      id="provider-sonnet-model"
                      editable
                      aria-label="Sonnet 模型"
                      value={draft.sonnet_model ?? ""}
                      placeholder={
                        isAnthropicOfficial ? "留空使用官方默认档位" : "留空自动跟随默认模型"
                      }
                      disabled={saving}
                      className="w-full [&_input]:font-mono [&_input]:text-xs"
                      popupClassName="font-mono text-xs"
                      onValueChange={(next) => update({ sonnet_model: next })}
                    >
                      {renderModelOptions()}
                    </InlineSelect>
                  </div>

                  <div className="grid gap-1.5">
                    <label
                      htmlFor="provider-haiku-model"
                      className="text-xs font-medium text-[var(--tone-ink-secondary)]"
                    >
                      Haiku 模型
                    </label>
                    <InlineSelect
                      id="provider-haiku-model"
                      editable
                      aria-label="Haiku 模型"
                      value={draft.haiku_model ?? ""}
                      placeholder={
                        isAnthropicOfficial ? "留空使用官方默认档位" : "留空自动跟随默认模型"
                      }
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
                      className="text-xs font-medium text-[var(--tone-ink-secondary)]"
                    >
                      轻量快速模型
                    </label>
                    <InlineSelect
                      id="provider-small-fast-model"
                      editable
                      aria-label="轻量快速模型"
                      value={draft.small_fast_model ?? ""}
                      placeholder={
                        isAnthropicOfficial ? "留空使用官方默认档位" : "留空自动跟随默认模型"
                      }
                      disabled={saving}
                      className="w-full [&_input]:font-mono [&_input]:text-xs"
                      popupClassName="font-mono text-xs"
                      onValueChange={(next) => update({ small_fast_model: next })}
                    >
                      {renderModelOptions()}
                    </InlineSelect>
                  </div>
                </div>

                <div className="space-y-3 border-t border-[var(--tone-border-subtle)] pt-3">
                  <div className="flex items-center justify-between gap-4">
                    <label
                      htmlFor="provider-disable-telemetry"
                      className="block min-w-0 text-xs font-medium text-[var(--tone-ink)]"
                    >
                      关闭非必要遥测与检查
                    </label>
                    <ToneSwitch
                      id="provider-disable-telemetry"
                      ariaLabel="关闭非必要遥测与检查"
                      checked={draft.disable_nonessential_traffic}
                      disabled={saving}
                      onCheckedChange={(checked) =>
                        update({ disable_nonessential_traffic: checked })
                      }
                    />
                  </div>

                  <div className="flex items-center justify-between gap-4">
                    <label
                      htmlFor="provider-disable-betas"
                      className="block min-w-0 text-xs font-medium text-[var(--tone-ink)]"
                    >
                      禁用实验性 Beta 请求头
                    </label>
                    <ToneSwitch
                      id="provider-disable-betas"
                      ariaLabel="禁用实验性 Beta 请求头"
                      checked={draft.extra_env?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === "1"}
                      disabled={saving}
                      onCheckedChange={(checked) =>
                        updateExtraEnv("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", checked ? "1" : "")
                      }
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
                    <div className="grid gap-1.5">
                      <label
                        htmlFor="provider-env-timeout"
                        className="text-xs font-medium text-[var(--tone-ink-secondary)]"
                      >
                        API 超时 (ms)
                      </label>
                      <ToneInput
                        id="provider-env-timeout"
                        size="sm"
                        type="text"
                        inputMode="numeric"
                        value={draft.extra_env?.API_TIMEOUT_MS ?? ""}
                        onChange={(event) => updateExtraEnv("API_TIMEOUT_MS", event.target.value)}
                        placeholder="如 600000"
                        disabled={saving}
                        className="font-mono text-xs"
                      />
                    </div>

                    <div className="grid gap-1.5">
                      <label
                        htmlFor="provider-env-max-output"
                        className="text-xs font-medium text-[var(--tone-ink-secondary)]"
                      >
                        最大输出 Token
                      </label>
                      <ToneInput
                        id="provider-env-max-output"
                        size="sm"
                        type="text"
                        inputMode="numeric"
                        value={draft.extra_env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? ""}
                        onChange={(event) =>
                          updateExtraEnv("CLAUDE_CODE_MAX_OUTPUT_TOKENS", event.target.value)
                        }
                        placeholder="如 16384"
                        disabled={saving}
                        className="font-mono text-xs"
                      />
                    </div>

                    <div className="grid gap-1.5">
                      <label
                        htmlFor="provider-env-thinking"
                        className="text-xs font-medium text-[var(--tone-ink-secondary)]"
                      >
                        思考预算 Token
                      </label>
                      <ToneInput
                        id="provider-env-thinking"
                        size="sm"
                        type="text"
                        inputMode="numeric"
                        value={draft.extra_env?.MAX_THINKING_TOKENS ?? ""}
                        onChange={(event) =>
                          updateExtraEnv("MAX_THINKING_TOKENS", event.target.value)
                        }
                        placeholder="如 10000"
                        disabled={saving}
                        className="font-mono text-xs"
                      />
                    </div>

                    <div className="grid gap-1.5">
                      <label
                        htmlFor="provider-env-effort"
                        className="text-xs font-medium text-[var(--tone-ink-secondary)]"
                      >
                        推理深度
                      </label>
                      <InlineSelect
                        id="provider-env-effort"
                        aria-label="推理深度"
                        value={draft.extra_env?.CLAUDE_CODE_EFFORT_LEVEL ?? ""}
                        disabled={saving}
                        className="w-full text-xs"
                        onValueChange={(next) => updateExtraEnv("CLAUDE_CODE_EFFORT_LEVEL", next)}
                      >
                        <option value="">默认</option>
                        <option value="low">低（快速响应）</option>
                        <option value="medium">中（均衡）</option>
                        <option value="high">高（深度推理）</option>
                      </InlineSelect>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {error && <ToneAlert tone="destructive">{error}</ToneAlert>}
      </form>
    </Modal>
  );
}
