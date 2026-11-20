import { Film, Image as Picture } from "lucide-react";
import { useEffect, useState } from "react";
import { type MobileRequestError, request, sessionPath } from "./transport";

export type ProjectMediaKind = "image" | "video" | null;

interface MediaPartResponse {
  size: number;
  version: string;
  mime: string;
  data: string;
}

export interface ProjectMediaProps {
  reference: string;
  label?: string;
  sessionID: string;
}

export function projectMediaKind(reference: string): ProjectMediaKind {
  if (!reference || /^(?:[a-z][\w+.-]*:(?![\\/])|[a-z][\w+.-]+:|[\\/]{2})/i.test(reference)) {
    return null;
  }
  if (/\.(?:png|jpe?g|gif|webp)$/i.test(reference)) return "image";
  return /\.(?:mp4|m4v|webm|mov)$/i.test(reference) ? "video" : null;
}

export function webURL(reference: string): string | null {
  if (!/^https?:\/\//i.test(reference)) return null;
  try {
    const url = new URL(reference);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}

export function ProjectMedia({ reference, label, sessionID }: ProjectMediaProps) {
  const kind = projectMediaKind(reference);
  const [attempt, setAttempt] = useState(0);
  const [media, setMedia] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState(0);
  const Icon = kind === "video" ? Film : Picture;
  const title = label || reference.split(/[\\/]/).pop() || reference;

  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    let objectURL: string | undefined;

    async function load() {
      try {
        let offset = 0;
        let version = "";
        let size = 0;
        let mime = "";
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        do {
          const part = await request<MediaPartResponse>(`${sessionPath(sessionID)}/media`, {
            body: { reference, offset, version },
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (
            !Number.isSafeInteger(part.size) ||
            part.size <= 0 ||
            part.size > 48 * 1024 * 1024 ||
            !part.version ||
            (offset && (part.version !== version || part.mime !== mime || part.size !== size)) ||
            !/^(?:image\/(?:png|jpeg|webp|gif)|video\/(?:mp4|webm|quicktime))$/.test(part.mime)
          ) {
            throw new Error("文件预览数据无效。");
          }
          version = part.version;
          size = part.size;
          mime = part.mime;
          const binary = atob(part.data);
          const bytes = new Uint8Array(new ArrayBuffer(binary.length));
          for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
          if (!bytes.length || offset + bytes.length > size) {
            throw new Error("文件传输不完整。");
          }
          chunks.push(bytes);
          offset += bytes.length;
          setProgress(Math.round((offset * 100) / size));
        } while (offset < size);
        objectURL = URL.createObjectURL(new Blob(chunks, { type: mime }));
        setMedia(objectURL);
      } catch (err) {
        if (!controller.signal.aborted) {
          const status = (err as MobileRequestError)?.status;
          const message = err instanceof Error ? err.message : String(err);
          setError(status === 404 ? "未找到媒体文件，或电脑端 Lady Box 需要更新。" : message);
        }
      }
    }

    void load();
    return () => {
      controller.abort();
      if (objectURL) URL.revokeObjectURL(objectURL);
    };
  }, [attempt, reference, sessionID]);

  function reset() {
    setAttempt(0);
    setMedia(null);
    setError("");
    setProgress(0);
  }

  const loading = attempt > 0 && !media && !error;

  return (
    <span className="my-1.5 block max-w-full overflow-hidden rounded-sm border border-ds-card-border">
      <button
        className="flex min-h-[44px] w-full cursor-pointer items-center gap-2 border-0 bg-chrome px-[10px] py-[7px] text-start"
        type="button"
        aria-expanded={Boolean(attempt)}
        title={reference}
        onClick={() => {
          if (attempt && !error) reset();
          else {
            setMedia(null);
            setError("");
            setProgress(0);
            setAttempt((n) => n + 1);
          }
        }}
      >
        <Icon size={18} className="flex-none text-muted" />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{title}</span>
        <small className="flex-none text-muted">
          {error
            ? "重试"
            : loading
              ? `${progress}% · 取消`
              : media
                ? "收起"
                : kind === "video"
                  ? "加载视频"
                  : "查看图片"}
        </small>
      </button>
      {error && (
        <span className="block px-[10px] py-2 text-[13px] text-danger" role="status">
          {error}
        </span>
      )}
      {media &&
        !error &&
        (kind === "video" ? (
          <video
            className="mx-auto block max-h-[55vh] max-w-full"
            src={media}
            controls
            playsInline
            preload="metadata"
            aria-label={title}
            onError={() => setError("此设备无法播放该视频编码。")}
          >
            <track kind="captions" />
          </video>
        ) : (
          <img
            className="mx-auto block max-h-[55vh] max-w-full"
            src={media}
            alt={title}
            onError={() => setError("此设备无法解码该图片。")}
          />
        ))}
    </span>
  );
}
