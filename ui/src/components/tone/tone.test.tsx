import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionRoot } from "../../motion";
import { useNativeOverlayStore } from "../../stores/native-overlay";
import {
  createToneDiffHunks,
  formatToneNumber,
  ToneBreakdownBar,
  ToneCommandDialog,
  ToneConfirmDialog,
  ToneDialog,
  ToneDiffViewer,
  ToneDynamicPill,
  ToneFluidPill,
  ToneFluidTabs,
  ToneFluidToolbar,
  ToneGlass,
  ToneGlassBar,
  ToneGlassPill,
  ToneGlassSurface,
  ToneInput,
  ToneKbd,
  TonePopover,
  TonePortal,
  ToneProgressiveBlur,
  ToneRadialGauge,
  ToneSegmentedControl,
  ToneSelect,
  ToneSheet,
  ToneSlider,
  ToneSparkline,
  ToneSplitPane,
  ToneSwitch,
  ToneTabPanel,
  ToneTabs,
  ToneToaster,
  toneToast,
} from "./index";

function TabsHarness() {
  const [val, setVal] = useState<"nodes" | "disabled" | "sources">("nodes");
  return (
    <MotionRoot reducedMotion="always">
      <ToneFluidTabs
        ariaLabel="代理分段"
        value={val}
        onChange={setVal}
        options={[
          { value: "nodes", label: "节点" },
          { value: "disabled", label: "不可用", disabled: true },
          { value: "sources", label: "订阅" },
        ]}
      />
    </MotionRoot>
  );
}

describe("Tone UI v12.0 Pure-CSS Glass, Base UI Overlays & Native Mask Kit", () => {
  afterEach(() => {
    delete document.documentElement.dataset.windowVisible;
    delete document.documentElement.dataset.reducedMotion;
    delete document.documentElement.dataset.toneMotion;
    act(() => {
      toneToast.dismiss();
    });
    useNativeOverlayStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("renders pure CSS ToneGlass / ToneGlassPill and prevents nested glass-on-glass", () => {
    render(
      <ToneGlassSurface data-testid="outer-glass" variant="elevated">
        <ToneGlass data-testid="nested-tone-glass">纯 CSS 玻璃</ToneGlass>
        <ToneGlassPill data-testid="nested-pill">胶囊</ToneGlassPill>
        <ToneGlassBar data-testid="nested-bar">顶部</ToneGlassBar>
        <ToneGlassSurface data-testid="nested-glass">内层</ToneGlassSurface>
        <ToneProgressiveBlur data-testid="nested-blur" edge="top" />
      </ToneGlassSurface>,
    );

    const outer = screen.getByTestId("outer-glass");
    const nestedToneGlass = screen.getByTestId("nested-tone-glass");
    const nestedBar = screen.getByTestId("nested-bar");
    const nestedGlass = screen.getByTestId("nested-glass");
    const nestedBlur = screen.getByTestId("nested-blur");

    expect(outer).toHaveAttribute("data-tone-glass-surface", "true");
    expect(nestedToneGlass).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedBar).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedGlass).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedBlur).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedBlur.style.backdropFilter).toBe("");
  });

  it("renders pure-CSS progressive edge blur when outside glass", () => {
    render(<ToneProgressiveBlur data-testid="top-blur" edge="top" intensity="regular" />);
    const blur = screen.getByTestId("top-blur");
    expect(blur).toHaveAttribute("data-tone-progressive-blur", "top");
    expect(blur).not.toHaveAttribute("data-tone-surface", "solid");
    expect(blur.style.backdropFilter).toContain("blur(14px)");
    expect(blur.style.maskImage || blur.style.webkitMaskImage).toContain("linear-gradient");
  });

  it("activates LadyBox native overlay mask on ToneDialog and dismisses via cage-close-modal", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <MotionRoot reducedMotion="always">
        <ToneDialog open={false} onClose={onClose} title="代理设置">
          弹窗正文
        </ToneDialog>
      </MotionRoot>,
    );

    expect(useNativeOverlayStore.getState().maskCount).toBe(0);

    rerender(
      <MotionRoot reducedMotion="always">
        <ToneDialog open onClose={onClose} title="代理设置">
          弹窗正文
        </ToneDialog>
      </MotionRoot>,
    );

    expect(screen.getByText("代理设置")).toBeInTheDocument();
    expect(screen.getByText("弹窗正文")).toBeInTheDocument();
    expect(useNativeOverlayStore.getState().maskCount).toBe(1);

    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <MotionRoot reducedMotion="always">
        <ToneDialog open={false} onClose={onClose} title="代理设置">
          弹窗正文
        </ToneDialog>
      </MotionRoot>,
    );
    expect(useNativeOverlayStore.getState().maskCount).toBe(0);
  });

  it("honors disableNativeOverlayMask opt-out on ToneDialog and ToneSheet", () => {
    render(
      <MotionRoot reducedMotion="always">
        <ToneDialog open onClose={() => {}} title="免遮罩弹窗" disableNativeOverlayMask>
          内容
        </ToneDialog>
        <ToneSheet open onClose={() => {}} title="免遮罩抽屉" disableNativeOverlayMask>
          抽屉内容
        </ToneSheet>
      </MotionRoot>,
    );

    expect(screen.getByText("免遮罩弹窗")).toBeInTheDocument();
    expect(screen.getByText("免遮罩抽屉")).toBeInTheDocument();
    expect(useNativeOverlayStore.getState().maskCount).toBe(0);
  });

  it("wires stacked ToneConfirmDialog and ToneCommandDialog to native overlay mask and topmost cage-close-modal", () => {
    const onConfirm = vi.fn();
    const onConfirmClose = vi.fn();
    const onCommandClose = vi.fn();
    const { rerender } = render(
      <MotionRoot reducedMotion="always">
        <ToneConfirmDialog
          open
          onClose={onConfirmClose}
          onConfirm={onConfirm}
          title="删除环境"
          message="确认移除该隔离环境？"
          destructive
        />
        <ToneCommandDialog
          open
          onClose={onCommandClose}
          items={[
            { id: "start", label: "启动隔离盒", group: "操作", onSelect: () => {} },
            { id: "logs", label: "打开日志", group: "视图", onSelect: () => {} },
          ]}
        />
      </MotionRoot>,
    );

    expect(useNativeOverlayStore.getState().maskCount).toBe(2);
    expect(screen.getByText("删除环境")).toBeInTheDocument();
    expect(screen.getByText("启动隔离盒")).toBeInTheDocument();

    // Topmost modal receives cage-close-modal first
    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onCommandClose).toHaveBeenCalledTimes(1);
    expect(onConfirmClose).not.toHaveBeenCalled();

    rerender(
      <MotionRoot reducedMotion="always">
        <ToneConfirmDialog
          open
          onClose={onConfirmClose}
          onConfirm={onConfirm}
          title="删除环境"
          message="确认移除该隔离环境？"
          destructive
        />
        <ToneCommandDialog open={false} onClose={onCommandClose} items={[]} />
      </MotionRoot>,
    );
    expect(useNativeOverlayStore.getState().maskCount).toBe(1);

    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onConfirmClose).toHaveBeenCalledTimes(1);
  });

  it("wires TonePopover, ToneSelect, and ToneToaster to native overlay mask", () => {
    const { rerender } = render(
      <MotionRoot reducedMotion="always">
        <TonePopover open trigger={<button type="button">触发浮层</button>}>
          浮层内容
        </TonePopover>
        <ToneSelect
          ariaLabel="代理模式"
          value="auto"
          options={[
            { value: "auto", label: "自动" },
            { value: "rule", label: "规则" },
          ]}
        />
        <ToneToaster />
      </MotionRoot>,
    );

    // Popover open -> 1 active overlay mask
    expect(useNativeOverlayStore.getState().maskCount).toBe(1);
    expect(screen.getByText("浮层内容")).toBeInTheDocument();

    // Opening ToneSelect adds another overlay mask
    fireEvent.click(screen.getByRole("combobox", { name: "代理模式" }));
    expect(useNativeOverlayStore.getState().maskCount).toBe(2);

    // Emit toast -> adds 1 mask while active toast exists
    let toastId = "";
    act(() => {
      toastId = toneToast.success("已同步规则");
    });
    expect(screen.getByText("已同步规则")).toBeInTheDocument();
    expect(useNativeOverlayStore.getState().maskCount).toBe(3);

    act(() => {
      toneToast.dismiss(toastId);
    });
    expect(useNativeOverlayStore.getState().maskCount).toBe(2);

    rerender(
      <MotionRoot reducedMotion="always">
        <ToneToaster />
      </MotionRoot>,
    );
    expect(useNativeOverlayStore.getState().maskCount).toBe(0);
  });

  it("supports keyboard arrow/Home/End navigation and disabled skipping in ToneFluidTabs", () => {
    render(<TabsHarness />);
    const nodesTab = screen.getByRole("tab", { name: "节点" });
    const sourcesTab = screen.getByRole("tab", { name: "订阅" });
    expect(nodesTab).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(nodesTab, { key: "ArrowRight" });
    expect(sourcesTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(sourcesTab);

    fireEvent.keyDown(sourcesTab, { key: "Home" });
    expect(nodesTab).toHaveAttribute("aria-selected", "true");
  });

  it("renders key form & navigation primitives (ToneInput, ToneSwitch, ToneSlider, ToneSegmentedControl, ToneTabs)", () => {
    const onSwitch = vi.fn();
    const onSegment = vi.fn();
    const onClear = vi.fn();
    const { container } = render(
      <MotionRoot reducedMotion="always">
        <ToneInput aria-label="代理地址" defaultValue="127.0.0.1:7890" clearable />
        <ToneSwitch label="启用规则分流" checked={false} onCheckedChange={onSwitch} />
        <ToneSlider label="并发上限" defaultValue={50} min={0} max={100} />
        <ToneSegmentedControl
          value="light"
          onChange={onSegment}
          options={[
            { value: "light", label: "浅色" },
            { value: "dark", label: "深色" },
          ]}
        />
        <ToneTabs
          defaultValue="overview"
          items={[
            { value: "overview", label: "总览" },
            { value: "rules", label: "规则" },
          ]}
        >
          <ToneTabPanel value="overview">总览面板</ToneTabPanel>
          <ToneTabPanel value="rules">规则面板</ToneTabPanel>
        </ToneTabs>
        <ToneFluidPill active surface="primary">
          运行中
        </ToneFluidPill>
        <ToneFluidToolbar open count={3} label="已选" onClear={onClear}>
          <ToneKbd>⌘K</ToneKbd>
        </ToneFluidToolbar>
        <TonePortal>
          <div data-testid="portaled-node">门户内容</div>
        </TonePortal>
      </MotionRoot>,
    );

    expect(screen.getByDisplayValue("127.0.0.1:7890")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "启用规则分流" }));
    expect(onSwitch).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole("radio", { name: "深色" }));
    expect(onSegment).toHaveBeenCalledWith("dark");

    expect(screen.getByText("总览面板")).toBeInTheDocument();
    expect(screen.getByText("运行中")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("⌘K").tagName).toBe("KBD");

    const portaled = screen.getByTestId("portaled-node");
    expect(container.contains(portaled)).toBe(false);
    expect(document.body.contains(portaled)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClear).toHaveBeenCalledTimes(1);

    expect(formatToneNumber(-42)).toBe("\u221242");
    expect(formatToneNumber(null)).toBe("—");
  });

  it("renders ToneDiffViewer with zero-dep createToneDiffHunks, Charts, ToneDynamicPill, and ToneSplitPane", () => {
    const oldCode = "port: 7890\nmode: rule\nallow-lan: false\n";
    const newCode = "port: 7890\nmode: global\nallow-lan: true\n";
    const hunks = createToneDiffHunks(oldCode, newCode);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]?.lines.some((l) => l.kind === "del" && l.content === "mode: rule")).toBe(true);
    expect(hunks[0]?.lines.some((l) => l.kind === "add" && l.content === "mode: global")).toBe(
      true,
    );

    const onDecision = vi.fn();
    render(
      <MotionRoot reducedMotion="always">
        <ToneDiffViewer
          filename="mihomo.yaml"
          language="yaml"
          oldCode={oldCode}
          newCode={newCode}
          onDecision={onDecision}
        />
        <ToneSparkline data={[12, 18, 15, 24, 30]} ariaLabel="延迟趋势" />
        <ToneBreakdownBar
          title="流量分布"
          segments={[
            { id: "direct", label: "直连", value: 40 },
            { id: "proxy", label: "代理", value: 60 },
          ]}
        />
        <ToneRadialGauge value={72} label="CPU" />
        <ToneDynamicPill status="loading" label="正在拉取订阅" progress={65} />
        <ToneSplitPane first={<div>左栏</div>} second={<div>右栏</div>} />
      </MotionRoot>,
    );

    expect(screen.getByText("mihomo.yaml")).toBeInTheDocument();
    expect(screen.getByText("+2")).toBeInTheDocument();
    expect(screen.getByText("-2")).toBeInTheDocument();

    // Switch to Side-by-Side and accept hunk
    fireEvent.click(screen.getByRole("radio", { name: "Side-by-Side" }));
    fireEvent.click(screen.getByRole("button", { name: "接受" }));
    expect(onDecision).toHaveBeenCalledWith("hunk-1", "accepted");
    expect(screen.getByText("已接受")).toBeInTheDocument();

    // Charts, DynamicPill, SplitPane render cleanly
    expect(screen.getByRole("img", { name: "延迟趋势" })).toBeInTheDocument();
    expect(screen.getByText("流量分布")).toBeInTheDocument();
    expect(screen.getByRole("meter", { name: "CPU" })).toBeInTheDocument();
    expect(screen.getByText("正在拉取订阅")).toBeInTheDocument();
    expect(screen.getByText("左栏")).toBeInTheDocument();
    expect(screen.getByText("右栏")).toBeInTheDocument();
  });
});
