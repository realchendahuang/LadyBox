import { ChevronDown, ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";
import { ToneBadge, ToneButton, ToneSegmentedControl } from "../../components/tone";
import {
  PROVIDER_CATEGORY_TABS,
  type ProviderCategoryKey,
  parseProviderBaseUrl,
} from "./providerHelpers";
import { ProviderIconBadge } from "./providerIcons";
import type { ClaudeProviderPreset } from "./types";

const COLLAPSED_PRESET_LIMIT = 6;

export interface ProviderPresetBarProps {
  presets: readonly ClaudeProviderPreset[];
  disabled?: boolean;
  onSelectPreset: (preset: ClaudeProviderPreset) => void;
}

/** Lightweight, borderless quick preset chips with on-demand expansion for long catalogs. */
export function ProviderPresetBar({
  presets,
  disabled = false,
  onSelectPreset,
}: ProviderPresetBarProps) {
  const [category, setCategory] = useState<ProviderCategoryKey>("all");
  const [expanded, setExpanded] = useState(false);

  const visiblePresets = useMemo(() => {
    if (category === "all") return presets;
    return presets.filter((preset) => preset.category === category);
  }, [presets, category]);

  if (presets.length === 0) return null;

  const canCollapse = category === "all" && visiblePresets.length > COLLAPSED_PRESET_LIMIT;
  const displayedPresets =
    canCollapse && !expanded ? visiblePresets.slice(0, COLLAPSED_PRESET_LIMIT) : visiblePresets;
  const hiddenCount = visiblePresets.length - displayedPresets.length;

  return (
    <section className="settings-group" aria-label="从预设快速创建">
      <div className="mb-2.5 flex min-h-[28px] flex-wrap items-center justify-between gap-2.5 px-1">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="m-0 text-[13px] leading-[1.35] font-medium text-[var(--tone-ink-muted)]">
            从预设快速创建
          </h3>
          <ToneBadge tone="neutral">{visiblePresets.length}</ToneBadge>
        </div>
        <ToneSegmentedControl
          ariaLabel="预设分类筛选"
          value={category}
          options={PROVIDER_CATEGORY_TABS.map((opt) => ({
            ...opt,
            disabled,
          }))}
          onChange={(next) => {
            setCategory(next);
            if (next !== "all") setExpanded(false);
          }}
        />
      </div>

      <div className="grid grid-cols-1 gap-1.5 @[680px]:grid-cols-2">
        {displayedPresets.map((preset) => {
          const isCustom = preset.id === "custom" || preset.category === "custom";
          const parsedUrl = parseProviderBaseUrl(preset.default_base_url);
          const subtitle = parsedUrl.hostLabel || "";
          return (
            <button
              key={preset.id}
              type="button"
              disabled={disabled}
              onClick={() => onSelectPreset(preset)}
              className="group tone-pressable flex min-h-[46px] cursor-[var(--control-cursor,pointer)] items-center gap-2.5 rounded-[var(--tone-radius-lg)] border border-transparent bg-[var(--tone-bg-subtle)]/70 px-3 py-2 text-left transition-colors duration-[var(--tone-dur-instant)] focus-visible:shadow-[var(--tone-shadow-focus)] focus-visible:outline-none hover:enabled:bg-[var(--tone-bg-hover)] disabled:cursor-default disabled:opacity-45"
            >
              <ProviderIconBadge
                iconKey={preset.icon_key}
                presetId={preset.id}
                name={preset.name}
                baseUrl={preset.default_base_url}
                boxSize="md"
                size={16}
                minimal
                isAddCustom={isCustom}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[13px] leading-[1.3] font-medium text-[var(--tone-ink)]">
                    {preset.name}
                  </span>
                  {parsedUrl.isLoopback && (
                    <ToneBadge tone="info" className="shrink-0">
                      免代理
                    </ToneBadge>
                  )}
                </span>
                {subtitle && (
                  <span className="truncate font-mono text-xs leading-[1.4] text-[var(--tone-ink-muted)]">
                    {subtitle}
                  </span>
                )}
              </span>
              <ChevronRight
                size={14}
                strokeWidth={1.5}
                className="shrink-0 text-[var(--tone-ink-faint)] opacity-0 transition-[opacity,transform] duration-[var(--tone-dur-micro)] group-hover:translate-x-0.5 group-hover:opacity-100 motion-reduce:transform-none"
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>

      {canCollapse && (
        <div className="mt-2 flex justify-center">
          <ToneButton
            variant="ghost"
            size="xs"
            disabled={disabled}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <ChevronDown
              size={13}
              strokeWidth={1.5}
              className={`transition-transform duration-[var(--tone-dur-control)] ${
                expanded ? "rotate-180" : ""
              }`}
              aria-hidden="true"
            />
            <span>{expanded ? "收起部分预设" : `展开其余 ${hiddenCount} 个预设`}</span>
          </ToneButton>
        </div>
      )}
    </section>
  );
}
