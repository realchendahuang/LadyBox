import { describe, expect, it } from "vitest";
import { terminalClipboardText } from "./terminal-clipboard";

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join(""));
}

describe("terminal-clipboard", () => {
  it("OSC 52 accepts UTF-8 clipboard writes within the shared clipboard limit", () => {
    const text = "Claude 回复\n含有换行和 emoji 🖼️";
    expect(terminalClipboardText(`c;${toBase64(text)}`)).toBe(text);
    expect(terminalClipboardText(";")).toBe("");
    const maximum = "x".repeat(2 * 1024 * 1024);
    expect(terminalClipboardText(`c;${toBase64(maximum)}`)).toBe(maximum);
    expect(terminalClipboardText(`c;${toBase64(`${maximum}x`)}`)).toBeUndefined();
  });

  it("OSC 52 ignores clipboard reads, other selections and malformed content", () => {
    for (const value of ["c;?", "p;eA==", "c", "c;%%%", "c;eA", "c;e===", "c;/w=="]) {
      expect(terminalClipboardText(value), value).toBeUndefined();
    }
  });
});
