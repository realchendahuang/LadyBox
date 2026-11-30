// Error reports deliberately omit request bodies, arguments, page URLs and DOM.
interface DiagnosticEventPayload {
  source: string;
  level: "error";
  message: string;
}

type DiagnosticTimer = ReturnType<typeof setTimeout> & { unref?: () => void };

const BASE_RETRY_DELAY_MS = 5000;
const MAX_RETRY_DELAY_MS = 60_000;
const MAX_DIAGNOSTIC_RETRIES = 6;

let windowStarted = 0;
let sent = 0;
const pending: DiagnosticEventPayload[] = [];
let sending = false;
let retryTimer: DiagnosticTimer | undefined;
let consecutiveFailures = 0;
let visibilityCleanup: (() => void) | undefined;

function isDiagnosticsWindowVisible(): boolean {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return false;
  }
  if (
    typeof window !== "undefined" &&
    (window as { cageWindowVisible?: boolean }).cageWindowVisible === false
  ) {
    return false;
  }
  return true;
}

function clearVisibilityResume(): void {
  visibilityCleanup?.();
  visibilityCleanup = undefined;
}

function ensureVisibilityResume(): void {
  if (visibilityCleanup || typeof window === "undefined" || typeof document === "undefined") {
    return;
  }
  const onVisible = () => {
    if (!isDiagnosticsWindowVisible()) return;
    clearVisibilityResume();
    if (pending.length) {
      consecutiveFailures = 0;
      void flush();
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("cage-window-visibility", onVisible);
  visibilityCleanup = () => {
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("cage-window-visibility", onVisible);
  };
}

function isPermanentClientError(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

async function flush(): Promise<void> {
  if (sending) return;
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  if (!pending.length) {
    clearVisibilityResume();
    return;
  }
  if (!isDiagnosticsWindowVisible()) {
    ensureVisibilityResume();
    return;
  }
  clearVisibilityResume();
  sending = true;
  let failedTransiently = false;
  try {
    while (pending.length) {
      if (!isDiagnosticsWindowVisible()) break;
      const response = await globalThis.fetch("/api/diagnostics/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pending[0]),
      });
      if (response.ok) {
        pending.shift();
        consecutiveFailures = 0;
        continue;
      }
      if (isPermanentClientError(response.status)) {
        // Drop permanent 4xx poison-pill payloads so subsequent events aren't blocked forever.
        pending.shift();
        consecutiveFailures = 0;
        continue;
      }
      failedTransiently = true;
      break;
    }
  } catch {
    // Retry after the local controller or session recovers.
    failedTransiently = true;
  } finally {
    sending = false;
    if (failedTransiently) {
      consecutiveFailures++;
    }
    if (pending.length) {
      if (!isDiagnosticsWindowVisible()) {
        ensureVisibilityResume();
      } else if (consecutiveFailures < MAX_DIAGNOSTIC_RETRIES) {
        const delay = Math.min(
          MAX_RETRY_DELAY_MS,
          BASE_RETRY_DELAY_MS * 2 ** Math.max(0, consecutiveFailures - 1),
        );
        retryTimer = globalThis.setTimeout(flush, delay) as DiagnosticTimer;
        retryTimer.unref?.();
      } else {
        // Stop background polling after exhausting retries; resume on next error or visibility wake.
        ensureVisibilityResume();
      }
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
  consecutiveFailures = 0;
  void flush();
}

export function resetDiagnosticsStateForTest(): void {
  windowStarted = 0;
  sent = 0;
  pending.length = 0;
  sending = false;
  consecutiveFailures = 0;
  clearVisibilityResume();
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
