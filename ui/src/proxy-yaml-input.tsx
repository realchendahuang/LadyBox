import { useEffect, useId, useRef, useState } from "react";
import { ToneFileDropzone, ToneTextarea, type ToneUploadFile } from "./components/tone";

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
  const request = useRef(0);
  const dropzoneID = useId();
  const yamlID = useId();
  const [reading, setReading] = useState(false);
  const [selected, setSelected] = useState<SelectedYAMLFile | null>(null);
  const [edited, setEdited] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const preventFileNavigation = (event: globalThis.DragEvent) => {
      if (hasFiles(event)) event.preventDefault();
    };
    window.addEventListener("dragover", preventFileNavigation);
    window.addEventListener("drop", preventFileNavigation);
    return () => {
      request.current++;
      onReadingChange(false);
      window.removeEventListener("dragover", preventFileNavigation);
      window.removeEventListener("drop", preventFileNavigation);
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

  const dropzoneFiles: ToneUploadFile[] = selected
    ? [
        {
          id: selected.name,
          name: selected.name,
          size: `${formatSelectedSize(selected.size)} · ${edited ? "已编辑" : "已读取"}`,
          progress: reading ? 50 : 100,
          status: reading ? "uploading" : "done",
        },
      ]
    : [];

  return (
    <div className="proxy-yaml-input mt-1 space-y-2.5">
      <ToneFileDropzone
        id={dropzoneID}
        className="proxy-yaml-dropzone"
        files={dropzoneFiles}
        accept=".yaml,.yml,.json,text/yaml,application/yaml,application/json"
        maxSizeBytes={8 * 1024 * 1024}
        multiple={false}
        disabled={disabled || reading}
        error={error || undefined}
        locale="zh"
        hint="支持 .yaml、.yml、.json（最大 8 MB）"
        onFilesSelected={(files) => {
          void readFiles(files);
        }}
        onReject={(rejected) => {
          const first = rejected[0];
          if (!first) return;
          if (first.reason === "accept") {
            setError("请选择 .yaml、.yml 或 .json 配置文件。");
          } else if (first.reason === "maxSize") {
            setError("文件超过 8 MB，请精简配置后重试。");
          } else {
            setError("一次只能导入一个配置文件，请逐个添加来源。");
          }
        }}
        onRemoveFile={() => {
          request.current++;
          setReading(false);
          onReadingChange(false);
          setSelected(null);
          setEdited(false);
          setError("");
          onContentChange("");
        }}
      />
      <label
        htmlFor={yamlID}
        className="mb-3 flex flex-col gap-[5px] text-xs font-medium text-[var(--tone-ink)]"
      >
        {selected ? "配置内容" : "或粘贴配置"}
        <ToneTextarea
          id={yamlID}
          size="sm"
          aria-label="节点 YAML"
          rows={5}
          className="font-mono text-xs"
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
