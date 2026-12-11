import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { PassThrough } from "node:stream";
import test from "node:test";
import { NativeBridgeController } from "../src/native-bridge.mjs";
import {
  AppUpdateController,
  AppUpdateError,
  buildReleaseTagUrl,
  buildUpdateNotification,
  defaultRunCommand,
  findStaleVerifiedDirectories,
  inspectSigningInfo,
  isNewerSemver,
  isVersionAtLeast,
  readCurrentBundleVersion,
  RELEASES_BASE_URL,
  resolveAppBundlePath,
  validateAppTree,
  verifyArm64MachO,
} from "../src/updater.mjs";

function makeFakeChild() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stdin = new PassThrough();
  proc.stdinChunks = [];
  proc.stdin.on("data", (chunk) => proc.stdinChunks.push(chunk.toString("utf8")));
  proc.exitCode = null;
  proc.killed = false;
  proc.killSignals = [];
  proc.kill = (signal = "SIGTERM") => {
    proc.killSignals.push(signal);
    proc.killed = true;
    if (proc.exitCode === null) {
      proc.exitCode = 143;
      queueMicrotask(() => {
        proc.stdout.end();
        proc.emit("exit", 143, signal);
        proc.emit("close", 143, signal);
      });
    }
    return true;
  };
  proc.finish = (code = 0) => {
    if (proc.exitCode !== null) return;
    proc.exitCode = code;
    proc.stdout.end();
    proc.emit("exit", code, null);
    proc.emit("close", code, null);
  };
  return proc;
}

function makeFakeAppBundle(rootDir, { version = "0.1.8", name = "LadyBox.app" } = {}) {
  const appPath = join(rootDir, name);
  const resDir = join(appPath, "Contents", "Resources");
  const macosDir = join(appPath, "Contents", "MacOS");
  mkdirSync(resDir, { recursive: true });
  mkdirSync(macosDir, { recursive: true });
  writeFileSync(
    join(appPath, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>io.github.realchendahuang.ladybox</string>
  <key>CFBundleExecutable</key><string>Cage</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CageVersion</key><string>${version}</string>
</dict></plist>`,
    "utf8",
  );
  writeFileSync(join(macosDir, "Cage"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(resDir, "cage"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(resDir, "CageUpdateInstaller"), "#!/bin/sh\n", { mode: 0o755 });
  return appPath;
}

test("SemVer, macOS version comparison, and Info.plist reading helpers", (t) => {
  assert.equal(isNewerSemver("0.1.9", "0.1.8"), true);
  assert.equal(isNewerSemver("0.2.0", "0.1.99"), true);
  assert.equal(isNewerSemver("1.0.0", "0.99.99"), true);
  assert.equal(isNewerSemver("0.1.9", "0.1.9-rc.1"), true);
  assert.equal(isNewerSemver("0.1.9-rc.2", "0.1.9-rc.1"), true);
  assert.equal(isNewerSemver("0.1.9-rc.10", "0.1.9-rc.2"), true);
  assert.equal(isNewerSemver("0.1.8", "0.1.8"), false);
  assert.equal(isNewerSemver("0.1.7", "0.1.8"), false);
  assert.equal(isNewerSemver("0.1.9-rc.1", "0.1.9"), false);
  assert.equal(isNewerSemver("0.1.9-01", "0.1.8"), false);
  assert.equal(isNewerSemver("dev", "0.1.8"), false);

  assert.equal(isVersionAtLeast("15.2", "14.0"), true);
  assert.equal(isVersionAtLeast("14.0", "14.0.0"), true);
  assert.equal(isVersionAtLeast("13.6.1", "14.0"), false);
  assert.equal(isVersionAtLeast("invalid", "14.0"), false);

  const dir = mkdtempSync(join(tmpdir(), "ladybox-ver-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appPath = makeFakeAppBundle(dir, { version: "0.2.3" });
  assert.equal(readCurrentBundleVersion(appPath, "dev"), "0.2.3");
  assert.equal(readCurrentBundleVersion(join(dir, "missing.app"), "fallback"), "fallback");
});

test("findStaleVerifiedDirectories preserves backup directory referenced in message hint", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-stale-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const keepDir = join(root, "verified-keep");
  const removeDir = join(root, "verified-old");
  const otherDir = join(root, "download-resume");
  mkdirSync(keepDir, { recursive: true });
  mkdirSync(removeDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(root, "verified-file"), "not a dir");

  const hint = `原应用已恢复失败，备份位置：${join(keepDir, "previous.app")}`;
  const stale = findStaleVerifiedDirectories(root, hint);
  assert.deepEqual(stale, [removeDir]);
});

test("validateAppTree allows internal symlinks and rejects escaping or broken symlinks", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-tree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const outsideFile = join(root, "secret.txt");
  writeFileSync(outsideFile, "outside");

  const validApp = makeFakeAppBundle(root, { name: "Valid.app" });
  symlinkSync("Cage", join(validApp, "Contents", "MacOS", "CageLink"));
  assert.doesNotThrow(() => validateAppTree(validApp));

  const escapingApp = makeFakeAppBundle(root, { name: "Escape.app" });
  symlinkSync(outsideFile, join(escapingApp, "Contents", "Resources", "escape"));
  assert.throws(() => validateAppTree(escapingApp), /越界/);

  const brokenApp = makeFakeAppBundle(root, { name: "Broken.app" });
  symlinkSync("./does-not-exist", join(brokenApp, "Contents", "Resources", "dangling"));
  assert.throws(() => validateAppTree(brokenApp), /越界/);

  // Missing root and symlinked .app root must throw AppUpdateError without leaking raw ENOENT
  assert.throws(
    () => validateAppTree(join(root, "Missing.app")),
    (err) => err instanceof AppUpdateError && /缺少有效的 LadyBox\.app/.test(err.message),
  );
  const symlinkRoot = join(root, "Linked.app");
  symlinkSync(validApp, symlinkRoot);
  assert.throws(
    () => validateAppTree(symlinkRoot),
    (err) => err instanceof AppUpdateError && /缺少有效的 LadyBox\.app/.test(err.message),
  );
});

test("AppUpdateController loads last-result.json failure on startup and preserves referenced backup dir", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-init-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const configPath = join(root, "config.json");
  const updatesRoot = join(root, "updates");
  const keepDir = join(updatesRoot, "verified-keep-backup");
  const staleDir = join(updatesRoot, "verified-stale");
  mkdirSync(keepDir, { recursive: true });
  mkdirSync(staleDir, { recursive: true });

  const message = `更新安装失败，已保留备份。备份位置：${join(keepDir, "previous.app")}`;
  writeFileSync(join(updatesRoot, "last-result.json"), JSON.stringify({ success: false, message }));

  const appPath = makeFakeAppBundle(root, { version: "0.1.8" });
  const ctrl = new AppUpdateController({ configPath, bundlePath: appPath });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctrl.getState().phase, "failed");
  assert.equal(ctrl.getState().message, message);
  assert.equal(ctrl.getState().retryable, true);
  assert.equal(existsSync(keepDir), true);
  assert.equal(existsSync(staleDir), false);
});

test("check streams JSONL, strips private fields, enforces auto cooldown, and allows manual bypass", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appPath = makeFakeAppBundle(root, { version: "0.1.8" });
  const configPath = join(root, "config.json");
  const spawned = [];
  const emitted = [];

  const ctrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    onChange: (state) => emitted.push(state),
    spawnProcess: (cmd, args) => {
      const child = makeFakeChild();
      spawned.push({ cmd, args, child });
      return child;
    },
  });

  // 1. Auto check returns a rate-limit failure with future retryAt
  const retryAt = new Date(Date.now() + 3600_000).toISOString();
  ctrl.handle("check");
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, ["app-update", "check"]);
  spawned[0].child.stdout.write(
    `${JSON.stringify({
      phase: "failed",
      message: "请求受限",
      retryAt,
      archivePath: "/secret/path.dmg",
      sha256: "a".repeat(64),
    })}\n`,
  );
  spawned[0].child.finish(1);

  const failedState = await ctrl.waitForSettled(2000);
  assert.equal(failedState.phase, "failed");
  assert.equal(failedState.retryAt, retryAt);
  assert.equal("archivePath" in failedState, false);
  assert.equal("sha256" in failedState, false);

  // 2. Subsequent auto check during cooldown is suppressed
  ctrl.handle("check");
  assert.equal(spawned.length, 1);

  // 3. Manual check bypasses cooldown and passes --manual
  ctrl.handle("check", { manual: true });
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned[1].args, ["app-update", "check", "--manual"]);
  spawned[1].child.stdout.write(
    `${JSON.stringify({
      phase: "available",
      latestVersion: "0.1.9",
      message: "发现新版本 0.1.9",
      archivePath: "/should/be/stripped.dmg",
      sha256: "b".repeat(64),
    })}\n`,
  );
  spawned[1].child.finish(0);

  const availState = await ctrl.waitForSettled(2000);
  assert.equal(availState.phase, "available");
  assert.equal(availState.latestVersion, "0.1.9");
  assert.equal("archivePath" in availState, false);
  assert.equal("sha256" in availState, false);
  assert.ok(emitted.every((s) => !("archivePath" in s) && !("sha256" in s)));
});

test("install fails fast before download on unsigned/dev build or /Volumes bundle", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-preflight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appPath = makeFakeAppBundle(root, { version: "0.1.8" });
  const configPath = join(root, "config.json");
  let spawnCount = 0;

  const ctrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    spawnProcess: () => {
      spawnCount += 1;
      return makeFakeChild();
    },
    inspectSigning: async () => {
      throw new AppUpdateError(
        "当前为开发构建（无 Apple Developer ID 发布者签名），无法自动覆盖安装；请前往 GitHub Releases 下载正式安装包。",
      );
    },
  });

  ctrl.handle("install", { manual: true });
  const state = await ctrl.waitForSettled(2000);
  assert.equal(spawnCount, 0, "must not spawn download worker before Developer ID signing passes");
  assert.equal(state.phase, "failed");
  assert.match(state.message, /Developer ID/);

  // Running from a DMG volume must also fail fast
  const volCtrl = new AppUpdateController({
    configPath,
    bundlePath: "/Volumes/LadyBox/LadyBox.app",
    spawnProcess: () => {
      spawnCount += 1;
      return makeFakeChild();
    },
  });
  volCtrl.handle("install", { manual: true });
  const volState = await volCtrl.waitForSettled(2000);
  assert.equal(spawnCount, 0);
  assert.equal(volState.phase, "failed");
  assert.match(volState.message, /应用程序目录/);

  // Running unpackaged from source must distinguish dev build from ad-hoc signed release
  const devCtrl = new AppUpdateController({
    configPath,
    bundlePath: "",
    spawnProcess: () => {
      spawnCount += 1;
      return makeFakeChild();
    },
  });
  devCtrl.handle("install", { manual: true });
  const devState = await devCtrl.waitForSettled(2000);
  assert.equal(spawnCount, 0);
  assert.equal(devState.phase, "failed");
  assert.match(devState.message, /开发构建/);
});

test("full install lifecycle: download -> verify -> installer handshake -> stop confirmation (decline then confirm) -> COMMIT", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-full-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appPath = makeFakeAppBundle(root, { version: "0.1.8" });
  const configPath = join(root, "config.json");
  const updatesRoot = join(root, "updates");
  const resumeDir = join(updatesRoot, "download-resume");
  mkdirSync(resumeDir, { recursive: true });
  const dmgPath = join(resumeDir, "LadyBox.dmg");
  const dmgBytes = Buffer.from("fake-dmg-payload-0.1.9");
  writeFileSync(dmgPath, dmgBytes);
  const dmgSha = createHash("sha256").update(dmgBytes).digest("hex");

  const spawnedCalls = [];
  let confirmCalls = 0;
  let commitQuitCalls = 0;
  let capturedPlan = null;

  const ctrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    parentPID: 42424,
    inspectSigning: async () => "TEAM123456",
    extractArchive: async ({ directory, version }) => {
      const candidate = makeFakeAppBundle(directory, { version });
      return { appPath: candidate, team: "TEAM123456" };
    },
    verifyApp: async () => {},
    confirmStop: async (version, detail) => {
      confirmCalls += 1;
      assert.equal(version, "0.1.9");
      assert.match(detail, /隔离环境/);
      // First attempt: user declines; second attempt: user confirms
      return confirmCalls >= 2;
    },
    onCommitQuit: () => {
      commitQuitCalls += 1;
    },
    spawnProcess: (cmd, args) => {
      const child = makeFakeChild();
      spawnedCalls.push({ cmd, args, child });

      if (args[0] === "app-update" && args[1] === "download") {
        queueMicrotask(() => {
          child.stdout.write(
            `${JSON.stringify({
              phase: "downloading",
              latestVersion: "0.1.9",
              receivedBytes: 50,
              totalBytes: 100,
              message: "正在下载更新",
            })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              phase: "downloaded",
              latestVersion: "0.1.9",
              archivePath: dmgPath,
              sha256: dmgSha,
              message: "安装包已下载",
            })}\n`,
          );
          child.finish(0);
        });
      } else if (cmd.endsWith("CageUpdateInstaller")) {
        capturedPlan = JSON.parse(readFileSync(args[0], "utf8"));
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ status: "ready" })}\n`);
        });
      } else if (args[0] === "prepare-update") {
        const hasStop = args.includes("--stop");
        queueMicrotask(() => {
          if (hasStop) {
            child.stdout.write(JSON.stringify({ status: "prepared" }));
          } else {
            child.stdout.write(
              JSON.stringify({ status: "stop_required", message: "隔离环境正在运行，请确认停止" }),
            );
          }
          child.finish(0);
        });
      }
      return child;
    },
  });

  // First install attempt: downloads, verifies, launches installer, user declines stop
  ctrl.handle("install", { manual: true });
  const afterDecline = await ctrl.waitForSettled(3000);
  assert.equal(afterDecline.phase, "ready");
  assert.equal(confirmCalls, 1);
  assert.equal(commitQuitCalls, 0);
  assert.equal(ctrl.installationCommitted, false);
  assert.equal(ctrl.hasPreparedUpdate, true);
  assert.equal(existsSync(resumeDir), false, "download-resume should be removed after verification");
  assert.ok(capturedPlan);
  assert.equal(capturedPlan.version, "0.1.9");
  assert.equal(capturedPlan.team, "TEAM123456");
  assert.equal(capturedPlan.target, realpathSync(appPath));
  assert.equal(capturedPlan.parentPID, 42424);
  assert.equal(capturedPlan.resultPath, join(realpathSync(updatesRoot), "last-result.json"));

  // Second install attempt: reuses verified bundle, user confirms stop, writes COMMIT and quits
  ctrl.handle("install", { manual: true });
  await new Promise((resolvePromise) => {
    const check = () => {
      if (commitQuitCalls > 0) resolvePromise();
      else setTimeout(check, 10);
    };
    check();
  });

  assert.equal(confirmCalls, 2);
  assert.equal(commitQuitCalls, 1);
  assert.equal(ctrl.installationCommitted, true);
  assert.equal(ctrl.hasPendingTerminationWork(), false);

  const installerCalls = spawnedCalls.filter((c) => c.cmd.endsWith("CageUpdateInstaller"));
  assert.equal(installerCalls.length, 2);
  assert.equal(installerCalls[0].child.killed, true, "first installer must be aborted after decline");
  assert.equal(installerCalls[1].child.stdinChunks.join(""), "COMMIT\n");

  // prepareForTermination must be a no-op once committed
  await ctrl.prepareForTermination();
  assert.equal(existsSync(capturedPlan.candidate), true, "committed candidate must NOT be deleted on exit");
});

test("rejects archive outside updates/download-* and rejects downgrade versions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-sec-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appPath = makeFakeAppBundle(root, { version: "0.1.8" });
  const configPath = join(root, "config.json");
  const updatesRoot = join(root, "updates");
  mkdirSync(join(updatesRoot, "download-resume"), { recursive: true });
  const validPath = join(updatesRoot, "download-resume", "LadyBox.dmg");
  writeFileSync(validPath, "dmg");
  const outsidePath = join(root, "LadyBox.dmg");
  writeFileSync(outsidePath, "dmg");
  const validHash = "a".repeat(64);

  const ctrl = new AppUpdateController({ configPath, bundlePath: appPath });

  // Outside archive path rejected
  await ctrl._verifyDownload(
    { archivePath: outsidePath, sha256: validHash, latestVersion: "0.1.9" },
    ctrl.generation,
  );
  assert.equal(ctrl.getState().phase, "failed");
  assert.match(ctrl.getState().message, /不属于本次私有下载/);

  // Downgrade version rejected
  await ctrl._verifyDownload(
    { archivePath: validPath, sha256: validHash, latestVersion: "0.1.7" },
    ctrl.generation,
  );
  assert.equal(ctrl.getState().phase, "failed");
  assert.match(ctrl.getState().message, /不高于当前版本/);
});

test("cancel during verification preserves download-resume archive while genuine failure removes it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-cancel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appPath = makeFakeAppBundle(root, { version: "0.1.8" });
  const configPath = join(root, "config.json");
  const updatesRoot = join(root, "updates");

  // Case A: cancel during verify preserves download-resume
  const resumeA = join(updatesRoot, "download-resume");
  mkdirSync(resumeA, { recursive: true });
  const dmgA = join(resumeA, "LadyBox.dmg");
  writeFileSync(dmgA, "payload-a");

  let releaseVerify;
  const ctrlA = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    extractArchive: ({ signal }) =>
      new Promise((_res, rej) => {
        signal.addEventListener("abort", () => rej(new AppUpdateError("更新验证已取消")), { once: true });
        releaseVerify = () => rej(new Error("timeout"));
      }),
  });
  ctrlA.currentState.latestVersion = "0.1.9";
  const verifyPromiseA = ctrlA._verifyDownload(
    { archivePath: dmgA, sha256: "c".repeat(64), latestVersion: "0.1.9" },
    ctrlA.generation,
  );
  await new Promise((r) => setTimeout(r, 15));
  ctrlA.handle("cancel");
  await verifyPromiseA;
  assert.equal(ctrlA.getState().phase, "available");
  assert.equal(existsSync(dmgA), true, "download-resume must be preserved after user cancellation");
  void releaseVerify;

  // Case B: genuine verification error removes download-resume
  const ctrlB = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    extractArchive: async () => {
      throw new AppUpdateError("签名校验失败");
    },
  });
  await ctrlB._verifyDownload(
    { archivePath: dmgA, sha256: "c".repeat(64), latestVersion: "0.1.9" },
    ctrlB.generation,
  );
  assert.equal(ctrlB.getState().phase, "failed");
  assert.equal(existsSync(resumeA), false, "download-resume must be deleted on genuine verification error");
});

test("markLaunchReady writes 0600 confirmation token and prepareForTermination cleans uncommitted staged dir", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-confirm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const token = randomUUID();
  const appPath = makeFakeAppBundle(root, { version: "0.1.9" });
  const configPath = join(root, "config.json");
  const updatesRoot = join(root, "updates");

  const ctrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    env: { ...process.env, CAGE_UPDATE_CONFIRMATION: token },
  });

  assert.equal(ctrl.awaitingInitialWorkbench, true);
  ctrl.markLaunchReady();
  assert.equal(ctrl.awaitingInitialWorkbench, false);
  assert.equal(ctrl.getState().phase, "current");
  assert.match(ctrl.getState().message, /0\.1\.9/);

  const confirmFile = join(updatesRoot, `launch-${token}.json`);
  assert.equal(existsSync(confirmFile), true);
  assert.equal(statSync(confirmFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(confirmFile, "utf8")), { version: "0.1.9" });

  // Uncommitted prepared directory is cleaned up during prepareForTermination
  const stagedDir = join(updatesRoot, "verified-uncommitted");
  mkdirSync(stagedDir, { recursive: true });
  ctrl.prepared = { directory: stagedDir, appPath: join(stagedDir, "LadyBox.app"), version: "0.2.0", team: "TEAM123456" };
  assert.equal(ctrl.hasPendingTerminationWork(), true);
  await ctrl.prepareForTermination();
  assert.equal(existsSync(stagedDir), false);
  assert.equal(ctrl.hasPreparedUpdate, false);
});

test("NativeBridgeController forwards manual flag to appUpdater.handle", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "ladybox-nb-upd-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const calls = [];
  const fakeUpdater = {
    handle(op, opts) {
      calls.push({ op, opts });
      return { phase: "checking" };
    },
    markLaunchReady() {},
  };

  const bridge = new NativeBridgeController({
    stateDir,
    getMainWindow: () => null,
    getExpectedPort: () => 17777,
    appUpdater: fakeUpdater,
    electron: { app: { focus() {} }, clipboard: { readText: () => "", writeText() {} } },
  });

  const frame = { url: "http://localhost:17777/" };
  const validEvent = { sender: { mainFrame: frame, getURL: () => frame.url }, senderFrame: frame };

  await bridge.handle(validEvent, { action: "appUpdate", operation: "check" });
  await bridge.handle(validEvent, { action: "appUpdate", operation: "install", manual: true });

  assert.deepEqual(calls, [
    { op: "check", opts: { manual: false } },
    { op: "install", opts: { manual: true } },
  ]);
});

test("inspectSigningInfo uses --test-requirement (not --requirements), validates expectedTeam, and fails on real macOS binary with mismatched requirement", async () => {
  const calls = [];
  const fakeRunCommand = async (exe, args) => {
    calls.push({ exe, args });
    if (args.includes("-dv")) {
      return { stdout: "", stderr: "TeamIdentifier=TEAM123456\n" };
    }
    return { stdout: "", stderr: "" };
  };

  // 1. Bundle check without expectedTeam
  const team1 = await inspectSigningInfo("/Applications/LadyBox.app", {
    isBundle: true,
    runCommand: fakeRunCommand,
  });
  assert.equal(team1, "TEAM123456");
  assert.equal(calls[0].exe, "/usr/bin/codesign");
  assert.deepEqual(calls[0].args, [
    "--verify",
    "--deep",
    "--strict",
    "--test-requirement",
    '=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and identifier "io.github.realchendahuang.ladybox"',
    "/Applications/LadyBox.app",
  ]);
  assert.ok(!calls[0].args.includes("--requirements"));
  assert.ok(!calls[0].args[4].includes("designated =>"));

  // 2. Standalone binary check with expectedTeam
  calls.length = 0;
  const team2 = await inspectSigningInfo("/Applications/LadyBox.app/Contents/Resources/cage", {
    isBundle: false,
    expectedTeam: "TEAM123456",
    runCommand: fakeRunCommand,
  });
  assert.equal(team2, "TEAM123456");
  assert.deepEqual(calls[0].args, [
    "--verify",
    "--deep",
    "--strict",
    "--test-requirement",
    '=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "TEAM123456"',
    "/Applications/LadyBox.app/Contents/Resources/cage",
  ]);

  // 3. Invalid expectedTeam rejected BEFORE invoking codesign
  calls.length = 0;
  for (const badTeam of ['TEAM" or true', "lowercase1", "SHORT", "12345678901", "TEAM 12345"]) {
    await assert.rejects(
      () => inspectSigningInfo("/bin/ls", { isBundle: true, expectedTeam: badTeam, runCommand: fakeRunCommand }),
      /发布者标识无效/,
    );
  }
  assert.equal(calls.length, 0, "invalid expectedTeam must fail before executing codesign");

  // 4. Real macOS codesign integration test against /bin/ls proving mismatched requirement fails (EXIT != 0)
  if (process.platform === "darwin") {
    let rawErr = null;
    try {
      await defaultRunCommand("/usr/bin/codesign", [
        "--verify",
        "--deep",
        "--strict",
        "--test-requirement",
        '=anchor apple generic and identifier "com.fake.impossible.bundle"',
        "/bin/ls",
      ]);
    } catch (err) {
      rawErr = err;
    }
    assert.ok(rawErr, "real codesign --test-requirement must fail on mismatched bundle identifier");
    assert.notEqual(rawErr.cause?.code, 0);
    assert.match(String(rawErr.stderr || ""), /test-requirement: code failed to satisfy/);

    await assert.rejects(
      () => inspectSigningInfo("/bin/ls", { isBundle: true }),
      /Developer ID/,
    );
    await assert.rejects(
      () => inspectSigningInfo("/bin/ls", { isBundle: true, expectedTeam: "ZZZZZZZZZZ" }),
      /签名无效|发布者不匹配/,
    );
  }
});

test("AppUpdateController canonicalizes symlinked config dir and ignores stale last-result.json failures", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-sym-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const realProfile = join(root, "real-profile");
  const linkProfile = join(root, "link-profile");
  mkdirSync(join(realProfile, "updates"), { recursive: true });
  symlinkSync(realProfile, linkProfile);

  const appPath = makeFakeAppBundle(root, { version: "0.1.9" });

  // Failure recorded for version <= currentVersion (0.1.8 and 0.1.9) must be ignored
  writeFileSync(
    join(realProfile, "updates", "last-result.json"),
    JSON.stringify({ success: false, version: "0.1.8", message: "旧版本失败记录" }),
  );
  const ctrlOld = new AppUpdateController({ configPath: join(linkProfile, "config.json"), bundlePath: appPath });
  assert.equal(ctrlOld.updatesRoot, join(realpathSync(realProfile), "updates"));
  assert.equal(ctrlOld.getState().phase, "idle");
  assert.equal(ctrlOld.getState().message, "");

  writeFileSync(
    join(realProfile, "updates", "last-result.json"),
    JSON.stringify({ success: false, version: "0.1.9", message: "同版本失败记录" }),
  );
  const ctrlEq = new AppUpdateController({ configPath: join(linkProfile, "config.json"), bundlePath: appPath });
  assert.equal(ctrlEq.getState().phase, "idle");

  // Failure recorded for version > currentVersion (0.2.0) must still be shown
  writeFileSync(
    join(realProfile, "updates", "last-result.json"),
    JSON.stringify({ success: false, version: "0.2.0", message: "新版本安装失败" }),
  );
  const ctrlNew = new AppUpdateController({ configPath: join(linkProfile, "config.json"), bundlePath: appPath });
  assert.equal(ctrlNew.getState().phase, "failed");
  assert.equal(ctrlNew.getState().message, "新版本安装失败");
});

test("updater waits for COMMIT flush before calling onCommitQuit and handles installer stdin EPIPE safely", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-commit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appPath = makeFakeAppBundle(root, { version: "0.1.8" });
  const configPath = join(root, "config.json");

  // Case A: delayed stdin flush -> onCommitQuit must only fire AFTER write/end callback completes
  let commitFlushed = false;
  let commitQuitFiredAfterFlush = false;
  const ctrlA = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    inspectSigning: async () => "TEAM123456",
    verifyApp: async () => {},
    onCommitQuit: () => {
      commitQuitFiredAfterFlush = commitFlushed;
    },
    spawnProcess: (cmd, args) => {
      const child = makeFakeChild();
      if (cmd.endsWith("CageUpdateInstaller")) {
        const delayedChunks = [];
        child.stdin = new Writable({
          write(chunk, _enc, cb) {
            delayedChunks.push(chunk.toString("utf8"));
            setTimeout(() => {
              commitFlushed = true;
              cb();
            }, 25);
          },
        });
        child.stdinChunks = delayedChunks;
        queueMicrotask(() => child.stdout.write('{"status":"ready"}\n'));
      } else if (args[0] === "prepare-update") {
        queueMicrotask(() => {
          child.stdout.write('{"status":"prepared"}');
          child.finish(0);
        });
      }
      return child;
    },
  });
  const stagedA = join(ctrlA.updatesRoot, "verified-flush");
  const candA = makeFakeAppBundle(stagedA, { version: "0.1.9" });
  ctrlA.prepared = { directory: stagedA, appPath: candA, version: "0.1.9", team: "TEAM123456" };
  ctrlA.handle("install", { manual: true });
  await new Promise((r) => {
    const tick = () => (ctrlA.installationCommitted ? r() : setTimeout(tick, 10));
    tick();
  });
  assert.equal(commitFlushed, true);
  assert.equal(commitQuitFiredAfterFlush, true, "onCommitQuit must wait for COMMIT flush");

  // Case B: stdin emits EPIPE during COMMIT -> fails cleanly and triggers onReconnect without crashing
  let reconnectCalls = 0;
  let quitCalls = 0;
  const ctrlB = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    inspectSigning: async () => "TEAM123456",
    verifyApp: async () => {},
    onCommitQuit: () => {
      quitCalls += 1;
    },
    onReconnect: () => {
      reconnectCalls += 1;
    },
    spawnProcess: (cmd, args) => {
      const child = makeFakeChild();
      if (cmd.endsWith("CageUpdateInstaller")) {
        child.stdin = new Writable({
          write(_chunk, _enc, cb) {
            const err = new Error("write EPIPE");
            err.code = "EPIPE";
            cb(err);
          },
        });
        queueMicrotask(() => child.stdout.write('{"status":"ready"}\n'));
      } else if (args[0] === "prepare-update") {
        queueMicrotask(() => {
          child.stdout.write('{"status":"prepared"}');
          child.finish(0);
        });
      }
      return child;
    },
  });
  const stagedB = join(ctrlB.updatesRoot, "verified-epipe");
  const candB = makeFakeAppBundle(stagedB, { version: "0.1.9" });
  ctrlB.prepared = { directory: stagedB, appPath: candB, version: "0.1.9", team: "TEAM123456" };
  ctrlB.handle("install", { manual: true });
  const failedState = await ctrlB.waitForSettled(3000);
  assert.equal(existsSync(stagedB), true);
  assert.equal(quitCalls, 0);
  assert.equal(reconnectCalls, 1);
  assert.equal(failedState.phase, "failed");
  assert.equal(ctrlB.installationCommitted, false);
});

test("AppUpdateController preserves active verified-* rollback backup during CAGE_UPDATE_CONFIRMATION window and prunes stale dirs on normal launch", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-rollback-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const configPath = join(root, "config.json");
  const updatesRoot = join(root, "updates");
  const activeDir = join(updatesRoot, "verified-active-installer");
  const activeBackup = join(activeDir, "previous.app");
  mkdirSync(activeBackup, { recursive: true });
  writeFileSync(join(activeBackup, "marker"), "previous-working-app");

  const appPath = makeFakeAppBundle(root, { version: "0.1.9" });
  const token = randomUUID();

  // 1. Launch with valid CAGE_UPDATE_CONFIRMATION: MUST NOT delete active verified-* dir
  const confirmCtrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    env: { ...process.env, CAGE_UPDATE_CONFIRMATION: token },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(confirmCtrl.awaitingInitialWorkbench, true);
  assert.equal(existsSync(activeDir), true, "active verified-* directory must survive post-update startup");
  assert.equal(existsSync(join(activeBackup, "marker")), true, "previous.app rollback backup must remain intact");

  // 2. Normal launch without CAGE_UPDATE_CONFIRMATION: stale verified-* dir IS pruned
  const normalCtrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    env: { ...process.env, CAGE_UPDATE_CONFIRMATION: "" },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(normalCtrl.awaitingInitialWorkbench, false);
  assert.equal(existsSync(activeDir), false, "unreferenced verified-* directory should be pruned on normal startup");
});

test("verifyArm64MachO natively accepts arm64 thin/fat binaries and rejects x86_64 or non-Mach-O files without /usr/bin/lipo", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-macho-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const makeThinMachO64 = (cpuType, bigEndian = false) => {
    const buf = Buffer.alloc(32);
    if (bigEndian) {
      buf.writeUInt32BE(0xfeedfacf, 0);
      buf.writeUInt32BE(cpuType, 4);
    } else {
      buf.writeUInt32LE(0xfeedfacf, 0);
      buf.writeUInt32LE(cpuType, 4);
    }
    return buf;
  };

  // 1. Thin arm64 little-endian accepted
  const thinArm64 = join(root, "thin-arm64");
  writeFileSync(thinArm64, makeThinMachO64(0x0100000c, false));
  assert.equal(verifyArm64MachO(thinArm64), true);

  // 2. Thin x86_64 rejected
  const thinX86 = join(root, "thin-x86_64");
  writeFileSync(thinX86, makeThinMachO64(0x01000007, false));
  assert.throws(() => verifyArm64MachO(thinX86), /arm64/);

  // 3. Universal Fat32 (x86_64 + arm64) accepted
  const fat32Header = Buffer.alloc(8 + 2 * 20);
  fat32Header.writeUInt32BE(0xcafebabe, 0);
  fat32Header.writeUInt32BE(2, 4);
  // x86_64 slice at offset 48, size 32
  fat32Header.writeUInt32BE(0x01000007, 8);
  fat32Header.writeUInt32BE(3, 12);
  fat32Header.writeUInt32BE(48, 16);
  fat32Header.writeUInt32BE(32, 20);
  fat32Header.writeUInt32BE(12, 24);
  // arm64 slice at offset 80, size 32
  fat32Header.writeUInt32BE(0x0100000c, 28);
  fat32Header.writeUInt32BE(0, 32);
  fat32Header.writeUInt32BE(80, 36);
  fat32Header.writeUInt32BE(32, 40);
  fat32Header.writeUInt32BE(14, 44);
  const fat32Path = join(root, "universal-fat32");
  writeFileSync(fat32Path, Buffer.concat([fat32Header, makeThinMachO64(0x01000007), makeThinMachO64(0x0100000c)]));
  assert.equal(verifyArm64MachO(fat32Path), true);

  // 4. Universal Fat64 (x86_64 + arm64) accepted
  const fat64Header = Buffer.alloc(8 + 2 * 32);
  fat64Header.writeUInt32BE(0xcafebabf, 0);
  fat64Header.writeUInt32BE(2, 4);
  fat64Header.writeUInt32BE(0x01000007, 8);
  fat64Header.writeUInt32BE(3, 12);
  fat64Header.writeBigUInt64BE(72n, 16);
  fat64Header.writeBigUInt64BE(32n, 24);
  fat64Header.writeUInt32BE(0x0100000c, 40);
  fat64Header.writeUInt32BE(0, 44);
  fat64Header.writeBigUInt64BE(104n, 48);
  fat64Header.writeBigUInt64BE(32n, 56);
  const fat64Path = join(root, "universal-fat64");
  writeFileSync(fat64Path, Buffer.concat([fat64Header, makeThinMachO64(0x01000007), makeThinMachO64(0x0100000c)]));
  assert.equal(verifyArm64MachO(fat64Path), true);

  // 5. Fat32 containing only x86_64 rejected
  const x86FatHeader = Buffer.alloc(8 + 20);
  x86FatHeader.writeUInt32BE(0xcafebabe, 0);
  x86FatHeader.writeUInt32BE(1, 4);
  x86FatHeader.writeUInt32BE(0x01000007, 8);
  x86FatHeader.writeUInt32BE(28, 16);
  x86FatHeader.writeUInt32BE(32, 20);
  const x86FatPath = join(root, "x86-only-fat");
  writeFileSync(x86FatPath, Buffer.concat([x86FatHeader, makeThinMachO64(0x01000007)]));
  assert.throws(() => verifyArm64MachO(x86FatPath), /arm64/);

  // 6. Java .class file sharing 0xCAFEBABE magic & plain text rejected
  const javaClass = Buffer.alloc(64);
  javaClass.writeUInt32BE(0xcafebabe, 0);
  javaClass.writeUInt32BE(0x0000003d, 4);
  const javaPath = join(root, "Fake.class");
  writeFileSync(javaPath, javaClass);
  assert.throws(() => verifyArm64MachO(javaPath), /arm64/);

  const textPath = join(root, "script.sh");
  writeFileSync(textPath, "#!/bin/sh\necho hello\n");
  assert.throws(() => verifyArm64MachO(textPath), /arm64/);

  // 7. Real host binary check on Apple Silicon macOS
  if (process.platform === "darwin" && process.arch === "arm64") {
    assert.equal(verifyArm64MachO(process.execPath), true);
    assert.equal(verifyArm64MachO("/bin/ls"), true);
  }
});

test("AppUpdateController probes installMode on check and preserves channel/prerelease fields", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-mode-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appPath = makeFakeAppBundle(root, { version: "0.1.10" });
  const configPath = join(root, "config.json");

  // 1. Ad-hoc build probes installMode=manual, manualReason=adhoc
  const adhocCtrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    inspectSigning: async () => {
      throw new AppUpdateError("ad-hoc signed");
    },
    spawnProcess: () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.write(
          `${JSON.stringify({
            phase: "available",
            channel: "prerelease",
            latestVersion: "0.1.11-rc.1",
            prerelease: true,
            message: "发现新测试版，可下载更新",
          })}\n`,
        );
        child.finish(0);
      });
      return child;
    },
  });
  adhocCtrl.handle("check", { manual: true });
  const adhocState = await adhocCtrl.waitForSettled(2000);
  assert.equal(adhocState.phase, "available");
  assert.equal(adhocState.installMode, "manual");
  assert.equal(adhocState.manualReason, "adhoc");
  assert.equal(adhocState.channel, "prerelease");
  assert.equal(adhocState.prerelease, true);
  assert.equal(adhocState.latestVersion, "0.1.11-rc.1");

  // 2. Developer ID build probes installMode=auto
  const signedCtrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    inspectSigning: async () => "TEAM123456",
    spawnProcess: () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.write(
          `${JSON.stringify({
            phase: "available",
            channel: "stable",
            latestVersion: "0.1.11",
            prerelease: false,
            message: "发现新版本，可下载更新",
          })}\n`,
        );
        child.finish(0);
      });
      return child;
    },
  });
  signedCtrl.handle("check", { manual: true });
  const signedState = await signedCtrl.waitForSettled(2000);
  assert.equal(signedState.phase, "available");
  assert.equal(signedState.installMode, "auto");
  assert.equal(signedState.manualReason, "");
  assert.equal(signedState.channel, "stable");
  assert.equal(signedState.prerelease, false);

  // 3. Static dev/dmg paths set installMode immediately
  const dmgCtrl = new AppUpdateController({
    configPath,
    bundlePath: "/Volumes/LadyBox/LadyBox.app",
  });
  assert.equal(dmgCtrl.getState().installMode, "manual");
  assert.equal(dmgCtrl.getState().manualReason, "dmg");
});

test("NativeBridgeController appReference opens exact release tag and rejects untrusted tags", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "ladybox-nb-ref-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const opened = [];
  const bridge = new NativeBridgeController({
    stateDir,
    getMainWindow: () => null,
    getExpectedPort: () => 17777,
    electron: {
      shell: {
        async openExternal(url) {
          opened.push(url);
        },
      },
    },
  });

  const frame = { url: "http://localhost:17777/" };
  const validEvent = { sender: { mainFrame: frame, getURL: () => frame.url }, senderFrame: frame };

  await bridge.handle(validEvent, { action: "appReference", kind: "releases", tag: "v0.1.11-rc.1" });
  await bridge.handle(validEvent, { action: "appReference", kind: "releases", tag: "v0.1.11" });
  await bridge.handle(validEvent, { action: "appReference", kind: "releases" });
  await bridge.handle(validEvent, { action: "appReference", kind: "source" });

  assert.deepEqual(opened, [
    "https://github.com/realchendahuang/LadyBox/releases/tag/v0.1.11-rc.1",
    "https://github.com/realchendahuang/LadyBox/releases/tag/v0.1.11",
    "https://github.com/realchendahuang/LadyBox/releases",
    "https://github.com/realchendahuang/LadyBox/commits/main",
  ]);

  for (const invalid of [
    { action: "appReference", kind: "releases", tag: "0.1.11" },
    { action: "appReference", kind: "releases", tag: "v0.1.11/../../evil" },
    { action: "appReference", kind: "releases", tag: "v0.1.11?foo=bar" },
    { action: "appReference", kind: "releases", tag: "v01.1.1" },
    { action: "appReference", kind: "source", tag: "v0.1.11" },
  ]) {
    await assert.rejects(() => bridge.handle(validEvent, invalid));
  }
});

test("AppUpdateController normalizes omitted prerelease to false and clears stale candidate on check failure", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-stale-pre-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appPath = makeFakeAppBundle(root, { version: "0.1.10" });
  const configPath = join(root, "config.json");
  const scripts = [
    // 1. Prerelease channel reports v0.1.11-rc.1 with prerelease: true
    (child) => {
      child.stdout.write(
        `${JSON.stringify({
          phase: "available",
          channel: "prerelease",
          latestVersion: "0.1.11-rc.1",
          prerelease: true,
          message: "发现新测试版，可下载更新",
        })}\n`,
      );
      child.finish(0);
    },
    // 2. Stable release (or graduation) omits `prerelease` as Go `omitempty` does when false
    (child) => {
      child.stdout.write(
        `${JSON.stringify({
          phase: "available",
          channel: "stable",
          latestVersion: "0.1.11",
          message: "发现新版本，可下载更新",
        })}\n`,
      );
      child.finish(0);
    },
    // 3. Re-seed prerelease: true, then simulate failed check after channel switch
    (child) => {
      child.stdout.write(
        `${JSON.stringify({
          phase: "available",
          channel: "prerelease",
          latestVersion: "0.1.12-rc.1",
          prerelease: true,
          message: "发现新测试版，可下载更新",
        })}\n`,
      );
      child.finish(0);
    },
    (child) => {
      child.stdout.write(
        `${JSON.stringify({
          phase: "failed",
          channel: "stable",
          message: "无法连接更新源",
          retryable: true,
          retryAt: "",
        })}\n`,
      );
      child.finish(1);
    },
  ];
  let idx = 0;

  const ctrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    inspectSigning: async () => "TEAM123456",
    spawnProcess: () => {
      const child = makeFakeChild();
      const fn = scripts[idx++];
      queueMicrotask(() => fn(child));
      return child;
    },
  });

  ctrl.handle("check", { manual: true });
  const preState = await ctrl.waitForSettled(2000);
  assert.equal(preState.phase, "available");
  assert.equal(preState.latestVersion, "0.1.11-rc.1");
  assert.equal(preState.prerelease, true);

  ctrl.handle("check", { manual: true });
  const stableState = await ctrl.waitForSettled(2000);
  assert.equal(stableState.phase, "available");
  assert.equal(stableState.latestVersion, "0.1.11");
  assert.equal(stableState.prerelease, false, "omitted prerelease from Go must reset stale prerelease: true");

  ctrl.handle("check", { manual: true });
  const preState2 = await ctrl.waitForSettled(2000);
  assert.equal(preState2.latestVersion, "0.1.12-rc.1");
  assert.equal(preState2.prerelease, true);

  ctrl.handle("check", { manual: true });
  const failedState = await ctrl.waitForSettled(2000);
  assert.equal(failedState.phase, "failed");
  assert.equal(failedState.latestVersion, undefined, "check failure must clear stale latestVersion");
  assert.equal(failedState.prerelease, undefined, "check failure must clear stale prerelease");
});

test("manual check while prepared exists retains same version and clears prepared on newer version or current", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-upd-prep-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appPath = makeFakeAppBundle(root, { version: "0.1.10" });
  const configPath = join(root, "config.json");
  const updatesRoot = join(root, "updates");

  const responses = [
    // 1. Same version as prepared -> keep prepared & stay ready
    {
      phase: "available",
      channel: "prerelease",
      latestVersion: "0.1.11-rc.1",
      prerelease: true,
      message: "发现新测试版",
    },
    // 2. Newer stable version -> clear prepared & enter available with prerelease=false
    {
      phase: "available",
      channel: "prerelease",
      latestVersion: "0.1.11",
      message: "发现新版本",
    },
    // 3. Switched to stable with no newer release -> clear prepared & enter current
    {
      phase: "current",
      channel: "stable",
      message: "已是正式版通道的最新版本",
    },
  ];
  let callIdx = 0;
  const spawnedArgs = [];

  const ctrl = new AppUpdateController({
    configPath,
    bundlePath: appPath,
    inspectSigning: async () => "TEAM123456",
    spawnProcess: (_cmd, args) => {
      spawnedArgs.push(args);
      const child = makeFakeChild();
      const payload = responses[callIdx++];
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify(payload)}\n`);
        child.finish(0);
      });
      return child;
    },
  });

  const staged1 = join(updatesRoot, "verified-rc1");
  const cand1 = makeFakeAppBundle(staged1, { version: "0.1.11-rc.1" });
  ctrl.prepared = { directory: staged1, appPath: cand1, version: "0.1.11-rc.1", team: "TEAM123456" };
  ctrl.currentState = { ...ctrl.currentState, phase: "ready", latestVersion: "0.1.11-rc.1", prerelease: true };

  // Non-manual check does not spawn when prepared is intact
  ctrl.handle("check", { manual: false });
  assert.equal(spawnedArgs.length, 0);

  // Manual check with matching version keeps prepared & restores ready
  ctrl.handle("check", { manual: true });
  const sameState = await ctrl.waitForSettled(2000);
  assert.equal(spawnedArgs.length, 1);
  assert.deepEqual(spawnedArgs[0], ["app-update", "check", "--manual"]);
  assert.equal(sameState.phase, "ready");
  assert.equal(sameState.latestVersion, "0.1.11-rc.1");
  assert.equal(sameState.prerelease, true);
  assert.equal(ctrl.hasPreparedUpdate, true);
  assert.equal(existsSync(staged1), true);

  // Manual check returning newer stable version clears prepared & updates state
  ctrl.handle("check", { manual: true });
  const newerState = await ctrl.waitForSettled(2000);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(newerState.phase, "available");
  assert.equal(newerState.latestVersion, "0.1.11");
  assert.equal(newerState.prerelease, false);
  assert.equal(ctrl.hasPreparedUpdate, false);
  assert.equal(existsSync(staged1), false);

  // Seed prepared again and switch channel -> current clears prepared
  const staged2 = join(updatesRoot, "verified-rc2");
  const cand2 = makeFakeAppBundle(staged2, { version: "0.1.12-rc.1" });
  ctrl.prepared = { directory: staged2, appPath: cand2, version: "0.1.12-rc.1", team: "TEAM123456" };
  ctrl.currentState = { ...ctrl.currentState, phase: "ready", latestVersion: "0.1.12-rc.1", prerelease: true };

  ctrl.handle("check", { manual: true });
  const currentState = await ctrl.waitForSettled(2000);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(currentState.phase, "current");
  assert.equal(currentState.latestVersion, undefined);
  assert.equal(currentState.prerelease, undefined);
  assert.equal(ctrl.hasPreparedUpdate, false);
  assert.equal(existsSync(staged2), false);
});

test("resolveAppBundlePath verifies LadyBox bundle ID and ignores Electron.app in dev mode", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ladybox-bundle-resolve-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ladyboxApp = makeFakeAppBundle(root, { version: "0.1.10", name: "LadyBox.app" });
  const ladyboxExec = join(ladyboxApp, "Contents", "MacOS", "Cage");

  // Fake Electron.app with com.github.Electron bundle ID
  const electronApp = join(root, "Electron.app");
  mkdirSync(join(electronApp, "Contents", "MacOS"), { recursive: true });
  writeFileSync(
    join(electronApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.github.Electron</string><key>CFBundleShortVersionString</key><string>45.6.1</string></dict></plist>`,
    "utf8",
  );
  const electronExec = join(electronApp, "Contents", "MacOS", "Electron");
  writeFileSync(electronExec, "#!/bin/sh\n", { mode: 0o755 });

  assert.equal(resolveAppBundlePath(ladyboxExec, { isPackaged: true }), realpathSync(ladyboxApp));
  assert.equal(resolveAppBundlePath(ladyboxExec, { isPackaged: false }), "");
  assert.equal(resolveAppBundlePath(electronExec, { isPackaged: true }), "");
  assert.equal(resolveAppBundlePath(electronExec, { isPackaged: undefined }), "");
});

test("buildReleaseTagUrl enforces strict SemVer 2.0 and falls back to releases base URL", () => {
  assert.equal(buildReleaseTagUrl("0.1.11"), `${RELEASES_BASE_URL}/tag/v0.1.11`);
  assert.equal(buildReleaseTagUrl("0.1.11-rc.1"), `${RELEASES_BASE_URL}/tag/v0.1.11-rc.1`);
  assert.equal(buildReleaseTagUrl(" 0.1.11-beta.0 "), `${RELEASES_BASE_URL}/tag/v0.1.11-beta.0`);
  for (const invalid of ["0.1.11-01", "0.1.11-a..b", "0.1.11/../../evil", "v0.1.11", "01.1.1", "", null, undefined]) {
    assert.equal(buildReleaseTagUrl(invalid), RELEASES_BASE_URL);
  }
});

test("buildUpdateNotification distinguishes manual/auto install modes and prerelease/stable labels", () => {
  assert.equal(buildUpdateNotification(null), null);
  assert.equal(buildUpdateNotification({ phase: "current", latestVersion: "0.1.10" }), null);

  const manualPre = buildUpdateNotification({
    phase: "available",
    latestVersion: "0.1.11-rc.1",
    prerelease: true,
    installMode: "manual",
  });
  assert.equal(manualPre.notifyKey, "available:0.1.11-rc.1:pre:manual");
  assert.match(manualPre.title, /v0\.1\.11-rc\.1（测试版）/);
  assert.match(manualPre.body, /GitHub Releases/);
  assert.doesNotMatch(manualPre.body, /一键升级/);

  const autoStable = buildUpdateNotification({
    phase: "available",
    latestVersion: "0.1.11",
    prerelease: false,
    installMode: "auto",
  });
  assert.equal(autoStable.notifyKey, "available:0.1.11:stable:auto");
  assert.doesNotMatch(autoStable.title, /测试版/);
  assert.match(autoStable.body, /一键升级/);

  const readyPre = buildUpdateNotification({
    phase: "ready",
    latestVersion: "0.1.11-rc.1",
    prerelease: true,
    installMode: "auto",
  });
  assert.equal(readyPre.notifyKey, "ready:0.1.11-rc.1:pre:auto");
  assert.match(readyPre.title, /v0\.1\.11-rc\.1（测试版） 已准备就绪/);
  assert.match(readyPre.body, /签名验证/);

  const autoPre = buildUpdateNotification({
    phase: "available",
    latestVersion: "0.1.11-rc.1",
    prerelease: true,
    installMode: "auto",
  });
  assert.notEqual(manualPre.notifyKey, autoPre.notifyKey);
  assert.notEqual(
    buildUpdateNotification({ phase: "available", latestVersion: "0.1.11", prerelease: true, installMode: "auto" }).notifyKey,
    autoStable.notifyKey,
  );
});
