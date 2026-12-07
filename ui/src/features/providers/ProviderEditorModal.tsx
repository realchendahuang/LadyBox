import {
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  LoaderCircle,
  Lock,
  RotateCcw,
  Trash2,
  Unplug,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ToneSwitch } from "../../components/tone";
import { InlineSelect } from "../../inline-select";
import { Modal } from "../../modal";
import {
  BTN_BASE,
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_TEXT,
  ERROR_BANNER,
  INPUT_MD,
  isImeComposing,
} from "../../panel-helpers";
import { SettingsSegmented } from "../settings/SettingsPrimitives";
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

  const ghostActionClasses =
    "dh-press inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-[var(--tone-radius-lg)] border-0 bg-transparent text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)] leading-[1.25] whitespace-nowrap transition-colors duration-[var(--tone-dur-micro)] cursor-[var(--control-cursor,pointer)] hover:enabled:text-[var(--tone-ink)] hover:enabled:bg-[var(--tone-bg-hover)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";
  const secondaryActionClasses = `${BTN_BASE} h-9 min-h-9 px-3.5 rounded-[var(--tone-radius-lg)] text-[length:var(--tone-text-caption)]`;
  const primaryActionClasses = `${BTN_PRIMARY} h-9 min-h-9 px-4 rounded-[var(--tone-radius-lg)] text-[length:var(--tone-text-caption)]`;

  return (
    <Modal
      title={mode === "edit" ? `编辑供应商 · ${editing?.name || ""}` : "添加模型供应商"}
      wide
      seamless
      onClose={saving ? undefined : onClose}
      footer={
        <>
          <button
            type="button"
            className={`${ghostActionClasses} mr-auto -ml-1.5`}
            onClick={onClose}
            disabled={saving}
          >
            取消
          </button>
          {mode === "create" ? (
            <>
              <button
                type="button"
                className={secondaryActionClasses}
                disabled={saving}
                onClick={() => void handleSubmit(undefined, { activateAfterSave: false })}
              >
                仅保存
              </button>
              <button
                type="button"
                className={primaryActionClasses}
                disabled={saving}
                onClick={() => void handleSubmit(undefined, { activateAfterSave: true })}
              >
                {saving && (
                  <LoaderCircle
                    size={13}
                    strokeWidth={1.5}
                    absoluteStrokeWidth
                    className="spin"
                    aria-hidden="true"
                  />
                )}
                <span>{saving ? "保存中…" : "保存并启用"}</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className={primaryActionClasses}
              disabled={saving}
              onClick={() => void handleSubmit(undefined, { activateAfterSave: false })}
            >
              {saving && (
                <LoaderCircle
                  size={13}
                  strokeWidth={1.5}
                  absoluteStrokeWidth
                  className="spin"
                  aria-hidden="true"
                />
              )}
              <span>{saving ? "保存中…" : "保存修改"}</span>
            </button>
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
          <div className="flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--tone-radius-lg,10px)] bg-[var(--tone-glass-nested-bg)] border border-[var(--tone-glass-nested-border)]">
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
              className="text-xs font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))] shrink-0"
            >
              预设模板
            </label>
            <InlineSelect
              id="provider-preset-select"
              aria-label="选择预设模板"
              value={draft.preset_id || "custom"}
              disabled={saving}
              className="flex-1 min-w-0 text-xs"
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
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-3.5">
          <div className="grid gap-1.5">
            <label
              htmlFor="provider-name"
              className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
            >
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
              className={`${INPUT_MD} text-[13px]`}
            />
          </div>

          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]">
              认证方式
            </span>
            <SettingsSegmented
              ariaLabel="认证方式"
              value={draft.auth_mode}
              options={AUTH_MODE_OPTIONS}
              tone="surface"
              disabled={saving}
              onChange={(next) => update({ auth_mode: next })}
              className="w-full h-control-md p-[3px] justify-between [&>button]:flex-1 [&>button]:min-h-0 [&>button]:h-full [&>button]:px-2"
            />
          </div>

          <div className="sm:col-span-2 grid gap-1.5">
            <label
              htmlFor="provider-base-url"
              className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
            >
              接口地址（Base URL）
            </label>
            <input
              id="provider-base-url"
              type="url"
              value={draft.base_url}
              onChange={(event) => update({ base_url: event.target.value })}
              placeholder="https://api.example.com 或 http://127.0.0.1:3425"
              spellCheck={false}
              autoComplete="off"
              disabled={saving}
              className={`${INPUT_MD} font-mono text-xs`}
            />
            {baseUrlHint && (
              <p className="m-0 text-[11px] leading-[1.45] text-[var(--tone-warning-ink,var(--dh-warning-ink))]">
                {baseUrlHint}
              </p>
            )}
          </div>

          <div className="sm:col-span-2 grid gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="provider-api-key"
                className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
              >
                {draft.auth_mode === "api_key" ? "Anthropic API Key" : "API Key / Auth Token"}
              </label>
              <div className="flex items-center gap-2.5 text-xs">
                <span className="inline-flex items-center gap-1.5 text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      keyConfigured
                        ? "bg-[var(--tone-success,var(--dh-success))]"
                        : "bg-[var(--tone-ink-faint,var(--dh-ink-faint))]/60"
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
                        <RotateCcw size={11} strokeWidth={1.5} aria-hidden="true" />
                        <span>保留原密钥</span>
                      </>
                    ) : (
                      <>
                        <Trash2 size={11} strokeWidth={1.5} aria-hidden="true" />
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
                      ? "可选令牌"
                      : "sk-..."
                }
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                className={`${INPUT_MD} font-mono text-xs pr-9`}
              />
              <button
                type="button"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-6 h-6 rounded-[var(--tone-radius-xs,4px)] border-0 bg-transparent text-[var(--tone-ink-muted,var(--dh-ink-muted))] hover:enabled:text-[var(--tone-ink,var(--dh-ink))] hover:enabled:bg-[var(--tone-bg-hover,var(--dh-bg-hover))] cursor-[var(--control-cursor,pointer)] disabled:opacity-35 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus,var(--dh-shadow-focus))]"
                aria-label={showKey ? "隐藏密钥" : "显示密钥"}
                title={hasTypedKey ? (showKey ? "隐藏密钥" : "显示密钥") : "输入密钥后可切换显示"}
                disabled={saving || !hasTypedKey}
                onClick={() => setShowKey((prev) => !prev)}
              >
                {showKey ? (
                  <EyeOff size={14} strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <Eye size={14} strokeWidth={1.5} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2.5 pt-0.5">
            <span className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))] shrink-0">
              出站方式
            </span>
            {parsedUrl.isLoopback ? (
              <div
                role="status"
                className="inline-flex items-center gap-2 rounded-[var(--tone-radius-md,8px)] border border-[var(--tone-info-border,var(--dh-info-border))] bg-[var(--tone-info-soft,var(--dh-info-soft))] px-2.5 py-1 text-xs leading-[1.4]"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-strong">
                  <Lock
                    size={12}
                    strokeWidth={1.5}
                    className="text-[var(--tone-info-ink,var(--dh-info-ink))]"
                    aria-hidden="true"
                  />
                  本机桥接（自动锁定）
                </span>
                <span
                  className="text-[var(--tone-info-ink,var(--dh-info-ink))]/60"
                  aria-hidden="true"
                >
                  ·
                </span>
                <span className="text-[var(--tone-info-ink,var(--dh-info-ink))] font-medium">
                  免代理
                </span>
              </div>
            ) : (
              <SettingsSegmented
                ariaLabel="出站方式"
                value={cloudNetworkValue}
                options={CLOUD_NETWORK_OPTIONS}
                tone="surface"
                disabled={saving}
                onChange={(next) => update({ network_mode: next })}
                className="w-fit h-[32px] p-[3px] [&>button]:min-h-0 [&>button]:h-full [&>button]:px-2.5"
              />
            )}
            {!parsedUrl.isLoopback && isAnthropicOfficial && cloudNetworkValue !== "proxy" && (
              <p className="w-full m-0 text-[11px] leading-[1.45] text-[var(--tone-warning-ink,var(--dh-warning-ink))]">
                官方 Anthropic 接口建议选择「经代理」，避免受限地区宿主机 IP 直连触发风控。
              </p>
            )}
          </div>
        </div>

        {/* Model Configuration + Live Probe */}
        <div className="pt-3.5 border-t border-[var(--tone-border-subtle,var(--dh-border-subtle))] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-xs font-semibold tracking-[0.01em] text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]">
              模型配置
            </h3>
            <button
              type="button"
              className={`${BTN_QUIET} rounded-[var(--tone-radius-md)]`}
              disabled={testing || saving}
              onClick={() => void handleTest()}
            >
              {testing ? (
                <LoaderCircle size={12} strokeWidth={1.5} className="spin" aria-hidden="true" />
              ) : (
                <Unplug size={12} strokeWidth={1.5} aria-hidden="true" />
              )}
              <span>{testing ? "正在探测…" : "测试并获取模型列表"}</span>
            </button>
          </div>

          {testResult && (
            <div
              role={testResult.ok ? "status" : "alert"}
              className={
                testResult.ok
                  ? "flex items-center gap-2 rounded-[var(--tone-radius-md,8px)] border border-[var(--tone-success-border,var(--dh-success-border))] bg-[var(--tone-success-soft,var(--dh-success-soft))] px-3 py-2 text-xs text-[var(--tone-success-ink,var(--dh-success-ink))] tone-tabular dh-tabular tabular-nums leading-[1.5]"
                  : `${ERROR_BANNER} mt-0`
              }
            >
              {testResult.ok && (
                <Check size={13} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
              )}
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
            </div>
          )}

          <div className="grid gap-1.5">
            <label
              htmlFor="provider-default-model"
              className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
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
                      className={`dh-press px-2 py-0.5 rounded-[var(--tone-radius-sm,6px)] border font-mono text-[11px] max-w-full truncate cursor-[var(--control-cursor,pointer)] transition-[border-color,background-color,color] duration-[var(--tone-dur-instant,75ms)] ${
                        selected
                          ? "border-[var(--tone-primary,var(--dh-primary))] bg-[var(--tone-primary,var(--dh-primary))] text-[var(--tone-ink-on-primary,var(--dh-ink-on-primary))] font-medium"
                          : "border-[var(--tone-border,var(--dh-border))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] text-muted hover:text-strong hover:border-[var(--tone-border-hover,var(--dh-border-hover))]"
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

          {/* Lightweight inline disclosure for advanced overrides */}
          <div className="pt-0.5">
            <button
              type="button"
              data-no-press="true"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="flex items-center justify-between gap-2 px-2 py-1.5 -mx-2 w-[calc(100%+16px)] rounded-[var(--tone-radius-md,8px)] border-0 bg-transparent text-xs font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))] hover:text-[var(--tone-ink,var(--dh-ink))] hover:bg-[var(--tone-bg-hover,var(--dh-bg-hover))] transition-colors duration-[var(--tone-dur-micro,110ms)] cursor-[var(--control-cursor,pointer)] focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus,var(--dh-shadow-focus))]"
            >
              <span className="inline-flex items-center gap-1.5">
                <ChevronRight
                  size={14}
                  strokeWidth={1.5}
                  className={`transition-transform duration-[var(--tone-dur-control,160ms)] ${
                    advancedOpen ? "rotate-90" : ""
                  }`}
                  aria-hidden="true"
                />
                <span>高级模型映射与选项</span>
              </span>
              {overrideCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-[var(--tone-radius-xs,4px)] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] border border-[var(--tone-border-subtle,var(--dh-border-subtle))] text-[11px] font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))] tone-tabular tabular-nums">
                  {overrideCount} 项映射
                </span>
              )}
            </button>

            {advancedOpen && (
              <div className="mt-2 rounded-[var(--tone-radius-lg,10px)] border border-[var(--tone-border-subtle,var(--dh-border-subtle))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))]/70 p-3.5 space-y-3.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="grid gap-1.5">
                    <label
                      htmlFor="provider-opus-model"
                      className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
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
                      className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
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
                      className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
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
                      className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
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

                <div className="space-y-3 pt-3 border-t border-[var(--tone-border-subtle,var(--dh-border-subtle))]">
                  <div className="flex items-center justify-between gap-4">
                    <label
                      htmlFor="provider-disable-telemetry"
                      className="block text-xs font-medium text-[var(--tone-ink,var(--dh-ink))] min-w-0"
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
                      className="block text-xs font-medium text-[var(--tone-ink,var(--dh-ink))] min-w-0"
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

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <div className="grid gap-1.5">
                      <label
                        htmlFor="provider-env-timeout"
                        className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
                      >
                        API 超时 (ms)
                      </label>
                      <input
                        id="provider-env-timeout"
                        type="text"
                        inputMode="numeric"
                        value={draft.extra_env?.API_TIMEOUT_MS ?? ""}
                        onChange={(event) => updateExtraEnv("API_TIMEOUT_MS", event.target.value)}
                        placeholder="如 600000"
                        disabled={saving}
                        className={`${INPUT_MD} font-mono text-xs`}
                      />
                    </div>

                    <div className="grid gap-1.5">
                      <label
                        htmlFor="provider-env-max-output"
                        className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
                      >
                        最大输出 Token
                      </label>
                      <input
                        id="provider-env-max-output"
                        type="text"
                        inputMode="numeric"
                        value={draft.extra_env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? ""}
                        onChange={(event) =>
                          updateExtraEnv("CLAUDE_CODE_MAX_OUTPUT_TOKENS", event.target.value)
                        }
                        placeholder="如 16384"
                        disabled={saving}
                        className={`${INPUT_MD} font-mono text-xs`}
                      />
                    </div>

                    <div className="grid gap-1.5">
                      <label
                        htmlFor="provider-env-thinking"
                        className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
                      >
                        思考预算 Token
                      </label>
                      <input
                        id="provider-env-thinking"
                        type="text"
                        inputMode="numeric"
                        value={draft.extra_env?.MAX_THINKING_TOKENS ?? ""}
                        onChange={(event) =>
                          updateExtraEnv("MAX_THINKING_TOKENS", event.target.value)
                        }
                        placeholder="如 10000"
                        disabled={saving}
                        className={`${INPUT_MD} font-mono text-xs`}
                      />
                    </div>

                    <div className="grid gap-1.5">
                      <label
                        htmlFor="provider-env-effort"
                        className="text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]"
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

        {error && (
          <div role="alert" className={ERROR_BANNER}>
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}
