import { AlertCircle, FileText, LoaderCircle, Upload } from "lucide-react";
import { type DragEvent, useEffect, useId, useRef, useState } from "react";
import { TEXTAREA_BASE } from "./panel-helpers";

export interface ProxyYAMLInputProps {
  content: string;
  disabled?: boolean;
  onContentChange: (content: string) => void;
  onFileRead: (file: File, content: string) => void;
  onReadingChange: (reading: boolean) => void;
}

interface SelectedYAMLFile {
  name: string;
  size: number;
}

function hasFiles(event: { dataTransfer?: DataTransfer | null }): boolean {
  return Array.from(event.dataTransfer?.types || []).includes("Files");
}

function formatSelectedSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 ** 2).toFixed(1)} MB`;
}

/** Drag-and-drop, file-picker, and textarea input for local proxy YAML/JSON configs. */
export function ProxyYAMLInput({
  content,
  disabled = false,
  onContentChange,
  onFileRead,
  onReadingChange,
}: ProxyYAMLInputProps) {
  const input = useRef<HTMLInputElement | null>(null);
  const request = useRef(0);
  const dragDepth = useRef(0);
  const errorID = useId();
  const helpID = useId();
  const [dragging, setDragging] = useState(false);
  const [reading, setReading] = useState(false);
  const [selected, setSelected] = useState<SelectedYAMLFile | null>(null);
  const [edited, setEdited] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const preventFileNavigation = (event: globalThis.DragEvent) => {
      if (hasFiles(event)) event.preventDefault();
    };
    const resetDrag = (event: globalThis.DragEvent) => {
      preventFileNavigation(event);
      dragDepth.current = 0;
      setDragging(false);
    };
    window.addEventListener("dragover", preventFileNavigation);
    window.addEventListener("drop", resetDrag);
    window.addEventListener("dragend", resetDrag);
    return () => {
      request.current++;
      onReadingChange(false);
      window.removeEventListener("dragover", preventFileNavigation);
      window.removeEventListener("drop", resetDrag);
      window.removeEventListener("dragend", resetDrag);
    };
  }, [onReadingChange]);

  const readFiles = async (files: File[]) => {
    if (disabled || !files.length) return;
    const current = ++request.current;
    setReading(false);
    onReadingChange(false);
    setError("");
    if (files.length !== 1) {
      setError("一次只能导入一个配置文件，请逐个添加来源。");
      return;
    }
    const value = files[0];
    if (!value) return;
    if (!/\.(ya?ml|json)$/i.test(value.name)) {
      setError("请选择 .yaml、.yml 或 .json 配置文件。");
      return;
    }
    if (value.size > 8 * 1024 * 1024) {
      setError("文件超过 8 MB，请精简配置后重试。");
      return;
    }
    setReading(true);
    onReadingChange(true);
    try {
      const text = await value.text();
      if (current !== request.current) return;
      if (!text.trim()) {
        setError("文件内容为空，请选择含节点的配置文件。");
        return;
      }
      onFileRead(value, text);
      setSelected({ name: value.name, size: value.size });
      setEdited(false);
    } catch {
      if (current === request.current) {
        setError("文件读取失败，请重新选择或粘贴配置。");
      }
    } finally {
      if (current === request.current) {
        setReading(false);
        onReadingChange(false);
      }
    }
  };

  const fileSize = selected ? formatSelectedSize(selected.size) : "";

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Drag-and-drop dropzone wraps the native file-picker button and YAML textarea.
    <div
      className={`proxy-yaml-input mt-1${dragging ? " is-dragging" : ""}`}
      onDragEnter={(event: DragEvent<HTMLDivElement>) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth.current++;
        if (!disabled) setDragging(true);
      }}
      onDragOver={(event: DragEvent<HTMLDivElement>) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = disabled ? "none" : "copy";
        }
      }}
      onDragLeave={(event: DragEvent<HTMLDivElement>) => {
        if (!hasFiles(event)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setDragging(false);
      }}
      onDrop={(event: DragEvent<HTMLDivElement>) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.stopPropagation();
        dragDepth.current = 0;
        setDragging(false);
        void readFiles(Array.from(event.dataTransfer.files));
      }}
    >
      <input
        hidden
        type="file"
        ref={input}
        disabled={disabled}
        accept=".yaml,.yml,.json,text/yaml,application/yaml,application/json"
        onChange={(event) => {
          const files = Array.from(event.target.files || []);
          event.target.value = "";
          void readFiles(files);
        }}
      />
      <button
        type="button"
        data-dragging={dragging ? "true" : undefined}
        className={`proxy-yaml-dropzone tone-dropzone dh-dropzone flex items-center w-full gap-2.5 px-3.5 py-3 text-left whitespace-normal cursor-[var(--control-cursor,default)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus,var(--dh-shadow-focus))] ${
          dragging
            ? "border-solid"
            : "hover:enabled:border-[var(--tone-border-hover,var(--dh-border-hover))]"
        }`}
        disabled={disabled}
        aria-label={selected ? "重新选择 YAML 文件" : "选择 YAML 文件"}
        aria-describedby={`${helpID}${error ? ` ${errorID}` : ""}`}
        aria-busy={reading}
        onClick={() => input.current?.click()}
      >
        <span
          className="proxy-yaml-icon grid place-items-center flex-none w-7 h-7 text-[var(--tone-ink-muted,var(--dh-ink-muted))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] rounded-[var(--tone-radius-sm,6px)]"
          aria-hidden="true"
        >
          {reading ? (
            <LoaderCircle
              size={16}
              strokeWidth={1.5}
              className="animate-spin motion-reduce:animate-none"
            />
          ) : selected ? (
            <FileText size={16} strokeWidth={1.5} />
          ) : (
            <Upload size={16} strokeWidth={1.5} />
          )}
        </span>
        <span className="proxy-yaml-file flex-1 min-w-0 leading-[1.4]">
          <strong className="block text-sm font-medium text-[var(--tone-ink,var(--dh-ink))] break-words">
            {dragging
              ? "松开读取配置"
              : reading
                ? "正在读取…"
                : selected
                  ? selected.name
                  : "拖入或选择配置文件"}
          </strong>
        </span>
        <span
          className="proxy-yaml-choose flex-none px-2 py-[3px] border border-[var(--tone-border,var(--dh-border))] rounded-[var(--tone-radius-xs,4px)] bg-[var(--tone-bg-surface,var(--dh-bg-surface))] text-xs text-[var(--tone-ink,var(--dh-ink))]"
          aria-hidden="true"
        >
          {selected ? "更换文件" : "选择文件"}
        </span>
      </button>
      <p
        className="proxy-yaml-status my-1 mb-2 text-xs leading-[1.45] text-[var(--tone-ink-muted,var(--dh-ink-muted))] font-sans tone-tabular dh-tabular tabular-nums empty:hidden"
        role="status"
      >
        {reading ? "正在读取…" : selected ? `${fileSize} · ${edited ? "已编辑" : "已读取"}` : ""}
      </p>
      {error && (
        <p
          id={errorID}
          className="proxy-yaml-error my-1 mb-2 flex items-start gap-[5px] text-xs leading-[1.45] text-[var(--tone-danger-ink,var(--dh-danger-ink))]"
          role="alert"
        >
          <AlertCircle size={14} strokeWidth={1.5} className="shrink-0 mt-0.5" aria-hidden="true" />
          {error}
        </p>
      )}
      <label className="flex flex-col gap-[5px] text-xs font-medium text-[var(--tone-ink,var(--dh-ink))] mb-3">
        {selected ? "配置内容" : "或粘贴配置"}
        <textarea
          aria-label="节点 YAML"
          rows={5}
          className={`${TEXTAREA_BASE} font-mono text-xs p-2.5`}
          value={content}
          disabled={disabled || reading}
          onChange={(event) => {
            setError("");
            setEdited(true);
            onContentChange(event.target.value);
          }}
          spellCheck={false}
          placeholder="proxies: …"
        />
      </label>
    </div>
  );
}
