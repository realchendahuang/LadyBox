import { ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";
import { SettingsSegmented } from "../settings/SettingsPrimitives";
import {
  PROVIDER_CATEGORY_TABS,
  type ProviderCategoryKey,
  parseProviderBaseUrl,
} from "./providerHelpers";
import { ProviderIconBadge } from "./providerIcons";
import type { ClaudeProviderPreset } from "./types";

export interface ProviderPresetBarProps {
  presets: readonly ClaudeProviderPreset[];
  disabled?: boolean;
  onSelectPreset: (preset: ClaudeProviderPreset) => void;
}

/** Quick preset template grid modeled after dsh-provider-studio's clean 2-column picker. */
export function ProviderPresetBar({
  presets,
  disabled = false,
  onSelectPreset,
}: ProviderPresetBarProps) {
  const [category, setCategory] = useState<ProviderCategoryKey>("all");

  const visiblePresets = useMemo(() => {
    if (category === "all") return presets;
    return presets.filter((preset) => preset.category === category);
  }, [presets, category]);

  if (presets.length === 0) return null;

  return (
    <section className="settings-group" aria-label="从预设快速创建">
      <div className="mb-3 flex min-h-[28px] flex-wrap items-center justify-between gap-2.5 px-1">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
            从预设快速创建
          </h3>
          <span className="tone-tabular dh-tabular rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] px-2 py-px font-sans text-[11px] text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
            {visiblePresets.length}
          </span>
        </div>
        <SettingsSegmented
          ariaLabel="预设分类筛选"
          surface="glass"
          value={category}
          options={PROVIDER_CATEGORY_TABS}
          onChange={setCategory}
          disabled={disabled}
        />
      </div>

      <div className="grid grid-cols-1 gap-2 @[680px]:grid-cols-2">
        {visiblePresets.map((preset) => {
          const isCustom = preset.id === "custom" || preset.category === "custom";
          const parsedUrl = parseProviderBaseUrl(preset.default_base_url);
          const subtitle = parsedUrl.hostLabel || "";
          return (
            <button
              key={preset.id}
              type="button"
              disabled={disabled}
              onClick={() => onSelectPreset(preset)}
              className="group tone-card dh-card dh-press tone-hover-card dh-hover-card flex min-h-[54px] cursor-[var(--control-cursor,pointer)] items-center gap-3 rounded-[var(--tone-radius-xl,12px)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-2.5 text-left focus-visible:shadow-[var(--tone-shadow-focus,var(--dh-shadow-focus))] focus-visible:outline-none disabled:cursor-default disabled:opacity-45"
            >
              <ProviderIconBadge
                iconKey={preset.icon_key}
                presetId={preset.id}
                name={preset.name}
                baseUrl={preset.default_base_url}
                boxSize="lg"
                size={20}
                minimal
                isAddCustom={isCustom}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[13px] leading-[1.3] font-medium text-[var(--tone-ink,var(--dh-ink))]">
                    {preset.name}
                  </span>
                  {parsedUrl.isLoopback && (
                    <span className="shrink-0 rounded-full bg-[var(--tone-info-soft,var(--dh-info-soft))] px-1.5 py-px text-[10px] font-medium text-[var(--tone-info-ink,var(--dh-info-ink))]">
                      免代理
                    </span>
                  )}
                </span>
                {subtitle && (
                  <span className="truncate font-mono text-xs leading-[1.4] text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                    {subtitle}
                  </span>
                )}
              </span>
              <ChevronRight
                size={14}
                strokeWidth={1.5}
                className="shrink-0 text-[var(--tone-ink-faint,var(--dh-ink-faint))] opacity-55 transition-[opacity,transform] duration-[var(--tone-dur-micro,110ms)] group-hover:translate-x-0.5 group-hover:opacity-100 motion-reduce:transform-none"
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>
    </section>
  );
}
