interface MobileDeviceWindow {
  webkit?: {
    messageHandlers?: {
      cageDevices?: {
        postMessage: (message: Record<string, unknown>) => void;
      };
    };
  };
  CageDevices?: {
    postMessage: (payload: string) => void;
  };
}

export function deviceCommand(action: string, fields: Record<string, unknown> = {}): boolean {
  if (typeof globalThis.window === "undefined") return false;
  const win = globalThis.window as unknown as MobileDeviceWindow;
  const message = { action, ...fields };
  if (win.webkit?.messageHandlers?.cageDevices) {
    win.webkit.messageHandlers.cageDevices.postMessage(message);
    return true;
  }
  if (win.CageDevices?.postMessage) {
    win.CageDevices.postMessage(JSON.stringify(message));
    return true;
  }
  return false;
}
