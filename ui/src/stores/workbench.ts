import { create } from "zustand";
import { clientStorageKey } from "./client-context";

export type ManagementPage = "" | "tailscale" | "claude-accounts";
export type BrowserTabLayout = "horizontal" | "vertical";

export interface SessionOpenError {
  id: string;
  message: string;
}

export interface TailnetLoginState {
  tabId: string;
  returnID: string;
}

export interface StartRequestState {
  id: string | null;
}

export interface GuestSystemChoice {
  guest_system: string;
  activate?: boolean;
  pending?: boolean;
  clone?: boolean;
  media?: string;
  sha256?: string;
  clone_key?: string;
  editor_terms?: boolean;
  [key: string]: unknown;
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
  desktopOpen: boolean;
  home: boolean;
  settingsOpen: boolean;
  settingsSection: string;
  sidebarCollapsed: boolean;
  sidebarWidth: number | null;
  browserTabLayout: BrowserTabLayout;
  selectedProject: string;
  fatal: string;
  connectionError: string;
  browserError: string;
  projectRefreshing: boolean;
  recoveringEditor: boolean;
  openingSession: string;
  sessionOpenError: SessionOpenError | null;
  startRequest: StartRequestState | null;
  tailnetLogin: TailnetLoginState | null;
  guestSystem: GuestSystemChoice | undefined;
  windowVisible: boolean;

  setManagementPage: (page: ManagementPage) => void;
  openManagementPage: (page: Exclude<ManagementPage, "">) => void;
  setDesktopOpen: (open: boolean) => void;
  setHome: (home: boolean) => void;
  goHome: () => void;
  openDesktop: () => void;
  openSettings: (section?: string) => void;
  closeSettings: () => void;
  setSettingsSection: (section: string) => void;
  setSidebarCollapsed: (collapsed: boolean, persist?: boolean) => boolean;
  toggleSidebar: (persist?: boolean) => boolean;
  setSidebarWidth: (width: number | null) => void;
  setBrowserTabLayout: (layout: BrowserTabLayout, persist?: boolean) => boolean;
  setSelectedProject: (project: string) => void;
  setFatal: (message: string) => void;
  setConnectionError: (message: string) => void;
  setBrowserError: (message: string) => void;
  setProjectRefreshing: (refreshing: boolean) => void;
  setRecoveringEditor: (recovering: boolean) => void;
  setOpeningSession: (sessionId: string) => void;
  setSessionOpenError: (error: SessionOpenError | null) => void;
  setStartRequest: (request: StartRequestState | null) => void;
  setTailnetLogin: (login: TailnetLoginState | null) => void;
  setGuestSystem: (system: GuestSystemChoice | undefined) => void;
  setWindowVisible: (visible: boolean) => void;
  hydrateFromStorage: () => void;
  reset: () => void;
}

const initialState = () => ({
  managementPage: "" as ManagementPage,
  desktopOpen: false,
  home: true,
  settingsOpen: false,
  settingsSection: "keyboard",
  sidebarCollapsed: readLocalValue("cage-sidebar-collapsed", false),
  sidebarWidth: null as number | null,
  browserTabLayout: readLocalValue<BrowserTabLayout>("cage-browser-tab-layout", "horizontal"),
  selectedProject: "",
  fatal: "",
  connectionError: "",
  browserError: "",
  projectRefreshing: false,
  recoveringEditor: false,
  openingSession: "",
  sessionOpenError: null as SessionOpenError | null,
  startRequest: null as StartRequestState | null,
  tailnetLogin: null as TailnetLoginState | null,
  guestSystem: undefined as GuestSystemChoice | undefined,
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

  setDesktopOpen: (desktopOpen) => set({ desktopOpen }),
  setHome: (home) => set({ home }),

  goHome: () => set({ managementPage: "", desktopOpen: false, home: true }),
  openDesktop: () => set({ managementPage: "", home: false, desktopOpen: true }),

  openSettings: (section = "keyboard") =>
    set({
      settingsSection: section,
      settingsOpen: true,
    }),

  closeSettings: () => set({ settingsOpen: false }),
  setSettingsSection: (settingsSection) => set({ settingsSection }),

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
  setProjectRefreshing: (projectRefreshing) => set({ projectRefreshing }),
  setRecoveringEditor: (recoveringEditor) => set({ recoveringEditor }),
  setOpeningSession: (openingSession) => set({ openingSession }),
  setSessionOpenError: (sessionOpenError) => set({ sessionOpenError }),
  setStartRequest: (startRequest) => set({ startRequest }),
  setTailnetLogin: (tailnetLogin) => set({ tailnetLogin }),
  setGuestSystem: (guestSystem) => set({ guestSystem }),
  setWindowVisible: (windowVisible) => set({ windowVisible }),

  hydrateFromStorage: () =>
    set({
      sidebarCollapsed: readLocalValue("cage-sidebar-collapsed", false),
      browserTabLayout: readLocalValue<BrowserTabLayout>("cage-browser-tab-layout", "horizontal"),
    }),

  reset: () => set(initialState()),
}));
