import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, native, nativeAvailable, uploadFile } from "./api";
import { Modal } from "./modal";
import { BTN_BASE, BTN_PRIMARY, ERROR_BANNER } from "./panel-ui";
import { useWorkspaceStore } from "./stores";

export interface UploadRequestItem {
  id: string;
  target?: string;
  directory?: boolean;
  kind?: string;
  multiple?: boolean;
}

export interface BrowserUploadsProps {
  requests?: UploadRequestItem[];
  onStatus: (message: string) => void;
}

export function BrowserUploads({ requests, onStatus }: BrowserUploadsProps) {
  const storeUploads = useWorkspaceStore((state) => state.browser.uploads) as
    | UploadRequestItem[]
    | undefined;
  const activeRequests = requests ?? storeUploads ?? [];

  const [hidden, setHidden] = useState("");
  const request = activeRequests.find(
    (item) => item.id !== hidden && (!item.kind || item.kind === "chooser"),
  );
  const [progress, setProgress] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState("");
  const [percent, setPercent] = useState(0);
  const transfer = useRef<AbortController | undefined>(undefined);
  const requestId = request?.id;

  useEffect(() => {
    void requestId;
    setProgress("");
    setChoosing(false);
    setError("");
    setPercent(0);
    return () => transfer.current?.abort();
  }, [requestId]);

  const cancelMutation = useMutation({
    mutationFn: ({ path, body }: { path: string; body: Record<string, unknown> }) =>
      api(path, body).catch(() => {}),
  });

  if (!request) return null;

  const target: "browser" | "desktop" | "terminal" =
    request.target === "desktop" || request.target === "terminal" ? request.target : "browser";
  const action = (name: string) =>
    target === "browser" ? `/browser/upload-${name}` : `/input/files/${name}`;
  const body = { id: request.id, ...(target === "browser" ? {} : { target }) };

  const cancel = () => {
    transfer.current?.abort();
    setChoosing(false);
    setProgress("");
    setPercent(0);
    setHidden(request.id);
    cancelMutation.mutate({ path: action("cancel"), body });
  };

  const select = async (files: File[]) => {
    if (!files.length) return;
    if (
      files.length > (request.multiple ? 100 : 1) ||
      files.some((file) => file.size > 2 * 1024 ** 3)
    ) {
      setError("每个文件不能超过 2 GB；多选最多 100 个文件。");
      return;
    }
    const controller = new AbortController();
    transfer.current = controller;
    setError("");
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (!file) continue;
        setProgress(`正在传递 ${i + 1}/${files.length}：${file.name}`);
        setPercent(0);
        await uploadFile(
          `/input/files/${target}/${request.id}?${new URLSearchParams({ name: file.name })}`,
          file,
          {
            signal: controller.signal,
            onProgress: (loaded, total) =>
              setPercent(total ? Math.min(100, Math.floor((loaded * 100) / total)) : 100),
          },
        );
        if (controller.signal.aborted) return;
      }
      setProgress("正在交给应用…");
      await api(action("finish"), body);
      if (controller.signal.aborted) return;
      setHidden(request.id);
      setProgress("");
      setPercent(0);
      onStatus("所选文件已交给应用，请在应用中确认上传结果");
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        setProgress("");
        setPercent(0);
        // A failed batch must not retain half of the selected files.
        await api(action("cancel"), body).catch(() => {});
        onStatus(`${message}；请重新点击上传按钮`);
      }
    }
  };

  const choose = async () => {
    if (choosing) return;
    const controller = new AbortController();
    transfer.current = controller;
    setChoosing(true);
    setError("");
    try {
      const selection = await native<{ canceled?: boolean; fileSelection?: string }>(
        "chooseUploadFiles",
        { multiple: request.multiple },
      );
      if (controller.signal.aborted) return;
      if (selection.canceled || !selection.fileSelection) {
        cancel();
        return;
      }
      setProgress("正在传递所选文件…");
      await native("uploadHostFiles", {
        target,
        id: request.id,
        selection: selection.fileSelection,
      });
      if (controller.signal.aborted) return;
      await api(action("finish"), body);
      if (controller.signal.aborted) return;
      setHidden(request.id);
      setProgress("");
      onStatus("所选文件已交给应用，请在应用中确认上传结果");
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        setProgress("");
        await api(action("cancel"), body).catch(() => {});
        onStatus(`${message}；请重新点击上传按钮`);
      }
    } finally {
      setChoosing(false);
    }
  };

  if (request.directory) {
    return (
      <Modal
        title="不支持上传文件夹"
        onClose={cancel}
        footer={
          <button type="button" className={BTN_PRIMARY} onClick={cancel}>
            关闭
          </button>
        }
      >
        <div className="modal-body flex flex-col gap-2.5" />
      </Modal>
    );
  }

  return (
    <Modal
      title="上传本机文件"
      onClose={cancel}
      footer={
        <button type="button" className={BTN_BASE} onClick={cancel}>
          取消上传
        </button>
      }
    >
      <div className="modal-body browser-upload-body flex flex-col gap-2.5">
        {nativeAvailable() ? (
          <button
            type="button"
            className={BTN_PRIMARY}
            disabled={Boolean(progress) || choosing}
            onClick={() => void choose()}
          >
            选择本机文件
          </button>
        ) : (
          <label className="field flex flex-col gap-1.5 text-sm font-medium text-[var(--tone-ink)]">
            选择本机文件
            <input
              type="file"
              className="w-full text-sm text-[var(--tone-ink)] file:mr-2.5 file:px-3 file:py-1 file:border file:border-[var(--tone-glass-nested-border)] file:rounded-pill file:bg-[var(--tone-glass-nested-bg)] file:text-[var(--tone-ink)] file:text-xs hover:file:bg-[var(--tone-glass-nested-fill)]"
              multiple={request.multiple}
              disabled={Boolean(progress)}
              onChange={(event) => void select(Array.from(event.target.files || []))}
            />
          </label>
        )}
        {progress && (
          <>
            <p role="status" className="font-sans tone-tabular tabular-nums">
              {progress}
              {nativeAvailable() ? "" : ` · ${percent}%`}
            </p>
            <progress
              className="w-full accent-[var(--tone-accent)]"
              aria-label="文件传递进度"
              max="100"
              value={nativeAvailable() ? undefined : percent}
            />
          </>
        )}
        {error && (
          <p role="alert" className={ERROR_BANNER}>
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
