import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "../../api/query-client";
import { AppearanceProvider } from "../../appearance";
import type { WorkbenchStatus } from "../../types/workbench";
import {
  LADY_BOX_ALL_ASSETS,
  LADY_BOX_ASSETS,
  LADY_BOX_PLAYFUL_ASSETS,
  selectMoodImage,
  selectSpriteImage,
} from "./boxAssets";
import {
  deriveBoxState,
  LADY_BOX_PLAYFUL_ORDER,
  pickTapPose,
  pickTapQuote,
} from "./boxStateMachine";
import { LadyBoxTerrarium } from "./LadyBoxTerrarium";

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
      setupProgress: { stage: "download", percent: 40 } as never,
    });
    expect(installing.mood).toBe("installing");

    const booting = deriveBoxState({
      status: makeStatus({
        vm_running: false,
        job: { running: true, kind: "start", message: "正在启动" },
      }),
      network: { mode: "stopped", label: "环境已停止" },
    });
    expect(booting.mood).toBe("booting");
    expect(booting.subtitle).toBe("正在启动");

    const sleeping = deriveBoxState({
      status: makeStatus({ vm_running: false, ready: false }),
      network: { mode: "stopped", label: "环境已停止" },
    });
    expect(sleeping.mood).toBe("sleeping");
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
  });

  it("selects animated webp or static poster cleanly and produces contextual tap quotes and playful poses", () => {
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

    const quote = pickTapQuote("ready_idle", 0, {
      exitRegion: "Japan · Tokyo",
      projectCount: 2,
      latencyLabel: "42 ms",
    });
    expect(quote).toContain("Japan · Tokyo");
    expect(quote).toContain("42 ms");
  });
});

describe("LadyBoxTerrarium", () => {
  it("renders mental-model sections, reveals speech bubble and interactive pose on tap, and supports pose cycling", () => {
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

    expect(screen.getByText("项目递信口")).toBeInTheDocument();
    expect(screen.getByText("代理气闸")).toBeInTheDocument();
    expect(screen.getByText("Japan · Tokyo")).toBeInTheDocument();

    const glassBtn = screen.getByRole("button", { name: /轻敲玻璃盒与大小姐互动/ });
    fireEvent.click(glassBtn);
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Lady Box 玻璃保护盒实时状态视窗" })).toHaveAttribute(
      "data-box-sprite",
      "peeking",
    );

    fireEvent.click(screen.getByRole("button", { name: "换个动图" }));
    expect(screen.getByRole("button", { name: "实时" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "安检" }));
    expect(onOpenSafety).toHaveBeenCalledTimes(1);
  });
});
