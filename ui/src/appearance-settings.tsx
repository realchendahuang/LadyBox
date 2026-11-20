import {
  ChevronDown,
  CircleCheck,
  CircleX,
  Download,
  LoaderCircle,
  type LucideIcon,
  Monitor,
  Moon,
  RotateCcw,
  Sun,
  TriangleAlert,
  Upload,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { native, nativeAvailable } from "./api";
import { useAppearance } from "./appearance";
import {
  type AppearanceConfig,
  type AppearanceMode,
  applyThemePreset,
  type CustomThemeEntry,
  colorGroups,
  colorTokens,
  customThemeLimit,
  parseThemeDocument,
  presetGroups,
  presetNames,
  presets,
  type ReducedMotionPreference,
  sameTheme,
  systemCodeFont,
  systemUIFont,
  type TerminalColorKey,
  type ThemeColorKey,
  type ThemeConfig,
  type ThemeVariant,
  terminalColorGroups,
  terminalTheme,
  themeCatalog,
  themeDocument,
  themeFileLimit,
  themeVariables,
  validateThemeName,
} from "./appearance-state";
import { InlineSelect } from "./inline-select";
import { AnimatedDisclosure, AnimatedPill, LayoutGroup } from "./motion";
import {
  BTN_BASE,
  BTN_ICON,
  BTN_TEXT,
  CARD_SURFACE,
  ERROR_BANNER,
  INPUT_BASE,
  SECTION_HEADING,
  SECTION_TITLE,
  SWITCH_BASE,
} from "./panel-helpers";
import { isLinux } from "./platform";
import type { AppearanceUpdater } from "./stores";

const CODE_FONT_SUGGESTIONS = ["JetBrains Mono", "SF Mono", "Menlo", "Monaco"];
const LINUX_CODE_FONT_SUGGESTIONS = [
  "Sarasa Mono SC",
  "Noto Sans Mono CJK SC",
  "Noto Sans Mono",
  "JetBrains Mono",
  "Ubuntu Mono",
  "DejaVu Sans Mono",
];

async function installedLinuxCodeFonts(): Promise<string[]> {
  const results = await Promise.all(
    LINUX_CODE_FONT_SUGGESTIONS.map(async (name) => {
      try {
        await new FontFace(name, `local("${name}")`).load();
        return name;
      } catch {
        return null;
      }
    }),
  );
  return results.filter((name): name is string => Boolean(name));
}

function SettingRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="appearance-row flex items-center justify-between gap-4 py-3 border-b border-ds-hairline">
      <div className="min-w-0">
        <span className="text-base font-medium text-strong">{label}</span>
      </div>
      <div className="appearance-control flex-none [&_.inline-select]:min-w-[112px] [&_.inline-select]:text-sm">
        {children}
      </div>
    </div>
  );
}

interface FontSizeInputProps {
  label: string;
  value: number;
  min: number;
  max?: number;
  onChange: (value: number) => void;
}

function FontSizeInput({ label, value, min, max = 20, onChange }: FontSizeInputProps) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <div className="font-size-control flex items-center gap-1.5 text-muted text-xs">
      <input
        aria-label={label}
        type="number"
        min={min}
        max={max}
        className={`${INPUT_BASE} w-[54px] h-control-md text-center px-1 py-0.5 text-sm`}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          const number = Number(event.target.value);
          if (Number.isInteger(number) && number >= min && number <= max) {
            onChange(number);
          }
        }}
        onBlur={() => setText(String(value))}
      />
      <span>px</span>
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
            <RotateCcw size={12} />
          </button>
        )}
      </div>
      {invalid && (
        <small className="theme-color-error basis-full text-danger text-2xs">
          请输入 # 加六位十六进制颜色
        </small>
      )}
    </div>
  );
}

interface ThemePresetStripProps {
  variant: ThemeVariant;
  value: ThemeConfig;
  active: boolean;
  selected: boolean;
  onSelect: () => void;
  onChange: (next: ThemeConfig) => void;
}

function ThemePresetStrip({
  variant,
  value,
  active,
  selected,
  onSelect,
  onChange,
}: ThemePresetStripProps) {
  const label = variant === "light" ? "浅色主题" : "深色主题";
  const Icon = variant === "light" ? Sun : Moon;
  const options = presets[variant];
  const vars = themeVariables(value, variant);
  return (
    <div
      className={`theme-preset-row flex items-center flex-wrap gap-2 px-2 py-[5px] rounded-md border ${
        selected ? "selected bg-paper border-ds-card-border shadow-xs" : "border-transparent"
      }`}
    >
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        className={`theme-variant-tab inline-flex items-center gap-1.5 min-w-[112px] justify-start px-2.5 py-1 min-h-control-xs border-0 rounded-pill bg-transparent text-sm cursor-[var(--control-cursor,default)] ${
          selected ? "text-strong font-medium" : "text-muted"
        }`}
        onClick={onSelect}
      >
        <Icon size={13} />
        <span>{label}</span>
        {active && (
          <small className="theme-active-badge text-2xs px-[7px] py-0.5 rounded-pill bg-ds-brand-soft text-link font-medium">
            生效
          </small>
        )}
      </button>
      <div className="theme-preset-picker flex-[1_1_156px] min-w-[140px]">
        <InlineSelect
          aria-label={`${label}预设`}
          value={value.preset}
          className="w-full text-sm"
          onValueChange={(next) => {
            onSelect();
            onChange(applyThemePreset(value, variant, next));
          }}
        >
          {presetGroups.map((group) => (
            <optgroup key={group} label={group}>
              {themeCatalog
                .filter((item) => item.group === group && options[item.id])
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
            </optgroup>
          ))}
          {!options[value.preset] && (
            <option value={value.preset} disabled>
              {presetNames[value.preset] || "自定义"}
            </option>
          )}
        </InlineSelect>
      </div>
      <section
        className="theme-status-preview inline-flex flex-wrap items-center gap-3 px-2.5 py-[5px] border border-line rounded-sm"
        aria-label={`${label}状态配色预览`}
        style={{ background: value.surface }}
      >
        <span
          className="inline-flex items-center gap-1 text-xs"
          style={{ color: vars["--success"] }}
        >
          <CircleCheck size={11} className="shrink-0" />
          成功
        </span>
        <span
          className="inline-flex items-center gap-1 text-xs"
          style={{ color: vars["--warning"] }}
        >
          <TriangleAlert size={11} className="shrink-0" />
          警告
        </span>
        <span
          className="inline-flex items-center gap-1 text-xs"
          style={{ color: vars["--danger"] }}
        >
          <CircleX size={11} className="shrink-0" />
          错误
        </span>
      </section>
    </div>
  );
}

interface ThemeCardProps {
  appearance: AppearanceConfig;
  activeVariant: ThemeVariant;
  selectedVariant: ThemeVariant;
  onSelectVariant: (variant: ThemeVariant) => void;
  onPatchVariant: (variant: ThemeVariant, next: ThemeConfig) => void;
  codeFonts: string[];
}

function ThemeCard({
  appearance,
  activeVariant,
  selectedVariant,
  onSelectVariant,
  onPatchVariant,
  codeFonts,
}: ThemeCardProps) {
  const [advanced, setAdvanced] = useState(false);
  const variant = selectedVariant;
  const value = variant === "dark" ? appearance.darkTheme : appearance.lightTheme;
  const label = variant === "light" ? "浅色主题" : "深色主题";
  const onChange = (next: ThemeConfig) => onPatchVariant(variant, next);
  const patch = (delta: Partial<ThemeConfig>) => onChange({ ...value, preset: "custom", ...delta });
  const vars = themeVariables(value, variant);
  const terminal = terminalTheme(value, variant);

  const setColor = (field: "colors" | "terminal", key: string, color?: string) => {
    if (field === "colors") {
      const next = { ...value.colors };
      if (color === undefined) delete next[key as ThemeColorKey];
      else next[key as ThemeColorKey] = color;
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
      <div
        className="theme-card-top grid gap-1.5 px-3 py-2.5 border-b border-ds-hairline bg-ds-card"
        role="tablist"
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
            onChange={(next) => onPatchVariant(key, next)}
          />
        ))}
      </div>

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
            <i className="block h-[3px] bg-current opacity-24 rounded-[2px]" />
            <i className="block w-[65%] h-[3px] bg-current opacity-24 rounded-[2px]" />
            <i className="block h-[3px] bg-current opacity-24 rounded-[2px]" />
          </div>
          <div className="mini-content flex-1 px-2 pt-2.5 pb-2 flex flex-col items-center gap-[5px]">
            <span
              className="w-[60%] h-1 bg-current rounded-[2px]"
              style={{ background: vars["--strong"] }}
            />
            <span className="w-[75%] h-[3px] bg-current opacity-20 rounded-[2px]" />
            <div
              className="mt-auto w-full h-[18px] border rounded-[4px] flex items-center px-1 py-[3px] gap-[5px]"
              style={{ borderColor: vars["--line"], background: vars["--input"] }}
            >
              <i className="h-[3px] w-1/2 bg-current opacity-18" />
              <b
                className="ml-auto w-2.5 h-2.5 rounded-[3px]"
                style={{ background: value.accent }}
              />
            </div>
          </div>
        </div>
        <div className="theme-preset-summary">
          <div className="theme-editing-caption mb-1 text-xs text-strong">
            <strong>正在调整：{label}</strong>
          </div>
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
              const presetColors = presets[variant]?.[value.preset]?.colors;
              if (key === "accent" && presetColors && value.colors) {
                const nextColors = { ...value.colors };
                for (const derived of ["focus", "link", "selection"] as const) {
                  if (nextColors[derived] === presetColors[derived]) delete nextColors[derived];
                }
                patch({ [key]: color, colors: nextColors });
              } else {
                patch({ [key]: color });
              }
            }}
          />
        ))}
      </div>

      <button
        type="button"
        className="theme-customize flex items-center justify-between w-full border-0 border-t border-line rounded-none px-3 py-[7px] min-h-control-md text-xs text-muted bg-chrome cursor-[var(--control-cursor,default)] hover:text-strong"
        onClick={() => setAdvanced(!advanced)}
        aria-expanded={advanced}
      >
        <span>自定义高级颜色与字体（{label}）</span>
        <ChevronDown
          size={13}
          className={`transition-transform duration-[120ms] ${advanced ? "rotated rotate-180" : ""}`}
        />
      </button>
      <AnimatedDisclosure open={advanced}>
        <div className="theme-options p-3 border-t border-line">
          {colorGroups.map((group) => (
            <details
              className="theme-color-group border-t border-line first:border-t-0"
              key={group.label}
            >
              <summary className="py-[7px] text-sm font-medium cursor-[var(--control-cursor,default)] hover:text-link">
                {group.label}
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
            <details className="theme-color-group border-t border-line" key={group.label}>
              <summary className="py-[7px] text-sm font-medium cursor-[var(--control-cursor,default)] hover:text-link">
                {group.label}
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
            onClick={() => patch({ colors: {}, terminal: {} })}
          >
            <RotateCcw size={12} />
            恢复全部自动颜色
          </button>
          <div className="theme-advanced-grid grid grid-cols-1 md:grid-cols-3 gap-2.5 mb-2.5">
            <label className="flex flex-col gap-1 text-xs font-semibold text-strong">
              <span className="flex items-center justify-between">
                <span>对比度</span>
                <output className="text-muted font-normal">{value.contrast}</output>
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
            <div className="flex flex-col gap-1 text-xs font-semibold text-strong">
              <span>界面字体</span>
              <InlineSelect
                editable
                aria-label={`${label}界面字体`}
                value={value.fonts.ui}
                placeholder="系统默认"
                onValueChange={(next) => patch({ fonts: { ...value.fonts, ui: next } })}
              >
                <option value="system-ui" />
                <option value="PingFang SC" />
                <option value="Helvetica Neue" />
                <option value="Arial" />
              </InlineSelect>
            </div>
            <div className="flex flex-col gap-1 text-xs font-semibold text-strong">
              <span>代码字体</span>
              <InlineSelect
                editable
                aria-label={`${label}代码字体`}
                value={value.fonts.code}
                placeholder="系统等宽字体"
                onValueChange={(next) => patch({ fonts: { ...value.fonts, code: next } })}
              >
                {codeFonts.map((name) => (
                  <option key={name} value={name} />
                ))}
              </InlineSelect>
            </div>
          </div>
          <label className="appearance-switch flex flex-row items-center justify-between gap-3 m-0 text-sm text-strong">
            <span>半透明侧栏</span>
            <input
              type="checkbox"
              role="switch"
              aria-checked={!value.opaqueWindows}
              aria-label={`${label}半透明侧栏`}
              className={SWITCH_BASE}
              checked={!value.opaqueWindows}
              onChange={(e) => patch({ opaqueWindows: !e.target.checked })}
            />
          </label>
        </div>
      </AnimatedDisclosure>
    </section>
  );
}

interface ThemeLibraryProps {
  appearance: AppearanceConfig;
  update: (next: AppearanceUpdater) => Promise<boolean>;
  saving: boolean;
  onError: (error: string) => void;
}

function ThemeLibrary({ appearance, update, saving, onError }: ThemeLibraryProps) {
  const themes = appearance.customThemes;
  const matching = themes.find((item) => sameTheme(item, appearance));
  const [selectedId, setSelectedId] = useState(matching?.id || "");
  const [name, setName] = useState(matching?.name || "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const input = useRef<HTMLInputElement>(null);

  const selected = themes.find((item) => item.id === selectedId);
  const current = selected || matching;
  const dirty = Boolean(current && !sameTheme(current, appearance));

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setNotice("");
    onError("");
    try {
      await task();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const apply = (item: CustomThemeEntry) => {
    setSelectedId(item.id || "");
    setName(item.name);
    setNotice("");
    onError("");
    void update((previous) => ({
      ...previous,
      lightTheme: structuredClone(item.lightTheme),
      darkTheme: structuredClone(item.darkTheme),
    }));
  };

  const save = (replace: boolean) =>
    run(async () => {
      const title = validateThemeName(name);
      if (!replace && themes.length >= customThemeLimit) {
        throw new Error("最多保存 50 个自定义主题，请先删除不需要的主题");
      }
      const doc = themeDocument(title, appearance);
      const item: CustomThemeEntry = {
        id: replace ? current?.id || crypto.randomUUID() : crypto.randomUUID(),
        name: title,
        lightTheme: doc.lightTheme,
        darkTheme: doc.darkTheme,
      };
      if (
        await update((previous) => ({
          ...previous,
          customThemes: replace
            ? previous.customThemes.map((old) => (old.id === item.id ? item : old))
            : [...previous.customThemes, item],
        }))
      ) {
        setSelectedId(item.id || "");
        setName(title);
        setNotice("主题已保存");
      }
    });

  const importText = async (text: string) => {
    const doc = parseThemeDocument(text);
    if (themes.length >= customThemeLimit) {
      throw new Error("最多保存 50 个自定义主题，请先删除不需要的主题");
    }
    const item: CustomThemeEntry = {
      id: crypto.randomUUID(),
      name: doc.name,
      lightTheme: doc.lightTheme,
      darkTheme: doc.darkTheme,
    };
    if (
      await update((previous) => ({
        ...previous,
        lightTheme: item.lightTheme,
        darkTheme: item.darkTheme,
        customThemes: [...previous.customThemes, item],
      }))
    ) {
      setSelectedId(item.id || "");
      setName(item.name);
      setNotice("主题已导入并应用");
    }
  };

  const importFile = () => {
    if (!nativeAvailable()) {
      input.current?.click();
      return;
    }
    void run(async () => {
      const text = await native<string | undefined>("importTheme");
      if (text) await importText(text);
    });
  };

  const exportFile = () =>
    run(async () => {
      const title = name.trim() || matching?.name || "我的主题";
      const text = `${JSON.stringify(themeDocument(title, appearance), null, 2)}\n`;
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip invalid filename control characters when exporting theme JSON
      const sanitizeRe = /[<>:"/\\|?*\x00-\x1f]/g;
      const filename = `${title
        .replace(sanitizeRe, "_")
        .replace(/[. ]+$/, "")
        .slice(0, 80)}.cage-theme.json`;
      if (nativeAvailable()) {
        if (await native<boolean>("exportTheme", { text, filename })) setNotice("主题已导出");
      } else {
        const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setNotice("已开始下载主题文件");
      }
    });

  return (
    <section className={`theme-library mt-3 ${CARD_SURFACE}`} aria-label="我的主题">
      <div className="theme-library-heading flex justify-between items-center gap-3 flex-wrap mb-2">
        <div>
          <h4 className="m-0 text-base font-semibold text-strong">我的主题</h4>
        </div>
        <div className="theme-file-actions flex gap-1.5">
          <button
            type="button"
            className={`${BTN_BASE} whitespace-nowrap`}
            disabled={busy || saving}
            onClick={importFile}
          >
            <Upload size={13} />
            导入主题
          </button>
          <button
            type="button"
            className={`${BTN_BASE} whitespace-nowrap`}
            disabled={busy}
            onClick={exportFile}
          >
            <Download size={13} />
            导出主题
          </button>
        </div>
      </div>
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        hidden
        aria-label="选择主题文件"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) {
            void run(async () => {
              if (file.size > themeFileLimit) throw new Error("主题文件不能超过 256 KB");
              await importText(await file.text());
            });
          }
        }}
      />
      <div className="theme-library-fields grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-1.5">
        <InlineSelect
          aria-label="已保存的主题"
          value={current?.id || ""}
          disabled={busy || saving}
          onValueChange={(next) => {
            const item = themes.find((theme) => theme.id === next);
            if (item) apply(item);
          }}
        >
          <option value="" disabled>
            {themes.length ? "选择已保存的主题" : "尚无自定义主题"}
          </option>
          {themes.map((item, index) => (
            <option key={item.id ?? `${item.name}-${index}`} value={item.id ?? ""}>
              {item.name}
              {item.id === current?.id && dirty ? " · 已修改" : ""}
            </option>
          ))}
        </InlineSelect>
        <input
          aria-label="主题名称"
          className={INPUT_BASE}
          placeholder="为当前配色命名"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
        />
        <button
          type="button"
          className={`${BTN_BASE} whitespace-nowrap`}
          disabled={busy || saving || !name.trim()}
          onClick={() => save(false)}
        >
          另存为主题
        </button>
      </div>
      {current && (
        <div className="theme-library-manage flex items-center gap-2 mt-2 flex-wrap">
          {dirty && (
            <span className="flex-1 min-w-[120px] text-muted text-xs">当前配色有未保存修改</span>
          )}
          {dirty && (
            <button
              type="button"
              className={`${BTN_BASE} whitespace-nowrap`}
              disabled={busy || saving}
              onClick={() => apply(current)}
            >
              恢复已保存配色
            </button>
          )}
          <button
            type="button"
            className={`${BTN_BASE} whitespace-nowrap`}
            disabled={busy || saving || !name.trim()}
            onClick={() => save(true)}
          >
            更新此主题
          </button>
          <button
            type="button"
            className={`${BTN_BASE} whitespace-nowrap`}
            disabled={busy || saving}
            onClick={() =>
              run(async () => {
                if (!confirm(`删除主题“${current.name}”？当前配色会保留。`)) return;
                if (
                  await update((previous) => ({
                    ...previous,
                    customThemes: previous.customThemes.filter((item) => item.id !== current.id),
                  }))
                ) {
                  setSelectedId("");
                  setName("");
                  setNotice("主题已删除，当前配色已保留");
                }
              })
            }
          >
            删除
          </button>
        </div>
      )}
      {notice && (
        <p className="theme-library-notice text-success text-xs mt-2 mb-0" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}

const APPEARANCE_MODES: ReadonlyArray<readonly [AppearanceMode, string, LucideIcon]> = [
  ["light", "浅色", Sun],
  ["dark", "深色", Moon],
  ["system", "跟随系统", Monitor],
];

/** Settings page for light/dark themes, custom palettes, typography scale, and motion/cursor options. */
export function AppearanceSettings() {
  const { appearance, theme, variant, loading, saving, error, update, retry } = useAppearance();
  const [codeFonts, setCodeFonts] = useState<string[]>(isLinux ? [] : CODE_FONT_SUGGESTIONS);
  const [editingVariant, setEditingVariant] = useState<ThemeVariant>(variant);
  const [themeError, setThemeError] = useState("");

  useEffect(() => {
    setEditingVariant(variant);
  }, [variant]);

  useEffect(() => {
    if (isLinux) void installedLinuxCodeFonts().then(setCodeFonts);
  }, []);

  const patch = (delta: Partial<AppearanceConfig>) =>
    update((previous) => ({ ...previous, ...delta }));

  return (
    <div className="appearance-settings">
      <div className={SECTION_TITLE}>
        <h3 className={SECTION_HEADING}>外观</h3>
      </div>
      <fieldset disabled={loading} className="appearance-fields m-0 p-0 border-0 min-w-0">
        <SettingRow label="外观模式">
          <LayoutGroup id="appearance-mode-group">
            <fieldset
              className="appearance-mode inline-flex min-w-0 m-0 p-[3px] bg-ds-control-bg border border-ds-card-border rounded-pill gap-0.5"
              aria-label="主题模式"
            >
              {APPEARANCE_MODES.map(([mode, label, Icon]) => {
                const pressed = appearance.mode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={pressed}
                    className={`appearance-mode-card relative isolate inline-flex items-center justify-center gap-[5px] px-3 py-1 border-0 rounded-pill text-sm min-h-control-xs bg-transparent cursor-[var(--control-cursor,default)] whitespace-nowrap ${
                      pressed ? "text-strong font-medium" : "text-muted"
                    }`}
                    onClick={() => patch({ mode })}
                  >
                    {pressed && (
                      <AnimatedPill
                        layoutId="appearance-mode-pill"
                        className="motion-pill motion-pill--surface"
                      />
                    )}
                    <Icon size={13} />
                    {label}
                  </button>
                );
              })}
            </fieldset>
          </LayoutGroup>
        </SettingRow>

        <div className="theme-card-single my-3">
          <ThemeCard
            appearance={appearance}
            activeVariant={variant}
            selectedVariant={editingVariant}
            onSelectVariant={setEditingVariant}
            onPatchVariant={(key, value) =>
              patch(key === "dark" ? { darkTheme: value } : { lightTheme: value })
            }
            codeFonts={codeFonts}
          />
        </div>

        <ThemeLibrary
          key={String(loading)}
          appearance={appearance}
          update={update}
          saving={saving}
          onError={setThemeError}
        />
        {themeError && (
          <div className={ERROR_BANNER} role="alert">
            {themeError}
          </div>
        )}

        <h4 className="mt-4.5 mb-2 text-md font-semibold text-strong">字体与尺度</h4>
        <SettingRow label="界面字号">
          <FontSizeInput
            label="界面字号"
            value={appearance.uiFontSize}
            min={12}
            max={18}
            onChange={(value) => patch({ uiFontSize: value })}
          />
        </SettingRow>
        <SettingRow label="代码字号">
          <FontSizeInput
            label="代码字号"
            value={appearance.codeFontSize}
            min={10}
            max={22}
            onChange={(value) => patch({ codeFontSize: value })}
          />
        </SettingRow>
        <div
          className={`appearance-sample flex items-center justify-between flex-wrap gap-2 mt-2.5 px-4 py-3 ${CARD_SURFACE} text-base`}
          style={{ fontFamily: theme.fonts.ui || systemUIFont }}
        >
          <span>界面文字示例</span>
          <code
            className="text-link"
            style={{
              fontFamily: theme.fonts.code || systemCodeFont,
              fontSize: appearance.codeFontSize,
            }}
          >
            const workspace = &quot;Lady Box&quot;;
          </code>
        </div>

        <h4 className="mt-4.5 mb-2 text-md font-semibold text-strong">显示与交互</h4>
        <SettingRow label="使用指针光标">
          <label className="appearance-switch flex items-center justify-between gap-3 m-0">
            <input
              type="checkbox"
              role="switch"
              aria-checked={appearance.pointerCursors}
              aria-label="使用指针光标"
              className={SWITCH_BASE}
              checked={appearance.pointerCursors}
              onChange={(e) => patch({ pointerCursors: e.target.checked })}
            />
          </label>
        </SettingRow>
        <SettingRow label="字体平滑">
          <label className="appearance-switch flex items-center justify-between gap-3 m-0">
            <input
              type="checkbox"
              role="switch"
              aria-checked={appearance.fontSmoothing}
              aria-label="字体平滑"
              className={SWITCH_BASE}
              checked={appearance.fontSmoothing}
              onChange={(e) => patch({ fontSmoothing: e.target.checked })}
            />
          </label>
        </SettingRow>
        <SettingRow label="减少动态效果">
          <InlineSelect
            aria-label="减少动态效果"
            value={appearance.reducedMotion}
            onValueChange={(next) => patch({ reducedMotion: next as ReducedMotionPreference })}
          >
            <option value="system">跟随系统</option>
            <option value="on">开启</option>
            <option value="off">关闭</option>
          </InlineSelect>
        </SettingRow>
      </fieldset>

      {(saving || error) && (
        <div
          className="appearance-save-state flex items-center gap-1.5 text-muted text-xs min-h-[26px] mt-2"
          role="status"
        >
          {saving ? (
            <>
              <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" />
              正在保存…
            </>
          ) : (
            <>
              <span>未保存</span>
              <button type="button" className={BTN_TEXT} onClick={() => void retry()}>
                重试保存
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <div className={ERROR_BANNER} role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
