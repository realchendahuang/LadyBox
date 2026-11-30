export type FocusModality = "pointer" | "keyboard";

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"]);

let installedCount = 0;
let teardownListeners: (() => void) | null = null;

export function getFocusModality(): FocusModality {
  if (typeof document === "undefined") return "pointer";
  return document.documentElement.dataset.focusModality === "keyboard" ? "keyboard" : "pointer";
}

export function isKeyboardModality(): boolean {
  return getFocusModality() === "keyboard";
}

export function setFocusModality(modality: FocusModality): void {
  if (typeof document === "undefined") return;
  if (document.documentElement.dataset.focusModality !== modality) {
    document.documentElement.dataset.focusModality = modality;
  }
}

/**
 * Registers capture-phase pointer/keyboard listeners to maintain
 * `document.documentElement.dataset.focusModality` (`"pointer" | "keyboard"`).
 * Safe to call repeatedly; reference-counted cleanup removes listeners when balanced.
 */
export function installFocusModality(): () => void {
  if (typeof document === "undefined") return () => {};
  if (!document.documentElement.dataset.focusModality) {
    document.documentElement.dataset.focusModality = "pointer";
  }

  installedCount += 1;
  if (!teardownListeners) {
    const onPointer = () => {
      setFocusModality("pointer");
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (MODIFIER_KEYS.has(event.key)) return;
      setFocusModality("keyboard");
    };

    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("mousedown", onPointer, true);
    window.addEventListener("touchstart", onPointer, { capture: true, passive: true });
    window.addEventListener("keydown", onKeyDown, true);

    teardownListeners = () => {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("mousedown", onPointer, true);
      window.removeEventListener("touchstart", onPointer, true);
      window.removeEventListener("keydown", onKeyDown, true);
      teardownListeners = null;
    };
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    installedCount = Math.max(0, installedCount - 1);
    if (installedCount === 0) {
      teardownListeners?.();
    }
  };
}
