import { runtimeSocketURL } from "./client-context";

export interface MacWindowConnection {
  request: <T = Record<string, unknown>>(
    action: string,
    fields?: Record<string, unknown>,
  ) => Promise<T>;
  close: () => void;
}

interface PendingWindowRequest {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

export function createMacWindowConnection(base = "/macos/claude"): MacWindowConnection {
  const socket = new WebSocket(runtimeSocketURL(`${base}/connection`));
  const pending = new Map<number, PendingWindowRequest>();
  let nextID = 0;
  let closed = false;
  let readyResolve!: () => void;
  let readyReject!: (reason?: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // A connection can close before its first request starts waiting.
  ready.catch(() => {});

  const fail = () => {
    closed = true;
    const error = new Error("虚拟 Mac 的窗口连接已关闭，请重新连接。");
    readyReject(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };

  socket.addEventListener("open", readyResolve);
  socket.addEventListener("error", fail);
  socket.addEventListener("close", fail);
  socket.addEventListener("message", (event: MessageEvent<unknown>) => {
    try {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown };
      if (typeof message.id !== "number") return;
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      request.resolve(message.result);
    } catch {
      fail();
      socket.close();
    }
  });

  return {
    async request<T = Record<string, unknown>>(
      action: string,
      fields: Record<string, unknown> = {},
    ): Promise<T> {
      await ready;
      if (closed) throw new Error("虚拟 Mac 的窗口连接已关闭，请重新连接。");
      const id = ++nextID;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        socket.send(JSON.stringify({ id, request: { action, ...fields } }));
      });
    },
    close() {
      fail();
      socket.close();
    },
  };
}
