import { LoaderCircle, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { useAppearance } from "./appearance";
import {
  type AppearanceConfig,
  type AppearanceMode,
  applyThemePreset,
  DH_ACCENT_OPTIONS,
  defaultAppearance,
  getPresetDisplayName,
  isHighContrastTheme,
  presetDisplayName,
  presetGroups,
  presets,
  type ReducedMotionPreference,
  resolveClaudeFontFamily,
  resolveCodeFontFamily,
  type ThemeVariant,
  TONE_GLASS_CLARITY_OPTIONS,
  themeCatalog,
} from "./appearance-state";
import { ToneSwitch } from "./components/tone";
import {
  CLAUDE_FONT_SUGGESTIONS,
  CODE_FONT_SUGGESTIONS,
  FontFamilySelect,
  FontSizeInput,
  UI_FONT_SUGGESTIONS,
} from "./features/appearance/FontControls";
import { ThemeCard } from "./features/appearance/ThemeEditor";
import { ThemeLibrary } from "./features/appearance/ThemeLibrary";
import { playBoxSound } from "./features/box-status/boxSound";
import {
  SettingsCollapsible,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsSegmented,
} from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import { BTN_QUIET, BTN_TEXT, ERROR_BANNER } from "./panel-helpers";

const APPEARANCE_MODE_OPTIONS: ReadonlyArray<{ value: AppearanceMode; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const WINDOW_MATERIAL_OPTIONS: ReadonlyArray<{ value: "liquid-glass" | "solid"; label: string }> = [
  { value: "liquid-glass", label: "液态玻璃" },
  { value: "solid", label: "纯色" },
];

const REDUCED_MOTION_OPTIONS: ReadonlyArray<{ value: ReducedMotionPreference; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "on", label: "开启" },
  { value: "off", label: "关闭" },
];

/** Settings page for theme selection, liquid glass material, LadyBox & Code Server / Claude Code typography, and motion options. */
export function AppearanceSettings() {
  const { appearance, theme, variant, loading, saving, error, update, retry } = useAppearance();
  const [editingVariant, setEditingVariant] = useState<ThemeVariant>(variant);
  const [themeError, setThemeError] = useState("");
  const [presetSwitchToken, setPresetSwitchToken] = useState(0);

  useEffect(() => {
    setEditingVariant(variant);
  }, [variant]);

  const patch = (delta: Partial<AppearanceConfig>) =>
    update((previous) => ({ ...previous, ...delta }));

  const patchBothFonts = (field: "ui" | "code" | "claude", value: string) =>
    update((previous) => ({
      ...previous,
      lightTheme: {
        ...previous.lightTheme,
        fonts: { ...previous.lightTheme.fonts, [field]: value },
      },
      darkTheme: {
        ...previous.darkTheme,
        fonts: { ...previous.darkTheme.fonts, [field]: value },
      },
    }));

  const markPresetSwitched = () => setPresetSwitchToken((prev) => prev + 1);

  const isHighContrast = isHighContrastTheme(theme);
  const isLiquidGlass =
    !isHighContrast && !theme.opaqueWindows && appearance.dhSurface === "liquid-glass";
  const materialValue: "liquid-glass" | "solid" = isLiquidGlass ? "liquid-glass" : "solid";
  const isDefaultCodexTheme = theme.preset === "codex" && !isHighContrast;

  const uiFontValue = theme.fonts?.ui ?? "";
  const claudeFontValue = theme.fonts?.claude ?? "";
  const codeFontValue = theme.fonts?.code ?? "";
  const hasCustomTypography =
    appearance.uiFontSize !== defaultAppearance.uiFontSize ||
    appearance.claudeFontSize !== defaultAppearance.claudeFontSize ||
    appearance.codeFontSize !== defaultAppearance.codeFontSize ||
    Boolean(uiFontValue || claudeFontValue || codeFontValue);

  const resetTypography = () =>
    update((previous) => ({
      ...previous,
      uiFontSize: defaultAppearance.uiFontSize,
      claudeFontSize: defaultAppearance.claudeFontSize,
      codeFontSize: defaultAppearance.codeFontSize,
      lightTheme: {
        ...previous.lightTheme,
        fonts: { ui: "", code: "", claude: "" },
      },
      darkTheme: {
        ...previous.darkTheme,
        fonts: { ui: "", code: "", claude: "" },
      },
    }));

  const saveIndicator = saving ? (
    <span
      className="inline-flex items-center gap-1.5 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
      role="status"
    >
      <LoaderCircle
        size={12}
        strokeWidth={1.5}
        className="animate-spin motion-reduce:animate-none"
        aria-hidden="true"
      />
      保存中
    </span>
  ) : error ? (
    <span className="inline-flex items-center gap-1.5 text-xs text-danger" role="status">
      未保存
      <button type="button" className={BTN_TEXT} onClick={() => void retry()}>
        重试
      </button>
    </span>
  ) : null;

  return (
    <div className="appearance-settings space-y-8">
      <SettingsPageHeader title="外观与字体" actions={saveIndicator} />

      <fieldset disabled={loading} className="appearance-fields m-0 p-0 border-0 min-w-0 space-y-7">
        <SettingsGroup title="主题与材质">
          <SettingsRow
            label="外观模式"
            meta="同步至 LadyBox 与 Code Server"
            searchId="appearance.mode"
          >
            <SettingsSegmented
              ariaLabel="外观模式"
              value={appearance.mode}
              options={APPEARANCE_MODE_OPTIONS}
              onChange={(mode) => patch({ mode })}
            />
          </SettingsRow>

          <SettingsRow label="浅色主题" searchId="appearance.lightTheme">
            <InlineSelect
              aria-label="浅色主题"
              value={appearance.lightTheme.preset}
              className="w-[216px] text-sm"
              onValueChange={(next) => {
                markPresetSwitched();
                void patch({ lightTheme: applyThemePreset(appearance.lightTheme, "light", next) });
              }}
            >
              {presetGroups.map((group) => (
                <optgroup key={group} label={group}>
                  {themeCatalog
                    .filter((item) => item.group === group && presets.light[item.id])
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {presetDisplayName(item, "light")}
                      </option>
                    ))}
                </optgroup>
              ))}
              {!presets.light[appearance.lightTheme.preset] && (
                <option value={appearance.lightTheme.preset} disabled>
                  {getPresetDisplayName(appearance.lightTheme.preset, "light")}
                </option>
              )}
            </InlineSelect>
          </SettingsRow>

          <SettingsRow label="深色主题" searchId="appearance.darkTheme">
            <InlineSelect
              aria-label="深色主题"
              value={appearance.darkTheme.preset}
              className="w-[216px] text-sm"
              onValueChange={(next) => {
                markPresetSwitched();
                void patch({ darkTheme: applyThemePreset(appearance.darkTheme, "dark", next) });
              }}
            >
              {presetGroups.map((group) => (
                <optgroup key={group} label={group}>
                  {themeCatalog
                    .filter((item) => item.group === group && presets.dark[item.id])
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {presetDisplayName(item, "dark")}
                      </option>
                    ))}
                </optgroup>
              ))}
              {!presets.dark[appearance.darkTheme.preset] && (
                <option value={appearance.darkTheme.preset} disabled>
                  {getPresetDisplayName(appearance.darkTheme.preset, "dark")}
                </option>
              )}
            </InlineSelect>
          </SettingsRow>

          <SettingsRow
            label="窗口材质"
            meta={isHighContrast ? "高对比度主题自动使用纯色背景" : "纯色模式关闭液态玻璃效果"}
            searchId="appearance.dhSurface"
          >
            <SettingsSegmented
              ariaLabel="窗口材质"
              value={materialValue}
              disabled={isHighContrast}
              options={WINDOW_MATERIAL_OPTIONS}
              onChange={(next) => {
                const opaqueWindows = next === "solid";
                void patch({
                  dhSurface: next === "liquid-glass" ? "liquid-glass" : "crisp",
                  lightTheme: { ...appearance.lightTheme, opaqueWindows },
                  darkTheme: { ...appearance.darkTheme, opaqueWindows },
                });
              }}
            />
          </SettingsRow>

          <SettingsRow
            label="玻璃通透度"
            meta={isLiquidGlass ? undefined : "切换为「液态玻璃」后可调节"}
            searchId="appearance.glassClarity"
          >
            <SettingsSegmented
              ariaLabel="玻璃通透度"
              value={appearance.glassClarity}
              options={TONE_GLASS_CLARITY_OPTIONS}
              disabled={!isLiquidGlass}
              onChange={(glassClarity) => patch({ glassClarity })}
            />
          </SettingsRow>

          <SettingsRow
            label="强调色"
            meta={isDefaultCodexTheme ? undefined : "切回默认主题后可切换"}
            searchId="appearance.dhAccent"
            responsiveStack
          >
            <fieldset
              aria-label="强调色"
              disabled={!isDefaultCodexTheme}
              className="inline-flex flex-wrap items-center gap-1.5 m-0 p-0 border-0 disabled:opacity-50"
            >
              {DH_ACCENT_OPTIONS.map((option) => {
                const selected = appearance.dhAccent === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={selected}
                    aria-label={option.label}
                    title={option.label}
                    disabled={!isDefaultCodexTheme}
                    onClick={() => patch({ dhAccent: option.value })}
                    className={`tone-pressable dh-press inline-flex items-center gap-1.5 h-7 px-3 rounded-full text-xs font-medium cursor-[var(--control-cursor,pointer)] transition-[border-color,background-color,color,box-shadow] duration-[var(--tone-dur-micro,110ms)] focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus,var(--dh-shadow-focus))] ${
                      selected
                        ? "border border-[var(--tone-primary,var(--dh-primary))] bg-[var(--tone-bg-surface)] text-[var(--tone-ink,var(--dh-ink))] shadow-[var(--tone-shadow-xs)]"
                        : "border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted,var(--dh-ink-muted))] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink,var(--dh-ink))]"
                    }`}
                  >
                    <span
                      data-dh-accent={option.value}
                      className="inline-block w-2.5 h-2.5 rounded-full bg-[var(--dh-accent)] ring-1 ring-inset ring-black/10 dark:ring-white/20 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{option.label}</span>
                  </button>
                );
              })}
            </fieldset>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup
          title="字体与排版"
          action={
            hasCustomTypography ? (
              <button type="button" className={BTN_QUIET} onClick={() => void resetTypography()}>
                <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
                恢复默认字体
              </button>
            ) : null
          }
        >
          <SettingsRow label="界面字号" searchId="appearance.uiFontSize">
            <FontSizeInput
              label="界面字号"
              value={appearance.uiFontSize}
              min={12}
              max={18}
              onChange={(value) => patch({ uiFontSize: value })}
            />
          </SettingsRow>

          <SettingsRow
            label="界面字体"
            meta="留空使用 Geist + Tone CJK Sans"
            searchId="appearance.uiFontFamily"
            responsiveStack
          >
            <FontFamilySelect
              ariaLabel="界面字体"
              value={uiFontValue}
              placeholder="默认（Geist + Tone CJK Sans）"
              suggestions={UI_FONT_SUGGESTIONS}
              onChange={(next) => void patchBothFonts("ui", next)}
            />
          </SettingsRow>

          <SettingsRow
            label="Claude 对话字号"
            meta="同步至 Claude 对话正文与 Markdown"
            searchId="appearance.claudeFontSize"
          >
            <FontSizeInput
              label="Claude 对话字号"
              value={appearance.claudeFontSize}
              min={11}
              max={22}
              onChange={(value) => patch({ claudeFontSize: value })}
            />
          </SettingsRow>

          <SettingsRow
            label="Claude 对话字体"
            meta="留空跟随界面字体"
            searchId="appearance.claudeFontFamily"
            responsiveStack
          >
            <FontFamilySelect
              ariaLabel="Claude 对话字体"
              value={claudeFontValue}
              placeholder="跟随界面字体"
              suggestions={CLAUDE_FONT_SUGGESTIONS}
              onChange={(next) => void patchBothFonts("claude", next)}
            />
          </SettingsRow>

          <SettingsRow
            label="代码与终端字号"
            meta="同步至编辑器、终端与代码块"
            searchId="appearance.codeFontSize"
          >
            <FontSizeInput
              label="代码与终端字号"
              value={appearance.codeFontSize}
              min={10}
              max={22}
              onChange={(value) => patch({ codeFontSize: value })}
            />
          </SettingsRow>

          <SettingsRow
            label="代码与终端字体"
            meta="留空使用 Geist Mono"
            searchId="appearance.codeFontFamily"
            responsiveStack
          >
            <FontFamilySelect
              ariaLabel="代码与终端字体"
              value={codeFontValue}
              placeholder="默认（Geist Mono）"
              suggestions={CODE_FONT_SUGGESTIONS}
              onChange={(next) => void patchBothFonts("code", next)}
            />
          </SettingsRow>

          <div className="px-5 py-4 bg-[var(--tone-bg-subtle)]">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-2xs font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                排版预览
              </span>
              <span className="text-2xs font-mono tone-tabular tabular-nums text-[var(--tone-ink-faint,var(--dh-ink-faint))]">
                对话 {appearance.claudeFontSize}px · 代码 {appearance.codeFontSize}px
              </span>
            </div>
            <div
              className="rounded-[14px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3.5 space-y-2"
              style={{
                fontFamily: resolveClaudeFontFamily(claudeFontValue, uiFontValue),
                fontSize: `${appearance.claudeFontSize}px`,
              }}
            >
              <p className="m-0 leading-[1.55] text-[var(--tone-ink,var(--dh-ink))]">
                代码编辑与 Claude 对话排版实时同步。
              </p>
              <pre
                className="tone-code-surface m-0 px-3 py-2 rounded-[10px] text-[var(--tone-ink,var(--dh-ink))] overflow-x-auto leading-[1.5]"
                style={{
                  fontFamily: resolveCodeFontFamily(codeFontValue),
                  fontSize: `${appearance.codeFontSize}px`,
                }}
              >
                <code>{`const sync = { claude: ${appearance.claudeFontSize}, editor: ${appearance.codeFontSize} };`}</code>
              </pre>
            </div>
          </div>
        </SettingsGroup>

        <SettingsGroup title="动态与反馈">
          <SettingsRow
            label="减少动效"
            meta="停用过渡动画与动态插画"
            searchId="appearance.reducedMotion"
          >
            <SettingsSegmented
              ariaLabel="减少动效"
              value={appearance.reducedMotion}
              options={REDUCED_MOTION_OPTIONS}
              onChange={(reducedMotion) => patch({ reducedMotion })}
            />
          </SettingsRow>

          <SettingsRow label="交互轻音效" searchId="appearance.soundEffects">
            <ToneSwitch
              ariaLabel="交互轻音效"
              sound={false}
              checked={appearance.soundEffects}
              onCheckedChange={(enabled) => {
                if (enabled) playBoxSound("tap", true);
                void patch({ soundEffects: enabled });
              }}
            />
          </SettingsRow>
        </SettingsGroup>

        <SettingsCollapsible title="自定义配色与主题库" searchId="appearance.customThemes">
          <div className="space-y-3">
            <ThemeCard
              appearance={appearance}
              activeVariant={variant}
              selectedVariant={editingVariant}
              onSelectVariant={setEditingVariant}
              presetSwitchToken={presetSwitchToken}
              onPatchVariant={(key, value) =>
                patch(key === "dark" ? { darkTheme: value } : { lightTheme: value })
              }
              codeFonts={CODE_FONT_SUGGESTIONS}
            />

            <ThemeLibrary
              key={String(loading)}
              appearance={appearance}
              update={update}
              saving={saving}
              onError={setThemeError}
              presetSwitchToken={presetSwitchToken}
            />
          </div>
        </SettingsCollapsible>

        {(themeError || error) && (
          <div className={ERROR_BANNER} role="alert">
            {themeError || error}
          </div>
        )}
      </fieldset>
    </div>
  );
}
