import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalView } from "./TerminalView";

const mockApi = vi.fn();
const loadedWebLinksAddons: Array<{
  handler: (event: unknown, uri: string) => void;
  options?: { urlRegex?: RegExp };
}> = [];
let lastLinkHandler: { activate: (event: unknown, uri: string) => void } | undefined;

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit = vi.fn();
  },
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class MockWebLinksAddon {
    constructor(
      public handler: (event: unknown, uri: string) => void,
      public options?: { urlRegex?: RegExp },
    ) {
      loadedWebLinksAddons.push({ handler, options });
    }
  },
}));

vi.mock("../../../.generated/xterm.mjs", () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    modes = { mouseTrackingMode: "none", bracketedPasteMode: false };
    buffer = {
      active: {
        viewportY: 0,
        getLine: () => ({ translateToString: () => "" }),
      },
    };
    parser = {
      registerOscHandler: () => ({ dispose: vi.fn() }),
    };

    constructor(opts: { linkHandler?: { activate: (event: unknown, uri: string) => void } }) {
      lastLinkHandler = opts.linkHandler;
    }

    loadAddon = vi.fn();
    open = vi.fn();
    focus = vi.fn();
    write = vi.fn();
    refresh = vi.fn();
    onRender = () => ({ dispose: vi.fn() });
    onData = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    getSelection = () => "";
    selectAll = vi.fn();
    paste = vi.fn();
    dispose = vi.fn();
  },
}));

vi.mock("../../api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  nativeAvailable: () => false,
  writeClipboard: vi.fn(async () => undefined),
}));

vi.mock("../../appearance", () => ({
  useAppearance: () => ({
    appearance: { codeFontSize: 13, reducedMotion: "off" },
    theme: {
      fonts: { code: "JetBrains Mono" },
      surface: "#faf9f5",
      ink: "#141413",
      accent: "#c6613f",
    },
    variant: "light",
  }),
}));

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  readyState = 1;
  binaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn();
}

describe("TerminalView link routing & WebLinksAddon deduplication", () => {
  const OriginalWebSocket = globalThis.WebSocket;
  const OriginalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    loadedWebLinksAddons.length = 0;
    lastLinkHandler = undefined;
    mockApi.mockReset();
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.ResizeObserver = class {
      observe = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    globalThis.WebSocket = OriginalWebSocket;
    globalThis.ResizeObserver = OriginalResizeObserver;
  });

  it("registers a single WebLinksAddon and separates normal web links from Claude login links", async () => {
    mockApi.mockImplementation(async (path: string, body?: { url?: string }) => {
      if (path === "/browser/new") {
        return { id: "web-tab-1", kind: "web", url: body?.url, title: "Docs", incognito: false };
      }
      if (path === "/terminals/term-1/login-link") {
        return { id: "login-tab-1" };
      }
      return {};
    });

    const onLoginTab = vi.fn();
    const onOpenBrowserTab = vi.fn();
    const onStatus = vi.fn();

    render(
      <TerminalView
        session={{ id: "term-1", kind: "terminal" }}
        visible
        focused
        onStatus={onStatus}
        onLoginTab={onLoginTab}
        onOpenBrowserTab={onOpenBrowserTab}
      />,
    );

    // Exactly one deduplicated WebLinksAddon should be loaded.
    expect(loadedWebLinksAddons).toHaveLength(1);
    const addon = loadedWebLinksAddons[0];
    expect(addon?.options?.urlRegex).toBeInstanceOf(RegExp);

    // Regular HTTP(S) URL opens via onOpenBrowserTab (NOT onLoginTab).
    addon?.handler({}, "https://example.com/guide");
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/browser/new", { url: "https://example.com/guide" });
      expect(onOpenBrowserTab).toHaveBeenCalledWith({
        id: "web-tab-1",
        kind: "web",
        url: "https://example.com/guide",
        title: "Docs",
        incognito: false,
      });
    });
    expect(onLoginTab).not.toHaveBeenCalled();

    // Claude OAuth link routes through /terminals/{id}/login-link and onLoginTab.
    const oauthUrl = "https://claude.ai/oauth/authorize?client_id=abc&state=xyz";
    expect(addon?.options?.urlRegex?.test(oauthUrl)).toBe(true);
    lastLinkHandler?.activate({}, oauthUrl);
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/terminals/term-1/login-link", { url: oauthUrl });
      expect(onLoginTab).toHaveBeenCalledWith({ id: "login-tab-1" });
    });
  });
});
