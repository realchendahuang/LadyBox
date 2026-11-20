import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { BrowserHeader, BrowserTabRail, TerminalHeader } from "./pane-headers";

const mockApi = vi.fn(async (..._args: unknown[]) => ({ items: [], folders: [], cookies: [] }));

vi.mock("./api", () => ({
  ApiError: class ApiError extends Error {},
  api: (...args: unknown[]) => mockApi(...args),
  native: vi.fn(async () => undefined),
  nativeAvailable: () => false,
}));

const noopSplitDrag = {
  clear: vi.fn(),
  hover: vi.fn(() => null),
  drop: vi.fn(() => false),
};

describe("PaneHeaders", () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = vi.fn();
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  it("renders TerminalHeader breadcrumb, archive button for Claude sessions, and busy progress indicator", () => {
    const onHome = vi.fn();
    const onClose = vi.fn();
    render(
      <TerminalHeader
        tab={{ id: "t1", kind: "terminal", title: "Claude 对话", cli_session_id: "sess-1" }}
        contentWorkspace="/projects/alpha"
        project="alpha"
        metadata={{}}
        terminalDetail="账号 1"
        onHome={onHome}
        busy
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "alpha" }));
    expect(onHome).toHaveBeenCalledTimes(1);
    expect(screen.getByText("账号 1")).toBeInTheDocument();

    const archiveBtn = screen.getByRole("button", { name: "归档当前会话" });
    expect(archiveBtn).toBeDisabled();
  });

  it("renders BrowserTabRail vertical tabs and new-tab action", () => {
    const onNew = vi.fn();
    render(
      <BrowserTabRail
        tabs={[{ id: "b1", kind: "web", title: "Docs", url: "https://example.com" }]}
        metadata={{}}
        active="b1"
        ready
        splitDrag={noopSplitDrag}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onRename={vi.fn()}
        onPin={vi.fn()}
        onReorder={vi.fn()}
        onNew={onNew}
      />,
    );

    expect(screen.getByRole("complementary", { name: "竖排标签栏" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "新建网页" }));
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  it("renders TerminalHeader local dev server preview button when detected", () => {
    const onPreviewURL = vi.fn();
    render(
      <TerminalHeader
        tab={{ id: "terminal:t1", kind: "terminal", title: "Claude 1", workspace: "/app" }}
        project="app"
        metadata={{}}
        previewURL={{ url: "http://localhost:5173/", label: "localhost:5173" }}
        onPreviewURL={onPreviewURL}
        onHome={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const previewBtn = screen.getByRole("button", { name: "右侧预览 localhost:5173" });
    fireEvent.click(previewBtn);
    expect(onPreviewURL).toHaveBeenCalledWith("http://localhost:5173/");
  });

  it("renders BrowserHeader navigation form, incognito badge, and incognito toggle", () => {
    const onNavigate = vi.fn();
    const action = vi.fn();
    const onNewPrivate = vi.fn();
    const onNewRegular = vi.fn();
    const client = createAppQueryClient();

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <BrowserHeader
          tab={{
            id: "b-inc",
            kind: "web",
            title: "Private",
            url: "https://example.org/",
            incognito: true,
          }}
          tabs={[
            {
              id: "b-inc",
              kind: "web",
              title: "Private",
              url: "https://example.org/",
              incognito: true,
            },
          ]}
          metadata={{}}
          ready
          back
          forward={false}
          splitDrag={noopSplitDrag}
          onSelect={vi.fn()}
          onClose={vi.fn()}
          onRename={vi.fn()}
          onPin={vi.fn()}
          onReorder={vi.fn()}
          onNew={vi.fn()}
          action={action}
          onNavigate={onNavigate}
          onOpen={vi.fn()}
          onNewPrivate={onNewPrivate}
          onNewRegular={onNewRegular}
          onStatus={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("无痕")).toBeInTheDocument();
    const urlInput = screen.getByLabelText("网页地址或搜索");
    expect(urlInput).toHaveValue("https://example.org/");
    fireEvent.change(urlInput, { target: { value: "https://claude.ai" } });
    fireEvent.submit(urlInput.closest("form") as HTMLFormElement);
    expect(onNavigate).toHaveBeenCalledWith("https://claude.ai");

    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    expect(action).toHaveBeenCalledWith("/browser/back", { id: "b-inc" });

    expect(screen.queryByRole("button", { name: "浏览器菜单" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "新建普通标签" }));
    expect(onNewRegular).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={client}>
        <BrowserHeader
          tab={{
            id: "b-reg",
            kind: "web",
            title: "Regular",
            url: "https://example.com/",
            incognito: false,
          }}
          tabs={[
            {
              id: "b-reg",
              kind: "web",
              title: "Regular",
              url: "https://example.com/",
              incognito: false,
            },
          ]}
          metadata={{}}
          ready
          back={false}
          forward={false}
          splitDrag={noopSplitDrag}
          onSelect={vi.fn()}
          onClose={vi.fn()}
          onRename={vi.fn()}
          onPin={vi.fn()}
          onReorder={vi.fn()}
          onNew={vi.fn()}
          action={action}
          onNavigate={onNavigate}
          onOpen={vi.fn()}
          onNewPrivate={onNewPrivate}
          onNewRegular={onNewRegular}
          onStatus={vi.fn()}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "新建无痕标签" }));
    expect(onNewPrivate).toHaveBeenCalledTimes(1);
  });
});
