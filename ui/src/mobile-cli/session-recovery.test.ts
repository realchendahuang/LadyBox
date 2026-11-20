import { describe, expect, it, vi } from "vitest";
import { type PendingMessage, recoverPendingMessage } from "./session-recovery";

describe("mobile-cli session-recovery", () => {
  it("resolves a lost send receipt by reading before resending", async () => {
    let message: PendingMessage | null = { request_id: "original", text: "hello" };
    let sends = 0;
    const result = await recoverPendingMessage({
      signal: new AbortController().signal,
      pending: () => message,
      progress: () => {},
      wait: async () => {},
      read: async () => {
        message = null;
        return {
          id: "s1",
          workspace: "/w",
          turns: [{ id: "original", prompt: "hello", status: "completed" }],
        };
      },
      send: async () => {
        sends++;
      },
    });
    expect(result).toBe(true);
    expect(sends).toBe(0);
  });

  it("uses five backed-off retries and keeps an unconfirmed message", async () => {
    const message: PendingMessage = { request_id: "original", text: "hello" };
    const waits: number[] = [];
    const progress: number[] = [];
    let reads = 0;
    const send = vi.fn();

    const result = await recoverPendingMessage({
      signal: new AbortController().signal,
      pending: () => message,
      progress: (n) => progress.push(n),
      wait: async (ms) => {
        waits.push(ms);
      },
      read: async () => {
        reads++;
        throw Object.assign(new Error("offline"), { status: 503 });
      },
      send,
    });

    expect(result).toBe(false);
    expect(reads).toBe(5);
    expect(progress).toEqual([1, 2, 3, 4, 5]);
    expect(waits).toEqual([1000, 2000, 4000, 8000, 8000]);
    expect(message.text).toBe("hello");
    expect(send).not.toHaveBeenCalled();
  });

  it("preserves the original request across retry after unavailable host", async () => {
    const original: PendingMessage = { request_id: "original", text: "hello" };
    let message: PendingMessage | null = original;
    let calls = 0;

    const result = await recoverPendingMessage({
      signal: new AbortController().signal,
      pending: () => message,
      progress: () => {},
      wait: async () => {},
      read: async () => ({ id: "s1", workspace: "/w", can_send: true, turns: [] }),
      send: async (value) => {
        expect(value).toBe(original);
        calls++;
        if (calls === 1) throw Object.assign(new Error("receipt lost"), { status: 503 });
        message = null;
      },
    });

    expect(result).toBe(true);
    expect(calls).toBe(2);
  });

  it("cancels pending recovery when leaving a session", async () => {
    const controller = new AbortController();
    const read = vi.fn();
    const send = vi.fn();

    const result = await recoverPendingMessage({
      signal: controller.signal,
      pending: () => ({ request_id: "original", text: "hello" }),
      progress: () => {},
      wait: async () => controller.abort(),
      read,
      send,
    });

    expect(result).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
