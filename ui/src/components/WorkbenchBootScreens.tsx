import { LoaderCircle, RefreshCw } from "lucide-react";
import { native, nativeAvailable } from "../api";
import { useAppearance } from "../appearance";
import { selectMoodImage } from "../features/box-status/boxAssets";
import { MOTION_EASE, m, reducedMotionMode, useReducedMotionActive } from "../motion";
import { BTN_PRIMARY } from "../panel-ui";
import { useWorkbenchStore } from "../stores";
import { WarmRayMark } from "./WarmRayMark";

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
      className="boot-screen tn-prose-cjk relative isolate flex-1 w-full min-w-0 h-dvh flex flex-col items-center justify-center gap-5 bg-paper text-ink p-6 overflow-hidden"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: MOTION_EASE }}
    >
      {/* Clean warm stone glass frame with animated recovery Lady */}
      <div className="relative w-[176px] h-[176px] rounded-[28px] overflow-hidden border border-[var(--claude-border-strong)] bg-ds-card dark:bg-chrome flex items-center justify-center p-3 shadow-[var(--claude-shadow-stage)]">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-6 bottom-3 h-4 rounded-full"
          style={{
            background:
              "radial-gradient(ellipse at center, color-mix(in srgb, var(--claude-ink) 8%, transparent) 0%, transparent 72%)",
          }}
        />
        <img
          src={spriteSrc}
          alt="Lady Box 等待重连"
          className="relative z-10 w-[144px] h-[144px] object-contain select-none"
          draggable={false}
        />
      </div>

      <div className="flex flex-col items-center gap-2 text-center max-w-[460px]">
        <h1 className="font-serif m-0 text-[24px] leading-[1.28] font-medium tracking-[-0.01em] text-strong">
          连接 Lady Box 工作台
        </h1>
        <p className="m-0 text-sm text-muted leading-[1.65] text-pretty">
          与盒子的连接暂时中断，你的项目文件与 userdata 数据均安全保留在原地。
        </p>
        <p className="m-0 px-3.5 py-2 rounded-[8px] border border-ds-card-border bg-ds-card text-xs text-muted [overflow-wrap:anywhere]">
          {message}
        </p>
        <p className="muted m-0 mt-0.5 text-xs text-subtle">
          请从 Lady Box 应用打开，或在终端运行 <code className="font-mono">ladybox desktop</code>。
        </p>
      </div>

      <button
        type="button"
        className={`${BTN_PRIMARY} min-h-[38px] px-5`}
        onClick={() => (nativeAvailable() ? void native("reconnect") : location.reload())}
      >
        <RefreshCw size={14} strokeWidth={1.5} aria-hidden="true" />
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
      className="boot-screen tn-prose-cjk relative isolate flex-1 w-full min-w-0 h-dvh flex flex-col items-center justify-center gap-5 bg-paper text-ink p-6 overflow-hidden"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: MOTION_EASE }}
    >
      <div className="relative flex items-center justify-center">
        <div className="relative w-[184px] h-[184px] rounded-[30px] overflow-hidden border border-[var(--claude-border-strong)] bg-ds-card dark:bg-chrome flex items-center justify-center p-3 shadow-[var(--claude-shadow-stage)]">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-6 bottom-3 h-4 rounded-full"
            style={{
              background:
                "radial-gradient(ellipse at center, color-mix(in srgb, var(--claude-ink) 8%, transparent) 0%, transparent 72%)",
            }}
          />
          <img
            className="boot-brand-logo relative z-10 w-[152px] h-[152px] object-contain select-none"
            src={spriteSrc}
            alt="Lady Box 正在唤醒"
            draggable={false}
          />
        </div>
      </div>

      <div className="flex flex-col items-center gap-2 text-center">
        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-pill border border-ds-card-border bg-ds-card text-xs font-medium text-muted">
          <WarmRayMark size={12} animated={animateSprites} className="text-accent" />
          <span>把 Claude 大小姐装进盒子，为了更好地保护我们的相遇</span>
        </span>
        <h1 className="font-serif m-0 text-[24px] leading-[1.28] font-medium tracking-[-0.01em] text-strong">
          Lady Box
        </h1>
        <p className="m-0 flex gap-2 items-center text-sm text-muted max-w-[460px]">
          <LoaderCircle
            size={14}
            strokeWidth={1.65}
            className="spin text-accent"
            aria-hidden="true"
          />
          <span>大小姐正在点亮小台灯，正在连接工作区…</span>
        </p>
      </div>
    </m.div>
  );
}
