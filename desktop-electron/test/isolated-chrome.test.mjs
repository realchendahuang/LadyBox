import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AccountProxyBridge,
  buildIsolatedChromeArgs,
  buildIsolatedFirefoxArgs,
  buildIsolatedFirefoxUserJs,
  discoverInstalledBrowsers,
  IsolatedChromeController,
  parseConnectAuthority,
} from "../src/isolated-chrome.mjs";
import { normalizeRuntimePolicy } from "../src/policy.mjs";

function connectRaw(port, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    let data = "";
    sock.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n\r\n")) {
        sock.destroy();
        resolve(data);
      }
    });
    sock.on("error", reject);
    sock.once("connect", () => {
      sock.write(payload);
    });
  });
}

test("AccountProxyBridge enforces Fail-Closed policy, blocks self/host ports, and injects per-account Proxy-Authorization", async (t) => {
  let receivedAuth = "";
  const upstream = http.createServer((req, res) => {
    receivedAuth = String(req.headers["proxy-authorization"] || "");
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });
  upstream.on("connect", (req, clientSocket) => {
    receivedAuth = String(req.headers["proxy-authorization"] || "");
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    clientSocket.end();
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => upstream.close());

  let policy = normalizeRuntimePolicy({
    account_id: "0123456789abcdef01234567",
    proxy_enabled: true,
    proxy_port: upstreamPort,
    proxy_token: "a".repeat(64),
    egress_open: false,
    workbench_port: 17777,
    ide_port: 18443,
  });

  const bridge = new AccountProxyBridge({
    accountId: "0123456789abcdef01234567",
    getPolicy: () => policy,
    getHostControlPort: () => 19999,
  });
  const bridgePort = await bridge.start();
  t.after(() => bridge.close());

  // 1. Egress closed -> 503 Fail-Closed
  const closedResp = await connectRaw(
    bridgePort,
    "CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n",
  );
  assert.ok(closedResp.startsWith("HTTP/1.1 503"));
  assert.equal(receivedAuth, "");

  // 2. Open egress -> forbidden host port & self bridge port blocked with 403
  policy = normalizeRuntimePolicy({ ...policy, egress_open: true });
  const blockedHostResp = await connectRaw(
    bridgePort,
    "CONNECT 127.0.0.1:17777 HTTP/1.1\r\nHost: 127.0.0.1:17777\r\n\r\n",
  );
  assert.ok(blockedHostResp.startsWith("HTTP/1.1 403"));

  const blockedSelfResp = await connectRaw(
    bridgePort,
    `CONNECT 127.0.0.1:${bridgePort} HTTP/1.1\r\nHost: 127.0.0.1:${bridgePort}\r\n\r\n`,
  );
  assert.ok(blockedSelfResp.startsWith("HTTP/1.1 403"));
  assert.equal(receivedAuth, "");

  // 3. External host using the SAME port number as bridgePort must NOT be false-positive blocked
  const externalSamePortResp = await connectRaw(
    bridgePort,
    `CONNECT example.com:${bridgePort} HTTP/1.1\r\nHost: example.com:${bridgePort}\r\n\r\n`,
  );
  assert.ok(externalSamePortResp.startsWith("HTTP/1.1 200"));

  // Loopback aliases on bridgePort (localhost / [::1]) MUST still be blocked with 403
  for (const host of ["localhost", "[::1]"]) {
    const blockedAlias = await connectRaw(
      bridgePort,
      `CONNECT ${host}:${bridgePort} HTTP/1.1\r\nHost: ${host}:${bridgePort}\r\n\r\n`,
    );
    assert.ok(blockedAlias.startsWith("HTTP/1.1 403"), `expected 403 for ${host}:${bridgePort}`);
  }

  // Malformed CONNECT authorities (missing port, @ userinfo, path injection, out-of-range port) -> 400
  for (const badAuth of [
    "accounts.google.com",
    "user@accounts.google.com:443",
    "accounts.google.com:443/evil",
    "accounts.google.com:70000",
  ]) {
    assert.equal(parseConnectAuthority(badAuth), null);
    const badResp = await connectRaw(
      bridgePort,
      `CONNECT ${badAuth} HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n`,
    );
    assert.ok(badResp.startsWith("HTTP/1.1 400"), `expected 400 for malformed CONNECT ${badAuth}`);
  }
  assert.equal(parseConnectAuthority("accounts.google.com:443\r\nX-Inject: 1"), null);

  // 4. Allowed external HTTPS CONNECT -> forwarded with exact Basic <accountId>:<token>
  const okResp = await connectRaw(
    bridgePort,
    "CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n",
  );
  assert.ok(okResp.startsWith("HTTP/1.1 200"));
  const expectedAuth = `Basic ${Buffer.from(`0123456789abcdef01234567:${"a".repeat(64)}`).toString("base64")}`;
  assert.equal(receivedAuth, expectedAuth);
});

test("AccountProxyBridge enforces connect timeout and destroys upstream socket on client disconnect", async (t) => {
  let upstreamSocketClosed = false;
  const silentUpstream = net.createServer((sock) => {
    sock.resume();
    sock.on("close", () => {
      upstreamSocketClosed = true;
    });
    // Intentionally never responds to CONNECT handshake to exercise timeout & client abort cleanup
  });
  await new Promise((resolve) => silentUpstream.listen(0, "127.0.0.1", resolve));
  const silentPort = silentUpstream.address().port;
  t.after(() => silentUpstream.close());

  const policy = normalizeRuntimePolicy({
    account_id: "0123456789abcdef01234567",
    proxy_enabled: true,
    proxy_port: silentPort,
    proxy_token: "e".repeat(64),
    egress_open: true,
  });
  const bridge = new AccountProxyBridge({
    accountId: "0123456789abcdef01234567",
    getPolicy: () => policy,
    getHostControlPort: () => 19999,
    connectTimeoutMs: 80,
    idleTimeoutMs: 200,
  });
  const bridgePort = await bridge.start();
  t.after(() => bridge.close());

  // 1. Handshake timeout returns 504 and cleans up tracked sockets
  const timeoutResp = await connectRaw(
    bridgePort,
    "CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n",
  );
  assert.ok(timeoutResp.startsWith("HTTP/1.1 504"));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(upstreamSocketClosed, true);
  assert.equal(bridge.activeSockets.size, 0);

  // 2. Client disconnect mid-handshake immediately destroys upstream socket
  upstreamSocketClosed = false;
  const client = net.connect({ host: "127.0.0.1", port: bridgePort });
  await new Promise((resolve) => client.once("connect", resolve));
  client.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
  await new Promise((r) => setTimeout(r, 20));
  client.destroy();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(upstreamSocketClosed, true);
  assert.equal(bridge.activeSockets.size, 0);
});

test("IsolatedChromeController launches Chromium family with anti-leak flags, TZ env, and cleans up account profile", async (t) => {
  const tmpDir = mkdtempSync(join(os.tmpdir(), "ladybox-isolated-chromium-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const spawned = [];
  const fakeSpawn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.pid = 42000 + spawned.length;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.emit("exit", 0);
    };
    spawned.push({ bin, args, opts, child });
    return child;
  };

  let policy = normalizeRuntimePolicy({
    account_id: "0123456789abcdef01234567",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "b".repeat(64),
    egress_open: false,
    timezone: "America/Los_Angeles",
    language: "en-US",
  });

  const ctrl = new IsolatedChromeController({
    stateDir: tmpDir,
    getPolicy: () => policy,
    getHostControlPort: () => 19999,
    findBinary: () => "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    spawnFn: fakeSpawn,
  });
  t.after(() => ctrl.closeAll());

  // Refuses launch while egress is closed
  await assert.rejects(() => ctrl.open({ url: "https://accounts.google.com/" }), /外网门禁未开启/);

  // Opens with strict anti-leak flags, stripped host proxy env vars, and TZ when egress is open
  const savedProxyEnv = {};
  const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"];
  for (const k of proxyKeys) {
    savedProxyEnv[k] = process.env[k];
    process.env[k] = "http://127.0.0.1:9999";
  }
  t.after(() => {
    for (const k of proxyKeys) {
      if (savedProxyEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedProxyEnv[k];
    }
  });

  policy = normalizeRuntimePolicy({ ...policy, egress_open: true });
  const res = await ctrl.open({ url: "https://accounts.google.com/" });
  assert.equal(res.ok, true);
  assert.equal(res.engine, "chromium");
  assert.equal(res.account_id, "0123456789abcdef01234567");
  assert.equal(spawned.length, 1);

  const launch = spawned[0];
  assert.equal(launch.opts.env.TZ, "America/Los_Angeles");
  for (const k of proxyKeys) {
    assert.equal(launch.opts.env[k], undefined, `spawned env must strip ${k}`);
  }
  assert.ok(launch.args.includes(`--proxy-server=http://127.0.0.1:${res.bridge_port}`));
  assert.ok(launch.args.includes("--proxy-bypass-list=<-loopback>"));
  assert.ok(launch.args.includes("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost"));
  assert.ok(launch.args.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"));
  assert.ok(launch.args.includes("--disable-blink-features=AutomationControlled"));
  assert.ok(launch.args.includes("--disable-component-update"));
  assert.ok(launch.args.includes("--no-pings"));
  assert.ok(launch.args.includes("--disable-quic"));
  assert.ok(launch.args.includes("--lang=en-US"));

  // onPolicyUpdated severs bridge connections when account_id changes or proxy_enabled disables
  const acctEntry = ctrl.accounts.get("0123456789abcdef01234567");
  let severCalls = 0;
  const origSever = acctEntry.bridge.severAllConnections.bind(acctEntry.bridge);
  acctEntry.bridge.severAllConnections = () => {
    severCalls += 1;
    origSever();
  };
  ctrl.onPolicyUpdated(policy, normalizeRuntimePolicy({ ...policy, account_id: "default" }));
  assert.equal(severCalls, 1, "account_id switch must sever bridge connections");
  ctrl.onPolicyUpdated(policy, normalizeRuntimePolicy({ ...policy, proxy_enabled: false }));
  assert.equal(severCalls, 2, "disabling proxy_enabled must sever bridge connections");

  // When all child processes for the account exit, the bridge closes to eliminate idle port exposure,
  // and restarts on demand on the next open().
  const firstBridgePort = acctEntry.bridge.port;
  assert.ok(firstBridgePort > 0);
  launch.child.emit("exit", 0);
  assert.equal(acctEntry.bridge.port, 0, "bridge must close immediately once all children exit");
  const reopened = await ctrl.open({ url: "https://accounts.google.com/" });
  assert.ok(reopened.bridge_port > 0, "next open() restarts bridge on demand");

  const profileDir = join(tmpDir, "isolated-chrome", "0123456789abcdef01234567", "chromium");
  assert.equal(existsSync(profileDir), true);

  await ctrl.cleanupAccount("0123456789abcdef01234567");
  assert.equal(spawned[1].child.killed, true);
  assert.equal(existsSync(join(tmpDir, "isolated-chrome", "0123456789abcdef01234567")), false);

  const sampleArgs = buildIsolatedChromeArgs({ profileDir: "/tmp/p", bridgePort: 12345, url: "https://example.com/" });
  assert.equal(sampleArgs.at(-1), "https://example.com/");
});

test("IsolatedChromeController supports Firefox-only environments with Fail-Closed user.js and lock-safe reuse", async (t) => {
  const tmpDir = mkdtempSync(join(os.tmpdir(), "ladybox-isolated-firefox-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const spawned = [];
  const focusedPids = [];
  const fakeSpawn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.pid = 51000 + spawned.length;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.emit("exit", 0);
    };
    spawned.push({ bin, args, opts, child });
    return child;
  };

  const policy = normalizeRuntimePolicy({
    account_id: "default",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "c".repeat(64),
    egress_open: true,
    timezone: "Asia/Tokyo",
    language: "ja-JP",
  });

  const ctrl = new IsolatedChromeController({
    stateDir: tmpDir,
    getPolicy: () => policy,
    getHostControlPort: () => 19999,
    discoverBrowsers: () => [
      { id: "firefox", name: "Firefox", engine: "firefox", path: "/Applications/Firefox.app/Contents/MacOS/firefox" },
    ],
    spawnFn: fakeSpawn,
    focusPidFn: (pid) => focusedPids.push(pid),
  });
  t.after(() => ctrl.closeAll());

  const status = ctrl.getStatus();
  assert.equal(status.available, true);
  assert.equal(status.browserName, "Firefox");
  assert.equal(status.engine, "firefox");

  const first = await ctrl.open({ url: "https://claude.ai/" });
  assert.equal(first.ok, true);
  assert.equal(first.engine, "firefox");
  assert.equal(first.reused_window, false);
  assert.equal(spawned.length, 1);

  const launch = spawned[0];
  assert.equal(launch.opts.env.TZ, "Asia/Tokyo");
  assert.equal(launch.opts.env.MOZ_NO_REMOTE, "1");
  assert.deepEqual(launch.args, [
    "--new-instance",
    "--profile",
    join(tmpDir, "isolated-chrome", "default", "firefox"),
    "https://claude.ai/",
  ]);

  const userJs = readFileSync(join(tmpDir, "isolated-chrome", "default", "firefox", "user.js"), "utf8");
  assert.ok(userJs.includes('user_pref("network.proxy.type", 1);'));
  assert.ok(userJs.includes(`user_pref("network.proxy.http_port", ${first.bridge_port});`));
  assert.ok(userJs.includes('user_pref("network.proxy.allow_hijacking_localhost", true);'));
  assert.ok(userJs.includes('user_pref("network.proxy.failover_direct", false);'));
  assert.ok(userJs.includes('user_pref("network.trr.mode", 5);'));
  assert.ok(userJs.includes('user_pref("network.http.http3.enable", false);'));
  assert.ok(userJs.includes('user_pref("media.peerconnection.ice.proxy_only_if_behind_proxy", true);'));

  // Second open while isolated Firefox is still running: must NOT spawn another `-no-remote`
  // (which triggers Firefox profile lock dialog) and must focus existing PID cleanly.
  const second = await ctrl.open({ url: "https://accounts.google.com/" });
  assert.equal(second.ok, true);
  assert.equal(second.reused_window, true);
  assert.equal(spawned.length, 1);
  assert.deepEqual(focusedPids, [51000]);

  assert.deepEqual(buildIsolatedFirefoxArgs({ profileDir: "/tmp/ff", url: "https://a.test/" }), [
    "--new-instance",
    "--profile",
    "/tmp/ff",
    "https://a.test/",
  ]);
  assert.ok(buildIsolatedFirefoxUserJs({ bridgePort: 8888 }).includes("8888"));
});

test("IsolatedChromeController fails cleanly on Safari-only hosts without leaking to system browser", async (t) => {
  const tmpDir = mkdtempSync(join(os.tmpdir(), "ladybox-isolated-safari-only-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const policy = normalizeRuntimePolicy({
    account_id: "default",
    proxy_enabled: true,
    proxy_port: 54321,
    proxy_token: "d".repeat(64),
    egress_open: true,
  });

  const ctrl = new IsolatedChromeController({
    stateDir: tmpDir,
    getPolicy: () => policy,
    getHostControlPort: () => 19999,
    discoverBrowsers: () => [],
  });
  t.after(() => ctrl.closeAll());

  const status = ctrl.getStatus();
  assert.equal(status.available, false);
  assert.deepEqual(status.installedBrowsers, []);
  await assert.rejects(() => ctrl.open({ url: "https://accounts.google.com/" }), /Safari 无法按进程隔离代理/);
});

test("discoverInstalledBrowsers honors custom .app override via Info.plist and prioritizes Chromium/Firefox cleanly", (t) => {
  const tmpDir = mkdtempSync(join(os.tmpdir(), "ladybox-custom-browser-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const fakeApp = join(tmpDir, "CustomFirefox.app");
  mkdirSync(join(fakeApp, "Contents", "MacOS"), { recursive: true });
  writeFileSync(
    join(fakeApp, "Contents", "Info.plist"),
    `<?xml version="1.0"?><plist><dict><key>CFBundleExecutable</key><string>firefox-custom</string></dict></plist>`,
  );
  const customBin = join(fakeApp, "Contents", "MacOS", "firefox-custom");
  writeFileSync(customBin, "#!/bin/sh\n", { mode: 0o755 });

  const present = new Set([
    join(fakeApp, "Contents", "Info.plist"),
    customBin,
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Firefox.app/Contents/MacOS/firefox",
  ]);
  const found = discoverInstalledBrowsers({
    existsFn: (p) => present.has(p),
    customBrowserPath: fakeApp,
    homeDir: "/Users/example",
  });
  assert.equal(found[0].id, "custom");
  assert.equal(found[0].engine, "firefox");
  assert.equal(found[0].path, customBin);
  assert.equal(found[1].id, "brave");
  assert.equal(found[2].id, "firefox");
});
