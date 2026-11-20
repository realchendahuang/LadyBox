import { afterEach, describe, expect, it, vi } from "vitest";
import {
  displayGeometry,
  displaySizeSync,
  type PixelRatioView,
  watchPixelRatio,
} from "./remote-display";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("remote-display", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("normal size preserves logical pixels; zoom changes workspace, large displays retain aspect ratio", () => {
    expect(displayGeometry({ width: 1000, height: 700 }, { desktop: true })).toEqual({
      width: 2000,
      height: 1400,
    });
    expect(displayGeometry({ width: 1000, height: 700 }, { desktop: true, zoom: 1.25 })).toEqual({
      width: 1600,
      height: 1120,
    });
    expect(displayGeometry({ width: 5000, height: 3000 }, { desktop: true })).toEqual({
      width: 8192,
      height: 4915,
    });
    expect(displayGeometry({ width: 286, height: 446 })).toEqual({ width: 572, height: 892 });
    expect(displayGeometry({ width: 160, height: 240 }, { density: 1.5 })).toEqual({
      width: 240,
      height: 360,
    });
    expect(
      displayGeometry({ width: 1000, height: 700 }, { desktop: true, zoom: 1.25, density: 1.5 }),
    ).toEqual({ width: 1200, height: 840 });
    expect(displayGeometry({ width: 0, height: 700 })).toBeNull();
  });

  it("a guest that follows its viewer renders one pixel per screen pixel", () => {
    const size = { width: 1000, height: 700 };
    expect(displayGeometry(size, { desktop: true, pixelRatio: 2 })).toEqual({
      width: 2000,
      height: 1400,
      scale: 2,
    });
    expect(displayGeometry(size, { desktop: true, pixelRatio: 1 })).toEqual({
      width: 1000,
      height: 700,
      scale: 1,
    });
    expect(displayGeometry(size, { desktop: true, pixelRatio: 1.5 })).toEqual({
      width: 1500,
      height: 1050,
      scale: 1.5,
    });
    expect(displayGeometry(size, { desktop: true, pixelRatio: 2, zoom: 1.25 })).toEqual({
      width: 2000,
      height: 1400,
      scale: 2.5,
    });
    expect(displayGeometry(size, { desktop: true, pixelRatio: 1, zoom: 0.75 })).toEqual({
      width: 1000,
      height: 700,
      scale: 0.75,
    });
    expect(displayGeometry(size, { desktop: true, pixelRatio: 2, zoom: 0.9 })).toEqual({
      width: 2000,
      height: 1400,
      scale: 1.796875,
    });
    expect(displayGeometry(size, { desktop: true, pixelRatio: 2, density: 1.5 })).toEqual({
      width: 1500,
      height: 1050,
      scale: 1.5,
    });
    expect(displayGeometry(size, { desktop: true, pixelRatio: 1, density: 1.5 })).toEqual({
      width: 1000,
      height: 700,
      scale: 1,
    });
    expect(displayGeometry(size, { desktop: true, pixelRatio: 3 })).toEqual({
      width: 2000,
      height: 1400,
      scale: 2,
    });
    expect(displayGeometry(size, { desktop: true, pixelRatio: 0.5 })).toEqual({
      width: 1000,
      height: 700,
      scale: 1,
    });
    expect(displayGeometry({ width: 160, height: 240 }, { pixelRatio: 1.25 })).toEqual({
      width: 200,
      height: 300,
      scale: 1.25,
    });
    expect(
      displayGeometry({ width: 5000, height: 3000 }, { desktop: true, pixelRatio: 2 }),
    ).toEqual({ width: 8192, height: 4915, scale: 1.640625 });
    expect(displayGeometry(size, { desktop: true, pixelRatio: undefined })).toEqual({
      width: 2000,
      height: 1400,
    });
  });

  it("pixel ratio changes are reported until watching stops", () => {
    const queries: Array<{
      text: string;
      listeners: Set<() => void>;
      addEventListener: (_: "change", listener: () => void) => void;
      removeEventListener: (_: "change", listener: () => void) => void;
    }> = [];
    const view: PixelRatioView = {
      devicePixelRatio: 2,
      matchMedia(text) {
        const query = {
          text,
          listeners: new Set<() => void>(),
          addEventListener(_: "change", listener: () => void) {
            this.listeners.add(listener);
          },
          removeEventListener(_: "change", listener: () => void) {
            this.listeners.delete(listener);
          },
        };
        queries.push(query);
        return query;
      },
    };
    const move = (ratio: number) => {
      view.devicePixelRatio = ratio;
      const query = queries.at(-1);
      if (!query) return;
      for (const listener of [...query.listeners]) {
        query.listeners.delete(listener);
        listener();
      }
    };
    let changes = 0;
    const stop = watchPixelRatio(() => changes++, view);
    expect(queries[0]?.text).toBe("(resolution: 2dppx)");
    move(1);
    expect(changes).toBe(1);
    expect(queries[1]?.text).toBe("(resolution: 1dppx)");
    move(1.5);
    expect(changes).toBe(2);
    stop();
    expect(queries[2]?.listeners.size).toBe(0);
  });

  it("a size with another density is a different request", async () => {
    const requests: Array<number | undefined> = [];
    const sync = displaySizeSync(
      async (size) => {
        requests.push(size.scale);
      },
      { delay: 0 },
    );
    try {
      sync.update({ width: 1000, height: 700, scale: 2 });
      await pause(10);
      sync.update({ width: 1000, height: 700, scale: 2 });
      sync.update({ width: 1000, height: 700, scale: 2.5 });
      await pause(10);
      expect(requests).toEqual([2, 2.5]);
    } finally {
      sync.dispose();
    }
  });

  it("a slow guest applies the newest size last without concurrent requests", async () => {
    const requests: number[] = [];
    let release!: () => void;
    const sync = displaySizeSync(
      async (size) => {
        requests.push(size.width);
        if (requests.length === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
      },
      { delay: 0 },
    );
    try {
      sync.update({ width: 1000, height: 700 });
      await pause(10);
      sync.update({ width: 1200, height: 700 });
      sync.update({ width: 1400, height: 700 });
      await pause(10);
      expect(requests).toEqual([1000]);
      release();
      await pause(10);
      expect(requests).toEqual([1000, 1400]);
    } finally {
      sync.dispose();
    }
  });

  it("transient failure recovers without another resize; disconnect cancels scheduled work", async () => {
    vi.useFakeTimers();
    let requests = 0;
    let recovered = 0;
    const sync = displaySizeSync(
      async () => {
        if (++requests === 1) throw new Error("guest busy");
      },
      { delay: 0, onSuccess: () => recovered++ },
    );
    sync.update({ width: 1000, height: 700 });
    await vi.advanceTimersByTimeAsync(600);
    expect(requests).toBe(2);
    expect(recovered).toBe(1);
    sync.update({ width: 1200, height: 700 });
    sync.dispose();
    await vi.advanceTimersByTimeAsync(20);
    expect(requests).toBe(2);
  });

  it("persistent failure has bounded retries and supports explicit retry", async () => {
    vi.useFakeTimers();
    let requests = 0;
    const sync = displaySizeSync(
      async () => {
        requests++;
        throw new Error("guest unavailable");
      },
      { delay: 0 },
    );
    try {
      sync.update({ width: 1000, height: 700 });
      await vi.advanceTimersByTimeAsync(3900);
      expect(requests).toBe(4);
      sync.retry();
      await vi.advanceTimersByTimeAsync(20);
      expect(requests).toBe(5);
    } finally {
      sync.dispose();
    }
  });

  it("a continuous drag sends the latest size on each tick", async () => {
    vi.useFakeTimers();
    const requests: number[] = [];
    const sync = displaySizeSync(
      async (size) => {
        requests.push(size.width);
      },
      { delay: 100 },
    );
    try {
      for (let width = 1000; width < 1012; width++) {
        sync.update({ width, height: 700 });
        await vi.advanceTimersByTimeAsync(25);
      }
      expect(requests).toEqual([1003, 1007, 1011]);
    } finally {
      sync.dispose();
    }
  });

  it("native desktop honors its actual DPI instead of silently doubling 100% and 125% guests", () => {
    for (const density of [1, 1.25, 1.5, 1.75, 2, 2.5, 3]) {
      expect(displayGeometry({ width: 1200, height: 800 }, { desktop: true, density })).toEqual({
        width: 1200 * density,
        height: 800 * density,
      });
    }
  });

  it("automatic desktop fits the window at native readable scale and bounds large allocations", () => {
    expect(
      displayGeometry({ width: 1200, height: 800 }, { desktop: true, zoom: "auto", density: 1 }),
    ).toEqual({ width: 1200, height: 800 });
    const large = displayGeometry(
      { width: 6000, height: 4000 },
      { desktop: true, zoom: "auto", density: 3 },
    );
    expect(large).not.toBeNull();
    if (!large) return;
    expect(large.width * large.height).toBeLessThanOrEqual(12_000_000);
    expect(Math.abs(large.width / large.height - 1.5)).toBeLessThan(0.002);
  });
});
