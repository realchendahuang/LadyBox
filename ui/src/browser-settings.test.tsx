import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { BrowserSettingsPage, type BrowserSettingsPageProps } from "./browser-settings";

const mockApi = vi.fn();

vi.mock("./api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
}));

function buildSettingsProps(
  overrides: Partial<BrowserSettingsPageProps> = {},
): BrowserSettingsPageProps {
  return {
    tab: { id: "settings-1", kind: "browser-settings", url: "ladybox://settings#general" },
    tabs: [{ id: "settings-1", kind: "browser-settings", url: "ladybox://settings#general" }],
    currentHome: "https://www.bing.com/",
    layout: "horizontal",
    onLayoutChange: vi.fn(),
    onSaved: vi.fn(),
    onInternal: vi.fn(),
    onOpenPage: vi.fn(),
    onConfirm: vi.fn(async () => true),
    onSectionChange: vi.fn(),
    ...overrides,
  };
}

describe("BrowserSettingsPage", () => {
  afterEach(() => {
    mockApi.mockReset();
  });

  it("loads /browser/preferences and /browser/info via TanStack Query and saves updated home URL", async () => {
    mockApi.mockImplementation(async (path: string, body?: unknown) => {
      if (path === "/browser/info") return { product: "Chromium 135.0" };
      if (path === "/browser/preferences" && !body) {
        return { browser_home_url: "https://example.org/" };
      }
      if (path === "/browser/preferences" && body) {
        return { browser_home_url: "https://claude.ai/" };
      }
      return {};
    });

    const props = buildSettingsProps();
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <BrowserSettingsPage {...props} />
      </QueryClientProvider>,
    );

    const input = screen.getByLabelText("新标签页地址");
    await waitFor(() => {
      expect(input).toHaveValue("https://example.org/");
    });

    fireEvent.change(input, { target: { value: "https://claude.ai/" } });
    fireEvent.click(screen.getByRole("button", { name: "保存地址" }));

    await waitFor(() => {
      expect(props.onSaved).toHaveBeenCalledWith({ browser_home_url: "https://claude.ai/" });
      expect(screen.getByText("已保存")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "关于浏览器" }));
    await waitFor(() => {
      expect(screen.getByText("Chromium 135.0")).toBeInTheDocument();
    });
  });

  it("switches to appearance layout selector and filters sections on search", async () => {
    mockApi.mockResolvedValue({ browser_home_url: "https://www.bing.com/" });
    const props = buildSettingsProps();
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <BrowserSettingsPage {...props} />
      </QueryClientProvider>,
    );

    const user = userEvent.setup();
    fireEvent.click(screen.getByRole("button", { name: "外观" }));
    expect(props.onSectionChange).toHaveBeenCalledWith("appearance");
    const select = screen.getByRole("combobox", { name: "标签栏布局" });
    fireEvent.click(select);
    await user.click(screen.getByRole("option", { name: "竖排（左侧）" }));
    expect(props.onLayoutChange).toHaveBeenCalledWith("vertical");

    const search = screen.getByLabelText("搜索浏览器设置");
    fireEvent.change(search, { target: { value: "不存在的关键字" } });
    expect(screen.getByText("没有找到相关设置")).toBeInTheDocument();
  });

  it("loads privacy cookies subsection and triggers permission/clear actions", async () => {
    mockApi.mockImplementation(async (path: string) => {
      if (path === "/browser/preferences") return { browser_home_url: "https://www.bing.com/" };
      if (path === "/browser/cookies") return { cookies: [] };
      return {};
    });

    const props = buildSettingsProps({
      tab: { id: "settings-1", kind: "browser-settings", url: "ladybox://settings#privacy" },
    });
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <BrowserSettingsPage {...props} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "网站权限" }));
    expect(props.onInternal).toHaveBeenCalledWith("permissions");

    fireEvent.click(screen.getByRole("button", { name: "清除普通会话浏览数据" }));
    expect(props.onInternal).toHaveBeenCalledWith("clear");
  });
});
