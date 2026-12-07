import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  Clock3,
  Compass,
  EyeOff,
  FolderLock,
  Globe2,
  Layers,
  LoaderCircle,
  type LucideIcon,
  Monitor,
  Play,
  Radar,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  UsersRound,
  Zap,
} from "lucide-react";
import { useAnimate, useMotionValue, useSpring, useTransform } from "motion/react";
import { Fragment, type MouseEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import { TONE_ICON_STROKE } from "../../components/tone";
import { Modal } from "../../modal";
import {
  AnimatePresence,
  MOTION_EASE,
  m,
  reducedMotionMode,
  useReducedMotionActive,
} from "../../motion";
import { BTN_SM_BASE, BTN_SM_PRIMARY, BTN_TEXT } from "../../panel-ui";
import { useAppearanceStore, useOverlayStore, useWorkbenchStore } from "../../stores";
import { selectSpriteImage } from "../box-status/boxAssets";
import { LADY_BOX_PROPS } from "../box-status/boxPropsAssets";
import { playBoxSound } from "../box-status/boxSound";
import { type LadyBoxSpriteId, pickTapPose } from "../box-status/boxStateMachine";
import {
  deriveSafetyOverviewState,
  isBasePendingVerification,
  isModuleCoveredByAlert,
  isModuleGuarded,
  isModuleNotApplicable,
  resolveSafetyTarget,
  type SafetyNavigationTarget,
  type SafetyOverviewTone,
  stripScoreJargon,
} from "./safetyHelpers";
import {
  type ArmorAlert,
  type ArmorModule,
  type ArmorReport,
  useApplyArmorUpgrade,
  useRunSafetyCheck,
} from "./useArmorReport";

export interface SafetyOverviewSectionProps {
  report: ArmorReport;
  refreshing?: boolean;
  running?: boolean;
  ready?: boolean;
  networkLabel?: string;
  networkMode?: string;
  onStartEnvironment?: () => Promise<void>;
  onLiveCheck?: () => Promise<void>;
  onRefresh?: () => void;
  onNavigateTarget: (target: SafetyNavigationTarget) => void;
}

export interface ArmorCenterModalProps {
  report: ArmorReport;
  refreshing?: boolean;
  running?: boolean;
  ready?: boolean;
  onStartEnvironment?: () => Promise<void>;
  onRefresh: () => void;
  onNavigate: (route: string, searchId?: string) => void;
  onClose: () => void;
}

interface ToneVisual {
  dotClass: string;
  sprite: LadyBoxSpriteId;
}

interface GuardianBurst {
  id: number;
  sparks: readonly { id: number; dx: number; dy: number; color: string; symbol: string }[];
  stickers: readonly {
    id: number;
    dx: number;
    dy: number;
    rot: number;
    size: number;
    src: string;
  }[];
}

const GUARDIAN_SPARK_PALETTE = [
  "var(--tone-success)",
  "var(--tone-accent)",
  "var(--tone-warning)",
  "var(--tone-info)",
] as const;
const GUARDIAN_SPARK_SYMBOLS = ["✦", "✿", "✧", "·"] as const;
const GUARDIAN_TAP_STICKERS = [
  LADY_BOX_PROPS.stickerMarigold,
  LADY_BOX_PROPS.stickerEnvelope,
] as const;
const GUARDIAN_TAP_WHISPERS = [
  "每一道隔离边界我都帮你盯着呢 ✦",
  "所有防护边界运行稳定，安心开发",
  "每项规则都能随时调整或撤回",
  "切换上方「实测清单」可查看底层检测证据",
] as const;

const NON_BATCH_OPTIMIZE_ACTIONS = new Set(["enable_hosting_shield", "disable_hosting_shield"]);

const MODULE_ICONS: Record<string, LucideIcon> = {
  airlock_protocol: ShieldCheck,
  dns_zero_leak: Radar,
  dns_leak: Radar,
  account_container: Layers,
  host_sanitization: EyeOff,
  browser_stealth: Compass,
  exit_purity: Globe2,
  timezone_locale: Clock3,
  account_exit_escort: UsersRound,
  display_hardware: Monitor,
  project_guard: FolderLock,
};

function getModuleIcon(moduleId: string): LucideIcon {
  return MODULE_ICONS[moduleId] ?? Shield;
}

function getAlertIcon(alert: ArmorAlert): LucideIcon {
  if (alert.severity === "high") return ShieldAlert;
  switch (alert.code) {
    case "hosting_exit_ip":
    case "exit_policy_mismatch":
    case "unsupported_exit_region":
    case "high_risk_exit_ip":
      return Globe2;
    case "missing_timezone":
    case "mainland_timezone":
    case "timezone_exit_mismatch":
      return Clock3;
    case "browser_settings_mismatch":
      return Compass;
    case "shared_exit_accounts":
    case "high_concurrent_sessions":
      return UsersRound;
    case "git_identity_leak":
    case "git_secret_leak":
      return FolderLock;
    default:
      return AlertTriangle;
  }
}

function toneVisual(tone: SafetyOverviewTone): ToneVisual {
  switch (tone) {
    case "ok":
      return {
        dotClass: "bg-[var(--tone-success)]",
        sprite: "celebrating",
      };
    case "danger":
      return {
        dotClass: "bg-[var(--tone-danger)]",
        sprite: "recovery",
      };
    case "warning":
      return {
        dotClass: "bg-[var(--tone-warning)]",
        sprite: "checking",
      };
    default:
      return {
        dotClass: "bg-[var(--tone-success)]",
        sprite: "ready_idle",
      };
  }
}

function buildModuleAdvice(
  mod: ArmorModule,
  report: ArmorReport,
  running: boolean | undefined,
): string {
  if (mod.status === "fault" || mod.status === "warning") {
    return stripScoreJargon(mod.evidence) || "请按右侧操作检查并处理";
  }
  if (isBasePendingVerification(mod)) {
    return running === false ? "启动隔离环境后自动核验" : "运行一次实测即可完成核验";
  }
  switch (mod.id) {
    case "exit_purity":
      if (report.exit_class === "hosting") {
        return "当前为机房节点，切换原生或住宅节点更稳";
      }
      if (report.exit_class === "clean") {
        return "当前为原生出口，切换住宅节点可进一步降风险";
      }
      return "完成节点测速与出口纯净度检测";
    case "timezone_locale":
      if (mod.apply_action === "follow_exit_timezone") {
        return "开启自动时区，自动跟随出口地区";
      }
      if (mod.apply_action === "sync_browser_language") {
        return "将网页语言同步为出口地区语言";
      }
      if (mod.apply_action === "safe_east_eight") {
        return "切至同为东八区的 Asia/Singapore";
      }
      return "对齐当前出口地区的时区与网页语言";
    case "account_exit_escort":
      return "为启用账号绑定专属节点，避免跨账号关联";
    case "display_hardware":
      return mod.apply_action
        ? "锁定 1920×1080 标准分辨率，减少窗口尺寸差异"
        : "检查标准显示器分辨率锁定状态";
    case "project_guard":
      return "配置虚拟 Git 身份或排查敏感凭据";
    default:
      return (
        stripScoreJargon(mod.evidence) || (mod.apply_action ? "支持一键应用" : "前往对应设置调整")
      );
  }
}

function modulePriority(mod: ArmorModule): number {
  if (mod.status === "fault") return 0;
  if (mod.status === "warning") return 1;
  if (mod.apply_action) return 2;
  if (mod.layer === "upgrade") return 3;
  return 4;
}

interface ActionListRowProps {
  icon: LucideIcon;
  tone: "danger" | "warning" | "neutral";
  title: string;
  detail?: string;
  actions?: ReactNode;
}

/** Razor-clean horizontal row aligned to SettingsRow rails across all alert and optimization cards. */
function ActionListRow({ icon: Icon, tone, title, detail, actions }: ActionListRowProps) {
  const iconToneClass =
    tone === "danger"
      ? "bg-[var(--tone-danger-soft)] text-[var(--tone-danger)]"
      : tone === "warning"
        ? "bg-[var(--tone-warning-soft)] text-[var(--tone-warning)]"
        : "bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]";

  return (
    <div className="px-5 py-3.5 flex flex-col @[560px]:flex-row @[560px]:items-center justify-between gap-3.5">
      <div className="flex items-center gap-3.5 min-w-0 flex-1">
        <span
          className={`w-8 h-8 rounded-[10px] flex items-center justify-center shrink-0 ${iconToneClass}`}
        >
          <Icon size={15} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="m-0 text-[13.5px] font-medium text-[var(--tone-ink)] leading-snug">
            {title}
          </p>
          {detail && (
            <p className="m-0 mt-0.5 text-xs text-[var(--tone-ink-muted)] leading-normal">
              {detail}
            </p>
          )}
        </div>
      </div>
      {actions && (
        <div className="flex items-center justify-end gap-2 shrink-0 flex-wrap">{actions}</div>
      )}
    </div>
  );
}

/**
 * Unified Safety Center "Overview" tab built on Tone UI v12.0 architectural surfaces:
 * crisp neutral cards, unified vertical button rails, restrained status semantics,
 * deduplicated alerts & suggestions, and expandable guarded defenses.
 */
export function SafetyOverviewSection({
  report,
  refreshing = false,
  running,
  ready,
  networkLabel,
  networkMode,
  onStartEnvironment,
  onLiveCheck,
  onRefresh,
  onNavigateTarget,
}: SafetyOverviewSectionProps) {
  const notify = useOverlayStore((s) => s.notify);
  const windowVisible = useWorkbenchStore((s) => s.windowVisible);
  const appearance = useAppearanceStore((s) => s.appearance);
  const soundEffects = appearance.soundEffects;
  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const canAnimate = windowVisible && !reducedMotion;

  const applyMutation = useApplyArmorUpgrade();
  const safetyCheckMutation = useRunSafetyCheck();
  const [applyingAction, setApplyingAction] = useState("");
  const [batchOptimizing, setBatchOptimizing] = useState(false);
  const [startingEnv, setStartingEnv] = useState(false);
  const [runningLiveCheck, setRunningLiveCheck] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [celebrateBurst, setCelebrateBurst] = useState(false);

  // Interactive Guardian Companion state (subtle 3D tilt + tap-to-cheer)
  const [tapCount, setTapCount] = useState(0);
  const [tapPose, setTapPose] = useState<LadyBoxSpriteId | null>(null);
  const [tapWhisper, setTapWhisper] = useState("");
  const [burst, setBurst] = useState<GuardianBurst | null>(null);
  const [guardianScope, animateGuardian] = useAnimate();
  const pointerX = useMotionValue(0);
  const pointerY = useMotionValue(0);
  const springX = useSpring(pointerX, { stiffness: 220, damping: 24, mass: 0.7 });
  const springY = useSpring(pointerY, { stiffness: 220, damping: 24, mass: 0.7 });
  const rotateY = useTransform(springX, [-1, 1], [-6, 6]);
  const rotateX = useTransform(springY, [-1, 1], [6, -6]);

  useEffect(() => {
    if (!celebrateBurst) return;
    const timer = window.setTimeout(() => setCelebrateBurst(false), 2600);
    return () => window.clearTimeout(timer);
  }, [celebrateBurst]);

  useEffect(() => {
    if (!tapPose && !tapWhisper) return;
    const timer = window.setTimeout(() => {
      setTapPose(null);
      setTapWhisper("");
    }, 3400);
    return () => window.clearTimeout(timer);
  }, [tapPose, tapWhisper]);

  useEffect(() => {
    if (!burst) return;
    const timer = window.setTimeout(() => setBurst(null), 920);
    return () => window.clearTimeout(timer);
  }, [burst]);

  const overview = useMemo(() => deriveSafetyOverviewState(report), [report]);
  const visual = toneVisual(overview.tone);
  const isScanning = refreshing || runningLiveCheck || safetyCheckMutation.isPending;

  const {
    urgentAlerts,
    advisoryAlerts,
    faultModules,
    suggestionModules,
    guardedModules,
    naModules,
    quickFixItems,
  } = useMemo(() => {
    const all = [...(report.upgrade_modules ?? []), ...(report.base_modules ?? [])];
    const alerts = report.active_alerts ?? [];
    const urgentAlertList: ArmorAlert[] = [];
    const advisoryAlertList: ArmorAlert[] = [];
    for (const alert of alerts) {
      if (alert.severity === "high") urgentAlertList.push(alert);
      else advisoryAlertList.push(alert);
    }

    const pending: ArmorModule[] = [];
    const guarded: ArmorModule[] = [];
    const na: ArmorModule[] = [];

    for (const mod of all) {
      if (isModuleNotApplicable(mod)) {
        na.push(mod);
        continue;
      }
      if (isModuleGuarded(mod)) {
        guarded.push(mod);
      } else if (!isModuleCoveredByAlert(mod, alerts)) {
        pending.push(mod);
      }
    }

    pending.sort((a, b) => modulePriority(a) - modulePriority(b));

    const faultMods = pending.filter((mod) => mod.status === "fault");
    const suggestMods = pending.filter((mod) => mod.status !== "fault");

    const seenActions = new Set<string>();
    const fixable: Array<{ action: string; label: string }> = [];
    for (const mod of pending) {
      if (
        mod.apply_action &&
        !NON_BATCH_OPTIMIZE_ACTIONS.has(mod.apply_action) &&
        !seenActions.has(mod.apply_action)
      ) {
        seenActions.add(mod.apply_action);
        fixable.push({
          action: mod.apply_action,
          label: mod.apply_label || mod.title,
        });
      }
    }
    for (const alert of alerts) {
      if (
        alert.apply_action &&
        !NON_BATCH_OPTIMIZE_ACTIONS.has(alert.apply_action) &&
        !seenActions.has(alert.apply_action)
      ) {
        seenActions.add(alert.apply_action);
        fixable.push({
          action: alert.apply_action,
          label: alert.apply_label || alert.title,
        });
      }
    }

    return {
      urgentAlerts: urgentAlertList,
      advisoryAlerts: advisoryAlertList,
      faultModules: faultMods,
      suggestionModules: suggestMods,
      guardedModules: guarded,
      naModules: na,
      quickFixItems: fixable,
    };
  }, [report.upgrade_modules, report.base_modules, report.active_alerts]);

  const urgentCount = urgentAlerts.length + faultModules.length;
  const suggestionCount = advisoryAlerts.length + suggestionModules.length;

  const hasDisableHostingAlert = (report.active_alerts ?? []).some(
    (alert) => alert.apply_action === "disable_hosting_shield",
  );
  const showHostingBlockBanner = Boolean(report.block_hosting_asn) && !hasDisableHostingAlert;

  const activeSprite: LadyBoxSpriteId = isScanning
    ? "checking"
    : celebrateBurst
      ? "celebrating"
      : (tapPose ?? visual.sprite);

  const heroMetaParts = useMemo(() => {
    const parts: Array<{ key: string; text: string; dot?: string }> = [];
    if (report.mode_label) {
      parts.push({ key: "mode", text: report.mode_label });
    }
    if (networkLabel) {
      parts.push({
        key: "network",
        text: networkLabel,
        dot:
          networkMode === "open"
            ? "bg-[var(--tone-success)]"
            : networkMode === "checking"
              ? "bg-[var(--tone-accent)]"
              : undefined,
      });
    }
    if (report.summary_tag) {
      parts.push({ key: "summary", text: report.summary_tag });
    }
    return parts;
  }, [report.mode_label, networkLabel, networkMode, report.summary_tag]);

  const triggerGuardianBurst = (combo: boolean) => {
    if (!canAnimate) return;
    const sparkCount = combo ? 6 : 4;
    const sparks = Array.from({ length: sparkCount }, (_, idx) => {
      const angle = (Math.PI * 2 * idx) / sparkCount - Math.PI / 2 + (idx % 2) * 0.25;
      const dist = combo ? 42 : 34;
      return {
        id: idx,
        dx: Math.round(Math.cos(angle) * dist),
        dy: Math.round(Math.sin(angle) * dist) - 4,
        color: GUARDIAN_SPARK_PALETTE[idx % GUARDIAN_SPARK_PALETTE.length] ?? "var(--tone-success)",
        symbol: GUARDIAN_SPARK_SYMBOLS[idx % GUARDIAN_SPARK_SYMBOLS.length] ?? "✦",
      };
    });
    const stickers = Array.from({ length: combo ? 3 : 2 }, (_, idx) => {
      const spread = combo ? [-30, 0, 30] : [-20, 20];
      const lift = combo ? [-38, -46, -36] : [-32, -30];
      const rot = combo ? [-14, 4, 16] : [-12, 12];
      return {
        id: idx,
        dx: spread[idx] ?? 0,
        dy: lift[idx] ?? -32,
        rot: rot[idx] ?? 0,
        size: combo ? 20 : 16,
        src:
          GUARDIAN_TAP_STICKERS[idx % GUARDIAN_TAP_STICKERS.length] ??
          LADY_BOX_PROPS.stickerMarigold,
      };
    });
    setBurst({ id: Date.now() + Math.random(), sparks, stickers });
  };

  const triggerGuardianBounce = () => {
    if (!canAnimate || !guardianScope.current) return;
    void animateGuardian(
      guardianScope.current,
      { scale: [1, 0.94, 1.04, 1] },
      { duration: 0.34, ease: MOTION_EASE },
    );
  };

  const handleGuardianMove = (event: MouseEvent<HTMLButtonElement>) => {
    if (!canAnimate) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    const ny = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
    pointerX.set(Math.max(-1, Math.min(1, nx)));
    pointerY.set(Math.max(-1, Math.min(1, ny)));
  };

  const handleGuardianLeave = () => {
    pointerX.set(0);
    pointerY.set(0);
  };

  const handleTapGuardian = () => {
    const nextTap = tapCount + 1;
    setTapCount(nextTap);
    const isCombo = nextTap % 3 === 0;
    triggerGuardianBounce();
    triggerGuardianBurst(isCombo);
    playBoxSound(isCombo ? "combo" : "tap", soundEffects);
    setTapPose(pickTapPose(nextTap));
    setTapWhisper(
      GUARDIAN_TAP_WHISPERS[(nextTap - 1) % GUARDIAN_TAP_WHISPERS.length] ??
        GUARDIAN_TAP_WHISPERS[0],
    );
  };

  const runApply = async (action: string, enableOverride?: boolean) => {
    const key = `${action}:${enableOverride === false ? "off" : "on"}`;
    setApplyingAction(key);
    try {
      const enable =
        typeof enableOverride === "boolean" ? enableOverride : action !== "disable_hosting_shield";
      const res = await applyMutation.mutateAsync({ action, enable });
      if (enable) {
        setCelebrateBurst(true);
        triggerGuardianBounce();
        triggerGuardianBurst(true);
        playBoxSound("combo", soundEffects);
      } else {
        playBoxSound("tap", soundEffects);
      }
      if (res.message) notify(res.message);
    } catch (error) {
      notify(error instanceof Error ? error.message : "应用防护配置失败");
    } finally {
      setApplyingAction("");
    }
  };

  const runBatchOptimize = async () => {
    if (quickFixItems.length === 0 || batchOptimizing || applyMutation.isPending) return;
    setBatchOptimizing(true);
    let appliedCount = 0;
    let lastMessage = "";
    try {
      for (const item of quickFixItems) {
        setApplyingAction(`${item.action}:on`);
        const res = await applyMutation.mutateAsync({ action: item.action, enable: true });
        appliedCount += 1;
        if (res.message) lastMessage = res.message;
      }
      if (appliedCount > 0) {
        setCelebrateBurst(true);
        triggerGuardianBounce();
        triggerGuardianBurst(true);
        playBoxSound("combo", soundEffects);
        notify(
          appliedCount === 1 && lastMessage ? lastMessage : `已应用 ${appliedCount} 项优化建议`,
        );
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "应用安全建议时出现异常");
    } finally {
      setApplyingAction("");
      setBatchOptimizing(false);
    }
  };

  const runStartAndVerify = async () => {
    if (!onStartEnvironment || startingEnv) return;
    setStartingEnv(true);
    try {
      await onStartEnvironment();
    } catch (error) {
      notify(error instanceof Error ? error.message : "启动隔离环境失败");
    } finally {
      setStartingEnv(false);
    }
  };

  const handleRealCheck = async () => {
    if (isScanning) return;
    playBoxSound("tap", soundEffects);
    if (running === false && onStartEnvironment) {
      await runStartAndVerify();
      return;
    }
    if (onLiveCheck) {
      setRunningLiveCheck(true);
      try {
        await onLiveCheck();
      } finally {
        setRunningLiveCheck(false);
      }
      return;
    }
    if (running === true && ready !== false) {
      setRunningLiveCheck(true);
      try {
        await safetyCheckMutation.mutateAsync();
        setCelebrateBurst(true);
        triggerGuardianBounce();
        triggerGuardianBurst(true);
        playBoxSound("lantern", soundEffects);
        notify("已完成实时安全实测");
      } catch (error) {
        notify(error instanceof Error ? error.message : "安全实测失败，请确认环境已就绪");
      } finally {
        setRunningLiveCheck(false);
      }
      return;
    }
    onRefresh?.();
  };

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const renderAlertRow = (alert: ArmorAlert) => {
    const high = alert.severity === "high";
    const isDisableAction = alert.apply_action === "disable_hosting_shield";
    const busyKey = `${alert.apply_action}:${isDisableAction ? "off" : "on"}`;
    const isBusy = applyingAction === busyKey && applyMutation.isPending;
    const target = resolveSafetyTarget({
      route: alert.action_route,
      alertCode: alert.code,
    });

    const actions =
      alert.apply_action || target ? (
        <>
          {alert.apply_action && (
            <button
              type="button"
              className={`${BTN_SM_PRIMARY} h-8 px-3.5`}
              disabled={applyMutation.isPending || batchOptimizing}
              onClick={() => {
                if (alert.apply_action) void runApply(alert.apply_action);
              }}
            >
              {isBusy ? (
                <LoaderCircle
                  size={12}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="spin"
                  aria-hidden="true"
                />
              ) : isDisableAction ? (
                <ShieldOff
                  size={12}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              ) : null}
              {stripScoreJargon(alert.apply_label) || "立即处理"}
            </button>
          )}
          {target && (
            <button
              type="button"
              className={`${BTN_SM_BASE} h-8 px-3.5`}
              onClick={() => onNavigateTarget(target)}
            >
              {target.label}
              {target.kind !== "checks" && (
                <ArrowUpRight
                  size={12}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              )}
            </button>
          )}
        </>
      ) : null;

    return (
      <ActionListRow
        key={`${alert.code}-${alert.title}`}
        icon={getAlertIcon(alert)}
        tone={high ? "danger" : "warning"}
        title={alert.title}
        detail={stripScoreJargon(alert.detail)}
        actions={actions}
      />
    );
  };

  const renderModuleActionRow = (mod: ArmorModule) => {
    const isFault = mod.status === "fault";
    const isWarning = mod.status === "warning";
    const pendingVerify = isBasePendingVerification(mod);
    const isDisableAction = mod.apply_action === "disable_hosting_shield";
    const busyKey = `${mod.apply_action}:${isDisableAction ? "off" : "on"}`;
    const isBusy = applyingAction === busyKey && applyMutation.isPending;
    const target = resolveSafetyTarget({
      route: mod.action_route,
      moduleId: mod.id,
      evidence: mod.evidence,
      status: mod.status,
    });
    const advice = buildModuleAdvice(mod, report, running);

    const actions = (
      <>
        {mod.apply_action && (
          <button
            type="button"
            className={`${BTN_SM_PRIMARY} h-8 px-3.5`}
            disabled={applyMutation.isPending || batchOptimizing}
            onClick={() => {
              if (mod.apply_action) void runApply(mod.apply_action);
            }}
          >
            {isBusy ? (
              <LoaderCircle
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="spin"
                aria-hidden="true"
              />
            ) : isDisableAction ? (
              <ShieldOff
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
            ) : (
              <Zap
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
            )}
            {stripScoreJargon(mod.apply_label) || "立即应用"}
          </button>
        )}
        {pendingVerify && running === false && onStartEnvironment && (
          <button
            type="button"
            className={`${BTN_SM_PRIMARY} h-8 px-3.5`}
            disabled={startingEnv}
            onClick={() => void runStartAndVerify()}
          >
            {startingEnv ? (
              <LoaderCircle
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="spin"
                aria-hidden="true"
              />
            ) : (
              <Play
                size={11}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
            )}
            启动环境
          </button>
        )}
        {pendingVerify && running === true && (
          <button
            type="button"
            className={`${BTN_SM_PRIMARY} h-8 px-3.5`}
            disabled={isScanning}
            onClick={() => void handleRealCheck()}
          >
            {isScanning ? (
              <LoaderCircle
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="spin"
                aria-hidden="true"
              />
            ) : (
              <Radar
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
            )}
            立即实测
          </button>
        )}
        {target &&
          !(pendingVerify && ((running === false && onStartEnvironment) || running === true)) && (
            <button
              type="button"
              className={`${BTN_SM_BASE} h-8 px-3.5`}
              onClick={() => onNavigateTarget(target)}
            >
              {target.label}
              {target.kind !== "checks" && (
                <ArrowUpRight
                  size={12}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              )}
            </button>
          )}
      </>
    );

    return (
      <ActionListRow
        key={mod.id}
        icon={getModuleIcon(mod.id)}
        tone={isFault ? "danger" : isWarning ? "warning" : "neutral"}
        title={mod.title}
        detail={advice}
        actions={actions}
      />
    );
  };

  const renderGuardedDisclosure = (mod: ArmorModule) => {
    const ModIcon = getModuleIcon(mod.id);
    const expanded = Boolean(expandedIds[mod.id]);
    const target = resolveSafetyTarget({
      route: mod.action_route,
      moduleId: mod.id,
      evidence: mod.evidence,
      status: mod.status,
    });
    const canDisableResolutionLock =
      mod.id === "display_hardware" &&
      !report.host_native_browser &&
      Boolean(report.lock_standard_resolution);
    const canDisableHostingBlock = mod.id === "exit_purity" && Boolean(report.block_hosting_asn);
    const detailText = stripScoreJargon(mod.evidence) || stripScoreJargon(mod.description);

    return (
      <div key={mod.id} className="min-w-0">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => toggleExpanded(mod.id)}
          className="w-full h-[46px] px-5 flex items-center gap-3 text-left border-0 bg-transparent hover:bg-[var(--tone-bg-hover)] transition-colors duration-[var(--tone-dur-instant)] cursor-[var(--control-cursor,pointer)] focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--tone-ring)]"
        >
          <ModIcon
            size={15}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
            className="shrink-0 text-[var(--tone-ink-muted)]"
          />
          <span className="text-[13px] font-medium text-[var(--tone-ink)] leading-snug truncate flex-1">
            {mod.title}
          </span>
          <span
            aria-hidden="true"
            className="w-1.5 h-1.5 rounded-full bg-[var(--tone-success)] shrink-0"
          />
          <ChevronDown
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
            className={`shrink-0 text-[var(--tone-ink-faint)] transition-transform duration-150 ${
              expanded ? "rotate-180 text-[var(--tone-ink-muted)]" : ""
            }`}
          />
        </button>

        {expanded && (
          <div className="px-5 pb-3.5 pt-2.5 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/55 flex flex-col gap-2.5">
            <p className="m-0 text-xs text-[var(--tone-ink-secondary)] leading-relaxed">
              {detailText}
            </p>
            <div className="flex items-center justify-end gap-1.5 flex-wrap">
              {canDisableResolutionLock && (
                <button
                  type="button"
                  className={`${BTN_SM_BASE} h-7 px-2.5 text-[11.5px]`}
                  disabled={applyMutation.isPending || batchOptimizing}
                  onClick={() => void runApply("lock_standard_resolution", false)}
                >
                  {applyingAction === "lock_standard_resolution:off" && applyMutation.isPending && (
                    <LoaderCircle
                      size={11}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className="spin"
                      aria-hidden="true"
                    />
                  )}
                  关闭 1920×1080 锁定
                </button>
              )}
              {canDisableHostingBlock && (
                <button
                  type="button"
                  className={`${BTN_SM_BASE} h-7 px-2.5 text-[11.5px]`}
                  disabled={applyMutation.isPending || batchOptimizing}
                  onClick={() => void runApply("disable_hosting_shield", false)}
                >
                  关闭机房拦截
                </button>
              )}
              {mod.id === "project_guard" && (
                <button
                  type="button"
                  className={`${BTN_SM_BASE} h-7 px-2.5 text-[11.5px]`}
                  onClick={() =>
                    onNavigateTarget({
                      kind: "settings",
                      section: "network",
                      searchId: "network.gitIdentity",
                      label: "虚拟 Git 身份",
                      legacyRoute: "proxy",
                    })
                  }
                >
                  虚拟 Git 身份
                  <ArrowUpRight
                    size={11}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                </button>
              )}
              {target && (
                <button
                  type="button"
                  className={`${BTN_SM_BASE} h-7 px-2.5 text-[11.5px]`}
                  onClick={() => onNavigateTarget(target)}
                >
                  {target.kind === "checks" ? "查看实测证据" : target.label}
                  {target.kind !== "checks" && (
                    <ArrowUpRight
                      size={11}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      aria-hidden="true"
                    />
                  )}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  const heroPrimaryLabel = isScanning
    ? "实测中…"
    : running === false && onStartEnvironment
      ? "启动并实测"
      : "重新实测";

  const guardedPairCount = Math.floor(guardedModules.length / 2);
  const guardedLeft = guardedModules.slice(0, guardedPairCount);
  const guardedRight = guardedModules.slice(guardedPairCount, guardedPairCount * 2);
  const guardedTrailing =
    guardedModules.length % 2 === 1 ? (guardedModules[guardedModules.length - 1] ?? null) : null;

  return (
    <div className="modal-body armor-center-body @container tn-prose-cjk relative min-h-0 flex flex-col gap-5 [&>*]:shrink-0">
      {/* Architectural Status Summary Bar */}
      <section
        aria-label="安全防护状态总览"
        className="relative shrink-0 rounded-[20px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-5 py-4"
      >
        <div className="flex flex-col @[560px]:flex-row @[560px]:items-center justify-between gap-4">
          <div className="flex items-center gap-4 min-w-0 flex-1">
            {/* Signature LadyBox Mini Glass-Box Guardian */}
            <div className="relative shrink-0" style={{ perspective: 720 }}>
              <m.button
                ref={guardianScope}
                type="button"
                data-no-press
                onClick={handleTapGuardian}
                onMouseMove={handleGuardianMove}
                onMouseLeave={handleGuardianLeave}
                style={canAnimate ? { rotateX, rotateY, transformStyle: "preserve-3d" } : undefined}
                aria-label={`安全护盾：${overview.statusBadge}，轻点与小守卫互动`}
                title="轻点互动"
                className="group relative w-[56px] h-[56px] rounded-[14px] border border-[var(--tone-border)] bg-[var(--tone-bg-stage)] hover:border-[var(--tone-border-hover)] flex items-center justify-center p-0 cursor-[var(--control-cursor,pointer)] transition-colors duration-[var(--tone-dur-micro)] focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]"
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1 left-1 w-1.5 h-1.5 border-t border-l border-[var(--tone-rivet)] rounded-tl-[2px]"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1 right-1 w-1.5 h-1.5 border-t border-r border-[var(--tone-rivet)] rounded-tr-[2px]"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute bottom-1 left-1 w-1.5 h-1.5 border-b border-l border-[var(--tone-rivet)] rounded-bl-[2px]"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute bottom-1 right-1 w-1.5 h-1.5 border-b border-r border-[var(--tone-rivet)] rounded-br-[2px]"
                />

                {isScanning && canAnimate && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-[3px] rounded-[11px] border border-transparent border-t-[var(--tone-accent)] spin opacity-85"
                  />
                )}

                <img
                  src={selectSpriteImage(activeSprite, { animated: canAnimate })}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  className="relative z-10 w-[44px] h-[44px] object-contain select-none"
                />

                <AnimatePresence>
                  {burst && canAnimate && (
                    <span
                      key={burst.id}
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center overflow-visible"
                    >
                      {burst.sparks.map((spark) => (
                        <m.span
                          key={spark.id}
                          className="absolute text-xs font-semibold select-none"
                          style={{ color: spark.color }}
                          initial={{ x: 0, y: 0, opacity: 1, scale: 0.5 }}
                          animate={{ x: spark.dx, y: spark.dy, opacity: 0, scale: 1.1 }}
                          transition={{ duration: 0.65, ease: MOTION_EASE }}
                        >
                          {spark.symbol}
                        </m.span>
                      ))}
                      {burst.stickers.map((sticker) => (
                        <m.img
                          key={sticker.id}
                          src={sticker.src}
                          alt=""
                          draggable={false}
                          className="absolute object-contain select-none"
                          style={{ width: sticker.size, height: sticker.size }}
                          initial={{ x: 0, y: 0, opacity: 0.95, scale: 0.4, rotate: 0 }}
                          animate={{
                            x: sticker.dx,
                            y: sticker.dy,
                            opacity: 0,
                            scale: 1,
                            rotate: sticker.rot,
                          }}
                          transition={{ duration: 0.8, ease: MOTION_EASE }}
                        />
                      ))}
                    </span>
                  )}
                </AnimatePresence>
              </m.button>
            </div>

            <div className="min-w-0 flex-1 flex flex-col gap-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  aria-hidden="true"
                  className={`w-2 h-2 rounded-full shrink-0 ${visual.dotClass}`}
                />
                <h3 className="m-0 text-[16px] font-semibold tracking-[-0.02em] text-[var(--tone-ink)] leading-snug">
                  {overview.headline}
                </h3>
                {overview.applicableCount > 0 && (
                  <span className="inline-flex items-center rounded-full bg-[var(--tone-bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--tone-ink-muted)] font-sans tone-tabular tabular-nums">
                    {overview.guardedCount}/{overview.applicableCount}
                  </span>
                )}
              </div>

              <p className="m-0 text-xs text-[var(--tone-ink-muted)] leading-snug flex items-center flex-wrap gap-x-1.5 gap-y-0.5 font-sans tone-tabular tabular-nums">
                {isScanning ? (
                  <span>正在执行隔离与出口实测…</span>
                ) : celebrateBurst ? (
                  <span>配置已生效，状态已刷新</span>
                ) : tapWhisper ? (
                  <span>{tapWhisper}</span>
                ) : heroMetaParts.length > 0 ? (
                  heroMetaParts.map((part, idx) => (
                    <Fragment key={part.key}>
                      {idx > 0 && (
                        <span aria-hidden="true" className="text-[var(--tone-ink-faint)]">
                          ·
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1">
                        {part.dot && (
                          <span
                            aria-hidden="true"
                            className={`w-1.5 h-1.5 rounded-full ${part.dot}`}
                          />
                        )}
                        {part.text}
                      </span>
                    </Fragment>
                  ))
                ) : (
                  <span>{overview.subline}</span>
                )}
              </p>
            </div>
          </div>

          {/* Right Action Dock — strictly aligned to the px-5 vertical rail */}
          <div className="flex items-center justify-end gap-2 shrink-0 flex-wrap">
            {quickFixItems.length > 0 && (
              <button
                type="button"
                className={`${BTN_SM_BASE} h-8 px-3.5`}
                disabled={batchOptimizing || applyMutation.isPending}
                onClick={() => void runBatchOptimize()}
              >
                {batchOptimizing ? (
                  <LoaderCircle
                    size={12}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className="spin"
                    aria-hidden="true"
                  />
                ) : (
                  <Zap
                    size={12}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                )}
                {batchOptimizing
                  ? "应用中…"
                  : quickFixItems.length === 1
                    ? "一键应用建议"
                    : `一键应用 ${quickFixItems.length} 项`}
              </button>
            )}
            <button
              type="button"
              className={`${BTN_SM_PRIMARY} h-8 px-3.5`}
              disabled={isScanning || startingEnv}
              onClick={() => void handleRealCheck()}
            >
              {isScanning || startingEnv ? (
                <LoaderCircle
                  size={12}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="spin"
                  aria-hidden="true"
                />
              ) : running === false && onStartEnvironment ? (
                <Play
                  size={11}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              ) : (
                <Radar
                  size={12}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                />
              )}
              {heroPrimaryLabel}
            </button>
          </div>
        </div>
      </section>

      {/* High-Priority Issues */}
      {urgentCount > 0 && (
        <section aria-label="安全风险提醒" className="shrink-0">
          <div className="flex items-center justify-between gap-2 px-1 mb-2">
            <h4 className="m-0 text-xs font-medium text-[var(--tone-danger-ink)] flex items-center gap-1.5">
              <span>需处理</span>
              <span className="font-sans tone-tabular tabular-nums opacity-75">{urgentCount}</span>
            </h4>
          </div>
          <div className="rounded-[20px] border border-[var(--tone-danger-border)] bg-[var(--tone-bg-surface)] divide-y divide-[var(--tone-border-subtle)] overflow-hidden">
            {urgentAlerts.map(renderAlertRow)}
            {faultModules.map(renderModuleActionRow)}
          </div>
        </section>
      )}

      {/* Unified Optional Optimizations (Advisory Alerts + Uncovered Upgrade Modules) */}
      {suggestionCount > 0 && (
        <section aria-label="建议优化" className="shrink-0">
          <div className="flex items-center justify-between gap-2 px-1 mb-2">
            <h4 className="m-0 text-xs font-medium text-[var(--tone-ink-muted)] flex items-center gap-1.5">
              <span>建议优化</span>
              <span className="font-sans tone-tabular tabular-nums text-[var(--tone-ink-faint)]">
                {suggestionCount}
              </span>
            </h4>
          </div>
          <div className="rounded-[20px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] divide-y divide-[var(--tone-border-subtle)] overflow-hidden">
            {advisoryAlerts.map(renderAlertRow)}
            {suggestionModules.map(renderModuleActionRow)}
          </div>
        </section>
      )}

      {/* Active Optional Hosting-ASN Block Policy */}
      {showHostingBlockBanner && (
        <section
          aria-label="出口拦截策略状态"
          className="shrink-0 rounded-[20px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] overflow-hidden"
        >
          <ActionListRow
            icon={ShieldOff}
            tone="neutral"
            title="已开启「拦截机房 / VPN 出口」"
            detail="当前仅放行原生或住宅节点"
            actions={
              <>
                <button
                  type="button"
                  className={`${BTN_SM_BASE} h-8 px-3.5`}
                  disabled={applyMutation.isPending || batchOptimizing}
                  onClick={() => void runApply("disable_hosting_shield", false)}
                >
                  {applyingAction === "disable_hosting_shield:off" && applyMutation.isPending && (
                    <LoaderCircle
                      size={12}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className="spin"
                      aria-hidden="true"
                    />
                  )}
                  关闭机房拦截
                </button>
                <button
                  type="button"
                  className={`${BTN_SM_BASE} h-8 px-3.5`}
                  onClick={() =>
                    onNavigateTarget({
                      kind: "settings",
                      section: "network",
                      searchId: "network.blockHostingAsn",
                      label: "网络与代理",
                      legacyRoute: "proxy",
                    })
                  }
                >
                  网络与代理
                  <ArrowUpRight
                    size={12}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                </button>
              </>
            }
          />
        </section>
      )}

      {/* Unified Expandable Guarded Defenses Matrix — balanced 2-column hairline grid, zero holes */}
      {guardedModules.length > 0 && (
        <section aria-label="已就位防线" className="shrink-0">
          <div className="flex items-center justify-between gap-2 px-1 mb-2">
            <h4 className="m-0 text-xs font-medium text-[var(--tone-ink-muted)] flex items-center gap-1.5">
              <span>已就位防线</span>
              <span className="font-sans tone-tabular tabular-nums text-[var(--tone-ink-faint)]">
                {guardedModules.length}
              </span>
            </h4>
          </div>
          <div className="rounded-[20px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] overflow-hidden">
            {guardedPairCount > 0 && (
              <div className="grid grid-cols-1 @[560px]:grid-cols-2 @[560px]:divide-x divide-[var(--tone-border-subtle)]">
                <div className="flex flex-col divide-y divide-[var(--tone-border-subtle)] min-w-0">
                  {guardedLeft.map(renderGuardedDisclosure)}
                </div>
                <div className="flex flex-col divide-y divide-[var(--tone-border-subtle)] min-w-0 border-t @[560px]:border-t-0 border-[var(--tone-border-subtle)]">
                  {guardedRight.map(renderGuardedDisclosure)}
                </div>
              </div>
            )}
            {guardedTrailing && (
              <div
                className={
                  guardedPairCount > 0 ? "border-t border-[var(--tone-border-subtle)]" : ""
                }
              >
                {renderGuardedDisclosure(guardedTrailing)}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Quiet Not-Applicable Modules Footer */}
      {naModules.length > 0 && (
        <section className="shrink-0 px-1 pt-0.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[var(--tone-ink-faint)]">
          {naModules.map((mod) => {
            const target = resolveSafetyTarget({
              route: mod.action_route,
              moduleId: mod.id,
            });
            return (
              <div key={mod.id} className="inline-flex items-center gap-1.5">
                <span className="text-[var(--tone-ink-muted)]">{mod.title}</span>
                <span>当前模式不适用</span>
                {target && (
                  <button
                    type="button"
                    className={`${BTN_TEXT} text-xs px-1 py-0`}
                    onClick={() => onNavigateTarget(target)}
                  >
                    {target.label}
                    {target.kind !== "checks" && (
                      <ArrowUpRight
                        size={11}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        aria-hidden="true"
                      />
                    )}
                  </button>
                )}
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}

/** Standalone modal wrapper around SafetyOverviewSection (used in direct tests & deep callers). */
export function ArmorCenterModal({
  report,
  refreshing = false,
  running,
  ready,
  onStartEnvironment,
  onRefresh,
  onNavigate,
  onClose,
}: ArmorCenterModalProps) {
  return (
    <Modal title="安全中心" size="lg" onClose={onClose}>
      <SafetyOverviewSection
        report={report}
        refreshing={refreshing}
        running={running}
        ready={ready}
        onStartEnvironment={
          onStartEnvironment
            ? async () => {
                onClose();
                await onStartEnvironment();
              }
            : undefined
        }
        onRefresh={onRefresh}
        onNavigateTarget={(target) => {
          onClose();
          onNavigate(target.legacyRoute, target.searchId);
        }}
      />
    </Modal>
  );
}
