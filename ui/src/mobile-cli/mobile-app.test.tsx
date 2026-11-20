import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "../api/query-client";
import { MotionRoot } from "../motion";
import { MobileApp } from "./main";

describe("mobile-cli App", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute("open", "");
      };
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute("open");
      };
    }
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("loads catalog, opens a session, and sends a message", async () => {
    let sentBody: { request_id?: string; text?: string } | null = null;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/mobile/cli/projects") {
        return new Response(
          JSON.stringify({
            host: "MacBook Pro",
            ready: true,
            projects: [{ path: "/work/app", name: "app" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/mobile/cli/sessions") {
        return new Response(
          JSON.stringify({
            sessions: [
              {
                id: "sess-1",
                workspace: "/work/app",
                title: "修复构建",
                updated_at: "2026-11-19T12:00:00Z",
                active: false,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/mobile/cli/sessions/sess-1/account")) {
        return new Response(JSON.stringify({ supported: false, candidates: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/mobile/cli/sessions/sess-1/messages") {
        sentBody = JSON.parse(String(init?.body || "{}")) as { request_id?: string; text?: string };
        return new Response(
          JSON.stringify({
            id: "sess-1",
            workspace: "/work/app",
            title: "修复构建",
            revision: 2,
            generation: 1,
            can_send: true,
            acknowledged_request_id: sentBody.request_id,
            turns: [
              {
                id: sentBody.request_id || "t1",
                prompt: sentBody.text || "",
                text: "已收到",
                status: "completed",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/mobile/cli/sessions/sess-1")) {
        return new Response(
          JSON.stringify({
            id: "sess-1",
            workspace: "/work/app",
            title: "修复构建",
            revision: 1,
            generation: 1,
            can_send: true,
            turns: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const qc = createAppQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <MotionRoot reducedMotion="always">
          <MobileApp />
        </MotionRoot>
      </QueryClientProvider>,
    );

    const sessionBtn = await screen.findByRole("button", { name: "修复构建" });
    fireEvent.click(sessionBtn);

    const composer = await screen.findByLabelText("消息");
    await waitFor(() => expect(composer).not.toBeDisabled());
    fireEvent.change(composer, { target: { value: "请跑一下测试" } });

    const sendBtn = screen.getByRole("button", { name: "发送" });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(sentBody?.text).toBe("请跑一下测试");
    });
    expect(await screen.findByText("已收到")).toBeInTheDocument();
  });

  it("shows authorization notice on 401 access denied", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;

    const qc = createAppQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <MotionRoot reducedMotion="always">
          <MobileApp />
        </MotionRoot>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("连接授权已失效，请从 Lady Box 重新打开此页面。"),
    ).toBeInTheDocument();
  });
});
