import { describe, expect, it } from "vitest";
import { PCMQueue } from "./audio-worklet";

function pcm(
  frames: number,
  value: (index: number) => [number, number] = (i) => [i, -i],
): ArrayBuffer {
  const data = new ArrayBuffer(frames * 4);
  const view = new DataView(data);
  for (let i = 0; i < frames; i++) {
    const [left, right] = value(i);
    view.setInt16(i * 4, left, true);
    view.setInt16(i * 4 + 2, right, true);
  }
  return data;
}

describe("audio-worklet PCMQueue", () => {
  it("PCM preserves signed stereo samples and silence before buffering", () => {
    const q = new PCMQueue();
    const left = new Float32Array(128);
    const right = new Float32Array(128);
    q.push(pcm(960));
    q.render(left, right, 48000);
    expect(left.every((v) => v === 0)).toBe(true);
    q.push(pcm(1920, () => [-32768, 32767]));
    q.render(left, right, 48000);
    expect(left[40]).toBe(40 / 32768);
    expect(right[40]).toBe(-40 / 32768);
    for (let i = 0; i < 8; i++) q.render(left, right, 48000);
    expect(left[100]).toBe(-1);
    expect(right[100]).toBe(32767 / 32768);
  });

  it("PCM resamples to the host rate and returns silence on underrun", () => {
    const q = new PCMQueue();
    const left = new Float32Array(441);
    const right = new Float32Array(441);
    q.push(pcm(4800));
    q.render(left, right, 44100);
    expect(Math.abs((left[147] ?? 0) - 160 / 32768)).toBeLessThan(1e-7);
    expect(Math.abs((right[294] ?? 0) + 320 / 32768)).toBeLessThan(1e-7);
    for (let i = 0; i < 12; i++) q.render(left, right, 44100);
    expect(left.every((v) => v === 0)).toBe(true);
    expect(q.count).toBeLessThan(2);
  });

  it("late PCM is bounded and old audio is discarded", () => {
    const q = new PCMQueue();
    const left = new Float32Array(128);
    const right = new Float32Array(128);
    q.push(pcm(11000, () => [100, 100]));
    q.push(pcm(3000, () => [500, -500]));
    expect(q.count).toBe(3000);
    q.render(left, right, 48000);
    expect(left[0]).toBe(500 / 32768);
    q.push(pcm(24000));
    expect(q.count).toBe(q.capacity);
    q.push(new ArrayBuffer(3));
    expect(q.count).toBe(q.capacity);
  });
});
