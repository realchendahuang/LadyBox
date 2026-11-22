import { LoaderCircle, RefreshCw, Sparkles } from "lucide-react";
import { native, nativeAvailable } from "../api";
import { useAppearance } from "../appearance";
import { selectMoodImage } from "../features/box-status/boxAssets";
import { isReducedMotionActive, MOTION_EASE, m, reducedMotionMode } from "../motion";
import { BTN_PRIMARY } from "../panel-ui";

export interface FatalBootScreenProps {
  message: string;
}

/** Displayed when initial session/settings handshakes fail irreparably on boot. */
export function FatalBootScreen({ message }: FatalBootScreenProps) {
  const { appearance } = useAppearance();
  const animateSprites = !isReducedMotionActive(reducedMotionMode(appearance));
  const spriteSrc = selectMoodImage("recovery", { animated: animateSprites });

  return (
    <m.div
      className="boot-screen relative isolate flex-1 w-full min-w-0 h-dvh flex flex-col items-center justify-center gap-3.5 bg-paper text-ink p-6 overflow-hidden"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.24, ease: MOTION_EASE }}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10"
        style={{
          backgroundImage:
            "radial-gradient(circle at 50% 42%, color-mix(in srgb, var(--warning) 14%, transparent) 0%, transparent 52%), radial-gradient(color-mix(in srgb, var(--ink) 6%, transparent) 1px, transparent 1px)",
          backgroundSize: "100% 100%, 24px 24px",
        }}
      />

      {/* Warm mini glass dome with animated recovery Lady */}
      <div className="relative w-[176px] h-[192px] rounded-[46px] overflow-hidden border-2 border-amber-400/50 bg-[linear-gradient(165deg,rgba(251,191,36,0.14)_0%,rgba(255,255,255,0.42)_48%,rgba(239,68,68,0.12)_100%)] dark:bg-[linear-gradient(165deg,rgba(251,191,36,0.16)_0%,rgba(28,34,48,0.78)_54%,rgba(239,68,68,0.16)_100%)] shadow-[0_18px_40px_-16px_rgba(15,23,42,0.35)]">
        <div
          aria-hidden="true"
          className="absolute inset-x-0 top-[18px] h-[8px] bg-[linear-gradient(90deg,#d97706_0%,#fbbf24_48%,#ea580c_100%)] border-y border-black/10 z-10"
        />
        <div className="absolute inset-x-0 top-[26px] bottom-[22px] flex items-end justify-center px-3">
          <img
            src={spriteSrc}
            alt="Lady Box 等待重连"
            className="w-[144px] h-[144px] object-contain select-none"
            draggable={false}
          />
        </div>
        <div
          aria-hidden="true"
          className="absolute inset-x-0 bottom-0 h-[22px] bg-[linear-gradient(180deg,#f59e0b_0%,#ea580c_100%)] flex items-center justify-center"
        >
          <span className="text-[8px] font-mono font-bold tracking-[0.14em] text-amber-50/95">
            LADY BOX
          </span>
        </div>
      </div>

      <div className="flex flex-col items-center gap-1.5 text-center max-w-[460px]">
        <h1 className="m-0 text-lg font-semibold text-strong">连接 Lady Box 工作台</h1>
        <p className="m-0 text-sm text-muted leading-relaxed">
          哎呀，和盒子的牵手暂时中断了，别担心——你的数据都在原地安稳放着。
        </p>
        <p className="m-0 px-3 py-1.5 rounded-lg border border-ds-card-border bg-ds-card text-xs text-muted [overflow-wrap:anywhere]">
          {message}
        </p>
        <p className="muted m-0 mt-0.5 text-xs text-subtle">
          请从 Lady Box 应用打开，或在终端运行 <code>ladybox desktop</code>。
        </p>
      </div>

      <button
        type="button"
        className={`${BTN_PRIMARY} rounded-pill px-5`}
        onClick={() => (nativeAvailable() ? void native("reconnect") : location.reload())}
      >
        <RefreshCw size={13} aria-hidden="true" />
        重新连接
      </button>
    </m.div>
  );
}

/** Displayed while bootstrapping initial settings and status before rendering the workbench. */
export function ConnectingBootScreen() {
  const { appearance } = useAppearance();
  const animateSprites = !isReducedMotionActive(reducedMotionMode(appearance));
  const spriteSrc = selectMoodImage("booting", { animated: animateSprites });

  return (
    <m.div
      className="boot-screen relative isolate flex-1 w-full min-w-0 h-dvh flex flex-col items-center justify-center gap-4 bg-paper text-ink p-6 overflow-hidden"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.24, ease: MOTION_EASE }}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10"
        style={{
          backgroundImage:
            "radial-gradient(circle at 50% 42%, rgba(245, 158, 11, 0.16) 0%, transparent 54%), radial-gradient(color-mix(in srgb, var(--ink) 6%, transparent) 1px, transparent 1px)",
          backgroundSize: "100% 100%, 24px 24px",
        }}
      />

      <div className="relative flex items-center justify-center">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-4 rounded-[58px] bg-amber-400/20 blur-2xl animate-pulse motion-reduce:animate-none"
        />
        <div className="relative w-[184px] h-[200px] rounded-[48px] overflow-hidden border-2 border-amber-400/55 bg-[linear-gradient(165deg,rgba(251,191,36,0.16)_0%,rgba(255,255,255,0.48)_48%,rgba(234,88,12,0.12)_100%)] dark:bg-[linear-gradient(165deg,rgba(251,191,36,0.18)_0%,rgba(26,34,48,0.78)_54%,rgba(234,88,12,0.16)_100%)] shadow-[0_18px_42px_-16px_rgba(234,88,12,0.32)]">
          <div
            aria-hidden="true"
            className="absolute inset-x-0 top-[19px] h-[9px] bg-[linear-gradient(90deg,#c97a16_0%,#f6c25b_45%,#d97706_100%)] border-y border-black/10 z-10"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -left-6 top-4 w-20 h-36 -rotate-[32deg] bg-gradient-to-r from-white/35 via-white/10 to-transparent dark:from-white/15 z-20"
          />
          <div className="absolute inset-x-0 top-[28px] bottom-[24px] flex items-end justify-center px-3">
            <img
              className="boot-brand-logo w-[152px] h-[152px] object-contain select-none"
              src={spriteSrc}
              alt="Lady Box 正在唤醒"
              draggable={false}
            />
          </div>
          <div
            aria-hidden="true"
            className="absolute inset-x-0 bottom-0 h-[24px] bg-[linear-gradient(180deg,#f59e0b_0%,#e46825_55%,#c24d18_100%)] flex items-center justify-center"
          >
            <span className="text-[8.5px] font-mono font-bold tracking-[0.14em] text-amber-50/95">
              LADY BOX
            </span>
          </div>
        </div>
      </div>

      <div className="flex flex-col items-center gap-1 text-center">
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-pill border border-amber-500/30 bg-amber-500/10 text-2xs font-medium text-warning mb-1">
          <Sparkles size={11} aria-hidden="true" />把 Claude
          大小姐装进盒子，为了更好地保护我们的相遇
        </span>
        <h1 className="m-0 text-lg font-semibold text-strong tracking-tight">Lady Box</h1>
        <p className="m-0 flex gap-1.5 items-center text-sm text-muted max-w-[460px]">
          <LoaderCircle size={14} className="spin text-warning" />
          大小姐正在点亮小台灯，正在连接工作区…
        </p>
      </div>
    </m.div>
  );
}
