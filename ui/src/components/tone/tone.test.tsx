import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionRoot } from "../../motion";
import { useNativeOverlayStore } from "../../stores/native-overlay";
import {
  createToneDiffHunks,
  formatToneNumber,
  ToneCheckbox,
  ToneCodeBlock,
  ToneCollapsible,
  ToneConfirmDialog,
  ToneCopyButton,
  ToneDescriptions,
  ToneDialog,
  ToneDiffViewer,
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
  ToneProgress,
  ToneProgressiveBlur,
  ToneRadioGroup,
  ToneSegmentedControl,
  ToneSelect,
  ToneSeparator,
  ToneSheet,
  ToneSkeleton,
  ToneSlider,
  ToneSpinner,
  ToneStatusIcon,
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

describe("Tone UI v1.3 Pure-CSS Glass, Base UI Overlays & Native Mask Kit", () => {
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
    expect(blur).toHaveAttribute("data-intensity", "regular");
    expect(blur).toHaveClass("tone-progressive-blur");
    expect(blur).not.toHaveAttribute("data-tone-surface", "solid");
    expect(blur.style.backdropFilter).toBe("");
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

  it("wires stacked ToneConfirmDialog and ToneDialog to native overlay mask and topmost cage-close-modal", () => {
    const onConfirm = vi.fn();
    const onConfirmClose = vi.fn();
    const onTopClose = vi.fn();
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
        <ToneDialog open onClose={onTopClose} title="顶层弹窗">
          顶层正文
        </ToneDialog>
      </MotionRoot>,
    );

    expect(useNativeOverlayStore.getState().maskCount).toBe(2);
    expect(screen.getByText("删除环境")).toBeInTheDocument();
    expect(screen.getByText("顶层弹窗")).toBeInTheDocument();

    // Topmost modal receives cage-close-modal first
    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onTopClose).toHaveBeenCalledTimes(1);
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
        <ToneDialog open={false} onClose={onTopClose} title="顶层弹窗">
          顶层正文
        </ToneDialog>
      </MotionRoot>,
    );
    expect(useNativeOverlayStore.getState().maskCount).toBe(1);

    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onConfirmClose).toHaveBeenCalledTimes(1);
  });

  it("wires TonePopover and ToneToaster to native overlay mask", () => {
    const { rerender } = render(
      <MotionRoot reducedMotion="always">
        <TonePopover open trigger={<button type="button">触发浮层</button>}>
          浮层内容
        </TonePopover>
        <ToneToaster />
      </MotionRoot>,
    );

    // Popover open -> 1 active overlay mask
    expect(useNativeOverlayStore.getState().maskCount).toBe(1);
    expect(screen.getByText("浮层内容")).toBeInTheDocument();

    // Emit toast -> adds 1 mask while active toast exists
    let toastId = "";
    act(() => {
      toastId = toneToast.success("已同步规则");
    });
    expect(screen.getByText("已同步规则")).toBeInTheDocument();
    expect(useNativeOverlayStore.getState().maskCount).toBe(2);

    act(() => {
      toneToast.dismiss(toastId);
    });
    expect(useNativeOverlayStore.getState().maskCount).toBe(1);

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

  it("renders ToneDiffViewer with zero-dep createToneDiffHunks", () => {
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
      </MotionRoot>,
    );

    expect(screen.getByText("mihomo.yaml")).toBeInTheDocument();
    expect(screen.getByText("+2")).toBeInTheDocument();
    expect(screen.getByText("-2")).toBeInTheDocument();

    // Switch to Side-by-Side and accept hunk
    fireEvent.click(screen.getByRole("radio", { name: "双栏对比" }));
    fireEvent.click(screen.getByRole("button", { name: "接受" }));
    expect(onDecision).toHaveBeenCalledWith("hunk-1", "accepted");
    expect(screen.getByText("已接受")).toBeInTheDocument();
  });

  it("uses custom onCopy in ToneCopyButton without double-writing navigator.clipboard", () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const customCopy = vi.fn(async () => undefined);

    render(
      <MotionRoot reducedMotion="always">
        <ToneCopyButton value="secret-cookie-value" onCopy={customCopy} />
      </MotionRoot>,
    );

    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(customCopy).toHaveBeenCalledTimes(1);
    expect(customCopy).toHaveBeenCalledWith("secret-cookie-value");
    expect(writeText).not.toHaveBeenCalled();
  });

  it("renders chromeless 1.5px optical ToneStatusIcon, ToneSpinner, and toast status glyphs without status dots", () => {
    const { container } = render(
      <MotionRoot reducedMotion="always">
        <ToneStatusIcon tone="success" label="正常" />
        <ToneStatusIcon tone="warning" />
        <ToneStatusIcon tone="ai" />
        <ToneSpinner label="加载中" />
        <ToneToaster />
      </MotionRoot>,
    );

    expect(screen.getByRole("img", { name: "正常" })).toHaveAttribute("data-slot", "status-icon");
    const spinner = screen.getByRole("status", { name: "加载中" });
    expect(spinner).toHaveAttribute("data-slot", "spinner");
    expect(spinner).not.toHaveClass("tone-spinner");

    act(() => {
      toneToast.success("配置已保存");
    });
    const toastRow = document.body.querySelector('[data-slot="toast"]');
    expect(toastRow).not.toBeNull();
    expect(toastRow?.querySelector('[data-slot="status-icon"]')).not.toBeNull();
    expect(container.querySelector(".h-2.w-2.rounded-full")).toBeNull();
  });

  it("renders ToneCheckbox (checked/indeterminate), ToneRadioGroup (list/cards), and ToneSelect (Base UI + mobileSheet + native overlay mask)", async () => {
    const user = userEvent.setup();
    const onCheck = vi.fn();
    const onRadio = vi.fn();
    const onSelect = vi.fn();

    render(
      <MotionRoot reducedMotion="always">
        <ToneCheckbox
          checked="indeterminate"
          onCheckedChange={onCheck}
          label="仅清理构建缓存"
          description="保留已下载的镜像层"
        />
        <ToneRadioGroup
          ariaLabel="代理模式"
          variant="cards"
          value="rule"
          onValueChange={onRadio}
          options={[
            { value: "rule", label: "规则分流", description: "按域名与 GEOIP 自动路由" },
            { value: "global", label: "全局代理" },
            { value: "direct", label: "直连模式", disabled: true },
          ]}
        />
        <ToneSelect
          ariaLabel="默认节点组"
          value="auto"
          onValueChange={onSelect}
          mobileSheet={false}
          options={[
            { value: "auto", label: "自动选择", group: "推荐" },
            { value: "hk", label: "香港 01", group: "区域" },
          ]}
        />
        <ToneSelect
          ariaLabel="移动端选择器"
          value="a"
          onValueChange={onSelect}
          forceMobileSheet
          mobileTitle="选择模型"
          options={[
            { value: "a", label: "选项 A" },
            { value: "b", label: "选项 B" },
          ]}
        />
      </MotionRoot>,
    );

    const checkbox = screen.getByRole("checkbox", { name: "仅清理构建缓存" });
    expect(checkbox).toHaveAttribute("data-slot", "checkbox");
    expect(checkbox).toHaveAttribute("data-state", "indeterminate");
    fireEvent.click(checkbox);
    expect(onCheck).toHaveBeenCalledWith(true);

    const radioGroup = screen.getByRole("radiogroup", { name: "代理模式" });
    expect(radioGroup).toHaveAttribute("data-slot", "radio-group");
    fireEvent.click(screen.getByRole("radio", { name: "全局代理" }));
    expect(onRadio).toHaveBeenCalledWith("global");

    const selectTrigger = screen.getByRole("combobox", { name: "默认节点组" });
    expect(selectTrigger).toHaveAttribute("data-slot", "select-trigger");
    expect(selectTrigger).toHaveTextContent("自动选择");
    fireEvent.click(selectTrigger);
    expect(useNativeOverlayStore.getState().maskCount).toBe(1);
    const hkOption = screen.getByRole("option", { name: "香港 01" });
    await user.click(hkOption);
    expect(onSelect).toHaveBeenCalledWith("hk");
    expect(useNativeOverlayStore.getState().maskCount).toBe(0);

    const mobileTrigger = screen.getByRole("combobox", { name: "移动端选择器" });
    fireEvent.click(mobileTrigger);
    expect(screen.getByText("选择模型")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "选项 B" }));
    expect(onSelect).toHaveBeenCalledWith("b");
  });

  it("supports TonePopover ariaLabel/data-slot and ToneDialog onOpenChange/headerExtra/data-slot", () => {
    const onDialogOpenChange = vi.fn();

    render(
      <MotionRoot reducedMotion="always">
        <TonePopover open ariaLabel="状态浮层" trigger={<button type="button">触发</button>}>
          浮层正文
        </TonePopover>
        <ToneDialog
          open
          onOpenChange={onDialogOpenChange}
          title="v1.3 对话框"
          headerExtra={<span>附加标签</span>}
        >
          内容
        </ToneDialog>
      </MotionRoot>,
    );

    expect(document.body.querySelector('[data-slot="popover"]')).toHaveAttribute(
      "aria-label",
      "状态浮层",
    );
    expect(document.body.querySelector('[data-slot="dialog"]')).not.toBeNull();
    expect(screen.getByText("附加标签")).toBeInTheDocument();
    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onDialogOpenChange).toHaveBeenCalledWith(false);
  });

  it("synchronously disables ToneSpinner and ToneProgress animations on first mount under data-tone-motion='instant'", () => {
    document.documentElement.dataset.toneMotion = "instant";
    const { container } = render(
      <MotionRoot reducedMotion="never">
        <ToneSpinner label="瞬时加载" />
        <ToneProgress value={65} ariaLabel="瞬时进度" />
      </MotionRoot>,
    );

    const spinner = screen.getByRole("status", { name: "瞬时加载" });
    expect(spinner).not.toHaveClass("tone-spinner");

    const progress = screen.getByRole("progressbar", { name: "瞬时进度" });
    expect(progress).toHaveAttribute("data-slot", "progress");
    expect(container.querySelector(".transition-colors")).toBeNull();
  });

  it("supports Wave 2 ToneSelect displayLabel/triggerClassName, ToneDialog 3xl/seamless/hideCloseButton, and ToneSkeleton data-slot", () => {
    const { container } = render(
      <MotionRoot reducedMotion="always">
        <ToneSelect
          ariaLabel="自定义标签选择"
          value="jp"
          displayLabel={<span>东京节点</span>}
          triggerClassName="max-w-[180px]"
          mobileSheet={false}
          options={[{ value: "jp", label: "Japan 01" }]}
        />
        <ToneSkeleton variant="text" lines={2} />
      </MotionRoot>,
    );

    const selectTrigger = screen.getByRole("combobox", { name: "自定义标签选择" });
    expect(selectTrigger).toHaveTextContent("东京节点");
    expect(selectTrigger).toHaveClass("max-w-[180px]");
    expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();

    render(
      <MotionRoot reducedMotion="always">
        <ToneDialog open maxWidth="3xl" seamless title="锁定进度对话框">
          处理中
        </ToneDialog>
      </MotionRoot>,
    );
    const dialog = document.body.querySelector('[data-slot="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.className).toContain("max-w-[780px]");
    expect(screen.queryByRole("button", { name: "关闭对话框" })).toBeNull();
  });

  it("renders ToneSeparator, ToneCodeBlock (with copyable/onCopy), ToneCollapsible variants, ToneKbd size, ToneDescriptions compact, and ToneSegmentedControl disabled", () => {
    const onCopy = vi.fn();
    const onSegChange = vi.fn();

    const { container } = render(
      <MotionRoot reducedMotion="always">
        <ToneSeparator orientation="vertical" aria-label="调整抽屉宽度" />
        <ToneSeparator label="更多选项" />
        <ToneCodeBlock
          title="执行日志"
          language="log"
          code={"line 1\nline 2"}
          showLineNumbers
          copyable
          onCopy={onCopy}
        />
        <ToneCollapsible
          variant="subtle"
          defaultOpen={false}
          trigger="观测参数"
          data-settings-search-id="device.raw"
        >
          <ToneDescriptions
            bordered={false}
            compact
            columns={1}
            items={[{ id: "ua", label: "User Agent", value: "LadyBox/1.0", mono: true }]}
          />
        </ToneCollapsible>
        <ToneKbd size="sm">⌘N</ToneKbd>
        <ToneSegmentedControl
          ariaLabel="禁用分段"
          disabled
          value="a"
          onChange={onSegChange}
          options={[
            { value: "a", label: "模式 A", title: "说明 A" },
            { value: "b", label: "模式 B" },
          ]}
        />
      </MotionRoot>,
    );

    expect(screen.getByRole("separator", { name: "调整抽屉宽度" })).toHaveAttribute(
      "data-slot",
      "separator",
    );
    expect(screen.getByText("更多选项")).toBeInTheDocument();
    expect(container.querySelector('[data-slot="code-block"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(onCopy).toHaveBeenCalledWith("line 1\nline 2");

    const collapsible = container.querySelector('[data-slot="collapsible"]');
    expect(collapsible).toHaveAttribute("data-settings-search-id", "device.raw");
    fireEvent.click(screen.getByRole("button", { name: "观测参数" }));
    expect(container.querySelector('[data-slot="descriptions"]')).not.toBeNull();
    expect(screen.getByText("LadyBox/1.0")).toBeInTheDocument();

    const kbd = screen.getByText("⌘N");
    expect(kbd).toHaveAttribute("data-slot", "kbd");
    expect(kbd).toHaveClass("h-[18px]");

    const radioB = screen.getByRole("radio", { name: "模式 B" });
    expect(radioB).toBeDisabled();
    fireEvent.click(radioB);
    expect(onSegChange).not.toHaveBeenCalled();
  });
});
