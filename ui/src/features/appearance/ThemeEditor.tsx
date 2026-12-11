import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleX,
  Moon,
  RotateCcw,
  Sun,
  TriangleAlert,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import {
  type AppearanceConfig,
  colorGroups,
  colorTokens,
  getPresetDisplayName,
  presets,
  type ThemeColorKey,
  type ThemeConfig,
  type ThemeVariant,
  themeVariables,
  validateFontName,
} from "../../appearance-state";
import { ToneButton, ToneColorPicker, ToneSlider } from "../../components/tone";
import { InlineSelect } from "../../inline-select";
import { AnimatedDisclosure } from "../../motion";

const ACCENT_DERIVED_KEYS: readonly ThemeColorKey[] = ["focus", "link", "selection", "accentInk"];
const SURFACE_INK_DERIVED_KEYS: readonly ThemeColorKey[] = [
  "chrome",
  "chromeDark",
  "sidebar",
  "sidebarInk",
  "toolbar",
  "toolbarInk",
  "strong",
  "muted",
  "inactive",
  "line",
  "input",
  "hover",
  "selected",
  "selection",
  "button",
  "buttonInk",
];

/**
 * Updates a base theme color (`accent`, `surface`, or `ink`) and clears untouched
 * preset-hardcoded derived colors so `themeVariables()` recalculates readable contrast.
 */
export function patchBaseColor(
  value: ThemeConfig,
  variant: ThemeVariant,
  key: "accent" | "surface" | "ink",
  color: string,
  originPresetId?: string,
  protectedKeys?: ReadonlySet<ThemeColorKey>,
): ThemeConfig {
  const presetId = value.preset !== "custom" ? value.preset : originPresetId;
  const presetColors = presetId ? presets[variant]?.[presetId]?.colors : undefined;
  if (!presetColors || !value.colors) {
    return { ...value, preset: "custom", [key]: color };
  }
  const nextColors = { ...value.colors };
  const derivedKeys = key === "accent" ? ACCENT_DERIVED_KEYS : SURFACE_INK_DERIVED_KEYS;
  for (const derived of derivedKeys) {
    if (protectedKeys?.has(derived)) continue;
    const currentVal = nextColors[derived];
    const presetVal = presetColors[derived];
    if (currentVal && presetVal && currentVal.toLowerCase() === presetVal.toLowerCase()) {
      delete nextColors[derived];
    }
  }
  return { ...value, preset: "custom", [key]: color, colors: nextColors };
}

interface FontFieldProps {
  label: string;
  ariaLabel: string;
  value: string;
  placeholder: string;
  onChange: (font: string) => void;
  children: ReactNode;
}

function FontField({ label, ariaLabel, value, placeholder, onChange, children }: FontFieldProps) {
  const [text, setText] = useState(value);
  const [error, setError] = useState("");

  useEffect(() => {
    setText(value);
    setError("");
  }, [value]);

  const handleChange = (next: string) => {
    setText(next);
    const validationError = validateFontName(next);
    if (validationError) {
      setError(validationError);
      return;
    }
    setError("");
    if (next !== value) {
      onChange(next);
    }
  };

  return (
    <div className="flex flex-col gap-1 text-xs font-medium text-strong">
      <span>{label}</span>
      <InlineSelect
        editable
        aria-label={ariaLabel}
        aria-invalid={Boolean(error) || undefined}
        value={text}
        placeholder={placeholder}
        onValueChange={handleChange}
      >
        {children}
      </InlineSelect>
      {error && (
        <small role="alert" className="theme-font-error text-xs font-normal text-danger">
          {error}
        </small>
      )}
    </div>
  );
}

interface ColorFieldProps {
  label: string;
  value: string;
  onChange: (color: string) => void;
  onReset?: () => void;
}

function ColorField({ label, value, onChange, onReset }: ColorFieldProps) {
  return (
    <div className="theme-color-field flex flex-wrap items-center justify-between gap-1.5 py-1">
      <span className="min-w-12 flex-1 text-xs text-[var(--tone-ink-muted)]">
        {label.replace(/^(浅色|深色)主题(终端)?/, "")}
      </span>
      <div className="theme-color-value flex items-center gap-1">
        <ToneColorPicker
          aria-label={label}
          value={value}
          format="hex"
          showAlpha={false}
          className="h-7 w-auto min-w-[118px] px-2 text-xs"
          onChange={(color) => {
            if (/^#[0-9a-fA-F]{6}$/.test(color)) {
              onChange(color.toLowerCase());
            }
          }}
        />
        {onReset && (
          <ToneButton
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`${label}恢复自动`}
            title="恢复自动颜色"
            onClick={onReset}
          >
            <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
          </ToneButton>
        )}
      </div>
    </div>
  );
}

function themeConfigSignature(theme: ThemeConfig): string {
  return JSON.stringify([
    theme.preset,
    theme.accent,
    theme.surface,
    theme.ink,
    theme.contrast,
    theme.opaqueWindows,
    theme.fonts?.ui ?? "",
    theme.fonts?.code ?? "",
    theme.fonts?.claude ?? "",
    Object.entries(theme.colors || {}).sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

interface ThemePresetStripProps {
  variant: ThemeVariant;
  value: ThemeConfig;
  active: boolean;
  selected: boolean;
  onSelect: () => void;
}

function ThemePresetStrip({ variant, value, active, selected, onSelect }: ThemePresetStripProps) {
  const label = variant === "light" ? "浅色主题" : "深色主题";
  const Icon = variant === "light" ? Sun : Moon;
  const vars = themeVariables(value, variant);
  const presetLabel = getPresetDisplayName(value.preset, variant);
  return (
    <div
      className={`theme-preset-row flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2 py-[5px] transition-[background-color,box-shadow] duration-[var(--tone-dur-micro)] ${
        selected
          ? "selected bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-xs)]"
          : "bg-transparent hover:bg-[var(--tone-bg-hover)]/60"
      }`}
    >
      <button
        type="button"
        aria-pressed={selected}
        className={`theme-variant-tab tone-focus inline-flex min-h-control-xs min-w-0 flex-1 cursor-[var(--control-cursor,default)] items-center justify-start gap-1.5 rounded-full border-0 bg-transparent px-2.5 py-1 text-sm transition-colors duration-[var(--tone-dur-instant)] ${
          selected
            ? "font-medium text-[var(--tone-ink)]"
            : "text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
        }`}
        onClick={onSelect}
      >
        <Icon size={13} strokeWidth={1.5} aria-hidden="true" />
        <span className="shrink-0">{label}</span>
        {active && (
          <small className="theme-active-badge shrink-0 rounded-full bg-[var(--tone-accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--tone-accent-ink)]">
            生效
          </small>
        )}
        <span className="ml-1 truncate text-xs font-normal text-[var(--tone-ink-muted)]">
          {presetLabel}
        </span>
      </button>
      <section
        className="theme-status-preview inline-flex shrink-0 flex-wrap items-center gap-3 rounded-[var(--tone-radius-sm)] px-2.5 py-[5px] ring-1 ring-black/6 dark:ring-white/10"
        aria-label={`${label}状态配色预览`}
        style={{ background: value.surface }}
      >
        <span
          className="inline-flex items-center gap-1 text-xs"
          style={{ color: vars["--success"] }}
        >
          <CircleCheck size={11} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
          成功
        </span>
        <span
          className="inline-flex items-center gap-1 text-xs"
          style={{ color: vars["--warning"] }}
        >
          <TriangleAlert size={11} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
          警告
        </span>
        <span
          className="inline-flex items-center gap-1 text-xs"
          style={{ color: vars["--danger"] }}
        >
          <CircleX size={11} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
          错误
        </span>
      </section>
    </div>
  );
}

export interface ThemeCardProps {
  appearance: AppearanceConfig;
  activeVariant: ThemeVariant;
  selectedVariant: ThemeVariant;
  onSelectVariant: (variant: ThemeVariant) => void;
  onPatchVariant: (variant: ThemeVariant, next: ThemeConfig) => void;
  onPresetApplied?: () => void;
  presetSwitchToken?: number;
  codeFonts: string[];
  /** Suppresses outer card border when already seated inside a bordered SettingsCollapsible. */
  embedded?: boolean;
}

/** Interactive theme palette editor and terminal preview card with lightweight edit revert. */
export function ThemeCard({
  appearance,
  activeVariant,
  selectedVariant,
  onSelectVariant,
  onPatchVariant,
  presetSwitchToken = 0,
  codeFonts,
  embedded = false,
}: ThemeCardProps) {
  const [advanced, setAdvanced] = useState(false);
  const [baseline, setBaseline] = useState<Record<ThemeVariant, ThemeConfig>>(() => ({
    light: structuredClone(appearance.lightTheme),
    dark: structuredClone(appearance.darkTheme),
  }));
  const lastPresetTokenRef = useRef(presetSwitchToken);
  const variant = selectedVariant;
  const value = variant === "dark" ? appearance.darkTheme : appearance.lightTheme;
  const label = variant === "light" ? "浅色主题" : "深色主题";
  const originPresetRef = useRef<Partial<Record<ThemeVariant, string>>>({
    light: appearance.lightTheme.preset !== "custom" ? appearance.lightTheme.preset : undefined,
    dark: appearance.darkTheme.preset !== "custom" ? appearance.darkTheme.preset : undefined,
  });
  const manualKeysRef = useRef<Record<ThemeVariant, Set<ThemeColorKey>>>({
    light: new Set(),
    dark: new Set(),
  });

  useEffect(() => {
    if (presetSwitchToken === lastPresetTokenRef.current) return;
    lastPresetTokenRef.current = presetSwitchToken;
    setBaseline({
      light: structuredClone(appearance.lightTheme),
      dark: structuredClone(appearance.darkTheme),
    });
  }, [presetSwitchToken, appearance.lightTheme, appearance.darkTheme]);

  useEffect(() => {
    if (appearance.lightTheme.preset !== "custom") {
      originPresetRef.current.light = appearance.lightTheme.preset;
      manualKeysRef.current.light.clear();
    }
  }, [appearance.lightTheme.preset]);

  useEffect(() => {
    if (appearance.darkTheme.preset !== "custom") {
      originPresetRef.current.dark = appearance.darkTheme.preset;
      manualKeysRef.current.dark.clear();
    }
  }, [appearance.darkTheme.preset]);

  const onChange = (next: ThemeConfig) => onPatchVariant(variant, next);
  const patch = (delta: Partial<ThemeConfig>) => onChange({ ...value, preset: "custom", ...delta });
  const vars = themeVariables(value, variant);
  const hasModifications = themeConfigSignature(value) !== themeConfigSignature(baseline[variant]);

  const revertModifications = () => {
    const restored = structuredClone(baseline[variant]);
    originPresetRef.current[variant] = restored.preset !== "custom" ? restored.preset : undefined;
    manualKeysRef.current[variant].clear();
    onPatchVariant(variant, restored);
  };

  const setColor = (key: ThemeColorKey, color?: string) => {
    const next = { ...value.colors };
    if (color === undefined) {
      delete next[key];
      manualKeysRef.current[variant].delete(key);
    } else {
      next[key] = color;
      manualKeysRef.current[variant].add(key);
    }
    patch({ colors: next });
  };

  return (
    <section
      className={`appearance-theme-card overflow-hidden ${
        embedded
          ? "rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)]/45"
          : "tone-card rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
      }${activeVariant === variant ? " current" : ""}`}
      aria-label="配色方案编辑器"
    >
      <fieldset
        className="theme-card-top m-0 grid gap-1.5 border-0 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2.5"
        aria-label="编辑配色模式"
      >
        {(["light", "dark"] as const).map((key) => (
          <ThemePresetStrip
            key={key}
            variant={key}
            value={key === "dark" ? appearance.darkTheme : appearance.lightTheme}
            active={activeVariant === key}
            selected={selectedVariant === key}
            onSelect={() => onSelectVariant(key)}
          />
        ))}
      </fieldset>

      <div className="theme-overview-row grid grid-cols-1 items-center gap-3 p-3 md:grid-cols-[148px_minmax(0,1fr)]">
        <div
          className="theme-miniature flex h-[68px] overflow-hidden rounded-sm border border-line"
          aria-hidden="true"
          style={{ ...(vars as CSSProperties), background: value.surface, color: value.ink }}
        >
          <div
            className="mini-sidebar flex w-[28%] flex-col gap-1.5 px-1.5 py-2"
            style={{ background: vars["--sidebar"] }}
          >
            <i className="block h-[3px] rounded-full bg-current opacity-24" />
            <i className="block h-[3px] w-[65%] rounded-full bg-current opacity-24" />
            <i className="block h-[3px] rounded-full bg-current opacity-24" />
          </div>
          <div className="mini-content flex flex-1 flex-col items-center gap-[5px] px-2 pt-2.5 pb-2">
            <span
              className="h-1 w-[60%] rounded-full bg-current"
              style={{ background: vars["--strong"] }}
            />
            <span className="h-[3px] w-[75%] rounded-full bg-current opacity-20" />
            <div
              className="mt-auto flex h-[18px] w-full items-center gap-[5px] rounded-xs border px-1 py-[3px]"
              style={{ borderColor: vars["--line"], background: vars["--input"] }}
            >
              <i className="h-[3px] w-1/2 bg-current opacity-18" />
              <b className="ml-auto h-2.5 w-2.5 rounded-xs" style={{ background: value.accent }} />
            </div>
          </div>
        </div>
        <div className="theme-preset-summary flex flex-wrap items-center justify-between gap-2">
          <div className="theme-editing-caption text-xs text-strong">
            <strong>正在调整：{label}</strong>
          </div>
          {hasModifications && (
            <ToneButton
              type="button"
              size="xs"
              variant="ghost"
              className="shrink-0"
              onClick={revertModifications}
            >
              <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
              还原修改
            </ToneButton>
          )}
        </div>
      </div>

      <div className="theme-base-colors grid grid-cols-1 gap-3 border-t border-[var(--tone-border-subtle)] px-3 py-2.5 md:grid-cols-3">
        {(
          [
            ["accent", "强调色"],
            ["surface", "背景"],
            ["ink", "文字"],
          ] as const
        ).map(([key, name]) => (
          <ColorField
            key={key}
            label={label + name}
            value={value[key]}
            onChange={(color) => {
              onChange(
                patchBaseColor(
                  value,
                  variant,
                  key,
                  color,
                  originPresetRef.current[variant],
                  manualKeysRef.current[variant],
                ),
              );
            }}
          />
        ))}
      </div>

      <button
        type="button"
        data-no-press="true"
        className="theme-customize tone-focus flex min-h-control-md w-full cursor-[var(--control-cursor,default)] items-center justify-between rounded-none border-0 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-[7px] text-xs text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
        onClick={() => setAdvanced(!advanced)}
        aria-expanded={advanced}
      >
        <span>自定义高级颜色与字体（{label}）</span>
        <ChevronDown
          size={13}
          strokeWidth={1.5}
          aria-hidden="true"
          className={`transition-transform duration-[var(--tone-dur-control)] ${advanced ? "rotated rotate-180" : ""}`}
        />
      </button>
      <AnimatedDisclosure open={advanced}>
        <div className="theme-options border-t border-[var(--tone-border-subtle)] p-3">
          {colorGroups.map((group) => (
            <details
              className="group theme-color-group border-t border-[var(--tone-border-subtle)] first:border-t-0"
              key={group.label}
            >
              <summary className="tone-focus flex cursor-[var(--control-cursor,default)] list-none items-center justify-between gap-2 py-[7px] text-sm font-medium hover:text-[var(--tone-accent-ink)] [&::-webkit-details-marker]:hidden">
                <span>{group.label}</span>
                <ChevronRight
                  size={13}
                  strokeWidth={1.5}
                  aria-hidden="true"
                  className="shrink-0 text-[var(--tone-ink-muted)] transition-transform duration-[var(--tone-dur-control)] group-open:rotate-90"
                />
              </summary>
              {group.entries.map(([key, name]) => {
                const colorKey = key as ThemeColorKey;
                const tokenName = colorTokens[colorKey];
                return (
                  <ColorField
                    key={key}
                    label={label + name}
                    value={(tokenName && vars[tokenName]) || value.ink}
                    onChange={(color) => setColor(colorKey, color)}
                    onReset={value.colors?.[colorKey] ? () => setColor(colorKey) : undefined}
                  />
                );
              })}
            </details>
          ))}
          {Object.keys(value.colors || {}).length > 0 && (
            <ToneButton
              type="button"
              size="xs"
              variant="ghost"
              className="theme-reset-colors mt-2 mb-3"
              onClick={() => {
                manualKeysRef.current[variant].clear();
                patch({ colors: {} });
              }}
            >
              <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
              恢复全部自动颜色
            </ToneButton>
          )}
          <div className="theme-advanced-grid mb-2.5 grid grid-cols-1 gap-2.5 md:grid-cols-3">
            <div className="flex flex-col gap-1 text-xs font-medium text-[var(--tone-ink)]">
              <span className="flex items-center justify-between">
                <span>对比度</span>
                <output className="tone-tabular font-sans font-normal text-[var(--tone-ink-muted)] tabular-nums">
                  {value.contrast}
                </output>
              </span>
              <ToneSlider
                aria-label={`${label}对比度`}
                min={0}
                max={100}
                step={1}
                tone="accent"
                showValue={false}
                value={value.contrast}
                onValueChange={(next) => patch({ contrast: next })}
              />
            </div>
            <FontField
              key={`${variant}-ui`}
              label="界面字体"
              ariaLabel={`${label}界面字体`}
              value={value.fonts.ui}
              placeholder="Geist + Tone CJK Sans"
              onChange={(next) => patch({ fonts: { ...value.fonts, ui: next } })}
            >
              <option value="Geist" />
              <option value="PingFang SC" />
              <option value="system-ui" />
              <option value="Helvetica Neue" />
            </FontField>
            <FontField
              key={`${variant}-code`}
              label="代码字体"
              ariaLabel={`${label}代码字体`}
              value={value.fonts.code}
              placeholder="Geist Mono"
              onChange={(next) => patch({ fonts: { ...value.fonts, code: next } })}
            >
              {codeFonts.map((name) => (
                <option key={name} value={name} />
              ))}
            </FontField>
          </div>
        </div>
      </AnimatedDisclosure>
    </section>
  );
}
