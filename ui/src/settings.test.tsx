import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPresetDisplayName } from "./appearance-presets";
import { DiagnosticBoundary, DiagnosticSettings } from "./diagnostic-settings";
import { EnvironmentCache } from "./environment-cache";
import { EnvironmentClock } from "./environment-clock";
import { MotionRoot } from "./motion";
import {
  getVisibleWorkbenchShortcuts,
  resolveInitialSection,
  SettingsPanel,
  type SettingsValues,
} from "./settings";
import { IDE_LRU_LIMIT_UNLIMITED, useClientContextStore, useIdeStore } from "./stores";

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
    DELETE: async (url: string) => ({
      data: await mockApi(url.replace(/^\/api/, ""), { _method: "DELETE" }),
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

function ExplodingChild(): never {
  throw new Error("boom");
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
          runtime: "vz",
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
    expect(await screen.findByLabelText("内存上限（GB）")).toHaveValue(6);
    expect(await screen.findByLabelText("本机环境存储")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "维护与诊断" }));
    expect(await screen.findByRole("heading", { name: "维护与诊断" })).toBeInTheDocument();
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
    expect(await screen.findByRole("heading", { name: "网络与代理" })).toBeInTheDocument();
    await waitFor(() => {
      const targetRow = container.querySelector('[data-settings-search-id="network.dnsUrl"]');
      expect(targetRow).not.toBeNull();
      expect(targetRow).toHaveAttribute("data-settings-search-highlighted", "true");
    });

    // Cmd+K toggles dialog back open and Escape closes it without closing SettingsPanel.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(await screen.findByTestId("settings-search-dialog")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("settings-search-input"), { target: { value: "Magpie" } });
    expect(screen.getByRole("option", { name: /添加与切换自定义供应商/ })).toBeInTheDocument();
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
          runtime: "vz",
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

    const memInput = await screen.findByLabelText("内存上限（GB）");
    const cpuInput = screen.getByLabelText("CPU 逻辑核心数");
    expect(memInput).toHaveValue(8);
    expect(cpuInput).toHaveValue(4);

    // Reduced-motion mode must render static poster equipment images rather than animated loops.
    const memoryImg = screen.getByAltText("内存上限") as HTMLImageElement;
    const cpuImg = screen.getByAltText("CPU 核心") as HTMLImageElement;
    const vaultImg = await screen.findByAltText("环境存储");
    expect(memoryImg.src).toContain("memory_vessel-poster");
    expect(cpuImg.src).toContain("cpu_core-poster");
    expect((vaultImg as HTMLImageElement).src).toContain("storage_vault-poster");

    // Clean recommended allocation hides idle Save and Reset controls until modified.
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect(screen.queryByRole("button", { name: "恢复默认" })).toBeNull();

    // Clicking a memory preset chip and CPU crystal core pip updates inputs and reveals Save & Reset.
    fireEvent.click(screen.getByRole("button", { name: "16 GB" }));
    expect(memInput).toHaveValue(16);

    fireEvent.click(screen.getByRole("button", { name: "设为 6 核" }));
    expect(cpuInput).toHaveValue(6);

    expect(screen.getByRole("button", { name: "恢复默认" })).toBeEnabled();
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
          runtime: "vz",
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

    const memInput = await screen.findByLabelText("内存上限（GB）");
    expect(memInput).toHaveValue(8);
    fireEvent.click(screen.getByRole("button", { name: "16 GB" }));
    expect(memInput).toHaveValue(16);
    expect(screen.getByText("算力配额修改待保存")).toBeInTheDocument();

    // Declining confirmation keeps user on resources section
    fireEvent.click(screen.getByRole("button", { name: "语言与时区" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("heading", { name: "资源与存储" })).toBeInTheDocument();

    // Confirming discard switches to region section
    fireEvent.click(screen.getByRole("button", { name: "语言与时区" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("heading", { name: "语言与时区" })).toBeInTheDocument();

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

  it("shows non-blocking optional proxy banners, offline running banner, and account proxy hint", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, port: 17896, sources: [] };
      }
      return {};
    });

    const onStartEnvironment = vi.fn();
    const client = makeTestClient();

    const { container, rerender } = render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: false, vm_running: false, job: { running: false } }}
            setupProxy={true}
            autoOpenAddSource={true}
            onStartEnvironment={onStartEnvironment}
            initialSection="network"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("未配置代理")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "添加节点来源" })).toBeInTheDocument();
    expect(container.querySelectorAll(".proxy-summary")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "直接启动离线环境" }));
    expect(onStartEnvironment).toHaveBeenCalledTimes(1);

    // Offline running state hides redundant explanatory banner
    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true, job: { running: false } }}
            setupProxy={true}
            onStartEnvironment={onStartEnvironment}
            initialSection="network"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.queryByText(/当前环境处于离线模式/)).toBeNull();

    // Proxy ready and stopped consolidates into a single status card
    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: false, vm_running: false, job: { running: false } }}
            setupProxy={false}
            onStartEnvironment={onStartEnvironment}
            initialSection="network"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("代理已就绪")).toBeInTheDocument();
    expect(container.querySelectorAll(".proxy-summary")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "立即启动环境" }));
    expect(onStartEnvironment).toHaveBeenCalledTimes(2);
  });

  it("shows compact proxy status inside Claude accounts section when proxy is not configured", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, port: 17896, sources: [] };
      }
      return {};
    });

    const client = makeTestClient();
    const claudeProfiles = {
      accounts: [],
      detected: null,
      detectionStatus: "signed_out",
      detectionError: undefined,
      usageRunning: false,
      usageUnavailable: undefined,
      scheduling: { mode: "balanced" as const },
      loginNotice: undefined,
      sharedExitWarning: "",
      exitNodes: [],
      activeExitNode: "",
      error: "",
      load: vi.fn(async () => []),
    };

    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true, job: { running: false } }}
            setupProxy={true}
            claudeProfiles={claudeProfiles}
            initialSection="claude-accounts"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("未配置代理")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去配置代理" }));
    expect(await screen.findByRole("heading", { name: "网络与代理" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "添加节点来源" })).toBeInTheDocument();
  });

  it("clarifies balloon memory pool vs cap, marks recommended allocation as 默认, supports cache purge, and refines zh-CN copy", async () => {
    expect(getPresetDisplayName("codex", "light")).toBe("默认 · 暖沙纸");
    expect(getPresetDisplayName("codex", "dark")).toBe("默认 · 暖炭石");

    const clockView = render(<EnvironmentClock timezone="Asia/Singapore" />);
    expect(clockView.container.querySelector("time")?.textContent).toMatch(
      /^周[一二三四五六日]\s\d{2}:\d{2}$/,
    );
    clockView.unmount();

    const nowIso = new Date().toISOString();
    let purged = false;
    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === "/environment/resources") {
        return {
          runtime: "vz",
          running: true,
          automatic: false,
          memory_gib: 8,
          cpus: 7,
          min_memory_gib: 2,
          max_memory_gib: 24,
          min_cpus: 1,
          max_cpus: 8,
          recommended_memory_bytes: 8 * 1073741824,
          recommended_cpus: 7,
          configured_memory_bytes: 8 * 1073741824,
          configured_cpus: 7,
          observation: {
            observed_at: nowIso,
            cpu_percent: 14,
            cpus: 7,
            guest: {
              total_bytes: Math.round(3.5 * 1073741824),
              available_bytes: Math.round(1.2 * 1073741824),
            },
          },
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
            proxy: { current: "", required: "v1.19.33" },
          },
        };
      }
      if (path === "/environment/cache/inventory") {
        return {
          plan_id: "plan-1",
          items: [],
          protected: [],
          batches: purged
            ? []
            : [
                {
                  id: "0123456789abcdef0123456789abcdef",
                  created_at: 1_760_000_000,
                  count: 2,
                  bytes: 10 * 1024 * 1024,
                },
              ],
        };
      }
      if (path === "/environment/cache/purge") {
        expect(body).toEqual({ batch: "0123456789abcdef0123456789abcdef" });
        purged = true;
        return {
          version: 1,
          status: "complete",
          freed_bytes: 10 * 1024 * 1024,
          outcomes: [{ id: "batch", reason: "已释放空间" }],
        };
      }
      if (path === "/diagnostics") return { bytes: 1024, files: 1 };
      if (path === "/client/about") return { version: "0.1.8", commit: "abcdef123456" };
      return {};
    });

    const onConfirm = vi.fn(async () => true);
    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings({ auto_timezone: true })}
            status={{ ready: true, vm_running: true, local_vm_storage: true }}
            setupProxy={true}
            initialSection="resources"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    // Balloon memory distinguishes used, current elastic pool, and configured cap
    expect(await screen.findByText("已用 2.3 GB")).toBeInTheDocument();
    expect(screen.getByText("当前弹性池 3.5 GB（上限 8.0 GB）")).toBeInTheDocument();
    // Recommended 8 GB / 7 核 shows 默认 even if backend automatic=false
    expect(screen.getByText("默认")).toBeInTheDocument();
    expect(screen.queryByText(/^自定义$/)).toBeNull();

    // Maintenance: offline proxy shows 离线未启用 + cache batch supports permanent purge
    fireEvent.click(screen.getByRole("button", { name: "维护与诊断" }));
    expect(await screen.findByText("离线未启用")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));
    const purgeBtn = await screen.findByRole("button", { name: "永久清理释放空间" });
    fireEvent.click(purgeBtn);
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ title: "永久清理恢复批次并释放空间？" }),
      );
      expect(mockApi).toHaveBeenCalledWith("/environment/cache/purge", {
        batch: "0123456789abcdef0123456789abcdef",
      });
    });
    expect(await screen.findByText("已永久清理并释放 10.0 MB")).toBeInTheDocument();

    // Region: uses concise English labels without helper prose, and hides horizontal scrollbar in timezone popup
    fireEvent.click(screen.getByRole("button", { name: "语言与时区" }));
    expect(screen.getByRole("combobox", { name: "系统语言" })).toHaveTextContent("English (US)");
    expect(screen.getByRole("combobox", { name: "网页首选语言" })).toHaveTextContent(
      "English (US)",
    );

    // Switching to manual timezone and opening listbox must render overflow-x-hidden
    fireEvent.click(screen.getByRole("button", { name: "安全东八区 · 新加坡" }));
    const tzCombobox = screen.getByRole("combobox", { name: "系统时区" });
    fireEvent.click(tzCombobox);
    const tzListbox = await screen.findByRole("listbox", { name: "系统时区选项" });
    expect(tzListbox.className).toContain("overflow-x-hidden");
    expect(tzListbox.className).toContain("timezone-select-popup");

    // Claude 账号 heading uses unified sans typography (no English-serif / Chinese-sans split)
    fireEvent.click(screen.getByRole("button", { name: "Claude 账号" }));
    const accountsHeading = await screen.findByRole("heading", { name: "Claude 账号" });
    expect(accountsHeading.className).toContain("font-sans");
    expect(accountsHeading.className).not.toContain(["font", "serif"].join("-"));

    // General & About keep headings clean without explanatory subtitles
    fireEvent.click(screen.getByRole("button", { name: "通用" }));
    expect(await screen.findByRole("heading", { name: "通用" })).toBeInTheDocument();
    expect(screen.queryByText(/并自动适配当前窗口大小/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关于" }));
    expect(await screen.findByRole("heading", { name: "关于" })).toBeInTheDocument();
    expect(screen.queryByText(/检查 LadyBox 版本更新/)).toBeNull();
  });

  it("gates programmatic focus in SettingsPanel and SettingsSearch by focusModality", async () => {
    mockApi.mockResolvedValue({});
    const launcher = document.createElement("button");
    launcher.textContent = "打开设置";
    document.body.appendChild(launcher);

    try {
      // Pointer modality: opening Settings must NOT focus #settings-back, closing must NOT refocus launcher.
      document.documentElement.dataset.focusModality = "pointer";
      launcher.focus();
      expect(document.activeElement).toBe(launcher);

      const firstRender = render(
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

      expect(document.activeElement).not.toBe(document.getElementById("settings-back"));

      // Clicking outside SettingsSearch in pointer modality must NOT refocus search trigger button.
      const searchBtn = screen.getByTestId("settings-search-open");
      fireEvent.click(searchBtn);
      expect(await screen.findByTestId("settings-search-dialog")).toBeInTheDocument();
      fireEvent.mouseDown(document.body);
      expect(screen.queryByTestId("settings-search-dialog")).toBeNull();
      expect(document.activeElement).not.toBe(searchBtn);

      firstRender.unmount();
      expect(document.activeElement).not.toBe(launcher);

      // Keyboard modality: opening Settings focuses #settings-back, closing restores launcher focus.
      document.documentElement.dataset.focusModality = "keyboard";
      launcher.focus();
      const secondRender = render(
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

      expect(document.activeElement).toBe(document.getElementById("settings-back"));
      secondRender.unmount();
      expect(document.activeElement).toBe(launcher);
    } finally {
      delete document.documentElement.dataset.focusModality;
      launcher.remove();
    }
  });

  it("disables tool updates with friendly Chinese explanation in offline/no-proxy mode and navigates to proxy setup", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/environment/versions") {
        return {
          controller: { version: "0.1.9" },
          components: { status: "current" },
          tools: {
            claude: { current: "2.1.330", required: "官方最新" },
            proxy: { current: "", required: "v1.19.33" },
          },
          tools_update_allowed: false,
          tools_update_reason:
            "当前为离线模式（未配置托管代理），无法在线更新工具；配置代理后可在线更新，或直接使用环境已内置工具。",
        };
      }
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, port: 17896, sources: [] };
      }
      if (path === "/diagnostics") return { bytes: 1024, files: 1 };
      return {};
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true }}
            setupProxy={true}
            initialSection="maintenance"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const updateToolsBtn = await screen.findByRole("button", { name: "更新工具" });
    expect(updateToolsBtn).toBeDisabled();
    expect(screen.queryByText(/当前为离线模式（未配置托管代理），无法在线更新工具/)).toBeNull();
  });

  it("renders DiagnosticBoundary crash fallback inside a full-screen opaque scrollable container", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi.mockResolvedValue({ bytes: 1024, files: 1 });
    try {
      const { container } = render(
        <QueryClientProvider client={makeTestClient()}>
          <DiagnosticBoundary>
            <ExplodingChild />
          </DiagnosticBoundary>
        </QueryClientProvider>,
      );
      const viewport = container.querySelector(".diagnostic-fallback-viewport");
      expect(viewport).not.toBeNull();
      expect(viewport?.className).toContain("bg-[var(--tone-bg)]");
      expect(viewport?.className).toContain("overflow-y-auto");
      expect(viewport?.className).toContain("fixed");
      expect(screen.getByRole("heading", { name: "工作台显示遇到异常" })).toBeInTheDocument();
      await act(async () => {
        await Promise.resolve();
      });
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("formats non-native DiagnosticSettings export errors via httpErrorMessage instead of raw HTML/English", async () => {
    const savedFetch = globalThis.fetch;
    mockApi.mockResolvedValue({ bytes: 2048, files: 2 });
    globalThis.fetch = vi.fn(
      async () =>
        new Response("<html><body>502 Bad Gateway</body></html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        }),
    ) as unknown as typeof fetch;

    try {
      render(
        <QueryClientProvider client={makeTestClient()}>
          <DiagnosticSettings />
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "导出诊断包" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("导出诊断日志失败（HTTP 502）");
      expect(alert.textContent).not.toContain("<html>");
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  it("preserves scanned EnvironmentCache inventory when purge fails and uses Tone destructive styling with danger confirm", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/environment/cache/inventory") {
        return {
          plan_id: "plan-keep",
          items: [
            {
              id: "npm-cache",
              title: "npm 缓存",
              location: "/home/devuser/.npm",
              reason: "可安全清理",
              bytes: 5 * 1024 * 1024,
              files: 12,
              state: "ready",
            },
          ],
          protected: [{ title: "登录凭据", present: 2 }],
          batches: [
            {
              id: "batch-keep-1",
              created_at: 1_760_000_000,
              count: 1,
              bytes: 3 * 1024 * 1024,
            },
          ],
        };
      }
      if (path === "/environment/cache/purge") {
        throw new Error("磁盘忙，请稍后重试");
      }
      return {};
    });

    const onConfirm = vi.fn(async () => true);
    render(
      <QueryClientProvider client={makeTestClient()}>
        <EnvironmentCache status={{ ready: true, job: { running: false } }} onConfirm={onConfirm} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "扫描" }));
    expect(await screen.findByText("npm 缓存")).toBeInTheDocument();

    const purgeBtn = screen.getByRole("button", { name: "永久清理释放空间" });
    expect(purgeBtn.className).toContain("text-danger");
    expect(purgeBtn.className).not.toContain("text-ink");

    fireEvent.click(purgeBtn);
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "永久清理恢复批次并释放空间？",
          danger: true,
        }),
      );
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("磁盘忙，请稍后重试");
    // Existing scanned inventory must remain visible instead of forcing a full rescan
    expect(screen.getByText("npm 缓存")).toBeInTheDocument();
  });

  it("hot-applies ExitPolicy changes without prompting to restart the running VM", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") {
        return { active: true, running: true, core_available: true, port: 17896, sources: [] };
      }
      if (path === "/settings") {
        return { id: "settings-exit-policy-hot" };
      }
      return {};
    });

    const onConfirm = vi.fn(async () => true);
    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true, job: { running: false } }}
            initialSection="network"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const staticIpSwitch = await screen.findByRole("switch", { name: "静态 IP" });
    fireEvent.click(staticIpSwitch);

    expect(screen.getByText("有未保存修改")).toBeInTheDocument();
    expect(screen.queryByText("需重启环境以生效")).toBeNull();
    const saveBtn = screen.getByRole("button", { name: "保存设置" });
    expect(screen.queryByRole("button", { name: "保存并重启" })).toBeNull();

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/settings",
        expect.objectContaining({
          exit_policy: expect.objectContaining({ mode: "static" }),
        }),
      );
    });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("renders scoped macOS workbench shortcuts with complete entries", () => {
    const groups = getVisibleWorkbenchShortcuts();
    const common = groups.find((g) => g.scope === "common")?.items ?? [];
    const workspace = groups.find((g) => g.scope === "workspace")?.items ?? [];
    const browser = groups.find((g) => g.scope === "browser")?.items ?? [];

    expect(common).toEqual(
      expect.arrayContaining([
        { label: "搜索设置", keyText: "⌘K" },
        { label: "显示 / 隐藏侧栏", keyText: "⌘B" },
        { label: "缩放（放大 / 缩小 / 重置）", keyText: "⌘±0" },
        { label: "关闭窗口（保留环境）", keyText: "⇧⌘W" },
        { label: "重载应用界面", keyText: "⌥⌘R" },
      ]),
    );
    expect(workspace).toEqual(
      expect.arrayContaining([
        { label: "新建对话", keyText: "⌘N" },
        { label: "切换完整 IDE / 纯净对话", keyText: "⌘⇧E" },
        { label: "显示 / 隐藏内置终端", keyText: "⌘J" },
        { label: "新建内置终端", keyText: "⌘⇧↵" },
      ]),
    );
    expect(browser).toEqual(
      expect.arrayContaining([
        { label: "新建无痕网页", keyText: "⌘⇧N" },
        { label: "聚焦地址栏", keyText: "⌘L" },
        { label: "刷新当前网页", keyText: "⌘R" },
      ]),
    );

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true }}
            initialSection="general"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "快捷键" }));
    expect(screen.getByText("显示 / 隐藏内置终端")).toBeInTheDocument();
    expect(screen.getByText("工作区与内置终端")).toBeInTheDocument();
    expect(screen.getByText("隔离浏览器抽屉")).toBeInTheDocument();
    expect(screen.getByText("新建无痕网页")).toBeInTheDocument();
    expect(screen.getByText("聚焦地址栏")).toBeInTheDocument();
    expect(screen.getByText("刷新当前网页")).toBeInTheDocument();
  });

  it("displays backend blocked reason beneath disabled EnvironmentCache items", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/environment/cache/inventory") {
        return {
          plan_id: "plan-blocked",
          items: [
            {
              id: "browser-cache",
              title: "浏览器 · Cache",
              location: "~/.cache/chromium/Default/Cache",
              reason: "相关客户端正在运行，缓存已保留；正常退出后可重新盘点。",
              bytes: 544_900,
              files: 18,
              state: "blocked",
            },
            {
              id: "npm-cache",
              title: "npm 缓存",
              location: "~/.npm/_cacache",
              reason: "可再生成缓存；清理会保留恢复副本。",
              bytes: 2 * 1024 * 1024,
              files: 9,
              state: "ready",
            },
          ],
          protected: [],
          batches: [],
        };
      }
      return {};
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <EnvironmentCache
          status={{ ready: true, job: { running: false } }}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "扫描" }));
    const blockedCheckbox = await screen.findByRole("checkbox", { name: "浏览器 · Cache" });
    expect(blockedCheckbox).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(blockedCheckbox);
    expect(blockedCheckbox).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("暂不可清理")).toBeInTheDocument();
    expect(
      screen.getByText("相关客户端正在运行，缓存已保留；正常退出后可重新盘点。"),
    ).toBeInTheDocument();
    const readyCheckbox = screen.getByRole("checkbox", { name: "npm 缓存" });
    expect(readyCheckbox).not.toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText("可再生成缓存；清理会保留恢复副本。")).toBeNull();
  });

  it("clears settings jobId deadlock when superseded by another job and re-checks busy after onConfirm", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") return { id: "settings-job-A" };
      if (path === "/restore") return { id: "restore-job-1" };
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, port: 17896, sources: [] };
      }
      return {};
    });

    let resolveConfirm!: (value: boolean) => void;
    const onConfirm = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveConfirm = resolve;
          }),
      );
    const client = makeTestClient();

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{
              ready: true,
              vm_running: true,
              can_restore: true,
              job: { id: "prev-completed-job", running: false },
            }}
            initialSection="network"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const dnsInput = await screen.findByLabelText("加密 DNS");
    fireEvent.change(dnsInput, { target: { value: "https://dns.google/dns-query" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并重启" }));

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/settings",
        expect.objectContaining({ dns_url: "https://dns.google/dns-query" }),
      );
    });
    // Still holding prior completed job id -> must NOT falsely report superseded
    expect(screen.queryByText(/已被新操作替代/)).toBeNull();

    // Backend supersedes settings-job-A with stop-job-B -> jobId must clear immediately
    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{
              ready: true,
              vm_running: true,
              can_restore: true,
              job: { id: "stop-job-B", kind: "stop", running: false },
            }}
            initialSection="network"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("当前配置任务已被新操作替代");
    // Save button must recover from busy deadlock once stop-job-B is no longer running
    const saveBtn = screen.getByRole("button", { name: "保存并重启" });
    expect(saveBtn).toBeEnabled();

    // Trigger save again; while confirm dialog is open, another job starts -> after confirm resolves true, MUST NOT call /settings
    mockApi.mockClear();
    fireEvent.click(saveBtn);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));

    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{
              ready: true,
              vm_running: true,
              can_restore: true,
              job: { id: "concurrent-job-C", kind: "restart", running: true },
            }}
            initialSection="network"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    resolveConfirm(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockApi).not.toHaveBeenCalledWith("/settings", expect.anything());
  });

  it("hot-saves idle auto-suspend preference, normalizes disabled state, and supports search jump", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/settings") {
        return { id: "settings-idle-job-1" };
      }
      return {};
    });

    const onConfirm = vi.fn(async () => true);
    const client = makeTestClient();
    const { container, rerender } = render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true, job: { running: false } }}
            initialSection="general"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.queryByText("无活动且低负载时自动保存内存状态并休眠")).toBeNull();
    const group = screen.getByRole("radiogroup", { name: "闲置自动休眠" });
    const offBtn = screen.getByRole("radio", { name: "关闭" });
    const m15Btn = screen.getByRole("radio", { name: "15 分钟" });
    const m30Btn = screen.getByRole("radio", { name: "30 分钟" });
    expect(group).toContainElement(offBtn);
    expect(offBtn).toHaveAttribute("aria-checked", "true");

    // Selecting 30 分钟 marks dirty without requiring VM restart ("保存设置", not "保存并重启").
    fireEvent.click(m30Btn);
    expect(m30Btn).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("有未保存修改")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存设置" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "保存并重启" })).toBeNull();

    // Switching back to 关闭 (0) when current omitted idle_suspend_minutes cleanly clears dirty state.
    fireEvent.click(offBtn);
    expect(screen.queryByRole("button", { name: "保存设置" })).toBeNull();

    // Selecting 15 分钟 and saving posts idle_suspend_minutes=15 with zero restart prompt.
    fireEvent.click(m15Btn);
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/settings",
        expect.objectContaining({ idle_suspend_minutes: 15 }),
      );
    });
    expect(onConfirm).not.toHaveBeenCalled();

    // Job completes -> triggers onSaved(), then refreshed current (e.g. 45m) syncs into draft.
    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{
              ready: true,
              vm_running: true,
              job: { id: "settings-idle-job-1", running: false, settings_saved: true },
            }}
            initialSection="region"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings({ idle_suspend_minutes: 45 })}
            status={{
              ready: true,
              vm_running: true,
              job: { id: "settings-idle-job-1", running: false, settings_saved: true },
            }}
            initialSection="region"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("settings-search-open"));
    fireEvent.change(await screen.findByTestId("settings-search-input"), {
      target: { value: "自动休眠" },
    });
    fireEvent.click(screen.getByRole("option", { name: /闲置自动休眠/ }));
    await waitFor(() => {
      const targetRow = container.querySelector('[data-settings-search-id="general.idleSuspend"]');
      expect(targetRow).not.toBeNull();
      expect(targetRow).toHaveAttribute("data-settings-search-highlighted", "true");
    });
    expect(screen.getByRole("radio", { name: "45 分钟" })).toHaveAttribute("aria-checked", "true");
  });

  it("renders extended resident project limit choices with clear contextual descriptions and search jump", async () => {
    useIdeStore.getState().reset();
    const client = makeTestClient();
    const { container, unmount } = render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true }}
            initialSection="general"
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.getByText("同时驻留项目")).toBeInTheDocument();
    const group = screen.getByRole("radiogroup", { name: "同时驻留项目数量" });
    for (const label of ["1 个", "2 个", "3 个", "5 个", "8 个", "不限"]) {
      expect(group).toContainElement(screen.getByRole("radio", { name: label }));
    }
    expect(screen.getByRole("radio", { name: "2 个" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("默认 · 保留 2 个项目，切回免重载")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "5 个" }));
    expect(useIdeStore.getState().lruLimit).toBe(5);
    expect(screen.getByText("同时保留 5 个项目，内存占用较高")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "不限" }));
    expect(useIdeStore.getState().lruLimit).toBe(IDE_LRU_LIMIT_UNLIMITED);
    expect(screen.getByText("不回收已打开项目，持续占用内存")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("settings-search-open"));
    fireEvent.change(await screen.findByTestId("settings-search-input"), {
      target: { value: "保活" },
    });
    fireEvent.click(screen.getByRole("option", { name: /同时驻留项目/ }));
    await waitFor(() => {
      const targetRow = container.querySelector('[data-settings-search-id="general.lruLimit"]');
      expect(targetRow).not.toBeNull();
      expect(targetRow).toHaveAttribute("data-settings-search-highlighted", "true");
    });

    unmount();
    useIdeStore.getState().reset();
  });

  it("supports new general preferences, DoH presets, virtual Git identity card, maintenance restore, and native about updater", async () => {
    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === "/settings") return { id: "settings-prefs-job-1" };
      if (path === "/proxy") {
        return { active: false, running: false, core_available: true, port: 17896, sources: [] };
      }
      if (path === "/projects/git-override" && !body) {
        return { configured: true, name: "BoxDev", email: "boxdev@users.noreply.github.com" };
      }
      if (path === "/projects/git-override" && body?._method === "DELETE") {
        return { cleared: true };
      }
      if (path === "/projects/git-override" && body) {
        return { applied: true, name: body.name, email: body.email, target: "~/.gitconfig" };
      }
      if (path === "/environment/versions") {
        return { controller: { version: "0.1.9" }, components: { status: "current" }, tools: {} };
      }
      if (path === "/diagnostics") return { bytes: 1024, files: 1 };
      if (path === "/client/about") return { version: "0.1.9", commit: "abcdef123456" };
      return {};
    });

    const appUpdateRun = vi.fn(async () => {});
    const appUpdates = {
      available: true,
      startupFailure: "",
      coolingDown: false,
      state: { phase: "available", latestVersion: "0.2.0" },
      run: appUpdateRun,
    };

    const testClient = makeTestClient();
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const onConfirm = vi.fn(async () => true);
    const { rerender } = render(
      <QueryClientProvider client={testClient}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{
              ready: true,
              vm_running: true,
              browser_mode: "host-native",
              can_restore: true,
            }}
            appUpdates={appUpdates}
            initialSection="general"
            onClose={onClose}
            onSaved={onSaved}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    // Host-native mode hides VNC-only keyboard mapping.
    expect(screen.queryByRole("radiogroup", { name: "键盘映射" })).toBeNull();

    // Update new general preferences -> hot save without VM restart prompt.
    fireEvent.click(screen.getByRole("radio", { name: "完整 IDE" }));
    fireEvent.click(screen.getByRole("radio", { name: "保留运行并退出" }));
    fireEvent.click(screen.getByRole("switch", { name: "启动时自动拉起环境" }));
    fireEvent.click(screen.getByRole("switch", { name: "Claude 回复完成通知" }));

    expect(screen.queryByRole("button", { name: "保存并重启" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/settings",
        expect.objectContaining({
          default_ide_mode: "ide",
          quit_behavior: "keep",
          auto_start_environment: true,
          notify_completed: false,
        }),
      );
      expect(screen.getByRole("button", { name: "保存设置" })).toBeDisabled();
    });

    // Complete settings job so fieldset leaves busy state.
    rerender(
      <QueryClientProvider client={testClient}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings({
              default_ide_mode: "ide",
              quit_behavior: "keep",
              auto_start_environment: true,
              notify_completed: false,
            })}
            status={{
              ready: true,
              vm_running: true,
              browser_mode: "host-native",
              can_restore: true,
              job: { id: "settings-prefs-job-1", running: false, settings_saved: true },
            }}
            appUpdates={appUpdates}
            initialSection="general"
            onClose={onClose}
            onSaved={onSaved}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    // Network section exposes DoH preset buttons and Virtual Git Identity card.
    fireEvent.click(screen.getByRole("button", { name: "网络与代理" }));
    const quad9Btn = await screen.findByRole("button", { name: "Quad9" });
    await waitFor(() => expect(quad9Btn).toBeEnabled());
    fireEvent.click(quad9Btn);
    expect(screen.getByLabelText("加密 DNS")).toHaveValue("https://dns.quad9.net/dns-query");
    expect(await screen.findByLabelText("虚拟 Git 姓名")).toHaveValue("BoxDev");
    expect(screen.getByLabelText("虚拟 Git 邮箱")).toHaveValue("boxdev@users.noreply.github.com");
    fireEvent.click(screen.getByRole("button", { name: "清除虚拟身份" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/projects/git-override", { _method: "DELETE" });
    });

    // Maintenance section hosts 配置回退 (moved from resources).
    fireEvent.click(screen.getByRole("button", { name: "维护与诊断" }));
    expect(await screen.findByRole("button", { name: "恢复上一配置" })).toBeEnabled();

    // About section integrates native app updater button.
    fireEvent.click(screen.getByRole("button", { name: "关于" }));
    const installBtn = await screen.findByRole("button", { name: "更新至 v0.2.0" });
    fireEvent.click(installBtn);
    expect(appUpdateRun).toHaveBeenCalledWith("install", { manual: true });
  });

  it("re-navigates back to initialSection via navigationSeq and enforces dirty-state confirmation on cross-section jumps", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") {
        return {
          active: false,
          running: false,
          core_available: true,
          port: 17896,
          selected: "node-1",
          sources: [
            {
              id: "src-1",
              name: "节点源",
              nodes: [
                { id: "node-1", name: "日本 01", type: "ss", server: "1.1.1.1", port: 443 },
                { id: "node-2", name: "新加坡 01", type: "ss", server: "2.2.2.2", port: 443 },
              ],
            },
          ],
        };
      }
      if (path === "/projects/git-override") return { configured: false };
      return {};
    });

    const onConfirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const client = makeTestClient();
    const renderPanel = (section: string, intent: string, seq: number) => (
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeCurrentSettings()}
            status={{ ready: true, vm_running: true }}
            initialSection={section}
            initialIntent={intent}
            navigationSeq={seq}
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onConfirm={onConfirm}
          />
        </MotionRoot>
      </QueryClientProvider>
    );

    const { container, rerender } = render(renderPanel("general", "", 1));
    expect(screen.getByRole("heading", { level: 2, name: "通用" })).toBeInTheDocument();

    // User manually switches sidebar to Network & marks proxy dirty by choosing another node
    fireEvent.click(screen.getByRole("button", { name: "网络与代理" }));
    expect(
      await screen.findByRole("heading", { level: 2, name: "网络与代理" }),
    ).toBeInTheDocument();
    const sgBtn = await screen.findByRole("button", { name: "选择节点 新加坡 01" });
    fireEvent.click(sgBtn);
    expect(await screen.findByText("代理修改待应用")).toBeInTheDocument();

    // 1. External Cmd+K jump back to original initialSection="general" with incremented navigationSeq:
    // Canceling dirty confirmation keeps the user on "网络与代理".
    rerender(renderPanel("general", "general.defaultIdeMode", 2));
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("heading", { level: 2, name: "网络与代理" })).toBeInTheDocument();

    // 2. Confirming dirty prompt jumps back to "general", highlights target, and clears stale proxyDirty bar.
    rerender(renderPanel("general", "general.defaultIdeMode", 3));
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("heading", { level: 2, name: "通用" })).toBeInTheDocument();
    });
    await waitFor(() => {
      const target = container.querySelector('[data-settings-search-id="general.defaultIdeMode"]');
      expect(target).toHaveAttribute("data-settings-search-highlighted", "true");
    });
    expect(screen.queryByRole("button", { name: "定位到代理" })).toBeNull();
  });
});
