import { beforeEach, describe, expect, it } from "vitest";
import { IDE_LRU_LIMIT_UNLIMITED, stableIdeFrameName, useIdeStore } from "./ide";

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

    // Updating ticketUrl for an existing entry resets loaded to false so skeleton & syncTheme rerun.
    store.ensurePoolEntry("/p/alpha", "/workspace/alpha", "http://localhost:18443/?t=b");
    expect(useIdeStore.getState().pool).toHaveLength(1);
    expect(useIdeStore.getState().pool[0]?.ticketUrl).toBe("http://localhost:18443/?t=b");
    expect(useIdeStore.getState().pool[0]?.loaded).toBe(false);

    store.invalidatePool();
    expect(useIdeStore.getState().pool).toHaveLength(0);
  });

  it("persists layoutMode, browserDrawerOpen, and LRU limit cleanly", () => {
    const store = useIdeStore.getState();
    store.setLayoutMode("ide");
    store.setLruLimit(3);
    store.setBrowserDrawerOpen(true);
    store.toggleProjectCollapsed("/p/one");

    expect(useIdeStore.getState().layoutMode).toBe("ide");
    expect(useIdeStore.getState().lruLimit).toBe(3);
    expect(useIdeStore.getState().browserDrawerOpen).toBe(true);
    expect(useIdeStore.getState().collapsedProjects["/p/one"]).toBe(true);

    store.setBrowserDrawerOpen(false);
    expect(useIdeStore.getState().browserDrawerOpen).toBe(false);
  });

  it("supports extended limits (5, 8) and unlimited (0) without evicting entries", () => {
    const store = useIdeStore.getState();

    store.setLruLimit(5);
    for (let i = 1; i <= 6; i += 1) {
      store.ensurePoolEntry(`/p/${i}`, `/workspace/${i}`, `http://localhost:18443/?t=${i}`);
    }
    expect(useIdeStore.getState().pool.map((entry) => entry.project)).toEqual([
      "/p/2",
      "/p/3",
      "/p/4",
      "/p/5",
      "/p/6",
    ]);

    store.setLruLimit(IDE_LRU_LIMIT_UNLIMITED);
    expect(useIdeStore.getState().lruLimit).toBe(IDE_LRU_LIMIT_UNLIMITED);
    for (let i = 7; i <= 10; i += 1) {
      store.ensurePoolEntry(`/p/${i}`, `/workspace/${i}`, `http://localhost:18443/?t=${i}`);
    }
    expect(useIdeStore.getState().pool).toHaveLength(9);

    // Shrinking back from unlimited evicts oldest inactive projects while protecting activeProject.
    store.touchPoolEntry("/p/2");
    store.setLruLimit(3);
    expect(useIdeStore.getState().pool.map((entry) => entry.project)).toEqual([
      "/p/2",
      "/p/9",
      "/p/10",
    ]);
    expect(useIdeStore.getState().activeProject).toBe("/p/2");

    // Invalid or empty values fall back safely to default 2 (never coerced to 0 / unlimited).
    store.setLruLimit("" as unknown as 2);
    expect(useIdeStore.getState().lruLimit).toBe(2);
    store.setLruLimit(99 as unknown as 2);
    expect(useIdeStore.getState().lruLimit).toBe(2);
    store.setLruLimit(8);
    expect(useIdeStore.getState().lruLimit).toBe(8);
  });
});
