import { QueryClient } from "@tanstack/react-query";
import { ConnectionChangedError } from "../stores/client-context";
import { ApiError } from "./errors";

export const queryKeys = {
  all: ["ladybox"] as const,
  status: () => [...queryKeys.all, "status"] as const,
  settings: () => [...queryKeys.all, "settings"] as const,
  proxy: () => [...queryKeys.all, "proxy"] as const,
  appearance: () => [...queryKeys.all, "appearance"] as const,
  client: {
    all: () => [...queryKeys.all, "client"] as const,
    context: () => [...queryKeys.client.all(), "context"] as const,
    hosts: () => [...queryKeys.client.all(), "hosts"] as const,
    localStatus: () => [...queryKeys.client.all(), "local-status"] as const,
    about: () => [...queryKeys.client.all(), "about"] as const,
  },
  browser: {
    all: () => [...queryKeys.all, "browser"] as const,
    tabs: () => [...queryKeys.browser.all(), "tabs"] as const,
    downloads: () => [...queryKeys.browser.all(), "downloads"] as const,
  },
  terminals: {
    all: () => [...queryKeys.all, "terminals"] as const,
    list: () => [...queryKeys.terminals.all(), "list"] as const,
  },
  cliSessions: {
    all: () => [...queryKeys.all, "cli-sessions"] as const,
    list: (workspace?: string) =>
      [...queryKeys.cliSessions.all(), "list", workspace ?? ""] as const,
    archived: () => [...queryKeys.cliSessions.all(), "archived"] as const,
  },
  claudeAccounts: {
    all: () => [...queryKeys.all, "claude-accounts"] as const,
  },
  tailscale: {
    all: () => [...queryKeys.all, "tailscale"] as const,
  },
  safety: {
    all: () => [...queryKeys.all, "safety"] as const,
  },
  environment: {
    all: () => [...queryKeys.all, "environment"] as const,
    guestSystems: () => [...queryKeys.environment.all(), "guest-systems"] as const,
    versions: () => [...queryKeys.environment.all(), "versions"] as const,
    resources: () => [...queryKeys.environment.all(), "resources"] as const,
    initialization: () => [...queryKeys.environment.all(), "initialization"] as const,
    desktopStatus: () => [...queryKeys.environment.all(), "desktop-status"] as const,
  },
  diagnostics: {
    all: () => [...queryKeys.all, "diagnostics"] as const,
  },
  appUpdates: {
    all: () => [...queryKeys.all, "app-updates"] as const,
  },
} as const;

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (error instanceof ConnectionChangedError) return false;
  if (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  ) {
    return false;
  }
  return failureCount < 2;
}

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 2_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: false,
        retry: shouldRetryQuery,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

export const queryClient: QueryClient = createAppQueryClient();
