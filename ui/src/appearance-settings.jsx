import { InlineSelect } from "./inline-select";
import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Download,
  LoaderCircle,
  Monitor,
  Moon,
  Sun,
  Upload,
  RotateCcw,
  CircleCheck,
  TriangleAlert,
  CircleX,
} from "lucide-react";
import { native, nativeAvailable } from "./api";
import { useAppearance } from "./appearance";
import { isLinux } from "./platform.mjs";
import { AnimatedDisclosure, AnimatedPill, LayoutGroup } from "./motion";
import {
  colorGroups,
  colorTokens,
  terminalColorGroups,
  terminalTheme,
  customThemeLimit,
  themeFileLimit,
  parseThemeDocument,
  themeDocument,
  validateThemeName,
  sameTheme,
  presets,
  presetNames,
  presetInfo,
  presetGroups,
  themeCatalog,
  applyThemePreset,
  systemUIFont,
  systemCodeFont,
  themeVariables,
} from "./appearance-state.mjs";

const codeFontSuggestions = ["JetBrains Mono", "SF Mono", "Menlo", "Monaco"];
const linuxCodeFontSuggestions = [
  "Sarasa Mono SC",
  "Noto Sans Mono CJK SC",
  "Noto Sans Mono",
  "JetBrains Mono",
  "Ubuntu Mono",
  "DejaVu Sans Mono",
];

async function installedLinuxCodeFonts() {
  const results = await Promise.all(
    linuxCodeFontSuggestions.map(async (name) => {
      try {
        await new FontFace(name, `local("${name}")`).load();
        return name;
      } catch {
        return null;
      }
    }),
  );
  return results.filter(Boolean);
}

function SettingRow({ label, description, children }) {
  return (
    <div className="appearance-row">
      <div>
        <span>{label}</span>
        {description && <p>{description}</p>}
      </div>
      <div className="appearance-control">{children}</div>
    </div>
  );
}

function FontSizeInput({ label, value, min, max = 20, onChange }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <div className="font-size-control">
      <input
        aria-label={label}
        type="number"
        min={min}
        max={max}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          const number = Number(event.target.value);
          if (Number.isInteger(number) && number >= min && number <= max)
            onChange(number);
        }}
        onBlur={() => setText(String(value))}
      />
      <span>px</span>
    </div>
  );
}

function ColorField({ label, value, onChange, onReset }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const invalid = !/^#[0-9a-fA-F]{6}$/.test(text);
  const commit = () => {
    if (!invalid && text !== value) onChange(text.toLowerCase());
  };
  return (
    <div className="theme-color-field">
      <span>{label.replace(/^(浅色|深色)主题(终端)?/, "")}</span>
      <div className="theme-color-value">
        <input
          type="color"
          aria-label={label + "取色"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <input
          type="text"
          aria-label={label}
          aria-invalid={invalid}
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
            className="icon-button"
            aria-label={label + "恢复自动"}
            title="恢复自动颜色"
            onClick={onReset}
          >
            <RotateCcw size={12} />
          </button>
        )}
      </div>
      {invalid && (
        <small className="theme-color-error">请输入 # 加六位十六进制颜色</small>
      )}
    </div>
  );
}

function ThemePresetStrip({
  variant,
  value,
  active,
  selected,
  onSelect,
  onChange,
}) {
  const label = variant === "light" ? "浅色主题" : "深色主题";
  const Icon = variant === "light" ? Sun : Moon;
  const options = presets[variant];
  const vars = themeVariables(value, variant);
  return (
    <div className={`theme-preset-row ${selected ? "selected" : ""}`}>
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        className="theme-variant-tab"
        onClick={onSelect}
      >
        <Icon size={13} />
        <span>{label}</span>
        {active && <small className="theme-active-badge">生效</small>}
      </button>
      <div className="theme-preset-picker">
        <InlineSelect
          aria-label={label + "预设"}
          value={value.preset}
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
      <div
        className="theme-status-preview"
        aria-label={label + "状态配色预览"}
        style={{ background: value.surface }}
      >
        <span style={{ color: vars["--success"] }}>
          <CircleCheck size={11} />
          成功
        </span>
        <span style={{ color: vars["--warning"] }}>
          <TriangleAlert size={11} />
          警告
        </span>
        <span style={{ color: vars["--danger"] }}>
          <CircleX size={11} />
          错误
        </span>
      </div>
    </div>
  );
}

function ThemeCard({
  appearance,
  activeVariant,
  selectedVariant,
  onSelectVariant,
  onPatchVariant,
  codeFonts,
}) {
  const [advanced, setAdvanced] = useState(false);
  const variant = selectedVariant;
  const value = appearance[variant + "Theme"];
  const label = variant === "light" ? "浅色主题" : "深色主题";
  const onChange = (next) => onPatchVariant(variant, next);
  const patch = (delta) => onChange({ ...value, preset: "custom", ...delta });
  const vars = themeVariables(value, variant);
  const terminal = terminalTheme(value, variant);
  const setColor = (field, key, color) => {
    const next = { ...value[field] };
    if (color === undefined) delete next[key];
    else next[key] = color;
    patch({ [field]: next });
  };
  return (
    <section
      className={`appearance-theme-card ${activeVariant === variant ? "current" : ""}`}
      aria-label="配色方案编辑器"
    >
      <div className="theme-card-top" role="tablist" aria-label="编辑配色模式">
        {["light", "dark"].map((key) => (
          <ThemePresetStrip
            key={key}
            variant={key}
            value={appearance[key + "Theme"]}
            active={activeVariant === key}
            selected={selectedVariant === key}
            onSelect={() => onSelectVariant(key)}
            onChange={(next) => onPatchVariant(key, next)}
          />
        ))}
      </div>

      <div className="theme-overview-row">
        <div
          className="theme-miniature"
          aria-hidden="true"
          style={{ ...vars, background: value.surface, color: value.ink }}
        >
          <div className="mini-sidebar" style={{ background: vars["--sidebar"] }}>
            <i />
            <i />
            <i />
          </div>
          <div className="mini-content">
            <span style={{ background: vars["--strong"] }} />
            <span />
            <div
              style={{ borderColor: vars["--line"], background: vars["--input"] }}
            >
              <i />
              <b style={{ background: value.accent }} />
            </div>
          </div>
        </div>
        <div className="theme-preset-summary">
          <div className="theme-editing-caption">
            <strong>正在调整：{label}</strong>
          </div>
          <p>
            {presetInfo[value.preset]?.description ||
              "自定义配色，可另存为主题以便下次复用。"}
          </p>
        </div>
      </div>

      <div className="theme-base-colors">
        {[
          ["accent", "强调色"],
          ["surface", "背景"],
          ["ink", "文字"],
        ].map(([key, name]) => (
          <ColorField
            key={key}
            label={label + name}
            value={value[key]}
            onChange={(color) => {
              const presetColors = presets[variant]?.[value.preset]?.colors;
              if (key === "accent" && presetColors && value.colors) {
                const nextColors = { ...value.colors };
                for (const derived of ["focus", "link", "selection"]) {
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
        className="theme-customize"
        onClick={() => setAdvanced(!advanced)}
        aria-expanded={advanced}
      >
        <span>自定义高级颜色与字体（{label}）</span>
        <ChevronDown size={13} className={advanced ? "rotated" : ""} />
      </button>
      <AnimatedDisclosure open={advanced}>
        <div className="theme-options">
          <p className="theme-options-hint">
            未单独指定的元素颜色随基础三色自动派生。
          </p>
          {colorGroups.map((group) => (
            <details className="theme-color-group" key={group.label}>
              <summary>{group.label}</summary>
              {group.entries.map(([key, name]) => (
                <ColorField
                  key={key}
                  label={label + name}
                  value={vars[colorTokens[key]]}
                  onChange={(color) => setColor("colors", key, color)}
                  onReset={
                    value.colors?.[key]
                      ? () => setColor("colors", key)
                      : undefined
                  }
                />
              ))}
            </details>
          ))}
          {terminalColorGroups.map((group) => (
            <details className="theme-color-group" key={group.label}>
              <summary>{group.label}</summary>
              {group.entries.map(([key, name]) => (
                <ColorField
                  key={key}
                  label={label + "终端" + name}
                  value={terminal[key]}
                  onChange={(color) => setColor("terminal", key, color)}
                  onReset={
                    value.terminal?.[key]
                      ? () => setColor("terminal", key)
                      : undefined
                  }
                />
              ))}
            </details>
          ))}
          <div
            className="theme-terminal-preview"
            style={{
              background: terminal.background,
              color: terminal.foreground,
            }}
            aria-label={label + "终端预览"}
          >
            <span style={{ color: terminal.green }}>~/ladybox</span> ${" "}
            <span style={{ color: terminal.blue }}>claude</span> --resume
            <i style={{ background: terminal.cursor }} />
          </div>
          <button
            type="button"
            className="theme-reset-colors"
            disabled={
              !Object.keys(value.colors || {}).length &&
              !Object.keys(value.terminal || {}).length
            }
            onClick={() => patch({ colors: {}, terminal: {} })}
          >
            <RotateCcw size={12} />
            恢复全部自动颜色
          </button>
          <div className="theme-advanced-grid">
            <label>
              <span>对比度 <output>{value.contrast}</output></span>
              <input
                aria-label={label + "对比度"}
                type="range"
                min="0"
                max="100"
                value={value.contrast}
                onChange={(e) => patch({ contrast: Number(e.target.value) })}
              />
            </label>
            <label>
              界面字体
              <InlineSelect
                editable
                aria-label={label + "界面字体"}
                value={value.fonts.ui}
                placeholder="系统默认"
                onValueChange={(next) =>
                  patch({ fonts: { ...value.fonts, ui: next } })
                }
              >
                <option value="system-ui" />
                <option value="PingFang SC" />
                <option value="Helvetica Neue" />
                <option value="Arial" />
              </InlineSelect>
            </label>
            <label>
              代码字体
              <InlineSelect
                editable
                aria-label={label + "代码字体"}
                value={value.fonts.code}
                placeholder="系统等宽字体"
                onValueChange={(next) =>
                  patch({ fonts: { ...value.fonts, code: next } })
                }
              >
                {codeFonts.map((name) => (
                  <option key={name} value={name} />
                ))}
              </InlineSelect>
            </label>
          </div>
          <label className="appearance-switch">
            <span>半透明侧栏</span>
            <input
              type="checkbox"
              role="switch"
              aria-label={label + "半透明侧栏"}
              checked={!value.opaqueWindows}
              onChange={(e) => patch({ opaqueWindows: !e.target.checked })}
            />
          </label>
        </div>
      </AnimatedDisclosure>
    </section>
  );
}

function ThemeLibrary({ appearance, update, saving, onError }) {
  const themes = appearance.customThemes;
  const matching = themes.find((item) => sameTheme(item, appearance));
  const [selectedId, setSelectedId] = useState(matching?.id || "");
  const [name, setName] = useState(matching?.name || "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const input = useRef(null);
  const selected = themes.find((item) => item.id === selectedId);
  const current = selected || matching;
  const dirty = current && !sameTheme(current, appearance);
  const run = async (task) => {
    setBusy(true);
    setNotice("");
    onError("");
    try {
      await task();
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const apply = (item) => {
    setSelectedId(item.id);
    setName(item.name);
    setNotice("");
    onError("");
    void update((previous) => ({
      ...previous,
      lightTheme: structuredClone(item.lightTheme),
      darkTheme: structuredClone(item.darkTheme),
    }));
  };
  const save = (replace) =>
    run(async () => {
      const title = validateThemeName(name);
      if (!replace && themes.length >= customThemeLimit)
        throw new Error("最多保存 50 个自定义主题，请先删除不需要的主题");
      const document = themeDocument(title, appearance);
      const item = {
        id: replace ? current.id : crypto.randomUUID(),
        name: title,
        lightTheme: document.lightTheme,
        darkTheme: document.darkTheme,
      };
      if (
        await update((previous) => ({
          ...previous,
          customThemes: replace
            ? previous.customThemes.map((old) =>
                old.id === item.id ? item : old,
              )
            : [...previous.customThemes, item],
        }))
      ) {
        setSelectedId(item.id);
        setName(title);
        setNotice("主题已保存");
      }
    });
  const importText = async (text) => {
    const document = parseThemeDocument(text);
    if (themes.length >= customThemeLimit)
      throw new Error("最多保存 50 个自定义主题，请先删除不需要的主题");
    const item = {
      id: crypto.randomUUID(),
      name: document.name,
      lightTheme: document.lightTheme,
      darkTheme: document.darkTheme,
    };
    if (
      await update((previous) => ({
        ...previous,
        lightTheme: item.lightTheme,
        darkTheme: item.darkTheme,
        customThemes: [...previous.customThemes, item],
      }))
    ) {
      setSelectedId(item.id);
      setName(item.name);
      setNotice("主题已导入并应用");
    }
  };
  const importFile = () => {
    if (!nativeAvailable()) {
      input.current.click();
      return;
    }
    void run(async () => {
      const text = await native("importTheme");
      if (text) await importText(text);
    });
  };
  const exportFile = () =>
    run(async () => {
      const title = name.trim() || matching?.name || "我的主题";
      const text =
        JSON.stringify(themeDocument(title, appearance), null, 2) + "\n";
      const filename =
        title
          .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
          .replace(/[. ]+$/, "")
          .slice(0, 80) + ".cage-theme.json";
      if (nativeAvailable()) {
        if (await native("exportTheme", { text, filename }))
          setNotice("主题已导出");
      } else {
        const url = URL.createObjectURL(
          new Blob([text], { type: "application/json" }),
        );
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
    <section className="theme-library" aria-label="我的主题">
      <div className="theme-library-heading">
        <div>
          <h4>我的主题</h4>
          <p>保存当前浅/深色组合，或导入导出 JSON 主题包。</p>
        </div>
        <div className="theme-file-actions">
          <button type="button" disabled={busy || saving} onClick={importFile}>
            <Upload size={13} />
            导入主题
          </button>
          <button type="button" disabled={busy} onClick={exportFile}>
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
          if (file)
            void run(async () => {
              if (file.size > themeFileLimit)
                throw new Error("主题文件不能超过 256 KB");
              await importText(await file.text());
            });
        }}
      />
      <div className="theme-library-fields">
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
          {themes.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
              {item.id === current?.id && dirty ? " · 已修改" : ""}
            </option>
          ))}
        </InlineSelect>
        <input
          aria-label="主题名称"
          placeholder="为当前配色命名"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
        />
        <button
          type="button"
          disabled={busy || saving || !name.trim()}
          onClick={() => save(false)}
        >
          另存为主题
        </button>
      </div>
      {current && (
        <div className="theme-library-manage">
          <span>
            {dirty ? "当前配色有未保存修改" : "与已保存主题一致"}
          </span>
          {dirty && (
            <button type="button" disabled={busy || saving} onClick={() => apply(current)}>
              恢复已保存配色
            </button>
          )}
          <button
            type="button"
            disabled={busy || saving || !name.trim()}
            onClick={() => save(true)}
          >
            更新此主题
          </button>
          <button
            type="button"
            disabled={busy || saving}
            onClick={() =>
              run(async () => {
                if (!confirm(`删除主题“${current.name}”？当前配色会保留。`))
                  return;
                if (
                  await update((previous) => ({
                    ...previous,
                    customThemes: previous.customThemes.filter(
                      (item) => item.id !== current.id,
                    ),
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
        <p className="theme-library-notice" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}

export function AppearanceSettings() {
  const { appearance, theme, variant, loading, saving, error, update, retry } =
    useAppearance();
  const [codeFonts, setCodeFonts] = useState(isLinux ? [] : codeFontSuggestions);
  const [editingVariant, setEditingVariant] = useState(variant);
  const [themeError, setThemeError] = useState("");
  useEffect(() => {
    setEditingVariant(variant);
  }, [variant]);
  useEffect(() => {
    if (isLinux) void installedLinuxCodeFonts().then(setCodeFonts);
  }, []);
  const patch = (delta) => update((previous) => ({ ...previous, ...delta }));
  return (
    <div className="appearance-settings">
      <div className="section-title">
        <h3>外观</h3>
        <p>更改自动保存并即时生效。</p>
      </div>
      <fieldset disabled={loading} className="appearance-fields">
        <SettingRow
          label="外观模式"
          description="跟随系统，或固定使用浅色、深色主题。"
        >
          <LayoutGroup id="appearance-mode-group">
            <div className="appearance-mode" role="group" aria-label="主题模式">
              {[
                ["light", "浅色", Sun],
                ["dark", "深色", Moon],
                ["system", "跟随系统", Monitor],
              ].map(([mode, label, Icon]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={appearance.mode === mode}
                  onClick={() => patch({ mode })}
                >
                  {appearance.mode === mode && (
                    <AnimatedPill
                      layoutId="appearance-mode-pill"
                      className="motion-pill motion-pill--surface"
                    />
                  )}
                  <Icon size={13} />
                  {label}
                </button>
              ))}
            </div>
          </LayoutGroup>
        </SettingRow>

        <div className="theme-card-single">
          <ThemeCard
            appearance={appearance}
            activeVariant={variant}
            selectedVariant={editingVariant}
            onSelectVariant={setEditingVariant}
            onPatchVariant={(key, value) => patch({ [key + "Theme"]: value })}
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
          <div className="error-message" role="alert">
            {themeError}
          </div>
        )}

        <h4>字体与尺度</h4>
        <SettingRow
          label="界面字号"
          description="导航、标签与设置界面的基准字号（推荐 13px）。"
        >
          <FontSizeInput
            label="界面字号"
            value={appearance.uiFontSize}
            min={12}
            max={18}
            onChange={(value) => patch({ uiFontSize: value })}
          />
        </SettingRow>
        <SettingRow
          label="代码字号"
          description="内置终端与代码视图的等宽字号（推荐 12px）。"
        >
          <FontSizeInput
            label="代码字号"
            value={appearance.codeFontSize}
            min={10}
            max={22}
            onChange={(value) => patch({ codeFontSize: value })}
          />
        </SettingRow>
        <div
          className="appearance-sample"
          style={{ fontFamily: theme.fonts.ui || systemUIFont }}
        >
          <span>紧凑清爽的工作台，专注核心开发任务。</span>
          <code
            style={{
              fontFamily: theme.fonts.code || systemCodeFont,
              fontSize: appearance.codeFontSize,
            }}
          >
            const workspace = "Lady Box";
          </code>
        </div>

        <h4>显示与交互</h4>
        <SettingRow
          label="使用指针光标"
          description="悬停在按钮等可交互控件上时显示手形。"
        >
          <label className="appearance-switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="使用指针光标"
              checked={appearance.pointerCursors}
              onChange={(e) => patch({ pointerCursors: e.target.checked })}
            />
          </label>
        </SettingRow>
        <SettingRow label="字体平滑">
          <label className="appearance-switch">
            <input
              type="checkbox"
              role="switch"
              aria-label="字体平滑"
              checked={appearance.fontSmoothing}
              onChange={(e) => patch({ fontSmoothing: e.target.checked })}
            />
          </label>
        </SettingRow>
        <SettingRow label="减少动态效果">
          <InlineSelect
            aria-label="减少动态效果"
            value={appearance.reducedMotion}
            onValueChange={(next) => patch({ reducedMotion: next })}
          >
            <option value="system">跟随系统</option>
            <option value="on">开启</option>
            <option value="off">关闭</option>
          </InlineSelect>
        </SettingRow>
      </fieldset>

      <div className="appearance-save-state" role="status">
        {saving ? (
          <>
            <LoaderCircle size={12} className="spin" />
            正在保存…
          </>
        ) : error ? (
          <>
            <span>未保存</span>
            <button className="text-button" onClick={retry}>
              重试保存
            </button>
          </>
        ) : (
          <>
            <Check size={13} />
            更改自动保存，即时生效
          </>
        )}
      </div>
      {error && (
        <div className="error-message" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
