import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNativeOverlayStore } from "../stores/native-overlay";
import { SectionErrorBoundary } from "./SectionErrorBoundary";

const mockReportDiagnostic = vi.fn();

vi.mock("../api/diagnostics", () => ({
  reportDiagnostic: (...args: unknown[]) => mockReportDiagnostic(...args),
}));

function FlakySection({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) throw new Error("render boom");
  return <div data-testid="healthy-section">ok</div>;
}

describe("SectionErrorBoundary", () => {
  afterEach(() => {
    mockReportDiagnostic.mockReset();
    useNativeOverlayStore.getState().reset();
    delete window.ladyboxBrowser;
    vi.restoreAllMocks();
  });

  it("isolates crashes, reports diagnostics, retries in place, invokes back callback, and resets on resetKeys change", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onBack = vi.fn();

    try {
      const { rerender } = render(
        <SectionErrorBoundary
          section="settings"
          title="设置页面异常"
          resetKeys={["tab-a"]}
          onBackToWorkbench={onBack}
        >
          <FlakySection shouldThrow />
        </SectionErrorBoundary>,
      );

      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.getByText("设置页面异常")).toBeInTheDocument();
      expect(screen.getByText("render boom")).toBeInTheDocument();
      expect(mockReportDiagnostic).toHaveBeenCalledWith("react:settings", expect.any(Error));

      // Changing resetKeys automatically resets the boundary
      rerender(
        <SectionErrorBoundary
          section="settings"
          title="设置页面异常"
          resetKeys={["tab-b"]}
          onBackToWorkbench={onBack}
        >
          <FlakySection shouldThrow={false} />
        </SectionErrorBoundary>,
      );
      expect(screen.getByTestId("healthy-section")).toBeInTheDocument();

      // Trigger another failure and recover via Retry button after fixing child
      rerender(
        <SectionErrorBoundary
          section="settings"
          title="设置页面异常"
          resetKeys={["tab-b"]}
          onBackToWorkbench={onBack}
        >
          <FlakySection shouldThrow />
        </SectionErrorBoundary>,
      );
      expect(screen.getByRole("button", { name: "重试此区域" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "返回工作台" }));
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("hides and masks the native browser layer on error catch and releases the mask upon recovery", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const setVisible = vi.fn();
    const blur = vi.fn();
    window.ladyboxBrowser = {
      available: true,
      setBounds: vi.fn(),
      setVisible,
      setMasked: vi.fn(async () => ({ ok: true })),
      captureSnapshot: vi.fn(async () => null),
      focus: vi.fn(),
      blur,
      setZoom: vi.fn(),
      getZoom: vi.fn(async () => 1),
      openDevTools: vi.fn(),
      findInPage: vi.fn(),
      stopFindInPage: vi.fn(),
      onStateChange: vi.fn(() => () => {}),
    };

    try {
      const { rerender, unmount } = render(
        <SectionErrorBoundary section="ide-workspace" resetKeys={["proj-1"]}>
          <FlakySection shouldThrow />
        </SectionErrorBoundary>,
      );

      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(blur).toHaveBeenCalled();
      expect(setVisible).toHaveBeenCalledWith(false);
      expect(useNativeOverlayStore.getState().maskCount).toBe(1);

      // Resetting via resetKeys recovers cleanly and releases the native overlay mask
      rerender(
        <SectionErrorBoundary section="ide-workspace" resetKeys={["proj-2"]}>
          <FlakySection shouldThrow={false} />
        </SectionErrorBoundary>,
      );
      expect(screen.getByTestId("healthy-section")).toBeInTheDocument();
      expect(useNativeOverlayStore.getState().maskCount).toBe(0);

      // Crash again and verify unmount also cleans up the overlay mask
      rerender(
        <SectionErrorBoundary section="ide-workspace" resetKeys={["proj-2"]}>
          <FlakySection shouldThrow />
        </SectionErrorBoundary>,
      );
      expect(useNativeOverlayStore.getState().maskCount).toBe(1);
      unmount();
      expect(useNativeOverlayStore.getState().maskCount).toBe(0);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
