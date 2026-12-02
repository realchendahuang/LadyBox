export interface ModifierKeyState {
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey?: boolean;
}

export const primaryModifier = (event: ModifierKeyState): boolean =>
  event.metaKey && !event.ctrlKey && !event.altKey;
