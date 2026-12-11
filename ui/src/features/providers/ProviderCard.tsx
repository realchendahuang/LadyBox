import { Check, Copy, LoaderCircle, MoreHorizontal, Pencil, Trash2, Unplug } from "lucide-react";
import { useState } from "react";
import { writeClipboard } from "../../api";
import {
  ToneBadge,
  ToneButton,
  ToneDropdownMenu,
  type ToneDropdownMenuItem,
} from "../../components/tone";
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
  onNotify?: (message: string) => void;
}

/** Studio card displaying a configured Claude Code provider, route state, models, key status, and progressive actions. */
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
  onNotify,
}: ProviderCardProps) {
  const [menuOpen, setMenuOpen] = useState(false);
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

  const menuItems: ToneDropdownMenuItem[] = [
    {
      id: "test",
      label: testing ? "测试中…" : "测试连接",
      icon: <Unplug size={13} strokeWidth={1.5} aria-hidden="true" />,
      disabled: testing || busy,
      onSelect: () => onTest(provider),
    },
    {
      id: "edit",
      label: "编辑",
      icon: <Pencil size={13} strokeWidth={1.5} aria-hidden="true" />,
      disabled: busy,
      onSelect: () => onEdit(provider),
    },
    ...(provider.base_url
      ? [
          {
            id: "copy-url",
            label: "复制接口地址",
            icon: <Copy size={13} strokeWidth={1.5} aria-hidden="true" />,
            onSelect: () => {
              void writeClipboard(provider.base_url)
                .then(() => onNotify?.("已复制接口地址"))
                .catch(() => {});
            },
          },
        ]
      : []),
    { type: "separator", id: "sep-danger" },
    {
      id: "delete",
      label: "删除",
      icon: <Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />,
      destructive: true,
      disabled: busy,
      onSelect: () => onDelete(provider),
    },
  ];

  return (
    <article
      data-provider-id={provider.id}
      data-active={active ? "true" : undefined}
      className={`group tone-card tone-hover-card flex min-w-0 flex-col gap-2.5 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4 transition-[border-color] duration-[var(--tone-dur-micro)] ${
        active ? "!border-[var(--tone-border-strong)]" : ""
      }`}
    >
      {/* Row 1: Identity + single primary state/action + overflow menu */}
      <div className="flex min-w-0 items-start justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <ProviderIconBadge
            iconKey={provider.icon_key}
            presetId={provider.preset_id}
            name={provider.name}
            baseUrl={provider.base_url}
            boxSize="md"
            active={active}
            minimal
          />
          <div className="min-w-0 flex-1">
            <h4
              className="m-0 truncate text-[13.5px] leading-[1.35] font-medium text-[var(--tone-ink)]"
              title={provider.name}
            >
              {provider.name}
            </h4>
            <span
              className="mt-0.5 block truncate font-mono text-xs leading-[1.35] text-[var(--tone-ink-muted)]"
              title={provider.base_url}
            >
              {parsedUrl.hostLabel || provider.base_url}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {active ? (
            <ToneBadge tone="success" dot className="shrink-0">
              使用中
            </ToneBadge>
          ) : (
            <ToneButton
              variant="soft"
              size="xs"
              loading={activating}
              disabled={busy || activating}
              onClick={() => onActivate(provider)}
              aria-label={`启用 ${provider.name}`}
            >
              <span>{activating ? "切换中…" : "启用"}</span>
            </ToneButton>
          )}
          <ToneDropdownMenu
            items={menuItems}
            align="end"
            side="bottom"
            mobileSheet={false}
            locale="zh"
            open={menuOpen}
            onOpenChange={setMenuOpen}
            trigger={
              <ToneButton
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                aria-label={`更多操作 ${provider.name}`}
                title="更多操作"
                className={
                  menuOpen
                    ? "bg-[var(--tone-bg-hover)] text-[var(--tone-ink)] opacity-100"
                    : "text-[var(--tone-ink-muted)] opacity-60 transition-opacity duration-[var(--tone-dur-instant)] group-hover:opacity-100 focus-visible:opacity-100"
                }
              >
                <MoreHorizontal size={14} strokeWidth={1.5} aria-hidden="true" />
              </ToneButton>
            }
          />
        </div>
      </div>

      {/* Row 2: Model mapping chips + key/route/probe metadata */}
      <div className="mt-auto flex min-w-0 flex-col gap-2">
        {(provider.default_model || overrideCount > 0) && (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {provider.default_model && (
              <span
                className="inline-flex max-w-full items-center truncate rounded-[var(--tone-radius-xs)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-xs text-[var(--tone-ink)]"
                title={`默认模型：${provider.default_model}`}
              >
                {provider.default_model}
              </span>
            )}
            {overrideCount > 0 && (
              <span
                className="shrink-0 text-xs text-[var(--tone-ink-muted)]"
                title="已配置 Opus / Sonnet / Haiku / 轻量快速模型映射"
              >
                +{overrideCount} 档映射
              </span>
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
            <span className="shrink-0 text-[var(--tone-ink-faint)]" aria-hidden="true">
              ·
            </span>
            <span
              className={`shrink-0 ${
                networkBadge.isLocal
                  ? "text-[var(--tone-info-ink)]"
                  : "text-[var(--tone-ink-muted)]"
              }`}
            >
              {networkBadge.label}
            </span>
          </span>

          {testing ? (
            <span
              role="status"
              className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--tone-ink-muted)]"
            >
              <LoaderCircle
                size={12}
                strokeWidth={1.5}
                className="spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              测试中…
            </span>
          ) : testResult ? (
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
          ) : null}
        </div>
      </div>
    </article>
  );
}
