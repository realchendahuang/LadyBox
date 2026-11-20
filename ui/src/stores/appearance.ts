import { create } from "zustand";
import {
  type AppearanceConfig,
  defaultAppearance,
  normalizeAppearance,
  type ThemeConfig,
  type ThemeVariant,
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

export function applyAppearanceToDocument(
  appearance: AppearanceConfig,
  systemDark: boolean,
  systemReduced: boolean,
  doc: Document | undefined = globalThis.document,
): { variant: ThemeVariant; variables: Record<string, string>; payload: NativeAppearancePayload } {
  const variant = getEffectiveVariant(appearance, systemDark);
  const theme = variant === "dark" ? appearance.darkTheme : appearance.lightTheme;
  const variables = themeVariables(theme, variant);
  const payload: NativeAppearancePayload = {
    mode: appearance.mode,
    variant,
    background: variables["--sidebar"] ?? theme.surface,
    foreground: variables["--sidebar-ink"] ?? theme.ink,
    translucent: !theme.opaqueWindows,
  };

  if (doc?.documentElement) {
    const root = doc.documentElement;
    for (const [key, value] of Object.entries(variables)) {
      root.style.setProperty(key, value);
    }
    root.style.setProperty("--ui-font-size", `${appearance.uiFontSize}px`);
    root.style.setProperty("--code-font-size", `${appearance.codeFontSize}px`);
    root.style.setProperty("--control-cursor", appearance.pointerCursors ? "pointer" : "default");
    root.dataset.theme = variant;
    root.dataset.translucent = String(!theme.opaqueWindows);
    root.dataset.fontSmoothing = String(appearance.fontSmoothing);
    root.dataset.reducedMotion = String(
      appearance.reducedMotion === "on" || (appearance.reducedMotion === "system" && systemReduced),
    );
    root.style.colorScheme = variant;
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
    set({ appearance: normalizeAppearance(next) });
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
      set({ appearance: normalized, loading: false, error: "" });
      try {
        globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(value));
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
