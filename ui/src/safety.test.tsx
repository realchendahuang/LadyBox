import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnvironmentShield } from "./environment-shield";
import { SafetyPanel, type SafetyPanelStatus } from "./safety";
import { SafetyChecklistContext, SafetyMessage } from "./safety-message";
import { networkState } from "./safety-state";

const mockApi = vi.fn();
const mockWriteClipboard = vi.fn();

vi.mock("./api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  apiClient: {
    GET: async (url: string) => ({
      data: await mockApi(url.replace(/^\/api/, "")),
      response: { ok: true, status: 200 },
    }),
    POST: async (url: string, options?: { body?: unknown }) => ({
      data: await mockApi(url.replace(/^\/api/, ""), options?.body ?? {}),
      response: { ok: true, status: 200 },
    }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
  writeClipboard: (...args: unknown[]) => mockWriteClipboard(...args),
}));

function makeSafetyStatus(overrides: Partial<SafetyPanelStatus> = {}): SafetyPanelStatus {
  const { safety: safetyOverrides, ...restOverrides } = overrides;
  return {
    ready: true,
    vm_running: true,
    job: { running: false },
    ...restOverrides,
    safety: {
      error: "",
      gate: { mode: "open", until: new Date(Date.now() + 60_000).toISOString() },
      report: {
        created_at: "2026-11-19T12:00:00Z",
        network: {
          mode: "open",
          proxy_selected: "SG-01",
          exit_ip: "198.51.100.8",
          country: "SG",
        },
        checks: [
          {
            id: "proxy_exit",
            title: "代理出口一致",
            state: "passed",
            critical: true,
            evidence: "198.51.100.8 (SG)",
          },
          {
            id: "filesystem_boundary",
            title: "工作区隔离边界",
            state: "failed",
            critical: true,
            evidence: "发现未授权目录",
            remedy: "请检查工作区目录权限",
          },
        ],
      },
      ...safetyOverrides,
    },
  };
}

describe("SafetyPanel & SafetyMessage", () => {
  afterEach(() => {
    mockApi.mockReset();
    mockWriteClipboard.mockReset();
  });

  it("renders gate status, expands critical isolation check details, and copies redacted report from /api/safety/report", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/safety/report") {
        return {
          created_at: "2026-11-19T12:00:00Z",
          network: { mode: "open", country: "SG" },
          checks: [
            {
              id: "proxy_exit",
              title: "代理出口一致",
              state: "passed",
              critical: true,
              evidence: "198.51.100.8 (SG) AS14061 /Users/demo/project",
            },
          ],
        };
      }
      return {};
    });
    mockWriteClipboard.mockResolvedValueOnce(undefined);

    render(
      <SafetyPanel
        status={makeSafetyStatus()}
        onClose={vi.fn()}
        onSettings={vi.fn()}
        onOpenPage={vi.fn()}
        onConfirm={vi.fn(async () => true)}
      />,
    );

    expect(screen.getByText("外网已放行")).toBeInTheDocument();
    expect(screen.getByText("代理出口一致")).toBeInTheDocument();
    expect(screen.getByText("工作区隔离边界")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "复制报告" }));

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/safety/report");
      expect(mockWriteClipboard).toHaveBeenCalledTimes(1);
      expect(screen.getByText("已复制脱敏报告（不含凭据、IP 与本机路径）")).toBeInTheDocument();
    });
    const copied = String(mockWriteClipboard.mock.calls[0]?.[0] ?? "");
    expect(copied).not.toContain("198.51.100.8");
    expect(copied).not.toContain("AS14061");
    expect(copied).not.toContain("/Users/demo");
  });

  it("runs re-check when button clicked and triggers settings / external page callbacks", async () => {
    mockApi.mockResolvedValue({});
    const onSettings = vi.fn();
    const onOpenPage = vi.fn();

    const { rerender } = render(
      <SafetyPanel
        status={makeSafetyStatus({
          safety: {
            gate: { mode: "closed" },
            report: {
              checks: [],
            },
          },
        })}
        onClose={vi.fn()}
        onSettings={onSettings}
        onOpenPage={onOpenPage}
        onConfirm={vi.fn(async () => true)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "重新检测" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/safety/check", {});
    });

    fireEvent.click(screen.getByRole("button", { name: "出口规则" }));
    expect(onSettings).toHaveBeenCalledWith("network", "network.exitProbe");

    rerender(
      <SafetyPanel
        status={makeSafetyStatus()}
        onClose={vi.fn()}
        onSettings={onSettings}
        onOpenPage={onOpenPage}
        onConfirm={vi.fn(async () => true)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "外部站点自检" }));
    fireEvent.click(screen.getByRole("button", { name: /IP 质量诊断/ }));
    expect(onOpenPage).toHaveBeenCalledWith("https://ip.net.coffee/claude/");
  });

  it("disables pause button while mutation is pending and marks error banner with role=alert", async () => {
    let rejectClose!: (err: Error) => void;
    mockApi.mockImplementation((path: string) => {
      if (path === "/safety/close") {
        return new Promise((_resolve, reject) => {
          rejectClose = reject;
        });
      }
      return Promise.resolve({});
    });

    render(
      <SafetyPanel
        status={makeSafetyStatus()}
        onClose={vi.fn()}
        onSettings={vi.fn()}
        onOpenPage={vi.fn()}
        onConfirm={vi.fn(async () => true)}
      />,
    );

    const pauseBtn = screen.getByRole("button", { name: "暂停外网" });
    fireEvent.click(pauseBtn);
    await waitFor(() => {
      expect(pauseBtn).toBeDisabled();
    });

    rejectClose(new Error("暂停失败"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("暂停失败");
  });

  it("shows SafetyMessage checklist link only for safety-related failures and renders EnvironmentShield states", () => {
    const openChecklist = vi.fn();
    const { rerender } = render(
      <SafetyChecklistContext.Provider value={openChecklist}>
        <SafetyMessage message="外网未放行，请先完成关键检查" />
      </SafetyChecklistContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "查看检查清单" }));
    expect(openChecklist).toHaveBeenCalledTimes(1);

    rerender(
      <SafetyChecklistContext.Provider value={openChecklist}>
        <SafetyMessage message="普通读取失败" />
      </SafetyChecklistContext.Provider>,
    );
    expect(screen.queryByRole("button", { name: "查看检查清单" })).toBeNull();
    expect(screen.getByText("普通读取失败")).toBeInTheDocument();

    const { container, rerender: rerenderShield } = render(<EnvironmentShield healthy />);
    expect(screen.getByRole("img", { name: "环境运行正常，网络检查通过" })).toBeInTheDocument();
    expect(container.querySelector(".environment-shield.healthy")).not.toBeNull();

    rerenderShield(<EnvironmentShield healthy={false} />);
    expect(screen.getByRole("img", { name: "LadyBox 环境" })).toBeInTheDocument();
  });

  it("renders remedies and quick fix actions for failed critical and non-critical checks, and triggers restart after confirm", async () => {
    mockApi.mockResolvedValue({});
    const onSettings = vi.fn();
    const onConfirm = vi.fn(async () => true);

    render(
      <SafetyPanel
        status={makeSafetyStatus({
          safety: {
            gate: { mode: "closed" },
            report: {
              created_at: "2026-12-03T14:09:29+08:00",
              checks: [
                {
                  id: "dns_transport",
                  title: "DNS 与解析约束",
                  state: "failed",
                  critical: true,
                  evidence: "隔离环境解析器指向环境外的地址（192.168.5.2）",
                  remedy: "请点击「重启环境」自动清理旧网络配置并刷新隔离 DNS",
                },
                {
                  id: "guest_settings",
                  title: "系统时区与语言",
                  state: "failed",
                  critical: true,
                  evidence: 'TZ 变量不一致（期望 "America/Los_Angeles"，实际 ""）',
                  remedy:
                    "请前往「设置 → 地区与语言」重新保存，或点击「重启环境」同步系统时区与语言",
                },
                {
                  id: "third_party_reputation",
                  title: "第三方 IP 信誉与运营商类型",
                  state: "failed",
                  critical: false,
                  evidence: "检测到当前出口属于数据中心运营商",
                  remedy: "建议更换为独享静态住宅出口节点",
                },
              ],
            },
          },
        })}
        onClose={vi.fn()}
        onSettings={onSettings}
        onOpenPage={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    expect(screen.getByText(/请点击「重启环境」自动清理旧网络配置/)).toBeInTheDocument();
    expect(screen.getByText(/建议更换为独享静态住宅出口节点/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "前往语言与时区" }));
    expect(onSettings).toHaveBeenCalledWith("region", "region.autoTimezone");

    fireEvent.click(screen.getByRole("button", { name: "切换节点 / 出口规则" }));
    expect(onSettings).toHaveBeenCalledWith("network", "network.blockHostingAsn");

    fireEvent.click(screen.getByRole("button", { name: "重启环境" }));
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(mockApi).toHaveBeenCalledWith("/restart", {});
    });
  });

  it("unifies overview and live checks inside one Safety Center modal with in-place tab switching", async () => {
    mockApi.mockResolvedValue({});
    const onSettings = vi.fn();
    const onClose = vi.fn();
    const armorReport = {
      total_score: 88,
      max_achievable_score: 96,
      base_score: 60,
      base_max_score: 60,
      upgrade_score: 28,
      upgrade_max_score: 36,
      tier: "solid",
      summary_tag: "US 机房 · America/Los_Angeles",
      exit_ip: "198.51.100.8",
      exit_country: "US",
      exit_asn: "AS14061",
      exit_class: "hosting",
      block_hosting_asn: true,
      timezone: "America/Los_Angeles",
      browser_language: "en-US",
      concurrent_sessions: 1,
      generated_at: "2026-12-07T00:00:00Z",
      base_modules: [
        {
          id: "airlock_protocol",
          layer: "base",
          title: "代理与协议隔离",
          description: "零直连",
          earned_points: 18,
          max_points: 18,
          status: "active",
          evidence: "强制代理转发，UDP 与 IPv6 实测阻断",
          action_route: "safety",
        },
      ],
      upgrade_modules: [],
      active_alerts: [
        {
          code: "hosting_exit_blocked",
          severity: "high",
          title: "当前机房出口已被「拦截机房 / VPN 出口」拦截",
          detail: "当前出口已被规则拦截",
          action_route: "proxy",
          apply_action: "disable_hosting_shield",
          apply_label: "关闭机房拦截",
        },
      ],
    };

    render(
      <SafetyPanel
        status={makeSafetyStatus()}
        armorReport={armorReport}
        onClose={onClose}
        onSettings={onSettings}
        onOpenPage={vi.fn()}
        onConfirm={vi.fn(async () => true)}
      />,
    );

    expect(screen.getByRole("dialog", { name: "安全中心" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "防护总览" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("当前机房出口已被拦截")).toBeInTheDocument();

    // Expanding a guarded base module and clicking 查看实测证据 switches tab in-place without closing modal
    fireEvent.click(screen.getByRole("button", { name: /代理与协议隔离/ }));
    fireEvent.click(screen.getByRole("button", { name: "查看实测证据" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: /实测清单/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("代理出口一致")).toBeInTheDocument();

    // Switching back to 防护总览 and clicking 网络与代理 deep-links straight to network.blockHostingAsn
    fireEvent.click(screen.getByRole("tab", { name: "防护总览" }));
    fireEvent.click(screen.getByRole("button", { name: /网络与代理/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSettings).toHaveBeenCalledWith("network", "network.blockHostingAsn");
  });

  it("reports 唤醒复检中 via networkState while wakeRecheckPending is true and offers 重启环境并重检 for browser security faults", async () => {
    const runningOpen = makeSafetyStatus();
    const now = Date.now();
    expect(networkState(runningOpen, now)).toEqual({ mode: "open", label: "外网已放行" });
    expect(networkState(runningOpen, now, { wakeRecheckPending: true })).toEqual({
      mode: "checking",
      label: "唤醒复检中",
    });
    // Closed gate must still report closed even if wake recheck flag is set
    const runningClosed = makeSafetyStatus({
      safety: { gate: { mode: "closed" }, error: "代理校验未通过" },
    });
    expect(networkState(runningClosed, now, { wakeRecheckPending: true }).mode).toBe("closed");

    mockApi.mockResolvedValue({ id: "job-restart" });
    const onConfirm = vi.fn(async () => true);
    const onSettings = vi.fn();
    render(
      <SafetyPanel
        status={makeSafetyStatus({
          safety: {
            gate: { mode: "closed" },
            report: {
              checks: [
                {
                  id: "browser_settings",
                  title: "浏览器网络隔离",
                  state: "failed",
                  evidence: "检测到 WebRTC 非代理 UDP 泄露风险（bare_baseline 未就绪）",
                  remedy: "重启环境以恢复防泄露代理基线",
                },
              ],
            },
          },
        })}
        onClose={vi.fn()}
        onSettings={onSettings}
        onOpenPage={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    const restartBtn = screen.getByRole("button", { name: "重启环境并重检" });
    expect(screen.queryByRole("button", { name: "前往语言与时区" })).toBeNull();
    fireEvent.click(restartBtn);
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(mockApi).toHaveBeenCalledWith("/restart", {});
    });
    expect(onSettings).not.toHaveBeenCalled();
  });
});
