import { Clock3, MapPin, MoreHorizontal, Power } from "lucide-react";
import { AppUpdateButton, type UseAppUpdatesResult } from "../app-updates";
import { AudioControls, type AudioOutputController } from "../audio";
import { EnvironmentClock } from "../environment-clock";
import { EnvironmentShield } from "../environment-shield";
import { AnimatePresence, MOTION_EASE, m } from "../motion";
import { NetworkLatency } from "../network-latency";
import { SafetyMessage } from "../safety-message";
import type { NetworkStateResult } from "../safety-state";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import type { ProxyState, WorkbenchSettings, WorkbenchStatus } from "../types/workbench";

const STATUS_BAR_BTN =
  "inline-flex items-center justify-center gap-1 min-h-[18px] h-[18px] px-[5px] border-0 rounded-xs bg-transparent text-inherit text-xs whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1";

export interface WorkbenchStatusBarProps {
  status: WorkbenchStatus;
  settings: WorkbenchSettings;
  proxy?: ProxyState | null;
  running: boolean;
  busy: boolean;
  network: NetworkStateResult;
  appUpdates: UseAppUpdatesResult;
  audio: AudioOutputController;
  onStop: () => Promise<void>;
}

/** Renders the 24px IDE bottom status bar with safety, exit IP, timezone, latency, audio, and stop controls. */
export function WorkbenchStatusBar({
  status,
  settings,
  proxy,
  running,
  busy,
  network,
  appUpdates,
  audio,
  onStop,
}: WorkbenchStatusBarProps) {
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed);
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const startRequest = useWorkbenchStore((state) => state.startRequest);
  const openSettings = useWorkbenchStore((state) => state.openSettings);

  const toast = useOverlayStore((state) => state.toast);
  const setSafetyOpen = useOverlayStore((state) => state.setSafetyOpen);
  const setDetails = useOverlayStore((state) => state.setDetails);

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
      : "指定代理出口";

  return (
    <footer className="status-bar h-statusbar flex items-center gap-2 px-3 bg-sidebar border-t border-ds-hairline text-muted text-xs flex-none">
      {sidebarCollapsed && <AppUpdateButton updates={appUpdates} />}
      <button
        type="button"
        className={STATUS_BAR_BTN}
        onClick={() => setSafetyOpen(true)}
        title="网络与隔离检查"
      >
        <EnvironmentShield size={12} healthy={status.ready && network.mode === "open"} />
        <span>{running ? network.label : "网络检查"}</span>
      </button>
      <span className="status-divider h-2.5 w-px bg-line max-[1050px]:hidden" />
      <button
        type="button"
        className={`${STATUS_BAR_BTN} max-[720px]:hidden`}
        onClick={() => openSettings("network")}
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
        className="status-feedback max-w-[36vw] overflow-hidden text-ellipsis whitespace-nowrap text-xs text-ink max-[720px]:hidden has-[.safety-checklist-link]:flex has-[.safety-checklist-link]:items-center"
        role="status"
      >
        <AnimatePresence mode="wait" initial={false}>
          {feedbackMessage && (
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
          )}
        </AnimatePresence>
      </span>
      <AudioControls audio={audio} />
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
      <button
        type="button"
        className="inline-flex items-center justify-center gap-1 min-h-[18px] h-[18px] pl-2 pr-[5px] border-y-0 border-r-0 border-l border-line rounded-none bg-transparent text-inherit text-xs whitespace-nowrap cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-45 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1"
        onClick={() => void onStop()}
        disabled={
          Boolean(startRequest) || (!running && !busy) || (status?.job?.kind === "stop" && busy)
        }
        title="停止当前环境"
      >
        <Power size={11} />
        <span>停止环境</span>
      </button>
    </footer>
  );
}
