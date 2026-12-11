import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToneConfirmDialog, ToneDialog } from "./components/tone";
import { setFocusModality } from "./focus-modality";
import { Modal } from "./modal";

describe("Modal", () => {
  afterEach(() => {
    setFocusModality("pointer");
  });

  it("portals into document.body with z-50/no-drag scrim, closes on button or Escape, and guards focus by modality", () => {
    const onClose = vi.fn();
    const { container } = render(
      <Modal title="测试对话框" onClose={onClose} footer={<button type="button">确定</button>}>
        <p>正文内容</p>
        <input aria-label="第一个输入框" />
      </Modal>,
    );

    const dialog = screen.getByRole("dialog", { name: "测试对话框" });
    expect(dialog).toBeInTheDocument();
    // Portaled directly into document.body rather than inside render container
    expect(container.contains(dialog)).toBe(false);
    expect(document.body.contains(dialog)).toBe(true);
    const scrim = dialog.parentElement as HTMLElement;
    expect(scrim).toHaveClass(
      "z-50",
      "macos-titlebar-no-drag",
      "overscroll-contain",
      "tone-modal-scrim",
    );
    expect(scrim.className).not.toContain("backdrop-blur");
    expect(scrim).toHaveAttribute("data-macos-no-drag", "true");
    expect(dialog).toHaveClass("tone-glass-floating", "tone-chrome-glass-elevated");
    expect(dialog.querySelector(".modal-footer")).toHaveClass(
      "border-t",
      "bg-[var(--tone-bg-subtle)]",
    );
    // Text input still auto-focuses even in pointer modality
    expect(document.activeElement).toBe(screen.getByLabelText("第一个输入框"));
    expect(screen.getByText("正文内容")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确定" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "关闭面板" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);

    document.dispatchEvent(new Event("cage-close-modal"));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("focuses dialog container without button outline in pointer mode and restores trigger focus only in keyboard mode", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "打开弹窗";
    document.body.appendChild(trigger);

    try {
      // Pointer mode: non-input modal focuses panel container and does not re-focus trigger on close
      setFocusModality("pointer");
      trigger.focus();
      const { unmount } = render(
        <Modal title="纯按钮确认" onClose={vi.fn()} footer={<button type="button">确定</button>}>
          <p>确认操作？</p>
        </Modal>,
      );
      const dialog = screen.getByRole("dialog", { name: "纯按钮确认" });
      expect(document.activeElement).toBe(dialog);
      unmount();
      expect(document.activeElement).not.toBe(trigger);

      // Keyboard mode: focuses primary/footer action button and restores trigger focus on close
      setFocusModality("keyboard");
      trigger.focus();
      const { unmount: unmountKeyboard } = render(
        <Modal title="键盘弹窗" onClose={vi.fn()} footer={<button type="button">确定</button>}>
          <p>确认操作？</p>
        </Modal>,
      );
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "确定" }));
      unmountKeyboard();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it("closes when clicking the backdrop but not the inner card, and respects omitted onClose", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Modal title="背景关闭" onClose={onClose}>
        <span>卡片内容</span>
      </Modal>,
    );

    const dialog = screen.getByRole("dialog", { name: "背景关闭" });
    const scrim = dialog.parentElement;
    expect(scrim).not.toBeNull();

    fireEvent.mouseDown(screen.getByText("卡片内容"));
    expect(onClose).not.toHaveBeenCalled();

    if (scrim) {
      fireEvent.mouseDown(scrim);
    }
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <Modal title="锁定弹窗">
        <span>不可关闭</span>
      </Modal>,
    );
    expect(screen.queryByRole("button", { name: "关闭面板" })).toBeNull();
  });

  it("applies anchored scrim class when anchor is passed", () => {
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    render(
      <Modal title="锚点弹窗" anchor={anchor} onClose={vi.fn()}>
        <span>锚点内容</span>
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "锚点弹窗" });
    expect(dialog).toHaveClass("tone-glass-floating", "tone-chrome-glass");
    expect(dialog.parentElement).toHaveClass("anchored-modal-scrim");
    anchor.remove();
  });

  it("supports xl wide modal sizing and headerExtra slot", () => {
    render(
      <Modal title="宽幅面板" size="xl" headerExtra={<span>全链路防护模式</span>} onClose={vi.fn()}>
        <div className="modal-body">主体内容</div>
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "宽幅面板" });
    expect(dialog).toHaveClass("wide", "xl");
    expect(dialog.className).toContain("w-[min(1020px,100%)]");
    expect(screen.getByText("全链路防护模式")).toBeInTheDocument();
  });

  it("arbitrates mixed stacks with ToneConfirmDialog (alertdialog) and ToneDialog without closing both layers", () => {
    const onModalClose = vi.fn();
    const onConfirmClose = vi.fn();
    const { rerender, unmount } = render(
      <>
        <Modal title="底层编辑弹窗" onClose={onModalClose}>
          <span>底层内容</span>
        </Modal>
        <ToneConfirmDialog
          open
          destructive
          title="危险确认"
          message="确认删除？"
          onClose={onConfirmClose}
          onConfirm={vi.fn()}
        />
      </>,
    );

    // Topmost ToneConfirmDialog (role="alertdialog") receives cage-close-modal and Escape; underlying Modal stays open
    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onConfirmClose).toHaveBeenCalledTimes(1);
    expect(onModalClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onConfirmClose).toHaveBeenCalledTimes(2);
    expect(onModalClose).not.toHaveBeenCalled();

    // Closing ToneConfirmDialog restores topmost status to Modal
    rerender(
      <>
        <Modal title="底层编辑弹窗" onClose={onModalClose}>
          <span>底层内容</span>
        </Modal>
        <ToneConfirmDialog
          open={false}
          destructive
          title="危险确认"
          message="确认删除？"
          onClose={onConfirmClose}
          onConfirm={vi.fn()}
        />
      </>,
    );
    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onModalClose).toHaveBeenCalledTimes(1);
    unmount();

    // Reverse mixed stack: Modal opened on top of ToneDialog -> Escape / cage-close-modal closes ONLY Modal
    const onToneDialogClose = vi.fn();
    const onTopModalClose = vi.fn();
    render(
      <>
        <ToneDialog open title="底层 ToneDialog" onClose={onToneDialogClose}>
          <span>ToneDialog 正文</span>
        </ToneDialog>
        <Modal title="顶层 Modal" onClose={onTopModalClose}>
          <span>顶层内容</span>
        </Modal>
      </>,
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onTopModalClose).toHaveBeenCalledTimes(1);
    expect(onToneDialogClose).not.toHaveBeenCalled();

    act(() => {
      document.dispatchEvent(new Event("cage-close-modal"));
    });
    expect(onTopModalClose).toHaveBeenCalledTimes(2);
    expect(onToneDialogClose).not.toHaveBeenCalled();
  });
});
