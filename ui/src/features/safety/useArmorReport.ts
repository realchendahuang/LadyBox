import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { apiClient, unwrapApi } from "../../api";
import { queryKeys } from "../../api/query-client";
import type { components } from "../../api/schema";
import { getNativeBrowserBridge } from "../../native-browser";
import { useActiveQueryClient } from "../../panel-helpers";
import { useWorkbenchStore } from "../../stores";

export type ArmorModule = components["schemas"]["ArmorModule"];
export type ArmorReport = components["schemas"]["ArmorReport"];
export type ArmorAlert = components["schemas"]["ArmorAlert"];
export type ArmorApplyRequest = components["schemas"]["ArmorApplyRequest"];
export type ArmorApplyResponse = components["schemas"]["ArmorApplyResponse"];

export const armorQueryKey = queryKeys.safety.armor();

export interface UseArmorReportOptions {
  /** Whether to run the 30s background polling interval (defaults to true). */
  poll?: boolean;
}

export function useArmorReport(enabled: boolean, options?: UseArmorReportOptions) {
  const queryClient = useActiveQueryClient();
  const windowVisible = useWorkbenchStore((s) => s.windowVisible);
  const poll = options?.poll ?? true;

  // Immediately refresh armor & status telemetry when macOS wakes from sleep
  // instead of waiting up to 30s for the next background poll.
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return undefined;
    const refreshOnWake = () => {
      void queryClient.invalidateQueries({ queryKey: armorQueryKey });
      void queryClient.invalidateQueries({ queryKey: queryKeys.status() });
    };
    window.addEventListener("cage-system-wake", refreshOnWake);
    const bridge = getNativeBrowserBridge();
    const unsubBridge = bridge?.onStateChange?.((event) => {
      if (event.type === "host-resume-recheck") {
        refreshOnWake();
      }
    });
    return () => {
      window.removeEventListener("cage-system-wake", refreshOnWake);
      unsubBridge?.();
    };
  }, [enabled, queryClient]);

  return useQuery<ArmorReport | null>(
    {
      queryKey: armorQueryKey,
      enabled,
      staleTime: 15_000,
      refetchInterval: enabled && poll && windowVisible ? 30_000 : false,
      refetchIntervalInBackground: false,
      retry: false,
      queryFn: async ({ signal }) => {
        try {
          return await unwrapApi(
            apiClient.GET("/api/safety/armor", { signal }),
            "/safety/armor",
            "GET",
          );
        } catch {
          return null;
        }
      },
    },
    queryClient,
  );
}

export function useApplyArmorUpgrade() {
  const queryClient = useActiveQueryClient();
  return useMutation<ArmorApplyResponse, Error, ArmorApplyRequest>(
    {
      mutationFn: async (body) =>
        unwrapApi(
          apiClient.POST("/api/safety/armor/apply", {
            body,
          }),
          "/safety/armor/apply",
          "POST",
        ),
      onSuccess: (res) => {
        if (res?.report) {
          queryClient.setQueryData(armorQueryKey, res.report);
        } else {
          void queryClient.invalidateQueries({ queryKey: armorQueryKey });
        }
        // Refresh status & settings so any async restart job launched by armor/apply
        // surfaces immediately in the TopBar progress bar and settles into a fresh report.
        void queryClient.invalidateQueries({ queryKey: queryKeys.status() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.settings() });
      },
    },
    queryClient,
  );
}

export function useRunSafetyCheck() {
  const queryClient = useActiveQueryClient();
  return useMutation<unknown, Error, void>(
    {
      mutationFn: async () =>
        unwrapApi(apiClient.POST("/api/safety/check"), "/safety/check", "POST"),
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: armorQueryKey });
        void queryClient.invalidateQueries({ queryKey: queryKeys.status() });
      },
    },
    queryClient,
  );
}
