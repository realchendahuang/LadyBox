import type { MobileSession } from "./types";

export interface PendingMessage {
  request_id: string;
  text: string;
}

export interface ErrorWithStatus {
  status?: number;
  message?: string;
}

export interface RecoverPendingMessageOptions {
  signal: AbortSignal;
  pending: () => PendingMessage | null | undefined;
  read: () => Promise<MobileSession | null | undefined>;
  send: (message: PendingMessage) => Promise<void>;
  progress: (attempt: number) => void;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export const sessionRetryLimit = 5;

export const sessionRetryDelay = (attempt: number): number =>
  Math.min(8000, 1000 * 2 ** (attempt - 1));

function getErrorStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as ErrorWithStatus).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

export const retryableSessionError = (error: unknown): boolean => {
  const status = getErrorStatus(error);
  return !status || status >= 500 || status === 408 || status === 425 || status === 429;
};

export function sessionFailureMessage(error: unknown): string {
  const status = getErrorStatus(error);
  if (status) {
    return error instanceof Error
      ? error.message
      : String((error as ErrorWithStatus).message || "");
  }
  return "手机与电脑的连接暂时中断。";
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

// Read first: a lost HTTP receipt does not mean the message was rejected.
// Resends keep the original payload, using the host's durable admission ledger.
export async function recoverPendingMessage({
  signal,
  pending,
  read,
  send,
  progress,
  wait = pause,
}: RecoverPendingMessageOptions): Promise<boolean> {
  for (let attempt = 1; attempt <= sessionRetryLimit; attempt++) {
    progress(attempt);
    await wait(sessionRetryDelay(attempt), signal);
    if (signal.aborted) return false;
    try {
      const snapshot = await read();
      if (signal.aborted) return false;
      const message = pending();
      if (!message) return true;
      const latestTurnStatus = snapshot?.turns?.at(-1)?.status;
      const busy =
        latestTurnStatus === "running" ||
        latestTurnStatus === "queued" ||
        latestTurnStatus === "stopping";
      if (snapshot && snapshot.can_send !== false && !busy) {
        await send(message);
        if (signal.aborted) return false;
        if (!pending()) return true;
      }
    } catch (error) {
      if (signal.aborted) return false;
      const status = getErrorStatus(error);
      if (!retryableSessionError(error) && status !== 409) throw error;
    }
  }
  return false;
}
