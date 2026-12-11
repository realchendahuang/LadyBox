import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "../../api/query-client";
import { AppearanceProvider } from "../../appearance";
import { SetupProgress } from "../../setup-progress";
import type { WorkbenchStatus } from "../../types/workbench";
import { getBoxTimePhase, getBoxWhisper, getShareCardWhisper } from "./boxAmbiance";
import {
  LADY_BOX_ALL_ASSETS,
  LADY_BOX_ASSETS,
  LADY_BOX_PLAYFUL_ASSETS,
  selectMoodImage,
  selectSpriteImage,
} from "./boxAssets";
import * as boxShareCard from "./BoxShareCard";
import { deriveBoxState, LADY_BOX_PLAYFUL_ORDER, pickTapPose } from "./boxStateMachine";
import { BoxStatusPage } from "./BoxStatusPage";
import { LadyBoxTerrarium, resolveSelectedProxyNodeLabel } from "./LadyBoxTerrarium";

function makeStatus(overrides: Partial<WorkbenchStatus> = {}): WorkbenchStatus {
  return {
    ready: true,
    vm_running: true,
    job: { running: false },
    location: { ip: "198.51.100.42", country: "Japan", city: "Tokyo" },
    safety: {
      exit_ip: "198.51.100.42",
      report: {
        checks: [
          { id: "dns", title: "DNS", state: "passed", critical: true },
          { id: "proxy", title: "Proxy", state: "passed", critical: true },
        ],
      },
    },
    ...overrides,
  };
}

describe("deriveBoxState", () => {
  it("prioritizes recovery, installing, booting, and sleeping correctly", () => {
    const recovery = deriveBoxState({
      status: makeStatus({
        vm_running: false,
        storage_recovery: { required: true, error: "disk missing" },
      }),
      network: { mode: "stopped", label: "环境已停止" },
    });
    expect(recovery.mood).toBe("recovery");

    const installing = deriveBoxState({
      status: makeStatus({ vm_running: false, job: { running: true, kind: "start" } }),
      network: { mode: "stopped", label: "环境已停止" },
      setupProgress: { phase: "image" },
    });
    expect(installing.mood).toBe("installing");

    const failedSetup = deriveBoxState({
      status: makeStatus({
        vm_running: false,
        ready: false,
        job: { running: false, kind: "start", error: "镜像下载超时" },
      }),
      network: { mode: "stopped", label: "环境已停止" },
      setupProgress: { phase: "image", label: "下载系统镜像" },
    });
    expect(failedSetup.mood).toBe("recovery");
    expect(failedSetup.meta.label).toBe("安装未完成");
    expect(failedSetup.meta.scanning).toBe(false);

    const booting = deriveBoxState({
      status: makeStatus({
        vm_running: false,
        job: { running: true, kind: "start", message: "正在启动" },
      }),
      network: { mode: "stopped", label: "环境已停止" },
    });
    expect(booting.mood).toBe("booting");

    const restarting = deriveBoxState({
      status: makeStatus({
        vm_running: true,
        ready: false,
        job: { running: true, kind: "restart", message: "正在重启隔离环境" },
      }),
      network: { mode: "stopped", label: "环境已停止" },
    });
    expect(restarting.mood).toBe("booting");
    expect(restarting.meta.label).toBe("正在重启");

    const sleeping = deriveBoxState({
      status: makeStatus({ vm_running: false, ready: false }),
      network: { mode: "stopped", label: "环境已停止" },
    });
    expect(sleeping.mood).toBe("sleeping");
    expect(sleeping.meta.label).toBe("未启动");

    const offlineSleeping = deriveBoxState({
      status: makeStatus({ vm_running: false, ready: false }),
      network: { mode: "stopped", label: "环境已停止" },
      setupProxy: true,
    });
    expect(offlineSleeping.mood).toBe("sleeping");
    expect(offlineSleeping.meta.label).toBe("未启动");

    const offlineRunning = deriveBoxState({
      status: makeStatus({ vm_running: true, ready: true }),
      network: { mode: "closed", label: "外网已关闭" },
      setupProxy: true,
    });
    expect(offlineRunning.mood).toBe("locked");
    expect(offlineRunning.meta.label).toBe("离线运行中");
  });

  it("maps checking, locked, overloaded, working, and ready_idle accurately", () => {
    const checking = deriveBoxState({
      status: makeStatus(),
      network: { mode: "checking", label: "正在检查" },
    });
    expect(checking.mood).toBe("checking");

    const locked = deriveBoxState({
      status: makeStatus(),
      network: { mode: "closed", label: "外网已关闭" },
    });
    expect(locked.mood).toBe("locked");
    expect(locked.meta.valveOpen).toBe(false);

    const overloaded = deriveBoxState({
      status: makeStatus(),
      network: { mode: "open", label: "外网已放行" },
      resources: {
        observation: {
          observed_at: "2026-11-22T00:00:00Z",
          cpu_percent: 92,
          pressure: true,
          guest: { total_bytes: 8 * 1073741824, available_bytes: 1 * 1073741824 },
        },
      },
    });
    expect(overloaded.mood).toBe("overloaded");
    expect(overloaded.cpuPercent).toBe(92);
    expect(overloaded.memoryPercent).toBe(88);

    const working = deriveBoxState({
      status: makeStatus(),
      network: { mode: "open", label: "外网已放行" },
      activeTerminalCount: 2,
    });
    expect(working.mood).toBe("working");

    const idle = deriveBoxState({
      status: makeStatus(),
      network: { mode: "open", label: "外网已放行" },
    });
    expect(idle.mood).toBe("ready_idle");
    expect(idle.exitRegionLabel).toBe("Japan · Tokyo");
    expect(idle.exitRegionLabel).not.toContain("198.51.100.42");
    expect(idle.criticalChecksPassed).toBe(2);
    expect(idle.criticalChecksTotal).toBe(2);

    // Ballooned guest memory computes percentage against configured cap and labels elastic pool
    const ballooned = deriveBoxState({
      status: makeStatus(),
      network: { mode: "open", label: "外网已放行" },
      resources: {
        configured_memory_bytes: 8 * 1073741824,
        observation: {
          observed_at: "2026-11-22T00:00:00Z",
          cpu_percent: 12,
          guest: {
            total_bytes: Math.round(2.5 * 1073741824),
            available_bytes: Math.round(1.4 * 1073741824),
          },
        },
      },
    });
    expect(ballooned.memoryPercent).toBe(14);
    expect(ballooned.memorySummary).toContain("上限 8.0 GB");
    expect(ballooned.memorySummary).toContain("弹性池 2.5 GB");
  });

  it("selects animated webp or static poster cleanly and derives playful poses", () => {
    expect(selectMoodImage("working", { animated: true })).toBe(LADY_BOX_ASSETS.working.animated);
    expect(selectMoodImage("working", { animated: false })).toBe(LADY_BOX_ASSETS.working.poster);
    expect(LADY_BOX_PLAYFUL_ORDER).toHaveLength(6);
    expect(Object.keys(LADY_BOX_ALL_ASSETS)).toHaveLength(15);
    expect(selectSpriteImage("peeking", { animated: true })).toBe(
      LADY_BOX_PLAYFUL_ASSETS.peeking.animated,
    );
    expect(selectSpriteImage("celebrating", { animated: false })).toBe(
      LADY_BOX_PLAYFUL_ASSETS.celebrating.poster,
    );
    expect(pickTapPose(1)).toBe("peeking");
    expect(pickTapPose(2)).toBe("greeting");
    expect(pickTapPose(5)).toBe("celebrating");
  });
});

describe("LadyBoxTerrarium", () => {
  it("renders mental-model sections, interactive pose on tap without speech bubble, and supports pose cycling", () => {
    const onOpenSafety = vi.fn();
    const derived = deriveBoxState({
      status: makeStatus(),
      network: { mode: "open", label: "外网已放行" },
      activeTerminalCount: 1,
    });
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <LadyBoxTerrarium
            derived={derived}
            runtimeLabel="运行中"
            projects={["/Users/demo/LadyBox"]}
            animateSprites={false}
            onOpenSafety={onOpenSafety}
          />
        </AppearanceProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("已授权项目")).toBeInTheDocument();
    expect(screen.getByText("网络代理")).toBeInTheDocument();
    expect(screen.getByText("Japan · Tokyo")).toBeInTheDocument();
    expect(screen.getByText("盒子里认真干活中")).toBeInTheDocument();

    const glassBtn = screen.getByRole("button", { name: /当前状态：/ });
    fireEvent.click(glassBtn);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("探头看看你～")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "LadyBox 隔离环境实时状态视窗" })).toHaveAttribute(
      "data-box-sprite",
      "peeking",
    );

    fireEvent.click(screen.getByRole("button", { name: "切换预览" }));
    expect(screen.getByRole("button", { name: "实时" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "检查" }));
    expect(onOpenSafety).toHaveBeenCalledTimes(1);
  });

  it("hides preview cycling control in compact welcome mode", () => {
    const derived = deriveBoxState({
      status: makeStatus({ vm_running: false, ready: false }),
      network: { mode: "stopped", label: "环境已停止" },
      setupProxy: true,
    });
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <LadyBoxTerrarium
            derived={derived}
            runtimeLabel="已停止"
            projects={[]}
            compact
            animateSprites={false}
          />
        </AppearanceProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("button", { name: /切换预览/ })).toBeNull();
  });

  it("derives custom provider bridge state without offline-error mislabeling and supports hideMicroBar", () => {
    const derived = deriveBoxState({
      status: makeStatus({
        safety: {
          gate: { mode: "closed" },
          report: { checks: [] },
        },
      }),
      network: { mode: "closed", label: "外网已关闭" },
      setupProxy: true,
      customProviderActive: true,
      activeProviderName: "Magpie 本机路由",
      activeProviderModel: "group/deepseek-v4.1-flash",
    });

    expect(derived.mood).toBe("locked");
    expect(derived.meta.label).toBe("桥接运行中");
    expect(derived.exitRegionLabel).toContain("Magpie 本机路由");
    expect(derived.meta.headline).toContain("Magpie 本机路由");

    const client = createAppQueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <LadyBoxTerrarium
            derived={derived}
            runtimeLabel="桥接运行中"
            projects={["/Users/demo/LadyBox"]}
            bridgeActive
            hideMicroBar
            animateSprites={false}
          />
        </AppearanceProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("安全桥接 · Magpie 本机路由")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "切换预览" })).toBeNull();
    // Active custom provider bridge must use success stroke, never danger red
    const dangerConduits = container.querySelectorAll('line[stroke="var(--tone-danger)"]');
    expect(dangerConduits).toHaveLength(0);
    expect(container.querySelector('line[stroke="var(--tone-success)"]')).not.toBeNull();
  });

  it("suppresses tap spark burst when animateSprites is false", () => {
    const derived = deriveBoxState({
      status: makeStatus(),
      network: { mode: "open", label: "外网已放行" },
    });
    const client = createAppQueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <LadyBoxTerrarium
            derived={derived}
            runtimeLabel="运行中"
            projects={[]}
            animateSprites={false}
          />
        </AppearanceProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /当前状态：/ }));
    expect(container.querySelector(".border-\\[var\\(--tone-accent\\)\\]\\/70")).toBeNull();
  });

  it("hides browser tab pill when environment is stopped and renders it only while running", () => {
    const onOpenBrowser = vi.fn();
    const stoppedDerived = deriveBoxState({
      status: makeStatus({ vm_running: false, ready: false }),
      network: { mode: "stopped", label: "环境已停止" },
    });
    const runningDerived = deriveBoxState({
      status: makeStatus({ vm_running: true, ready: true }),
      network: { mode: "open", label: "外网已放行" },
    });
    const client = createAppQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <LadyBoxTerrarium
            derived={stoppedDerived}
            runtimeLabel="未启动"
            projects={[]}
            browserTabCount={2}
            animateSprites={false}
            onOpenBrowser={onOpenBrowser}
          />
        </AppearanceProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("button", { name: /2 网页/ })).toBeNull();

    rerender(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <LadyBoxTerrarium
            derived={runningDerived}
            runtimeLabel="运行中"
            projects={[]}
            browserTabCount={2}
            animateSprites={false}
            onOpenBrowser={onOpenBrowser}
          />
        </AppearanceProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /2 网页/ }));
    expect(onOpenBrowser).toHaveBeenCalledTimes(1);
  });

  it("adapts time-of-day whispers and reacts with peeking sprite while dragging a Finder folder over the mail tray", () => {
    expect(getBoxTimePhase(new Date(2026, 0, 1, 8, 0))).toBe("morning");
    expect(getBoxTimePhase(new Date(2026, 0, 1, 14, 0))).toBe("afternoon");
    expect(getBoxTimePhase(new Date(2026, 0, 1, 19, 0))).toBe("evening");
    expect(getBoxTimePhase(new Date(2026, 0, 1, 23, 30))).toBe("night");
    expect(getBoxWhisper("sleeping", "night")).toContain("夜深");
    expect(getShareCardWhisper("ready_idle", "night")).not.toContain("轻敲");

    const derived = deriveBoxState({
      status: makeStatus({ vm_running: false, ready: false }),
      network: { mode: "stopped", label: "环境已停止" },
    });
    const client = createAppQueryClient();
    render(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <LadyBoxTerrarium
            derived={derived}
            runtimeLabel="未启动"
            projects={[]}
            compact
            dragProjectHover
            animateSprites={false}
          />
        </AppearanceProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("region", { name: "LadyBox 隔离环境实时状态视窗" })).toHaveAttribute(
      "data-box-sprite",
      "peeking",
    );
    expect(screen.getByText("松手投递到盒子里")).toBeInTheDocument();
    expect(screen.getByText("松手就能递进盒子里啦")).toBeInTheDocument();
  });

  it("renders Option A borderless centerpiece stage with Liquid Glass wake pill and zero outer card box", () => {
    const onWakeStart = vi.fn();
    const derived = deriveBoxState({
      status: makeStatus({ vm_running: false, ready: false }),
      network: { mode: "stopped", label: "环境已停止" },
    });
    const client = createAppQueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <LadyBoxTerrarium
            derived={derived}
            runtimeLabel="未启动"
            projects={["/Users/demo/LadyBox"]}
            compact
            animateSprites={false}
            onWakeStart={onWakeStart}
          />
        </AppearanceProvider>
      </QueryClientProvider>,
    );

    const stage = screen.getByRole("region", { name: "LadyBox 隔离环境实时状态视窗" });
    expect(stage.className).toContain("bg-transparent");
    expect(stage.className).toContain("border-0");
    expect(stage.className).not.toContain("dh-card");
    expect(container.querySelector('svg[viewBox="0 0 240 248"]')).toBeNull();

    const wakeText = screen.getByText("轻点唤醒");
    expect(wakeText.closest("[data-tone-glass-surface='true']")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "启动隔离环境" }));
    expect(onWakeStart).toHaveBeenCalledTimes(1);
  });
});

describe("SetupProgress & BoxStatusPage regressions", () => {
  it("highlights failed setup step in danger red and exposes proxy configuration button", () => {
    const onConfigureProxy = vi.fn();
    const onRetry = vi.fn();
    render(
      <SetupProgress
        job={{
          kind: "start",
          running: false,
          error: "无法拉取系统镜像，请检查代理配置",
          setup_progress: { phase: "packages", label: "安装系统软件" },
        }}
        onDetails={vi.fn()}
        onStop={vi.fn()}
        onRetry={onRetry}
        onConfigureProxy={onConfigureProxy}
      />,
    );

    const currentStep = screen.getByText("系统软件").closest("li");
    expect(currentStep).toHaveAttribute("data-stage-state", "failed");
    expect(currentStep?.className).toContain("--tone-danger");
    expect(currentStep?.className).toContain("--tone-danger-ink");

    fireEvent.click(screen.getByRole("button", { name: "配置代理" }));
    expect(onConfigureProxy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "继续安装" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("matches renamed native downloads by suggestedFilename, avoids duplicate workspace button, and routes stopped project click to project dialog", async () => {
    const onOpenProject = vi.fn();
    const onSelectProject = vi.fn();
    const onNotify = vi.fn();
    const renderSpy = vi
      .spyOn(boxShareCard, "renderBoxShareCardBlob")
      .mockResolvedValue(new Blob(["png"], { type: "image/png" }));
    const downloadSpy = vi.spyOn(boxShareCard, "downloadBlob").mockImplementation(() => {});
    const prevNativeDownload = window.cageNativeDownloadAvailable;
    window.cageNativeDownloadAvailable = true;
    const client = createAppQueryClient();

    try {
      const { rerender } = render(
        <QueryClientProvider client={client}>
          <AppearanceProvider>
            <BoxStatusPage
              status={makeStatus({ vm_running: false, ready: false })}
              network={{ mode: "stopped", label: "环境已停止" }}
              runtimeLabel="已停止"
              setupProxy={false}
              projects={["/Users/demo/LadyBox"]}
              projectGroups={[]}
              browserTabs={[]}
              claudeProfiles={{ accounts: [] } as never}
              windowVisible={false}
              onBackToWorkspace={vi.fn()}
              onSelectProject={onSelectProject}
              onStartEnvironment={vi.fn().mockResolvedValue(undefined)}
              onStopEnvironment={vi.fn().mockResolvedValue(undefined)}
              onOpenProject={onOpenProject}
              onOpenBrowser={vi.fn().mockResolvedValue(undefined)}
              onOpenSafety={vi.fn()}
              onOpenSettings={vi.fn()}
              onOpenAccounts={vi.fn()}
              onNotify={onNotify}
            />
          </AppearanceProvider>
        </QueryClientProvider>,
      );

      // Clicking a project row while stopped opens ProjectDialog rather than switching workspace
      fireEvent.click(screen.getByRole("button", { name: "LadyBox" }));
      expect(onOpenProject).toHaveBeenCalledWith("/Users/demo/LadyBox");
      expect(onSelectProject).not.toHaveBeenCalled();

      // Running state keeps a single 返回工作区 button without duplicating 进入 Claude 工作区
      rerender(
        <QueryClientProvider client={client}>
          <AppearanceProvider>
            <BoxStatusPage
              status={makeStatus({ vm_running: true, ready: true })}
              network={{ mode: "open", label: "外网已放行" }}
              runtimeLabel="运行中"
              setupProxy={false}
              projects={["/Users/demo/LadyBox"]}
              projectGroups={[]}
              browserTabs={[]}
              claudeProfiles={{ accounts: [] } as never}
              windowVisible={false}
              onBackToWorkspace={vi.fn()}
              onSelectProject={onSelectProject}
              onStartEnvironment={vi.fn().mockResolvedValue(undefined)}
              onStopEnvironment={vi.fn().mockResolvedValue(undefined)}
              onOpenProject={onOpenProject}
              onOpenBrowser={vi.fn().mockResolvedValue(undefined)}
              onOpenSafety={vi.fn()}
              onOpenSettings={vi.fn()}
              onOpenAccounts={vi.fn()}
              onNotify={onNotify}
            />
          </AppearanceProvider>
        </QueryClientProvider>,
      );

      expect(screen.getByRole("button", { name: "返回工作区" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "进入 Claude 工作区" })).toBeNull();

      // Clicking a project row while running routes straight into that project in code-server
      fireEvent.click(screen.getByRole("button", { name: "LadyBox" }));
      expect(onSelectProject).toHaveBeenCalledWith("/Users/demo/LadyBox");

      // Low-frequency audition & share card actions live inside the collapsible showcase drawer
      expect(screen.queryByRole("button", { name: "保存 PNG" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /状态预览/ }));

      // Native NSSavePanel rename still triggers saved Toast via suggestedFilename matching
      fireEvent.click(screen.getByRole("button", { name: "保存 PNG" }));
      await waitFor(() => {
        expect(downloadSpy).toHaveBeenCalledWith(expect.any(Blob), "ladybox-status-ready_idle.png");
      });
      window.dispatchEvent(
        new CustomEvent("cage-native-download", {
          detail: {
            status: "saved",
            filename: "renamed-card.png",
            suggestedFilename: "ladybox-status-ready_idle.png",
          },
        }),
      );
      expect(onNotify).toHaveBeenCalledWith("已保存脱敏后的 LadyBox 状态名片 PNG");

      // Status preview capsules expose aria-pressed matching selected state
      const workingCapsule = screen.getByRole("button", { name: "工作中" });
      const peekingCapsule = screen.getByRole("button", { name: "待命" });
      expect(workingCapsule).toHaveAttribute("aria-pressed", "false");
      expect(peekingCapsule).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(workingCapsule);
      expect(workingCapsule).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(peekingCapsule);
      expect(peekingCapsule).toHaveAttribute("aria-pressed", "true");
      expect(workingCapsule).toHaveAttribute("aria-pressed", "false");
    } finally {
      window.cageNativeDownloadAvailable = prevNativeDownload;
      renderSpy.mockRestore();
      downloadSpy.mockRestore();
    }
  });

  it("keeps simulated memory summary and proxy card consistent during mood previews and pauses sprites/resources when obscured by settings", async () => {
    const client = createAppQueryClient();
    client.setQueryData(["ladybox", "environment", "resources"], {
      running: true,
      configured_memory_bytes: 8 * 1073741824,
      observation: {
        observed_at: new Date().toISOString(),
        cpu_percent: 5,
        guest: {
          total_bytes: 8 * 1073741824,
          available_bytes: Math.round(6.8 * 1073741824),
        },
      },
    });

    const { useWorkbenchStore } = await import("../../stores");
    useWorkbenchStore.getState().reset();
    try {
      const { container, unmount } = render(
        <QueryClientProvider client={client}>
          <AppearanceProvider>
            <BoxStatusPage
              status={makeStatus({ vm_running: true, ready: true, location: undefined })}
              network={{ mode: "closed", label: "离线运行中" }}
              runtimeLabel="离线运行中"
              setupProxy
              projects={["/Users/demo/LadyBox"]}
              projectGroups={[]}
              browserTabs={[]}
              claudeProfiles={{ accounts: [] } as never}
              windowVisible
              onBackToWorkspace={vi.fn()}
              onStartEnvironment={vi.fn().mockResolvedValue(undefined)}
              onStopEnvironment={vi.fn().mockResolvedValue(undefined)}
              onOpenProject={vi.fn()}
              onOpenBrowser={vi.fn().mockResolvedValue(undefined)}
              onOpenSafety={vi.fn()}
              onOpenSettings={vi.fn()}
              onOpenAccounts={vi.fn()}
              onNotify={vi.fn()}
            />
          </AppearanceProvider>
        </QueryClientProvider>,
      );

      // Live offline mode initially displays offline proxy label
      expect(screen.getByText("未配置代理（离线）")).toBeInTheDocument();

      // Switch preview to "工作中" -> memory summary & proxy card must align with simulated working state
      fireEvent.click(screen.getByRole("button", { name: /状态预览/ }));
      fireEvent.click(screen.getByRole("button", { name: "工作中" }));

      expect(screen.getByText("58%")).toBeInTheDocument();
      expect(
        screen.getByText(/模拟预览 · 正在运行任务 · 4\.6 GB \/ 上限 8\.0 GB（模拟 58%）/),
      ).toBeInTheDocument();
      expect(screen.getByText("代理出口已就绪（预览）")).toBeInTheDocument();
      expect(screen.queryByText("未配置代理（离线）")).toBeNull();

      // Opening settings overlay pauses LadyBoxTerrarium animated WebP back to static poster
      const spriteBefore = container.querySelector("img[alt^='LadyBox 状态']")?.getAttribute("src");
      expect(spriteBefore).not.toContain("-poster");

      act(() => {
        useWorkbenchStore.getState().openSettings("general");
      });
      await waitFor(() => {
        const spriteHidden = container
          .querySelector("img[alt^='LadyBox 状态']")
          ?.getAttribute("src");
        expect(spriteHidden).toContain("-poster");
      });
      unmount();
    } finally {
      useWorkbenchStore.getState().reset();
    }
  });

  it("resolves 24-char hex proxy.selected against sources[].nodes[] and renders configured CPU/memory quota cleanly when stopped", () => {
    const hexId = "b10fc77cb493698307f59786";
    expect(resolveSelectedProxyNodeLabel({ selected: hexId })).toBe("已选代理节点");
    expect(
      resolveSelectedProxyNodeLabel({
        selected: hexId,
        sources: [{ id: "s1", name: "Sub", nodes: [{ id: hexId, name: "BWG Reality" }] }],
      }),
    ).toBe("BWG Reality");

    const client = createAppQueryClient();
    client.setQueryData(["ladybox", "environment", "resources"], {
      running: false,
      automatic: true,
      cpus: 4,
      memory_gib: 8,
      runtime: "vz",
    });
    client.setQueryData(["ladybox", "proxy"], {
      active: true,
      selected: hexId,
      port: 17896,
      sources: [{ id: "s1", name: "Sub", nodes: [{ id: hexId, name: "BWG Reality" }] }],
    });

    render(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <BoxStatusPage
            status={makeStatus({ vm_running: false, ready: false, location: undefined })}
            proxy={{
              active: true,
              selected: hexId,
              port: 17896,
              sources: [{ id: "s1", name: "Sub", nodes: [{ id: hexId, name: "BWG Reality" }] }],
            }}
            network={{ mode: "stopped", label: "环境已停止" }}
            runtimeLabel="未启动"
            setupProxy={false}
            projects={["/Users/demo/LadyBox"]}
            projectGroups={[]}
            browserTabs={[]}
            claudeProfiles={{ accounts: [] } as never}
            windowVisible={false}
            onBackToWorkspace={vi.fn()}
            onStartEnvironment={vi.fn().mockResolvedValue(undefined)}
            onStopEnvironment={vi.fn().mockResolvedValue(undefined)}
            onOpenProject={vi.fn()}
            onOpenBrowser={vi.fn().mockResolvedValue(undefined)}
            onOpenSafety={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenAccounts={vi.fn()}
            onNotify={vi.fn()}
          />
        </AppearanceProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("节点 · BWG Reality")).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(hexId))).toBeNull();
    expect(screen.getByText(":17896")).toBeInTheDocument();
    expect(screen.getByText("4 核 CPU · 8.0 GB 内存")).toBeInTheDocument();
    expect(screen.getByText("自动配额")).toBeInTheDocument();
    expect(screen.queryByText(/CPU —/)).toBeNull();
  });

  it("measures LadyBox title at 22px before badge layout, revokes Blob URL at 60s, and passes real terminalCount to share card", async () => {
    vi.useFakeTimers();
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURLMock = vi.fn(() => "blob:ladybox-card-test");
    const revokeObjectURLMock = vi.fn();
    URL.createObjectURL = createObjectURLMock;
    URL.revokeObjectURL = revokeObjectURLMock;

    let currentFont = "";
    const fillTextCalls: Array<{ text: string; x: number; font: string }> = [];
    const measuredTitleFonts: string[] = [];
    const fakeCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arcTo: vi.fn(),
      arc: vi.fn(),
      clip: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      setLineDash: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      measureText: vi.fn((text: string) => {
        if (text === "LadyBox") measuredTitleFonts.push(currentFont);
        const pxMatch = /(\d+(?:\.\d+)?)px/.exec(currentFont);
        const px = pxMatch ? Number(pxMatch[1]) : 14;
        return { width: text.length * px * 0.6 };
      }),
      fillText: vi.fn((text: string, x: number) => {
        fillTextCalls.push({ text, x, font: currentFont });
      }),
      get font() {
        return currentFont;
      },
      set font(next: string) {
        currentFont = next;
      },
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
    };

    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(fakeCtx as unknown as CanvasRenderingContext2D);
    const toBlobSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementation((cb) => cb(new Blob(["png"], { type: "image/png" })));
    const originalImage = globalThis.Image;
    class FailingImage {
      crossOrigin = "";
      onerror: ((err: unknown) => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onerror?.(new Error("skip-image")));
      }
    }
    globalThis.Image = FailingImage as unknown as typeof Image;

    try {
      const derived = deriveBoxState({
        status: makeStatus({ vm_running: true, ready: true }),
        network: { mode: "open", label: "外网已放行" },
      });

      const blob = await boxShareCard.renderBoxShareCardBlob({
        derived,
        runtimeLabel: "运行中",
        projectCount: 2,
        terminalCount: 3,
        browserTabCount: 4,
        accountCount: 1,
      });
      expect(blob.type).toBe("image/png");

      // Title width MUST be measured at 22px (before switching to 14px badge font) so badge never overlaps title
      expect(measuredTitleFonts).toEqual([expect.stringContaining("22px")]);
      const titleCall = fillTextCalls.find((c) => c.text === "LadyBox");
      const badgeCall = fillTextCalls.find((c) => c.text === derived.meta.label);
      expect(titleCall).toBeDefined();
      expect(badgeCall).toBeDefined();
      const expectedTitleWidth = "LadyBox".length * 22 * 0.6;
      expect((badgeCall?.x ?? 0) - (titleCall?.x ?? 0)).toBeGreaterThanOrEqual(
        expectedTitleWidth + 18,
      );
      expect(fillTextCalls.some((c) => c.text === "3 终端 · 4 标签")).toBe(true);

      // Blob URL cleanup timer must survive well past 1s and revoke at 60s
      const anchorClickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, "click")
        .mockImplementation(() => {});
      boxShareCard.downloadBlob(blob, "ladybox-card.png");
      expect(createObjectURLMock).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1_000);
      expect(revokeObjectURLMock).not.toHaveBeenCalled();
      vi.advanceTimersByTime(58_999);
      expect(revokeObjectURLMock).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:ladybox-card-test");
      anchorClickSpy.mockRestore();
    } finally {
      vi.useRealTimers();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      globalThis.Image = originalImage;
      getContextSpy.mockRestore();
      toBlobSpy.mockRestore();
    }

    // BoxStatusPage passes real active terminal count from /api/terminals query cache instead of hardcoded 0
    const renderSpy = vi
      .spyOn(boxShareCard, "renderBoxShareCardBlob")
      .mockResolvedValue(new Blob(["png"], { type: "image/png" }));
    const downloadSpy = vi.spyOn(boxShareCard, "downloadBlob").mockImplementation(() => {});
    const client = createAppQueryClient();
    client.setQueryData(
      ["ladybox", "terminals", "list"],
      [
        { id: "t1", workspace: "/Users/demo/LadyBox", closed: false },
        { id: "t2", workspace: "/Users/demo/LadyBox", closed: false },
        { id: "t3", workspace: "/Users/demo/LadyBox", closed: true },
      ],
    );

    try {
      render(
        <QueryClientProvider client={client}>
          <AppearanceProvider>
            <BoxStatusPage
              status={makeStatus({ vm_running: true, ready: true })}
              network={{ mode: "open", label: "外网已放行" }}
              runtimeLabel="运行中"
              setupProxy={false}
              projects={["/Users/demo/LadyBox"]}
              projectGroups={[]}
              browserTabs={[{ id: "b1", kind: "web", url: "https://claude.ai/" }]}
              claudeProfiles={{ accounts: [] } as never}
              windowVisible={false}
              onBackToWorkspace={vi.fn()}
              onStartEnvironment={vi.fn().mockResolvedValue(undefined)}
              onStopEnvironment={vi.fn().mockResolvedValue(undefined)}
              onOpenProject={vi.fn()}
              onOpenBrowser={vi.fn().mockResolvedValue(undefined)}
              onOpenSafety={vi.fn()}
              onOpenSettings={vi.fn()}
              onOpenAccounts={vi.fn()}
              onNotify={vi.fn()}
            />
          </AppearanceProvider>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /状态预览/ }));
      fireEvent.click(screen.getByRole("button", { name: "保存 PNG" }));
      await waitFor(() => {
        expect(renderSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            terminalCount: 2,
            browserTabCount: 1,
          }),
        );
      });
    } finally {
      renderSpy.mockRestore();
      downloadSpy.mockRestore();
    }
  });

  it("renders accurate HostBridge badge states in BoxStatusPage (stopped, error, connecting, running)", () => {
    const client = createAppQueryClient();
    const baseProvider = {
      id: "prov-bridge",
      name: "Magpie 本机桥接",
      base_url: "http://127.0.0.1:8080",
      auth_mode: "auth_token" as const,
      network_mode: "auto" as const,
      target_kind: "host_loopback" as const,
      default_model: "deepseek-v4",
      has_api_key: true,
      disable_nonessential_traffic: true,
    };

    const renderPage = (vmRunning: boolean, bridgeRunning: boolean, bridgeError = "") => (
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <BoxStatusPage
            status={makeStatus({ vm_running: vmRunning, ready: vmRunning })}
            network={{
              mode: vmRunning ? "closed" : "stopped",
              label: vmRunning ? "离线" : "已停止",
            }}
            runtimeLabel={vmRunning ? "桥接运行中" : "未启动"}
            setupProxy
            projects={["/Users/demo/LadyBox"]}
            projectGroups={[]}
            browserTabs={[]}
            claudeProfiles={{ accounts: [] } as never}
            providersState={{
              active_mode: "provider",
              active_provider_id: "prov-bridge",
              bridge_running: bridgeRunning,
              bridge_error: bridgeError,
              providers: [baseProvider],
              presets: [],
            }}
            windowVisible={false}
            onBackToWorkspace={vi.fn()}
            onStartEnvironment={vi.fn().mockResolvedValue(undefined)}
            onStopEnvironment={vi.fn().mockResolvedValue(undefined)}
            onOpenProject={vi.fn()}
            onOpenBrowser={vi.fn().mockResolvedValue(undefined)}
            onOpenSafety={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenAccounts={vi.fn()}
            onNotify={vi.fn()}
          />
        </AppearanceProvider>
      </QueryClientProvider>
    );

    const { rerender } = render(renderPage(false, false));
    const bridgeSection = () => {
      const card = screen.getByText("模型供应商桥接").closest("section");
      if (!card) throw new Error("missing bridge card");
      return card;
    };
    expect(bridgeSection()).toHaveTextContent("待启动生效");
    expect(bridgeSection()).not.toHaveTextContent("桥接运行中");

    rerender(renderPage(true, false, "SSH 反向端口转发断开"));
    expect(bridgeSection()).toHaveTextContent("桥接异常");
    expect(screen.getByRole("alert")).toHaveTextContent("SSH 反向端口转发断开");

    rerender(renderPage(true, false, ""));
    expect(bridgeSection()).toHaveTextContent("桥接连接中");

    rerender(renderPage(true, true, ""));
    expect(bridgeSection()).toHaveTextContent("桥接运行中");
  });
});
