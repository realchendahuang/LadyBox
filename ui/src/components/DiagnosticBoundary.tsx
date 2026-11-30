import { Component, type ErrorInfo, lazy, type ReactNode, Suspense } from "react";
import { reportDiagnostic } from "../api/diagnostics";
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
    reportDiagnostic(
      "react",
      new Error(`${error.message}\n${error.stack || ""}\n${info.componentStack || ""}`),
    );
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="diagnostic-fallback-viewport fixed inset-0 z-50 h-dvh w-full overflow-y-auto bg-paper text-ink px-4 py-10">
        <main className="diagnostic-fallback tn-prose-cjk p-7 max-w-[560px] mx-auto grid gap-3.5 bg-paper text-ink border border-ds-card-border rounded-xl shadow-modal">
          <h2 className="font-serif m-0 text-[20px] font-medium tracking-[-0.01em] text-strong">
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
