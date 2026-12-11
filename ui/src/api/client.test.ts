import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionChangedError, setClientContext } from "../stores/client-context";
import {
  ApiError,
  api,
  apiClient,
  createLadyBoxClient,
  native,
  nativeAvailable,
  normalizeURL,
  readClipboard,
  reportDiagnostic,
  unwrapApi,
  uploadFile,
  WorkbenchUnreachable,
  writeClipboard,
} from "./client";
import { resetDiagnosticsStateForTest } from "./diagnostics";
import { nativeFailureMessage, operationName } from "./errors";

const jsonResponse = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

describe("normalizeURL", () => {
  it("retains loopback URLs, upgrades domains to https, converts searches, and rejects active schemes", () => {
    expect(normalizeURL("")).toBe("about:blank");
    expect(normalizeURL("about:blank")).toBe("about:blank");
    expect(normalizeURL("localhost")).toBe("http://localhost/");
    expect(normalizeURL("localhost:3000")).toBe("http://localhost:3000/");
    expect(normalizeURL("LOCALHOST:8080/api")).toBe("http://localhost:8080/api");
    expect(normalizeURL("127.0.0.1:18881/test")).toBe("http://127.0.0.1:18881/test");
    expect(normalizeURL("localhost.example.com")).toBe("https://localhost.example.com/");
    expect(normalizeURL("localhosted.io/path")).toBe("https://localhosted.io/path");
    expect(normalizeURL("127.example.com")).toBe("https://127.example.com/");
    expect(normalizeURL("example.com")).toBe("https://example.com/");
    expect(normalizeURL("hello cage")).toBe("https://www.google.com/search?q=hello%20cage");
    expect(() => normalizeURL("javascript:alert(1)")).toThrow("地址仅支持 http 或 https");
    expect(() => normalizeURL("file:///etc/passwd")).toThrow("地址仅支持 http 或 https");
  });
});

describe("api & native client", () => {
  const savedFetch = globalThis.fetch;
  const savedXMLHttpRequest = globalThis.XMLHttpRequest;

  beforeEach(() => {
    resetDiagnosticsStateForTest();
    setClientContext({ mode: "local", connection_id: "local-conn" });
    delete window.webkit;
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
    globalThis.XMLHttpRequest = savedXMLHttpRequest;
    delete window.webkit;
    vi.restoreAllMocks();
  });

  it("preserves abort cancellation reason without replaying", async () => {
    const controller = new AbortController();
    const reason = new Error("打开会话超时");
    let calls = 0;

    globalThis.fetch = vi.fn((_input, init) => {
      calls++;
      expect(init?.signal).toBe(controller.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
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

  it("routes native calls through macOS WKWebView messageHandlers.cage", async () => {
    const calls: Array<Record<string, unknown>> = [];
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async (request) => {
            calls.push(request);
            return "clipboard text";
          },
        },
      },
    };

    expect(nativeAvailable()).toBe(true);
    await expect(native<string>("clipboardRead")).resolves.toBe("clipboard text");
    expect(calls).toEqual([{ action: "clipboardRead", connection_id: "local-conn" }]);
  });

  it("renews expired sessions once across concurrent requests and replays once", async () => {
    let authorized = false;
    let renewals = 0;
    let stops = 0;
    let exchanges = 0;
    let releaseRenewal!: (value: { url: string }) => void;
    const entry = new Promise<{ url: string }>((resolve) => {
      releaseRenewal = resolve;
    });

    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async (req) => {
            expect(req.action).toBe("refreshSession");
            renewals++;
            return entry;
          },
        },
      },
    };

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/session") {
        expect(JSON.parse(String(init?.body))).toEqual({ token: "one-use-test-ticket" });
        authorized = true;
        exchanges++;
        return jsonResponse({});
      }
      if (!authorized) return new Response("expired", { status: 401 });
      if (url === "/api/stop") {
        stops++;
        return jsonResponse({ id: "requested-stop" });
      }
      return jsonResponse({ vm_running: true });
    });

    const requests = Promise.all([api<{ id: string }>("/stop", {}), api("/status")]);
    await Promise.resolve();
    await Promise.resolve();
    expect(renewals).toBe(1);

    releaseRenewal({ url: `${window.location.origin}/#one-use-test-ticket` });
    const [stop] = await requests;
    expect(stop.id).toBe("requested-stop");
    expect(stops).toBe(1);
    expect(exchanges).toBe(1);
  });

  it("never replays non-401 failures and extracts Gin JSON error + recovery", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      return jsonResponse(
        { code: "busy", error: "另一个操作正在执行，请稍后再试", recovery: "wait_job" },
        409,
      );
    });

    await expect(api("/stop", {})).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === "busy" &&
        error.recovery === "wait_job" &&
        error.message === "另一个操作正在执行，请稍后再试"
      );
    });
    expect(calls).toBe(1);
  });

  it("bounds 401 retries to a single renewal attempt", async () => {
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
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/session") return jsonResponse({});
      attempts++;
      return new Response("expired", { status: 401 });
    });

    await expect(api("/stop", {})).rejects.toMatchObject({ status: 401 });
    expect(attempts).toBe(2);
    expect(renewals).toBe(1);
  });

  it("reconnects without sending a ticket to a mismatched origin", async () => {
    const actions: unknown[] = [];
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async (req) => {
            actions.push(req.action);
            return { url: "http://localhost:19999/#secret-ticket" };
          },
        },
      },
    };
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      expect(url).toBe("/api/stop");
      return new Response("expired", { status: 401 });
    });

    await expect(api("/stop", {})).rejects.toThrow(/地址已更新/);
    expect(actions).toEqual(["refreshSession", "reconnect"]);
  });

  it("rejects API responses when connection_id changes mid-flight", async () => {
    setClientContext({ mode: "local", connection_id: "first", instance_id: "inst-1" });
    let releaseFetch!: (res: Response) => void;
    globalThis.fetch = vi.fn((_input, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.["X-Cage-Connection"]).toBe("first");
      return new Promise<Response>((resolve) => {
        releaseFetch = resolve;
      });
    });

    const pending = api("/input/files/create", { target: "browser" });
    setClientContext({ mode: "local", connection_id: "second", instance_id: "inst-2" });
    releaseFetch(jsonResponse({ id: "old-upload" }));

    await expect(pending).rejects.toBeInstanceOf(ConnectionChangedError);
  });

  it("throws WorkbenchUnreachable on network TypeError", async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "/api/diagnostics/events") return jsonResponse({});
      throw new TypeError("Failed to fetch");
    });

    await expect(api("/status")).rejects.toBeInstanceOf(WorkbenchUnreachable);
  });

  it("supports typed openapi-fetch client middleware with 401 retry and connection headers", async () => {
    setClientContext({ mode: "local", connection_id: "gen-42" });
    let attempts = 0;
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async () => ({ url: `${window.location.origin}/#ticket-42` }),
        },
      },
    };
    globalThis.fetch = vi.fn(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      const pathname = new URL(url, window.location.origin).pathname;
      if (pathname === "/api/session") return jsonResponse({});
      const headers = input instanceof Request ? input.headers : undefined;
      expect(headers?.get("X-Cage-Connection")).toBe("gen-42");
      attempts++;
      if (attempts === 1) return new Response("unauthorized", { status: 401 });
      return jsonResponse({
        auto_timezone: false,
        can_restore: false,
        environment_directory: "",
        environment_identity_directory: "",
        environment_update_error: "",
        environment_update_required: false,
        keyboard: "mac",
        local_vm_storage: true,
        network_error: "",
        project_error: "",
        project_errors: [],
        project_groups: [],
        projects: [],
        ready: true,
        safety: {},
        storage_recovery: { required: false },
        vm_running: true,
        workspace: "",
        job: { id: "", kind: "", running: false, message: "" },
      });
    });

    const client = createLadyBoxClient();
    const status = await unwrapApi(client.GET("/api/status"), "/status", "GET");
    expect(status.ready).toBe(true);
    expect(attempts).toBe(2);
    expect(apiClient).toBeDefined();
  });

  it("maps structured API errors and network TypeError through openapi-fetch middleware", async () => {
    const client = createLadyBoxClient();
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ code: "busy", error: "后台正忙", recovery: "wait_job" }, 409),
    );
    await expect(unwrapApi(client.POST("/api/stop"), "/stop", "POST")).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ApiError &&
        error.status === 409 &&
        error.recovery === "wait_job" &&
        error.message === "后台正忙",
    );

    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      if (url.endsWith("/api/diagnostics/events")) return jsonResponse({});
      throw new TypeError("Failed to fetch");
    });
    await expect(unwrapApi(client.GET("/api/status"), "/status", "GET")).rejects.toBeInstanceOf(
      WorkbenchUnreachable,
    );
  });

  it("routes readClipboard and writeClipboard through native bridge when available", async () => {
    const calls: unknown[] = [];
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async (req) => {
            calls.push(req);
            return req.action === "clipboardRead" ? "hello" : true;
          },
        },
      },
    };

    await expect(readClipboard()).resolves.toBe("hello");
    await expect(writeClipboard("world")).resolves.toBe(true);
    expect(calls).toEqual([
      { action: "clipboardRead", connection_id: "local-conn" },
      { action: "clipboardWrite", text: "world", connection_id: "local-conn" },
    ]);
  });

  it("uploads files with progress reporting, abort handling, and 401 renewal", async () => {
    let attempts = 0;
    const progressCalls: Array<[number, number]> = [];
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async () => ({ url: `${window.location.origin}/#upload-ticket` }),
        },
      },
    };
    globalThis.fetch = vi.fn(async () => jsonResponse({}));

    class MockXHR {
      status = 200;
      responseText = "";
      headers = new Map<string, string>();
      upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      onload: (() => void) | null = null;
      method = "";
      url = "";

      open(method: string, url: string) {
        this.method = method;
        this.url = url;
      }
      setRequestHeader(name: string, value: string) {
        this.headers.set(name, value);
      }
      getResponseHeader(name: string) {
        return this.headers.get(name) ?? null;
      }
      abort() {
        this.onabort?.();
      }
      send(file: Blob) {
        attempts++;
        expect(this.method).toBe("POST");
        expect(this.url).toBe("/api/input/files");
        expect(this.headers.get("X-Cage-Connection")).toBe("local-conn");
        this.upload.onprogress?.({ loaded: 5, total: file.size } as ProgressEvent);
        if (attempts === 1) {
          this.status = 401;
          this.responseText = "expired";
        } else {
          this.status = 200;
          this.responseText = JSON.stringify({ uploaded: true });
        }
        this.onload?.();
      }
    }

    globalThis.XMLHttpRequest = MockXHR as unknown as typeof XMLHttpRequest;

    const blob = new Blob(["1234567890"]);
    const res = await uploadFile<{ uploaded: boolean }>("/input/files", blob, {
      onProgress: (loaded, total) => progressCalls.push([loaded, total]),
    });
    expect(res.uploaded).toBe(true);
    expect(attempts).toBe(2);
    expect(progressCalls.length).toBeGreaterThanOrEqual(2);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      uploadFile("/input/files", blob, { signal: aborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rate-limits and bounds diagnostic reports without serializing arbitrary objects", async () => {
    const sentPayloads: Array<{ source: string; level: string; message: string }> = [];
    globalThis.fetch = vi.fn(async (_input, init) => {
      sentPayloads.push(JSON.parse(String(init?.body)));
      return jsonResponse({});
    });

    reportDiagnostic("frontend", new Error(`fail ${"x".repeat(10_000)}`));
    reportDiagnostic("frontend", { secret: "never-leak-this" });
    for (let i = 0; i < 30; i++) {
      reportDiagnostic("frontend", `msg-${i}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(sentPayloads.length).toBe(20);
    expect(sentPayloads[0]?.message.length).toBeLessThanOrEqual(4096);
    expect(sentPayloads[1]?.message).not.toContain("never-leak-this");
  });

  it("maps restart, about channel update, and native appReference to localized Chinese action names", () => {
    expect(operationName("/restart", "POST")).toBe("重启环境");
    expect(operationName("/client/about", "GET")).toBe("读取软件版本");
    expect(operationName("/client/about", "POST")).toBe("检测应用更新");
    expect(operationName("/client/about", "PUT")).toBe("保存更新通道");
    expect(nativeFailureMessage("appReference", "unknown error")).toContain("打开项目发布页面失败");
  });
});
