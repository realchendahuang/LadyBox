import { LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useAppearance } from "./appearance";
import {
  type AppearanceConfig,
  type AppearanceMode,
  applyThemePreset,
  presetGroups,
  presetNames,
  presets,
  type ReducedMotionPreference,
  type ThemeVariant,
  themeCatalog,
} from "./appearance-state";
import {
  CODE_FONT_SUGGESTIONS,
  FontSizeInput,
  installedLinuxCodeFonts,
} from "./features/appearance/FontControls";
import { ThemeCard } from "./features/appearance/ThemeEditor";
import { ThemeLibrary } from "./features/appearance/ThemeLibrary";
import {
  SettingsCollapsible,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsSegmented,
} from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import { BTN_TEXT, ERROR_BANNER, SWITCH_BASE } from "./panel-helpers";
import { isLinux } from "./platform";

const APPEARANCE_MODE_OPTIONS: ReadonlyArray<{ value: AppearanceMode; label: string }> = [
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
  { value: "system", label: "跟随系统" },
];

const REDUCED_MOTION_OPTIONS: ReadonlyArray<{ value: ReducedMotionPreference; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "on", label: "开启" },
  { value: "off", label: "关闭" },
];

/** Settings page for theme selection, typography scale, translucency, and motion options. */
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

  const saveIndicator = saving ? (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted" role="status">
      <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" />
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
      <SettingsPageHeader
        title="外观"
        subtitle="调校主题色板、字号排印与界面动态节奏"
        actions={saveIndicator}
      />

      <fieldset disabled={loading} className="appearance-fields m-0 p-0 border-0 min-w-0 space-y-7">
        <SettingsGroup title="主题">
          <SettingsRow
            label="外观模式"
            meta="手动指定浅色或深色界面，或跟随系统外观自动切换"
            searchId="appearance.mode"
          >
            <SettingsSegmented
              ariaLabel="外观模式"
              value={appearance.mode}
              options={APPEARANCE_MODE_OPTIONS}
              onChange={(mode) => patch({ mode })}
            />
          </SettingsRow>

          <SettingsRow
            label="浅色主题"
            meta="在浅色模式下使用的预设色板"
            searchId="appearance.lightTheme"
          >
            <InlineSelect
              aria-label="浅色主题"
              value={appearance.lightTheme.preset}
              className="w-[216px] text-sm"
              onValueChange={(next) =>
                patch({ lightTheme: applyThemePreset(appearance.lightTheme, "light", next) })
              }
            >
              {presetGroups.map((group) => (
                <optgroup key={group} label={group}>
                  {themeCatalog
                    .filter((item) => item.group === group && presets.light[item.id])
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                </optgroup>
              ))}
              {!presets.light[appearance.lightTheme.preset] && (
                <option value={appearance.lightTheme.preset} disabled>
                  {presetNames[appearance.lightTheme.preset] || "自定义"}
                </option>
              )}
            </InlineSelect>
          </SettingsRow>

          <SettingsRow
            label="深色主题"
            meta="在深色模式下使用的预设色板"
            searchId="appearance.darkTheme"
          >
            <InlineSelect
              aria-label="深色主题"
              value={appearance.darkTheme.preset}
              className="w-[216px] text-sm"
              onValueChange={(next) =>
                patch({ darkTheme: applyThemePreset(appearance.darkTheme, "dark", next) })
              }
            >
              {presetGroups.map((group) => (
                <optgroup key={group} label={group}>
                  {themeCatalog
                    .filter((item) => item.group === group && presets.dark[item.id])
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                </optgroup>
              ))}
              {!presets.dark[appearance.darkTheme.preset] && (
                <option value={appearance.darkTheme.preset} disabled>
                  {presetNames[appearance.darkTheme.preset] || "自定义"}
                </option>
              )}
            </InlineSelect>
          </SettingsRow>

          <SettingsRow
            label="窗口半透明"
            meta="启用柔和的侧栏背景毛玻璃通透质感"
            searchId="appearance.translucent"
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={!theme.opaqueWindows}
              aria-label="窗口半透明"
              className={SWITCH_BASE}
              checked={!theme.opaqueWindows}
              onChange={(event) => {
                const opaqueWindows = !event.target.checked;
                patch(
                  variant === "dark"
                    ? { darkTheme: { ...appearance.darkTheme, opaqueWindows } }
                    : { lightTheme: { ...appearance.lightTheme, opaqueWindows } },
                );
              }}
            />
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup title="排版与显示">
          <SettingsRow
            label="界面字号"
            meta="控制侧栏、按钮与正文的基础阅读字号（12–18 px）"
            searchId="appearance.uiFontSize"
          >
            <FontSizeInput
              label="界面字号"
              value={appearance.uiFontSize}
              min={12}
              max={18}
              onChange={(value) => patch({ uiFontSize: value })}
            />
          </SettingsRow>

          <SettingsRow
            label="代码字号"
            meta="终端与等宽代码片段的默认字号（10–22 px）"
            searchId="appearance.codeFontSize"
          >
            <FontSizeInput
              label="代码字号"
              value={appearance.codeFontSize}
              min={10}
              max={22}
              onChange={(value) => patch({ codeFontSize: value })}
            />
          </SettingsRow>

          <SettingsRow
            label="指针光标"
            meta="悬停可交互控件时显示手形指针"
            searchId="appearance.pointerCursors"
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={appearance.pointerCursors}
              aria-label="指针光标"
              className={SWITCH_BASE}
              checked={appearance.pointerCursors}
              onChange={(event) => patch({ pointerCursors: event.target.checked })}
            />
          </SettingsRow>

          <SettingsRow
            label="字体平滑"
            meta="在高分屏上开启更细腻的灰度抗锯齿渲染"
            searchId="appearance.fontSmoothing"
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={appearance.fontSmoothing}
              aria-label="字体平滑"
              className={SWITCH_BASE}
              checked={appearance.fontSmoothing}
              onChange={(event) => patch({ fontSmoothing: event.target.checked })}
            />
          </SettingsRow>

          <SettingsRow
            label="减少动效"
            meta="降低页面过渡动画，并暂停角色与资源装备循环微动效"
            searchId="appearance.reducedMotion"
          >
            <SettingsSegmented
              ariaLabel="减少动效"
              value={appearance.reducedMotion}
              options={REDUCED_MOTION_OPTIONS}
              onChange={(reducedMotion) => patch({ reducedMotion })}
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
              onPatchVariant={(key, value) =>
                patch(key === "dark" ? { darkTheme: value } : { lightTheme: value })
              }
              codeFonts={codeFonts}
            />

            <ThemeLibrary
              key={String(loading)}
              appearance={appearance}
              update={update}
              saving={saving}
              onError={setThemeError}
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
