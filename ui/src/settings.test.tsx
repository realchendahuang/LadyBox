import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionRoot } from "./motion";
import { SettingsPanel, type SettingsValues } from "./settings";
import { clientKeyboard, useClientContextStore } from "./stores";

const mockApi = vi.fn();

vi.mock("./api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  native: vi.fn(async () => ({})),
  nativeAvailable: () => false,
}));

function makeTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function makeCurrentSettings(overrides: Partial<SettingsValues> = {}): SettingsValues {
  return {
    keyboard: "mac",
    dns_url: "https://1.1.1.1/dns-query",
    timezone: "Etc/UTC",
    locale: "en_US.UTF-8",
    browser_language: "en-US",
    auto_timezone: false,
    auto_language: false,
    exit_policy: {
      mode: "dynamic",
      scope: "city",
      ip: "",
      country_code: "SG",
      region: "",
      city: "",
    },
    block_hosting_asn: false,
    claude_terminal_command: "claude",
    clock_12_hour: false,
    balanced_display: true,
    project_file_cache: false,
    workspace: "/Users/dev/LadyBox",
    ...overrides,
  };
}

describe("SettingsPanel", () => {
  beforeEach(() => {
    useClientContextStore.getState().reset();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    mockApi.mockReset();
    useClientContextStore.getState().reset();
  });

  it("tracks dirty changes, confirms unsaved close, and saves environment updates", async () => {
    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === "/settings") {
        expect(body).not.toHaveProperty("browser_home_url");
        return { id: "settings-job-1" };
      }
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, port: 17896, sources: [] };
      }
      if (path === "/diagnostics") return { bytes: 1024, files: 1 };
      throw new Error(`unexpected api ${path}`);
    });

    const onClose = vi.fn();
    const onSaved = vi.fn();
    const onConfirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const status = {
      ready: true,
      vm_running: true,
      guest_system: "debian-13",
      can_restore: false,
      local_vm_storage: false,
      job: { running: false },
    };

    const { rerender } = render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings({ browser_home_url: "https://example.com" })}
            status={status}
            onClose={onClose}
            onSaved={onSaved}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const saveBtn = screen.getByRole("button", { name: "保存设置" });
    expect(saveBtn).toBeDisabled();

    // Update DNS field -> marks environmentChanged so save becomes "保存并重启".
    fireEvent.click(screen.getByRole("button", { name: "网络与代理" }));
    fireEvent.change(await screen.findByLabelText("加密 DNS"), {
      target: { value: "https://dns.google/dns-query" },
    });

    const saveRestartBtn = screen.getByRole("button", { name: "保存并重启" });
    expect(saveRestartBtn).toBeEnabled();

    // First close rejects confirmation -> stays open.
    const backButtons = screen.getAllByRole("button", { name: "返回工作台" });
    const sidebarBack = backButtons[0];
    if (!sidebarBack) throw new Error("expected back button");
    fireEvent.click(sidebarBack);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();

    // Saving asks to confirm restart, then posts /settings and awaits job completion.
    fireEvent.click(saveRestartBtn);
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/settings",
        expect.objectContaining({ dns_url: "https://dns.google/dns-query" }),
      );
    });

    rerender(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings({ browser_home_url: "https://example.com" })}
            status={{
              ...status,
              job: { id: "settings-job-1", running: false, settings_saved: true },
            }}
            onClose={onClose}
            onSaved={onSaved}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });
  });

  it("probes region timezone and handles probe failure fallback button", async () => {
    mockApi.mockRejectedValueOnce(new Error("出口探测超时"));

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings({ auto_timezone: true, auto_language: true })}
            status={{ ready: true, vm_running: false, guest_system: "debian-13" }}
            initialSection="region"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const detectButtons = screen.getAllByRole("button", { name: "现在检测" });
    const firstDetect = detectButtons[0];
    if (!firstDetect) throw new Error("expected detect button");
    fireEvent.click(firstDetect);

    expect(await screen.findByText("出口探测超时")).toBeInTheDocument();
    const manualFallback = screen.getByRole("button", { name: "手动设置时区和语言" });
    fireEvent.click(manualFallback);

    expect(screen.getByRole("combobox", { name: "系统语言" })).toBeEnabled();
  });

  it("saves keyboard habit locally in remote client mode without changing server draft", () => {
    useClientContextStore.getState().setContext({
      mode: "remote",
      connection_id: "conn-1",
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings({ keyboard: "mac" })}
            status={{ ready: true, vm_running: false, guest_system: "debian-13" }}
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByLabelText("客机原生快捷键"));
    expect(clientKeyboard("mac")).toBe("native");
    expect(screen.getByRole("button", { name: "保存设置" })).toBeDisabled();
  });

  it("filters environment & recovery sub-tabs in the project section", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/environment/resources") {
        return { runtime: "container" };
      }
      if (path === "/environment/versions") {
        return { guest_system: "debian-13", tools: {} };
      }
      if (path === "/diagnostics") {
        return { bytes: 2048, files: 2 };
      }
      return {};
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true, guest_system: "debian-13" }}
            initialSection="project"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("heading", { name: "环境与恢复" })).toBeInTheDocument();
    expect(await screen.findByLabelText("日志与诊断")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "资源与存储" }));
    await waitFor(() => {
      expect(screen.queryByLabelText("日志与诊断")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "权限与诊断" }));
    expect(await screen.findByLabelText("日志与诊断")).toBeInTheDocument();
  });
});
