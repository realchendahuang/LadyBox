import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  evaluateBareBaseline,
  inspectChromiumRuntimeFlags,
  inspectExtendedChromiumSecurity,
  runHostBrowserAudit,
} from "../src/audit.mjs";

test("evaluateBareBaseline validates timezone, getTimezoneOffset, navigator.languages, and process.env.TZ without CDP", () => {
  const pass = evaluateBareBaseline(
    {
      timezone: "America/Los_Angeles",
      expected_timezone: "America/Los_Angeles",
      timezone_offset: 420,
      expected_timezone_offset: 420,
      language: "en-US",
      languages: ["en-US", "en"],
    },
    {
      expectedTimezone: "America/Los_Angeles",
      expectedLanguage: "en-US",
      expectedAcceptLanguages: "en-US,en",
      processTz: "America/Los_Angeles",
    },
  );
  assert.equal(pass.passed, true);
  assert.equal(pass.timezone_match, true);
  assert.equal(pass.timezone_offset_match, true);
  assert.equal(pass.languages_match, true);
  assert.equal(pass.tz_env_match, true);

  // Detect host Asia/Shanghai & zh-CN leakage when CDP is detached
  const leaked = evaluateBareBaseline(
    {
      timezone: "Asia/Shanghai",
      expected_timezone: "America/Los_Angeles",
      timezone_offset: -480,
      expected_timezone_offset: 420,
      language: "en-US",
      languages: ["en-US", "zh-CN"],
    },
    {
      expectedTimezone: "America/Los_Angeles",
      expectedLanguage: "en-US",
      expectedAcceptLanguages: "en-US,en",
      processTz: "",
    },
  );
  assert.equal(leaked.passed, false);
  assert.equal(leaked.timezone_match, false);
  assert.equal(leaked.timezone_offset_match, false);
  assert.equal(leaked.languages_match, false);
  assert.equal(leaked.tz_env_match, false);

  // Detect webdriver=true or Electron brand exposure in bare baseline
  const automated = evaluateBareBaseline(
    {
      timezone: "America/Los_Angeles",
      expected_timezone: "America/Los_Angeles",
      timezone_offset: 420,
      expected_timezone_offset: 420,
      language: "en-US",
      languages: ["en-US", "en"],
      webdriver: true,
      user_agent_data_brands: ["Electron", "Chromium"],
    },
    {
      expectedTimezone: "America/Los_Angeles",
      expectedLanguage: "en-US",
      expectedAcceptLanguages: "en-US,en",
      processTz: "America/Los_Angeles",
    },
  );
  assert.equal(automated.passed, false);
  assert.equal(automated.webdriver_clean, false);
  assert.equal(automated.brands_clean, false);
});

test("inspectChromiumRuntimeFlags reads actual Chromium switches and resolved proxy instead of hardcoded true", () => {
  const switches = new Map([
    ["host-resolver-rules", "MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost"],
    ["disable-quic", ""],
    ["force-webrtc-ip-handling-policy", "disable_non_proxied_udp"],
  ]);
  const appWithSwitches = {
    commandLine: {
      hasSwitch: (name) => switches.has(name),
      getSwitchValue: (name) => switches.get(name) || "",
    },
  };

  assert.deepEqual(inspectChromiumRuntimeFlags(appWithSwitches, "PROXY 127.0.0.1:54321"), {
    proxy_enforced: true,
    dns_local_blocked: true,
    webrtc_policy: "disable_non_proxied_udp",
    quic_disabled: true,
  });

  // Missing switches or DIRECT proxy must report false accurately
  const emptyApp = {
    commandLine: {
      hasSwitch: () => false,
      getSwitchValue: () => "",
    },
  };
  assert.deepEqual(inspectChromiumRuntimeFlags(emptyApp, "DIRECT"), {
    proxy_enforced: false,
    dns_local_blocked: false,
    webrtc_policy: "",
    quic_disabled: false,
  });
});

test("inspectExtendedChromiumSecurity validates exact proxy port, WS proxy, WebRTC permission check, AsyncDns/DoH, and fallback UA", () => {
  const switches = new Map([
    ["host-resolver-rules", "MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost"],
    ["disable-quic", ""],
    ["force-webrtc-ip-handling-policy", "disable_non_proxied_udp"],
    ["enforce-webrtc-ip-permission-check", ""],
    ["disable-features", "AsyncDns,DnsOverHttps,MediaRouter,DialMediaRouteProvider"],
  ]);
  const hardenedApp = {
    userAgentFallback:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
    commandLine: {
      hasSwitch: (name) => switches.has(name),
      getSwitchValue: (name) => switches.get(name) || "",
    },
  };

  assert.deepEqual(
    inspectExtendedChromiumSecurity(hardenedApp, {
      resolvedProxy: "PROXY 127.0.0.1:54321",
      resolvedWsProxy: "PROXY 127.0.0.1:54321",
      expectedProxyPort: 54321,
    }),
    {
      proxy_port_matched: true,
      resolved_proxy_port: 54321,
      ws_proxy_enforced: true,
      webrtc_permission_check: true,
      async_dns_disabled: true,
      doh_disabled: true,
      fallback_ua_clean: true,
    },
  );

  // Sinkhole port 1 is accepted as fail-closed match
  assert.equal(
    inspectExtendedChromiumSecurity(hardenedApp, {
      resolvedProxy: "PROXY 127.0.0.1:1",
      resolvedWsProxy: "PROXY 127.0.0.1:1",
      expectedProxyPort: 54321,
    }).proxy_port_matched,
    true,
  );

  // Rogue local port or DIRECT WS fails proxy_port_matched
  assert.equal(
    inspectExtendedChromiumSecurity(hardenedApp, {
      resolvedProxy: "PROXY 127.0.0.1:9999",
      resolvedWsProxy: "PROXY 127.0.0.1:9999",
      expectedProxyPort: 54321,
    }).proxy_port_matched,
    false,
  );
  assert.equal(
    inspectExtendedChromiumSecurity(hardenedApp, {
      resolvedProxy: "PROXY 127.0.0.1:54321",
      resolvedWsProxy: "DIRECT",
      expectedProxyPort: 54321,
    }).proxy_port_matched,
    false,
  );
  assert.equal(
    inspectExtendedChromiumSecurity(
      { ...hardenedApp, userAgentFallback: "Mozilla/5.0 LadyBox/1.0 Electron/45.0" },
      { resolvedProxy: "PROXY 127.0.0.1:54321", expectedProxyPort: 54321 },
    ).fallback_ua_clean,
    false,
  );
});

test("runHostBrowserAudit executes bare no-CDP baseline before attaching CDP and preserves Go-compatible fields", async () => {
  const order = [];
  const switches = new Map([
    ["host-resolver-rules", "MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost"],
    ["disable-quic", ""],
    ["force-webrtc-ip-handling-policy", "disable_non_proxied_udp"],
  ]);

  let cdpAttached = false;
  class FakeAuditBrowserWindow {
    constructor() {
      const emitter = new EventEmitter();
      this.destroyed = false;
      this.webContents = {
        id: 501,
        setWindowOpenHandler() {},
        on: (ev, fn) => emitter.on(ev, fn),
        off: (ev, fn) => emitter.off(ev, fn),
        executeJavaScript: async (expr) => {
          order.push(cdpAttached ? "cdp-eval" : "bare-eval");
          assert.equal(typeof expr, "string");
          return {
            timezone: "America/Los_Angeles",
            expected_timezone: "America/Los_Angeles",
            timezone_offset: 420,
            expected_timezone_offset: 420,
            language: "en-US",
            languages: ["en-US", "en"],
            intl_locale: "en-US",
            platform: "MacIntel",
            webdriver: false,
            user_agent_data_brands: ["Not:A-Brand", "Chromium", "Google Chrome"],
            high_entropy_brands: ["Not:A-Brand", "Chromium", "Google Chrome"],
            webrtc_ice_leak: { checked: true, leaked: false, candidates: [] },
          };
        },
      };
    }
    async loadURL() {
      order.push("load-blank");
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  }

  const fakeSession = {
    resolveProxy: async () => "PROXY 127.0.0.1:54321",
    webRequest: { onCompleted() {} },
  };
  const fakeBrowserManager = {
    getPolicy: () => ({
      account_id: "aaaaaaaaaaaaaaaaaaaaaaaa",
      proxy_port: 54321,
      timezone: "America/Los_Angeles",
      language: "en-US",
      accept_languages: "en-US,en",
    }),
    resolveAccountPolicy: () => ({
      account_id: "aaaaaaaaaaaaaaaaaaaaaaaa",
      proxy_port: 54321,
      timezone: "America/Los_Angeles",
      language: "en-US",
      accept_languages: "en-US,en",
    }),
    isBootRestartRequired: () => true,
    prepareIsolatedSession: async () => fakeSession,
    releaseIsolatedSession: async () => {},
    registerAuditWebContents() {},
    unregisterAuditWebContents() {},
    emulation: {
      detach() {
        cdpAttached = false;
        order.push("detach");
      },
      async attach() {
        cdpAttached = true;
        order.push("attach");
      },
    },
  };

  const result = await runHostBrowserAudit({
    browserManager: fakeBrowserManager,
    expectedTimezone: "America/Los_Angeles",
    network: false,
    device: false,
    electron: {
      BrowserWindow: FakeAuditBrowserWindow,
      app: {
        commandLine: {
          hasSwitch: (name) => switches.has(name),
          getSwitchValue: (name) => switches.get(name) || "",
        },
      },
    },
    processEnv: { TZ: "America/Los_Angeles" },
  });

  // Bare evaluation MUST run strictly before CDP attach
  assert.deepEqual(order.slice(0, 5), ["load-blank", "detach", "bare-eval", "attach", "cdp-eval"]);

  // Go-compatible fields preserved and runtime-verified
  assert.equal(result.mode, "host-native");
  assert.equal(result.timezone, "America/Los_Angeles");
  assert.equal(result.expected_timezone, "America/Los_Angeles");
  assert.equal(result.language, "en-US");
  assert.equal(result.platform, "MacIntel");
  assert.equal(result.proxy_enforced, true);
  assert.equal(result.proxy_port_matched, true);
  assert.equal(result.dns_local_blocked, true);
  assert.equal(result.webrtc_policy, "disable_non_proxied_udp");
  assert.equal(result.quic_disabled, true);
  assert.equal(result.webdriver, false);
  assert.equal(result.intl_locale, "en-US");
  assert.deepEqual(result.high_entropy_brands, ["Not:A-Brand", "Chromium", "Google Chrome"]);
  assert.deepEqual(result.webrtc_ice_leak, { checked: true, leaked: false, candidates: [] });
  assert.equal(result.boot_restart_required, true);
  assert.equal(result.bare_baseline.passed, true);
  assert.equal(result.bare_baseline.webdriver_clean, true);
  assert.equal(result.bare_baseline.brands_clean, true);
  assert.equal(result.bare_baseline.timezone_offset, 420);
});
