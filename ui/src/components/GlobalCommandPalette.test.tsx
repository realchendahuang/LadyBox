import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IdeProjectsSessionsResponse } from "../features/ide/useIdeWorkspace";
import { useNativeOverlayStore } from "../stores";
import { GlobalCommandPalette, type GlobalCommandPaletteProps } from "./GlobalCommandPalette";
import { ToneConfirmDialog } from "./tone";

function buildProps(overrides: Partial<GlobalCommandPaletteProps> = {}): GlobalCommandPaletteProps {
  const sessionsData: IdeProjectsSessionsResponse = {
    active_project: "/workspace/ladybox",
    updated_at: "2026-12-06T00:00:00Z",
    projects: [
      {
        workspace: "/workspace/ladybox",
        name: "ladybox",
        guest_folder: "/home/dev/Projects/ladybox",
        sessions: [
          {
            id: "sess-pin",
            title: "原始标题",
            custom_title: "置顶网关重构",
            updated_at: Math.floor(Date.now() / 1000) - 180,
            active: false,
            running: false,
            pinned: true,
            activity: "waiting_permission",
          } as IdeProjectsSessionsResponse["projects"][number]["sessions"][number],
          {
            id: "sess-run",
            title: "压测浏览器隔离",
            updated_at: Math.floor(Date.now() / 1000) - 20,
            active: true,
            running: true,
            activity: "running",
          } as IdeProjectsSessionsResponse["projects"][number]["sessions"][number],
        ],
      },
    ],
  };

  return {
    open: true,
    running: true,
    ready: true,
    busy: false,
    workspaceReady: true,
    ideLayoutMode: "pure",
    browserDrawerOpen: false,
    hostNativeBrowser: false,
    activeProject: "/workspace/ladybox",
    activeSessionId: "sess-run",
    projects: ["/workspace/ladybox", "/workspace/docs"],
    groups: [
      { workspace: "/workspace/ladybox", name: "ladybox", folders: ["/workspace/ladybox"] },
      { workspace: "/workspace/docs", name: "docs", folders: ["/workspace/docs"] },
    ],
    sessionsData,
    claudeAccounts: [
      {
        id: "acct-max",
        email: "max@example.com",
        label: "主力 Max",
        status: "ready",
        enabled: true,
        quota: {
          five_hour: { used_percentage: 22 },
          seven_day: { used_percentage: 40 },
        },
      },
    ],
    activeAccountId: "acct-max",
    providersState: {
      active_mode: "subscription",
      active_provider_id: "",
      bridge_running: false,
      providers: [
        {
          id: "prov-ds",
          name: "DeepSeek V4",
          base_url: "https://api.deepseek.com/anthropic",
          auth_mode: "auth_token",
          network_mode: "auto",
          target_kind: "cloud",
          has_api_key: true,
          default_model: "deepseek-chat",
          disable_nonessential_traffic: true,
        },
      ],
      presets: [],
    },
    activeMode: "subscription",
    activeProviderId: "",
    onClose: vi.fn(),
    onSelectProject: vi.fn(),
    onSelectSession: vi.fn(),
    onSwitchAccount: vi.fn(),
    onActivateProvider: vi.fn(),
    onNewConversation: vi.fn(),
    onToggleIdeMode: vi.fn(),
    onToggleTerminal: vi.fn(),
    onToggleBrowser: vi.fn(),
    onCaptureBrowserFeedback: vi.fn(),
    onToggleDiffDrawer: vi.fn(),
    onOpenHandoff: vi.fn(),
    onOpenProjectDialog: vi.fn(),
    onStartEnvironment: vi.fn(),
    onStopEnvironment: vi.fn(),
    onSelectSetting: vi.fn(),
    ...overrides,
  };
}

describe("GlobalCommandPalette", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useNativeOverlayStore.getState().reset();
  });

  it("focuses search input synchronously at 0ms, renders opaque results inside Liquid Glass shell, and displays session/account telemetry", () => {
    render(<GlobalCommandPalette {...buildProps()} />);

    const scrim = screen.getByTestId("global-command-palette-scrim");
    expect(scrim).toHaveClass("fixed", "inset-0", "flex", "items-start", "justify-center", "px-4");

    const dialog = screen.getByRole("dialog", { name: "全局命令面板" });
    expect(dialog).toHaveAttribute("data-tone-glass-surface", "true");
    expect(dialog).toHaveAttribute("data-tone-glass-tier", "floating");

    const listbox = screen.getByRole("listbox", { name: "命令结果" });
    expect(listbox.className).toContain("--tone-glass-nested-recessed-bg");

    const input = screen.getByRole("textbox", { name: "搜索全局命令" });
    expect(document.activeElement).toBe(input);

    // Pinned session + waiting_permission badge + running session
    expect(screen.getByText("置顶网关重构")).toBeInTheDocument();
    expect(screen.getByLabelText("已置顶")).toBeInTheDocument();
    expect(screen.getByText("待确认")).toBeInTheDocument();
    expect(screen.getByText("压测浏览器隔离")).toBeInTheDocument();

    // Official Claude account 5h / 7d remaining % (100 - 22 = 78%, 100 - 40 = 60%)
    expect(screen.getByText("主力 Max")).toBeInTheDocument();
    expect(screen.getByText("5h 余 78%")).toBeInTheDocument();
    expect(screen.getByText("7d 余 60%")).toBeInTheDocument();

    // Native overlay mask active while open
    expect(useNativeOverlayStore.getState().maskCount).toBeGreaterThan(0);
  });

  it("filters and executes sessions, accounts, providers, workspace actions, and settings while guarding CJK IME Enter", () => {
    const props = buildProps();
    render(<GlobalCommandPalette {...props} />);

    const input = screen.getByRole("textbox", { name: "搜索全局命令" });

    // 1. Search workspace action "上下文接力" -> IME composing Enter is ignored -> real Enter executes
    fireEvent.change(input, { target: { value: "上下文接力" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(props.onOpenHandoff).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onOpenHandoff).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    // 2. Search custom provider "DeepSeek" and execute 1-click switch
    fireEvent.change(input, { target: { value: "DeepSeek" } });
    fireEvent.click(screen.getByRole("option", { name: /DeepSeek V4/ }));
    expect(props.onActivateProvider).toHaveBeenCalledWith("prov-ds");

    // 3. Search shared settings catalog item "玻璃通透度" and jump directly to appearance.glassClarity
    fireEvent.change(input, { target: { value: "玻璃通透度" } });
    fireEvent.click(screen.getByRole("option", { name: /玻璃通透度/ }));
    expect(props.onSelectSetting).toHaveBeenCalledWith({
      section: "appearance",
      setting: "appearance.glassClarity",
    });

    // 4. Search Claude session across projects and select it
    fireEvent.change(input, { target: { value: "置顶网关" } });
    fireEvent.click(screen.getByRole("option", { name: /置顶网关重构/ }));
    expect(props.onSelectSession).toHaveBeenCalledWith("/workspace/ladybox", "sess-pin");
  });

  it("toggles closed on Mod+K or Escape without leaking keystrokes", () => {
    const props = buildProps();
    render(<GlobalCommandPalette {...props} />);

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(props.onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it("displays non-inverted open/collapse browser drawer labels matching browserDrawerOpen state", () => {
    const props = buildProps({ browserDrawerOpen: false });
    const { rerender } = render(<GlobalCommandPalette {...props} />);

    const input = screen.getByRole("textbox", { name: "搜索全局命令" });
    fireEvent.change(input, { target: { value: "内置浏览器" } });
    expect(screen.getByRole("option", { name: /打开内置浏览器/ })).toBeInTheDocument();
    expect(screen.queryByText("已展开")).toBeNull();

    rerender(<GlobalCommandPalette {...buildProps({ browserDrawerOpen: true })} />);
    expect(screen.getByRole("option", { name: /收起内置浏览器/ })).toBeInTheDocument();
    expect(screen.getByText("已展开")).toBeInTheDocument();
  });

  it("traps Tab and Shift+Tab keyboard focus inside the modal dialog", () => {
    render(
      <>
        <button type="button">background-trigger</button>
        <GlobalCommandPalette {...buildProps()} />
      </>,
    );

    const dialog = screen.getByRole("dialog", { name: "全局命令面板" });
    const input = screen.getByRole("textbox", { name: "搜索全局命令" });
    const options = dialog.querySelectorAll<HTMLButtonElement>('button[role="option"]');
    const lastOption = options[options.length - 1];
    expect(lastOption).toBeDefined();
    expect(document.activeElement).toBe(input);

    // Shift+Tab on first focusable wraps to the last option inside the dialog
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastOption);

    // Tab on last focusable wraps back to the search input
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(input);
  });

  it("defers Escape and cage-close-modal to topmost alertdialog and avoids double focus ring on search input", () => {
    const props = buildProps();
    const onConfirmClose = vi.fn();
    render(
      <>
        <GlobalCommandPalette {...props} />
        <ToneConfirmDialog
          open
          destructive
          title="顶层危险确认"
          message="确认执行？"
          onClose={onConfirmClose}
          onConfirm={vi.fn()}
        />
      </>,
    );

    // Search input delegates focus ring to its focus-within container (no duplicate .tone-focus ring)
    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索全局命令"]');
    expect(input).not.toBeNull();
    expect(input).not.toHaveClass("tone-focus");

    // Topmost alertdialog receives Escape and cage-close-modal without closing underlying GlobalCommandPalette
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onConfirmClose).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();

    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onConfirmClose).toHaveBeenCalledTimes(2);
    expect(props.onClose).not.toHaveBeenCalled();
  });
});
