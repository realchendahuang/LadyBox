import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnvironmentShield } from "./environment-shield";
import { SafetyPanel, type SafetyPanelStatus } from "./safety";
import { SafetyChecklistContext, SafetyMessage } from "./safety-message";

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
    mockApi.mockResolvedValueOnce({});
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
    expect(onSettings).toHaveBeenCalledWith("network");

    rerender(
      <SafetyPanel
        status={makeSafetyStatus()}
        onClose={vi.fn()}
        onSettings={onSettings}
        onOpenPage={onOpenPage}
        onConfirm={vi.fn(async () => true)}
      />,
    );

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
});
