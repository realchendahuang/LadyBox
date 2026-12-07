import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionRoot } from "../../motion";
import {
  formatToneNumber,
  ToneFluidPill,
  ToneFluidTabs,
  ToneFluidToolbar,
  ToneGlassBar,
  ToneGlassSurface,
  ToneKbd,
  TonePortal,
  ToneProgressiveBlur,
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

describe("Tone UI v12 Liquid Glass & Fluid primitives", () => {
  afterEach(() => {
    delete document.documentElement.dataset.windowVisible;
    delete document.documentElement.dataset.reducedMotion;
  });

  it("prevents nested glass-on-glass and respects explicit solid fallback", () => {
    render(
      <ToneGlassSurface data-testid="outer-glass" variant="elevated">
        <ToneGlassBar data-testid="nested-bar">顶部</ToneGlassBar>
        <ToneGlassSurface data-testid="nested-glass">内层</ToneGlassSurface>
        <ToneProgressiveBlur data-testid="nested-blur" edge="top" />
      </ToneGlassSurface>,
    );

    const outer = screen.getByTestId("outer-glass");
    const nestedBar = screen.getByTestId("nested-bar");
    const nestedGlass = screen.getByTestId("nested-glass");
    const nestedBlur = screen.getByTestId("nested-blur");

    expect(outer).toHaveAttribute("data-tone-glass-surface", "true");
    expect(nestedBar).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedGlass).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedBlur).toHaveAttribute("data-tone-surface", "solid");
    expect(nestedBlur.querySelector('[data-tone-progressive-blur-layer="true"]')).toBeNull();
  });

  it("renders multi-stop progressive edge blur when outside glass", () => {
    render(<ToneProgressiveBlur data-testid="top-blur" edge="top" layers={4} />);
    const blur = screen.getByTestId("top-blur");
    expect(blur).not.toHaveAttribute("data-tone-surface", "solid");
    expect(blur.querySelectorAll('[data-tone-progressive-blur-layer="true"]')).toHaveLength(5);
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

  it("renders ToneFluidPill, ToneFluidToolbar, TonePortal, ToneKbd, and formatToneNumber cleanly", () => {
    const onClear = vi.fn();
    const { container } = render(
      <MotionRoot reducedMotion="always">
        <ToneFluidPill active surface="primary">
          运行中
        </ToneFluidPill>
        <ToneFluidToolbar open count={3} label="已选" onClear={onClear}>
          <ToneKbd>⌘K</ToneKbd>
        </ToneFluidToolbar>
        <TonePortal>
          <div data-testid="portaled-node">浮层内容</div>
        </TonePortal>
      </MotionRoot>,
    );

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
});
