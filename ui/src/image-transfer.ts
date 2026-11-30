import { api, native, nativeAvailable } from "./api";

export const imageLimit = 20 * 1024 * 1024;
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface ClipboardContentPayload {
  png?: string;
  text?: string;
  fileSelection?: string;
}

export interface PasteWindowTarget {
  pid?: number;
  window?: number;
  surface?: unknown;
}

export interface PrepareClipboardPasteOptions {
  windowTarget?: PasteWindowTarget | null;
  valid?: () => boolean;
}

export interface PreparedClipboardPaste {
  send: (payload: ClipboardContentPayload) => Promise<unknown>;
  dispose: () => void;
}

export interface SendImageOptions extends PrepareClipboardPasteOptions {
  prepared?: PreparedClipboardPaste;
}

export function transferFiles(data: DataTransfer | null | undefined): File[] {
  const files = Array.from(data?.files || []);
  if (files.length) return files;
  return Array.from(data?.items || [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

export function hasFiles(data: DataTransfer | null | undefined): boolean {
  return Array.from(data?.types || []).includes("Files") || transferFiles(data).length > 0;
}

export async function imagePayload(file: Blob): Promise<{ png: string }> {
  if (!imageTypes.has(file.type)) throw new Error("请选择 PNG、JPEG、WebP 或 GIF 图片");
  if (!file.size || file.size > imageLimit) throw new Error("每张图片不能超过 20 MB");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("图片无法读取，请重新复制或选择图片"));
      image.src = url;
    });
    if (image.naturalWidth * image.naturalHeight > 40_000_000) {
      throw new Error("图片不能超过 4000 万像素");
    }
    // Normalize host bitmap formats and animated images to one PNG frame.
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("图片读取失败");
    context.drawImage(image, 0, 0);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!png || png.size > imageLimit) {
      throw new Error("转换后的图片超过 20 MB，请缩小图片后重试");
    }
    return await new Promise<{ png: string }>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== "string") {
          reject(new Error("图片读取失败"));
          return;
        }
        const encoded = reader.result.split(",")[1];
        if (!encoded) {
          reject(new Error("图片读取失败"));
          return;
        }
        resolve({ png: encoded });
      };
      reader.onerror = () => reject(new Error("图片读取失败"));
      reader.readAsDataURL(png);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function readClipboardContent(): Promise<ClipboardContentPayload> {
  if (nativeAvailable()) {
    const value = await native<ClipboardContentPayload | null | undefined>("clipboardReadContent");
    if (
      !value ||
      (typeof value.png !== "string" &&
        typeof value.text !== "string" &&
        typeof value.fileSelection !== "string")
    ) {
      throw new Error("剪贴板读取失败，请重新打开新版 LadyBox 后重试");
    }
    return value;
  }
  if (typeof navigator.clipboard.read === "function") {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((t) => imageTypes.has(t));
      if (type) return imagePayload(await item.getType(type));
    }
    for (const item of items) {
      if (item.types.includes("text/plain")) {
        return { text: await (await item.getType("text/plain")).text() };
      }
    }
    throw new Error("剪贴板中没有可粘贴的图片或文本");
  }
  return { text: await navigator.clipboard.readText() };
}

interface PasteStartResponse {
  available?: boolean;
  transfer?: string;
  context?: string;
}

export function prepareClipboardPaste(
  target: string,
  id: string,
  { windowTarget, valid = () => true }: PrepareClipboardPasteOptions = {},
): PreparedClipboardPaste {
  let disposed = false;
  let sent = false;
  const destination = {
    target,
    id,
    pid: windowTarget?.pid,
    window: windowTarget?.window,
    surface: windowTarget?.surface,
  };
  const check = () => {
    if (disposed || !valid()) throw new Error("粘贴接收位置已切换，请重新粘贴");
  };
  const prepared = api<PasteStartResponse>("/input/paste/start", destination).then((result) => {
    if (
      result?.available !== true ||
      (typeof result.transfer !== "string" && typeof result.context !== "string")
    ) {
      throw new Error("隔离环境尚未确认粘贴接收位置，请同步环境组件后重试");
    }
    return { transfer: result.transfer, context: result.context };
  });
  // Source reading starts independently. A sender using this binding observes
  // preparation errors, and every content path disposes its preparation.
  void prepared.catch(() => {});
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    void prepared
      .then((binding) => api("/input/paste/cancel", { ...destination, ...binding }))
      .catch(() => {});
  };
  return {
    async send(payload: ClipboardContentPayload) {
      check();
      const binding = await prepared;
      check();
      if (sent) throw new Error("本次粘贴已经提交，请核对接收结果");
      sent = true;
      try {
        return await api(typeof payload.text === "string" ? "/input/text" : "/input/image", {
          ...payload,
          ...destination,
          ...binding,
        });
      } finally {
        dispose();
      }
    },
    dispose,
  };
}

export const sendImage = (
  payload: ClipboardContentPayload,
  target: string,
  id: string,
  options: SendImageOptions = {},
): Promise<unknown> =>
  (options.prepared || prepareClipboardPaste(target, id, options)).send(payload);
