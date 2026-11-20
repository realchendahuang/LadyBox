import { describe, expect, it } from "vitest";
import CageWheel, {
  cageWheelLimit,
  cageWheelMessage,
  cageWheelNotched,
  cageWheelPacket,
  cageWheelPending,
} from "../vendor/novnc/core/cage-wheel";

type WheelTuple = [number, number, number, number];

function createFixture() {
  const sent: WheelTuple[] = [];
  const frames: Array<(() => void) | null> = [];
  const wheel = new CageWheel(
    (...message) => sent.push(message),
    (callback) => frames.push(callback),
    (handle) => {
      frames[handle - 1] = null;
    },
  );
  // One display frame: run what was scheduled for it.
  const frame = () => {
    for (const callback of frames.splice(0)) callback?.();
  };
  return { wheel, sent, frames, frame };
}

describe("cage-wheel", () => {
  it("the first distance is sent at once and later ones once per frame", () => {
    const { wheel, sent, frame } = createFixture();
    wheel.add(10, 20, 0, 120);
    expect(sent).toEqual([[10, 20, 0, 120]]);
    // A trackpad reports many small distances between two frames.
    for (const distance of [3, 4.5, 2.25, 7]) wheel.add(11, 21, 0, distance);
    expect(sent.length).toBe(1);
    frame();
    expect(sent[1]).toEqual([11, 21, 0, 17]);
    // The fraction of a pixel is kept, and an idle frame ends the series.
    frame();
    expect(sent.length).toBe(2);
    wheel.add(12, 22, 0, 0.75);
    expect(sent[2]).toEqual([12, 22, 0, 1]);
  });

  it("distance beyond one message is carried into the next frames", () => {
    const { wheel, sent, frame } = createFixture();
    wheel.add(1, 2, -5000, 3000);
    frame();
    frame();
    frame();
    expect(sent).toEqual([
      [1, 2, -cageWheelLimit, cageWheelLimit],
      [1, 2, -cageWheelLimit, 952],
      [1, 2, -904, 0],
    ]);
  });

  it("less than a pixel waits, and stopping discards what was not sent", () => {
    const { wheel, sent, frame, frames } = createFixture();
    wheel.add(1, 2, 0.2, 0.2);
    expect(sent.length).toBe(0);
    expect(frames.length).toBe(0);
    wheel.add(1, 2, 0.4, 0);
    expect(sent).toEqual([[1, 2, 1, 0]]);
    wheel.add(1, 2, 0, 300);
    wheel.stop();
    frame();
    expect(sent.length).toBe(1);
    wheel.add(3, 4, 0, -40);
    expect(sent[1]).toEqual([3, 4, 0, -40]);
  });

  it("a message carries its position and signed distances", () => {
    const packet = cageWheelPacket(513, 1026, -720, 2048);
    const view = new DataView(packet.buffer);
    expect(packet.length).toBe(14);
    expect([packet[0], packet[1]]).toEqual([cageWheelMessage, 0]);
    expect([view.getUint16(2), view.getUint16(4), view.getInt32(6), view.getInt32(10)]).toEqual([
      513, 1026, -720, 2048,
    ]);
  });

  it("a few sends may be under way, and more distance waits for an answer", async () => {
    const sent: WheelTuple[] = [];
    const frames: Array<(() => void) | null> = [];
    const answers: Array<(value: boolean | PromiseLike<boolean>) => void> = [];
    const wheel = new CageWheel(
      (...message) => {
        sent.push(message);
        return new Promise<boolean>((resolve) => {
          answers.push(resolve);
        });
      },
      (callback) => frames.push(callback),
      (handle) => {
        frames[handle - 1] = null;
      },
    );
    const frame = () => {
      for (const callback of frames.splice(0)) callback?.();
    };
    // A distant guest answers slower than frames pass: it still gets one per frame.
    wheel.add(1, 2, 0, 10);
    for (const distance of [5, 6]) {
      wheel.add(1, 2, 0, distance);
      frame();
    }
    expect(sent).toEqual([
      [1, 2, 0, 10],
      [1, 2, 0, 5],
      [1, 2, 0, 6],
    ]);
    expect(cageWheelPending).toBe(3);
    // The limit is reached: frames pass and nothing more is sent.
    wheel.add(1, 2, 0, 7);
    frame();
    wheel.add(1, 2, 0, 8);
    frame();
    expect(sent.length).toBe(3);
    answers.shift()?.(true);
    await Promise.resolve();
    expect(sent[3]).toEqual([1, 2, 0, 15]);
    // An answer ahead of the frame waits for the frame.
    wheel.add(1, 2, 0, 3);
    answers.shift()?.(true);
    await Promise.resolve();
    expect(sent.length).toBe(4);
    frame();
    expect(sent[4]).toEqual([1, 2, 0, 3]);
    // A failed send does not hold the following ones back.
    for (const answer of answers.splice(0)) {
      const rejected = Promise.reject(new Error("gone"));
      rejected.catch(() => {});
      answer(rejected);
    }
    await new Promise((resolve) => setTimeout(resolve));
    frame();
    wheel.add(1, 2, 0, 4);
    expect(sent[5]).toEqual([1, 2, 0, 4]);
  });

  it("the distance not yet sent can be taken for another delivery", () => {
    const { wheel, sent, frame } = createFixture();
    wheel.add(1, 2, 0, 10);
    wheel.add(1, 2, 2.5, 30);
    expect(wheel.take()).toEqual({ dx: 2.5, dy: 30 });
    frame();
    expect(sent.length).toBe(1);
  });

  it("a notched wheel is told from a distance", () => {
    // Chromium and WebView2 on Windows, WebKitGTK: one or more whole notches.
    expect(cageWheelNotched({ deltaMode: 0, deltaY: 100, wheelDeltaY: -120 })).toBe(true);
    expect(cageWheelNotched({ deltaMode: 0, deltaY: -300, wheelDeltaY: 360 })).toBe(true);
    expect(cageWheelNotched({ deltaMode: 0, deltaX: 100, wheelDeltaX: -120, wheelDeltaY: 0 })).toBe(
      true,
    );
    // Line and page units come from a wheel as well.
    expect(cageWheelNotched({ deltaMode: 1, deltaY: 3 })).toBe(true);
    // Trackpads, and macOS, which scales a wheel to a distance itself.
    expect(cageWheelNotched({ deltaMode: 0, deltaY: 7, wheelDeltaY: -21 })).toBe(false);
    expect(cageWheelNotched({ deltaMode: 0, deltaY: 4, wheelDeltaY: -12 })).toBe(false);
    expect(cageWheelNotched({ deltaMode: 0, deltaY: 1.25 })).toBe(false);
  });
});
