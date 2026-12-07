import { AlertTriangle, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportDiagnostic } from "../api/diagnostics";
import { BTN_BASE, BTN_PRIMARY } from "../panel-ui";

export interface SectionErrorBoundaryProps {
  /** Short identifier reported to diagnostics (e.g. "settings", "ide-workspace"). */
  section: string;
  /** Heading displayed when this section fails to render. */
  title?: string;
  /** Automatically resets error state when any value in this list changes. */
  resetKeys?: readonly unknown[];
  /** Optional className applied to the fallback container so layout dimensions stay intact. */
  className?: string;
  /** Optional action to navigate back to the workbench / close the broken overlay. */
  onBackToWorkbench?: () => void;
  backLabel?: string;
  children: ReactNode;
}

interface SectionErrorBoundaryState {
  failed: boolean;
  errorMessage: string;
}

function resetKeysChanged(prevKeys?: readonly unknown[], nextKeys?: readonly unknown[]): boolean {
  if (prevKeys === nextKeys) return false;
  if (!prevKeys || !nextKeys || prevKeys.length !== nextKeys.length) return true;
  for (let i = 0; i < prevKeys.length; i++) {
    if (!Object.is(prevKeys[i], nextKeys[i])) return true;
  }
  return false;
}

/**
 * Recoverable local React error boundary isolating failures inside major workbench regions
 * (Settings, Classic Workspace, Claude IDE Workspace, Sidebar) without tearing down the whole window.
 */
export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  override state: SectionErrorBoundaryState = { failed: false, errorMessage: "" };

  static getDerivedStateFromError(error: Error): SectionErrorBoundaryState {
    return {
      failed: true,
      errorMessage: error?.message ? String(error.message) : "",
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    reportDiagnostic(
      `react:${this.props.section}`,
      new Error(`${error.message}\n${error.stack || ""}\n${info.componentStack || ""}`),
    );
  }

  override componentDidUpdate(prevProps: SectionErrorBoundaryProps): void {
    if (this.state.failed && resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState({ failed: false, errorMessage: "" });
    }
  }

  private readonly handleRetry = () => {
    this.setState({ failed: false, errorMessage: "" });
  };

  private readonly handleBack = () => {
    this.setState({ failed: false, errorMessage: "" });
    this.props.onBackToWorkbench?.();
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const {
      title = "该区域显示遇到异常",
      className = "flex flex-1 min-w-0 min-h-0",
      onBackToWorkbench,
      backLabel = "返回工作台",
    } = this.props;

    return (
      <div
        role="alert"
        data-section-error-boundary={this.props.section}
        className={`${className} bg-[var(--tone-bg)] items-center justify-center text-[var(--tone-ink)] p-6 overflow-auto`}
      >
        <div className="tone-card dh-card border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] tn-prose-cjk max-w-[440px] w-full p-6 flex flex-col gap-3">
          <div className="flex items-center gap-2.5 text-[var(--tone-danger)]">
            <AlertTriangle size={18} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
            <h2 className="font-sans m-0 text-[length:var(--tone-text-lg)] leading-[1.3] font-semibold tracking-[-0.015em] text-[var(--tone-ink)]">
              {title}
            </h2>
          </div>
          {this.state.errorMessage && (
            <p className="m-0 rounded-[var(--tone-radius-md)] bg-[var(--tone-glass-nested-recessed-bg)] border border-[var(--tone-glass-border)] px-2.5 py-2 text-[length:var(--tone-text-xs)] font-mono text-[var(--tone-ink-muted)] break-words">
              {this.state.errorMessage}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button type="button" className={BTN_PRIMARY} onClick={this.handleRetry}>
              <RotateCcw size={13} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
              重试此区域
            </button>
            {onBackToWorkbench && (
              <button type="button" className={BTN_BASE} onClick={this.handleBack}>
                {backLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
