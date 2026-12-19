import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceChecks } from "./device-checks";

const mockPost = vi.fn();

vi.mock("./api", () => ({
  apiClient: {
    POST: (...args: unknown[]) => mockPost(...args),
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

describe("DeviceChecks", () => {
  afterEach(() => {
    mockPost.mockReset();
  });

  it("renders natural Chinese label 浏览器标识（User Agent） in browser observation details", async () => {
    mockPost.mockResolvedValue({
      data: {
        checked_at: "2026-11-30T00:00:00Z",
        renderer_class: "virtual-gpu",
        browser: {
          user_agent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
          webgl_renderer: "ANGLE (Mesa, virgl)",
          screen_width: 1920,
          screen_height: 1080,
          device_pixel_ratio: 1,
          inner_width: 1280,
          inner_height: 720,
        },
        checks: [
          {
            id: "ua",
            title: "浏览器特征",
            status: "passed",
            evidence: "正常",
          },
        ],
      },
      response: { ok: true, status: 200 },
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <DeviceChecks />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "检测浏览器" }));

    fireEvent.click(await screen.findByRole("button", { name: "观测参数" }));
    expect(await screen.findByText("浏览器标识（User Agent）")).toBeInTheDocument();
    expect(
      screen.getByText("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"),
    ).toBeInTheDocument();
  });
});
