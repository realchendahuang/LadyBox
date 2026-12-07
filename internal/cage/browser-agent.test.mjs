import assert from "node:assert/strict";
import test from "node:test";

process.env.LADYBOX_BROWSER_AGENT_TEST_IMPORT = "1";
const { BrowserFeedbackTracker, sanitizeFeedbackURL } = await import("./browser-agent.mjs");

test("BrowserFeedbackTracker captures CDP console/exception/log ring buffer, guards Runtime.enable against external sites, and captures PNG feedback", async () => {
  assert.equal(
    sanitizeFeedbackURL("https://user:pass@example.com/callback?token=secret1&ok=2"),
    "https://example.com/callback?token=[REDACTED]&ok=2",
  );
  assert.equal(sanitizeFeedbackURL("chrome-extension://abcdefghijklmnop/settings.html"), "");

  const tracker = new BrowserFeedbackTracker({ maxEntries: 50 });
  const cdpCalls = [];
  const fakeCDP = async (method, params, sessionId) => {
    cdpCalls.push({ method, params, sessionId });
    if (method === "Page.captureScreenshot") {
      assert.equal(params.format, "png");
      return { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" };
    }
    if (method === "Page.getLayoutMetrics") {
      return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
    }
    return {};
  };

  // Anti-Turnstile invariant: external URLs NEVER enable Runtime domain; localhost dev URLs DO enable Runtime,
  // and navigating away to an external URL immediately calls Runtime.disable.
  await tracker.syncRuntimeForURL(fakeCDP, "sess-ext", "https://claude.ai/chats");
  assert.equal(cdpCalls.some((c) => c.method === "Runtime.enable"), false);

  await tracker.syncRuntimeForURL(fakeCDP, "sess-dev", "http://localhost:5173/");
  assert.equal(cdpCalls.some((c) => c.method === "Runtime.enable" && c.sessionId === "sess-dev"), true);

  await tracker.syncRuntimeForURL(fakeCDP, "sess-dev", "https://claude.ai/chats");
  assert.equal(cdpCalls.some((c) => c.method === "Runtime.disable" && c.sessionId === "sess-dev"), true);

  // Bounded 50-entry ring buffer across consoleAPICalled, exceptionThrown, and Log.entryAdded.
  tracker.handleCDPEvent("tab-1", "Runtime.consoleAPICalled", {
    type: "log",
    args: [{ type: "string", value: "ignored log" }],
  });
  for (let i = 1; i <= 52; i++) {
    tracker.handleCDPEvent("tab-1", "Runtime.consoleAPICalled", {
      type: i % 2 === 0 ? "warning" : "error",
      args: [{ type: "string", value: `Console #${i}` }],
      stackTrace: { callFrames: [{ url: "http://localhost:5173/src/main.ts?api_key=xyz", lineNumber: i - 1 }] },
      timestamp: 1700000000000 + i,
    });
  }
  tracker.handleCDPEvent("tab-1", "Runtime.exceptionThrown", {
    timestamp: 1700000000900,
    exceptionDetails: {
      text: "Uncaught",
      url: "http://localhost:5173/src/App.tsx",
      lineNumber: 19,
      exception: { description: "TypeError: foo is undefined" },
    },
  });
  tracker.handleCDPEvent("tab-1", "Log.entryAdded", {
    entry: {
      level: "error",
      text: "Failed to load resource: status of 502",
      url: "http://localhost:5173/api/items?secret=abc",
      lineNumber: 0,
      timestamp: 1700000000950,
    },
  });

  const captured = await tracker.capture({
    cdp: fakeCDP,
    getSession: async () => "sess-1",
    tab: { targetId: "tab-1", url: "http://localhost:5173/dashboard?state=opaque", title: "Dev App" },
    displayTitle: (t) => t.title,
  });
  assert.ok(captured.png_base64.startsWith("iVBORw0KGgo"));
  assert.equal(captured.url, "http://localhost:5173/dashboard?state=[REDACTED]");
  assert.equal(captured.title, "Dev App");
  assert.deepEqual(captured.viewport, { width: 1280, height: 720 });
  assert.equal(captured.console_errors.length, 50);
  assert.equal(captured.console_errors[0].message, "Console #5");
  assert.equal(captured.console_errors[0].source, "http://localhost:5173/src/main.ts?api_key=[REDACTED]");
  assert.equal(captured.console_errors[48].message, "Uncaught: TypeError: foo is undefined");
  assert.equal(captured.console_errors[48].line, 20);
  assert.equal(captured.console_errors[49].message, "Failed to load resource: status of 502");
  assert.equal(captured.console_errors[49].source, "http://localhost:5173/api/items?secret=[REDACTED]");

  // Reject login tabs and internal extension pages.
  await assert.rejects(
    () =>
      tracker.capture({
        cdp: fakeCDP,
        getSession: async () => "sess-1",
        tab: { targetId: "tab-login", login: true, url: "https://claude.ai" },
      }),
    /账号授权页不支持截图反馈/,
  );
  await assert.rejects(
    () =>
      tracker.capture({
        cdp: fakeCDP,
        getSession: async () => "sess-1",
        tab: { targetId: "tab-ext", url: "chrome-extension://abcd/settings.html" },
      }),
    /不支持截图反馈/,
  );

  tracker.forgetTab("tab-1");
  assert.equal(tracker.entries("tab-1").length, 0);
});
