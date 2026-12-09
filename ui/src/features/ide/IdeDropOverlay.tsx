import { ImagePlus, LoaderCircle } from "lucide-react";
import type { DragEvent } from "react";
import { ToneGlassSurface } from "../../components/tone";

export interface IdeDropOverlayProps {
  visible: boolean;
  uploading?: boolean;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDragLeave: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
}

export function IdeDropOverlay({
  visible,
  uploading = false,
  onDragOver,
  onDragLeave,
  onDrop,
}: IdeDropOverlayProps) {
  if (!visible && !uploading) return null;

  return (
    <section
      aria-label="拖放附件区域"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className="ide-drop-overlay absolute inset-0 z-40 flex items-center justify-center bg-[color-mix(in_srgb,var(--tone-canvas-base)_52%,transparent)] backdrop-blur-sm select-none"
    >
      <ToneGlassSurface
        variant="elevated"
        rounded="xl"
        className="pointer-events-none flex items-center gap-2.5 !border-dashed !border-[var(--tone-accent)] px-5 py-3.5"
      >
        {uploading ? (
          <LoaderCircle
            size={18}
            strokeWidth={1.5}
            absoluteStrokeWidth
            className="spin shrink-0 text-[var(--tone-accent)]"
            aria-hidden="true"
          />
        ) : (
          <ImagePlus
            size={18}
            strokeWidth={1.5}
            absoluteStrokeWidth
            className="shrink-0 text-[var(--tone-accent)]"
            aria-hidden="true"
          />
        )}
        <span className="text-sm font-medium text-strong">
          {uploading ? "正在附加文件…" : "松开以附加到当前项目"}
        </span>
      </ToneGlassSurface>
    </section>
  );
}
