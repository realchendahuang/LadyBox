import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AboutSettings, formatCooldownRemaining } from "./about-settings";
import { queryKeys } from "./api/query-client";
import {
  AppUpdateButton,
  formatUpdateVersion,
  normalizeReleaseTag,
  useAppUpdates,
} from "./app-updates";

const mockGet = vi.fn();
const mockPost = vi.fn();
const mockPut = vi.fn();
const mockNative = vi.fn();
let mockNativeAvailable = false;

vi.mock("./api", () => ({
  apiClient: {
    GET: async (url: string) => ({
      data: await mockGet(url),
      response: { ok: true, status: 200 },
    }),
    POST: async (url: string) => ({
      data: await mockPost(url),
      response: { ok: true, status: 200 },
    }),
    PUT: async (url: string, opts?: { body?: unknown }) => ({
      data: await mockPut(url, opts?.body),
      response: { ok: true, status: 200 },
    }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
  native: (...args: unknown[]) => mockNative(...args),
  nativeAvailable: () => mockNativeAvailable,
}));

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function AppUpdatesHarness() {
  const updates = useAppUpdates();
  return <AppUpdateButton updates={updates} />;
}

function IntegratedAboutHarness() {
  const updates = useAppUpdates();
  return <AboutSettings appUpdates={updates} />;
}

describe("AboutSettings & AppUpdates", () => {
  afterEach(() => {
    mockGet.mockReset();
    mockPost.mockReset();
    mockPut.mockReset();
    mockNative.mockReset();
    mockNativeAvailable = false;
    vi.useRealTimers();
  });

  it("deduplicates identical source/release errors, runs recursive cooldown timer past 60s, and permits manual retry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const baseNow = Date.parse("2026-11-30T08:00:00Z");
    vi.setSystemTime(baseNow);

    const shared404 =
      "更新源找不到请求的版本或安装包（HTTP 404）。请稍后检查更新；需要手动安装时，请核对 LadyBox 发布页面中的对应平台文件。";
    const retryAtIso = new Date(baseNow + 150_000).toISOString();

    mockGet.mockResolvedValue({ version: "0.1.8", commit: "abcdef1234567890" });
    mockPost
      .mockResolvedValueOnce({
        build: { version: "0.1.8", commit: "abcdef1234567890" },
        checkedAt: new Date(baseNow).toISOString(),
        source: { status: "error", error: shared404, retryAt: retryAtIso },
        release: { status: "error", error: shared404, retryAt: retryAtIso },
      })
      .mockResolvedValueOnce({
        build: { version: "0.1.8", commit: "abcdef1234567890" },
        checkedAt: new Date(baseNow + 10_000).toISOString(),
        source: { status: "current", commit: "abcdef1234567890" },
        release: { status: "current", version: "0.1.8" },
      });

    expect(formatCooldownRemaining(30_000)).toBe("30 秒");
    expect(formatCooldownRemaining(150_000)).toBe("3 分钟");
    expect(formatCooldownRemaining(6 * 3600_000 - 60_000)).toBe("5 小时 59 分钟");

    render(
      <QueryClientProvider client={makeClient()}>
        <AboutSettings />
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("v0.1.8")).toBeInTheDocument();

    // First check returns identical 404 on both source and release
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Error text must appear ONLY ONCE on screen, not duplicated in both rows
    expect(screen.getAllByText(shared404)).toHaveLength(1);
    expect(screen.getByText(/重试冷却：3 分钟/)).toBeInTheDocument();

    // Button stays enabled for manual retry during cooldown
    const retryBtn = screen.getByRole("button", { name: "重试检查" });
    expect(retryBtn).toBeEnabled();

    // Advance past first 60s -> recursive timer updates remaining time (still cooling down)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByText(/重试冷却：2 分钟/)).toBeInTheDocument();

    // Advance past 150s -> cooldown finishes completely (proves recursive schedule() didn't stall at 60s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(95_000);
    });
    expect(screen.queryByText(/重试冷却：/)).toBeNull();
    expect(screen.getByRole("button", { name: "检查更新" })).toBeEnabled();

    // Trigger manual retry while cooling down (re-test 404 then click immediately)
    mockPost.mockResolvedValueOnce({
      build: { version: "0.1.8", commit: "abcdef1234567890" },
      checkedAt: new Date(Date.now()).toISOString(),
      source: {
        status: "error",
        error: shared404,
        retryAt: new Date(Date.now() + 6 * 3600_000).toISOString(),
      },
      release: {
        status: "error",
        error: shared404,
        retryAt: new Date(Date.now() + 6 * 3600_000).toISOString(),
      },
    });
    mockPost.mockResolvedValueOnce({
      build: { version: "0.1.8", commit: "abcdef1234567890" },
      checkedAt: new Date(Date.now()).toISOString(),
      source: { status: "current", commit: "abcdef1234567890" },
      release: { status: "current", version: "0.1.8" },
    });

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // Actually second mockPost call was the success one above; click again for 6h cooldown then manual retry
    expect(screen.getByText(/已与主分支同步/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const manualRetry = screen.getByRole("button", { name: "重试检查" });
    expect(manualRetry).toBeEnabled();
    fireEvent.click(manualRetry);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockPost).toHaveBeenCalledTimes(4);
    expect(screen.getByText(/已是最新版/)).toBeInTheDocument();
  });

  it("blocks automatic AppUpdateButton polling during retryAt cooldown while allowing manual click retry", async () => {
    mockNativeAvailable = true;
    const futureRetry = new Date(Date.now() + 6 * 3600_000).toISOString();
    mockNative.mockImplementation(async (_action: string, body: { operation: string }) => {
      if (body.operation === "install") {
        return {
          phase: "downloading",
          latestVersion: "0.1.9",
          receivedBytes: 50,
          totalBytes: 100,
        };
      }
      return { phase: "idle" };
    });

    render(
      <QueryClientProvider client={makeClient()}>
        <AppUpdatesHarness />
      </QueryClientProvider>,
    );

    // Push failed state with 6h retryAt cooldown via native event bridge
    act(() => {
      window.dispatchEvent(
        new CustomEvent("cage-app-update", {
          detail: {
            phase: "failed",
            latestVersion: "0.1.9",
            message: "更新源找不到安装包（HTTP 404）",
            retryAt: futureRetry,
            retryable: true,
          },
        }),
      );
    });

    const retryBtn = await screen.findByRole("button", { name: "重试更新" });
    expect(retryBtn).toBeEnabled();

    // Automatic focus re-check must stay suppressed by retryAt cooldown
    mockNative.mockClear();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mockNative).not.toHaveBeenCalledWith("appUpdate", { operation: "check" });

    // Manual click bypasses frontend retryAt cooldown and invokes install with manual flag
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("appUpdate", { operation: "install", manual: true });
    });
  });

  it("omits retry-install when check fails without latestVersion, handles downloaded phase cleanly, and unifies v version prefixes", async () => {
    expect(formatUpdateVersion("0.1.9")).toBe("v0.1.9");
    expect(formatUpdateVersion("v0.1.9")).toBe("v0.1.9");
    expect(formatUpdateVersion("V0.2.0")).toBe("v0.2.0");
    expect(formatUpdateVersion("")).toBe("");

    mockGet.mockResolvedValue({ version: "v0.1.8", commit: "abcdef1234567890" });
    mockPost.mockResolvedValue({
      build: { version: "0.1.8", commit: "abcdef1234567890" },
      source: { status: "current", commit: "abcdef1234567890" },
      release: { status: "available", version: "0.1.9" },
    });

    const run = vi.fn().mockResolvedValue(undefined);
    const baseUpdates = {
      available: true,
      startupFailure: "",
      coolingDown: false,
      run,
    };

    const { rerender } = render(
      <QueryClientProvider client={makeClient()}>
        <AboutSettings
          appUpdates={{
            ...baseUpdates,
            state: { phase: "failed", message: "更新源连接超时" },
          }}
        />
      </QueryClientProvider>,
    );

    // Build version badge must not double-prefix "vv0.1.8"
    expect(await screen.findByText("v0.1.8")).toBeInTheDocument();
    // Check failure without latestVersion must NEVER offer "重试安装" (which invokes install)
    expect(screen.queryByRole("button", { name: "重试安装" })).toBeNull();
    const retryCheckBtn = screen.getByRole("button", { name: "重试检查" });
    fireEvent.click(retryCheckBtn);
    expect(run).toHaveBeenCalledWith("check", { manual: true });
    expect(run).not.toHaveBeenCalledWith("install", expect.anything());

    // Failure WITH latestVersion offers "重试安装"
    run.mockClear();
    rerender(
      <QueryClientProvider client={makeClient()}>
        <AboutSettings
          appUpdates={{
            ...baseUpdates,
            state: { phase: "failed", latestVersion: "0.1.9", message: "下载校验失败" },
          }}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "重试安装" }));
    expect(run).toHaveBeenCalledWith("install", { manual: true });

    // Downloaded phase renders dedicated copy instead of falling through to error fallback
    rerender(
      <QueryClientProvider client={makeClient()}>
        <AboutSettings
          appUpdates={{
            ...baseUpdates,
            state: { phase: "downloaded", latestVersion: "0.1.9" },
          }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("安装包已下载，正在准备校验…")).toBeInTheDocument();
    expect(screen.getByText("进行中")).toBeInTheDocument();

    // AppUpdateButton uses unified v prefix in title
    rerender(
      <QueryClientProvider client={makeClient()}>
        <AppUpdateButton
          updates={{
            ...baseUpdates,
            state: { phase: "available", latestVersion: "0.1.9" },
          }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "下载更新" })).toHaveAttribute(
      "title",
      "更新至 v0.1.9（安装后自动重启）",
    );
  });

  it("keeps desktop update status row visible during install preflight and exposes cancel button in downloading/verifying phases", async () => {
    mockNativeAvailable = true;
    mockGet.mockResolvedValue({ version: "0.1.8", commit: "abcdef1234567890" });
    mockNative.mockImplementation(async (_action: string, body: { operation: string }) => {
      if (body.operation === "status" || body.operation === "check") {
        return { phase: "available", latestVersion: "0.1.9" };
      }
      if (body.operation === "install") {
        return { phase: "checking", latestVersion: "0.1.9" };
      }
      if (body.operation === "cancel") {
        return { phase: "available", latestVersion: "0.1.9", message: "更新已取消，可稍后继续" };
      }
      return { phase: "idle" };
    });

    render(
      <QueryClientProvider client={makeClient()}>
        <IntegratedAboutHarness />
      </QueryClientProvider>,
    );

    act(() => {
      window.dispatchEvent(
        new CustomEvent("cage-app-update", {
          detail: { phase: "available", latestVersion: "0.1.9" },
        }),
      );
    });

    const installBtn = await screen.findByRole("button", { name: "更新至 v0.1.9" });
    fireEvent.click(installBtn);

    // Install preflight stays visible with dedicated copy and secondary button does NOT say "检查中"
    expect(await screen.findByText("正在准备下载更新…")).toBeInTheDocument();
    const checkBtn = screen.getByRole("button", { name: "检查更新" });
    expect(checkBtn).toBeDisabled();
    expect(screen.queryByRole("button", { name: "检查中" })).toBeNull();

    // Downloading phase exposes progress bar + cancel button invoking native cancel even during active phase
    act(() => {
      window.dispatchEvent(
        new CustomEvent("cage-app-update", {
          detail: {
            phase: "downloading",
            latestVersion: "0.1.9",
            receivedBytes: 40,
            totalBytes: 100,
          },
        }),
      );
    });
    expect(await screen.findByText("正在下载新版本（40%）")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("appUpdate", { operation: "cancel" });
    });

    // Verifying phase also exposes cancel button
    mockNative.mockClear();
    act(() => {
      window.dispatchEvent(
        new CustomEvent("cage-app-update", {
          detail: {
            phase: "verifying",
            latestVersion: "0.1.9",
          },
        }),
      );
    });
    expect(await screen.findByText("正在校验安装包签名…")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("appUpdate", { operation: "cancel" });
    });
  });

  it("switches update channel via PUT /api/client/about and directs ad-hoc manual updates to exact release tag", async () => {
    mockNativeAvailable = true;
    mockGet.mockResolvedValue({
      version: "0.1.10",
      commit: "abcdef1234567890",
      updateChannel: "stable",
    });
    mockPut.mockResolvedValue({
      version: "0.1.10",
      commit: "abcdef1234567890",
      updateChannel: "prerelease",
    });
    mockNative.mockResolvedValue(true);

    const run = vi.fn().mockResolvedValue(undefined);
    const manualUpdates = {
      available: true,
      startupFailure: "",
      coolingDown: false,
      run,
      state: {
        phase: "available",
        latestVersion: "0.1.11-rc.1",
        prerelease: true,
        channel: "prerelease",
        installMode: "manual" as const,
        manualReason: "adhoc" as const,
      },
    };

    const { rerender } = render(
      <QueryClientProvider client={makeClient()}>
        <AboutSettings appUpdates={manualUpdates} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("v0.1.10")).toBeInTheDocument();
    // Switch from stable to prerelease channel
    fireEvent.click(screen.getByRole("button", { name: "测试版" }));
    await waitFor(() => {
      expect(mockPut).toHaveBeenCalledWith("/api/client/about", { updateChannel: "prerelease" });
      expect(run).toHaveBeenCalledWith("check", { manual: true });
    });

    // Ad-hoc build exposes direct release download instead of triggering install
    const downloadBtn = screen.getByRole("button", { name: "前往下载 v0.1.11-rc.1" });
    fireEvent.click(downloadBtn);
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("appReference", {
        kind: "releases",
        tag: "v0.1.11-rc.1",
      });
    });
    expect(run).not.toHaveBeenCalledWith("install", expect.anything());

    // Topbar AppUpdateButton also opens the exact tag directly for manual builds
    mockNative.mockClear();
    rerender(
      <QueryClientProvider client={makeClient()}>
        <AppUpdateButton updates={manualUpdates} />
      </QueryClientProvider>,
    );
    const topBtn = screen.getByRole("button", { name: "前往下载更新" });
    expect(topBtn).toHaveAttribute(
      "title",
      "发现 v0.1.11-rc.1 测试版（点击前往 GitHub Releases 下载安装包覆盖升级）",
    );
    fireEvent.click(topBtn);
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("appReference", {
        kind: "releases",
        tag: "v0.1.11-rc.1",
      });
    });
  });

  it("never triggers auto-install on manual-mode failures even with stale latestVersion, and validates release tags strictly", async () => {
    mockNativeAvailable = true;
    mockGet.mockResolvedValue({
      version: "0.1.10",
      commit: "abcdef1234567890",
      updateChannel: "prerelease",
    });
    mockPost.mockResolvedValue({
      build: { version: "0.1.10", commit: "abcdef1234567890" },
      updateChannel: "prerelease",
      source: { status: "current", commit: "abcdef1234567890" },
      release: { status: "available", version: "0.1.11-01" },
    });
    mockNative.mockResolvedValue(true);

    // Strict SemVer 2.0 release tag validation aligned with native-bridge.mjs
    expect(normalizeReleaseTag("0.1.10")).toBe("v0.1.10");
    expect(normalizeReleaseTag("V0.1.11-rc.1")).toBe("v0.1.11-rc.1");
    expect(normalizeReleaseTag("0.1.11-0.alpha")).toBe("v0.1.11-0.alpha");
    expect(normalizeReleaseTag("0.1.11-01")).toBe("");
    expect(normalizeReleaseTag("0.1.11-rc.01")).toBe("");
    expect(normalizeReleaseTag("0.1.11..1")).toBe("");
    expect(normalizeReleaseTag("0.1.11+build.1")).toBe("");
    expect(normalizeReleaseTag("0.1.11/../evil")).toBe("");

    const run = vi.fn().mockResolvedValue(undefined);
    const failedManualUpdates = {
      available: true,
      startupFailure: "",
      coolingDown: false,
      installingPreflight: false,
      run,
      state: {
        phase: "failed",
        latestVersion: "0.1.11-rc.1",
        prerelease: true,
        channel: "prerelease",
        installMode: "manual" as const,
        manualReason: "adhoc" as const,
        message: "更新源连接超时",
      },
    };

    const { rerender } = render(
      <QueryClientProvider client={makeClient()}>
        <AboutSettings appUpdates={failedManualUpdates} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("v0.1.10")).toBeInTheDocument();
    // Manual build failure with stale latestVersion must offer "重试检查", NEVER "重试安装"
    expect(screen.queryByRole("button", { name: "重试安装" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试检查" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith("check", { manual: true });
      expect(mockPost).toHaveBeenCalledTimes(1);
    });
    expect(run).not.toHaveBeenCalledWith("install", expect.anything());

    // RepositoryLink omits invalid release tag (leading-zero prerelease "0.1.11-01") when calling native appReference
    const releaseLink = await screen.findByRole("link", { name: "发行说明" });
    expect(releaseLink).toHaveAttribute(
      "href",
      "https://github.com/realchendahuang/LadyBox/releases",
    );
    fireEvent.click(releaseLink);
    await waitFor(() => {
      expect(mockNative).toHaveBeenCalledWith("appReference", { kind: "releases" });
    });

    // Current-phase copy uses nativeUpdateState.channel rather than prematurely adopting switched activeChannel
    rerender(
      <QueryClientProvider client={makeClient()}>
        <AboutSettings
          appUpdates={{
            ...failedManualUpdates,
            state: { phase: "current", channel: "stable", installMode: "manual" as const },
          }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("当前已是最新桌面版本")).toBeInTheDocument();

    // Top-bar AppUpdateButton in manual failed state invokes check (not install)
    run.mockClear();
    rerender(
      <QueryClientProvider client={makeClient()}>
        <AppUpdateButton updates={failedManualUpdates} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "重试检查" }));
    expect(run).toHaveBeenCalledWith("check", { manual: true });
    expect(run).not.toHaveBeenCalledWith("install", expect.anything());

    // Top-bar AppUpdateButton distinguishes checking vs install preflight
    rerender(
      <QueryClientProvider client={makeClient()}>
        <AppUpdateButton
          updates={{
            ...failedManualUpdates,
            installingPreflight: false,
            state: { phase: "checking", latestVersion: "0.1.11-rc.1" },
          }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "正在检查更新" })).toBeInTheDocument();

    rerender(
      <QueryClientProvider client={makeClient()}>
        <AppUpdateButton
          updates={{
            ...failedManualUpdates,
            installingPreflight: true,
            state: { phase: "checking", latestVersion: "0.1.11-rc.1" },
          }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "正在准备更新" })).toBeInTheDocument();
  });

  it("prevents channel-switch and check race conditions by locking controls, cancelling stale GETs, and re-checking cleanly", async () => {
    mockNativeAvailable = true;
    mockGet.mockResolvedValue({
      version: "0.1.10",
      commit: "abcdef1234567890",
      updateChannel: "stable",
    });

    let resolveFirstCheck!: (value: unknown) => void;
    const firstCheckPromise = new Promise((resolve) => {
      resolveFirstCheck = resolve;
    });
    let resolvePut!: (value: unknown) => void;
    const putPromise = new Promise((resolve) => {
      resolvePut = resolve;
    });

    mockPost.mockReturnValueOnce(firstCheckPromise).mockResolvedValueOnce({
      build: { version: "0.1.10", commit: "abcdef1234567890" },
      updateChannel: "prerelease",
      checkedAt: "2026-12-11T10:00:00Z",
      source: { status: "current", commit: "abcdef1234567890" },
      release: { status: "available", version: "0.1.11-rc.1", prerelease: true },
    });
    mockPut.mockReturnValueOnce(putPromise);

    const run = vi.fn().mockResolvedValue(undefined);
    const updates = {
      available: true,
      startupFailure: "",
      coolingDown: false,
      run,
      state: {
        phase: "available",
        latestVersion: "0.1.10",
        channel: "stable",
        installMode: "manual" as const,
        manualReason: "adhoc" as const,
      },
    };

    const client = makeClient();
    const cancelSpy = vi.spyOn(client, "cancelQueries");

    render(
      <QueryClientProvider client={client}>
        <AboutSettings appUpdates={updates} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("v0.1.10")).toBeInTheDocument();

    // 1. While POST /api/client/about is in flight, channel switcher is disabled to prevent races
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "测试版" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "正式版" })).toBeDisabled();
    });

    // Finish first check (stable)
    act(() => {
      resolveFirstCheck({
        build: { version: "0.1.10", commit: "abcdef1234567890" },
        updateChannel: "stable",
        checkedAt: "2026-12-11T09:59:00Z",
        source: { status: "current", commit: "abcdef1234567890" },
        release: { status: "current", version: "0.1.10" },
      });
    });
    expect(await screen.findByText(/已是最新版/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "测试版" })).toBeEnabled();

    // 2. While PUT /api/client/about is pending, primary download button is disabled and in-flight GET queries are cancelled
    fireEvent.click(screen.getByRole("button", { name: "测试版" }));
    await waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: queryKeys.client.about() });
      expect(screen.getByRole("button", { name: "前往下载 v0.1.10" })).toBeDisabled();
    });

    // Resolve PUT -> triggers native check + fresh POST check for prerelease without reverting channel
    act(() => {
      resolvePut({
        version: "0.1.10",
        commit: "abcdef1234567890",
        updateChannel: "prerelease",
      });
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "测试版" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(screen.getByText(/发现新发行版 · v0\.1\.11-rc\.1 · 测试版/)).toBeInTheDocument();
    });
    expect(mockPost).toHaveBeenCalledTimes(2);
  });
});
