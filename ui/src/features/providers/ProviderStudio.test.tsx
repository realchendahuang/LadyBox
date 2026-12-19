import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MotionRoot } from "../../motion";
import { resolveInitialSection, SettingsPanel, type SettingsValues } from "../../settings";
import { useIdeStore } from "../../stores/ide";
import { IdeWorkspaceView } from "../ide/IdeWorkspaceView";
import { formatNetworkModeLabel } from "./providerHelpers";
import { ProviderStudioPanel } from "./ProviderStudioPanel";
import { ProviderStudioSection } from "./ProviderStudioSection";
import type {
  ClaudeProviderDraft,
  ClaudeProviderPreset,
  ClaudeProviderRecord,
  ClaudeProvidersState,
  ClaudeProviderTestResult,
} from "./types";
import { useClaudeProviders } from "./useClaudeProviders";

const mockGet = vi.fn<(path: string) => Promise<unknown>>();
const mockPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const mockPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const mockDelete = vi.fn<(path: string) => Promise<unknown>>();

function resolveMockPath(url: string, options?: { params?: { path?: Record<string, string> } }) {
  let resolved = url;
  for (const [key, value] of Object.entries(options?.params?.path ?? {})) {
    resolved = resolved.replace(`{${key}}`, value);
  }
  return resolved;
}

vi.mock("../../api", () => ({
  api: vi.fn(async () => ({})),
  apiClient: {
    GET: async (url: string) => ({
      data: await mockGet(url),
      response: { ok: true, status: 200 },
    }),
    POST: async (
      url: string,
      options?: { params?: { path?: Record<string, string> }; body?: unknown },
    ) => ({
      data: await mockPost(resolveMockPath(url, options), options?.body),
      response: { ok: true, status: 200 },
    }),
    PUT: async (
      url: string,
      options?: { params?: { path?: Record<string, string> }; body?: unknown },
    ) => ({
      data: await mockPut(resolveMockPath(url, options), options?.body),
      response: { ok: true, status: 200 },
    }),
    DELETE: async (url: string, options?: { params?: { path?: Record<string, string> } }) => ({
      data: await mockDelete(resolveMockPath(url, options)),
      response: { ok: true, status: 200 },
    }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
  writeClipboard: vi.fn(async () => {}),
  native: vi.fn(async () => ({})),
  nativeAvailable: () => false,
}));

vi.mock("../remote/RemoteView", () => ({
  RemoteView: () => <div data-testid="drawer-remote-view" />,
}));

const SAMPLE_PRESETS: readonly ClaudeProviderPreset[] = [
  {
    id: "magpie",
    name: "Magpie 本机路由",
    category: "local",
    description: "本机单端口桥接直连，无需外网代理",
    default_base_url: "http://127.0.0.1:3425",
    auth_mode: "auth_token",
    default_models: { default_model: "group/deepseek-v4.1-flash" },
    suggested_models: ["group/deepseek-v4.1-flash", "claude-sonnet-4-6"],
    accent: "#c96442",
    icon_key: "magpie",
    requires_api_key: false,
  },
  {
    id: "deepseek",
    name: "DeepSeek 官方",
    category: "cn",
    description: "DeepSeek Anthropic 兼容接口",
    default_base_url: "https://api.deepseek.com/anthropic",
    auth_mode: "auth_token",
    default_models: { default_model: "deepseek-chat", opus_model: "deepseek-reasoner" },
    suggested_models: ["deepseek-chat", "deepseek-reasoner"],
    accent: "#4d6bfe",
    icon_key: "deepseek",
    requires_api_key: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    category: "global",
    description: "多模型统一路由",
    default_base_url: "https://openrouter.ai/api",
    auth_mode: "auth_token",
    default_models: {},
    suggested_models: ["anthropic/claude-sonnet-4.5"],
    accent: "#6366f1",
    icon_key: "openrouter",
    requires_api_key: true,
  },
  {
    id: "custom",
    name: "自定义接口",
    category: "custom",
    description: "任意 Anthropic 兼容接口",
    default_base_url: "",
    auth_mode: "auth_token",
    default_models: {},
    suggested_models: [],
    accent: "#7c6f64",
    icon_key: "custom",
    requires_api_key: false,
  },
];

const MAGPIE_PROVIDER: ClaudeProviderRecord = {
  id: "prov-magpie",
  name: "Magpie",
  preset_id: "magpie",
  icon_key: "magpie",
  base_url: "http://127.0.0.1:3425",
  auth_mode: "auth_token",
  network_mode: "auto",
  target_kind: "host_loopback",
  has_api_key: false,
  default_model: "claude-sonnet-4-6",
  disable_nonessential_traffic: true,
};

const DEEPSEEK_PROVIDER: ClaudeProviderRecord = {
  id: "prov-deepseek",
  name: "DeepSeek 官方",
  preset_id: "deepseek",
  icon_key: "deepseek",
  base_url: "https://api.deepseek.com/anthropic",
  auth_mode: "auth_token",
  network_mode: "direct",
  target_kind: "cloud",
  has_api_key: true,
  api_key_preview: "••••9f2a",
  default_model: "deepseek-chat",
  opus_model: "deepseek-reasoner",
  sonnet_model: "deepseek-chat",
  disable_nonessential_traffic: true,
};

const SAMPLE_PROVIDERS: readonly ClaudeProviderRecord[] = [MAGPIE_PROVIDER, DEEPSEEK_PROVIDER];

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function makeSettings(): SettingsValues {
  return {
    keyboard: "mac",
    dns_url: "https://1.1.1.1/dns-query",
    timezone: "Etc/UTC",
    locale: "en_US.UTF-8",
    browser_language: "en-US",
    auto_timezone: false,
    claude_terminal_command: "claude",
  };
}

function ProviderStudioMountHarness() {
  const store = useClaudeProviders(true);
  return (
    <ProviderStudioPanel store={store} onConfirm={vi.fn(async () => true)} onNotify={vi.fn()} />
  );
}

describe("ProviderStudioSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useIdeStore.getState().reset();
  });

  it("filters presets, creates a local Magpie provider with live model probe, and activates immediately", async () => {
    const onCreate = vi.fn(async (draft: ClaudeProviderDraft): Promise<ClaudeProviderRecord> => ({
      id: "prov-new-1",
      name: draft.name,
      preset_id: draft.preset_id,
      icon_key: draft.icon_key,
      base_url: draft.base_url,
      auth_mode: draft.auth_mode,
      network_mode: draft.network_mode,
      target_kind: "host_loopback",
      has_api_key: Boolean(draft.api_key),
      default_model: draft.default_model,
      disable_nonessential_traffic: draft.disable_nonessential_traffic,
    }));
    const onActivate = vi.fn(async () => {});
    const onCloseSettings = vi.fn();
    const onTestDraft = vi.fn(async (): Promise<ClaudeProviderTestResult> => ({
      ok: true,
      latency_ms: 48,
      status_code: 200,
      effective_route: "host_loopback",
      models: ["claude-sonnet-4-6", "deepseek-v4.1-flash"],
      message: "ok",
    }));

    const emptyState: ClaudeProvidersState = {
      active_mode: "subscription",
      active_provider_id: "",
      bridge_running: false,
      providers: [],
      presets: SAMPLE_PRESETS,
    };

    render(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={emptyState}
          onRefresh={vi.fn()}
          onCreate={onCreate}
          onUpdate={vi.fn()}
          onDelete={vi.fn()}
          onActivate={onActivate}
          onDeactivate={vi.fn()}
          onTestSaved={vi.fn()}
          onTestDraft={onTestDraft}
          onConfirm={vi.fn(async () => true)}
          onCloseSettings={onCloseSettings}
        />
      </MotionRoot>,
    );

    expect(screen.getByText("官方 Claude 订阅")).toBeInTheDocument();
    expect(screen.getByText("暂无自定义供应商")).toBeInTheDocument();

    // Filter preset category to 本机网关
    fireEvent.click(screen.getByRole("radio", { name: "本机网关" }));
    expect(screen.getByRole("button", { name: /Magpie 本机路由/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /DeepSeek 官方/ })).toBeNull();

    // Click Magpie preset -> opens modal prefilled with loopback URL & local bridge lock
    fireEvent.click(screen.getByRole("button", { name: /Magpie 本机路由/ }));
    const dialog = await screen.findByRole("dialog", { name: "添加模型供应商" });
    expect(within(dialog).getByLabelText("显示名称")).toHaveValue("Magpie 本机路由");
    expect(within(dialog).getByLabelText("接口地址（Base URL）")).toHaveValue(
      "http://127.0.0.1:3425",
    );
    expect(within(dialog).getByText("本机桥接（自动锁定）")).toBeInTheDocument();

    // Probe models from unsaved draft and pick from returned quick model chips
    fireEvent.click(within(dialog).getByRole("button", { name: "测试并获取模型列表" }));
    await waitFor(() => {
      expect(onTestDraft).toHaveBeenCalledTimes(1);
    });
    expect(
      await within(dialog).findByText(/已连通 · 48 ms · 本机桥接 · 获取到 2 个模型/),
    ).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "claude-sonnet-4-6" }));
    expect(within(dialog).getByLabelText("默认模型")).toHaveValue("claude-sonnet-4-6");

    // Click primary "保存并启用" button (no checkbox required) and auto-close settings on success
    expect(within(dialog).getByRole("button", { name: "仅保存" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存并启用" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Magpie 本机路由",
          base_url: "http://127.0.0.1:3425",
          network_mode: "auto",
          default_model: "claude-sonnet-4-6",
          disable_nonessential_traffic: true,
        }),
      );
      expect(onActivate).toHaveBeenCalledWith("prov-new-1");
      expect(onCloseSettings).toHaveBeenCalledTimes(1);
    });
  });

  it("supports card probe, edit with key preservation/clear, switch activation, deactivate, and modal-confirmed delete", async () => {
    const onActivate = vi.fn(async () => {});
    const onDeactivate = vi.fn(async () => {});
    const onUpdate = vi.fn(
      async (_id: string, draft: ClaudeProviderDraft): Promise<ClaudeProviderRecord> => ({
        ...DEEPSEEK_PROVIDER,
        name: draft.name,
        default_model: draft.default_model,
      }),
    );
    const onDelete = vi.fn(async () => {});
    const onTestSaved = vi.fn(async (): Promise<ClaudeProviderTestResult> => ({
      ok: true,
      latency_ms: 142,
      status_code: 200,
      models: ["deepseek-chat", "deepseek-reasoner"],
      message: "ok",
    }));
    const onConfirm = vi.fn(async () => true);

    const activeState: ClaudeProvidersState = {
      active_mode: "provider",
      active_provider_id: "prov-magpie",
      bridge_running: true,
      providers: SAMPLE_PROVIDERS,
      presets: SAMPLE_PRESETS,
    };

    render(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={activeState}
          onRefresh={vi.fn()}
          onCreate={vi.fn()}
          onUpdate={onUpdate}
          onDelete={onDelete}
          onActivate={onActivate}
          onDeactivate={onDeactivate}
          onTestSaved={onTestSaved}
          onTestDraft={vi.fn()}
          onConfirm={onConfirm}
        />
      </MotionRoot>,
    );

    // Active summary banner & card badges (no redundant disabled "当前使用中" footer button)
    expect(screen.getByText("自定义供应商 · Magpie")).toBeInTheDocument();
    expect(screen.getByText("使用中")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Magpie 当前使用中" })).toBeNull();
    expect(screen.getByText("+2 档映射")).toBeInTheDocument();
    expect(screen.getByText("密钥 ••••9f2a")).toBeInTheDocument();

    // Test saved DeepSeek card via overflow menu -> displays latency pill
    fireEvent.click(screen.getByRole("button", { name: "更多操作 DeepSeek 官方" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "测试连接" }));
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenCalledWith("prov-deepseek", expect.any(AbortSignal));
    });
    expect(await screen.findByText("142 ms")).toBeInTheDocument();

    // Activate DeepSeek card
    fireEvent.click(screen.getByRole("button", { name: "启用 DeepSeek 官方" }));
    await waitFor(() => {
      expect(onActivate).toHaveBeenCalledWith("prov-deepseek");
    });

    // Deactivate back to official Claude subscription
    fireEvent.click(screen.getByRole("button", { name: "切回官方订阅" }));
    await waitFor(() => {
      expect(onDeactivate).toHaveBeenCalledTimes(1);
    });

    // Edit DeepSeek card via overflow menu: empty key disables toggle button; typing a key enables visibility toggle
    fireEvent.click(screen.getByRole("button", { name: "更多操作 DeepSeek 官方" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
    const editDialog = await screen.findByRole("dialog", { name: "编辑供应商 · DeepSeek 官方" });
    const keyInput = within(editDialog).getByLabelText("API Key / Auth Token");
    expect(keyInput).toHaveAttribute("placeholder", "已配置（留空保持不变）");
    expect(keyInput).toHaveAttribute("type", "password");
    const revealBtn = within(editDialog).getByRole("button", { name: "显示密钥" });
    expect(revealBtn).toBeDisabled();

    fireEvent.change(keyInput, { target: { value: "sk-live-secret" } });
    expect(revealBtn).toBeEnabled();
    fireEvent.click(revealBtn);
    expect(keyInput).toHaveAttribute("type", "text");

    fireEvent.click(within(editDialog).getByRole("button", { name: "清除密钥" }));
    expect(within(editDialog).getByText("保存时将清除密钥")).toBeInTheDocument();

    fireEvent.click(within(editDialog).getByRole("button", { name: /高级模型映射与选项/ }));
    expect(within(editDialog).getByLabelText("Opus 模型")).toHaveValue("deepseek-reasoner");

    fireEvent.click(within(editDialog).getByRole("button", { name: "保存修改" }));
    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith(
        "prov-deepseek",
        expect.objectContaining({
          clear_api_key: true,
          opus_model: "deepseek-reasoner",
        }),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Delete active provider via overflow menu goes through onConfirm modal (never window.confirm)
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Magpie" }));
    const deleteItem = await screen.findByRole("menuitem", { name: "删除" });
    expect(deleteItem.className).toContain("danger");
    fireEvent.click(deleteItem);
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "删除供应商「Magpie」？",
          confirm: "确认删除",
        }),
      );
      expect(onDelete).toHaveBeenCalledWith("prov-magpie");
    });
  });

  it("wires SettingsPanel providers section to typed OpenAPI endpoints for create, activate, update, and delete", async () => {
    expect(resolveInitialSection("providers", {})).toBe("providers");
    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/providers") {
        return {
          active_mode: "subscription",
          active_provider_id: "",
          bridge_running: false,
          providers: SAMPLE_PROVIDERS,
          presets: SAMPLE_PRESETS,
        };
      }
      return {};
    });
    mockPost.mockImplementation(async (url: string) => {
      if (url === "/api/providers") {
        return {
          provider: { ...MAGPIE_PROVIDER, id: "prov-created", name: "Magpie 本地" },
          active_mode: "subscription",
        };
      }
      if (url === "/api/providers/prov-created/activate") {
        return {
          ok: true,
          active_mode: "provider",
          active_provider_id: "prov-created",
          bridge_running: true,
          ide_restarted: true,
          provider: { ...MAGPIE_PROVIDER, id: "prov-created", name: "Magpie 本地" },
        };
      }
      return { ok: true };
    });
    mockPut.mockResolvedValue({
      provider: { ...DEEPSEEK_PROVIDER, name: "DeepSeek 新名" },
      active_mode: "subscription",
      bridge_restarted: false,
    });
    mockDelete.mockResolvedValue({ ok: true, active_mode: "subscription" });

    const onClose = vi.fn();
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <MotionRoot reducedMotion="always">
          <SettingsPanel
            current={makeSettings()}
            status={{ ready: true, vm_running: true }}
            initialSection="providers"
            onClose={onClose}
            onSaved={vi.fn()}
            onConfirm={vi.fn(async () => true)}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: "模型供应商" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "DeepSeek 官方" })).toBeInTheDocument();

    // Create + activate via real useClaudeProviders hook -> verifies ProviderMutationResponse unwrapping & auto-close
    fireEvent.click(screen.getByRole("button", { name: /Magpie 本机路由/ }));
    const createDialog = await screen.findByRole("dialog", { name: "添加模型供应商" });
    fireEvent.change(within(createDialog).getByLabelText("显示名称"), {
      target: { value: "Magpie 本地" },
    });
    fireEvent.click(within(createDialog).getByRole("button", { name: "保存并启用" }));

    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith(
        "/api/providers",
        expect.objectContaining({
          name: "Magpie 本地",
          base_url: "http://127.0.0.1:3425",
          network_mode: "auto",
        }),
      );
      expect(mockPost).toHaveBeenCalledWith("/api/providers/prov-created/activate", undefined);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    // Delete via overflow menu calls DELETE /api/providers/{id}
    fireEvent.click(screen.getByRole("button", { name: "更多操作 DeepSeek 官方" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    await waitFor(() => {
      expect(mockDelete).toHaveBeenCalledWith("/api/providers/prov-deepseek");
    });
  });

  it("switches providers directly from IdeSidebar grouped menu and renders active pill in IdeHeader", async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return {
          active_project: "/host/alpha",
          updated_at: "2026-11-29T12:00:00Z",
          projects: [
            {
              workspace: "/host/alpha",
              name: "alpha",
              guest_folder: "/workspace/alpha",
              sessions: [],
            },
          ],
        };
      }
      return {};
    });

    let ticketCount = 0;
    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      if (url === "/api/ide/ticket") {
        ticketCount += 1;
        return {
          url: `http://localhost:18444/?ticket=tok-${ticketCount}`,
          origin: "http://localhost:18444",
          port: 18444,
          project: "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: "pure",
          expires_at: "2026-11-29T12:05:00Z",
        };
      }
      if (url === "/api/ide/account") {
        return { ok: true, account_id: (body as { account_id?: string })?.account_id };
      }
      return { ok: true };
    });

    const onActivateProvider = vi.fn(async () => {});
    const onManageProviders = vi.fn();

    const { container } = render(
      <QueryClientProvider client={makeQueryClient()}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
            active_mode: "provider",
            active_provider_id: "prov-magpie",
            active_provider_name: "Magpie",
            active_provider_model: "claude-sonnet-4-6",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={false}
          settingsOpen={false}
          ready
          busy={false}
          accounts={[]}
          providersState={{
            active_mode: "provider",
            active_provider_id: "prov-magpie",
            bridge_running: true,
            providers: SAMPLE_PROVIDERS,
            presets: SAMPLE_PRESETS,
          }}
          onActivateProvider={onActivateProvider}
          onManageProviders={onManageProviders}
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={vi.fn()}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(1);
    });

    // Header pill displays active custom provider and opens unified model/provider switcher dropdown
    const headerPill = screen.getByRole("button", {
      name: "当前模型供应商 Magpie claude-sonnet-4-6",
    });
    expect(headerPill).toBeInTheDocument();
    fireEvent.click(headerPill);
    const headerMenu = screen.getByRole("menu", { name: "快速切换模型与供应商" });
    expect(
      within(headerMenu).getByRole("menuitem", { name: "管理模型供应商…" }),
    ).toBeInTheDocument();
    fireEvent.click(within(headerMenu).getByRole("menuitem", { name: "管理模型供应商…" }));
    expect(onManageProviders).toHaveBeenCalledTimes(1);

    // Sidebar bottom switcher opens grouped menu with official subscription + custom providers
    fireEvent.click(screen.getByRole("button", { name: "Magpie" }));
    const menu = screen.getByRole("menu", { name: "切换 Claude 账号与模型供应商" });
    expect(within(menu).getByText("Claude 官方订阅")).toBeInTheDocument();
    expect(within(menu).getByText("自定义供应商")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "管理供应商…" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "管理 Claude 账号…" })).toBeInTheDocument();

    // Clicking DeepSeek activates it and reloads iframe with a fresh ticket
    fireEvent.click(within(menu).getByRole("menuitem", { name: /DeepSeek 官方/ }));
    await waitFor(() => {
      expect(onActivateProvider).toHaveBeenCalledWith("prov-deepseek");
      expect(ticketCount).toBe(2);
    });

    // Switching back to official default account calls /api/ide/account and reloads iframe
    fireEvent.click(screen.getByRole("button", { name: "Magpie" }));
    const menuAgain = screen.getByRole("menu", { name: "切换 Claude 账号与模型供应商" });
    fireEvent.click(within(menuAgain).getByRole("menuitem", { name: /默认账号/ }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/account", { account_id: "default" });
      expect(ticketCount).toBe(3);
    });
  });

  it("reloads canvas, invalidates provider cache, and refreshes sidebar menu on external ideStatus source transitions", async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return {
          active_project: "/host/alpha",
          updated_at: "2026-11-29T12:00:00Z",
          projects: [
            {
              workspace: "/host/alpha",
              name: "alpha",
              guest_folder: "/workspace/alpha",
              sessions: [],
            },
          ],
        };
      }
      return {};
    });

    let ticketCount = 0;
    mockPost.mockImplementation(async (url: string) => {
      if (url === "/api/ide/ticket") {
        ticketCount += 1;
        return {
          url: `http://localhost:18444/?ticket=ext-${ticketCount}`,
          origin: "http://localhost:18444",
          port: 18444,
          project: "/host/alpha",
          guest_folder: "/workspace/alpha",
          mode: "pure",
          expires_at: "2026-11-29T12:05:00Z",
        };
      }
      return { ok: true };
    });

    const queryClient = makeQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const onRefreshProviders = vi.fn();

    const baseProps = {
      selectedProject: "/host/alpha",
      sidebarCollapsed: false,
      settingsOpen: false,
      ready: true,
      busy: false,
      accounts: [],
      browserTabs: [],
      onRefreshProviders,
      onOpenProject: vi.fn(),
      onManageAccounts: vi.fn(),
      onManageProviders: vi.fn(),
      onOpenSettings: vi.fn(),
      onNotify: vi.fn(),
      onFallbackClipboard: vi.fn(),
    };

    const { container, rerender } = render(
      <QueryClientProvider client={queryClient}>
        <IdeWorkspaceView
          {...baseProps}
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
            active_mode: "subscription",
          }}
          providersState={{
            active_mode: "subscription",
            active_provider_id: "",
            bridge_running: false,
            providers: [],
            presets: SAMPLE_PRESETS,
          }}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector("iframe")?.getAttribute("src")).toContain("ext-1");
    });

    // External API activates a provider and Control WS pushes updated ideStatus
    rerender(
      <QueryClientProvider client={queryClient}>
        <IdeWorkspaceView
          {...baseProps}
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
            active_mode: "provider",
            active_provider_id: "prov-smoke",
            active_provider_name: "Smoke Mock",
            active_provider_model: "claude-sonnet-4-6",
          }}
          providersState={{
            active_mode: "subscription",
            active_provider_id: "",
            bridge_running: false,
            providers: [],
            presets: SAMPLE_PRESETS,
          }}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(ticketCount).toBe(2);
      expect(container.querySelector("iframe")?.getAttribute("src")).toContain("ext-2");
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["ladybox", "providers"],
    });
    expect(
      screen.getByRole("button", { name: "当前模型供应商 Smoke Mock claude-sonnet-4-6" }),
    ).toBeInTheDocument();

    // Expanding sidebar switcher triggers fresh provider fetch
    fireEvent.click(screen.getByRole("button", { name: "Smoke Mock" }));
    expect(onRefreshProviders).toHaveBeenCalledTimes(1);

    // External deactivation flips ideStatus back to subscription even while providersState is momentarily stale
    rerender(
      <QueryClientProvider client={queryClient}>
        <IdeWorkspaceView
          {...baseProps}
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
            active_mode: "subscription",
            active_provider_id: "",
            active_provider_name: "",
            active_provider_model: "",
          }}
          providersState={{
            active_mode: "provider",
            active_provider_id: "prov-smoke",
            bridge_running: true,
            providers: SAMPLE_PROVIDERS,
            presets: SAMPLE_PRESETS,
          }}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(ticketCount).toBe(3);
      expect(container.querySelector("iframe")?.getAttribute("src")).toContain("ext-3");
    });
    expect(screen.queryByRole("button", { name: /当前模型供应商/ })).toBeNull();
    expect(screen.getByRole("button", { name: /默认账号/ })).toBeInTheDocument();
  });

  it("does not trigger an infinite GET /api/providers loop on mount and keeps refresh button enabled", async () => {
    let fetchCount = 0;
    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/providers") {
        fetchCount += 1;
        return {
          active_mode: "subscription",
          active_provider_id: "",
          bridge_running: false,
          providers: SAMPLE_PROVIDERS,
          presets: SAMPLE_PRESETS,
        };
      }
      return {};
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <MotionRoot reducedMotion="always">
          <ProviderStudioMountHarness />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: "DeepSeek 官方" })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "刷新供应商列表" })).toBeEnabled();
    });
    // Wait a tick to ensure no cascading re-fetches fire after settle.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fetchCount).toBeLessThanOrEqual(2);
  });

  it("surfaces onActivate error, preserves extra_env on edit, and supports grouped models with expandable chips", async () => {
    const onCreate = vi.fn(async (draft: ClaudeProviderDraft): Promise<ClaudeProviderRecord> => ({
      ...MAGPIE_PROVIDER,
      id: "prov-fail-act",
      name: draft.name,
    }));
    const onActivate = vi.fn(async () => {
      throw new Error("桥接端口冲突");
    });
    const onUpdate = vi.fn(
      async (_id: string, draft: ClaudeProviderDraft): Promise<ClaudeProviderRecord> => ({
        ...DEEPSEEK_PROVIDER,
        extra_env: draft.extra_env,
      }),
    );
    const onCloseSettings = vi.fn();
    const nineModels = Array.from({ length: 9 }, (_, i) => `model-discovered-${i + 1}`);
    const onTestDraft = vi.fn(async (): Promise<ClaudeProviderTestResult> => ({
      ok: true,
      latency_ms: 21,
      status_code: 200,
      effective_route: "host_loopback",
      models: nineModels,
      message: "ok",
    }));

    const providerWithExtraEnv: ClaudeProviderRecord = {
      ...DEEPSEEK_PROVIDER,
      extra_env: { CUSTOM_FLAG: "keep-me" },
    };

    render(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={{
            active_mode: "subscription",
            active_provider_id: "",
            bridge_running: false,
            providers: [providerWithExtraEnv],
            presets: SAMPLE_PRESETS,
          }}
          onRefresh={vi.fn()}
          onCreate={onCreate}
          onUpdate={onUpdate}
          onDelete={vi.fn()}
          onActivate={onActivate}
          onDeactivate={vi.fn()}
          onTestSaved={vi.fn()}
          onTestDraft={onTestDraft}
          onConfirm={vi.fn(async () => true)}
          onCloseSettings={onCloseSettings}
        />
      </MotionRoot>,
    );

    // 1. Edit via overflow menu preserves extra_env instead of silently clearing it
    fireEvent.click(screen.getByRole("button", { name: "更多操作 DeepSeek 官方" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
    const editDialog = await screen.findByRole("dialog", { name: "编辑供应商 · DeepSeek 官方" });
    fireEvent.click(within(editDialog).getByRole("button", { name: "保存修改" }));
    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith(
        "prov-deepseek",
        expect.objectContaining({
          extra_env: { CUSTOM_FLAG: "keep-me" },
        }),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 2. Create with 9 discovered models -> expandable chips + grouped dropdown + surfaces activation error
    fireEvent.click(screen.getByRole("button", { name: /Magpie 本机路由/ }));
    const createDialog = await screen.findByRole("dialog", { name: "添加模型供应商" });
    fireEvent.click(within(createDialog).getByRole("button", { name: "测试并获取模型列表" }));

    expect(
      await within(createDialog).findByRole("button", { name: "展开全部（9）" }),
    ).toBeInTheDocument();
    expect(within(createDialog).queryByRole("button", { name: "model-discovered-9" })).toBeNull();
    fireEvent.click(within(createDialog).getByRole("button", { name: "展开全部（9）" }));
    expect(
      within(createDialog).getByRole("button", { name: "model-discovered-9" }),
    ).toBeInTheDocument();

    // Dropdown groups discovered vs preset models with mono font
    fireEvent.click(within(createDialog).getByRole("button", { name: "展开默认模型候选项" }));
    const listbox = screen.getByRole("listbox", { name: "默认模型选项" });
    expect(listbox.className).toContain("font-mono");
    expect(within(listbox).getByText("接口返回")).toBeInTheDocument();
    expect(within(listbox).getByText("预设参考")).toBeInTheDocument();

    // Save & activate fails -> error shown in page alert and settings stay open
    fireEvent.click(within(createDialog).getByRole("button", { name: "保存并启用" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("桥接端口冲突");
    expect(onCloseSettings).not.toHaveBeenCalled();
  });

  it("guards against double submit, discards stale draft probes, shows offline proxy warnings, and invalidates safety armor", async () => {
    let resolveCreate!: (record: ClaudeProviderRecord) => void;
    const onCreate = vi.fn(
      () =>
        new Promise<ClaudeProviderRecord>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    let resolveStaleProbe!: (result: ClaudeProviderTestResult) => void;
    const onTestDraft = vi.fn(
      () =>
        new Promise<ClaudeProviderTestResult>((resolve) => {
          resolveStaleProbe = resolve;
        }),
    );
    const onActivate = vi.fn(async () => ({
      ok: true,
      active_mode: "provider" as const,
      active_provider_id: "prov-proxy-1",
      bridge_running: true,
      ide_restarted: false,
      provider: { ...DEEPSEEK_PROVIDER, id: "prov-proxy-1", network_mode: "proxy" as const },
      warning: "当前处于离线模式，需先开启内置代理后该供应商请求才可连通。",
      proxy_offline: true,
    }));
    const onConfigureProxy = vi.fn();
    const onCloseSettings = vi.fn();

    render(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={{
            active_mode: "subscription",
            active_provider_id: "",
            bridge_running: false,
            providers: [],
            presets: SAMPLE_PRESETS,
          }}
          setupProxy
          onConfigureProxy={onConfigureProxy}
          onRefresh={vi.fn()}
          onCreate={onCreate}
          onUpdate={vi.fn()}
          onDelete={vi.fn()}
          onActivate={onActivate}
          onDeactivate={vi.fn()}
          onTestSaved={vi.fn()}
          onTestDraft={onTestDraft}
          onConfirm={vi.fn(async () => true)}
          onCloseSettings={onCloseSettings}
        />
      </MotionRoot>,
    );

    fireEvent.click(screen.getByRole("button", { name: /DeepSeek 官方/ }));
    const dialog = await screen.findByRole("dialog", { name: "添加模型供应商" });

    // Start a draft probe, then edit Base URL before it resolves -> stale probe result must be discarded
    fireEvent.click(within(dialog).getByRole("button", { name: "测试并获取模型列表" }));
    await waitFor(() => expect(onTestDraft).toHaveBeenCalledTimes(1));
    fireEvent.change(within(dialog).getByLabelText("接口地址（Base URL）"), {
      target: { value: "https://api.example.com/anthropic" },
    });
    resolveStaleProbe({
      ok: true,
      latency_ms: 99,
      models: ["stale-model-should-not-appear"],
      message: "stale",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(within(dialog).queryByText("stale-model-should-not-appear")).toBeNull();
    expect(within(dialog).queryByText(/99 ms/)).toBeNull();

    // Double-click "保存并启用" synchronously -> onCreate must only be called once
    const submitBtn = within(dialog).getByRole("button", { name: "保存并启用" });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    expect(onCreate).toHaveBeenCalledTimes(1);

    resolveCreate({ ...DEEPSEEK_PROVIDER, id: "prov-proxy-1", network_mode: "proxy" });
    expect(
      await screen.findByText("当前处于离线模式，需先开启内置代理后该供应商请求才可连通。"),
    ).toBeInTheDocument();
    expect(onCloseSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "去配置代理" }));
    expect(onConfigureProxy).toHaveBeenCalledTimes(1);

    // Verify useClaudeProviders invalidates safety armor on activate
    const queryClient = makeQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    mockGet.mockResolvedValue({
      active_mode: "subscription",
      active_provider_id: "",
      bridge_running: false,
      providers: [DEEPSEEK_PROVIDER],
      presets: SAMPLE_PRESETS,
    });
    mockPost.mockResolvedValue({
      ok: true,
      active_mode: "provider",
      active_provider_id: "prov-deepseek",
      bridge_running: true,
      ide_restarted: true,
      provider: DEEPSEEK_PROVIDER,
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MotionRoot reducedMotion="always">
          <ProviderStudioMountHarness />
        </MotionRoot>
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "启用 DeepSeek 官方" }));
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ["ladybox", "safety", "armor"],
      });
    });
  });

  it("shows quick start-environment CTA when a provider is pre-provisioned in sleeping state and passes danger confirm on delete", async () => {
    const onStartEnvironment = vi.fn();
    const onConfirm = vi.fn(async () => true);
    const onDelete = vi.fn(async () => {});
    const onCloseSettings = vi.fn();
    const onNotify = vi.fn();

    render(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={{
            active_mode: "provider",
            active_provider_id: "prov-magpie",
            bridge_running: false,
            providers: SAMPLE_PROVIDERS,
            presets: SAMPLE_PRESETS,
          }}
          vmRunning={false}
          onStartEnvironment={onStartEnvironment}
          onRefresh={vi.fn()}
          onCreate={vi.fn(async () => MAGPIE_PROVIDER)}
          onUpdate={vi.fn()}
          onDelete={onDelete}
          onActivate={vi.fn(async () => {})}
          onDeactivate={vi.fn()}
          onTestSaved={vi.fn()}
          onTestDraft={vi.fn()}
          onConfirm={onConfirm}
          onNotify={onNotify}
          onCloseSettings={onCloseSettings}
        />
      </MotionRoot>,
    );

    const startBtn = screen.getByRole("button", { name: "立即启动环境" });
    fireEvent.click(startBtn);
    expect(onStartEnvironment).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "更多操作 Magpie" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "删除供应商「Magpie」？",
          danger: true,
        }),
      );
      expect(onDelete).toHaveBeenCalledWith("prov-magpie");
    });
  });

  it("clears offline activation warnings when setupProxy turns false and aborts in-flight card tests on delete or unmount", async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveCardTest!: (res: ClaudeProviderTestResult) => void;
    const onTestSaved = vi.fn(
      (_id: string, signal?: AbortSignal) =>
        new Promise<ClaudeProviderTestResult>((resolve) => {
          capturedSignal = signal;
          resolveCardTest = resolve;
        }),
    );
    const onDelete = vi.fn(async () => {});
    const onActivate = vi.fn(async () => ({
      ok: true,
      active_mode: "provider" as const,
      active_provider_id: "prov-deepseek",
      bridge_running: true,
      ide_restarted: false,
      provider: { ...DEEPSEEK_PROVIDER, network_mode: "proxy" as const },
      warning: "当前处于离线模式，配置代理后可连通。",
      proxy_offline: true,
    }));

    const state: ClaudeProvidersState = {
      active_mode: "subscription",
      active_provider_id: "",
      bridge_running: false,
      providers: [DEEPSEEK_PROVIDER],
      presets: SAMPLE_PRESETS,
    };

    const { rerender } = render(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={state}
          setupProxy={true}
          activationWarning="当前处于离线模式，配置代理后可连通。"
          onRefresh={vi.fn()}
          onCreate={vi.fn()}
          onUpdate={vi.fn()}
          onDelete={onDelete}
          onActivate={onActivate}
          onDeactivate={vi.fn()}
          onTestSaved={onTestSaved}
          onTestDraft={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </MotionRoot>,
    );

    // Offline warning appears on activation while setupProxy=true
    fireEvent.click(screen.getByRole("button", { name: "启用 DeepSeek 官方" }));
    expect(await screen.findByText("当前处于离线模式，配置代理后可连通。")).toBeInTheDocument();

    // Switching back online (setupProxy=false) automatically clears stale offline warnings
    rerender(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={state}
          setupProxy={false}
          activationWarning="当前处于离线模式，配置代理后可连通。"
          onRefresh={vi.fn()}
          onCreate={vi.fn()}
          onUpdate={vi.fn()}
          onDelete={onDelete}
          onActivate={onActivate}
          onDeactivate={vi.fn()}
          onTestSaved={onTestSaved}
          onTestDraft={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </MotionRoot>,
    );
    await waitFor(() => {
      expect(screen.queryByText("当前处于离线模式，配置代理后可连通。")).toBeNull();
    });

    // Start card test via overflow menu, then delete the card while test is in flight -> signal must abort and late result must not appear
    fireEvent.click(screen.getByRole("button", { name: "更多操作 DeepSeek 官方" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "测试连接" }));
    await waitFor(() => {
      expect(onTestSaved).toHaveBeenCalledWith("prov-deepseek", expect.any(AbortSignal));
      expect(capturedSignal?.aborted).toBe(false);
    });

    fireEvent.click(screen.getByRole("button", { name: "更多操作 DeepSeek 官方" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    await waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true);
      expect(onDelete).toHaveBeenCalledWith("prov-deepseek");
    });

    await act(async () => {
      resolveCardTest({ ok: true, latency_ms: 555, models: [], message: "ghost" });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByText("555 ms")).toBeNull();
  });

  it("shows honest neutral unauthenticated official account banner and uses container-query grid for narrow windows", () => {
    const onConfigureProxy = vi.fn();
    const emptyState: ClaudeProvidersState = {
      active_mode: "subscription",
      active_provider_id: "",
      bridge_running: false,
      providers: [],
      presets: SAMPLE_PRESETS,
    };

    const { container } = render(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={emptyState}
          setupProxy={true}
          officialAccountCount={0}
          onConfigureProxy={onConfigureProxy}
          onRefresh={vi.fn()}
          onCreate={vi.fn()}
          onUpdate={vi.fn()}
          onDelete={vi.fn()}
          onActivate={vi.fn()}
          onDeactivate={vi.fn()}
          onTestSaved={vi.fn()}
          onTestDraft={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </MotionRoot>,
    );

    const modeSection = screen.getByRole("region", { name: "当前运行模式" });
    expect(within(modeSection).getByText("官方 Claude 订阅")).toBeInTheDocument();
    expect(within(modeSection).getByText("未登录")).toBeInTheDocument();
    expect(screen.queryByText(/当前会话使用已登录的 Claude 官方订阅账号/)).toBeNull();
    // Status dot must be neutral, not green bg-success
    expect(modeSection.querySelector(".bg-success")).toBeNull();

    fireEvent.click(within(modeSection).getByRole("button", { name: "去配置代理" }));
    expect(onConfigureProxy).toHaveBeenCalledTimes(1);

    // Preset grid uses container query @[680px]:grid-cols-2 inside @container so 900x720 narrow window collapses to 1 column
    expect(container.querySelector(".provider-studio")?.className).toContain("@container");
    const presetSection = screen.getByRole("region", { name: "从预设快速创建" });
    const presetGrid = presetSection.querySelector(".grid");
    expect(presetGrid?.className).toContain("@[680px]:grid-cols-2");
    expect(presetGrid?.className).not.toContain("sm:grid-cols-2");
  });

  it("applies preset default network mode, shows Base URL & Anthropic direct hints, and submits extra_env controls", async () => {
    const template = SAMPLE_PROVIDERS[1];
    if (!template) throw new Error("missing sample provider");
    const onCreate = vi.fn(async (draft: ClaudeProviderDraft) => ({
      ...template,
      id: "prov-new",
      name: draft.name,
      base_url: draft.base_url,
      network_mode: draft.network_mode,
      extra_env: draft.extra_env,
    }));
    const presetsWithDefaults: ClaudeProviderPreset[] = [
      ...SAMPLE_PRESETS,
      {
        id: "anthropic-api",
        name: "Anthropic API",
        category: "global",
        description: "官方 API",
        default_base_url: "https://api.anthropic.com",
        auth_mode: "api_key",
        default_network_mode: "proxy",
        default_models: { default_model: "claude-sonnet-4-6" },
        suggested_models: ["claude-sonnet-4-6", "claude-opus-4-6"],
        accent: "#d97757",
        icon_key: "anthropic",
        requires_api_key: true,
      },
    ];
    const state: ClaudeProvidersState = {
      active_mode: "subscription",
      active_provider_id: "",
      bridge_running: false,
      providers: [],
      presets: presetsWithDefaults,
    };

    render(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={state}
          onRefresh={vi.fn()}
          onCreate={onCreate}
          onUpdate={vi.fn()}
          onDelete={vi.fn()}
          onActivate={vi.fn()}
          onDeactivate={vi.fn()}
          onTestSaved={vi.fn()}
          onTestDraft={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </MotionRoot>,
    );

    // Open create modal from Anthropic API preset -> defaults to network_mode "proxy"
    fireEvent.click(screen.getByRole("button", { name: /Anthropic API/ }));
    const dialog = screen.getByRole("dialog");
    const proxyBtn = within(dialog).getByRole("radio", { name: "经代理" });
    expect(proxyBtn).toHaveAttribute("aria-checked", "true");

    // Switching official Anthropic API to direct displays anti-ban host-IP warning
    fireEvent.click(within(dialog).getByRole("radio", { name: "直连该接口" }));
    expect(within(dialog).getByText(/官方 Anthropic 接口建议选择「经代理」/)).toBeInTheDocument();

    // Pasting trailing /v1/messages displays Base URL hint
    fireEvent.change(within(dialog).getByLabelText("接口地址（Base URL）"), {
      target: { value: "https://api.deepseek.com/anthropic/v1/messages" },
    });
    expect(within(dialog).getByText(/无需包含 \/v1\/messages/)).toBeInTheDocument();

    // Open advanced options and configure experimental betas toggle + API_TIMEOUT_MS
    fireEvent.click(within(dialog).getByRole("button", { name: /高级模型映射与选项/ }));
    fireEvent.click(within(dialog).getByRole("switch", { name: "禁用实验性 Beta 请求头" }));
    fireEvent.change(within(dialog).getByLabelText("API 超时 (ms)"), {
      target: { value: "120000" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "仅保存" }));
    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledTimes(1);
    });
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        network_mode: "direct",
        extra_env: expect.objectContaining({
          CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
          API_TIMEOUT_MS: "120000",
        }),
      }),
    );
  });

  it("supports zero-restart model hot-switch from IdeHeader and surfaces proxy offline warnings on provider switch", async () => {
    const magpieSample = SAMPLE_PROVIDERS[0];
    const deepseekSample = SAMPLE_PROVIDERS[1];
    if (!magpieSample || !deepseekSample) throw new Error("missing sample providers");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSwitchProviderModel = vi.fn(async () => ({ ok: true }));
    const onActivateProvider = vi.fn(async () => ({
      ok: true,
      active_mode: "provider" as const,
      active_provider_id: "prov-deepseek",
      bridge_running: true,
      ide_restarted: true,
      proxy_offline: true,
      warning: "当前处于离线模式，配置并启用代理节点前模型请求将无法连通。",
      provider: deepseekSample,
    }));
    const onNotify = vi.fn();

    let ticketCount = 0;
    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return {
          data: {
            active_project: "/host/alpha",
            projects: [{ workspace: "/host/alpha", name: "alpha", sessions: [] }],
          },
          error: undefined,
          response: new Response(null, { status: 200 }),
        };
      }
      if (url === "/api/ide/diff") {
        return {
          data: {
            project: "/host/alpha",
            branch: "main",
            dirty_count: 0,
            insertions: 0,
            deletions: 0,
            is_git_repo: true,
            files: [],
          },
          error: undefined,
          response: new Response(null, { status: 200 }),
        };
      }
      return { data: undefined, error: undefined, response: new Response(null, { status: 200 }) };
    });
    mockPost.mockImplementation(async (url: string) => {
      if (url === "/api/ide/ticket") {
        ticketCount += 1;
        return {
          data: {
            url: `http://localhost:18444/?folder=/home/dev/Projects/alpha&t=${ticketCount}`,
            project: "/host/alpha",
            guest_folder: "/home/dev/Projects/alpha",
          },
          error: undefined,
          response: new Response(null, { status: 200 }),
        };
      }
      return {
        data: { ok: true },
        error: undefined,
        response: new Response(null, { status: 200 }),
      };
    });

    const providersWithCache: ClaudeProvidersState = {
      active_mode: "provider",
      active_provider_id: "prov-magpie",
      bridge_running: true,
      providers: [
        {
          ...magpieSample,
          cached_models: ["claude-sonnet-4-6", "claude-opus-4-6", "deepseek-chat"],
        },
        deepseekSample,
      ],
      presets: SAMPLE_PRESETS,
    };

    render(
      <QueryClientProvider client={queryClient}>
        <IdeWorkspaceView
          ideStatus={{
            available: true,
            running: true,
            mode: "pure",
            origin: "http://localhost:18444",
            port: 18444,
            active_project: "/host/alpha",
            active_account_id: "default",
            active_mode: "provider",
            active_provider_id: "prov-magpie",
            active_provider_name: "Magpie",
            active_provider_model: "claude-sonnet-4-6",
          }}
          selectedProject="/host/alpha"
          sidebarCollapsed={true}
          settingsOpen={false}
          ready={true}
          running={true}
          busy={false}
          accounts={[]}
          providersState={providersWithCache}
          onActivateProvider={onActivateProvider}
          onSwitchProviderModel={onSwitchProviderModel}
          onManageProviders={vi.fn()}
          browserTabs={[]}
          onOpenProject={vi.fn()}
          onManageAccounts={vi.fn()}
          onOpenSettings={vi.fn()}
          onNotify={onNotify}
          onFallbackClipboard={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(ticketCount).toBe(1);
    });

    // Open header pill dropdown and hot-switch model -> ZERO extra ticket reload!
    fireEvent.click(
      screen.getByRole("button", { name: "当前模型供应商 Magpie claude-sonnet-4-6" }),
    );
    const headerMenu = screen.getByRole("menu", { name: "快速切换模型与供应商" });
    expect(within(headerMenu).getByText("快速切换模型")).toBeInTheDocument();
    fireEvent.click(within(headerMenu).getByRole("menuitem", { name: "claude-opus-4-6" }));
    expect(onSwitchProviderModel).toHaveBeenCalledWith("prov-magpie", "claude-opus-4-6");
    expect(ticketCount).toBe(1);

    // Switch provider directly from header dropdown (even with sidebar collapsed!) -> warning surfaces via onNotify!
    fireEvent.click(
      screen.getByRole("button", { name: "当前模型供应商 Magpie claude-sonnet-4-6" }),
    );
    const menu2 = screen.getByRole("menu", { name: "快速切换模型与供应商" });
    fireEvent.click(within(menu2).getByRole("menuitem", { name: /DeepSeek 官方/ }));
    await waitFor(() => {
      expect(onActivateProvider).toHaveBeenCalledWith("prov-deepseek");
      expect(onNotify).toHaveBeenCalledWith(
        "当前处于离线模式，配置并启用代理节点前模型请求将无法连通。",
      );
    });
  });

  it("aligns outbound network mode labels with HostBridge wording", () => {
    expect(formatNetworkModeLabel("direct", "https://api.deepseek.com/anthropic")).toEqual({
      label: "直连该接口",
      isLocal: false,
    });
    expect(formatNetworkModeLabel("proxy", "https://api.anthropic.com")).toEqual({
      label: "经代理",
      isLocal: false,
    });
    expect(formatNetworkModeLabel("auto", "https://api.anthropic.com")).toEqual({
      label: "自动出站",
      isLocal: false,
    });
    expect(formatNetworkModeLabel("direct", "http://127.0.0.1:8080/v1")).toEqual({
      label: "本机桥接",
      isLocal: true,
    });
  });

  it("collapses long preset catalogs on demand and exposes copy URL inside provider overflow menu", async () => {
    const manyPresets: ClaudeProviderPreset[] = [
      ...SAMPLE_PRESETS,
      ...Array.from({ length: 4 }, (_, idx) => ({
        id: `extra-${idx + 1}`,
        name: `扩展供应商 ${idx + 1}`,
        category: "cn" as const,
        description: "扩展预设",
        default_base_url: `https://extra-${idx + 1}.example.com`,
        auth_mode: "auth_token" as const,
        default_models: {},
        suggested_models: [],
        accent: "#4d6bfe",
        icon_key: "custom",
        requires_api_key: true,
      })),
    ];

    const onNotify = vi.fn();
    render(
      <MotionRoot reducedMotion="always">
        <ProviderStudioSection
          state={{
            active_mode: "subscription",
            active_provider_id: "",
            bridge_running: false,
            providers: [DEEPSEEK_PROVIDER],
            presets: manyPresets,
          }}
          onRefresh={vi.fn()}
          onCreate={vi.fn()}
          onUpdate={vi.fn()}
          onDelete={vi.fn()}
          onActivate={vi.fn()}
          onDeactivate={vi.fn()}
          onTestSaved={vi.fn()}
          onTestDraft={vi.fn()}
          onConfirm={vi.fn(async () => true)}
          onNotify={onNotify}
        />
      </MotionRoot>,
    );

    // Only first 6 presets shown by default; extra-3/4 expand on demand
    expect(screen.queryByRole("button", { name: /扩展供应商 4/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开其余 2 个预设" }));
    expect(screen.getByRole("button", { name: /扩展供应商 4/ })).toBeInTheDocument();

    // Overflow menu exposes 复制接口地址
    fireEvent.click(screen.getByRole("button", { name: "更多操作 DeepSeek 官方" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "复制接口地址" }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith("已复制接口地址");
    });
  });
});
