import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "../../api/query-client";
import { ProxyConnectionsTab } from "../proxy/ProxyConnectionsTab";
import { ArmorCenterModal } from "./ArmorCenterModal";
import type { ArmorReport } from "./useArmorReport";

const sampleReport: ArmorReport = {
  total_score: 76,
  max_achievable_score: 98,
  base_score: 60,
  base_max_score: 60,
  upgrade_score: 16,
  upgrade_max_score: 38,
  tier: "ready",
  summary_tag: "JP机房 · Asia/Singapore",
  platform_note:
    "Apple Silicon 虚拟化框架（VZ）暂不支持自定义底层 SMBIOS 字段，本机真实安全评分上限为 98 分。",
  exit_ip: "198.51.100.10",
  exit_country: "JP",
  exit_asn: "AS14061 DigitalOcean",
  exit_class: "hosting",
  timezone: "Asia/Singapore",
  browser_language: "zh-CN",
  concurrent_sessions: 2,
  generated_at: "2026-11-24T05:00:00Z",
  base_modules: [
    {
      id: "airlock_protocol",
      layer: "base",
      title: "代理与协议隔离",
      description: "零直连",
      earned_points: 18,
      max_points: 18,
      status: "active",
      evidence: "强制代理转发，UDP 与 IPv6 链路实测阻断",
      action_route: "safety",
    },
  ],
  upgrade_modules: [
    {
      id: "display_hardware",
      layer: "upgrade",
      title: "浏览器与硬件高拟真",
      description: "标准分辨率",
      earned_points: 0,
      max_points: 6,
      status: "available",
      evidence: "开启锁定标准 1920×1080 分辨率可立即 +4 分",
      action_route: "settings",
      apply_action: "lock_standard_resolution",
      apply_label: "开启 1920×1080 锁定（+4分）",
    },
    {
      id: "exit_purity",
      layer: "upgrade",
      title: "出口 IP 纯净度",
      description: "原生与住宅",
      earned_points: 4,
      max_points: 12,
      status: "partial",
      evidence: "当前为机房段，更换住宅出口可再 +8 分",
      action_route: "proxy",
    },
  ],
  active_alerts: [
    {
      code: "hosting_exit_ip",
      severity: "warning",
      title: "当前出口属于机房/数据中心段",
      detail: "可在节点纯净度矩阵中筛选更优节点",
      action_route: "proxy",
    },
  ],
};

describe("ArmorCenterModal & Network Radar", () => {
  it("renders honest 98-max score, active alerts, upgrade cards, and route navigation", () => {
    const onNavigate = vi.fn();
    const onClose = vi.fn();
    const onRefresh = vi.fn();
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ArmorCenterModal
          report={sampleReport}
          onRefresh={onRefresh}
          onNavigate={onNavigate}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("76")).toBeInTheDocument();
    expect(screen.getByText("/ 98 分")).toBeInTheDocument();
    const scoreBar = screen.getByRole("progressbar", { name: "安全防护综合评分进度" });
    expect(scoreBar).toHaveAttribute("aria-valuenow", "76");
    expect(scoreBar).toHaveAttribute("aria-valuemax", "98");
    expect(screen.getByText("当前出口属于机房/数据中心段")).toBeInTheDocument();
    expect(screen.getByText("开启 1920×1080 锁定（+4分）")).toBeInTheDocument();
    // Dynamic upgrade denominator (98 - 60 = 38) instead of hardcoded / 40
    expect(screen.getByText("已获 +16 / 38 分")).toBeInTheDocument();
    // Both apply_action AND action_route render together without swallowing each other
    expect(screen.getByRole("button", { name: /前往通用与显示/ })).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: /前往节点体检/ })[0] as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith("proxy");
  });

  it("renders dynamic offline/local-provider scoring mode label and not_applicable modules cleanly", () => {
    const client = createAppQueryClient();
    const offlineReport: ArmorReport = {
      ...sampleReport,
      total_score: 52,
      max_achievable_score: 64,
      base_score: 46,
      base_max_score: 50,
      upgrade_score: 6,
      upgrade_max_score: 14,
      scoring_mode: "local_provider",
      mode_label: "自定义供应商模式",
      upgrade_modules: [
        {
          id: "exit_purity",
          layer: "upgrade",
          title: "出口 IP 纯净度",
          description: "原生与住宅",
          earned_points: 0,
          max_points: 0,
          status: "not_applicable",
          not_applicable: true,
          evidence: "当前使用自定义供应商，无需代理出口评分",
          action_route: "proxy",
        },
      ],
      active_alerts: [],
    };
    render(
      <QueryClientProvider client={client}>
        <ArmorCenterModal
          report={offlineReport}
          onRefresh={vi.fn()}
          onNavigate={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("自定义供应商模式")).toBeInTheDocument();
    expect(screen.getByText("46 / 50 分")).toBeInTheDocument();
    expect(screen.getByText("已获 +6 / 14 分")).toBeInTheDocument();
    expect(screen.getByText("当前模式不适用")).toBeInTheDocument();
  });

  it("keeps offline score summary and display_hardware card free of explanatory platform notes", () => {
    const client = createAppQueryClient();
    const offlineVzReport: ArmorReport = {
      ...sampleReport,
      total_score: 68,
      max_achievable_score: 72,
      base_score: 60,
      base_max_score: 60,
      upgrade_score: 8,
      upgrade_max_score: 12,
      scoring_mode: "offline",
      mode_label: "离线隔离模式",
      platform_note:
        "当前处于离线隔离模式（无外网出口且未登录官方订阅账号），已自动排除不适用的外网代理与账号绑定项，当前模式满分为 72 分（基础 60 + 进阶 12）。Apple Silicon 系统底层虚拟化不开放部分硬件标识自定义。",
      upgrade_modules: [
        {
          id: "display_hardware",
          layer: "upgrade",
          title: "显示与硬件环境拟真",
          description: "标准分辨率",
          earned_points: 0,
          max_points: 4,
          status: "available",
          evidence: "当前为窗口自适应清晰模式；开启「锁定标准 1920×1080 分辨率」可立即 +4 分",
          action_route: "settings",
          apply_action: "lock_standard_resolution",
          apply_label: "开启 1920×1080 锁定（+4 分）",
        },
      ],
      active_alerts: [],
    };

    render(
      <QueryClientProvider client={client}>
        <ArmorCenterModal
          report={offlineVzReport}
          onRefresh={vi.fn()}
          onNavigate={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("离线隔离模式")).toBeInTheDocument();
    expect(screen.queryByText(/当前处于离线隔离模式（无外网出口且未登录官方订阅账号）/)).toBeNull();
    expect(screen.queryByText(/附注：/)).toBeNull();
  });

  it("resolves granular general/region/projects routes for modules and alerts", () => {
    const onNavigate = vi.fn();
    const onClose = vi.fn();
    const client = createAppQueryClient();
    const routedReport: ArmorReport = {
      ...sampleReport,
      upgrade_modules: [
        {
          id: "display_hardware",
          layer: "upgrade",
          title: "浏览器与硬件高拟真",
          description: "标准分辨率",
          earned_points: 2,
          max_points: 6,
          status: "partial",
          evidence: "需前往通用页检查显示配置",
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
          evidence: "需前往语言与时区对齐",
          action_route: "settings",
        },
      ],
      active_alerts: [
        {
          code: "git_secret_leak",
          severity: "high",
          title: "已授权项目发现密钥泄露隐患",
          detail: "请前往项目授权检查",
          action_route: "projects",
        },
      ],
    };

    render(
      <QueryClientProvider client={client}>
        <ArmorCenterModal
          report={routedReport}
          onRefresh={vi.fn()}
          onNavigate={onNavigate}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /前往项目授权/ }));
    expect(onNavigate).toHaveBeenLastCalledWith("projects");

    fireEvent.click(screen.getByRole("button", { name: /前往通用与显示/ }));
    expect(onNavigate).toHaveBeenLastCalledWith("general");

    fireEvent.click(screen.getByRole("button", { name: /前往语言与时区/ }));
    expect(onNavigate).toHaveBeenLastCalledWith("region");
  });

  it("clusters Claude core, Auth/KYC, and Telemetry domains with EgressGate block counters", () => {
    render(
      <ProxyConnectionsTab
        rates={{ up: 1024, down: 2048 }}
        connections={{
          uploadTotal: 1000,
          downloadTotal: 5000,
          connections: [
            { id: "1", host: "claude.ai", port: "443", network: "tcp", upload: 100, download: 500 },
            {
              id: "2",
              host: "anthropic.auth0.com",
              port: "443",
              network: "tcp",
              upload: 50,
              download: 120,
            },
            {
              id: "3",
              host: "browser-intake-us5-datadoghq.com",
              port: "443",
              network: "tcp",
              upload: 30,
              download: 40,
            },
          ],
        }}
        status={
          {
            safety: {
              gate: {
                mode: "open",
                counters: { udp_denied: 7, ipv6_denied: 3, dns_denied: 1, tcp_denied: 0 },
              },
            },
          } as never
        }
      />,
    );

    expect(screen.getByText(/网络防泄露雷达/)).toBeInTheDocument();
    expect(screen.getByText(/UDP 7 · IPv6 3 · DNS 1 · 直连 \/ TCP 0/)).toBeInTheDocument();
    expect(screen.getByText("Claude 核心")).toBeInTheDocument();
    expect(screen.getByText("认证 / KYC")).toBeInTheDocument();
    expect(screen.getByText("遥测 / 风控")).toBeInTheDocument();
  });
});
