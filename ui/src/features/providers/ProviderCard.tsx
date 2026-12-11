import { Check, Pencil, Trash2, Unplug } from "lucide-react";
import { ToneBadge, ToneButton, ToneCopyButton } from "../../components/tone";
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
      className={`tone-card tone-hover-card flex min-w-0 flex-col gap-3 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4 transition-[border-color] duration-[var(--tone-dur-micro)] ${
        active ? "!border-[var(--tone-border-strong)]" : ""
      }`}
    >
      {/* Row 1: Identity + active pill + network route badge */}
      <div className="flex min-w-0 items-start justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <ProviderIconBadge
            iconKey={provider.icon_key}
            presetId={provider.preset_id}
            name={provider.name}
            baseUrl={provider.base_url}
            boxSize="md"
            active={active}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <h4
                className="m-0 truncate text-[13.5px] leading-[1.35] font-medium text-[var(--tone-ink)]"
                title={provider.name}
              >
                {provider.name}
              </h4>
              {active && (
                <ToneBadge tone="success" dot className="shrink-0">
                  使用中
                </ToneBadge>
              )}
            </div>
            <div className="mt-0.5 flex min-w-0 items-center gap-1">
              <span
                className="truncate font-mono text-xs leading-[1.35] text-[var(--tone-ink-muted)]"
                title={provider.base_url}
              >
                {parsedUrl.hostLabel || provider.base_url}
              </span>
              {provider.base_url && (
                <ToneCopyButton
                  value={provider.base_url}
                  variant="ghost"
                  size="icon-sm"
                  className="h-5 w-5 shrink-0 opacity-65 hover:opacity-100"
                />
              )}
            </div>
          </div>
        </div>

        <ToneBadge tone={networkBadge.isLocal ? "info" : "neutral"} className="shrink-0">
          {networkBadge.label}
        </ToneBadge>
      </div>

      {/* Row 2: Model mapping pills + Key status & probe result */}
      <div className="flex min-w-0 flex-col gap-2">
        {(provider.default_model || overrideCount > 0) && (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {provider.default_model && (
              <span
                className="inline-flex max-w-full items-center truncate rounded-[var(--tone-radius-xs)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-xs text-[var(--tone-ink)]"
                title={`默认模型：${provider.default_model}`}
              >
                {provider.default_model}
              </span>
            )}
            {overrideCount > 0 && (
              <ToneBadge
                tone="neutral"
                className="shrink-0"
                title="已配置 Opus / Sonnet / Haiku / 轻量快速模型映射"
              >
                +{overrideCount} 档映射
              </ToneBadge>
            )}
          </div>
        )}

        <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--tone-ink-muted)]">
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                provider.has_api_key ? "bg-[var(--tone-success)]" : "bg-[var(--tone-ink-faint)]/60"
              }`}
              aria-hidden="true"
            />
            <span className="tone-tabular truncate font-sans tabular-nums">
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
            <ToneBadge
              tone={testResult.ok ? "success" : "danger"}
              dot={!testResult.ok}
              className="max-w-[54%] shrink-0 overflow-hidden"
              title={testResult.message || (testResult.ok ? "接口探测连通" : "连接测试失败")}
            >
              {testResult.ok ? (
                <>
                  <Check size={11} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">{latencyText || "已连通"}</span>
                </>
              ) : (
                <span className="truncate">
                  {testResult.message ? `失败 · ${testResult.message}` : "连接失败"}
                </span>
              )}
            </ToneBadge>
          )}
        </div>
      </div>

      {/* Row 3: Action bar */}
      <div className="mt-auto flex items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5">
        {!active ? (
          <ToneButton
            variant="secondary"
            size="xs"
            loading={activating}
            disabled={busy || activating}
            onClick={() => onActivate(provider)}
            aria-label={`启用 ${provider.name}`}
          >
            <span>{activating ? "切换中…" : "启用"}</span>
          </ToneButton>
        ) : (
          <span aria-hidden="true" />
        )}

        <div className="flex items-center gap-1">
          <ToneButton
            variant="ghost"
            size="xs"
            loading={testing}
            disabled={testing || busy}
            onClick={() => onTest(provider)}
            aria-label={`测试连接 ${provider.name}`}
          >
            {!testing && <Unplug size={12} strokeWidth={1.5} aria-hidden="true" />}
            <span>{testing ? "测试中…" : "测试连接"}</span>
          </ToneButton>

          <ToneButton
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            onClick={() => onEdit(provider)}
            aria-label={`编辑 ${provider.name}`}
            title="编辑供应商"
          >
            <Pencil size={13} strokeWidth={1.5} aria-hidden="true" />
          </ToneButton>

          <ToneButton
            variant="ghost"
            size="icon-sm"
            className="hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-[var(--tone-danger)]"
            disabled={busy}
            onClick={() => onDelete(provider)}
            aria-label={`删除 ${provider.name}`}
            title="删除供应商"
          >
            <Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />
          </ToneButton>
        </div>
      </div>
    </article>
  );
}
