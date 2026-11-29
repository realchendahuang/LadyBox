import { Download, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { native, nativeAvailable } from "../../api";
import {
  type AppearanceConfig,
  type CustomThemeEntry,
  customThemeLimit,
  parseThemeDocument,
  sameTheme,
  themeDocument,
  themeFileLimit,
  validateThemeName,
} from "../../appearance-state";
import { InlineSelect } from "../../inline-select";
import { BTN_BASE, CARD_SURFACE, INPUT_BASE } from "../../panel-helpers";
import type { AppearanceUpdater } from "../../stores";

export interface ThemeLibraryProps {
  appearance: AppearanceConfig;
  update: (next: AppearanceUpdater) => Promise<boolean>;
  saving: boolean;
  onError: (error: string) => void;
}

/** Manages saved custom theme presets, JSON theme import/export, and lifecycle actions. */
export function ThemeLibrary({ appearance, update, saving, onError }: ThemeLibraryProps) {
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
          <h4 className="m-0 text-base font-medium text-strong">我的主题</h4>
        </div>
        <div className="theme-file-actions flex gap-1.5">
          <button
            type="button"
            className={`${BTN_BASE} whitespace-nowrap`}
            disabled={busy || saving}
            onClick={importFile}
          >
            <Upload size={13} strokeWidth={1.65} />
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
