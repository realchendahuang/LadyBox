import { AlertTriangle, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportDiagnostic } from "../api/diagnostics";
import { getNativeBrowserBridge } from "../native-browser";
import { useNativeOverlayStore } from "../stores/native-overlay";
import { TONE_ICON_STROKE, ToneButton } from "./tone";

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
  prevResetKeys?: readonly unknown[];
}

let boundaryMaskSeq = 0;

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
  private readonly maskToken: string;

  constructor(props: SectionErrorBoundaryProps) {
    super(props);
    boundaryMaskSeq += 1;
    this.maskToken = `section-error-boundary:${props.section}:${boundaryMaskSeq}`;
    this.state = {
      failed: false,
      errorMessage: "",
      prevResetKeys: props.resetKeys,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<SectionErrorBoundaryState> {
    return {
      failed: true,
      errorMessage: error?.message ? String(error.message) : "",
    };
  }

  static getDerivedStateFromProps(
    nextProps: SectionErrorBoundaryProps,
    prevState: SectionErrorBoundaryState,
  ): Partial<SectionErrorBoundaryState> | null {
    if (resetKeysChanged(prevState.prevResetKeys, nextProps.resetKeys)) {
      return {
        failed: false,
        errorMessage: "",
        prevResetKeys: nextProps.resetKeys,
      };
    }
    return null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    reportDiagnostic(
      `react:${this.props.section}`,
      new Error(`${error.message}\n${error.stack || ""}\n${info.componentStack || ""}`),
    );
    // Immediately hide/mask any native Electron WebContentsView so it cannot float over the
    // fallback error card (even if NativeBrowserView itself crashed inside this boundary).
    useNativeOverlayStore.getState().acquireMask(this.maskToken);
    try {
      const bridge = getNativeBrowserBridge();
      void bridge?.blur();
      void bridge?.setVisible(false);
    } catch {
      // Ignore bridge errors while recovering from a render crash.
    }
  }

  override componentDidUpdate(
    _prevProps: SectionErrorBoundaryProps,
    prevState: SectionErrorBoundaryState,
  ): void {
    if (prevState.failed && !this.state.failed) {
      useNativeOverlayStore.getState().releaseMask(this.maskToken);
    }
  }

  override componentWillUnmount(): void {
    useNativeOverlayStore.getState().releaseMask(this.maskToken);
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
        className={`${className} items-center justify-center overflow-auto bg-[var(--tone-bg)] p-6 text-[var(--tone-ink)]`}
      >
        <div className="tone-card tn-prose-cjk flex w-full max-w-[440px] flex-col gap-3 border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-6">
          <div className="flex items-center gap-2.5 text-[var(--tone-danger)]">
            <AlertTriangle
              size={18}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
            />
            <h2 className="m-0 font-sans text-[length:var(--tone-text-lg)] leading-[1.3] font-semibold tracking-[-0.015em] text-[var(--tone-ink)]">
              {title}
            </h2>
          </div>
          {this.state.errorMessage && (
            <p className="m-0 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-2 font-mono text-[length:var(--tone-text-xs)] break-words text-[var(--tone-ink-muted)]">
              {this.state.errorMessage}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <ToneButton variant="primary" size="sm" onClick={this.handleRetry}>
              <RotateCcw
                size={13}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
              <span>重试此区域</span>
            </ToneButton>
            {onBackToWorkbench && (
              <ToneButton variant="outline" size="sm" onClick={this.handleBack}>
                {backLabel}
              </ToneButton>
            )}
          </div>
        </div>
      </div>
    );
  }
}
