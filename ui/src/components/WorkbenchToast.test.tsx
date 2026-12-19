import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SafetyChecklistContext } from "../safety-message";
import { toneToast } from "./tone";
import { WorkbenchToast } from "./WorkbenchToast";

describe("WorkbenchToast", () => {
  afterEach(() => {
    act(() => {
      toneToast.dismiss();
    });
  });

  it("bridges overlay toast messages into the single ToneToaster host and exposes safety checklist action when relevant", () => {
    const onDismiss = vi.fn();
    const openChecklist = vi.fn();

    const { rerender, unmount } = render(
      <SafetyChecklistContext.Provider value={openChecklist}>
        <WorkbenchToast message="外网未放行" onDismiss={onDismiss} />
      </SafetyChecklistContext.Provider>,
    );

    expect(screen.getByText("外网未放行")).toBeInTheDocument();
    expect(document.querySelectorAll('[data-slot="toast"]')).toHaveLength(1);

    const checklistAction = screen.getByRole("button", { name: "查看检查清单" });
    fireEvent.click(checklistAction);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(openChecklist).toHaveBeenCalledTimes(1);

    rerender(
      <SafetyChecklistContext.Provider value={openChecklist}>
        <WorkbenchToast message="已复制当前网址" onDismiss={onDismiss} />
      </SafetyChecklistContext.Provider>,
    );
    expect(screen.getByText("已复制当前网址")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看检查清单" })).not.toBeInTheDocument();

    act(() => {
      toneToast.success("已同步配置");
    });
    expect(screen.getByText("已同步配置")).toBeInTheDocument();

    unmount();
  });
});
