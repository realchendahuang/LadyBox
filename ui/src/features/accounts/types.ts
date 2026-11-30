import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";

export interface ClaudeQuotaSnapshot {
  used_percentage?: number;
  resets_at?: number;
  observed_at?: number;
}

export interface ClaudeAccountQuota {
  five_hour?: ClaudeQuotaSnapshot;
  seven_day?: ClaudeQuotaSnapshot;
}

export interface ClaudeExitAlert {
  code: string;
  severity: string;
  account_id?: string;
  ip?: string;
  message: string;
  detail?: string;
}

export interface ClaudeAccountProfile {
  id: string;
  profile_id?: string;
  identity?: string;
  email: string;
  label?: string;
  plan?: string;
  organization?: string;
  source?: string;
  status: string;
  enabled: boolean;
  banned?: boolean;
  banned_at?: number;
  archived?: boolean;
  archived_at?: number;
  quota?: ClaudeAccountQuota;
  usage_status?: string;
  usage_checked_at?: number;
  usage_checking?: boolean;
  bound_exit_node?: string;
}

export interface ClaudeSchedulingConfig {
  mode: "balanced" | "sequential" | (string & {});
}

export interface ClaudeExitNode {
  id: string;
  name: string;
}

export interface ClaudeAccountsRegistry {
  accounts: ClaudeAccountProfile[];
  detected?: ClaudeAccountProfile | null;
  detection_status?: string;
  detection_error?: string;
  usage_panel_running?: boolean;
  usage_unavailable_reason?: string;
  scheduling?: ClaudeSchedulingConfig;
  login_notice?: string;
  shared_exit_warning?: string;
  exit_nodes?: ClaudeExitNode[];
  active_exit_node?: string;
  active_browser_account?: string;
  exit_alerts?: ClaudeExitAlert[];
}

export interface UseClaudeAccountsResult {
  accounts: ClaudeAccountProfile[] | null;
  detected: ClaudeAccountProfile | null | undefined;
  detectionStatus: string | undefined;
  detectionError: string | undefined;
  usageRunning: boolean | undefined;
  usageUnavailable: string | undefined;
  scheduling: ClaudeSchedulingConfig;
  loginNotice: string | undefined;
  sharedExitWarning: string;
  exitNodes: ClaudeExitNode[];
  activeExitNode: string;
  activeBrowserAccount?: string;
  exitAlerts?: ClaudeExitAlert[];
  error: string;
  load: (
    change?: Record<string, unknown>,
    visiblePanel?: boolean,
  ) => Promise<ClaudeAccountProfile[] | undefined>;
}

export interface ClaudeAccountsTabLike {
  claude_account_id?: string;
  claude_account_source?: string;
  closed?: boolean;
}

export interface ClaudeAccountsPanelProps {
  store: UseClaudeAccountsResult;
  running: boolean;
  environmentBusy: boolean;
  setupProxy?: boolean;
  onConfigureProxy?: () => void;
  onStartEnvironment?: () => void | Promise<void>;
  activeProviderName?: string;
  onOpenProviders?: () => void;
  tabs: ClaudeAccountsTabLike[];
  login: (id?: string) => Promise<unknown>;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

export const STATUS_LABELS: Record<string, string> = {
  pending: "等待登录",
  ready: "已登录",
  signed_out: "需要登录",
  duplicate: "账号已在列表中",
  changed: "登录身份已改变",
};

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
