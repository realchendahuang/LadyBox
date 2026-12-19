import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { apiClient } from "../../api";
import { createAppQueryClient } from "../../api/query-client";
import { ProxyConnectionsTab } from "../proxy/ProxyConnectionsTab";
import { ArmorCenterModal } from "./ArmorCenterModal";
import { isModuleCoveredByAlert, resolveSafetyTarget } from "./safetyHelpers";
import type { ArmorReport } from "./useArmorReport";

const sampleReport: ArmorReport = {
  total_score: 76,
  max_achievable_score: 96,
  base_score: 60,
  base_max_score: 60,
  upgrade_score: 16,
  upgrade_max_score: 36,
  tier: "ready",
  summary_tag: "JP 机房 · Asia/Singapore",
  platform_note: "",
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
      title: "显示与硬件环境拟真",
      description: "标准分辨率",
      earned_points: 0,
      max_points: 4,
      status: "available",
      evidence: "开启「锁定标准显示器分辨率（1920×1080）」减少窗口指纹差异",
      action_route: "settings",
      apply_action: "lock_standard_resolution",
      apply_label: "锁定 1920×1080 分辨率",
    },
    {
      id: "exit_purity",
      layer: "upgrade",
      title: "出口 IP 纯净度",
      description: "原生与住宅",
      earned_points: 4,
      max_points: 12,
      status: "partial",
      evidence: "当前为机房段，更换住宅出口更稳",
      action_route: "proxy",
    },
  ],
  active_alerts: [
    {
      code: "hosting_exit_ip",
      severity: "warning",
      title: "当前出口属于机房 / 数据中心段",
      detail: "可在「设置 → 网络与代理」中筛选更优节点",
      action_route: "proxy",
    },
  ],
};

describe("ArmorCenterModal (Safety Center Overview) & Network Radar", () => {
  it("renders score-free status overview, deduplicates alert-covered modules, and passes precision searchId targets", () => {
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

    // Zero gaming scores or score progress bars
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(/\/ 96 分/)).toBeNull();
    expect(screen.getByText("核心防线运行正常")).toBeInTheDocument();
    expect(screen.getByText("当前出口属于机房 / 数据中心段")).toBeInTheDocument();

    // exit_purity is already covered by hosting_exit_ip alert -> must NOT duplicate as a second card
    expect(screen.queryByText("出口 IP 纯净度")).toBeNull();

    // Uncovered upgrade card renders with both 1-click apply and precision settings jump
    expect(screen.getByText("锁定 1920×1080 分辨率")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "一键应用建议" })).toBeInTheDocument();
    expect(screen.getByText("已就位防线")).toBeInTheDocument();
    expect(screen.getByText("建议优化")).toBeInTheDocument();
    // Both the advisory warning alert and uncovered upgrade live inside the unified 建议优化 group
    const optGroup = screen.getByRole("region", { name: "建议优化" });
    expect(optGroup).toHaveTextContent("当前出口属于机房 / 数据中心段");
    expect(optGroup).toHaveTextContent("显示与硬件环境拟真");

    fireEvent.click(screen.getByRole("button", { name: /通用设置/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith("general", "general.lockStandardResolution");
  });

  it("makes guarded defense tiles expandable to inspect live evidence and disable reversible settings", async () => {
    const postSpy = vi.spyOn(apiClient, "POST").mockResolvedValue({
      data: {
        applied: true,
        message: "已关闭「锁定标准显示器分辨率（1920×1080）」",
        report: { ...sampleReport, lock_standard_resolution: false },
      },
      response: new Response(null, { status: 200 }),
    } as never);
    try {
      const onNavigate = vi.fn();
      const client = createAppQueryClient();
      const guardedReport: ArmorReport = {
        ...sampleReport,
        lock_standard_resolution: true,
        host_native_browser: false,
        upgrade_modules: [
          {
            id: "display_hardware",
            layer: "upgrade",
            title: "显示与硬件环境拟真",
            description: "标准分辨率",
            earned_points: 4,
            max_points: 4,
            status: "active",
            evidence: "已开启「锁定标准显示器分辨率（1920×1080）」（可在「设置 → 通用」随时关闭）",
            action_route: "settings",
          },
        ],
        active_alerts: [],
      };

      render(
        <QueryClientProvider client={client}>
          <ArmorCenterModal
            report={guardedReport}
            onRefresh={vi.fn()}
            onNavigate={onNavigate}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );

      expect(screen.getByText("安全防线全部就位")).toBeInTheDocument();

      // Expand guarded tile -> live evidence & 1-click disable appear
      const tileBtn = screen.getByRole("button", { name: /显示与硬件环境拟真/ });
      expect(tileBtn).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(tileBtn);
      expect(tileBtn).toHaveAttribute("aria-expanded", "true");
      expect(
        screen.getByText(
          "已开启「锁定标准显示器分辨率（1920×1080）」（可在「设置 → 通用」随时关闭）",
        ),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "关闭 1920×1080 锁定" }));
      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith("/api/safety/armor/apply", {
          body: { action: "lock_standard_resolution", enable: false },
        });
      });

      // Expand base guarded tile -> offers in-place checks view jump
      fireEvent.click(screen.getByRole("button", { name: /代理与协议隔离/ }));
      fireEvent.click(screen.getByRole("button", { name: "查看实测证据" }));
      expect(onNavigate).toHaveBeenCalledWith("safety", undefined);
    } finally {
      postSpy.mockRestore();
    }
  });

  it("renders dynamic offline/local-provider mode label and not_applicable modules cleanly", () => {
    const client = createAppQueryClient();
    const offlineReport: ArmorReport = {
      ...sampleReport,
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
    expect(screen.getByText("安全防线全部就位")).toBeInTheDocument();
    expect(screen.getByText("当前模式不适用")).toBeInTheDocument();
  });

  it("routes timezone/browser mismatch alerts to region and Anthropic direct alert to providers with exact searchIds", () => {
    const onNavigate = vi.fn();
    const client = createAppQueryClient();
    const alertRouteReport: ArmorReport = {
      ...sampleReport,
      upgrade_modules: [],
      base_modules: [],
      active_alerts: [
        {
          code: "timezone_exit_mismatch",
          severity: "warning",
          title: "隔离环境时区与出口地区时区不一致",
          detail: "请同步时区",
          action_route: "settings",
        },
        {
          code: "browser_settings_mismatch",
          severity: "warning",
          title: "浏览器时区或语言与系统设置不一致",
          detail: "请检查网页语言与时区",
          action_route: "settings",
        },
        {
          code: "anthropic_api_direct_host_ip",
          severity: "high",
          title: "Anthropic 官方接口当前未设置为「经代理」",
          detail: "请在模型供应商开启经代理",
          action_route: "providers",
        },
      ],
    };

    render(
      <QueryClientProvider client={client}>
        <ArmorCenterModal
          report={alertRouteReport}
          onRefresh={vi.fn()}
          onNavigate={onNavigate}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const regionBtns = screen.getAllByRole("button", { name: /语言与时区/ });
    expect(regionBtns).toHaveLength(2);
    fireEvent.click(regionBtns[0] as HTMLElement);
    expect(onNavigate).toHaveBeenLastCalledWith("region", "region.autoTimezone");

    fireEvent.click(regionBtns[1] as HTMLElement);
    expect(onNavigate).toHaveBeenLastCalledWith("region", "region.browserLanguage");

    fireEvent.click(screen.getByRole("button", { name: /模型供应商/ }));
    expect(onNavigate).toHaveBeenLastCalledWith("providers", "providers.custom");
  });

  it("runs real POST /api/safety/check when clicking 重新实测 in running mode and starts env when stopped", async () => {
    const postSpy = vi.spyOn(apiClient, "POST").mockResolvedValue({
      data: {},
      response: new Response(null, { status: 200 }),
    } as never);
    try {
      const client = createAppQueryClient();
      const { rerender } = render(
        <QueryClientProvider client={client}>
          <ArmorCenterModal
            report={sampleReport}
            running={true}
            ready={true}
            onRefresh={vi.fn()}
            onNavigate={vi.fn()}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "重新实测" }));
      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith("/api/safety/check");
      });

      const onStartEnvironment = vi.fn().mockResolvedValue(undefined);
      const onClose = vi.fn();
      rerender(
        <QueryClientProvider client={client}>
          <ArmorCenterModal
            report={sampleReport}
            running={false}
            onStartEnvironment={onStartEnvironment}
            onRefresh={vi.fn()}
            onNavigate={vi.fn()}
            onClose={onClose}
          />
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "启动并实测" }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onStartEnvironment).toHaveBeenCalledTimes(1);
      await act(async () => {
        await Promise.resolve();
      });
    } finally {
      postSpy.mockRestore();
    }
  });

  it("uses balanced lg modal width with non-shrinking scroll sections and interactive guardian companion", () => {
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ArmorCenterModal
          report={sampleReport}
          onRefresh={vi.fn()}
          onNavigate={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole("dialog", { name: "安全中心" });
    expect(dialog).toHaveClass("lg");
    expect(dialog.className).toContain("w-[min(780px,100%)]");

    const body = dialog.querySelector(".armor-center-body");
    expect(body).not.toBeNull();
    expect(body?.className).toContain("[&>*]:shrink-0");

    const guardianBtn = screen.getByRole("button", { name: /安全护盾：.*轻点与小守卫互动/ });
    fireEvent.click(guardianBtn);
    expect(screen.getByText("每一道隔离边界我都帮你盯着呢 ✦")).toBeInTheDocument();
  });

  it("excludes disable_hosting_shield from batch apply, deduplicates blocked exit card, and submits enable=false", async () => {
    const postSpy = vi.spyOn(apiClient, "POST").mockResolvedValue({
      data: {
        applied: true,
        message: "已关闭「拦截机房 / VPN 出口」",
        report: { ...sampleReport, block_hosting_asn: false, active_alerts: [] },
      },
      response: new Response(null, { status: 200 }),
    } as never);
    try {
      const client = createAppQueryClient();
      const blockedReport: ArmorReport = {
        ...sampleReport,
        block_hosting_asn: true,
        upgrade_modules: [
          {
            id: "exit_purity",
            layer: "upgrade",
            title: "出口 IP 纯净度",
            description: "原生与住宅",
            earned_points: 0,
            max_points: 12,
            status: "warning",
            evidence:
              "当前出口（US 机房 · AS14061）已被「拦截机房 / VPN 出口」规则拦截，外网已暂停",
            action_route: "proxy",
            apply_action: "disable_hosting_shield",
            apply_label: "关闭机房拦截",
          },
        ],
        active_alerts: [
          {
            code: "hosting_exit_blocked",
            severity: "high",
            title: "当前机房出口已被「拦截机房 / VPN 出口」拦截",
            detail: "当前出口（US 机房 · AS14061）已被「拦截机房 / VPN 出口」规则拦截，外网已暂停",
            action_route: "proxy",
            apply_action: "disable_hosting_shield",
            apply_label: "关闭机房拦截",
          },
        ],
      };

      render(
        <QueryClientProvider client={client}>
          <ArmorCenterModal
            report={blockedReport}
            onRefresh={vi.fn()}
            onNavigate={vi.fn()}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );

      expect(screen.getByText("当前机房出口已被拦截")).toBeInTheDocument();
      // Must NOT show batch-apply CTA, must NOT duplicate status banner, and must NOT duplicate exit_purity card.
      expect(screen.queryByRole("button", { name: /一键应用/ })).toBeNull();
      expect(screen.queryByLabelText("出口拦截策略状态")).toBeNull();
      expect(screen.queryByText("出口 IP 纯净度")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "关闭机房拦截" }));
      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith("/api/safety/armor/apply", {
          body: { action: "disable_hosting_shield", enable: false },
        });
      });
    } finally {
      postSpy.mockRestore();
    }
  });

  it("surfaces a 1-click disable strip when block_hosting_asn is enabled without an active block alert", async () => {
    const postSpy = vi.spyOn(apiClient, "POST").mockResolvedValue({
      data: {
        applied: true,
        message: "已关闭「拦截机房 / VPN 出口」",
        report: { ...sampleReport, block_hosting_asn: false, active_alerts: [] },
      },
      response: new Response(null, { status: 200 }),
    } as never);
    try {
      const client = createAppQueryClient();
      const activeGuardReport: ArmorReport = {
        ...sampleReport,
        block_hosting_asn: true,
        exit_class: "residential",
        upgrade_modules: [],
        active_alerts: [],
      };

      render(
        <QueryClientProvider client={client}>
          <ArmorCenterModal
            report={activeGuardReport}
            onRefresh={vi.fn()}
            onNavigate={vi.fn()}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );

      expect(screen.getByText("已开启「拦截机房 / VPN 出口」")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "关闭机房拦截" }));

      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith("/api/safety/armor/apply", {
          body: { action: "disable_hosting_shield", enable: false },
        });
      });
    } finally {
      postSpy.mockRestore();
    }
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
    expect(screen.getByText(/UDP 7 · IPv6 3 · DNS 1 · (?:直连 \/ )?TCP 0/)).toBeInTheDocument();
    expect(screen.getByText("Claude 核心")).toBeInTheDocument();
    expect(screen.getByText("认证 / KYC")).toBeInTheDocument();
    expect(screen.getByText("遥测 / 风控")).toBeInTheDocument();
  });

  it("maps Wave 2 Go alert codes to canonical modules/targets and executes sync_guest_clock & flush_dns_and_conns mutations", async () => {
    expect(resolveSafetyTarget({ alertCode: "anthropic_api_direct_host_ip" })).toMatchObject({
      kind: "settings",
      section: "providers",
      searchId: "providers.custom",
    });
    expect(resolveSafetyTarget({ alertCode: "exit_ip_drifted" })).toMatchObject({
      kind: "settings",
      section: "network",
      searchId: "network.exitProbe",
    });
    expect(resolveSafetyTarget({ alertCode: "vm_clock_skew" })).toMatchObject({
      kind: "checks",
    });
    expect(resolveSafetyTarget({ alertCode: "localtime_is_symlink" })).toMatchObject({
      kind: "checks",
    });
    expect(resolveSafetyTarget({ alertCode: "banned_exit_tainted" })).toMatchObject({
      kind: "accounts",
    });
    expect(resolveSafetyTarget({ alertCode: "account_exit_conflict" })).toMatchObject({
      kind: "accounts",
    });

    const hostSanMod = {
      id: "host_sanitization",
      layer: "base",
      title: "宿主脱敏",
      description: "时钟与环境脱敏",
      earned_points: 0,
      max_points: 10,
      status: "fault",
      evidence: "时钟偏移 180 秒",
      action_route: "safety",
      apply_action: "sync_guest_clock",
    };
    const exitPurityMod = {
      id: "exit_purity",
      layer: "upgrade",
      title: "出口纯净度",
      description: "出口一致",
      earned_points: 0,
      max_points: 10,
      status: "available",
      evidence: "出口 IP 发生漂移",
      action_route: "proxy",
      apply_action: "flush_dns_and_conns",
    };

    const wave2Report: ArmorReport = {
      ...sampleReport,
      base_modules: [hostSanMod],
      upgrade_modules: [exitPurityMod],
      active_alerts: [
        {
          code: "exit_ip_drifted",
          severity: "high",
          title: "运行中出口 IP 发生漂移",
          detail: "原 198.51.100.10 → 现 203.0.113.22",
          action_route: "proxy",
          apply_action: "flush_dns_and_conns",
          apply_label: "清理连接并重检",
        },
        {
          code: "vm_clock_skew",
          severity: "high",
          title: "虚拟机系统时钟偏移",
          detail: "偏移超过阈值",
          action_route: "safety",
          apply_action: "sync_guest_clock",
          apply_label: "校准时钟",
        },
        {
          code: "localtime_is_symlink",
          severity: "warning",
          title: "/etc/localtime 非标准符号链接",
          detail: "建议重新同步时区",
          action_route: "safety",
        },
      ],
    };

    expect(isModuleCoveredByAlert(hostSanMod, wave2Report.active_alerts)).toBe(true);
    expect(isModuleCoveredByAlert(exitPurityMod, wave2Report.active_alerts)).toBe(true);
    expect(
      isModuleCoveredByAlert(hostSanMod, [
        {
          code: "localtime_is_symlink",
          severity: "warning",
          title: "localtime",
          detail: "",
          action_route: "safety",
        },
      ]),
    ).toBe(true);

    const postSpy = vi.spyOn(apiClient, "POST").mockResolvedValue({
      data: {
        applied: true,
        message: "已完成安全自愈",
        report: { ...wave2Report, active_alerts: [] },
      },
      response: new Response(null, { status: 200 }),
    } as never);
    try {
      const client = createAppQueryClient();
      render(
        <QueryClientProvider client={client}>
          <ArmorCenterModal
            report={wave2Report}
            onRefresh={vi.fn()}
            onNavigate={vi.fn()}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );

      expect(screen.getByText("运行中出口 IP 发生漂移")).toBeInTheDocument();
      expect(screen.getByText("虚拟机系统时钟偏移")).toBeInTheDocument();
      expect(screen.getByText("/etc/localtime 非标准符号链接")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "清理连接并重检" }));
      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith("/api/safety/armor/apply", {
          body: { action: "flush_dns_and_conns", enable: true },
        });
      });

      fireEvent.click(screen.getByRole("button", { name: "校准时钟" }));
      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith("/api/safety/armor/apply", {
          body: { action: "sync_guest_clock", enable: true },
        });
      });
    } finally {
      postSpy.mockRestore();
    }
  });
});
