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
  type TerminalColorKey,
  type ThemeColorKey,
  type ThemeConfig,
  type ThemeVariant,
  terminalColorGroups,
  terminalTheme,
  themeVariables,
  validateFontName,
} from "../../appearance-state";
import { InlineSelect } from "../../inline-select";
import { AnimatedDisclosure } from "../../motion";
import { BTN_BASE, BTN_ICON, INPUT_BASE } from "../../panel-helpers";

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
        <small role="alert" className="theme-font-error text-danger text-xs font-normal">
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
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const invalid = !/^#[0-9a-fA-F]{6}$/.test(text);
  const commit = () => {
    if (!invalid && text !== value) onChange(text.toLowerCase());
  };
  return (
    <div className="theme-color-field flex justify-between items-center gap-1.5 py-1 flex-wrap">
      <span className="text-xs text-muted flex-1 min-w-12">
        {label.replace(/^(浅色|深色)主题(终端)?/, "")}
      </span>
      <div className="theme-color-value flex items-center gap-1">
        <input
          type="color"
          aria-label={`${label}取色`}
          className="color-swatch-input w-[22px] h-[22px] min-w-[22px] p-px border border-line rounded-xs cursor-[var(--control-cursor,default)] bg-transparent"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <input
          type="text"
          aria-label={label}
          aria-invalid={invalid}
          className={`${INPUT_BASE} w-[84px] h-control-sm min-h-control-sm px-1.5 py-0.5 font-mono text-xs`}
          value={text}
          maxLength={7}
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
            if (e.key === "Escape") {
              e.stopPropagation();
              setText(value);
            }
          }}
        />
        {onReset && (
          <button
            type="button"
            className={`${BTN_ICON} w-[22px] h-[22px] min-h-[22px] p-[3px]`}
            aria-label={`${label}恢复自动`}
            title="恢复自动颜色"
            onClick={onReset}
          >
            <RotateCcw size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      {invalid && (
        <small className="theme-color-error basis-full text-danger text-xs">
          请输入 # 加六位十六进制颜色
        </small>
      )}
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
    Object.entries(theme.colors || {}).sort(([a], [b]) => a.localeCompare(b)),
    Object.entries(theme.terminal || {}).sort(([a], [b]) => a.localeCompare(b)),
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
      className={`theme-preset-row flex items-center justify-between flex-wrap gap-2 px-2 py-[5px] rounded-md border ${
        selected ? "selected bg-paper border-ds-card-border shadow-xs" : "border-transparent"
      }`}
    >
      <button
        type="button"
        aria-pressed={selected}
        className={`theme-variant-tab inline-flex items-center gap-1.5 min-w-0 flex-1 justify-start px-2.5 py-1 min-h-control-xs border-0 rounded-full bg-transparent text-sm cursor-[var(--control-cursor,default)] ${
          selected ? "text-strong font-medium" : "text-muted hover:text-strong"
        }`}
        onClick={onSelect}
      >
        <Icon size={13} aria-hidden="true" />
        <span className="shrink-0">{label}</span>
        {active && (
          <small className="theme-active-badge text-xs px-2 py-0.5 rounded-full bg-ds-brand-soft text-link font-medium shrink-0">
            生效
          </small>
        )}
        <span className="text-xs text-muted font-normal truncate ml-1">{presetLabel}</span>
      </button>
      <section
        className="theme-status-preview inline-flex flex-wrap items-center gap-3 px-2.5 py-[5px] border border-line rounded-sm shrink-0"
        aria-label={`${label}状态配色预览`}
        style={{ background: value.surface }}
      >
        <span
          className="inline-flex items-center gap-1 text-xs"
          style={{ color: vars["--success"] }}
        >
          <CircleCheck size={11} className="shrink-0" aria-hidden="true" />
          成功
        </span>
        <span
          className="inline-flex items-center gap-1 text-xs"
          style={{ color: vars["--warning"] }}
        >
          <TriangleAlert size={11} className="shrink-0" aria-hidden="true" />
          警告
        </span>
        <span
          className="inline-flex items-center gap-1 text-xs"
          style={{ color: vars["--danger"] }}
        >
          <CircleX size={11} className="shrink-0" aria-hidden="true" />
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
  const terminal = terminalTheme(value, variant);
  const hasModifications = themeConfigSignature(value) !== themeConfigSignature(baseline[variant]);

  const revertModifications = () => {
    const restored = structuredClone(baseline[variant]);
    originPresetRef.current[variant] = restored.preset !== "custom" ? restored.preset : undefined;
    manualKeysRef.current[variant].clear();
    onPatchVariant(variant, restored);
  };

  const setColor = (field: "colors" | "terminal", key: string, color?: string) => {
    if (field === "colors") {
      const colorKey = key as ThemeColorKey;
      const next = { ...value.colors };
      if (color === undefined) {
        delete next[colorKey];
        manualKeysRef.current[variant].delete(colorKey);
      } else {
        next[colorKey] = color;
        manualKeysRef.current[variant].add(colorKey);
      }
      patch({ colors: next });
    } else {
      const next = { ...value.terminal };
      if (color === undefined) delete next[key as TerminalColorKey];
      else next[key as TerminalColorKey] = color;
      patch({ terminal: next });
    }
  };

  return (
    <section
      className={`appearance-theme-card border border-ds-card-border rounded-lg overflow-hidden bg-paper shadow-xs${
        activeVariant === variant ? " current" : ""
      }`}
      aria-label="配色方案编辑器"
    >
      <fieldset
        className="theme-card-top m-0 border-0 grid gap-1.5 px-3 py-2.5 border-b border-ds-hairline bg-ds-card"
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

      <div className="theme-overview-row grid grid-cols-1 md:grid-cols-[148px_minmax(0,1fr)] gap-3 p-3 items-center">
        <div
          className="theme-miniature h-[68px] rounded-sm border border-line flex overflow-hidden"
          aria-hidden="true"
          style={{ ...(vars as CSSProperties), background: value.surface, color: value.ink }}
        >
          <div
            className="mini-sidebar w-[28%] px-1.5 py-2 flex flex-col gap-1.5"
            style={{ background: vars["--sidebar"] }}
          >
            <i className="block h-[3px] bg-current opacity-24 rounded-full" />
            <i className="block w-[65%] h-[3px] bg-current opacity-24 rounded-full" />
            <i className="block h-[3px] bg-current opacity-24 rounded-full" />
          </div>
          <div className="mini-content flex-1 px-2 pt-2.5 pb-2 flex flex-col items-center gap-[5px]">
            <span
              className="w-[60%] h-1 bg-current rounded-full"
              style={{ background: vars["--strong"] }}
            />
            <span className="w-[75%] h-[3px] bg-current opacity-20 rounded-full" />
            <div
              className="mt-auto w-full h-[18px] border rounded-xs flex items-center px-1 py-[3px] gap-[5px]"
              style={{ borderColor: vars["--line"], background: vars["--input"] }}
            >
              <i className="h-[3px] w-1/2 bg-current opacity-18" />
              <b className="ml-auto w-2.5 h-2.5 rounded-xs" style={{ background: value.accent }} />
            </div>
          </div>
        </div>
        <div className="theme-preset-summary flex items-center justify-between gap-2 flex-wrap">
          <div className="theme-editing-caption text-xs text-strong">
            <strong>正在调整：{label}</strong>
          </div>
          {hasModifications && (
            <button
              type="button"
              className={`${BTN_BASE} h-7 px-2.5 text-xs shrink-0`}
              onClick={revertModifications}
            >
              <RotateCcw size={12} aria-hidden="true" />
              还原修改
            </button>
          )}
        </div>
      </div>

      <div className="theme-base-colors grid grid-cols-1 md:grid-cols-3 gap-3 px-3 py-2.5 border-t border-ds-hairline">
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
        className="theme-customize flex items-center justify-between w-full border-0 border-t border-line rounded-none px-3 py-[7px] min-h-control-md text-xs text-muted bg-chrome cursor-[var(--control-cursor,default)] hover:bg-hover/65 hover:text-strong transition-colors duration-[80ms]"
        onClick={() => setAdvanced(!advanced)}
        aria-expanded={advanced}
      >
        <span>自定义高级颜色与字体（{label}）</span>
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={`transition-transform duration-[120ms] ${advanced ? "rotated rotate-180" : ""}`}
        />
      </button>
      <AnimatedDisclosure open={advanced}>
        <div className="theme-options p-3 border-t border-line">
          {colorGroups.map((group) => (
            <details
              className="group theme-color-group border-t border-line first:border-t-0"
              key={group.label}
            >
              <summary className="flex items-center justify-between gap-2 py-[7px] text-sm font-medium list-none [&::-webkit-details-marker]:hidden cursor-[var(--control-cursor,default)] hover:text-link">
                <span>{group.label}</span>
                <ChevronRight
                  size={13}
                  strokeWidth={1.65}
                  aria-hidden="true"
                  className="text-muted shrink-0 transition-transform duration-[120ms] group-open:rotate-90"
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
                    onChange={(color) => setColor("colors", key, color)}
                    onReset={value.colors?.[colorKey] ? () => setColor("colors", key) : undefined}
                  />
                );
              })}
            </details>
          ))}
          {terminalColorGroups.map((group) => (
            <details className="group theme-color-group border-t border-line" key={group.label}>
              <summary className="flex items-center justify-between gap-2 py-[7px] text-sm font-medium list-none [&::-webkit-details-marker]:hidden cursor-[var(--control-cursor,default)] hover:text-link">
                <span>{group.label}</span>
                <ChevronRight
                  size={13}
                  strokeWidth={1.65}
                  aria-hidden="true"
                  className="text-muted shrink-0 transition-transform duration-[120ms] group-open:rotate-90"
                />
              </summary>
              {group.entries.map(([key, name]) => {
                const termKey = key as TerminalColorKey;
                return (
                  <ColorField
                    key={key}
                    label={`${label}终端${name}`}
                    value={terminal[termKey]}
                    onChange={(color) => setColor("terminal", key, color)}
                    onReset={
                      value.terminal?.[termKey] ? () => setColor("terminal", key) : undefined
                    }
                  />
                );
              })}
            </details>
          ))}
          <section
            className="theme-terminal-preview px-2.5 py-2 border border-line rounded-sm font-mono text-xs break-words mt-2"
            style={{
              background: terminal.background,
              color: terminal.foreground,
            }}
            aria-label={`${label}终端预览`}
          >
            <span style={{ color: terminal.green }}>~/ladybox</span> ${" "}
            <span style={{ color: terminal.blue }}>claude</span> --resume
            <i
              className="inline-block w-1.5 h-[11px] align-middle ml-1"
              style={{ background: terminal.cursor }}
            />
          </section>
          <button
            type="button"
            className={`${BTN_BASE} theme-reset-colors w-full mt-2 mb-3 text-xs`}
            disabled={
              !Object.keys(value.colors || {}).length && !Object.keys(value.terminal || {}).length
            }
            onClick={() => {
              manualKeysRef.current[variant].clear();
              patch({ colors: {}, terminal: {} });
            }}
          >
            <RotateCcw size={12} aria-hidden="true" />
            恢复全部自动颜色
          </button>
          <div className="theme-advanced-grid grid grid-cols-1 md:grid-cols-3 gap-2.5 mb-2.5">
            <label className="flex flex-col gap-1 text-xs font-medium text-strong">
              <span className="flex items-center justify-between">
                <span>对比度</span>
                <output className="text-muted font-mono tabular-nums font-normal">
                  {value.contrast}
                </output>
              </span>
              <input
                aria-label={`${label}对比度`}
                type="range"
                min="0"
                max="100"
                className="h-5 p-0 border-0 accent-accent"
                value={value.contrast}
                onChange={(e) => patch({ contrast: Number(e.target.value) })}
              />
            </label>
            <FontField
              key={`${variant}-ui`}
              label="界面字体"
              ariaLabel={`${label}界面字体`}
              value={value.fonts.ui}
              placeholder="Inter + PingFang SC"
              onChange={(next) => patch({ fonts: { ...value.fonts, ui: next } })}
            >
              <option value="Inter" />
              <option value="Newsreader" />
              <option value="PingFang SC" />
              <option value="system-ui" />
              <option value="Helvetica Neue" />
            </FontField>
            <FontField
              key={`${variant}-code`}
              label="代码字体"
              ariaLabel={`${label}代码字体`}
              value={value.fonts.code}
              placeholder="JetBrains Mono"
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
