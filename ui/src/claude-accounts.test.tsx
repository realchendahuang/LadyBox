import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "./api/query-client";
import {
  ClaudeAccountsPanel,
  type ClaudeAccountsRegistry,
  type ClaudeAccountsTabLike,
  useClaudeAccounts,
} from "./claude-accounts";
import { MotionRoot } from "./motion";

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
  login = vi.fn(async () => {}),
}: {
  tabs?: ClaudeAccountsTabLike[];
  running?: boolean;
  login?: (id?: string) => Promise<unknown>;
}) {
  const store = useClaudeAccounts();
  return (
    <ClaudeAccountsPanel
      store={store}
      running={running}
      environmentBusy={false}
      tabs={tabs}
      login={login}
      onConfirm={vi.fn(async () => true)}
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
      screen.getByText(/此账号已绑定「Singapore 01」，与当前活动节点「US West 02」不一致/),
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

    // Rename "主力号" -> "工作主号"
    fireEvent.click(screen.getByRole("button", { name: "修改 主力号 的备注" }));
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
    fireEvent.click(screen.getByText(/调度设置/));
    fireEvent.click(screen.getByRole("combobox", { name: "新会话分配" }));
    fireEvent.click(screen.getByRole("option", { name: "按列表顺序优先" }));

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
});
