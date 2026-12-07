import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setFocusModality } from "./focus-modality";
import { TerminalMenu } from "./terminal-menu";

describe("TerminalMenu", () => {
  afterEach(() => {
    setFocusModality("pointer");
    vi.restoreAllMocks();
  });

  function mountAnchor() {
    const anchor = document.createElement("button");
    anchor.type = "button";
    anchor.textContent = "新建终端";
    document.body.appendChild(anchor);
    return anchor;
  }

  it("closes immediately when anchor is missing or disconnected", () => {
    const onClose = vi.fn();
    render(
      <TerminalMenu
        choice={{ path: "/workspace", anchor: null }}
        onClose={onClose}
        onSelect={vi.fn()}
      />,
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders menu items, avoids focusing first item under pointer modality, sets ARIA attributes, and dispatches selection", () => {
    const anchor = mountAnchor();
    const onSelect = vi.fn();
    const onClose = vi.fn();

    const { unmount } = render(
      <TerminalMenu
        choice={{ path: "/workspace", anchor }}
        onClose={onClose}
        onSelect={onSelect}
      />,
    );

    const menu = screen.getByRole("menu", { name: "新建终端" });
    expect(menu).toBeInTheDocument();
    expect(menu).toHaveClass("dh-chrome-glass-elevated");
    expect(anchor).toHaveAttribute("aria-expanded", "true");
    expect(anchor).toHaveAttribute("aria-controls", "terminal-create-menu");

    const shellBtn = screen.getByRole("menuitem", { name: "普通终端" });
    const claudeBtn = screen.getByRole("menuitem", { name: "Claude 终端" });
    expect(document.activeElement).toBe(menu);

    fireEvent.click(claudeBtn);
    expect(onSelect).toHaveBeenCalledWith("claude");

    fireEvent.click(shellBtn);
    expect(onSelect).toHaveBeenCalledWith("shell");

    unmount();
    expect(anchor).toHaveAttribute("aria-expanded", "false");
    expect(anchor).not.toHaveAttribute("aria-controls");
    anchor.remove();
  });

  it("supports arrow/Home/End keyboard navigation under keyboard modality and closes on Escape returning focus", () => {
    setFocusModality("keyboard");
    const anchor = mountAnchor();
    const onClose = vi.fn();

    render(
      <TerminalMenu choice={{ path: "/workspace", anchor }} onClose={onClose} onSelect={vi.fn()} />,
    );

    const shellBtn = screen.getByRole("menuitem", { name: "普通终端" });
    const claudeBtn = screen.getByRole("menuitem", { name: "Claude 终端" });
    expect(document.activeElement).toBe(shellBtn);

    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(document.activeElement).toBe(claudeBtn);

    fireEvent.keyDown(document, { key: "Home" });
    expect(document.activeElement).toBe(shellBtn);

    fireEvent.keyDown(document, { key: "End" });
    expect(document.activeElement).toBe(claudeBtn);

    fireEvent.keyDown(document, { key: "ArrowUp" });
    expect(document.activeElement).toBe(shellBtn);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(anchor);
    anchor.remove();
  });

  it("disables options when busy and closes on outside click or custom event", () => {
    const anchor = mountAnchor();
    const onClose = vi.fn();

    render(
      <TerminalMenu
        choice={{ path: "/workspace", anchor }}
        busy
        onClose={onClose}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByRole("menuitem", { name: "普通终端" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Claude 终端" })).toBeDisabled();

    fireEvent.click(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);

    document.dispatchEvent(new Event("cage-close-modal"));
    expect(onClose).toHaveBeenCalledTimes(2);
    anchor.remove();
  });
});
