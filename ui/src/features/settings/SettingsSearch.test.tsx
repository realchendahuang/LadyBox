import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("SettingsSearch keyboard modifier handling", () => {
  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("uses primaryModifier on macOS so Ctrl+K does not hijack text editing while Cmd+K toggles search", async () => {
    vi.doMock("../../platform", () => ({
      primaryModifier: (event: { metaKey: boolean; ctrlKey: boolean; altKey: boolean }) =>
        event.metaKey && !event.ctrlKey && !event.altKey,
      shortcut: (mac: string) => mac,
    }));

    const { SettingsSearch } = await import("./SettingsSearch");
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
});
