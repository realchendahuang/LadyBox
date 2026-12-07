import { QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { native } from "./api";
import { queryClient } from "./api/query-client";
import { DiagnosticBoundary } from "./components/DiagnosticBoundary";
import { installDiagnostics } from "./diagnostics";
import { installFocusModality } from "./focus-modality";
import { IconHints } from "./icon-hints";
import { ClientRoot } from "./remote-hosts";
import "./styles/app.css";

const Workbench = lazy(() => import("./App"));

export function installDesktopNativeBridge(): void {
  installDiagnostics();
  installFocusModality();
  // Keep the native menu usable while the workbench is loading or disconnected.
  window.cageNativeAction = (command: string) => {
    if (window.cageWorkbenchAction) return window.cageWorkbenchAction(command);
    if (command === "quit") return native("quitNow");
    return undefined;
  };
}

export function mountDesktopApp(container: HTMLElement | null): void {
  if (!container) return;
  installDesktopNativeBridge();
  createRoot(container).render(
    <QueryClientProvider client={queryClient}>
      <DiagnosticBoundary>
        <IconHints />
        <ClientRoot>
          <Suspense
            fallback={
              <div
                className="client-loading bg-[var(--tone-bg)] min-h-dvh h-dvh grid place-items-center text-[var(--tone-ink-muted,var(--dh-ink-muted))] text-[length:var(--tone-text-base,var(--dh-text-base))]"
                role="status"
              >
                正在打开工作台…
              </div>
            }
          >
            <Workbench />
          </Suspense>
        </ClientRoot>
      </DiagnosticBoundary>
    </QueryClientProvider>,
  );
}

if (typeof document !== "undefined") {
  const root = document.getElementById("root");
  if (root) {
    mountDesktopApp(root);
  }
  window.addEventListener("hashchange", () => {
    if (location.hash) location.reload();
  });
}
