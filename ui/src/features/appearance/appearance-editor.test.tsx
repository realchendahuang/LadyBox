import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceSettings } from "../../appearance-settings";
import {
  type AppearanceConfig,
  applyThemePreset,
  defaultAppearance,
  normalizeAppearance,
  type ThemeConfig,
  type ThemeVariant,
  themeVariables,
} from "../../appearance-state";
import { MotionRoot } from "../../motion";
import { useAppearanceStore } from "../../stores";
import { FontSizeInput } from "./FontControls";
import { patchBaseColor, ThemeCard } from "./ThemeEditor";
import { safeThemeExportFilename, ThemeLibrary } from "./ThemeLibrary";

vi.mock("../../api", () => ({
  apiClient: {
    GET: vi.fn(async () => ({ data: {}, response: { ok: true, status: 200 } })),
    POST: vi.fn(async () => ({ data: {}, response: { ok: true, status: 200 } })),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
  native: vi.fn(async () => undefined),
  nativeAvailable: () => false,
}));

function makeTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function ThemeEditorHarness({
  onPatchVariant,
}: {
  onPatchVariant: (variant: ThemeVariant, next: ThemeConfig) => void;
}) {
  const [appearance, setAppearance] = useState<AppearanceConfig>(() =>
    normalizeAppearance(structuredClone(defaultAppearance)),
  );
  return (
    <MotionRoot reducedMotion="always">
      <ThemeCard
        appearance={appearance}
        activeVariant="light"
        selectedVariant="light"
        onSelectVariant={() => {}}
        onPatchVariant={(variant, next) => {
          onPatchVariant(variant, next);
          setAppearance((prev) =>
            variant === "dark" ? { ...prev, darkTheme: next } : { ...prev, lightTheme: next },
          );
        }}
        codeFonts={["JetBrains Mono", "Menlo"]}
      />
      <ThemeLibrary
        appearance={appearance}
        update={async () => true}
        saving={false}
        onError={() => {}}
      />
    </MotionRoot>
  );
}

describe("ThemeEditor, ThemeLibrary, FontControls & AppearanceSettings", () => {
  beforeEach(() => {
    localStorage.clear();
    useAppearanceStore.getState().reset();
    useAppearanceStore.setState({ loading: false });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAppearanceStore.getState().reset();
  });

  it("clears untouched accent/surface/ink derived colors so base edits cascade without unreadable clashes", () => {
    const base = structuredClone(defaultAppearance.lightTheme);
    // Editing accent to bright yellow must clear preset accentInk (#ffffff) so contrast switches to dark ink.
    const afterAccent = patchBaseColor(base, "light", "accent", "#ffe600");
    expect(afterAccent.preset).toBe("custom");
    expect(afterAccent.colors.accentInk).toBeUndefined();
    expect(afterAccent.colors.focus).toBeUndefined();
    expect(afterAccent.colors.link).toBeUndefined();
    expect(afterAccent.colors.selection).toBeUndefined();
    expect(themeVariables(afterAccent, "light")["--accent-ink"]).toBe("#09090b");

    // Subsequent surface edit (even after preset became "custom") clears untouched codex surface/ink colors
    // while keeping manual overrides intact.
    afterAccent.colors.sidebar = "#123456";
    const afterSurface = patchBaseColor(
      afterAccent,
      "light",
      "surface",
      "#18181b",
      "codex",
      new Set(["sidebar"]),
    );
    expect(afterSurface.colors.sidebar).toBe("#123456");
    expect(afterSurface.colors.chrome).toBeUndefined();
    expect(afterSurface.colors.strong).toBeUndefined();
    expect(afterSurface.colors.muted).toBeUndefined();
    expect(afterSurface.colors.line).toBeUndefined();
    expect(afterSurface.colors.button).toBeUndefined();
    expect(afterSurface.colors.buttonInk).toBeUndefined();
    expect(afterSurface.colors.success).toBe(base.colors.success);

    const afterInk = patchBaseColor(
      afterSurface,
      "light",
      "ink",
      "#fafafa",
      "codex",
      new Set(["sidebar"]),
    );
    const vars = themeVariables(afterInk, "light");
    expect(vars["--paper"]).toBe("#18181b");
    expect(vars["--ink"]).toBe("#fafafa");
    expect(vars["--button"]).toBe("#fafafa");
    expect(vars["--button-ink"]).toBe("#18181b");
    expect(vars["--sidebar"]).toBe("#123456");
  });

  it("blocks invalid custom font input inline, omits duplicated top-level controls, and supports one-click revert", () => {
    const onPatchVariant = vi.fn();
    const { container } = render(<ThemeEditorHarness onPatchVariant={onPatchVariant} />);
    // Ensure combobox/section are NOT nested inside an invalid role="tablist"
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(screen.getByRole("group", { name: "编辑配色模式" })).toBeInTheDocument();
    // Duplicate top-level preset pickers are no longer rendered inside ThemeCard
    expect(screen.queryByRole("combobox", { name: "浅色主题预设" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "深色主题预设" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /自定义高级颜色与字体/ }));
    // Duplicate conflicting translucent switch is removed from ThemeEditor
    expect(screen.queryByRole("switch", { name: "浅色主题窗口半透明" })).toBeNull();

    const uiFontInput = screen.getByRole("combobox", { name: "浅色主题界面字体" });
    fireEvent.change(uiFontInput, { target: { value: "Inter; color: red" } });
    expect(uiFontInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("不能包含");
    expect(onPatchVariant).not.toHaveBeenCalled();

    const codeFontInput = screen.getByRole("combobox", { name: "浅色主题代码字体" });
    fireEvent.change(codeFontInput, { target: { value: "X".repeat(201) } });
    expect(codeFontInput).toHaveAttribute("aria-invalid", "true");
    expect(onPatchVariant).not.toHaveBeenCalled();

    // Valid font clears the error, commits cleanly, and reveals 还原修改 button
    fireEvent.change(codeFontInput, { target: { value: "Menlo" } });
    expect(codeFontInput).not.toHaveAttribute("aria-invalid", "true");
    expect(onPatchVariant).toHaveBeenCalledWith(
      "light",
      expect.objectContaining({
        preset: "custom",
        fonts: expect.objectContaining({ code: "Menlo" }),
      }),
    );

    // One-click 还原修改 reverts back to pre-edit baseline preset and fonts
    const revertBtn = screen.getByRole("button", { name: "还原修改" });
    fireEvent.click(revertBtn);
    expect(onPatchVariant).toHaveBeenLastCalledWith(
      "light",
      expect.objectContaining({
        preset: "codex",
        fonts: expect.objectContaining({ code: "" }),
      }),
    );
    expect(screen.queryByRole("button", { name: "还原修改" })).toBeNull();
  });

  it("clears ThemeLibrary selectedId when switching to a built-in preset, strips DEL/BiDi from export filenames, and fills missing IDs on update", async () => {
    expect(safeThemeExportFilename("...")).toBe("ladybox-theme.ladybox-theme.json");
    expect(safeThemeExportFilename('<>:"/\\|?*')).toBe("ladybox-theme.ladybox-theme.json");
    expect(safeThemeExportFilename("   ")).toBe("ladybox-theme.ladybox-theme.json");
    expect(safeThemeExportFilename("CON")).toBe("ladybox-theme.ladybox-theme.json");
    expect(safeThemeExportFilename("..我的/主题..")).toBe("我的_主题.ladybox-theme.json");
    expect(safeThemeExportFilename("theme_\u202e\x7f\u2066safe")).toBe(
      "theme_safe.ladybox-theme.json",
    );
    expect(safeThemeExportFilename("\u202e\x7f")).toBe("ladybox-theme.ladybox-theme.json");

    // Entry without id must still update cleanly and receive an auto-generated id (never silently dropped)
    const idlessTheme = {
      ...structuredClone(defaultAppearance.lightTheme),
      preset: "custom",
      accent: "#334455",
    };
    const idlessAppearance: AppearanceConfig = {
      ...normalizeAppearance(structuredClone(defaultAppearance)),
      lightTheme: structuredClone(idlessTheme),
      customThemes: [
        {
          name: "无ID主题",
          lightTheme: structuredClone(idlessTheme),
          darkTheme: structuredClone(defaultAppearance.darkTheme),
        },
      ],
    };
    let updatedList: AppearanceConfig["customThemes"] = [];
    const idlessUpdate = async (
      updater: Parameters<typeof ThemeLibrary>[0]["update"] extends (
        next: infer U,
      ) => Promise<boolean>
        ? U
        : never,
    ) => {
      const next =
        typeof updater === "function"
          ? updater(idlessAppearance)
          : { ...idlessAppearance, ...updater };
      updatedList = next.customThemes;
      return true;
    };
    const idlessRender = render(
      <MotionRoot reducedMotion="always">
        <ThemeLibrary
          appearance={idlessAppearance}
          update={idlessUpdate}
          saving={false}
          onError={() => {}}
        />
      </MotionRoot>,
    );
    idlessRender.rerender(
      <MotionRoot reducedMotion="always">
        <ThemeLibrary
          appearance={{
            ...idlessAppearance,
            lightTheme: { ...idlessAppearance.lightTheme, accent: "#445566" },
          }}
          update={idlessUpdate}
          saving={false}
          onError={() => {}}
        />
      </MotionRoot>,
    );
    fireEvent.change(screen.getByLabelText("主题名称"), { target: { value: "无ID主题已更新" } });
    fireEvent.click(screen.getByRole("button", { name: "更新此主题" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(updatedList).toHaveLength(1);
    expect(updatedList[0]?.id).toBeTruthy();
    expect(updatedList[0]?.name).toBe("无ID主题已更新");
    expect(updatedList[0]?.lightTheme.accent).toBe("#445566");
    idlessRender.unmount();

    const customLight = {
      ...structuredClone(defaultAppearance.lightTheme),
      preset: "custom",
      accent: "#1155cc",
    };
    const customEntry = {
      id: "custom-1",
      name: "海盐蓝",
      lightTheme: customLight,
      darkTheme: structuredClone(defaultAppearance.darkTheme),
    };
    const initial: AppearanceConfig = {
      ...normalizeAppearance(structuredClone(defaultAppearance)),
      lightTheme: structuredClone(customLight),
      customThemes: [customEntry],
    };

    const { rerender } = render(
      <MotionRoot reducedMotion="always">
        <ThemeLibrary
          appearance={initial}
          update={async () => true}
          saving={false}
          onError={() => {}}
        />
      </MotionRoot>,
    );

    expect(screen.getByRole("button", { name: "更新此主题" })).toBeInTheDocument();

    // Tweaking a color while staying on custom marks the saved custom theme dirty
    const tweaked: AppearanceConfig = {
      ...initial,
      lightTheme: { ...initial.lightTheme, accent: "#2266dd" },
    };
    rerender(
      <MotionRoot reducedMotion="always">
        <ThemeLibrary
          appearance={tweaked}
          update={async () => true}
          saving={false}
          onError={() => {}}
        />
      </MotionRoot>,
    );
    expect(screen.getByText("当前配色有未保存修改")).toBeInTheDocument();

    // Switching to built-in Nord preset clears selectedId so dirty banner & overwrite button vanish
    const switchedToNord: AppearanceConfig = {
      ...tweaked,
      lightTheme: applyThemePreset(tweaked.lightTheme, "light", "nord"),
    };
    rerender(
      <MotionRoot reducedMotion="always">
        <ThemeLibrary
          appearance={switchedToNord}
          update={async () => true}
          saving={false}
          onError={() => {}}
        />
      </MotionRoot>,
    );
    expect(screen.queryByText("当前配色有未保存修改")).toBeNull();
    expect(screen.queryByRole("button", { name: "更新此主题" })).toBeNull();
  });

  it("stops Escape propagation in FontSizeInput so canceling an edit does not close Settings", () => {
    const onDocEscape = vi.fn();
    document.addEventListener("keydown", onDocEscape);
    try {
      const onChange = vi.fn();
      render(<FontSizeInput label="界面字号" value={13} min={12} max={18} onChange={onChange} />);
      const input = screen.getByLabelText("界面字号");
      fireEvent.change(input, { target: { value: "99" } });
      expect(input).toHaveValue(99);
      fireEvent.keyDown(input, { key: "Escape" });
      expect(input).toHaveValue(13);
      expect(onDocEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", onDocEscape);
    }
  });

  it("synchronizes both light and dark opaqueWindows and dhSurface from 浮层材质 segmented control", async () => {
    useAppearanceStore.setState({
      appearance: {
        ...normalizeAppearance(structuredClone(defaultAppearance)),
        mode: "light",
        dhSurface: "glass",
        lightTheme: { ...defaultAppearance.lightTheme, opaqueWindows: false },
        darkTheme: { ...defaultAppearance.darkTheme, opaqueWindows: false },
      },
      loading: false,
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <AppearanceSettings />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const glassBtn = screen.getByRole("button", { name: "浮层玻璃" });
    const solidBtn = screen.getByRole("button", { name: "纯色" });
    expect(glassBtn).toHaveAttribute("aria-pressed", "true");
    await act(async () => {
      fireEvent.click(solidBtn);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const updated = useAppearanceStore.getState().appearance;
    expect(updated.dhSurface).toBe("solid");
    expect(updated.lightTheme.opaqueWindows).toBe(true);
    expect(updated.darkTheme.opaqueWindows).toBe(true);
    expect(screen.getByRole("button", { name: "磨砂" })).toBeDisabled();
    expect(useAppearanceStore.getState().saving).toBe(false);
  });

  it("renders hairline SVG chevron indicators for all 4 active UI color groups (without obsolete terminal ANSI groups) and true-red delete button in ThemeLibrary", () => {
    const customLight = {
      ...structuredClone(defaultAppearance.lightTheme),
      preset: "custom",
      accent: "#1155cc",
    };
    const customEntry = {
      id: "custom-del-1",
      name: "海盐蓝",
      lightTheme: customLight,
      darkTheme: structuredClone(defaultAppearance.darkTheme),
    };
    const appearance: AppearanceConfig = {
      ...normalizeAppearance(structuredClone(defaultAppearance)),
      lightTheme: structuredClone(customLight),
      customThemes: [customEntry],
    };

    const { container } = render(
      <MotionRoot reducedMotion="always">
        <ThemeCard
          appearance={appearance}
          activeVariant="light"
          selectedVariant="light"
          onSelectVariant={() => {}}
          onPatchVariant={() => {}}
          codeFonts={["JetBrains Mono"]}
        />
        <ThemeLibrary
          appearance={appearance}
          update={async () => true}
          saving={false}
          onError={() => {}}
        />
      </MotionRoot>,
    );

    fireEvent.click(screen.getByRole("button", { name: /自定义高级颜色与字体/ }));
    const summaries = container.querySelectorAll(".theme-color-group > summary");
    expect(summaries).toHaveLength(3);
    for (const summary of summaries) {
      expect(summary.className).toContain("list-none");
      expect(summary.querySelector("svg")).not.toBeNull();
    }

    const deleteBtn = screen.getByRole("button", { name: "删除" });
    expect(deleteBtn.className).toContain("text-danger");
    expect(deleteBtn.className).not.toContain("text-ink");

    // Import/export actions stay tucked inside the ⋯ overflow menu until opened
    expect(screen.queryByRole("button", { name: "导入主题" })).toBeNull();
    expect(screen.queryByRole("button", { name: "导出主题" })).toBeNull();
    const moreBtn = screen.getByRole("button", { name: "更多主题操作" });
    fireEvent.click(moreBtn);
    expect(screen.getByText("导入主题")).toBeInTheDocument();
    expect(screen.getByText("导出主题")).toBeInTheDocument();
  });

  it("exposes Tone UI v12 material/glass clarity, Flexoki accent, density, and LadyBox/Code Server/Claude typography controls with IME guard", async () => {
    useAppearanceStore.setState({
      appearance: normalizeAppearance(structuredClone(defaultAppearance)),
      loading: false,
    });

    render(
      <QueryClientProvider client={makeTestClient()}>
        <MotionRoot reducedMotion="always">
          <AppearanceSettings />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("button", { name: "浮层玻璃" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "磨砂" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "紧凑" })).toHaveAttribute("aria-pressed", "true");
    // Dead/placebo controls remain removed from UI.
    expect(screen.queryByRole("button", { name: "流畅" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "指针光标" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "字体平滑" })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "磨砂" }));
      fireEvent.click(screen.getByRole("button", { name: "松绿" }));
      fireEvent.click(screen.getByRole("button", { name: "宽松" }));
      fireEvent.click(screen.getByRole("button", { name: "增大Claude 对话字号" }));
      fireEvent.click(screen.getByRole("button", { name: "增大代码与终端字号" }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const updated = useAppearanceStore.getState().appearance;
    expect(updated.glassClarity).toBe("frosted");
    expect(updated.dhAccent).toBe("forest");
    expect(updated.dhDensity).toBe("spacious");
    expect(updated.claudeFontSize).toBe(15);
    expect(updated.codeFontSize).toBe(13);

    const claudeFontCombo = screen.getByRole("combobox", { name: "Claude 对话字体" });
    const codeFontCombo = screen.getByRole("combobox", { name: "代码与终端字体" });
    await act(async () => {
      fireEvent.change(claudeFontCombo, { target: { value: "PingFang SC" } });
      fireEvent.change(codeFontCombo, { target: { value: "Menlo" } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const afterFonts = useAppearanceStore.getState().appearance;
    expect(afterFonts.lightTheme.fonts.claude).toBe("PingFang SC");
    expect(afterFonts.darkTheme.fonts.claude).toBe("PingFang SC");
    expect(afterFonts.lightTheme.fonts.code).toBe("Menlo");
    expect(afterFonts.darkTheme.fonts.code).toBe("Menlo");

    // Reset typography restores defaults across both variants.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "恢复默认字体" }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const resetState = useAppearanceStore.getState().appearance;
    expect(resetState.claudeFontSize).toBe(defaultAppearance.claudeFontSize);
    expect(resetState.codeFontSize).toBe(defaultAppearance.codeFontSize);
    expect(resetState.lightTheme.fonts.claude).toBe("");
    expect(resetState.lightTheme.fonts.code).toBe("");

    // Switching to solid disables glass clarity presets.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "纯色" }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(useAppearanceStore.getState().appearance.dhSurface).toBe("solid");
    expect(screen.getByRole("button", { name: "磨砂" })).toBeDisabled();

    // IME composition Enter (keyCode 229) must NOT blur/commit FontSizeInput prematurely.
    const onChange = vi.fn();
    render(<FontSizeInput label="测试字号" value={14} min={12} max={18} onChange={onChange} />);
    const input = screen.getByLabelText("测试字号");
    input.focus();
    const blurSpy = vi.spyOn(input, "blur");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(blurSpy).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(blurSpy).toHaveBeenCalledTimes(1);
  });
});
