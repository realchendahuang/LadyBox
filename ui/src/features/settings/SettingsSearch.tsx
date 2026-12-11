import { Search, X } from "lucide-react";
import { type AnimationPlaybackControlsWithThen, animate as animateElement } from "motion";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ToneGlass, ToneKbd, TonePortal } from "../../components/tone";
import { isKeyboardModality } from "../../focus-modality";
import { isReducedMotionActive, MOTION_EASE } from "../../motion";
import { isImeComposing, MODAL_SCRIM } from "../../panel-helpers";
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
export function SettingsSearch({
  onSelect,
  hostNativeBrowser = false,
  globalPaletteActive = false,
}: SettingsSearchProps) {
  const [open, setOpen] = useState(false);
  const [rendered, setRendered] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const animControlsRef = useRef<AnimationPlaybackControlsWithThen[]>([]);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const results = useMemo(
    () => filterSettingsSearchItems(query, { hostNativeBrowser }),
    [hostNativeBrowser, query],
  );

  const shouldMount = open || rendered;
  useNativeOverlayMask(shouldMount);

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
    clearTimeout(exitTimerRef.current);
    for (const control of animControlsRef.current) control.stop();
    animControlsRef.current = [];

    if (open) {
      setRendered(true);
      if (scrimRef.current) scrimRef.current.style.opacity = "";
      if (dialogRef.current) {
        dialogRef.current.style.opacity = "";
        dialogRef.current.style.transform = "";
      }
      inputRef.current?.focus({ preventScroll: true });
      return undefined;
    }

    if (!rendered) return undefined;
    if (isReducedMotionActive("user") || (!scrimRef.current && !dialogRef.current)) {
      setRendered(false);
      return undefined;
    }

    const controls: AnimationPlaybackControlsWithThen[] = [];
    if (scrimRef.current) {
      controls.push(
        animateElement(scrimRef.current, { opacity: 0 }, { duration: 0.11, ease: MOTION_EASE }),
      );
    }
    if (dialogRef.current) {
      controls.push(
        animateElement(
          dialogRef.current,
          { opacity: 0, y: -4, scale: 0.985 },
          { duration: 0.11, ease: MOTION_EASE },
        ),
      );
    }
    animControlsRef.current = controls;
    exitTimerRef.current = setTimeout(() => setRendered(false), 130);
    Promise.all(controls.map((control) => control.finished))
      .then(() => {
        if (animControlsRef.current === controls) {
          clearTimeout(exitTimerRef.current);
          setRendered(false);
        }
      })
      .catch(() => {});

    return () => {
      clearTimeout(exitTimerRef.current);
      for (const control of controls) control.stop();
    };
  }, [open, rendered]);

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
    const onCloseModal = () => {
      if (
        [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].at(-1) ===
        dialogRef.current
      ) {
        closeDialog(true);
      }
    };
    document.addEventListener("mousedown", onOutsideMouseDown);
    document.addEventListener("cage-close-modal", onCloseModal);
    window.addEventListener("keydown", onOpenKeyDown, true);
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener("mousedown", onOutsideMouseDown);
      document.removeEventListener("cage-close-modal", onCloseModal);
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
      <button
        ref={triggerRef}
        type="button"
        data-no-press="true"
        data-testid="settings-search-open"
        aria-label="搜索设置"
        className="tone-focus tone-pressable flex h-9 w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-2 rounded-full border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] px-3.5 text-left text-[13px] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] focus-visible:border-[var(--tone-accent)]"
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
      </button>

      {shouldMount && (
        <TonePortal>
          <div
            ref={scrimRef}
            aria-hidden={!open || undefined}
            data-macos-no-drag="true"
            className={`${MODAL_SCRIM} macos-titlebar-no-drag tone-overscroll-contain fixed inset-0 z-[var(--tone-z-modal)] flex items-start justify-center px-4 pt-[14vh] ${
              open ? "" : "pointer-events-none"
            }`.trim()}
          >
            <ToneGlass
              ref={dialogRef}
              as="section"
              tier="floating"
              preset="dialog"
              rounded="2xl"
              role="dialog"
              aria-modal="true"
              aria-label="搜索设置"
              data-testid={open ? "settings-search-dialog" : undefined}
              className="w-full max-w-[540px] overflow-visible !rounded-[28px] border-[var(--tone-border-strong)] shadow-[var(--tone-shadow-lg)]"
            >
              <div className="relative z-10 overflow-hidden rounded-[inherit]">
                <div className="relative flex h-12 items-center border-b border-[var(--tone-border)] px-4">
                  <Search
                    size={15}
                    strokeWidth={1.5}
                    className="mr-3 shrink-0 text-[var(--tone-ink-muted)]"
                    aria-hidden="true"
                  />
                  <input
                    ref={inputRef}
                    type="search"
                    value={query}
                    aria-label="搜索设置"
                    placeholder="搜索设置…"
                    data-testid={open ? "settings-search-input" : undefined}
                    className="h-full min-w-0 flex-1 border-0 bg-transparent text-sm text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-faint)] focus-visible:outline-none [&::-webkit-search-cancel-button]:appearance-none"
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setActiveIndex(0);
                    }}
                    onKeyDown={handleKeyDown}
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      data-testid={open ? "settings-search-clear" : undefined}
                      className="tone-focus inline-flex size-6 items-center justify-center rounded-[var(--tone-radius-xs)] border-0 bg-transparent text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                      onClick={() => {
                        setQuery("");
                        setActiveIndex(0);
                        inputRef.current?.focus();
                      }}
                    >
                      <X size={13} strokeWidth={1.5} aria-hidden="true" />
                    </button>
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
                      data-testid={open ? "settings-search-empty" : undefined}
                      className="m-0 py-10 text-center text-xs text-[var(--tone-ink-muted)]"
                    >
                      未找到相关设置
                    </p>
                  ) : (
                    results.map((entry, index) => {
                      const active = index === activeIndex;
                      const key = entry.setting ?? `section:${entry.section}`;
                      return (
                        <button
                          key={key}
                          type="button"
                          data-no-press="true"
                          role="option"
                          aria-selected={active}
                          data-settings-search-index={index}
                          data-settings-search-result={entry.setting ?? entry.section}
                          className={`tone-focus flex w-full cursor-[var(--control-cursor,pointer)] items-center justify-between gap-3 rounded-[var(--tone-radius-md)] border-0 px-3 py-2 text-left transition-colors duration-[var(--tone-dur-instant)] ${
                            active
                              ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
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
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </ToneGlass>
          </div>
        </TonePortal>
      )}
    </>
  );
}
