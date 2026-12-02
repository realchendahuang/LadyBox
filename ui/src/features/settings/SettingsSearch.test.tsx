import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SettingsSearch } from "./SettingsSearch";

describe("SettingsSearch keyboard modifier handling", () => {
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
});
