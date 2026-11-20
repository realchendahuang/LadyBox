import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, native } from "./api";
import {
  ConnectionChangedError,
  clientStorageKey,
  runtimeURL,
  setClientContext,
  useClientContextStore,
} from "./client-context";

describe("client-context", () => {
  const savedFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
    useClientContextStore.getState().reset();
    delete window.cageNativeBridge;
    delete window.webkit;
    setClientContext({ mode: "local", connection_id: "first", instance_id: "instance-one" });
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
    delete window.cageNativeBridge;
    delete window.webkit;
    useClientContextStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("an old API result cannot continue an action after generation switch", async () => {
    let release!: (response: Response) => void;
    globalThis.fetch = vi.fn((path, options) => {
      expect(path).toBe("/api/input/files/create");
      const headers = options?.headers as Record<string, string> | undefined;
      expect(headers?.["X-Cage-Connection"]).toBe("first");
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });

    const pending = api("/input/files/create", { target: "browser" });
    setClientContext({ mode: "local", connection_id: "second", instance_id: "instance-two" });
    release(new Response(JSON.stringify({ id: "old-upload" })));

    await expect(pending).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConnectionChangedError && error.code === "connection_changed",
    );
  });

  it("a native picker finishing after a generation switch cannot yield an upload handle", async () => {
    let release!: (value: unknown) => void;
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: (request) => {
            expect(request.connection_id).toBe("first");
            return new Promise((resolve) => {
              release = resolve;
            });
          },
        },
      },
    };

    const pending = native("chooseUploadFiles", { multiple: true });
    setClientContext({ mode: "local", connection_id: "second" });
    release({ fileSelection: "old-file-handle", count: 1 });

    await expect(pending).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConnectionChangedError && error.code === "connection_changed",
    );
  });

  it("quitting a client invokes quitNow directly with the active connection", async () => {
    globalThis.fetch = vi.fn(() => {
      throw new Error("quit must not call a runtime API");
    });
    let request: Record<string, unknown> | undefined;
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: async (value) => {
            request = value;
            return true;
          },
        },
      },
    };

    await native("quitNow");
    expect(request).toEqual({ action: "quitNow", connection_id: "first" });
  });

  it("a native operation retains its generation and rejects a late result", async () => {
    let release!: (value: unknown) => void;
    window.webkit = {
      messageHandlers: {
        cage: {
          postMessage: (request) => {
            expect(request).toEqual({ action: "chooseFolder", connection_id: "first" });
            return new Promise((resolve) => {
              release = resolve;
            });
          },
        },
      },
    };

    const pending = native("chooseFolder");
    setClientContext({ mode: "local", connection_id: "second" });
    release("/project");

    await expect(pending).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConnectionChangedError && error.code === "connection_changed",
    );
  });

  it("stream URLs carry the generation and local storage keys stay direct", () => {
    expect(runtimeURL("/browser/events?after=1")).toBe(
      "/api/browser/events?after=1&connection=first",
    );
    expect(clientStorageKey("cage-tab-layout")).toBe("cage-tab-layout");
  });
});
