import { describe, expect, it } from "vitest";
import {
  type AgentNativeStorage,
  agentClientPreferences,
  clientPreferences,
  createAgentNativeConsumer,
  executeAgentNative,
} from "./agent-native";
import type { ClientContext } from "./client-context";

const context: ClientContext = {
  mode: "remote",
  connection_id: "generation-a",
  instance_id: "server-one",
};

function createStorage(): AgentNativeStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function createClock() {
  const scheduled: Array<() => void> = [];
  return {
    scheduled,
    schedule: (callback: () => void) => {
      scheduled.push(callback);
      return callback;
    },
    cancel: (callback: unknown) => {
      const index = scheduled.indexOf(callback as () => void);
      if (index >= 0) scheduled.splice(index, 1);
    },
    tick: async () => {
      scheduled.shift()?.();
      await flush();
    },
  };
}

type TestConsumerDeps = Omit<
  Parameters<typeof createAgentNativeConsumer>[0],
  "getOrigin" | "native" | "api"
> & {
  native: (action: string, extra?: Record<string, unknown>) => Promise<unknown>;
  api: (
    path: string,
    body?: unknown,
    method?: string,
    headers?: Record<string, string>,
  ) => Promise<unknown>;
};

function consumerForTest(dependencies: TestConsumerDeps) {
  return createAgentNativeConsumer({
    ...dependencies,
    getOrigin: () => "http://localhost:17777",
    native: (async (action: string, extra?: Record<string, unknown>) =>
      action === "refreshSession"
        ? { url: "http://localhost:17777/#fresh-native-ticket" }
        : dependencies.native(action, extra)) as Parameters<
      typeof createAgentNativeConsumer
    >[0]["native"],
    api: (async (
      path: string,
      body?: unknown,
      method?: string,
      headers?: Record<string, string>,
    ) => {
      if (path === "/agent/native/window") {
        expect(body).toEqual({ ticket: "fresh-native-ticket" });
        return { window_proof: "private-window-proof" };
      }
      expect(headers?.["X-Cage-Agent-Window"]).toBe("private-window-proof");
      return dependencies.api(path, body, method, headers);
    }) as Parameters<typeof createAgentNativeConsumer>[0]["api"],
  });
}

describe("agent-native", () => {
  it("client preference writes use the window's remote instance and preserve original string encodings", () => {
    const state = createStorage();
    state.setItem("unrelated-token", "keep-private");
    state.setItem("cage-sidebar-collapsed:remote:server-two", "false");
    const values = {
      "cage-sidebar-collapsed": "true",
      "cage-browser-tab-layout": '"vertical"',
      "cage-keyboard": "native",
      "cage.audio": '{"muted":false,"volume":0.25}',
      "cage-desktop-zoom": "1.25",
      "cage-tab-layout":
        '{"/workspace":{"order":["browser-1"],"sessionOrder":{"/project":["session-1"]},"browser-1":{"title":"Saved title","pinned":true}}}',
    };
    const result = clientPreferences({ operation: "set", values }, context, state);
    expect(result.reload_required).toBe(true);
    expect(state.getItem("cage-sidebar-collapsed:remote:server-one")).toBe("true");
    expect(state.getItem("cage-sidebar-collapsed:remote:server-two")).toBe("false");
    expect(state.getItem("cage-browser-tab-layout:remote:server-one")).toBe('"vertical"');
    expect(state.getItem("cage.audio")).toBe(values["cage.audio"]);
    expect(result.values["cage-keyboard"]).toBe("native");
    expect(JSON.stringify(result)).not.toContain("keep-private");
    expect(JSON.stringify(result)).not.toContain("unrelated-token");
    expect(result.storage_keys["cage-keyboard"]).toBe("cage-keyboard:remote:server-one");
    expect(agentClientPreferences.length).toBeGreaterThanOrEqual(8);
  });

  it("invalid or server-owned preference patches do not change any earlier field", () => {
    const state = createStorage();
    const invalidPatches: Array<Record<string, unknown>> = [
      { "cage-sidebar-collapsed": "true", unknown: "secret" },
      { "cage-sidebar-collapsed": "true", "cage.audio": '{"volume":5,"muted":false}' },
      { "cage-appearance": "{}" },
      { "cage-tab-layout": '{"project":{"order":{}}}' },
      { "cage-browser-tab-layout": "vertical" },
    ];
    for (const values of invalidPatches) {
      expect(() => clientPreferences({ operation: "set", values }, context, state)).toThrow();
    }
    expect(state.values.size).toBe(0);
    expect(() =>
      clientPreferences(
        { operation: "set", values: { "cage-keyboard": "mac" } },
        { mode: "local" },
        state,
      ),
    ).toThrow(/settings.keyboard/);
  });

  it("partial storage failure restores entries already changed in the patch", () => {
    const state = createStorage();
    state.setItem("cage.audio", '{"volume":1,"muted":false}');
    const original = state.setItem;
    state.setItem = (key, value) => {
      if (key === "cage-desktop-zoom") throw new Error("full");
      original(key, value);
    };
    expect(() =>
      clientPreferences(
        {
          operation: "set",
          values: { "cage.audio": '{"volume":0,"muted":true}', "cage-desktop-zoom": "1.5" },
        },
        context,
        state,
      ),
    ).toThrow(/full/);
    expect(state.getItem("cage.audio")).toBe('{"volume":1,"muted":false}');
  });

  it("a late native result is rejected and a request for an old generation never invokes the bridge", async () => {
    let current = context;
    let release!: (value: unknown) => void;
    let calls = 0;
    const dependencies = {
      storage: createStorage(),
      getContext: () => current,
      native: <T = unknown>() => {
        calls++;
        return new Promise<T>((resolve) => {
          release = resolve as (value: unknown) => void;
        });
      },
    };
    await expect(
      executeAgentNative(
        { connection_id: "old", request: { action: "chooseFolder" } },
        dependencies,
      ),
    ).rejects.toMatchObject({ code: "connection_changed" });
    expect(calls).toBe(0);

    const pending = executeAgentNative(
      {
        connection_id: context.connection_id,
        request: { action: "chooseFolder", connection_id: "malicious-override" },
      },
      dependencies,
    );
    current = { ...context, connection_id: "generation-b" };
    release({ path: "/project" });
    await expect(pending).rejects.toMatchObject({ code: "connection_changed" });
    expect(calls).toBe(1);
  });

  it("native operations retain their production checks and never return the refresh ticket", async () => {
    let received: { action: string; input?: Record<string, unknown> } | undefined;
    const deps: Parameters<typeof executeAgentNative>[1] = {
      storage: createStorage(),
      getContext: () => context,
      native: async <T = unknown>(action: string, input?: Record<string, unknown>) => {
        received = { action, input };
        return { url: "http://localhost:17777/#private-ticket" } as T;
      },
    };
    const result = await executeAgentNative(
      {
        connection_id: context.connection_id,
        request: { action: "refreshSession", connection_id: "override" },
      },
      deps,
    );
    expect(result).toEqual({ refreshed: true });
    expect(received).toEqual({ action: "refreshSession", input: {} });

    deps.native = async () => {
      throw new Error("macOS 拒绝了系统权限");
    };
    await expect(
      executeAgentNative(
        { connection_id: context.connection_id, request: { action: "chooseFolder" } },
        deps,
      ),
    ).rejects.toThrow(/系统权限/);
  });

  it("lost completion response retries the receipt without repeating a native action", async () => {
    const timers = createClock();
    let actions = 0;
    let claims = 0;
    let completes = 0;
    const consumer = consumerForTest({
      ...timers,
      getContext: () => context,
      storage: createStorage(),
      reload: () => {},
      nativeAvailable: () => true,
      native: async () => {
        actions++;
        return { ok: true };
      },
      api: async (path) => {
        if (path.includes("consumer=window")) {
          claims++;
          return claims === 1
            ? {
                id: "request-1",
                connection_id: context.connection_id,
                request: { action: "clipboardRead" },
              }
            : {};
        }
        completes++;
        if (completes === 1) throw new Error("lost acknowledgement");
        return { ok: true };
      },
    });
    consumer.start();
    await flush();
    expect(actions).toBe(1);
    expect(completes).toBe(1);
    await timers.tick();
    expect(actions).toBe(1);
    expect(completes).toBe(2);
    expect(claims).toBe(1);
    consumer.stop();
    expect(timers.scheduled.length).toBe(0);
  });

  it("preference reload follows a successful receipt and never a lost one", async () => {
    const timers = createClock();
    let completes = 0;
    let reloads = 0;
    const consumer = consumerForTest({
      ...timers,
      getContext: () => context,
      storage: createStorage(),
      reload: () => {
        reloads++;
      },
      nativeAvailable: () => true,
      native: async () => {
        throw new Error("must use client preference handler");
      },
      api: async (path) => {
        if (path.includes("consumer=window")) {
          return {
            id: "request-1",
            connection_id: context.connection_id,
            request: {
              action: "clientPreferences",
              operation: "set",
              values: { "cage-sidebar-collapsed": "true" },
            },
          };
        }
        completes++;
        if (completes === 1) throw new Error("lost");
        return {};
      },
    });
    consumer.start();
    await flush();
    expect(reloads).toBe(0);
    await timers.tick();
    expect(reloads).toBe(1);
    expect(timers.scheduled.length).toBe(0);
  });

  it("two desktop consumers execute a claimed operation once and stopping cancels future polling", async () => {
    const pending = [
      {
        id: "request-1",
        connection_id: context.connection_id,
        request: { action: "chooseFolder" },
      },
    ];
    let actions = 0;
    let polls = 0;
    const consumers = [];
    const clocks = [];
    for (let i = 0; i < 2; i++) {
      const timers = createClock();
      clocks.push(timers);
      const consumer = consumerForTest({
        ...timers,
        getContext: () => context,
        storage: createStorage(),
        reload: () => {},
        nativeAvailable: () => true,
        native: async () => {
          actions++;
          return "/chosen/project";
        },
        api: async (path) => {
          if (path.includes("consumer=window")) {
            polls++;
            return pending.shift() || {};
          }
          return {};
        },
      });
      consumers.push(consumer);
    }
    for (const consumer of consumers) consumer.start();
    await flush();
    expect(actions).toBe(1);
    expect(polls).toBe(2);
    for (const consumer of consumers) consumer.stop();
    for (const timers of clocks) {
      await timers.tick();
      expect(timers.scheduled.length).toBe(0);
    }
    expect(polls).toBe(2);
  });

  it("a window stopped while waiting for a claim reports non-execution", async () => {
    const timers = createClock();
    let release!: (value: unknown) => void;
    let actions = 0;
    let body: { error?: string } | undefined;
    const consumer = consumerForTest({
      ...timers,
      getContext: () => context,
      storage: createStorage(),
      reload: () => {},
      nativeAvailable: () => true,
      native: async () => {
        actions++;
      },
      api: async (path, value) => {
        if (path.includes("consumer=window")) {
          return new Promise((resolve) => {
            release = resolve;
          });
        }
        body = value as { error?: string };
        return {};
      },
    });
    consumer.start();
    await flush();
    consumer.stop();
    release({
      id: "request-1",
      connection_id: context.connection_id,
      request: { action: "chooseFolder" },
    });
    await flush();
    expect(actions).toBe(0);
    expect(body?.error).toMatch(/未执行/);
    expect(timers.scheduled.length).toBe(0);
  });

  it("a native registration ticket never goes to a changed origin or starts an action", async () => {
    const timers = createClock();
    let requests = 0;
    let actions = 0;
    const consumer = createAgentNativeConsumer({
      ...timers,
      getOrigin: () => "http://localhost:17777",
      getContext: () => context,
      storage: createStorage(),
      reload: () => {},
      nativeAvailable: () => true,
      native: (async (action: string) => {
        if (action === "refreshSession") return { url: "http://attacker.invalid/#secret-ticket" };
        actions++;
        return null;
      }) as Parameters<typeof createAgentNativeConsumer>[0]["native"],
      api: (async () => {
        requests++;
        return null;
      }) as Parameters<typeof createAgentNativeConsumer>[0]["api"],
    });
    consumer.start();
    await flush();
    consumer.stop();
    expect(requests).toBe(0);
    expect(actions).toBe(0);
  });

  it("expired window proof registers anew and retries only the original completion", async () => {
    const timers = createClock();
    let registrations = 0;
    let actions = 0;
    let claims = 0;
    let completes = 0;
    const receipts: unknown[] = [];
    const consumer = createAgentNativeConsumer({
      ...timers,
      getOrigin: () => "http://localhost:17777",
      getContext: () => context,
      storage: createStorage(),
      reload: () => {},
      nativeAvailable: () => true,
      native: (async (action: string) => {
        if (action === "refreshSession") {
          return { url: `http://localhost:17777/#ticket-${registrations + 1}` };
        }
        actions++;
        return { ok: true };
      }) as Parameters<typeof createAgentNativeConsumer>[0]["native"],
      api: (async (
        path: string,
        body?: unknown,
        _method?: string,
        headers?: Record<string, string>,
      ) => {
        if (path === "/agent/native/window") {
          registrations++;
          expect((body as { ticket?: string })?.ticket).toBe(`ticket-${registrations}`);
          return { window_proof: `proof-${registrations}` };
        }
        expect(headers?.["X-Cage-Agent-Window"]).toBe(`proof-${registrations}`);
        if (path.includes("consumer=window")) {
          claims++;
          return {
            id: "original",
            connection_id: context.connection_id,
            request: { action: "chooseFolder" },
          };
        }
        completes++;
        receipts.push(body);
        if (completes === 1) {
          const error = Object.assign(new Error("expired"), { status: 403 });
          throw error;
        }
        return {};
      }) as Parameters<typeof createAgentNativeConsumer>[0]["api"],
    });
    consumer.start();
    await flush();
    expect(actions).toBe(1);
    expect(completes).toBe(1);
    expect(registrations).toBe(1);
    await timers.tick();
    consumer.stop();
    expect(registrations).toBe(2);
    expect(claims).toBe(1);
    expect(actions).toBe(1);
    expect(completes).toBe(2);
    expect(receipts[0]).toEqual(receipts[1]);
    expect(JSON.stringify(receipts)).not.toContain("proof-");
    expect(JSON.stringify(receipts)).not.toContain("ticket-");
  });

  it("independent desktop consumers retain distinct private window proofs", async () => {
    const proofs = new Set<string | undefined>();
    const consumers = [];
    let registrations = 0;
    for (let i = 0; i < 2; i++) {
      const timers = createClock();
      const consumer = createAgentNativeConsumer({
        ...timers,
        getOrigin: () => "http://localhost:17777",
        getContext: () => context,
        storage: createStorage(),
        reload: () => {},
        nativeAvailable: () => true,
        native: (async () => ({
          url: `http://localhost:17777/#window-${i}`,
        })) as Parameters<typeof createAgentNativeConsumer>[0]["native"],
        api: (async (
          path: string,
          body?: unknown,
          _method?: string,
          headers?: Record<string, string>,
        ) => {
          if (path === "/agent/native/window") {
            registrations++;
            return { window_proof: `${(body as { ticket?: string })?.ticket}-proof` };
          }
          proofs.add(headers?.["X-Cage-Agent-Window"]);
          return {};
        }) as Parameters<typeof createAgentNativeConsumer>[0]["api"],
      });
      consumers.push(consumer);
      consumer.start();
    }
    await flush();
    for (const consumer of consumers) consumer.stop();
    expect(registrations).toBe(2);
    expect(proofs.size).toBe(2);
  });
});
