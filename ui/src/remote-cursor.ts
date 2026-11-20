export interface RemoteCursorTarget {
  style: {
    cursor: string;
  };
}

export interface RemoteCursorLike {
  _target: RemoteCursorTarget | null;
  change: (rgba: ArrayLike<number>, hotx: number, hoty: number, w: number, h: number) => void;
  clear: () => void;
}

function isRemoteCursorLike(value: unknown): value is RemoteCursorLike {
  return (
    value !== null &&
    typeof value === "object" &&
    "change" in value &&
    typeof value.change === "function" &&
    "clear" in value &&
    typeof value.clear === "function"
  );
}

// noVNC hides the local cursor until the server supplies a visible shape.
// Headless macOS guests may never do so, so keep a native arrow as a fallback.
export function installLocalCursorFallback(
  cursor: RemoteCursorLike | null | undefined,
  enabled: boolean,
): void;
export function installLocalCursorFallback(cursor: unknown, enabled: boolean): void;
export function installLocalCursorFallback(cursor: unknown, enabled: boolean): void {
  if (!enabled || !isRemoteCursorLike(cursor)) return;

  const change = cursor.change.bind(cursor);
  const clear = cursor.clear.bind(cursor);
  const fallback = () => {
    clear();
    if (cursor._target) cursor._target.style.cursor = "default";
  };

  cursor.clear = fallback;
  cursor.change = (rgba, hotx, hoty, w, h) => {
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] !== 0) {
        change(rgba, hotx, hoty, w, h);
        return;
      }
    }
    fallback();
  };
}
