import { Check, LoaderCircle, Pencil, Trash2, Unplug } from "lucide-react";
import { BTN_ICON, BTN_QUIET } from "../../panel-helpers";
import {
  countModelOverrides,
  formatLatencyMs,
  formatNetworkModeLabel,
  parseProviderBaseUrl,
} from "./providerHelpers";
import { ProviderIconBadge } from "./providerIcons";
import type { ClaudeProviderRecord, ClaudeProviderTestResult } from "./types";

export interface ProviderCardProps {
  provider: ClaudeProviderRecord;
  active: boolean;
  activating?: boolean;
  testing?: boolean;
  busy?: boolean;
  latestTest?: ClaudeProviderTestResult;
  onActivate: (provider: ClaudeProviderRecord) => void;
  onTest: (provider: ClaudeProviderRecord) => void;
  onEdit: (provider: ClaudeProviderRecord) => void;
  onDelete: (provider: ClaudeProviderRecord) => void;
}

/** Studio card displaying a configured Claude Code provider, route badge, models, key state, and actions. */
export function ProviderCard({
  provider,
  active,
  activating = false,
  testing = false,
  busy = false,
  latestTest,
  onActivate,
  onTest,
  onEdit,
  onDelete,
}: ProviderCardProps) {
  const parsedUrl = parseProviderBaseUrl(provider.base_url);
  const networkBadge = formatNetworkModeLabel(
    provider.network_mode,
    provider.base_url,
    provider.target_kind,
  );
  const overrideCount = countModelOverrides(provider);

  const testResult: ClaudeProviderTestResult | undefined =
    latestTest ??
    (provider.last_tested_at
      ? {
          ok: Boolean(provider.last_test_ok),
          latency_ms: provider.last_test_latency_ms ?? 0,
          models: [],
          message: provider.last_test_message ?? "",
        }
      : undefined);

  const latencyText = testResult?.ok ? formatLatencyMs(testResult.latency_ms) : "";

  return (
    <article
      data-provider-id={provider.id}
      data-active={active ? "true" : undefined}
      className={`tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] tone-hover-card dh-hover-card rounded-[var(--tone-radius-xl,12px)] p-4 flex flex-col gap-3 min-w-0 transition-[border-color] duration-[var(--tone-dur-micro,110ms)] ${
        active ? "!border-[var(--tone-border-strong,var(--dh-border-strong))]" : ""
      }`}
    >
      {/* Row 1: Identity + active pill + network route badge */}
      <div className="flex items-start justify-between gap-2.5 min-w-0">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <ProviderIconBadge
            iconKey={provider.icon_key}
            presetId={provider.preset_id}
            name={provider.name}
            baseUrl={provider.base_url}
            boxSize="md"
            active={active}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <h4
                className="m-0 text-[13.5px] font-medium text-[var(--tone-ink,var(--dh-ink))] truncate leading-[1.35]"
                title={provider.name}
              >
                {provider.name}
              </h4>
              {active && (
                <span className="shrink-0 inline-flex items-center gap-1.5 h-[20px] px-2 rounded-full bg-[var(--tone-success-soft,var(--dh-success-soft))] text-[var(--tone-success-ink,var(--dh-success-ink))] text-[11px] font-medium leading-none">
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-[var(--tone-success,var(--dh-success))]"
                    aria-hidden="true"
                  />
                  使用中
                </span>
              )}
            </div>
            <div
              className="mt-0.5 text-xs font-mono text-[var(--tone-ink-muted,var(--dh-ink-muted))] truncate leading-[1.35]"
              title={provider.base_url}
            >
              {parsedUrl.hostLabel || provider.base_url}
            </div>
          </div>
        </div>

        <span
          className={`shrink-0 inline-flex items-center h-5 px-2 rounded-full text-[11px] font-medium leading-none ${
            networkBadge.isLocal
              ? "bg-[var(--tone-info-soft,var(--dh-info-soft))] text-[var(--tone-info-ink,var(--dh-info-ink))]"
              : "bg-[var(--tone-bg-muted,var(--dh-bg-muted))] text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
          }`}
        >
          {networkBadge.label}
        </span>
      </div>

      {/* Row 2: Model mapping pills + Key status & probe result */}
      <div className="flex flex-col gap-2 min-w-0">
        {(provider.default_model || overrideCount > 0) && (
          <div className="flex items-center flex-wrap gap-1.5 min-w-0">
            {provider.default_model && (
              <span
                className="inline-flex items-center max-w-full px-1.5 py-0.5 rounded-[var(--tone-radius-xs,4px)] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] border border-[var(--tone-border-subtle,var(--dh-border-subtle))] font-mono text-[11px] text-[var(--tone-ink,var(--dh-ink))] truncate"
                title={`默认模型：${provider.default_model}`}
              >
                {provider.default_model}
              </span>
            )}
            {overrideCount > 0 && (
              <span
                className="shrink-0 inline-flex items-center px-1.5 py-0.5 rounded-[var(--tone-radius-xs,4px)] bg-[var(--tone-bg-muted,var(--dh-bg-muted))] text-[11px] font-sans text-[var(--tone-ink-muted,var(--dh-ink-muted))] tone-tabular dh-tabular tabular-nums"
                title="已配置 Opus / Sonnet / Haiku / 轻量快速模型映射"
              >
                +{overrideCount} 档映射
              </span>
            )}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 min-w-0 text-xs">
          <span className="inline-flex items-center gap-1.5 min-w-0 text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                provider.has_api_key
                  ? "bg-[var(--tone-success,var(--dh-success))]"
                  : "bg-[var(--tone-ink-faint,var(--dh-ink-faint))]/60"
              }`}
              aria-hidden="true"
            />
            <span className="truncate font-sans tone-tabular tabular-nums">
              {provider.has_api_key
                ? provider.api_key_preview
                  ? `密钥 ${provider.api_key_preview}`
                  : "密钥已配置"
                : networkBadge.isLocal
                  ? "免密钥"
                  : "未配密钥"}
            </span>
          </span>

          {testResult && (
            <span
              className={`shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-sans font-medium tone-tabular dh-tabular tabular-nums max-w-[54%] truncate ${
                testResult.ok
                  ? "bg-[var(--tone-success-soft,var(--dh-success-soft))] text-[var(--tone-success-ink,var(--dh-success-ink))]"
                  : "bg-[var(--tone-danger-soft,var(--dh-danger-soft))] text-[var(--tone-danger-ink,var(--dh-danger-ink))]"
              }`}
              title={testResult.message || (testResult.ok ? "接口探测连通" : "连接测试失败")}
            >
              {testResult.ok ? (
                <>
                  <Check size={11} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">{latencyText || "已连通"}</span>
                </>
              ) : (
                <>
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-[var(--tone-danger,var(--dh-danger))] shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {testResult.message ? `失败 · ${testResult.message}` : "连接失败"}
                  </span>
                </>
              )}
            </span>
          )}
        </div>
      </div>

      {/* Row 3: Action bar */}
      <div className="mt-auto pt-2.5 border-t border-[var(--tone-border-subtle,var(--dh-border-subtle))] flex items-center justify-between gap-2">
        {!active ? (
          <button
            type="button"
            className={`${BTN_QUIET} text-[var(--tone-ink,var(--dh-ink))]`}
            disabled={busy || activating}
            onClick={() => onActivate(provider)}
            aria-label={`启用 ${provider.name}`}
          >
            {activating && (
              <LoaderCircle size={12} strokeWidth={1.5} className="spin" aria-hidden="true" />
            )}
            <span>{activating ? "切换中…" : "启用"}</span>
          </button>
        ) : (
          <span aria-hidden="true" />
        )}

        <div className="flex items-center gap-1">
          <button
            type="button"
            className={BTN_QUIET}
            disabled={testing || busy}
            onClick={() => onTest(provider)}
            aria-label={`测试连接 ${provider.name}`}
          >
            {testing ? (
              <LoaderCircle size={12} strokeWidth={1.5} className="spin" aria-hidden="true" />
            ) : (
              <Unplug size={12} strokeWidth={1.5} aria-hidden="true" />
            )}
            <span>{testing ? "测试中…" : "测试连接"}</span>
          </button>

          <button
            type="button"
            className={BTN_ICON}
            disabled={busy}
            onClick={() => onEdit(provider)}
            aria-label={`编辑 ${provider.name}`}
            title="编辑供应商"
          >
            <Pencil size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`${BTN_ICON} hover:enabled:text-[var(--tone-danger,var(--dh-danger))] hover:enabled:bg-[var(--tone-danger-soft,var(--dh-danger-soft))]`}
            disabled={busy}
            onClick={() => onDelete(provider)}
            aria-label={`删除 ${provider.name}`}
            title="删除供应商"
          >
            <Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>
    </article>
  );
}
