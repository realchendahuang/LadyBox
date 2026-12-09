import { LoaderCircle, RefreshCw } from "lucide-react";
import { native, nativeAvailable } from "../api";
import { useAppearance } from "../appearance";
import { selectMoodImage } from "../features/box-status/boxAssets";
import { MOTION_EASE, m, reducedMotionMode, useReducedMotionActive } from "../motion";
import { BTN_PRIMARY } from "../panel-ui";
import { useWorkbenchStore } from "../stores";
import { TONE_ICON_STROKE } from "./tone";

export interface FatalBootScreenProps {
  message: string;
}

/** Displayed when initial session/settings handshakes fail irreparably on boot. */
export function FatalBootScreen({ message }: FatalBootScreenProps) {
  const { appearance } = useAppearance();
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const animateSprites = windowVisible && !reducedMotion;
  const spriteSrc = selectMoodImage("recovery", { animated: animateSprites });

  return (
    <m.div
      className="boot-screen tn-prose-cjk relative isolate flex h-dvh min-h-dvh w-full min-w-0 flex-1 flex-col items-center justify-center gap-5 overflow-hidden bg-[var(--tone-bg)] p-6 text-[length:var(--tone-text-base)] text-[var(--tone-ink)]"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: MOTION_EASE }}
    >
      <div className="tone-card dh-card relative flex h-[176px] w-[176px] items-center justify-center overflow-hidden rounded-[var(--tone-radius-2xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-6 bottom-3 h-4 rounded-full"
          style={{
            background:
              "radial-gradient(ellipse at center, color-mix(in srgb, var(--tone-ink) 8%, transparent) 0%, transparent 72%)",
          }}
        />
        <img
          src={spriteSrc}
          alt="LadyBox 等待重连"
          className="relative z-10 h-[144px] w-[144px] object-contain select-none"
          draggable={false}
        />
      </div>

      <div className="flex max-w-[460px] flex-col items-center gap-2 text-center">
        <h1 className="tone-display-heading dh-display-heading m-0 font-sans text-[length:var(--tone-text-2xl)] leading-[1.3] font-semibold tracking-[-0.025em] text-[var(--tone-ink)]">
          连接 LadyBox 工作台
        </h1>
        <p className="tone-wrap-phrase dh-wrap-phrase m-0 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-2 text-[length:var(--tone-text-sm)] [overflow-wrap:anywhere] text-[var(--tone-ink-muted)]">
          {message}
        </p>
      </div>

      <button
        type="button"
        className={`${BTN_PRIMARY} min-h-[38px] px-5`}
        onClick={() => (nativeAvailable() ? void native("reconnect") : location.reload())}
      >
        <RefreshCw
          size={14}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          aria-hidden="true"
        />
        <span>重新连接</span>
      </button>
    </m.div>
  );
}

/** Displayed while bootstrapping initial settings and status before rendering the workbench. */
export function ConnectingBootScreen() {
  const { appearance } = useAppearance();
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const reducedMotion = useReducedMotionActive(reducedMotionMode(appearance));
  const animateSprites = windowVisible && !reducedMotion;
  const spriteSrc = selectMoodImage("booting", { animated: animateSprites });

  return (
    <m.div
      className="boot-screen tn-prose-cjk relative isolate flex h-dvh min-h-dvh w-full min-w-0 flex-1 flex-col items-center justify-center gap-5 overflow-hidden bg-[var(--tone-bg)] p-6 text-[length:var(--tone-text-base)] text-[var(--tone-ink)]"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: MOTION_EASE }}
    >
      <div className="relative flex items-center justify-center">
        <div className="tone-card dh-card relative flex h-[184px] w-[184px] items-center justify-center overflow-hidden rounded-[var(--tone-radius-2xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-6 bottom-3 h-4 rounded-full"
            style={{
              background:
                "radial-gradient(ellipse at center, color-mix(in srgb, var(--tone-ink) 8%, transparent) 0%, transparent 72%)",
            }}
          />
          <img
            className="boot-brand-logo relative z-10 h-[152px] w-[152px] object-contain select-none"
            src={spriteSrc}
            alt="LadyBox 正在启动"
            draggable={false}
          />
        </div>
      </div>

      <div className="flex flex-col items-center gap-2 text-center">
        <h1 className="tone-display-heading dh-display-heading m-0 font-sans text-[length:var(--tone-text-2xl)] leading-[1.3] font-semibold tracking-[-0.025em] text-[var(--tone-ink)]">
          LadyBox
        </h1>
        <div
          className="flex items-center justify-center text-[var(--tone-ink-muted)]"
          role="status"
          aria-label="启动中"
        >
          <LoaderCircle
            size={16}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className="spin text-[var(--tone-accent)]"
            aria-hidden="true"
          />
        </div>
      </div>
    </m.div>
  );
}
