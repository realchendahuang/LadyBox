import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient, queryKeys } from "../api/query-client";
import type { UseAppUpdatesResult } from "../app-updates";
import type { ArmorReport } from "../features/safety/useArmorReport";
import type { EnvironmentResources } from "../resources";
import { useOverlayStore, useWorkbenchStore } from "../stores";
import { WorkbenchTopBar, type WorkbenchTopBarProps } from "./WorkbenchTopBar";

const mockDelay = vi.hoisted(() => ({ delayMs: null as number | null }));
const mockResources = vi.hoisted(() => ({ value: null as EnvironmentResources | null }));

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
  useBoxResources: () => mockResources.value,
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
    mockResources.value = null;
    useWorkbenchStore.getState().reset();
    useOverlayStore.getState().reset();
  });

  it("hides sidebar toggle while stopped, and renders brand button and sleeping pill with direct start action even without proxy", () => {
    const { props } = renderTopBar({ setupProxy: true });

    expect(screen.queryByRole("button", { name: /侧栏/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "LadyBox" }));
    expect(props.onBrandClick).toHaveBeenCalledTimes(1);

    const pill = screen.getByRole("button", { name: "环境状态：未启动" });
    expect(pill).toBeInTheDocument();
    expect(pill).not.toHaveClass("tone-glass-lens", "tone-glass-interactive");
    expect(pill.querySelector(".environment-shield")).toBeNull();
    expect(screen.queryByRole("button", { name: /隔离浏览器/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/延迟/)).not.toBeInTheDocument();

    fireEvent.click(pill);
    const controlCenter = screen.getByRole("dialog", { name: "LadyBox 控制中心" });
    expect(controlCenter).toBeInTheDocument();
    expect(controlCenter).toHaveClass("tone-glass-floating", "fixed");
    expect(document.querySelector("header.workbench-topbar")).toHaveClass("tone-glass-bar");
    expect(document.querySelector("header.workbench-topbar")?.contains(controlCenter)).toBe(false);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "LadyBox 控制中心" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(pill);

    fireEvent.click(pill);
    expect(screen.getByRole("dialog", { name: "LadyBox 控制中心" })).toBeInTheDocument();
    expect(screen.getAllByText("未启动").length).toBeGreaterThanOrEqual(2);
    const tzLabel = screen.getByText("Tokyo");
    expect(tzLabel).toBeInTheDocument();
    expect(tzLabel).toHaveAttribute("title", "Asia/Tokyo");

    fireEvent.click(screen.getByRole("button", { name: "启动" }));
    expect(props.onStart).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().settingsOpen).toBe(false);
    expect(screen.queryByRole("dialog", { name: "LadyBox 控制中心" })).not.toBeInTheDocument();
  });

  it("renders calm offline running status with single right-side pill and exposes offline quick actions inside Control Center", () => {
    const onOpenProviders = vi.fn();
    renderTopBar({
      running: true,
      setupProxy: true,
      runtimeLabel: "离线运行中",
      boxMood: "locked",
      network: { mode: "closed", label: "外网已关闭" },
      status: {
        ready: true,
        vm_running: true,
        workspace: "/workspace/demo",
        projects: ["/workspace/demo"],
        job: { running: false },
      },
      onOpenProviders,
    });

    const pill = screen.getByRole("button", { name: "环境状态：离线运行中" });
    expect(pill).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /隔离浏览器|分屏/ })).not.toBeInTheDocument();
    expect(document.querySelectorAll(".workbench-topbar-right > button")).toHaveLength(1);

    fireEvent.click(pill);
    expect(screen.getByRole("dialog", { name: "LadyBox 控制中心" })).toBeInTheDocument();
    expect(screen.getByText("已就绪")).toBeInTheDocument();
    expect(screen.getByText("离线模式")).toBeInTheDocument();

    // Offline quick actions replace the removed 3rd-layer workspace banner
    fireEvent.click(screen.getByRole("button", { name: "配置自定义供应商" }));
    expect(onOpenProviders).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "LadyBox 控制中心" })).not.toBeInTheDocument();

    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: "查看网络检查" }));
    expect(useOverlayStore.getState().safetyOpen).toBe(true);
    expect(useOverlayStore.getState().safetyTab).toBe("checks");
  });

  it("keeps topbar right zone to one minimal status pill while moving region, latency, split toggle, and actions into Control Center", () => {
    mockDelay.delayMs = 42;
    const onOpenCommandPalette = vi.fn();
    const { props } = renderTopBar({
      running: true,
      showSidebarToggle: true,
      showUnifiedTabs: true,
      activeProjectLabel: "demo",
      browserTabs: [
        { id: "tab-1", kind: "web", title: "Docs", url: "https://example.com" },
        { id: "tab-2", kind: "web", title: "Ref", url: "https://example.org" },
      ],
      runtimeLabel: "运行中",
      boxMood: "ready_idle",
      browserTabCount: 2,
      browserActive: false,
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
      onSelectWorkspace: vi.fn(),
      onSelectBrowserTab: vi.fn(),
      onNewBrowserTab: vi.fn(),
      onCloseBrowserTab: vi.fn(),
      onOpenCommandPalette,
    });

    // Workspace-only sidebar toggle
    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    expect(props.onToggleSidebar).toHaveBeenCalledTimes(1);

    // Normal state: right zone has strictly 1 button (minimal status pill) — no browser/split/⌘K/region/latency clutter
    expect(document.querySelectorAll(".workbench-topbar-right > button")).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: /收起分屏浏览器|分屏对照/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("topbar-command-palette")).not.toBeInTheDocument();

    const pill = screen.getByRole("button", { name: "环境状态：运行中" });
    expect(pill).not.toHaveClass("tone-glass-lens", "tone-glass-interactive");
    expect(pill.querySelector(".environment-shield")).toBeNull();
    expect(pill).toHaveTextContent("运行中");
    expect(pill).not.toHaveTextContent("日本");
    expect(pill).not.toHaveTextContent("42 ms");

    fireEvent.click(pill);
    expect(screen.getByRole("dialog", { name: "LadyBox 控制中心" })).toBeInTheDocument();
    expect(screen.getByText("主力 Max")).toBeInTheDocument();
    expect(screen.getByText("5h 24%")).toBeInTheDocument();
    expect(screen.getByText("203.0.113.10 · 日本 · 东京")).toBeInTheDocument();
    expect(screen.getByTestId("popover-latency")).toHaveTextContent("42 ms");

    // Toggle split browser directly from Control Center
    fireEvent.click(screen.getByRole("button", { name: "分屏对照" }));
    expect(props.onToggleBrowser).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "LadyBox 控制中心" })).not.toBeInTheDocument();

    // Open claude.ai shortcut from Control Center browser row
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: "claude.ai" }));
    expect(props.onOpenClaudeWeb).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "LadyBox 控制中心" })).not.toBeInTheDocument();

    // Open Claude accounts from Control Center
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: /Claude 账号/ }));
    expect(props.onOpenAccounts).toHaveBeenCalledTimes(1);

    // Open safety panel from popover -> lands directly on unified Safety Center checks tab
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: /网络安全/ }));
    expect(useOverlayStore.getState().safetyOpen).toBe(true);
    expect(useOverlayStore.getState().safetyTab).toBe("checks");
    expect(screen.queryByRole("dialog", { name: "LadyBox 控制中心" })).not.toBeInTheDocument();

    // Open command palette from Control Center
    fireEvent.click(pill);
    fireEvent.click(screen.getByTestId("control-center-command-palette"));
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "LadyBox 控制中心" })).not.toBeInTheDocument();

    // Reopen and navigate to full status page
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: "环境状态与分享" }));
    expect(useWorkbenchStore.getState().managementPage).toBe("box-status");

    // Reopen and stop environment
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(props.onStop).toHaveBeenCalledTimes(1);
  });

  it("reveals minimal single-icon split-collapse button in topbar only while in docked split browser mode", () => {
    const runningStatus = {
      ready: true,
      vm_running: true,
      workspace: "/workspace/demo",
      projects: ["/workspace/demo"],
      job: { running: false },
    };

    // 1. Full-stage browser mode -> no topbar browser button
    const { unmount: unmountFull } = renderTopBar({
      running: true,
      runtimeLabel: "运行中",
      network: { mode: "open", label: "安全放行" },
      status: runningStatus,
      browserActive: true,
      browserDisplayMode: "full",
    });
    expect(screen.queryByRole("button", { name: /分屏|隔离浏览器/ })).not.toBeInTheDocument();
    unmountFull();

    // 2. Docked split mode -> quiet single-icon collapse button appears
    const { props } = renderTopBar({
      running: true,
      runtimeLabel: "运行中",
      network: { mode: "open", label: "安全放行" },
      status: runningStatus,
      browserActive: true,
      browserDisplayMode: "docked",
    });
    const collapseBtn = screen.getByRole("button", { name: "收起分屏浏览器" });
    expect(collapseBtn).toHaveAttribute("aria-pressed", "true");
    expect(collapseBtn).toHaveTextContent("");
    expect(collapseBtn).toHaveClass("h-7", "w-7", "border-0", "bg-[var(--tone-bg-active)]");
    fireEvent.click(collapseBtn);
    expect(props.onToggleBrowser).toHaveBeenCalledTimes(1);
  });

  it("dismisses the Control Center popover on Escape key", () => {
    renderTopBar();

    const pill = screen.getByRole("button", { name: "环境状态：未启动" });
    fireEvent.click(pill);
    expect(screen.getByRole("dialog", { name: "LadyBox 控制中心" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "LadyBox 控制中心" })).not.toBeInTheDocument();
  });

  it("opens unified Safety Center on overview tab when clicking topbar status pill", () => {
    const client = createAppQueryClient();
    const armorReport: ArmorReport = {
      total_score: 72,
      max_achievable_score: 96,
      base_score: 60,
      base_max_score: 60,
      upgrade_score: 12,
      upgrade_max_score: 36,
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
          title: "显示与硬件环境拟真",
          description: "标准分辨率",
          earned_points: 0,
          max_points: 4,
          status: "available",
          evidence: "前往通用页",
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

    const safetyPill = screen.getByRole("button", { name: "安全状态：需处理" });
    expect(safetyPill).toHaveTextContent("需处理");
    expect(safetyPill).toHaveClass("bg-[var(--tone-danger-soft)]", "text-[var(--tone-danger-ink)]");
    expect(safetyPill).not.toHaveClass("tone-glass-lens");

    fireEvent.click(safetyPill);
    expect(useOverlayStore.getState().safetyOpen).toBe(true);
    expect(useOverlayStore.getState().safetyTab).toBe("overview");
  });

  it("displays active custom provider bridge status in topbar pill and Control Center row", () => {
    const onOpenProviders = vi.fn();
    renderTopBar({
      running: true,
      setupProxy: true,
      runtimeLabel: "离线运行中",
      boxMood: "locked",
      network: { mode: "closed", label: "外网已关闭" },
      status: {
        ready: true,
        vm_running: true,
        workspace: "/workspace/demo",
        projects: ["/workspace/demo"],
        job: { running: false },
      },
      providersState: {
        active_mode: "provider",
        active_provider_id: "prov-magpie",
        bridge_running: true,
        providers: [
          {
            id: "prov-magpie",
            name: "Magpie 本机路由",
            base_url: "http://127.0.0.1:3425",
            auth_mode: "auth_token",
            network_mode: "auto",
            target_kind: "host_loopback",
            has_api_key: false,
            default_model: "group/deepseek-v4.1-flash",
            disable_nonessential_traffic: true,
          },
        ],
        presets: [],
      },
      onOpenProviders,
    });

    const pill = screen.getByRole("button", { name: "环境状态：桥接运行中" });
    expect(pill).toBeInTheDocument();

    fireEvent.click(pill);
    expect(screen.getByText("自定义模型桥接运行中")).toBeInTheDocument();
    const providerRow = screen.getByRole("button", {
      name: /模型供应商.*Magpie 本机路由 · group\/deepseek-v4\.1-flash/,
    });
    expect(providerRow).toBeInTheDocument();
    fireEvent.click(providerRow);
    expect(onOpenProviders).toHaveBeenCalledTimes(1);
  });

  it("hides claude.ai shortcut in offline mode and moves focus into Control Center dialog with Tab trap", async () => {
    renderTopBar({
      running: true,
      setupProxy: true,
      runtimeLabel: "离线运行中",
      boxMood: "locked",
      network: { mode: "closed", label: "外网已关闭" },
      status: {
        ready: true,
        vm_running: true,
        workspace: "/workspace/demo",
        projects: ["/workspace/demo"],
        job: { running: false },
      },
    });

    const pill = screen.getByRole("button", { name: "环境状态：离线运行中" });
    fireEvent.click(pill);

    const dialog = screen.getByRole("dialog", { name: "LadyBox 控制中心" });
    expect(dialog).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "claude.ai" })).toBeNull();

    // Initial focus moves inside dialog on next animation frame
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Tab wraps within the dialog without escaping
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>("button:not(:disabled)"));
    const first = focusables[0];
    const last = focusables.at(-1);
    expect(first).toBeTruthy();
    expect(last).toBeTruthy();
    last?.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  it("hides non-danger safety pills from topbar while keeping them inside Control Center, and surfaces danger alerts in topbar", () => {
    const baseReport: ArmorReport = {
      total_score: 72,
      max_achievable_score: 72,
      base_score: 60,
      base_max_score: 60,
      upgrade_score: 12,
      upgrade_max_score: 12,
      tier: "hardened",
      summary_tag: "离线模式",
      platform_note: "",
      exit_ip: "",
      exit_country: "",
      exit_asn: "",
      exit_class: "",
      timezone: "Asia/Singapore",
      browser_language: "en-US",
      concurrent_sessions: 1,
      generated_at: "2026-11-30T00:00:00Z",
      base_modules: [
        {
          id: "airlock_protocol",
          layer: "base",
          title: "代理与协议隔离",
          description: "零直连",
          earned_points: 18,
          max_points: 18,
          status: "active",
          evidence: "已就位",
        },
      ],
      upgrade_modules: [],
      active_alerts: [],
    };

    // 1. Healthy (ok) -> hidden from topbar; reachable inside Control Center
    const okClient = createAppQueryClient();
    okClient.setQueryData(queryKeys.safety.armor(), baseReport);
    const { unmount: unmountOk } = render(
      <QueryClientProvider client={okClient}>
        <WorkbenchTopBar {...buildProps()} />
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("button", { name: /安全状态：/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "环境状态：未启动" }));
    expect(screen.getByText("已守护")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /网络安全/ }));
    expect(useOverlayStore.getState().safetyOpen).toBe(true);
    useOverlayStore.getState().reset();
    unmountOk();

    // 2. Pending verification (warning / 待实测) -> hidden from topbar; visible inside Control Center
    const pendingClient = createAppQueryClient();
    pendingClient.setQueryData(queryKeys.safety.armor(), {
      ...baseReport,
      tier: "ready",
      base_modules: [
        {
          id: "airlock_protocol",
          layer: "base",
          title: "代理与协议隔离",
          description: "零直连",
          earned_points: 0,
          max_points: 18,
          status: "available",
          evidence: "等待实测",
        },
      ],
    });
    const { unmount: unmountPending } = render(
      <QueryClientProvider client={pendingClient}>
        <WorkbenchTopBar {...buildProps()} />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button", { name: /安全状态：/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "环境状态：未启动" }));
    expect(screen.getByText("待实测")).toBeInTheDocument();
    unmountPending();

    // 3. Danger alert (外网已拦截) -> explicitly surfaces in topbar with soft danger fill
    const blockedClient = createAppQueryClient();
    blockedClient.setQueryData(queryKeys.safety.armor(), {
      ...baseReport,
      tier: "ready",
      block_hosting_asn: true,
      active_alerts: [
        {
          code: "hosting_exit_blocked",
          severity: "high",
          title: "当前机房出口已被拦截",
          detail: "已拦截",
        },
      ],
    });
    const { unmount: unmountBlocked } = render(
      <QueryClientProvider client={blockedClient}>
        <WorkbenchTopBar {...buildProps()} />
      </QueryClientProvider>,
    );
    const blockedBtn = screen.getByRole("button", { name: "安全状态：外网已拦截" });
    expect(blockedBtn).toHaveTextContent("外网已拦截");
    expect(blockedBtn).toHaveClass("bg-[var(--tone-danger-soft)]", "text-[var(--tone-danger-ink)]");
    unmountBlocked();

    // 4. Suggestion (idle / 1 项建议) -> hidden from topbar; visible inside Control Center
    const suggestionClient = createAppQueryClient();
    suggestionClient.setQueryData(queryKeys.safety.armor(), {
      ...baseReport,
      tier: "solid",
      upgrade_modules: [
        {
          id: "account_exit_escort",
          layer: "upgrade",
          title: "账号与出口协同防护",
          description: "绑定节点",
          earned_points: 4,
          max_points: 8,
          status: "partial",
          evidence: "建议绑定专属节点",
        },
      ],
    });
    render(
      <QueryClientProvider client={suggestionClient}>
        <WorkbenchTopBar {...buildProps()} />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button", { name: /安全状态：/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "环境状态：未启动" }));
    expect(screen.getByText("1 项建议")).toBeInTheDocument();
  });

  it("labels ballooned guest memory denominator as elastic pool with quota ceiling and omits label when fixed", () => {
    const gib = 1024 ** 3;
    mockResources.value = {
      running: true,
      configured_memory_bytes: 8 * gib,
      observation: {
        observed_at: "2026-11-30T00:00:00Z",
        cpu_percent: 12,
        guest: {
          total_bytes: 2.5 * gib,
          available_bytes: 1.4 * gib,
        },
      },
    };

    const { unmount } = renderTopBar({
      running: true,
      runtimeLabel: "离线运行中",
      setupProxy: true,
      status: {
        ready: true,
        vm_running: true,
        workspace: "/workspace/demo",
        projects: ["/workspace/demo"],
        job: { running: false },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "环境状态：离线运行中" }));
    expect(screen.getByText("1.1 GB / 2.5 GB 弹性池")).toBeInTheDocument();
    expect(screen.getByText("配额上限 8.0 GB")).toBeInTheDocument();
    unmount();

    mockResources.value = {
      running: true,
      configured_memory_bytes: 8 * gib,
      observation: {
        observed_at: "2026-11-30T00:00:00Z",
        cpu_percent: 25,
        guest: {
          total_bytes: 8 * gib,
          available_bytes: 6 * gib,
        },
      },
    };

    renderTopBar({
      running: true,
      runtimeLabel: "运行中",
      network: { mode: "open", label: "安全放行" },
      status: {
        ready: true,
        vm_running: true,
        workspace: "/workspace/demo",
        projects: ["/workspace/demo"],
        job: { running: false },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "环境状态：运行中" }));
    expect(screen.getByText("2.0 GB / 8.0 GB")).toBeInTheDocument();
    expect(screen.queryByText(/弹性池/)).not.toBeInTheDocument();
  });

  it("removes permanent ⌘K command pill from topbar and exposes 命令面板 ⌘K inside Control Center", () => {
    const onOpenCommandPalette = vi.fn();
    renderTopBar({
      running: true,
      runtimeLabel: "运行中",
      network: { mode: "open", label: "安全放行" },
      status: {
        ready: true,
        vm_running: true,
        workspace: "/workspace/demo",
        projects: ["/workspace/demo"],
        job: { running: false },
      },
      onOpenCommandPalette,
    });

    // No permanent search/⌘K pill in the topbar
    expect(screen.queryByTestId("topbar-command-palette")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /全局命令面板|命令面板/ })).not.toBeInTheDocument();

    // Accessible inside Control Center popover
    fireEvent.click(screen.getByRole("button", { name: "环境状态：运行中" }));
    const cmdBtn = screen.getByTestId("control-center-command-palette");
    expect(cmdBtn).toHaveTextContent("命令面板");
    expect(cmdBtn).toHaveTextContent("⌘K");
    fireEvent.click(cmdBtn);
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "LadyBox 控制中心" })).not.toBeInTheDocument();
  });

  it("shows restrained 6px safety dot on running pill only during danger/warning and routes Row 3 to overview", () => {
    const dangerClient = createAppQueryClient();
    dangerClient.setQueryData(queryKeys.safety.armor(), {
      total_score: 48,
      base_score: 40,
      base_max_score: 60,
      upgrade_score: 8,
      upgrade_max_score: 36,
      tier: "blocked",
      base_modules: [],
      upgrade_modules: [],
      active_alerts: [
        {
          code: "exit_ip_drifted",
          severity: "high",
          title: "运行中出口 IP 发生漂移",
          detail: "请检查节点",
          action_route: "proxy",
        },
      ],
    });

    // Stopped pill MUST NOT render topbar-safety-dot even with high alert
    const { rerender } = render(
      <QueryClientProvider client={dangerClient}>
        <WorkbenchTopBar {...buildProps({ running: false })} />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("topbar-safety-dot")).toBeNull();

    // Running pill renders single 6px dot and Control Center Row 3 opens overview
    rerender(
      <QueryClientProvider client={dangerClient}>
        <WorkbenchTopBar
          {...buildProps({
            running: true,
            runtimeLabel: "运行中",
            network: { mode: "open", label: "安全放行" },
            status: {
              ready: true,
              vm_running: true,
              workspace: "/workspace/demo",
              projects: ["/workspace/demo"],
              job: { running: false },
            },
          })}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("topbar-safety-dot")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "环境状态：运行中" }));
    fireEvent.click(screen.getByRole("button", { name: /网络安全/ }));
    expect(useOverlayStore.getState().safetyOpen).toBe(true);
    expect(useOverlayStore.getState().safetyTab).toBe("overview");
  });
});
