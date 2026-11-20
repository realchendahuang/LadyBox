import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertConnection,
  ConnectionChangedError,
  clientKeyboard,
  clientStorageKey,
  connectionHeaders,
  getClientContext,
  isProjectSharesPath,
  isRemoteClient,
  runtimeSocketURL,
  runtimeURL,
  saveClientKeyboard,
  setClientContext,
  useClientContextStore,
} from "./client-context";

describe("client-context store", () => {
  beforeEach(() => {
    localStorage.clear();
    useClientContextStore.getState().reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stores frozen client context and checks connection generations", () => {
    setClientContext({ mode: "remote", connection_id: "gen-1", instance_id: "inst-a" });
    const ctx = getClientContext();
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(isRemoteClient()).toBe(true);

    expect(() => assertConnection("gen-1")).not.toThrow();
    expect(() => assertConnection("stale-gen")).toThrow(ConnectionChangedError);
  });

  it("adds X-Cage-Connection headers except for session and non-share client routes", () => {
    setClientContext({ mode: "remote", connection_id: "gen-2" });
    expect(connectionHeaders("/status")).toEqual({ "X-Cage-Connection": "gen-2" });
    expect(connectionHeaders("/session")).toEqual({});
    expect(connectionHeaders("/client/context")).toEqual({});
    expect(isProjectSharesPath("/client/project-shares")).toBe(true);
    expect(isProjectSharesPath("/client/project-shares/abc")).toBe(true);
    expect(connectionHeaders("/client/project-shares")).toEqual({ "X-Cage-Connection": "gen-2" });
    expect(connectionHeaders("/client/project-shares/1")).toEqual({ "X-Cage-Connection": "gen-2" });
  });

  it("builds runtime HTTP and WebSocket URLs and instance-scoped storage keys", () => {
    setClientContext({ mode: "remote", connection_id: "first", instance_id: "instance-one" });
    expect(runtimeURL("/browser/events?after=1")).toBe(
      "/api/browser/events?after=1&connection=first",
    );
    expect(runtimeSocketURL("/control/ws")).toBe(
      "ws://localhost:3000/api/control/ws?connection=first",
    );

    const key1 = clientStorageKey("cage-tab-layout");
    expect(key1).toBe("cage-tab-layout:remote:instance-one");

    setClientContext({ mode: "remote", connection_id: "reconnected", instance_id: "instance-one" });
    expect(clientStorageKey("cage-tab-layout")).toBe(key1);

    setClientContext({ mode: "remote", connection_id: "other", instance_id: "instance-two" });
    expect(clientStorageKey("cage-tab-layout")).not.toBe(key1);

    setClientContext({ mode: "local", connection_id: "local" });
    expect(clientStorageKey("cage-tab-layout")).toBe("cage-tab-layout");
  });

  it("resolves and saves remote keyboard preferences per instance", () => {
    const macRemote = {
      mode: "remote" as const,
      connection_id: "c1",
      client_platform: "darwin",
      instance_id: "linux-server",
    };
    const winRemote = {
      mode: "remote" as const,
      connection_id: "c2",
      client_platform: "windows",
      instance_id: "linux-server",
    };

    expect(clientKeyboard("native", macRemote)).toBe("mac");
    expect(clientKeyboard("mac", winRemote)).toBe("native");
    expect(
      clientKeyboard("native", {
        mode: "local",
        connection_id: "local",
        client_platform: "darwin",
      }),
    ).toBe("native");

    const listener = vi.fn();
    window.addEventListener("cage-client-preferences", listener);
    setClientContext(macRemote);
    saveClientKeyboard("native");
    window.removeEventListener("cage-client-preferences", listener);

    expect(clientKeyboard("mac", macRemote)).toBe("native");
    expect(useClientContextStore.getState().keyboardRevision).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(() => saveClientKeyboard("invalid" as "mac")).toThrow("键盘习惯无效");
  });
});
