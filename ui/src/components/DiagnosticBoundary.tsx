import { Component, type ErrorInfo, lazy, type ReactNode, Suspense } from "react";
import { reportDiagnostic } from "../api/diagnostics";
import { getNativeBrowserBridge } from "../native-browser";
import { ToneButton } from "./tone";

const LazyDiagnosticSettings = lazy(() =>
  import("../diagnostic-settings").then((mod) => ({ default: mod.DiagnosticSettings })),
);

export interface DiagnosticBoundaryProps {
  children: ReactNode;
}

interface DiagnosticBoundaryState {
  failed: boolean;
}

/**
 * Lightweight top-level React error boundary that captures crash stacks and lazily
 * loads diagnostics export UI only when a crash actually happens, keeping heavy
 * settings/store modules out of the initial desktop entry bundle.
 */
export class DiagnosticBoundary extends Component<
  DiagnosticBoundaryProps,
  DiagnosticBoundaryState
> {
  override state: DiagnosticBoundaryState = { failed: false };

  static getDerivedStateFromError(): DiagnosticBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    try {
      void getNativeBrowserBridge()?.setVisible(false);
    } catch {
      // Ignore native bridge failures inside error boundary.
    }
    reportDiagnostic(
      "react",
      new Error(`${error.message}\n${error.stack || ""}\n${info.componentStack || ""}`),
    );
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="diagnostic-fallback-viewport fixed inset-0 z-50 h-dvh min-h-dvh w-full overflow-y-auto bg-[var(--tone-bg)] px-4 py-10 text-[length:var(--tone-text-base)] text-[var(--tone-ink)]">
        <main className="diagnostic-fallback tone-card tn-prose-cjk mx-auto grid max-w-[560px] gap-3.5 p-7 shadow-[var(--tone-shadow-lg)]">
          <h2 className="tone-display-heading m-0 font-sans text-[length:var(--tone-text-xl)] leading-[1.3] font-semibold tracking-[-0.02em] text-[var(--tone-ink)]">
            工作台显示遇到异常
          </h2>
          <Suspense fallback={null}>
            <LazyDiagnosticSettings />
          </Suspense>
          <ToneButton
            variant="primary"
            size="sm"
            className="justify-self-start"
            onClick={() => location.reload()}
          >
            重新加载界面
          </ToneButton>
        </main>
      </div>
    );
  }
}
