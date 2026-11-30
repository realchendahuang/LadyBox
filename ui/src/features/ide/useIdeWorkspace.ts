import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { apiClient, unwrapApi } from "../../api";
import { queryKeys } from "../../api/query-client";
import type { components } from "../../api/schema";
import { themeVariables } from "../../appearance-state";
import type { ClaudeAccountProfile } from "../../claude-accounts";
import { getActiveTheme, getEffectiveVariant, useAppearanceStore } from "../../stores/appearance";
import { type IdeLayoutMode, useIdeStore } from "../../stores/ide";

export type IdeStatus = components["schemas"]["IDEStatusResponse"];
export type IdeProjectSessions = components["schemas"]["IDEProjectSessions"];
export type IdeSessionSummary = components["schemas"]["IDESessionSummary"];
export type IdeProjectsSessionsResponse = components["schemas"]["IDEProjectsSessionsResponse"];
export type IdeTicketResponse = components["schemas"]["IDETicketResponse"];
export type IdeCommandResponse = components["schemas"]["IDECommandResponse"];
export type IdeCommandMethod = components["schemas"]["IDECommandRequest"]["method"];

interface PendingIdeCommand {
  method: IdeCommandMethod;
  params?: Record<string, unknown>;
}

const COMMAND_RETRY_DELAYS_MS = [350, 700, 1200, 2000, 3000] as const;

function isRetryableIdeCommandError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const status = (error as { status?: unknown }).status;
    if (status === 502 || status === 503) return true;
    const code = (error as { code?: unknown }).code;
    if (
      typeof code === "string" &&
      /folder_socket_not_ready|ide_not_connected|ide_socket_error/i.test(code)
    ) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /folder_socket_not_ready|ide_not_connected|ide_socket_error|\b502\b|\b503\b|bad gateway/i.test(
    message,
  );
}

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
  accounts?: readonly ClaudeAccountProfile[];
  onSelectProjectSync?: (project: string) => void;
  onAtomicSwitchAccount?: (accountId: string) => Promise<unknown>;
  onActivateProvider?: (providerId: string) => Promise<void>;
  onNotify?: (message: string) => void;
}

export function useIdeWorkspace({
  ideStatus,
  sessionsData,
  selectedProject,
  accounts = [],
  onSelectProjectSync,
  onAtomicSwitchAccount,
  onActivateProvider,
  onNotify,
}: UseIdeWorkspaceOptions) {
  const queryClient = useQueryClient();

  const activeProject = useIdeStore((state) => state.activeProject);
  const activeSessionId = useIdeStore((state) => state.activeSessionId);
  const layoutMode = useIdeStore((state) => state.layoutMode);
  const pool = useIdeStore((state) => state.pool);
  const setLayoutMode = useIdeStore((state) => state.setLayoutMode);
  const setActiveProject = useIdeStore((state) => state.setActiveProject);
  const setActiveSessionId = useIdeStore((state) => state.setActiveSessionId);
  const ensurePoolEntry = useIdeStore((state) => state.ensurePoolEntry);
  const touchPoolEntry = useIdeStore((state) => state.touchPoolEntry);
  const markPoolLoaded = useIdeStore((state) => state.markPoolLoaded);
  const invalidatePool = useIdeStore((state) => state.invalidatePool);

  const appearance = useAppearanceStore((state) => state.appearance);
  const systemDark = useAppearanceStore((state) => state.systemDark);

  const ticketInflightRef = useRef(new Map<string, Promise<IdeTicketResponse>>());
  const switchingSourceRef = useRef(false);
  const newConversationLockRef = useRef(false);
  const selectionSeqRef = useRef(0);
  const pendingCommandsRef = useRef(new Map<string, PendingIdeCommand>());
  const commandTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const commandSeqRef = useRef(new Map<string, number>());
  const mountedRef = useRef(true);
  const knownSessionIdsByProjectRef = useRef(new Map<string, Set<string>>());
  const sessionsDataRef = useRef(sessionsData);
  sessionsDataRef.current = sessionsData;

  const clearProjectCommandTimer = useCallback((project: string) => {
    const existingTimer = commandTimersRef.current.get(project);
    if (existingTimer !== undefined) {
      globalThis.clearTimeout(existingTimer);
      commandTimersRef.current.delete(project);
    }
  }, []);

  const cleanupProjectRefs = useCallback(
    (project: string) => {
      clearProjectCommandTimer(project);
      pendingCommandsRef.current.delete(project);
      commandSeqRef.current.delete(project);
      knownSessionIdsByProjectRef.current.delete(project);
    },
    [clearProjectCommandTimer],
  );

  const hasProjectTicketInflight = useCallback((project: string) => {
    const prefix = `${project}\0`;
    for (const key of ticketInflightRef.current.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const timers = commandTimersRef.current;
    const pending = pendingCommandsRef.current;
    const commandSeqs = commandSeqRef.current;
    const knownSessions = knownSessionIdsByProjectRef.current;
    const inflightTickets = ticketInflightRef.current;
    return () => {
      mountedRef.current = false;
      selectionSeqRef.current += 1;
      for (const timer of timers.values()) {
        globalThis.clearTimeout(timer);
      }
      timers.clear();
      pending.clear();
      commandSeqs.clear();
      knownSessions.clear();
      inflightTickets.clear();
      useIdeStore.getState().invalidatePool();
    };
  }, []);

  const ticketMutation = useMutation({
    mutationFn: async (vars: {
      project?: string;
      sessionId?: string;
      mode?: "" | IdeLayoutMode;
      themeVariant?: "" | "light" | "dark";
    }) =>
      unwrapApi(
        apiClient.POST("/api/ide/ticket", {
          body: {
            ...(vars.project ? { project: vars.project } : {}),
            ...(vars.sessionId ? { session_id: vars.sessionId } : {}),
            ...(vars.mode ? { mode: vars.mode } : {}),
            ...(vars.themeVariant ? { theme_variant: vars.themeVariant } : {}),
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
    mutationFn: async (accountId: string) => {
      const matchedAccount =
        accountId === "default"
          ? accounts.find((item) => item.source === "default")
          : accounts.find(
              (item) => item.id === accountId || (item.profile_id && item.profile_id === accountId),
            );
      if (matchedAccount) {
        const switchId = matchedAccount.source === "default" ? "default" : matchedAccount.id;
        if (onAtomicSwitchAccount) {
          return onAtomicSwitchAccount(switchId);
        }
        return unwrapApi(
          apiClient.POST("/api/claude-accounts", {
            body: { action: "atomic_switch", id: switchId },
          }),
          "/claude-accounts",
          "POST",
        );
      }
      return unwrapApi(
        apiClient.POST("/api/ide/account", {
          body: { account_id: accountId },
        }),
        "/ide/account",
        "POST",
      );
    },
  });

  const providerMutation = useMutation({
    mutationFn: async (providerId: string) => {
      if (onActivateProvider) {
        await onActivateProvider(providerId);
        return;
      }
      await unwrapApi(
        apiClient.POST("/api/providers/{id}/activate", {
          params: { path: { id: providerId } },
        }),
        `/providers/${encodeURIComponent(providerId)}/activate`,
        "POST",
      );
    },
  });

  const { mutateAsync: mutateTicket } = ticketMutation;
  const { mutateAsync: mutateCommand } = commandMutation;
  const { mutateAsync: mutateMode } = modeMutation;
  const { mutateAsync: mutateAccount } = accountMutation;
  const { mutateAsync: mutateProvider } = providerMutation;

  // Sync backend-reported layoutMode once status arrives.
  useEffect(() => {
    if (ideStatus?.mode === "pure" || ideStatus?.mode === "ide") {
      setLayoutMode(ideStatus.mode);
    }
  }, [ideStatus?.mode, setLayoutMode]);

  const requestTicket = useCallback(
    async (project: string, modeOverride?: IdeLayoutMode, sessionId?: string) => {
      const inflightKey = `${project}\0${sessionId ?? ""}`;
      const existing = ticketInflightRef.current.get(inflightKey);
      if (existing && !modeOverride) return existing;
      const themeVariant = getEffectiveVariant(appearance, systemDark);
      let promise!: Promise<IdeTicketResponse>;
      promise = mutateTicket({
        project,
        mode: modeOverride ?? layoutMode,
        sessionId,
        themeVariant,
      }).finally(() => {
        if (ticketInflightRef.current.get(inflightKey) === promise) {
          ticketInflightRef.current.delete(inflightKey);
        }
      });
      ticketInflightRef.current.set(inflightKey, promise);
      return promise;
    },
    [appearance, layoutMode, mutateTicket, systemDark],
  );

  const selectProject = useCallback(
    async (project: string, forceReload = false) => {
      if (!project) return;
      const seq = ++selectionSeqRef.current;
      onSelectProjectSync?.(project);
      const warm = useIdeStore.getState().pool.find((item) => item.project === project);
      if (warm && !forceReload) {
        touchPoolEntry(project);
        return;
      }
      try {
        const res = await requestTicket(project);
        if (!mountedRef.current || selectionSeqRef.current !== seq) return;
        queryClient.setQueryData<IdeStatus | undefined>(queryKeys.ide.status(), (prev) =>
          prev ? { ...prev, available: true, running: true } : prev,
        );
        ensurePoolEntry(res.project || project, res.guest_folder, res.url);
      } catch (error) {
        if (mountedRef.current && selectionSeqRef.current === seq) {
          onNotify?.(error instanceof Error ? error.message : String(error));
        }
        throw error;
      }
    },
    [ensurePoolEntry, onNotify, onSelectProjectSync, queryClient, requestTicket, touchPoolEntry],
  );

  // Boot default project into the viewport pool once per availability/candidate transition,
  // switch cleanly when the user selects/adds a different project from ProjectDialog,
  // and evict projects removed externally once fresh sessionsData arrives.
  const autoBootAttemptedRef = useRef("");
  const lastSelectedProjectRef = useRef(selectedProject);
  const lastProcessedSessionsDataRef = useRef<IdeProjectsSessionsResponse | undefined>(undefined);
  useEffect(() => {
    if (!ideStatus?.available) {
      autoBootAttemptedRef.current = "";
      return;
    }
    const knownProjects = sessionsData?.projects;
    const isKnownProject = (proj: string) =>
      !knownProjects || knownProjects.some((item) => item.workspace === proj);

    const sessionsUpdated = sessionsData !== lastProcessedSessionsDataRef.current;
    if (sessionsUpdated) {
      lastProcessedSessionsDataRef.current = sessionsData;
      if (knownProjects) {
        const staleProjects = new Set<string>();
        const currentPool = useIdeStore.getState().pool;
        for (const entry of currentPool) {
          if (!isKnownProject(entry.project)) {
            useIdeStore.getState().removePoolEntry(entry.project);
            staleProjects.add(entry.project);
          }
        }
        for (const key of commandTimersRef.current.keys()) {
          if (!isKnownProject(key)) staleProjects.add(key);
        }
        for (const key of pendingCommandsRef.current.keys()) {
          if (!isKnownProject(key)) staleProjects.add(key);
        }
        for (const key of commandSeqRef.current.keys()) {
          if (!isKnownProject(key)) staleProjects.add(key);
        }
        for (const key of knownSessionIdsByProjectRef.current.keys()) {
          if (!isKnownProject(key)) staleProjects.add(key);
        }
        for (const proj of staleProjects) {
          cleanupProjectRefs(proj);
        }
        if (activeProject && !isKnownProject(activeProject)) {
          const fallback =
            (selectedProject && isKnownProject(selectedProject) ? selectedProject : "") ||
            (sessionsData?.active_project && isKnownProject(sessionsData.active_project)
              ? sessionsData.active_project
              : "") ||
            knownProjects[0]?.workspace ||
            "";
          setActiveSessionId("");
          setActiveProject(fallback);
          onSelectProjectSync?.(fallback);
          autoBootAttemptedRef.current = "";
          return;
        }
      }
    }

    const selectedChanged = Boolean(
      selectedProject && selectedProject !== lastSelectedProjectRef.current,
    );
    lastSelectedProjectRef.current = selectedProject;
    if (selectedChanged && selectedProject !== activeProject) {
      autoBootAttemptedRef.current = selectedProject;
      void selectProject(selectedProject).catch(() => {});
      return;
    }
    if (activeProject) {
      const inPool = useIdeStore.getState().pool.some((item) => item.project === activeProject);
      if (
        !inPool &&
        isKnownProject(activeProject) &&
        !switchingSourceRef.current &&
        !hasProjectTicketInflight(activeProject) &&
        autoBootAttemptedRef.current !== `rehydrate:${activeProject}`
      ) {
        autoBootAttemptedRef.current = `rehydrate:${activeProject}`;
        void selectProject(activeProject, true).catch(() => {});
      }
      return;
    }
    const candidate =
      (selectedProject && isKnownProject(selectedProject) ? selectedProject : "") ||
      (sessionsData?.active_project && isKnownProject(sessionsData.active_project)
        ? sessionsData.active_project
        : "") ||
      (ideStatus.active_project && isKnownProject(ideStatus.active_project)
        ? ideStatus.active_project
        : "") ||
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
    sessionsData,
    cleanupProjectRefs,
    hasProjectTicketInflight,
    onSelectProjectSync,
    selectProject,
    setActiveProject,
    setActiveSessionId,
  ]);

  // Auto-reload active project when the warm pool is externally invalidated (e.g. provider switched in Settings).
  const prevPoolLengthRef = useRef(pool.length);
  useEffect(() => {
    const hadEntries = prevPoolLengthRef.current > 0;
    prevPoolLengthRef.current = pool.length;
    if (
      hadEntries &&
      pool.length === 0 &&
      ideStatus?.available &&
      activeProject &&
      !switchingSourceRef.current &&
      !hasProjectTicketInflight(activeProject)
    ) {
      void selectProject(activeProject, true).catch(() => {});
    }
  }, [pool.length, ideStatus?.available, activeProject, hasProjectTicketInflight, selectProject]);

  // Reload active canvas and sync provider cache when backend ideStatus switches source externally.
  const runtimeSourceKey = ideStatus
    ? `${ideStatus.active_mode ?? "subscription"}:${ideStatus.active_provider_id ?? ""}:${ideStatus.active_account_id ?? "default"}`
    : "";
  const prevRuntimeSourceKeyRef = useRef(runtimeSourceKey);
  useEffect(() => {
    const prev = prevRuntimeSourceKeyRef.current;
    prevRuntimeSourceKeyRef.current = runtimeSourceKey;
    if (!prev || !runtimeSourceKey || prev === runtimeSourceKey) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.providers.all() });
    if (switchingSourceRef.current) return;
    invalidatePool();
    if (ideStatus?.available && activeProject && !hasProjectTicketInflight(activeProject)) {
      void selectProject(activeProject, true).catch(() => {});
    }
  }, [
    runtimeSourceKey,
    ideStatus?.available,
    activeProject,
    hasProjectTicketInflight,
    invalidatePool,
    queryClient,
    selectProject,
  ]);

  const dispatchCommandWithRetry = useCallback(
    async (
      project: string,
      method: IdeCommandMethod,
      params?: Record<string, unknown>,
      attempt = 0,
      seq?: number,
    ): Promise<void> => {
      if (!mountedRef.current) return;
      clearProjectCommandTimer(project);
      const runSeq = seq ?? (commandSeqRef.current.get(project) ?? 0) + 1;
      if (seq === undefined) {
        commandSeqRef.current.set(project, runSeq);
      }

      const scheduleRetry = (errorMessage: string) => {
        if (!mountedRef.current || commandSeqRef.current.get(project) !== runSeq) return;
        const stillPooled = useIdeStore.getState().pool.some((item) => item.project === project);
        const delay = COMMAND_RETRY_DELAYS_MS[attempt];
        if (stillPooled && delay !== undefined) {
          const timer = globalThis.setTimeout(() => {
            commandTimersRef.current.delete(project);
            void dispatchCommandWithRetry(project, method, params, attempt + 1, runSeq);
          }, delay);
          commandTimersRef.current.set(project, timer);
          return;
        }
        onNotify?.(errorMessage);
      };

      try {
        const res = await mutateCommand({ project, method, params });
        if (!mountedRef.current || commandSeqRef.current.get(project) !== runSeq) return;
        if (res && res.ok === false) {
          const errText = res.error || "IDE 指令执行失败";
          if (isRetryableIdeCommandError(errText)) {
            scheduleRetry(errText);
            return;
          }
          onNotify?.(errText);
          return;
        }
        if (method === "newSession" && res && typeof res === "object") {
          const record = res as {
            sessionId?: unknown;
            session_id?: unknown;
            result?: { sessionId?: unknown; session_id?: unknown } | null;
          };
          const rawSessionId =
            (typeof record.result?.sessionId === "string" && record.result.sessionId) ||
            (typeof record.result?.session_id === "string" && record.result.session_id) ||
            (typeof record.sessionId === "string" && record.sessionId) ||
            (typeof record.session_id === "string" && record.session_id) ||
            "";
          const returnedSessionId = rawSessionId.trim();
          if (returnedSessionId && useIdeStore.getState().activeProject === project) {
            setActiveSessionId(returnedSessionId);
          }
          void queryClient.invalidateQueries({ queryKey: queryKeys.ide.sessions() });
        }
      } catch (error) {
        if (!mountedRef.current || commandSeqRef.current.get(project) !== runSeq) return;
        const errText = error instanceof Error ? error.message : String(error);
        if (isRetryableIdeCommandError(error)) {
          scheduleRetry(errText);
          return;
        }
        onNotify?.(errText);
      }
    },
    [clearProjectCommandTimer, mutateCommand, onNotify, queryClient, setActiveSessionId],
  );

  const handleFrameLoaded = useCallback(
    (project: string) => {
      markPoolLoaded(project, true);
      const pending = pendingCommandsRef.current.get(project);
      if (pending) {
        pendingCommandsRef.current.delete(project);
        void dispatchCommandWithRetry(project, pending.method, pending.params);
      }
    },
    [dispatchCommandWithRetry, markPoolLoaded],
  );

  const openSession = useCallback(
    async (project: string, sessionId: string) => {
      const seq = ++selectionSeqRef.current;
      onSelectProjectSync?.(project);
      const warm = useIdeStore.getState().pool.some((item) => item.project === project);
      if (warm) {
        pendingCommandsRef.current.delete(project);
        touchPoolEntry(project);
        setActiveSessionId(sessionId);
        await dispatchCommandWithRetry(project, "openSession", { sessionId });
        return;
      }
      pendingCommandsRef.current.set(project, {
        method: "openSession",
        params: { sessionId },
      });
      try {
        const ticket = await requestTicket(project, undefined, sessionId);
        if (!mountedRef.current || selectionSeqRef.current !== seq) {
          const pending = pendingCommandsRef.current.get(project);
          if (pending?.method === "openSession" && pending.params?.sessionId === sessionId) {
            pendingCommandsRef.current.delete(project);
          }
          return;
        }
        ensurePoolEntry(ticket.project || project, ticket.guest_folder, ticket.url);
        setActiveSessionId(sessionId);
      } catch (error) {
        const pending = pendingCommandsRef.current.get(project);
        if (pending?.method === "openSession" && pending.params?.sessionId === sessionId) {
          pendingCommandsRef.current.delete(project);
        }
        if (mountedRef.current && selectionSeqRef.current === seq) {
          onNotify?.(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [
      dispatchCommandWithRetry,
      ensurePoolEntry,
      onNotify,
      onSelectProjectSync,
      requestTicket,
      setActiveSessionId,
      touchPoolEntry,
    ],
  );

  // Sync newly created conversations into sidebar highlight and header title as soon as their
  // JSONL session file appears in sessionsData while activeSessionId is empty ("新对话").
  useEffect(() => {
    const projectList = sessionsData?.projects;
    if (!projectList) return;
    for (const proj of projectList) {
      const prevKnown = knownSessionIdsByProjectRef.current.get(proj.workspace);
      const currentIds = new Set(proj.sessions.map((item) => item.id));
      if (!prevKnown) {
        knownSessionIdsByProjectRef.current.set(proj.workspace, currentIds);
        continue;
      }
      if (proj.workspace === activeProject && !activeSessionId) {
        const newlyCreated = proj.sessions.filter((item) => !prevKnown.has(item.id));
        if (newlyCreated.length > 0) {
          const preferred =
            newlyCreated.find((item) => item.active) ??
            newlyCreated.find((item) => item.running) ??
            newlyCreated.slice().sort((a, b) => b.updated_at - a.updated_at)[0];
          if (preferred) {
            setActiveSessionId(preferred.id);
          }
        }
      }
      knownSessionIdsByProjectRef.current.set(proj.workspace, currentIds);
    }
  }, [sessionsData?.projects, activeProject, activeSessionId, setActiveSessionId]);

  const newConversation = useCallback(
    async (projectOverride?: string) => {
      if (newConversationLockRef.current) return;
      const target =
        projectOverride || activeProject || sessionsData?.projects?.[0]?.workspace || "";
      if (!target) return;
      newConversationLockRef.current = true;
      const seq = ++selectionSeqRef.current;
      try {
        onSelectProjectSync?.(target);
        const targetSessions =
          sessionsDataRef.current?.projects.find((item) => item.workspace === target)?.sessions ??
          [];
        knownSessionIdsByProjectRef.current.set(
          target,
          new Set(targetSessions.map((item) => item.id)),
        );
        const warm = useIdeStore.getState().pool.some((item) => item.project === target);
        if (warm) {
          pendingCommandsRef.current.delete(target);
          touchPoolEntry(target);
          setActiveSessionId("");
          await dispatchCommandWithRetry(target, "newSession");
          return;
        }
        pendingCommandsRef.current.set(target, { method: "newSession" });
        try {
          const ticket = await requestTicket(target);
          if (!mountedRef.current || selectionSeqRef.current !== seq) {
            if (pendingCommandsRef.current.get(target)?.method === "newSession") {
              pendingCommandsRef.current.delete(target);
            }
            return;
          }
          ensurePoolEntry(ticket.project || target, ticket.guest_folder, ticket.url);
          setActiveSessionId("");
        } catch (error) {
          if (pendingCommandsRef.current.get(target)?.method === "newSession") {
            pendingCommandsRef.current.delete(target);
          }
          if (mountedRef.current && selectionSeqRef.current === seq) {
            onNotify?.(error instanceof Error ? error.message : String(error));
          }
        }
      } finally {
        newConversationLockRef.current = false;
      }
    },
    [
      activeProject,
      dispatchCommandWithRetry,
      ensurePoolEntry,
      onNotify,
      onSelectProjectSync,
      requestTicket,
      sessionsData?.projects,
      setActiveSessionId,
      touchPoolEntry,
    ],
  );

  const toggleLayoutMode = useCallback(
    async (next?: IdeLayoutMode) => {
      if (switchingSourceRef.current) return;
      const target: IdeLayoutMode = next ?? (layoutMode === "pure" ? "ide" : "pure");
      const currentProject = activeProject || sessionsData?.projects?.[0]?.workspace || "";
      switchingSourceRef.current = true;
      try {
        await mutateMode({
          mode: target,
          ...(currentProject ? { project: currentProject } : {}),
        });
        if (!mountedRef.current) return;
        setLayoutMode(target);
        if (currentProject) {
          const isWarm = useIdeStore
            .getState()
            .pool.some((item) => item.project === currentProject);
          if (isWarm) {
            await dispatchCommandWithRetry(currentProject, "setLayoutMode", { mode: target });
          } else {
            const seq = ++selectionSeqRef.current;
            const ticket = await requestTicket(currentProject, target);
            if (!mountedRef.current || selectionSeqRef.current !== seq) return;
            ensurePoolEntry(ticket.project || currentProject, ticket.guest_folder, ticket.url);
          }
        }
      } catch (error) {
        if (mountedRef.current) {
          onNotify?.(error instanceof Error ? error.message : String(error));
        }
      } finally {
        switchingSourceRef.current = false;
      }
    },
    [
      activeProject,
      dispatchCommandWithRetry,
      ensurePoolEntry,
      layoutMode,
      mutateMode,
      onNotify,
      requestTicket,
      sessionsData?.projects,
      setLayoutMode,
    ],
  );

  const switchAccount = useCallback(
    async (accountId: string) => {
      if (switchingSourceRef.current) return;
      switchingSourceRef.current = true;
      const seq = ++selectionSeqRef.current;
      try {
        await mutateAccount(accountId);
        if (!mountedRef.current) return;
        invalidatePool();
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.ide.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.providers.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.claudeAccounts.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.proxy() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.status() }),
        ]);
        if (!mountedRef.current || selectionSeqRef.current !== seq) return;
        const target =
          useIdeStore.getState().activeProject ||
          activeProject ||
          sessionsData?.projects?.[0]?.workspace ||
          "";
        if (target) {
          const ticket = await requestTicket(target);
          if (!mountedRef.current || selectionSeqRef.current !== seq) return;
          ensurePoolEntry(ticket.project || target, ticket.guest_folder, ticket.url);
        }
      } catch (error) {
        if (mountedRef.current) {
          onNotify?.(error instanceof Error ? error.message : String(error));
        }
      } finally {
        switchingSourceRef.current = false;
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

  const switchProvider = useCallback(
    async (providerId: string) => {
      if (switchingSourceRef.current) return;
      switchingSourceRef.current = true;
      const seq = ++selectionSeqRef.current;
      try {
        await mutateProvider(providerId);
        if (!mountedRef.current) return;
        invalidatePool();
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.ide.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.providers.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.claudeAccounts.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.proxy() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.status() }),
        ]);
        if (!mountedRef.current || selectionSeqRef.current !== seq) return;
        const target =
          useIdeStore.getState().activeProject ||
          activeProject ||
          sessionsData?.projects?.[0]?.workspace ||
          "";
        if (target) {
          const ticket = await requestTicket(target);
          if (!mountedRef.current || selectionSeqRef.current !== seq) return;
          ensurePoolEntry(ticket.project || target, ticket.guest_folder, ticket.url);
        }
      } catch (error) {
        if (mountedRef.current) {
          onNotify?.(error instanceof Error ? error.message : String(error));
        }
      } finally {
        switchingSourceRef.current = false;
      }
    },
    [
      activeProject,
      ensurePoolEntry,
      invalidatePool,
      mutateProvider,
      onNotify,
      queryClient,
      requestTicket,
      sessionsData?.projects,
    ],
  );

  // Immediate theme synchronization to active guest code-server with gentle retry
  // while the companion extension socket finishes binding on fresh iframe loads,
  // plus short debounce during live color-picker drags.
  const activeEntryLoaded = pool.some((item) => item.project === activeProject && item.loaded);
  const themeSyncKeyRef = useRef("");
  useEffect(() => {
    if (!activeEntryLoaded) {
      themeSyncKeyRef.current = "";
      return undefined;
    }
    if (!ideStatus?.running || !activeProject) return undefined;
    const variant = getEffectiveVariant(appearance, systemDark);
    const theme = getActiveTheme(appearance, systemDark);
    const vars = themeVariables(theme, variant);
    const colors = {
      surface: vars["--paper"] || theme.surface,
      chrome: vars["--chrome"] || theme.surface,
      sidebar: vars["--sidebar"] || vars["--chrome"] || theme.surface,
      ink: vars["--ink"] || theme.ink,
      border: vars["--line"] || "",
      accent: vars["--accent"] || theme.accent,
    };
    const key = `${activeProject}:${variant}:${colors.surface}:${colors.chrome}:${colors.sidebar}:${colors.ink}:${colors.border}:${colors.accent}`;
    if (key === themeSyncKeyRef.current) return undefined;
    const isInitialSync = themeSyncKeyRef.current === "";
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retryDelays = [0, 600, 1400, 2600];
    const params = {
      variant,
      colorTheme: variant === "light" ? "Default Light Modern" : "Default Dark Modern",
      colors,
    };
    const attemptSync = (attempt: number) => {
      if (cancelled) return;
      void mutateCommand({
        project: activeProject,
        method: "syncTheme",
        params,
      })
        .then((res) => {
          if (cancelled) return;
          if (res && res.ok === false) {
            const nextDelay = retryDelays[attempt + 1];
            if (nextDelay !== undefined) {
              timer = globalThis.setTimeout(() => attemptSync(attempt + 1), nextDelay);
            }
            return;
          }
          themeSyncKeyRef.current = key;
        })
        .catch(() => {
          if (cancelled) return;
          const nextDelay = retryDelays[attempt + 1];
          if (nextDelay !== undefined) {
            timer = globalThis.setTimeout(() => attemptSync(attempt + 1), nextDelay);
          }
        });
    };
    if (isInitialSync) {
      attemptSync(0);
    } else {
      timer = globalThis.setTimeout(() => attemptSync(0), 120);
    }
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        globalThis.clearTimeout(timer);
      }
    };
  }, [appearance, systemDark, ideStatus?.running, activeProject, activeEntryLoaded, mutateCommand]);

  const toggleTerminal = useCallback(
    async (project?: string) => {
      const target = project || activeProject || sessionsData?.projects?.[0]?.workspace || "";
      if (!target) return;
      const warm = useIdeStore.getState().pool.some((item) => item.project === target);
      if (target !== activeProject || !warm) {
        if (!warm) {
          pendingCommandsRef.current.set(target, { method: "toggleTerminal" });
          await selectProject(target);
          return;
        }
        await selectProject(target);
      }
      await dispatchCommandWithRetry(target, "toggleTerminal");
    },
    [activeProject, dispatchCommandWithRetry, selectProject, sessionsData?.projects],
  );

  const newTerminal = useCallback(
    async (project?: string) => {
      const target = project || activeProject || sessionsData?.projects?.[0]?.workspace || "";
      if (!target) return;
      const warm = useIdeStore.getState().pool.some((item) => item.project === target);
      if (target !== activeProject || !warm) {
        if (!warm) {
          pendingCommandsRef.current.set(target, { method: "newTerminal" });
          await selectProject(target);
          return;
        }
        await selectProject(target);
      }
      await dispatchCommandWithRetry(target, "newTerminal");
    },
    [activeProject, dispatchCommandWithRetry, selectProject, sessionsData?.projects],
  );

  return {
    activeProject,
    activeSessionId,
    layoutMode,
    pool,
    selectProject,
    openSession,
    newConversation,
    toggleLayoutMode,
    toggleTerminal,
    newTerminal,
    switchAccount,
    switchProvider,
    markPoolLoaded,
    onFrameLoaded: handleFrameLoaded,
    ticketPending: ticketMutation.isPending,
    ticketError: ticketMutation.error ? ticketMutation.error.message : "",
    commandPending: commandMutation.isPending,
    modePending: modeMutation.isPending,
    accountPending: accountMutation.isPending,
    providerPending: providerMutation.isPending,
  };
}
