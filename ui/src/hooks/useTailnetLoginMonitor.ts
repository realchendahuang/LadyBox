import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "../api";
import { queryKeys } from "../api/query-client";
import { useWorkbenchStore } from "../stores";
import type { TailscaleMonitorState } from "../types/workbench";

export interface UseTailnetLoginMonitorOptions {
  ready: boolean;
  showHome: boolean;
}

/**
 * Monitors pending Tailscale OAuth authorization completion via TanStack Query
 * only while an interactive Tailscale login tab is open.
 */
export function useTailnetLoginMonitor({ ready, showHome }: UseTailnetLoginMonitorOptions): void {
  const tailnetLogin = useWorkbenchStore((state) => state.tailnetLogin);
  const managementPage = useWorkbenchStore((state) => state.managementPage);
  const desktopOpen = useWorkbenchStore((state) => state.desktopOpen);
  const settingsOpen = useWorkbenchStore((state) => state.settingsOpen);
  const setTailnetLogin = useWorkbenchStore((state) => state.setTailnetLogin);
  const openManagementPage = useWorkbenchStore((state) => state.openManagementPage);

  useEffect(() => {
    if (!tailnetLogin) return;
    if (!ready || managementPage || showHome || desktopOpen) {
      setTailnetLogin(null);
    }
  }, [tailnetLogin, ready, managementPage, showHome, desktopOpen, setTailnetLogin]);

  const active = Boolean(
    tailnetLogin && ready && !managementPage && !showHome && !desktopOpen && !settingsOpen,
  );

  const tailscaleQuery = useQuery<TailscaleMonitorState>({
    queryKey: [
      ...queryKeys.tailscale.all(),
      "login-monitor",
      tailnetLogin?.tabId ?? "",
      tailnetLogin?.returnID ?? "",
    ],
    enabled: active,
    queryFn: ({ signal }) =>
      api<TailscaleMonitorState>("/tailscale", undefined, undefined, {}, { signal }),
    refetchInterval: 1500,
    staleTime: 0,
    retry: true,
  });

  useEffect(() => {
    if (!tailnetLogin || !tailscaleQuery.data) return;
    const state = tailscaleQuery.data;
    if (!state.enabled) {
      setTailnetLogin(null);
      return;
    }
    if (
      (state.backend && ["Running", "NeedsMachineAuth"].includes(state.backend)) ||
      (state.return_id && state.return_id !== tailnetLogin.returnID)
    ) {
      setTailnetLogin(null);
      openManagementPage("tailscale");
    }
  }, [tailnetLogin, tailscaleQuery.data, setTailnetLogin, openManagementPage]);
}
