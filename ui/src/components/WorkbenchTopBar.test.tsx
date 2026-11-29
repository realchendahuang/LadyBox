import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient, queryKeys } from "../api/query-client";
import type { UseAppUpdatesResult } from "../app-updates";
import type { ArmorReport } from "../features/safety/useArmorReport";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import { WorkbenchTopBar, type WorkbenchTopBarProps } from "./WorkbenchTopBar";

const mockDelay = vi.hoisted(() => ({ delayMs: null as number | null }));

vi.mock("../appearance", () => ({
  useAppearance: () => ({ appearance: { reducedMotion: "off" } }),
}));

vi.mock("../app-updates", () => ({
  AppUpdateButton: () => null,
}));

vi.mock("../network-latency", () => ({
  NetworkLatency: () => <span data-testid="popover-latency">42 ms</span>,
  useNetworkLatency: () => ({
    sample: mockDelay.delayMs
      ? { label: `${mockDelay.delayMs} ms`, detail: "", delayMs: mockDelay.delayMs }
      : null,
    displaySample: mockDelay.delayMs
      ? { label: `${mockDelay.delayMs} ms`, detail: "", delayMs: mockDelay.delayMs }
      : null,
    delayMs: mockDelay.delayMs,
    isFetching: false,
    refresh: vi.fn(),
  }),
}));

vi.mock("../features/box-status/useBoxResources", () => ({
  useBoxResources: () => null,
}));

const idleUpdates: UseAppUpdatesResult = {
  state: { phase: "idle" },
  run: vi.fn(async () => undefined),
  available: false,
  startupFailure: "",
  coolingDown: false,
};

function buildProps(overrides: Partial<WorkbenchTopBarProps> = {}): WorkbenchTopBarProps {
  return {
    status: {
      ready: false,
      vm_running: false,
      workspace: "/workspace/demo",
      projects: ["/workspace/demo"],
      job: { running: false },
    },
    settings: {
      timezone: "Asia/Tokyo",
      auto_timezone: true,
    },
    proxy: null,
    running: false,
    busy: false,
    runtimeLabel: "已停止",
    network: { mode: "closed", label: "未放行" },
    boxMood: "sleeping",
    setupProxy: false,
    sidebarCollapsed: false,
    appUpdates: idleUpdates,
    browserTabCount: 0,
    browserActive: false,
    claudeAccounts: [],
    onToggleSidebar: vi.fn(),
    onBrandClick: vi.fn(),
    onToggleBrowser: vi.fn(),
    onOpenBrowser: vi.fn(),
    onOpenClaudeWeb: vi.fn(),
    onOpenAccounts: vi.fn(),
    onStart: vi.fn(async () => undefined),
    onStop: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderTopBar(overrides: Partial<WorkbenchTopBarProps> = {}) {
  const client = createAppQueryClient();
  const props = buildProps(overrides);
  const rendered = render(
    <QueryClientProvider client={client}>
      <WorkbenchTopBar {...props} />
    </QueryClientProvider>,
  );
  return { ...rendered, props };
}

describe("WorkbenchTopBar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDelay.delayMs = null;
    useWorkbenchStore.getState().reset();
    useOverlayStore.getState().reset();
  });

  it("renders sidebar toggle, brand button, and sleeping proxy-setup pill without empty latency placeholder", () => {
    const { props } = renderTopBar({ setupProxy: true });

    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    expect(props.onToggleSidebar).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "LadyBox" }));
    expect(props.onBrandClick).toHaveBeenCalledTimes(1);

    const pill = screen.getByRole("button", { name: "盒子状态：休眠 · 待配代理" });
    expect(pill).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /盒内浏览器/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/延迟/)).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Lady Box 环境" })).toBeInTheDocument();

    fireEvent.click(pill);
    expect(screen.getByRole("dialog", { name: "Lady Box 控制中心" })).toBeInTheDocument();
    expect(screen.getByText("配置代理并唤醒盒子后可用")).toBeInTheDocument();
    expect(screen.getByText("Asia/Tokyo · 自动")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "配代理" }));
    expect(useWorkbenchStore.getState().settingsOpen).toBe(true);
    expect(useWorkbenchStore.getState().settingsSection).toBe("network");
    expect(screen.queryByRole("dialog", { name: "Lady Box 控制中心" })).not.toBeInTheDocument();
  });

  it("renders runtime-only topbar browser button, healthy shield, region, live latency, and Control Center actions when running", () => {
    mockDelay.delayMs = 42;
    const { props } = renderTopBar({
      running: true,
      runtimeLabel: "运行中",
      boxMood: "ready_idle",
      browserTabCount: 2,
      browserActive: true,
      claudeAccounts: [
        {
          id: "acc-1",
          email: "dev@example.com",
          label: "主力 Max",
          enabled: true,
          status: "ready",
          quota: { five_hour: { used_percentage: 24 } },
        },
      ],
      network: { mode: "open", label: "安全放行" },
      status: {
        ready: true,
        vm_running: true,
        workspace: "/workspace/demo",
        projects: ["/workspace/demo"],
        location: { ip: "203.0.113.10", country: "日本", city: "东京" },
        job: { running: false },
      },
    });

    // Runtime-only topbar browser button with tab count badge
    const topbarBrowserBtn = screen.getByRole("button", { name: "盒内浏览器（2 个标签页）" });
    expect(topbarBrowserBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(topbarBrowserBtn);
    expect(props.onToggleBrowser).toHaveBeenCalledTimes(1);

    expect(screen.getByRole("img", { name: "环境运行正常，网络检查通过" })).toBeInTheDocument();
    const pill = screen.getByRole("button", { name: "盒子状态：运行中" });
    expect(pill).toHaveTextContent("日本");
    expect(pill).toHaveTextContent("42 ms");

    fireEvent.click(pill);
    expect(screen.getByRole("dialog", { name: "Lady Box 控制中心" })).toBeInTheDocument();
    expect(screen.getByText("已打开 2 个盒内网页")).toBeInTheDocument();
    expect(screen.getByText("主力 Max")).toBeInTheDocument();
    expect(screen.getByText("5h 24%")).toBeInTheDocument();
    expect(screen.getByText("203.0.113.10 · 日本 · 东京")).toBeInTheDocument();
    expect(screen.getByTestId("popover-latency")).toHaveTextContent("42 ms");

    // Open claude.ai shortcut from Control Center browser row
    fireEvent.click(screen.getByRole("button", { name: "claude.ai" }));
    expect(props.onOpenClaudeWeb).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Lady Box 控制中心" })).not.toBeInTheDocument();

    // Open Claude accounts from Control Center
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: /Claude 账号/ }));
    expect(props.onOpenAccounts).toHaveBeenCalledTimes(1);

    // Open safety panel from popover
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: /安检气闸/ }));
    expect(useOverlayStore.getState().safetyOpen).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Lady Box 控制中心" })).not.toBeInTheDocument();

    // Reopen and navigate to full Box Status page
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: "完整盒子看板与分享" }));
    expect(useWorkbenchStore.getState().managementPage).toBe("box-status");

    // Reopen and sleep box
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: "休眠" }));
    expect(props.onStop).toHaveBeenCalledTimes(1);
  });

  it("dismisses the Control Center popover on Escape key", () => {
    renderTopBar();

    const pill = screen.getByRole("button", { name: "盒子状态：休眠" });
    fireEvent.click(pill);
    expect(screen.getByRole("dialog", { name: "Lady Box 控制中心" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Lady Box 控制中心" })).not.toBeInTheDocument();
  });

  it("routes ArmorCenterModal projects/general/region actions to ProjectDialog and exact settings sections", () => {
    const client = createAppQueryClient();
    const armorReport: ArmorReport = {
      total_score: 72,
      max_achievable_score: 98,
      base_score: 60,
      upgrade_score: 12,
      tier: "ready",
      summary_tag: "测试",
      platform_note: "",
      exit_ip: "198.51.100.1",
      exit_country: "SG",
      exit_asn: "AS12345",
      exit_class: "clean",
      timezone: "Asia/Singapore",
      browser_language: "en-US",
      concurrent_sessions: 1,
      generated_at: "2026-11-28T00:00:00Z",
      base_modules: [],
      upgrade_modules: [
        {
          id: "display_hardware",
          layer: "upgrade",
          title: "浏览器与硬件高拟真",
          description: "标准分辨率",
          earned_points: 2,
          max_points: 6,
          status: "partial",
          evidence: "前往通用页",
          action_route: "settings",
        },
        {
          id: "timezone_locale",
          layer: "upgrade",
          title: "时区与地域一致",
          description: "时区与语言",
          earned_points: 4,
          max_points: 8,
          status: "partial",
          evidence: "前往时区页",
          action_route: "settings",
        },
      ],
      active_alerts: [
        {
          code: "git_secret_leak",
          severity: "high",
          title: "已授权项目发现密钥泄露隐患",
          detail: "前往项目授权",
          action_route: "projects",
        },
      ],
    };
    client.setQueryData(queryKeys.safety.armor(), armorReport);

    render(
      <QueryClientProvider client={client}>
        <WorkbenchTopBar {...buildProps()} />
      </QueryClientProvider>,
    );

    const armorBtn = screen.getByRole("button", { name: "防封护甲评分：72 分" });

    // projects -> opens ProjectDialog, NOT settings("resources")
    fireEvent.click(armorBtn);
    fireEvent.click(screen.getByRole("button", { name: /前往项目授权/ }));
    expect(useOverlayStore.getState().projectDialog).toEqual({ path: "" });
    expect(useWorkbenchStore.getState().settingsOpen).toBe(false);

    // display_hardware -> opens settings("general")
    fireEvent.click(armorBtn);
    fireEvent.click(screen.getByRole("button", { name: /前往通用与显示/ }));
    expect(useWorkbenchStore.getState().settingsOpen).toBe(true);
    expect(useWorkbenchStore.getState().settingsSection).toBe("general");

    // timezone_locale -> opens settings("region")
    fireEvent.click(armorBtn);
    fireEvent.click(screen.getByRole("button", { name: /前往语言与时区/ }));
    expect(useWorkbenchStore.getState().settingsSection).toBe("region");
  });
});
