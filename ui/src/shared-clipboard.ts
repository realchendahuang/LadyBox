import type { NativeBridgeAction, NativeBridgePayloadMap } from "./api/native-bridge.gen";

export interface CopyGuestTextPrepareRequest {
  phase: "prepare";
}

export interface CopyGuestTextReadRequest {
  phase: "read";
  revision: number;
  session: string;
}

export type CopyGuestTextRequest = CopyGuestTextPrepareRequest | CopyGuestTextReadRequest;

export interface CopyGuestTextResponse {
  revision?: number;
  session?: string;
  text?: string;
}

export interface CopyGuestTextOptions {
  request: (payload: CopyGuestTextRequest) => Promise<CopyGuestTextResponse>;
  sendCopy: () => Promise<void> | void;
  valid: () => boolean;
}

export async function copyGuestText({
  request,
  sendCopy,
  valid,
}: CopyGuestTextOptions): Promise<{ text: string }> {
  const before = await request({ phase: "prepare" });
  if (!valid() || typeof before.revision !== "number" || typeof before.session !== "string") {
    throw new Error("复制窗口已变化，请重新选择文本。");
  }
  await sendCopy();
  if (!valid()) throw new Error("复制窗口已变化，请重新选择文本。");
  const result = await request({
    phase: "read",
    revision: before.revision,
    session: before.session,
  });
  if (
    !valid() ||
    result.session !== before.session ||
    result.revision === before.revision ||
    typeof result.text !== "string"
  ) {
    throw new Error("未收到新的选中文本，请重新选择后复制。");
  }
  return { text: result.text };
}

// A guest whose clipboard service keeps failing, for example while its
// components wait for an update, must not be hit every 1.5 seconds.
export const clipboardReconnectDelay = (failures: number): number =>
  Math.min(1500 * 2 ** Math.max(0, failures), 30000);

export interface ClipboardSocketLike {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send: (data: string) => void;
  close: () => void;
}

export interface ShareClipboardOptions {
  connect: () => ClipboardSocketLike;
  native: <T = unknown, A extends NativeBridgeAction = NativeBridgeAction>(
    action: A,
    extra?: Partial<NativeBridgePayloadMap[A]> & Record<string, unknown>,
  ) => Promise<T>;
  onStatus: (message: string) => void;
  setActive: (active: boolean) => void;
  interval?: number;
  idleInterval?: number;
  isHidden?: () => boolean;
  isFocused?: () => boolean;
  schedule?: (callback: () => void, delay: number) => unknown;
  cancel?: (timer: unknown) => void;
}

export interface SharedClipboardController {
  poll: (initial?: boolean) => Promise<void>;
  sync: () => Promise<void>;
  dispose: () => void;
}

interface ClipboardContent {
  text?: string;
  png?: string;
  files?: string;
}

interface ClipboardReadResult extends ClipboardContent {
  revision?: number;
}

interface ClipboardWriteResult {
  superseded?: boolean;
  revision?: number;
}

interface ClipboardHelloPayload {
  version?: number;
  os?: string;
  session?: string;
  formats?: string[];
  available?: boolean;
}

interface ClipboardMessage extends ClipboardContent {
  hello?: ClipboardHelloPayload;
  ack?: number;
  error?: unknown;
}

// One connection owns clipboard synchronization for the workbench window,
// throttling polling when unfocused and pausing polling while the window is hidden.
export function shareClipboard({
  connect,
  native,
  onStatus,
  setActive,
  interval = 300,
  idleInterval = 2500,
  isHidden = () =>
    (typeof document !== "undefined" &&
      (document.visibilityState === "hidden" ||
        document.documentElement?.dataset.windowVisible === "false")) ||
    (typeof window !== "undefined" && window.cageWindowVisible === false),
  isFocused = () =>
    typeof document === "undefined" ||
    typeof document.hasFocus !== "function" ||
    document.hasFocus(),
  schedule = (callback, delay) => globalThis.setTimeout(callback, delay),
  cancel = (timer) => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>),
}: ShareClipboardOptions): SharedClipboardController {
  let socket: ClipboardSocketLike | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let retry: unknown;
  let pendingReconnectOnVisible = false;
  let disposed = false;
  let revision: number | undefined;
  let generation = 0;
  let guestReady = false;
  let guestSession: string | undefined;
  let failures = 0;
  let polling: Promise<void> | undefined;
  let writes: Promise<void> = Promise.resolve();
  let lastPayload = "";
  let serial = 0;
  let errorShown = false;
  let acknowledgedRevision: number | undefined;
  let sessionGeneration = 0;
  let sessionController = new AbortController();

  const acknowledgements = new Map<number, { resolve: () => void; reject: () => void }>();
  const fileReferences = new Map<string, number>();

  const retainFiles = (value: ClipboardContent | null | undefined): (() => void) => {
    const id = value?.files;
    if (typeof id !== "string") return () => {};
    fileReferences.set(id, (fileReferences.get(id) ?? 0) + 1);
    return () => {
      const remaining = (fileReferences.get(id) ?? 0) - 1;
      if (remaining > 0) {
        fileReferences.set(id, remaining);
        return;
      }
      fileReferences.delete(id);
      void native("clipboardSyncRelease", { files: id }).catch(() => {});
    };
  };

  const disconnected = () => new Error("剪贴板连接已变化，请确认隔离环境已连接后重新粘贴。");

  const invalidateSession = () => {
    generation++;
    sessionGeneration++;
    sessionController.abort();
    sessionController = new AbortController();
    guestReady = false;
    revision = undefined;
    acknowledgedRevision = undefined;
    lastPayload = "";
    polling = undefined;
    writes = Promise.resolve();
    for (const pending of acknowledgements.values()) pending.reject();
    acknowledgements.clear();
    setActive(false);
    void native("clipboardSyncCancel").catch(() => {});
  };

  const requireSession = (signal: AbortSignal) => {
    if (disposed || signal.aborted || !guestReady || socket?.readyState !== 1) {
      throw disconnected();
    }
  };

  const waitForSession = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener("abort", abort);
        reject(disconnected());
      };
      Promise.resolve(work)
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });

  const warn = () => {
    if (!disposed && !errorShown) {
      errorShown = true;
      onStatus("剪贴板共享暂未完成，请检查文件是否仍存在及大小限制。");
    }
  };

  const send = (connection: ClipboardSocketLike, content: ClipboardContent): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const id = ++serial;
      const timeout = setTimeout(() => {
        acknowledgements.delete(id);
        reject(new Error("Clipboard acknowledgement timed out"));
      }, 8000);
      acknowledgements.set(id, {
        resolve: () => {
          clearTimeout(timeout);
          resolve();
        },
        reject: () => {
          clearTimeout(timeout);
          reject(new Error("Clipboard disconnected"));
        },
      });
      try {
        connection.send(JSON.stringify({ ...content, serial: id }));
      } catch {
        acknowledgements.get(id)?.reject();
        acknowledgements.delete(id);
      }
    });

  const payload = (value: ClipboardContent | null | undefined): ClipboardContent | null => {
    if (!value) return null;
    if (typeof value.text === "string") return { text: value.text };
    if (typeof value.png === "string") return { png: value.png };
    if (typeof value.files === "string") return { files: value.files };
    return null;
  };

  const readHost = async (initial = false): Promise<void> => {
    if (disposed || !guestReady || socket?.readyState !== 1) return;
    const currentSocket = socket;
    const currentGeneration = generation;
    const session = sessionGeneration;
    let releaseFiles = () => {};
    try {
      const current = await native("clipboardRevision");
      if (typeof current !== "number") throw new Error("Clipboard revision unavailable");
      if (!initial && current === revision && current === acknowledgedRevision) return;
      const value = await native<ClipboardReadResult>("clipboardSyncRead");
      releaseFiles = retainFiles(value);
      const content = payload(value);
      const finalRevision = await native("clipboardRevision");
      if (
        disposed ||
        !guestReady ||
        socket !== currentSocket ||
        currentGeneration !== generation ||
        value.revision !== finalRevision
      ) {
        return;
      }
      revision = value.revision;
      if (!content) throw new Error("Clipboard content unavailable");
      const encoded = JSON.stringify(content);
      if (initial || value.revision !== acknowledgedRevision || encoded !== lastPayload) {
        await send(currentSocket, content);
      }
      if (disposed || !guestReady || socket !== currentSocket || currentGeneration !== generation) {
        return;
      }
      acknowledgedRevision = value.revision;
      lastPayload = encoded;
      setActive(true);
      errorShown = false;
      failures = 0;
    } catch {
      if (disposed || socket !== currentSocket || session !== sessionGeneration) return;
      warn();
      setActive(false);
      revision = undefined;
      lastPayload = "";
      currentSocket.close();
      throw new Error("Clipboard synchronization failed");
    } finally {
      releaseFiles();
    }
  };

  const poll = (initial = false): Promise<void> => {
    if (!polling) {
      const current = readHost(initial).finally(() => {
        if (polling === current) polling = undefined;
      });
      polling = current;
    }
    return polling;
  };

  const receive = (value: ClipboardMessage) => {
    if (value.hello) {
      const hello = value.hello;
      const supported =
        hello.version === 1 &&
        hello.os === "linux" &&
        typeof hello.session === "string" &&
        hello.session.length > 0 &&
        ["text", "png", "files"].every((format) => hello.formats?.includes(format));
      const previouslyReady = guestReady;
      if (previouslyReady && (guestSession !== hello.session || !supported || !hello.available)) {
        invalidateSession();
      }
      guestSession = hello.session;
      guestReady = supported && hello.available === true;
      if (!guestReady) setActive(false);
      if (guestReady && (!previouslyReady || revision === undefined) && !isHidden()) {
        void poll(true).catch(warn);
      }
      return;
    }
    if (value.ack) {
      acknowledgements.get(value.ack)?.resolve();
      acknowledgements.delete(value.ack);
      return;
    }
    if (value.error) {
      warn();
      socket?.close();
      return;
    }
    const content = payload(value);
    const sequence = ++generation;
    const currentSocket = socket;
    const session = sessionGeneration;
    if (!content) return;
    const releaseFiles = retainFiles(content);
    writes = writes
      .then(async () => {
        if (disposed || !guestReady || socket !== currentSocket || sequence !== generation) return;
        const current = await native("clipboardRevision");
        if (disposed || !guestReady || socket !== currentSocket || sequence !== generation) return;
        if (revision === undefined || current !== revision) {
          // A newer local copy wins over an update that was already in transit.
          void poll().catch(warn);
          return;
        }
        if (JSON.stringify(content) === lastPayload) return;
        const result = await native<ClipboardWriteResult>("clipboardSyncWrite", {
          ...content,
          revision,
        });
        if (disposed || socket !== currentSocket || session !== sessionGeneration) return;
        if (result.superseded) {
          void poll().catch(warn);
          return;
        }
        revision = result.revision;
        acknowledgedRevision = result.revision;
        lastPayload = JSON.stringify(content);
        onStatus(content.files ? "文件已复制到本机，可在本机粘贴" : "已复制到本机");
      })
      .catch(() => {
        if (session === sessionGeneration) warn();
      })
      .finally(releaseFiles);
  };

  const clearPollTimer = () => {
    if (pollTimer !== undefined) {
      globalThis.clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const schedulePoll = () => {
    clearPollTimer();
    if (disposed || !socket || socket.readyState !== 1 || isHidden()) return;
    const delay = isFocused() ? interval : Math.max(interval, idleInterval);
    pollTimer = globalThis.setTimeout(() => {
      pollTimer = undefined;
      if (disposed || !socket || socket.readyState !== 1 || isHidden()) return;
      void poll()
        .catch(warn)
        .finally(() => {
          schedulePoll();
        });
    }, delay);
  };

  let wasHidden = isHidden();

  const handleVisibilityChange = () => {
    if (disposed) return;
    if (isHidden()) {
      wasHidden = true;
      clearPollTimer();
      if (retry !== undefined) {
        cancel(retry);
        retry = undefined;
        pendingReconnectOnVisible = true;
      }
      return;
    }
    const returnedFromHidden = wasHidden;
    wasHidden = false;
    if (pendingReconnectOnVisible && socket?.readyState !== 1 && retry === undefined) {
      pendingReconnectOnVisible = false;
      open();
      return;
    }
    if (socket?.readyState === 1) {
      if (guestReady && returnedFromHidden) {
        clearPollTimer();
        void poll(revision === undefined)
          .catch(warn)
          .finally(() => {
            schedulePoll();
          });
      } else if (pollTimer === undefined) {
        schedulePoll();
      }
    }
  };

  const handleWindowFocus = () => {
    if (disposed || isHidden()) return;
    if (socket?.readyState === 1) {
      if (guestReady) {
        clearPollTimer();
        void poll(revision === undefined)
          .catch(warn)
          .finally(() => {
            schedulePoll();
          });
      } else {
        schedulePoll();
      }
    }
  };

  const handleWindowBlur = () => {
    if (disposed || isHidden()) return;
    if (socket?.readyState === 1) {
      schedulePoll();
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("cage-window-visibility", handleVisibilityChange);
    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("blur", handleWindowBlur);
  }

  const open = () => {
    if (disposed) return;
    revision = undefined;
    lastPayload = "";
    guestReady = false;
    socket = connect();
    const connection = socket;
    socket.onopen = () => {
      if (disposed || socket !== connection) return;
      schedulePoll();
    };
    socket.onmessage = (event) => {
      if (disposed || socket !== connection) return;
      try {
        receive(JSON.parse(event.data) as ClipboardMessage);
      } catch {
        // Invalid transport data is not a clipboard change.
      }
    };
    socket.onclose = () => {
      if (disposed || socket !== connection) return;
      socket = undefined;
      invalidateSession();
      clearPollTimer();
      if (isHidden()) {
        pendingReconnectOnVisible = true;
        return;
      }
      retry = schedule(() => {
        retry = undefined;
        open();
      }, clipboardReconnectDelay(failures++));
    };
    socket.onerror = () => {
      // onclose owns reconnects.
    };
  };

  open();

  return {
    poll,
    async sync() {
      const signal = sessionController.signal;
      requireSession(signal);
      for (;;) {
        await waitForSession(poll(), signal);
        const pendingWrites = writes;
        await waitForSession(pendingWrites, signal);
        const sequence = generation;
        const current = await waitForSession(native("clipboardRevision"), signal);
        requireSession(signal);
        if (typeof current !== "number") throw new Error("无法确认当前剪贴板版本，请重新粘贴。");
        if (
          current === acknowledgedRevision &&
          sequence === generation &&
          pendingWrites === writes
        ) {
          return;
        }
      }
    },
    dispose() {
      disposed = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("cage-window-visibility", handleVisibilityChange);
        window.removeEventListener("focus", handleWindowFocus);
        window.removeEventListener("blur", handleWindowBlur);
      }
      invalidateSession();
      clearPollTimer();
      if (retry !== undefined) cancel(retry);
      socket?.close();
    },
  };
}
