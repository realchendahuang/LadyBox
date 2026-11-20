import { describe, expect, it } from "vitest";
import {
  detectClaudeLoginURL,
  detectLocalPreviewURL,
  stripTerminalANSI,
} from "./terminal-url-probe";

describe("terminal-url-probe", () => {
  it("strips ANSI color/cursor codes and detects latest local dev server URL", () => {
    const output = [
      "\x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m",
      "INFO:     Uvicorn running on http://0.0.0.0:8000/docs (Press CTRL+C to quit)",
    ].join("\n");

    expect(stripTerminalANSI("\x1b[32mhello\x1b[0m\r\n")).toBe("hello\n");
    expect(detectLocalPreviewURL(output)).toEqual({
      url: "http://127.0.0.1:8000/docs",
      label: "127.0.0.1:8000",
    });
  });

  it("ignores internal LadyBox display/agent ports and invalid ports", () => {
    expect(detectLocalPreviewURL("listening http://127.0.0.1:18500/health")).toBeNull();
    expect(detectLocalPreviewURL("vnc on http://127.0.0.1:15900")).toBeNull();
    expect(detectLocalPreviewURL("bad http://localhost:99999/")).toBeNull();
  });

  it("detects official Claude OAuth URL inside ANSI terminal output", () => {
    const line =
      "Visit \x1b[4mhttps://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz\x1b[24m to login.";
    expect(detectClaudeLoginURL(line)).toBe(
      "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz",
    );
    expect(detectClaudeLoginURL("https://evil.example/oauth/authorize?state=1")).toBeNull();
  });
});
