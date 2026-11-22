import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { NetworkLatency } from "./network-latency";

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
      data: await mockApi(url.replace(/^\/api/, "")),
      response: { ok: true, status: 200 },
    }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
}));

describe("NetworkLatency", () => {
  afterEach(() => {
    mockApi.mockReset();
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

  it("queries /proxy and /proxy/delay via TanStack Query and retests when clicked", async () => {
    mockApi
      .mockResolvedValueOnce({ active: true, running: true, selected: "node-1", revision: 1 })
      .mockResolvedValueOnce({ delay: 42.4 })
      .mockResolvedValueOnce({ active: true, running: true, selected: "node-1", revision: 1 })
      .mockResolvedValueOnce({ active: true, running: true, selected: "node-1", revision: 1 })
      .mockResolvedValueOnce({ delay: 88 })
      .mockResolvedValueOnce({ active: true, running: true, selected: "node-1", revision: 1 });

    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <NetworkLatency enabled selected="node-1" revision={1} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "网络延迟：42 ms" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "网络延迟：42 ms" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "网络延迟：88 ms" })).toBeInTheDocument();
    });
  });

  it("handles unconfigured proxy and delay measurement failures gracefully", async () => {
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
