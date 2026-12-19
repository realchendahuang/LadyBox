import { Download, MoreHorizontal, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { native, nativeAvailable } from "../../api";
import {
  type AppearanceConfig,
  type CustomThemeEntry,
  customThemeLimit,
  parseThemeDocument,
  presets,
  sameTheme,
  themeDocument,
  themeFileLimit,
  validateThemeName,
} from "../../appearance-state";
import {
  ToneButton,
  ToneDialog,
  ToneDropdownMenu,
  ToneFileDropzone,
  ToneInput,
  ToneSelect,
} from "../../components/tone";
import { isImeComposing } from "../../panel-helpers";
import type { AppearanceUpdater } from "../../stores";

const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Sanitizes a theme title into a safe `.ladybox-theme.json` export filename. */
export function safeThemeExportFilename(rawTitle: string): string {
  const stripBidiAndControlRe = /[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip invalid filename control characters when exporting theme JSON
  const sanitizeRe = /[<>:"/\\|?*\x00-\x1f]/g;
  const base = rawTitle
    .replace(stripBidiAndControlRe, "")
    .trim()
    .replace(sanitizeRe, "_")
    .slice(0, 80)
    .replace(/^[\s.]+|[\s.]+$/g, "");
  const safeBase =
    base && !/^_+$/.test(base) && !WINDOWS_RESERVED_BASENAME_RE.test(base) ? base : "ladybox-theme";
  return `${safeBase}.ladybox-theme.json`;
}

function getThemeEntryKey(item: CustomThemeEntry, index: number): string {
  return item.id?.trim() ? item.id.trim() : `__missing_id_${index}`;
}

function ensureThemeEntryIds(entries: readonly CustomThemeEntry[]): CustomThemeEntry[] {
  const seen = new Set<string>();
  return entries.map((entry) => {
    const existing = entry.id?.trim() || "";
    const id = existing && !seen.has(existing) ? existing : crypto.randomUUID();
    seen.add(id);
    return existing === id ? entry : { ...entry, id };
  });
}

export interface ThemeLibraryProps {
  appearance: AppearanceConfig;
  update: (next: AppearanceUpdater) => Promise<boolean>;
  saving: boolean;
  onError: (error: string) => void;
  presetSwitchToken?: number;
}

/** Manages saved custom theme presets, JSON theme import/export, and lifecycle actions. */
export function ThemeLibrary({
  appearance,
  update,
  saving,
  onError,
  presetSwitchToken = 0,
}: ThemeLibraryProps) {
  const themes = appearance.customThemes;
  const matchingIndex = themes.findIndex((item) => sameTheme(item, appearance));
  const matching = matchingIndex >= 0 ? themes[matchingIndex] : undefined;
  const matchingKey = matching ? getThemeEntryKey(matching, matchingIndex) : "";
  const [selectedKey, setSelectedKey] = useState(matchingKey);
  const [name, setName] = useState(matching?.name || "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [pendingDelete, setPendingDelete] = useState<{
    item: CustomThemeEntry;
    index: number;
  } | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [importError, setImportError] = useState("");
  const lastPresetSwitchTokenRef = useRef(presetSwitchToken);
  const lastPresetsRef = useRef({
    light: appearance.lightTheme.preset,
    dark: appearance.darkTheme.preset,
  });

  const selectedIndex = selectedKey
    ? themes.findIndex((item, index) => getThemeEntryKey(item, index) === selectedKey)
    : -1;
  const selected = selectedIndex >= 0 ? themes[selectedIndex] : undefined;
  const currentIndex = selectedIndex >= 0 ? selectedIndex : matchingIndex;
  const current = selected || matching;
  const currentKey = current && currentIndex >= 0 ? getThemeEntryKey(current, currentIndex) : "";
  const dirty = Boolean(current && !sameTheme(current, appearance));

  useEffect(() => {
    const tokenChanged = presetSwitchToken !== lastPresetSwitchTokenRef.current;
    lastPresetSwitchTokenRef.current = presetSwitchToken;

    const lightPreset = appearance.lightTheme.preset;
    const darkPreset = appearance.darkTheme.preset;
    const switchedToBuiltInPreset =
      (lightPreset !== lastPresetsRef.current.light &&
        lightPreset !== "custom" &&
        Boolean(presets.light[lightPreset])) ||
      (darkPreset !== lastPresetsRef.current.dark &&
        darkPreset !== "custom" &&
        Boolean(presets.dark[darkPreset]));
    lastPresetsRef.current = { light: lightPreset, dark: darkPreset };

    if (!tokenChanged && !switchedToBuiltInPreset) return;
    if (!tokenChanged && selected && sameTheme(selected, appearance)) return;
    setSelectedKey(matchingKey);
    setName(matching?.name || "");
    setNotice("");
  }, [presetSwitchToken, appearance, selected, matching, matchingKey]);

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

  const apply = (item: CustomThemeEntry, index: number) => {
    setSelectedKey(getThemeEntryKey(item, index));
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
      const existingId = current?.id?.trim() || "";
      const item: CustomThemeEntry = {
        id: replace ? existingId || crypto.randomUUID() : crypto.randomUUID(),
        name: title,
        lightTheme: doc.lightTheme,
        darkTheme: doc.darkTheme,
      };
      if (
        await update((previous) => {
          if (!replace) {
            return {
              ...previous,
              customThemes: ensureThemeEntryIds([...previous.customThemes, item]),
            };
          }
          let targetIdx = existingId
            ? previous.customThemes.findIndex((old) => old.id?.trim() === existingId)
            : -1;
          if (targetIdx < 0 && currentIndex >= 0 && currentIndex < previous.customThemes.length) {
            targetIdx = currentIndex;
          }
          const nextList =
            targetIdx >= 0
              ? previous.customThemes.map((old, index) => (index === targetIdx ? item : old))
              : [...previous.customThemes, item];
          return {
            ...previous,
            customThemes: ensureThemeEntryIds(nextList),
          };
        })
      ) {
        setSelectedKey(item.id || "");
        setName(title);
        setNotice("主题已保存");
      }
    });

  const confirmDelete = () => {
    const target = pendingDelete;
    if (!target) return;
    setPendingDelete(null);
    void run(async () => {
      const targetId = target.item.id?.trim() || "";
      if (
        await update((previous) => ({
          ...previous,
          customThemes: ensureThemeEntryIds(
            previous.customThemes.filter((item, index) =>
              targetId ? item.id?.trim() !== targetId : index !== target.index,
            ),
          ),
        }))
      ) {
        setSelectedKey("");
        setName("");
        setNotice("主题已删除，当前配色已保留");
      }
    });
  };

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
        customThemes: ensureThemeEntryIds([...previous.customThemes, item]),
      }))
    ) {
      setSelectedKey(item.id || "");
      setName(item.name);
      setNotice("主题已导入并应用");
    }
  };

  const importFile = () => {
    if (!nativeAvailable()) {
      setImportError("");
      setImportDialogOpen(true);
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
      const filename = safeThemeExportFilename(title);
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
    <section
      className="theme-library mt-4 border-t border-[var(--tone-border-subtle)] pt-4"
      aria-label="我的主题"
    >
      <div className="theme-library-heading mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="m-0 text-sm font-medium text-[var(--tone-ink)]">我的主题</h4>
        </div>
        <ToneDropdownMenu
          align="end"
          mobileTitle="主题文件操作"
          trigger={
            <ToneButton
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="更多主题操作"
              title="导入或导出主题文件"
              disabled={busy}
            >
              <MoreHorizontal size={14} strokeWidth={1.5} aria-hidden="true" />
            </ToneButton>
          }
          items={[
            {
              id: "import-theme",
              label: "导入主题",
              icon: <Upload size={13} strokeWidth={1.5} aria-hidden="true" />,
              disabled: busy || saving,
              onSelect: importFile,
            },
            {
              id: "export-theme",
              label: "导出主题",
              icon: <Download size={13} strokeWidth={1.5} aria-hidden="true" />,
              disabled: busy,
              onSelect: () => {
                void exportFile();
              },
            },
          ]}
        />
      </div>
      <div className="theme-library-fields grid grid-cols-1 gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
        <ToneSelect
          size="sm"
          mobileSheet={false}
          ariaLabel="已保存的主题"
          value={currentKey}
          placeholder={themes.length ? "选择已保存的主题" : "尚无自定义主题"}
          disabled={busy || saving}
          options={themes.map((item, index) => {
            const key = getThemeEntryKey(item, index);
            return {
              value: key,
              label: `${item.name}${key === currentKey && dirty ? " · 已修改" : ""}`,
            };
          })}
          onValueChange={(next) => {
            const idx = themes.findIndex((theme, index) => getThemeEntryKey(theme, index) === next);
            const item = idx >= 0 ? themes[idx] : undefined;
            if (item) apply(item, idx);
          }}
        />
        <ToneInput
          size="sm"
          aria-label="主题名称"
          placeholder="主题名称"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || isImeComposing(e)) return;
            if (e.key === "Enter" && name.trim() && !busy && !saving) {
              e.preventDefault();
              void save(false);
            }
          }}
        />
        <ToneButton
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy || saving || !name.trim()}
          onClick={() => save(false)}
        >
          另存为主题
        </ToneButton>
      </div>
      {current && (
        <div className="group theme-library-manage mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
          {dirty && (
            <span className="min-w-[120px] flex-1 text-xs text-[var(--tone-ink-muted)]">
              当前配色有未保存修改
            </span>
          )}
          {dirty && (
            <ToneButton
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy || saving}
              onClick={() => apply(current, currentIndex)}
            >
              恢复已保存配色
            </ToneButton>
          )}
          <ToneButton
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy || saving || !name.trim()}
            onClick={() => save(true)}
          >
            更新此主题
          </ToneButton>
          <ToneButton
            type="button"
            size="xs"
            variant="ghost"
            className="whitespace-nowrap text-danger opacity-80 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-danger hover:enabled:opacity-100"
            disabled={busy || saving}
            onClick={() => setPendingDelete({ item: current, index: currentIndex })}
          >
            删除
          </ToneButton>
        </div>
      )}
      {notice && (
        <p
          className="theme-library-notice mt-2.5 mb-0 text-[length:var(--tone-text-caption)] text-[var(--tone-success-ink)]"
          role="status"
        >
          {notice}
        </p>
      )}
      <ToneDialog
        open={importDialogOpen}
        onOpenChange={(nextOpen) => {
          setImportDialogOpen(nextOpen);
          if (!nextOpen) setImportError("");
        }}
        title="导入主题文件"
        maxWidth="sm"
      >
        <ToneFileDropzone
          files={[]}
          accept=".json,.ladybox-theme.json,.cage-theme.json,application/json"
          maxSizeBytes={themeFileLimit}
          multiple={false}
          disabled={busy || saving}
          error={importError || undefined}
          locale="zh"
          hint="支持 .ladybox-theme.json / .json（最大 256 KB）"
          onRemoveFile={() => {}}
          onReject={(rejected) => {
            const first = rejected[0];
            if (!first) return;
            if (first.reason === "maxSize") {
              setImportError("主题文件不能超过 256 KB");
            } else {
              setImportError("请选择 .json 主题配置文件");
            }
          }}
          onFilesSelected={(files) => {
            const file = files[0];
            if (!file) return;
            setImportError("");
            void run(async () => {
              if (file.size > themeFileLimit) {
                setImportError("主题文件不能超过 256 KB");
                throw new Error("主题文件不能超过 256 KB");
              }
              await importText(await file.text());
              setImportDialogOpen(false);
            });
          }}
        />
      </ToneDialog>
      <ToneDialog
        open={Boolean(pendingDelete)}
        title="删除自定义主题"
        maxWidth="sm"
        onClose={() => setPendingDelete(null)}
        footer={
          <>
            <ToneButton
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setPendingDelete(null)}
            >
              取消
            </ToneButton>
            <ToneButton type="button" size="sm" variant="destructive" onClick={confirmDelete}>
              删除主题
            </ToneButton>
          </>
        }
      >
        {pendingDelete && (
          <div className="modal-body tn-prose-cjk">
            <p className="m-0 text-sm text-[var(--tone-ink)]">
              确定删除「{pendingDelete.item.name}」吗？
            </p>
          </div>
        )}
      </ToneDialog>
    </section>
  );
}
