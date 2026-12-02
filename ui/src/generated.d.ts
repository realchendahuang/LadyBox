declare module "*novnc/core/input/util" {
  export function getKeycode(evt: KeyboardEvent): string;
  export function getKey(evt: KeyboardEvent): string;
  export function getKeysym(evt: KeyboardEvent): number | null;
}

declare module "*novnc/core/input/util.js" {
  export * from "*novnc/core/input/util";
}

declare module "*novnc/core/rfb" {
  export interface RFBOptions {
    credentials?: { password?: string; username?: string; target?: string };
    repeaterID?: string;
    shared?: boolean;
    wsProtocols?: string[];
    cageBrowserDisplay?: boolean;
    cageWheelSink?: (wheel: Record<string, unknown>) => Promise<boolean>;
  }

  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, url: string, options?: RFBOptions);
    scaleViewport: boolean;
    resizeSession: boolean;
    background: string;
    qualityLevel: number;
    compressionLevel: number;
    viewOnly: boolean;
    focusOnClick: boolean;
    clipViewport: boolean;
    dragViewport: boolean;
    _cursor: unknown;

    focus(options?: FocusOptions): void;
    blur(): void;
    disconnect(): void;
    setContinuousUpdates(enabled: boolean): void;
    sendKey(keysym: number, code: string | null, down?: boolean): void;
    sendCtrlAltDel(): void;
    clipboardPasteFrom(text: string): void;
    cageSetKeyboardTarget(target: HTMLElement | null): void;
    cageRunInput<T = unknown>(action: (...args: never[]) => T | Promise<T>): Promise<T>;
    cagePasteContent(
      content: unknown,
      pasteImage: (payload: Record<string, unknown>) => unknown,
      valid: () => boolean,
      pasteText?: (text: string) => unknown,
    ): Promise<unknown>;
    cagePasteText(text: string): Promise<unknown>;
  }
}

declare module "*novnc/core/rfb.js" {
  export * from "*novnc/core/rfb";
  export { default } from "*novnc/core/rfb";
}

declare module "*novnc/core/cage-wheel" {
  export const cageWheelLimit: number;
  export const cageWheelMessage: number;
  export const cageWheelPending: number;
  export function cageWheelPacket(x: number, y: number, dx: number, dy: number): Uint8Array;
  export function cageWheelNotched(event: {
    deltaMode?: number;
    deltaX?: number;
    deltaY?: number;
    wheelDeltaX?: number;
    wheelDeltaY?: number;
  }): boolean;

  export default class CageWheel {
    constructor(
      send: (x: number, y: number, dx: number, dy: number) => unknown,
      requestFrame?: (cb: () => void) => number,
      cancelFrame?: (handle: number) => void,
    );
    add(x: number, y: number, dx: number, dy: number): void;
    take(): { dx: number; dy: number };
    stop(): void;
  }
}

declare module "*novnc/core/cage-wheel.js" {
  export * from "*novnc/core/cage-wheel";
  export { default } from "*novnc/core/cage-wheel";
}

declare module "*.generated/xterm.mjs" {
  export * from "@xterm/xterm";
}

declare module "*.generated/xterm" {
  export * from "@xterm/xterm";
}
