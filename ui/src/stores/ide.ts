import { create } from "zustand";
import { clientStorageKey } from "./client-context";

export type IdeLayoutMode = "pure" | "ide";
export type IdeLruLimit = 1 | 2 | 3;

export interface IdeViewportEntry {
  project: string;
  guestFolder: string;
  frameName: string;
  ticketUrl: string;
  loaded: boolean;
  lastUsedAt: number;
}

const LRU_STORAGE_KEY = "cage-ide-lru-limit";

function clampLruLimit(value: unknown): IdeLruLimit {
  if (value === 1 || value === "1") return 1;
  if (value === 3 || value === "3") return 3;
  return 2;
}

function readStoredLruLimit(): IdeLruLimit {
  try {
    const raw = globalThis.localStorage?.getItem(clientStorageKey(LRU_STORAGE_KEY));
    if (!raw) return 2;
    return clampLruLimit(JSON.parse(raw));
  } catch {
    return 2;
  }
}

function writeStoredLruLimit(limit: IdeLruLimit): void {
  try {
    globalThis.localStorage?.setItem(clientStorageKey(LRU_STORAGE_KEY), JSON.stringify(limit));
  } catch {
    // Ignore storage quota errors.
  }
}

export function stableIdeFrameName(project: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < project.length; i++) {
    hash ^= project.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `ladybox-ide-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function evictPoolToLimit(
  pool: IdeViewportEntry[],
  limit: number,
  protectedProject: string,
): IdeViewportEntry[] {
  if (pool.length <= limit) return pool;
  const remaining = [...pool];
  while (remaining.length > limit) {
    let victimIdx = -1;
    let victimTime = Number.POSITIVE_INFINITY;
    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      if (!candidate || candidate.project === protectedProject) continue;
      if (candidate.lastUsedAt < victimTime) {
        victimTime = candidate.lastUsedAt;
        victimIdx = i;
      }
    }
    if (victimIdx === -1) break;
    remaining.splice(victimIdx, 1);
  }
  return remaining;
}

let logicalClock = 0;
function nextTick(pool: readonly IdeViewportEntry[]): number {
  let maxUsed = Date.now();
  for (const item of pool) {
    if (item.lastUsedAt >= maxUsed) {
      maxUsed = item.lastUsedAt;
    }
  }
  logicalClock = Math.max(logicalClock + 1, maxUsed + 1);
  return logicalClock;
}

export interface IdeStoreState {
  layoutMode: IdeLayoutMode;
  activeProject: string;
  activeSessionId: string;
  collapsedProjects: Record<string, boolean>;
  browserDrawerOpen: boolean;
  lruLimit: IdeLruLimit;
  pool: IdeViewportEntry[];
  setLayoutMode: (mode: IdeLayoutMode) => void;
  setActiveProject: (project: string) => void;
  setActiveSessionId: (sessionId: string) => void;
  toggleProjectCollapsed: (project: string) => void;
  setProjectCollapsed: (project: string, collapsed: boolean) => void;
  setBrowserDrawerOpen: (open: boolean) => void;
  setLruLimit: (limit: IdeLruLimit) => void;
  ensurePoolEntry: (
    project: string,
    guestFolder: string,
    ticketUrl: string,
    options?: { activate?: boolean },
  ) => void;
  touchPoolEntry: (project: string) => void;
  markPoolLoaded: (project: string, loaded?: boolean) => void;
  removePoolEntry: (project: string) => void;
  invalidatePool: () => void;
  reset: () => void;
}

const initialStoredLru = readStoredLruLimit();

export const useIdeStore = create<IdeStoreState>()((set) => ({
  layoutMode: "pure",
  activeProject: "",
  activeSessionId: "",
  collapsedProjects: {},
  browserDrawerOpen: false,
  lruLimit: initialStoredLru,
  pool: [],

  setLayoutMode: (layoutMode) => set({ layoutMode }),

  setActiveProject: (activeProject) => set({ activeProject }),

  setActiveSessionId: (activeSessionId) => set({ activeSessionId }),

  toggleProjectCollapsed: (project) =>
    set((state) => ({
      collapsedProjects: {
        ...state.collapsedProjects,
        [project]: !state.collapsedProjects[project],
      },
    })),

  setProjectCollapsed: (project, collapsed) =>
    set((state) => ({
      collapsedProjects: {
        ...state.collapsedProjects,
        [project]: collapsed,
      },
    })),

  setBrowserDrawerOpen: (browserDrawerOpen) => set({ browserDrawerOpen }),

  setLruLimit: (rawLimit) => {
    const lruLimit = clampLruLimit(rawLimit);
    writeStoredLruLimit(lruLimit);
    set((state) => ({
      lruLimit,
      pool: evictPoolToLimit(state.pool, lruLimit, state.activeProject),
    }));
  },

  ensurePoolEntry: (project, guestFolder, ticketUrl, options) =>
    set((state) => {
      const activate = options?.activate ?? true;
      const nextActiveProject = activate ? project : state.activeProject;
      const protectedProject = nextActiveProject || project;
      const tick = nextTick(state.pool);
      const existingIdx = state.pool.findIndex((item) => item.project === project);
      if (existingIdx >= 0) {
        const nextPool = state.pool.map((item, idx) =>
          idx === existingIdx
            ? {
                ...item,
                guestFolder: guestFolder || item.guestFolder,
                ticketUrl: ticketUrl || item.ticketUrl,
                loaded: ticketUrl && ticketUrl !== item.ticketUrl ? false : item.loaded,
                lastUsedAt: tick,
              }
            : item,
        );
        return {
          activeProject: nextActiveProject,
          pool: evictPoolToLimit(nextPool, state.lruLimit, protectedProject),
        };
      }
      const nextPool = [
        ...state.pool,
        {
          project,
          guestFolder,
          frameName: stableIdeFrameName(project),
          ticketUrl,
          loaded: false,
          lastUsedAt: tick,
        },
      ];
      return {
        activeProject: nextActiveProject,
        pool: evictPoolToLimit(nextPool, state.lruLimit, protectedProject),
      };
    }),

  touchPoolEntry: (project) =>
    set((state) => {
      const tick = nextTick(state.pool);
      return {
        activeProject: project,
        pool: state.pool.map((item) =>
          item.project === project ? { ...item, lastUsedAt: tick } : item,
        ),
      };
    }),

  markPoolLoaded: (project, loaded = true) =>
    set((state) => ({
      pool: state.pool.map((item) => (item.project === project ? { ...item, loaded } : item)),
    })),

  removePoolEntry: (project) =>
    set((state) => ({
      pool: state.pool.filter((item) => item.project !== project),
    })),

  invalidatePool: () => set({ pool: [] }),

  reset: () => {
    logicalClock = 0;
    set({
      layoutMode: "pure",
      activeProject: "",
      activeSessionId: "",
      collapsedProjects: {},
      browserDrawerOpen: false,
      lruLimit: 2,
      pool: [],
    });
  },
}));
