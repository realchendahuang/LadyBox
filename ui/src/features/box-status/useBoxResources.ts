import { useQuery } from "@tanstack/react-query";
import { apiClient, unwrapApi } from "../../api";
import { useControlWSConnected } from "../../api/control-ws";
import { queryKeys } from "../../api/query-client";
import { useActiveQueryClient } from "../../panel-helpers";
import type { EnvironmentResources } from "../../resources";

/**
 * Polls live guest VM CPU/memory telemetry only when the VM is running and visible.
 * Shares the exact same React Query cache key as ResourceSettings to avoid duplicate calls.
 */
export function useBoxResources(enabled: boolean): EnvironmentResources | null {
  const activeQueryClient = useActiveQueryClient();
  const wsConnected = useControlWSConnected();

  const query = useQuery<EnvironmentResources>(
    {
      queryKey: queryKeys.environment.resources(),
      enabled,
      queryFn: async ({ signal }) =>
        (await unwrapApi(
          apiClient.GET("/api/environment/resources", { signal }),
          "/environment/resources",
          "GET",
        )) as EnvironmentResources,
      refetchInterval: enabled ? (wsConnected ? 10_000 : 5000) : false,
      retry: false,
    },
    activeQueryClient,
  );

  return query.data ?? null;
}
