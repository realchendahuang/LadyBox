import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, native } from "./api";
import {
  type ClientContext,
  ConnectionChangedError,
  clientKeyboard,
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
    setClientContext({ mode: "remote", connection_id: "first", instance_id: "instance-one" });
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
    delete window.cageNativeBridge;
    delete window.webkit;
    useClientContextStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("an old API result cannot continue an action in a new remote environment", async () => {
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
    setClientContext({ mode: "remote", connection_id: "second", instance_id: "instance-two" });
    release(new Response(JSON.stringify({ id: "old-upload" })));

    await expect(pending).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConnectionChangedError && error.code === "connection_changed",
    );
  });

  it("a native picker finishing after a host switch cannot yield an upload handle", async () => {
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
    setClientContext({ mode: "remote", connection_id: "second" });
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

  it("a native operation retains its host generation and rejects a late result", async () => {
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
    setClientContext({ mode: "remote", connection_id: "second" });
    release("/project");

    await expect(pending).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConnectionChangedError && error.code === "connection_changed",
    );
  });

  it("stream URLs carry the generation while layout follows the persistent instance", () => {
    expect(runtimeURL("/browser/events?after=1")).toBe(
      "/api/browser/events?after=1&connection=first",
    );
    const key = clientStorageKey("cage-tab-layout");
    setClientContext({ mode: "remote", connection_id: "reconnected", instance_id: "instance-one" });
    expect(clientStorageKey("cage-tab-layout")).toBe(key);
    setClientContext({ mode: "remote", connection_id: "other", instance_id: "instance-two" });
    expect(clientStorageKey("cage-tab-layout")).not.toBe(key);
  });

  it("remote keyboard defaults follow the client and a saved choice does not alter server settings", () => {
    const mac: ClientContext = {
      mode: "remote",
      connection_id: "c1",
      client_platform: "darwin",
      instance_id: "linux-server",
    };
    const windows: ClientContext = {
      mode: "remote",
      connection_id: "c2",
      client_platform: "windows",
      instance_id: "linux-server",
    };
    expect(clientKeyboard("native", mac)).toBe("mac");
    expect(clientKeyboard("mac", windows)).toBe("native");
    localStorage.setItem(clientStorageKey("cage-keyboard", mac), "native");
    expect(clientKeyboard("mac", mac)).toBe("native");
    expect(clientKeyboard("native", { ...mac, instance_id: "other-server" })).toBe("mac");
    expect(
      clientKeyboard("native", {
        mode: "local",
        connection_id: "local",
        client_platform: "darwin",
      }),
    ).toBe("native");
  });
});
