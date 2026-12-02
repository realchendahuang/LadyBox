import { describe, expect, it } from "vitest";
import { primaryModifier } from "./platform";

describe("platform", () => {
  it("uses Command without Ctrl or Option as the macOS primary modifier", () => {
    const meta = { ctrlKey: false, altKey: false, metaKey: true, shiftKey: false };
    const ctrl = { ctrlKey: true, altKey: false, metaKey: false, shiftKey: false };
    expect(primaryModifier(meta)).toBe(true);
    expect(primaryModifier({ ...meta, shiftKey: true })).toBe(true);
    expect(primaryModifier({ ...meta, altKey: true })).toBe(false);
    expect(primaryModifier({ ...meta, ctrlKey: true })).toBe(false);
    expect(primaryModifier(ctrl)).toBe(false);
  });
});
