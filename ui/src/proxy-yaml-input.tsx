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
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 ** 2).toFixed(1)} MiB`;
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
      setError("文件超过 8 MiB，请精简配置后重试。");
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
        className={`proxy-yaml-dropzone flex items-center w-full gap-2.5 px-3.5 py-3 border rounded-md text-left whitespace-normal cursor-[var(--control-cursor,default)] transition-colors disabled:opacity-45 disabled:cursor-default ${
          dragging
            ? "border-solid border-accent bg-selected"
            : "border-dashed border-ds-card-border bg-paper hover:enabled:border-strong"
        }`}
        disabled={disabled}
        aria-label={selected ? "重新选择 YAML 文件" : "选择 YAML 文件"}
        aria-describedby={`${helpID}${error ? ` ${errorID}` : ""}`}
        aria-busy={reading}
        onClick={() => input.current?.click()}
      >
        <span
          className="proxy-yaml-icon grid place-items-center flex-none w-7 h-7 text-muted bg-paper rounded-sm"
          aria-hidden="true"
        >
          {reading ? (
            <LoaderCircle size={16} className="animate-spin motion-reduce:animate-none" />
          ) : selected ? (
            <FileText size={16} />
          ) : (
            <Upload size={16} />
          )}
        </span>
        <span className="proxy-yaml-file flex-1 min-w-0 leading-[1.4]">
          <strong className="block text-sm font-semibold text-strong break-words">
            {dragging
              ? "松开以读取配置文件"
              : reading
                ? "正在读取配置…"
                : selected
                  ? selected.name
                  : "拖入配置文件或点击选择"}
          </strong>
          <span id={helpID} className="block text-xs text-muted">
            YAML / YML / JSON（≤ 8 MiB）
          </span>
        </span>
        <span
          className="proxy-yaml-choose flex-none px-2 py-[3px] border border-line rounded-xs bg-paper text-xs text-ink"
          aria-hidden="true"
        >
          {selected ? "更换文件" : "选择文件"}
        </span>
      </button>
      <p
        className="proxy-yaml-status my-1 mb-2 text-xs leading-[1.45] text-ink empty:hidden"
        role="status"
      >
        {reading ? "正在读取…" : selected ? `${fileSize} · ${edited ? "已编辑" : "已读取"}` : ""}
      </p>
      {error && (
        <p
          id={errorID}
          className="proxy-yaml-error my-1 mb-2 flex items-start gap-[5px] text-xs leading-[1.45] text-danger"
          role="alert"
        >
          <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
          {error}
        </p>
      )}
      <label className="flex flex-col gap-[5px] text-sm font-medium text-ink mb-3">
        {selected ? "配置内容" : "或直接粘贴配置"}
        <textarea
          aria-label="节点 YAML"
          rows={5}
          className={TEXTAREA_BASE}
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
