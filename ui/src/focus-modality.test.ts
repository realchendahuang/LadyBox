import { afterEach, describe, expect, it } from "vitest";
import {
  getFocusModality,
  installFocusModality,
  isKeyboardModality,
  setFocusModality,
} from "./focus-modality";

describe("focus-modality", () => {
  afterEach(() => {
    setFocusModality("pointer");
  });

  it("tracks pointer vs keyboard modality and ignores modifier-only or shortcut chords", () => {
    const uninstall = installFocusModality();
    try {
      expect(getFocusModality()).toBe("pointer");
      expect(isKeyboardModality()).toBe(false);
      expect(document.documentElement.dataset.focusModality).toBe("pointer");

      // Modifier-only keys and Cmd/Ctrl shortcuts must not switch to keyboard focus-ring mode
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "b", metaKey: true, bubbles: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }),
      );
      expect(getFocusModality()).toBe("pointer");
      expect(isKeyboardModality()).toBe(false);

      // Tab navigation activates keyboard modality
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      expect(getFocusModality()).toBe("keyboard");
      expect(isKeyboardModality()).toBe(true);
      expect(document.documentElement.dataset.focusModality).toBe("keyboard");

      // Pointer interaction immediately restores pointer modality
      window.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(getFocusModality()).toBe("pointer");
      expect(isKeyboardModality()).toBe(false);
      expect(document.documentElement.dataset.focusModality).toBe("pointer");
    } finally {
      uninstall();
    }
  });
});
