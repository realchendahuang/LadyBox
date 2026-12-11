import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  symlink,
  access,
  chmod,
  rm,
  copyFile,
} from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { cleanupApps } from "./cleanup-apps.mjs";

const cageID = "io.github.realchendahuang.ladybox";
let stubBinaryDir;
let stubBinaryPath;

function getStubBinary() {
  if (stubBinaryPath) return stubBinaryPath;
  stubBinaryDir = mkdtempSync(path.join(os.tmpdir(), "cage-cleanup-stub-"));
  const candidate = path.join(stubBinaryDir, "stub-bin");
  try {
    // Build a tiny native arm64 executable rather than copying /bin/sleep (which is arm64e
    // Apple-platform-signed and gets SIGKILLed on macOS 15 runners when re-signed ad-hoc).
    execFileSync(
      "/usr/bin/cc",
      ["-x", "c", "-", "-o", candidate],
      { input: "#include <unistd.h>\nint main(void) { for (;;) pause(); return 0; }\n", stdio: ["pipe", "ignore", "pipe"] },
    );
    stubBinaryPath = candidate;
  } catch {
    stubBinaryPath = process.execPath;
  }
  return stubBinaryPath;
}

test.after(() => {
  if (stubBinaryDir) rmSync(stubBinaryDir, { recursive: true, force: true });
});

function spawnArgsForStub(binPath) {
  return binPath === process.execPath ? ["-e", "setInterval(() => {}, 60000)"] : [];
}

async function spawnLiveStub(executable) {
  const child = spawn(executable, spawnArgsForStub(getStubBinary()), { stdio: "ignore" });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  // Give execve/dyld a brief moment so any immediate AMFI/codesign SIGKILL surfaces before cleanupApps runs.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(child.exitCode, null, `stub binary exited prematurely with code ${child.exitCode}`);
  assert.equal(child.signalCode, null, `stub binary killed prematurely with signal ${child.signalCode}`);
  return child;
}
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      clearTimeout(giveUpTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
    }, 5000);
    const giveUpTimer = setTimeout(done, 10000);
    child.once("exit", done);
    try {
      if (!child.kill("SIGTERM")) done();
    } catch {
      done();
    }
  });
}

test("cleanup preserves a Cage executable still in use", { skip: process.platform !== "darwin" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cage-cleanup-running-"));
  let child;
  try {
    const latest = await app(path.join(directory, "new.app"));
    const running = await app(path.join(directory, "running.app"));
    const executable = path.join(running, "Contents/MacOS/Cage");
    child = await spawnLiveStub(executable);
    const skipped = [];
    assert.deepEqual(await cleanupApps({ keep: [latest], roots: [directory], onInUse: (bundle) => skipped.push(bundle) }), []);
    assert.deepEqual(skipped, [running]);
    await access(executable);
    await stopChild(child);
    child = null;
    assert.deepEqual(await cleanupApps({ keep: [latest], roots: [directory] }), [running]);
  } finally {
    await stopChild(child);
    await rm(directory, { recursive: true, force: true });
  }
});
async function app(directory, id = cageID) {
  await mkdir(path.join(directory, "Contents/MacOS"), { recursive: true });
  await writeFile(
    path.join(directory, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>Cage</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
  await copyFile(getStubBinary(), path.join(directory, 'Contents/MacOS/Cage'));
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', directory], { stdio: 'ignore' });
  return directory;
}

test('cleanup retains project files added to a previously signed app', { skip: process.platform !== 'darwin' }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cage-cleanup-modified-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const latest = await app(path.join(directory, 'new.app'));
  const modified = await app(path.join(directory, 'old.app'));
  const project = path.join(modified, 'Contents/my-project');
  await mkdir(project);
  await writeFile(path.join(project, 'work.txt'), 'user work');
  const retained = [];
  assert.deepEqual(await cleanupApps({ keep: [latest], roots: [directory], onModified: value => retained.push(value) }), []);
  assert.deepEqual(retained, [modified]);
  await access(path.join(project, 'work.txt'));
});

test(
  "cleanup removes old Cage copies while retaining replacement, foreign apps and linked directories",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "cage-cleanup-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, "output"),
      outside = path.join(directory, "outside");
    const latest = await app(path.join(root, "LadyBox.app"));
    const old = await app(path.join(root, "qa backup", "previous-LadyBox.app"));
    const foreign = await app(path.join(root, "Other.app"), "example.other");
    const external = await app(path.join(outside, "LadyBox.app"));
    await symlink(outside, path.join(root, "linked-backup"));
    assert.deepEqual(
      await cleanupApps({
        keep: [latest],
        roots: [root, path.join(directory, "missing")],
      }),
      [old],
    );
    await assert.rejects(access(old), { code: "ENOENT" });
    for (const preserved of [latest, foreign, external])
      await access(preserved);
  },
);

test(
  "cleanup refuses to delete anything without a valid Cage replacement",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "cage-cleanup-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const old = await app(path.join(directory, "old.app"));
    const foreign = await app(
      path.join(directory, "Other.app"),
      "example.other",
    );
    await assert.rejects(cleanupApps({ keep: [], roots: [directory] }));
    await assert.rejects(cleanupApps({ keep: [foreign], roots: [directory] }));
    await access(old);
  },
);

test(
  "cleanup preserves apps with running mihomo/updater, skips EACCES directories and enforces maxDepth",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "cage-cleanup-guards-"));
    const locked = path.join(directory, "restricted");
    let child;
    t.after(async () => {
      await stopChild(child);
      await chmod(locked, 0o755).catch(() => {});
      await rm(directory, { recursive: true, force: true });
    });

    const latest = await app(path.join(directory, "latest.app"));
    const runningMihomo = path.join(directory, "mihomo-running.app");
    await mkdir(path.join(runningMihomo, "Contents/MacOS"), { recursive: true });
    await mkdir(path.join(runningMihomo, "Contents/Resources"), { recursive: true });
    await writeFile(
      path.join(runningMihomo, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${cageID}</string><key>CFBundleExecutable</key><string>Cage</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
    );
    await copyFile(getStubBinary(), path.join(runningMihomo, "Contents/MacOS/Cage"));
    await copyFile(getStubBinary(), path.join(runningMihomo, "Contents/Resources/mihomo"));
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", path.join(runningMihomo, "Contents/Resources/mihomo")], { stdio: "ignore" });
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", runningMihomo], { stdio: "ignore" });

    // Create an unreadable directory and an app nested deeper than default maxDepth (3).
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o000);
    const tooDeep = await app(path.join(directory, "d1", "d2", "d3", "too-deep.app"));

    child = await spawnLiveStub(path.join(runningMihomo, "Contents/Resources/mihomo"));

    const skipped = [];
    const removed = await cleanupApps({
      keep: [latest],
      roots: [directory],
      onInUse: (bundle) => skipped.push(bundle),
    });
    assert.deepEqual(removed, []);
    assert.deepEqual(skipped, [runningMihomo]);
    await access(runningMihomo);
    await access(tooDeep);
  },
);
