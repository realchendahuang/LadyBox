import { runtimeSocketURL } from "./client-context";

export interface MacFrameViewport {
  width: number;
  height: number;
}

export interface MacFrameHeader {
  revision?: number;
  error?: string;
  mime?: string;
  imageLength?: number;
  sequence?: string;
  window?: number;
  pid?: number;
  geometry?: string;
  contentWidth?: number;
  contentHeight?: number;
  [key: string]: unknown;
}

export interface MacFramePayload extends MacFrameHeader {
  src: string;
  acknowledge: () => void;
}

export interface MacFrameConnection {
  resize: (viewport: MacFrameViewport | null | undefined) => void;
  close: () => void;
}

interface MacFrameConfiguration extends MacFrameViewport {
  scale: number;
  revision: number;
}

export function createMacFrameConnection(
  onFrame: (frame: MacFramePayload) => void,
  onError: (reason: string) => void,
  base = "/macos/claude",
): MacFrameConnection {
  const socket = new WebSocket(runtimeSocketURL(`${base}/frames`));
  socket.binaryType = "arraybuffer";
  const urls = new Set<string>();
  let configuration: MacFrameConfiguration | undefined;
  let size = "";
  let revision = 0;
  let latestURL = "";
  let closed = false;

  const close = () => {
    closed = true;
    socket.close();
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
  };

  const fail = (reason = "window_unavailable") => {
    if (closed) return;
    close();
    onError(reason);
  };

  socket.addEventListener("open", () => {
    if (configuration) socket.send(JSON.stringify(configuration));
  });
  socket.addEventListener("error", () => fail());
  socket.addEventListener("close", () => fail());
  socket.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (closed) return;
    try {
      const data = event.data;
      if (!(data instanceof ArrayBuffer) || data.byteLength < 4) throw new Error();
      const length = new DataView(data).getUint32(0);
      if (!length || length > 16384 || 4 + length > data.byteLength) throw new Error();
      const header = JSON.parse(
        new TextDecoder().decode(new Uint8Array(data, 4, length)),
      ) as MacFrameHeader;
      if (header.imageLength !== data.byteLength - 4 - length) throw new Error();
      if (header.revision !== revision) return;
      if (header.error) {
        fail(header.error);
        return;
      }
      if (
        (header.mime !== "image/png" && header.mime !== "image/jpeg") ||
        !header.imageLength ||
        !header.sequence
      ) {
        throw new Error();
      }
      const src = URL.createObjectURL(
        new Blob([new Uint8Array(data, 4 + length)], { type: header.mime }),
      );
      urls.add(src);
      latestURL = src;
      let acknowledged = false;
      onFrame({
        ...header,
        src,
        acknowledge() {
          if (closed || acknowledged || latestURL !== src) return;
          acknowledged = true;
          for (const previous of urls) {
            if (previous !== src) {
              URL.revokeObjectURL(previous);
              urls.delete(previous);
            }
          }
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ ack: header.sequence }));
          }
        },
      });
    } catch {
      fail();
    }
  });

  return {
    resize(viewport) {
      if (closed || !viewport) return;
      const next = { ...viewport, scale: Math.max(1, Math.min(2, window.devicePixelRatio || 1)) };
      const key = JSON.stringify(next);
      if (key === size) return;
      size = key;
      configuration = { ...next, revision: ++revision };
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(configuration));
    },
    close,
  };
}
