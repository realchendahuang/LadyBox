import { afterEach, describe, expect, it, vi } from "vitest";
import RFB from "../../../.generated/novnc/core/rfb.js";
import { normalizeRemoteApiPath, resolveRemoteCanvasBackground } from "./RemoteView";

describe("resolveRemoteCanvasBackground", () => {
  afterEach(() => {
    delete document.documentElement.dataset.theme;
    document.documentElement.style.removeProperty("--paper");
    vi.restoreAllMocks();
  });

  it("uses explicit non-transparent container background when set", () => {
    const container = document.createElement("div");
    container.style.backgroundColor = "rgb(18, 18, 17)";
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("rgb(18, 18, 17)");
    container.remove();
  });

  it("reads root --paper CSS token when container is transparent", () => {
    document.documentElement.style.setProperty("--paper", "#262624");
    const container = document.createElement("div");
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("#262624");
    container.remove();
  });

  it("falls back to dark canvas background based on data-theme='dark' without .dark class", () => {
    document.documentElement.dataset.theme = "dark";
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    const container = document.createElement("div");
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("#111110");
    container.remove();
  });

  it("falls back to light canvas background when data-theme='light'", () => {
    document.documentElement.dataset.theme = "light";
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn(() => ({ matches: true })),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("#f7f7f5");
    container.remove();
  });

  it("respects OS prefers-color-scheme: dark when data-theme is unset", () => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn((query: string) => ({ matches: query === "(prefers-color-scheme: dark)" })),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    expect(resolveRemoteCanvasBackground(container)).toBe("#111110");
    container.remove();
  });
});

describe("normalizeRemoteApiPath", () => {
  it("strips /api prefix and preserves relative API paths for resizeEndpoint", () => {
    expect(normalizeRemoteApiPath("/api/browser/secure-login/resize")).toBe(
      "/browser/secure-login/resize",
    );
    expect(normalizeRemoteApiPath("/browser/secure-login/resize")).toBe(
      "/browser/secure-login/resize",
    );
    expect(normalizeRemoteApiPath("browser/secure-login/resize")).toBe(
      "/browser/secure-login/resize",
    );
    expect(normalizeRemoteApiPath("   ", "/browser/resize")).toBe("/browser/resize");
  });
});

interface MockPacketSocket {
  sQpush8: (value: number) => void;
  sQpush16: (value: number) => void;
  sQpush32: (value: number) => void;
  flush: () => void;
  rQshift8: () => number;
}

function createPacketRecorder(inbound: number[] = []): {
  sock: MockPacketSocket;
  packets: Uint8Array[];
} {
  const packets: Uint8Array[] = [];
  let current: number[] = [];
  let readOffset = 0;
  return {
    packets,
    sock: {
      sQpush8(value: number) {
        current.push(value & 0xff);
      },
      sQpush16(value: number) {
        current.push((value >> 8) & 0xff, value & 0xff);
      },
      sQpush32(value: number) {
        current.push(
          (value >>> 24) & 0xff,
          (value >>> 16) & 0xff,
          (value >>> 8) & 0xff,
          value & 0xff,
        );
      },
      flush() {
        packets.push(Uint8Array.from(current));
        current = [];
      },
      rQshift8() {
        return inbound[readOffset++] ?? 0;
      },
    },
  };
}

const ENCODING_TIGHT = 7;
const ENCODING_JPEG = 21;
const PSEUDO_ENCODING_CONTINUOUS_UPDATES = -313;
const PSEUDO_ENCODING_WEBP = -1024;
const PSEUDO_ENCODING_QOI = -1886;

describe("RFB local vsock encodings and setContinuousUpdates", () => {
  it("omits slow CPU pseudoEncodingWEBP while advertising QOI, Tight, JPEG, and ContinuousUpdates", () => {
    const { sock, packets } = createPacketRecorder();
    const fakeRfb = {
      _fbDepth: 24,
      _qualityLevel: 8,
      _compressionLevel: 2,
      _cageBrowserDisplay: true,
      _sock: sock,
    };

    (RFB.prototype as unknown as { _sendEncodings: () => void })._sendEncodings.call(fakeRfb);

    expect(packets).toHaveLength(1);
    const pkt = packets[0];
    if (!pkt) throw new Error("expected SetEncodings packet");
    expect(pkt[0]).toBe(2); // SetEncodings message type
    const view = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    const count = view.getUint16(2, false);
    const advertised: number[] = [];
    for (let i = 0; i < count; i++) {
      advertised.push(view.getInt32(4 + i * 4, false));
    }

    expect(advertised).not.toContain(PSEUDO_ENCODING_WEBP);
    expect(advertised).toContain(PSEUDO_ENCODING_QOI);
    expect(advertised).toContain(ENCODING_TIGHT);
    expect(advertised).toContain(ENCODING_JPEG);
    expect(advertised).toContain(PSEUDO_ENCODING_CONTINUOUS_UPDATES);
  });

  it("pauses and resumes server frame push via EnableContinuousUpdates without background polling", () => {
    const { sock, packets } = createPacketRecorder([0, 150]);
    const fakeRfb = {
      _rfbConnectionState: "connected",
      _supportsContinuousUpdates: true,
      _enabledContinuousUpdates: true,
      _continuousUpdatesPaused: false,
      _fbWidth: 1920,
      _fbHeight: 1080,
      _FBU: { rects: 0 },
      _sock: sock,
      _framebufferUpdate: () => true,
      _updateContinuousUpdates: (
        RFB.prototype as unknown as { _updateContinuousUpdates: () => void }
      )._updateContinuousUpdates,
    };

    RFB.prototype.setContinuousUpdates.call(fakeRfb, false);
    expect(packets).toHaveLength(1);
    const pausePkt = packets[0];
    if (!pausePkt) throw new Error("expected pause EnableContinuousUpdates packet");
    // msg-type 150 (EnableContinuousUpdates), enable = 0, x=0, y=0, w=1920 (0x0780), h=1080 (0x0438)
    expect(Array.from(pausePkt)).toEqual([150, 0, 0, 0, 0, 0, 0x07, 0x80, 0x04, 0x38]);

    // In-flight FramebufferUpdate (msg 0) and EndOfContinuousUpdates (msg 150) while paused
    // must NOT trigger fallback FramebufferUpdateRequest polling.
    packets.length = 0;
    const normalMsg = (RFB.prototype as unknown as { _normalMsg: () => boolean })._normalMsg;
    expect(normalMsg.call(fakeRfb)).toBe(true);
    expect(normalMsg.call(fakeRfb)).toBe(true);
    expect(packets).toHaveLength(0);

    // Resuming immediately sends EnableContinuousUpdates(true) + incremental FramebufferUpdateRequest.
    RFB.prototype.setContinuousUpdates.call(fakeRfb, true);
    expect(packets).toHaveLength(2);
    const resumePkt = packets[0];
    const refreshPkt = packets[1];
    if (!resumePkt || !refreshPkt) throw new Error("expected resume packets");
    expect(Array.from(resumePkt)).toEqual([150, 1, 0, 0, 0, 0, 0x07, 0x80, 0x04, 0x38]);
    expect(Array.from(refreshPkt)).toEqual([3, 1, 0, 0, 0, 0, 0x07, 0x80, 0x04, 0x38]);
  });

  it("re-enables continuous updates if a late EndOfContinuousUpdates arrives after a rapid pause/resume toggle", () => {
    const { sock, packets } = createPacketRecorder([150]);
    const fakeRfb = {
      _rfbConnectionState: "connected",
      _supportsContinuousUpdates: true,
      _enabledContinuousUpdates: true,
      _continuousUpdatesPaused: false,
      _fbWidth: 1920,
      _fbHeight: 1080,
      _FBU: { rects: 0 },
      _sock: sock,
      _updateContinuousUpdates: (
        RFB.prototype as unknown as { _updateContinuousUpdates: () => void }
      )._updateContinuousUpdates,
    };

    // Rapid Cmd+Tab away and back before server's EndOfContinuousUpdates (msg 150) for `false` arrives.
    RFB.prototype.setContinuousUpdates.call(fakeRfb, false);
    RFB.prototype.setContinuousUpdates.call(fakeRfb, true);
    packets.length = 0;

    const normalMsg = (RFB.prototype as unknown as { _normalMsg: () => boolean })._normalMsg;
    expect(normalMsg.call(fakeRfb)).toBe(true);
    expect(fakeRfb._enabledContinuousUpdates).toBe(true);
    expect(packets).toHaveLength(1);
    const reenablePkt = packets[0];
    if (!reenablePkt) throw new Error("expected EnableContinuousUpdates packet");
    expect(Array.from(reenablePkt)).toEqual([150, 1, 0, 0, 0, 0, 0x07, 0x80, 0x04, 0x38]);
  });
});
