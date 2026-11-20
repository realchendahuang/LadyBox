import { describe, expect, it } from "vitest";
import {
  type CLISessionEntry,
  type ProjectSessionRow,
  projectSessionRows,
  type SessionOrderTabInput,
  sessionKey,
} from "./session-order";

const sessions: CLISessionEntry[] = [
  { id: "one", title: "第一段", pinned: true },
  { id: "two", title: "第二段", active: true },
  { id: "three", title: "第三段" },
];
const keys = (rows: readonly ProjectSessionRow[]) => rows.map(sessionKey);

describe("session-order", () => {
  it("external running state blocks only history without an owned live terminal", () => {
    const running: CLISessionEntry[] = [
      { id: "external", running: true },
      { id: "owned", running: true, claude_desktop: true },
      { id: "stopped", running: false, claude_desktop: true },
      { id: "desktop", running: true, claude_desktop: true },
    ];
    const tabs: SessionOrderTabInput[] = [
      { id: "terminal:owned", cli_session_id: "owned" },
      { id: "terminal:old", cli_session_id: "external", closed: true },
    ];
    const rows = projectSessionRows(tabs, running, {}, undefined, new Map());
    expect(rows.find((row) => row.cli_session_id === "external")?.sessionRunningElsewhere).toBe(
      true,
    );
    expect(rows.find((row) => row.cli_session_id === "owned")?.sessionRunningElsewhere).toBe(false);
    expect(rows.find((row) => row.cli_session_id === "stopped")?.sessionRunningElsewhere).toBe(
      false,
    );
    expect(rows.find((row) => row.cli_session_id === "desktop")?.sessionClaudeDesktop).toBe(true);
    expect(rows.filter((row) => row.sessionClaudeDesktop).length).toBe(1);

    const exited = projectSessionRows(
      tabs,
      running.map((session) => ({ ...session, running: false })),
      {},
      undefined,
      new Map(),
    );
    expect(exited.some((row) => row.sessionRunningElsewhere)).toBe(false);
    expect(exited.some((row) => row.sessionClaudeDesktop)).toBe(false);
  });

  it("default activity, stable clicks and terminal attachment", () => {
    const baseline = new Map<string, number>();
    const initial = projectSessionRows([], sessions, {}, undefined, baseline);
    expect(keys(initial)).toEqual(["session:two", "session:one", "session:three"]);
    const open: SessionOrderTabInput[] = [
      { id: "terminal:new", cli_session_id: "three", kind: "terminal" },
    ];
    expect(
      keys(projectSessionRows(open, [...sessions].reverse(), {}, undefined, baseline)),
    ).toEqual(keys(initial));
    const ended: SessionOrderTabInput[] = [
      { id: "terminal:new", cli_session_id: "three", kind: "terminal", closed: true },
    ];
    expect(projectSessionRows(ended, sessions, {}, undefined, baseline).length).toBe(3);
  });

  it("manual order overrides activity and pinning, survives terminal ID changes", () => {
    const manual = ["session:three", "session:one", "session:two"];
    for (const id of ["terminal:first", "terminal:second"]) {
      const rows = projectSessionRows(
        [{ id, cli_session_id: "three" }],
        sessions,
        {},
        manual,
        new Map(),
      );
      expect(keys(rows)).toEqual(manual);
    }
    const rows = projectSessionRows(
      [],
      [...sessions, { id: "new", active: true }],
      {},
      manual,
      new Map(),
    );
    expect(keys(rows)).toEqual([...manual, "session:new"]);
  });
});
