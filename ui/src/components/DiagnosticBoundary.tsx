import { Component, type ErrorInfo, lazy, type ReactNode, Suspense } from "react";
import { reportDiagnostic } from "../api/diagnostics";
import { getNativeBrowserBridge } from "../native-browser";
import { BTN_PRIMARY } from "../panel-ui";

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
      <div className="diagnostic-fallback-viewport fixed inset-0 z-50 min-h-dvh h-dvh w-full overflow-y-auto bg-[var(--dh-bg)] text-[var(--dh-ink)] text-[length:var(--dh-text-base)] px-4 py-10">
        <main className="diagnostic-fallback dh-card tn-prose-cjk p-7 max-w-[560px] mx-auto grid gap-3.5 shadow-[var(--dh-specular-top),var(--dh-shadow-lg)]">
          <h2 className="dh-display-heading font-sans m-0 text-[length:var(--dh-text-xl)] leading-[1.3] font-semibold tracking-[-0.02em] text-[var(--dh-ink)]">
            工作台显示遇到异常
          </h2>
          <Suspense fallback={null}>
            <LazyDiagnosticSettings />
          </Suspense>
          <button
            type="button"
            className={`${BTN_PRIMARY} justify-self-start`}
            onClick={() => location.reload()}
          >
            重新加载界面
          </button>
        </main>
      </div>
    );
  }
}
