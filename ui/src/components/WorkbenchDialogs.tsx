import { LoaderCircle } from "lucide-react";
import type { MutableRefObject } from "react";
import { Modal } from "../modal";
import { AnimatePresence } from "../motion";
import { JOB_LOG } from "../panel-ui";
import { SafetyMessage } from "../safety-message";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import type { WorkbenchRemoteHandle, WorkbenchStatus } from "../types/workbench";
import {
  TONE_ICON_STROKE,
  ToneAlert,
  ToneButton,
  ToneConfirmDialog,
  ToneProgress,
  ToneTextarea,
} from "./tone";

export interface WorkbenchDialogsProps {
  status?: WorkbenchStatus;
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
  onCancelAutomaticExit: () => void;
  onStopAndQuit: () => Promise<void>;
}

/**
 * Shared confirmation, quitting, text-transfer, and job-detail dialogs
 * driven by `useOverlayStore` using Tone UI v12 pure-CSS overlay glass and atomic primitives.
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

  const useStandardConfirm = Boolean(
    dialog && !dialog.anchor && !dialog.secondary && !dialog.error,
  );

  return (
    <>
      {dialog && useStandardConfirm && (
        <ToneConfirmDialog
          open
          title={dialog.title}
          message={dialog.body}
          confirmLabel={dialog.pending ? dialog.pendingLabel || dialog.confirm : dialog.confirm}
          cancelLabel={dialog.cancel || "取消"}
          destructive={Boolean(dialog.danger)}
          role={dialog.danger ? "alertdialog" : "dialog"}
          loading={Boolean(dialog.pending)}
          onClose={() => {
            if (!dialog.pending) void finishDialog(false);
          }}
          onConfirm={() => void finishDialog(true)}
        />
      )}

      <AnimatePresence>
        {dialog && !useStandardConfirm && (
          <Modal
            key="confirm-dialog"
            title={dialog.title}
            anchor={dialog.anchor}
            onClose={dialog.pending ? undefined : () => void finishDialog(false)}
            footer={
              <>
                <ToneButton
                  variant="outline"
                  size="sm"
                  disabled={dialog.pending}
                  onClick={() => void finishDialog(false)}
                >
                  {dialog.cancel || "取消"}
                </ToneButton>
                {dialog.secondary && (
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    disabled={dialog.pending}
                    onClick={() => void finishDialog("secondary")}
                  >
                    {dialog.secondary}
                  </ToneButton>
                )}
                <ToneButton
                  variant={dialog.danger ? "destructive" : "primary"}
                  size="sm"
                  loading={dialog.pending}
                  onClick={() => void finishDialog(true)}
                >
                  {dialog.pending ? dialog.pendingLabel : dialog.confirm}
                </ToneButton>
              </>
            }
          >
            <div className="modal-body space-y-3 overflow-auto">
              {dialog.body && (
                <p className="tone-wrap-phrase m-0 text-[length:var(--tone-text-base)] leading-[1.6] text-[var(--tone-ink)]">
                  {dialog.body}
                </p>
              )}
              {dialog.error && <ToneAlert tone="danger">{dialog.error}</ToneAlert>}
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
                <ToneButton variant="outline" size="sm" onClick={onCancelAutomaticExit}>
                  {quitting.error ? "留在 LadyBox" : "取消自动退出"}
                </ToneButton>
                {quitting.error && (
                  <ToneButton variant="primary" size="sm" onClick={() => void onStopAndQuit()}>
                    重试停止并退出
                  </ToneButton>
                )}
              </>
            }
          >
            <div className="modal-body overflow-auto" role={quitting.error ? "alert" : "status"}>
              {quitting.error ? (
                <ToneAlert tone="danger">{quitting.error}</ToneAlert>
              ) : connectionError ? (
                <ToneAlert tone="warning">正在重连工作台…</ToneAlert>
              ) : null}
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
                  <ToneProgress indeterminate ariaLabel="正在停止环境" tone="primary" size="sm" />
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
                <ToneButton variant="outline" size="sm" onClick={closeTransfer}>
                  关闭
                </ToneButton>
                <ToneButton
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    remoteRef.current?.pasteText(transfer.text);
                    closeTransfer();
                  }}
                >
                  粘贴到 LadyBox
                </ToneButton>
              </>
            }
          >
            <div className="modal-body space-y-2.5 overflow-auto">
              {transfer.message && (
                <p className="tone-wrap-phrase m-0 text-[length:var(--tone-text-base)] leading-[1.6] text-[var(--tone-ink)]">
                  {transfer.message}
                </p>
              )}
              <ToneTextarea
                aria-label="待传递文本"
                className="transfer-text min-h-[140px]"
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
            <div className="modal-body space-y-3 overflow-auto">
              <p className="tone-wrap-phrase m-0 text-[length:var(--tone-text-base)] leading-[1.6] text-[var(--tone-ink)]">
                <SafetyMessage message={status.job?.message} />
              </p>
              {status.job?.error && (
                <ToneAlert tone="danger">
                  <SafetyMessage message={status.job.error} />
                </ToneAlert>
              )}
              <pre className={JOB_LOG}>{status.job?.log || "暂无日志"}</pre>
            </div>
          </Modal>
        )}
      </AnimatePresence>
    </>
  );
}
