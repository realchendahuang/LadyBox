import {
  Cpu,
  Folder,
  Globe2,
  HardDrive,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { type MouseEvent, useEffect, useState } from "react";
import { AnimatePresence, MOTION_EASE, m, SPRING_SNAPPY } from "../../motion";
import { type ProjectGroup, projectName } from "../../stores";
import { selectMoodImage } from "./boxAssets";
import { type DerivedBoxState, type LadyBoxMood, pickTapQuote } from "./boxStateMachine";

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
  /** Pause animated WebP when reduced motion is active or window is hidden. */
  animateSprites?: boolean;
  /** Preview indicator shown when user is interactively auditioning moods. */
  previewActive?: boolean;
  onAddProject?: () => void;
  onSelectProject?: (path: string) => void;
  onOpenSafety?: () => void;
  onOpenNetwork?: () => void;
  onOpenResources?: () => void;
  onOpenBrowser?: () => void;
}

interface RippleState {
  id: number;
  x: number;
  y: number;
}

/**
 * Clean, single-focus mental-model stage of Lady Box:
 * Left: Controlled Project Slot  |  Center: Animated Lady in Glass Capsule  |  Right: Proxy Airlock
 * Intentionally minimal — zero redundant slogans, zero nested box-in-box clutter.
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
  previewActive = false,
  onAddProject,
  onSelectProject,
  onOpenSafety,
  onOpenNetwork,
  onOpenResources,
  onOpenBrowser,
}: LadyBoxTerrariumProps) {
  const [tapCount, setTapCount] = useState(0);
  const [quote, setQuote] = useState<{ mood: LadyBoxMood; text: string } | null>(null);
  const [ripple, setRipple] = useState<RippleState | null>(null);
  const [capsuleBump, setCapsuleBump] = useState(0);

  const visibleQuote = quote && quote.mood === derived.mood ? quote.text : null;

  useEffect(() => {
    if (!visibleQuote) return undefined;
    const timer = window.setTimeout(() => setQuote(null), 4200);
    return () => window.clearTimeout(timer);
  }, [visibleQuote]);

  const spriteSrc = selectMoodImage(derived.mood, { animated: animateSprites });
  const visibleProjects = projects.slice(0, compact ? 2 : 3);
  const overflowProjects = Math.max(0, projects.length - visibleProjects.length);

  const handleTapGlass = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.max(12, Math.min(rect.width - 12, event.clientX - rect.left));
    const y = Math.max(12, Math.min(rect.height - 12, event.clientY - rect.top));
    const nextTap = tapCount + 1;
    setTapCount(nextTap);
    setCapsuleBump((n) => n + 1);
    setRipple({ id: nextTap, x, y });
    setQuote({
      mood: derived.mood,
      text: pickTapQuote(derived.mood, nextTap - 1, {
        exitRegion: derived.exitRegionLabel,
        projectCount: projects.length,
        latencyLabel,
      }),
    });
  };

  const cpuRatio = derived.cpuPercent ?? (derived.running ? 14 : 0);
  const memRatio = derived.memoryPercent ?? (derived.running ? 28 : 0);
  const isFlowActive = derived.meta.valveOpen && derived.running;
  const isMailFlowActive = derived.running && projects.length > 0;
  const showHardwarePill =
    derived.running && (derived.cpuPercent !== null || derived.memorySummary !== "—");

  return (
    <section
      className={`ladybox-terrarium relative isolate overflow-hidden rounded-2xl border border-ds-card-border bg-ds-card ${
        compact ? "px-5 py-6" : "px-6 py-7 sm:px-8 sm:py-8"
      }`}
      aria-label="Lady Box 玻璃保护盒实时状态视窗"
      data-box-mood={derived.mood}
    >
      {/* Subtle architectural dot matrix + dynamic mood aura */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 opacity-65 dark:opacity-85"
        style={{
          backgroundImage:
            "radial-gradient(circle at 50% 50%, color-mix(in srgb, var(--box-aura) 16%, transparent) 0%, transparent 56%), radial-gradient(color-mix(in srgb, var(--ink) 7%, transparent) 1px, transparent 1px)",
          backgroundSize: "100% 100%, 24px 24px",
          ["--box-aura" as string]: derived.meta.auraColor,
        }}
      />

      {previewActive && (
        <div className="flex justify-center mb-3">
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-pill bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-accent text-2xs font-medium">
            <Sparkles size={10} aria-hidden="true" />
            状态演示 · {derived.meta.label}
          </span>
        </div>
      )}

      {/* Main 3-column physical topology: Left Project Slot — Center Glass Capsule — Right Proxy Airlock */}
      <div
        className={`grid items-center gap-3 ${
          compact
            ? "grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
            : "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-4"
        }`}
      >
        {/* LEFT: Controlled Project Slot */}
        <div className="flex items-center gap-1.5 min-w-0 order-2 md:order-1">
          <div
            className="flex-1 min-w-0 rounded-xl border border-ds-card-border/90 bg-paper/90 px-3.5 py-3 flex flex-col gap-2"
            title="仅放行明确授权的项目目录，宿主机密钥与其余目录被玻璃墙隔离"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-strong truncate">
                <Folder size={13} className="text-warning shrink-0" aria-hidden="true" />
                <span>项目递信口</span>
              </span>
              {onAddProject && (
                <button
                  type="button"
                  className="inline-flex items-center gap-0.5 h-5 px-2 rounded-pill border border-ds-card-border bg-ds-card text-2xs text-muted hover:text-strong hover:bg-hover cursor-pointer shrink-0"
                  onClick={onAddProject}
                >
                  <Plus size={10} aria-hidden="true" />
                  授权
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
                        className="w-full flex items-center gap-1.5 px-2 py-1 rounded-md bg-ds-card/80 hover:bg-hover text-left text-xs text-ink cursor-pointer min-w-0 border-0"
                        title={path}
                        onClick={() => onSelectProject?.(path)}
                      >
                        <span
                          className="inline-block w-1.5 h-1.5 rounded-full bg-warning/80 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="truncate flex-1">{name}</span>
                        {termCount > 0 && (
                          <span className="text-2xs text-muted font-mono shrink-0">
                            {termCount}T
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
                {overflowProjects > 0 && (
                  <li className="text-2xs text-muted px-2">+{overflowProjects} 个项目</li>
                )}
              </ul>
            ) : (
              <p className="m-0 text-xs text-muted leading-snug">
                仅共享默认工作区，本机其余目录已隔离
              </p>
            )}
          </div>

          <svg
            aria-hidden="true"
            viewBox="0 0 40 40"
            className="hidden md:block w-8 h-8 shrink-0 overflow-visible"
          >
            <line
              x1="0"
              y1="20"
              x2="40"
              y2="20"
              stroke="var(--line)"
              strokeWidth="3"
              strokeLinecap="round"
            />
            <line
              x1="0"
              y1="20"
              x2="40"
              y2="20"
              stroke={isMailFlowActive ? "#f59e0b" : "var(--inactive)"}
              strokeWidth="1.8"
              strokeDasharray={isMailFlowActive ? "4 5" : "2 5"}
              strokeLinecap="round"
              className={isMailFlowActive && animateSprites ? "ladybox-pipe-flow" : "opacity-45"}
            />
            <circle cx="37" cy="20" r="3" fill={isMailFlowActive ? "#f59e0b" : "var(--line)"} />
          </svg>
        </div>

        {/* CENTER: The Signature Lady Box Glass Capsule */}
        <div className="relative flex flex-col items-center justify-center order-1 md:order-2">
          <AnimatePresence>
            {visibleQuote && (
              <m.div
                key={visibleQuote}
                role="status"
                initial={{ opacity: 0, y: 8, scale: 0.94 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -4, scale: 0.96 }}
                transition={SPRING_SNAPPY}
                className="absolute -top-3 z-20 max-w-[250px] px-3 py-1.5 rounded-xl bg-chrome border border-ds-card-border shadow-popover text-xs text-strong text-center leading-snug pointer-events-none"
              >
                {visibleQuote}
                <span
                  aria-hidden="true"
                  className="absolute left-1/2 -bottom-1.5 -translate-x-1/2 w-2.5 h-2.5 rotate-45 bg-chrome border-r border-b border-ds-card-border"
                />
              </m.div>
            )}
          </AnimatePresence>

          <m.button
            type="button"
            onClick={handleTapGlass}
            data-no-press
            animate={capsuleBump > 0 ? { scale: [1, 0.985, 1.01, 1] } : undefined}
            transition={{ duration: 0.34, ease: MOTION_EASE }}
            aria-label={`轻敲玻璃盒与大小姐互动，当前状态：${derived.meta.label}`}
            title="轻敲玻璃罩打个招呼"
            className={`group relative flex flex-col items-center justify-end border-0 bg-transparent p-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-4 rounded-[56px] ${
              compact ? "w-[220px] h-[242px]" : "w-[260px] h-[284px]"
            }`}
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -inset-3 rounded-[68px] blur-2xl opacity-30 transition-colors duration-500"
              style={{
                background: `radial-gradient(circle, ${derived.meta.auraColor} 0%, transparent 72%)`,
              }}
            />

            <div className="relative w-full h-full rounded-[54px] overflow-hidden border-[2.5px] border-slate-400/55 dark:border-slate-300/35 bg-[linear-gradient(165deg,rgba(148,179,214,0.22)_0%,rgba(255,255,255,0.45)_46%,rgba(245,158,11,0.12)_100%)] dark:bg-[linear-gradient(165deg,rgba(125,155,190,0.24)_0%,rgba(26,35,50,0.72)_54%,rgba(234,88,12,0.16)_100%)] shadow-[inset_0_1px_0_rgba(255,255,255,0.45),0_16px_38px_-14px_rgba(15,23,42,0.35)]">
              <div
                aria-hidden="true"
                className="absolute inset-x-0 top-[24px] h-[11px] bg-[linear-gradient(90deg,#c97a16_0%,#f6c25b_42%,#d97706_100%)] border-y border-black/15 shadow-xs z-10"
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -left-8 top-6 w-28 h-48 -rotate-[32deg] bg-gradient-to-r from-white/35 via-white/12 to-transparent dark:from-white/16 dark:via-white/6 z-20"
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute left-10 top-2 w-4 h-36 -rotate-[32deg] bg-white/25 dark:bg-white/10 z-20"
              />

              {derived.meta.scanning && animateSprites && (
                <m.div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-3 h-10 z-20 opacity-70"
                  style={{
                    background: `linear-gradient(180deg, transparent 0%, ${derived.meta.auraColor}44 50%, transparent 100%)`,
                    borderTop: `1px solid ${derived.meta.auraColor}88`,
                  }}
                  initial={{ top: "14%" }}
                  animate={{ top: ["14%", "74%", "14%"] }}
                  transition={{
                    duration: 2.8,
                    repeat: Number.POSITIVE_INFINITY,
                    ease: "easeInOut",
                  }}
                />
              )}

              {derived.mood === "sleeping" && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 bg-slate-950/12 dark:bg-slate-950/30 z-10"
                />
              )}

              <AnimatePresence>
                {ripple && (
                  <m.span
                    key={ripple.id}
                    aria-hidden="true"
                    className="pointer-events-none absolute rounded-full border-2 border-white/75 z-30"
                    style={{
                      left: ripple.x,
                      top: ripple.y,
                      width: 14,
                      height: 14,
                      marginLeft: -7,
                      marginTop: -7,
                    }}
                    initial={{ scale: 0.4, opacity: 0.9 }}
                    animate={{ scale: 6.5, opacity: 0 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.55, ease: MOTION_EASE }}
                  />
                )}
              </AnimatePresence>

              <div
                className={`absolute inset-x-0 bottom-[26px] flex items-end justify-center px-3 z-10 ${
                  compact ? "top-[32px]" : "top-[36px]"
                }`}
              >
                <AnimatePresence mode="wait" initial={false}>
                  <m.img
                    key={`${derived.mood}:${animateSprites ? "anim" : "still"}`}
                    src={spriteSrc}
                    alt={`Lady Box 大小姐 - ${derived.meta.label}`}
                    draggable={false}
                    className={`object-contain select-none drop-shadow-[0_6px_12px_rgba(15,23,42,0.22)] ${
                      compact ? "w-[176px] h-[176px]" : "w-[214px] h-[214px]"
                    }`}
                    initial={{ opacity: 0, scale: 0.94, y: 6 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.96, y: -4 }}
                    transition={{ duration: 0.22, ease: MOTION_EASE }}
                  />
                </AnimatePresence>
              </div>

              <div
                aria-hidden="true"
                className="absolute inset-x-0 bottom-0 h-[30px] bg-[linear-gradient(180deg,#f59e0b_0%,#e46825_55%,#c24d18_100%)] border-t border-amber-200/50 flex items-center justify-center px-5 z-20"
              >
                <div className="flex items-center gap-2 w-full justify-between">
                  <span className="h-1.5 flex-1 rounded-full bg-black/25 overflow-hidden">
                    <span
                      className="block h-full rounded-full bg-amber-100 transition-all duration-500"
                      style={{ width: `${Math.max(derived.running ? 8 : 0, cpuRatio)}%` }}
                    />
                  </span>
                  <span className="text-[9px] font-mono font-bold tracking-[0.12em] text-amber-50/95 uppercase shrink-0">
                    LADY BOX
                  </span>
                  <span className="h-1.5 flex-1 rounded-full bg-black/25 overflow-hidden">
                    <span
                      className="block h-full rounded-full bg-sky-100 transition-all duration-500"
                      style={{ width: `${Math.max(derived.running ? 10 : 0, memRatio)}%` }}
                    />
                  </span>
                </div>
              </div>
            </div>
          </m.button>

          {/* Show hardware pill ONLY when VM is running with real metrics or browser tabs */}
          {(showHardwarePill || (browserTabCount > 0 && onOpenBrowser)) && (
            <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
              {showHardwarePill && (
                <button
                  type="button"
                  onClick={onOpenResources}
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-pill border border-ds-card-border bg-paper text-2xs text-muted hover:text-strong hover:bg-hover cursor-pointer"
                  title="查看或调整客机 CPU 与内存配额"
                >
                  <Cpu size={11} aria-hidden="true" />
                  <span className="font-mono tabular-nums">
                    {derived.cpuPercent !== null ? `CPU ${derived.cpuPercent}%` : runtimeLabel}
                  </span>
                  {derived.memorySummary !== "—" && (
                    <>
                      <span className="text-line">·</span>
                      <HardDrive size={11} aria-hidden="true" />
                      <span className="font-mono tabular-nums">{derived.memorySummary}</span>
                    </>
                  )}
                </button>
              )}
              {browserTabCount > 0 && onOpenBrowser && (
                <button
                  type="button"
                  onClick={onOpenBrowser}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-pill border border-ds-card-border bg-paper text-2xs text-muted hover:text-strong hover:bg-hover cursor-pointer"
                >
                  <Globe2 size={11} aria-hidden="true" />
                  <span>{browserTabCount} 网页</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* RIGHT: Proxy Airlock */}
        <div className="flex items-center gap-1.5 min-w-0 order-3">
          <svg
            aria-hidden="true"
            viewBox="0 0 40 40"
            className="hidden md:block w-8 h-8 shrink-0 overflow-visible"
          >
            <line
              x1="0"
              y1="20"
              x2="40"
              y2="20"
              stroke="var(--line)"
              strokeWidth="3"
              strokeLinecap="round"
            />
            <line
              x1="0"
              y1="20"
              x2="40"
              y2="20"
              stroke={
                isFlowActive ? "#22c55e" : derived.meta.scanning ? "#f59e0b" : "var(--danger)"
              }
              strokeWidth="1.8"
              strokeDasharray={isFlowActive ? "4 5" : "2 4"}
              strokeLinecap="round"
              className={
                (isFlowActive || derived.meta.scanning) && animateSprites
                  ? "ladybox-pipe-flow"
                  : "opacity-45"
              }
            />
            <circle
              cx="20"
              cy="20"
              r="6.5"
              fill="var(--paper)"
              stroke={isFlowActive ? "#22c55e" : derived.meta.scanning ? "#f59e0b" : "#ef4444"}
              strokeWidth="1.8"
            />
            <circle
              cx="20"
              cy="20"
              r="2.5"
              fill={isFlowActive ? "#22c55e" : derived.meta.scanning ? "#f59e0b" : "#ef4444"}
            />
          </svg>

          <div
            className="flex-1 min-w-0 rounded-xl border border-ds-card-border/90 bg-paper/90 px-3.5 py-3 flex flex-col gap-2"
            title="内置 Mihomo 代理核心，关键检查未通过时保持离线，绝不回退宿主机直连"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-strong truncate">
                {derived.meta.valveOpen ? (
                  <ShieldCheck size={13} className="text-success shrink-0" aria-hidden="true" />
                ) : (
                  <ShieldAlert size={13} className="text-warning shrink-0" aria-hidden="true" />
                )}
                <span>代理气闸</span>
              </span>
              {onOpenSafety && (
                <button
                  type="button"
                  className="inline-flex items-center h-5 px-2 rounded-pill border border-ds-card-border bg-ds-card text-2xs text-muted hover:text-strong hover:bg-hover cursor-pointer shrink-0"
                  onClick={onOpenSafety}
                >
                  安检
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onOpenNetwork ?? onOpenSafety}
              className="w-full text-left p-0 bg-transparent border-0 cursor-pointer flex flex-col gap-0.5 min-w-0 group"
            >
              <span className="flex items-center justify-between gap-2 text-xs font-medium text-strong group-hover:text-accent transition-colors">
                <span className="truncate">{derived.exitRegionLabel}</span>
                {latencyLabel && (
                  <span className="text-2xs font-mono text-success shrink-0">{latencyLabel}</span>
                )}
              </span>
              <span className="text-2xs text-muted truncate">
                {derived.meta.valveOpen
                  ? derived.criticalChecksTotal > 0
                    ? `安检 ${derived.criticalChecksPassed}/${derived.criticalChecksTotal} 通过`
                    : "已放行 · 无直连"
                  : "未放行 · 无直连回退"}
              </span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
