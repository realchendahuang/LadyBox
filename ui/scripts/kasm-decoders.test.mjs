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
    0x71, 0x6f, 0x69, 0x66,
    (width >>> 24) & 0xff, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff,
    (height >>> 24) & 0xff, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff,
    channels, colorspace,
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
    0xc0,                   // px 0: (0,0,0,255)
    0x4d,                   // px 1: DIFF (-2,+1,-1) => (254, 1, 255, 255)
    0xfe, 10, 20, 30,       // px 2: RGB (10, 20, 30, 255)
    0xc1,                   // px 3,4: RUN 2 => (10, 20, 30, 255) x2
    0xa5, 0xd8,             // px 5: LUMA => (20, 25, 35, 255)
    45,                     // px 6: INDEX[45] => (254, 1, 255, 255)
    0xff, 1, 2, 3, 128,     // px 7: RGBA => (1, 2, 3, 128)
    0, 0, 0, 0, 0, 0, 0, 1, // end padding
  ]);

  const expected = Uint8Array.from([
    0, 0, 0, 255,
    254, 1, 255, 255,
    10, 20, 30, 255,
    10, 20, 30, 255,
    10, 20, 30, 255,
    20, 25, 35, 255,
    254, 1, 255, 255,
    1, 2, 3, 128,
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
  const packet = Uint8Array.from([
    0x0b << 4,
    ...encodeCompactLen(webpBytes.length),
    ...webpBytes,
  ]);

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
    0xfe, 11, 22, 33,
    0xfe, 44, 55, 66,
    0, 0, 0, 0, 0, 0, 0, 1,
  ]);
  const qoiPacket = Uint8Array.from([
    0x0c << 4,
    ...encodeCompactLen(qoi.length),
    ...qoi,
  ]);
  let blitted = null;
  const qoiDisplay = {
    imageRect() {
      throw new Error("unexpected imageRect");
    },
    blitImage(x, y, width, height, rgba, offset, fromQueue) {
      blitted = {
        x, y, width, height, offset, fromQueue,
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
