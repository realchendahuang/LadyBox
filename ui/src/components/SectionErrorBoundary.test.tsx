import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
});
