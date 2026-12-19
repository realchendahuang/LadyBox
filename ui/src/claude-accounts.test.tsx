import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "./api/query-client";
import {
  ClaudeAccountsPanel,
  type ClaudeAccountsRegistry,
  type ClaudeAccountsTabLike,
  useClaudeAccounts,
} from "./claude-accounts";
import { MotionRoot } from "./motion";
import { type ConfirmDialogOptions, type ConfirmDialogResult, useWorkbenchStore } from "./stores";

const mockApi = vi.fn();

vi.mock("./api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  apiClient: {
    GET: async (url: string, options?: { body?: unknown }) => ({
      data: await mockApi(url.replace(/^\/api/, ""), options?.body),
      response: { ok: true, status: 200 },
    }),
    POST: async (url: string, options?: { body?: unknown }) => ({
      data: await mockApi(url.replace(/^\/api/, ""), options?.body),
      response: { ok: true, status: 200 },
    }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
}));

function makeTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function makeRegistry(overrides: Partial<ClaudeAccountsRegistry> = {}): ClaudeAccountsRegistry {
  return {
    accounts: [
      {
        id: "acc-1",
        email: "alice@example.com",
        label: "主力号",
        organization: "Acme",
        plan: "Max",
        status: "ready",
        enabled: true,
        source: "isolated",
        bound_exit_node: "node-sg",
        quota: {
          five_hour: { used_percentage: 25, resets_at: 1_900_000_000, observed_at: 1_800_000_000 },
          seven_day: { used_percentage: 40, resets_at: 1_900_500_000, observed_at: 1_800_000_000 },
        },
      },
      {
        id: "acc-2",
        email: "bob@example.com",
        label: "备用号",
        status: "ready",
        enabled: false,
        source: "isolated",
      },
    ],
    detected: {
      id: "detected-term",
      identity: "term-ident-1",
      email: "term@example.com",
      plan: "Pro",
      organization: "TermOrg",
      status: "ready",
      enabled: true,
    },
    detection_status: "ok",
    scheduling: { mode: "balanced" },
    exit_nodes: [
      { id: "node-sg", name: "Singapore 01" },
      { id: "node-us", name: "US West 02" },
    ],
    active_exit_node: "node-us",
    shared_exit_warning: "",
    ...overrides,
  };
}

function AccountsHarness({
  tabs = [{ claude_account_id: "acc-1", closed: false }],
  running = true,
  setupProxy = false,
  visible = true,
  onConfigureProxy,
  onOpenProviders,
  onStartEnvironment,
  onConfirm = vi.fn(async () => true),
  login = vi.fn(async () => {}),
}: {
  tabs?: ClaudeAccountsTabLike[];
  running?: boolean;
  setupProxy?: boolean;
  visible?: boolean;
  onConfigureProxy?: () => void;
  onOpenProviders?: () => void;
  onStartEnvironment?: () => void;
  onConfirm?: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  login?: (id?: string) => Promise<unknown>;
}) {
  const store = useClaudeAccounts();
  return (
    <ClaudeAccountsPanel
      store={store}
      running={running}
      environmentBusy={false}
      setupProxy={setupProxy}
      visible={visible}
      onConfigureProxy={onConfigureProxy}
      onOpenProviders={onOpenProviders}
      onStartEnvironment={onStartEnvironment}
      tabs={tabs}
      login={login}
      onConfirm={onConfirm}
    />
  );
}

describe("ClaudeAccountsPanel & useClaudeAccounts", () => {
  beforeEach(() => {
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
    useWorkbenchStore.getState().reset();
    vi.useRealTimers();
  });

  it("renders profiles, quotas, active count, exit mismatch warning, and joins detected account", async () => {
    let registry = makeRegistry();
    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path.startsWith("/claude-accounts") && !body) return registry;
      if (path === "/claude-accounts" && body?.action === "usage_panel") return registry;
      if (path === "/claude-accounts" && body?.action === "join") {
        registry = makeRegistry({
          detected: undefined,
          accounts: [
            ...(registry.accounts || []),
            {
              id: "acc-term",
              email: "term@example.com",
              label: "终端号",
              status: "ready",
              enabled: true,
              source: "default",
            },
          ],
        });
        return registry;
      }
      throw new Error(`unexpected api ${path}`);
    });

    const client = makeTestClient();
    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="user">
          <AccountsHarness />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("主力号")).toBeInTheDocument();
    expect(screen.getByText("1 个终端运行中")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();
    expect(screen.getByText("40%")).toBeInTheDocument();
    expect(
      screen.getByText(/绑定节点「Singapore 01」与当前「US West 02」不一致/),
    ).toBeInTheDocument();

    expect(screen.getByText("普通终端 · 已发现，未加入")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "加入调度" }));

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/claude-accounts",
        expect.objectContaining({
          action: "join",
          identity: "term-ident-1",
        }),
      );
      expect(screen.getByText("终端号")).toBeInTheDocument();
    });
  });

  it("reacts to TanStack Query cache updates pushed from Control WS claude.accounts", async () => {
    mockApi.mockResolvedValue(makeRegistry({ detected: undefined }));

    const client = makeTestClient();
    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <AccountsHarness running={false} />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("主力号")).toBeInTheDocument();
    expect(screen.queryByText("WS 推送警告")).toBeNull();

    act(() => {
      client.setQueryData(
        queryKeys.claudeAccounts.all(),
        makeRegistry({
          detected: undefined,
          shared_exit_warning: "WS 推送警告：检测到多账号同出口风险",
        }),
      );
    });

    expect(await screen.findByText("WS 推送警告：检测到多账号同出口风险")).toBeInTheDocument();
  });

  it("toggles participation, renames account, switches to sequential mode, and reorders priority", async () => {
    let registry = makeRegistry({ detected: undefined });
    mockApi.mockImplementation(async (_path: string, body?: Record<string, unknown>) => {
      if (!body || body.action === "usage_panel") return registry;
      if (body.action === "update" && body.id === "acc-1" && "enabled" in body) {
        registry = {
          ...registry,
          accounts: registry.accounts.map((a) =>
            a.id === "acc-1" ? { ...a, enabled: Boolean(body.enabled) } : a,
          ),
        };
        return registry;
      }
      if (body.action === "update" && body.id === "acc-1" && typeof body.label === "string") {
        registry = {
          ...registry,
          accounts: registry.accounts.map((a) =>
            a.id === "acc-1" ? { ...a, label: String(body.label) } : a,
          ),
        };
        return registry;
      }
      if (body.action === "scheduling") {
        registry = {
          ...registry,
          scheduling: body.scheduling as ClaudeAccountsRegistry["scheduling"],
          accounts: Array.isArray(body.order)
            ? (body.order as string[])
                .map((id) => registry.accounts.find((a) => a.id === id))
                .filter((a): a is NonNullable<typeof a> => Boolean(a))
            : registry.accounts,
        };
        return registry;
      }
      throw new Error(`unexpected body ${JSON.stringify(body)}`);
    });

    const client = makeTestClient();
    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <AccountsHarness running={false} />
        </MotionRoot>
      </QueryClientProvider>,
    );

    await screen.findByText("主力号");

    // Rename "主力号" -> "工作主号" via overflow menu
    fireEvent.click(screen.getByRole("button", { name: "更多操作 主力号" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "修改备注" }));
    fireEvent.change(await screen.findByLabelText("账号备注"), { target: { value: "工作主号" } });
    fireEvent.click(screen.getByRole("button", { name: "保存备注" }));
    expect(await screen.findByText("工作主号")).toBeInTheDocument();

    // Toggle participation switch off for acc-1
    const toggles = screen.getAllByLabelText("参与自动分配");
    const firstToggle = toggles[0];
    if (!firstToggle) throw new Error("expected participation toggle");
    fireEvent.click(firstToggle);
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/claude-accounts",
        expect.objectContaining({ action: "update", id: "acc-1", enabled: false }),
      );
    });

    // Switch scheduling mode to sequential and move second account up
    const user = userEvent.setup();
    fireEvent.click(screen.getByText(/调度设置/));
    fireEvent.click(screen.getByRole("combobox", { name: "新会话分配" }));
    await user.click(screen.getByRole("option", { name: "按列表顺序优先" }));

    const moveUp = await screen.findByRole("button", { name: "提高 备用号 的优先级" });
    fireEvent.click(moveUp);

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith(
        "/claude-accounts",
        expect.objectContaining({
          action: "scheduling",
          order: ["acc-2", "acc-1"],
        }),
      );
    });
  });

  it("renders a quiet proxy recommendation banner at the top when setupProxy is true", async () => {
    mockApi.mockResolvedValue(makeRegistry({ accounts: [], detected: undefined }));
    const onConfigureProxy = vi.fn();
    const client = makeTestClient();

    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <AccountsHarness running={true} setupProxy={true} onConfigureProxy={onConfigureProxy} />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("未配置代理")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去配置代理" }));
    expect(onConfigureProxy).toHaveBeenCalledTimes(1);
  });

  it("handles null accounts payload in signed_out state without red error banner", async () => {
    mockApi.mockResolvedValue({
      accounts: null,
      detection_status: "signed_out",
      scheduling: { mode: "balanced" },
    });
    const client = makeTestClient();

    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <AccountsHarness running={true} setupProxy={true} />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("暂无账号")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/claude auth login/)).toBeNull();
  });

  it("shows loading label instead of offline lie while running, consolidates offline guidance, and aligns full width", async () => {
    let resolveLoad!: (value: ClaudeAccountsRegistry) => void;
    mockApi.mockImplementation(
      () =>
        new Promise<ClaudeAccountsRegistry>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const onConfigureProxy = vi.fn();
    const onOpenProviders = vi.fn();
    const client = makeTestClient();

    const { container } = render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <AccountsHarness
            tabs={[]}
            running={true}
            setupProxy={true}
            visible={true}
            onConfigureProxy={onConfigureProxy}
            onOpenProviders={onOpenProviders}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    // During initial load while VM is running, button must report loading — never "请先启动隔离环境"
    const loadingBtn = screen.getByRole("button", { name: "正在加载账号状态…" });
    expect(loadingBtn).toBeDisabled();
    expect(loadingBtn).toHaveAttribute("title", "正在加载账号状态…");
    expect(loadingBtn.getAttribute("title")).not.toContain("请先启动隔离环境");

    // Layout aligns full width with other settings pages and avoids phantom scrollbar-gutter indent
    const rootSection = container.querySelector(".claude-profiles");
    expect(rootSection?.className).not.toContain("max-w-[720px]");
    const listSection = container.querySelector(".claude-profile-list");
    expect(listSection?.className).not.toContain("scrollbar-gutter");

    // Resolve with offline signed_out state -> single consolidated guidance card, no redundant paragraphs or "点击右侧"
    await act(async () => {
      resolveLoad({
        accounts: [],
        detection_status: "signed_out",
        usage_unavailable_reason:
          "当前处于离线模式（尚未应用代理节点），配置并启用代理后可查询订阅额度",
        scheduling: { mode: "balanced" },
      });
    });

    expect(await screen.findByRole("button", { name: "登录新账号" })).toBeEnabled();
    expect(screen.getAllByText("未配置代理")).toHaveLength(1);
    expect(screen.queryByText(/点击右侧/)).toBeNull();
    expect(screen.queryByText(/当前处于离线模式（尚未应用代理节点）/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "前往模型供应商" }));
    expect(onOpenProviders).toHaveBeenCalledTimes(1);
  });

  it("requires danger confirmation for mark_banned and permanent remove, renders red remove button, and shows atomic switch completion", async () => {
    const registry = makeRegistry({
      detected: undefined,
      accounts: [
        {
          id: "acc-1",
          email: "alice@example.com",
          label: "主力号",
          status: "ready",
          enabled: true,
          source: "isolated",
        },
        {
          id: "acc-2",
          email: "archived@example.com",
          label: "已归档号",
          status: "ready",
          enabled: false,
          archived: true,
          source: "isolated",
        },
      ],
    });
    mockApi.mockResolvedValue(registry);

    const onConfirm = vi
      .fn()
      .mockResolvedValueOnce(false) // decline mark_banned
      .mockResolvedValueOnce(true) // confirm mark_banned
      .mockResolvedValueOnce(false) // decline remove
      .mockResolvedValueOnce(true); // confirm remove

    const { container } = render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <AccountsHarness tabs={[]} running={true} onConfirm={onConfirm} />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("主力号")).toBeInTheDocument();
    // Scroll container no longer forces bright --focus scrollbar color
    const listEl = container.querySelector(".claude-profile-list");
    expect(listEl?.className).not.toContain("scrollbar-color:var(--focus)");

    // Mark banned via overflow menu -> requires danger confirm
    fireEvent.click(screen.getByRole("button", { name: "更多操作 主力号" }));
    const firstBan = await screen.findByRole("menuitem", { name: "标记封禁" });
    expect(firstBan.className).toContain("--tone-danger-ink");
    fireEvent.click(firstBan);
    await waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "将「主力号」标记为已封禁？",
          danger: true,
        }),
      ),
    );
    expect(mockApi).not.toHaveBeenCalledWith(
      "/claude-accounts",
      expect.objectContaining({ action: "mark_banned" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "更多操作 主力号" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "标记封禁" }));
    await waitFor(() =>
      expect(mockApi).toHaveBeenCalledWith(
        "/claude-accounts",
        expect.objectContaining({ action: "mark_banned", id: "acc-1" }),
      ),
    );

    // Permanent remove via overflow menu -> true-red danger item and danger confirmation
    fireEvent.click(screen.getByRole("button", { name: "更多操作 已归档号" }));
    const removeItem = await screen.findByRole("menuitem", { name: "移除" });
    expect(removeItem.className).toContain("--tone-danger-ink");
    expect(removeItem.className).not.toContain("text-ink");

    fireEvent.click(removeItem);
    await waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "永久移除账号「已归档号」？",
          danger: true,
        }),
      ),
    );
    expect(mockApi).not.toHaveBeenCalledWith(
      "/claude-accounts",
      expect.objectContaining({ action: "remove" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "更多操作 已归档号" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "移除" }));
    await waitFor(() =>
      expect(mockApi).toHaveBeenCalledWith(
        "/claude-accounts",
        expect.objectContaining({ action: "remove", id: "acc-2" }),
      ),
    );

    // Atomic switch surfaces completion feedback
    fireEvent.click(screen.getByRole("button", { name: "一键切号" }));
    expect(await screen.findByText("已切换至「主力号」")).toBeInTheDocument();

    // Overflow menu exposes exit-node binding submenu
    fireEvent.click(screen.getByRole("button", { name: "更多操作 主力号" }));
    const exitSubmenuTrigger = await screen.findByRole("menuitem", { name: /绑定出口节点/ });
    fireEvent.click(exitSubmenuTrigger);
    const usRadio = await screen.findByRole("menuitemradio", { name: "US West 02" });
    fireEvent.click(usRadio);
    await waitFor(() =>
      expect(mockApi).toHaveBeenCalledWith(
        "/claude-accounts",
        expect.objectContaining({ action: "update", id: "acc-1", bound_exit_node: "node-us" }),
      ),
    );
  });

  it("matches 当前浏览器 badge via profile_id for accounts upgraded from default", async () => {
    mockApi.mockResolvedValue(
      makeRegistry({
        detected: undefined,
        active_browser_account: "prof-upgraded-01",
        accounts: [
          {
            id: "acc-legacy-id",
            profile_id: "prof-upgraded-01",
            email: "upgraded@example.com",
            label: "独立升级号",
            status: "ready",
            enabled: true,
            source: "managed",
          },
          {
            id: "acc-other",
            email: "other@example.com",
            label: "其他账号",
            status: "ready",
            enabled: true,
            source: "managed",
          },
        ],
      }),
    );

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <AccountsHarness tabs={[]} running={true} />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const upgradedCard = await screen.findByRole("article", { name: "独立升级号" });
    const otherCard = screen.getByRole("article", { name: "其他账号" });
    expect(upgradedCard).toHaveTextContent("当前浏览器");
    expect(otherCard).not.toHaveTextContent("当前浏览器");
  });

  it("explains disabled login in sleeping state, guides starting environment, and pauses polling when windowVisible is false", async () => {
    mockApi.mockResolvedValue(makeRegistry({ accounts: [], detected: undefined }));
    const onStartEnvironment = vi.fn();

    const { unmount } = render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <AccountsHarness tabs={[]} running={false} onStartEnvironment={onStartEnvironment} />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("暂无账号")).toBeInTheDocument();
    const loginBtn = screen.getByRole("button", { name: "登录新账号" });
    expect(loginBtn).toBeDisabled();
    expect(loginBtn).toHaveAttribute("title", "请先启动隔离环境后再登录新账号");

    fireEvent.click(screen.getByRole("button", { name: "立即启动环境" }));
    expect(onStartEnvironment).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockApi).toHaveBeenCalled());

    // Hide window -> background polling must stop
    vi.useFakeTimers();
    await act(async () => {
      useWorkbenchStore.getState().setWindowVisible(false);
    });
    const callsBefore = mockApi.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(mockApi.mock.calls.length).toBe(callsBefore);
    unmount();
  });

  it("gates 2s/12s polling and 1s QuotaClock countdown on native cageWindowVisible, !running, and visible prop", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const baseMs = 1_800_000_000_000;
    vi.setSystemTime(baseMs);
    const baseSec = Math.floor(baseMs / 1000);
    mockApi.mockResolvedValue(
      makeRegistry({
        detected: undefined,
        accounts: [
          {
            id: "acc-tick",
            email: "tick@example.com",
            label: "倒计时号",
            status: "ready",
            enabled: true,
            source: "isolated",
            quota: {
              five_hour: {
                used_percentage: 30,
                resets_at: baseSec + 45,
                observed_at: baseSec,
              },
            },
          },
        ],
      }),
    );

    const prevCageVisible = window.cageWindowVisible;
    window.cageWindowVisible = true;
    const client = makeTestClient();
    try {
      const { rerender, unmount } = render(
        <QueryClientProvider client={client}>
          <MotionRoot reducedMotion="always">
            <AccountsHarness tabs={[]} running={true} visible={true} />
          </MotionRoot>
        </QueryClientProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(screen.getByText("倒计时号")).toBeInTheDocument();
      expect(screen.getByText("45秒后")).toBeInTheDocument();

      // Hide via native cage-window-visibility event -> 1s countdown and 12s polling both pause
      const callsWhileVisible = mockApi.mock.calls.length;
      await act(async () => {
        window.cageWindowVisible = false;
        window.dispatchEvent(new Event("cage-window-visibility"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(mockApi.mock.calls.length).toBe(callsWhileVisible);
      expect(screen.getByText("45秒后")).toBeInTheDocument();

      // Restore native visibility -> countdown immediately catches up (45 - 15 = 30s)
      await act(async () => {
        window.cageWindowVisible = true;
        window.dispatchEvent(new Event("cage-window-visibility"));
      });
      expect(screen.getByText("30秒后")).toBeInTheDocument();

      // Stop VM (running=false) while visible -> 12s polling must NOT fire
      rerender(
        <QueryClientProvider client={client}>
          <MotionRoot reducedMotion="always">
            <AccountsHarness tabs={[]} running={false} visible={true} />
          </MotionRoot>
        </QueryClientProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      const callsAfterStop = mockApi.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(25_000);
      });
      expect(mockApi.mock.calls.length).toBe(callsAfterStop);
      unmount();
    } finally {
      window.cageWindowVisible = prevCageVisible;
      window.dispatchEvent(new Event("cage-window-visibility"));
    }
  });

  it("enforces pre-flight confirmation before login and atomic_switch under exit conflict and exposes 调整出口 action", async () => {
    const onConfigureProxy = vi.fn();
    const onConfirm = vi.fn(async () => false);
    const login = vi.fn(async () => {});
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/claude-accounts") {
        return makeRegistry({
          active_exit_node: "node-us",
          shared_exit_warning: "当前出口被多个账号共用",
          exit_alerts: [
            {
              account_id: "acc-1",
              code: "account_exit_conflict",
              severity: "high",
              message: "主力号与当前出口存在冲突",
            },
          ],
          accounts: [
            {
              id: "acc-1",
              email: "alice@example.com",
              label: "主力号",
              status: "ready",
              enabled: true,
              source: "isolated",
              bound_exit_node: "node-sg",
            },
            {
              id: "acc-2",
              email: "bob@example.com",
              label: "备用号",
              status: "ready",
              enabled: true,
              source: "isolated",
            },
          ],
          detected: undefined,
        });
      }
      return {};
    });

    const client = makeTestClient();
    render(
      <QueryClientProvider client={client}>
        <MotionRoot reducedMotion="always">
          <AccountsHarness
            running
            visible
            onConfigureProxy={onConfigureProxy}
            onConfirm={onConfirm}
            login={login}
          />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("主力号与当前出口存在冲突")).toBeInTheDocument();

    // 1. Clicking "调整出口" navigates to proxy settings
    fireEvent.click(screen.getByRole("button", { name: "调整出口" }));
    expect(onConfigureProxy).toHaveBeenCalledTimes(1);

    // 2. Clicking "登录新账号" triggers pre-flight confirmation and cancels when declined
    fireEvent.click(screen.getByRole("button", { name: "登录新账号" }));
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "当前出口存在关联风险，仍要登录新账号？",
          danger: true,
        }),
      );
    });
    expect(login).not.toHaveBeenCalled();

    // 3. Switching to mismatched/conflicting account prompts onConfirm before atomic_switch
    onConfirm.mockClear();
    const switchBtn = screen.getAllByRole("button", { name: "一键切号" })[0] as HTMLElement;
    fireEvent.click(switchBtn);
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "确认切换至「主力号」？",
          danger: true,
        }),
      );
    });
    expect(mockApi).not.toHaveBeenCalledWith(
      "/claude-accounts",
      expect.objectContaining({ action: "atomic_switch" }),
    );

    // 4. Approving confirmation proceeds with atomic_switch
    onConfirm.mockResolvedValueOnce(true);
    fireEvent.click(switchBtn);
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/claude-accounts", {
        action: "atomic_switch",
        id: "acc-1",
      });
    });
  });
});
