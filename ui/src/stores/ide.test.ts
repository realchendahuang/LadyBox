import { beforeEach, describe, expect, it } from "vitest";
import { stableIdeFrameName, useIdeStore } from "./ide";

describe("useIdeStore LRU viewport pool & preferences", () => {
  beforeEach(() => {
    localStorage.clear();
    useIdeStore.getState().reset();
  });

  it("evicts least recently used inactive entries beyond lruLimit and protects activeProject", () => {
    const store = useIdeStore.getState();
    store.ensurePoolEntry("/p/one", "/workspace/one", "http://localhost:18443/?t=1");
    store.ensurePoolEntry("/p/two", "/workspace/two", "http://localhost:18443/?t=2");

    expect(useIdeStore.getState().pool.map((entry) => entry.project)).toEqual(["/p/one", "/p/two"]);

    // Promote /p/one so /p/two becomes LRU.
    store.touchPoolEntry("/p/one");
    store.ensurePoolEntry("/p/three", "/workspace/three", "http://localhost:18443/?t=3");

    const projects = useIdeStore.getState().pool.map((entry) => entry.project);
    expect(projects).toEqual(["/p/one", "/p/three"]);
    expect(useIdeStore.getState().activeProject).toBe("/p/three");

    // Shrinking lruLimit to 1 keeps the activeProject (/p/three).
    store.setLruLimit(1);
    expect(useIdeStore.getState().pool.map((entry) => entry.project)).toEqual(["/p/three"]);
  });

  it("preserves stable frameName across promotions and clears on invalidatePool", () => {
    const store = useIdeStore.getState();
    store.setLruLimit(3);
    store.ensurePoolEntry("/p/alpha", "/workspace/alpha", "http://localhost:18443/?t=a");
    const firstFrameName = useIdeStore.getState().pool[0]?.frameName;
    expect(firstFrameName).toBe(stableIdeFrameName("/p/alpha"));

    store.markPoolLoaded("/p/alpha", true);
    store.ensurePoolEntry("/p/alpha", "/workspace/alpha", "http://localhost:18443/?t=a");
    expect(useIdeStore.getState().pool).toHaveLength(1);
    expect(useIdeStore.getState().pool[0]?.loaded).toBe(true);
    expect(useIdeStore.getState().pool[0]?.frameName).toBe(firstFrameName);

    store.invalidatePool();
    expect(useIdeStore.getState().pool).toHaveLength(0);
  });

  it("persists workspace mode and LRU limit cleanly", () => {
    useIdeStore.getState().setWorkspaceMode("classic", true);
    useIdeStore.getState().setLruLimit(3);

    expect(useIdeStore.getState().workspaceMode).toBe("classic");
    expect(useIdeStore.getState().workspaceModeExplicit).toBe(true);
    expect(useIdeStore.getState().lruLimit).toBe(3);
  });
});
