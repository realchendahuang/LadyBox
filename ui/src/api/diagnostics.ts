// Error reports deliberately omit request bodies, arguments, page URLs and DOM.
interface DiagnosticEventPayload {
  source: string;
  level: "error";
  message: string;
}

type DiagnosticTimer = ReturnType<typeof setTimeout> & { unref?: () => void };

let windowStarted = 0;
let sent = 0;
const pending: DiagnosticEventPayload[] = [];
let sending = false;
let retryTimer: DiagnosticTimer | undefined;

async function flush(): Promise<void> {
  if (sending) return;
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  sending = true;
  try {
    while (pending.length) {
      const response = await globalThis.fetch("/api/diagnostics/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pending[0]),
      });
      if (!response.ok) break;
      pending.shift();
    }
  } catch {
    // Retry after the local controller or session recovers.
  } finally {
    sending = false;
    if (pending.length) {
      retryTimer = globalThis.setTimeout(flush, 5000) as DiagnosticTimer;
      retryTimer.unref?.();
    }
  }
}

export function reportDiagnostic(source: string, error: unknown): void {
  const now = Date.now();
  if (now - windowStarted > 60_000) {
    windowStarted = now;
    sent = 0;
  }
  if (sent >= 20 || pending.length >= 20) return;
  sent++;
  let message: string;
  if (error instanceof Error) {
    message = `${error.name}: ${error.message}\n${error.stack || ""}`;
  } else if (typeof error === "string") {
    message = error;
  } else {
    message = "异步操作发生异常，未收集原始对象";
  }
  // The backend redacts before persisting. Never report the report's own failure.
  pending.push({ source, level: "error", message: message.slice(0, 4096) });
  void flush();
}

export function resetDiagnosticsStateForTest(): void {
  windowStarted = 0;
  sent = 0;
  pending.length = 0;
  sending = false;
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
}

export function installDiagnostics(target: Window = globalThis.window): () => void {
  const onError = (event: ErrorEvent) => {
    if (event.error) reportDiagnostic("frontend", event.error);
    else reportDiagnostic("frontend", event.message || "界面资源加载失败");
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    reportDiagnostic("frontend", event.reason);
  };
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}
