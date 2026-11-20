import { describe, expect, it } from "vitest";
import { caretFreshFor, caretPollDelay, caretPollFast, caretPollSlow } from "./caret-poll";

describe("caret-poll", () => {
  it("caret polling is fast after input and backs off while the viewer is quiet", () => {
    expect(caretPollDelay(0)).toBe(caretPollFast);
    expect(caretPollDelay(2999)).toBe(caretPollFast);
    expect(caretPollDelay(3000)).toBe(500);
    expect(caretPollDelay(8000)).toBe(1000);
    expect(caretPollDelay(20000)).toBe(caretPollSlow);
    expect(caretPollDelay(3600000)).toBe(caretPollSlow);

    let previous = 0;
    for (let quiet = 0; quiet < 60000; quiet += 250) {
      expect(caretPollDelay(quiet)).toBeGreaterThanOrEqual(previous);
      previous = caretPollDelay(quiet);
    }
  });

  it("a reading from the slowest interval can still begin a composition", () => {
    expect(caretFreshFor).toBeGreaterThan(caretPollSlow);
  });
});
