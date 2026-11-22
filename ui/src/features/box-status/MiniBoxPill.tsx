import { ChevronRight } from "lucide-react";
import { useAppearance } from "../../appearance";
import { EnvironmentShield } from "../../environment-shield";
import { isReducedMotionActive, reducedMotionMode } from "../../motion";
import { useWorkbenchStore } from "../../stores";
import { selectMoodImage } from "./boxAssets";
import { LADY_BOX_MOODS, type LadyBoxMood } from "./boxStateMachine";

export interface MiniBoxPillProps {
  mood: LadyBoxMood;
  healthy: boolean;
  runtimeLabel: string;
  selected?: boolean;
  onClick: () => void;
}

/**
 * Live animated companion glass-box card pinned at the bottom of the sidebar.
 * Displays an animated miniature Lady inside a warm-rimmed glass dome with her
 * current affectionate whisper, plus the EnvironmentShield health icon.
 */
export function MiniBoxPill({
  mood,
  healthy,
  runtimeLabel,
  selected = false,
  onClick,
}: MiniBoxPillProps) {
  const { appearance } = useAppearance();
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const meta = LADY_BOX_MOODS[mood] ?? LADY_BOX_MOODS.ready_idle;
  const animateSprites = windowVisible && !isReducedMotionActive(reducedMotionMode(appearance));
  const spriteSrc = selectMoodImage(mood, { animated: animateSprites });

  return (
    <button
      type="button"
      className={`sidebar-status group relative isolate overflow-hidden flex flex-1 min-w-0 border rounded-xl p-2 items-center gap-2.5 text-xs text-left cursor-pointer transition-all duration-200 ${
        selected
          ? "bg-selected border-amber-500/45 text-strong shadow-xs"
          : "bg-ds-card/85 border-ds-card-border/85 text-muted hover:border-amber-500/40 hover:bg-ds-card hover:text-strong hover:shadow-xs"
      }`}
      onClick={onClick}
      title={`查看 Lady Box 盒子状态（当前：${meta.label} · ${meta.companionWhisper}）`}
    >
      {/* Subtle dynamic mood glow behind the card */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -left-3 -bottom-4 w-20 h-20 rounded-full blur-xl opacity-20 group-hover:opacity-35 transition-opacity"
        style={{ backgroundColor: meta.auraColor }}
      />

      {/* Miniature animated Glass Box Capsule */}
      <span
        className="relative flex-none w-[44px] h-[48px] rounded-[16px] border border-amber-400/55 bg-[linear-gradient(165deg,rgba(148,179,214,0.22)_0%,rgba(255,255,255,0.52)_46%,rgba(245,158,11,0.16)_100%)] dark:bg-[linear-gradient(165deg,rgba(125,155,190,0.24)_0%,rgba(24,33,47,0.82)_55%,rgba(234,88,12,0.18)_100%)] overflow-hidden flex items-end justify-center shadow-xs"
        aria-hidden="true"
      >
        <span className="absolute inset-x-0 top-[5px] h-[2.5px] bg-[linear-gradient(90deg,#d97706_0%,#fbbf24_50%,#ea580c_100%)] opacity-85 z-10" />
        <img
          src={spriteSrc}
          alt=""
          className="relative z-10 w-[37px] h-[37px] mb-[4px] object-contain select-none"
          draggable={false}
        />
        <span className="absolute inset-x-0 bottom-0 h-[5px] bg-[linear-gradient(180deg,#f59e0b_0%,#d9581a_100%)] z-20" />
      </span>

      {/* Live status + companion whisper */}
      <span className="flex-1 min-w-0 grid gap-0.5 leading-tight">
        <span className="flex items-center gap-1.5 min-w-0">
          <span
            className={`inline-block w-1.5 h-1.5 rounded-full flex-none ${
              meta.scanning || mood === "working" || mood === "overloaded"
                ? "animate-pulse motion-reduce:animate-none"
                : ""
            }`}
            style={{ backgroundColor: meta.auraColor }}
            aria-hidden="true"
          />
          <span className="truncate font-semibold text-xs text-strong">
            {healthy ? "环境运行正常" : runtimeLabel || meta.shortLabel}
          </span>
          <span className="ml-auto flex items-center gap-0.5 shrink-0">
            <EnvironmentShield size={13} healthy={healthy} />
            <ChevronRight
              size={11}
              className="text-subtle opacity-60 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all"
              aria-hidden="true"
            />
          </span>
        </span>
        <span className="truncate text-2xs text-muted group-hover:text-ink transition-colors">
          {meta.companionWhisper}
        </span>
      </span>
    </button>
  );
}
