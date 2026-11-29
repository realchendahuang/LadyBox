import { claudeLoginLink } from "./terminal-login-link";

export interface LocalPreviewTarget {
  url: string;
  label: string;
}

const IGNORED_LOCAL_PORTS = new Set([15900, 16080, 18500]);

export function stripTerminalANSI(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences cleanly
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|\r/g,
    "",
  );
}

export function detectLocalPreviewURL(raw: string): LocalPreviewTarget | null {
  const clean = stripTerminalANSI(raw);
  const pattern =
    /https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(\/[^\s"'<>()[\]]*)?/gi;
  let last: LocalPreviewTarget | null = null;
  for (const match of clean.matchAll(pattern)) {
    const scheme = match[0].startsWith("https://") ? "https" : "http";
    const rawHost = (match[1] || "").toLowerCase();
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || IGNORED_LOCAL_PORTS.has(port)) {
      continue;
    }
    const rawPath = (match[3] || "/").replace(/[.,;:!?]+$/, "") || "/";
    const displayHost = rawHost === "0.0.0.0" ? "127.0.0.1" : rawHost;
    last = {
      url: `${scheme}://${displayHost}:${port}${rawPath}`,
      label: `${displayHost}:${port}`,
    };
  }
  return last;
}

/**
 * Unwraps terminal hard line-breaks inside long OAuth URLs (e.g. 80-col PTY wrap)
 * while preserving genuine line breaks between distinct prose lines.
 */
function unwrapWrappedURLs(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (
      out.length > 0 &&
      /https:\/\/[^\s]+$/.test(out[out.length - 1] ?? "") &&
      /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/.test(line)
    ) {
      out[out.length - 1] = `${out[out.length - 1]}${line}`;
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

export function detectClaudeLoginURL(raw: string): string | null {
  const clean = unwrapWrappedURLs(stripTerminalANSI(raw));
  const match = claudeLoginLink.exec(clean);
  if (!match) return null;
  const candidate = match[0].replace(/[.,;:!?)]+$/, "");
  return candidate.length <= 8192 ? candidate : null;
}
