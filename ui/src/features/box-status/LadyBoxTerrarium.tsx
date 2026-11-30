import {
  Cpu,
  Folder,
  Globe2,
  HardDrive,
  Plus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Shuffle,
} from "lucide-react";
import { useAnimate, useMotionValue, useSpring, useTransform } from "motion/react";
import { type MouseEvent, useEffect, useState } from "react";
import { WarmRayMark } from "../../components/WarmRayMark";
import { AnimatePresence, MOTION_EASE, m } from "../../motion";
import { type ProjectGroup, projectName } from "../../stores";
import { selectSpriteImage } from "./boxAssets";
import {
  type DerivedBoxState,
  isPlayfulPose,
  LADY_BOX_PLAYFUL_META,
  LADY_BOX_PLAYFUL_ORDER,
  type LadyBoxPlayfulPose,
  type LadyBoxSpriteId,
  pickTapPose,
} from "./boxStateMachine";

export interface LadyBoxTerrariumProps {
  derived: DerivedBoxState;
  runtimeLabel: string;
  projects: readonly string[];
  projectGroups?: readonly ProjectGroup[];
  terminalCountsByProject?: ReadonlyMap<string, number>;
  browserTabCount?: number;
  latencyLabel?: string;
  /** Compact variant embeds cleanly inside WorkbenchWelcome; full variant powers BoxStatusPage. */
  compact?: boolean;
  /** Pause animated WebP and ambient particles when reduced motion is active or window is hidden. */
  animateSprites?: boolean;
  /** Effective surface visibility gate (e.g. false when obscured by Settings or another management page). */
  visible?: boolean;
  /** Optional external sprite override (e.g. auditioning all 15 sprites on BoxStatusPage). */
  spriteOverride?: LadyBoxSpriteId | null;
  /** Preview badge label shown when user is interactively auditioning moods or poses. */
  previewActive?: boolean;
  previewLabel?: string;
  /** Suppress the bottom micro-bar when host page already renders dedicated resource & preview controls. */
  hideMicroBar?: boolean;
  /** Whether a custom model provider bridge is actively serving the environment offline. */
  bridgeActive?: boolean;
  onAddProject?: () => void;
  onSelectProject?: (path: string) => void;
  onOpenSafety?: () => void;
  onOpenNetwork?: () => void;
  onOpenResources?: () => void;
  onOpenBrowser?: () => void;
}

interface RippleBurst {
  id: number;
  x: number;
  y: number;
  sparks: readonly { id: number; dx: number; dy: number; color: string; symbol: string }[];
}

const SPARK_PALETTE = [
  "var(--claude-clay)",
  "var(--claude-clay-hover)",
  "var(--claude-mineral)",
  "var(--claude-sky)",
] as const;
const SPARK_SYMBOLS = ["✦", "✿", "✧", "·"] as const;

interface AmbientParticleSpec {
  id: string;
  left: string;
  top: string;
  size: number;
  color: string;
  symbol?: string;
  driftY: number;
  driftX: number;
  duration: number;
  delay: number;
}

function getAmbientParticles(sprite: LadyBoxSpriteId): readonly AmbientParticleSpec[] {
  switch (sprite) {
    case "sleeping":
      return [
        {
          id: "s1",
          left: "20%",
          top: "30%",
          size: 11,
          color: "var(--claude-clay)",
          symbol: "·",
          driftY: -22,
          driftX: -6,
          duration: 4.0,
          delay: 0,
        },
        {
          id: "s2",
          left: "28%",
          top: "21%",
          size: 13,
          color: "var(--claude-clay-hover)",
          symbol: "✧",
          driftY: -28,
          driftX: 5,
          duration: 4.6,
          delay: 1.3,
        },
        {
          id: "s3",
          left: "78%",
          top: "26%",
          size: 9,
          color: "var(--claude-gray-400)",
          symbol: "✦",
          driftY: -15,
          driftX: 4,
          duration: 3.6,
          delay: 0.7,
        },
      ];
    case "working":
      return [
        {
          id: "w1",
          left: "14%",
          top: "52%",
          size: 8,
          color: "var(--claude-clay)",
          symbol: "✦",
          driftY: -28,
          driftX: -4,
          duration: 3.0,
          delay: 0,
        },
        {
          id: "w2",
          left: "84%",
          top: "46%",
          size: 9,
          color: "var(--claude-sky)",
          symbol: "◇",
          driftY: -26,
          driftX: 6,
          duration: 3.3,
          delay: 0.9,
        },
        {
          id: "w3",
          left: "76%",
          top: "28%",
          size: 8,
          color: "var(--claude-mineral)",
          symbol: "✧",
          driftY: -22,
          driftX: -4,
          duration: 3.2,
          delay: 0.4,
        },
      ];
    case "ready_idle":
    case "greeting":
    case "peeking":
      return [
        {
          id: "i1",
          left: "18%",
          top: "20%",
          size: 10,
          color: "var(--claude-clay)",
          symbol: "✿",
          driftY: 22,
          driftX: 8,
          duration: 5.0,
          delay: 0,
        },
        {
          id: "i2",
          left: "80%",
          top: "26%",
          size: 9,
          color: "var(--claude-mineral)",
          symbol: "✦",
          driftY: -16,
          driftX: -5,
          duration: 3.8,
          delay: 1.4,
        },
        {
          id: "i3",
          left: "24%",
          top: "64%",
          size: 8,
          color: "var(--claude-clay-hover)",
          symbol: "✧",
          driftY: -18,
          driftX: 5,
          duration: 4.4,
          delay: 0.7,
        },
      ];
    case "celebrating":
      return [
        {
          id: "ce1",
          left: "16%",
          top: "24%",
          size: 10,
          color: "var(--claude-clay)",
          symbol: "✿",
          driftY: 28,
          driftX: 10,
          duration: 3.2,
          delay: 0,
        },
        {
          id: "ce2",
          left: "82%",
          top: "20%",
          size: 10,
          color: "var(--claude-mineral)",
          symbol: "✦",
          driftY: 26,
          driftX: -10,
          duration: 3.0,
          delay: 0.5,
        },
        {
          id: "ce3",
          left: "50%",
          top: "14%",
          size: 9,
          color: "var(--claude-clay-hover)",
          symbol: "✧",
          driftY: 20,
          driftX: 4,
          duration: 2.8,
          delay: 0.9,
        },
      ];
    case "tea_break":
    case "locked":
      return [
        {
          id: "l1",
          left: "44%",
          top: "52%",
          size: 10,
          color: "var(--claude-clay)",
          symbol: "∿",
          driftY: -28,
          driftX: -4,
          duration: 3.9,
          delay: 0,
        },
        {
          id: "l2",
          left: "54%",
          top: "48%",
          size: 9,
          color: "var(--claude-gray-400)",
          symbol: "∿",
          driftY: -32,
          driftX: 5,
          duration: 4.3,
          delay: 1.3,
        },
      ];
    case "thinking":
    case "reading":
    case "checking":
      return [
        {
          id: "c1",
          left: "18%",
          top: "36%",
          size: 9,
          color: "var(--claude-mineral)",
          symbol: "✦",
          driftY: -18,
          driftX: 5,
          duration: 2.8,
          delay: 0,
        },
        {
          id: "c2",
          left: "80%",
          top: "40%",
          size: 8,
          color: "var(--claude-sky)",
          symbol: "✧",
          driftY: -22,
          driftX: -5,
          duration: 3.0,
          delay: 0.8,
        },
      ];
    case "overloaded":
      return [
        {
          id: "o1",
          left: "16%",
          top: "48%",
          size: 10,
          color: "var(--claude-clay-hover)",
          symbol: "✦",
          driftY: -36,
          driftX: -8,
          duration: 1.7,
          delay: 0,
        },
        {
          id: "o2",
          left: "82%",
          top: "44%",
          size: 10,
          color: "var(--claude-error)",
          symbol: "✧",
          driftY: -34,
          driftX: 8,
          duration: 1.6,
          delay: 0.4,
        },
      ];
    case "booting":
    case "installing":
      return [
        {
          id: "b1",
          left: "20%",
          top: "56%",
          size: 9,
          color: "var(--claude-clay)",
          symbol: "✦",
          driftY: -28,
          driftX: 7,
          duration: 2.5,
          delay: 0,
        },
        {
          id: "b2",
          left: "78%",
          top: "54%",
          size: 9,
          color: "var(--claude-sky)",
          symbol: "✧",
          driftY: -30,
          driftX: -7,
          duration: 2.7,
          delay: 0.7,
        },
      ];
    case "recovery":
      return [
        {
          id: "r1",
          left: "22%",
          top: "34%",
          size: 9,
          color: "var(--claude-error)",
          symbol: "✧",
          driftY: -16,
          driftX: -4,
          duration: 3.3,
          delay: 0,
        },
        {
          id: "r2",
          left: "76%",
          top: "36%",
          size: 8,
          color: "var(--claude-clay)",
          symbol: "✦",
          driftY: -16,
          driftX: 4,
          duration: 3.5,
          delay: 1.0,
        },
      ];
  }
}

/**
 * Symmetric, calm architectural Glass Box stage aligned with Claude's warm parchment/charcoal
 * surface grammar: equal-height flanking slot cards, clean frameless display dome with
 * magnetic 3D tilt, 15 looping transparent animated sprites, and restrained semantic conduits.
 */
export function LadyBoxTerrarium({
  derived,
  runtimeLabel,
  projects,
  projectGroups = [],
  terminalCountsByProject,
  browserTabCount = 0,
  latencyLabel,
  compact = false,
  animateSprites = true,
  visible = true,
  spriteOverride = null,
  previewActive = false,
  previewLabel,
  hideMicroBar = false,
  bridgeActive = false,
  onAddProject,
  onSelectProject,
  onOpenSafety,
  onOpenNetwork,
  onOpenResources,
  onOpenBrowser,
}: LadyBoxTerrariumProps) {
  const [tapCount, setTapCount] = useState(0);
  const [tapPose, setTapPose] = useState<LadyBoxPlayfulPose | null>(null);
  const [pinnedPose, setPinnedPose] = useState<LadyBoxPlayfulPose | null>(null);
  const [burst, setBurst] = useState<RippleBurst | null>(null);
  const [capsuleScope, animateCapsule] = useAnimate<HTMLButtonElement>();

  const effectiveAnimate = animateSprites && visible;

  const triggerCapsuleBump = () => {
    if (!effectiveAnimate || !capsuleScope.current) return;
    try {
      void animateCapsule(
        capsuleScope.current,
        {
          scale: [1, 0.978, 1.014, 0.996, 1],
          rotateZ: [0, -0.8, 0.7, -0.25, 0],
        },
        { duration: 0.38, ease: MOTION_EASE },
      );
    } catch {
      // Ignore in headless environments without Web Animations API.
    }
  };

  // Smooth spring-driven 3D magnetic tilt + specular glare tracking (zero React re-renders on hover)
  const pointerX = useMotionValue(0);
  const pointerY = useMotionValue(0);
  const smoothX = useSpring(pointerX, { stiffness: 220, damping: 26, mass: 0.65 });
  const smoothY = useSpring(pointerY, { stiffness: 220, damping: 26, mass: 0.65 });
  const rotateY = useTransform(smoothX, [-0.5, 0.5], [-5.5, 5.5]);
  const rotateX = useTransform(smoothY, [-0.5, 0.5], [4.5, -4.5]);
  const spriteParallaxX = useTransform(smoothX, [-0.5, 0.5], [-3, 3]);
  const spriteParallaxY = useTransform(smoothY, [-0.5, 0.5], [-2.5, 2.5]);
  const glareX = useTransform(smoothX, [-0.5, 0.5], [-20, 20]);
  const glareY = useTransform(smoothY, [-0.5, 0.5], [-14, 14]);

  useEffect(() => {
    if (!effectiveAnimate) {
      pointerX.set(0);
      pointerY.set(0);
    }
  }, [effectiveAnimate, pointerX, pointerY]);

  useEffect(() => {
    if (!tapPose) return undefined;
    const timer = window.setTimeout(() => setTapPose(null), 5200);
    return () => window.clearTimeout(timer);
  }, [tapPose]);

  const activeSpriteId: LadyBoxSpriteId = spriteOverride ?? pinnedPose ?? tapPose ?? derived.mood;
  const activeAuraColor = isPlayfulPose(activeSpriteId)
    ? LADY_BOX_PLAYFUL_META[activeSpriteId].auraColor
    : derived.meta.auraColor;
  const activeSpriteLabel = isPlayfulPose(activeSpriteId)
    ? LADY_BOX_PLAYFUL_META[activeSpriteId].label
    : derived.meta.label;

  const spriteSrc = selectSpriteImage(activeSpriteId, { animated: effectiveAnimate });
  const ambientParticles = getAmbientParticles(activeSpriteId);
  const visibleProjects = projects.slice(0, compact ? 2 : 3);
  const overflowProjects = Math.max(0, projects.length - visibleProjects.length);

  const handleCapsuleMove = (event: MouseEvent<HTMLButtonElement>) => {
    if (!effectiveAnimate) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    pointerX.set((event.clientX - rect.left) / rect.width - 0.5);
    pointerY.set((event.clientY - rect.top) / rect.height - 0.5);
  };

  const handleCapsuleLeave = () => {
    pointerX.set(0);
    pointerY.set(0);
  };

  const handleTapGlass = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.max(16, Math.min(rect.width - 16, event.clientX - rect.left));
    const y = Math.max(16, Math.min(rect.height - 16, event.clientY - rect.top));
    const nextTap = tapCount + 1;
    setTapCount(nextTap);
    triggerCapsuleBump();

    const nextPose = pickTapPose(nextTap);
    if (!spriteOverride) {
      setPinnedPose(null);
      setTapPose(nextPose);
    }

    if (effectiveAnimate) {
      const isCombo = nextTap % 5 === 0;
      const sparkCount = isCombo ? 6 : 4;
      const sparks = Array.from({ length: sparkCount }, (_, idx) => {
        const angle = (Math.PI * 2 * idx) / sparkCount - Math.PI / 2 + (nextTap % 3) * 0.22;
        const dist = isCombo ? 44 : 32;
        return {
          id: idx,
          dx: Math.round(Math.cos(angle) * dist),
          dy: Math.round(Math.sin(angle) * dist) - 10,
          color: SPARK_PALETTE[(idx + nextTap) % SPARK_PALETTE.length] ?? "var(--claude-clay)",
          symbol: SPARK_SYMBOLS[(idx + nextTap) % SPARK_SYMBOLS.length] ?? "✦",
        };
      });
      setBurst({ id: nextTap, x, y, sparks });
    } else {
      setBurst(null);
    }
  };

  const handleCyclePose = () => {
    const currentIndex = pinnedPose ? LADY_BOX_PLAYFUL_ORDER.indexOf(pinnedPose) : -1;
    const nextPose =
      LADY_BOX_PLAYFUL_ORDER[(currentIndex + 1) % LADY_BOX_PLAYFUL_ORDER.length] ?? "peeking";
    setTapPose(null);
    setPinnedPose(nextPose);
    triggerCapsuleBump();
  };

  const isFlowActive = derived.meta.valveOpen && derived.running;
  const isAirlockHealthy = isFlowActive || (bridgeActive && derived.running);
  const isAirlockFault =
    derived.mood === "recovery" ||
    (derived.mood === "locked" &&
      derived.running &&
      !bridgeActive &&
      derived.exitRegionLabel !== "未配置代理（离线）");
  const isMailFlowActive = derived.running && projects.length > 0;
  const showHardwarePill =
    !hideMicroBar &&
    derived.running &&
    (derived.cpuPercent !== null || Boolean(derived.memorySummary));
  const showPoseControl = !hideMicroBar && !compact && !spriteOverride;
  const showBrowserPill =
    !hideMicroBar && derived.running && browserTabCount > 0 && Boolean(onOpenBrowser);

  const airlockStrokeColor = isAirlockHealthy
    ? "var(--success)"
    : derived.meta.scanning
      ? "var(--accent)"
      : isAirlockFault
        ? "var(--danger)"
        : "var(--inactive)";

  return (
    <section
      className={`ladybox-terrarium w-full relative isolate overflow-hidden rounded-xl border border-ds-card-border bg-ds-card ${
        compact ? "px-6 py-7 sm:px-7 sm:py-8" : "px-7 py-8 sm:px-9 sm:py-9"
      }`}
      aria-label="LadyBox 隔离环境实时状态视窗"
      data-box-mood={derived.mood}
      data-box-sprite={activeSpriteId}
    >
      {/* Whisper-quiet warm atmospheric focal wash behind the central display dome */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 transition-colors duration-700"
        style={{
          background:
            "radial-gradient(ellipse 46% 56% at 50% 48%, color-mix(in srgb, var(--box-aura) 9%, transparent) 0%, transparent 74%)",
          ["--box-aura" as string]: activeAuraColor,
        }}
      />

      {previewActive && (
        <div className="flex justify-center mb-4">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full border border-ds-card-border bg-paper text-xs font-medium text-strong">
            <WarmRayMark size={12} className="text-accent" />
            <span>状态预览：{previewLabel || activeSpriteLabel}</span>
          </span>
        </div>
      )}

      {/* Strictly vertically centered 3-column physical topology: Authorized Projects — Environment Stage — Network Proxy */}
      <div
        className={`grid items-center ${
          compact
            ? "grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-4"
            : "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-5"
        }`}
      >
        {/* LEFT: Controlled Project Slot */}
        <div
          className={`flex items-center gap-2 min-w-0 order-2 ${compact ? "md:order-1" : "lg:order-1"}`}
        >
          <div className="flex-1 min-w-0 min-h-[124px] rounded-lg border border-ds-card-border bg-paper dark:bg-chrome-dark px-4 py-3.5 flex flex-col justify-between gap-2.5 transition-colors duration-[60ms] hover:border-[var(--claude-border-strong)]">
            <div className="flex items-center justify-between gap-2 min-h-6">
              <span className="flex items-center gap-1.5 text-xs font-medium text-strong truncate">
                <Folder
                  size={14}
                  strokeWidth={1.65}
                  className="text-accent shrink-0"
                  aria-hidden="true"
                />
                <span>已授权项目</span>
              </span>
              {onAddProject && (
                <button
                  type="button"
                  className="claude-spring-press inline-flex items-center gap-1 h-6 px-2 rounded-sm border border-ds-card-border bg-ds-card text-xs font-medium text-muted hover:text-strong hover:border-[var(--claude-border-strong)] cursor-[var(--control-cursor,default)] shrink-0"
                  onClick={onAddProject}
                >
                  <Plus size={11} strokeWidth={1.65} aria-hidden="true" />
                  <span>添加项目</span>
                </button>
              )}
            </div>

            {visibleProjects.length > 0 ? (
              <ul className="list-none m-0 p-0 flex flex-col gap-1">
                {visibleProjects.map((path) => {
                  const name = projectName(path, [...projectGroups]);
                  const termCount = terminalCountsByProject?.get(path) ?? 0;
                  return (
                    <li key={path}>
                      <button
                        type="button"
                        className="w-full flex items-center gap-1.5 px-2 py-1 rounded-sm bg-ds-card/70 hover:bg-hover text-left text-xs text-ink cursor-[var(--control-cursor,default)] min-w-0 border-0 transition-colors duration-[60ms]"
                        title={path}
                        onClick={() => onSelectProject?.(path)}
                      >
                        <span
                          className="inline-block w-1.5 h-1.5 rounded-full bg-accent shrink-0"
                          aria-hidden="true"
                        />
                        <span className="truncate flex-1">{name}</span>
                        {termCount > 0 && (
                          <span className="text-2xs text-muted font-mono tabular-nums shrink-0">
                            {termCount}T
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
                {overflowProjects > 0 && (
                  <li className="text-xs text-muted px-2 tabular-nums">
                    +{overflowProjects} 个项目
                  </li>
                )}
              </ul>
            ) : (
              <div className="text-xs text-muted">暂无项目</div>
            )}
          </div>

          <svg
            aria-hidden="true"
            viewBox="0 0 44 40"
            className={`hidden ${compact ? "md:block" : "lg:block"} w-10 h-10 shrink-0 overflow-visible`}
          >
            <line
              x1="0"
              y1="20"
              x2="44"
              y2="20"
              stroke="var(--line)"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
            <line
              x1="0"
              y1="20"
              x2="44"
              y2="20"
              stroke={isMailFlowActive ? "var(--accent)" : "var(--inactive)"}
              strokeWidth="1.6"
              strokeDasharray={isMailFlowActive ? "4 5" : "2 5"}
              strokeLinecap="round"
              className={isMailFlowActive && effectiveAnimate ? "ladybox-pipe-flow" : "opacity-50"}
            />
            {isMailFlowActive && effectiveAnimate && (
              <m.circle
                cy="20"
                r="2.8"
                fill="var(--accent)"
                initial={{ cx: 4, opacity: 0 }}
                animate={{ cx: [4, 38], opacity: [0, 1, 1, 0] }}
                transition={{ duration: 1.9, repeat: Number.POSITIVE_INFINITY, ease: "easeInOut" }}
              />
            )}
            <circle
              cx="40"
              cy="20"
              r="2.8"
              fill={isMailFlowActive ? "var(--accent)" : "var(--claude-border-strong)"}
            />
          </svg>
        </div>

        {/* CENTER: Clean Warm Parchment/Charcoal Glass Showcase Frame (Zero Dark Pedestal) */}
        <div
          className={`relative flex flex-col items-center justify-center order-1 ${compact ? "md:order-2" : "lg:order-2"}`}
          style={{ perspective: 900 }}
        >
          <m.button
            ref={capsuleScope}
            type="button"
            onClick={handleTapGlass}
            onMouseMove={handleCapsuleMove}
            onMouseLeave={handleCapsuleLeave}
            data-no-press
            style={
              effectiveAnimate ? { rotateX, rotateY, transformStyle: "preserve-3d" } : undefined
            }
            aria-label={`当前状态：${derived.meta.label}`}
            className={`group relative flex items-center justify-center border-0 bg-transparent p-0 cursor-[var(--control-cursor,default)] focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-4 rounded-xl ${
              compact ? "w-[224px] h-[228px]" : "w-[254px] h-[258px]"
            }`}
          >
            {/* Restrained warm mood aura behind the display frame */}
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute -inset-3 rounded-xl blur-2xl transition-colors duration-700 ${
                effectiveAnimate ? "ladybox-aura-breathe" : "opacity-15"
              }`}
              style={{
                background: `radial-gradient(circle, ${activeAuraColor} 0%, transparent 72%)`,
              }}
            />

            {/* Pure stepped stone glass frame with warm dark-mode contour backlight */}
            <div className="relative w-full h-full rounded-xl overflow-hidden border border-[var(--claude-border-strong)] bg-[var(--claude-bg-elevated)] dark:bg-chrome shadow-[inset_0_1px_0_rgba(255,255,255,0.75),var(--claude-shadow-stage)] dark:shadow-[inset_0_1px_0_rgba(250,249,245,0.08),var(--claude-shadow-stage)]">
              {/* Whisper-soft inner warm surface tint */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 transition-colors duration-700"
                style={{
                  background: `radial-gradient(circle at 50% 44%, color-mix(in srgb, ${activeAuraColor} 9%, transparent) 0%, transparent 70%)`,
                }}
              />

              {/* Dark-mode warm radial backlight lifting the dark dress silhouette off the charcoal surface */}
              <div
                aria-hidden="true"
                className="pointer-events-none hidden dark:block absolute inset-0"
                style={{
                  background:
                    "radial-gradient(ellipse 68% 62% at 50% 62%, color-mix(in srgb, var(--accent) 18%, var(--paper)) 0%, color-mix(in srgb, var(--paper) 14%, transparent) 46%, transparent 76%)",
                }}
              />

              {/* Pointer-tracking delicate curved top-rim glass sheen */}
              <m.div
                aria-hidden="true"
                style={effectiveAnimate ? { x: glareX, y: glareY } : undefined}
                className="pointer-events-none absolute -inset-4 z-20"
              >
                <div
                  className="absolute inset-x-4 top-2 h-20 rounded-full blur-md opacity-70 dark:opacity-45"
                  style={{
                    background:
                      "radial-gradient(ellipse 85% 70% at 50% 15%, rgba(255, 255, 255, 0.34) 0%, rgba(255, 255, 255, 0.08) 52%, transparent 80%)",
                  }}
                />
              </m.div>

              {/* State-specific delicate floating ambient particles */}
              {effectiveAnimate && (
                <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-20">
                  {ambientParticles.map((p) => (
                    <m.span
                      key={`${activeSpriteId}-${p.id}`}
                      className="absolute font-medium select-none"
                      style={{
                        left: p.left,
                        top: p.top,
                        fontSize: p.size,
                        color: p.color,
                      }}
                      initial={{ opacity: 0, y: 0, x: 0, scale: 0.75 }}
                      animate={{
                        opacity: [0, 0.85, 0.8, 0],
                        y: [0, p.driftY],
                        x: [0, p.driftX],
                        scale: [0.75, 1.02, 0.85],
                      }}
                      transition={{
                        duration: p.duration,
                        delay: p.delay,
                        repeat: Number.POSITIVE_INFINITY,
                        ease: "easeInOut",
                      }}
                    >
                      {p.symbol ?? "✦"}
                    </m.span>
                  ))}
                </div>
              )}

              {/* Scanning light beam for checking / installing / booting */}
              {derived.meta.scanning && !isPlayfulPose(activeSpriteId) && effectiveAnimate && (
                <m.div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-4 h-8 z-20 opacity-55"
                  style={{
                    background: `linear-gradient(180deg, transparent 0%, ${activeAuraColor}34 50%, transparent 100%)`,
                    borderTop: `1px solid ${activeAuraColor}72`,
                  }}
                  initial={{ top: "14%" }}
                  animate={{ top: ["14%", "76%", "14%"] }}
                  transition={{
                    duration: 2.8,
                    repeat: Number.POSITIVE_INFINITY,
                    ease: "easeInOut",
                  }}
                />
              )}

              {/* Tap glass ripple + editorial floral burst */}
              <AnimatePresence>
                {effectiveAnimate && burst && (
                  <div
                    key={burst.id}
                    aria-hidden="true"
                    className="pointer-events-none absolute z-30"
                    style={{ left: burst.x, top: burst.y }}
                  >
                    <m.span
                      className="block rounded-full border-[1.5px] border-[var(--claude-clay)]/70"
                      style={{ width: 14, height: 14, marginLeft: -7, marginTop: -7 }}
                      initial={{ scale: 0.35, opacity: 0.85 }}
                      animate={{ scale: 5.2, opacity: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.55, ease: MOTION_EASE }}
                    />
                    {burst.sparks.map((sp) => (
                      <m.span
                        key={sp.id}
                        className="absolute left-0 top-0 -translate-x-1/2 -translate-y-1/2 text-xs font-medium"
                        style={{ color: sp.color }}
                        initial={{ x: 0, y: 0, scale: 0.45, opacity: 1 }}
                        animate={{
                          x: sp.dx,
                          y: sp.dy,
                          scale: [0.5, 1.15, 0.7],
                          opacity: [1, 1, 0],
                        }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.62, ease: MOTION_EASE }}
                      >
                        {sp.symbol}
                      </m.span>
                    ))}
                  </div>
                )}
              </AnimatePresence>

              {/* Soft natural contact shadow — replaces the dark bottom bar */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-8 bottom-3.5 h-5 rounded-full z-10"
                style={{
                  background:
                    "radial-gradient(ellipse at center, color-mix(in srgb, var(--claude-ink) 9%, transparent) 0%, transparent 72%)",
                }}
              />

              {/* Animated Lady Sprite with subtle depth parallax inside the clean display frame */}
              <m.div
                style={effectiveAnimate ? { x: spriteParallaxX, y: spriteParallaxY } : undefined}
                className="absolute inset-0 flex items-center justify-center p-3 z-10"
              >
                <AnimatePresence mode="wait" initial={false}>
                  <m.img
                    key={`${activeSpriteId}:${effectiveAnimate ? "anim" : "still"}`}
                    src={spriteSrc}
                    alt={`LadyBox 状态 - ${activeSpriteLabel}`}
                    draggable={false}
                    className={`object-contain select-none transition-transform duration-300 group-hover:scale-[1.025] ${
                      compact ? "w-[186px] h-[186px]" : "w-[216px] h-[216px]"
                    }`}
                    initial={{ opacity: 0, scale: 0.95, y: 4 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.97, y: -3 }}
                    transition={{ duration: 0.2, ease: MOTION_EASE }}
                  />
                </AnimatePresence>
              </m.div>
            </div>
          </m.button>
        </div>

        {/* RIGHT: Proxy Airlock */}
        <div className="flex items-center gap-2 min-w-0 order-3">
          <svg
            aria-hidden="true"
            viewBox="0 0 44 40"
            className={`hidden ${compact ? "md:block" : "lg:block"} w-10 h-10 shrink-0 overflow-visible`}
          >
            <line
              x1="0"
              y1="20"
              x2="44"
              y2="20"
              stroke="var(--line)"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
            <line
              x1="0"
              y1="20"
              x2="44"
              y2="20"
              stroke={airlockStrokeColor}
              strokeWidth="1.6"
              strokeDasharray={isAirlockHealthy ? "4 5" : "2 4"}
              strokeLinecap="round"
              className={
                (isAirlockHealthy || derived.meta.scanning) && effectiveAnimate
                  ? "ladybox-pipe-flow"
                  : "opacity-55"
              }
            />
            {isAirlockHealthy && effectiveAnimate && (
              <m.circle
                cy="20"
                r="2.8"
                fill="var(--success)"
                initial={{ cx: 4, opacity: 0 }}
                animate={{ cx: [4, 40], opacity: [0, 1, 1, 0] }}
                transition={{ duration: 1.7, repeat: Number.POSITIVE_INFINITY, ease: "easeInOut" }}
              />
            )}
            {derived.meta.scanning && effectiveAnimate && (
              <circle
                cx="22"
                cy="20"
                r="8"
                fill="none"
                stroke="var(--success)"
                strokeWidth="1.4"
                className="ladybox-radar-ring"
              />
            )}
            <circle
              cx="22"
              cy="20"
              r="6"
              fill="var(--ds-card)"
              stroke={airlockStrokeColor}
              strokeWidth="1.6"
            />
            <circle cx="22" cy="20" r="2.3" fill={airlockStrokeColor} />
          </svg>

          <div className="flex-1 min-w-0 min-h-[124px] rounded-lg border border-ds-card-border bg-paper dark:bg-chrome-dark px-4 py-3.5 flex flex-col justify-between gap-2.5 transition-colors duration-[60ms] hover:border-[var(--claude-border-strong)]">
            <div className="flex items-center justify-between gap-2 min-h-6">
              <span className="flex items-center gap-1.5 text-xs font-medium text-strong truncate">
                {derived.meta.valveOpen ? (
                  <ShieldCheck
                    size={14}
                    strokeWidth={1.65}
                    className="text-success shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <ShieldAlert
                    size={14}
                    strokeWidth={1.65}
                    className="text-accent shrink-0"
                    aria-hidden="true"
                  />
                )}
                <span>网络代理</span>
              </span>
              {onOpenSafety && (
                <button
                  type="button"
                  className="claude-spring-press inline-flex items-center h-6 px-2 rounded-sm border border-ds-card-border bg-ds-card text-xs font-medium text-muted hover:text-strong hover:border-[var(--claude-border-strong)] cursor-[var(--control-cursor,default)] shrink-0"
                  onClick={onOpenSafety}
                >
                  检查
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onOpenNetwork ?? onOpenSafety}
              className="w-full text-left p-0 bg-transparent border-0 cursor-[var(--control-cursor,default)] flex flex-col gap-1 min-w-0 group"
            >
              <span className="flex items-center justify-between gap-2 text-xs font-medium text-strong group-hover:text-accent transition-colors duration-[60ms]">
                <span className="truncate">{derived.exitRegionLabel}</span>
                {latencyLabel && (
                  <span className="text-2xs font-mono tabular-nums text-success shrink-0">
                    {latencyLabel}
                  </span>
                )}
              </span>
              {derived.criticalChecksTotal > 0 && (
                <span className="text-xs text-muted leading-[1.55] truncate tabular-nums">
                  {`检查 ${derived.criticalChecksPassed} / ${derived.criticalChecksTotal}`}
                </span>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Centered micro-bar below the aligned 3-column axis: pose switcher (when enabled) + real telemetry pills */}
      {(showPoseControl || showHardwarePill || showBrowserPill) && (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5">
          {showPoseControl && (
            <>
              <button
                type="button"
                onClick={handleCyclePose}
                className="claude-spring-press inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border border-ds-card-border bg-paper dark:bg-chrome-dark text-xs font-medium text-muted hover:text-strong hover:border-[var(--claude-border-strong)] cursor-[var(--control-cursor,default)]"
              >
                <Shuffle size={11} strokeWidth={1.65} className="text-accent" aria-hidden="true" />
                <span>
                  {pinnedPose
                    ? `${LADY_BOX_PLAYFUL_META[pinnedPose].shortLabel} · 切换预览`
                    : "切换预览"}
                </span>
              </button>
              {pinnedPose && (
                <button
                  type="button"
                  onClick={() => setPinnedPose(null)}
                  className="claude-spring-press inline-flex items-center gap-1 h-6 px-2 rounded-full border border-ds-card-border bg-paper dark:bg-chrome-dark text-xs text-muted hover:text-strong hover:border-[var(--claude-border-strong)] cursor-[var(--control-cursor,default)]"
                >
                  <RotateCcw size={11} strokeWidth={1.65} aria-hidden="true" />
                  <span>实时</span>
                </button>
              )}
            </>
          )}

          {showHardwarePill && (
            <button
              type="button"
              onClick={onOpenResources}
              className="claude-spring-press inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border border-ds-card-border bg-paper dark:bg-chrome-dark text-xs text-muted hover:text-strong hover:border-[var(--claude-border-strong)] cursor-[var(--control-cursor,default)]"
            >
              <Cpu size={11} strokeWidth={1.65} aria-hidden="true" />
              <span className="font-mono tabular-nums">
                {derived.cpuPercent !== null ? `CPU ${derived.cpuPercent}%` : runtimeLabel}
              </span>
              {Boolean(derived.memorySummary) && (
                <>
                  <span className="text-line">/</span>
                  <HardDrive size={11} strokeWidth={1.65} aria-hidden="true" />
                  <span className="font-mono tabular-nums">{derived.memorySummary}</span>
                </>
              )}
            </button>
          )}

          {showBrowserPill && onOpenBrowser && (
            <button
              type="button"
              onClick={onOpenBrowser}
              className="claude-spring-press inline-flex items-center gap-1 h-6 px-2.5 rounded-full border border-ds-card-border bg-paper dark:bg-chrome-dark text-xs text-muted hover:text-strong hover:border-[var(--claude-border-strong)] cursor-[var(--control-cursor,default)]"
            >
              <Globe2 size={11} strokeWidth={1.65} aria-hidden="true" />
              <span className="tabular-nums">{browserTabCount} 网页</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}
