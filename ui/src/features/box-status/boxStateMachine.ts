import type { EnvironmentResources } from "../../resources";
import type { NetworkStateResult } from "../../safety-state";
import type { SetupProgressDetails } from "../../setup-progress";
import type { WorkbenchStatus } from "../../types/workbench";

/**
 * Canonical 9-state visual lifecycle of the LadyBox glass terrarium.
 * Ordered by priority from critical recovery down to serene ready idle.
 */
export type LadyBoxMood =
  | "recovery"
  | "installing"
  | "booting"
  | "sleeping"
  | "checking"
  | "locked"
  | "overloaded"
  | "working"
  | "ready_idle";

/** Interactive & everyday animated poses showcased when tapping or auditioning the glass capsule. */
export type LadyBoxPlayfulPose =
  | "peeking"
  | "greeting"
  | "thinking"
  | "tea_break"
  | "reading"
  | "celebrating";

/** Unified sprite identifier spanning all 9 live moods and 6 interactive poses. */
export type LadyBoxSpriteId = LadyBoxMood | LadyBoxPlayfulPose;

export interface LadyBoxPlayfulMeta {
  id: LadyBoxPlayfulPose;
  label: string;
  shortLabel: string;
  headline: string;
  auraColor: string;
}

export const LADY_BOX_PLAYFUL_ORDER: readonly LadyBoxPlayfulPose[] = [
  "peeking",
  "greeting",
  "thinking",
  "tea_break",
  "reading",
  "celebrating",
] as const;

export const LADY_BOX_PLAYFUL_META: Record<LadyBoxPlayfulPose, LadyBoxPlayfulMeta> = {
  peeking: {
    id: "peeking",
    label: "待命观察",
    shortLabel: "待命",
    headline: "隔离环境已就绪",
    auraColor: "var(--tone-accent)",
  },
  greeting: {
    id: "greeting",
    label: "欢迎待命",
    shortLabel: "就绪",
    headline: "欢迎使用 LadyBox",
    auraColor: "var(--tone-accent)",
  },
  thinking: {
    id: "thinking",
    label: "分析思考",
    shortLabel: "思考",
    headline: "正在分析上下文",
    auraColor: "var(--tone-ai)",
  },
  tea_break: {
    id: "tea_break",
    label: "空闲休整",
    shortLabel: "休整",
    headline: "当前暂无进行中的任务",
    auraColor: "var(--tone-ink-muted)",
  },
  reading: {
    id: "reading",
    label: "查阅文档",
    shortLabel: "查阅",
    headline: "正在查阅项目资料",
    auraColor: "var(--tone-success)",
  },
  celebrating: {
    id: "celebrating",
    label: "任务完成",
    shortLabel: "完成",
    headline: "任务已完成",
    auraColor: "var(--tone-success)",
  },
};

export function isPlayfulPose(id: LadyBoxSpriteId): id is LadyBoxPlayfulPose {
  return id in LADY_BOX_PLAYFUL_META;
}

/** Pick an interactive animated pose sequence when tapping the glass dome. */
export function pickTapPose(tapNumber: number): LadyBoxPlayfulPose {
  if (tapNumber > 0 && tapNumber % 5 === 0) return "celebrating";
  const cycle: readonly LadyBoxPlayfulPose[] = [
    "peeking",
    "greeting",
    "thinking",
    "tea_break",
    "reading",
  ];
  return cycle[Math.max(0, tapNumber - 1) % cycle.length] ?? "greeting";
}

export type BoxMoodTone = "neutral" | "warm" | "success" | "warning" | "danger" | "accent";

export interface LadyBoxMoodMeta {
  id: LadyBoxMood;
  label: string;
  shortLabel: string;
  tone: BoxMoodTone;
  headline: string;
  /** Ambient aura color used by the SVG glass dome and capsule glow. */
  auraColor: string;
  /** Secondary highlight tint for particles and indicator LEDs. */
  accentColor: string;
  /** Whether the external network airlock valve is currently open. */
  valveOpen: boolean;
  /** Whether the security scanner beam is actively sweeping the airlock. */
  scanning: boolean;
}

export const LADY_BOX_MOOD_ORDER: readonly LadyBoxMood[] = [
  "ready_idle",
  "working",
  "sleeping",
  "booting",
  "installing",
  "checking",
  "locked",
  "overloaded",
  "recovery",
] as const;

export const LADY_BOX_MOODS: Record<LadyBoxMood, LadyBoxMoodMeta> = {
  recovery: {
    id: "recovery",
    label: "存储需修复",
    shortLabel: "需修复",
    tone: "danger",
    headline: "环境存储目录需要修复",
    auraColor: "var(--tone-danger)",
    accentColor: "var(--tone-danger-ink)",
    valveOpen: false,
    scanning: false,
  },
  installing: {
    id: "installing",
    label: "正在安装环境",
    shortLabel: "安装中",
    tone: "accent",
    headline: "正在准备 Debian 13 隔离环境",
    auraColor: "var(--tone-accent)",
    accentColor: "var(--tone-accent-hover)",
    valveOpen: false,
    scanning: true,
  },
  booting: {
    id: "booting",
    label: "正在启动",
    shortLabel: "处理中",
    tone: "warm",
    headline: "正在切换隔离环境运行状态",
    auraColor: "var(--tone-accent)",
    accentColor: "var(--tone-accent-hover)",
    valveOpen: false,
    scanning: true,
  },
  sleeping: {
    id: "sleeping",
    label: "未启动",
    shortLabel: "未启动",
    tone: "neutral",
    headline: "隔离环境未启动",
    auraColor: "var(--tone-ink-muted)",
    accentColor: "var(--tone-ink-faint)",
    valveOpen: false,
    scanning: false,
  },
  checking: {
    id: "checking",
    label: "网络检查中",
    shortLabel: "检查中",
    tone: "warning",
    headline: "正在检查代理出口与防泄露策略",
    auraColor: "var(--tone-accent)",
    accentColor: "var(--tone-success)",
    valveOpen: false,
    scanning: true,
  },
  locked: {
    id: "locked",
    label: "已离线保护",
    shortLabel: "已离线",
    tone: "warning",
    headline: "外网已关闭 · 离线保护中",
    auraColor: "var(--tone-warning)",
    accentColor: "var(--tone-danger)",
    valveOpen: false,
    scanning: false,
  },
  overloaded: {
    id: "overloaded",
    label: "高负载运行",
    shortLabel: "高负载",
    tone: "danger",
    headline: "隔离环境负载较高",
    auraColor: "var(--tone-danger)",
    accentColor: "var(--tone-warning)",
    valveOpen: true,
    scanning: false,
  },
  working: {
    id: "working",
    label: "正在运行任务",
    shortLabel: "工作中",
    tone: "accent",
    headline: "隔离环境正在运行",
    auraColor: "var(--tone-accent)",
    accentColor: "var(--tone-success)",
    valveOpen: true,
    scanning: false,
  },
  ready_idle: {
    id: "ready_idle",
    label: "环境已就绪",
    shortLabel: "已就绪",
    tone: "success",
    headline: "隔离环境已就绪",
    auraColor: "var(--tone-success)",
    accentColor: "var(--tone-accent)",
    valveOpen: true,
    scanning: false,
  },
};

export interface BoxMoodInput {
  status: WorkbenchStatus | null | undefined;
  network: NetworkStateResult;
  resources?: EnvironmentResources | null;
  setupProgress?: SetupProgressDetails | null;
  activeTerminalCount?: number;
  activeSessionCount?: number;
  setupProxy?: boolean;
  customProviderActive?: boolean;
  activeProviderName?: string;
  activeProviderModel?: string;
}

export interface DerivedBoxState {
  mood: LadyBoxMood;
  meta: LadyBoxMoodMeta;
  /** Whether the VM is currently powered on. */
  running: boolean;
  /** Whether a lifecycle job is in progress. */
  busy: boolean;
  /** CPU percentage (0-100) if available. */
  cpuPercent: number | null;
  /** Guest memory usage percentage (0-100) if available. */
  memoryPercent: number | null;
  /** Formatted memory usage summary like "3.4 / 8.0 GB", or "" when unavailable. */
  memorySummary: string;
  /** Pass count of critical safety checks. */
  criticalChecksPassed: number;
  criticalChecksTotal: number;
  /** Privacy-safe exit region label (no raw IP by default). */
  exitRegionLabel: string;
  /** Full exit label including IP when available. */
  exitDetailLabel: string;
}

function formatGB(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  return `${(bytes / 1073741824).toFixed(1)} GB`;
}

/**
 * Pure priority state machine translating live workbench, safety, and VM telemetry
 * into a single visual mood for the LadyBox terrarium.
 */
export function deriveBoxState({
  status,
  network,
  resources,
  setupProgress,
  activeTerminalCount = 0,
  activeSessionCount = 0,
  setupProxy = false,
  customProviderActive = false,
  activeProviderName = "",
}: BoxMoodInput): DerivedBoxState {
  const running = Boolean(status?.vm_running);
  const busy = Boolean(status?.job?.running);
  const storageRecovery = Boolean(status?.storage_recovery?.required);
  const obs = resources?.observation;

  const cpuPercent =
    typeof obs?.cpu_percent === "number" && Number.isFinite(obs.cpu_percent)
      ? Math.max(0, Math.min(100, Math.round(obs.cpu_percent)))
      : null;

  let memoryPercent: number | null = null;
  let memorySummary = "";
  const configuredMemBytes =
    typeof resources?.configured_memory_bytes === "number" && resources.configured_memory_bytes > 0
      ? resources.configured_memory_bytes
      : null;
  if (obs?.guest && obs.guest.total_bytes > 0) {
    const usedBytes = Math.max(0, obs.guest.total_bytes - obs.guest.available_bytes);
    const ballooned = Boolean(
      configuredMemBytes !== null &&
        configuredMemBytes - obs.guest.total_bytes >= 256 * 1024 * 1024,
    );
    const memCapBytes =
      configuredMemBytes !== null && configuredMemBytes > obs.guest.total_bytes
        ? configuredMemBytes
        : obs.guest.total_bytes;
    memoryPercent = Math.max(0, Math.min(100, Math.round((usedBytes / memCapBytes) * 100)));
    memorySummary =
      ballooned && configuredMemBytes !== null
        ? `${formatGB(usedBytes)} / 上限 ${formatGB(configuredMemBytes)}（弹性池 ${formatGB(obs.guest.total_bytes)}）`
        : `${formatGB(usedBytes)} / ${formatGB(memCapBytes)}`;
  } else if (configuredMemBytes !== null) {
    const formatted = formatGB(configuredMemBytes);
    if (formatted) memorySummary = `已配 ${formatted}`;
  } else if (typeof resources?.memory_gib === "number") {
    memorySummary = `已配 ${resources.memory_gib.toFixed(1)} GB`;
  }

  const criticalChecks = (status?.safety?.report?.checks ?? []).filter((c) => c.critical);
  const criticalChecksPassed = criticalChecks.filter((c) => c.state === "passed").length;
  const criticalChecksTotal = criticalChecks.length;

  const exitRegionParts = [status?.location?.country, status?.location?.city].filter(Boolean);
  const exitRegionLabel = status?.network_error
    ? "出口待确认"
    : setupProxy && customProviderActive
      ? activeProviderName
        ? `安全桥接 · ${activeProviderName}`
        : "自定义供应商桥接"
      : exitRegionParts.length
        ? exitRegionParts.join(" · ")
        : network.mode === "open"
          ? "代理出口已就绪"
          : setupProxy
            ? "未配置代理（离线）"
            : "未连外网";

  const ip = status?.safety?.exit_ip || status?.location?.ip;
  const exitDetailLabel = status?.network_error
    ? "出口待确认"
    : [ip, ...exitRegionParts].filter(Boolean).join(" · ") || exitRegionLabel;

  let mood: LadyBoxMood;
  if (storageRecovery || (!busy && Boolean(status?.job?.error) && !running)) {
    mood = "recovery";
  } else if (setupProgress && busy) {
    mood = "installing";
  } else if (busy) {
    mood = "booting";
  } else if (!running) {
    mood = "sleeping";
  } else if (network.mode === "checking") {
    mood = "checking";
  } else if (network.mode !== "open" || !status?.ready) {
    mood = "locked";
  } else if (
    obs?.pressure ||
    obs?.host_pressure ||
    (cpuPercent !== null && cpuPercent >= 85) ||
    (memoryPercent !== null && memoryPercent >= 88)
  ) {
    mood = "overloaded";
  } else if (activeSessionCount > 0 || activeTerminalCount > 0) {
    mood = "working";
  } else {
    mood = "ready_idle";
  }

  const baseMeta = LADY_BOX_MOODS[mood];
  const meta =
    mood === "recovery" && !storageRecovery && setupProgress
      ? {
          ...baseMeta,
          label: "安装未完成",
          shortLabel: "安装中断",
          headline: "环境安装未完成",
        }
      : mood === "recovery" && !storageRecovery
        ? {
            ...baseMeta,
            label: "启动未完成",
            shortLabel: "需处理",
            headline: "隔离环境未能完成启动",
          }
        : mood === "locked" && setupProxy && customProviderActive
          ? {
              ...baseMeta,
              label: "桥接运行中",
              shortLabel: "桥接运行",
              tone: "success" as const,
              headline: activeProviderName
                ? `自定义模型桥接运行中 · ${activeProviderName}`
                : "自定义模型桥接运行中",
              auraColor: "var(--tone-success)",
            }
          : mood === "locked" && setupProxy
            ? {
                ...baseMeta,
                label: "离线运行中",
                shortLabel: "离线模式",
                tone: "neutral" as const,
                headline: "环境已就绪（离线模式）",
                auraColor: "var(--tone-accent)",
              }
            : mood === "booting" && status?.job?.kind === "restart"
              ? {
                  ...baseMeta,
                  label: "正在重启",
                  shortLabel: "重启中",
                  headline: "正在重启隔离环境",
                }
              : baseMeta;

  return {
    mood,
    meta,
    running,
    busy,
    cpuPercent,
    memoryPercent,
    memorySummary,
    criticalChecksPassed,
    criticalChecksTotal,
    exitRegionLabel,
    exitDetailLabel,
  };
}
