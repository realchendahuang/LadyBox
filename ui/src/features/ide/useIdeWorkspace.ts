import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, apiClient, unwrapApi } from "../../api";
import { queryKeys } from "../../api/query-client";
import type { components } from "../../api/schema";
import { themeVariables } from "../../appearance-state";
import type { ClaudeAccountProfile, ClaudeQuotaSnapshot } from "../../claude-accounts";
import { getActiveTheme, getEffectiveVariant, useAppearanceStore } from "../../stores/appearance";
import { type IdeLayoutMode, useIdeStore } from "../../stores/ide";
import { useWorkbenchStore } from "../../stores/workbench";
import type { ClaudeProviderActivateResponse } from "../providers/types";

export type IdeStatus = components["schemas"]["IDEStatusResponse"];
export type IdeSessionActivity = "" | "idle" | "running" | "waiting_permission" | "completed";
export type IdeSessionSummary = components["schemas"]["IDESessionSummary"] & {
  activity?: IdeSessionActivity;
  activity_summary?: string;
  pinned?: boolean;
  custom_title?: string;
};
export type IdeProjectSessions = Omit<components["schemas"]["IDEProjectSessions"], "sessions"> & {
  sessions: IdeSessionSummary[];
};
export type IdeProjectsSessionsResponse = Omit<
  components["schemas"]["IDEProjectsSessionsResponse"],
  "projects"
> & {
  projects: IdeProjectSessions[];
};
export type IdeTicketResponse = components["schemas"]["IDETicketResponse"];
export type IdeCommandResponse = components["schemas"]["IDECommandResponse"];
export type IdeCommandMethod = components["schemas"]["IDECommandRequest"]["method"];

export type IdeSessionManageAction = "pin" | "unpin" | "rename" | "delete";

export interface IdeSessionManageRequest {
  project: string;
  session_id: string;
  action: IdeSessionManageAction;
  title?: string;
}

export interface IdeSessionManageResponse {
  ok: boolean;
  session_id: string;
  pinned?: boolean;
  title?: string;
  deleted?: boolean;
}

export interface IdeAttachmentRequest {
  project: string;
  name: string;
  mime_type: string;
  data_base64: string;
}

export interface IdeAttachmentResponse {
  ok: boolean;
  host_path: string;
  guest_path: string;
  relative_path: string;
  size_bytes: number;
}

export interface IdeDiffFile {
  path: string;
  status: string;
  staged?: boolean;
  insertions: number;
  deletions: number;
  binary?: boolean;
  diff?: string;
}

export interface IdeDiffResponse {
  project: string;
  branch: string;
  dirty_count: number;
  insertions: number;
  deletions: number;
  is_git_repo: boolean;
  files: IdeDiffFile[];
}

export interface IdeDiffRevertResponse {
  ok: boolean;
  path: string;
}

export interface IdeHandoffRequest {
  project: string;
  session_id?: string;
}

export interface IdeHandoffResponse {
  ok: boolean;
  project_name: string;
  branch: string;
  session_title: string;
  changed_files: string[];
  summary: string;
}

export interface BrowserConsoleError {
  level?: string;
  message: string;
  source?: string;
  line?: number;
  timestamp?: string | number;
}

export interface BrowserCaptureFeedbackRequest {
  project: string;
  tab_id?: string;
}

export interface BrowserCaptureFeedbackResponse {
  ok: boolean;
  url: string;
  title: string;
  guest_image_path: string;
  relative_image_path: string;
  console_errors?: BrowserConsoleError[];
  prompt_snippet: string;
}

export interface AccountQuotaSummary {
  fiveHourRemain: number | null;
  fiveHourUsed: number | null;
  sevenDayRemain: number | null;
  sevenDayUsed: number | null;
  severity: "normal" | "warning" | "danger";
}

function parseQuotaWindow(
  snapshot: ClaudeQuotaSnapshot | undefined,
  nowSec: number,
): { used: number | null; remain: number | null } {
  if (!snapshot) return { used: null, remain: null };
  if (
    typeof snapshot.resets_at === "number" &&
    snapshot.resets_at > 0 &&
    snapshot.resets_at <= nowSec
  ) {
    return { used: null, remain: null };
  }
  if (typeof snapshot.used_percentage !== "number" || !Number.isFinite(snapshot.used_percentage)) {
    return { used: null, remain: null };
  }
  const used = Math.max(0, Math.min(100, Math.round(snapshot.used_percentage)));
  return { used, remain: 100 - used };
}

export function summarizeAccountQuota(
  account?: ClaudeAccountProfile | null,
  nowSec = Math.floor(Date.now() / 1000),
): AccountQuotaSummary {
  const five = parseQuotaWindow(account?.quota?.five_hour, nowSec);
  const seven = parseQuotaWindow(account?.quota?.seven_day, nowSec);
  const maxUsed = Math.max(five.used ?? -1, seven.used ?? -1);
  const severity = maxUsed >= 95 ? "danger" : maxUsed >= 80 ? "warning" : "normal";
  return {
    fiveHourRemain: five.remain,
    fiveHourUsed: five.used,
    sevenDayRemain: seven.remain,
    sevenDayUsed: seven.used,
    severity,
  };
}

export const ideDiffQueryKey = (project: string) =>
  [...queryKeys.ide.all(), "diff", project] as const;

export function useIdeProjectDiff(project: string, enabled: boolean) {
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  return useQuery<IdeDiffResponse | null>({
    queryKey: ideDiffQueryKey(project),
    enabled: Boolean(enabled && project),
    retry: false,
    staleTime: 6_000,
    refetchInterval: enabled && project && windowVisible ? 12_000 : false,
    refetchIntervalInBackground: false,
    queryFn: async ({ signal }) => {
      if (!project) return null;
      const raw = await api<Partial<IdeDiffResponse>>(
        `/ide/diff?project=${encodeURIComponent(project)}`,
        undefined,
        "GET",
        {},
        { signal },
      );
      if (!raw || typeof raw !== "object" || typeof raw.dirty_count !== "number") {
        return null;
      }
      return {
        project: raw.project ?? project,
        branch: raw.branch ?? "",
        dirty_count: raw.dirty_count,
        insertions: typeof raw.insertions === "number" ? raw.insertions : 0,
        deletions: typeof raw.deletions === "number" ? raw.deletions : 0,
        is_git_repo: raw.is_git_repo !== false,
        files: Array.isArray(raw.files) ? raw.files : [],
      };
    },
  });
}

export function ideManageSession(body: IdeSessionManageRequest): Promise<IdeSessionManageResponse> {
  return api<IdeSessionManageResponse>("/ide/sessions/manage", body, "POST");
}

export function ideUploadAttachment(body: IdeAttachmentRequest): Promise<IdeAttachmentResponse> {
  return api<IdeAttachmentResponse>("/ide/attachments", body, "POST");
}

export function ideRevertDiffFile(project: string, path: string): Promise<IdeDiffRevertResponse> {
  return api<IdeDiffRevertResponse>("/ide/diff/revert", { project, path }, "POST");
}

export function ideCreateHandoff(body: IdeHandoffRequest): Promise<IdeHandoffResponse> {
  return api<IdeHandoffResponse>("/ide/handoff", body, "POST");
}

export function browserCaptureFeedback(
  body: BrowserCaptureFeedbackRequest,
): Promise<BrowserCaptureFeedbackResponse> {
  return api<BrowserCaptureFeedbackResponse>("/browser/capture-feedback", body, "POST");
}

interface PendingIdeCommand {
  method: IdeCommandMethod;
  params?: Record<string, unknown>;
}

const COMMAND_RETRY_DELAYS_MS = [350, 700, 1200, 2000, 3000] as const;
const TICKET_BUSY_RETRY_DELAYS_MS = [350, 700, 1200, 1800, 2500, 3000] as const;
const TICKET_BUSY_MAX_WAIT_MS = 30_000;

export function isTransientTicketBusyError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (
      typeof code === "string" &&
      /^(?:job_busy|project_operation_busy|operation_busy|busy)$/i.test(code)
    ) {
      return true;
    }
    const status = (error as { status?: unknown }).status;
    if (status === 409) {
      const msg =
        error instanceof Error
          ? error.message
          : String((error as { message?: unknown }).message ?? "");
      if (/另一个操作仍在进行|环境操作仍在进行|另一个操作尚未结束|请稍候/.test(msg)) {
        return true;
      }
    }
  }
  return false;
}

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
  busy?: boolean;
  accounts?: readonly ClaudeAccountProfile[];
  onSelectProjectSync?: (project: string) => void;
  onAtomicSwitchAccount?: (accountId: string) => Promise<unknown>;
  onActivateProvider?: (providerId: string) => Promise<unknown>;
  onNotify?: (message: string) => void;
}

export function useIdeWorkspace({
  ideStatus,
  sessionsData,
  selectedProject,
  busy = false,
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
  const activeTicketKeyRef = useRef("");
  const lastTicketTargetRef = useRef("");
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const ticketRetryWaitersRef = useRef(new Set<() => void>());
  const ticketRetryTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [ticketError, setTicketError] = useState("");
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

  const wakeTicketRetryWaiters = useCallback(() => {
    for (const wake of [...ticketRetryWaitersRef.current]) {
      wake();
    }
  }, []);

  useEffect(() => {
    if (!busy) {
      wakeTicketRetryWaiters();
    }
  }, [busy, wakeTicketRetryWaiters]);

  useEffect(() => {
    if (!ideStatus?.available) {
      setTicketError("");
    }
  }, [ideStatus?.available]);

  useEffect(() => {
    mountedRef.current = true;
    const timers = commandTimersRef.current;
    const pending = pendingCommandsRef.current;
    const commandSeqs = commandSeqRef.current;
    const knownSessions = knownSessionIdsByProjectRef.current;
    const inflightTickets = ticketInflightRef.current;
    const ticketRetryTimers = ticketRetryTimersRef.current;
    const ticketRetryWaiters = ticketRetryWaitersRef.current;
    return () => {
      mountedRef.current = false;
      activeTicketKeyRef.current = "";
      selectionSeqRef.current += 1;
      for (const timer of timers.values()) {
        globalThis.clearTimeout(timer);
      }
      timers.clear();
      for (const timer of ticketRetryTimers.values()) {
        globalThis.clearTimeout(timer);
      }
      ticketRetryTimers.clear();
      for (const wake of [...ticketRetryWaiters]) {
        wake();
      }
      ticketRetryWaiters.clear();
      pending.clear();
      commandSeqs.clear();
      knownSessions.clear();
      inflightTickets.clear();
      useIdeStore.getState().invalidatePool();
    };
  }, []);

  const waitForTicketRetrySlot = useCallback(
    (inflightKey: string, delayMs: number, waitForIdle: boolean): Promise<boolean> =>
      new Promise((resolve) => {
        if (!mountedRef.current || activeTicketKeyRef.current !== inflightKey) {
          resolve(false);
          return;
        }
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onWake!: () => void;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) {
            globalThis.clearTimeout(timer);
            ticketRetryTimersRef.current.delete(timer);
          }
          ticketRetryWaitersRef.current.delete(onWake);
          resolve(mountedRef.current && activeTicketKeyRef.current === inflightKey);
        };
        onWake = () => {
          if (!mountedRef.current || activeTicketKeyRef.current !== inflightKey) {
            finish();
            return;
          }
          if (waitForIdle && !busyRef.current) {
            finish();
          }
        };
        ticketRetryWaitersRef.current.add(onWake);
        timer = globalThis.setTimeout(finish, delayMs);
        ticketRetryTimersRef.current.add(timer);
      }),
    [],
  );

  const ticketMutation = useMutation({
    mutationFn: async (vars: {
      inflightKey: string;
      project?: string;
      sessionId?: string;
      mode?: "" | IdeLayoutMode;
      themeVariant?: "" | "light" | "dark";
    }) => {
      const startedAt = Date.now();
      let idleAttempt = 0;
      for (;;) {
        try {
          return await unwrapApi(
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
          );
        } catch (error) {
          if (
            !mountedRef.current ||
            activeTicketKeyRef.current !== vars.inflightKey ||
            !isTransientTicketBusyError(error)
          ) {
            throw error;
          }
          const remaining = TICKET_BUSY_MAX_WAIT_MS - (Date.now() - startedAt);
          if (remaining <= 0) {
            throw error;
          }
          const currentlyBusy = busyRef.current;
          let delay: number;
          if (currentlyBusy) {
            delay = remaining;
          } else {
            const backoff = TICKET_BUSY_RETRY_DELAYS_MS[idleAttempt];
            if (backoff === undefined) {
              throw error;
            }
            idleAttempt += 1;
            delay = Math.min(remaining, backoff);
          }
          const shouldContinue = await waitForTicketRetrySlot(
            vars.inflightKey,
            delay,
            currentlyBusy,
          );
          if (!shouldContinue) {
            throw error;
          }
        }
      }
    },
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
    mutationFn: async (providerId: string): Promise<ClaudeProviderActivateResponse | undefined> => {
      if (onActivateProvider) {
        const res = await onActivateProvider(providerId);
        return res && typeof res === "object" ? (res as ClaudeProviderActivateResponse) : undefined;
      }
      return (await unwrapApi(
        apiClient.POST("/api/providers/{id}/activate", {
          params: { path: { id: providerId } },
        }),
        `/providers/${encodeURIComponent(providerId)}/activate`,
        "POST",
      )) as ClaudeProviderActivateResponse;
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
      lastTicketTargetRef.current = project;
      if (activeTicketKeyRef.current !== inflightKey) {
        activeTicketKeyRef.current = inflightKey;
        wakeTicketRetryWaiters();
      }
      const existing = ticketInflightRef.current.get(inflightKey);
      if (existing && !modeOverride) return existing;
      const themeVariant = getEffectiveVariant(appearance, systemDark);
      let promise!: Promise<IdeTicketResponse>;
      promise = mutateTicket({
        inflightKey,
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
    [appearance, layoutMode, mutateTicket, systemDark, wakeTicketRetryWaiters],
  );

  const selectProject = useCallback(
    async (project: string, forceReload = false) => {
      if (!project) return;
      const seq = ++selectionSeqRef.current;
      lastTicketTargetRef.current = project;
      setTicketError("");
      onSelectProjectSync?.(project);
      const warm = useIdeStore.getState().pool.find((item) => item.project === project);
      if (warm && !forceReload) {
        activeTicketKeyRef.current = "";
        wakeTicketRetryWaiters();
        touchPoolEntry(project);
        return;
      }
      try {
        const res = await requestTicket(project);
        if (!mountedRef.current || selectionSeqRef.current !== seq) return;
        setTicketError("");
        queryClient.setQueryData<IdeStatus | undefined>(queryKeys.ide.status(), (prev) =>
          prev ? { ...prev, available: true, running: true } : prev,
        );
        ensurePoolEntry(res.project || project, res.guest_folder, res.url);
      } catch (error) {
        if (mountedRef.current && selectionSeqRef.current === seq) {
          const message = error instanceof Error ? error.message : String(error);
          setTicketError(message);
          onNotify?.(message);
        }
        throw error;
      }
    },
    [
      ensurePoolEntry,
      onNotify,
      onSelectProjectSync,
      queryClient,
      requestTicket,
      touchPoolEntry,
      wakeTicketRetryWaiters,
    ],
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
    if (selectedChanged && selectedProject !== activeProject) {
      const selectedWarm = useIdeStore
        .getState()
        .pool.some((item) => item.project === selectedProject);
      if (busy && !selectedWarm) {
        return;
      }
      lastSelectedProjectRef.current = selectedProject;
      autoBootAttemptedRef.current = selectedProject;
      void selectProject(selectedProject).catch(() => {});
      return;
    }
    lastSelectedProjectRef.current = selectedProject;
    if (activeProject) {
      const inPool = useIdeStore.getState().pool.some((item) => item.project === activeProject);
      if (
        !inPool &&
        isKnownProject(activeProject) &&
        !switchingSourceRef.current &&
        !hasProjectTicketInflight(activeProject)
      ) {
        if (busy) return;
        if (autoBootAttemptedRef.current !== `rehydrate:${activeProject}`) {
          autoBootAttemptedRef.current = `rehydrate:${activeProject}`;
          void selectProject(activeProject, true).catch(() => {});
        }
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
    if (!candidate || busy || autoBootAttemptedRef.current === candidate) return;
    autoBootAttemptedRef.current = candidate;
    void selectProject(candidate).catch(() => {});
  }, [
    ideStatus?.available,
    ideStatus?.active_project,
    activeProject,
    busy,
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
      if (busy) {
        autoBootAttemptedRef.current = "";
        return;
      }
      void selectProject(activeProject, true).catch(() => {});
    }
  }, [
    pool.length,
    ideStatus?.available,
    activeProject,
    busy,
    hasProjectTicketInflight,
    selectProject,
  ]);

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
      if (busy) {
        autoBootAttemptedRef.current = "";
        return;
      }
      void selectProject(activeProject, true).catch(() => {});
    }
  }, [
    runtimeSourceKey,
    ideStatus?.available,
    activeProject,
    busy,
    hasProjectTicketInflight,
    invalidatePool,
    queryClient,
    selectProject,
  ]);

  const dispatchCommandWithRetry = useCallback(
    async function runCommand(
      project: string,
      method: IdeCommandMethod,
      params?: Record<string, unknown>,
      attempt = 0,
      seq?: number,
    ): Promise<void> {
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
            void runCommand(project, method, params, attempt + 1, runSeq);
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
      lastTicketTargetRef.current = project;
      setTicketError("");
      onSelectProjectSync?.(project);
      const warm = useIdeStore.getState().pool.some((item) => item.project === project);
      if (warm) {
        activeTicketKeyRef.current = "";
        wakeTicketRetryWaiters();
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
        setTicketError("");
        ensurePoolEntry(ticket.project || project, ticket.guest_folder, ticket.url);
        setActiveSessionId(sessionId);
      } catch (error) {
        const pending = pendingCommandsRef.current.get(project);
        if (pending?.method === "openSession" && pending.params?.sessionId === sessionId) {
          pendingCommandsRef.current.delete(project);
        }
        if (mountedRef.current && selectionSeqRef.current === seq) {
          const message = error instanceof Error ? error.message : String(error);
          setTicketError(message);
          onNotify?.(message);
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
      wakeTicketRetryWaiters,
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
        lastTicketTargetRef.current = target;
        setTicketError("");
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
          activeTicketKeyRef.current = "";
          wakeTicketRetryWaiters();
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
          setTicketError("");
          ensurePoolEntry(ticket.project || target, ticket.guest_folder, ticket.url);
          setActiveSessionId("");
        } catch (error) {
          if (pendingCommandsRef.current.get(target)?.method === "newSession") {
            pendingCommandsRef.current.delete(target);
          }
          if (mountedRef.current && selectionSeqRef.current === seq) {
            const message = error instanceof Error ? error.message : String(error);
            setTicketError(message);
            onNotify?.(message);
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
      wakeTicketRetryWaiters,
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
    async (accountId: string): Promise<boolean> => {
      if (switchingSourceRef.current) return false;
      switchingSourceRef.current = true;
      const seq = ++selectionSeqRef.current;
      try {
        await mutateAccount(accountId);
        if (!mountedRef.current) return false;
        invalidatePool();
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.ide.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.providers.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.claudeAccounts.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.proxy() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.status() }),
        ]);
        if (!mountedRef.current || selectionSeqRef.current !== seq) return false;
        const target =
          useIdeStore.getState().activeProject ||
          activeProject ||
          sessionsData?.projects?.[0]?.workspace ||
          "";
        if (target) {
          setTicketError("");
          const ticket = await requestTicket(target);
          if (!mountedRef.current || selectionSeqRef.current !== seq) return false;
          ensurePoolEntry(ticket.project || target, ticket.guest_folder, ticket.url);
        }
        return true;
      } catch (error) {
        if (mountedRef.current) {
          const message = error instanceof Error ? error.message : String(error);
          if (useIdeStore.getState().pool.length === 0) {
            setTicketError(message);
          }
          onNotify?.(message);
        }
        return false;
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
    async (providerId: string): Promise<boolean> => {
      if (switchingSourceRef.current) return false;
      switchingSourceRef.current = true;
      const seq = ++selectionSeqRef.current;
      try {
        const activateRes = await mutateProvider(providerId);
        if (!mountedRef.current) return false;
        const warning =
          typeof activateRes?.warning === "string" && activateRes.warning.trim()
            ? activateRes.warning.trim()
            : activateRes?.proxy_offline
              ? "当前处于离线或暂停外网状态，该供应商需经内置代理访问；配置并开启代理后请求才能连通。"
              : "";
        if (warning) {
          onNotify?.(warning);
        }
        invalidatePool();
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.ide.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.providers.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.claudeAccounts.all() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.proxy() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.status() }),
        ]);
        if (!mountedRef.current || selectionSeqRef.current !== seq) return false;
        const target =
          useIdeStore.getState().activeProject ||
          activeProject ||
          sessionsData?.projects?.[0]?.workspace ||
          "";
        if (target) {
          setTicketError("");
          const ticket = await requestTicket(target);
          if (!mountedRef.current || selectionSeqRef.current !== seq) return false;
          ensurePoolEntry(ticket.project || target, ticket.guest_folder, ticket.url);
        }
        return true;
      } catch (error) {
        if (mountedRef.current) {
          const message = error instanceof Error ? error.message : String(error);
          if (useIdeStore.getState().pool.length === 0) {
            setTicketError(message);
          }
          onNotify?.(message);
        }
        return false;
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
    const vars = themeVariables(theme, variant, {
      dhAccent: appearance.dhAccent,
      dhRadius: appearance.dhRadius,
      dhDensity: appearance.dhDensity,
      dhSurface: appearance.dhSurface,
      dhMotion: appearance.dhMotion,
      glassClarity: appearance.glassClarity,
    });
    const colors = {
      surface: vars["--paper"] || theme.surface,
      chrome: vars["--chrome"] || theme.surface,
      sidebar: vars["--sidebar"] || vars["--chrome"] || theme.surface,
      ink: vars["--ink"] || theme.ink,
      border: vars["--line"] || "",
      accent: vars["--accent"] || theme.accent,
    };
    const typography = {
      codeFontSize: appearance.codeFontSize,
      codeFontFamily: theme.fonts?.code?.trim() || "",
      claudeFontSize: appearance.claudeFontSize,
      claudeFontFamily: theme.fonts?.claude?.trim() || theme.fonts?.ui?.trim() || "",
    };
    const key = `${activeProject}:${variant}:${colors.surface}:${colors.chrome}:${colors.sidebar}:${colors.ink}:${colors.border}:${colors.accent}:${typography.codeFontSize}:${typography.codeFontFamily}:${typography.claudeFontSize}:${typography.claudeFontFamily}`;
    if (key === themeSyncKeyRef.current) return undefined;
    const isInitialSync = themeSyncKeyRef.current === "";
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retryDelays = [0, 600, 1400, 2600];
    const params = {
      variant,
      colorTheme: variant === "light" ? "Default Light Modern" : "Default Dark Modern",
      colors,
      typography,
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

  const manageSession = useCallback(
    async (
      project: string,
      sessionId: string,
      action: IdeSessionManageAction,
      title?: string,
    ): Promise<IdeSessionManageResponse | undefined> => {
      if (!project || !sessionId) return undefined;
      try {
        const res = await ideManageSession({
          project,
          session_id: sessionId,
          action,
          ...(title !== undefined ? { title } : {}),
        });
        if (
          action === "delete" &&
          useIdeStore.getState().activeProject === project &&
          useIdeStore.getState().activeSessionId === sessionId
        ) {
          setActiveSessionId("");
        }
        await queryClient.invalidateQueries({ queryKey: queryKeys.ide.sessions() });
        return res;
      } catch (error) {
        onNotify?.(error instanceof Error ? error.message : String(error));
        return undefined;
      }
    },
    [onNotify, queryClient, setActiveSessionId],
  );

  const retryTicket = useCallback(() => {
    const target =
      activeProject ||
      lastTicketTargetRef.current ||
      selectedProject ||
      sessionsData?.active_project ||
      ideStatus?.active_project ||
      sessionsData?.projects?.[0]?.workspace ||
      "";
    if (!target) return;
    void selectProject(target, true).catch(() => {});
  }, [
    activeProject,
    ideStatus?.active_project,
    selectProject,
    selectedProject,
    sessionsData?.active_project,
    sessionsData?.projects,
  ]);

  const knownProjects = sessionsData?.projects;
  const isKnownProjectCandidate = (proj: string) =>
    Boolean(proj) && (!knownProjects || knownProjects.some((item) => item.workspace === proj));
  const hasWarmActiveProject = Boolean(
    activeProject && pool.some((item) => item.project === activeProject),
  );
  const busyBootCandidate =
    (isKnownProjectCandidate(activeProject) ? activeProject : "") ||
    (isKnownProjectCandidate(selectedProject) ? selectedProject : "") ||
    (isKnownProjectCandidate(sessionsData?.active_project ?? "")
      ? (sessionsData?.active_project ?? "")
      : "") ||
    (isKnownProjectCandidate(ideStatus?.active_project ?? "")
      ? (ideStatus?.active_project ?? "")
      : "") ||
    knownProjects?.[0]?.workspace ||
    "";
  const waitingForBusyBoot = Boolean(
    busy && ideStatus?.available && !hasWarmActiveProject && busyBootCandidate,
  );

  return {
    activeProject,
    activeSessionId,
    layoutMode,
    pool,
    selectProject,
    retryTicket,
    openSession,
    newConversation,
    toggleLayoutMode,
    toggleTerminal,
    newTerminal,
    manageSession,
    switchAccount,
    switchProvider,
    markPoolLoaded,
    onFrameLoaded: handleFrameLoaded,
    ticketPending: ticketMutation.isPending || waitingForBusyBoot,
    ticketError,
    commandPending: commandMutation.isPending,
    modePending: modeMutation.isPending,
    accountPending: accountMutation.isPending,
    providerPending: providerMutation.isPending,
  };
}
