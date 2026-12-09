import assert from "node:assert/strict";
import test from "node:test";

globalThis.window ??= { console };

const { encodings } = await import("../vendor/novnc/core/encodings.js");
const { default: TightDecoder, decodeQOI } = await import("../vendor/novnc/core/decoders/tight.js");

function makeSocket(bytes) {
  let offset = 0;
  return {
    rQwait(_name, len) {
      return offset + len > bytes.length;
    },
    rQshift8() {
      return bytes[offset++];
    },
    rQshiftBytes(len, copy = true) {
      const slice = bytes.subarray(offset, offset + len);
      offset += len;
      return copy ? new Uint8Array(slice) : slice;
    },
    get remaining() {
      return bytes.length - offset;
    },
  };
}

function encodeCompactLen(len) {
  if (len <= 0x7f) return [len];
  if (len <= 0x3fff) return [(len & 0x7f) | 0x80, (len >> 7) & 0x7f];
  return [(len & 0x7f) | 0x80, ((len >> 7) & 0x7f) | 0x80, (len >> 14) & 0xff];
}

function qoiHeader(width, height, channels = 3, colorspace = 1) {
  return [
    0x71,
    0x6f,
    0x69,
    0x66,
    (width >>> 24) & 0xff,
    (width >>> 16) & 0xff,
    (width >>> 8) & 0xff,
    width & 0xff,
    (height >>> 24) & 0xff,
    (height >>> 16) & 0xff,
    (height >>> 8) & 0xff,
    height & 0xff,
    channels,
    colorspace,
  ];
}

test("encodings expose KasmVNC WebP, QOI, and adaptive quality constants", () => {
  assert.equal(encodings.pseudoEncodingWEBP, -1024);
  assert.equal(encodings.pseudoEncodingTreatLosslessLevel9, -994);
  assert.equal(encodings.pseudoEncodingDynamicQualityMinLevel5, -986);
  assert.equal(encodings.pseudoEncodingDynamicQualityMaxLevel9, -972);
  assert.equal(encodings.pseudoEncodingQOI, -1886);
});

test("decodeQOI handles RGB, RGBA, RUN, DIFF, LUMA, and INDEX opcodes", () => {
  // Pixels (4x2 = 8 pixels):
  // 0: (0,0,0,255) -> RUN=1 (0xC0)
  // 1: (255,2,254,255) -> DIFF (-1, +2 -> wait max diff is +1! So use (254, 1, 255, 255) via DIFF: dr=-2 (0), dg=+1 (3), db=-1 (1) => 0x40 | (0<<4) | (3<<2) | 1 = 0x4D)
  // 2: (10,20,30,255) -> RGB (0xFE, 10, 20, 30)
  // 3: (10,20,30,255), 4: (10,20,30,255) -> RUN=2 (0xC1)
  // 5: (20,25,35,255) -> LUMA dg=+5 (37 => 0x80|37 = 0xA5), dr_dg=+5 (13), db_dg=0 (8) => b2=(13<<4)|8 = 0xD8
  // 6: (254,1,255,255) -> INDEX hash((254*3 + 1*5 + 255*7 + 255*11) & 63) = ((762+5+1785+2805) & 63) = (5357 & 63) = 45
  // 7: (1,2,3,128) -> RGBA (0xFF, 1, 2, 3, 128)
  const qoi = Uint8Array.from([
    ...qoiHeader(4, 2, 3, 1),
    0xc0, // px 0: (0,0,0,255)
    0x4d, // px 1: DIFF (-2,+1,-1) => (254, 1, 255, 255)
    0xfe,
    10,
    20,
    30, // px 2: RGB (10, 20, 30, 255)
    0xc1, // px 3,4: RUN 2 => (10, 20, 30, 255) x2
    0xa5,
    0xd8, // px 5: LUMA => (20, 25, 35, 255)
    45, // px 6: INDEX[45] => (254, 1, 255, 255)
    0xff,
    1,
    2,
    3,
    128, // px 7: RGBA => (1, 2, 3, 128)
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    1, // end padding
  ]);

  const expected = Uint8Array.from([
    0, 0, 0, 255, 254, 1, 255, 255, 10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255, 20, 25, 35,
    255, 254, 1, 255, 255, 1, 2, 3, 128,
  ]);

  const rgba = decodeQOI(qoi);
  assert.deepEqual(rgba, expected);

  // Reusing a larger scratch buffer returns an exact-length view backed at offset 0.
  const scratch = new Uint8Array(128);
  const sliced = decodeQOI(qoi, scratch, 4, 2);
  assert.equal(sliced.byteOffset, 0);
  assert.equal(sliced.length, expected.length);
  assert.deepEqual(sliced, expected);
});

test("TightDecoder decodes WebP (0x0B) and QOI (0x0C) subencodings including fragmented reads", () => {
  const decoder = new TightDecoder();
  const webpBytes = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00]);
  const packet = Uint8Array.from([0x0b << 4, ...encodeCompactLen(webpBytes.length), ...webpBytes]);

  let delivered = null;
  const display = {
    imageRect(x, y, width, height, mime, data) {
      delivered = { x, y, width, height, mime, data: Uint8Array.from(data) };
    },
    blitImage() {
      throw new Error("unexpected blitImage");
    },
  };

  // Truncated packet suspends cleanly and resumes when full data is available.
  const partialSock = makeSocket(packet.subarray(0, 4));
  assert.equal(decoder.decodeRect(10, 20, 2, 2, partialSock, display, 24), false);

  const restSock = makeSocket(packet.subarray(2));
  assert.equal(decoder.decodeRect(10, 20, 2, 2, restSock, display, 24), true);
  assert.equal(restSock.remaining, 0);
  assert.deepEqual(delivered, {
    x: 10,
    y: 20,
    width: 2,
    height: 2,
    mime: "image/webp",
    data: webpBytes,
  });

  // QOI subencoding (0x0C)
  const qoi = Uint8Array.from([
    ...qoiHeader(2, 1),
    0xfe,
    11,
    22,
    33,
    0xfe,
    44,
    55,
    66,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    1,
  ]);
  const qoiPacket = Uint8Array.from([0x0c << 4, ...encodeCompactLen(qoi.length), ...qoi]);
  let blitted = null;
  const qoiDisplay = {
    imageRect() {
      throw new Error("unexpected imageRect");
    },
    blitImage(x, y, width, height, rgba, offset, fromQueue) {
      blitted = {
        x,
        y,
        width,
        height,
        offset,
        fromQueue,
        rgba: Uint8Array.from(rgba.subarray(0, width * height * 4)),
      };
    },
  };

  const qoiSock = makeSocket(qoiPacket);
  assert.equal(decoder.decodeRect(5, 6, 2, 1, qoiSock, qoiDisplay, 24), true);
  assert.equal(qoiSock.remaining, 0);
  assert.deepEqual(blitted, {
    x: 5,
    y: 6,
    width: 2,
    height: 1,
    offset: 0,
    fromQueue: false,
    rgba: Uint8Array.from([11, 22, 33, 255, 44, 55, 66, 255]),
  });
});

test("decodeQOI rejects invalid magic or dimension mismatch", () => {
  assert.throws(() => decodeQOI(Uint8Array.from([1, 2, 3])), /header/i);
  assert.throws(() => decodeQOI(Uint8Array.from(new Array(14).fill(0))), /magic/i);
  const qoi = Uint8Array.from([...qoiHeader(2, 2), 0xc0]);
  assert.throws(() => decodeQOI(qoi, undefined, 3, 2), /width mismatch/i);
  assert.throws(() => decodeQOI(qoi, undefined, 2, 3), /height mismatch/i);
});

test("RFB.messages.pointerEvent emits 11-byte KasmVNC 1.5.2 PointerEvent packets", async () => {
  globalThis.MutationObserver ??= class {
    observe() {}
    disconnect() {}
  };
  globalThis.document ??= {
    documentElement: {},
    body: {
      appendChild() {},
      removeChild() {},
    },
    createElement() {
      return { style: {}, appendChild() {}, parentNode: { removeChild() {} }, offsetWidth: 0 };
    },
  };
  globalThis.navigator ??= { maxTouchPoints: 0 };
  globalThis.window.addEventListener ??= () => {};
  globalThis.window.removeEventListener ??= () => {};
  const { default: RFB } = await import("../vendor/novnc/core/rfb.js");

  const written = [];
  let flushed = 0;
  const sock = {
    sQpush8(v) {
      written.push(v & 0xff);
    },
    sQpush16(v) {
      written.push((v >> 8) & 0xff, v & 0xff);
    },
    flush() {
      flushed++;
    },
  };

  // Standard left click at (320, 95) — previously caused `unknown message type 95` with 6-byte RFB packets.
  RFB.messages.pointerEvent(sock, 320, 95, 1);
  assert.equal(flushed, 1);
  assert.deepEqual(written, [5, 0x00, 0x01, 0x01, 0x40, 0x00, 0x5f, 0x00, 0x00, 0x00, 0x00]);

  // Extended button mask (Back=0x80 | Forward=0x100) + negative coordinate clamping + signed scroll delta.
  written.length = 0;
  RFB.messages.pointerEvent(sock, -12, 700, 0x0180, -3, 12);
  assert.deepEqual(written, [5, 0x01, 0x80, 0x00, 0x00, 0x02, 0xbc, 0xff, 0xfd, 0x00, 0x0c]);

  // extendedPointerEvent delegates to the same 11-byte KasmVNC format.
  written.length = 0;
  RFB.messages.extendedPointerEvent(sock, 10, 20, 0x0100);
  assert.deepEqual(written, [5, 0x01, 0x00, 0x00, 0x0a, 0x00, 0x14, 0x00, 0x00, 0x00, 0x00]);
});

test("RFB._normalMsg cleanly consumes KasmVNC 1.5.2 server notifications", async () => {
  const { default: RFB } = await import("../vendor/novnc/core/rfb.js");

  const makeReadSock = (bytes) => {
    let offset = 0;
    return {
      rQwait(_name, len, backtrack = 0) {
        if (offset + len > bytes.length) {
          offset -= backtrack;
          return true;
        }
        return false;
      },
      rQshift8() {
        return bytes[offset++];
      },
      rQshift32() {
        const v =
          ((bytes[offset] << 24) >>> 0) |
          (bytes[offset + 1] << 16) |
          (bytes[offset + 2] << 8) |
          bytes[offset + 3];
        offset += 4;
        return v;
      },
      rQshiftStr(len) {
        let s = "";
        for (let i = 0; i < len; i++) {
          s += String.fromCharCode(bytes[offset++]);
        }
        return s;
      },
      rQshiftBytes(len, copy = true) {
        const slice = bytes.subarray(offset, offset + len);
        offset += len;
        return copy ? new Uint8Array(slice) : slice;
      },
      rQskipBytes(len) {
        offset += len;
      },
      rQpeekBytes() {
        return bytes.subarray(offset);
      },
      get offset() {
        return offset;
      },
      get remaining() {
        return bytes.length - offset;
      },
    };
  };

  const u32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

  const makeBinaryClipboardFrame = (items) => {
    const out = [180, items.length];
    for (const item of items) {
      const mimeBytes = Array.from(Buffer.from(item.mime, "utf8"));
      const dataBytes = Array.from(item.data);
      out.push(
        ...u32(item.id),
        mimeBytes.length,
        ...mimeBytes,
        ...u32(dataBytes.length),
        ...dataBytes,
      );
    }
    return Uint8Array.from(out);
  };

  const makeFakeRfb = (sock, extra = {}) => {
    const events = [];
    let failed = null;
    const fake = {
      _FBU: { rects: 0 },
      _sock: sock,
      _viewOnly: false,
      _rfbCleanDisconnect: false,
      dispatchEvent(ev) {
        events.push(ev);
      },
      _fail(msg) {
        failed = msg;
        return false;
      },
      _handleServerCutText: RFB.prototype._handleServerCutText,
      _handleKasmStatsMsg: RFB.prototype._handleKasmStatsMsg,
      _handleKasmBinaryClipboard: RFB.prototype._handleKasmBinaryClipboard,
      _handleKasmVideoEncodersMsg: RFB.prototype._handleKasmVideoEncodersMsg,
      _handleKasmDisconnectNotify: RFB.prototype._handleKasmDisconnectNotify,
      _handleKasmUserSessionMsg: RFB.prototype._handleKasmUserSessionMsg,
      ...extra,
    };
    return { fake, events, getFailed: () => failed };
  };

  // 178 (Stats), 179 (RequestFrameStats), 180 (BinaryClipboard multi-item + UTF-8),
  // 184 (VideoEncoders), 185 (KeepAlive), 187 (ForceGameMode),
  // 253 (UserAdded), 254 (UserLeft), 186 (DisconnectNotify graceful=1)
  const user = Array.from(Buffer.from("127_0_0_1"));
  const reason = Array.from(Buffer.from("bye"));
  const statsPayload = Array.from(Buffer.from('{"fps":60}'));
  const binaryClip = makeBinaryClipboardFrame([
    { id: 1, mime: "image/png", data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]) },
    { id: 2, mime: "text/plain", data: Buffer.from("Host剪贴板_Hello世界\r\n第二行\0", "utf8") },
  ]);
  const videoEncoders = Uint8Array.from([
    184,
    2,
    ...u32(1),
    ...u32(10),
    ...u32(50),
    2,
    ...u32(0),
    ...u32(1),
    ...u32(2),
    ...u32(1),
    ...u32(9),
    0,
  ]);
  const stream = Uint8Array.from([
    178,
    0,
    0,
    0,
    ...u32(statsPayload.length),
    ...statsPayload,
    179,
    ...binaryClip,
    ...videoEncoders,
    185,
    187,
    253,
    ...u32(user.length),
    ...user,
    254,
    ...u32(user.length),
    ...user,
    186,
    1,
    0,
    0,
    0,
    ...u32(reason.length),
    ...reason,
  ]);
  const sock = makeReadSock(stream);
  const { fake: fakeRfb, events, getFailed } = makeFakeRfb(sock);
  let count = 0;
  while (sock.remaining > 0) {
    assert.equal(RFB.prototype._normalMsg.call(fakeRfb), true);
    count++;
  }
  assert.equal(getFailed(), null);
  assert.equal(count, 9);
  assert.equal(fakeRfb._rfbCleanDisconnect, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "clipboard");
  assert.equal(events[0].detail.text, "Host剪贴板_Hello世界\n第二行");

  // Fragmented msgType 180 backtracks cleanly to offset 0 at EVERY cut point without dispatching early.
  for (let cut = 1; cut < binaryClip.length; cut++) {
    const partialSock = makeReadSock(binaryClip.subarray(0, cut));
    const { fake, events: partialEvents, getFailed: getPartialFailed } = makeFakeRfb(partialSock);
    assert.equal(RFB.prototype._normalMsg.call(fake), false, `cut=${cut} should wait`);
    assert.equal(partialSock.offset, 0, `cut=${cut} must backtrack to msgType start`);
    assert.equal(getPartialFailed(), null, `cut=${cut} must not fail`);
    assert.equal(partialEvents.length, 0, `cut=${cut} must not dispatch clipboard prematurely`);
  }

  // Empty msgType 180 (count = 0) and viewOnly mode consume cleanly without dispatching.
  {
    const emptySock = makeReadSock(Uint8Array.from([180, 0, 185]));
    const { fake, events: emptyEvents, getFailed: getEmptyFailed } = makeFakeRfb(emptySock);
    assert.equal(RFB.prototype._normalMsg.call(fake), true);
    assert.equal(RFB.prototype._normalMsg.call(fake), true);
    assert.equal(emptySock.remaining, 0);
    assert.equal(getEmptyFailed(), null);
    assert.equal(emptyEvents.length, 0);

    const viewOnlySock = makeReadSock(Uint8Array.from([...binaryClip, 179]));
    const { fake: voFake, events: voEvents } = makeFakeRfb(viewOnlySock, { _viewOnly: true });
    assert.equal(RFB.prototype._normalMsg.call(voFake), true);
    assert.equal(RFB.prototype._normalMsg.call(voFake), true);
    assert.equal(viewOnlySock.remaining, 0);
    assert.equal(voEvents.length, 0);
  }

  // Fragmented 178 (Stats), 184 (VideoEncoders), and 253 (UserAdded) all backtrack to offset 0.
  for (const frame of [
    Uint8Array.from([178, 0, 0, 0, ...u32(statsPayload.length), ...statsPayload]),
    videoEncoders,
    Uint8Array.from([253, ...u32(4), 65, 66, 67, 68]),
  ]) {
    for (let cut = 1; cut < frame.length; cut++) {
      const fSock = makeReadSock(frame.subarray(0, cut));
      const { fake, getFailed: getFFailed } = makeFakeRfb(fSock);
      assert.equal(RFB.prototype._normalMsg.call(fake), false, `type=${frame[0]} cut=${cut}`);
      assert.equal(fSock.offset, 0, `type=${frame[0]} cut=${cut} must backtrack to 0`);
      assert.equal(getFFailed(), null);
    }
  }

  // Extended clipboard Provide early-returns (viewOnly or non-text format) must skip length-4 bytes
  // so subsequent messages on the stream stay aligned.
  {
    const dummyZlib = [0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01];
    const extLen = -(4 + dummyZlib.length); // negative length indicates extended clipboard
    const extProvideNonText = Uint8Array.from([
      3,
      0,
      0,
      0,
      ...u32(extLen >>> 0),
      0x10,
      0x00,
      0x00,
      0x04, // action=Provide (1<<28), format=HTML (1<<2, no Text bit)
      ...dummyZlib,
      179, // trailing message must remain aligned
    ]);
    const nonTextSock = makeReadSock(extProvideNonText);
    const { fake: nonTextFake, getFailed: getNonTextFailed } = makeFakeRfb(nonTextSock);
    assert.equal(RFB.prototype._normalMsg.call(nonTextFake), true);
    assert.equal(RFB.prototype._normalMsg.call(nonTextFake), true);
    assert.equal(nonTextSock.remaining, 0);
    assert.equal(getNonTextFailed(), null);

    const extProvideViewOnly = Uint8Array.from([
      3,
      0,
      0,
      0,
      ...u32(extLen >>> 0),
      0x10,
      0x00,
      0x00,
      0x01, // action=Provide, format=Text
      ...dummyZlib,
      185, // trailing KeepAlive must remain aligned
    ]);
    const voSock = makeReadSock(extProvideViewOnly);
    const { fake: voFake, getFailed: getVoFailed } = makeFakeRfb(voSock, { _viewOnly: true });
    assert.equal(RFB.prototype._normalMsg.call(voFake), true);
    assert.equal(RFB.prototype._normalMsg.call(voFake), true);
    assert.equal(voSock.remaining, 0);
    assert.equal(getVoFailed(), null);
  }
});

test("RFB._cageStepWheel sends smooth 11-byte PointerEvent scroll deltas without button 4/5 pulses", async () => {
  const { default: RFB } = await import("../vendor/novnc/core/rfb.js");

  const packets = [];
  let current = [];
  const sock = {
    sQpush8(v) {
      current.push(v & 0xff);
    },
    sQpush16(v) {
      current.push((v >> 8) & 0xff, v & 0xff);
    },
    flush() {
      packets.push(Uint8Array.from(current));
      current = [];
    },
  };

  const decodePointer = (pkt) => {
    assert.equal(pkt.length, 11);
    const view = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    return {
      type: view.getUint8(0),
      mask: view.getUint16(1, false),
      x: view.getUint16(3, false),
      y: view.getUint16(5, false),
      scrollX: view.getInt16(7, false),
      scrollY: view.getInt16(9, false),
    };
  };

  const fakeRfb = {
    _rfbConnectionState: "connected",
    _viewOnly: false,
    _sock: sock,
    _mousePos: { x: 100, y: 200 },
    _accumulatedWheelDeltaX: 0,
    _accumulatedWheelDeltaY: 0,
    _cageInputChain: null,
    _display: {
      absX: (v) => v * 2,
      absY: (v) => v * 2,
    },
  };

  // Small scroll (<50px old threshold) immediately sends exact smooth delta without button 4/5 bits.
  RFB.prototype._cageStepWheel.call(fakeRfb, 100, 200, 0, 0, 30);
  assert.equal(packets.length, 1);
  assert.deepEqual(decodePointer(packets[0]), {
    type: 5,
    mask: 0,
    x: 200,
    y: 400,
    scrollX: 0,
    scrollY: 30,
  });

  // Upward + horizontal scroll preserves sign and does not emit legacy wheel button bits (1<<3..1<<6).
  packets.length = 0;
  RFB.prototype._cageStepWheel.call(fakeRfb, 100, 200, 0, -15, -45);
  assert.equal(packets.length, 1);
  const up = decodePointer(packets[0]);
  assert.equal(up.mask & ((1 << 3) | (1 << 4) | (1 << 5) | (1 << 6)), 0);
  assert.equal(up.scrollX, -15);
  assert.equal(up.scrollY, -45);

  // Sub-pixel increments accumulate cleanly until >= 1px without losing fractional remainder.
  packets.length = 0;
  RFB.prototype._cageStepWheel.call(fakeRfb, 100, 200, 0, 0, 0.4);
  assert.equal(packets.length, 0);
  RFB.prototype._cageStepWheel.call(fakeRfb, 100, 200, 0, 0, 0.4);
  assert.equal(packets.length, 0);
  RFB.prototype._cageStepWheel.call(fakeRfb, 100, 200, 0, 0, 0.4);
  assert.equal(packets.length, 1);
  assert.equal(decodePointer(packets[0]).scrollY, 1);
  assert.ok(Math.abs(fakeRfb._accumulatedWheelDeltaY - 0.2) < 1e-9);

  // Moving cursor to a new location syncs pointer coordinates first before emitting scroll.
  packets.length = 0;
  RFB.prototype._cageStepWheel.call(fakeRfb, 150, 250, 0, 0, 20);
  assert.equal(packets.length, 2);
  assert.deepEqual(decodePointer(packets[0]), {
    type: 5,
    mask: 0,
    x: 300,
    y: 500,
    scrollX: 0,
    scrollY: 0,
  });
  assert.deepEqual(decodePointer(packets[1]), {
    type: 5,
    mask: 0,
    x: 300,
    y: 500,
    scrollX: 0,
    scrollY: 20,
  });
});

test("RFB._cageSinkTakes keeps macOS line-unit wheel events on pixel sink", async () => {
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const setPlatform = (platform) => {
    Object.defineProperty(globalThis, "navigator", {
      value: { platform, maxTouchPoints: 0 },
      configurable: true,
    });
  };
  try {
    const { default: RFB } = await import("../vendor/novnc/core/rfb.js");
    const makeWheelRfb = () => ({
      _cageWheelSink: async () => true,
      _cageWheelAt: -Infinity,
      _cageWheelRetry: -Infinity,
      _cageWheelSteps: false,
      _cageModifiers: new Set(),
    });

    // macOS line-unit wheel (deltaMode === 1) stays on sink instead of falling back to steps.
    setPlatform("MacIntel");
    assert.equal(
      RFB.prototype._cageSinkTakes.call(makeWheelRfb(), { deltaMode: 1, deltaX: 0, deltaY: 3 }),
      true,
    );

    // Non-macOS line-unit wheel falls back to KasmVNC smooth PointerEvent scrolling.
    setPlatform("Win32");
    assert.equal(
      RFB.prototype._cageSinkTakes.call(makeWheelRfb(), { deltaMode: 1, deltaX: 0, deltaY: 3 }),
      false,
    );

    // Trackpad pinch-zoom synthesizes wheel events with ctrlKey=true while _cageModifiers is empty;
    // both _cageSinkTakes and _cagePixelWheel must bypass the pixel scroll sink.
    setPlatform("MacIntel");
    assert.equal(
      RFB.prototype._cageSinkTakes.call(makeWheelRfb(), {
        deltaMode: 0,
        deltaX: 0,
        deltaY: -8,
        ctrlKey: true,
      }),
      false,
    );

    let pixelAdded = 0;
    const stepCalls = [];
    const pixelWheelRfb = {
      _rfbConnectionState: "connected",
      _viewOnly: false,
      _cagePixelWheel: true,
      _cageWheel: {
        add() {
          pixelAdded++;
        },
      },
      _canvas: {
        clientHeight: 600,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
      },
      _cageSinkTakes: () => false,
      _cageStepWheel(x, y, bmask, dX, dY) {
        stepCalls.push({ x, y, bmask, dX, dY });
      },
    };
    RFB.prototype._handleWheel.call(pixelWheelRfb, {
      clientX: 40,
      clientY: 60,
      buttons: 0,
      deltaX: 0,
      deltaY: -12,
      deltaMode: 0,
      ctrlKey: true,
      stopPropagation() {},
      preventDefault() {},
    });
    assert.equal(pixelAdded, 0);
    assert.equal(stepCalls.length, 1);
    assert.equal(stepCalls[0].dY, -12);
  } finally {
    if (prevNav) {
      Object.defineProperty(globalThis, "navigator", prevNav);
    }
  }
});

test("RFB._cageStepWheel resets opposite-sign fractional remainder on direction reversal", async () => {
  const { default: RFB } = await import("../vendor/novnc/core/rfb.js");

  const packets = [];
  let current = [];
  const sock = {
    sQpush8(v) {
      current.push(v & 0xff);
    },
    sQpush16(v) {
      current.push((v >> 8) & 0xff, v & 0xff);
    },
    flush() {
      packets.push(Uint8Array.from(current));
      current = [];
    },
  };
  const decodeScroll = (pkt) => {
    const view = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    return {
      mask: view.getUint16(1, false),
      scrollX: view.getInt16(7, false),
      scrollY: view.getInt16(9, false),
    };
  };

  const fakeRfb = {
    _rfbConnectionState: "connected",
    _viewOnly: false,
    _sock: sock,
    _mousePos: { x: 50, y: 50 },
    _accumulatedWheelDeltaX: 0.8,
    _accumulatedWheelDeltaY: 0.8,
    _cageInputChain: null,
    _display: { absX: (v) => v, absY: (v) => v },
  };

  // Reversing to -1.0 must clear +0.8 residue immediately instead of summing to -0.2 (0px).
  RFB.prototype._cageStepWheel.call(fakeRfb, 50, 50, 0, -1.0, -1.0);
  assert.equal(packets.length, 1);
  assert.deepEqual(decodeScroll(packets[0]), { mask: 0, scrollX: -1, scrollY: -1 });
  assert.equal(fakeRfb._accumulatedWheelDeltaX, 0);
  assert.equal(fakeRfb._accumulatedWheelDeltaY, 0);

  // Reversing from negative remainder to positive likewise drops negative residue.
  fakeRfb._accumulatedWheelDeltaY = -0.9;
  packets.length = 0;
  RFB.prototype._cageStepWheel.call(fakeRfb, 50, 50, 0, 0, 1.0);
  assert.equal(packets.length, 1);
  assert.deepEqual(decodeScroll(packets[0]), { mask: 0, scrollX: 0, scrollY: 1 });
});

test("RFB._cageSinkWheel async fallback preserves currently tracked _mouseButtonMask", async () => {
  const { default: RFB } = await import("../vendor/novnc/core/rfb.js");

  let resolveSink;
  const sinkPromise = new Promise((resolve) => {
    resolveSink = resolve;
  });
  const stepCalls = [];
  const fakeRfb = {
    _rfbConnectionState: "connected",
    _viewOnly: false,
    _mouseButtonMask: 0,
    _cageWheelRetry: 0,
    _cageWheelSteps: false,
    _cageWheelSink: () => sinkPromise,
    _cageWheel: {
      take: () => ({ dx: 0, dy: 4 }),
    },
    _cageWheelRatio: () => ({ x: 2, y: 2 }),
    _display: { absX: (v) => v * 2, absY: (v) => v * 2 },
    _cageStepWheel(x, y, bmask, dX, dY) {
      stepCalls.push({ x, y, bmask, dX, dY });
    },
  };

  const pending = RFB.prototype._cageSinkWheel.call(fakeRfb, 10, 20, 0, 10);
  // Simulate mouse button pressed while async sink request is still in flight.
  fakeRfb._mouseButtonMask = 1;
  resolveSink(false);
  await pending;

  assert.equal(stepCalls.length, 1);
  assert.deepEqual(stepCalls[0], { x: 10, y: 20, bmask: 1, dX: 0, dY: 7 });
});
