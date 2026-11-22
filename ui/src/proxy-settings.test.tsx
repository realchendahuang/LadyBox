import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProxySettings, type ProxyView } from "./proxy-settings";

const mockApi = vi.fn();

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
    GET: async (url: string, options?: { params?: { path?: Record<string, string> } }) => ({
      data: await mockApi(expandPath(url, options?.params)),
      response: { ok: true, status: 200 },
    }),
    POST: async (
      url: string,
      options?: { params?: { path?: Record<string, string> }; body?: unknown },
    ) => ({
      data: await mockApi(expandPath(url, options?.params), options?.body ?? {}),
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
    expect(screen.getByText(/198\.51\.100\.2 \(SG\)/)).toBeInTheDocument();
    expect(screen.getByText("已放行")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("搜索节点"), { target: { value: "US West" } });
    expect(screen.getByRole("button", { name: "选择节点 US West 02" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "选择节点 Singapore 01" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "测速 US West 02" }));
    expect(await screen.findByText("67 ms")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("搜索节点"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("combobox", { name: "节点来源" }));
    fireEvent.click(screen.getByRole("option", { name: "手动来源" }));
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
    fireEvent.click(screen.getByRole("button", { name: "链式代理" }));
    expect(screen.getByLabelText("待应用链路")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("combobox", { name: "中转节点" }));
    fireEvent.click(screen.getByRole("option", { name: "Home SSH" }));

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
    fireEvent.click(screen.getByRole("button", { name: "手动节点" }));

    fireEvent.change(screen.getByLabelText("来源名称"), { target: { value: "自建" } });
    fireEvent.change(screen.getByLabelText("节点名称"), { target: { value: "Edge" } });
    fireEvent.click(screen.getByRole("combobox", { name: "协议" }));
    fireEvent.click(screen.getByRole("option", { name: "SSH" }));

    expect(screen.getByLabelText("端口")).toHaveValue(22);

    fireEvent.change(screen.getByLabelText("服务器"), { target: { value: "203.0.113.10" } });
    fireEvent.change(screen.getByLabelText("用户名（必填）"), { target: { value: "proxy" } });
    fireEvent.click(screen.getByRole("combobox", { name: "认证方式" }));
    fireEvent.click(screen.getByRole("option", { name: "私钥" }));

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
});
