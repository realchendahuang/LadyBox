import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  DIAGNOSTIC_PROBE_HOST,
  DIAGNOSTIC_PROBE_HOSTS,
  expandAcceptLanguages,
  partitionForAudit,
} from "./policy.mjs";

const _require = createRequire(import.meta.url);
const defaultElectron = (() => {
  try {
    const mod = _require("electron");
    return typeof mod === "object" && mod !== null ? mod : null;
  } catch {
    return null;
  }
})();

function buildExpectedTimezoneOffsetSnippet(expectedTimezone) {
  const tzLiteral = JSON.stringify(expectedTimezone || "");
  return `(() => {
    const now = new Date();
    const actualOffset = now.getTimezoneOffset();
    const targetTz = ${tzLiteral} || Intl.DateTimeFormat().resolvedOptions().timeZone;
    let canonicalTz = targetTz;
    let expectedOffset = actualOffset;
    try {
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: targetTz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
      canonicalTz = fmt.resolvedOptions().timeZone || targetTz;
      const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
      const asUtcMs = Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        Number(parts.hour),
        Number(parts.minute),
        Number(parts.second),
      );
      const utcSecMs = Math.floor(now.getTime() / 1000) * 1000;
      const diffMin = Math.round((utcSecMs - asUtcMs) / 60000);
      expectedOffset = diffMin === 0 ? 0 : diffMin;
    } catch {}
    return {
      actualOffset: actualOffset === 0 ? 0 : actualOffset,
      expectedOffset,
      canonicalTz,
    };
  })()`;
}

/**
 * Bare (no-CDP) baseline observation executed BEFORE attaching CDP emulation
 * so regressions in process-level TZ / --lang / --accept-lang / Partition
 * Preferences are caught even when CDP is detached (e.g. during suspendForAuth).
 */
export function buildBareBaselineExpression(expectedTimezone) {
  return `(() => {
    const tzInfo = ${buildExpectedTimezoneOffsetSnippet(expectedTimezone)};
    return {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      expected_timezone: tzInfo.canonicalTz,
      timezone_offset: tzInfo.actualOffset,
      expected_timezone_offset: tzInfo.expectedOffset,
      language: String(navigator.language || ""),
      languages: Array.isArray(navigator.languages) ? [...navigator.languages].map((x) => String(x)) : [],
      platform: String(navigator.platform || ""),
      webdriver: Boolean(navigator.webdriver),
      user_agent_data_brands: navigator.userAgentData?.brands
        ? navigator.userAgentData.brands.map((item) => String(item.brand || ""))
        : [],
    };
  })()`;
}

/**
 * Evaluates a bare (no-CDP) WebContents observation against the expected account
 * timezone, language chain, and process-level TZ environment variable.
 */
export function evaluateBareBaseline(
  bare,
  { expectedTimezone = "", expectedLanguage = "en-US", expectedAcceptLanguages = "", processTz = "" } = {},
) {
  const safeBare = bare && typeof bare === "object" ? bare : {};
  const expectedTz = String(safeBare.expected_timezone || expectedTimezone || "").trim();
  const observedTz = String(safeBare.timezone || "").trim();
  const timezoneMatch = !expectedTz || (Boolean(observedTz) && observedTz === expectedTz);

  const hasOffsets =
    Number.isFinite(safeBare.timezone_offset) && Number.isFinite(safeBare.expected_timezone_offset);
  const timezoneOffsetMatch = !expectedTz || (hasOffsets && safeBare.timezone_offset === safeBare.expected_timezone_offset);

  const primaryExpected = String(expectedLanguage || "en-US").trim();
  const allowedLangs = new Set(
    expandAcceptLanguages(expectedAcceptLanguages || primaryExpected)
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
  if (primaryExpected) {
    allowedLangs.add(primaryExpected.toLowerCase());
    const base = primaryExpected.split("-")[0].toLowerCase();
    if (base) allowedLangs.add(base);
  }

  const observedLangs = Array.isArray(safeBare.languages)
    ? safeBare.languages.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const primaryObserved = String(safeBare.language || observedLangs[0] || "").trim();
  const primaryMatches =
    Boolean(primaryObserved) &&
    (primaryObserved.toLowerCase() === primaryExpected.toLowerCase() ||
      (primaryExpected.toLowerCase() === "ja-jp" && primaryObserved.toLowerCase() === "ja"));
  const noForeignLanguages =
    observedLangs.length > 0 && observedLangs.every((tag) => allowedLangs.has(tag.toLowerCase()));
  const languagesMatch = primaryMatches && noForeignLanguages;

  const trimmedProcessTz = String(processTz || "").trim();
  const tzEnvMatch = !expectedTz || trimmedProcessTz === expectedTz || trimmedProcessTz === String(expectedTimezone || "").trim();

  const webdriverExposed = safeBare.webdriver === true;
  const webdriverClean = !webdriverExposed;
  const observedBrands = Array.isArray(safeBare.user_agent_data_brands)
    ? safeBare.user_agent_data_brands.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const brandsClean = !observedBrands.some((brand) => /\b(?:electron|ladybox)\b/i.test(brand));

  return {
    timezone: observedTz,
    expected_timezone: expectedTz,
    timezone_offset: Number.isFinite(safeBare.timezone_offset) ? safeBare.timezone_offset : null,
    expected_timezone_offset: Number.isFinite(safeBare.expected_timezone_offset)
      ? safeBare.expected_timezone_offset
      : null,
    language: primaryObserved,
    languages: observedLangs,
    process_tz: trimmedProcessTz,
    webdriver: webdriverExposed,
    webdriver_clean: webdriverClean,
    user_agent_data_brands: observedBrands,
    brands_clean: brandsClean,
    timezone_match: timezoneMatch,
    timezone_offset_match: timezoneOffsetMatch,
    languages_match: languagesMatch,
    tz_env_match: tzEnvMatch,
    passed: Boolean(
      timezoneMatch && timezoneOffsetMatch && languagesMatch && tzEnvMatch && webdriverClean && brandsClean,
    ),
  };
}

function parseLoopbackProxyPort(resolvedProxy = "") {
  const proxyStr = String(resolvedProxy || "").trim();
  if (!proxyStr || /\bDIRECT\b/i.test(proxyStr)) return 0;
  const match = /\bPROXY\s+127\.0\.0\.1:(\d+)\b/i.exec(proxyStr);
  if (!match) return 0;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
}

/**
 * Inspects actual Chromium runtime switches and resolved session proxy instead
 * of returning hardcoded green booleans.
 */
export function inspectChromiumRuntimeFlags(electronApp, resolvedProxy = "") {
  const cmdLine = electronApp?.commandLine;
  const hasSwitch = (name) => Boolean(cmdLine && typeof cmdLine.hasSwitch === "function" && cmdLine.hasSwitch(name));
  const getSwitch = (name) =>
    hasSwitch(name) && typeof cmdLine.getSwitchValue === "function" ? String(cmdLine.getSwitchValue(name) || "") : "";

  const hostResolverRules = getSwitch("host-resolver-rules");
  const dnsLocalBlocked = hostResolverRules.includes("~NOTFOUND");
  const quicDisabled = hasSwitch("disable-quic");
  const webrtcPolicy = getSwitch("force-webrtc-ip-handling-policy").trim();
  const proxyEnforced = parseLoopbackProxyPort(resolvedProxy) > 0;

  return {
    proxy_enforced: proxyEnforced,
    dns_local_blocked: dnsLocalBlocked,
    webrtc_policy: webrtcPolicy,
    quic_disabled: quicDisabled,
  };
}

/**
 * Performs extended Chromium runtime anti-leak checks beyond the legacy 4 flags:
 * exact proxy port verification (active proxy_port or sinkhole port 1) for both
 * HTTPS and WS schemes, WebRTC IP permission check, AsyncDns/DoH disabled, and
 * clean fallback User-Agent.
 */
export function inspectExtendedChromiumSecurity(
  electronApp,
  { resolvedProxy = "", resolvedWsProxy = "", expectedProxyPort = 0, userAgentFallback = "" } = {},
) {
  const cmdLine = electronApp?.commandLine;
  const hasSwitch = (name) => Boolean(cmdLine && typeof cmdLine.hasSwitch === "function" && cmdLine.hasSwitch(name));
  const getSwitch = (name) =>
    hasSwitch(name) && typeof cmdLine.getSwitchValue === "function" ? String(cmdLine.getSwitchValue(name) || "") : "";

  const httpPort = parseLoopbackProxyPort(resolvedProxy);
  const wsPort = resolvedWsProxy ? parseLoopbackProxyPort(resolvedWsProxy) : httpPort;
  const expectedPort = Number.isInteger(expectedProxyPort) && expectedProxyPort > 0 ? expectedProxyPort : 0;
  const portAllowed = (port) =>
    port > 0 && (expectedPort > 0 ? port === 1 || port === expectedPort : true);
  const proxyPortMatched = portAllowed(httpPort) && portAllowed(wsPort) && httpPort === wsPort;

  const disabledFeatures = new Set(
    getSwitch("disable-features")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
  const webrtcPermissionCheck = hasSwitch("enforce-webrtc-ip-permission-check");
  const asyncDnsDisabled = disabledFeatures.has("AsyncDns");
  const dohDisabled = disabledFeatures.has("DnsOverHttps");
  const fallbackUa = String(userAgentFallback || electronApp?.userAgentFallback || "");
  const fallbackUaClean = !/\b(?:electron|ladybox)\b/i.test(fallbackUa);

  return {
    proxy_port_matched: proxyPortMatched,
    resolved_proxy_port: httpPort,
    ws_proxy_enforced: wsPort > 0,
    webrtc_permission_check: webrtcPermissionCheck,
    async_dns_disabled: asyncDnsDisabled,
    doh_disabled: dohDisabled,
    fallback_ua_clean: fallbackUaClean,
  };
}

/**
 * Self-contained device & fingerprint observation script (aligned with
 * internal/cage/device-observation.mjs), executed only inside a disposable
 * hidden audit BrowserWindow.
 */
export function buildObservationExpression(expectedTimezone, includeDevice) {
  const deviceCollector = `async function collectDeviceObservation() {
    let webdriverNative = true;
    try {
      if (typeof Navigator === "function" && Navigator.prototype) {
        const desc = Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver");
        const own = Object.getOwnPropertyDescriptor(navigator, "webdriver");
        webdriverNative = Boolean(!own && desc && desc.get && Function.prototype.toString.call(desc.get).includes("[native code]"));
      }
    } catch { webdriverNative = false; }
    let timezone = "";
    try { timezone = String(Intl.DateTimeFormat().resolvedOptions().timeZone || "").slice(0, 64); } catch {}
    const languages = Array.isArray(navigator.languages) ? navigator.languages.slice(0, 16).map(item => String(item).slice(0, 32)) : [];
    const result = {
      user_agent: navigator.userAgent,
      platform: navigator.platform,
      language: String(navigator.language || "").slice(0, 32),
      languages,
      timezone,
      hardware_concurrency: Number.isFinite(navigator.hardwareConcurrency) && navigator.hardwareConcurrency > 0 ? Math.trunc(navigator.hardwareConcurrency) : 0,
      webdriver: Boolean(navigator.webdriver),
      webdriver_native: webdriverNative,
      client_hints: navigator.userAgentData ? {
        brands: navigator.userAgentData.brands.map(item => ({ brand: item.brand, version: item.version })),
        platform: navigator.userAgentData.platform,
        mobile: navigator.userAgentData.mobile,
      } : null,
      screen: {
        width: screen.width,
        height: screen.height,
        avail_width: Number.isFinite(screen.availWidth) ? screen.availWidth : screen.width,
        avail_height: Number.isFinite(screen.availHeight) ? screen.availHeight : screen.height,
        color_depth: screen.colorDepth,
        pixel_ratio: devicePixelRatio,
      },
      viewport: {
        width: innerWidth,
        height: innerHeight,
        outer_width: typeof outerWidth === "number" ? outerWidth : innerWidth,
        outer_height: typeof outerHeight === "number" ? outerHeight : innerHeight,
      },
      worker: { state: "unavailable", timezone: "", language: "", languages: [], platform: "", user_agent: "" },
      canvas: { state: "unavailable" },
      webgl: { state: "unavailable", vendor: "", renderer: "", version: "" },
      audio: { state: "unavailable", labels: [] },
      webgpu: Boolean(navigator.gpu),
    };
    try {
      if (typeof Worker === "function" && typeof Blob === "function" && typeof URL?.createObjectURL === "function") {
        const blob = new Blob([
          "self.onmessage=()=>{let tz='';try{tz=Intl.DateTimeFormat().resolvedOptions().timeZone||'';}catch{};" +
          "self.postMessage({timezone:tz,language:self.navigator.language||'',languages:Array.from(self.navigator.languages||[]).slice(0,16)," +
          "platform:self.navigator.platform||'',user_agent:self.navigator.userAgent||''});};",
        ], { type: "text/javascript" });
        const blobURL = URL.createObjectURL(blob);
        let worker;
        try {
          worker = new Worker(blobURL);
          const observed = await Promise.race([
            new Promise(resolve => {
              worker.onmessage = event => resolve(event.data);
              worker.onerror = () => resolve(null);
              worker.postMessage(1);
            }),
            new Promise(resolve => setTimeout(() => resolve(null), 1200)),
          ]);
          if (observed && typeof observed === "object") {
            result.worker = {
              state: "observed",
              timezone: String(observed.timezone || "").slice(0, 64),
              language: String(observed.language || "").slice(0, 32),
              languages: Array.isArray(observed.languages) ? observed.languages.slice(0, 16).map(x => String(x).slice(0, 32)) : [],
              platform: String(observed.platform || "").slice(0, 128),
              user_agent: String(observed.user_agent || "").slice(0, 1024),
            };
          }
        } finally {
          try { worker?.terminate(); } catch {}
          try { URL.revokeObjectURL(blobURL); } catch {}
        }
      }
    } catch { result.worker.state = "unavailable"; }
    try {
      const canvas = document.createElement("canvas"); canvas.width = 96; canvas.height = 32;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.fillStyle = "rgb(17,93,201)"; ctx.fillRect(0, 0, 96, 32);
        const sample = ctx.getImageData(0, 0, 1, 1).data;
        const correct = [17, 93, 201, 255].every((v, idx) => sample[idx] === v);
        ctx.font = "14px sans-serif"; ctx.fillStyle = "#fff"; ctx.fillText("Render check 0123", 3, 21);
        const pixels = ctx.getImageData(0, 0, 96, 32).data;
        let checksum = 2166136261;
        for (const v of pixels) checksum = Math.imul(checksum ^ v, 16777619) >>> 0;
        result.canvas = { state: correct ? "passed" : "failed", checksum: checksum.toString(16).padStart(8, "0") };
      }
    } catch { result.canvas = { state: "blocked" }; }
    for (const kind of ["webgl2", "webgl"]) {
      let gl;
      try {
        const canvas = document.createElement("canvas"); canvas.width = 4; canvas.height = 4;
        gl = canvas.getContext(kind, { antialias: false, preserveDrawingBuffer: true });
        if (!gl) continue;
        const debug = gl.getExtension("WEBGL_debug_renderer_info");
        result.webgl = {
          state: "failed", api: kind,
          vendor: String(gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR)).slice(0, 256),
          renderer: String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)).slice(0, 512),
          version: String(gl.getParameter(gl.VERSION)).slice(0, 256),
        };
        const program = gl.createProgram(), shaders = [];
        const vertex = kind === "webgl2" ? "#version 300 es\\nin vec2 position;void main(){gl_Position=vec4(position,0.0,1.0);}" : "attribute vec2 position;void main(){gl_Position=vec4(position,0.0,1.0);}";
        const fragment = kind === "webgl2" ? "#version 300 es\\nprecision mediump float;out vec4 color;void main(){color=vec4(17.0/255.0,93.0/255.0,201.0/255.0,1.0);}" : "precision mediump float;void main(){gl_FragColor=vec4(17.0/255.0,93.0/255.0,201.0/255.0,1.0);}";
        for (const [type, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
          const shader = gl.createShader(type); shaders.push(shader);
          gl.shaderSource(shader, code); gl.compileShader(shader);
          if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error("shader compile failed");
          gl.attachShader(program, shader);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error("shader link failed");
        gl.useProgram(program);
        const buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        const location = gl.getAttribLocation(program, "position");
        gl.enableVertexAttribArray(location); gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
        gl.viewport(0, 0, 4, 4); gl.disable(gl.DITHER); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const pixels = new Uint8Array(64); gl.readPixels(0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        const expected = [17, 93, 201, 255];
        result.webgl.state = gl.getError() === gl.NO_ERROR && pixels.every((v, idx) => Math.abs(v - expected[idx % 4]) <= 2) ? "passed" : "failed";
        if (result.webgl.state === "failed" && result.canvas.state === "blocked") result.webgl.state = "readback_blocked";
        gl.deleteBuffer(buffer); for (const shader of shaders) gl.deleteShader(shader); gl.deleteProgram(program);
      } catch { if (gl) result.webgl.state = "failed"; }
      finally { try { gl?.getExtension("WEBGL_lose_context")?.loseContext(); } catch {} }
      if (gl) break;
    }
    try {
      if (navigator.mediaDevices?.enumerateDevices) {
        const devices = await Promise.race([navigator.mediaDevices.enumerateDevices(), new Promise(resolve => setTimeout(() => resolve([]), 1000))]);
        result.audio.labels = devices.filter(item => item.kind === "audiooutput" && item.label).slice(0, 8).map(item => item.label.slice(0, 128));
        result.audio.state = result.audio.labels.length ? "observed" : "permission_required";
      }
    } catch { result.audio.state = "unavailable"; }
    return result;
  }`;

  return `(async () => {
    ${includeDevice ? deviceCollector : ""}
    const tzInfo = ${buildExpectedTimezoneOffsetSnippet(expectedTimezone)};
    let intlLocale = "";
    try { intlLocale = String(Intl.DateTimeFormat().resolvedOptions().locale || ""); } catch {}
    let highEntropyBrands = [];
    try {
      if (typeof navigator.userAgentData?.getHighEntropyValues === "function") {
        const he = await Promise.race([
          navigator.userAgentData.getHighEntropyValues(["fullVersionList", "platform", "platformVersion", "architecture"]),
          new Promise((resolve) => setTimeout(() => resolve(null), 800)),
        ]);
        if (Array.isArray(he?.fullVersionList)) {
          highEntropyBrands = he.fullVersionList.map((item) => String(item.brand || ""));
        }
      }
    } catch {}
    const webrtcIceLeak = { checked: false, leaked: false, candidates: [] };
    try {
      if (typeof RTCPeerConnection === "function") {
        webrtcIceLeak.checked = true;
        const pc = new RTCPeerConnection({ iceServers: [] });
        const found = new Set();
        try {
          pc.createDataChannel("ladybox-probe");
          await new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(finish, 400);
            pc.onicecandidate = (ev) => {
              if (!ev || !ev.candidate) {
                finish();
                return;
              }
              const cand = String(ev.candidate.candidate || "");
              const m = /candidate:\\S+\\s+\\d+\\s+\\S+\\s+\\d+\\s+(\\S+)\\s+\\d+\\s+typ\\s+(\\S+)/i.exec(cand);
              const addr = m ? m[1] : "";
              if (addr && !addr.endsWith(".local")) {
                const isIpv4 = /^(?:\\d{1,3}\\.){3}\\d{1,3}$/.test(addr);
                const isIpv6 = addr.includes(":");
                if ((isIpv4 && addr !== "0.0.0.0") || (isIpv6 && addr !== "::")) {
                  found.add(addr);
                }
              }
            };
            pc.onicegatheringstatechange = () => {
              if (pc.iceGatheringState === "complete") finish();
            };
            pc.createOffer()
              .then((offer) => pc.setLocalDescription(offer))
              .catch(finish);
          });
        } finally {
          try { pc.close(); } catch {}
        }
        webrtcIceLeak.candidates = [...found].slice(0, 8);
        webrtcIceLeak.leaked = webrtcIceLeak.candidates.length > 0;
      }
    } catch {}
    const out = {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      expected_timezone: tzInfo.canonicalTz,
      timezone_offset: tzInfo.actualOffset,
      expected_timezone_offset: tzInfo.expectedOffset,
      language: navigator.language,
      languages: [...navigator.languages],
      intl_locale: intlLocale,
      platform: navigator.platform,
      webdriver: Boolean(navigator.webdriver),
      user_agent_data_brands: navigator.userAgentData?.brands
        ? navigator.userAgentData.brands.map((item) => String(item.brand || ""))
        : [],
      high_entropy_brands: highEntropyBrands,
      webrtc_ice_leak: webrtcIceLeak,
    };
    ${includeDevice ? "out.device = await collectDeviceObservation();" : ""}
    return out;
  })()`;
}

/**
 * Executes `POST /audit` in a completely disposable hidden BrowserWindow on an
 * ephemeral audit partition with:
 * 1. A bare (no-CDP) baseline check validating process-level TZ, getTimezoneOffset,
 *    and navigator.languages before CDP attaches.
 * 2. Real runtime inspection of Chromium anti-leak switches and session proxy resolution.
 * 3. Full CDP-emulated observation and optional EgressGate diagnostic probe.
 */
export async function runHostBrowserAudit({
  browserManager,
  network = false,
  expectedTimezone = "",
  device = false,
  electron = defaultElectron,
  processEnv = process.env,
}) {
  if (!electron?.BrowserWindow) {
    throw new Error("Electron BrowserWindow runtime API is required");
  }
  const auditId = randomUUID();
  const partition = partitionForAudit(auditId);
  const rawPolicy = browserManager.getPolicy();
  const policy =
    typeof browserManager.resolveAccountPolicy === "function"
      ? browserManager.resolveAccountPolicy(rawPolicy.account_id)
      : rawPolicy;
  const targetTimezone = expectedTimezone || policy.timezone || "";
  const meta = {
    kind: "audit",
    accountId: policy.account_id,
    auditId,
  };
  const ses = await browserManager.prepareIsolatedSession(partition, meta);

  const win = new electron.BrowserWindow({
    show: false,
    width: 1440,
    height: 900,
    webPreferences: {
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (event, navUrl) => {
    if (navUrl === "about:blank") return;
    try {
      const parsed = new URL(navUrl);
      if (parsed.protocol === "http:" && DIAGNOSTIC_PROBE_HOSTS.has(parsed.hostname)) {
        return;
      }
    } catch {}
    event.preventDefault();
  });
  browserManager.registerAuditWebContents(wc, meta);

  try {
    // Load about:blank first so the renderer target exists and can be audited
    // BEFORE any CDP emulation attaches (verifying bare/no-CDP leak resistance).
    await win.loadURL("about:blank");

    // Ensure no defensive web-contents-created hook left CDP attached before bare check.
    browserManager.emulation.detach(wc);
    const bareRaw = await wc.executeJavaScript(buildBareBaselineExpression(targetTimezone), true);
    const bareBaseline = evaluateBareBaseline(bareRaw, {
      expectedTimezone: targetTimezone,
      expectedLanguage: policy.language,
      expectedAcceptLanguages: policy.accept_languages,
      processTz: processEnv?.TZ || "",
    });

    await browserManager.emulation.attach(wc, policy, { accountId: policy.account_id });

    const observation = await wc.executeJavaScript(
      buildObservationExpression(targetTimezone, device),
      true,
    );
    if (!observation || typeof observation !== "object") {
      throw new Error("浏览器配置诊断未完成");
    }

    let resolvedProxy = "";
    let resolvedWsProxy = "";
    try {
      if (typeof ses.resolveProxy === "function") {
        resolvedProxy = String((await ses.resolveProxy("https://example.com/")) || "");
        resolvedWsProxy = String((await ses.resolveProxy("ws://example.com/")) || "");
      }
    } catch {}
    const runtimeFlags = inspectChromiumRuntimeFlags(electron.app, resolvedProxy);
    const extendedFlags = inspectExtendedChromiumSecurity(electron.app, {
      resolvedProxy,
      resolvedWsProxy,
      expectedProxyPort: policy.proxy_port,
      userAgentFallback: electron.app?.userAgentFallback,
    });
    const bootRestartRequired =
      typeof browserManager.isBootRestartRequired === "function"
        ? Boolean(browserManager.isBootRestartRequired(policy))
        : false;

    const result = {
      ...observation,
      mode: "host-native",
      proxy_enforced: runtimeFlags.proxy_enforced,
      proxy_port_matched: extendedFlags.proxy_port_matched,
      dns_local_blocked: runtimeFlags.dns_local_blocked,
      webrtc_policy: runtimeFlags.webrtc_policy,
      quic_disabled: runtimeFlags.quic_disabled,
      runtime_hardening: extendedFlags,
      bare_baseline: bareBaseline,
      intl_locale: typeof observation.intl_locale === "string" ? observation.intl_locale : "",
      high_entropy_brands: Array.isArray(observation.high_entropy_brands)
        ? observation.high_entropy_brands
        : [],
      webrtc_ice_leak:
        observation.webrtc_ice_leak && typeof observation.webrtc_ice_leak === "object"
          ? observation.webrtc_ice_leak
          : { checked: false, leaked: false, candidates: [] },
      boot_restart_required: bootRestartRequired,
    };

    if (network) {
      const probeBase = policy.probe_url || `http://${DIAGNOSTIC_PROBE_HOST}/`;
      let observedProbeHttpStatus = 0;
      const onResponse = (_ev, statusCode, _statusText, _requestMethod, urlStr) => {
        try {
          const u = new URL(urlStr);
          if (DIAGNOSTIC_PROBE_HOSTS.has(u.hostname)) {
            observedProbeHttpStatus = Number(statusCode) || 0;
          }
        } catch {}
      };
      wc.on("did-get-response-details", onResponse);
      const onHeaders = (details) => {
        if (details.resourceType !== "mainFrame") return;
        try {
          const u = new URL(details.url);
          if (DIAGNOSTIC_PROBE_HOSTS.has(u.hostname) && Number.isInteger(details.statusCode)) {
            observedProbeHttpStatus = details.statusCode;
          }
        } catch {}
      };
      ses.webRequest.onCompleted(onHeaders);

      let loadFailed = false;
      try {
        await win.loadURL(probeBase);
      } catch {
        loadFailed = true;
      } finally {
        wc.off("did-get-response-details", onResponse);
        ses.webRequest.onCompleted(null);
      }

      const allowedProbeHosts = [...DIAGNOSTIC_PROBE_HOSTS];
      const netResult = await wc.executeJavaScript(
        `(async () => {
          if (!${JSON.stringify(allowedProbeHosts)}.includes(location.hostname)) {
            return null;
          }
          try {
            const response = await fetch('/egress', {
              cache: 'no-store',
              credentials: 'omit',
              signal: AbortSignal.timeout(14000),
            });
            let body = {};
            try { body = await response.json(); } catch {}
            return { status: response.status, ...body };
          } catch {
            return { status: 0, error: 'probe_unavailable' };
          }
        })()`,
        true,
      ).catch(() => null);

      if (netResult) {
        result.network = netResult;
      } else if (observedProbeHttpStatus === 503) {
        result.network = { status: 503, error: "fault_injected" };
      } else {
        result.network = {
          status: loadFailed ? 0 : observedProbeHttpStatus,
          error: "probe_unavailable",
        };
      }
    }

    return result;
  } finally {
    browserManager.unregisterAuditWebContents(wc);
    browserManager.emulation.detach(wc);
    if (!win.isDestroyed()) {
      win.destroy();
    }
    await browserManager.releaseIsolatedSession(partition);
  }
}
