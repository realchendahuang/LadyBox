import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { filterSettingsSearchItems, SETTINGS_SEARCH_ITEMS, SettingsSearch } from "./SettingsSearch";

describe("SettingsSearch keyboard modifier handling & shared catalog", () => {
  afterEach(() => {
    cleanup();
  });

  it("uses primaryModifier on macOS so Ctrl+K does not hijack text editing while Cmd+K toggles search", async () => {
    render(<SettingsSearch onSelect={vi.fn()} />);

    // Ctrl+K on macOS must NOT open SettingsSearch
    fireEvent.keyDown(window, { key: "k", ctrlKey: true, metaKey: false, altKey: false });
    expect(screen.queryByTestId("settings-search-dialog")).toBeNull();

    // Shift+Cmd+K and Alt+Cmd+K must NOT open SettingsSearch
    fireEvent.keyDown(window, { key: "k", metaKey: true, shiftKey: true, altKey: false });
    expect(screen.queryByTestId("settings-search-dialog")).toBeNull();
    fireEvent.keyDown(window, { key: "k", metaKey: true, altKey: true });
    expect(screen.queryByTestId("settings-search-dialog")).toBeNull();

    // Plain Cmd+K opens and toggles closed
    fireEvent.keyDown(window, { key: "k", metaKey: true, ctrlKey: false, altKey: false });
    expect(await screen.findByTestId("settings-search-dialog")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "k", metaKey: true, ctrlKey: false, altKey: false });
    expect(screen.queryByTestId("settings-search-dialog")).toBeNull();
  });

  it("suppresses Cmd+K double-opening when globalPaletteActive is true while still opening on click", async () => {
    render(<SettingsSearch onSelect={vi.fn()} globalPaletteActive />);

    fireEvent.keyDown(window, { key: "k", metaKey: true, ctrlKey: false, altKey: false });
    expect(screen.queryByTestId("settings-search-dialog")).toBeNull();

    fireEvent.click(screen.getByTestId("settings-search-open"));
    expect(await screen.findByTestId("settings-search-dialog")).toBeInTheDocument();
  });

  it("exports shared SETTINGS_SEARCH_ITEMS catalog and filters VNC-only items in host-native mode", () => {
    expect(SETTINGS_SEARCH_ITEMS.length).toBeGreaterThanOrEqual(40);
    expect(
      filterSettingsSearchItems("玻璃通透度").some(
        (item) => item.setting === "appearance.glassClarity",
      ),
    ).toBe(true);
    expect(
      filterSettingsSearchItems("优先流畅", { hostNativeBrowser: false }).some(
        (item) => item.setting === "general.balancedDisplay",
      ),
    ).toBe(true);
    expect(
      filterSettingsSearchItems("优先流畅", { hostNativeBrowser: true }).some(
        (item) => item.setting === "general.balancedDisplay",
      ),
    ).toBe(false);
    expect(
      filterSettingsSearchItems("跟随出口时区").some(
        (item) => item.setting === "region.autoTimezone",
      ),
    ).toBe(true);
    expect(
      filterSettingsSearchItems("浏览器语言").some(
        (item) => item.setting === "region.browserLanguage",
      ),
    ).toBe(true);
    expect(
      filterSettingsSearchItems("严选出口").some(
        (item) => item.setting === "network.blockHostingAsn",
      ),
    ).toBe(true);
    expect(
      filterSettingsSearchItems("独立 Git 身份").some(
        (item) => item.setting === "network.gitIdentity",
      ),
    ).toBe(true);
  });

  it("traps Tab and Shift+Tab keyboard focus inside the search dialog", async () => {
    render(
      <>
        <button type="button">outside-settings-control</button>
        <SettingsSearch onSelect={vi.fn()} />
      </>,
    );

    fireEvent.click(screen.getByTestId("settings-search-open"));
    const dialog = await screen.findByTestId("settings-search-dialog");
    const input = screen.getByTestId("settings-search-input");
    const options = dialog.querySelectorAll<HTMLButtonElement>('button[role="option"]');
    const lastOption = options[options.length - 1];
    expect(lastOption).toBeDefined();
    expect(document.activeElement).toBe(input);

    // Shift+Tab from first focusable wraps to last option in dialog
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastOption);

    // Tab from last focusable wraps back to the search input
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(input);
  });
});
