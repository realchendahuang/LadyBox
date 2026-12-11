import { LoaderCircle, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { useAppearance } from "./appearance";
import {
  type AppearanceConfig,
  type AppearanceMode,
  applyThemePreset,
  defaultAppearance,
  getPresetDisplayName,
  isHighContrastTheme,
  normalizeToneDensity,
  normalizeToneSurface,
  presetDisplayName,
  presetGroups,
  presets,
  type ReducedMotionPreference,
  resolveClaudeFontFamily,
  resolveCodeFontFamily,
  type ThemeVariant,
  TONE_ACCENT_OPTIONS,
  TONE_DENSITY_OPTIONS,
  TONE_GLASS_CLARITY_OPTIONS,
  TONE_SURFACE_OPTIONS,
  themeCatalog,
} from "./appearance-state";
import { ToneAlert, ToneButton, ToneSwitch } from "./components/tone";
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

const APPEARANCE_MODE_OPTIONS: ReadonlyArray<{ value: AppearanceMode; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const REDUCED_MOTION_OPTIONS: ReadonlyArray<{ value: ReducedMotionPreference; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "on", label: "开启" },
  { value: "off", label: "关闭" },
];

/** Settings page for Tone UI v12 theme selection, overlay glass material, density, typography, and motion options. */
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
  const isOverlayGlass =
    !isHighContrast &&
    !theme.opaqueWindows &&
    normalizeToneSurface(appearance.dhSurface) === "glass";
  const materialValue: "glass" | "solid" = isOverlayGlass ? "glass" : "solid";
  const densityValue = normalizeToneDensity(appearance.dhDensity);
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
      className="inline-flex items-center gap-1.5 text-xs text-[var(--tone-ink-muted)]"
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
    <span
      className="inline-flex items-center gap-1.5 text-xs text-[var(--tone-danger-ink)]"
      role="status"
    >
      未保存
      <ToneButton type="button" size="xs" variant="link" onClick={() => void retry()}>
        重试
      </ToneButton>
    </span>
  ) : null;

  return (
    <div className="appearance-settings space-y-8">
      <SettingsPageHeader title="外观与字体" actions={saveIndicator} />

      <fieldset disabled={loading} className="appearance-fields m-0 min-w-0 space-y-7 border-0 p-0">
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
            label="浮层材质"
            meta={isHighContrast ? "高对比度主题自动使用纯色浮层" : "纯色模式关闭浮层玻璃效果"}
            searchId="appearance.dhSurface"
          >
            <SettingsSegmented
              ariaLabel="浮层材质"
              value={materialValue}
              disabled={isHighContrast}
              options={TONE_SURFACE_OPTIONS}
              onChange={(next) => {
                const opaqueWindows = next === "solid";
                void patch({
                  dhSurface: next,
                  lightTheme: { ...appearance.lightTheme, opaqueWindows },
                  darkTheme: { ...appearance.darkTheme, opaqueWindows },
                });
              }}
            />
          </SettingsRow>

          <SettingsRow
            label="玻璃通透度"
            meta={isOverlayGlass ? undefined : "切换为「浮层玻璃」后可调节"}
            searchId="appearance.glassClarity"
          >
            <SettingsSegmented
              ariaLabel="玻璃通透度"
              value={appearance.glassClarity}
              options={TONE_GLASS_CLARITY_OPTIONS}
              disabled={!isOverlayGlass}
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
              className="m-0 inline-flex flex-wrap items-center gap-1.5 border-0 p-0 disabled:opacity-50"
            >
              {TONE_ACCENT_OPTIONS.map((option) => {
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
                    className={`tone-focus tone-pressable inline-flex h-7 cursor-[var(--control-cursor,pointer)] items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-[border-color,background-color,color,box-shadow] duration-[var(--tone-dur-micro)] ${
                      selected
                        ? "border border-[var(--tone-primary)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                        : "border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    }`}
                  >
                    <span
                      data-tone-accent={option.value}
                      className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--tone-accent)] ring-1 ring-black/10 ring-inset dark:ring-white/20"
                      aria-hidden="true"
                    />
                    <span>{option.label}</span>
                  </button>
                );
              })}
            </fieldset>
          </SettingsRow>

          <SettingsRow label="界面密度" searchId="appearance.dhDensity">
            <SettingsSegmented
              ariaLabel="界面密度"
              value={densityValue}
              options={TONE_DENSITY_OPTIONS}
              onChange={(dhDensity) => patch({ dhDensity })}
            />
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup
          title="字体与排版"
          action={
            hasCustomTypography ? (
              <ToneButton
                type="button"
                size="xs"
                variant="secondary"
                onClick={() => void resetTypography()}
              >
                <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
                恢复默认字体
              </ToneButton>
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

          <div className="bg-[var(--tone-bg-subtle)] px-5 py-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--tone-ink-muted)]">排版预览</span>
              <span className="tone-tabular font-mono text-xs text-[var(--tone-ink-faint)] tabular-nums">
                对话 {appearance.claudeFontSize}px · 代码 {appearance.codeFontSize}px
              </span>
            </div>
            <div
              className="space-y-2 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3.5"
              style={{
                fontFamily: resolveClaudeFontFamily(claudeFontValue, uiFontValue),
                fontSize: `${appearance.claudeFontSize}px`,
              }}
            >
              <p className="m-0 leading-[1.55] text-[var(--tone-ink)]">
                代码编辑与 Claude 对话排版实时同步。
              </p>
              <pre
                className="tone-code-surface m-0 overflow-x-auto rounded-[var(--tone-radius-md)] px-3 py-2 leading-[1.5] text-[var(--tone-ink)]"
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

        {(themeError || error) && <ToneAlert tone="destructive">{themeError || error}</ToneAlert>}
      </fieldset>
    </div>
  );
}
