import { beforeEach, describe, expect, it, vi } from "vitest";
import { setClientContext } from "./client-context";
import { useWorkbenchStore } from "./workbench";

describe("workbench store", () => {
  beforeEach(() => {
    localStorage.clear();
    setClientContext({ mode: "local", connection_id: "local" });
    useWorkbenchStore.getState().reset();
  });

  it("manages navigation between home, settings, and management pages", () => {
    const store = useWorkbenchStore.getState();
    expect(store.home).toBe(true);

    store.setHome(false);
    expect(useWorkbenchStore.getState().home).toBe(false);

    store.openSettings("network");
    expect(useWorkbenchStore.getState().settingsOpen).toBe(true);
    expect(useWorkbenchStore.getState().settingsSection).toBe("network");

    store.closeSettings();
    expect(useWorkbenchStore.getState().settingsOpen).toBe(false);

    store.openManagementPage("claude-accounts");
    expect(useWorkbenchStore.getState().managementPage).toBe("claude-accounts");

    store.goHome();
    expect(useWorkbenchStore.getState().managementPage).toBe("");
    expect(useWorkbenchStore.getState().home).toBe(true);
  });

  it("persists sidebarCollapsed and browserTabLayout using local storage keys", () => {
    setClientContext({ mode: "local", connection_id: "r1", instance_id: "inst-x" });
    useWorkbenchStore.getState().setSidebarCollapsed(true);
    useWorkbenchStore.getState().setBrowserTabLayout("vertical");

    expect(localStorage.getItem("cage-sidebar-collapsed")).toBe("true");
    expect(localStorage.getItem("cage-browser-tab-layout")).toBe('"vertical"');

    useWorkbenchStore.getState().reset();
    expect(useWorkbenchStore.getState().sidebarCollapsed).toBe(true);
    expect(useWorkbenchStore.getState().browserTabLayout).toBe("vertical");
  });

  it("auto-collapses sidebar when opening management page on narrow viewport", () => {
    window.matchMedia = vi.fn(() => ({ matches: true }) as MediaQueryList);
    useWorkbenchStore.getState().openManagementPage("claude-accounts");
    expect(useWorkbenchStore.getState().managementPage).toBe("claude-accounts");
    expect(useWorkbenchStore.getState().sidebarCollapsed).toBe(true);
  });
});
