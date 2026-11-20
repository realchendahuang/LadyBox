export type DisplayTool = "browser" | "claude" | "desktop";

export type MobileTool = "code" | "settings" | "archived" | DisplayTool;

export type MobileTurnStatus =
  | "queued"
  | "running"
  | "stopping"
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted"
  | (string & {});

export interface MobileToolCall {
  id: string;
  name: string;
  status: string;
  detail?: string;
}

export interface MobileApproval {
  id: string;
  tool: string;
  input?: Record<string, unknown> | null;
  preview?: boolean;
}

export interface MobileTurn {
  id: string;
  prompt: string;
  text?: string;
  status: MobileTurnStatus;
  truncated?: boolean;
  error?: string;
  denied_tools?: string[];
  tools?: MobileToolCall[];
  approval?: MobileApproval | null;
}

export interface MobileSession {
  id: string;
  workspace: string;
  title?: string;
  custom_title?: string;
  revision?: number;
  generation?: number;
  updated_at?: string;
  pinned?: boolean;
  metadata_set?: boolean;
  active?: boolean;
  running?: boolean;
  deleting?: boolean;
  single_turn?: boolean;
  can_send?: boolean;
  terminal_available?: boolean;
  connection_waiting?: boolean;
  connection_notice?: string;
  history_truncated?: boolean;
  acknowledged_request_id?: string;
  turns?: MobileTurn[];
}

export interface MobileProject {
  path: string;
  name: string;
  folders?: string[];
}

export interface MobileCatalog {
  host?: string;
  ready: boolean;
  shared_sessions?: boolean;
  projects: MobileProject[];
  sessions: MobileSession[];
}

export interface MobileProjectsResponse {
  host?: string;
  ready: boolean;
  shared_sessions?: boolean;
  projects: MobileProject[];
}

export interface MobileSessionsResponse {
  sessions?: MobileSession[];
  notice?: string;
}

export interface MobileRoute {
  tool: MobileTool;
  displayID: string;
  project: string;
  session: string;
}

export interface MobileDevice {
  id: string;
  name?: string;
}

export interface MobileDeviceList {
  current: string;
  devices: MobileDevice[];
}

export interface SessionActionState {
  kind: "rename" | "archive";
  session: MobileSession;
}

export interface DisplayFrame {
  id: string;
  image: string;
  document: string;
  width: number;
  height: number;
  content_width?: number;
  content_height?: number;
  frame_tag?: string;
  focus?: string;
  url?: string;
  title?: string;
  password?: boolean;
  window?: string;
  shared?: boolean;
  login_supported?: boolean;
  action_frame?: boolean;
  pixel_ratio_supported?: boolean;
  requested_pixel_ratio?: number;
  unchanged?: boolean;
  home_notice?: string;
}

export interface DisplayState {
  frame?: DisplayFrame | null;
  busy?: boolean;
  waiting?: boolean;
  error?: string;
  uncertain?: boolean;
  reopen?: boolean;
  homeNotice?: string;
}

export interface FavoriteItem {
  id: string;
  title?: string;
  url: string;
  folder_id?: string;
}

export interface FavoriteFolder {
  id: string;
  title: string;
}

export interface FavoritesResponse {
  items: FavoriteItem[];
  folders: FavoriteFolder[];
}
