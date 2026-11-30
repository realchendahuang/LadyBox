import { LoaderCircle } from "lucide-react";
import type { MutableRefObject } from "react";
import { Modal } from "../modal";
import { AnimatePresence } from "../motion";
import { BTN_BASE, BTN_DANGER, BTN_PRIMARY, ERROR_BANNER, JOB_LOG } from "../panel-ui";
import { SafetyMessage } from "../safety-message";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import type { WorkbenchRemoteHandle, WorkbenchStatus } from "../types/workbench";

export interface WorkbenchDialogsProps {
  status?: WorkbenchStatus;
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
  onCancelAutomaticExit: () => void;
  onStopAndQuit: () => Promise<void>;
}

/**
 * Renders shared confirmation, quitting, text-transfer, and job-detail dialogs
 * driven by `useOverlayStore`.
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
                <p className="leading-[1.55] text-base text-ink m-0">{dialog.body}</p>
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
                <p className="leading-[1.55] text-base text-ink m-0">
                  {quitting.error || "正在恢复工作台连接，恢复后会继续确认停止结果。"}
                </p>
              )}
              {!quitting.error && (
                <p className="leading-[1.55] text-base text-ink m-0 flex items-center gap-1.5">
                  <LoaderCircle
                    size={16}
                    strokeWidth={1.5}
                    className="spin shrink-0"
                    aria-hidden="true"
                  />
                  <span>{status?.job?.running ? status.job.message : "正在确认环境已停止…"}</span>
                </p>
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
              <p className="leading-[1.55] text-base text-ink m-0">{transfer.message}</p>
              <textarea
                aria-label="待传递文本"
                className="transfer-text block w-full min-h-[140px] resize-y mt-2.5 border border-[var(--claude-border-strong)] rounded-md px-3 py-2 bg-input text-ink text-sm leading-[1.55] transition-[border-color,box-shadow] duration-[80ms] focus-visible:outline-none focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus/30"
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
              <p className="leading-[1.55] text-base text-ink m-0">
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
