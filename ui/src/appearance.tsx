import { useQuery } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { queryKeys } from "./api/query-client";
import type { AppearanceConfig, ThemeConfig, ThemeVariant } from "./appearance-state";
import { useActiveQueryClient } from "./panel-helpers";
import {
  type AppearanceUpdater,
  applyAppearanceToDocument,
  getActiveTheme,
  getEffectiveVariant,
  useAppearanceStore,
} from "./stores";

export {
  GLASS_CLARITY_OPTIONS,
  TONE_ACCENT_OPTIONS,
  TONE_DENSITY_OPTIONS,
  TONE_GLASS_CLARITY_OPTIONS,
  TONE_SURFACE_OPTIONS,
  type ToneAccentPreset,
  type ToneDensity,
  type ToneGlassClarity,
  type ToneSurfaceMode,
} from "./appearance-state";

export interface AppearanceContextValue {
  appearance: AppearanceConfig;
  theme: ThemeConfig;
  variant: ThemeVariant;
  loading: boolean;
  saving: boolean;
  error: string;
  update: (next: AppearanceUpdater) => Promise<boolean>;
  retry: () => Promise<boolean>;
}

const AppearanceContext = createContext<AppearanceContextValue | null>(null);

const saveAppearance = async (next: AppearanceConfig): Promise<unknown> =>
  unwrapApi(apiClient.POST("/api/appearance", { body: next as never }), "/appearance", "POST");

function useAppearanceState(): AppearanceContextValue {
  const activeQueryClient = useActiveQueryClient();
  const appearance = useAppearanceStore((state) => state.appearance);
  const systemDark = useAppearanceStore((state) => state.systemDark);
  const loading = useAppearanceStore((state) => state.loading);
  const saving = useAppearanceStore((state) => state.saving);
  const error = useAppearanceStore((state) => state.error);

  const variant = getEffectiveVariant(appearance, systemDark);
  const theme = getActiveTheme(appearance, systemDark);

  const update = useCallback(
    async (next: AppearanceUpdater): Promise<boolean> => {
      const ok = await useAppearanceStore.getState().update(next, saveAppearance);
      if (ok) {
        activeQueryClient.setQueryData(
          queryKeys.appearance(),
          useAppearanceStore.getState().appearance,
        );
      }
      return ok;
    },
    [activeQueryClient],
  );

  const retry = useCallback(async (): Promise<boolean> => {
    const ok = await useAppearanceStore.getState().retry(saveAppearance);
    if (ok) {
      activeQueryClient.setQueryData(
        queryKeys.appearance(),
        useAppearanceStore.getState().appearance,
      );
    }
    return ok;
  }, [activeQueryClient]);

  return { appearance, theme, variant, loading, saving, error, update, retry };
}

/** Reads the active appearance context, falling back to the global Zustand store. */
export function useAppearance(): AppearanceContextValue {
  const ctx = useContext(AppearanceContext);
  const storeValue = useAppearanceState();
  return ctx ?? storeValue;
}

export interface AppearanceProviderProps {
  children: ReactNode;
}

/** Hydrates appearance preferences, subscribes to OS theme changes, and applies CSS tokens. */
export function AppearanceProvider({ children }: AppearanceProviderProps) {
  const activeQueryClient = useActiveQueryClient();
  const [sessionReady, setSessionReady] = useState<boolean>(() => !globalThis.location?.hash);

  useEffect(() => {
    if (sessionReady) return undefined;
    const onReady = () => setSessionReady(true);
    window.addEventListener("cage-session-ready", onReady, { once: true });
    return () => window.removeEventListener("cage-session-ready", onReady);
  }, [sessionReady]);

  useEffect(() => useAppearanceStore.getState().initMediaListeners(), []);

  const appearanceQuery = useQuery<Partial<AppearanceConfig>>(
    {
      queryKey: queryKeys.appearance(),
      enabled: sessionReady,
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/appearance", { signal }),
          "/appearance",
          "GET",
        )) as Partial<AppearanceConfig>,
      staleTime: 60_000,
    },
    activeQueryClient,
  );

  useEffect(() => {
    if (appearanceQuery.data) {
      void useAppearanceStore
        .getState()
        .load(async () => appearanceQuery.data as Partial<AppearanceConfig>);
    } else if (appearanceQuery.error) {
      const message =
        appearanceQuery.error instanceof Error
          ? appearanceQuery.error.message
          : String(appearanceQuery.error);
      useAppearanceStore.setState({ error: message, loading: false });
    } else if (appearanceQuery.isFetched) {
      useAppearanceStore.setState({ loading: false });
    }
  }, [appearanceQuery.data, appearanceQuery.error, appearanceQuery.isFetched]);

  const value = useAppearanceState();
  const systemReduced = useAppearanceStore((state) => state.systemReduced);
  const systemDark = useAppearanceStore((state) => state.systemDark);

  useEffect(() => {
    const { payload } = applyAppearanceToDocument(
      value.appearance,
      systemDark,
      systemReduced,
      document,
    );
    if (nativeAvailable()) {
      void native("appearance", payload as unknown as Record<string, unknown>)
        .then(() => {
          if (typeof globalThis.matchMedia === "function") {
            const matchedDark = globalThis.matchMedia("(prefers-color-scheme: dark)").matches;
            if (useAppearanceStore.getState().systemDark !== matchedDark) {
              useAppearanceStore.getState().setSystemDark(matchedDark);
            }
          }
        })
        .catch(() => {
          useAppearanceStore
            .getState()
            .setError("外观已应用到工作台，原生窗口未能同步，请重新打开 LadyBox。");
        });
    }
  }, [value.appearance, systemDark, systemReduced]);

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}
