import type { ControlStatusPayload } from "../api/control-ws";
import type { GuestCapabilityStatus } from "../guest-capabilities";
import type { ProxySetupState } from "../onboarding-state";
import type { ReceiveCopyPayload } from "../remote-input";
import type { SafetyPanelStatus } from "../safety";
import type { SetupProgressDetails } from "../setup-progress";
import type { GuestSystemChoice, ProjectGroup } from "../stores";
import type { TerminalControls } from "../views";

declare global {
  interface Window {
    cageNativeAction?: (command: string) => unknown;
    cageEditAction?: (command: string) => boolean;
  }
}

export type { TerminalControls };

export interface WorkbenchSettings {
  browser_home_url?: string;
  project_file_cache?: boolean;
  timezone?: string;
  auto_timezone?: boolean;
  clock_12_hour?: boolean;
  keyboard?: string;
  [key: string]: unknown;
}

export interface ProxyState extends ProxySetupState {
  running?: boolean;
  revision?: string | number;
  [key: string]: unknown;
}

export interface ProjectErrorDetail {
  path: string;
  message: string;
  recovery: string;
}

export interface WorkbenchJob {
  id?: string;
  running?: boolean;
  kind?: string;
  message?: string;
  error?: string;
  recovery?: string;
  log?: string;
  canceled?: boolean;
  setup_progress?: SetupProgressDetails;
  [key: string]: unknown;
}

export interface WorkbenchLocation {
  ip?: string;
  country?: string;
  city?: string;
  [key: string]: unknown;
}

export interface WorkbenchStatus
  extends Omit<ControlStatusPayload, "job" | "location">,
    GuestCapabilityStatus {
  ready: boolean;
  vm_running: boolean;
  workload_ready?: boolean;
  guest_system?: string;
  workspace?: string;
  environment_identity_directory?: string;
  environment_directory?: string;
  projects?: string[];
  project_groups?: ProjectGroup[];
  local_vm_storage?: boolean;
  keyboard?: "mac" | "native";
  can_restore?: boolean;
  project_error?: string;
  project_errors?: ProjectErrorDetail[];
  storage_recovery?: {
    required?: boolean;
    error?: string;
  };
  network_error?: string;
  location?: WorkbenchLocation;
  environment_update_required?: boolean;
  environment_update_error?: string;
  safety?: SafetyPanelStatus["safety"] & {
    exit_ip?: string;
  };
  job: WorkbenchJob;
  [key: string]: unknown;
}

export interface TerminalApiItem {
  id: string;
  kind?: string;
  workspace?: string;
  title?: string;
  custom_title?: string;
  pinned?: boolean;
  metadata_set?: boolean;
  closed?: boolean;
  cli_session_id?: string;
  claude_account_id?: string;
  claude_account_source?: string;
  workspace_notice?: string;
  [key: string]: unknown;
}

export interface BrowserActionResult {
  id?: string;
  url?: string;
  kind?: string;
  title?: string;
  incognito?: boolean;
  workspace?: string;
  login?: boolean;
  [key: string]: unknown;
}

export interface WorkbenchRemoteHandle {
  focus: () => void;
  edit: (action: string) => boolean;
  copy: () => Promise<void> | undefined;
  paste: () => Promise<unknown> | undefined;
  pasteText: (text: string) => void;
  transfer: () => void;
  receiveCopy?: (value: ReceiveCopyPayload) => Promise<void> | undefined;
  closeNativeTab?: () => void;
}

export interface TailscaleMonitorState {
  enabled?: boolean;
  backend?: string;
  return_id?: string;
}

export type GuestSystemUpdater =
  | GuestSystemChoice
  | undefined
  | ((previous: GuestSystemChoice | undefined) => GuestSystemChoice | undefined);
