import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient, queryKeys } from "./api/query-client";
import { NetworkLatency } from "./network-latency";

const mockApi = vi.fn();
const capturedSignals: Array<AbortSignal | undefined> = [];

vi.mock("./api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  apiClient: {
    GET: async (url: string, options?: { signal?: AbortSignal }) => {
      capturedSignals.push(options?.signal);
      return {
        data: await mockApi(url.replace(/^\/api/, "")),
        response: { ok: true, status: 200 },
      };
    },
    POST: async (url: string, options?: { body?: unknown; signal?: AbortSignal }) => {
      capturedSignals.push(options?.signal);
      return {
        data: await mockApi(url.replace(/^\/api/, ""), options?.body ?? {}),
        response: { ok: true, status: 200 },
      };
    },
    DELETE: async (url: string) => ({
      data: await mockApi(url.replace(/^\/api/, "")),
      response: { ok: true, status: 200 },
    }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
}));

describe("NetworkLatency", () => {
  afterEach(() => {
    mockApi.mockReset();
    capturedSignals.length = 0;
  });

  it("stays disabled and shows idle label when disabled", () => {
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <NetworkLatency enabled={false} />
      </QueryClientProvider>,
    );

    const button = screen.getByRole("button", { name: "网络延迟：未连接" });
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("延迟 —");
    expect(mockApi).not.toHaveBeenCalled();
  });

  it("reuses cached proxy query without 3-call waterfall, forwards AbortSignal, and retests when clicked", async () => {
    mockApi.mockResolvedValueOnce({ delay: 42.4 }).mockResolvedValueOnce({ delay: 88 });

    const client = createAppQueryClient();
    client.setQueryData(queryKeys.proxy(), {
      active: true,
      running: true,
      selected: "node-1",
      revision: 1,
    });

    render(
      <QueryClientProvider client={client}>
        <NetworkLatency enabled selected="node-1" revision={1} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "网络延迟：42 ms" })).toBeInTheDocument();
    });
    expect(mockApi).toHaveBeenCalledTimes(1);
    expect(mockApi).toHaveBeenCalledWith("/proxy/delay", { node_id: "node-1" });
    expect(capturedSignals[0]).toBeInstanceOf(AbortSignal);

    fireEvent.click(screen.getByRole("button", { name: "网络延迟：42 ms" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "网络延迟：88 ms" })).toBeInTheDocument();
    });
    expect(mockApi).toHaveBeenCalledTimes(2);
  });

  it("falls back to GET /proxy when cache is cold and handles unconfigured/failed measurements", async () => {
    mockApi
      .mockResolvedValueOnce({ active: false, running: false })
      .mockResolvedValueOnce({ active: true, running: true, selected: "node-2", revision: 2 })
      .mockRejectedValueOnce(new Error("timeout"));

    const client = createAppQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <NetworkLatency enabled selected="none" revision={1} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "网络延迟：延迟 —" })).toBeInTheDocument();
    });

    rerender(
      <QueryClientProvider client={client}>
        <NetworkLatency enabled selected="node-2" revision={2} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "网络延迟：延迟不可用" })).toBeInTheDocument();
    });
  });
});
