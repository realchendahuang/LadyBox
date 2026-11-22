import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { apiClient, unwrapApi } from "../../api";
import { queryKeys } from "../../api/query-client";
import type { components } from "../../api/schema";
import { getActiveTheme, getEffectiveVariant, useAppearanceStore } from "../../stores/appearance";
import { type IdeLayoutMode, useIdeStore } from "../../stores/ide";

export type IdeStatus = components["schemas"]["IDEStatusResponse"];
export type IdeProjectSessions = components["schemas"]["IDEProjectSessions"];
export type IdeSessionSummary = components["schemas"]["IDESessionSummary"];
export type IdeProjectsSessionsResponse = components["schemas"]["IDEProjectsSessionsResponse"];
export type IdeTicketResponse = components["schemas"]["IDETicketResponse"];
export type IdeCommandResponse = components["schemas"]["IDECommandResponse"];
export type IdeCommandMethod = components["schemas"]["IDECommandRequest"]["method"];

export function useIdeStatus(enabled: boolean) {
  return useQuery<IdeStatus | undefined>({
    queryKey: queryKeys.ide.status(),
    enabled,
    retry: false,
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      try {
        const res = await unwrapApi(
          apiClient.GET("/api/ide/status", { signal }),
          "/ide/status",
          "GET",
        );
        return res;
      } catch {
        return undefined;
      }
    },
  });
}

export function useIdeSessions(enabled: boolean) {
  return useQuery<IdeProjectsSessionsResponse | undefined>({
    queryKey: queryKeys.ide.sessions(),
    enabled,
    retry: false,
    staleTime: 4_000,
    queryFn: async ({ signal }) =>
      unwrapApi(
        apiClient.GET("/api/ide/projects/sessions", { signal }),
        "/ide/projects/sessions",
        "GET",
      ),
  });
}

export interface UseIdeWorkspaceOptions {
  ideStatus: IdeStatus | undefined;
  sessionsData: IdeProjectsSessionsResponse | undefined;
  selectedProject: string;
  onNotify?: (message: string) => void;
}

export function useIdeWorkspace({
  ideStatus,
  sessionsData,
  selectedProject,
  onNotify,
}: UseIdeWorkspaceOptions) {
  const queryClient = useQueryClient();

  const activeProject = useIdeStore((state) => state.activeProject);
  const activeSessionId = useIdeStore((state) => state.activeSessionId);
  const layoutMode = useIdeStore((state) => state.layoutMode);
  const pool = useIdeStore((state) => state.pool);
  const setLayoutMode = useIdeStore((state) => state.setLayoutMode);
  const setActiveSessionId = useIdeStore((state) => state.setActiveSessionId);
  const ensurePoolEntry = useIdeStore((state) => state.ensurePoolEntry);
  const touchPoolEntry = useIdeStore((state) => state.touchPoolEntry);
  const markPoolLoaded = useIdeStore((state) => state.markPoolLoaded);
  const removePoolEntry = useIdeStore((state) => state.removePoolEntry);
  const invalidatePool = useIdeStore((state) => state.invalidatePool);

  const appearance = useAppearanceStore((state) => state.appearance);
  const systemDark = useAppearanceStore((state) => state.systemDark);

  const ticketInflightRef = useRef(new Map<string, Promise<IdeTicketResponse>>());

  const ticketMutation = useMutation({
    mutationFn: async (vars: { project?: string; sessionId?: string; mode?: "" | IdeLayoutMode }) =>
      unwrapApi(
        apiClient.POST("/api/ide/ticket", {
          body: {
            ...(vars.project ? { project: vars.project } : {}),
            ...(vars.sessionId ? { session_id: vars.sessionId } : {}),
            ...(vars.mode ? { mode: vars.mode } : {}),
          },
        }),
        "/ide/ticket",
        "POST",
      ),
  });

  const commandMutation = useMutation({
    mutationFn: async (vars: {
      project?: string;
      method: IdeCommandMethod;
      params?: Record<string, unknown>;
    }) =>
      unwrapApi(
        apiClient.POST("/api/ide/command", {
          body: {
            ...(vars.project ? { project: vars.project } : {}),
            method: vars.method,
            ...(vars.params ? { params: vars.params } : {}),
          },
        }),
        "/ide/command",
        "POST",
      ),
  });

  const modeMutation = useMutation({
    mutationFn: async (vars: { mode: IdeLayoutMode; project?: string }) =>
      unwrapApi(
        apiClient.POST("/api/ide/mode", {
          body: {
            mode: vars.mode,
            ...(vars.project ? { project: vars.project } : {}),
          },
        }),
        "/ide/mode",
        "POST",
      ),
  });

  const accountMutation = useMutation({
    mutationFn: async (accountId: string) =>
      unwrapApi(
        apiClient.POST("/api/ide/account", {
          body: { account_id: accountId },
        }),
        "/ide/account",
        "POST",
      ),
  });

  const { mutateAsync: mutateTicket } = ticketMutation;
  const { mutateAsync: mutateCommand } = commandMutation;
  const { mutateAsync: mutateMode } = modeMutation;
  const { mutateAsync: mutateAccount } = accountMutation;

  // Sync backend-reported layoutMode once status arrives.
  useEffect(() => {
    if (ideStatus?.mode === "pure" || ideStatus?.mode === "ide") {
      setLayoutMode(ideStatus.mode);
    }
  }, [ideStatus?.mode, setLayoutMode]);

  const requestTicket = useCallback(
    async (project: string, modeOverride?: IdeLayoutMode, sessionId?: string) => {
      const existing = ticketInflightRef.current.get(project);
      if (existing && !modeOverride) return existing;
      const promise = mutateTicket({
        project,
        mode: modeOverride ?? layoutMode,
        sessionId,
      }).finally(() => {
        ticketInflightRef.current.delete(project);
      });
      ticketInflightRef.current.set(project, promise);
      return promise;
    },
    [layoutMode, mutateTicket],
  );

  const selectProject = useCallback(
    async (project: string, forceReload = false) => {
      if (!project) return;
      const warm = useIdeStore.getState().pool.find((item) => item.project === project);
      if (warm && !forceReload) {
        touchPoolEntry(project);
        return;
      }
      try {
        const res = await requestTicket(project);
        ensurePoolEntry(res.project || project, res.guest_folder, res.url);
      } catch (error) {
        onNotify?.(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
    [ensurePoolEntry, onNotify, requestTicket, touchPoolEntry],
  );

  // Boot default project into the viewport pool once per availability/candidate transition.
  const autoBootAttemptedRef = useRef("");
  useEffect(() => {
    if (!ideStatus?.available) {
      autoBootAttemptedRef.current = "";
      return;
    }
    if (activeProject) return;
    const candidate =
      selectedProject ||
      sessionsData?.active_project ||
      ideStatus.active_project ||
      sessionsData?.projects?.[0]?.workspace ||
      "";
    if (!candidate || autoBootAttemptedRef.current === candidate) return;
    autoBootAttemptedRef.current = candidate;
    void selectProject(candidate).catch(() => {});
  }, [
    ideStatus?.available,
    ideStatus?.active_project,
    activeProject,
    selectedProject,
    sessionsData?.active_project,
    sessionsData?.projects,
    selectProject,
  ]);

  const openSession = useCallback(
    async (project: string, sessionId: string) => {
      const warm = useIdeStore.getState().pool.some((item) => item.project === project);
      if (warm) {
        touchPoolEntry(project);
      } else {
        const ticket = await requestTicket(project, undefined, sessionId);
        ensurePoolEntry(ticket.project || project, ticket.guest_folder, ticket.url);
      }
      setActiveSessionId(sessionId);
      try {
        await mutateCommand({
          project,
          method: "openSession",
          params: { sessionId },
        });
      } catch (error) {
        onNotify?.(error instanceof Error ? error.message : String(error));
      }
    },
    [ensurePoolEntry, mutateCommand, onNotify, requestTicket, setActiveSessionId, touchPoolEntry],
  );

  const newConversation = useCallback(
    async (projectOverride?: string) => {
      const target =
        projectOverride || activeProject || sessionsData?.projects?.[0]?.workspace || "";
      if (!target) return;
      const warm = useIdeStore.getState().pool.some((item) => item.project === target);
      if (warm) {
        touchPoolEntry(target);
      } else {
        const ticket = await requestTicket(target);
        ensurePoolEntry(ticket.project || target, ticket.guest_folder, ticket.url);
      }
      setActiveSessionId("");
      try {
        await mutateCommand({
          project: target,
          method: "newSession",
        });
      } catch (error) {
        onNotify?.(error instanceof Error ? error.message : String(error));
      }
    },
    [
      activeProject,
      ensurePoolEntry,
      mutateCommand,
      onNotify,
      requestTicket,
      sessionsData?.projects,
      setActiveSessionId,
      touchPoolEntry,
    ],
  );

  const toggleLayoutMode = useCallback(
    async (next?: IdeLayoutMode) => {
      const target: IdeLayoutMode = next ?? (layoutMode === "pure" ? "ide" : "pure");
      const currentProject = activeProject || sessionsData?.projects?.[0]?.workspace || "";
      try {
        await mutateMode({
          mode: target,
          ...(currentProject ? { project: currentProject } : {}),
        });
        setLayoutMode(target);
        if (currentProject) {
          removePoolEntry(currentProject);
          const ticket = await requestTicket(currentProject, target);
          ensurePoolEntry(ticket.project || currentProject, ticket.guest_folder, ticket.url);
        }
      } catch (error) {
        onNotify?.(error instanceof Error ? error.message : String(error));
      }
    },
    [
      activeProject,
      ensurePoolEntry,
      layoutMode,
      mutateMode,
      onNotify,
      removePoolEntry,
      requestTicket,
      sessionsData?.projects,
      setLayoutMode,
    ],
  );

  const switchAccount = useCallback(
    async (accountId: string) => {
      try {
        await mutateAccount(accountId);
        invalidatePool();
        await queryClient.invalidateQueries({ queryKey: queryKeys.ide.all() });
        const target = activeProject || sessionsData?.projects?.[0]?.workspace || "";
        if (target) {
          const ticket = await requestTicket(target);
          ensurePoolEntry(ticket.project || target, ticket.guest_folder, ticket.url);
        }
      } catch (error) {
        onNotify?.(error instanceof Error ? error.message : String(error));
      }
    },
    [
      activeProject,
      ensurePoolEntry,
      invalidatePool,
      mutateAccount,
      onNotify,
      queryClient,
      requestTicket,
      sessionsData?.projects,
    ],
  );

  // Debounced theme synchronization to active guest code-server.
  const themeSyncKeyRef = useRef("");
  useEffect(() => {
    if (!ideStatus?.running || !activeProject) return undefined;
    const variant = getEffectiveVariant(appearance, systemDark);
    const theme = getActiveTheme(appearance, systemDark);
    const key = `${variant}:${theme.surface}:${theme.accent}:${theme.ink}`;
    if (key === themeSyncKeyRef.current) return undefined;
    const timer = globalThis.setTimeout(() => {
      themeSyncKeyRef.current = key;
      void mutateCommand({
        project: activeProject,
        method: "syncTheme",
        params: {
          kind: variant,
          theme: {
            surface: theme.surface,
            accent: theme.accent,
            ink: theme.ink,
          },
        },
      }).catch(() => {});
    }, 300);
    return () => globalThis.clearTimeout(timer);
  }, [appearance, systemDark, ideStatus?.running, activeProject, mutateCommand]);

  return {
    activeProject,
    activeSessionId,
    layoutMode,
    pool,
    selectProject,
    openSession,
    newConversation,
    toggleLayoutMode,
    switchAccount,
    markPoolLoaded,
    ticketPending: ticketMutation.isPending,
    ticketError: ticketMutation.error ? ticketMutation.error.message : "",
    commandPending: commandMutation.isPending,
    modePending: modeMutation.isPending,
    accountPending: accountMutation.isPending,
  };
}
