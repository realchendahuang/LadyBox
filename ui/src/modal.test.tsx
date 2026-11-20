import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Modal } from "./modal";

describe("Modal", () => {
  it("renders title, content, footer, and closes on close button click or Escape", () => {
    const onClose = vi.fn();
    render(
      <Modal title="测试对话框" onClose={onClose} footer={<button type="button">确定</button>}>
        <p>正文内容</p>
        <input aria-label="第一个输入框" />
      </Modal>,
    );

    expect(screen.getByRole("dialog", { name: "测试对话框" })).toBeInTheDocument();
    expect(screen.getByText("正文内容")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确定" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "关闭面板" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);

    document.dispatchEvent(new Event("cage-close-modal"));
    expect(onClose).toHaveBeenCalledTimes(3);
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
    expect(dialog.parentElement).toHaveClass("anchored-modal-scrim");
    anchor.remove();
  });
});
