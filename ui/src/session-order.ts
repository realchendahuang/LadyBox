import type { WorkspaceMetadata, WorkspaceTab } from "./workspace-state";

export interface CLISessionEntry {
  id: string;
  workspace?: string;
  title?: string;
  active?: boolean;
  pinned?: boolean;
  running?: boolean;
  claude_desktop?: boolean;
  account_id?: string;
  claudeAccountNumber?: number;
  [key: string]: unknown;
}

export type SessionOrderTabInput = Pick<
  WorkspaceTab,
  "id" | "cli_session_id" | "closed" | "claudeAccountNumber" | "workspace" | "title"
> & {
  kind?: string;
  historySession?: CLISessionEntry;
};

export interface ProjectSessionRow extends SessionOrderTabInput {
  sessionActive: boolean;
  sessionRunningElsewhere: boolean;
  sessionClaudeDesktop: boolean;
  sessionPinned: boolean;
}

export const sessionKey = (tab: { id: string; cli_session_id?: string }): string =>
  tab.cli_session_id ? `session:${tab.cli_session_id}` : tab.id;

function isTabPinned(saved: WorkspaceMetadata, tabId: string): boolean {
  const entry = saved[tabId];
  if (!entry || Array.isArray(entry) || tabId === "order" || tabId === "sessionOrder") {
    return false;
  }
  return Boolean((entry as { pinned?: boolean }).pinned);
}

export function projectSessionRows(
  tabs: readonly SessionOrderTabInput[],
  sessions: readonly CLISessionEntry[],
  saved: WorkspaceMetadata,
  manualOrder: readonly string[] | undefined,
  baseline: Map<string, number>,
): ProjectSessionRow[] {
  const live = tabs.filter(
    (tab) => !tab.closed || !sessions.some((session) => session.id === tab.cli_session_id),
  );
  const rows: ProjectSessionRow[] = [
    ...sessions.map(
      (session): SessionOrderTabInput =>
        live.find((tab) => tab.cli_session_id === session.id) || {
          id: `session:${session.id}`,
          kind: "terminal",
          workspace: session.workspace,
          title: session.title,
          cli_session_id: session.id,
          historySession: session,
          claudeAccountNumber: session.claudeAccountNumber,
        },
    ),
    ...live.filter((tab) => !sessions.some((session) => session.id === tab.cli_session_id)),
  ].map((tab) => {
    const session = sessions.find((item) => item.id === tab.cli_session_id);
    return {
      ...tab,
      claudeAccountNumber: session?.account_id
        ? session.claudeAccountNumber
        : tab.claudeAccountNumber,
      sessionActive: Boolean(session?.active),
      sessionRunningElsewhere: Boolean(tab.historySession && session?.running),
      sessionClaudeDesktop: Boolean(
        tab.historySession && session?.running && session?.claude_desktop,
      ),
      sessionPinned: Boolean(session ? session.pinned : isTabPinned(saved, tab.id)),
    };
  });

  for (const row of rows) {
    const key = sessionKey(row);
    if (!baseline.has(key)) baseline.set(key, baseline.size);
  }

  return rows.sort((a, b) => {
    const rank = (row: ProjectSessionRow): number => {
      if (!manualOrder) return 0;
      const key = sessionKey(row);
      return manualOrder.includes(key) ? manualOrder.indexOf(key) : manualOrder.length;
    };
    const baseDiff = (baseline.get(sessionKey(a)) ?? 0) - (baseline.get(sessionKey(b)) ?? 0);
    if (manualOrder) return rank(a) - rank(b) || baseDiff;
    return (
      Number(b.sessionActive) - Number(a.sessionActive) ||
      Number(b.sessionPinned) - Number(a.sessionPinned) ||
      baseDiff
    );
  });
}
