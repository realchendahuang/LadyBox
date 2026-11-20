import { LoaderCircle, Shield } from "lucide-react";
import { native, nativeAvailable } from "../api";
import logo from "../logo.png";
import { MOTION_EASE, m } from "../motion";
import { BTN_PRIMARY } from "../panel-ui";

export interface FatalBootScreenProps {
  message: string;
}

/** Displayed when initial session/settings handshakes fail irreparably on boot. */
export function FatalBootScreen({ message }: FatalBootScreenProps) {
  return (
    <div className="boot-screen h-dvh flex flex-col items-center justify-center gap-2 bg-paper text-ink p-5">
      <Shield size={24} className="boot-icon text-muted" />
      <h1 className="m-0 text-lg font-semibold text-strong">连接 Lady Box 工作台</h1>
      <p className="m-0 flex gap-1.5 items-center text-sm text-muted max-w-[480px] text-center">
        {message}
      </p>
      <p className="muted m-0 flex gap-1.5 items-center text-xs text-muted max-w-[480px] text-center">
        请从 Lady Box 应用打开，或在终端运行 <code>ladybox desktop</code>。
      </p>
      <button
        type="button"
        className={BTN_PRIMARY}
        onClick={() => (nativeAvailable() ? void native("reconnect") : location.reload())}
      >
        重新连接
      </button>
    </div>
  );
}

/** Displayed while bootstrapping initial settings and status before rendering the workbench. */
export function ConnectingBootScreen() {
  return (
    <m.div
      className="boot-screen h-dvh flex flex-col items-center justify-center gap-2 bg-paper text-ink p-5"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: MOTION_EASE }}
    >
      <img className="boot-brand-logo w-9 h-9 object-contain" src={logo} alt="" />
      <h1 className="m-0 text-lg font-semibold text-strong">Lady Box</h1>
      <p className="m-0 flex gap-1.5 items-center text-sm text-muted max-w-[480px] text-center">
        <LoaderCircle size={14} className="spin" />
        正在连接工作区…
      </p>
    </m.div>
  );
}
