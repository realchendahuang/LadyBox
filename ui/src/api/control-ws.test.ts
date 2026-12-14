import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { armorQueryKey } from "../features/safety/useArmorReport";
import { setClientContext } from "../stores/client-context";
import { useWorkbenchStore } from "../stores/workbench";
import { useWorkspaceStore } from "../stores/workspace";
import {
  attachControlWSToStores,
  buildControlWSUrl,
  type ControlEnvelope,
  ControlWSClient,
  computeBackoffDelay,
  dispatchControlEnvelope,
  useControlWebSocket,
  type WebSocketLike,
} from "./control-ws";
import { createAppQueryClient, queryKeys } from "./query-client";

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: string[] = [];
  readonly url: string;
  closed = false;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  triggerOpen() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  triggerMessage(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }

  triggerClose() {
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close"));
  }
}

describe("ControlWSClient & dispatch", () => {
  beforeEach(() => {
    setClientContext({ mode: "local", connection_id: "conn-1" });
    useWorkbenchStore.getState().reset();
    useWorkspaceStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("computes bounded exponential backoff", () => {
    expect(computeBackoffDelay(0, { baseDelayMs: 500, maxDelayMs: 30_000, jitter: 0 })).toBe(500);
    expect(computeBackoffDelay(1, { baseDelayMs: 500, maxDelayMs: 30_000, jitter: 0 })).toBe(1000);
    expect(computeBackoffDelay(2, { baseDelayMs: 500, maxDelayMs: 30_000, jitter: 0 })).toBe(2000);
    expect(computeBackoffDelay(10, { baseDelayMs: 500, maxDelayMs: 30_000, jitter: 0 })).toBe(
      30_000,
    );
  });

  it("builds control WS URL with connection, optional since/last_seq, and topics", () => {
    expect(buildControlWSUrl(0)).toBe("ws://localhost:3000/api/control/ws?connection=conn-1");
    expect(buildControlWSUrl(42, ["status", "safety"])).toBe(
      "ws://localhost:3000/api/control/ws?since=42&topics=status%2Csafety&connection=conn-1",
    );
    expect(buildControlWSUrl(42, undefined, "last_seq")).toBe(
      "ws://localhost:3000/api/control/ws?last_seq=42&connection=conn-1",
    );
  });

  it("tracks monotonic seq, deduplicates replays, and resumes with since=<lastSeq> on reconnect", () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    const received: number[] = [];

    const client = new ControlWSClient({
      baseDelayMs: 250,
      maxDelayMs: 2_000,
      jitter: 0,
      pingIntervalMs: 0,
      createSocket: (url) => {
        const sock = new MockWebSocket(url);
        sockets.push(sock);
        return sock;
      },
    });

    client.on("status", (_payload, env) => {
      received.push(env.seq);
    });

    client.connect();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toContain("connection=conn-1");
    expect(sockets[0]?.url).not.toContain("since=");

    sockets[0]?.triggerOpen();
    sockets[0]?.triggerMessage({
      seq: 0,
      type: "hello",
      timestamp: "2026-11-19T10:00:00Z",
      payload: { protocol: 1, head_seq: 5, oldest_seq: 1, replay_truncated: false },
    });
    sockets[0]?.triggerMessage({
      seq: 5,
      type: "status",
      timestamp: "2026-11-19T10:00:01Z",
      payload: { ready: true, vm_running: true, job: { running: false } },
    });
    // Duplicate seq <= lastSeq is ignored
    sockets[0]?.triggerMessage({
      seq: 5,
      type: "status",
      timestamp: "2026-11-19T10:00:01Z",
      payload: { ready: true, vm_running: true, job: { running: false } },
    });

    expect(client.getLastSeq()).toBe(5);
    expect(received).toEqual([5]);

    // Drop connection -> should reconnect with exponential backoff and ?since=5
    sockets[0]?.triggerClose();
    expect(client.getState().status).toBe("reconnecting");
    expect(client.getState().reconnectAttempt).toBe(1);

    vi.advanceTimersByTime(250);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.url).toContain("since=5");

    // Second drop before hello increments backoff to 500ms
    sockets[1]?.triggerClose();
    expect(client.getState().reconnectAttempt).toBe(2);
    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);

    // Server reset in hello resets cursor back to 0 so new seq=1 works
    sockets[2]?.triggerOpen();
    sockets[2]?.triggerMessage({
      seq: 0,
      type: "hello",
      timestamp: "2026-11-19T10:00:02Z",
      payload: { protocol: 1, head_seq: 1, oldest_seq: 1, replay_truncated: true, reset: true },
    });
    expect(client.getState().reconnectAttempt).toBe(0);
    expect(client.getLastSeq()).toBe(0);

    sockets[2]?.triggerMessage({
      seq: 1,
      type: "status",
      timestamp: "2026-11-19T10:00:03Z",
      payload: { ready: true, vm_running: true, job: { running: false } },
    });
    expect(received).toEqual([5, 1]);

    // Client ping & subscribe commands
    expect(client.sendPing()).toBe(true);
    expect(client.subscribe(["status", "downloads"])).toBe(true);
    expect(sockets[2]?.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "ping" },
      { type: "subscribe", topics: ["status", "downloads"] },
    ]);

    client.disconnect();
    expect(client.getState().status).toBe("closed");
  });

  it("pushes Control WS domain envelopes into TanStack Query and Zustand stores", () => {
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const onClipboard = vi.fn();

    useWorkbenchStore.getState().setConnectionError("stale error");
    useWorkbenchStore.getState().setStartRequest({ id: "job-1" });

    dispatchControlEnvelope(
      {
        seq: 0,
        type: "hello",
        timestamp: "2026-11-19T10:00:00Z",
        payload: { protocol: 1, head_seq: 10, oldest_seq: 5, replay_truncated: true },
      },
      qc,
    );
    expect(useWorkbenchStore.getState().connectionError).toBe("");
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.status() });

    dispatchControlEnvelope(
      {
        seq: 11,
        type: "status",
        timestamp: "2026-11-19T10:00:01Z",
        payload: {
          ready: true,
          vm_running: true,
          job: { id: "job-1", running: false, kind: "start", message: "已就绪" },
        },
      },
      qc,
    );
    expect(useWorkbenchStore.getState().startRequest).toBeNull();
    expect(qc.getQueryData(queryKeys.status())).toMatchObject({ ready: true, vm_running: true });

    dispatchControlEnvelope(
      {
        seq: 12,
        type: "browser.event",
        timestamp: "2026-11-19T10:00:02Z",
        payload: {
          kind: "snapshot",
          state: {
            active: "tab-1",
            tabs: [{ id: "tab-1", kind: "web", title: "Example", url: "https://example.com" }],
          },
        },
      },
      qc,
    );
    expect(useWorkspaceStore.getState().tabs.map((t) => t.id)).toEqual(["tab-1"]);
    expect(useWorkspaceStore.getState().layout.active).toBe("tab-1");
    expect(qc.getQueryData(queryKeys.browser.tabs())).toMatchObject({ active: "tab-1" });

    dispatchControlEnvelope(
      {
        seq: 13,
        type: "browser.event",
        timestamp: "2026-11-19T10:00:03Z",
        payload: { kind: "clipboard", clipboard: { text: "copied" } },
      },
      qc,
      { onBrowserClipboard: onClipboard },
    );
    expect(onClipboard).toHaveBeenCalledWith({ text: "copied" }, "clipboard");

    dispatchControlEnvelope(
      {
        seq: 14,
        type: "safety",
        timestamp: "2026-11-19T10:00:04Z",
        payload: { exit_ip: "1.2.3.4" },
      },
      qc,
    );
    expect(qc.getQueryData(queryKeys.safety.all())).toEqual({ exit_ip: "1.2.3.4" });
    expect(
      qc.getQueryData<{ safety?: { exit_ip?: string } }>(queryKeys.status())?.safety?.exit_ip,
    ).toBe("1.2.3.4");
    expect(armorQueryKey).toEqual(queryKeys.safety.armor());
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.safety.armor() });

    invalidateSpy.mockClear();
    dispatchControlEnvelope(
      {
        seq: 17,
        type: "status",
        timestamp: "2026-11-19T10:00:07Z",
        payload: {
          ready: true,
          vm_running: true,
          job: { id: "armor-job-2", running: true, kind: "armor", message: "正在应用安全配置…" },
        },
      },
      qc,
    );
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: queryKeys.safety.armor() });

    dispatchControlEnvelope(
      {
        seq: 18,
        type: "status",
        timestamp: "2026-11-19T10:00:08Z",
        payload: {
          ready: true,
          vm_running: true,
          job: { id: "armor-job-2", running: false, kind: "armor", message: "已完成" },
        },
      },
      qc,
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.safety.armor() });

    dispatchControlEnvelope(
      {
        seq: 15,
        type: "downloads",
        timestamp: "2026-11-19T10:00:05Z",
        payload: { target: "browser", downloads: [{ id: "dl-1" }] },
      },
      qc,
    );
    expect(useWorkspaceStore.getState().browser.downloads).toEqual([{ id: "dl-1" }]);

    dispatchControlEnvelope(
      {
        seq: 16,
        type: "claude.accounts",
        timestamp: "2026-11-19T10:00:06Z",
        payload: { accounts: [{ id: "acc-1" }] },
      },
      qc,
    );
    expect(qc.getQueryData(queryKeys.claudeAccounts.all())).toEqual({
      accounts: [{ id: "acc-1" }],
    });
  });

  it("manages socket lifecycle in useControlWebSocket hook", () => {
    const qc = createAppQueryClient();
    let createdSocket: MockWebSocket | null = null;

    const { result, unmount } = renderHook(() =>
      useControlWebSocket({
        queryClient: qc,
        topics: ["status"],
        pingIntervalMs: 0,
        createSocket: (url) => {
          createdSocket = new MockWebSocket(url);
          return createdSocket;
        },
      }),
    );

    expect(createdSocket).not.toBeNull();
    expect(result.current.status).toBe("connecting");

    act(() => {
      createdSocket?.triggerOpen();
      createdSocket?.triggerMessage({
        seq: 0,
        type: "hello",
        timestamp: "2026-11-19T10:00:00Z",
        payload: { protocol: 1, head_seq: 1, oldest_seq: 1, replay_truncated: false },
      });
    });

    expect(result.current.status).toBe("connected");
    expect(result.current.lastHello?.protocol).toBe(1);

    if (!createdSocket) throw new Error("expected createdSocket to be initialized");
    const spy = vi.spyOn(createdSocket, "close");
    unmount();
    expect(spy).toHaveBeenCalled();

    // Also verify attachControlWSToStores unsubscribes cleanly
    const client = new ControlWSClient({
      createSocket: (url) => new MockWebSocket(url),
      pingIntervalMs: 0,
    });
    const detach = attachControlWSToStores(client, qc);
    detach();
  });

  it("carries hello epoch on reconnect and resets cursor & caches on epoch mismatch", () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const received: ControlEnvelope[] = [];

    const client = new ControlWSClient({
      topics: ["status"],
      pingIntervalMs: 0,
      baseDelayMs: 50,
      jitter: 0,
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    client.onAny((env) => {
      received.push(env);
      dispatchControlEnvelope(env, qc);
    });

    client.connect();
    sockets[0]?.triggerOpen();
    sockets[0]?.triggerMessage({
      seq: 0,
      type: "hello",
      timestamp: "2026-11-30T00:00:00Z",
      payload: {
        protocol: 1,
        epoch: "epoch-a",
        head_seq: 4,
        oldest_seq: 1,
        replay_truncated: false,
      },
    });
    sockets[0]?.triggerMessage({
      seq: 4,
      type: "status",
      timestamp: "2026-11-30T00:00:01Z",
      payload: { ready: true, vm_running: true, job: { running: false } },
    });
    expect(client.getLastSeq()).toBe(4);

    // Drop and reconnect: URL must carry both since=4 and epoch=epoch-a
    sockets[0]?.triggerClose();
    vi.advanceTimersByTime(60);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.url).toContain("since=4");
    expect(sockets[1]?.url).toContain("epoch=epoch-a");

    // Backend restarted with new epoch-b: client resets cursor and invalidates caches
    invalidateSpy.mockClear();
    sockets[1]?.triggerOpen();
    sockets[1]?.triggerMessage({
      seq: 0,
      type: "hello",
      timestamp: "2026-11-30T00:00:02Z",
      payload: {
        protocol: 1,
        epoch: "epoch-b",
        head_seq: 1,
        oldest_seq: 1,
        replay_truncated: false,
      },
    });
    expect(client.getLastSeq()).toBe(0);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.status() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.terminals.list() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.providers.all() });

    const lastHello = received.at(-1)?.payload as { reset?: boolean; epoch?: string } | undefined;
    expect(lastHello?.reset).toBe(true);
    expect(lastHello?.epoch).toBe("epoch-b");

    client.disconnect();
  });

  it("clears startRequest on superseded stop jobs or vm_running transitions and drops browser snapshots when VM is stopped", () => {
    const qc = createAppQueryClient();

    // 1. Superseded by a different running stop job -> immediately clears startRequest
    useWorkbenchStore.getState().setStartRequest({ id: "job-start-1" });
    dispatchControlEnvelope(
      {
        seq: 1,
        type: "status",
        timestamp: "2026-11-30T00:00:00Z",
        payload: {
          ready: false,
          vm_running: false,
          job: { id: "job-stop-2", running: true, kind: "stop", message: "正在停止…" },
        },
      },
      qc,
    );
    expect(useWorkbenchStore.getState().startRequest).toBeNull();

    // 2. Trailing browser.event snapshot while VM is stopped / unready is ignored
    dispatchControlEnvelope(
      {
        seq: 2,
        type: "browser.event",
        timestamp: "2026-11-30T00:00:01Z",
        payload: {
          kind: "snapshot",
          state: {
            active: "stale-tab",
            tabs: [{ id: "stale-tab", kind: "web", title: "Stale", url: "https://example.com" }],
          },
        },
      },
      qc,
    );
    expect(useWorkspaceStore.getState().tabs).toEqual([]);
    expect(qc.getQueryData(queryKeys.browser.tabs())).toBeUndefined();

    // 3. vm_running changes without an active start job -> clears startRequest
    useWorkbenchStore.getState().setStartRequest({ id: "job-start-3" });
    dispatchControlEnvelope(
      {
        seq: 3,
        type: "status",
        timestamp: "2026-11-30T00:00:02Z",
        payload: {
          ready: true,
          vm_running: true,
          job: { id: "job-stop-2", running: false, kind: "stop" },
        },
      },
      qc,
    );
    expect(useWorkbenchStore.getState().startRequest).toBeNull();
  });

  it("pauses 25s ping timer while hidden and sends an immediate ping on visibility wake", () => {
    vi.useFakeTimers();
    let visible = true;
    const sockets: MockWebSocket[] = [];
    const client = new ControlWSClient({
      pingIntervalMs: 25_000,
      isWindowVisible: () => visible,
      createSocket: (url) => {
        const sock = new MockWebSocket(url);
        sockets.push(sock);
        return sock;
      },
    });

    client.connect();
    sockets[0]?.triggerOpen();

    vi.advanceTimersByTime(25_000);
    expect(sockets[0]?.sent).toHaveLength(1);

    // Hide window: no further pings while hidden
    visible = false;
    window.dispatchEvent(new Event("cage-window-visibility"));
    vi.advanceTimersByTime(100_000);
    expect(sockets[0]?.sent).toHaveLength(1);

    // Become visible again: immediate ping + resumed 25s cadence
    visible = true;
    window.dispatchEvent(new Event("cage-window-visibility"));
    expect(sockets[0]?.sent).toHaveLength(2);
    vi.advanceTimersByTime(25_000);
    expect(sockets[0]?.sent).toHaveLength(3);

    client.disconnect();
  });

  it("only invalidates proxy and armor queries when safety state signature materially changes", () => {
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const onSafety = vi.fn();
    const futureA = new Date(Date.now() + 60_000).toISOString();
    const futureB = new Date(Date.now() + 120_000).toISOString();
    const past = new Date(Date.now() - 10_000).toISOString();

    // 1. Initial safety event -> invalidates proxy + armor
    dispatchControlEnvelope(
      {
        seq: 1,
        type: "safety",
        timestamp: "2026-12-14T10:00:00Z",
        payload: {
          exit_ip: "203.0.113.10",
          proxy_configured: true,
          network_paused: false,
          gate: { mode: "open", until: futureA },
          verified_at: "2026-12-14T10:00:00Z",
        },
      },
      qc,
      { onSafety },
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.proxy() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.safety.armor() });

    // 2. Lease renewal / timestamp tick with identical semantic state -> no invalidation amplification
    invalidateSpy.mockClear();
    dispatchControlEnvelope(
      {
        seq: 2,
        type: "safety",
        timestamp: "2026-12-14T10:00:05Z",
        payload: {
          exit_ip: "203.0.113.10",
          proxy_configured: true,
          network_paused: false,
          gate: { mode: "open", until: futureB },
          verified_at: "2026-12-14T10:00:05Z",
        },
      },
      qc,
      { onSafety },
    );
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(onSafety).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData<{ verified_at?: string }>(queryKeys.safety.all())?.verified_at).toBe(
      "2026-12-14T10:00:05Z",
    );

    // 3. Gate lease expiration (phase active -> expired) -> invalidates
    dispatchControlEnvelope(
      {
        seq: 3,
        type: "safety",
        timestamp: "2026-12-14T10:01:00Z",
        payload: {
          exit_ip: "203.0.113.10",
          proxy_configured: true,
          network_paused: false,
          gate: { mode: "open", until: past },
        },
      },
      qc,
      { onSafety },
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.proxy() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.safety.armor() });

    // 4. network_paused / error change -> invalidates
    invalidateSpy.mockClear();
    dispatchControlEnvelope(
      {
        seq: 4,
        type: "safety",
        timestamp: "2026-12-14T10:01:10Z",
        payload: {
          exit_ip: "203.0.113.10",
          proxy_configured: true,
          network_paused: true,
          gate: { mode: "open", until: past },
          error: "代理已暂停",
        },
      },
      qc,
      { onSafety },
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.proxy() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.safety.armor() });
  });
});
