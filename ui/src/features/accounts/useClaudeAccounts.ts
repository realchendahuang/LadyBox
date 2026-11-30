import { useQuery } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { apiClient, unwrapApi } from "../../api";
import { queryKeys } from "../../api/query-client";
import type { components } from "../../api/schema";
import { useActiveQueryClient } from "../../panel-helpers";
import {
  type ClaudeAccountProfile,
  type ClaudeAccountsRegistry,
  type ClaudeSchedulingConfig,
  getErrorMessage,
  type UseClaudeAccountsResult,
} from "./types";

const DEFAULT_SCHEDULING: ClaudeSchedulingConfig = { mode: "balanced" };

/** Mirrors `POST /api/claude-accounts`: join, metadata/scheduling updates, and usage refresh. */
type ClaudeAccountInput = components["schemas"]["ClaudeAccountInput"];

function normalizeClaudeAccountsRegistry(raw: unknown): ClaudeAccountsRegistry {
  if (!raw || typeof raw !== "object") {
    throw new Error("无法读取 Claude 账号列表");
  }
  const value = raw as Partial<ClaudeAccountsRegistry>;
  return {
    ...value,
    accounts: Array.isArray(value.accounts) ? value.accounts : [],
  } as ClaudeAccountsRegistry;
}

/** Subscribes to `/claude-accounts` (and Control WS `claude.accounts` pushes) and exposes mutation helpers. */
export function useClaudeAccounts(): UseClaudeAccountsResult {
  const activeQueryClient = useActiveQueryClient();
  const [error, setError] = useState("");
  const generation = useRef(0);
  const pendingMutation = useRef(0);
  const polling = useRef(false);

  const registryQuery = useQuery<ClaudeAccountsRegistry>(
    {
      queryKey: queryKeys.claudeAccounts.all(),
      queryFn: async ({ signal }) => {
        const raw = await unwrapApi(
          apiClient.GET("/api/claude-accounts", { signal }),
          "/claude-accounts",
          "GET",
        );
        return normalizeClaudeAccountsRegistry(raw);
      },
    },
    activeQueryClient,
  );

  const load = useCallback(
    async (
      change?: Record<string, unknown>,
      visiblePanel = false,
    ): Promise<ClaudeAccountProfile[] | undefined> => {
      if (!change && (pendingMutation.current || (visiblePanel && polling.current))) {
        return undefined;
      }
      const request = ++generation.current;
      if (change) pendingMutation.current++;
      else if (visiblePanel) polling.current = true;
      try {
        const raw = await unwrapApi(
          change
            ? apiClient.POST("/api/claude-accounts", {
                body: change as ClaudeAccountInput,
              })
            : apiClient.GET(
                "/api/claude-accounts",
                visiblePanel ? { params: { query: { panel: "visible" } } } : {},
              ),
          "/claude-accounts",
          change ? "POST" : "GET",
        );
        const value = normalizeClaudeAccountsRegistry(raw);
        if (generation.current === request) {
          activeQueryClient.setQueryData(queryKeys.claudeAccounts.all(), value);
          setError("");
        }
        return value.accounts;
      } catch (e) {
        if (generation.current === request) setError(getErrorMessage(e));
        if (change) throw e;
        return undefined;
      } finally {
        if (change) pendingMutation.current--;
        else if (visiblePanel) polling.current = false;
      }
    },
    [activeQueryClient],
  );

  const registry = registryQuery.data;
  const queryError = registryQuery.error ? getErrorMessage(registryQuery.error) : "";

  return {
    accounts: registry ? (Array.isArray(registry.accounts) ? registry.accounts : []) : null,
    detected: registry?.detected,
    detectionStatus: registry?.detection_status,
    detectionError: registry?.detection_error,
    usageRunning: registry?.usage_panel_running,
    usageUnavailable: registry?.usage_unavailable_reason,
    scheduling: registry?.scheduling || DEFAULT_SCHEDULING,
    loginNotice: registry?.login_notice,
    sharedExitWarning: registry?.shared_exit_warning || "",
    exitNodes: registry?.exit_nodes || [],
    activeExitNode: registry?.active_exit_node || "",
    activeBrowserAccount: registry?.active_browser_account || "default",
    exitAlerts: registry?.exit_alerts || [],
    error: error || queryError,
    load,
  };
}
