import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useIdeStore } from "../../stores/ide";
import { IdeWorkspaceView } from "./IdeWorkspaceView";

const mockGet = vi.fn<(path: string) => Promise<unknown>>();
const mockPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();

vi.mock("../../api", () => ({
  apiClient: {
    GET: async (url: string) => ({
      data: await mockGet(url),
      response: { ok: true, status: 200 },
    }),
    POST: async (url: string, options?: { body?: unknown }) => ({
      data: await mockPost(url, options?.body),
      response: { ok: true, status: 200 },
    }),
  },
  unwrapApi: async <T,>(promise: Promise<{ data?: T }>) => (await promise).data as T,
}));

vi.mock("../remote/RemoteView", () => ({
  RemoteView: ({ visible }: { visible: boolean }) => (
    <div data-testid="drawer-remote-view" data-visible={String(visible)} />
  ),
}));

function buildWorkspaceElement(settingsOpen = false) {
  return (
    <IdeWorkspaceView
      ideStatus={{
        available: true,
        running: true,
        mode: "pure",
        origin: "http://localhost:18444",
        port: 18444,
        active_project: "/host/alpha",
        active_account_id: "default",
      }}
      selectedProject="/host/alpha"
      sidebarCollapsed={false}
      settingsOpen={settingsOpen}
      ready
      healthy
      runtimeLabel="运行中"
      busy={false}
      accounts={[]}
      browserTabs={[]}
      onExpandSidebar={vi.fn()}
      onCollapseSidebar={vi.fn()}
      onOpenProject={vi.fn()}
      onManageAccounts={vi.fn()}
      onOpenSettings={vi.fn()}
      onOpenSafety={vi.fn()}
      onNotify={vi.fn()}
      onFallbackClipboard={vi.fn()}
    />
  );
}

function renderWorkspace(settingsOpen = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const result = render(
    <QueryClientProvider client={client}>
      {buildWorkspaceElement(settingsOpen)}
    </QueryClientProvider>,
  );
  return {
    ...result,
    rerenderSettings: (nextOpen: boolean) =>
      result.rerender(
        <QueryClientProvider client={client}>
          {buildWorkspaceElement(nextOpen)}
        </QueryClientProvider>,
      ),
  };
}

describe("IdeWorkspaceView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useIdeStore.getState().reset();

    mockGet.mockImplementation(async (url: string) => {
      if (url === "/api/ide/projects/sessions") {
        return {
          active_project: "/host/alpha",
          updated_at: "2026-11-21T12:00:00Z",
          projects: [
            {
              workspace: "/host/alpha",
              name: "alpha",
              guest_folder: "/workspace/alpha",
              sessions: [
                {
                  id: "sess-1",
                  title: "Fix sidebar bug",
                  updated_at: Math.floor(Date.now() / 1000) - 120,
                  running: true,
                  active: true,
                },
                {
                  id: "sess-2",
                  title: "Add tests",
                  updated_at: Math.floor(Date.now() / 1000) - 3600,
                  running: false,
                  active: false,
                },
              ],
            },
            {
              workspace: "/host/beta",
              name: "beta",
              guest_folder: "/workspace/beta",
              sessions: [],
            },
          ],
        };
      }
      return {};
    });

    let ticketCounter = 0;
    mockPost.mockImplementation(async (url: string, body?: unknown) => {
      if (url === "/api/ide/ticket") {
        const req = (body ?? {}) as { project?: string; mode?: string };
        const proj = req.project || "/host/alpha";
        ticketCounter++;
        return {
          url: `http://localhost:18444/?ticket=tok-${ticketCounter}&folder=${encodeURIComponent(proj)}`,
          origin: "http://localhost:18444",
          port: 18444,
          project: proj,
          guest_folder: `/workspace/${proj.split("/").at(-1)}`,
          mode: req.mode || "pure",
          expires_at: "2026-11-21T12:05:00Z",
        };
      }
      if (url === "/api/ide/command") {
        return { ok: true };
      }
      if (url === "/api/ide/mode") {
        const req = (body ?? {}) as { mode: string };
        return { ok: true, mode: req.mode };
      }
      return { ok: true };
    });
  });

  it("renders projects & sessions, switches same-project session with 0 reload, and preserves warm pool iframes using visibility: hidden", async () => {
    const { container } = renderWorkspace();

    await waitFor(() => {
      expect(screen.getByText("Fix sidebar bug")).toBeInTheDocument();
      expect(screen.getByText("Add tests")).toBeInTheDocument();
    });

    await waitFor(() => {
      const frames = container.querySelectorAll("iframe");
      expect(frames).toHaveLength(1);
    });
    const initialSrc = container.querySelector("iframe")?.getAttribute("src");

    // 1. Switching session inside same project sends openSession without changing iframe src.
    fireEvent.click(screen.getByText("Add tests"));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/command", {
        project: "/host/alpha",
        method: "openSession",
        params: { sessionId: "sess-2" },
      });
    });
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe(initialSrc);

    // 2. Clicking "+ New Conversation" sends newSession RPC.
    fireEvent.click(screen.getByRole("button", { name: /New Conversation/i }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/command", {
        project: "/host/alpha",
        method: "newSession",
      });
    });

    // 3. Switching to another project pools a second iframe and hides first with invisible pointer-events-none (NEVER display: none).
    fireEvent.click(screen.getByRole("button", { name: "beta" }));
    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(2);
    });
    const frames = [...container.querySelectorAll("iframe")];
    const alphaFrame = frames.find((el) => el.getAttribute("title")?.includes("alpha"));
    const betaFrame = frames.find((el) => el.getAttribute("title")?.includes("beta"));
    expect(alphaFrame?.className).toContain("invisible");
    expect(alphaFrame?.className).toContain("pointer-events-none");
    expect(alphaFrame?.style.display).not.toBe("none");
    expect(alphaFrame?.hasAttribute("hidden")).toBe(false);
    expect(betaFrame?.className).toContain("visible");

    // 4. Switching back to alpha is instant (reuses existing iframe without extra ticket request).
    const ticketsBefore = mockPost.mock.calls.filter(([url]) => url === "/api/ide/ticket").length;
    fireEvent.click(screen.getByRole("button", { name: "alpha" }));
    const ticketsAfter = mockPost.mock.calls.filter(([url]) => url === "/api/ide/ticket").length;
    expect(ticketsAfter).toBe(ticketsBefore);

    // 5. Toggling Open IDE posts /api/ide/mode {"mode":"ide"}
    fireEvent.click(screen.getByRole("button", { name: /Open IDE/i }));
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith("/api/ide/mode", {
        mode: "ide",
        project: "/host/alpha",
      });
    });

    // 6. Switching to classic mode sets useIdeStore.workspaceMode = "classic".
    fireEvent.click(screen.getByRole("button", { name: "经典终端" }));
    expect(useIdeStore.getState().workspaceMode).toBe("classic");
    expect(useIdeStore.getState().workspaceModeExplicit).toBe(true);
  });

  it("hides active pooled iframe without unmounting when settingsOpen is true and restores it on close", async () => {
    const { container, rerenderSettings } = renderWorkspace(false);

    await waitFor(() => {
      expect(container.querySelectorAll("iframe")).toHaveLength(1);
    });
    const frameBefore = container.querySelector("iframe");
    const initialSrc = frameBefore?.getAttribute("src");
    const initialName = frameBefore?.getAttribute("name");
    expect(frameBefore?.className.split(/\s+/)).toContain("visible");
    expect(frameBefore?.className.split(/\s+/)).not.toContain("invisible");

    rerenderSettings(true);
    const frameWhileOpen = container.querySelector("iframe");
    expect(frameWhileOpen).toBe(frameBefore);
    expect(frameWhileOpen?.getAttribute("src")).toBe(initialSrc);
    expect(frameWhileOpen?.getAttribute("name")).toBe(initialName);
    expect(frameWhileOpen?.className.split(/\s+/)).toContain("invisible");
    expect(frameWhileOpen?.className.split(/\s+/)).toContain("pointer-events-none");
    expect(frameWhileOpen?.className.split(/\s+/)).not.toContain("visible");

    rerenderSettings(false);
    const frameAfterClose = container.querySelector("iframe");
    expect(frameAfterClose).toBe(frameBefore);
    expect(frameAfterClose?.className.split(/\s+/)).toContain("visible");
    expect(frameAfterClose?.className.split(/\s+/)).not.toContain("invisible");
  });
});
