import { beforeEach, describe, expect, it, vi } from "vitest";
import { setClientContext } from "./client-context";
import { useWorkbenchStore } from "./workbench";

describe("workbench store", () => {
  beforeEach(() => {
    localStorage.clear();
    setClientContext({ mode: "local", connection_id: "local" });
    useWorkbenchStore.getState().reset();
  });

  it("manages navigation between home, desktop, settings, and management pages", () => {
    const store = useWorkbenchStore.getState();
    expect(store.home).toBe(true);

    store.openDesktop();
    expect(useWorkbenchStore.getState().desktopOpen).toBe(true);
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
    expect(useWorkbenchStore.getState().desktopOpen).toBe(false);
    expect(useWorkbenchStore.getState().home).toBe(true);
  });

  it("persists sidebarCollapsed and browserTabLayout using instance-scoped storage keys", () => {
    setClientContext({ mode: "remote", connection_id: "r1", instance_id: "inst-x" });
    useWorkbenchStore.getState().setSidebarCollapsed(true);
    useWorkbenchStore.getState().setBrowserTabLayout("vertical");

    expect(localStorage.getItem("cage-sidebar-collapsed:remote:inst-x")).toBe("true");
    expect(localStorage.getItem("cage-browser-tab-layout:remote:inst-x")).toBe('"vertical"');

    useWorkbenchStore.getState().reset();
    expect(useWorkbenchStore.getState().sidebarCollapsed).toBe(true);
    expect(useWorkbenchStore.getState().browserTabLayout).toBe("vertical");

    setClientContext({ mode: "remote", connection_id: "r2", instance_id: "inst-y" });
    useWorkbenchStore.getState().hydrateFromStorage();
    expect(useWorkbenchStore.getState().sidebarCollapsed).toBe(false);
    expect(useWorkbenchStore.getState().browserTabLayout).toBe("horizontal");
  });

  it("auto-collapses sidebar when opening management page on narrow viewport", () => {
    window.matchMedia = vi.fn(() => ({ matches: true }) as MediaQueryList);
    useWorkbenchStore.getState().openManagementPage("tailscale");
    expect(useWorkbenchStore.getState().managementPage).toBe("tailscale");
    expect(useWorkbenchStore.getState().sidebarCollapsed).toBe(true);
  });
});
