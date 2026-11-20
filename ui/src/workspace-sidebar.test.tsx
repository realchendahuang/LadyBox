import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { useWorkbenchStore } from "./stores";
import { WorkspaceSidebar, type WorkspaceSidebarProps } from "./workspace-sidebar";

vi.mock("./api", () => ({
  api: vi.fn(async () => ({ hosts: [], mode: "local", connection_id: "c1" })),
  native: vi.fn(async () => undefined),
  nativeAvailable: () => false,
}));

function buildSidebarProps(overrides: Partial<WorkspaceSidebarProps> = {}): WorkspaceSidebarProps {
  return {
    workspace: "/projects/alpha",
    guestSystem: "debian-12",
    projects: ["/projects/alpha"],
    projectGroups: [
      {
        workspace: "/projects/alpha",
        name: "alpha",
        folders: ["/projects/alpha", "/projects/beta"],
      },
    ],
    tabs: [
      { id: "t1", kind: "terminal", workspace: "/projects/alpha", title: "Shell 1" },
      { id: "b1", kind: "web", title: "Docs", url: "https://example.com" },
    ],
    sessions: [],
    saved: {},
    active: "t1",
    home: false,
    busy: false,
    ready: true,
    running: true,
    runtimeLabel: "运行中",
    network: { mode: "open" },
    onHome: vi.fn(),
    onOpenProject: vi.fn(),
    onProjectSelect: vi.fn(),
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onRename: vi.fn(),
    onPin: vi.fn(),
    onSessionOpen: vi.fn(),
    onSessionArchive: vi.fn(),
    onSessionPin: vi.fn(),
    onSessionRename: vi.fn(),
    onSessionReorder: vi.fn(),
    splitDrag: {
      clear: vi.fn(),
      hover: vi.fn(() => null),
      drop: vi.fn(() => false),
    },
    onNewTerminal: vi.fn(),
    terminalMenuAt: () => null,
    onBrowser: vi.fn(),
    onTailscale: vi.fn(),
    onClaudeAccounts: vi.fn(),
    onClaudeWeb: vi.fn(),
    onClaudeDesktop: vi.fn(),
    onEditor: vi.fn(),
    onSettings: vi.fn(),
    onSafety: vi.fn(),
    onCollapse: vi.fn(),
    ...overrides,
  };
}

describe("WorkspaceSidebar", () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = vi.fn();
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    localStorage.clear();
  });

  it("renders navigation items, guest icon, health shield, and project session list", () => {
    const props = buildSidebarProps();
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <WorkspaceSidebar {...props} />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("img", { name: "客户机系统：Debian" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "工作台" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开浏览器" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开 Tailscale" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Claude Desktop" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Claude 账号管理" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "环境运行正常，网络检查通过" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "打开 Tailscale" }));
    expect(props.onTailscale).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    expect(props.onCollapse).toHaveBeenCalledTimes(1);
  });

  it("shows preview limit for long session lists and expands on toggle", () => {
    const sessions = Array.from({ length: 10 }, (_, idx) => ({
      id: `s-${idx + 1}`,
      workspace: "/projects/alpha",
      title: `会话 ${idx + 1}`,
    }));
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <WorkspaceSidebar {...buildSidebarProps({ sessions })} />
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("button", { name: "会话 10" })).toBeNull();
    const toggle = screen.getByRole("button", { name: "展开全部 (11)" });
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "会话 10" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "收起显示" })).toBeInTheDocument();
  });

  it("resizes width via keyboard separator and syncs localStorage and WorkbenchStore", () => {
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <WorkspaceSidebar {...buildSidebarProps()} />
      </QueryClientProvider>,
    );

    const splitter = screen.getByRole("separator", { name: "调整侧栏宽度" });
    expect(splitter).toHaveAttribute("aria-valuenow", "224");

    fireEvent.keyDown(splitter, { key: "ArrowRight" });
    expect(splitter).toHaveAttribute("aria-valuenow", "232");
    expect(useWorkbenchStore.getState().sidebarWidth).toBe(232);

    fireEvent.keyDown(splitter, { key: "Home" });
    expect(splitter).toHaveAttribute("aria-valuenow", "224");
  });

  it("renders session error banner and invokes retry callback", () => {
    const onSessionRefresh = vi.fn();
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <WorkspaceSidebar
          {...buildSidebarProps({
            sessionError: "读取失败",
            onSessionRefresh,
          })}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("读取失败");
    fireEvent.click(screen.getByRole("button", { name: "重新读取会话" }));
    expect(onSessionRefresh).toHaveBeenCalledTimes(1);
  });
});
