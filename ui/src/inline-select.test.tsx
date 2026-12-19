import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { InlineSelect } from "./inline-select";

describe("InlineSelect", () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("opens listbox, highlights selected option, and updates via click", () => {
    const onValueChange = vi.fn();
    render(
      <InlineSelect aria-label="布局模式" value="horizontal" onValueChange={onValueChange}>
        <option value="horizontal">横排标签</option>
        <option value="vertical">竖排标签</option>
        <option value="disabled-opt" disabled>
          禁用项
        </option>
      </InlineSelect>,
    );

    const trigger = screen.getByRole("combobox", { name: "布局模式" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveTextContent("横排标签");

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const listbox = screen.getByRole("listbox");
    expect(trigger).toHaveAttribute("aria-controls", listbox.id);
    expect(listbox).toBeInTheDocument();

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(options[2]).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(options[1] as HTMLElement);
    expect(onValueChange).toHaveBeenCalledWith("vertical");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("supports keyboard navigation, disabled skipping, and Escape dismissal", () => {
    const onValueChange = vi.fn();
    render(
      <InlineSelect aria-label="主题选择" value="a" onValueChange={onValueChange}>
        <option value="a">选项 A</option>
        <option value="b" disabled>
          选项 B
        </option>
        <option value="c">选项 C</option>
      </InlineSelect>,
    );

    const trigger = screen.getByRole("combobox", { name: "主题选择" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const listbox = screen.getByRole("listbox");

    // Moving down skips disabled option B and lands on option C.
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("c");

    // Re-open with Space and dismiss with Escape.
    fireEvent.keyDown(trigger, { key: " " });
    const reopened = screen.getByRole("listbox");
    fireEvent.keyDown(reopened, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("does not open when disabled", () => {
    render(
      <InlineSelect aria-label="禁用的下拉" value="a" disabled onValueChange={vi.fn()}>
        <option value="a">选项 A</option>
      </InlineSelect>,
    );
    const trigger = screen.getByRole("combobox", { name: "禁用的下拉" });
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("renders dropdown chevron, optgroup headers, and popupClassName in editable mode", () => {
    const onValueChange = vi.fn();
    render(
      <InlineSelect
        editable
        aria-label="默认模型"
        value=""
        popupClassName="font-mono text-xs"
        onValueChange={onValueChange}
      >
        <optgroup label="接口返回">
          <option value="group/deepseek-v4.1-flash" />
        </optgroup>
        <optgroup label="预设参考">
          <option value="claude-sonnet-4-6" />
        </optgroup>
      </InlineSelect>,
    );

    const toggleBtn = screen.getByRole("button", { name: "展开默认模型候选项" });
    fireEvent.click(toggleBtn);

    const listbox = screen.getByRole("listbox", { name: "默认模型选项" });
    expect(listbox).toHaveClass("tone-glass-floating");
    expect(listbox.className).toContain("font-mono");
    expect(listbox.className).toContain("text-xs");
    expect(screen.getByText("接口返回")).toBeInTheDocument();
    expect(screen.getByText("预设参考")).toBeInTheDocument();

    const firstOption = screen.getByRole("option", { name: "group/deepseek-v4.1-flash" });
    fireEvent.keyDown(firstOption, { key: "Enter", keyCode: 229 });
    expect(onValueChange).not.toHaveBeenCalled();

    fireEvent.click(firstOption);
    expect(onValueChange).toHaveBeenCalledWith("group/deepseek-v4.1-flash");
  });

  it("supports compact size prop and Tone data-slot / focus hooks", () => {
    render(
      <InlineSelect aria-label="紧凑下拉" size="sm" value="auto" onValueChange={vi.fn()}>
        <option value="auto">自动</option>
      </InlineSelect>,
    );
    const trigger = screen.getByRole("combobox", { name: "紧凑下拉" });
    expect(trigger).toHaveAttribute("data-slot", "select-trigger");
    expect(trigger).toHaveClass("h-control-sm", "tone-focus");
  });
});
