export interface MacWindowFrame {
  pid: number;
  window: number;
  geometry?: string;
  [key: string]: unknown;
}

export interface MacWindowInputElement extends EventTarget {
  getBoundingClientRect: () => Pick<DOMRect, "left" | "top" | "width" | "height">;
  setPointerCapture: (pointerId: number) => void;
  hasPointerCapture: (pointerId: number) => boolean;
  releasePointerCapture: (pointerId: number) => void;
}

export interface MacWindowKeyboardTarget {
  focus: (options?: FocusOptions) => void;
  classList: {
    add: (...tokens: string[]) => void;
  };
}

export interface MacWindowInputOptions {
  element: MacWindowInputElement;
  frame: () => MacWindowFrame | null | undefined;
  active: () => boolean;
  request: (action: string, fields?: Record<string, unknown>) => Promise<unknown>;
  onError: (message: string) => void;
  eventWindow?: EventTarget;
}

export interface MacWindowInputController {
  events: EventTarget;
  run: <T>(action: () => Promise<T> | T) => Promise<T>;
  send: <T = unknown>(
    action: string,
    fields?: Record<string, unknown>,
    target?: MacWindowFrame | null,
  ) => Promise<T>;
  valid: (target: MacWindowFrame | null | undefined) => boolean;
  target: () => MacWindowFrame | null | undefined;
  setKeyboardTarget: (target: MacWindowKeyboardTarget | null) => void;
  focus: () => void;
  pasteText: (text: string) => Promise<unknown>;
  sendKey: (symbol: number, code: string, down: boolean) => void;
  runKeyAction: <T = unknown>(
    action: (
      sendKey: (symbol: number, code: string, down: boolean) => Promise<unknown>,
    ) => Promise<T> | T,
  ) => Promise<T>;
  dispose: () => void;
}

interface DragState {
  pointer: number;
  target: MacWindowFrame;
  buttons: number;
}

interface ClickRecord {
  button: number;
  x: number;
  y: number;
  count: number;
  time: number;
}

interface MoveEntry {
  fields: Record<string, unknown>;
}

interface WheelEntry {
  target: MacWindowFrame;
  at: { x: number; y: number };
  deltaY: number;
  deltaX: number;
}

const identity = (frame: MacWindowFrame | null | undefined): string | null | undefined =>
  frame && `${frame.pid}:${frame.window}:${frame.geometry || ""}`;

const modifiers = (keys: Set<string>) => ({
  shift: keys.has("ShiftLeft") || keys.has("ShiftRight"),
  control: keys.has("ControlLeft") || keys.has("ControlRight"),
  alt: keys.has("AltLeft") || keys.has("AltRight"),
  command: keys.has("MetaLeft") || keys.has("MetaRight"),
});

export function createMacWindowInput({
  element,
  frame,
  active,
  request,
  onError,
  eventWindow = window,
}: MacWindowInputOptions): MacWindowInputController {
  let keyboard: MacWindowKeyboardTarget | null | undefined;
  let disposed = false;
  let queued: Promise<unknown> | undefined;
  let pending = 0;
  let move: MoveEntry | undefined;
  let wheel: WheelEntry | undefined;
  let drag: DragState | undefined;
  let lastClick: ClickRecord | undefined;
  const keys = new Set<string>();
  const listeners: Array<() => void> = [];

  const run = <T>(action: () => Promise<T> | T): Promise<T> => {
    if (disposed) return Promise.reject(new Error("窗口输入连接已关闭"));
    if (pending >= 128) return Promise.reject(new Error("窗口输入等待过多，请重新连接"));
    pending++;
    const result = (queued || Promise.resolve()).then(async () => {
      if (disposed) throw new Error("窗口输入连接已关闭");
      try {
        return await action();
      } catch (error) {
        keys.clear();
        await request("input-reset").catch(() => {});
        throw error;
      }
    });
    queued = result;
    const finish = () => {
      pending--;
      if (queued === result) queued = undefined;
    };
    result.then(finish, finish);
    return result;
  };

  const valid = (target: MacWindowFrame | null | undefined): boolean =>
    !disposed && active() && identity(target) === identity(frame());

  const send = <T = unknown>(
    action: string,
    fields: Record<string, unknown> = {},
    target: MacWindowFrame | null | undefined = frame(),
  ): Promise<T> =>
    run(() => {
      if (!target || !valid(target)) throw new Error("输入窗口已变化，请重新操作");
      return request(action, { ...target, ...fields }) as Promise<T>;
    });

  const report = (promise: Promise<unknown>): void => {
    void promise.catch((error: unknown) => {
      if (!disposed) {
        onError(error instanceof Error ? error.message : String(error));
      }
    });
  };

  const on = (
    target: EventTarget,
    name: string,
    callback: (event: Event) => void,
    options?: AddEventListenerOptions | boolean,
  ) => {
    target.addEventListener(name, callback, options);
    listeners.push(() => target.removeEventListener(name, callback, options));
  };

  const point = (event: MouseEvent) => {
    const box = element.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1 - Number.EPSILON, (event.clientX - box.left) / box.width)),
      y: Math.max(0, Math.min(1 - Number.EPSILON, (event.clientY - box.top) / box.height)),
    };
  };

  const focus = () => {
    keyboard?.focus({ preventScroll: true });
  };

  const key = (
    symbol: number,
    code: string,
    down: boolean,
    target: MacWindowFrame | null | undefined,
  ): Promise<unknown> => {
    if (!target || !valid(target)) throw new Error("输入窗口已变化，请重新操作");
    if (down) keys.add(code);
    else keys.delete(code);
    const character = symbol >= 0x01000000 ? symbol & 0x00ffffff : symbol;
    const name = character >= 32 && character < 0xff00 ? String.fromCodePoint(character) : code;
    return request("key", { ...target, code, key: name, down, ...modifiers(keys) });
  };

  on(element, "pointerdown", (rawEvent) => {
    const event = rawEvent as PointerEvent;
    const currentFrame = frame();
    if (!active() || !currentFrame || ![0, 1, 2].includes(event.button)) return;
    if (drag && drag.pointer !== event.pointerId) return;
    event.preventDefault();
    focus();
    move = undefined;
    const now = event.timeStamp;
    const nearby =
      lastClick &&
      lastClick.button === event.button &&
      now - lastClick.time < 500 &&
      Math.abs(lastClick.x - event.clientX) < 4 &&
      Math.abs(lastClick.y - event.clientY) < 4;
    const clicks = Math.min(3, event.detail || (nearby && lastClick ? lastClick.count + 1 : 1));
    lastClick = {
      button: event.button,
      x: event.clientX,
      y: event.clientY,
      count: clicks,
      time: now,
    };
    drag ||= { pointer: event.pointerId, target: { ...currentFrame }, buttons: 0 };
    drag.buttons = event.buttons;
    element.setPointerCapture(event.pointerId);
    report(
      send(
        "pointer",
        {
          phase: "down",
          button: event.button,
          buttons: event.buttons,
          clicks,
          ...point(event),
          shift: event.shiftKey,
          control: event.ctrlKey,
          alt: event.altKey,
          command: event.metaKey,
        },
        drag.target,
      ),
    );
  });

  on(element, "pointermove", (rawEvent) => {
    const event = rawEvent as PointerEvent;
    const currentFrame = frame();
    if (!active() || !currentFrame || (drag && drag.pointer !== event.pointerId)) return;
    const target = drag?.target || { ...currentFrame };
    const fields = {
      phase: "move",
      buttons: event.buttons,
      ...point(event),
      shift: event.shiftKey,
      control: event.ctrlKey,
      alt: event.altKey,
      command: event.metaKey,
    };
    if (move) {
      move.fields = fields;
      return;
    }
    const entry: MoveEntry = { fields };
    move = entry;
    report(
      run(() => {
        if (move === entry) move = undefined;
        if (!valid(target)) throw new Error("输入窗口已变化，请重新操作");
        return request("pointer", { ...target, ...entry.fields });
      }),
    );
  });

  on(element, "pointerup", (rawEvent) => {
    const event = rawEvent as PointerEvent;
    if (!drag || drag.pointer !== event.pointerId) return;
    event.preventDefault();
    move = undefined;
    const target = drag.target;
    drag.buttons = event.buttons;
    if (!event.buttons) {
      drag = undefined;
      if (element.hasPointerCapture(event.pointerId)) {
        element.releasePointerCapture(event.pointerId);
      }
    }
    report(
      send(
        "pointer",
        {
          phase: "up",
          button: event.button,
          buttons: event.buttons,
          clicks: lastClick?.count || 1,
          ...point(event),
          shift: event.shiftKey,
          control: event.ctrlKey,
          alt: event.altKey,
          command: event.metaKey,
        },
        target,
      ),
    );
  });

  const reset = () => {
    if (disposed) return;
    move = undefined;
    wheel = undefined;
    keys.clear();
    const hadInput = Boolean(drag || keyboard);
    const pointer = drag?.pointer;
    drag = undefined;
    if (pointer !== undefined && element.hasPointerCapture(pointer)) {
      element.releasePointerCapture(pointer);
    }
    if (hadInput) {
      report(
        run(() => {
          keys.clear();
          return request("input-reset");
        }),
      );
    }
  };

  on(element, "pointercancel", reset);
  on(element, "lostpointercapture", () => {
    if (drag) reset();
  });
  on(element, "contextmenu", (event) => event.preventDefault());

  // A trackpad emits dozens of wheel events per second, while each request
  // waits for the guest. Merge the ones still queued into a single scroll so
  // the page follows the gesture instead of replaying a backlog afterwards.
  const clamp = (value: number) => Math.max(-1200, Math.min(1200, value));
  const scroll = (
    target: MacWindowFrame,
    at: { x: number; y: number },
    deltaY: number,
    deltaX: number,
  ) => {
    if (wheel && identity(wheel.target) === identity(target)) {
      Object.assign(wheel, {
        at,
        deltaY: wheel.deltaY + deltaY,
        deltaX: wheel.deltaX + deltaX,
      });
      return;
    }
    const entry: WheelEntry = { target, at, deltaY, deltaX };
    wheel = entry;
    report(
      run(() => {
        if (wheel === entry) wheel = undefined;
        if (!valid(entry.target)) throw new Error("输入窗口已变化，请重新操作");
        const delta = clamp(entry.deltaY);
        const clampedX = clamp(entry.deltaX);
        // A merged gesture beyond one request's limit continues in the next one.
        if (entry.deltaY !== delta || entry.deltaX !== clampedX) {
          scroll(entry.target, entry.at, entry.deltaY - delta, entry.deltaX - clampedX);
        }
        return request("scroll", { ...entry.target, ...entry.at, delta, deltaX: clampedX });
      }),
    );
  };

  on(
    element,
    "wheel",
    (rawEvent) => {
      const event = rawEvent as WheelEvent;
      const currentFrame = frame();
      if (!active() || !currentFrame) return;
      event.preventDefault();
      scroll({ ...currentFrame }, point(event), event.deltaY, event.deltaX);
    },
    { passive: false },
  );
  on(eventWindow, "blur", reset);

  return {
    events: new EventTarget(),
    run,
    send,
    valid,
    target: () => {
      const currentFrame = frame();
      return currentFrame ? { ...currentFrame } : currentFrame;
    },
    setKeyboardTarget(target) {
      keyboard = target;
      keyboard?.classList.add("mac-claude-typing");
    },
    focus,
    pasteText: (text) => send("text", { text }),
    sendKey(symbol, code, down) {
      const currentFrame = frame();
      const target = currentFrame ? { ...currentFrame } : currentFrame;
      report(run(() => key(symbol, code, down, target)));
    },
    runKeyAction<T = unknown>(
      action: (
        sendKey: (symbol: number, code: string, down: boolean) => Promise<unknown>,
      ) => Promise<T> | T,
    ) {
      const currentFrame = frame();
      const target = currentFrame ? { ...currentFrame } : currentFrame;
      return run(() => action((symbol, code, down) => key(symbol, code, down, target)));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      move = undefined;
      wheel = undefined;
      keys.clear();
      drag = undefined;
      void request("input-reset").catch(() => {});
      for (const remove of listeners) remove();
      keyboard = undefined;
    },
  };
}
