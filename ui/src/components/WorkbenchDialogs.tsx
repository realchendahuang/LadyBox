import { LoaderCircle } from "lucide-react";
import { type MutableRefObject, useEffect, useRef } from "react";
import { api } from "../api";
import { sessionsChanged } from "../cli-sessions";
import { Modal } from "../modal";
import { BTN_BASE, BTN_PRIMARY, ERROR_BANNER, INPUT_MD, JOB_LOG } from "../panel-ui";
import { SafetyMessage } from "../safety-message";
import {
  useOverlayStore,
  useWorkbenchStore,
  type WorkspaceMetadata,
  type WorkspaceTab,
} from "../stores";
import type { WorkbenchRemoteHandle, WorkbenchStatus } from "../types/workbench";

export interface WorkbenchDialogsProps {
  status?: WorkbenchStatus;
  tabs: WorkspaceTab[];
  metadata: WorkspaceMetadata;
  remoteRef: MutableRefObject<WorkbenchRemoteHandle | null>;
  onUpdateSharedMetadata: (tab: WorkspaceTab, changes: Record<string, unknown>) => Promise<void>;
  onChangeTabMetadata: (next: WorkspaceMetadata) => void;
  onCancelAutomaticExit: () => void;
  onStopAndQuit: () => Promise<void>;
}

/**
 * Renders shared confirmation, quitting, rename, text-transfer, and job-detail dialogs
 * driven by `useOverlayStore`.
 */
export function WorkbenchDialogs({
  status,
  tabs,
  metadata,
  remoteRef,
  onUpdateSharedMetadata,
  onChangeTabMetadata,
  onCancelAutomaticExit,
  onStopAndQuit,
}: WorkbenchDialogsProps) {
  const connectionError = useWorkbenchStore((state) => state.connectionError);
  const dialog = useOverlayStore((state) => state.dialog);
  const quitting = useOverlayStore((state) => state.quitting);
  const rename = useOverlayStore((state) => state.rename);
  const transfer = useOverlayStore((state) => state.transfer);
  const details = useOverlayStore((state) => state.details);
  const finishDialog = useOverlayStore((state) => state.finishDialog);
  const updateRenameTitle = useOverlayStore((state) => state.updateRenameTitle);
  const closeRename = useOverlayStore((state) => state.closeRename);
  const updateTransferText = useOverlayStore((state) => state.updateTransferText);
  const closeTransfer = useOverlayStore((state) => state.closeTransfer);
  const setDetails = useOverlayStore((state) => state.setDetails);
  const notify = useOverlayStore((state) => state.notify);

  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameOpen = Boolean(rename);

  useEffect(() => {
    if (renameOpen) {
      renameInputRef.current?.focus();
    }
  }, [renameOpen]);

  return (
    <>
      {dialog && (
        <Modal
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
                取消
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
                className={BTN_PRIMARY}
                disabled={dialog.pending}
                onClick={() => void finishDialog(true)}
              >
                {dialog.pending ? dialog.pendingLabel : dialog.confirm}
              </button>
            </>
          }
        >
          <div className="modal-body px-5 py-[18px] overflow-auto">
            <p className="leading-[1.55] text-base text-ink m-0">{dialog.body}</p>
            {dialog.error && (
              <div className={ERROR_BANNER} role="alert">
                {dialog.error}
              </div>
            )}
          </div>
        </Modal>
      )}

      {quitting && (
        <Modal
          title={quitting.error ? "未能完成退出" : "正在停止环境"}
          onClose={onCancelAutomaticExit}
          footer={
            <>
              <button type="button" className={BTN_BASE} onClick={onCancelAutomaticExit}>
                {quitting.error ? "留在 Lady Box" : "取消自动退出"}
              </button>
              {quitting.error && (
                <button type="button" className={BTN_PRIMARY} onClick={() => void onStopAndQuit()}>
                  重试停止并退出
                </button>
              )}
            </>
          }
        >
          <div
            className="modal-body px-5 py-[18px] overflow-auto"
            role={quitting.error ? "alert" : "status"}
          >
            {(quitting.error || connectionError) && (
              <p className="leading-[1.55] text-base text-ink m-0">
                {quitting.error || "正在恢复工作台连接，恢复后会继续确认停止结果。"}
              </p>
            )}
            {!quitting.error && (
              <p className="leading-[1.55] text-base text-ink m-0 flex items-center gap-1.5">
                <LoaderCircle size={16} strokeWidth={1.5} className="spin" />
                <span>{status?.job?.running ? status.job.message : "正在确认环境已停止…"}</span>
              </p>
            )}
          </div>
        </Modal>
      )}

      {rename && (
        <Modal
          title="重命名标签"
          onClose={closeRename}
          footer={
            <>
              <button type="button" className={BTN_BASE} onClick={closeRename}>
                取消
              </button>
              <button
                className={BTN_PRIMARY}
                form="rename-tab"
                type="submit"
                disabled={!rename.title.trim()}
              >
                保存名称
              </button>
            </>
          }
        >
          <form
            className="modal-body project-form flex flex-col gap-2.5 px-5 py-[18px] overflow-auto"
            id="rename-tab"
            onSubmit={async (event) => {
              event.preventDefault();
              const nextTitle = rename.title.trim();
              if (!nextTitle) return;
              if (rename.session) {
                try {
                  await api(`/cli/sessions/${rename.id}/metadata`, { title: nextTitle });
                  sessionsChanged();
                  closeRename();
                } catch (error) {
                  notify(error instanceof Error ? error.message : String(error));
                }
                return;
              }
              const tab = tabs.find((item) => item.id === rename.id);
              if (tab?.cli_session_id) {
                try {
                  await onUpdateSharedMetadata(tab, { title: nextTitle });
                  closeRename();
                } catch (error) {
                  notify(error instanceof Error ? error.message : String(error));
                }
                return;
              }
              onChangeTabMetadata({
                ...metadata,
                [rename.id]: {
                  ...(typeof metadata[rename.id] === "object" && !Array.isArray(metadata[rename.id])
                    ? metadata[rename.id]
                    : {}),
                  title: nextTitle,
                },
              });
              closeRename();
            }}
          >
            <label htmlFor="tab-title" className="text-sm font-medium">
              标签名称
            </label>
            <input
              ref={renameInputRef}
              id="tab-title"
              className={INPUT_MD}
              maxLength={100}
              value={rename.title}
              onChange={(event) => updateRenameTitle(event.target.value)}
            />
          </form>
        </Modal>
      )}

      {transfer && (
        <Modal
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
                粘贴到 Lady Box
              </button>
            </>
          }
        >
          <div className="modal-body px-5 py-[18px] overflow-auto">
            <p className="leading-[1.55] text-base text-ink m-0">{transfer.message}</p>
            <textarea
              aria-label="待传递文本"
              className="transfer-text block w-full min-h-[140px] resize-y mt-2.5 border border-[var(--claude-border-strong)] rounded-[8px] px-3 py-2 bg-input text-ink text-sm leading-[1.55] transition-colors duration-[60ms] focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1 focus-visible:border-focus"
              value={transfer.text}
              onChange={(event) => updateTransferText(event.target.value)}
            />
          </div>
        </Modal>
      )}

      {details && status && (
        <Modal title="操作详情" wide onClose={() => setDetails(false)}>
          <div className="modal-body px-5 py-[18px] overflow-auto">
            <p className="leading-[1.55] text-base text-ink m-0">
              <SafetyMessage message={status.job?.message} />
            </p>
            {status.job?.error && (
              <div className={ERROR_BANNER}>
                <SafetyMessage message={status.job.error} />
              </div>
            )}
            <pre className={JOB_LOG}>{status.job?.log || "暂无日志"}</pre>
          </div>
        </Modal>
      )}
    </>
  );
}
