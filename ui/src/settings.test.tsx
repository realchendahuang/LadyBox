import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionRoot } from "./motion";
import { resolveInitialSection, SettingsPanel, type SettingsValues } from "./settings";
import { useClientContextStore } from "./stores";

const mockApi = vi.fn();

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

  it("shows contextual save bar on edits, supports discard, confirms close, and saves updates", async () => {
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

    // Save bar is hidden until a setting actually changes.
    expect(screen.queryByRole("button", { name: "保存设置" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存并重启" })).toBeNull();

    // Update DNS field -> marks environmentChanged so save bar appears with "保存并重启" and "放弃".
    fireEvent.click(screen.getByRole("button", { name: "网络与代理" }));
    const dnsInput = await screen.findByLabelText("加密 DNS");
    fireEvent.change(dnsInput, {
      target: { value: "https://dns.google/dns-query" },
    });

    const saveRestartBtn = screen.getByRole("button", { name: "保存并重启" });
    expect(saveRestartBtn).toBeEnabled();

    // Discard restores original value and hides footer cleanly.
    fireEvent.click(screen.getByRole("button", { name: "放弃" }));
    expect(screen.queryByRole("button", { name: "保存并重启" })).toBeNull();
    expect(dnsInput).toHaveValue("https://1.1.1.1/dns-query");

    // Re-apply change and verify unsaved close prompt + submit flow.
    fireEvent.change(dnsInput, {
      target: { value: "https://dns.google/dns-query" },
    });
    const backBtn = screen.getByRole("button", { name: "返回工作台" });
    fireEvent.click(backBtn);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "保存并重启" }));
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
            current={makeCurrentSettings({ auto_timezone: true })}
            status={{ ready: true, vm_running: false }}
            initialSection="region"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "检测" }));

    expect(await screen.findByText("出口探测超时")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "手动设置时区" }));

    expect(screen.getByRole("combobox", { name: "系统语言" })).toBeEnabled();
    expect(screen.getByRole("switch", { name: "自动时区" })).not.toBeChecked();
  });

  it("maps legacy deep links and renders redesigned resources and maintenance views", async () => {
    expect(resolveInitialSection("keyboard", {})).toBe("general");
    expect(resolveInitialSection("project", {})).toBe("resources");
    expect(resolveInitialSection("project", { environment_update_required: true })).toBe(
      "maintenance",
    );
    expect(
      resolveInitialSection("project", {
        environment_update_required: true,
        storage_recovery: { required: true },
      }),
    ).toBe("resources");

    mockApi.mockImplementation(async (path: string) => {
      if (path === "/environment/resources") {
        return {
          runtime: "lima",
          running: true,
          automatic: true,
          memory_gib: 6,
          cpus: 4,
          min_memory_gib: 2,
          max_memory_gib: 24,
          min_cpus: 1,
          max_cpus: 7,
          recommended_memory_bytes: 8 * 1073741824,
          recommended_cpus: 7,
          configured_memory_bytes: 6 * 1073741824,
          configured_cpus: 4,
        };
      }
      if (path === "/environment/storage") {
        return { directory: "/Users/dev/.ladybox/state", has_environment: true };
      }
      if (path === "/environment/versions") {
        return {
          controller: { version: "0.1.8" },
          components: { status: "current" },
          tools: {
            chromium: {
              current: "Chromium 156.0.8078.79 built on Debian GNU/Linux 13 (trixie)",
              required: "Debian security repository",
            },
            claude: {
              current: "2.1.330 (Claude Code)",
              required: "官方最新版（下载时解析）",
            },
            "code-server": {
              current: "4.146.0 9cc1033c190703416bbd5ec95d8f7db9f3edb63d with Code 1.146.0",
              required: "4.146.0",
            },
          },
        };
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
            status={{ ready: true, vm_running: true, local_vm_storage: true }}
            initialSection="project"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("heading", { name: "资源与存储" })).toBeInTheDocument();
    expect(await screen.findByLabelText("内存上限（GiB）")).toHaveValue(6);
    expect(await screen.findByLabelText("本机环境存储")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "维护与诊断" }));
    expect(screen.getByRole("heading", { name: "维护与诊断" })).toBeInTheDocument();
    expect(await screen.findByText("156.0.8078.79")).toBeInTheDocument();
    expect(screen.getByText("4.146.0 · Code 1.146.0")).toBeInTheDocument();
    expect(screen.getByText("2.1.330")).toBeInTheDocument();
    expect(screen.getByText("Debian")).toBeInTheDocument();
    expect(screen.getByText("官方最新")).toBeInTheDocument();
    expect(await screen.findByLabelText("日志与诊断")).toBeInTheDocument();
  });

  it("opens SettingsSearch, filters settings, jumps to target row, and highlights it", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, port: 17896, sources: [] };
      }
      return {};
    });

    const { container } = render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true }}
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("heading", { name: "通用" })).toBeInTheDocument();

    // Open search dialog via sidebar search button.
    fireEvent.click(screen.getByTestId("settings-search-open"));
    const searchInput = await screen.findByTestId("settings-search-input");

    // Empty state on unmatched query, then clear.
    fireEvent.change(searchInput, { target: { value: "nonexistent-setting-xyz" } });
    expect(screen.getByTestId("settings-search-empty")).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: "DNS" } });
    const dnsOption = screen.getByRole("option", { name: /加密 DNS/ });
    fireEvent.click(dnsOption);

    // Search dialog closes, switches to 网络与代理, and highlights 加密 DNS row.
    expect(screen.queryByTestId("settings-search-dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: "网络与代理" })).toBeInTheDocument();
    await waitFor(() => {
      const targetRow = container.querySelector('[data-settings-search-id="network.dnsUrl"]');
      expect(targetRow).not.toBeNull();
      expect(targetRow).toHaveAttribute("data-settings-search-highlighted", "true");
    });

    // Cmd/Ctrl+K toggles dialog back open and Escape closes it without closing SettingsPanel.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(await screen.findByTestId("settings-search-dialog")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId("settings-search-input"), { key: "Escape" });
    expect(screen.queryByTestId("settings-search-dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: "网络与代理" })).toBeInTheDocument();
  });

  it("interacts with visual resource equipment controls, syncs inputs, and respects reduced-motion posters", async () => {
    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === "/environment/resources" && body) {
        return {};
      }
      if (path === "/environment/resources") {
        return {
          runtime: "lima",
          running: false,
          automatic: true,
          memory_gib: 8,
          cpus: 4,
          min_memory_gib: 2,
          max_memory_gib: 24,
          min_cpus: 1,
          max_cpus: 7,
          recommended_memory_bytes: 8 * 1073741824,
          recommended_cpus: 7,
          configured_memory_bytes: 8 * 1073741824,
          configured_cpus: 4,
        };
      }
      if (path === "/environment/storage") {
        return { directory: "/Users/dev/.ladybox/state", has_environment: true };
      }
      return {};
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: false, local_vm_storage: true }}
            initialSection="resources"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const memInput = await screen.findByLabelText("内存上限（GiB）");
    const cpuInput = screen.getByLabelText("CPU 逻辑核心数");
    expect(memInput).toHaveValue(8);
    expect(cpuInput).toHaveValue(4);

    // Reduced-motion mode must render static poster equipment images rather than animated loops.
    const memoryImg = screen.getByAltText("内存能量瓶") as HTMLImageElement;
    const cpuImg = screen.getByAltText("算力水晶核") as HTMLImageElement;
    const vaultImg = await screen.findByAltText("环境存储宝库");
    expect(memoryImg.src).toContain("memory_vessel-poster");
    expect(cpuImg.src).toContain("cpu_core-poster");
    expect((vaultImg as HTMLImageElement).src).toContain("storage_vault-poster");

    // Clicking a memory preset chip and CPU crystal core pip updates inputs and enables Save.
    fireEvent.click(screen.getByRole("button", { name: "16G" }));
    expect(memInput).toHaveValue(16);

    fireEvent.click(screen.getByRole("button", { name: "设为 6 核" }));
    expect(cpuInput).toHaveValue(6);

    const saveBtn = screen.getByRole("button", { name: "保存" });
    expect(saveBtn).toBeEnabled();
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/environment/resources",
        expect.objectContaining({
          allocation: expect.objectContaining({
            automatic: false,
            memory_gib: 16,
            cpus: 6,
          }),
        }),
      );
    });
  });

  it("exposes Claude 账号 section in 隔离环境 and resolves claude-accounts deep links", () => {
    expect(resolveInitialSection("claude-accounts", {})).toBe("claude-accounts");
    expect(resolveInitialSection("accounts", {})).toBe("claude-accounts");

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: false, vm_running: false }}
            initialSection="claude-accounts"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("heading", { name: "Claude 账号" })).toBeInTheDocument();
  });

  it("guards switching away from unsaved resources edits, syncs draft with current, and clears error on East-8 shortcut", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/environment/resources") {
        return {
          runtime: "lima",
          running: false,
          automatic: true,
          memory_gib: 8,
          cpus: 4,
          min_memory_gib: 2,
          max_memory_gib: 24,
          min_cpus: 1,
          max_cpus: 7,
          recommended_memory_bytes: 8 * 1073741824,
          recommended_cpus: 7,
          configured_memory_bytes: 8 * 1073741824,
          configured_cpus: 4,
        };
      }
      if (path === "/settings/probe") {
        throw new Error("探测失败");
      }
      return {};
    });

    const onConfirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const client = makeTestClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings({ auto_timezone: true })}
            status={{ ready: true, vm_running: false, local_vm_storage: false }}
            initialSection="resources"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const memInput = await screen.findByLabelText("内存上限（GiB）");
    expect(memInput).toHaveValue(8);
    fireEvent.click(screen.getByRole("button", { name: "16G" }));
    expect(memInput).toHaveValue(16);

    // Declining confirmation keeps user on resources section
    fireEvent.click(screen.getByRole("button", { name: "语言与时区" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("heading", { name: "资源与存储" })).toBeInTheDocument();

    // Confirming discard switches to region section
    fireEvent.click(screen.getByRole("button", { name: "语言与时区" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("heading", { name: "语言与时区" })).toBeInTheDocument();

    // External current update syncs cleanly into clean draft (no false dirty bar)
    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings({ auto_timezone: true, timezone: "Asia/Tokyo" })}
            status={{ ready: true, vm_running: false, local_vm_storage: false }}
            initialSection="region"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("combobox", { name: "将应用的时区" })).toHaveValue("Asia/Tokyo");
    expect(screen.queryByRole("button", { name: "保存设置" })).toBeNull();

    // Probe error is cleared when clicking East-8 shortcut button
    fireEvent.click(screen.getByRole("button", { name: "检测" }));
    expect(await screen.findByText("探测失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "安全东八区 · 新加坡" }));
    expect(screen.queryByText("探测失败")).toBeNull();
    expect(screen.getByRole("combobox", { name: "系统时区" })).toHaveValue("Asia/Singapore");
  });
});
