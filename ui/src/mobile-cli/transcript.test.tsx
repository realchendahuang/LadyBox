import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageBody, ToolActivity, TranscriptContext } from "./transcript";

describe("mobile-cli transcript rendering", () => {
  it("renders markdown links through TranscriptContext openWeb without native navigation", () => {
    const openWeb = vi.fn();
    render(
      <TranscriptContext.Provider value={{ sessionID: "sess-1", openWeb }}>
        <MessageBody text="Visit [Example](https://example.com/docs) and `inline()`" />
      </TranscriptContext.Provider>,
    );

    const link = screen.getByRole("link", { name: "Example" });
    fireEvent.click(link);
    expect(openWeb).toHaveBeenCalledWith("https://example.com/docs");
    expect(screen.getByText("inline()")).toBeInTheDocument();
  });

  it("renders claudeRecord task notifications and tool call summaries", () => {
    render(
      <>
        <MessageBody
          text={
            "<task-notification>\n<status>completed</status>\n<summary>构建完成</summary>\n<task-id>t-42</task-id>\n</task-notification>"
          }
        />
        <ToolActivity
          tools={[
            { id: "1", name: "Bash", status: "completed", detail: "npm test" },
            { id: "2", name: "Read", status: "failed" },
          ]}
        />
      </>,
    );

    expect(screen.getByText("构建完成")).toBeInTheDocument();
    expect(screen.getByText("t-42")).toBeInTheDocument();
    expect(screen.getByText("2 次工具调用")).toBeInTheDocument();
    expect(screen.getByText(/1 次失败/)).toBeInTheDocument();
    expect(screen.getByText("Bash")).toBeInTheDocument();
  });
});
