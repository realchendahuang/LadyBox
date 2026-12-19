import { create } from "zustand";
import {
  type AppearanceConfig,
  defaultAppearance,
  isHighContrastTheme,
  normalizeAppearance,
  normalizeToneAccent,
  normalizeToneDensity,
  normalizeToneSurface,
  resolveClaudeFontFamily,
  type ThemeConfig,
  type ThemeVariant,
  type ToneSurfaceMode,
  themeVariables,
} from "../appearance-state";

const STORAGE_KEY = "cage-appearance";

function readInitialAppearance(): AppearanceConfig {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return defaultAppearance;
    return normalizeAppearance(JSON.parse(raw) as Partial<AppearanceConfig>);
  } catch {
    return defaultAppearance;
  }
}

function queryMatches(query: string): boolean {
  if (typeof globalThis.matchMedia !== "function") return false;
  return globalThis.matchMedia(query).matches;
}

export function getEffectiveVariant(
  appearance: AppearanceConfig,
  systemDark: boolean,
): ThemeVariant {
  return appearance.mode === "system" ? (systemDark ? "dark" : "light") : appearance.mode;
}

export function getActiveTheme(appearance: AppearanceConfig, systemDark: boolean): ThemeConfig {
  const variant = getEffectiveVariant(appearance, systemDark);
  return variant === "dark" ? appearance.darkTheme : appearance.lightTheme;
}

export interface NativeAppearancePayload {
  mode: AppearanceConfig["mode"];
  variant: ThemeVariant;
  background: string;
  foreground: string;
  translucent: boolean;
}

interface ThemeSwitchState {
  signature: string;
  appliedKeys: Set<string>;
  lastConfigMotion?: string;
  lastWrittenMotion?: string;
  raf1?: number;
  raf2?: number;
  fallbackTimer?: ReturnType<typeof setTimeout>;
}

const documentThemeSwitchState = new WeakMap<Document, ThemeSwitchState>();
let motionApplyIntent: "passive" | "explicit" | null = null;

function cancelPendingSwitchCleanup(win: Window | null, state: ThemeSwitchState | undefined): void {
  if (!state) return;
  if (state.raf1 !== undefined) win?.cancelAnimationFrame?.(state.raf1);
  if (state.raf2 !== undefined) win?.cancelAnimationFrame?.(state.raf2);
  if (state.fallbackTimer !== undefined) clearTimeout(state.fallbackTimer);
  state.raf1 = undefined;
  state.raf2 = undefined;
  state.fallbackTimer = undefined;
}

function buildThemeSignature(
  variant: ThemeVariant,
  theme: ThemeConfig,
  appearance: Pick<AppearanceConfig, "dhAccent" | "dhSurface">,
): string {
  return JSON.stringify([
    variant,
    theme.preset,
    theme.surface,
    theme.ink,
    theme.accent,
    theme.contrast,
    theme.opaqueWindows,
    theme.colors,
    normalizeToneAccent(appearance.dhAccent),
    normalizeToneSurface(appearance.dhSurface),
  ]);
}

export function applyAppearanceToDocument(
  appearance: AppearanceConfig,
  systemDark: boolean,
  systemReduced: boolean,
  doc: Document | undefined = globalThis.document,
): { variant: ThemeVariant; variables: Record<string, string>; payload: NativeAppearancePayload } {
  const variant = getEffectiveVariant(appearance, systemDark);
  const theme = variant === "dark" ? appearance.darkTheme : appearance.lightTheme;
  const variables = themeVariables(theme, variant, {
    dhAccent: appearance.dhAccent,
    dhRadius: appearance.dhRadius,
    dhDensity: appearance.dhDensity,
    dhSurface: appearance.dhSurface,
    dhMotion: appearance.dhMotion,
    glassClarity: appearance.glassClarity,
  });
  const highContrast = isHighContrastTheme(theme);
  const translucent = !theme.opaqueWindows && !highContrast;
  const payload: NativeAppearancePayload = {
    mode: appearance.mode,
    variant,
    background: variables["--sidebar"] ?? theme.surface,
    foreground: variables["--sidebar-ink"] ?? theme.ink,
    translucent,
  };

  if (doc?.documentElement) {
    const root = doc.documentElement;
    const nextSignature = buildThemeSignature(variant, theme, appearance);
    const prevState = documentThemeSwitchState.get(doc);
    const isThemeSwitch = Boolean(prevState && prevState.signature !== nextSignature);
    const win = doc.defaultView;

    if (isThemeSwitch) {
      cancelPendingSwitchCleanup(win, prevState);
      if (root.dataset.themeSwitching !== "true") {
        root.dataset.themeSwitching = "true";
      }
    }

    const nextKeys = new Set(Object.keys(variables));
    if (prevState?.appliedKeys) {
      for (const prevKey of prevState.appliedKeys) {
        if (!nextKeys.has(prevKey)) {
          root.style.removeProperty(prevKey);
        }
      }
    }
    for (const [key, value] of Object.entries(variables)) {
      if (root.style.getPropertyValue(key) !== value) {
        root.style.setProperty(key, value);
      }
    }
    if (!("--tone-canvas-base" in variables)) {
      root.style.removeProperty("--tone-canvas-base");
    }
    const uiFontSize = `${appearance.uiFontSize}px`;
    if (root.style.getPropertyValue("--ui-font-size") !== uiFontSize) {
      root.style.setProperty("--ui-font-size", uiFontSize);
    }
    if (root.style.getPropertyValue("--tone-ui-font-size") !== uiFontSize) {
      root.style.setProperty("--tone-ui-font-size", uiFontSize);
    }
    if (appearance.uiFontSize >= 13 && appearance.uiFontSize <= 16) {
      root.dataset.toneFontSize = String(appearance.uiFontSize);
    } else {
      delete root.dataset.toneFontSize;
    }
    const codeFontSize = `${appearance.codeFontSize}px`;
    if (root.style.getPropertyValue("--code-font-size") !== codeFontSize) {
      root.style.setProperty("--code-font-size", codeFontSize);
    }
    const claudeFontSize = `${appearance.claudeFontSize}px`;
    if (root.style.getPropertyValue("--claude-font-size") !== claudeFontSize) {
      root.style.setProperty("--claude-font-size", claudeFontSize);
    }
    const claudeFontFamily = resolveClaudeFontFamily(theme.fonts?.claude, theme.fonts?.ui);
    if (root.style.getPropertyValue("--claude-font-family") !== claudeFontFamily) {
      root.style.setProperty("--claude-font-family", claudeFontFamily);
    }
    const controlCursor = appearance.pointerCursors ? "pointer" : "default";
    if (root.style.getPropertyValue("--control-cursor") !== controlCursor) {
      root.style.setProperty("--control-cursor", controlCursor);
    }
    const resolvedAccent = normalizeToneAccent(appearance.dhAccent);
    const resolvedDensity = normalizeToneDensity(appearance.dhDensity);
    const resolvedSurface: ToneSurfaceMode =
      !translucent || normalizeToneSurface(appearance.dhSurface) === "solid" ? "solid" : "glass";
    const resolvedMotion = appearance.dhMotion ?? "crisp";
    const motionIntent = motionApplyIntent;
    motionApplyIntent = null;
    const isExplicitMotionChange =
      motionIntent === "explicit" ||
      (motionIntent !== "passive" &&
        prevState?.lastConfigMotion !== undefined &&
        prevState.lastConfigMotion !== resolvedMotion);
    // Preserve an externally forced `data-tone-motion="instant"` attribute (e.g., motion audit
    // harness) during passive hydration or non-motion re-renders; explicit user motion updates
    // still take effect immediately.
    const externallyForcedInstant =
      root.dataset.toneMotion === "instant" &&
      prevState?.lastWrittenMotion !== "instant" &&
      !isExplicitMotionChange;
    const nextWrittenMotion = externallyForcedInstant
      ? prevState?.lastWrittenMotion
      : resolvedMotion;
    root.dataset.theme = variant;
    root.dataset.toneMode = variant;
    root.classList.toggle("dark", variant === "dark");
    root.dataset.toneAccent = resolvedAccent;
    root.dataset.toneRadius = appearance.dhRadius;
    root.dataset.toneDensity = resolvedDensity;
    root.dataset.toneSurface = resolvedSurface;
    if (!externallyForcedInstant) {
      root.dataset.toneMotion = resolvedMotion;
    }
    root.dataset.toneGlassClarity = appearance.glassClarity ?? "regular";
    root.dataset.highContrast = String(highContrast);
    root.dataset.translucent = String(translucent);
    root.dataset.fontSmoothing = String(appearance.fontSmoothing);
    root.dataset.reducedMotion = String(
      appearance.reducedMotion === "on" || (appearance.reducedMotion === "system" && systemReduced),
    );
    const nativeWin = win as
      | (Window & {
          cageNativeIMEAvailable?: boolean;
          cageNativeVibrancy?: boolean;
          ladyboxBrowser?: { available?: boolean };
        })
      | null;
    if (
      nativeWin?.cageNativeIMEAvailable ||
      nativeWin?.cageNativeVibrancy ||
      nativeWin?.ladyboxBrowser?.available
    ) {
      root.dataset.nativeVibrancy = "true";
    }
    root.style.colorScheme = variant;

    if (!prevState) {
      documentThemeSwitchState.set(doc, {
        signature: nextSignature,
        appliedKeys: nextKeys,
        lastConfigMotion: resolvedMotion,
        lastWrittenMotion: nextWrittenMotion,
      });
    } else if (isThemeSwitch) {
      const nextState: ThemeSwitchState = {
        signature: nextSignature,
        appliedKeys: nextKeys,
        lastConfigMotion: resolvedMotion,
        lastWrittenMotion: nextWrittenMotion,
      };
      documentThemeSwitchState.set(doc, nextState);

      const finishSwitch = () => {
        if (documentThemeSwitchState.get(doc) !== nextState) return;
        cancelPendingSwitchCleanup(win, nextState);
        delete root.dataset.themeSwitching;
      };

      // Wait two animation frames so the paint cycle settles under `transition: none`
      // without forcing a synchronous layout reflow on every color-picker frame.
      if (typeof win?.requestAnimationFrame === "function") {
        nextState.raf1 = win.requestAnimationFrame(() => {
          nextState.raf1 = undefined;
          if (documentThemeSwitchState.get(doc) !== nextState) return;
          nextState.raf2 = win.requestAnimationFrame(() => {
            nextState.raf2 = undefined;
            finishSwitch();
          });
        });
        // Safety fallback in case rAF is throttled while the window is hidden/occluded.
        nextState.fallbackTimer = setTimeout(finishSwitch, 250);
      } else {
        delete root.dataset.themeSwitching;
      }
    } else if (
      prevState.raf1 === undefined &&
      prevState.raf2 === undefined &&
      prevState.fallbackTimer === undefined
    ) {
      prevState.appliedKeys = nextKeys;
      prevState.lastConfigMotion = resolvedMotion;
      prevState.lastWrittenMotion = nextWrittenMotion;
      // Preserve in-flight cleanup state on same-signature re-renders; otherwise clear any stray flag.
      delete root.dataset.themeSwitching;
    } else {
      prevState.appliedKeys = nextKeys;
      prevState.lastConfigMotion = resolvedMotion;
      prevState.lastWrittenMotion = nextWrittenMotion;
    }
  }

  return { variant, variables, payload };
}

export type AppearanceUpdater =
  | Partial<AppearanceConfig>
  | AppearanceConfig
  | ((current: AppearanceConfig) => AppearanceConfig);

export interface AppearanceTransport {
  fetchAppearance: () => Promise<Partial<AppearanceConfig>>;
  saveAppearance: (next: AppearanceConfig) => Promise<unknown>;
  syncNative?: (payload: NativeAppearancePayload) => Promise<unknown>;
}

export interface AppearanceStoreState {
  appearance: AppearanceConfig;
  systemDark: boolean;
  systemReduced: boolean;
  loading: boolean;
  saving: boolean;
  error: string;
  setAppearance: (next: Partial<AppearanceConfig> | AppearanceConfig) => void;
  setSystemDark: (dark: boolean) => void;
  setSystemReduced: (reduced: boolean) => void;
  setError: (error: string) => void;
  load: (fetcher?: () => Promise<Partial<AppearanceConfig>>) => Promise<void>;
  update: (
    next: AppearanceUpdater,
    saver?: (config: AppearanceConfig) => Promise<unknown>,
  ) => Promise<boolean>;
  retry: (saver?: (config: AppearanceConfig) => Promise<unknown>) => Promise<boolean>;
  initMediaListeners: () => () => void;
  reset: () => void;
}

let updateRevision = 0;
let updateQueue: Promise<boolean> = Promise.resolve(true);

export const useAppearanceStore = create<AppearanceStoreState>()((set, get) => ({
  appearance: readInitialAppearance(),
  systemDark: queryMatches("(prefers-color-scheme: dark)"),
  systemReduced: queryMatches("(prefers-reduced-motion: reduce)"),
  loading: true,
  saving: false,
  error: "",

  setAppearance: (next) => {
    const current = get().appearance;
    const normalized = normalizeAppearance(next);
    if (normalized.dhMotion !== current.dhMotion) {
      motionApplyIntent = "explicit";
    }
    set({ appearance: normalized });
  },

  setSystemDark: (systemDark) => set({ systemDark }),
  setSystemReduced: (systemReduced) => set({ systemReduced }),
  setError: (error) => set({ error }),

  load: async (fetcher) => {
    if (!fetcher) {
      set({ loading: false });
      return;
    }
    try {
      const value = await fetcher();
      const normalized = normalizeAppearance(value);
      motionApplyIntent = "passive";
      set({ appearance: normalized, loading: false, error: "" });
      try {
        globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(normalized));
      } catch {
        // Persistence is best-effort when browser storage is full.
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ error: message, loading: false });
    }
  },

  update: (next, saver) => {
    const current = get().appearance;
    const resolved =
      typeof next === "function"
        ? normalizeAppearance(next(current))
        : normalizeAppearance({ ...current, ...next });
    const explicitMotionUpdate =
      resolved.dhMotion !== current.dhMotion ||
      (typeof next === "object" &&
        next !== null &&
        next !== current &&
        "dhMotion" in next &&
        next.dhMotion !== undefined);
    if (explicitMotionUpdate) {
      motionApplyIntent = "explicit";
    }
    set({ appearance: resolved, saving: true, error: "" });
    const revision = ++updateRevision;

    if (!saver) {
      try {
        globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(resolved));
      } catch {
        // Ignore storage write error when saving locally only.
      }
      set({ saving: false });
      return Promise.resolve(true);
    }

    updateQueue = updateQueue
      .catch(() => false)
      .then(async () => {
        if (revision !== updateRevision) return false;
        try {
          await saver(resolved);
          try {
            globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(resolved));
          } catch {
            // Best effort local cache update.
          }
          if (revision === updateRevision) set({ saving: false });
          return true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (revision === updateRevision) {
            set({ error: message, saving: false });
          }
          return false;
        }
      });

    return updateQueue;
  },

  retry: (saver) => get().update(get().appearance, saver),

  initMediaListeners: () => {
    if (typeof globalThis.matchMedia !== "function") return () => {};
    const darkQuery = globalThis.matchMedia("(prefers-color-scheme: dark)");
    const reducedQuery = globalThis.matchMedia("(prefers-reduced-motion: reduce)");
    const onDark = () => set({ systemDark: darkQuery.matches });
    const onReduced = () => set({ systemReduced: reducedQuery.matches });
    set({ systemDark: darkQuery.matches, systemReduced: reducedQuery.matches });
    darkQuery.addEventListener("change", onDark);
    reducedQuery.addEventListener("change", onReduced);
    return () => {
      darkQuery.removeEventListener("change", onDark);
      reducedQuery.removeEventListener("change", onReduced);
    };
  },

  reset: () => {
    updateRevision = 0;
    updateQueue = Promise.resolve(true);
    motionApplyIntent = null;
    if (globalThis.document) {
      documentThemeSwitchState.delete(globalThis.document);
    }
    set({
      appearance: defaultAppearance,
      systemDark: queryMatches("(prefers-color-scheme: dark)"),
      systemReduced: queryMatches("(prefers-reduced-motion: reduce)"),
      loading: true,
      saving: false,
      error: "",
    });
  },
}));
