import { LoaderCircle } from "lucide-react";
import type { MutableRefObject } from "react";
import { Modal } from "../modal";
import { AnimatePresence } from "../motion";
import { BTN_BASE, BTN_DANGER, BTN_PRIMARY, ERROR_BANNER, JOB_LOG } from "../panel-ui";
import { SafetyMessage } from "../safety-message";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import type { WorkbenchRemoteHandle, WorkbenchStatus } from "../types/workbench";
import { TONE_ICON_STROKE } from "./tone";

export interface WorkbenchDialogsProps {
  status?: WorkbenchStatus;
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
  onCancelAutomaticExit: () => void;
  onStopAndQuit: () => Promise<void>;
}

/**
 * Shared confirmation, quitting, text-transfer, and job-detail dialogs
 * driven by `useOverlayStore` with Liquid Glass floating chrome and opaque inner controls.
 */
export function WorkbenchDialogs({
  status,
  remoteRef,
  onCancelAutomaticExit,
  onStopAndQuit,
}: WorkbenchDialogsProps) {
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const dialog = useOverlayStore((state) => state.dialog);
  const quitting = useOverlayStore((state) => state.quitting);
  const transfer = useOverlayStore((state) => state.transfer);
  const details = useOverlayStore((state) => state.details);
  const finishDialog = useOverlayStore((state) => state.finishDialog);
  const updateTransferText = useOverlayStore((state) => state.updateTransferText);
  const closeTransfer = useOverlayStore((state) => state.closeTransfer);
  const setDetails = useOverlayStore((state) => state.setDetails);

  return (
    <>
      <AnimatePresence>
        {dialog && (
          <Modal
            key="confirm-dialog"
            title={dialog.title}
            anchor={dialog.anchor}
            onClose={dialog.pending ? undefined : () => void finishDialog(false)}
            footer={
              <>
                <button
                  type="button"
                  className={BTN_BASE}
                  disabled={dialog.pending}
                  onClick={() => void finishDialog(false)}
                >
                  {dialog.cancel || "取消"}
                </button>
                {dialog.secondary && (
                  <button
                    type="button"
                    className={BTN_BASE}
                    disabled={dialog.pending}
                    onClick={() => void finishDialog("secondary")}
                  >
                    {dialog.secondary}
                  </button>
                )}
                <button
                  type="button"
                  className={dialog.danger ? BTN_DANGER : BTN_PRIMARY}
                  disabled={dialog.pending}
                  onClick={() => void finishDialog(true)}
                >
                  {dialog.pending ? dialog.pendingLabel : dialog.confirm}
                </button>
              </>
            }
          >
            <div className="modal-body overflow-auto">
              {dialog.body && (
                <p className="tone-wrap-phrase dh-wrap-phrase m-0 text-[length:var(--tone-text-base)] leading-[1.6] text-[var(--tone-ink)]">
                  {dialog.body}
                </p>
              )}
              {dialog.error && (
                <div className={ERROR_BANNER} role="alert">
                  {dialog.error}
                </div>
              )}
            </div>
          </Modal>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {quitting && (
          <Modal
            key="quitting-dialog"
            title={quitting.error ? "未能完成退出" : "正在停止环境"}
            onClose={onCancelAutomaticExit}
            footer={
              <>
                <button type="button" className={BTN_BASE} onClick={onCancelAutomaticExit}>
                  {quitting.error ? "留在 LadyBox" : "取消自动退出"}
                </button>
                {quitting.error && (
                  <button
                    type="button"
                    className={BTN_PRIMARY}
                    onClick={() => void onStopAndQuit()}
                  >
                    重试停止并退出
                  </button>
                )}
              </>
            }
          >
            <div className="modal-body overflow-auto" role={quitting.error ? "alert" : "status"}>
              {(quitting.error || connectionError) && (
                <p className="tone-wrap-phrase dh-wrap-phrase m-0 text-[length:var(--tone-text-base)] leading-[1.6] text-[var(--tone-ink)]">
                  {quitting.error || "正在重连工作台…"}
                </p>
              )}
              {!quitting.error && (
                <div className="flex flex-col gap-3">
                  <p className="m-0 flex items-center gap-2 text-[length:var(--tone-text-base)] leading-[1.6] text-[var(--tone-ink)]">
                    <LoaderCircle
                      size={15}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className="spin shrink-0 text-[var(--tone-accent)]"
                      aria-hidden="true"
                    />
                    <span>{status?.job?.running ? status.job.message : "正在停止环境…"}</span>
                  </p>
                  <div
                    role="progressbar"
                    aria-label="正在停止环境"
                    className="setup-meter setup-meter-active h-1.5 overflow-hidden rounded-full bg-[var(--tone-bg-muted)]"
                  >
                    <span className="block h-full rounded-[inherit] bg-[var(--tone-primary)] motion-reduce:transition-none" />
                  </div>
                </div>
              )}
            </div>
          </Modal>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {transfer && (
          <Modal
            key="transfer-dialog"
            title="文本传递"
            onClose={closeTransfer}
            footer={
              <>
                <button type="button" className={BTN_BASE} onClick={closeTransfer}>
                  关闭
                </button>
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  onClick={() => {
                    remoteRef.current?.pasteText(transfer.text);
                    closeTransfer();
                  }}
                >
                  粘贴到 LadyBox
                </button>
              </>
            }
          >
            <div className="modal-body overflow-auto">
              {transfer.message && (
                <p className="tone-wrap-phrase dh-wrap-phrase m-0 text-[length:var(--tone-text-base)] leading-[1.6] text-[var(--tone-ink)]">
                  {transfer.message}
                </p>
              )}
              <textarea
                aria-label="待传递文本"
                className="transfer-text mt-2.5 block min-h-[140px] w-full resize-y rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] px-3 py-2 text-[length:var(--tone-text-caption)] leading-[1.55] text-[var(--tone-ink)] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] hover:border-[var(--tone-border-hover)] focus-visible:border-[var(--tone-accent)] focus-visible:shadow-[var(--tone-shadow-focus)] focus-visible:outline-none"
                value={transfer.text}
                onChange={(event) => updateTransferText(event.target.value)}
              />
            </div>
          </Modal>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {details && status && (
          <Modal key="details-dialog" title="操作详情" wide onClose={() => setDetails(false)}>
            <div className="modal-body overflow-auto">
              <p className="tone-wrap-phrase dh-wrap-phrase m-0 text-[length:var(--tone-text-base)] leading-[1.6] text-[var(--tone-ink)]">
                <SafetyMessage message={status.job?.message} />
              </p>
              {status.job?.error && (
                <div className={ERROR_BANNER} role="alert">
                  <SafetyMessage message={status.job.error} />
                </div>
              )}
              <pre className={JOB_LOG}>{status.job?.log || "暂无日志"}</pre>
            </div>
          </Modal>
        )}
      </AnimatePresence>
    </>
  );
}
