import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, native, normalizeURL } from "./api";
import { ConnectionChangedError, setClientContext, useClientContextStore } from "./client-context";
import { resetDiagnosticsStateForTest } from "./diagnostics";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

describe("api facade", () => {
  const savedFetch = globalThis.fetch;

  beforeEach(() => {
    resetDiagnosticsStateForTest();
    useClientContextStore.getState().reset();
    setClientContext({ mode: "local", connection_id: "local-conn" });
    delete window.webkit;
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
    delete window.webkit;
    useClientContextStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("address input retains loopback inside guest and rejects active schemes", () => {
    expect(normalizeURL("localhost:3000")).toBe("http://localhost:3000/");
    expect(normalizeURL("127.0.0.1:18881/test")).toBe("http://127.0.0.1:18881/test");
    expect(normalizeURL("example.com")).toBe("https://example.com/");
    expect(normalizeURL("hello cage")).toBe("https://www.google.com/search?q=hello%20cage");
    expect(() => normalizeURL("javascript:alert(1)")).toThrow();
    expect(() => normalizeURL("file:///etc/passwd")).toThrow();
  });

  it("aborted session opens preserve their cancellation reason and do not replay", async () => {
    const controller = new AbortController();
    const reason = new Error("打开会话超时");
    let calls = 0;

    globalThis.fetch = vi.fn((_path, options) => {
      calls++;
      expect(options?.signal).toBe(controller.signal);
      return new Promise<Response>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
          once: true,
        });
      });
    });

    const pending = api(
      "/cli/sessions/test/open",
      {},
      undefined,
      {},
      { signal: controller.signal },
    );
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(calls).toBe(1);
  });

  it("expired concurrent requests renew once and accept the rejected stop exactly once", async () => {
    let authorized = false;
    let renewals = 0;
    let stops = 0;
    let exchanges = 0;
    let release!: (value: { url: string }) => void;
    const entry = new Promise<{ url: string }>((resolve) => {
      release = resolve;
    });

    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async ({ action }) => {
            expect(action).toBe("refreshSession");
            renewals++;
            return entry;
          },
        },
      },
    };

    globalThis.fetch = vi.fn(async (path, options) => {
      if (path === "/api/session") {
        expect(JSON.parse(String(options?.body)).token).toBe("one-use-test-ticket");
        authorized = true;
        exchanges++;
        return json({});
      }
      if (!authorized) return new Response("expired", { status: 401 });
      if (path === "/api/stop") {
        stops++;
        return json({ id: "requested-stop" });
      }
      return json({ vm_running: true });
    });

    const requests = Promise.all([api<{ id: string }>("/stop", {}), api("/status")]);
    await Promise.resolve();
    await Promise.resolve();
    expect(renewals).toBe(1);

    release({ url: `${window.location.origin}/#one-use-test-ticket` });
    const [stop] = await requests;
    expect(stop.id).toBe("requested-stop");
    expect(stops).toBe(1);
    expect(exchanges).toBe(1);
  });

  it("non-authentication failures never replay a mutation", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      return new Response("operation failed", { status: 500 });
    });

    await expect(api("/stop", {})).rejects.toMatchObject({ status: 500 });
    expect(calls).toBe(1);
  });

  it("a rejected renewed session has a bounded retry", async () => {
    let attempts = 0;
    let renewals = 0;
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async () => {
            renewals++;
            return { url: `${window.location.origin}/#test-ticket` };
          },
        },
      },
    };
    globalThis.fetch = vi.fn(async (path) => {
      if (path === "/api/session") return json({});
      attempts++;
      return new Response("expired", { status: 401 });
    });

    await expect(api("/stop", {})).rejects.toMatchObject({ status: 401 });
    expect(attempts).toBe(2);
    expect(renewals).toBe(1);
  });

  it("a new control address reconnects without sending a ticket to the old origin", async () => {
    const actions: unknown[] = [];
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async ({ action }) => {
            actions.push(action);
            return { url: "http://localhost:19999/#test-ticket" };
          },
        },
      },
    };
    globalThis.fetch = vi.fn(async (path) => {
      expect(path).toBe("/api/stop");
      return new Response("expired", { status: 401 });
    });

    await expect(api("/stop", {})).rejects.toThrow(/地址已更新/);
    expect(actions).toEqual(["refreshSession", "reconnect"]);
  });

  it("prevents extra payload fields from overriding native action or connection_id", async () => {
    const sent: Array<Record<string, unknown>> = [];
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async (payload) => {
            sent.push(payload);
            return "ok";
          },
        },
      },
    };

    const result = await native<string>("clipboardWrite", {
      text: "hello",
      action: "quitNow",
      connection_id: "spoofed-conn",
    } as Record<string, unknown>);

    expect(result).toBe("ok");
    expect(sent).toEqual([
      {
        text: "hello",
        action: "clipboardWrite",
        connection_id: "local-conn",
      },
    ]);
  });

  it("enforces connection consistency before and after native bridge calls", async () => {
    const postMessage = vi.fn(async () => "never");
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage,
        },
      },
    };

    // Pre-call mutation during payload construction must abort before postMessage
    const mutatingExtra = Object.defineProperty({}, "text", {
      enumerable: true,
      get() {
        setClientContext({ mode: "local", connection_id: "switched-before-send" });
        return "payload";
      },
    }) as Record<string, unknown>;

    await expect(native("clipboardWrite", mutatingExtra)).rejects.toBeInstanceOf(
      ConnectionChangedError,
    );
    expect(postMessage).not.toHaveBeenCalled();

    // Mid-flight connection switch during rejection must surface ConnectionChangedError
    setClientContext({ mode: "local", connection_id: "conn-a" });
    let rejectBridge!: (err: Error) => void;
    postMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectBridge = reject;
        }),
    );
    const pending = native("chooseFolder");
    setClientContext({ mode: "local", connection_id: "conn-b" });
    rejectBridge(new Error("stale native failure"));

    await expect(pending).rejects.toBeInstanceOf(ConnectionChangedError);
  });
});
