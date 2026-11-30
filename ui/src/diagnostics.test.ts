import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installDiagnostics, reportDiagnostic, resetDiagnosticsStateForTest } from "./diagnostics";

describe("diagnostics", () => {
  const savedFetch = globalThis.fetch;

  beforeEach(() => {
    resetDiagnosticsStateForTest();
  });

  afterEach(() => {
    resetDiagnosticsStateForTest();
    globalThis.fetch = savedFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries after local controller failure, bounds payloads, and omits arbitrary objects", async () => {
    vi.useFakeTimers();
    const attempts: Array<{ source: string; level: string; message: string }> = [];
    let online = false;

    globalThis.fetch = vi.fn(async (path, options) => {
      expect(path).toBe("/api/diagnostics/events");
      attempts.push(JSON.parse(String(options?.body)));
      if (!online) throw new Error("controller offline");
      return new Response(JSON.stringify({}), { status: 200 });
    });

    reportDiagnostic("frontend", new Error(`failure ${"x".repeat(20_000)}`));
    await Promise.resolve();
    await Promise.resolve();

    expect(attempts.length).toBe(1);
    expect(attempts[0]?.message.length).toBeLessThanOrEqual(4096);

    online = true;
    await vi.advanceTimersByTimeAsync(5000);

    reportDiagnostic("frontend", { password: "never-serialize-objects" });
    await Promise.resolve();
    await Promise.resolve();

    expect(attempts.length).toBe(3);
    expect(attempts[0]?.message).toBe(attempts[1]?.message);
    expect(attempts[2]?.message).not.toContain("never-serialize-objects");

    for (let n = 0; n < 50; n++) {
      reportDiagnostic("frontend", "repeated");
    }
    for (let n = 0; n < 30; n++) {
      await Promise.resolve();
    }

    expect(attempts.length).toBe(21);
  });

  it("installs and cleans up global error and rejection listeners", async () => {
    const sent: Array<{ message: string }> = [];
    globalThis.fetch = vi.fn(async (_path, options) => {
      sent.push(JSON.parse(String(options?.body)));
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const target = new EventTarget() as unknown as Window;
    const dispose = installDiagnostics(target);
    target.dispatchEvent(new ErrorEvent("error", { error: new Error("boom") }));
    await Promise.resolve();
    await Promise.resolve();
    expect(sent.length).toBe(1);
    expect(sent[0]?.message).toContain("boom");

    dispose();
    target.dispatchEvent(new ErrorEvent("error", { message: "ignored after dispose" }));
    await Promise.resolve();
    expect(sent.length).toBe(1);
  });

  it("drops permanent 4xx poison-pill payloads, applies exponential backoff with retry cap, and pauses while hidden", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    let statusQueue: number[] = [400, 200];

    globalThis.fetch = vi.fn(async (_path, options) => {
      const body = JSON.parse(String(options?.body)) as { message: string };
      calls.push(body.message);
      const status = statusQueue.shift() ?? 200;
      return new Response(JSON.stringify({}), { status });
    });

    reportDiagnostic("frontend", "poison-400");
    reportDiagnostic("frontend", "healthy-after-400");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["poison-400", "healthy-after-400"]);

    // Transient 500 uses exponential backoff (5s -> 10s -> 20s -> ...) and pauses when hidden
    resetDiagnosticsStateForTest();
    calls.length = 0;
    statusQueue = [500, 500, 200];
    reportDiagnostic("frontend", "transient-500");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);

    // First retry after 5s
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);

    // Hide window before second retry (10s): must not fire while hidden
    (window as { cageWindowVisible?: boolean }).cageWindowVisible = false;
    window.dispatchEvent(new Event("cage-window-visibility"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(2);

    // Restoring visibility triggers a single flush immediately
    (window as { cageWindowVisible?: boolean }).cageWindowVisible = true;
    window.dispatchEvent(new Event("cage-window-visibility"));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(3);

    delete (window as { cageWindowVisible?: boolean }).cageWindowVisible;
  });
});
