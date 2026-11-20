import { create } from "zustand";
import { clientStorageKey } from "./client-context";

export type PaneSide = "left" | "right";

export interface ProjectGroup {
  workspace: string;
  name: string;
  folders: string[];
}

export interface WorkspaceTab {
  id: string;
  kind: "web" | "editor" | "terminal" | "browser-settings" | (string & {});
  title?: string;
  url?: string;
  incognito?: boolean;
  workspace?: string;
  sessionId?: string;
  terminalKind?: string;
  cli_session_id?: string;
  custom_title?: string;
  pinned?: boolean;
  metadata_set?: boolean;
  closed?: boolean;
  native_window?: boolean;
  login?: boolean;
  document?: string;
  claude_account_id?: string;
  claude_account_source?: string;
  claudeLabel?: string;
  claudeAccountNumber?: number;
}

export interface TabLayout {
  active: string;
  other?: string;
  side?: PaneSide;
}

export interface TabMetadataEntry {
  title?: string;
  pinned?: boolean;
}

export interface WorkspaceMetadata {
  order?: string[];
  sessionOrder?: Record<string, string[]>;
  [tabId: string]: TabMetadataEntry | string[] | Record<string, string[]> | undefined;
}

export type SavedTabLayouts = Record<string, WorkspaceMetadata>;

export interface BrowserSplitState {
  left: string;
  right: string;
  fraction?: number;
  history?: Record<string, { back?: boolean; forward?: boolean }>;
}

export interface BrowserSnapshot {
  tabs: WorkspaceTab[];
  active?: string;
  back?: boolean;
  forward?: boolean;
  split?: BrowserSplitState | null;
  focus?: boolean;
  desktopFocus?: boolean;
  downloads?: unknown[];
  uploads?: unknown[];
  capabilities?: {
    systemClipboard?: boolean;
    [key: string]: unknown;
  };
}

export function readLocal<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw) return fallback;
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

function getTabMeta(saved: WorkspaceMetadata, id: string): TabMetadataEntry | undefined {
  const entry = saved[id];
  if (!entry || Array.isArray(entry) || id === "order" || id === "sessionOrder") {
    return undefined;
  }
  return entry as TabMetadataEntry;
}

export function orderedTabs(tabs: WorkspaceTab[], saved: WorkspaceMetadata): WorkspaceTab[] {
  const order = saved.order ?? [];
  return [...tabs].sort((a, b) => {
    const pinned =
      Number(Boolean(getTabMeta(saved, b.id)?.pinned)) -
      Number(Boolean(getTabMeta(saved, a.id)?.pinned));
    if (pinned) return pinned;
    const index = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
    return index(a.id) - index(b.id);
  });
}

const clientMount = /^\/run\/cage-client-projects\/[0-9a-f]{32}$/;
const folderName = (path?: string) => path?.split(/[\\/]/).filter(Boolean).at(-1);

export function rememberClientProjectName(share: { guest_path: string; path: string }): void {
  if (!clientMount.test(share.guest_path)) return;
  try {
    const name = folderName(share.path);
    if (name) globalThis.sessionStorage?.setItem(share.guest_path, name);
  } catch {
    // The mount is usable without browser storage.
  }
}

export function projectGroups(
  status?: { project_groups?: ProjectGroup[]; projects?: string[] } | null,
): ProjectGroup[] {
  return (
    status?.project_groups ||
    (status?.projects || []).map((path) => ({
      workspace: path,
      name: projectName(path),
      folders: [path],
    }))
  );
}

export function projectName(path = "", groups: ProjectGroup[] = []): string {
  if (clientMount.test(path)) {
    try {
      return globalThis.sessionStorage?.getItem(path) || "本机共享项目";
    } catch {
      return "本机共享项目";
    }
  }
  const group = groups.find((item) => item.workspace === path || item.folders.includes(path));
  if (group?.name) return group.name;
  return folderName(path) || "新项目";
}

export function tabName(tab: WorkspaceTab, saved: WorkspaceMetadata, project = ""): string {
  const savedTitle = getTabMeta(saved, tab.id)?.title;
  const fallbackTitle =
    tab.kind === "editor"
      ? `文件 · ${tab.workspace ? projectName(tab.workspace) : project}`
      : tab.title;
  return (tab.incognito ? "无痕 · " : "") + (savedTitle || fallbackTitle || "新标签页");
}

// The focused tab and its neighbour retain their screen positions on focus changes.
export function focusTab(layout: TabLayout, id: string): TabLayout {
  if (layout.active === id) return layout;
  if (!id) return { active: "" };
  if (layout.other === id) {
    return {
      active: id,
      other: layout.active,
      side: layout.side === "left" ? "right" : "left",
    };
  }
  if (
    layout.other &&
    id.startsWith("terminal:") !== layout.active.startsWith("terminal:") &&
    id.startsWith("terminal:") === layout.other.startsWith("terminal:")
  ) {
    return { ...focusTab(layout, layout.other), active: id };
  }
  return { ...layout, active: id };
}

export function splitTab(
  layout: TabLayout,
  tabs: WorkspaceTab[],
  id: string,
  side: PaneSide,
): TabLayout {
  if (!tabs.some((tab) => tab.id === id)) return layout;
  const opposite = layout.side === side ? layout.other : layout.active;
  const other = [opposite, layout.other, layout.active, ...tabs.map((tab) => tab.id)].find(
    (candidate): candidate is string =>
      Boolean(candidate) && candidate !== id && tabs.some((tab) => tab.id === candidate),
  );
  return other ? { active: id, other, side } : layout;
}

function readActiveTab(): string {
  try {
    return globalThis.localStorage?.getItem(clientStorageKey("cage-active")) || "";
  } catch {
    return "";
  }
}

export interface WorkspaceStoreState {
  tabs: WorkspaceTab[];
  layout: TabLayout;
  browser: BrowserSnapshot;
  browserSettingsRevision: number;
  savedTabs: SavedTabLayouts;
  privateTabMetadata: SavedTabLayouts;
  dropSide: PaneSide | null;

  setTabs: (next: WorkspaceTab[] | ((previous: WorkspaceTab[]) => WorkspaceTab[])) => void;
  mergeTabs: (incoming: WorkspaceTab[]) => void;
  mergeBrowserTabs: (browserTabs: WorkspaceTab[]) => void;
  removeTab: (id: string) => void;
  setLayout: (next: TabLayout | ((previous: TabLayout) => TabLayout)) => void;
  setActive: (id: string) => void;
  split: (id: string, side: PaneSide) => void;
  expandPane: (id: string) => void;
  setBrowser: (next: BrowserSnapshot | ((previous: BrowserSnapshot) => BrowserSnapshot)) => void;
  bumpBrowserSettingsRevision: () => void;
  setDropSide: (side: PaneSide | null) => void;
  changeTabMetadata: (tabLayoutKey: string, next: WorkspaceMetadata) => boolean;
  reorderTabs: (
    tabLayoutKey: string,
    displayTabs: WorkspaceTab[],
    from: string,
    to: string,
    scopeOrder?: string[],
  ) => boolean;
  hydrateFromStorage: () => void;
  reset: () => void;
}

const initialState = () => ({
  tabs: [] as WorkspaceTab[],
  layout: { active: readActiveTab() } as TabLayout,
  browser: { tabs: [] } as BrowserSnapshot,
  browserSettingsRevision: 0,
  savedTabs: readLocal<SavedTabLayouts>(clientStorageKey("cage-tab-layout"), {}),
  privateTabMetadata: {} as SavedTabLayouts,
  dropSide: null as PaneSide | null,
});

export const useWorkspaceStore = create<WorkspaceStoreState>()((set, get) => ({
  ...initialState(),

  setTabs: (next) =>
    set((state) => ({
      tabs: typeof next === "function" ? next(state.tabs) : next,
    })),

  mergeTabs: (incoming) =>
    set((state) => {
      const map = new Map(incoming.map((item) => [item.id, item]));
      return {
        tabs: [
          ...state.tabs.filter((item) => map.has(item.id)).map((item) => map.get(item.id) ?? item),
          ...incoming.filter((item) => !state.tabs.some((prev) => prev.id === item.id)),
        ],
      };
    }),

  mergeBrowserTabs: (browserTabs) =>
    set((state) => {
      const map = new Map(browserTabs.map((t) => [t.id, t]));
      return {
        tabs: [
          ...state.tabs
            .filter((t) => t.kind === "terminal" || map.has(t.id))
            .map((t) => map.get(t.id) || t),
          ...browserTabs.filter((t) => !state.tabs.some((p) => p.id === t.id)),
        ],
      };
    }),

  removeTab: (id) =>
    set((state) => {
      const removed = state.tabs.find((t) => t.id === id);
      const tabs = state.tabs.filter((t) => t.id !== id);
      if (!removed?.incognito) return { tabs };
      const privateTabMetadata = Object.fromEntries(
        Object.entries(state.privateTabMetadata).map(([key, value]) => [
          key,
          Object.fromEntries(
            Object.entries(value)
              .filter(([entryId]) => entryId !== id)
              .map(([entryId, item]) => [
                entryId,
                entryId === "order" && Array.isArray(item)
                  ? item.filter((orderId) => orderId !== id)
                  : item,
              ]),
          ) as WorkspaceMetadata,
        ]),
      );
      return { tabs, privateTabMetadata };
    }),

  setLayout: (next) =>
    set((state) => {
      const layout = typeof next === "function" ? next(state.layout) : next;
      const activeTab = state.tabs.find((t) => t.id === layout.active);
      if (layout.active && !activeTab?.incognito) {
        try {
          globalThis.localStorage?.setItem(clientStorageKey("cage-active"), layout.active);
        } catch {
          // Best-effort persistence.
        }
      }
      return { layout };
    }),

  setActive: (id) => {
    get().setLayout((previous) => focusTab(previous, id));
  },

  split: (id, side) => {
    set((state) => ({
      layout: splitTab(state.layout, state.tabs, id, side),
    }));
  },

  expandPane: (id) => {
    get().setLayout({ active: id });
  },

  setBrowser: (next) =>
    set((state) => ({
      browser: typeof next === "function" ? next(state.browser) : next,
    })),

  bumpBrowserSettingsRevision: () =>
    set((state) => ({ browserSettingsRevision: state.browserSettingsRevision + 1 })),

  setDropSide: (dropSide) => set({ dropSide }),

  changeTabMetadata: (tabLayoutKey, next) => {
    const state = get();
    const currentPrivateIDs = new Set(
      state.tabs.filter((tab) => tab.incognito).map((tab) => tab.id),
    );
    const existingPrivate = state.privateTabMetadata[tabLayoutKey] || {};
    const privateIDs = new Set([
      ...currentPrivateIDs,
      ...Object.keys(existingPrivate).filter((id) => id !== "order" && id !== "sessionOrder"),
    ]);

    const persistent: WorkspaceMetadata = Object.fromEntries(
      Object.entries(next).filter(([id]) => !privateIDs.has(id)),
    );
    if (next.order) {
      persistent.order = next.order.filter(
        (id) => !privateIDs.has(id) && state.tabs.some((tab) => tab.id === id),
      );
    }

    const nextPrivate: WorkspaceMetadata = {
      ...Object.fromEntries(Object.entries(next).filter(([id]) => currentPrivateIDs.has(id))),
      ...(next.order ? { order: next.order } : {}),
    };

    const nextSavedTabs: SavedTabLayouts = {
      ...state.savedTabs,
      [tabLayoutKey]: persistent,
    };

    let persisted = true;
    try {
      globalThis.localStorage?.setItem(
        clientStorageKey("cage-tab-layout"),
        JSON.stringify(nextSavedTabs),
      );
    } catch {
      persisted = false;
    }

    set({
      privateTabMetadata: {
        ...state.privateTabMetadata,
        [tabLayoutKey]: nextPrivate,
      },
      ...(persisted ? { savedTabs: nextSavedTabs } : {}),
    });

    return persisted;
  },

  reorderTabs: (tabLayoutKey, displayTabs, from, to, scopeOrder) => {
    const state = get();
    const metadata: WorkspaceMetadata = {
      ...(state.savedTabs[tabLayoutKey] || {}),
      ...(state.privateTabMetadata[tabLayoutKey] || {}),
    };
    if (scopeOrder) {
      const ids = new Set(scopeOrder);
      let index = 0;
      const order = displayTabs.map((tab) =>
        ids.has(tab.id) ? (scopeOrder[index++] ?? tab.id) : tab.id,
      );
      return state.changeTabMetadata(tabLayoutKey, { ...metadata, order });
    }
    if (from === to) return true;
    const order = displayTabs.map((tab) => tab.id).filter((id) => id !== from);
    const targetIndex = order.indexOf(to);
    order.splice(targetIndex >= 0 ? targetIndex : order.length, 0, from);
    return state.changeTabMetadata(tabLayoutKey, { ...metadata, order });
  },

  hydrateFromStorage: () =>
    set({
      layout: { active: readActiveTab() },
      savedTabs: readLocal<SavedTabLayouts>(clientStorageKey("cage-tab-layout"), {}),
    }),

  reset: () => set(initialState()),
}));
