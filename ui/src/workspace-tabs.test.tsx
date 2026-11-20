import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type WorkspaceTabItem, WorkspaceTabs, type WorkspaceTabsProps } from "./workspace-tabs";

function buildProps(
  overrides: Partial<WorkspaceTabsProps<WorkspaceTabItem>> = {},
): WorkspaceTabsProps<WorkspaceTabItem> {
  return {
    tabs: [
      { id: "tab-1", kind: "web", title: "Home", url: "https://example.com" },
      { id: "tab-2", kind: "terminal", title: "Dev Shell", workspace: "/app" },
    ],
    saved: {},
    active: "tab-1",
    label: "工作区标签页",
    horizontal: true,
    busy: false,
    ready: true,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onRename: vi.fn(),
    onPin: vi.fn(),
    onReorder: vi.fn(),
    splitDrag: {
      clear: vi.fn(),
      hover: vi.fn(() => null),
      drop: vi.fn(() => false),
    },
    ...overrides,
  };
}

describe("WorkspaceTabs", () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = vi.fn();
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders horizontal tabs, keyboard navigation, all-tabs search popover, and context actions", () => {
    const props = buildProps();
    render(<WorkspaceTabs {...props} />);

    const tab1 = screen.getByRole("tab", { name: "Home" });
    const tab2 = screen.getByRole("tab", { name: "Dev Shell" });
    expect(tab1).toHaveAttribute("aria-selected", "true");
    expect(tab2).toHaveAttribute("aria-selected", "false");

    fireEvent.keyDown(tab1, { key: "ArrowRight" });
    expect(props.onSelect).toHaveBeenCalledWith("tab-2", false);

    // Search all tabs menu
    fireEvent.click(screen.getByRole("button", { name: "搜索标签页" }));
    const searchInput = screen.getByLabelText("搜索已打开的标签页");
    fireEvent.change(searchInput, { target: { value: "Dev" } });
    const allTabsDialog = screen.getByRole("dialog", { name: "搜索标签页" });
    expect(allTabsDialog).toBeInTheDocument();
    fireEvent.click(within(allTabsDialog).getByRole("button", { name: "Dev Shell" }));
    expect(props.onSelect).toHaveBeenCalledWith("tab-2");

    // Context menu rename/pin/close actions
    fireEvent.contextMenu(tab1);
    expect(screen.getByRole("menu", { name: "标签操作" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶标签" }));
    expect(props.onPin).toHaveBeenCalledWith("tab-1");
  });

  it("renders occupied history sessions, open errors, and supports Alt+ArrowUp reorder in sidebar mode", () => {
    const props = buildProps({
      horizontal: false,
      active: "tab-1",
      tabs: [
        {
          id: "tab-1",
          kind: "terminal",
          title: "Shell A",
          cli_session_id: "c1",
          claudeLabel: "主账号",
        },
        {
          id: "session:c2",
          kind: "terminal",
          title: "History B",
          cli_session_id: "c2",
          historySession: { id: "c2", workspace: "/app" },
          sessionRunningElsewhere: true,
          sessionClaudeDesktop: true,
        },
      ],
      sessionOpenError: { id: "c2", message: "会话正在其他进程运行" },
    });

    render(<WorkspaceTabs {...props} />);

    expect(screen.getByText("主账号")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("会话正在其他进程运行");
    expect(
      screen.getByRole("button", {
        name: "Claude Desktop 占用中，请先在 Claude Desktop 中退出此会话再接续",
      }),
    ).toBeInTheDocument();

    const firstRow = screen.getByRole("tab", { name: "Shell A · 主账号" });
    fireEvent.keyDown(firstRow, { key: "ArrowDown", altKey: true });
    expect(props.onReorder).toHaveBeenCalledWith("tab-1", "session:c2");
  });
});
