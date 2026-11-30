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
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-1 mb-3 min-h-[28px]">
        <div className="flex items-center gap-2 min-w-0">
          <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-muted">从预设快速创建</h3>
          <span className="px-2 py-px rounded-full bg-ds-control-bg text-subtle font-mono tabular-nums text-[11px]">
            {visiblePresets.length}
          </span>
        </div>
        <SettingsSegmented
          ariaLabel="预设分类筛选"
          value={category}
          options={PROVIDER_CATEGORY_TABS}
          onChange={setCategory}
          disabled={disabled}
        />
      </div>

      <div className="grid grid-cols-1 @[680px]:grid-cols-2 gap-2">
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
              className="group claude-spring-press flex items-center gap-3 min-h-[56px] px-3.5 py-2.5 rounded-lg border border-ds-card-border bg-[var(--claude-bg-elevated)] text-left cursor-[var(--control-cursor,pointer)] transition-[border-color,background-color,transform,box-shadow] duration-[120ms] hover:enabled:border-[var(--claude-border-strong)] hover:enabled:bg-hover/40 hover:enabled:-translate-y-px hover:enabled:shadow-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2 disabled:opacity-45 disabled:cursor-default"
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
              <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                <span className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[13px] font-medium text-strong truncate leading-[1.3]">
                    {preset.name}
                  </span>
                  {parsedUrl.isLoopback && (
                    <span className="shrink-0 px-1.5 py-px rounded-[4px] bg-ds-control-bg text-[10px] font-medium text-muted">
                      免代理
                    </span>
                  )}
                </span>
                {subtitle && (
                  <span className="text-xs text-muted leading-[1.4] font-mono truncate">
                    {subtitle}
                  </span>
                )}
              </span>
              <ChevronRight
                size={14}
                strokeWidth={1.65}
                className="shrink-0 text-subtle opacity-55 transition-[opacity,transform] duration-[120ms] group-hover:opacity-100 group-hover:translate-x-0.5 motion-reduce:transform-none"
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>
    </section>
  );
}
