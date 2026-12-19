import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Folder,
  Globe2,
  HardDrive,
  LoaderCircle,
  Plus,
  Power,
  RotateCcw,
  Shield,
  Shuffle,
} from "lucide-react";
import { useAnimate, useMotionValue, useSpring, useTransform } from "motion/react";
import { type MouseEvent, memo, useCallback, useEffect, useRef, useState } from "react";
import { queryKeys } from "../../api/query-client";
import { ToneButton, ToneGlass, ToneGlassPill } from "../../components/tone";
import { WarmRayMark } from "../../components/WarmRayMark";
import { AnimatePresence, MOTION_EASE, m } from "../../motion";
import { useActiveQueryClient } from "../../panel-helpers";
import { type ProjectGroup, projectName, useAppearanceStore } from "../../stores";
import type { ProxyState } from "../../types/workbench";
import type { ClaudeProvidersState } from "../providers/types";
import { type BoxTimePhase, getBoxTimePhase, getBoxWhisper } from "./boxAmbiance";
import { selectSpriteImage } from "./boxAssets";
import { LADY_BOX_PROPS } from "./boxPropsAssets";
import { playBoxSound } from "./boxSound";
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
  /** Suppresses live proxy/provider metadata when simulating system moods on BoxStatusPage. */
  previewingMood?: boolean;
  /** Optional selected proxy exit node name (falls back to React Query proxy cache). */
  selectedProxyNode?: string;
  /** Optional local proxy listen port (falls back to React Query proxy cache). */
  proxyPort?: number;
  /** True while the user is dragging a Finder folder over the drop target to authorize it. */
  dragProjectHover?: boolean;
  onAddProject?: () => void;
  onSelectProject?: (path: string) => void;
  onOpenSafety?: () => void;
  onOpenNetwork?: () => void;
  onOpenResources?: () => void;
  onOpenBrowser?: () => void;
  /** Optional wake-and-boot action triggered directly by tapping the sleeping character. */
  onWakeStart?: () => void;
  /** Disables the tap-to-wake trigger while busy or disconnected. */
  wakeDisabled?: boolean;
}

interface RippleBurst {
  id: number;
  x: number;
  y: number;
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

const SPARK_PALETTE = [
  "var(--tone-accent)",
  "var(--tone-accent-hover)",
  "var(--tone-success)",
  "var(--tone-info)",
] as const;
const SPARK_SYMBOLS = ["✦", "✿", "✧", "·"] as const;
const TAP_STICKER_POOL = [LADY_BOX_PROPS.stickerEnvelope, LADY_BOX_PROPS.stickerMarigold] as const;

const NIGHT_FIREFLIES = [
  { id: "ff1", left: "16%", top: "24%", delay: 0, duration: 4.8 },
  { id: "ff2", left: "82%", top: "30%", delay: 1.4, duration: 5.4 },
  { id: "ff3", left: "74%", top: "66%", delay: 0.7, duration: 4.3 },
] as const;
const OPAQUE_HEX_NODE_ID_RE = /^[0-9a-f]{16,}$/i;

/**
 * Resolves `proxy.selected` (which may be a 24-char hex node ID from `/api/proxy`)
 * against `proxy.sources[].nodes[]` to surface the human-readable node name,
 * falling back to `已选代理节点` rather than exposing raw hex hashes.
 */
export function resolveSelectedProxyNodeLabel(
  proxy?: ProxyState | null,
  overrideLabel?: string,
): string {
  const candidate = (overrideLabel ?? proxy?.selected ?? "").trim();
  if (!candidate) return "";

  const rawSources = Array.isArray(proxy?.sources) ? proxy.sources : [];
  for (const source of rawSources) {
    if (!source || typeof source !== "object") continue;
    const nodes = Array.isArray((source as { nodes?: unknown }).nodes)
      ? ((source as { nodes: Array<{ id?: string; name?: string }> }).nodes ?? [])
      : [];
    const matched = nodes.find((node) => node?.id === candidate);
    const resolvedName = matched?.name?.trim();
    if (resolvedName) return resolvedName;
  }

  if (OPAQUE_HEX_NODE_ID_RE.test(candidate)) {
    const routeName = Array.isArray(proxy?.route) ? String(proxy.route[0] ?? "").trim() : "";
    if (routeName && !OPAQUE_HEX_NODE_ID_RE.test(routeName)) return routeName;
    return "已选代理节点";
  }

  return candidate;
}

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

function ParticleGlyph({ symbol = "✦", size }: { symbol?: string; size: number }) {
  switch (symbol) {
    case "·":
      return (
        <svg width={size} height={size} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <circle cx="6" cy="6" r="2.2" />
        </svg>
      );
    case "◇":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          aria-hidden="true"
        >
          <polygon points="6,1.5 10.5,6 6,10.5 1.5,6" />
        </svg>
      );
    case "✧":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 1L7.3 4.7L11 6L7.3 7.3L6 11L4.7 7.3L1 6L4.7 4.7Z" />
        </svg>
      );
    case "✿":
      return (
        <svg width={size} height={size} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <circle cx="6" cy="3" r="2" />
          <circle cx="9" cy="6" r="2" />
          <circle cx="6" cy="9" r="2" />
          <circle cx="3" cy="6" r="2" />
          <circle cx="6" cy="6" r="1.4" fill="var(--tone-bg)" />
        </svg>
      );
    case "∿":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M1.5 6.5C3 3.5 4.5 3.5 6 6C7.5 8.5 9 8.5 10.5 5.5" />
        </svg>
      );
    default:
      return (
        <svg width={size} height={size} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <path d="M6 0.8L7.4 4.6L11.2 6L7.4 7.4L6 11.2L4.6 7.4L0.8 6L4.6 4.6Z" />
        </svg>
      );
  }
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
          color: "var(--tone-accent)",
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
          color: "var(--tone-ink-muted)",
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
          color: "var(--tone-ink-faint)",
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
          color: "var(--tone-accent)",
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
          color: "var(--tone-info)",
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
          color: "var(--tone-success)",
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
          color: "var(--tone-accent)",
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
          color: "var(--tone-success)",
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
          color: "var(--tone-info)",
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
          color: "var(--tone-accent)",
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
          color: "var(--tone-success)",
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
          color: "var(--tone-info)",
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
          color: "var(--tone-warning)",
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
          color: "var(--tone-ink-faint)",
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
          color: "var(--tone-success)",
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
          color: "var(--tone-info)",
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
          color: "var(--tone-warning)",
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
          color: "var(--tone-danger)",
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
          color: "var(--tone-accent)",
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
          color: "var(--tone-info)",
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
          color: "var(--tone-danger)",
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
          color: "var(--tone-warning)",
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
 * Symmetric, calm architectural Glass Box stage aligned with Tone UI v1.3 warm-neutral
 * content planes: equal-height flanking slot cards, borderless hero stage with magnetic 3D tilt,
 * 15 looping transparent animated sprites, and restrained semantic conduits.
 */
export const LadyBoxTerrarium = memo(function LadyBoxTerrarium({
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
  previewingMood = false,
  selectedProxyNode,
  proxyPort,
  dragProjectHover = false,
  onAddProject,
  onSelectProject,
  onOpenSafety,
  onOpenNetwork,
  onOpenResources,
  onOpenBrowser,
  onWakeStart,
  wakeDisabled = false,
}: LadyBoxTerrariumProps) {
  const activeQueryClient = useActiveQueryClient();
  const { data: cachedProxy } = useQuery<ProxyState | null>(
    {
      queryKey: queryKeys.proxy(),
      queryFn: async () => null,
      enabled: false,
    },
    activeQueryClient,
  );
  const { data: cachedProviders } = useQuery<ClaudeProvidersState | null>(
    {
      queryKey: queryKeys.providers.list(),
      queryFn: async () => null,
      enabled: false,
    },
    activeQueryClient,
  );
  const soundEffects = useAppearanceStore((state) => state.appearance.soundEffects);
  const [tapCount, setTapCount] = useState(0);
  const [tapPose, setTapPose] = useState<LadyBoxPlayfulPose | null>(null);
  const [pinnedPose, setPinnedPose] = useState<LadyBoxPlayfulPose | null>(null);
  const [burst, setBurst] = useState<RippleBurst | null>(null);
  const [timePhase, setTimePhase] = useState<BoxTimePhase>(() => getBoxTimePhase());
  const [capsuleScope, animateCapsule] = useAnimate<HTMLButtonElement>();
  const prevAirlockHealthyRef = useRef<boolean | null>(null);

  const effectiveAnimate = animateSprites && visible;

  useEffect(() => {
    if (!visible) return undefined;
    setTimePhase(getBoxTimePhase());
    const timer = window.setInterval(() => setTimePhase(getBoxTimePhase()), 5 * 60_000);
    return () => window.clearInterval(timer);
  }, [visible]);

  const triggerCapsuleBump = useCallback(() => {
    if (!effectiveAnimate || !capsuleScope.current) return;
    try {
      void animateCapsule(
        capsuleScope.current,
        {
          scale: [1, 0.978, 1.014, 0.996, 1],
          rotateZ: [0, -0.8, 0.7, -0.25, 0],
        },
        { duration: 0.24, ease: MOTION_EASE },
      );
    } catch {
      // Ignore in headless environments without Web Animations API.
    }
  }, [animateCapsule, capsuleScope, effectiveAnimate]);

  // Smooth spring-driven 3D magnetic tilt + specular glare tracking (zero React re-renders on hover)
  const pointerX = useMotionValue(0);
  const pointerY = useMotionValue(0);
  const smoothX = useSpring(pointerX, { stiffness: 220, damping: 26, mass: 0.65 });
  const smoothY = useSpring(pointerY, { stiffness: 220, damping: 26, mass: 0.65 });
  const rotateY = useTransform(smoothX, [-0.5, 0.5], [-5.5, 5.5]);
  const rotateX = useTransform(smoothY, [-0.5, 0.5], [4.5, -4.5]);
  const spriteParallaxX = useTransform(smoothX, [-0.5, 0.5], [-3, 3]);
  const spriteParallaxY = useTransform(smoothY, [-0.5, 0.5], [-2.5, 2.5]);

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

  const activeSpriteId: LadyBoxSpriteId =
    spriteOverride ?? (dragProjectHover ? "peeking" : (pinnedPose ?? tapPose ?? derived.mood));
  const activeAuraColor = isPlayfulPose(activeSpriteId)
    ? LADY_BOX_PLAYFUL_META[activeSpriteId].auraColor
    : derived.meta.auraColor;
  const activeSpriteLabel = isPlayfulPose(activeSpriteId)
    ? LADY_BOX_PLAYFUL_META[activeSpriteId].label
    : derived.meta.label;
  const activeWhisper = getBoxWhisper(activeSpriteId, timePhase, { dragHover: dragProjectHover });

  const spriteSrc = selectSpriteImage(activeSpriteId, { animated: effectiveAnimate });
  const ambientParticles = getAmbientParticles(activeSpriteId);
  const visibleProjects = projects.slice(0, compact ? 2 : 3);
  const overflowProjects = Math.max(0, projects.length - visibleProjects.length);

  const handleCapsuleMove = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      if (!effectiveAnimate) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      pointerX.set((event.clientX - rect.left) / rect.width - 0.5);
      pointerY.set((event.clientY - rect.top) / rect.height - 0.5);
    },
    [effectiveAnimate, pointerX, pointerY],
  );

  const handleCapsuleLeave = useCallback(() => {
    pointerX.set(0);
    pointerY.set(0);
  }, [pointerX, pointerY]);

  const wakeMode = Boolean(!derived.running && derived.mood === "sleeping" && onWakeStart);

  const handleTapGlass = (event: MouseEvent<HTMLButtonElement>) => {
    if (wakeMode) {
      if (wakeDisabled) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const x = Math.max(16, Math.min(rect.width - 16, event.clientX - rect.left));
      const y = Math.max(16, Math.min(rect.height - 16, event.clientY - rect.top));
      const nextTap = tapCount + 1;
      setTapCount(nextTap);
      triggerCapsuleBump();
      playBoxSound("lantern", soundEffects);
      if (effectiveAnimate) {
        const sparks = Array.from({ length: 6 }, (_, idx) => {
          const angle = (Math.PI * 2 * idx) / 6 - Math.PI / 2;
          return {
            id: idx,
            dx: Math.round(Math.cos(angle) * 38),
            dy: Math.round(Math.sin(angle) * 38) - 10,
            color: SPARK_PALETTE[idx % SPARK_PALETTE.length] ?? "var(--tone-accent)",
            symbol: SPARK_SYMBOLS[idx % SPARK_SYMBOLS.length] ?? "✦",
          };
        });
        setBurst({ id: nextTap, x, y, sparks, stickers: [] });
      }
      onWakeStart?.();
      return;
    }

    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.max(16, Math.min(rect.width - 16, event.clientX - rect.left));
    const y = Math.max(16, Math.min(rect.height - 16, event.clientY - rect.top));
    const nextTap = tapCount + 1;
    setTapCount(nextTap);
    triggerCapsuleBump();
    playBoxSound(nextTap % 5 === 0 ? "combo" : "tap", soundEffects);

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
          color: SPARK_PALETTE[(idx + nextTap) % SPARK_PALETTE.length] ?? "var(--tone-accent)",
          symbol: SPARK_SYMBOLS[(idx + nextTap) % SPARK_SYMBOLS.length] ?? "✦",
        };
      });
      const stickerCount = isCombo ? 4 : 2;
      const stickers = Array.from({ length: stickerCount }, (_, idx) => {
        const spread = isCombo ? [-46, -18, 18, 46] : [-26, 26];
        const lift = isCombo ? [-48, -62, -60, -46] : [-42, -36];
        const rot = isCombo ? [-18, -8, 10, 20] : [-14, 14];
        return {
          id: idx,
          dx: spread[idx] ?? 0,
          dy: lift[idx] ?? -40,
          rot: rot[idx] ?? 0,
          size: isCombo ? 26 : 22,
          src:
            TAP_STICKER_POOL[(idx + nextTap) % TAP_STICKER_POOL.length] ??
            LADY_BOX_PROPS.stickerMarigold,
        };
      });
      setBurst({ id: nextTap, x, y, sparks, stickers });
    } else {
      setBurst(null);
    }
  };

  const handleCyclePose = useCallback(() => {
    const currentIndex = pinnedPose ? LADY_BOX_PLAYFUL_ORDER.indexOf(pinnedPose) : -1;
    const nextPose =
      LADY_BOX_PLAYFUL_ORDER[(currentIndex + 1) % LADY_BOX_PLAYFUL_ORDER.length] ?? "peeking";
    setTapPose(null);
    setPinnedPose(nextPose);
    triggerCapsuleBump();
  }, [pinnedPose, triggerCapsuleBump]);

  const isFlowActive = derived.meta.valveOpen && derived.running;
  const isAirlockHealthy = isFlowActive || (bridgeActive && derived.running);

  useEffect(() => {
    const prev = prevAirlockHealthyRef.current;
    prevAirlockHealthyRef.current = isAirlockHealthy;
    if (prev === null || prev === isAirlockHealthy || previewingMood) return;
    playBoxSound(isAirlockHealthy ? "lantern" : "seal", soundEffects);
  }, [isAirlockHealthy, previewingMood, soundEffects]);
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
    ? "var(--tone-success)"
    : derived.meta.scanning
      ? "var(--tone-accent)"
      : isAirlockFault
        ? "var(--tone-danger)"
        : "var(--tone-border-strong)";

  const effectiveSelectedNode = previewingMood
    ? ""
    : resolveSelectedProxyNodeLabel(cachedProxy, selectedProxyNode);
  const rawProxyPort =
    proxyPort ??
    (typeof cachedProxy?.port === "number" && cachedProxy.port > 0 ? cachedProxy.port : undefined);
  const activeCachedProvider =
    cachedProviders?.active_mode === "provider"
      ? (cachedProviders.providers.find((item) => item.id === cachedProviders.active_provider_id) ??
        null)
      : null;
  const cachedProviderName = activeCachedProvider?.name?.trim() || "";
  const cachedProviderModel = activeCachedProvider?.default_model?.trim() || "";

  const renderProxyStatusGlyph = () => {
    if (isAirlockHealthy) {
      return (
        <CheckCircle2
          size={12.5}
          strokeWidth={1.5}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-success)]"
          aria-hidden="true"
        />
      );
    }
    if (derived.meta.scanning) {
      return (
        <LoaderCircle
          size={12.5}
          strokeWidth={1.5}
          absoluteStrokeWidth
          className={
            effectiveAnimate
              ? "spin shrink-0 text-[var(--tone-accent)]"
              : "shrink-0 text-[var(--tone-accent)]"
          }
          aria-hidden="true"
        />
      );
    }
    if (isAirlockFault) {
      return (
        <AlertCircle
          size={12.5}
          strokeWidth={1.5}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-danger)]"
          aria-hidden="true"
        />
      );
    }
    return (
      <Shield
        size={12.5}
        strokeWidth={1.5}
        absoluteStrokeWidth
        className="shrink-0 text-[var(--tone-ink-faint)]"
        aria-hidden="true"
      />
    );
  };

  let secondaryLeftLabel = "";
  let secondaryRightLabel = "";
  if (effectiveSelectedNode) {
    secondaryLeftLabel =
      effectiveSelectedNode === "已选代理节点"
        ? effectiveSelectedNode
        : `节点 · ${effectiveSelectedNode}`;
    secondaryRightLabel = rawProxyPort ? `:${rawProxyPort}` : "";
  } else if (bridgeActive) {
    secondaryLeftLabel =
      cachedProviderName && !derived.exitRegionLabel.includes(cachedProviderName)
        ? `桥接 · ${cachedProviderName}`
        : cachedProviderModel || "本机模型桥接";
    secondaryRightLabel = "零直连";
  } else if (derived.meta.valveOpen) {
    secondaryLeftLabel = "全局代理转发";
    secondaryRightLabel = "零直连";
  } else {
    secondaryLeftLabel = "零直连隔离";
    secondaryRightLabel = derived.exitRegionLabel.includes("未配置代理") ? "" : "未选节点";
  }

  return (
    <section
      className={`ladybox-terrarium relative isolate w-full overflow-visible border-0 bg-transparent shadow-none ${
        compact ? "px-1 py-2 sm:px-2 sm:py-3" : "px-2 py-3 sm:px-4 sm:py-4"
      }`}
      aria-label="LadyBox 隔离环境实时状态视窗"
      data-box-mood={derived.mood}
      data-box-sprite={activeSpriteId}
    >
      {/* Whisper-soft monochrome grounding vignette behind the character stage */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -inset-6 -z-10 transition-colors duration-200 ease-[var(--tone-ease-out)]"
        style={{
          background:
            "radial-gradient(ellipse 36% 44% at 50% 48%, color-mix(in srgb, var(--box-aura) 5%, transparent) 0%, transparent 70%)",
          ["--box-aura" as string]: activeAuraColor,
        }}
      />

      {previewActive && (
        <div className="mb-4 flex justify-center">
          <ToneGlassPill
            variant="regular"
            icon={<WarmRayMark size={12} className="text-[var(--tone-accent)]" />}
            className="text-xs font-medium text-[var(--tone-ink)]"
          >
            状态预览：{previewLabel || activeSpriteLabel}
          </ToneGlassPill>
        </div>
      )}

      {/* Strictly vertically centered 3-column physical topology: Authorized Projects — Borderless Hero — Network Proxy */}
      <div
        className={`grid items-center ${
          compact
            ? "grid-cols-1 gap-3.5 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
            : "grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
        }`}
      >
        {/* LEFT: Controlled Project Slot — Warm-Neutral Surface Card */}
        <div
          className={`order-2 flex min-w-0 items-center gap-2 ${compact ? "md:order-1" : "lg:order-1"}`}
        >
          <div
            data-drop-active={dragProjectHover ? "true" : undefined}
            className={`tone-card tone-hover-card relative min-w-0 flex-1 overflow-visible rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-surface)] px-4 py-3.5 shadow-[var(--tone-shadow-xs)] transition-[border-color,background-color,box-shadow] duration-150 ${
              dragProjectHover
                ? "!border-[var(--tone-accent)] shadow-[var(--tone-shadow-focus)]"
                : ""
            }`}
          >
            <div className="relative z-10 flex flex-col gap-2.5">
              <div className="flex min-h-9 items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-strong">
                  <span
                    className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] transition-[box-shadow,background-color] duration-150 ${
                      dragProjectHover
                        ? "bg-[var(--tone-accent-soft)] shadow-[var(--tone-shadow-focus)]"
                        : ""
                    }`}
                  >
                    <img
                      src={LADY_BOX_PROPS.projectTray}
                      alt=""
                      draggable={false}
                      className={`h-7 w-7 object-contain select-none ${
                        effectiveAnimate ? "ladybox-sticker-float" : ""
                      }`}
                    />
                  </span>
                  <span className="truncate whitespace-nowrap">
                    {dragProjectHover ? "松手投递到盒子里" : "已授权项目"}
                  </span>
                </span>
                {onAddProject && (
                  <ToneButton
                    type="button"
                    variant="ghost"
                    size="xs"
                    aria-label="添加项目"
                    title="添加项目"
                    className="h-6 shrink-0 gap-1 rounded-[var(--tone-radius-pill)] px-2 text-xs font-medium text-muted hover:text-strong"
                    onClick={onAddProject}
                  >
                    <Plus size={12} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
                    <span>添加</span>
                  </ToneButton>
                )}
              </div>

              {visibleProjects.length > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {visibleProjects.map((path) => {
                    const name = projectName(path, [...projectGroups]);
                    const termCount = terminalCountsByProject?.get(path) ?? 0;
                    return (
                      <li key={path}>
                        <ToneButton
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="h-auto w-full min-w-0 justify-start gap-2 rounded-[var(--tone-radius-md)] px-2 py-1.5 text-left text-xs font-normal text-ink"
                          title={path}
                          onClick={() => onSelectProject?.(path)}
                        >
                          <Folder
                            size={12}
                            strokeWidth={1.5}
                            absoluteStrokeWidth
                            className="shrink-0 text-[var(--tone-accent)]"
                            aria-hidden="true"
                          />
                          <span className="flex-1 truncate">{name}</span>
                          {termCount > 0 && (
                            <span className="tone-tabular shrink-0 font-sans text-xs text-muted tabular-nums">
                              {termCount}T
                            </span>
                          )}
                        </ToneButton>
                      </li>
                    );
                  })}
                  {overflowProjects > 0 && (
                    <li className="tone-tabular px-2 pt-0.5 font-sans text-xs text-muted tabular-nums">
                      +{overflowProjects} 个项目
                    </li>
                  )}
                </ul>
              ) : (
                <div className="px-2 py-1.5 text-xs text-muted">暂无项目</div>
              )}
            </div>
          </div>

          <svg
            aria-hidden="true"
            viewBox="0 0 44 40"
            className={`hidden ${compact ? "md:block" : "lg:block"} h-9 w-9 shrink-0 overflow-visible`}
          >
            <line
              x1="0"
              y1="20"
              x2="44"
              y2="20"
              stroke="var(--tone-border)"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
            <line
              x1="0"
              y1="20"
              x2="44"
              y2="20"
              stroke={isMailFlowActive ? "var(--tone-accent)" : "var(--tone-border-strong)"}
              strokeWidth="1.35"
              strokeDasharray={isMailFlowActive ? "4 5" : "2 5"}
              strokeLinecap="round"
              className={isMailFlowActive && effectiveAnimate ? "ladybox-pipe-flow" : "opacity-50"}
            />
            {isMailFlowActive && effectiveAnimate && (
              <m.circle
                cy="20"
                r="2.4"
                fill="var(--tone-accent)"
                initial={{ cx: 4, opacity: 0 }}
                animate={{ cx: [4, 38], opacity: [0, 1, 1, 0] }}
                transition={{ duration: 1.9, repeat: Number.POSITIVE_INFINITY, ease: "easeInOut" }}
              />
            )}
            <circle
              cx="40"
              cy="20"
              r="2.3"
              fill={isMailFlowActive ? "var(--tone-accent)" : "var(--tone-border-strong)"}
            />
          </svg>
        </div>

        {/* CENTER: Borderless Floating Character Centerpiece */}
        <div
          className={`relative order-1 flex flex-col items-center justify-center ${compact ? "md:order-2" : "lg:order-2"}`}
          style={{ perspective: 900 }}
        >
          <m.button
            ref={capsuleScope}
            type="button"
            disabled={wakeMode && wakeDisabled}
            onClick={handleTapGlass}
            onMouseMove={handleCapsuleMove}
            onMouseLeave={handleCapsuleLeave}
            data-no-press
            style={
              effectiveAnimate ? { rotateX, rotateY, transformStyle: "preserve-3d" } : undefined
            }
            aria-label={wakeMode ? "启动隔离环境" : `当前状态：${derived.meta.label}`}
            title={wakeMode ? "轻点唤醒并启动隔离环境" : undefined}
            className={`tone-focus group relative flex items-center justify-center overflow-visible border-0 bg-transparent p-0 ${
              wakeMode && !wakeDisabled
                ? "cursor-pointer"
                : "cursor-[var(--control-cursor,default)]"
            } rounded-full disabled:cursor-default disabled:opacity-65 ${
              compact ? "h-[272px] w-[264px]" : "h-[296px] w-[288px]"
            }`}
          >
            {/* Soft organic radial aura behind the character */}
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute inset-2 rounded-full blur-2xl transition-opacity duration-200 ease-[var(--tone-ease-out)] ${
                effectiveAnimate ? "ladybox-aura-breathe" : "opacity-20"
              } ${wakeMode ? "group-hover:opacity-75" : ""}`}
              style={{
                background: `radial-gradient(circle, color-mix(in srgb, ${activeAuraColor} 32%, transparent) 0%, transparent 70%)`,
              }}
            />

            <div className="relative h-full w-full overflow-visible border-0 bg-transparent shadow-none">
              {/* Dark-mode subtle radial backlight lifting the dark dress silhouette off the warm-charcoal ground */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-3 hidden rounded-full dark:block"
                style={{
                  background:
                    "radial-gradient(circle at 50% 54%, color-mix(in srgb, var(--tone-accent) 18%, transparent) 0%, color-mix(in srgb, var(--tone-ink) 6%, transparent) 42%, transparent 72%)",
                }}
              />

              {/* Night-time ambient fireflies */}
              {timePhase === "night" &&
                effectiveAnimate &&
                NIGHT_FIREFLIES.map((fly) => (
                  <m.span
                    key={fly.id}
                    aria-hidden="true"
                    className="pointer-events-none absolute z-10 inline-flex items-center justify-center"
                    style={{
                      left: fly.left,
                      top: fly.top,
                      color: "var(--tone-accent)",
                    }}
                    initial={{ opacity: 0.12, y: 0 }}
                    animate={{ opacity: [0.12, 0.72, 0.18], y: [0, -7, 0] }}
                    transition={{
                      duration: fly.duration,
                      delay: fly.delay,
                      repeat: Number.POSITIVE_INFINITY,
                      ease: "easeInOut",
                    }}
                  >
                    <ParticleGlyph symbol="✦" size={7} />
                  </m.span>
                ))}

              {/* State-specific delicate floating ambient particles */}
              {effectiveAnimate && (
                <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-20">
                  {ambientParticles.map((p) => (
                    <m.span
                      key={`${activeSpriteId}-${p.id}`}
                      aria-hidden="true"
                      className="absolute inline-flex items-center justify-center select-none"
                      style={{
                        left: p.left,
                        top: p.top,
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
                      <ParticleGlyph symbol={p.symbol} size={p.size} />
                    </m.span>
                  ))}
                </div>
              )}

              {/* Soft-edged scanning light beam for checking / installing / booting */}
              {derived.meta.scanning && !isPlayfulPose(activeSpriteId) && effectiveAnimate && (
                <m.div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-8 z-20 h-7 rounded-full opacity-55"
                  style={{
                    background: `radial-gradient(ellipse at center, color-mix(in srgb, ${activeAuraColor} 24%, transparent) 0%, transparent 72%)`,
                  }}
                  initial={{ top: "18%" }}
                  animate={{ top: ["18%", "72%", "18%"] }}
                  transition={{
                    duration: 2.8,
                    repeat: Number.POSITIVE_INFINITY,
                    ease: "easeInOut",
                  }}
                />
              )}

              {/* Tap ripple + editorial floral & sticker burst */}
              <AnimatePresence>
                {effectiveAnimate && burst && (
                  <div
                    key={burst.id}
                    aria-hidden="true"
                    className="pointer-events-none absolute z-30"
                    style={{ left: burst.x, top: burst.y }}
                  >
                    <m.span
                      className="block rounded-full border-[1.5px] border-[var(--tone-accent)]/70"
                      style={{ width: 14, height: 14, marginLeft: -7, marginTop: -7 }}
                      initial={{ scale: 0.35, opacity: 0.85 }}
                      animate={{ scale: 5.2, opacity: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.55, ease: MOTION_EASE }}
                    />
                    {burst.sparks.map((sp) => (
                      <m.span
                        key={sp.id}
                        aria-hidden="true"
                        className="absolute top-0 left-0 inline-flex -translate-x-1/2 -translate-y-1/2 items-center justify-center"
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
                        <ParticleGlyph symbol={sp.symbol} size={11} />
                      </m.span>
                    ))}
                    {burst.stickers.map((st) => (
                      <m.img
                        key={`st-${st.id}`}
                        src={st.src}
                        alt=""
                        draggable={false}
                        className="absolute top-0 left-0 -translate-x-1/2 -translate-y-1/2 object-contain select-none"
                        style={{ width: st.size, height: st.size }}
                        initial={{ x: 0, y: 0, scale: 0.35, rotate: 0, opacity: 0 }}
                        animate={{
                          x: st.dx,
                          y: st.dy,
                          scale: [0.4, 1.12, 0.92],
                          rotate: st.rot,
                          opacity: [0, 1, 1, 0],
                        }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.82, ease: MOTION_EASE }}
                      />
                    ))}
                  </div>
                )}
              </AnimatePresence>

              {/* Soft elliptical floor contact shadow directly beneath her cushion */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-10 bottom-9 z-10 h-5 rounded-full"
                style={{
                  background:
                    "radial-gradient(ellipse at center, color-mix(in srgb, var(--tone-ink) 12%, transparent) 0%, transparent 72%)",
                }}
              />

              {/* Borderless Animated Lady Sprite with subtle depth parallax */}
              <m.div
                style={effectiveAnimate ? { x: spriteParallaxX, y: spriteParallaxY } : undefined}
                className="absolute inset-0 z-10 flex items-center justify-center pb-7"
              >
                <AnimatePresence mode="wait" initial={false}>
                  <m.img
                    key={`${activeSpriteId}:${effectiveAnimate ? "anim" : "still"}`}
                    src={spriteSrc}
                    alt={`LadyBox 状态 - ${activeSpriteLabel}`}
                    draggable={false}
                    className={`object-contain transition-[filter] duration-200 ease-[var(--tone-ease-out)] select-none ${
                      wakeMode ? "group-hover:brightness-[1.04]" : ""
                    } ${compact ? "h-[228px] w-[228px]" : "h-[252px] w-[252px]"}`}
                    initial={effectiveAnimate ? { opacity: 0, scale: 0.95, y: 4 } : false}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={effectiveAnimate ? { opacity: 0, scale: 0.97, y: -3 } : { opacity: 0 }}
                    transition={{ duration: effectiveAnimate ? 0.2 : 0, ease: MOTION_EASE }}
                  />
                </AnimatePresence>
              </m.div>

              {/* Floating Tone UI v1.3 pure-CSS glass whisper / wake pill beneath the character */}
              <div className="pointer-events-none absolute inset-x-0 bottom-1 z-20 flex justify-center">
                <ToneGlass
                  as="div"
                  tier="floating"
                  variant="regular"
                  rounded="pill"
                  className={`inline-flex h-6 max-w-[240px] items-center gap-1.5 px-2.5 text-xs font-medium whitespace-nowrap transition-[border-color,color,box-shadow] duration-200 select-none ${
                    wakeMode
                      ? "text-[var(--tone-ink-muted)] group-hover:border-[color-mix(in_srgb,var(--tone-warning)_52%,var(--tone-border-strong))] group-hover:text-[var(--tone-ink)] group-hover:shadow-[var(--tone-shadow-sm)]"
                      : "text-[var(--tone-ink-muted)]"
                  }`}
                >
                  {wakeMode ? (
                    <Power
                      size={11.5}
                      strokeWidth={1.5}
                      absoluteStrokeWidth
                      className="shrink-0 text-[var(--tone-warning)]"
                      aria-hidden="true"
                    />
                  ) : derived.meta.scanning ? (
                    <LoaderCircle
                      size={11.5}
                      strokeWidth={1.5}
                      absoluteStrokeWidth
                      className={
                        effectiveAnimate
                          ? "spin shrink-0 text-[var(--tone-accent)]"
                          : "shrink-0 text-[var(--tone-accent)]"
                      }
                      aria-hidden="true"
                    />
                  ) : (
                    <span
                      className="inline-flex shrink-0 items-center"
                      style={{ color: activeAuraColor }}
                      aria-hidden="true"
                    >
                      <WarmRayMark size={11.5} />
                    </span>
                  )}
                  <span className="truncate">{wakeMode ? "轻点唤醒" : activeWhisper}</span>
                </ToneGlass>
              </div>
            </div>
          </m.button>
        </div>

        {/* RIGHT: Proxy Airlock */}
        <div className="order-3 flex min-w-0 items-center gap-2">
          <svg
            aria-hidden="true"
            viewBox="0 0 44 40"
            className={`hidden ${compact ? "md:block" : "lg:block"} h-9 w-9 shrink-0 overflow-visible`}
          >
            <line
              x1="0"
              y1="20"
              x2="44"
              y2="20"
              stroke="var(--tone-border)"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
            <line
              x1="0"
              y1="20"
              x2="44"
              y2="20"
              stroke={airlockStrokeColor}
              strokeWidth="1.35"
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
                r="2.4"
                fill="var(--tone-success)"
                initial={{ cx: 4, opacity: 0 }}
                animate={{ cx: [4, 40], opacity: [0, 1, 1, 0] }}
                transition={{ duration: 1.7, repeat: Number.POSITIVE_INFINITY, ease: "easeInOut" }}
              />
            )}
            {derived.meta.scanning && effectiveAnimate && (
              <circle
                cx="22"
                cy="20"
                r="7.5"
                fill="none"
                stroke="var(--tone-success)"
                strokeWidth="1.3"
                className="ladybox-radar-ring"
              />
            )}
            <circle
              cx="22"
              cy="20"
              r="5.2"
              fill="var(--tone-bg-card)"
              stroke={airlockStrokeColor}
              strokeWidth="1.4"
            />
            <circle cx="22" cy="20" r="2" fill={airlockStrokeColor} />
          </svg>

          <div className="tone-card tone-hover-card relative min-w-0 flex-1 overflow-visible rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-surface)] px-4 py-3.5 shadow-[var(--tone-shadow-xs)]">
            <div className="relative z-10 flex flex-col gap-2.5">
              <div className="flex min-h-9 items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-strong">
                  <span
                    className={`relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] transition-colors duration-200 ease-[var(--tone-ease-out)] ${
                      isAirlockHealthy
                        ? "bg-[color-mix(in_srgb,var(--tone-success)_10%,var(--tone-bg-subtle))]"
                        : "bg-[var(--tone-bg-subtle)]"
                    }`}
                  >
                    <img
                      key={isAirlockHealthy ? "lantern-open" : "seal-closed"}
                      src={
                        isAirlockHealthy
                          ? LADY_BOX_PROPS.proxyLanternOpen
                          : LADY_BOX_PROPS.proxySealClosed
                      }
                      alt=""
                      draggable={false}
                      className={`h-7 w-7 object-contain select-none ${
                        effectiveAnimate ? "ladybox-sticker-float" : ""
                      }`}
                    />
                  </span>
                  <span className="truncate">网络代理</span>
                </span>
                {onOpenSafety && (
                  <ToneButton
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-6 shrink-0 rounded-[var(--tone-radius-pill)] px-2 text-xs font-medium text-muted hover:text-strong"
                    onClick={onOpenSafety}
                  >
                    检查
                  </ToneButton>
                )}
              </div>

              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={onOpenNetwork ?? onOpenSafety}
                className="group h-auto w-full min-w-0 rounded-[var(--tone-radius-md)] px-2 py-1.5 text-left font-normal"
              >
                <span className="flex w-full min-w-0 flex-col gap-1">
                  <span className="flex w-full min-w-0 items-center justify-between gap-2 text-xs font-medium text-strong">
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      {renderProxyStatusGlyph()}
                      <span className="truncate">{derived.exitRegionLabel}</span>
                    </span>
                    {latencyLabel ? (
                      <span className="tone-tabular shrink-0 font-sans text-xs text-[var(--tone-success-ink)] tabular-nums">
                        {latencyLabel}
                      </span>
                    ) : derived.criticalChecksTotal > 0 ? (
                      <span className="tone-tabular shrink-0 font-sans text-xs text-muted tabular-nums">
                        {`${derived.criticalChecksPassed}/${derived.criticalChecksTotal}`}
                      </span>
                    ) : null}
                  </span>

                  <span className="flex w-full min-w-0 items-center justify-between gap-2 text-xs text-muted">
                    <span className="truncate">{secondaryLeftLabel}</span>
                    {secondaryRightLabel && (
                      <span className="tone-tabular shrink-0 font-sans text-xs text-[var(--tone-ink-faint)] tabular-nums">
                        {secondaryRightLabel}
                      </span>
                    )}
                  </span>
                </span>
              </ToneButton>
            </div>
          </div>
        </div>
      </div>

      {/* Centered floating pure-CSS glass micro-bar below the aligned 3-column axis */}
      {(showPoseControl || showHardwarePill || showBrowserPill) && (
        <div className="mt-4 flex justify-center">
          <ToneGlass
            role="toolbar"
            aria-label="环境快捷状态栏"
            tier="floating"
            variant="elevated"
            rounded="pill"
            className="inline-flex flex-wrap items-center justify-center gap-1 px-1.5 py-1"
          >
            {showPoseControl && (
              <>
                <ToneButton
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={handleCyclePose}
                  className="h-6 gap-1.5 rounded-[var(--tone-radius-pill)] px-2.5 text-xs font-medium text-muted hover:text-strong"
                >
                  <Shuffle
                    size={11}
                    strokeWidth={1.5}
                    absoluteStrokeWidth
                    className="text-[var(--tone-accent)]"
                    aria-hidden="true"
                  />
                  <span>
                    {pinnedPose
                      ? `${LADY_BOX_PLAYFUL_META[pinnedPose].shortLabel} · 切换预览`
                      : "切换预览"}
                  </span>
                </ToneButton>
                {pinnedPose && (
                  <ToneButton
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setPinnedPose(null)}
                    className="h-6 gap-1 rounded-[var(--tone-radius-pill)] px-2 text-xs font-normal text-muted hover:text-strong"
                  >
                    <RotateCcw size={11} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
                    <span>实时</span>
                  </ToneButton>
                )}
              </>
            )}

            {showHardwarePill && (
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={onOpenResources}
                className="h-6 gap-1.5 rounded-[var(--tone-radius-pill)] px-2.5 text-xs font-normal text-muted hover:text-strong"
              >
                <Cpu size={11} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
                <span className="tone-tabular font-sans tabular-nums">
                  {derived.cpuPercent !== null ? `CPU ${derived.cpuPercent}%` : runtimeLabel}
                </span>
                {Boolean(derived.memorySummary) && (
                  <>
                    <span className="text-[var(--tone-border-strong)]">/</span>
                    <HardDrive size={11} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
                    <span className="tone-tabular font-sans tabular-nums">
                      {derived.memorySummary}
                    </span>
                  </>
                )}
              </ToneButton>
            )}

            {showBrowserPill && onOpenBrowser && (
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={onOpenBrowser}
                className="h-6 gap-1 rounded-[var(--tone-radius-pill)] px-2.5 text-xs font-normal text-muted hover:text-strong"
              >
                <Globe2 size={11} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
                <span className="tone-tabular font-sans tabular-nums">{browserTabCount} 网页</span>
              </ToneButton>
            )}
          </ToneGlass>
        </div>
      )}
    </section>
  );
});
