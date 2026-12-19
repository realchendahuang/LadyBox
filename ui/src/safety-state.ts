export type NetworkMode = "stopped" | "unknown" | "open" | "checking" | "closed";

export interface NetworkStateResult {
  mode: NetworkMode;
  label: string;
}

export interface SafetyStatusInput {
  vm_running?: boolean;
  safety?: {
    gate?: {
      mode?: string;
      until?: string;
    } | null;
  } | null;
}

export type ExitPolicy = ExitPolicyInput;

export interface ExitPolicyInput {
  mode?: string;
  scope?: string;
  ip?: string;
  country_code?: string;
  region?: string;
  city?: string;
}

export interface CanonicalExitPolicy {
  mode: string;
  scope: string;
  ip: string;
  country_code: string;
  region: string;
  city: string;
}

export interface SafetyCheckItem {
  id: string;
  title: string;
  state: "passed" | "failed" | string;
  critical?: boolean;
  checked_at?: string;
  evidence?: string;
  remedy?: string;
  [key: string]: unknown;
}

export interface SafetyReport {
  policy?: unknown;
  created_at?: string;
  checks?: SafetyCheckItem[];
  [key: string]: unknown;
}

export type SafetyReportInput = SafetyReport;

export interface SharedSafetyReport {
  policy: unknown;
  created_at: unknown;
  checks: unknown;
  scope: string;
}

export function isSafetyCheckMessage(message: unknown): boolean {
  return (
    typeof message === "string" &&
    /关键(?:检查|检测)(?:尚未|未|失败|证据不完整)|完成关键检查|外网(?:未放行|保持关闭)|浏览器配置检查未通过|唤醒复检|代理规则应用异常|出口漂移|时钟偏差/.test(
      message,
    )
  );
}

export interface NetworkStateOptions {
  wakeRecheckPending?: boolean;
}

export function networkState(
  status: SafetyStatusInput | null | undefined,
  now = Date.now(),
  options?: NetworkStateOptions,
): NetworkStateResult {
  if (!status?.vm_running) return { mode: "stopped", label: "环境已停止" };
  const gate = status.safety?.gate;
  if (options?.wakeRecheckPending && gate?.mode !== "closed" && gate?.mode !== "paused") {
    return { mode: "checking", label: "唤醒复检中" };
  }
  if (!gate) return { mode: "unknown", label: "外网状态待确认" };
  const until = Date.parse(gate.until ?? "");
  if (gate.mode === "open" && Number.isFinite(until) && until > now) {
    return { mode: "open", label: "外网已放行" };
  }
  if (gate.mode === "checking" && Number.isFinite(until) && until > now) {
    return { mode: "checking", label: "正在检查" };
  }
  if (gate.mode === "closed" || (Number.isFinite(until) && until <= now)) {
    return { mode: "closed", label: "外网已关闭" };
  }
  return { mode: "unknown", label: "外网状态待确认" };
}

export function canonicalExitPolicy(value: ExitPolicyInput = {}): CanonicalExitPolicy {
  return {
    mode: value.mode || "dynamic",
    scope: value.scope || "country",
    ip: (value.ip || "").trim(),
    country_code: (value.country_code || "").trim().toUpperCase(),
    region: (value.region || "").trim().replace(/\s+/g, " "),
    city: (value.city || "").trim().replace(/\s+/g, " "),
  };
}

const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
const IPV6_RE = /\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{0,4}\b/g;
const ASN_RE = /\bAS\d{2,}\b/gi;
const HOST_PATH_RE =
  /(?:\/Users\/[^/\s"'）),;]+|\/home\/[^/\s"'）),;]+|[A-Za-z]:\\Users\\[^\\\s"'）),;]+)/g;
const SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/gi;

export function redactSafetyText(value: string): string {
  if (!value) return value;
  return value
    .replace(SECRET_RE, "[redacted]")
    .replace(HOST_PATH_RE, "[path]")
    .replace(IPV4_RE, (ip) => (ip.startsWith("127.") || ip === "0.0.0.0" ? ip : "[ip]"))
    .replace(IPV6_RE, (ip) => (ip === "::1" ? ip : "[ip]"))
    .replace(ASN_RE, "[asn]");
}

function redactPolicyValue(policy: unknown): unknown {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return policy;
  const record = policy as Record<string, unknown>;
  if (typeof record.ip === "string" && record.ip.trim()) {
    return { ...record, ip: "[ip]" };
  }
  return record;
}

export function reportForSharing(report: SafetyReportInput): SharedSafetyReport {
  const checks = Array.isArray(report.checks)
    ? report.checks.map((check) => ({
        ...check,
        ...(typeof check.evidence === "string"
          ? { evidence: redactSafetyText(check.evidence) }
          : {}),
        ...(typeof check.remedy === "string" ? { remedy: redactSafetyText(check.remedy) } : {}),
      }))
    : report.checks;
  return {
    policy: redactPolicyValue(report.policy),
    created_at: report.created_at,
    checks,
    scope: "采样与运行时策略检查；不代表平台账号资格或完整虚拟化审计",
  };
}

export function isGuestLocalURL(value: string): boolean {
  if (value === "about:blank") return true;
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    );
  } catch {
    return false;
  }
}
