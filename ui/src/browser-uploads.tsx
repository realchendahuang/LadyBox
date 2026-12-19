import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { api, native, nativeAvailable, uploadFile } from "./api";
import {
  ToneAlert,
  ToneButton,
  ToneDialog,
  ToneFileDropzone,
  ToneProgress,
  type ToneUploadFile,
} from "./components/tone";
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

function formatUploadSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function BrowserUploads({ requests, onStatus }: BrowserUploadsProps) {
  const storeUploads = useWorkspaceStore((state) => state.browser.uploads) as
    | UploadRequestItem[]
    | undefined;
  const activeRequests = requests ?? storeUploads ?? [];

  const fileInputId = useId();
  const [hidden, setHidden] = useState("");
  const request = activeRequests.find(
    (item) => item.id !== hidden && (!item.kind || item.kind === "chooser"),
  );
  const [progress, setProgress] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState("");
  const [percent, setPercent] = useState(0);
  const [uploadFiles, setUploadFiles] = useState<ToneUploadFile[]>([]);
  const transfer = useRef<AbortController | undefined>(undefined);
  const requestId = request?.id;

  useEffect(() => {
    void requestId;
    setProgress("");
    setChoosing(false);
    setError("");
    setPercent(0);
    setUploadFiles([]);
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
    setUploadFiles([]);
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
    const batchItems: ToneUploadFile[] = files.map((file, idx) => ({
      id: `${request.id}-${idx}-${file.name}`,
      name: file.name,
      size: formatUploadSize(file.size),
      progress: 0,
      status: "queued",
    }));
    setUploadFiles(batchItems);
    let activeIndex = 0;
    try {
      for (let i = 0; i < files.length; i++) {
        activeIndex = i;
        const file = files[i];
        if (!file) continue;
        setProgress(`正在传递 ${i + 1}/${files.length}：${file.name}`);
        setPercent(0);
        setUploadFiles((prev) =>
          prev.map((item, idx) =>
            idx === i ? { ...item, status: "uploading", progress: 0 } : item,
          ),
        );
        await uploadFile(
          `/input/files/${target}/${request.id}?${new URLSearchParams({ name: file.name })}`,
          file,
          {
            signal: controller.signal,
            onProgress: (loaded, total) => {
              const nextPct = total ? Math.min(100, Math.floor((loaded * 100) / total)) : 100;
              setPercent(nextPct);
              setUploadFiles((prev) =>
                prev.map((item, idx) => (idx === i ? { ...item, progress: nextPct } : item)),
              );
            },
          },
        );
        if (controller.signal.aborted) return;
        setUploadFiles((prev) =>
          prev.map((item, idx) => (idx === i ? { ...item, status: "done", progress: 100 } : item)),
        );
      }
      setProgress("正在交给应用…");
      await api(action("finish"), body);
      if (controller.signal.aborted) return;
      setHidden(request.id);
      setProgress("");
      setPercent(0);
      setUploadFiles([]);
      onStatus("所选文件已交给应用，请在应用中确认上传结果");
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        setProgress("");
        setPercent(0);
        setUploadFiles((prev) =>
          prev.map((item, idx) =>
            idx === activeIndex ? { ...item, status: "error", error: message } : item,
          ),
        );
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
      <ToneDialog
        open
        title="不支持上传文件夹"
        onClose={cancel}
        maxWidth="md"
        footer={
          <ToneButton variant="primary" size="sm" onClick={cancel}>
            关闭
          </ToneButton>
        }
      >
        <div className="modal-body flex flex-col gap-2.5">
          <ToneAlert tone="warning">
            隔离环境暂不支持直接上传文件夹，请压缩为 ZIP 后再上传。
          </ToneAlert>
        </div>
      </ToneDialog>
    );
  }

  return (
    <ToneDialog
      open
      title="上传本机文件"
      onClose={cancel}
      maxWidth="md"
      footer={
        <ToneButton variant="ghost" size="sm" onClick={cancel}>
          取消上传
        </ToneButton>
      }
    >
      <div className="modal-body browser-upload-body flex flex-col gap-3">
        {nativeAvailable() ? (
          <ToneButton
            variant="primary"
            size="md"
            loading={choosing}
            disabled={Boolean(progress) || choosing}
            onClick={() => void choose()}
          >
            选择本机文件
          </ToneButton>
        ) : (
          <div className="field flex flex-col gap-1.5">
            <label htmlFor={fileInputId} className="text-sm font-medium text-[var(--tone-ink)]">
              选择本机文件
            </label>
            <ToneFileDropzone
              id={fileInputId}
              files={uploadFiles}
              multiple={Boolean(request.multiple)}
              disabled={Boolean(progress)}
              hint={request.multiple ? "单文件不超过 2 GB · 最多 100 个文件" : "单文件不超过 2 GB"}
              onFilesSelected={(selected) => void select(selected)}
              onRemoveFile={(id) => {
                if (progress) return;
                setUploadFiles((prev) => prev.filter((item) => item.id !== id));
              }}
            />
          </div>
        )}
        {progress && (
          <div className="space-y-1.5">
            <p
              role="status"
              className="tone-tabular m-0 font-sans text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)] tabular-nums"
            >
              {progress}
              {nativeAvailable() ? "" : ` · ${percent}%`}
            </p>
            <ToneProgress
              ariaLabel="文件传递进度"
              value={nativeAvailable() ? 0 : percent}
              indeterminate={nativeAvailable()}
              size="sm"
            />
          </div>
        )}
        {error && <ToneAlert tone="destructive">{error}</ToneAlert>}
      </div>
    </ToneDialog>
  );
}
