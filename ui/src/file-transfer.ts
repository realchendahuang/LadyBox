import { api, native, uploadFile } from "./api";

export interface FileTransferWindowTarget {
  pid?: number;
  window?: number;
  surface?: unknown;
}

export interface FileTransferContent {
  files?: readonly File[];
  fileSelection?: string;
  kind?: string;
  x?: number;
  y?: number;
}

export interface SendFilesOptions {
  valid?: () => boolean;
  onProgress?: (loaded: number, total: number) => void;
  windowTarget?: FileTransferWindowTarget | null;
}

export interface SendFilesResult {
  paths: string[];
}

export const shellFilePaths = (paths: readonly string[]): string =>
  `${paths
    .map((path) => `'${path.replaceAll("'", /^[A-Za-z]:\\/.test(path) ? "''" : "'\\''")}'`)
    .join(" ")} `;

// Both native selection handles and browser File objects use the same guest
// upload window. A failed batch is canceled before it can be delivered.
export async function sendFiles(
  content: FileTransferContent,
  target: string,
  id: string,
  { valid = () => true, onProgress, windowTarget }: SendFilesOptions = {},
): Promise<SendFilesResult> {
  const check = () => {
    if (!valid()) throw new Error("文件接收目标已切换，请返回原位置重试");
  };
  check();
  const files = content.files || [];
  if (
    !content.fileSelection &&
    (!files.length || files.length > 100 || files.some((file) => file.size > 2 * 1024 ** 3))
  ) {
    throw new Error("每个文件不能超过 2 GB；一次最多 100 个文件。");
  }
  const request = await api<{ id: string }>("/input/files/start", {
    target,
    id,
    kind: content.kind || "paste",
    x: content.x,
    y: content.y,
    pid: windowTarget?.pid,
    window: windowTarget?.window,
    surface: windowTarget?.surface,
  });
  const paths: string[] = [];
  try {
    check();
    if (content.fileSelection) {
      const result = await native<{ paths?: string[] }>("uploadHostFiles", {
        target,
        id: request.id,
        selection: content.fileSelection,
      });
      paths.push(...(result.paths || []));
    } else {
      for (const file of files) {
        check();
        const result = await uploadFile<{ path?: string }>(
          `/input/files/${target}/${request.id}?${new URLSearchParams({ name: file.name })}`,
          file,
          { onProgress },
        );
        if (result.path) paths.push(result.path);
      }
    }
    check();
    await api("/input/files/finish", { target, id: request.id });
    return { paths };
  } catch (error) {
    await api("/input/files/cancel", { target, id: request.id }).catch(() => {});
    throw error;
  }
}
