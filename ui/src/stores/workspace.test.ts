import { beforeEach, describe, expect, it } from "vitest";
import { setClientContext } from "./client-context";
import {
  focusTab,
  orderedTabs,
  projectGroups,
  projectName,
  rememberClientProjectName,
  splitTab,
  tabName,
  useWorkspaceStore,
  type WorkspaceTab,
} from "./workspace";

describe("workspace store & layout helpers", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setClientContext({ mode: "local", connection_id: "local" });
    useWorkspaceStore.getState().reset();
  });

  it("orders pinned tabs before ordered and newly added tabs", () => {
    const tabs: WorkspaceTab[] = [
      { id: "a", kind: "web", title: "A" },
      { id: "b", kind: "web", title: "B" },
      { id: "c", kind: "web", title: "C" },
    ];
    const ordered = orderedTabs(tabs, {
      order: ["c", "a"],
      b: { pinned: true },
    });
    expect(ordered.map((t) => t.id)).toEqual(["b", "c", "a"]);
  });

  it("focuses and splits tabs while preserving pane positions", () => {
    const tabs: WorkspaceTab[] = [
      { id: "web-1", kind: "web" },
      { id: "terminal:1", kind: "terminal" },
      { id: "web-2", kind: "web" },
    ];

    const split = splitTab({ active: "web-1" }, tabs, "terminal:1", "right");
    expect(split).toEqual({ active: "terminal:1", other: "web-1", side: "right" });

    // Focusing the opposite pane swaps active/other and flips side
    const swapped = focusTab(split, "web-1");
    expect(swapped).toEqual({ active: "web-1", other: "terminal:1", side: "left" });

    // Focusing another web tab replaces the left web pane while keeping terminal:1 on the right
    const next = focusTab(split, "web-2");
    expect(next).toEqual({ active: "web-2", other: "terminal:1", side: "left" });
  });

  it("formats project names, client mounts, and incognito tab names", () => {
    const guestPath = "/run/cage-client-projects/0123456789abcdef0123456789abcdef";
    rememberClientProjectName({ guest_path: guestPath, path: "/Users/dev/my-repo" });
    expect(projectName(guestPath)).toBe("my-repo");

    const groups = projectGroups({ projects: ["/workspace/demo"] });
    expect(groups).toEqual([
      { workspace: "/workspace/demo", name: "demo", folders: ["/workspace/demo"] },
    ]);

    expect(tabName({ id: "t1", kind: "web", incognito: true, title: "Docs" }, {})).toBe(
      "无痕 · Docs",
    );
    expect(
      tabName({ id: "e1", kind: "editor", workspace: "/workspace/demo" }, {}, "fallback"),
    ).toBe("文件 · demo");
  });

  it("keeps incognito tab metadata private and persists regular tab metadata", () => {
    const store = useWorkspaceStore.getState();
    store.setTabs([
      { id: "web-1", kind: "web", title: "Home" },
      { id: "incog-1", kind: "web", title: "Private", incognito: true },
      { id: "terminal:1", kind: "terminal", title: "Shell" },
    ]);

    store.setActive("incog-1");
    expect(localStorage.getItem("cage-active")).toBeNull();

    store.setActive("web-1");
    expect(localStorage.getItem("cage-active")).toBe("web-1");

    const ok = store.changeTabMetadata("/ws", {
      order: ["incog-1", "web-1"],
      "web-1": { title: "Pinned Home", pinned: true },
      "incog-1": { title: "Secret", pinned: true },
    });
    expect(ok).toBe(true);

    const saved = JSON.parse(localStorage.getItem("cage-tab-layout") || "{}");
    expect(saved["/ws"]).toEqual({
      order: ["web-1"],
      "web-1": { title: "Pinned Home", pinned: true },
    });
    expect(useWorkspaceStore.getState().privateTabMetadata["/ws"]).toEqual({
      "incog-1": { title: "Secret", pinned: true },
      order: ["incog-1", "web-1"],
    });

    // Removing incognito tab cleans up privateTabMetadata
    store.removeTab("incog-1");
    expect(useWorkspaceStore.getState().privateTabMetadata["/ws"]?.["incog-1"]).toBeUndefined();
    expect(useWorkspaceStore.getState().privateTabMetadata["/ws"]?.order).toEqual(["web-1"]);
  });

  it("merges browser and incoming tabs without clobbering terminal tabs or existing order", () => {
    const store = useWorkspaceStore.getState();
    store.setTabs([
      { id: "web-1", kind: "web", title: "Old 1" },
      { id: "terminal:1", kind: "terminal", title: "Term 1" },
    ]);

    store.mergeBrowserTabs([
      { id: "web-1", kind: "web", title: "New 1" },
      { id: "web-2", kind: "web", title: "New 2" },
    ]);
    expect(useWorkspaceStore.getState().tabs).toEqual([
      { id: "web-1", kind: "web", title: "New 1" },
      { id: "terminal:1", kind: "terminal", title: "Term 1" },
      { id: "web-2", kind: "web", title: "New 2" },
    ]);
  });
});
