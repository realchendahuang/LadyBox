import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { Search, X } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ToneButton,
  ToneGlass,
  ToneInput,
  ToneKbd,
  useCageCloseModal,
  useModalStack,
  useToneBasePortal,
} from "../../components/tone";
import { isKeyboardModality } from "../../focus-modality";
import { isImeComposing } from "../../panel-helpers";
import { primaryModifier } from "../../platform";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import {
  filterSettingsSearchItems,
  matchesSettingsSearchQuery,
  SETTINGS_SEARCH_ENTRIES,
  SETTINGS_SEARCH_ITEMS,
  type SettingsCatalogItem,
  type SettingsSearchEntry,
  type SettingsSearchSelection,
  VNC_ONLY_SETTINGS,
} from "./settingsCatalog";

export {
  filterSettingsSearchItems,
  matchesSettingsSearchQuery,
  SETTINGS_SEARCH_ENTRIES,
  SETTINGS_SEARCH_ITEMS,
  type SettingsCatalogItem,
  type SettingsSearchEntry,
  type SettingsSearchSelection,
  VNC_ONLY_SETTINGS,
};

const DIALOG_FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]),button:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])';

function getDialogFocusables(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return [...container.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR)].filter(
    (node) => !node.closest('[hidden], [aria-hidden="true"]'),
  );
}

export interface SettingsSearchProps {
  onSelect: (result: SettingsSearchSelection) => void;
  hostNativeBrowser?: boolean;
  globalPaletteActive?: boolean;
}

/** Command search trigger and dialog for jumping across settings sections and rows. */
export const SettingsSearch = memo(function SettingsSearch({
  onSelect,
  hostNativeBrowser = false,
  globalPaletteActive = false,
}: SettingsSearchProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const portal = useToneBasePortal();

  const results = useMemo(
    () => filterSettingsSearchItems(query, { hostNativeBrowser }),
    [hostNativeBrowser, query],
  );

  useNativeOverlayMask(open);

  const openDialog = useCallback(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : triggerRef.current;
    skipFocusRestoreRef.current = false;
    setActiveIndex(0);
    setOpen(true);
  }, []);

  const closeDialog = useCallback((restoreFocus = true) => {
    skipFocusRestoreRef.current = !restoreFocus;
    setOpen(false);
  }, []);

  const handleStackClose = useCallback(() => {
    closeDialog(true);
  }, [closeDialog]);
  const { isTop, zIndex } = useModalStack(open, handleStackClose, "modal");
  useCageCloseModal(open, isTop, handleStackClose);

  useEffect(() => {
    if (globalPaletteActive) return undefined;
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        primaryModifier(event) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (open) {
          closeDialog(true);
        } else {
          openDialog();
        }
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown, true);
    return () => window.removeEventListener("keydown", onGlobalKeyDown, true);
  }, [globalPaletteActive, open, openDialog, closeDialog]);

  useLayoutEffect(() => {
    if (!open) return;
    inputRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
      if (!skipFocusRestoreRef.current && isKeyboardModality()) {
        const prev = previousFocusRef.current;
        if (prev?.isConnected) {
          prev.focus();
        }
      }
      previousFocusRef.current = null;
      skipFocusRestoreRef.current = false;
      return;
    }
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    const onOutsideMouseDown = (event: MouseEvent) => {
      if (dialogRef.current && !dialogRef.current.contains(event.target as Node)) {
        closeDialog(false);
      }
    };
    const onOpenKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeDialog(true);
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        if (
          [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].at(-1) !==
          dialogRef.current
        ) {
          return;
        }
        const nodes = getDialogFocusables(dialogRef.current);
        if (!nodes.length) {
          event.preventDefault();
          dialogRef.current.focus();
          return;
        }
        const index =
          document.activeElement instanceof HTMLElement
            ? nodes.indexOf(document.activeElement)
            : -1;
        if (event.shiftKey && index <= 0) {
          event.preventDefault();
          nodes.at(-1)?.focus();
        } else if (!event.shiftKey && (index === nodes.length - 1 || index < 0)) {
          event.preventDefault();
          nodes[0]?.focus();
        }
      }
    };
    document.addEventListener("mousedown", onOutsideMouseDown);
    window.addEventListener("keydown", onOpenKeyDown, true);
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener("mousedown", onOutsideMouseDown);
      window.removeEventListener("keydown", onOpenKeyDown, true);
    };
  }, [open, closeDialog]);

  useEffect(() => {
    if (!open || results.length === 0) return;
    const activeItem = listRef.current?.querySelector<HTMLElement>(
      `[data-settings-search-index="${activeIndex}"]`,
    );
    activeItem?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, results.length]);

  const pick = (entry: SettingsSearchEntry | undefined) => {
    if (!entry) return;
    closeDialog(false);
    onSelect({ section: entry.section, setting: entry.setting });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || isImeComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeDialog(true);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (results.length ? (prev + 1) % results.length : 0));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (results.length ? (prev - 1 + results.length) % results.length : 0));
      return;
    }
    if (event.key === "Home" && results.length) {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End" && results.length) {
      event.preventDefault();
      setActiveIndex(results.length - 1);
      return;
    }
    if (event.key === "Enter" && results[activeIndex]) {
      event.preventDefault();
      pick(results[activeIndex]);
    }
  };

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <ToneButton
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="sm"
        data-testid="settings-search-open"
        aria-label="搜索设置"
        className="h-9 w-full justify-between rounded-full border-0 border-transparent bg-[var(--tone-bg-subtle)] px-3.5 text-left text-[13px] font-normal text-[var(--tone-ink-muted)] shadow-none hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
        onClick={openDialog}
      >
        <span className="flex min-w-0 items-center gap-2">
          <Search
            size={14}
            strokeWidth={1.5}
            className="shrink-0 text-[var(--tone-ink-faint)]"
            aria-hidden="true"
          />
          <span className="truncate">搜索设置</span>
        </span>
        <ToneKbd>⌘K</ToneKbd>
      </ToneButton>

      <BaseDialog.Root
        open={open}
        modal={false}
        disablePointerDismissal
        onOpenChange={(_next, details) => {
          details.cancel();
        }}
      >
        <BaseDialog.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as CSSProperties),
            }}
          >
            <BaseDialog.Viewport
              data-macos-no-drag="true"
              style={zIndex > 50 ? { zIndex } : undefined}
              className="tone-modal-scrim macos-titlebar-no-drag tone-overscroll-contain fixed inset-0 z-tone-modal flex items-start justify-center bg-[var(--tone-scrim)] px-4 pt-[14vh]"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) {
                  closeDialog(false);
                }
              }}
            >
              <BaseDialog.Popup
                ref={dialogRef}
                initialFocus={false}
                finalFocus={false}
                data-slot="dialog"
                aria-modal="true"
                aria-label="搜索设置"
                data-testid="settings-search-dialog"
                render={
                  <ToneGlass
                    as="div"
                    tier="floating"
                    preset="dialog"
                    rounded="xl"
                    className="w-full max-w-[540px] overflow-visible !rounded-[28px] border-[var(--tone-border-strong)] shadow-[var(--tone-shadow-lg)]"
                  />
                }
              >
                <div className="relative z-10 overflow-hidden rounded-[inherit]">
                  <div className="relative flex h-12 items-center border-b border-[var(--tone-border)] px-4">
                    <Search
                      size={15}
                      strokeWidth={1.5}
                      className="mr-3 shrink-0 text-[var(--tone-ink-muted)]"
                      aria-hidden="true"
                    />
                    <ToneInput
                      ref={inputRef}
                      type="search"
                      size="sm"
                      surface="ghost"
                      data-slot="search-input"
                      value={query}
                      aria-label="搜索设置"
                      placeholder="搜索设置…"
                      data-testid="settings-search-input"
                      wrapperClassName="min-w-0 flex-1"
                      className="h-8 border-0 bg-transparent px-1 text-sm shadow-none hover:bg-transparent focus:border-transparent focus:bg-transparent focus:shadow-none focus-visible:shadow-[var(--tone-shadow-focus)] [&::-webkit-search-cancel-button]:appearance-none"
                      onChange={(event) => {
                        setQuery(event.target.value);
                        setActiveIndex(0);
                      }}
                      onKeyDown={handleKeyDown}
                    />
                    {query && (
                      <ToneButton
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="清空搜索"
                        data-testid="settings-search-clear"
                        className="size-6 rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)]"
                        onClick={() => {
                          setQuery("");
                          setActiveIndex(0);
                          inputRef.current?.focus();
                        }}
                      >
                        <X size={13} strokeWidth={1.5} aria-hidden="true" />
                      </ToneButton>
                    )}
                  </div>

                  <div
                    ref={listRef}
                    role="listbox"
                    aria-label="搜索结果"
                    className="tone-scrollbar flex max-h-[52vh] flex-col gap-0.5 overflow-x-hidden overflow-y-auto p-2"
                  >
                    {results.length === 0 ? (
                      <p
                        role="status"
                        data-testid="settings-search-empty"
                        className="m-0 py-10 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]"
                      >
                        未找到相关设置
                      </p>
                    ) : (
                      results.map((entry, index) => {
                        const active = index === activeIndex;
                        const key = entry.setting ?? `section:${entry.section}`;
                        return (
                          <ToneButton
                            key={key}
                            type="button"
                            variant="ghost"
                            size="sm"
                            role="option"
                            aria-selected={active}
                            data-settings-search-index={index}
                            data-settings-search-result={entry.setting ?? entry.section}
                            className={`tone-menu-item h-auto min-h-[36px] w-full justify-between gap-3 rounded-[var(--tone-radius-md)] border-0 px-3 py-2 text-left font-normal ${
                              active
                                ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)]"
                                : "bg-transparent text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                            }`}
                            onMouseEnter={() => setActiveIndex(index)}
                            onClick={() => pick(entry)}
                          >
                            <span className="min-w-0 truncate text-[13.5px] font-medium">
                              {entry.label}
                            </span>
                            <span className="shrink-0 text-xs text-[var(--tone-ink-muted)]">
                              {entry.setting ? entry.sectionLabel : "设置分类"}
                            </span>
                          </ToneButton>
                        );
                      })
                    )}
                  </div>
                </div>
              </BaseDialog.Popup>
            </BaseDialog.Viewport>
          </div>
        </BaseDialog.Portal>
      </BaseDialog.Root>
    </>
  );
});
