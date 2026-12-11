#!/usr/bin/env node
// Remove Cage bundles only after the caller has verified the replacement.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const bundleID = "io.github.realchendahuang.ladybox";
function isCage(bundle) {
  try {
    return (
      execFileSync(
        "/usr/libexec/PlistBuddy",
        [
          "-c",
          "Print :CFBundleIdentifier",
          path.join(bundle, "Contents/Info.plist"),
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim() === bundleID
    );
  } catch {
    return false;
  }
}
function inUse(bundle) {
  const files = [
    "Contents/MacOS/Cage",
    "Contents/Frameworks/LadyBox Helper.app/Contents/MacOS/LadyBox Helper",
    "Contents/Frameworks/LadyBox Helper (GPU).app/Contents/MacOS/LadyBox Helper (GPU)",
    "Contents/Frameworks/LadyBox Helper (Plugin).app/Contents/MacOS/LadyBox Helper (Plugin)",
    "Contents/Frameworks/LadyBox Helper (Renderer).app/Contents/MacOS/LadyBox Helper (Renderer)",
    "Contents/Resources/cage",
    "Contents/Resources/mihomo",
    "Contents/Resources/CageUpdateInstaller",
  ]
    .map((file) => path.join(bundle, file))
    .filter((file) => existsSync(file));
  if (!files.length) return false;
  try {
    return execFileSync("/usr/sbin/lsof", ["-n", "-P", "-t", ...files], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() !== "";
  } catch (error) {
    if (String(error.stdout || "").trim()) return true;
    if (error.status === 1) return false;
    throw error;
  }
}
function intact(bundle) {
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

const ignorableFsError = (error) =>
  error?.code === "ENOENT" ||
  error?.code === "EACCES" ||
  error?.code === "EPERM" ||
  error?.code === "ENOTDIR";

export async function cleanupApps({ keep, roots, maxDepth = 3, onInUse = () => {}, onModified = () => {} }) {
  if (!keep.length)
    throw new Error("At least one verified LadyBox.app must be kept.");
  const retained = new Set();
  for (const bundle of keep) {
    if (!isCage(bundle) || !intact(bundle)) throw new Error(`Invalid replacement App: ${bundle}`);
    retained.add(await realpath(bundle));
  }
  const removed = [];
  async function visit(directory, depth) {
    let stat;
    try {
      stat = await lstat(directory);
    } catch (error) {
      if (ignorableFsError(error)) return;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    let canonical;
    try {
      canonical = await realpath(directory);
    } catch (error) {
      if (ignorableFsError(error)) return;
      throw error;
    }
    if (retained.has(canonical)) return;
    if (directory.endsWith(".app")) {
      if (isCage(directory)) {
        if (!intact(directory)) {
          onModified(directory);
          return;
        }
        if (inUse(directory)) {
          onInUse(directory);
          return;
        }
        await rm(directory, { recursive: true });
        removed.push(directory);
      }
      return;
    }
    if (depth >= maxDepth) return;
    let entries;
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (ignorableFsError(error)) return;
      throw error;
    }
    for (const entry of entries)
      await visit(path.join(directory, entry), depth + 1);
  }
  for (const root of roots) await visit(path.resolve(root), 0);
  return removed;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const keep = [],
    roots = [];
  for (let i = 2; i < process.argv.length; i += 2) {
    const flag = process.argv[i],
      value = process.argv[i + 1];
    if (!value || !["--keep", "--root"].includes(flag))
      throw new Error(
        "Usage: cleanup-apps.mjs --keep <verified-app> [--keep <app>] --root <directory> ...",
      );
    (flag === "--keep" ? keep : roots).push(value);
  }
  if (!roots.length) throw new Error("At least one cleanup root is required.");
  for (const bundle of await cleanupApps({
    keep, roots,
    onInUse: (bundle) => console.error(`Old LadyBox App is still running; quit it and rerun cleanup: ${bundle}`),
    onModified: (bundle) => console.error(`旧应用包含修改内容或无法验证完整性，文件已保留：${bundle}`),
  }))
    console.log(`Removed old App: ${bundle}`);
}
