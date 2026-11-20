import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertConnection,
  ConnectionChangedError,
  clientStorageKey,
  connectionHeaders,
  getClientContext,
  runtimeSocketURL,
  runtimeURL,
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
    setClientContext({ mode: "local", connection_id: "gen-1", instance_id: "inst-a" });
    const ctx = getClientContext();
    expect(Object.isFrozen(ctx)).toBe(true);

    expect(() => assertConnection("gen-1")).not.toThrow();
    expect(() => assertConnection("stale-gen")).toThrow(ConnectionChangedError);
  });

  it("adds X-Cage-Connection headers except for session and client gateway routes", () => {
    setClientContext({ mode: "local", connection_id: "gen-2" });
    expect(connectionHeaders("/status")).toEqual({ "X-Cage-Connection": "gen-2" });
    expect(connectionHeaders("/session")).toEqual({});
    expect(connectionHeaders("/client/context")).toEqual({});
  });

  it("builds runtime HTTP and WebSocket URLs and keeps local storage keys", () => {
    setClientContext({ mode: "local", connection_id: "first", instance_id: "instance-one" });
    expect(runtimeURL("/browser/events?after=1")).toBe(
      "/api/browser/events?after=1&connection=first",
    );
    expect(runtimeSocketURL("/control/ws")).toBe(
      "ws://localhost:3000/api/control/ws?connection=first",
    );
    expect(clientStorageKey("cage-tab-layout")).toBe("cage-tab-layout");
  });
});
