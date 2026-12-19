import type { ArmorAlert, ArmorModule, ArmorReport } from "./useArmorReport";

export type SafetyTargetKind = "settings" | "projects" | "accounts" | "checks";

export interface SafetyNavigationTarget {
  kind: SafetyTargetKind;
  section?: string;
  searchId?: string;
  label: string;
  /** Legacy short route string kept for backwards-compatible onNavigate(route) callbacks. */
  legacyRoute: string;
}

export type SafetyOverviewTone = "ok" | "idle" | "warning" | "danger";

export interface SafetyOverviewState {
  tone: SafetyOverviewTone;
  pillLabel: string;
  pillAriaLabel: string;
  statusBadge: string;
  headline: string;
  subline: string;
  guardedCount: number;
  applicableCount: number;
  actionableCount: number;
  highAlertCount: number;
  pendingVerifyCount: number;
}

const ALERT_TO_MODULE_MAP: Record<string, string> = {
  protocol_isolation_fault: "airlock_protocol",
  wake_recheck_failed: "airlock_protocol",
  dns_leak_fault: "dns_zero_leak",
  filesystem_boundary_fault: "account_container",
  custom_anthropic_base_url: "host_sanitization",
  anthropic_api_direct_host_ip: "host_sanitization",
  guest_env_leaked: "host_sanitization",
  vm_clock_skew: "host_sanitization",
  localtime_is_symlink: "host_sanitization",
  browser_leak_or_automation: "browser_stealth",
  browser_bare_baseline_leak: "browser_stealth",
  browser_settings_mismatch: "browser_stealth",
  unsupported_exit_region: "exit_purity",
  hosting_exit_blocked: "exit_purity",
  exit_policy_mismatch: "exit_purity",
  exit_ip_drifted: "exit_purity",
  exit_country_flipped: "exit_purity",
  high_risk_exit_ip: "exit_purity",
  hosting_exit_ip: "exit_purity",
  missing_timezone: "timezone_locale",
  mainland_timezone: "timezone_locale",
  timezone_exit_mismatch: "timezone_locale",
  shared_exit_accounts: "account_exit_escort",
  high_concurrent_sessions: "account_exit_escort",
  impossible_travel_risk: "account_exit_escort",
  account_exit_conflict: "account_exit_escort",
  banned_exit_tainted: "account_exit_escort",
  dedicated_exit_revoked: "account_exit_escort",
  git_secret_leak: "project_guard",
  git_identity_leak: "project_guard",
};

/** Strips residual point/score parentheticals and trailing periods for calm status copy. */
export function stripScoreJargon(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/（\s*\+\d+(?:\s*\/\s*\d+)?\s*分\s*）/g, "")
    .replace(/，\s*\+\d+\s*分/g, "")
    .replace(/\s*\(\+\d+\s*分\)/g, "")
    .replace(/（\s*\+\d+\s*分\s*；/g, "（")
    .replace(/[。．]\s*$/, "")
    .trim();
}

export function isModuleNotApplicable(mod: ArmorModule): boolean {
  return Boolean(mod.not_applicable || mod.status === "not_applicable");
}

export function isBasePendingVerification(mod: ArmorModule): boolean {
  if (mod.layer !== "base") return false;
  if (isModuleNotApplicable(mod)) return false;
  if (mod.status === "fault" || mod.status === "warning") return false;
  return mod.max_points > 0 && mod.earned_points < mod.max_points;
}

export function isModuleGuarded(mod: ArmorModule): boolean {
  if (isModuleNotApplicable(mod)) return false;
  if (mod.status === "fault" || mod.status === "warning") return false;
  return mod.max_points > 0 && mod.earned_points >= mod.max_points;
}

/**
 * Returns true when an unguarded module's issue is already surfaced in the top active_alerts strip,
 * preventing duplicate error repetition on the same screen.
 */
export function isModuleCoveredByAlert(mod: ArmorModule, alerts: readonly ArmorAlert[]): boolean {
  if (!alerts.length) return false;
  for (const alert of alerts) {
    if (ALERT_TO_MODULE_MAP[alert.code] === mod.id) {
      return true;
    }
  }
  return false;
}

/** Resolves any alert or module into a precision deep-link target (including exact settings searchId). */
export function resolveSafetyTarget(input: {
  route?: string;
  moduleId?: string;
  alertCode?: string;
  evidence?: string;
  status?: string;
}): SafetyNavigationTarget | null {
  const { route = "", moduleId = "", alertCode = "", evidence = "", status = "" } = input;

  // 1. Alert-specific precision targets
  switch (alertCode) {
    case "hosting_exit_blocked":
      return {
        kind: "settings",
        section: "network",
        searchId: "network.blockHostingAsn",
        label: "网络与代理",
        legacyRoute: "proxy",
      };
    case "exit_policy_mismatch":
    case "exit_ip_drifted":
    case "exit_country_flipped":
      return {
        kind: "settings",
        section: "network",
        searchId: "network.exitProbe",
        label: "网络与代理",
        legacyRoute: "proxy",
      };
    case "unsupported_exit_region":
    case "high_risk_exit_ip":
    case "hosting_exit_ip":
      return {
        kind: "settings",
        section: "network",
        searchId: "network.proxy",
        label: "网络与代理",
        legacyRoute: "proxy",
      };
    case "anthropic_api_direct_host_ip":
      return {
        kind: "settings",
        section: "providers",
        searchId: "providers.custom",
        label: "模型供应商",
        legacyRoute: "providers",
      };
    case "mainland_timezone":
    case "missing_timezone":
      return {
        kind: "settings",
        section: "region",
        searchId: "region.timezone",
        label: "语言与时区",
        legacyRoute: "region",
      };
    case "timezone_exit_mismatch":
      return {
        kind: "settings",
        section: "region",
        searchId: "region.autoTimezone",
        label: "语言与时区",
        legacyRoute: "region",
      };
    case "browser_settings_mismatch":
      return {
        kind: "settings",
        section: "region",
        searchId: "region.browserLanguage",
        label: "语言与时区",
        legacyRoute: "region",
      };
    case "git_identity_leak":
      return {
        kind: "settings",
        section: "network",
        searchId: "network.gitIdentity",
        label: "虚拟 Git 身份",
        legacyRoute: "projects",
      };
    case "git_secret_leak":
      return {
        kind: "projects",
        label: "项目授权",
        legacyRoute: "projects",
      };
    case "shared_exit_accounts":
    case "high_concurrent_sessions":
    case "impossible_travel_risk":
    case "account_exit_conflict":
    case "banned_exit_tainted":
    case "dedicated_exit_revoked":
      return {
        kind: "accounts",
        label: "Claude 账号",
        legacyRoute: "accounts",
      };
    case "protocol_isolation_fault":
    case "dns_leak_fault":
    case "filesystem_boundary_fault":
    case "custom_anthropic_base_url":
    case "browser_leak_or_automation":
    case "browser_bare_baseline_leak":
    case "vm_clock_skew":
    case "localtime_is_symlink":
    case "wake_recheck_failed":
    case "guest_env_leaked":
      return {
        kind: "checks",
        label: "查看实测",
        legacyRoute: "safety",
      };
    default:
      break;
  }

  // 2. Module-specific precision targets
  switch (moduleId) {
    case "exit_purity":
      return {
        kind: "settings",
        section: "network",
        searchId: "network.proxy",
        label: "网络与代理",
        legacyRoute: "proxy",
      };
    case "timezone_locale":
      return {
        kind: "settings",
        section: "region",
        searchId: "region.autoTimezone",
        label: "语言与时区",
        legacyRoute: "region",
      };
    case "display_hardware":
      return {
        kind: "settings",
        section: "general",
        searchId: "general.lockStandardResolution",
        label: "通用设置",
        legacyRoute: "general",
      };
    case "browser_stealth":
      if (status === "warning" && /时区|语言/.test(evidence)) {
        return {
          kind: "settings",
          section: "region",
          searchId: "region.browserLanguage",
          label: "语言与时区",
          legacyRoute: "region",
        };
      }
      return {
        kind: "settings",
        section: "browser",
        searchId: "browser.about",
        label: "浏览器设置",
        legacyRoute: "browser",
      };
    case "project_guard":
      return {
        kind: "projects",
        label: "项目授权",
        legacyRoute: "projects",
      };
    case "account_exit_escort":
    case "account_container":
      return {
        kind: "accounts",
        label: "Claude 账号",
        legacyRoute: "accounts",
      };
    case "airlock_protocol":
    case "dns_zero_leak":
    case "host_sanitization":
      return {
        kind: "checks",
        label: "查看实测",
        legacyRoute: "safety",
      };
    default:
      break;
  }

  // 3. Generic route fallback
  switch (route) {
    case "proxy":
      return {
        kind: "settings",
        section: "network",
        searchId: "network.proxy",
        label: "网络与代理",
        legacyRoute: "proxy",
      };
    case "providers":
      return {
        kind: "settings",
        section: "providers",
        searchId: "providers.custom",
        label: "模型供应商",
        legacyRoute: "providers",
      };
    case "browser":
      return {
        kind: "settings",
        section: "browser",
        searchId: "browser.about",
        label: "浏览器设置",
        legacyRoute: "browser",
      };
    case "accounts":
      return {
        kind: "accounts",
        label: "Claude 账号",
        legacyRoute: "accounts",
      };
    case "projects":
      return {
        kind: "projects",
        label: "项目授权",
        legacyRoute: "projects",
      };
    case "general":
      return {
        kind: "settings",
        section: "general",
        label: "通用设置",
        legacyRoute: "general",
      };
    case "region":
    case "settings":
      return {
        kind: "settings",
        section: "region",
        label: "语言与时区",
        legacyRoute: "region",
      };
    case "safety":
      return {
        kind: "checks",
        label: "查看实测",
        legacyRoute: "safety",
      };
    default:
      return null;
  }
}

/** Derives calm, score-free Apple-style safety status copy shared by TopBar pill and Safety Center Hero. */
export function deriveSafetyOverviewState(report: ArmorReport): SafetyOverviewState {
  const allModules = [...(report.upgrade_modules ?? []), ...(report.base_modules ?? [])];
  const alerts = report.active_alerts ?? [];
  let guardedCount = 0;
  let applicableCount = 0;
  let pendingVerifyCount = 0;
  let uncoveredActionableCount = 0;

  for (const mod of allModules) {
    if (isModuleNotApplicable(mod)) continue;
    applicableCount += 1;
    if (isModuleGuarded(mod)) {
      guardedCount += 1;
    } else {
      if (isBasePendingVerification(mod)) {
        pendingVerifyCount += 1;
      }
      if (!isModuleCoveredByAlert(mod, alerts)) {
        uncoveredActionableCount += 1;
      }
    }
  }

  const highAlerts = alerts.filter((a) => a.severity === "high");
  const warningAlerts = alerts.filter((a) => a.severity !== "high");
  const highAlertCount = highAlerts.length;
  const hostingBlocked = alerts.some((a) => a.code === "hosting_exit_blocked");
  const actionableCount = Math.max(0, applicableCount - guardedCount);
  const totalSuggestions = warningAlerts.length + uncoveredActionableCount;

  if (hostingBlocked) {
    return {
      tone: "danger",
      pillLabel: "外网已拦截",
      pillAriaLabel: "安全状态：外网已拦截",
      statusBadge: "已拦截",
      headline: "当前机房出口已被拦截",
      subline: "可关闭拦截或切换原生 / 住宅节点",
      guardedCount,
      applicableCount,
      actionableCount,
      highAlertCount,
      pendingVerifyCount,
    };
  }

  if (report.tier === "degraded" || highAlertCount > 0) {
    const label = highAlertCount > 1 ? `${highAlertCount} 项异常` : "需处理";
    return {
      tone: "danger",
      pillLabel: label,
      pillAriaLabel: `安全状态：${label}`,
      statusBadge: "需处理",
      headline: highAlertCount > 0 ? `发现 ${highAlertCount} 项安全异常` : "隔离防线异常",
      subline: "请先处理下方异常项",
      guardedCount,
      applicableCount,
      actionableCount,
      highAlertCount,
      pendingVerifyCount,
    };
  }

  if (pendingVerifyCount > 0) {
    return {
      tone: "warning",
      pillLabel: "待实测",
      pillAriaLabel: "安全状态：待实测",
      statusBadge: "待实测",
      headline: "等待安全实测",
      subline: "运行一次实测即可完成核验",
      guardedCount,
      applicableCount,
      actionableCount,
      highAlertCount: 0,
      pendingVerifyCount,
    };
  }

  if (actionableCount === 0 && alerts.length === 0) {
    return {
      tone: "ok",
      pillLabel: "已守护",
      pillAriaLabel: "安全状态：已守护",
      statusBadge: "全部就位",
      headline: "安全防线全部就位",
      subline: applicableCount > 0 ? `全部 ${guardedCount} 项防线已生效` : "当前隔离环境运行正常",
      guardedCount,
      applicableCount,
      actionableCount: 0,
      highAlertCount: 0,
      pendingVerifyCount: 0,
    };
  }

  const suggestionBadgeCount = Math.max(1, totalSuggestions);
  return {
    tone: "idle",
    pillLabel: `${suggestionBadgeCount} 项建议`,
    pillAriaLabel: `安全状态：${suggestionBadgeCount} 项建议`,
    statusBadge: "运行正常",
    headline: "核心防线运行正常",
    subline: `另有 ${suggestionBadgeCount} 项可优化`,
    guardedCount,
    applicableCount,
    actionableCount,
    highAlertCount: 0,
    pendingVerifyCount: 0,
  };
}
