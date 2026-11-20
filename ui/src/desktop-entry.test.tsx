import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installDesktopNativeBridge, mountDesktopApp } from "./desktop-entry";

const mockNative = vi.fn(async () => undefined);
const mockInstallDiagnostics = vi.fn();

vi.mock("./api", () => ({
  api: vi.fn(async () => ({})),
  native: (...args: Parameters<typeof mockNative>) => mockNative(...args),
  nativeAvailable: () => false,
}));

vi.mock("./diagnostics", () => ({
  installDiagnostics: () => mockInstallDiagnostics(),
}));

vi.mock("./diagnostic-settings", () => ({
  DiagnosticBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("./motion", () => ({
  MotionRoot: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("./icon-hints", () => ({
  IconHints: () => null,
}));

vi.mock("./remote-hosts", () => ({
  ClientRoot: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("./App", () => ({
  default: () => <div data-testid="lazy-workbench-app">workbench-mounted</div>,
}));

describe("desktop-entry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete window.cageNativeAction;
    delete window.cageWorkbenchAction;
  });

  afterEach(() => {
    document.body.innerHTML = "";
    delete window.cageNativeAction;
    delete window.cageWorkbenchAction;
  });

  it("bridges native actions cleanly before and after workbench readiness", async () => {
    installDesktopNativeBridge();
    expect(mockInstallDiagnostics).toHaveBeenCalledTimes(1);
    expect(typeof window.cageNativeAction).toBe("function");

    await window.cageNativeAction?.("quit");
    expect(mockNative).toHaveBeenCalledWith("quitNow");

    expect(window.cageNativeAction?.("settings")).toBeUndefined();

    const workbenchAction = vi.fn();
    window.cageWorkbenchAction = workbenchAction;
    window.cageNativeAction?.("settings");
    expect(workbenchAction).toHaveBeenCalledWith("settings");
  });

  it("mounts QueryClientProvider and lazy App into root element", async () => {
    mountDesktopApp(null);
    expect(mockInstallDiagnostics).not.toHaveBeenCalled();

    const container = document.createElement("div");
    document.body.append(container);

    await act(async () => {
      mountDesktopApp(container);
    });

    await waitFor(() => {
      expect(screen.getByTestId("lazy-workbench-app")).toBeInTheDocument();
    });
  });
});
