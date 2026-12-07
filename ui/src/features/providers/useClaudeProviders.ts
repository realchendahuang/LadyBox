import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient, unwrapApi } from "../../api";
import { queryKeys } from "../../api/query-client";
import type { components } from "../../api/schema";
import { useActiveQueryClient } from "../../panel-helpers";
import { useIdeStore } from "../../stores/ide";
import type {
  ClaudeProviderActivateResponse,
  ClaudeProviderDraft,
  ClaudeProviderMutationResponse,
  ClaudeProviderRecord,
  ClaudeProviderSwitchModelResponse,
  ClaudeProvidersState,
  ClaudeProviderTestRequest,
  ClaudeProviderTestResult,
  ClaudeProviderUpsertRequest,
} from "./types";

type RawProvidersListResponse = Partial<components["schemas"]["ProvidersListResponse"]>;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeProvidersState(raw: RawProvidersListResponse | undefined): ClaudeProvidersState {
  return {
    active_mode: raw?.active_mode === "provider" ? "provider" : "subscription",
    active_provider_id: typeof raw?.active_provider_id === "string" ? raw.active_provider_id : "",
    bridge_running: Boolean(raw?.bridge_running),
    bridge_error: typeof raw?.bridge_error === "string" ? raw.bridge_error : "",
    providers: Array.isArray(raw?.providers) ? raw.providers : [],
    presets: Array.isArray(raw?.presets) ? raw.presets : [],
  };
}

export function buildProviderUpsertRequest(
  draft: ClaudeProviderDraft,
): ClaudeProviderUpsertRequest {
  return {
    preset_id: draft.preset_id || undefined,
    icon_key: draft.icon_key || undefined,
    name: draft.name,
    base_url: draft.base_url,
    api_key: draft.api_key || undefined,
    clear_api_key: draft.clear_api_key || undefined,
    auth_mode: draft.auth_mode,
    network_mode: draft.network_mode,
    default_model: draft.default_model || undefined,
    opus_model: draft.opus_model || undefined,
    sonnet_model: draft.sonnet_model || undefined,
    haiku_model: draft.haiku_model || undefined,
    small_fast_model: draft.small_fast_model || undefined,
    disable_nonessential_traffic: draft.disable_nonessential_traffic,
    ...(draft.extra_env !== undefined ? { extra_env: draft.extra_env } : {}),
    ...(draft.cached_models && draft.cached_models.length > 0
      ? { cached_models: draft.cached_models }
      : {}),
  };
}

export function buildProviderTestRequest(
  draft: ClaudeProviderDraft,
  providerId?: string,
): ClaudeProviderTestRequest {
  return {
    provider_id: providerId || undefined,
    base_url: draft.base_url,
    api_key: draft.api_key || undefined,
    clear_api_key: draft.clear_api_key || undefined,
    auth_mode: draft.auth_mode,
    network_mode: draft.network_mode,
    model: draft.default_model || undefined,
  };
}

export interface UseClaudeProvidersOptions {
  /** When false (proxy is configured/online), automatically clears stale offline activation warnings. */
  setupProxy?: boolean;
}

/**
 * Queries and mutates Claude Code custom model providers (`/api/providers*`).
 * Automatically invalidates IDE status & iframe pool when activation state changes.
 */
export function useClaudeProviders(enabled = true, options?: UseClaudeProvidersOptions) {
  const activeQueryClient = useActiveQueryClient();
  const [activationWarning, setActivationWarning] = useState("");
  const mountedRef = useRef(true);
  const savedTestAbortRef = useRef<Map<string, AbortController>>(new Map());
  const draftTestAbortRef = useRef<AbortController | null>(null);
  const setupProxyOption = options?.setupProxy;

  useEffect(() => {
    mountedRef.current = true;
    const savedControllers = savedTestAbortRef.current;
    return () => {
      mountedRef.current = false;
      for (const controller of savedControllers.values()) {
        controller.abort();
      }
      savedControllers.clear();
      draftTestAbortRef.current?.abort();
      draftTestAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (setupProxyOption === false) {
      setActivationWarning("");
    }
  }, [setupProxyOption]);

  const clearActivationWarning = useCallback(() => {
    setActivationWarning("");
  }, []);

  const listQuery = useQuery<ClaudeProvidersState>(
    {
      queryKey: queryKeys.providers.list(),
      enabled,
      staleTime: 10_000,
      queryFn: async ({ signal }) => {
        const raw = await unwrapApi(
          apiClient.GET("/api/providers", { signal }),
          "/providers",
          "GET",
        );
        return normalizeProvidersState(raw);
      },
    },
    activeQueryClient,
  );

  const syncAfterActivationChange = useCallback(async () => {
    useIdeStore.getState().invalidatePool();
    await Promise.all([
      activeQueryClient.invalidateQueries({ queryKey: queryKeys.providers.all() }),
      activeQueryClient.invalidateQueries({ queryKey: queryKeys.ide.all() }),
      activeQueryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() }),
    ]);
  }, [activeQueryClient]);

  const createMutation = useMutation<ClaudeProviderMutationResponse, Error, ClaudeProviderDraft>(
    {
      mutationFn: async (draft) =>
        unwrapApi(
          apiClient.POST("/api/providers", {
            body: buildProviderUpsertRequest(draft),
          }),
          "/providers",
          "POST",
        ),
      onSuccess: async () => {
        await activeQueryClient.invalidateQueries({ queryKey: queryKeys.providers.all() });
      },
    },
    activeQueryClient,
  );

  const updateMutation = useMutation<
    ClaudeProviderMutationResponse,
    Error,
    { id: string; draft: ClaudeProviderDraft }
  >(
    {
      mutationFn: async ({ id, draft }) =>
        unwrapApi(
          apiClient.PUT("/api/providers/{id}", {
            params: { path: { id } },
            body: buildProviderUpsertRequest(draft),
          }),
          `/providers/${encodeURIComponent(id)}`,
          "PUT",
        ),
      onSuccess: async (res) => {
        if (res?.bridge_restarted) {
          useIdeStore.getState().invalidatePool();
        }
        await Promise.all([
          activeQueryClient.invalidateQueries({ queryKey: queryKeys.providers.all() }),
          activeQueryClient.invalidateQueries({ queryKey: queryKeys.ide.all() }),
          activeQueryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() }),
        ]);
      },
    },
    activeQueryClient,
  );

  const deleteMutation = useMutation<void, Error, string>(
    {
      mutationFn: async (id) => {
        await unwrapApi(
          apiClient.DELETE("/api/providers/{id}", {
            params: { path: { id } },
          }),
          `/providers/${encodeURIComponent(id)}`,
          "DELETE",
        );
      },
      onSuccess: async () => {
        if (mountedRef.current) setActivationWarning("");
        await syncAfterActivationChange();
      },
    },
    activeQueryClient,
  );

  const activateMutation = useMutation<ClaudeProviderActivateResponse, Error, string>(
    {
      mutationFn: async (id) =>
        (await unwrapApi(
          apiClient.POST("/api/providers/{id}/activate", {
            params: { path: { id } },
          }),
          `/providers/${encodeURIComponent(id)}/activate`,
          "POST",
        )) as ClaudeProviderActivateResponse,
      onMutate: () => {
        if (mountedRef.current) setActivationWarning("");
      },
      onSuccess: async (res) => {
        const warning =
          typeof res?.warning === "string" && res.warning.trim()
            ? res.warning.trim()
            : res?.proxy_offline
              ? "当前处于离线或暂停外网状态，该供应商需经内置代理访问；配置并开启代理后请求才能连通。"
              : "";
        if (mountedRef.current) setActivationWarning(warning);
        await syncAfterActivationChange();
      },
    },
    activeQueryClient,
  );

  const deactivateMutation = useMutation<void, Error, void>(
    {
      mutationFn: async () => {
        await unwrapApi(
          apiClient.POST("/api/providers/deactivate"),
          "/providers/deactivate",
          "POST",
        );
      },
      onSuccess: async () => {
        if (mountedRef.current) setActivationWarning("");
        await syncAfterActivationChange();
      },
    },
    activeQueryClient,
  );

  // Zero-restart model hot-switch: updates HostBridge override & guest env WITHOUT invalidating IDE iframe pool.
  const switchModelMutation = useMutation<
    ClaudeProviderSwitchModelResponse,
    Error,
    { id: string; model: string }
  >(
    {
      mutationFn: async ({ id, model }) =>
        unwrapApi(
          apiClient.POST("/api/providers/{id}/model", {
            params: { path: { id } },
            body: { model },
          }),
          `/providers/${encodeURIComponent(id)}/model`,
          "POST",
        ),
      onSuccess: async () => {
        await Promise.all([
          activeQueryClient.invalidateQueries({ queryKey: queryKeys.providers.all() }),
          activeQueryClient.invalidateQueries({ queryKey: queryKeys.ide.status() }),
        ]);
      },
    },
    activeQueryClient,
  );

  const testSavedMutation = useMutation<
    ClaudeProviderTestResult,
    Error,
    { id: string; signal?: AbortSignal }
  >(
    {
      mutationFn: async ({ id, signal }) => {
        savedTestAbortRef.current.get(id)?.abort();
        const controller = new AbortController();
        savedTestAbortRef.current.set(id, controller);
        const onExternalAbort = () => controller.abort();
        if (signal) {
          if (signal.aborted) {
            controller.abort();
          } else {
            signal.addEventListener("abort", onExternalAbort, { once: true });
          }
        }
        try {
          return await unwrapApi(
            apiClient.POST("/api/providers/{id}/test", {
              params: { path: { id } },
              body: {},
              signal: controller.signal,
            }),
            `/providers/${encodeURIComponent(id)}/test`,
            "POST",
          );
        } finally {
          signal?.removeEventListener("abort", onExternalAbort);
          if (savedTestAbortRef.current.get(id) === controller) {
            savedTestAbortRef.current.delete(id);
          }
        }
      },
      onSuccess: async () => {
        if (!mountedRef.current) return;
        await activeQueryClient.invalidateQueries({ queryKey: queryKeys.providers.all() });
      },
    },
    activeQueryClient,
  );

  const testDraftMutation = useMutation<
    ClaudeProviderTestResult,
    Error,
    { draft: ClaudeProviderDraft; providerId?: string; signal?: AbortSignal }
  >(
    {
      mutationFn: async ({ draft, providerId, signal }) => {
        draftTestAbortRef.current?.abort();
        const controller = new AbortController();
        draftTestAbortRef.current = controller;
        const onExternalAbort = () => controller.abort();
        if (signal) {
          if (signal.aborted) {
            controller.abort();
          } else {
            signal.addEventListener("abort", onExternalAbort, { once: true });
          }
        }
        try {
          return await unwrapApi(
            apiClient.POST("/api/providers/test", {
              body: buildProviderTestRequest(draft, providerId),
              signal: controller.signal,
            }),
            "/providers/test",
            "POST",
          );
        } finally {
          signal?.removeEventListener("abort", onExternalAbort);
          if (draftTestAbortRef.current === controller) {
            draftTestAbortRef.current = null;
          }
        }
      },
    },
    activeQueryClient,
  );

  const { refetch: refetchList } = listQuery;
  const { mutateAsync: createMutateAsync } = createMutation;
  const { mutateAsync: updateMutateAsync } = updateMutation;
  const { mutateAsync: deleteMutateAsync } = deleteMutation;
  const { mutateAsync: activateMutateAsync } = activateMutation;
  const { mutateAsync: deactivateMutateAsync } = deactivateMutation;
  const { mutateAsync: switchModelMutateAsync } = switchModelMutation;
  const { mutateAsync: testSavedMutateAsync } = testSavedMutation;
  const { mutateAsync: testDraftMutateAsync } = testDraftMutation;

  const refresh = useCallback(async () => {
    await refetchList();
  }, [refetchList]);

  const createProvider = useCallback(
    async (draft: ClaudeProviderDraft): Promise<ClaudeProviderRecord> => {
      const res = await createMutateAsync(draft);
      return res.provider;
    },
    [createMutateAsync],
  );

  const updateProvider = useCallback(
    async (id: string, draft: ClaudeProviderDraft): Promise<ClaudeProviderRecord> => {
      const res = await updateMutateAsync({ id, draft });
      return res.provider;
    },
    [updateMutateAsync],
  );

  const deleteProvider = useCallback(
    (id: string) => {
      savedTestAbortRef.current.get(id)?.abort();
      savedTestAbortRef.current.delete(id);
      return deleteMutateAsync(id);
    },
    [deleteMutateAsync],
  );

  const activateProvider = useCallback(
    async (id: string): Promise<void> => {
      await activateMutateAsync(id);
    },
    [activateMutateAsync],
  );

  const activateProviderWithResult = useCallback(
    (id: string): Promise<ClaudeProviderActivateResponse> => activateMutateAsync(id),
    [activateMutateAsync],
  );

  const deactivateProvider = useCallback(() => deactivateMutateAsync(), [deactivateMutateAsync]);

  const switchProviderModel = useCallback(
    (id: string, model: string): Promise<ClaudeProviderSwitchModelResponse> =>
      switchModelMutateAsync({ id, model }),
    [switchModelMutateAsync],
  );

  const testSavedProvider = useCallback(
    (id: string, signal?: AbortSignal) => testSavedMutateAsync({ id, signal }),
    [testSavedMutateAsync],
  );

  const testDraftProvider = useCallback(
    (draft: ClaudeProviderDraft, providerId?: string, signal?: AbortSignal) =>
      testDraftMutateAsync({ draft, providerId, signal }),
    [testDraftMutateAsync],
  );

  return {
    state: listQuery.data,
    loading: listQuery.isLoading,
    refreshing: listQuery.isFetching && !listQuery.isLoading,
    error: listQuery.error ? getErrorMessage(listQuery.error) : "",
    activationWarning,
    clearActivationWarning,
    activating: activateMutation.isPending || deactivateMutation.isPending,
    switchingModel: switchModelMutation.isPending,
    refresh,
    createProvider,
    updateProvider,
    deleteProvider,
    activateProvider,
    activateProviderWithResult,
    deactivateProvider,
    switchProviderModel,
    testSavedProvider,
    testDraftProvider,
  };
}

export type UseClaudeProvidersResult = ReturnType<typeof useClaudeProviders>;
