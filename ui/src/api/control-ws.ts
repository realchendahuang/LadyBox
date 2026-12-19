import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  type ClientContext,
  getClientContext,
  runtimeSocketURL,
  useClientContextStore,
} from "../stores/client-context";
import { useIdeStore } from "../stores/ide";
import { useWorkbenchStore } from "../stores/workbench";
import { type BrowserSnapshot, useWorkspaceStore, type WorkspaceTab } from "../stores/workspace";
import { isAppWindowVisible, queryKeys } from "./query-client";
import type { SecureLoginStatusResponse } from "./secure-login";

export type ControlTopic =
  | "status"
  | "browser.event"
  | "downloads"
  | "safety"
  | "claude.accounts"
  | "diagnostics"
  | "ide.status"
  | "ide.sessions"
  | "secure_login_state";

export type ControlEventType = "hello" | "heartbeat" | ControlTopic;

export interface ControlEnvelope<T = unknown> {
  seq: number;
  type: ControlEventType;
  timestamp: string;
  payload: T;
}

export interface ControlClientMessage {
  type: "ping" | "subscribe";
  topics?: ControlTopic[];
}

export interface ControlHelloPayload {
  protocol: number;
  epoch?: string;
  head_seq: number;
  oldest_seq: number;
  resumed_from?: number;
  replay_truncated: boolean;
  reset?: boolean;
  connection_id?: string;
}

export interface ControlHeartbeatPayload {
  head_seq: number;
  pong?: boolean;
}

export interface ControlStatusPayload {
  ready: boolean;
  vm_running: boolean;
  browser_mode?: "host-native" | "vnc" | (string & {});
  workspace?: string;
  job: {
    id?: string;
    running: boolean;
    kind?: string;
    message?: string;
    error?: string;
    recovery?: string;
    log?: string;
    [key: string]: unknown;
  };
  location?: Record<string, unknown>;
  network_error?: string;
  project_error?: string;
  environment_update_required?: boolean;
  environment_update_error?: string;
  data?: Record<string, unknown>;
}

export interface ControlBrowserEventPayload {
  kind: "snapshot" | "clipboard" | "native-clipboard" | "copy-expired";
  event_id?: string;
  state?: BrowserSnapshot;
  clipboard?: unknown;
}

export interface ControlDownloadsPayload {
  target?: "browser" | "desktop" | "all";
  revision?: number;
  uploads?: unknown[];
  downloads?: unknown[];
  opens?: unknown[];
}

export interface ControlSafetyPayload {
  gate?: Record<string, unknown> | null;
  report?: Record<string, unknown> | null;
  exit_ip?: string;
  proxy_configured?: boolean;
  network_paused?: boolean;
  verified_at?: string;
  error?: string;
  network_error?: string;
}

export interface ControlClaudeAccountsPayload {
  accounts?: unknown[];
  scheduling?: Record<string, unknown>;
  pending_login?: string;
  usage_panel_running?: boolean;
  data?: Record<string, unknown>;
}

export interface ControlDiagnosticsPayload {
  level?: string;
  source?: string;
  message?: string;
  size_bytes?: number;
  count?: number;
}

export interface ControlIdeStatusPayload {
  available: boolean;
  running: boolean;
  origin?: string;
  port?: number;
  mode?: string;
  active_project?: string;
  active_account_id?: string;
  code_server_version?: string;
  claude_ext_version?: string;
  error?: string;
}

export interface ControlIdeSessionItem {
  id: string;
  title: string;
  updated_at: number;
  running: boolean;
  active: boolean;
  size_bytes?: number;
  model?: string;
}

export interface ControlIdeProjectGroup {
  workspace: string;
  name: string;
  guest_folder: string;
  sessions: ControlIdeSessionItem[];
}

export interface ControlIdeSessionsPayload {
  projects: ControlIdeProjectGroup[];
  active_project?: string;
  updated_at: string;
  error?: string;
}

export type ControlSecureLoginStatePayload = SecureLoginStatusResponse;

export interface ControlPayloadMap {
  hello: ControlHelloPayload;
  heartbeat: ControlHeartbeatPayload;
  status: ControlStatusPayload;
  "browser.event": ControlBrowserEventPayload;
  downloads: ControlDownloadsPayload;
  safety: ControlSafetyPayload;
  "claude.accounts": ControlClaudeAccountsPayload;
  diagnostics: ControlDiagnosticsPayload;
  "ide.status": ControlIdeStatusPayload;
  "ide.sessions": ControlIdeSessionsPayload;
  secure_login_state: ControlSecureLoginStatePayload;
}

export type ControlConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed";

export interface ControlWSState {
  status: ControlConnectionStatus;
  lastSeq: number;
  reconnectAttempt: number;
  lastHello: ControlHelloPayload | null;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
}

export interface ControlWSOptions {
  topics?: ControlTopic[];
  initialSeq?: number;
  seqQueryParam?: "since" | "last_seq";
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: number;
  pingIntervalMs?: number;
  createSocket?: (url: string) => WebSocketLike;
  buildUrl?: (lastSeq: number, topics?: ControlTopic[], epoch?: string) => string;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  isWindowVisible?: () => boolean;
  onError?: (error: unknown) => void;
}

export type ControlEventListener<K extends ControlEventType = ControlEventType> = (
  payload: ControlPayloadMap[K],
  envelope: ControlEnvelope<ControlPayloadMap[K]>,
) => void;

export type ControlAnyListener = (envelope: ControlEnvelope<unknown>) => void;
export type ControlStateListener = (state: ControlWSState) => void;

const WS_OPEN = 1;

export function computeBackoffDelay(
  attempt: number,
  {
    baseDelayMs = 500,
    maxDelayMs = 30_000,
    jitter = 0.2,
    random = Math.random,
  }: Pick<ControlWSOptions, "baseDelayMs" | "maxDelayMs" | "jitter" | "random"> = {},
): number {
  const exponent = Math.max(0, attempt);
  const raw = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  if (jitter <= 0) return Math.round(raw);
  const offset = (random() * 2 - 1) * jitter * raw;
  return Math.max(0, Math.round(raw + offset));
}

export function buildControlWSUrl(
  lastSeq: number,
  topics?: ControlTopic[],
  seqQueryParam: "since" | "last_seq" = "since",
  context: ClientContext = getClientContext(),
  epoch?: string,
): string {
  const params = new URLSearchParams();
  if (lastSeq > 0) {
    params.set(seqQueryParam, String(lastSeq));
  }
  if (epoch) {
    params.set("epoch", epoch);
  }
  if (topics?.length) {
    params.set("topics", topics.join(","));
  }
  const qs = params.toString();
  return runtimeSocketURL(qs ? `/control/ws?${qs}` : "/control/ws", context);
}

export class ControlWSClient {
  private readonly options: Required<
    Pick<
      ControlWSOptions,
      | "seqQueryParam"
      | "baseDelayMs"
      | "maxDelayMs"
      | "jitter"
      | "pingIntervalMs"
      | "createSocket"
      | "buildUrl"
      | "random"
      | "setTimer"
      | "clearTimer"
      | "isWindowVisible"
    >
  > &
    Pick<ControlWSOptions, "topics" | "onError">;

  private socket: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private visibilityCleanup: (() => void) | null = null;
  private shouldReconnect = false;
  private serverEpoch = "";
  private state: ControlWSState;

  private readonly eventListeners = new Map<ControlEventType, Set<ControlEventListener>>();
  private readonly anyListeners = new Set<ControlAnyListener>();
  private readonly stateListeners = new Set<ControlStateListener>();

  constructor(options: ControlWSOptions = {}) {
    const seqQueryParam = options.seqQueryParam ?? "since";
    this.options = {
      topics: options.topics,
      seqQueryParam,
      baseDelayMs: options.baseDelayMs ?? 500,
      maxDelayMs: options.maxDelayMs ?? 30_000,
      jitter: options.jitter ?? 0.2,
      pingIntervalMs: options.pingIntervalMs ?? 25_000,
      createSocket:
        options.createSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike),
      buildUrl:
        options.buildUrl ??
        ((lastSeq, topics, epoch) =>
          buildControlWSUrl(lastSeq, topics, seqQueryParam, getClientContext(), epoch)),
      random: options.random ?? Math.random,
      setTimer: options.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
      clearTimer: options.clearTimer ?? ((id) => globalThis.clearTimeout(id)),
      isWindowVisible: options.isWindowVisible ?? isAppWindowVisible,
      onError: options.onError,
    };
    this.state = {
      status: "idle",
      lastSeq: options.initialSeq ?? 0,
      reconnectAttempt: 0,
      lastHello: null,
    };
  }

  getState(): ControlWSState {
    return { ...this.state };
  }

  getLastSeq(): number {
    return this.state.lastSeq;
  }

  connect(): void {
    this.clearReconnectTimer();
    this.shouldReconnect = true;
    this.ensureVisibilityListener();
    if (this.socket) return;
    this.openSocket();
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.clearReconnectTimer();
    this.clearPingTimer();
    this.clearVisibilityListener();
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close(1000, "client disconnect");
      } catch {
        // Socket may already be closed.
      }
    }
    this.updateState({ status: "closed", reconnectAttempt: 0 });
  }

  send(message: ControlClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== WS_OPEN) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch (error) {
      this.options.onError?.(error);
      return false;
    }
  }

  sendPing(): boolean {
    return this.send({ type: "ping" });
  }

  subscribe(topics: ControlTopic[]): boolean {
    this.options.topics = topics;
    return this.send({ type: "subscribe", topics });
  }

  on<K extends ControlEventType>(eventType: K, listener: ControlEventListener<K>): () => void {
    let bucket = this.eventListeners.get(eventType);
    if (!bucket) {
      bucket = new Set();
      this.eventListeners.set(eventType, bucket);
    }
    const wrapped = listener as ControlEventListener;
    bucket.add(wrapped);
    return () => {
      bucket?.delete(wrapped);
    };
  }

  onAny(listener: ControlAnyListener): () => void {
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  onStateChange(listener: ControlStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private openSocket(): void {
    this.updateState({
      status: this.state.reconnectAttempt > 0 ? "reconnecting" : "connecting",
    });
    const url = this.options.buildUrl(
      this.state.lastSeq,
      this.options.topics,
      this.serverEpoch || undefined,
    );
    let sock: WebSocketLike;
    try {
      sock = this.options.createSocket(url);
    } catch (error) {
      this.options.onError?.(error);
      this.scheduleReconnect();
      return;
    }
    this.socket = sock;

    sock.onopen = () => {
      if (this.socket !== sock) return;
      this.updateState({ status: "connected" });
      this.startPingTimer();
    };

    sock.onmessage = (event) => {
      if (this.socket !== sock) return;
      this.handleMessage(event.data);
    };

    sock.onerror = (event) => {
      if (this.socket !== sock) return;
      this.options.onError?.(event);
    };

    sock.onclose = () => {
      if (this.socket !== sock) return;
      this.socket = null;
      this.clearPingTimer();
      if (this.shouldReconnect) {
        this.scheduleReconnect();
      } else {
        this.updateState({ status: "closed" });
      }
    };
  }

  private handleMessage(raw: string): void {
    let envelope: ControlEnvelope<unknown>;
    try {
      envelope = JSON.parse(raw) as ControlEnvelope<unknown>;
    } catch (error) {
      this.options.onError?.(error);
      return;
    }
    if (!envelope || typeof envelope.type !== "string") return;

    if (envelope.type === "hello") {
      const hello = envelope.payload as ControlHelloPayload;
      const incomingEpoch = typeof hello?.epoch === "string" ? hello.epoch : "";
      const epochChanged = Boolean(
        this.serverEpoch && incomingEpoch && incomingEpoch !== this.serverEpoch,
      );
      if (incomingEpoch) {
        this.serverEpoch = incomingEpoch;
      }
      const effectiveReset = Boolean(hello?.reset || epochChanged);
      const normalizedHello = effectiveReset && hello ? { ...hello, reset: true } : hello;
      if (effectiveReset && hello && !hello.reset) {
        envelope = { ...envelope, payload: normalizedHello };
      }
      const nextSeq = effectiveReset ? 0 : this.state.lastSeq;
      this.updateState({
        status: "connected",
        reconnectAttempt: 0,
        lastHello: normalizedHello ?? null,
        lastSeq: nextSeq,
      });
    } else if (typeof envelope.seq === "number" && envelope.seq > 0) {
      if (envelope.seq <= this.state.lastSeq) {
        return;
      }
      // Track monotonic sequence internally without broadcasting a React state
      // change on every single event frame (which would re-render AppContent).
      this.state = { ...this.state, lastSeq: envelope.seq };
    }

    const bucket = this.eventListeners.get(envelope.type);
    if (bucket) {
      for (const listener of bucket) {
        listener(envelope.payload as never, envelope as ControlEnvelope<never>);
      }
    }
    for (const listener of this.anyListeners) {
      listener(envelope);
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const attempt = this.state.reconnectAttempt;
    const delay = computeBackoffDelay(attempt, this.options);
    this.updateState({
      status: "reconnecting",
      reconnectAttempt: attempt + 1,
    });
    this.reconnectTimer = this.options.setTimer(() => {
      this.reconnectTimer = null;
      if (this.shouldReconnect && !this.socket) {
        this.openSocket();
      }
    }, delay);
  }

  private ensureVisibilityListener(): void {
    if (
      this.visibilityCleanup ||
      typeof window === "undefined" ||
      typeof document === "undefined"
    ) {
      return;
    }
    const handleVisibility = () => {
      if (!this.options.isWindowVisible()) {
        this.clearPingTimer();
        return;
      }
      if (this.socket?.readyState === WS_OPEN) {
        if (this.options.pingIntervalMs > 0) {
          this.sendPing();
        }
        this.startPingTimer();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("cage-window-visibility", handleVisibility);
    this.visibilityCleanup = () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("cage-window-visibility", handleVisibility);
    };
  }

  private clearVisibilityListener(): void {
    this.visibilityCleanup?.();
    this.visibilityCleanup = null;
  }

  private startPingTimer(): void {
    this.clearPingTimer();
    if (this.options.pingIntervalMs <= 0 || !this.options.isWindowVisible()) return;
    this.pingTimer = globalThis.setInterval(() => {
      if (!this.options.isWindowVisible()) {
        this.clearPingTimer();
        return;
      }
      this.sendPing();
    }, this.options.pingIntervalMs);
  }

  private clearPingTimer(): void {
    if (this.pingTimer !== null) {
      globalThis.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.options.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private updateState(patch: Partial<ControlWSState>): void {
    this.state = { ...this.state, ...patch };
    const snapshot = this.getState();
    for (const listener of this.stateListeners) {
      listener(snapshot);
    }
  }
}

export function createControlWSClient(options?: ControlWSOptions): ControlWSClient {
  return new ControlWSClient(options);
}

export interface ControlDispatchCallbacks {
  onHello?: (payload: ControlHelloPayload) => void;
  onStatus?: (payload: ControlStatusPayload) => void;
  onBrowserClipboard?: (clipboard: unknown, kind: "clipboard" | "native-clipboard") => void;
  onBrowserCopyExpired?: (eventId?: string) => void;
  onDownloads?: (payload: ControlDownloadsPayload) => void;
  onSafety?: (payload: ControlSafetyPayload) => void;
  onClaudeAccounts?: (payload: ControlClaudeAccountsPayload) => void;
  onDiagnostics?: (payload: ControlDiagnosticsPayload) => void;
  onIdeStatus?: (payload: ControlIdeStatusPayload) => void;
  onIdeSessions?: (payload: ControlIdeSessionsPayload) => void;
  onSecureLoginState?: (payload: ControlSecureLoginStatePayload) => void;
}

function applyBrowserSnapshot(snapshot: BrowserSnapshot): void {
  const workbench = useWorkbenchStore.getState();
  const workspace = useWorkspaceStore.getState();

  workbench.setBrowserError("");

  const previousPair = workspace.browser.split;
  const localLayout = workspace.layout;
  const incomingTabs: WorkspaceTab[] = Array.isArray(snapshot.tabs) ? snapshot.tabs : [];

  if (
    previousPair &&
    !snapshot.split &&
    localLayout.other &&
    [localLayout.active, localLayout.other].includes(previousPair.left) &&
    [localLayout.active, localLayout.other].includes(previousPair.right)
  ) {
    const survivor = incomingTabs.some((tab) => tab.id === localLayout.active)
      ? localLayout.active
      : localLayout.other;
    workspace.setLayout({ active: survivor });
  }

  workspace.setBrowser((previous) => ({ ...previous, ...snapshot }));
  workspace.mergeBrowserTabs(incomingTabs);

  if (snapshot.active && snapshot.focus) {
    workbench.setHome(false);
  }

  const activeId = workspace.layout.active;
  if (
    snapshot.active &&
    (snapshot.focus || !activeId || (!workspace.layout.other && !activeId.startsWith("terminal:")))
  ) {
    workspace.setActive(snapshot.active);
  }
}

const lastSafetySignatureByClient = new WeakMap<QueryClient, string>();

function safetyGateUntilPhase(until: unknown, now = Date.now()): string {
  if (typeof until !== "string" || !until.trim()) return "none";
  const parsed = Date.parse(until);
  if (!Number.isFinite(parsed)) return "invalid";
  return parsed > now ? "active" : "expired";
}

function safetyStateSignature(safety: ControlSafetyPayload | null | undefined): string {
  if (!safety || typeof safety !== "object") return "empty";
  const raw = safety as Record<string, unknown>;
  const gate =
    safety.gate && typeof safety.gate === "object"
      ? (safety.gate as Record<string, unknown>)
      : null;
  const report =
    safety.report && typeof safety.report === "object"
      ? (safety.report as { checks?: Array<{ id?: unknown; state?: unknown }> })
      : null;
  const checksSummary = Array.isArray(report?.checks)
    ? report.checks
        .map((check) => `${String(check?.id ?? "")}:${String(check?.state ?? "")}`)
        .join(",")
    : "";
  return JSON.stringify([
    gate ? String(gate.mode ?? "") : "none",
    gate ? safetyGateUntilPhase(gate.until) : "none",
    gate ? String(gate.reason ?? "") : "",
    String(safety.exit_ip ?? ""),
    raw.proxy_configured ?? null,
    raw.network_paused ?? null,
    String(safety.error ?? ""),
    String(safety.network_error ?? ""),
    checksSummary,
  ]);
}

export function dispatchControlEnvelope(
  envelope: ControlEnvelope<unknown>,
  targetQueryClient: QueryClient,
  callbacks: ControlDispatchCallbacks = {},
): void {
  const workbench = useWorkbenchStore.getState();

  switch (envelope.type) {
    case "hello": {
      const hello = envelope.payload as ControlHelloPayload;
      workbench.setConnectionError("");
      if (hello.reset || hello.replay_truncated) {
        lastSafetySignatureByClient.delete(targetQueryClient);
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.status() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.browser.tabs() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.browser.secureLogin() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.terminals.list() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.safety.all() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.claudeAccounts.all() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.providers.all() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.ide.all() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.proxy() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.cliSessions.all() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.environment.resources() });
      }
      callbacks.onHello?.(hello);
      break;
    }

    case "heartbeat":
      break;

    case "status": {
      const status = envelope.payload as ControlStatusPayload;
      workbench.setConnectionError("");
      const { data, ...summary } = status;
      const nextStatus = data && typeof data === "object" ? { ...summary, ...data } : summary;
      const prevCached = targetQueryClient.getQueryData<Record<string, unknown>>(
        queryKeys.status(),
      );
      const currentStart = workbench.startRequest;
      if (currentStart) {
        const prevJobId = (prevCached?.job as { id?: string } | undefined)?.id ?? "";
        const incomingJob = (nextStatus as Record<string, unknown>).job as
          | { id?: string; running?: boolean; kind?: string }
          | undefined;
        const incomingVmRunning = Boolean((nextStatus as Record<string, unknown>).vm_running);
        const matchedStartJob = Boolean(currentStart.id && incomingJob?.id === currentStart.id);
        const supersededByOtherJob = Boolean(
          incomingJob?.id &&
          (!currentStart.id || incomingJob.id !== currentStart.id) &&
          (incomingJob.running || incomingJob.id !== prevJobId),
        );
        const vmChangedWithoutStart = Boolean(
          prevCached &&
          Boolean(prevCached.vm_running) !== incomingVmRunning &&
          !(incomingJob?.running && incomingJob.kind === "start"),
        );
        if (matchedStartJob || supersededByOtherJob || vmChangedWithoutStart) {
          workbench.setStartRequest(null);
        }
      }
      targetQueryClient.setQueryData(queryKeys.status(), (previous: unknown) =>
        previous && typeof previous === "object"
          ? { ...(previous as Record<string, unknown>), ...nextStatus }
          : nextStatus,
      );
      const prevJob = prevCached?.job as { id?: string; running?: boolean } | undefined;
      const nextJob = (nextStatus as Record<string, unknown>).job as
        | { id?: string; running?: boolean }
        | undefined;
      const jobFinished = Boolean(
        nextJob &&
        !nextJob.running &&
        (prevJob?.running || (nextJob.id && nextJob.id !== prevJob?.id)),
      );
      if (
        prevCached &&
        (prevCached.vm_running !== (nextStatus as Record<string, unknown>).vm_running ||
          JSON.stringify(prevCached.proxy) !==
            JSON.stringify((nextStatus as Record<string, unknown>).proxy) ||
          JSON.stringify(prevCached.job) !==
            JSON.stringify((nextStatus as Record<string, unknown>).job))
      ) {
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.proxy() });
      }
      if (
        prevCached &&
        (prevCached.vm_running !== (nextStatus as Record<string, unknown>).vm_running ||
          jobFinished)
      ) {
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() });
      }
      callbacks.onStatus?.(status);
      break;
    }

    case "browser.event": {
      const event = envelope.payload as ControlBrowserEventPayload;
      if (event.kind === "snapshot" && event.state) {
        const cachedStatus = targetQueryClient.getQueryData<{
          vm_running?: boolean;
          ready?: boolean;
        }>(queryKeys.status());
        if (cachedStatus?.vm_running && cachedStatus?.ready) {
          applyBrowserSnapshot(event.state);
          targetQueryClient.setQueryData(queryKeys.browser.tabs(), event.state);
        }
      } else if (event.kind === "clipboard" || event.kind === "native-clipboard") {
        callbacks.onBrowserClipboard?.(event.clipboard, event.kind);
      } else if (event.kind === "copy-expired") {
        callbacks.onBrowserCopyExpired?.(event.event_id);
      }
      break;
    }

    case "downloads": {
      const downloads = envelope.payload as ControlDownloadsPayload;
      targetQueryClient.setQueryData(queryKeys.browser.downloads(), downloads);
      if (downloads.downloads || downloads.uploads) {
        useWorkspaceStore.getState().setBrowser((previous) => ({
          ...previous,
          ...(downloads.downloads ? { downloads: downloads.downloads } : {}),
          ...(downloads.uploads ? { uploads: downloads.uploads } : {}),
        }));
      }
      callbacks.onDownloads?.(downloads);
      break;
    }

    case "safety": {
      const safety = envelope.payload as ControlSafetyPayload;
      const prevCachedSafety = targetQueryClient.getQueryData<ControlSafetyPayload>(
        queryKeys.safety.all(),
      );
      const prevSignature =
        lastSafetySignatureByClient.get(targetQueryClient) ??
        (prevCachedSafety ? safetyStateSignature(prevCachedSafety) : undefined);
      const nextSignature = safetyStateSignature(safety);
      lastSafetySignatureByClient.set(targetQueryClient, nextSignature);

      targetQueryClient.setQueryData(queryKeys.safety.all(), safety);
      targetQueryClient.setQueryData(queryKeys.status(), (previous: unknown) => {
        if (!previous || typeof previous !== "object") return previous;
        const prev = previous as Record<string, unknown>;
        return {
          ...prev,
          safety: {
            ...(typeof prev.safety === "object" && prev.safety ? prev.safety : {}),
            ...safety,
          },
        };
      });
      if (prevSignature !== nextSignature) {
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.proxy() });
        void targetQueryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() });
      }
      callbacks.onSafety?.(safety);
      break;
    }

    case "claude.accounts": {
      const payload = envelope.payload as ControlClaudeAccountsPayload;
      targetQueryClient.setQueryData(queryKeys.claudeAccounts.all(), payload.data ?? payload);
      callbacks.onClaudeAccounts?.(payload);
      break;
    }

    case "diagnostics": {
      const payload = envelope.payload as ControlDiagnosticsPayload;
      void targetQueryClient.invalidateQueries({ queryKey: queryKeys.diagnostics.all() });
      callbacks.onDiagnostics?.(payload);
      break;
    }

    case "ide.status": {
      const payload = envelope.payload as ControlIdeStatusPayload;
      const clientContext = getClientContext();
      const normalized =
        clientContext.ide_origin && clientContext.ide_port
          ? { ...payload, origin: clientContext.ide_origin, port: clientContext.ide_port }
          : payload;
      targetQueryClient.setQueryData(queryKeys.ide.status(), normalized);
      callbacks.onIdeStatus?.(normalized);
      break;
    }

    case "ide.sessions": {
      const payload = envelope.payload as ControlIdeSessionsPayload;
      targetQueryClient.setQueryData(queryKeys.ide.sessions(), payload);
      void targetQueryClient.invalidateQueries({ queryKey: queryKeys.cliSessions.all() });
      callbacks.onIdeSessions?.(payload);
      break;
    }

    case "secure_login_state": {
      const payload = envelope.payload as ControlSecureLoginStatePayload;
      useIdeStore.getState().applySecureLoginState(payload);
      targetQueryClient.setQueryData(queryKeys.browser.secureLogin(), payload);
      callbacks.onSecureLoginState?.(payload);
      break;
    }
  }
}

let activeControlWSConnections = 0;
const controlWSConnectionListeners = new Set<() => void>();

function notifyControlWSConnectionChange(): void {
  for (const listener of controlWSConnectionListeners) {
    listener();
  }
}

export function isControlWSConnected(): boolean {
  return activeControlWSConnections > 0;
}

export function useControlWSConnected(): boolean {
  return useSyncExternalStore(
    (listener) => {
      controlWSConnectionListeners.add(listener);
      return () => {
        controlWSConnectionListeners.delete(listener);
      };
    },
    isControlWSConnected,
    () => false,
  );
}

export function attachControlWSToStores(
  client: ControlWSClient,
  targetQueryClient: QueryClient,
  callbacks: ControlDispatchCallbacks = {},
): () => void {
  return client.onAny((envelope) => {
    dispatchControlEnvelope(envelope, targetQueryClient, callbacks);
  });
}

export interface UseControlWebSocketOptions extends ControlWSOptions {
  enabled?: boolean;
  queryClient: QueryClient;
  callbacks?: ControlDispatchCallbacks;
}

export function useControlWebSocket({
  enabled = true,
  queryClient: targetQueryClient,
  callbacks,
  topics,
  ...clientOptions
}: UseControlWebSocketOptions): ControlWSState {
  const [state, setState] = useState<ControlWSState>({
    status: "idle",
    lastSeq: clientOptions.initialSeq ?? 0,
    reconnectAttempt: 0,
    lastHello: null,
  });

  const connectionId = useClientContextStore((store) => store.context.connection_id);
  const topicsKey = topics?.join(",") ?? "";
  const clientOptionsRef = useRef(clientOptions);
  clientOptionsRef.current = clientOptions;
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  useEffect(() => {
    if (!enabled) return undefined;
    const resolvedTopics = topicsKey ? (topicsKey.split(",") as ControlTopic[]) : undefined;
    const seqParam = clientOptionsRef.current.seqQueryParam ?? "since";
    const client = new ControlWSClient({
      ...clientOptionsRef.current,
      topics: resolvedTopics,
      buildUrl:
        clientOptionsRef.current.buildUrl ??
        ((lastSeq, activeTopics, epoch) =>
          buildControlWSUrl(
            lastSeq,
            activeTopics,
            seqParam,
            {
              ...getClientContext(),
              connection_id: connectionId,
            },
            epoch,
          )),
    });
    let markedConnected = false;
    const unsubState = client.onStateChange((next) => {
      const nowConnected = next.status === "connected";
      if (nowConnected !== markedConnected) {
        markedConnected = nowConnected;
        activeControlWSConnections = Math.max(
          0,
          activeControlWSConnections + (nowConnected ? 1 : -1),
        );
        notifyControlWSConnectionChange();
      }
      setState(next);
    });
    const unsubDispatch = attachControlWSToStores(client, targetQueryClient, {
      onHello: (payload) => callbacksRef.current?.onHello?.(payload),
      onStatus: (payload) => callbacksRef.current?.onStatus?.(payload),
      onBrowserClipboard: (clip, kind) => callbacksRef.current?.onBrowserClipboard?.(clip, kind),
      onBrowserCopyExpired: (eventId) => callbacksRef.current?.onBrowserCopyExpired?.(eventId),
      onDownloads: (payload) => callbacksRef.current?.onDownloads?.(payload),
      onSafety: (payload) => callbacksRef.current?.onSafety?.(payload),
      onClaudeAccounts: (payload) => callbacksRef.current?.onClaudeAccounts?.(payload),
      onDiagnostics: (payload) => callbacksRef.current?.onDiagnostics?.(payload),
      onIdeStatus: (payload) => callbacksRef.current?.onIdeStatus?.(payload),
      onIdeSessions: (payload) => callbacksRef.current?.onIdeSessions?.(payload),
      onSecureLoginState: (payload) => callbacksRef.current?.onSecureLoginState?.(payload),
    });
    client.connect();

    return () => {
      if (markedConnected) {
        markedConnected = false;
        activeControlWSConnections = Math.max(0, activeControlWSConnections - 1);
        notifyControlWSConnectionChange();
      }
      unsubDispatch();
      unsubState();
      client.disconnect();
    };
  }, [enabled, connectionId, topicsKey, targetQueryClient]);

  return state;
}
