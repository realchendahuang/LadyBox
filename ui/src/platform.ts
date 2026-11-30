export interface ModifierKeyState {
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey?: boolean;
}

export const isWindows = /Win/i.test(globalThis.navigator?.platform || "");
export const isMac = /Mac/i.test(globalThis.navigator?.platform || "");
export const isLinux =
  /^Linux\b/i.test(globalThis.navigator?.platform || "") &&
  !/Android|CrOS/i.test(globalThis.navigator?.userAgent || "");
export const usesControl = !isMac;

export const primaryModifier = (event: ModifierKeyState, control = usesControl): boolean =>
  control
    ? event.ctrlKey && !event.altKey && !event.metaKey
    : event.metaKey && !event.ctrlKey && !event.altKey;

export const terminalModifier = (event: ModifierKeyState, control = usesControl): boolean =>
  control ? primaryModifier(event, true) && Boolean(event.shiftKey) : event.metaKey;

export function shortcut(mac: string, control = usesControl): string {
  return control
    ? mac.replaceAll("⌘", "Ctrl+").replaceAll("⇧", "Shift+").replaceAll("↵", "Enter")
    : mac;
}
