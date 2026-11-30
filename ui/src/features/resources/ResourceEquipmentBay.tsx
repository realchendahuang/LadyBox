import { Cpu, Gauge, Minus, Plus, RotateCcw } from "lucide-react";
import { useMotionValue, useSpring, useTransform } from "motion/react";
import {
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAppearance } from "../../appearance";
import {
  AnimatePresence,
  MOTION_EASE,
  m,
  reducedMotionMode,
  SPRING_SNAPPY,
  useReducedMotionActive,
} from "../../motion";
import { BTN_PRIMARY, BTN_QUIET, INPUT_BASE } from "../../panel-helpers";
import { useWorkbenchStore } from "../../stores";
import { useSettingsSearchTarget } from "../settings/SettingsPrimitives";
import { type EquipmentSpriteId, selectEquipmentImage } from "./equipmentAssets";

export interface ResourceEquipmentObservation {
  observed_at: string;
  cpu_percent?: number;
  cpus?: number;
  pressure?: boolean;
  host_pressure?: boolean;
  error?: string;
  guest?: {
    total_bytes: number;
    available_bytes: number;
    oom_kills?: number;
  };
}

export interface ResourceEquipmentData {
  running?: boolean;
  automatic?: boolean;
  memory_gib?: number;
  cpus?: number;
  min_memory_gib?: number;
  max_memory_gib?: number;
  min_cpus?: number;
  max_cpus?: number;
  recommended_memory_bytes?: number;
  recommended_cpus?: number;
  configured_memory_bytes?: number;
  configured_cpus?: number;
  restart_required?: boolean;
  observation?: ResourceEquipmentObservation;
}

export interface ResourceEquipmentDraft {
  automatic: boolean;
  memory_gib: number | "";
  cpus: number | "";
}

export interface ResourceEquipmentBayProps {
  data: ResourceEquipmentData;
  draft: ResourceEquipmentDraft;
  busy: boolean;
  starting: boolean;
  dirty: boolean;
  saved: boolean;
  onEdit: (key: "memory_gib" | "cpus", value: string) => void;
  onReset: () => void;
  onApplyRestart: () => void;
}

function formatGb(bytes?: number): string {
  return typeof bytes === "number" && Number.isFinite(bytes)
    ? `${(bytes / 1073741824).toFixed(1)} GB`
    : "";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function buildPresets(
  min: number,
  max: number,
  recommended: number,
  candidates: number[],
): number[] {
  const rec = clamp(Math.round(recommended), min, max);
  const pool = new Set<number>([min, rec, max]);
  for (const val of candidates) {
    if (val >= min && val <= max) pool.add(val);
  }
  const sorted = [...pool].sort((a, b) => a - b);
  if (sorted.length <= 5) return sorted;

  // Keep min, recommended, max and evenly pick intermediate presets up to 5 chips.
  const picked = new Set<number>([min, rec, max]);
  const midTarget = Math.round((min + max) / 2);
  const nearest = (target: number) =>
    sorted.reduce((best, cur) =>
      Math.abs(cur - target) < Math.abs(best - target) && !picked.has(cur) ? cur : best,
    );
  while (picked.size < 5 && picked.size < sorted.length) {
    const remaining = sorted.filter((n) => !picked.has(n));
    if (!remaining.length) break;
    const candidate =
      picked.size === 3 ? nearest(midTarget) : remaining[Math.floor(remaining.length / 2)];
    if (candidate === undefined || picked.has(candidate)) {
      const fallback = remaining[0];
      if (fallback !== undefined) picked.add(fallback);
    } else {
      picked.add(candidate);
    }
  }
  return [...picked].sort((a, b) => a - b);
}

function getMemoryTier(ratio: number): { label: string; tone: "sage" | "clay" | "amber" } {
  if (ratio >= 0.8) return { label: "充沛", tone: "clay" };
  if (ratio >= 0.4) return { label: "均衡", tone: "sage" };
  return { label: "轻盈", tone: "amber" };
}

function getCpuTier(ratio: number): { label: string; tone: "sage" | "clay" | "amber" } {
  if (ratio >= 0.85) return { label: "全核", tone: "clay" };
  if (ratio >= 0.45) return { label: "强劲", tone: "sage" };
  return { label: "节能", tone: "amber" };
}

const TIER_TONE_CLASS = {
  sage: "text-[var(--claude-mineral-deep)] dark:text-[color-mix(in_srgb,var(--success)_62%,var(--ink))] bg-[color-mix(in_srgb,var(--claude-mineral)_13%,transparent)] border-[color-mix(in_srgb,var(--claude-mineral)_26%,transparent)]",
  clay: "text-[var(--claude-clay-ink)] bg-[color-mix(in_srgb,var(--claude-clay)_13%,transparent)] border-[color-mix(in_srgb,var(--claude-clay)_26%,transparent)]",
  amber:
    "text-muted bg-[color-mix(in_srgb,var(--chrome-dark)_85%,transparent)] border-ds-card-border",
} as const;

interface EquipmentStageProps {
  spriteId: EquipmentSpriteId;
  alt: string;
  animateSprites: boolean;
  energyRatio: number;
  accentHue: "elixir" | "crystal";
  overlay?: ReactNode;
}

/**
 * Interactive glass showcase chamber for a single equipment illustration with subtle
 * pointer-responsive 3D parallax, warm aura modulation, and tap feedback sparks.
 */
function EquipmentStage({
  spriteId,
  alt,
  animateSprites,
  energyRatio,
  accentHue,
  overlay,
}: EquipmentStageProps) {
  const [pulseCount, setPulseCount] = useState(0);
  const [bouncing, setBouncing] = useState(false);
  const bounceTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (bounceTimerRef.current !== null) {
        window.clearTimeout(bounceTimerRef.current);
        bounceTimerRef.current = null;
      }
    },
    [],
  );

  const pointerX = useMotionValue(0);
  const pointerY = useMotionValue(0);
  const smoothX = useSpring(pointerX, { stiffness: 220, damping: 24, mass: 0.5 });
  const smoothY = useSpring(pointerY, { stiffness: 220, damping: 24, mass: 0.5 });
  const rotateY = useTransform(smoothX, [-0.5, 0.5], [-6, 6]);
  const rotateX = useTransform(smoothY, [-0.5, 0.5], [5, -5]);
  const shiftX = useTransform(smoothX, [-0.5, 0.5], [-4, 4]);
  const shiftY = useTransform(smoothY, [-0.5, 0.5], [-3, 3]);

  const handleMouseMove = (event: MouseEvent<HTMLButtonElement>) => {
    if (!animateSprites) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    pointerX.set((event.clientX - rect.left) / rect.width - 0.5);
    pointerY.set((event.clientY - rect.top) / rect.height - 0.5);
  };

  const handleMouseLeave = () => {
    pointerX.set(0);
    pointerY.set(0);
  };

  const triggerBounce = () => {
    setPulseCount((prev) => prev + 1);
    if (!animateSprites) return;
    if (bounceTimerRef.current !== null) {
      window.clearTimeout(bounceTimerRef.current);
    }
    setBouncing(true);
    bounceTimerRef.current = window.setTimeout(() => {
      bounceTimerRef.current = null;
      setBouncing(false);
    }, 260);
  };

  const auraOpacity = 0.14 + clamp(energyRatio, 0, 1) * 0.22;
  const auraColor =
    accentHue === "elixir"
      ? "radial-gradient(circle, color-mix(in srgb, var(--claude-clay) 42%, transparent) 0%, color-mix(in srgb, var(--claude-mineral) 24%, transparent) 48%, transparent 72%)"
      : "radial-gradient(circle, color-mix(in srgb, var(--claude-clay) 48%, transparent) 0%, color-mix(in srgb, var(--warning) 30%, transparent) 46%, transparent 72%)";

  const src = selectEquipmentImage(spriteId, { animated: animateSprites });

  return (
    <div className="equipment-stage relative flex items-center justify-center h-[168px] rounded-lg border border-ds-hairline/90 bg-[linear-gradient(180deg,color-mix(in_srgb,var(--chrome)_72%,var(--paper))_0%,color-mix(in_srgb,var(--chrome-dark)_52%,var(--paper))_100%)] dark:bg-[linear-gradient(180deg,color-mix(in_srgb,var(--chrome-dark)_72%,var(--paper))_0%,color-mix(in_srgb,var(--chrome)_56%,var(--paper))_100%)] overflow-hidden select-none [perspective:700px]">
      {/* Subtle editorial compass rings behind the equipment */}
      <svg
        viewBox="0 0 220 168"
        className="pointer-events-none absolute inset-0 w-full h-full opacity-45 dark:opacity-30"
        aria-hidden="true"
      >
        <circle
          cx="110"
          cy="86"
          r="56"
          fill="none"
          stroke="var(--line)"
          strokeWidth="1"
          strokeDasharray="3 5"
          className={animateSprites ? "equipment-orbit-ring" : undefined}
        />
        <circle
          cx="110"
          cy="86"
          r="74"
          fill="none"
          stroke="var(--line)"
          strokeWidth="0.75"
          opacity="0.65"
        />
      </svg>

      {/* Warm breathing energy halo modulated by configured capacity */}
      <m.div
        aria-hidden="true"
        className="pointer-events-none absolute w-[148px] h-[148px] rounded-full blur-2xl"
        style={{ background: auraColor }}
        animate={
          animateSprites
            ? { opacity: auraOpacity, scale: 0.88 + clamp(energyRatio, 0, 1) * 0.24 }
            : { opacity: auraOpacity * 0.85, scale: 0.96 }
        }
        transition={{ duration: 0.45, ease: MOTION_EASE }}
      />

      {/* Interactive animated equipment sprite */}
      <m.button
        type="button"
        data-no-press="true"
        aria-label={`查看${alt}动效`}
        onClick={triggerBounce}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        style={animateSprites ? { rotateX, rotateY, x: shiftX, y: shiftY } : undefined}
        animate={
          animateSprites ? { scale: bouncing ? 1.07 : 1, translateY: bouncing ? -4 : 0 } : undefined
        }
        transition={SPRING_SNAPPY}
        className="relative z-10 flex items-center justify-center w-full h-full p-0 border-0 bg-transparent cursor-[var(--control-cursor,pointer)] focus-visible:outline-2 focus-visible:outline-focus focus-visible:rounded-xl"
      >
        <img
          src={src}
          alt={alt}
          draggable={false}
          className={`w-[136px] h-[136px] object-contain drop-shadow-[0_10px_18px_rgba(20,20,19,0.12)] dark:drop-shadow-[0_12px_20px_rgba(0,0,0,0.45)] ${
            animateSprites ? "equipment-float" : ""
          }`}
        />
      </m.button>

      {/* Subtle tap shimmer ring */}
      <AnimatePresence>
        {pulseCount > 0 && animateSprites && (
          <m.span
            key={`ring-${pulseCount}`}
            aria-hidden="true"
            initial={{ opacity: 0.65, scale: 0.55 }}
            animate={{ opacity: 0, scale: 1.45 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.55, ease: MOTION_EASE }}
            className="pointer-events-none absolute z-0 w-24 h-24 rounded-full border border-[var(--claude-clay)]"
          />
        )}
      </AnimatePresence>

      {overlay}
    </div>
  );
}

/**
 * Interactive visual equipment bay for configuring guest VM memory and CPU cores.
 * Pairs illustrated animated equipment vessels with synced sliders, presets, core gems,
 * and accessible precision number inputs.
 */
export function ResourceEquipmentBay({
  data,
  draft,
  busy,
  starting,
  dirty,
  saved,
  onEdit,
  onReset,
  onApplyRestart,
}: ResourceEquipmentBayProps) {
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const { appearance } = useAppearance();
  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const animateSprites = windowVisible && !reducedMotion;

  const memorySearch = useSettingsSearchTarget<HTMLDivElement>("resources.memory");
  const cpuSearch = useSettingsSearchTarget<HTMLDivElement>("resources.cpus");

  const minMem = data.min_memory_gib || 2;
  const maxMem = Math.max(minMem, data.max_memory_gib ?? 24);
  const recMem = data.recommended_memory_bytes
    ? Math.round(data.recommended_memory_bytes / 1073741824)
    : Math.min(8, maxMem);
  const numericMem =
    typeof draft.memory_gib === "number" && Number.isFinite(draft.memory_gib)
      ? clamp(draft.memory_gib, minMem, maxMem)
      : minMem;
  const memRatio = maxMem > minMem ? (numericMem - minMem) / (maxMem - minMem) : 1;
  const memLiquidPercent = Math.round(22 + memRatio * 74);
  const memTier = getMemoryTier(memRatio);

  const minCpus = data.min_cpus || 1;
  const maxCpus = Math.max(minCpus, data.max_cpus ?? 8);
  const recCpus = data.recommended_cpus ?? maxCpus;
  const numericCpus =
    typeof draft.cpus === "number" && Number.isFinite(draft.cpus)
      ? clamp(draft.cpus, minCpus, maxCpus)
      : minCpus;
  const cpuRatio = maxCpus > minCpus ? (numericCpus - minCpus) / (maxCpus - minCpus) : 1;
  const cpuTier = getCpuTier(cpuRatio);

  const [hoveredCore, setHoveredCore] = useState<number | null>(null);

  const memPresets = useMemo(
    () => buildPresets(minMem, maxMem, recMem, [4, 8, 16, 24, 32]),
    [minMem, maxMem, recMem],
  );
  const cpuPresets = useMemo(
    () => buildPresets(minCpus, maxCpus, recCpus, [2, 4, 6, 8, 12]),
    [minCpus, maxCpus, recCpus],
  );

  // Live runtime metrics (only rendered when VM is running and sample is fresh)
  const observation = data.observation;
  const guest = observation?.guest;
  const fresh = Boolean(observation && Date.now() - Date.parse(observation.observed_at) < 10000);
  const liveMemUsedBytes =
    fresh && guest && Number.isFinite(guest.total_bytes - guest.available_bytes)
      ? Math.max(0, guest.total_bytes - guest.available_bytes)
      : null;
  const configuredMemCap =
    typeof data.configured_memory_bytes === "number" && data.configured_memory_bytes > 0
      ? data.configured_memory_bytes
      : null;
  const liveMemCapBytes =
    configuredMemCap && guest && configuredMemCap > guest.total_bytes
      ? configuredMemCap
      : (guest?.total_bytes ?? 0);
  const liveMemPercent =
    liveMemUsedBytes !== null && liveMemCapBytes > 0
      ? clamp(Math.round((liveMemUsedBytes / liveMemCapBytes) * 100), 0, 100)
      : null;
  const liveMemTitle =
    liveMemUsedBytes !== null && guest
      ? configuredMemCap && configuredMemCap - guest.total_bytes >= 256 * 1024 * 1024
        ? `已用 ${formatGb(liveMemUsedBytes)} / 当前弹性池 ${formatGb(guest.total_bytes)}（上限 ${formatGb(configuredMemCap)}）`
        : `已用 ${formatGb(liveMemUsedBytes)} / ${formatGb(guest.total_bytes)}`
      : undefined;
  const matchesRecommended = draft.memory_gib === recMem && draft.cpus === recCpus;
  const isDefaultAllocation = draft.automatic || matchesRecommended;
  const liveCpuPercent =
    fresh &&
    observation &&
    typeof observation.cpu_percent === "number" &&
    Number.isFinite(observation.cpu_percent)
      ? clamp(Math.round(observation.cpu_percent), 0, 100)
      : null;

  const coreGemCount = maxCpus <= 16 ? maxCpus : 12;
  const previewCoreCount = hoveredCore ?? numericCpus;

  const stepMemory = (delta: number) => {
    if (busy) return;
    onEdit("memory_gib", String(clamp(numericMem + delta, minMem, maxMem)));
  };

  const stepCpus = (delta: number) => {
    if (busy) return;
    onEdit("cpus", String(clamp(numericCpus + delta, minCpus, maxCpus)));
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 max-[680px]:grid-cols-1 gap-4">
        {/* Card 1: Memory Limit */}
        <div
          ref={memorySearch.ref}
          tabIndex={-1}
          data-settings-search-id="resources.memory"
          data-settings-search-highlighted={memorySearch.highlighted ? "true" : undefined}
          className={`equipment-card relative flex flex-col rounded-xl border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs overflow-hidden transition-shadow duration-150 ${
            memorySearch.highlighted ? "ring-2 ring-focus/40" : ""
          }`}
        >
          <div className="flex items-center justify-between gap-2 px-5 pt-4 pb-3">
            <div className="flex items-center gap-2 min-w-0">
              <Gauge
                size={15}
                strokeWidth={1.5}
                className="text-accent flex-none"
                aria-hidden="true"
              />
              <label
                htmlFor="resource-memory-input"
                className="text-[14px] font-medium text-strong truncate"
              >
                内存上限
              </label>
            </div>
            <div className="flex items-center gap-1.5 flex-none">
              {data.running && liveMemPercent !== null && (
                <span
                  className="px-2 py-0.5 rounded-full text-xs font-mono tabular-nums text-muted bg-chrome-dark/70 border border-ds-hairline"
                  title={liveMemTitle}
                >
                  实占 {liveMemPercent}%
                </span>
              )}
              <span
                className={`px-2 py-0.5 rounded-full text-xs font-medium border ${TIER_TONE_CLASS[memTier.tone]}`}
              >
                {memTier.label}
              </span>
            </div>
          </div>

          <div className="px-4">
            <EquipmentStage
              spriteId="memory_vessel"
              alt="内存上限"
              animateSprites={animateSprites}
              energyRatio={memRatio}
              accentHue="elixir"
              overlay={
                /* Graduated vertical level gauge synced to memory_gib */
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute right-3.5 top-3.5 bottom-3.5 w-[22px] rounded-full border border-ds-card-border/90 bg-paper/75 dark:bg-chrome-dark/70 p-[3px] flex flex-col justify-end overflow-hidden shadow-xs"
                >
                  <m.div
                    className="relative w-full rounded-full overflow-hidden"
                    style={{
                      background:
                        "linear-gradient(180deg, color-mix(in srgb, var(--claude-mineral) 82%, var(--paper)) 0%, var(--claude-clay) 100%)",
                    }}
                    animate={{ height: `${memLiquidPercent}%` }}
                    transition={SPRING_SNAPPY}
                  >
                    <div
                      className={`absolute inset-x-0 top-0 h-[3px] bg-white/55 ${
                        animateSprites ? "equipment-shimmer" : ""
                      }`}
                    />
                  </m.div>
                  {/* Subtle glass graduation ticks */}
                  <div className="pointer-events-none absolute inset-y-2.5 inset-x-1 flex flex-col justify-between">
                    <span className="h-px w-2 bg-strong/20 ml-auto" />
                    <span className="h-px w-1.5 bg-strong/15 ml-auto" />
                    <span className="h-px w-2 bg-strong/20 ml-auto" />
                    <span className="h-px w-1.5 bg-strong/15 ml-auto" />
                  </div>
                </div>
              }
            />
          </div>

          {/* Readout + Slider + Presets */}
          <div className="flex flex-col gap-3.5 px-5 pt-4 pb-4 flex-1">
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-1.5">
                <span className="font-serif text-[32px] leading-none font-medium tracking-[-0.02em] text-strong tabular-nums">
                  {draft.memory_gib === "" ? "—" : draft.memory_gib}
                </span>
                <span className="text-xs font-medium text-muted">GB</span>
              </div>
              <span className="text-xs text-muted tabular-nums">
                {minMem}–{maxMem} GB
                {formatGb(data.recommended_memory_bytes)
                  ? ` · 默认 ${formatGb(data.recommended_memory_bytes)}`
                  : ""}
              </span>
            </div>

            {/* Custom range slider */}
            <input
              type="range"
              aria-label="拖动调整内存上限"
              min={minMem}
              max={maxMem}
              step={1}
              disabled={busy}
              value={numericMem}
              onChange={(event) => onEdit("memory_gib", event.target.value)}
              style={{ "--slider-pct": `${Math.round(memRatio * 100)}%` } as CSSProperties}
              className="equipment-slider w-full"
            />

            {/* Quick preset chips */}
            <fieldset
              className="m-0 p-0 border-0 flex flex-wrap items-center gap-1.5"
              aria-label="内存快捷档位"
            >
              {memPresets.map((preset) => {
                const active = draft.memory_gib === preset;
                const isRec = preset === recMem;
                return (
                  <button
                    key={preset}
                    type="button"
                    disabled={busy}
                    aria-pressed={active}
                    onClick={() => onEdit("memory_gib", String(preset))}
                    className={`claude-spring-press inline-flex items-center gap-1 h-7 px-2.5 rounded-md border text-xs tabular-nums cursor-[var(--control-cursor,pointer)] disabled:opacity-45 disabled:cursor-default ${
                      active
                        ? "border-accent/50 bg-[color-mix(in_srgb,var(--accent)_11%,var(--paper))] text-strong font-medium"
                        : "border-ds-card-border bg-transparent text-muted hover:enabled:bg-hover hover:enabled:text-strong"
                    }`}
                  >
                    <span>{preset} GB</span>
                    {isRec && (
                      <span
                        className="w-1.5 h-1.5 rounded-full bg-accent/80"
                        title="推荐配额"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </fieldset>

            {/* Precision stepper + accessible numeric input */}
            <div className="mt-auto pt-3 border-t border-ds-hairline flex items-center justify-between gap-2">
              <span className="text-xs text-muted">精确设定</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="减少 1 GB 内存"
                  disabled={busy || numericMem <= minMem}
                  onClick={() => stepMemory(-1)}
                  className="claude-spring-press inline-flex items-center justify-center w-7 h-7 rounded-sm border border-ds-card-border bg-paper dark:bg-chrome-dark text-muted hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-40 cursor-[var(--control-cursor,pointer)]"
                >
                  <Minus size={12} strokeWidth={1.65} />
                </button>
                <input
                  id="resource-memory-input"
                  aria-label="内存上限（GB）"
                  className={`${INPUT_BASE} w-16 h-7 px-2 text-center text-xs font-mono tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none`}
                  type="number"
                  min={minMem}
                  max={maxMem}
                  step="1"
                  required
                  disabled={busy}
                  value={draft.memory_gib}
                  onChange={(event) => onEdit("memory_gib", event.target.value)}
                />
                <button
                  type="button"
                  aria-label="增加 1 GB 内存"
                  disabled={busy || numericMem >= maxMem}
                  onClick={() => stepMemory(1)}
                  className="claude-spring-press inline-flex items-center justify-center w-7 h-7 rounded-sm border border-ds-card-border bg-paper dark:bg-chrome-dark text-muted hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-40 cursor-[var(--control-cursor,pointer)]"
                >
                  <Plus size={12} strokeWidth={1.65} />
                </button>
                <span className="text-xs text-muted w-6 text-right">GB</span>
              </div>
            </div>
          </div>
        </div>

        {/* Card 2: CPU Cores */}
        <div
          ref={cpuSearch.ref}
          tabIndex={-1}
          data-settings-search-id="resources.cpus"
          data-settings-search-highlighted={cpuSearch.highlighted ? "true" : undefined}
          className={`equipment-card relative flex flex-col rounded-xl border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs overflow-hidden transition-shadow duration-150 ${
            cpuSearch.highlighted ? "ring-2 ring-focus/40" : ""
          }`}
        >
          <div className="flex items-center justify-between gap-2 px-5 pt-4 pb-3">
            <div className="flex items-center gap-2 min-w-0">
              <Cpu
                size={15}
                strokeWidth={1.5}
                className="text-accent flex-none"
                aria-hidden="true"
              />
              <label
                htmlFor="resource-cpu-input"
                className="text-[14px] font-medium text-strong truncate"
              >
                CPU 核心
              </label>
            </div>
            <div className="flex items-center gap-1.5 flex-none">
              {data.running && liveCpuPercent !== null && (
                <span className="px-2 py-0.5 rounded-full text-xs font-mono tabular-nums text-muted bg-chrome-dark/70 border border-ds-hairline">
                  负载 {liveCpuPercent}%
                </span>
              )}
              <span
                className={`px-2 py-0.5 rounded-full text-xs font-medium border ${TIER_TONE_CLASS[cpuTier.tone]}`}
              >
                {cpuTier.label}
              </span>
            </div>
          </div>

          <div className="px-4 flex flex-col gap-2.5">
            <EquipmentStage
              spriteId="cpu_core"
              alt="CPU 核心"
              animateSprites={animateSprites}
              energyRatio={cpuRatio}
              accentHue="crystal"
            />
            {/* Interactive CPU Core Matrix placed cleanly below the illustration stage */}
            <fieldset
              className="m-0 flex items-center justify-center flex-wrap gap-2 px-3 py-2 rounded-lg border border-ds-hairline bg-paper/80 dark:bg-chrome-dark/65"
              onMouseLeave={() => setHoveredCore(null)}
              aria-label="点选点亮核心数"
            >
              {Array.from({ length: coreGemCount }, (_, idx) => {
                const targetCore =
                  maxCpus <= 16
                    ? idx + 1
                    : Math.max(
                        minCpus,
                        Math.min(maxCpus, Math.round(((idx + 1) / coreGemCount) * maxCpus)),
                      );
                const lit = targetCore <= previewCoreCount;
                const activeActual = targetCore <= numericCpus;
                return (
                  <m.button
                    key={targetCore}
                    type="button"
                    data-no-press="true"
                    disabled={busy || targetCore < minCpus}
                    aria-label={`设为 ${targetCore} 核`}
                    aria-pressed={activeActual}
                    onMouseEnter={() => !busy && setHoveredCore(targetCore)}
                    onClick={() => onEdit("cpus", String(targetCore))}
                    animate={
                      animateSprites
                        ? {
                            scale: lit ? 1 : 0.88,
                            opacity: 1,
                          }
                        : undefined
                    }
                    transition={{ duration: 0.16, ease: MOTION_EASE }}
                    className={`w-3.5 h-3.5 p-0 rounded-xs rotate-45 cursor-[var(--control-cursor,pointer)] disabled:cursor-default transition-colors duration-150 ${
                      lit
                        ? "border border-[color-mix(in_srgb,var(--claude-clay)_78%,var(--paper))] bg-[linear-gradient(135deg,color-mix(in_srgb,var(--warning)_72%,var(--paper))_0%,var(--claude-clay)_100%)] shadow-[0_0_8px_color-mix(in_srgb,var(--claude-clay)_42%,transparent)]"
                        : "border-[1.5px] border-[var(--claude-border-strong)] bg-transparent hover:enabled:border-accent/65"
                    }`}
                  />
                );
              })}
            </fieldset>
          </div>

          {/* Readout + Slider + Presets */}
          <div className="flex flex-col gap-3.5 px-5 pt-3.5 pb-4 flex-1">
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-1.5">
                <span className="font-serif text-[32px] leading-none font-medium tracking-[-0.02em] text-strong tabular-nums">
                  {draft.cpus === "" ? "—" : draft.cpus}
                </span>
                <span className="text-xs font-medium text-muted">核</span>
              </div>
              <span className="text-xs text-muted tabular-nums">
                {minCpus}–{maxCpus} 核
                {typeof data.recommended_cpus === "number"
                  ? ` · 默认 ${data.recommended_cpus} 核`
                  : ""}
              </span>
            </div>

            {/* Custom range slider */}
            <input
              type="range"
              aria-label="拖动调整 CPU 核心数"
              min={minCpus}
              max={maxCpus}
              step={1}
              disabled={busy}
              value={numericCpus}
              onChange={(event) => onEdit("cpus", event.target.value)}
              style={{ "--slider-pct": `${Math.round(cpuRatio * 100)}%` } as CSSProperties}
              className="equipment-slider w-full"
            />

            {/* Quick core preset chips */}
            <fieldset
              className="m-0 p-0 border-0 flex flex-wrap items-center gap-1.5"
              aria-label="CPU 快捷档位"
            >
              {cpuPresets.map((preset) => {
                const active = draft.cpus === preset;
                const isRec = preset === recCpus;
                return (
                  <button
                    key={preset}
                    type="button"
                    disabled={busy}
                    aria-pressed={active}
                    onClick={() => onEdit("cpus", String(preset))}
                    className={`claude-spring-press inline-flex items-center gap-1 h-7 px-2.5 rounded-md border text-xs tabular-nums cursor-[var(--control-cursor,pointer)] disabled:opacity-45 disabled:cursor-default ${
                      active
                        ? "border-accent/50 bg-[color-mix(in_srgb,var(--accent)_11%,var(--paper))] text-strong font-medium"
                        : "border-ds-card-border bg-transparent text-muted hover:enabled:bg-hover hover:enabled:text-strong"
                    }`}
                  >
                    <span>{preset} 核</span>
                    {isRec && (
                      <span
                        className="w-1.5 h-1.5 rounded-full bg-accent/80"
                        title="推荐配额"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </fieldset>

            {/* Precision stepper + accessible numeric input */}
            <div className="mt-auto pt-3 border-t border-ds-hairline flex items-center justify-between gap-2">
              <span className="text-xs text-muted">精确设定</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="减少 1 个核心"
                  disabled={busy || numericCpus <= minCpus}
                  onClick={() => stepCpus(-1)}
                  className="claude-spring-press inline-flex items-center justify-center w-7 h-7 rounded-sm border border-ds-card-border bg-paper dark:bg-chrome-dark text-muted hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-40 cursor-[var(--control-cursor,pointer)]"
                >
                  <Minus size={12} strokeWidth={1.65} />
                </button>
                <input
                  id="resource-cpu-input"
                  aria-label="CPU 逻辑核心数"
                  className={`${INPUT_BASE} w-16 h-7 px-2 text-center text-xs font-mono tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none`}
                  type="number"
                  min={minCpus}
                  max={maxCpus}
                  step="1"
                  required
                  disabled={busy}
                  value={draft.cpus}
                  onChange={(event) => onEdit("cpus", event.target.value)}
                />
                <button
                  type="button"
                  aria-label="增加 1 个核心"
                  disabled={busy || numericCpus >= maxCpus}
                  onClick={() => stepCpus(1)}
                  className="claude-spring-press inline-flex items-center justify-center w-7 h-7 rounded-sm border border-ds-card-border bg-paper dark:bg-chrome-dark text-muted hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-40 cursor-[var(--control-cursor,pointer)]"
                >
                  <Plus size={12} strokeWidth={1.65} />
                </button>
                <span className="text-xs text-muted w-6 text-right">核</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Unified Save & Status Bar */}
      <div className="resource-save-bar flex flex-wrap items-center justify-between gap-3 px-5 py-3 rounded-lg border border-ds-card-border bg-[var(--claude-bg-elevated)] text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span
            aria-hidden="true"
            className={`w-2 h-2 rounded-full flex-none ${
              dirty
                ? "bg-accent"
                : saved
                  ? "bg-success"
                  : data.restart_required
                    ? "bg-warning"
                    : "bg-subtle/60"
            }`}
          />
          <span className="text-muted truncate" role={saved ? "status" : undefined}>
            {saved
              ? data.running
                ? "已保存 · 重启生效"
                : "已保存 · 下次启动生效"
              : `${isDefaultAllocation ? "默认" : "自定义"}${dirty ? " · 未保存" : ""}`}
          </span>
        </div>

        <div className="flex items-center gap-2 flex-none">
          {data.running && data.restart_required && (
            <button type="button" className={BTN_QUIET} disabled={busy} onClick={onApplyRestart}>
              <RotateCcw size={12} strokeWidth={1.65} />
              重启生效
            </button>
          )}
          <button
            className={BTN_QUIET}
            type="button"
            disabled={busy || isDefaultAllocation}
            onClick={onReset}
          >
            恢复默认
          </button>
          <button
            className={`${BTN_PRIMARY} min-h-control-sm h-7 px-3.5 py-1 text-xs`}
            type="submit"
            disabled={busy || !dirty}
          >
            {starting ? "保存中" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}
