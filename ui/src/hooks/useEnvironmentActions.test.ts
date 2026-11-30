import { QueryClient } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../api/query-client";
import { useOverlayStore, useWorkbenchStore, useWorkspaceStore } from "../stores";
import { useEnvironmentActions } from "./useEnvironmentActions";

const mockApi = vi.fn<(path: string, body?: unknown, ...args: unknown[]) => Promise<unknown>>();
const mockNative = vi.fn<(action: string, ...args: unknown[]) => Promise<unknown>>(
  async () => true,
);

vi.mock("../api", () => ({
  api: (path: string, body?: unknown, ...args: unknown[]) => mockApi(path, body, ...args),
  native: (action: string, ...args: unknown[]) => mockNative(action, ...args),
}));

function makeOptions(
  queryClient: QueryClient,
  quitAfterStopRef: { current: { id: string | null } | null },
) {
  return {
    queryClient,
    setupProgress: false,
    startingRef: { current: false },
    quitAfterStopRef,
    action: vi.fn(async () => null),
    refreshStatus: vi.fn(async () => {}),
  };
}

describe("useEnvironmentActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkbenchStore.getState().reset();
    useWorkspaceStore.getState().reset();
    useOverlayStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls /status until stop job completes and invokes native quitNow", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const quitAfterStopRef: { current: { id: string | null } | null } = { current: null };

    let statusReads = 0;
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/stop") {
        return { id: "stop-job-1", kind: "stop", running: true };
      }
      if (path === "/status") {
        statusReads += 1;
        if (statusReads === 1) {
          return {
            vm_running: true,
            ready: false,
            job: { id: "stop-job-1", kind: "stop", running: true, message: "正在停止…" },
          };
        }
        return {
          vm_running: false,
          ready: false,
          job: { id: "stop-job-1", kind: "stop", running: false, message: "已完成" },
        };
      }
      return {};
    });

    const { result } = renderHook(() =>
      useEnvironmentActions(makeOptions(queryClient, quitAfterStopRef)),
    );

    let stopPromise!: Promise<void>;
    act(() => {
      stopPromise = result.current.stopAndQuit();
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(statusReads).toBe(1);
    expect(quitAfterStopRef.current).toEqual({ id: "stop-job-1" });
    expect(useOverlayStore.getState().quitting).toEqual({ error: "" });
    expect(mockNative).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
      await stopPromise;
    });

    expect(statusReads).toBe(2);
    expect(mockNative).toHaveBeenCalledTimes(1);
    expect(mockNative).toHaveBeenCalledWith("quitNow");
    expect(quitAfterStopRef.current).toBeNull();
    expect(useOverlayStore.getState().quitting).toBeNull();
    expect(queryClient.getQueryData(queryKeys.status())).toMatchObject({
      vm_running: false,
      job: { id: "stop-job-1", kind: "stop", running: false },
    });
  });

  it("aborts automatic exit without calling quitNow when cancelAutomaticExit runs mid-poll", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const quitAfterStopRef: { current: { id: string | null } | null } = { current: null };

    mockApi.mockImplementation(async (path: string) => {
      if (path === "/stop") {
        return { id: "stop-job-2", kind: "stop", running: true };
      }
      if (path === "/status") {
        return {
          vm_running: true,
          ready: false,
          job: { id: "stop-job-2", kind: "stop", running: true },
        };
      }
      return {};
    });

    const { result } = renderHook(() =>
      useEnvironmentActions(makeOptions(queryClient, quitAfterStopRef)),
    );

    let stopPromise!: Promise<void>;
    act(() => {
      stopPromise = result.current.stopAndQuit();
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      result.current.cancelAutomaticExit();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
      await stopPromise;
    });

    expect(quitAfterStopRef.current).toBeNull();
    expect(useOverlayStore.getState().quitting).toBeNull();
    expect(mockNative).not.toHaveBeenCalled();
  });

  it("clears quitAfterStopRef and surfaces quitting error when /stop fails", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const quitAfterStopRef: { current: { id: string | null } | null } = { current: null };

    mockApi.mockRejectedValueOnce(new Error("另一个操作正在进行中"));

    const { result } = renderHook(() =>
      useEnvironmentActions(makeOptions(queryClient, quitAfterStopRef)),
    );

    await act(async () => {
      await result.current.stopAndQuit();
    });

    expect(quitAfterStopRef.current).toBeNull();
    expect(useOverlayStore.getState().quitting).toEqual({
      error: "另一个操作正在进行中",
    });
    expect(mockNative).not.toHaveBeenCalled();
  });
});
