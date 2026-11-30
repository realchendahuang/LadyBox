import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useArmorReport } from "./useArmorReport";

const mockGet = vi.fn();

vi.mock("../../api", () => ({
  apiClient: {
    GET: async (url: string) => ({
      data: await mockGet(url),
      response: { ok: true, status: 200 },
    }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
}));

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
}

function ArmorHarness({ enabled, poll }: { enabled: boolean; poll?: boolean }) {
  useArmorReport(enabled, poll === undefined ? undefined : { poll });
  return null;
}

describe("useArmorReport", () => {
  afterEach(() => {
    mockGet.mockReset();
    vi.useRealTimers();
  });

  it("stops 30s background polling when poll is false and polls every 30s when poll is true", async () => {
    vi.useFakeTimers();
    mockGet.mockResolvedValue({ score: 92, active_alerts: [], modules: [] });

    const client = makeClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <ArmorHarness enabled poll={false} />
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(mockGet).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(95_000);
    });
    expect(mockGet).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={client}>
        <ArmorHarness enabled poll />
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(mockGet.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
