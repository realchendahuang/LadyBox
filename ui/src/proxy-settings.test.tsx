import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExitPolicyFields } from "./exit-policy";
import { clearProxyProbeCache, ProxySettings, type ProxyView } from "./proxy-settings";
import { useClientContextStore, useWorkbenchStore } from "./stores";

const mockApi = vi.fn();
let lastSignal: AbortSignal | undefined;

function expandPath(url: string, params?: { path?: Record<string, string> }): string {
  let out = url.replace(/^\/api/, "");
  for (const [k, v] of Object.entries(params?.path ?? {})) {
    out = out.replace(`{${k}}`, v);
  }
  return out;
}

vi.mock("./api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  apiClient: {
    GET: async (
      url: string,
      options?: { params?: { path?: Record<string, string> }; signal?: AbortSignal },
    ) => {
      lastSignal = options?.signal;
      return {
        data: await mockApi(expandPath(url, options?.params)),
        response: { ok: true, status: 200 },
      };
    },
    POST: async (
      url: string,
      options?: {
        params?: { path?: Record<string, string> };
        body?: unknown;
        signal?: AbortSignal;
      },
    ) => {
      lastSignal = options?.signal;
      return {
        data: await mockApi(expandPath(url, options?.params), options?.body ?? {}),
        response: { ok: true, status: 200 },
      };
    },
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

function makeProxyView(overrides: Partial<ProxyView> = {}): ProxyView {
  return {
    active: true,
    running: true,
    network_open: true,
    state_label: "已放行",
    core_available: true,
    port: 17896,
    selected: "n-sg",
    route: ["n-sg"],
    version: "1.19.0",
    sources: [
      {
        id: "src-1",
        name: "订阅一",
        remote: true,
        host: "sub.example.com",
        interval_hours: 24,
        updated_at: "2026-11-19T12:00:00Z",
        nodes: [
          { id: "n-sg", name: "Singapore 01", type: "vless" },
          { id: "n-us", name: "US West 02", type: "trojan" },
        ],
      },
      {
        id: "src-2",
        name: "手动来源",
        remote: false,
        interval_hours: 0,
        updated_at: "2026-11-19T12:00:00Z",
        nodes: [{ id: "n-ssh", name: "Home SSH", type: "ssh" }],
      },
    ],
    ...overrides,
  };
}

describe("ProxySettings", () => {
  afterEach(() => {
    mockApi.mockReset();
    lastSignal = undefined;
    clearProxyProbeCache();
    useClientContextStore.getState().reset();
    useWorkbenchStore.getState().reset();
  });

  it("renders summary, filters nodes by search & source, and runs latency check", async () => {
    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === "/proxy") return makeProxyView();
      if (path === "/proxy/delay" && body?.node_id === "n-us") return { delay: 67 };
      throw new Error(`unexpected api ${path}`);
    });

    const client = makeTestClient();
    render(
      <QueryClientProvider client={client}>
        <ProxySettings
          status={{ vm_running: true, location: { ip: "198.51.100.2", country: "SG" } }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("出口 · Singapore 01")).toBeInTheDocument();
    expect(screen.getByText(/198\.51\.100\.2（SG）/)).toBeInTheDocument();
    expect(screen.getByText("已放行")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("搜索节点"), { target: { value: "US West" } });
    expect(screen.getByRole("button", { name: "选择节点 US West 02" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "选择节点 Singapore 01" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "更多操作 US West 02" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "测速" }));
    expect(await screen.findByText("67 ms")).toBeInTheDocument();

    const user = userEvent.setup();
    fireEvent.change(screen.getByLabelText("搜索节点"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("combobox", { name: "节点来源" }));
    await user.click(screen.getByRole("option", { name: "手动来源" }));
    expect(screen.getByRole("button", { name: "选择节点 Home SSH" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "选择节点 US West 02" })).toBeNull();
  });

  it("switches to chain proxy mode, updates preview, confirms activation when inactive, and applies route", async () => {
    const initial = makeProxyView({ active: false, selected: "n-sg", route: ["n-sg"] });
    const updated = makeProxyView({
      active: true,
      selected: "n-us",
      route: ["n-ssh", "n-us"],
    });
    let appliedCount = 0;

    mockApi.mockImplementation(async (path: string, body?: Record<string, unknown>) => {
      if (path === "/proxy") return appliedCount > 0 ? updated : initial;
      if (path === "/proxy/route") {
        expect(body).toEqual({ node_ids: ["n-ssh", "n-us"], port: 17896 });
        return { id: "job-route-1" };
      }
      if (path === "/status") {
        appliedCount += 1;
        return { job: { id: "job-route-1", running: false, message: "代理链路已应用" } };
      }
      throw new Error(`unexpected api ${path}`);
    });

    const onApplied = vi.fn();
    const onConfirm = vi.fn(async () => true);
    const onDirty = vi.fn();

    render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: true }}
          onApplied={onApplied}
          onConfirm={onConfirm}
          onDirty={onDirty}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");
    fireEvent.click(screen.getByRole("radio", { name: "链式代理" }));
    expect(screen.getByLabelText("待应用链路")).toBeInTheDocument();

    const user = userEvent.setup();
    fireEvent.click(screen.getByRole("combobox", { name: "中转节点" }));
    await user.click(screen.getByRole("option", { name: "Home SSH" }));

    fireEvent.click(screen.getByRole("button", { name: "选择节点 US West 02" }));

    expect(screen.getByLabelText("待应用链路")).toHaveTextContent("Home SSH");
    expect(screen.getByLabelText("待应用链路")).toHaveTextContent("US West 02");
    expect(onDirty).toHaveBeenLastCalledWith(true);

    fireEvent.click(screen.getByRole("button", { name: "应用代理" }));

    await waitFor(
      () => {
        expect(onConfirm).toHaveBeenCalledWith(
          expect.objectContaining({ title: "启用内置代理并重启环境？" }),
        );
        expect(onApplied).toHaveBeenCalledTimes(1);
        expect(screen.getByText("代理链路已应用")).toBeInTheDocument();
      },
      { timeout: 2000 },
    );
  });

  it("validates SSH private key in manual source import before enabling submit", async () => {
    const view = makeProxyView();
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") return view;
      if (path === "/proxy/import") return { id: "job-import" };
      if (path === "/status")
        return { job: { id: "job-import", running: false, message: "已导入" } };
      throw new Error(`unexpected api ${path}`);
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: false }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");
    fireEvent.click(screen.getByRole("tab", { name: "订阅" }));
    fireEvent.click(screen.getByRole("button", { name: "添加来源" }));
    fireEvent.click(screen.getByRole("radio", { name: "手动节点" }));

    const user = userEvent.setup();
    fireEvent.change(screen.getByLabelText("来源名称"), { target: { value: "自建" } });
    fireEvent.change(screen.getByLabelText("节点名称"), { target: { value: "Edge" } });
    fireEvent.click(screen.getByRole("combobox", { name: "协议" }));
    await user.click(screen.getByRole("option", { name: "SSH" }));

    expect(screen.getByLabelText("端口")).toHaveValue(22);

    fireEvent.change(screen.getByLabelText("服务器"), { target: { value: "203.0.113.10" } });
    fireEvent.change(screen.getByLabelText("用户名（必填）"), { target: { value: "proxy" } });
    fireEvent.click(screen.getByRole("combobox", { name: "认证方式" }));
    await user.click(screen.getByRole("option", { name: "私钥" }));

    const submit = screen.getByRole("button", { name: "导入并验证" });
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByLabelText("私钥内容（必填）"), {
      target: {
        value: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
      },
    });
    expect(submit).toBeEnabled();

    fireEvent.click(submit);

    await waitFor(
      () => {
        expect(mockApi).toHaveBeenCalledWith(
          "/proxy/import",
          expect.objectContaining({
            name: "自建",
            interval_hours: 0,
          }),
        );
      },
      { timeout: 2000 },
    );
  });

  it("renders three direct import entry buttons in empty state and opens matching source modes with friendly placeholders", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") {
        return makeProxyView({
          active: false,
          running: false,
          network_open: false,
          selected: "",
          route: [],
          sources: [],
        });
      }
      throw new Error(`unexpected api ${path}`);
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: false }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("添加第一份代理来源")).toBeInTheDocument();
    expect(screen.queryByText("尚未配置代理节点")).toBeNull();
    expect(screen.getByRole("button", { name: "导入订阅链接" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "导入配置文件" })).toBeInTheDocument();

    // First-time offline subscription import defaults host_download to checked
    fireEvent.click(screen.getByRole("button", { name: "导入订阅链接" }));
    expect(screen.getByLabelText("通过主机网络下载")).toBeChecked();

    // Diagnostics tab keeps disabled state on restart/stop buttons when no node is selected
    fireEvent.click(screen.getByRole("tab", { name: "诊断" }));
    const restartBtn = screen.getByRole("button", { name: "应用端口并重启核心" });
    const stopBtn = screen.getByRole("button", { name: "停止核心" });
    expect(restartBtn).toBeDisabled();
    expect(restartBtn).toHaveAttribute("title", "请先在「节点」中选择并应用一个代理节点");
    expect(stopBtn).toBeDisabled();
    expect(stopBtn).toHaveAttribute("title", "内置代理核心当前未运行");

    fireEvent.click(screen.getByRole("tab", { name: "节点" }));
    fireEvent.click(screen.getByRole("button", { name: "手动添加节点" }));
    expect(screen.getByPlaceholderText("例如：日本节点")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("代理服务器域名或 IP")).toBeInTheDocument();
  });

  it("confirms port changes and cross-timezone node switches, and aborts polling cleanly on unmount", async () => {
    const view = makeProxyView({ active: true, selected: "n-sg", route: ["n-sg"], port: 17896 });
    let statusPolls = 0;
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") return view;
      if (path === "/proxy/route") return { id: "job-poll-1" };
      if (path === "/status") {
        statusPolls += 1;
        return { job: { id: "job-poll-1", running: true, message: "切换中…" } };
      }
      throw new Error(`unexpected api ${path}`);
    });

    const onApplied = vi.fn();
    const onConfirm = vi
      .fn()
      .mockResolvedValueOnce(false) // decline port change
      .mockResolvedValueOnce(true); // confirm cross-timezone node switch

    const { unmount } = render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: true }}
          autoTimezone={true}
          onApplied={onApplied}
          onConfirm={onConfirm}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");

    // Edit port on Diagnostics tab then go back to Nodes and click Apply -> must prompt port change confirmation
    fireEvent.click(screen.getByRole("tab", { name: "诊断" }));
    fireEvent.change(screen.getByLabelText("独立代理端口"), { target: { value: "17900" } });
    fireEvent.click(screen.getByRole("tab", { name: "节点" }));
    fireEvent.click(screen.getByRole("button", { name: "重新应用" }));

    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ title: "更换代理端口并重启环境？" }),
      );
    });

    // Reset port back to 17896 and switch exit node under autoTimezone -> must prompt cross-timezone confirmation
    fireEvent.click(screen.getByRole("tab", { name: "诊断" }));
    fireEvent.change(screen.getByLabelText("独立代理端口"), { target: { value: "17896" } });
    fireEvent.click(screen.getByRole("tab", { name: "节点" }));
    fireEvent.click(screen.getByRole("button", { name: "选择节点 US West 02" }));
    fireEvent.click(screen.getByRole("button", { name: "应用代理" }));

    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ title: "切换代理出口节点？" }),
      );
      expect(mockApi).toHaveBeenCalledWith("/proxy/route", {
        node_ids: ["n-us"],
        port: 17896,
      });
    });

    // Immediately unmount while polling is sleeping -> polling aborts without hitting /status or onApplied
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(statusPolls).toBe(0);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("explains disabled speed/purity controls when core is stopped, offers filter reset, renders empty sources CTA, and gates background polling on windowVisible", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") return makeProxyView({ active: false, running: false });
      if (path === "/proxy/connections")
        return { connections: [], uploadTotal: 0, downloadTotal: 0 };
      if (path === "/proxy/logs") return { lines: [] };
      throw new Error(`unexpected api ${path}`);
    });

    const { unmount } = render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: false }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");
    const speedBtn = screen.getByRole("button", { name: "测速" });
    expect(speedBtn).toBeDisabled();
    expect(speedBtn).toHaveAttribute("title", "请先应用代理节点并启动代理核心后再测速");

    fireEvent.click(screen.getByRole("button", { name: "更多节点操作" }));
    const purityMenuItem = await screen.findByRole("menuitem", { name: "纯净度体检" });
    expect(purityMenuItem).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: "更多节点操作" }));

    // No-match search offers a one-click 清空筛选 button
    fireEvent.change(screen.getByLabelText("搜索节点"), { target: { value: "no-such-node" } });
    expect(screen.getByText("没有符合搜索条件的节点。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清空筛选" }));
    expect(screen.getByRole("button", { name: "选择节点 Singapore 01" })).toBeInTheDocument();

    // Background windowVisible=false prevents connections polling
    act(() => {
      useWorkbenchStore.getState().setWindowVisible(false);
    });
    fireEvent.click(screen.getByRole("tab", { name: "连接" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockApi).not.toHaveBeenCalledWith("/proxy/connections");

    // Empty ProxySourcesTab renders guided empty card when no sources exist and form is closed
    unmount();
    act(() => {
      useWorkbenchStore.getState().setWindowVisible(true);
    });
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") {
        return makeProxyView({
          active: false,
          running: false,
          selected: "",
          route: [],
          sources: [],
        });
      }
      return {};
    });
    render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: false }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("tab", { name: "订阅" }));
    expect(await screen.findByText("尚未添加代理来源")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "导入订阅链接" }));
    expect(await screen.findByRole("heading", { name: "添加节点来源" })).toBeInTheDocument();
  });

  it("prefills the first imported node into routeDraft so Apply Proxy is immediately clickable without altering Applied semantics", async () => {
    let imported = false;
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") {
        if (!imported) {
          return makeProxyView({
            active: false,
            running: false,
            network_open: false,
            selected: "",
            route: [],
            sources: [],
          });
        }
        return makeProxyView({
          active: false,
          running: false,
          network_open: false,
          selected: "",
          route: [],
          sources: [
            {
              id: "src-first",
              name: "首份订阅",
              remote: false,
              updated_at: "2026-11-30T00:00:00Z",
              nodes: [
                { id: "n-jp-1", name: "Japan 01", type: "vless" },
                { id: "n-us-1", name: "US 01", type: "vless" },
              ],
            },
          ],
        });
      }
      if (path === "/proxy/import") {
        imported = true;
        return { id: "job-first-import" };
      }
      if (path === "/status") {
        return { job: { id: "job-first-import", running: false, message: "已导入" } };
      }
      throw new Error(`unexpected api ${path}`);
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: false }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "手动添加节点" }));
    fireEvent.change(screen.getByLabelText("节点名称"), { target: { value: "Japan 01" } });
    fireEvent.change(screen.getByLabelText("服务器"), { target: { value: "203.0.113.5" } });
    fireEvent.click(screen.getByRole("button", { name: "导入并验证" }));

    expect(await screen.findByText("待应用：Japan 01")).toBeInTheDocument();
    const applyBtn = screen.getByRole("button", { name: "应用代理" });
    expect(applyBtn).toBeEnabled();
    expect(screen.getByRole("button", { name: "选择节点 Japan 01" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Saved route stays empty until applied, so no misleading "中转" role pill appears
    expect(screen.queryByText("中转")).toBeNull();
  });

  it("prevents stale cancel-and-restart finally race, marks single node_not_loaded without aborting batch, and aborts batch on core_not_running", async () => {
    let runNumber = 0;
    const run1Resolvers: Array<(val: { delay: number }) => void> = [];
    const run2Resolvers: Array<(val: { delay: number }) => void> = [];

    mockApi.mockImplementation(
      (path: string, body?: Record<string, unknown>, _signal?: AbortSignal) => {
        if (path === "/proxy") return Promise.resolve(makeProxyView());
        if (path === "/proxy/delay") {
          const currentRun = runNumber;
          if (currentRun === 1) {
            return new Promise<{ delay: number }>((resolve) => {
              run1Resolvers.push(resolve);
            });
          }
          if (currentRun === 2) {
            return new Promise<{ delay: number }>((resolve) => {
              run2Resolvers.push(resolve);
            });
          }
          if (currentRun === 3) {
            if (body?.node_id === "n-sg") {
              const err = Object.assign(
                new Error("节点未载入核心，请先点击应用代理以载入最新节点列表"),
                { status: 400, code: "node_not_loaded" },
              );
              return Promise.reject(err);
            }
            return Promise.resolve({ delay: 77 });
          }
          if (currentRun === 4) {
            const err = Object.assign(new Error("代理核心未运行，请先应用代理节点启动核心"), {
              status: 400,
              code: "core_not_running",
            });
            return Promise.reject(err);
          }
          if (currentRun === 5) {
            if (body?.node_id === "n-sg") {
              return Promise.reject(
                Object.assign(new Error("节点测速超时或不可用"), { status: 400 }),
              );
            }
            return Promise.resolve({ delay: 88 });
          }
        }
        return Promise.reject(new Error(`unexpected api ${path}`));
      },
    );

    render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: true }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");

    // Run 1 starts and stays pending
    runNumber = 1;
    fireEvent.click(screen.getByRole("button", { name: "测速" }));
    const cancelBtn1 = await screen.findByRole("button", { name: /取消测速/ });

    // Cancel Run 1 and immediately start Run 2 before Run 1 promises settle
    fireEvent.click(cancelBtn1);
    runNumber = 2;
    fireEvent.click(screen.getByRole("button", { name: "测速" }));
    expect(await screen.findByRole("button", { name: /取消测速/ })).toBeInTheDocument();

    // Now settle Run 1's stale promises -> Run 1's finally MUST NOT reset Run 2's active state
    await act(async () => {
      for (const resolve of run1Resolvers) resolve({ delay: 999 });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: /取消测速/ })).toBeInTheDocument();
    expect(screen.queryByText("999 ms")).toBeNull();

    // Now finish Run 2 cleanly
    await act(async () => {
      for (const resolve of run2Resolvers) resolve({ delay: 42 });
      await Promise.resolve();
    });
    expect(await screen.findByRole("button", { name: "测速" })).toBeInTheDocument();
    expect(screen.getAllByText("42 ms").length).toBeGreaterThan(0);

    // Run 3: single HTTP 400 node_not_loaded marks ONLY that node "未载入核心" and continues batch for loaded nodes
    clearProxyProbeCache();
    runNumber = 3;
    fireEvent.click(screen.getByRole("button", { name: "测速" }));
    expect(await screen.findByText("未载入核心")).toBeInTheDocument();
    expect(await screen.findAllByText("77 ms")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();

    // Run 4: core_not_running aborts whole batch and shows alert without marking nodes "不可用"
    clearProxyProbeCache();
    runNumber = 4;
    fireEvent.click(screen.getByRole("button", { name: "测速" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "代理核心未运行，请先应用代理节点启动核心",
    );
    expect(screen.queryByText("不可用")).toBeNull();

    // Run 5: single-node timeout marks only that node "不可用" and continues measuring the rest
    clearProxyProbeCache();
    runNumber = 5;
    fireEvent.click(screen.getByRole("button", { name: "测速" }));
    expect(await screen.findByText("不可用")).toBeInTheDocument();
    expect(await screen.findAllByText("88 ms")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("aborts in-flight delay and purity probes before route/stop mutations and re-checks busy after applyRoute confirmation", async () => {
    const delaySignals: AbortSignal[] = [];
    let puritySignal: AbortSignal | undefined;
    mockApi.mockImplementation((path: string) => {
      if (path === "/proxy") return Promise.resolve(makeProxyView());
      if (path === "/proxy/delay") {
        if (lastSignal) delaySignals.push(lastSignal);
        return new Promise((_resolve, reject) => {
          lastSignal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      }
      if (path === "/proxy/purity") {
        puritySignal = lastSignal;
        return new Promise((_resolve, reject) => {
          lastSignal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      }
      if (path === "/proxy/route") return Promise.resolve({ id: "job-route-1" });
      if (path === "/status")
        return Promise.resolve({ job: { id: "job-route-1", running: false } });
      return Promise.reject(new Error(`unexpected api ${path}`));
    });

    let resolveConfirm!: (value: boolean) => void;
    const onConfirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const client = makeTestClient();

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <ProxySettings
          status={{ vm_running: true }}
          autoTimezone
          onApplied={vi.fn()}
          onConfirm={onConfirm}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");

    // Start both delay and purity probes
    fireEvent.click(screen.getByRole("button", { name: "测速" }));
    fireEvent.click(screen.getByRole("button", { name: "更多节点操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "纯净度体检" }));
    await waitFor(() => {
      expect(delaySignals.length).toBeGreaterThan(0);
      expect(puritySignal).toBeDefined();
    });

    // Apply route while probes are running -> confirm resolves while NOT busy -> must abort both probes and submit /proxy/route
    fireEvent.click(screen.getByRole("button", { name: "选择节点 US West 02" }));
    fireEvent.click(screen.getByRole("button", { name: "应用代理" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));

    // Simulate job becoming busy before confirm resolves -> applyRoute must abort without calling /proxy/route
    rerender(
      <QueryClientProvider client={client}>
        <ProxySettings
          status={{ vm_running: true, job: { id: "external-job", running: true } }}
          autoTimezone
          onApplied={vi.fn()}
          onConfirm={onConfirm}
        />
      </QueryClientProvider>,
    );
    resolveConfirm(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockApi).not.toHaveBeenCalledWith("/proxy/route", expect.anything());

    // Now clear external job and click stop core -> must abort in-flight delay & purity probes
    rerender(
      <QueryClientProvider client={client}>
        <ProxySettings
          status={{ vm_running: true, job: { id: "external-job", running: false } }}
          autoTimezone
          onApplied={vi.fn()}
          onConfirm={onConfirm}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("tab", { name: "诊断" }));
    fireEvent.click(screen.getByRole("button", { name: "停止核心" }));
    await waitFor(() => {
      expect(delaySignals.every((s) => s.aborted)).toBe(true);
      expect(puritySignal?.aborted).toBe(true);
    });
  });

  it("supports cancelling purity checks, caches delays/purities per connection across remounts, and separates 60/100 score scales", async () => {
    let puritySignal: AbortSignal | undefined;
    let purityAttempt = 0;

    mockApi.mockImplementation((path: string, body?: Record<string, unknown>) => {
      if (path === "/proxy") return Promise.resolve(makeProxyView());
      if (path === "/proxy/purity") {
        purityAttempt += 1;
        puritySignal = lastSignal;
        if (purityAttempt === 1) {
          return new Promise((_resolve, reject) => {
            lastSignal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        if (body?.node_id === "n-sg") {
          return Promise.resolve({
            node_id: "n-sg",
            node_name: "Singapore 01",
            active_node: true,
            country_code: "SG",
            exit_class: "hosting",
            hosting_provider: "DigitalOcean",
            general_latency_ms: 52,
            claude_latency_ms: 140,
            anthropic_latency_ms: 150,
            purity_score: 66,
            verdict: "acceptable",
            summary: "机房出口",
            checked_at: "2026-11-30T00:00:00Z",
          });
        }
        if (body?.node_id === "n-us") {
          return Promise.resolve({
            node_id: "n-us",
            node_name: "US West 02",
            active_node: false,
            exit_class: "unknown",
            general_latency_ms: 95,
            claude_latency_ms: 210,
            anthropic_latency_ms: 220,
            purity_score: 60,
            verdict: "acceptable",
            summary: "Claude 与 API 均可达",
            checked_at: "2026-11-30T00:00:00Z",
          });
        }
        return Promise.resolve({
          node_id: "n-ssh",
          node_name: "Home SSH",
          active_node: true,
          exit_class: "unknown",
          general_latency_ms: 0,
          claude_latency_ms: 0,
          anthropic_latency_ms: 0,
          purity_score: 20,
          verdict: "blocked",
          summary: "出口地区不受支持",
          checked_at: "2026-11-30T00:00:00Z",
        });
      }
      return Promise.reject(new Error(`unexpected api ${path}`));
    });

    act(() => {
      useClientContextStore.getState().setContext({ mode: "local", connection_id: "conn-a" });
    });

    const { container, unmount } = render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: true }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");

    // 1. Start purity probe via overflow menu and cancel via "取消体检" button -> signal aborts without error alert
    fireEvent.click(screen.getByRole("button", { name: "更多节点操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "纯净度体检" }));
    const cancelPurityBtn = await screen.findByRole("button", { name: "取消体检" });
    expect(screen.getByRole("button", { name: "取消体检 Singapore 01" })).toBeInTheDocument();
    fireEvent.click(cancelPurityBtn);
    expect(puritySignal?.aborted).toBe(true);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "取消体检" })).toBeNull();
    });
    expect(screen.queryByRole("alert")).toBeNull();

    // 2. Complete full (100-scale) check on active node, connectivity-only (60-scale) on n-us, and blocked on n-ssh
    fireEvent.click(screen.getByRole("button", { name: "更多节点操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "纯净度体检" }));
    expect(await screen.findByText("完整体检 66/100")).toBeInTheDocument();
    expect(screen.getByText("机房 66/100")).toBeInTheDocument();
    expect(screen.getByText("52 ms")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "更多操作 US West 02" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "体检纯净度" }));
    expect(await screen.findByText("仅测连通 60/60")).toBeInTheDocument();
    expect(screen.getByText("95 ms")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "更多操作 Home SSH" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "体检纯净度" }));
    expect(await screen.findByText("完整 20/100")).toBeInTheDocument();

    // 3. Purity sort groups full-checked non-blocked (66/100) ahead of connectivity-only (60/60) ahead of blocked (20/100)
    const user = userEvent.setup();
    fireEvent.click(screen.getByRole("combobox", { name: "节点排序" }));
    await user.click(screen.getByRole("option", { name: "纯净度从高到低" }));
    const sortedNames = [...container.querySelectorAll(".proxy-node-name")].map(
      (el) => el.textContent,
    );
    expect(sortedNames).toEqual(["Singapore 01", "US West 02", "Home SSH"]);

    // 4. Unmount and remount under same connection -> cached results remain visible immediately
    unmount();
    const remounted = render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: true }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("完整体检 66/100")).toBeInTheDocument();
    expect(screen.getByText("仅测连通 60/60")).toBeInTheDocument();
    expect(screen.getByText("52 ms")).toBeInTheDocument();

    // 5. Switch to another connection_id -> cache is isolated and previous results disappear
    act(() => {
      useClientContextStore.getState().setContext({ mode: "local", connection_id: "conn-b" });
    });
    await waitFor(() => {
      expect(screen.queryByText("完整体检 66/100")).toBeNull();
      expect(screen.queryByText("仅测连通 60/60")).toBeNull();
      expect(screen.queryByText("52 ms")).toBeNull();
    });
    remounted.unmount();
  });

  it("shows connection list truncation notice when backend total exceeds displayed slice", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") return makeProxyView();
      if (path === "/proxy/connections") {
        return {
          total: 142,
          uploadTotal: 4096,
          downloadTotal: 8192,
          connections: [
            {
              id: "c-1",
              host: "claude.ai",
              port: "443",
              network: "tcp",
              upload: 1024,
              download: 2048,
            },
            {
              id: "c-2",
              host: "api.anthropic.com",
              port: "443",
              network: "tcp",
              upload: 512,
              download: 1024,
            },
          ],
        };
      }
      throw new Error(`unexpected api ${path}`);
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: true }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");
    fireEvent.click(screen.getByRole("tab", { name: "连接" }));
    expect(await screen.findByText("仅显示前 2 / 共 142 条")).toBeInTheDocument();
  });

  it("consolidates stopped-VM active proxy status into a single summary card without contradictory stopped/unready labels", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") {
        return makeProxyView({
          active: true,
          running: false,
          network_open: false,
          state_label: "代理已停止",
        });
      }
      throw new Error(`unexpected api ${path}`);
    });

    const onStartEnvironment = vi.fn();
    const { container } = render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: false }}
          setupProxy={false}
          onStartEnvironment={onStartEnvironment}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("出口 · Singapore 01")).toBeInTheDocument();
    expect(container.querySelectorAll(".proxy-summary")).toHaveLength(1);
    expect(screen.getByText("代理已就绪")).toBeInTheDocument();
    expect(screen.queryByText(/核心未就绪/)).toBeNull();
    expect(screen.queryByText("代理已停止")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "立即启动环境" }));
    expect(onStartEnvironment).toHaveBeenCalledTimes(1);
  });

  it("exposes subscription refresh, host-network toggle, edit, and confirmed delete inside source overflow menu", async () => {
    const view = makeProxyView();
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") return view;
      if (path === "/proxy/refresh") return { id: "job-refresh" };
      if (path === "/proxy/delete") return { id: "job-delete" };
      if (path === "/status") {
        return { job: { id: "job-refresh", running: false, message: "已更新" } };
      }
      throw new Error(`unexpected api ${path}`);
    });
    const onConfirm = vi.fn(async () => true);

    render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings status={{ vm_running: true }} onApplied={vi.fn()} onConfirm={onConfirm} />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");
    fireEvent.click(screen.getByRole("tab", { name: "订阅" }));

    // Toggle host refresh and trigger refresh via overflow menu
    fireEvent.click(screen.getByRole("button", { name: "更多操作 订阅一" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "手动更新走主机网络" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "更新订阅" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/proxy/refresh", {
        id: "src-1",
        host_download: true,
      });
    });

    // Open edit form via overflow menu
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "更多操作 手动来源" })).toBeEnabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "更多操作 手动来源" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "编辑" }));
    expect(await screen.findByRole("heading", { name: "编辑来源" })).toBeInTheDocument();

    // Delete via overflow menu requires danger confirm
    fireEvent.click(screen.getByRole("button", { name: "更多操作 手动来源" }));
    const deleteItem = await screen.findByRole("menuitem", { name: "删除" });
    expect(deleteItem.className).toContain("--tone-danger-ink");
    fireEvent.click(deleteItem);
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "删除来源「手动来源」？",
          danger: true,
        }),
      );
    });
  });

  it("requires confirmation before applying a purity-blocked proxy node and shows restrained scope=any hint in ExitPolicyFields", async () => {
    clearProxyProbeCache();
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/proxy") return makeProxyView();
      if (path === "/proxy/purity") {
        return {
          node_id: "n-ssh",
          node_name: "Home SSH",
          active_node: true,
          exit_class: "unknown",
          general_latency_ms: 0,
          claude_latency_ms: 0,
          anthropic_latency_ms: 0,
          purity_score: 18,
          verdict: "blocked",
          summary: "出口地区不受支持",
          checked_at: "2026-12-19T00:00:00Z",
        };
      }
      if (path === "/proxy/route") return { id: "job-apply" };
      if (path === "/status") return { job: { id: "job-apply", running: false, message: "ok" } };
      throw new Error(`unexpected api ${path}`);
    });

    const { unmount } = render(
      <QueryClientProvider client={makeTestClient()}>
        <ProxySettings
          status={{ vm_running: true }}
          onApplied={vi.fn()}
          onConfirm={vi.fn(async () => true)}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("出口 · Singapore 01");

    // Run purity probe on n-ssh -> verdict: blocked
    fireEvent.click(screen.getByRole("button", { name: "更多操作 Home SSH" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "体检纯净度" }));
    expect(await screen.findByText("完整 18/100")).toBeInTheDocument();

    // Select n-ssh and click 应用代理 -> high-risk confirm dialog opens before /proxy/apply
    fireEvent.click(screen.getByText("Home SSH"));
    fireEvent.click(screen.getByRole("button", { name: "应用代理" }));

    expect(
      await screen.findByRole("alertdialog", { name: "确认应用高风险出口「Home SSH」？" }),
    ).toBeInTheDocument();
    expect(mockApi).not.toHaveBeenCalledWith("/proxy/route", expect.anything());

    // Cancel aborts apply
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("alertdialog", { name: "确认应用高风险出口「Home SSH」？" }),
      ).toBeNull();
    });
    expect(mockApi).not.toHaveBeenCalledWith("/proxy/route", expect.anything());

    // Re-trigger and confirm -> calls /proxy/route
    fireEvent.click(screen.getByRole("button", { name: "应用代理" }));
    await screen.findByRole("alertdialog", { name: "确认应用高风险出口「Home SSH」？" });
    fireEvent.click(screen.getByRole("button", { name: "仍要应用" }));
    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/proxy/route", { node_ids: ["n-ssh"], port: 17896 });
    });
    unmount();

    // ExitPolicyFields shows restrained single-line risk hint only when scope === "any"
    const { rerender } = render(
      <ExitPolicyFields
        value={{ mode: "dynamic", scope: "any" }}
        onChange={vi.fn()}
        onProbe={vi.fn()}
      />,
    );
    expect(screen.getByText(/已关闭跨国飘移拦截，存在异地切换风险/)).toBeInTheDocument();

    rerender(
      <ExitPolicyFields
        value={{ mode: "dynamic", scope: "country", country_code: "US" }}
        onChange={vi.fn()}
        onProbe={vi.fn()}
      />,
    );
    expect(screen.queryByText(/已关闭跨国飘移拦截，存在异地切换风险/)).toBeNull();
  });
});
