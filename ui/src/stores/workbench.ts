import { create } from "zustand";
import { clientStorageKey } from "./client-context";

export type ManagementPage = "" | "box-status" | "browser-settings" | "claude-accounts";
export type BrowserTabLayout = "horizontal" | "vertical";

export interface SessionOpenError {
  id: string;
  message: string;
}

export interface StartRequestState {
  id: string | null;
}

function readLocalValue<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(clientStorageKey(key));
    if (!raw) return fallback;
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeLocalValue(key: string, value: unknown): boolean {
  try {
    globalThis.localStorage?.setItem(clientStorageKey(key), JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export interface WorkbenchStoreState {
  managementPage: ManagementPage;
  home: boolean;
  settingsOpen: boolean;
  settingsSection: string;
  settingsIntent: string;
  settingsNavSeq: number;
  sidebarCollapsed: boolean;
  sidebarWidth: number | null;
  browserTabLayout: BrowserTabLayout;
  selectedProject: string;
  fatal: string;
  connectionError: string;
  browserError: string;
  openingSession: string;
  sessionOpenError: SessionOpenError | null;
  startRequest: StartRequestState | null;
  windowVisible: boolean;

  setManagementPage: (page: ManagementPage) => void;
  openManagementPage: (page: Exclude<ManagementPage, "">) => void;
  setHome: (home: boolean) => void;
  goHome: () => void;
  openSettings: (section?: string, intent?: string) => void;
  closeSettings: () => void;
  setSettingsSection: (section: string) => void;
  clearSettingsIntent: () => void;
  setSidebarCollapsed: (collapsed: boolean, persist?: boolean) => boolean;
  toggleSidebar: (persist?: boolean) => boolean;
  setSidebarWidth: (width: number | null) => void;
  setBrowserTabLayout: (layout: BrowserTabLayout, persist?: boolean) => boolean;
  setSelectedProject: (project: string) => void;
  setFatal: (message: string) => void;
  setConnectionError: (message: string) => void;
  setBrowserError: (message: string) => void;
  setOpeningSession: (sessionId: string) => void;
  setSessionOpenError: (error: SessionOpenError | null) => void;
  setStartRequest: (request: StartRequestState | null) => void;
  setWindowVisible: (visible: boolean) => void;
  hydrateFromStorage: () => void;
  reset: () => void;
}

const initialState = () => ({
  managementPage: "" as ManagementPage,
  home: true,
  settingsOpen: false,
  settingsSection: "keyboard",
  settingsIntent: "",
  settingsNavSeq: 0,
  sidebarCollapsed: readLocalValue("cage-sidebar-collapsed", false),
  sidebarWidth: null as number | null,
  browserTabLayout: readLocalValue<BrowserTabLayout>("cage-browser-tab-layout", "horizontal"),
  selectedProject: "",
  fatal: "",
  connectionError: "",
  browserError: "",
  openingSession: "",
  sessionOpenError: null as SessionOpenError | null,
  startRequest: null as StartRequestState | null,
  windowVisible: typeof globalThis.document !== "undefined" ? !globalThis.document.hidden : true,
});

export const useWorkbenchStore = create<WorkbenchStoreState>()((set, get) => ({
  ...initialState(),

  setManagementPage: (managementPage) => set({ managementPage }),

  openManagementPage: (page) => {
    const narrow =
      typeof globalThis.window !== "undefined" &&
      typeof globalThis.window.matchMedia === "function" &&
      globalThis.window.matchMedia("(max-width: 520px)").matches;
    set((state) => ({
      managementPage: page,
      sidebarCollapsed: narrow ? true : state.sidebarCollapsed,
    }));
  },

  setHome: (home) => set({ home }),

  goHome: () => set({ managementPage: "", home: true }),

  openSettings: (section = "keyboard", intent = "") =>
    set((state) => ({
      settingsSection: section,
      settingsIntent: intent,
      settingsOpen: true,
      settingsNavSeq: state.settingsNavSeq + 1,
    })),

  closeSettings: () => set({ settingsOpen: false, settingsIntent: "" }),
  setSettingsSection: (settingsSection) => set({ settingsSection }),
  clearSettingsIntent: () => set({ settingsIntent: "" }),

  setSidebarCollapsed: (sidebarCollapsed, persist = true) => {
    set({ sidebarCollapsed });
    return persist ? writeLocalValue("cage-sidebar-collapsed", sidebarCollapsed) : true;
  },

  toggleSidebar: (persist = true) => get().setSidebarCollapsed(!get().sidebarCollapsed, persist),

  setSidebarWidth: (sidebarWidth) => set({ sidebarWidth }),

  setBrowserTabLayout: (browserTabLayout, persist = true) => {
    set({ browserTabLayout });
    return persist ? writeLocalValue("cage-browser-tab-layout", browserTabLayout) : true;
  },

  setSelectedProject: (selectedProject) => set({ selectedProject }),
  setFatal: (fatal) => set({ fatal }),
  setConnectionError: (connectionError) => set({ connectionError }),
  setBrowserError: (browserError) => set({ browserError }),
  setOpeningSession: (openingSession) => set({ openingSession }),
  setSessionOpenError: (sessionOpenError) => set({ sessionOpenError }),
  setStartRequest: (startRequest) => set({ startRequest }),
  setWindowVisible: (windowVisible) => set({ windowVisible }),

  hydrateFromStorage: () =>
    set({
      sidebarCollapsed: readLocalValue("cage-sidebar-collapsed", false),
      browserTabLayout: readLocalValue<BrowserTabLayout>("cage-browser-tab-layout", "horizontal"),
    }),

  reset: () => set(initialState()),
}));
