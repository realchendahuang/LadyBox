import type { ControlStatusPayload } from "../api/control-ws";
import type { ProxySetupState } from "../onboarding-state";

declare global {
  interface Window {
    cageWorkbenchAction?: (action: string) => Promise<void> | void;
  }
}

import type { ReceiveCopyPayload } from "../remote-input";
import type { SafetyPanelStatus } from "../safety";
import type { SetupProgressDetails } from "../setup-progress";
import type { ProjectGroup } from "../stores";

declare global {
  interface Window {
    cageNativeAction?: (command: string) => unknown;
    cageEditAction?: (command: string) => boolean;
  }
}

export interface WorkbenchSettings {
  browser_home_url?: string;
  timezone?: string;
  auto_timezone?: boolean;
  auto_browser_language?: boolean;
  clock_12_hour?: boolean;
  keyboard?: string;
  lock_standard_resolution?: boolean;
  block_hosting_asn?: boolean;
  quit_behavior?: "ask" | "stop" | "keep" | (string & {});
  notify_waiting_permission?: boolean;
  notify_completed?: boolean;
  auto_start_environment?: boolean;
  default_ide_mode?: "pure" | "ide" | (string & {});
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

export interface WorkbenchStatus extends Omit<ControlStatusPayload, "job" | "location"> {
  ready: boolean;
  vm_running: boolean;
  browser_mode?: "host-native" | "vnc" | (string & {});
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
  syncSize?: () => void;
  openDevTools?: () => void;
  findInPage?: (
    text: string,
    opts?: { forward?: boolean; findNext?: boolean; matchCase?: boolean },
  ) => void;
  stopFindInPage?: () => void;
}

export interface TailscaleMonitorState {
  enabled?: boolean;
  backend?: string;
  return_id?: string;
}
