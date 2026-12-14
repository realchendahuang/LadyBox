import { describe, expect, it, vi } from "vitest";
import {
  type ClipboardSocketLike,
  clipboardReconnectDelay,
  copyGuestText,
  shareClipboard,
} from "./shared-clipboard";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function createFixture({ available = true }: { available?: boolean } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const writes: Array<Record<string, unknown>> = [];
  const active: boolean[] = [];
  const notices: string[] = [];
  const released: string[] = [];
  let revision = 1;
  let content: Record<string, unknown> = { text: "host initial" };
  let pauseRead: Promise<void> | undefined;
  let pauseWrite: Promise<void> | undefined;
  let nativeGeneration = 0;
  let delayAcks = false;
  const pendingAcks: number[] = [];

  const socket: ClipboardSocketLike = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (text) => {
      const value = JSON.parse(text) as { serial: number; [key: string]: unknown };
      sent.push(Object.fromEntries(Object.entries(value).filter(([key]) => key !== "serial")));
      if (delayAcks) pendingAcks.push(value.serial);
      else {
        queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ ack: value.serial }) }));
      }
    },
    close() {
      (this as { readyState: number }).readyState = 3;
      this.onclose?.();
    },
  };

  const controller = shareClipboard({
    connect: () => socket,
    interval: 60000,
    onStatus: (text) => notices.push(text),
    setActive: (value) => active.push(value),
    native: (async (action: string, value?: Record<string, unknown>) => {
      if (action === "clipboardRevision") return revision;
      if (action === "clipboardSyncRead") {
        const snapshot = { ...content, revision };
        if (pauseRead) await pauseRead;
        return snapshot;
      }
      if (action === "clipboardSyncCancel") {
        nativeGeneration++;
        return undefined;
      }
      if (action === "clipboardSyncRelease") {
        released.push(String(value?.files));
        return undefined;
      }
      if (action === "clipboardSyncWrite") {
        const generation = nativeGeneration;
        if (pauseWrite) await pauseWrite;
        if (generation !== nativeGeneration || value?.revision !== revision) {
          return { superseded: true, revision };
        }
        const written = { ...value };
        delete written.revision;
        content = written;
        writes.push(written);
        return { revision: ++revision };
      }
      return undefined;
    }) as Parameters<typeof shareClipboard>[0]["native"],
  });

  socket.onopen?.();
  socket.onmessage?.({
    data: JSON.stringify({
      hello: {
        version: 1,
        os: "linux",
        session: "fixture-session",
        formats: ["text", "png", "files"],
        available,
      },
    }),
  });

  return {
    socket,
    controller,
    sent,
    writes,
    active,
    notices,
    released,
    host: (value: Record<string, unknown>) => {
      content = value;
      revision++;
    },
    guest: (value: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(value) }),
    readDelay: (value: Promise<void>) => {
      pauseRead = value;
    },
    writeDelay: (value: Promise<void>) => {
      pauseWrite = value;
    },
    delayAcks: () => {
      delayAcks = true;
    },
    acknowledge: () => {
      expect(pendingAcks.length).toBeGreaterThan(0);
      socket.onmessage?.({ data: JSON.stringify({ ack: pendingAcks.shift() }) });
    },
  };
}

describe("shared-clipboard", () => {
  it("web copy reads a fresh GUI revision only after its keys are acknowledged", async () => {
    const events: string[] = [];
    const value = await copyGuestText({
      request: async (request) => {
        events.push(request.phase);
        if (request.phase === "prepare") return { revision: 4, session: "gui-a" };
        expect(request.revision).toBe(4);
        return { revision: 5, session: "gui-a", text: "newly copied text" };
      },
      sendCopy: async () => {
        events.push("keys-ack");
      },
      valid: () => true,
    });
    expect(events).toEqual(["prepare", "keys-ack", "read"]);
    expect(value).toEqual({ text: "newly copied text" });
  });

  it("web copy rejects an unchanged clipboard and a switched GUI", async () => {
    for (const result of [
      { revision: 4, session: "gui-a", text: "old" },
      { revision: 5, session: "gui-b", text: "other session" },
    ]) {
      await expect(
        copyGuestText({
          request: async (request) =>
            request.phase === "prepare" ? { revision: 4, session: "gui-a" } : result,
          sendCopy: async () => {},
          valid: () => true,
        }),
      ).rejects.toThrow();
    }
  });

  it("web copy stops before key injection after its target changes", async () => {
    let sent = false;
    await expect(
      copyGuestText({
        request: async () => ({ revision: 4, session: "gui-a" }),
        sendCopy: async () => {
          sent = true;
        },
        valid: () => false,
      }),
    ).rejects.toThrow();
    expect(sent).toBe(false);
  });

  it("explicit sync rereads a superseded host snapshot and waits for the latest guest acknowledgement", async () => {
    const f = createFixture();
    try {
      await settle();
      let release!: () => void;
      f.host({ files: "slow host files" });
      f.readDelay(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      const background = f.controller.poll();
      await settle();
      f.host({ text: "latest host copy" });
      f.delayAcks();
      let finished = false;
      const sync = f.controller.sync().then(() => {
        finished = true;
      });
      release();
      await background;
      await settle();
      expect(f.sent.at(-1)).toEqual({ text: "latest host copy" });
      expect(f.released).toEqual(["slow host files"]);
      expect(finished).toBe(false);
      f.acknowledge();
      await sync;
      expect(finished).toBe(true);
    } finally {
      f.controller.dispose();
    }
  });

  it("guest file references stay alive until the last queued consumer finishes", async () => {
    const f = createFixture();
    try {
      await settle();
      let release!: () => void;
      f.writeDelay(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      f.guest({ files: "shared-selection" });
      await settle();
      f.guest({ files: "shared-selection" });
      await settle();
      expect(f.released).toEqual([]);
      release();
      await settle();
      await settle();
      expect(f.released).toEqual(["shared-selection"]);
      expect(f.writes).toEqual([{ files: "shared-selection" }]);
    } finally {
      f.controller.dispose();
    }
  });

  it("explicit sync follows a new host revision that arrives while its acknowledgement is pending", async () => {
    const f = createFixture();
    try {
      await settle();
      f.delayAcks();
      f.host({ text: "first copy" });
      let finished = false;
      const sync = f.controller.sync().then(() => {
        finished = true;
      });
      await settle();
      f.host({ text: "second copy" });
      f.acknowledge();
      await settle();
      expect(f.sent.at(-1)).toEqual({ text: "second copy" });
      expect(finished).toBe(false);
      f.acknowledge();
      await sync;
    } finally {
      f.controller.dispose();
    }
  });

  for (const transition of ["lock", "switch", "disconnect"] as const) {
    it(`explicit sync fails when the guest ${transition} occurs before acknowledgement`, async () => {
      const f = createFixture();
      try {
        await settle();
        f.delayAcks();
        f.host({ text: "unconfirmed host copy" });
        const rejected = expect(f.controller.sync()).rejects.toThrow();
        await settle();
        if (transition === "disconnect") {
          f.socket.close();
        } else {
          f.guest({
            hello: {
              version: 1,
              os: "linux",
              session: transition === "lock" ? "fixture-session" : "next-session",
              formats: ["text", "png", "files"],
              available: transition !== "lock",
            },
          });
        }
        f.acknowledge();
        await rejected;
      } finally {
        f.controller.dispose();
      }
    });
  }

  it("disconnect rejects explicit sync before a slow native read finishes", async () => {
    const f = createFixture();
    let release: (() => void) | undefined;
    try {
      await settle();
      f.host({ files: "slow host files" });
      f.readDelay(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      const rejected = expect(f.controller.sync()).rejects.toThrow();
      await settle();
      f.socket.close();
      await Promise.race([
        rejected,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("sync waited for an invalidated native read")), 100),
        ),
      ]);
    } finally {
      release?.();
      f.controller.dispose();
    }
  });

  it("explicit sync rejects an unavailable guest", async () => {
    const f = createFixture({ available: false });
    try {
      await expect(f.controller.sync()).rejects.toThrow();
    } finally {
      f.controller.dispose();
    }
  });

  it("a guest write error rejects its pending sync", async () => {
    const f = createFixture();
    try {
      await settle();
      f.delayAcks();
      f.host({ text: "unconfirmed copy" });
      const rejected = expect(f.controller.sync()).rejects.toThrow();
      await settle();
      f.guest({ error: "clipboard_write_failed" });
      await rejected;
      expect(f.active.at(-1)).toBe(false);
    } finally {
      f.controller.dispose();
    }
  });

  it("a guest without an unlocked GUI cannot activate clipboard sharing", async () => {
    const f = createFixture({ available: false });
    try {
      await settle();
      await f.controller.poll();
      expect(f.sent).toEqual([]);
      expect(f.active.at(-1)).toBe(false);
      f.guest({
        hello: {
          version: 1,
          os: "linux",
          session: "unlocked-session",
          formats: ["text", "png", "files"],
          available: true,
        },
      });
      await settle();
      expect(f.sent).toEqual([{ text: "host initial" }]);
      expect(f.active.at(-1)).toBe(true);
    } finally {
      f.controller.dispose();
    }
  });

  it("locking a guest invalidates an in-flight host clipboard snapshot", async () => {
    const f = createFixture();
    try {
      await settle();
      let release!: () => void;
      f.host({ text: "copy made before guest lock" });
      f.readDelay(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      const pending = f.controller.poll();
      await settle();
      f.guest({
        hello: {
          version: 1,
          os: "linux",
          session: "locked",
          formats: ["text", "png", "files"],
          available: false,
        },
      });
      release();
      await pending;
      await settle();
      expect(f.sent.some((value) => value.text === "copy made before guest lock")).toBe(false);
      expect(f.active.at(-1)).toBe(false);
    } finally {
      f.controller.dispose();
    }
  });

  it("a restarted GUI session seeds the current host selection again", async () => {
    const f = createFixture();
    try {
      await settle();
      f.guest({
        hello: {
          version: 1,
          os: "linux",
          session: "restarted-gui",
          formats: ["text", "png", "files"],
          available: true,
        },
      });
      await settle();
      expect(f.sent).toEqual([{ text: "host initial" }, { text: "host initial" }]);
      expect(f.active.at(-1)).toBe(true);
    } finally {
      f.controller.dispose();
    }
  });

  for (const transition of ["lock", "switch", "disconnect"] as const) {
    it(`a pending native file write cannot update the host after guest ${transition}`, async () => {
      const f = createFixture();
      try {
        await settle();
        let release!: () => void;
        f.writeDelay(
          new Promise<void>((resolve) => {
            release = resolve;
          }),
        );
        f.guest({ files: "old-session-selection" });
        await settle();
        if (transition === "disconnect") {
          f.socket.close();
        } else {
          f.guest({
            hello: {
              version: 1,
              os: "linux",
              session: transition === "lock" ? "fixture-session" : "next-session",
              formats: ["text", "png", "files"],
              available: transition !== "lock",
            },
          });
        }
        release();
        await settle();
        expect(f.writes).toEqual([]);
        expect(f.notices).toEqual([]);
      } finally {
        f.controller.dispose();
      }
    });
  }

  it("text, images and file selections synchronize both ways and do not echo", async () => {
    const f = createFixture();
    try {
      await settle();
      expect(f.sent).toEqual([{ text: "host initial" }]);
      for (const content of [
        { text: "中文🙂\nsecond line" },
        { png: "fixture-png" },
        { files: "fixture-file-selection" },
      ]) {
        f.guest(content);
        await settle();
        expect(f.writes.at(-1)).toEqual(content);
        const sent = f.sent.length;
        await f.controller.poll();
        expect(f.sent.length).toBe(sent);
        const writes = f.writes.length;
        f.guest(content);
        await settle();
        expect(f.writes.length).toBe(writes);
        f.host(
          content.text
            ? { text: "new host text" }
            : content.png
              ? { png: "new host PNG" }
              : { files: "new host files" },
        );
        await f.controller.poll();
        expect(f.sent.length).toBe(sent + 1);
      }
    } finally {
      f.controller.dispose();
    }
  });

  it("a local copy made before a delayed guest write wins", async () => {
    const f = createFixture();
    try {
      await settle();
      let release!: () => void;
      f.writeDelay(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      f.guest({ text: "old guest copy" });
      await settle();
      f.host({ text: "new local copy" });
      release();
      await settle();
      await settle();
      expect(f.writes).toEqual([]);
      expect(f.sent.at(-1)).toEqual({ text: "new local copy" });
    } finally {
      f.controller.dispose();
    }
  });

  it("a guest copy invalidates a host snapshot that was already being read", async () => {
    const f = createFixture();
    try {
      await settle();
      f.host({ files: "slow host upload" });
      let release!: () => void;
      f.readDelay(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      const poll = f.controller.poll();
      await settle();
      f.guest({ text: "new guest copy" });
      await settle();
      release();
      await poll;
      await settle();
      expect(f.sent.some((value) => value.files === "slow host upload")).toBe(false);
    } finally {
      f.controller.dispose();
    }
  });

  it("disposed connections cannot send snapshots or receive delayed writes", async () => {
    const f = createFixture();
    await settle();
    f.controller.dispose();
    f.guest({ text: "late guest update" });
    await f.controller.poll();
    await settle();
    expect(f.writes).toEqual([]);
    expect(f.active.at(-1)).toBe(false);
  });

  it("a failing guest clipboard reconnects with backoff that resets after a successful sync", async () => {
    const delays: number[] = [];
    const pending: Array<() => void> = [];
    let fail = true;
    let revision = 1;
    const hello = {
      hello: {
        version: 1,
        os: "linux",
        session: "gui-a",
        available: true,
        formats: ["text", "png", "files"],
      },
    };
    const connect = (): ClipboardSocketLike => {
      const socket: ClipboardSocketLike = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (text) => {
          const value = JSON.parse(text) as { serial: number };
          queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ ack: value.serial }) }));
        },
        close() {
          (this as { readyState: number }).readyState = 3;
          this.onclose?.();
        },
      };
      queueMicrotask(() => {
        socket.onopen?.();
        socket.onmessage?.({ data: JSON.stringify(hello) });
      });
      return socket;
    };
    const controller = shareClipboard({
      connect,
      interval: 60000,
      onStatus: () => {},
      setActive: () => {},
      schedule: (callback, delay) => {
        delays.push(delay);
        pending.push(callback);
        return 0;
      },
      cancel: () => {},
      native: (async (action: string) => {
        if (action === "clipboardRevision") return revision;
        if (action === "clipboardSyncRead") {
          if (fail) throw new Error("guest clipboard unavailable");
          return { text: "host", revision };
        }
        return undefined;
      }) as Parameters<typeof shareClipboard>[0]["native"],
    });
    try {
      for (let attempt = 0; attempt < 6; attempt++) {
        await settle();
        await settle();
        pending.shift()?.();
      }
      expect(delays).toEqual([1500, 3000, 6000, 12000, 24000, 30000]);
      fail = false;
      await settle();
      await settle();
      expect(pending.length).toBe(0);
      fail = true;
      revision = 2;
      controller.poll().catch(() => {});
      await settle();
      await settle();
      expect(delays.at(-1)).toBe(1500);
      expect(clipboardReconnectDelay(0)).toBe(1500);
      expect(clipboardReconnectDelay(100)).toBe(30000);
    } finally {
      controller.dispose();
    }
  });

  it("pauses polling when hidden and slows down to idleInterval when unfocused", async () => {
    vi.useFakeTimers();
    let hidden = false;
    let focused = true;
    let revisionChecks = 0;
    const socket: ClipboardSocketLike = {
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: (text) => {
        const value = JSON.parse(text) as { serial: number };
        queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ ack: value.serial }) }));
      },
      close() {
        (this as { readyState: number }).readyState = 3;
      },
    };
    const controller = shareClipboard({
      connect: () => socket,
      interval: 300,
      idleInterval: 2500,
      isHidden: () => hidden,
      isFocused: () => focused,
      onStatus: () => {},
      setActive: () => {},
      native: (async (action: string) => {
        if (action === "clipboardRevision") {
          revisionChecks += 1;
          return 1;
        }
        if (action === "clipboardSyncRead") return { text: "host", revision: 1 };
        return undefined;
      }) as Parameters<typeof shareClipboard>[0]["native"],
    });
    try {
      socket.onopen?.();
      socket.onmessage?.({
        data: JSON.stringify({
          hello: {
            version: 1,
            os: "linux",
            session: "s1",
            formats: ["text", "png", "files"],
            available: true,
          },
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      const afterHello = revisionChecks;

      // Focused: polls every 300ms
      await vi.advanceTimersByTimeAsync(310);
      expect(revisionChecks).toBeGreaterThan(afterHello);

      // Unfocused: slows down to 2500ms (no poll at 500ms, polls at 2600ms)
      focused = false;
      window.dispatchEvent(new Event("blur"));
      const afterBlur = revisionChecks;
      await vi.advanceTimersByTimeAsync(500);
      expect(revisionChecks).toBe(afterBlur);
      await vi.advanceTimersByTimeAsync(2100);
      expect(revisionChecks).toBeGreaterThan(afterBlur);

      // Hidden: pauses polling completely
      hidden = true;
      window.dispatchEvent(new Event("cage-window-visibility"));
      const afterHidden = revisionChecks;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(revisionChecks).toBe(afterHidden);

      // Returning to foreground immediately polls once without waiting 300ms, then resumes cadence
      hidden = false;
      focused = true;
      window.dispatchEvent(new Event("cage-window-visibility"));
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(revisionChecks).toBe(afterHidden + 1);

      await vi.advanceTimersByTimeAsync(310);
      expect(revisionChecks).toBeGreaterThan(afterHidden + 1);
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("defers reconnect timers while window is hidden and reconnects immediately when visible again", async () => {
    vi.useFakeTimers();
    let hidden = false;
    let connectCount = 0;
    let latestSocket: ClipboardSocketLike | undefined;

    const controller = shareClipboard({
      connect: () => {
        connectCount += 1;
        latestSocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: () => {},
          close() {
            this.readyState = 3;
          },
        };
        return latestSocket;
      },
      isHidden: () => hidden,
      onStatus: () => {},
      setActive: () => {},
      native: (async () => undefined) as Parameters<typeof shareClipboard>[0]["native"],
    });

    try {
      expect(connectCount).toBe(1);
      hidden = true;
      window.dispatchEvent(new Event("cage-window-visibility"));
      latestSocket?.onclose?.();

      // While hidden, no reconnect attempts fire even past max backoff
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connectCount).toBe(1);

      // Returning to visible reconnects immediately
      hidden = false;
      window.dispatchEvent(new Event("cage-window-visibility"));
      expect(connectCount).toBe(2);
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });
});
