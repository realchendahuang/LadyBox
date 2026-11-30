import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IdeViewportPool } from "./IdeViewportPool";

describe("IdeViewportPool", () => {
  it("grants only clipboard-write and never clipboard-read to code-server iframes", () => {
    const { container } = render(
      <IdeViewportPool
        pool={[
          {
            project: "/workspace/demo",
            guestFolder: "/workspace/demo",
            frameName: "ide-demo",
            ticketUrl: "http://127.0.0.1:18444/?folder=/workspace/demo",
            loaded: true,
            lastUsedAt: 1,
          },
        ]}
        activeProject="/workspace/demo"
        ideRunning
        onFrameLoaded={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("allow")).toBe("clipboard-write");
    expect(iframe?.getAttribute("allow")).not.toContain("clipboard-read");
  });
});
