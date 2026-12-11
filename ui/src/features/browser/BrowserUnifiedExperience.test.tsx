import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "../../api/query-client";
import { WorkbenchTabStrip } from "../../components/WorkbenchTabStrip";
import { useIdeStore, useWorkbenchStore, useWorkspaceStore } from "../../stores";
import { BrowserSettingsSection } from "./BrowserSettingsSection";
import { BrowserSitePopover } from "./BrowserSitePopover";
import { BrowserStartPage } from "./BrowserStartPage";
import { BrowserTabFavicon, isSafeFaviconUrl } from "./BrowserTabFavicon";
import { BrowserToolbar } from "./BrowserToolbar";

const VALID_PNG_FAVICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const mockApi = vi.fn();

vi.mock("../../api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  writeClipboard: vi.fn(async () => {}),
  uploadFile: vi.fn(async () => ({})),
}));

describe("Unified browser experience (topbar tabs, start page, unified browser settings)", () => {
  afterEach(() => {
    mockApi.mockReset();
    useIdeStore.getState().reset();
    useWorkbenchStore.getState().reset();
    useWorkspaceStore.getState().reset();
  });

  it("renders unified workspace + browser tabs with real favicons, middle-click close, and context menu actions", () => {
    const onSelectWorkspace = vi.fn();
    const onSelectBrowserTab = vi.fn();
    const onNewBrowserTab = vi.fn();
    const onCloseBrowserTab = vi.fn();
    const onCloseOtherBrowserTabs = vi.fn();
    const onReloadBrowserTab = vi.fn();
    const onSetBrowserDisplayMode = vi.fn();
    const onCopyBrowserUrl = vi.fn();

    const tabs = [
      {
        id: "tab-claude",
        kind: "web" as const,
        title: "Claude",
        url: "https://claude.ai/",
        favicon: VALID_PNG_FAVICON,
      },
      {
        id: "tab-incognito",
        kind: "web" as const,
        title: "无痕测试",
        url: "https://example.org/",
        incognito: true,
      },
    ];

    render(
      <WorkbenchTabStrip
        projectLabel="LadyBox"
        browserTabs={tabs}
        activeBrowserTabId="tab-claude"
        browserActive
        browserDisplayMode="full"
        onSelectWorkspace={onSelectWorkspace}
        onSelectBrowserTab={onSelectBrowserTab}
        onNewBrowserTab={onNewBrowserTab}
        onCloseBrowserTab={onCloseBrowserTab}
        onCloseOtherBrowserTabs={onCloseOtherBrowserTabs}
        onReloadBrowserTab={onReloadBrowserTab}
        onSetBrowserDisplayMode={onSetBrowserDisplayMode}
        onCopyBrowserUrl={onCopyBrowserUrl}
      />,
    );

    const workspaceTab = screen.getByRole("tab", { name: "工作区 LadyBox" });
    expect(workspaceTab).toHaveAttribute("aria-selected", "false");
    fireEvent.click(workspaceTab);
    expect(onSelectWorkspace).toHaveBeenCalledTimes(1);

    const claudeTab = screen.getByRole("tab", { name: "Claude" });
    expect(claudeTab).toHaveAttribute("aria-selected", "true");
    expect(claudeTab.querySelector(`img[src="${VALID_PNG_FAVICON}"]`)).not.toBeNull();

    // Middle-click closes tab immediately
    const incognitoTab = screen.getByRole("tab", { name: "无痕测试" });
    fireEvent(
      incognitoTab,
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );
    expect(onCloseBrowserTab).toHaveBeenCalledWith(tabs[1]);

    // Right-click opens context menu with split/reload/copy/close-others
    fireEvent.contextMenu(claudeTab);
    fireEvent.click(screen.getByRole("menuitem", { name: "在右侧分屏打开" }));
    expect(onSetBrowserDisplayMode).toHaveBeenCalledWith("docked");
    expect(onSelectBrowserTab).toHaveBeenCalledWith("tab-claude");

    fireEvent.contextMenu(claudeTab);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制网址" }));
    expect(onCopyBrowserUrl).toHaveBeenCalledWith("https://claude.ai/");

    fireEvent.contextMenu(claudeTab);
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭其他标签页" }));
    expect(onCloseOtherBrowserTabs).toHaveBeenCalledWith("tab-claude");

    fireEvent.click(screen.getByRole("button", { name: "新建浏览器标签页" }));
    expect(onNewBrowserTab).toHaveBeenCalledTimes(1);
  });

  it("restricts BrowserTabFavicon strictly to base64 bitmap data:image/* URIs and rejects SVG, HTTP(S), and relative paths", () => {
    for (const allowed of [
      VALID_PNG_FAVICON,
      "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      "data:image/jpg;base64,/9j/4AAQSkZJRg==",
      "data:image/webp;base64,UklGRh4AAABXRUJQ",
      "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
      "data:image/x-icon;base64,AAABAAEAEBAAAA==",
      "data:image/vnd.microsoft.icon;base64,AAABAAEAEBAAAA==",
      "data:image/avif;base64,AAAAIGZ0eXBhdmlm",
    ]) {
      expect(isSafeFaviconUrl(allowed)).toBe(true);
    }

    for (const blocked of [
      "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+",
      "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
      "https://claude.ai/favicon.ico",
      "http://example.com/favicon.ico",
      "/favicon.ico",
      "./icon.png",
      "javascript:alert(1)",
      "",
    ]) {
      expect(isSafeFaviconUrl(blocked)).toBe(false);
    }

    const { container, rerender } = render(
      <BrowserTabFavicon
        tab={{
          url: "https://claude.ai/",
          favicon: "https://claude.ai/favicon.ico",
        }}
      />,
    );
    expect(container.querySelector("img")).toBeNull();

    rerender(
      <BrowserTabFavicon
        tab={{
          url: "https://claude.ai/",
          favicon: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
        }}
      />,
    );
    expect(container.querySelector("img")).toBeNull();

    rerender(
      <BrowserTabFavicon
        tab={{
          url: "https://claude.ai/",
          favicon: VALID_PNG_FAVICON,
        }}
      />,
    );
    expect(container.querySelector(`img[src="${VALID_PNG_FAVICON}"]`)).not.toBeNull();
  });

  it("queries session-level normal/private cookies cleanly without synthetic settings URLs and persists browser preferences", async () => {
    const cookieCalls: Array<Record<string, unknown>> = [];
    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === "/browser/info") return { product: "Chrome/134.0.0.0", hostEmbedded: true };
      if (path === "/browser/preferences" && !body) {
        return { browser_home_url: "https://www.bing.com/" };
      }
      if (path === "/browser/preferences" && body) {
        return { browser_home_url: String(body.browser_home_url) };
      }
      if (path === "/browser/cookies") {
        cookieCalls.push(body ?? {});
        return {
          total: 1,
          page: 0,
          cookies: [
            {
              key: "a".repeat(64),
              name: "session_id",
              domain: ".claude.ai",
              path: "/",
              size: 42,
              session: true,
              expires: -1,
              secure: true,
              httpOnly: true,
            },
          ],
        };
      }
      if (path === "/browser/extensions") {
        return { items: [] };
      }
      return {};
    });

    const onSaved = vi.fn();
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <BrowserSettingsSection
          currentHome="https://www.bing.com/"
          tabs={[]}
          ready
          onSaved={onSaved}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("session_id")).toBeInTheDocument();
      expect(screen.getAllByText("Chrome/134.0.0.0").length).toBeGreaterThan(0);
      expect(screen.getByText("已安装 0 个扩展")).toBeInTheDocument();
      expect(client.isFetching()).toBe(0);
    });

    // Regression guard: session-scoped cookie fetch MUST use __session__:normal and NEVER pass a synthetic ladybox://settings URL
    expect(cookieCalls[0]).toMatchObject({
      id: "__session__:normal",
      mode: "list",
      scope: "all",
    });
    expect(cookieCalls[0]).not.toHaveProperty("url");

    // Switching preferred display mode persists cleanly to ideStore
    fireEvent.click(screen.getByRole("button", { name: "分屏并排" }));
    expect(useIdeStore.getState().browserPreferredMode).toBe("docked");

    // Quick preset + save updates home URL
    fireEvent.click(screen.getByRole("button", { name: "Claude" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存地址" }));
    });
    expect(onSaved).toHaveBeenCalledWith({ browser_home_url: "https://claude.ai/" });
    expect(screen.getByText("已保存")).toBeInTheDocument();
  });

  it("renders calm BrowserStartPage and routes URL input & quick tiles", () => {
    const onNavigate = vi.fn();
    render(<BrowserStartPage onNavigate={onNavigate} />);

    fireEvent.click(screen.getByRole("button", { name: /GitHub/ }));
    expect(onNavigate).toHaveBeenCalledWith("https://github.com/");

    const input = screen.getByLabelText("搜索或输入网址");
    fireEvent.change(input, { target: { value: "http://localhost:5173" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(onNavigate).toHaveBeenCalledWith("http://localhost:5173");
  });

  it("closes BrowserSitePopover when cage-close-modal (Cmd+W) is dispatched", async () => {
    mockApi.mockResolvedValue({ total: 2, hostname: "claude.ai" });
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <BrowserSitePopover
          ready
          tab={{ id: "tab-site", kind: "web", url: "https://claude.ai/chats", title: "Claude" }}
        />
      </QueryClientProvider>,
    );

    const trigger = screen.getByRole("button", { name: "查看网站信息与隔离状态" });
    fireEvent.click(trigger);
    expect(await screen.findByRole("dialog", { name: "网站信息" })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("2 条")).toBeInTheDocument();
    });

    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(screen.queryByRole("dialog", { name: "网站信息" })).toBeNull();
  });

  it("keeps all BrowserToolbar actions borderless ghost while retaining a clean omnibox boundary", () => {
    const client = createAppQueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <BrowserToolbar
          tab={{ id: "tab-1", kind: "web", url: "https://claude.ai/", title: "Claude" }}
          address="https://claude.ai/"
          onAddressChange={vi.fn()}
          onSubmitAddress={vi.fn()}
          ready
          busy={false}
          loading={false}
          canGoBack
          canGoForward
          isOffline={false}
          nativeBrowser
          displayMode="docked"
          zoom={1.1}
          canCaptureFeedback
          capturingFeedback={false}
          onBack={vi.fn()}
          onForward={vi.fn()}
          onReload={vi.fn()}
          onStopLoading={vi.fn()}
          onCaptureFeedback={vi.fn()}
          onAdjustZoom={vi.fn()}
          onResetZoom={vi.fn()}
          onOpenFind={vi.fn()}
          onOpenDevTools={vi.fn()}
          onToggleDisplayMode={vi.fn()}
          onNewTab={vi.fn()}
          onNewIncognitoTab={vi.fn()}
          onOpenBrowserSettings={vi.fn()}
          onCloseDrawer={vi.fn()}
          onNotify={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const toolbar = container.querySelector(".navigation-row") as HTMLElement;
    const toneButtons = [...toolbar.querySelectorAll("button[data-tone-variant]")];
    expect(toneButtons.length).toBeGreaterThanOrEqual(7);
    for (const btn of toneButtons) {
      expect(btn).toHaveAttribute("data-tone-variant", "ghost");
    }
    expect(toolbar.querySelector("form")?.className).toContain(
      "border-[var(--tone-border-control)]",
    );
  });
});
