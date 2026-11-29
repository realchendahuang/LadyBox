import type { EnvironmentResources } from "../../resources";
import type { NetworkStateResult } from "../../safety-state";
import type { SetupProgressDetails } from "../../setup-progress";
import type { WorkbenchStatus } from "../../types/workbench";

/**
 * Canonical 8-state visual lifecycle of the Lady Box glass terrarium.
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
  caption: string;
  auraColor: string;
  quote: string;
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
    label: "贴玻璃探头",
    shortLabel: "探头",
    headline: "大小姐正贴着玻璃好奇地看着你",
    caption: "透明玻璃墙既隔绝本机隐私，又让每一次互动都清澈安心。",
    auraColor: "#d97757",
    quote: "贴近玻璃看看你～今天的灵感准备好递进来了吗？",
  },
  greeting: {
    id: "greeting",
    label: "元气打招呼",
    shortLabel: "打招呼",
    headline: "大小姐向你元气挥手问好",
    caption: "蜡封信件已经握在手里，随时陪你开始下一段编码旅程。",
    auraColor: "#d97757",
    quote: "嗨！我在这里安安稳稳等着呢，随时可以开工～",
  },
  thinking: {
    id: "thinking",
    label: "托腮灵光",
    shortLabel: "思考",
    headline: "大小姐正在托腮推演思路",
    caption: "先把复杂系统的边界理清，再落笔写下克制优雅的方案。",
    auraColor: "#6a9bcc",
    quote: "嗯……让我想想最优解，灵光马上就亮起来啦！",
  },
  tea_break: {
    id: "tea_break",
    label: "午后红茶",
    shortLabel: "喝茶",
    headline: "盒内茶香袅袅，小憩片刻",
    caption: "工作间隙喝口热茶、吃块马卡龙，让节奏保持从容稳健。",
    auraColor: "#c6613f",
    quote: "呼——先喝口小雏菊热茶歇一歇，代码跑不掉的～",
  },
  reading: {
    id: "reading",
    label: "抱书研读",
    shortLabel: "读书",
    headline: "大小姐正翻阅案头典籍",
    caption: "安静查阅架构笔记与规范文档，随时为你梳理上下文。",
    auraColor: "#629987",
    quote: "沙沙翻过一页笔记，有什么想一起研究的都可以问我。",
  },
  celebrating: {
    id: "celebrating",
    label: "开心欢呼",
    shortLabel: "欢呼",
    headline: "太棒啦！大小姐为你举信欢呼",
    caption: "每一次绿灯验收与稳妥交付，都值得撒一把暖色小花瓣。",
    auraColor: "#d97757",
    quote: "叮咚——达成小成就！大小姐心情值 +100，给你撒花～",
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
  caption: string;
  /** Short affectionate whisper displayed inside the sidebar live companion card and status bar. */
  companionWhisper: string;
  /** Ambient aura color used by the SVG glass dome and capsule glow. */
  auraColor: string;
  /** Secondary highlight tint for particles and indicator LEDs. */
  accentColor: string;
  /** Whether the external network airlock valve is currently open. */
  valveOpen: boolean;
  /** Whether the security scanner beam is actively sweeping the airlock. */
  scanning: boolean;
  /** Interactive speech bubbles shown when the user taps the glass dome. */
  tapQuotes: readonly string[];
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
    label: "底座待检修",
    shortLabel: "待恢复",
    tone: "danger",
    headline: "盒子底座需要检修",
    caption: "你的 userdata 磁盘与项目数据仍在原地，修复或切换目录后即可继续。",
    companionWhisper: "信件都在，帮我修修底座吧…",
    auraColor: "#bf4d43",
    accentColor: "#d97757",
    valveOpen: false,
    scanning: false,
    tapQuotes: [
      "别慌，信件和 userdata 都在盒底好好收着呢！",
      "帮我检修一下存储底座，马上就能继续一起写代码。",
      "外网气闸已自动关闭，恢复期间绝对安全。",
    ],
  },
  installing: {
    id: "installing",
    label: "正在布置小屋",
    shortLabel: "安装中",
    tone: "accent",
    headline: "正在组装专属 Debian 13 保护盒",
    caption: "正在拉取并校验官方镜像、准备独立 userdata 持久化磁盘与工具链。",
    companionWhisper: "正在叮叮当当拼装玻璃盒…",
    auraColor: "#6a9bcc",
    accentColor: "#d97757",
    valveOpen: false,
    scanning: true,
    tapQuotes: [
      "镜像做完 SHA-512 校验就搬进来啦，再等我一下下～",
      "Node 24、Python、Docker 和 Claude Code 都正在打包进盒子！",
      "第一次布置好后，以后每次唤醒都会很快哦。",
    ],
  },
  booting: {
    id: "booting",
    label: "正在唤醒 / 过渡",
    shortLabel: "处理中",
    tone: "warm",
    headline: "正在切换盒子运行状态",
    caption: "客机内核、代理通道与桌面服务正在同步就绪。",
    companionWhisper: "伸个懒腰，小台灯马上亮啦～",
    auraColor: "#d97757",
    accentColor: "#c6613f",
    valveOpen: false,
    scanning: true,
    tapQuotes: [
      "伸个懒腰，小台灯马上点亮～",
      "正在接通 Mihomo 代理隧道，绝不走宿主机直连。",
      "稍等片刻，马上把书桌收拾妥当。",
    ],
  },
  sleeping: {
    id: "sleeping",
    label: "盒内休眠中",
    shortLabel: "休眠",
    tone: "neutral",
    headline: "大小姐在盒子里安稳休眠",
    caption: "环境已停止，不占用本机 CPU 与内存；所有登录态与工具保留在 userdata 磁盘中。",
    companionWhisper: "Zzz… 点一下叫醒我吧",
    auraColor: "#9c9a92",
    accentColor: "#d97757",
    valveOpen: false,
    scanning: false,
    tapQuotes: [
      "Zzz… 点一下「唤醒盒子」我立刻起来干活！",
      "休眠时不吃内存，你的会话和配置都好好存在盒底。",
      "先确认好代理出口，随时可以叫醒我哦～",
    ],
  },
  checking: {
    id: "checking",
    label: "网络安检中",
    shortLabel: "安检中",
    tone: "warning",
    headline: "正在核验代理出口与防泄漏门禁",
    caption: "Safety Gate 正在逐项检查 DNS、代理出口与隔离边界，通过前外网保持锁闭。",
    companionWhisper: "绿色扫描中，守好安全门禁…",
    auraColor: "#629987",
    accentColor: "#d97757",
    valveOpen: false,
    scanning: true,
    tapQuotes: [
      "绿色扫描线扫过啦，正在确认出口 IP 和 DNS 不泄漏～",
      "安检没全部亮绿灯前，气闸阀是不会打开的哦。",
      "这是为了更好地保护我们的相遇，多检查一遍更安心！",
    ],
  },
  locked: {
    id: "locked",
    label: "气闸锁闭保护",
    shortLabel: "已断网",
    tone: "warning",
    headline: "外网气闸已锁闭 · 绝对离线保护中",
    caption: "关键安检未通过或你手动暂停了外网；盒内绝不会回退到宿主机直连。",
    companionWhisper: "喝口热茶等你，绝不偷偷直连～",
    auraColor: "#c6613f",
    accentColor: "#bf4d43",
    valveOpen: false,
    scanning: false,
    tapQuotes: [
      "先喝口热茶等等～ 代理未就绪前绝不偷偷直连。",
      "外网气闸锁得严严实实，不用担心 IP 串线哦。",
      "调整好代理节点后，点右侧「重新安检」就能放行。",
    ],
  },
  overloaded: {
    id: "overloaded",
    label: "算力全速运转",
    shortLabel: "高负载",
    tone: "danger",
    headline: "算力拉满！大小姐正在全力赶工",
    caption: "检测到客机或宿主机 CPU / 内存压力较高，必要时可在底座调整分配上限。",
    companionWhisper: "扇风赶工中！火力全开啦～",
    auraColor: "#c6613f",
    accentColor: "#bf4d43",
    valveOpen: true,
    scanning: false,
    tapQuotes: [
      "呼——编译和推理同时跑起来啦，散热小扇子全速中！",
      "内存水位有点紧张，如果卡顿可以点底部底座给我加点内存哦。",
      "再撑一下，马上就把这轮任务搞定！",
    ],
  },
  working: {
    id: "working",
    label: "专注写代码中",
    shortLabel: "工作中",
    tone: "accent",
    headline: "大小姐正在盒内专注编写代码",
    caption: "仅能访问左侧递信口授权的项目目录，宿主机密钥与隐私文件被玻璃墙隔绝。",
    companionWhisper: "戴上耳机，认真帮你写代码中～",
    auraColor: "#d97757",
    accentColor: "#6a9bcc",
    valveOpen: true,
    scanning: false,
    tapQuotes: [
      "代码敲得正顺手，改动都乖乖待在授权项目文件夹里！",
      "放心，宿主机的 SSH 密钥和浏览器我都碰不到哦。",
      "需要预览网页的话，直接唤出隔离浏览器抽屉就行啦。",
    ],
  },
  ready_idle: {
    id: "ready_idle",
    label: "盒内安稳待命",
    shortLabel: "已就绪",
    tone: "success",
    headline: "玻璃盒一切安好，等你下达指令",
    caption: "隔离客机、代理出口与安全门禁全部绿灯就绪，随时可开启新对话或终端。",
    companionWhisper: "盒子暖烘烘的，随时等你开工～",
    auraColor: "#629987",
    accentColor: "#d97757",
    valveOpen: true,
    scanning: false,
    tapQuotes: [
      "代理出口和隔离墙都稳稳的，今天想一起做什么？",
      "把 Claude 大小姐装进盒子，是为了更好地保护我们的相遇～",
      "左侧递信口塞进项目文件夹，我们随时就能开工！",
    ],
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
}

export interface DerivedBoxState {
  mood: LadyBoxMood;
  meta: LadyBoxMoodMeta;
  /** Short human-readable runtime context line (e.g. exit region or job message). */
  subtitle: string;
  /** Whether the VM is currently powered on. */
  running: boolean;
  /** Whether a lifecycle job is in progress. */
  busy: boolean;
  /** CPU percentage (0-100) if available. */
  cpuPercent: number | null;
  /** Guest memory usage percentage (0-100) if available. */
  memoryPercent: number | null;
  /** Formatted memory usage summary like "3.4 / 8.0 GiB". */
  memorySummary: string;
  /** Pass count of critical safety checks. */
  criticalChecksPassed: number;
  criticalChecksTotal: number;
  /** Privacy-safe exit region label (no raw IP by default). */
  exitRegionLabel: string;
  /** Full exit label including IP when available. */
  exitDetailLabel: string;
}

function formatGiB(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  return `${(bytes / 1073741824).toFixed(1)} GiB`;
}

/**
 * Pure priority state machine translating live workbench, safety, and VM telemetry
 * into a single visual mood for the Lady Box terrarium.
 */
export function deriveBoxState({
  status,
  network,
  resources,
  setupProgress,
  activeTerminalCount = 0,
  activeSessionCount = 0,
  setupProxy = false,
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
  let memorySummary = "—";
  if (obs?.guest && obs.guest.total_bytes > 0) {
    const usedBytes = Math.max(0, obs.guest.total_bytes - obs.guest.available_bytes);
    memoryPercent = Math.max(
      0,
      Math.min(100, Math.round((usedBytes / obs.guest.total_bytes) * 100)),
    );
    memorySummary = `${formatGiB(usedBytes)} / ${formatGiB(obs.guest.total_bytes)}`;
  } else if (typeof resources?.configured_memory_bytes === "number") {
    memorySummary = `已配 ${formatGiB(resources.configured_memory_bytes)}`;
  } else if (typeof resources?.memory_gib === "number") {
    memorySummary = `已配 ${resources.memory_gib.toFixed(1)} GiB`;
  }

  const criticalChecks = (status?.safety?.report?.checks ?? []).filter((c) => c.critical);
  const criticalChecksPassed = criticalChecks.filter((c) => c.state === "passed").length;
  const criticalChecksTotal = criticalChecks.length;

  const exitRegionParts = [status?.location?.country, status?.location?.city].filter(Boolean);
  const exitRegionLabel = status?.network_error
    ? "出口待确认"
    : exitRegionParts.length
      ? exitRegionParts.join(" · ")
      : network.mode === "open"
        ? "代理出口已就绪"
        : setupProxy
          ? "待配置代理"
          : "未连外网";

  const ip = status?.safety?.exit_ip || status?.location?.ip;
  const exitDetailLabel = status?.network_error
    ? "出口待确认"
    : [ip, ...exitRegionParts].filter(Boolean).join(" · ") || exitRegionLabel;

  let mood: LadyBoxMood;
  if (storageRecovery || (!setupProgress && !busy && Boolean(status?.job?.error) && !running)) {
    mood = "recovery";
  } else if (setupProgress) {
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

  const meta = LADY_BOX_MOODS[mood];

  let subtitle = meta.caption;
  if (mood === "booting" && status?.job?.message) {
    subtitle = status.job.message;
  } else if (mood === "recovery" && (status?.storage_recovery?.error || status?.job?.error)) {
    subtitle = status.storage_recovery?.error || status.job?.error || meta.caption;
  } else if (mood === "installing" && status?.job?.message) {
    subtitle = status.job.message;
  } else if (mood === "locked" && status?.environment_update_required) {
    subtitle = "客机组件有可用更新，更新完成后即可恢复完整桌面连接。";
  } else if (mood === "sleeping" && setupProxy) {
    subtitle = "先导入代理配置，再一键唤醒玻璃盒，为 Claude 准备隔离工作区。";
  }

  return {
    mood,
    meta,
    subtitle,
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

const COMBO_TAP_QUOTES: readonly string[] = [
  "哎呀，再敲玻璃罩都要留下指印啦～快带我一起写代码嘛 ✨",
  "好啦好啦知道你在看我！今天的灵感火花就交给我吧～",
  "叮咚叮咚——连敲成就解锁！大小姐心情值 +100 🌼",
];

/** Pick a contextual speech bubble quote when the user taps the glass capsule. */
export function pickTapQuote(
  mood: LadyBoxMood,
  tapCount: number,
  context: {
    exitRegion?: string;
    projectCount?: number;
    latencyLabel?: string;
  } = {},
): string {
  // Playful easter egg every 5th consecutive tap
  if (tapCount > 0 && (tapCount + 1) % 5 === 0) {
    const comboIndex = (Math.floor((tapCount + 1) / 5) - 1) % COMBO_TAP_QUOTES.length;
    return COMBO_TAP_QUOTES[comboIndex] ?? COMBO_TAP_QUOTES[0] ?? "";
  }
  const quotes = LADY_BOX_MOODS[mood].tapQuotes;
  if (mood === "ready_idle" || mood === "working") {
    const dynamicQuotes: string[] = [];
    if (context.exitRegion && context.exitRegion !== "未连外网") {
      const lat = context.latencyLabel ? `（${context.latencyLabel}）` : "";
      dynamicQuotes.push(`当前出口走 ${context.exitRegion}${lat}，通道稳稳的～`);
    }
    if (typeof context.projectCount === "number" && context.projectCount > 0) {
      dynamicQuotes.push(
        `左侧递信口已接入 ${context.projectCount} 个授权项目，宿主机其他目录我都看不见哦。`,
      );
    }
    const merged = [...dynamicQuotes, ...quotes];
    return merged[tapCount % merged.length] ?? quotes[0] ?? "";
  }
  return quotes[tapCount % quotes.length] ?? quotes[0] ?? "";
}
