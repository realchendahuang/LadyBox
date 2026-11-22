import { Clock3, MapPin, MoreHorizontal, Power, Sparkles } from "lucide-react";
import { AppUpdateButton, type UseAppUpdatesResult } from "../app-updates";
import { useAppearance } from "../appearance";
import { EnvironmentClock } from "../environment-clock";
import { EnvironmentShield } from "../environment-shield";
import { selectMoodImage } from "../features/box-status/boxAssets";
import { LADY_BOX_MOODS, type LadyBoxMood } from "../features/box-status/boxStateMachine";
import {
  AnimatePresence,
  isReducedMotionActive,
  MOTION_EASE,
  m,
  reducedMotionMode,
} from "../motion";
import { NetworkLatency } from "../network-latency";
import { SafetyMessage } from "../safety-message";
import type { NetworkStateResult } from "../safety-state";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import type { ProxyState, WorkbenchSettings, WorkbenchStatus } from "../types/workbench";

const STATUS_BAR_BTN =
  "inline-flex items-center justify-center gap-1 min-h-[20px] h-[20px] px-[6px] border-0 rounded-sm bg-transparent text-inherit text-xs whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1 transition-colors";

export interface WorkbenchStatusBarProps {
  status: WorkbenchStatus;
  settings: WorkbenchSettings;
  proxy?: ProxyState | null;
  running: boolean;
  busy: boolean;
  network: NetworkStateResult;
  boxMood?: LadyBoxMood;
  setupProxy?: boolean;
  appUpdates: UseAppUpdatesResult;
  onStart?: () => Promise<void>;
  onStop: () => Promise<void>;
}

/**
 * Renders the bottom workbench status bar with live animated Lady mood badge,
 * safety airlock, exit IP, timezone, latency, companion whisper, and smart power toggle.
 */
export function WorkbenchStatusBar({
  status,
  settings,
  proxy,
  running,
  busy,
  network,
  boxMood,
  setupProxy = false,
  appUpdates,
  onStart,
  onStop,
}: WorkbenchStatusBarProps) {
  const { appearance } = useAppearance();
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed);
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const startRequest = useWorkbenchStore((state) => state.startRequest);
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const openSettings = useWorkbenchStore((state) => state.openSettings);
  const openManagementPage = useWorkbenchStore((state) => state.openManagementPage);

  const toast = useOverlayStore((state) => state.toast);
  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);
  const setDetails = useOverlayStore((state) => state.setDetails);

  const resolvedMood: LadyBoxMood =
    boxMood ??
    (busy
      ? "booting"
      : !running
        ? "sleeping"
        : network.mode === "checking"
          ? "checking"
          : network.mode === "open" && status.ready
            ? "ready_idle"
            : "locked");
  const moodMeta = LADY_BOX_MOODS[resolvedMood] ?? LADY_BOX_MOODS.ready_idle;
  const animateSprites = windowVisible && !isReducedMotionActive(reducedMotionMode(appearance));
  const moodSprite = selectMoodImage(resolvedMood, { animated: animateSprites });

  const feedbackMessage =
    toast ||
    (busy
      ? status.job?.message || ""
      : running && !status.ready
        ? "环境运行中 · 浏览器待恢复"
        : "");

  const exitSummary = status.network_error
    ? "出口待确认"
    : status.location || status.safety?.exit_ip
      ? [
          status.safety?.exit_ip || status.location?.ip,
          status.location?.country,
          status.location?.city,
        ]
          .filter(Boolean)
          .join(" · ")
      : setupProxy
        ? "待配置代理出口"
        : "指定代理出口";

  const canWake = !running && !busy && !startRequest && !connectionError;

  return (
    <footer className="status-bar h-[28px] flex items-center gap-1.5 px-2.5 bg-sidebar border-t border-ds-hairline text-muted text-xs flex-none">
      {sidebarCollapsed && <AppUpdateButton updates={appUpdates} />}

      {/* Live animated Lady mood pill -> opens Box Status page */}
      <button
        type="button"
        className="inline-flex items-center gap-1.5 h-[20px] pl-1 pr-2 rounded-pill border border-amber-500/30 bg-[color-mix(in_srgb,var(--warning)_8%,var(--ds-card))] text-strong text-2xs font-medium whitespace-nowrap cursor-pointer hover:border-amber-500/55 hover:bg-[color-mix(in_srgb,var(--warning)_14%,var(--ds-card))] transition-colors"
        onClick={() => openManagementPage("box-status")}
        title={`打开 Lady Box 盒子状态（${moodMeta.companionWhisper}）`}
      >
        <span className="relative w-[16px] h-[16px] rounded-full overflow-hidden flex items-center justify-center bg-amber-500/15 shrink-0">
          <img
            src={moodSprite}
            alt=""
            className="w-[15px] h-[15px] object-contain select-none"
            draggable={false}
          />
        </span>
        <span>{moodMeta.shortLabel}</span>
      </button>

      <span className="status-divider h-2.5 w-px bg-line max-[1050px]:hidden" />

      <button
        type="button"
        className={STATUS_BAR_BTN}
        onClick={() => setSafetyOpen(true)}
        title="网络气闸与隔离检查"
      >
        <EnvironmentShield size={12} healthy={status.ready && network.mode === "open"} />
        <span>{running ? network.label : "安检气闸"}</span>
      </button>

      <span className="status-divider h-2.5 w-px bg-line max-[1050px]:hidden" />

      <button
        type="button"
        className={`${STATUS_BAR_BTN} max-[720px]:hidden`}
        onClick={() => openSettings("network")}
        title="配置代理节点与出口"
      >
        <MapPin size={11} />
        <span>{exitSummary}</span>
      </button>

      <span className="status-divider h-2.5 w-px bg-line max-[1050px]:hidden" />

      <button
        type="button"
        className={`${STATUS_BAR_BTN} max-[1050px]:hidden`}
        onClick={() => openSettings("region")}
      >
        <Clock3 size={11} />
        <span>
          {settings.timezone}
          {settings.auto_timezone ? " · 自动" : ""}
        </span>
      </button>

      <span className="status-divider h-2.5 w-px bg-line max-[1050px]:hidden" />

      <NetworkLatency
        key={`${proxy?.selected}:${proxy?.revision}:${running}:${busy}:${Boolean(connectionError)}`}
        enabled={running && !busy && !connectionError}
        revision={proxy?.revision}
        selected={proxy?.selected}
      />

      <span className="status-spacer flex-1" />

      <span
        className="status-feedback max-w-[34vw] overflow-hidden text-ellipsis whitespace-nowrap text-xs text-ink max-[840px]:hidden has-[.safety-checklist-link]:flex has-[.safety-checklist-link]:items-center"
        role="status"
      >
        <AnimatePresence mode="wait" initial={false}>
          {feedbackMessage ? (
            <m.span
              key={feedbackMessage}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.14, ease: MOTION_EASE }}
              style={{ display: "inline-block" }}
            >
              <SafetyMessage message={feedbackMessage} />
            </m.span>
          ) : (
            <m.button
              key={moodMeta.companionWhisper}
              type="button"
              onClick={() => openManagementPage("box-status")}
              initial={{ opacity: 0 }}
              animate={{ opacity: 0.8 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18, ease: MOTION_EASE }}
              className="border-0 bg-transparent p-0 text-2xs text-muted hover:text-strong cursor-pointer truncate max-w-full"
              title="查看盒子状态"
            >
              {moodMeta.companionWhisper}
            </m.button>
          )}
        </AnimatePresence>
      </span>

      <EnvironmentClock
        timezone={settings.timezone}
        clock12Hour={Boolean(settings.clock_12_hour)}
      />

      {status.job?.log && (
        <button
          type="button"
          className={STATUS_BAR_BTN}
          title="操作详情"
          onClick={() => setDetails(true)}
        >
          <MoreHorizontal size={13} />
        </button>
      )}

      {!running && !busy && onStart ? (
        <button
          type="button"
          className="inline-flex items-center justify-center gap-1 h-[20px] px-2.5 ml-1 rounded-pill border border-amber-500/40 bg-[linear-gradient(135deg,#f59e0b_0%,#ea580c_100%)] text-white text-2xs font-medium whitespace-nowrap cursor-pointer shadow-xs hover:brightness-105 disabled:opacity-45 disabled:cursor-default"
          onClick={() => (setupProxy ? openSettings("network") : void onStart())}
          disabled={!canWake}
          title={setupProxy ? "先配置代理出口" : "一键唤醒玻璃盒环境"}
        >
          <Sparkles size={10} aria-hidden="true" />
          <span>{setupProxy ? "配代理" : "唤醒盒子"}</span>
        </button>
      ) : (
        <button
          type="button"
          className="inline-flex items-center justify-center gap-1 min-h-[20px] h-[20px] pl-2 pr-[6px] border-y-0 border-r-0 border-l border-line rounded-none bg-transparent text-inherit text-xs whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1"
          onClick={() => void onStop()}
          disabled={
            Boolean(startRequest) || (!running && !busy) || (status?.job?.kind === "stop" && busy)
          }
          title="停止环境并让盒子休眠"
        >
          <Power size={11} />
          <span>{running ? "休眠盒子" : "停止环境"}</span>
        </button>
      )}
    </footer>
  );
}
