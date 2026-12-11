import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { resolveCageBinary } from "./native-bridge.mjs";
import { BUNDLE_ID } from "./policy.mjs";

const _require = createRequire(import.meta.url);
const defaultElectron = (() => {
  try {
    const mod = _require("electron");
    return typeof mod === "object" && mod !== null ? mod : null;
  } catch {
    return null;
  }
})();

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const SEMVER_RE =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const STRICT_SEMVER_RE =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

export const RELEASES_BASE_URL = "https://github.com/realchendahuang/LadyBox/releases";

export function buildReleaseTagUrl(version, releasesUrl = RELEASES_BASE_URL) {
  if (typeof version === "string" && STRICT_SEMVER_RE.test(version.trim())) {
    return `${releasesUrl}/tag/v${version.trim()}`;
  }
  return releasesUrl;
}

export function buildUpdateNotification(state) {
  if (!state || (state.phase !== "ready" && state.phase !== "available")) {
    return null;
  }
  const isPre = Boolean(state.prerelease);
  const installMode = state.installMode === "manual" ? "manual" : "auto";
  const version = typeof state.latestVersion === "string" ? state.latestVersion.trim() : "";
  const ver = version ? `v${version}` : "新版本";
  const preSuffix = isPre ? "（测试版）" : "";
  const notifyKey = `${state.phase}:${version}:${isPre ? "pre" : "stable"}:${installMode}`;
  const isManualAvailable = state.phase === "available" && installMode === "manual";
  return {
    notifyKey,
    title:
      state.phase === "ready"
        ? `LadyBox ${ver}${preSuffix} 已准备就绪`
        : `发现 LadyBox ${ver}${preSuffix}`,
    body:
      state.phase === "ready"
        ? `LadyBox ${ver}${preSuffix} 已通过签名验证，点击返回窗口确认安装。`
        : isManualAvailable
          ? `点击返回 LadyBox 窗口前往 GitHub Releases 下载 ${ver}${preSuffix} 安装包覆盖升级。`
          : `点击返回 LadyBox 窗口查看并一键升级至 ${ver}${preSuffix}。`,
  };
}

const ACTIVE_PHASES = new Set(["checking", "downloading", "downloaded", "verifying", "installing"]);
const MAX_APP_TREE_FILES = 50_000;
const MAX_APP_TREE_BYTES = 1024 * 1024 * 1024; // 1 GiB
const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_JSONL_BUFFER = 65_536;
const MAX_RESULT_JSON_BYTES = 16_384;
const MAX_INSTALLER_LINE_BYTES = 16_384;
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_CIGAM = 0xbebafeca;
const FAT_MAGIC_64 = 0xcafebabf;
const FAT_CIGAM_64 = 0xbfbafeca;
const CPU_TYPE_ARM64 = 0x0100000c;
const MAX_FAT_ARCHES = 64;

function isArm64MachO64Header(buf, offset = 0) {
  if (!Buffer.isBuffer(buf) || offset + 32 > buf.length) return false;
  if (buf.readUInt32LE(offset) === MH_MAGIC_64) {
    return buf.readUInt32LE(offset + 4) === CPU_TYPE_ARM64;
  }
  if (buf.readUInt32BE(offset) === MH_MAGIC_64) {
    return buf.readUInt32BE(offset + 4) === CPU_TYPE_ARM64;
  }
  return false;
}

/**
 * Verifies natively (without spawning `/usr/bin/lipo`, which is an Xcode CLT shim
 * on clean macOS installs) that `executablePath` is a valid 64-bit arm64 Mach-O
 * binary or universal Fat/Fat64 binary containing an arm64 slice.
 */
export function verifyArm64MachO(executablePath, signal = null) {
  if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
  let fd = -1;
  try {
    fd = openSync(executablePath, constants.O_RDONLY);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 32) {
      throw new AppUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）");
    }
    const fileSize = st.size;
    const head = Buffer.alloc(32);
    const headRead = readSync(fd, head, 0, 32, 0);
    if (headRead < 32) {
      throw new AppUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）");
    }

    if (isArm64MachO64Header(head, 0)) {
      return true;
    }

    const magicBE = head.readUInt32BE(0);
    const isFat32 = magicBE === FAT_MAGIC || magicBE === FAT_CIGAM;
    const isFat64 = magicBE === FAT_MAGIC_64 || magicBE === FAT_CIGAM_64;
    if (!isFat32 && !isFat64) {
      throw new AppUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）");
    }

    const isBigEndian = magicBE === FAT_MAGIC || magicBE === FAT_MAGIC_64;
    const nfatArch = isBigEndian ? head.readUInt32BE(4) : head.readUInt32LE(4);
    if (nfatArch < 1 || nfatArch > MAX_FAT_ARCHES) {
      throw new AppUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）");
    }

    const entrySize = isFat64 ? 32 : 20;
    const tableEnd = 8 + nfatArch * entrySize;
    if (tableEnd > fileSize) {
      throw new AppUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）");
    }

    const tableBuf = Buffer.alloc(tableEnd);
    const tableRead = readSync(fd, tableBuf, 0, tableEnd, 0);
    if (tableRead < tableEnd) {
      throw new AppUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）");
    }

    const sliceHead = Buffer.alloc(32);
    for (let i = 0; i < nfatArch; i += 1) {
      if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
      const base = 8 + i * entrySize;
      const cpuType = isBigEndian ? tableBuf.readUInt32BE(base) : tableBuf.readUInt32LE(base);
      let sliceOffset;
      let sliceSize;
      if (isFat64) {
        const offBig = isBigEndian ? tableBuf.readBigUInt64BE(base + 8) : tableBuf.readBigUInt64LE(base + 8);
        const sizeBig = isBigEndian ? tableBuf.readBigUInt64BE(base + 16) : tableBuf.readBigUInt64LE(base + 16);
        if (offBig > BigInt(Number.MAX_SAFE_INTEGER) || sizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
          continue;
        }
        sliceOffset = Number(offBig);
        sliceSize = Number(sizeBig);
      } else {
        sliceOffset = isBigEndian ? tableBuf.readUInt32BE(base + 8) : tableBuf.readUInt32LE(base + 8);
        sliceSize = isBigEndian ? tableBuf.readUInt32BE(base + 12) : tableBuf.readUInt32LE(base + 12);
      }
      if (sliceOffset < tableEnd || sliceSize < 32 || sliceOffset + sliceSize > fileSize) {
        continue;
      }
      if (cpuType === CPU_TYPE_ARM64) {
        const got = readSync(fd, sliceHead, 0, 32, sliceOffset);
        if (got === 32 && isArm64MachO64Header(sliceHead, 0)) {
          return true;
        }
      }
    }
    throw new AppUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）");
  } catch (err) {
    if (err instanceof AppUpdateError) throw err;
    throw new AppUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）");
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export class AppUpdateError extends Error {
  constructor(message) {
    super(message);
    this.name = "AppUpdateError";
  }
}

export function isValidUuid(value) {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/**
 * SemVer 2.0 comparison aligned with desktop/Updates.swift CageUpdateVersion.isNewer.
 */
export function isNewerSemver(candidate, current) {
  const parse = (text) => {
    if (typeof text !== "string") return null;
    const match = SEMVER_RE.exec(text.trim());
    if (!match) return null;
    const nums = [Number(match[1]), Number(match[2]), Number(match[3])];
    const pre = match[4] ? match[4].split(".") : [];
    if (pre.some((id) => id.length > 1 && id.startsWith("0") && /^[0-9]+$/.test(id))) {
      return null;
    }
    return { nums, pre };
  };
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i];
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    return a.pre.length === 0 && b.pre.length > 0;
  }
  const len = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    const xn = /^[0-9]+$/.test(x);
    const yn = /^[0-9]+$/.test(y);
    if (xn && yn) {
      return x.length === y.length ? x > y : x.length > y.length;
    }
    if (xn !== yn) return !xn;
    return x > y;
  }
  return a.pre.length > b.pre.length;
}

export function parseVersionTuple(text) {
  if (typeof text !== "string" || !/^[0-9]+(?:\.[0-9]+){0,2}$/.test(text.trim())) {
    return null;
  }
  const parts = text
    .trim()
    .split(".")
    .map((p) => Number(p));
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

export function isVersionAtLeast(actual, minimum) {
  const cur = parseVersionTuple(actual);
  const min = parseVersionTuple(minimum);
  if (!cur || !min) return false;
  for (let i = 0; i < 3; i += 1) {
    if (cur[i] !== min[i]) return cur[i] > min[i];
  }
  return true;
}

/**
 * Resolves the enclosing `.app` bundle path when running inside a packaged macOS app.
 */
export function resolveAppBundlePath(
  execPath = process.execPath,
  { isPackaged = defaultElectron?.app?.isPackaged } = {},
) {
  if (isPackaged === false) return "";
  if (typeof execPath !== "string" || !execPath) return "";
  try {
    let dir = dirname(realpathSync(execPath));
    for (let depth = 0; depth < 6; depth += 1) {
      if (dir.endsWith(".app")) {
        const plistPath = join(dir, "Contents", "Info.plist");
        if (existsSync(plistPath)) {
          const xml = readFileSync(plistPath, "utf8");
          const idMatch = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
          if (idMatch?.[1]?.trim() === BUNDLE_ID) {
            return dir;
          }
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {}
  return "";
}

export function ensurePrivateDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const lst = lstatSync(dirPath);
  if (!lst.isDirectory() || lst.isSymbolicLink()) {
    throw new AppUpdateError("更新目录无效");
  }
  chmodSync(dirPath, 0o700);
}

export function writePrivateFileAtomic(filePath, content) {
  const dir = dirname(filePath);
  ensurePrivateDir(dir);
  const tempPath = join(dir, `.tmp-${randomUUID()}`);
  try {
    writeFileSync(tempPath, content, { mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
  } catch (err) {
    try {
      rmSync(tempPath, { force: true });
    } catch {}
    throw err;
  }
}

function canonicalizePath(target) {
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    const parts = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(basename(cur));
      cur = parent;
      try {
        return join(realpathSync(cur), ...parts);
      } catch {}
    }
  }
}

export function findStaleVerifiedDirectories(updatesRoot, preservingPathHint = "") {
  if (!updatesRoot || !existsSync(updatesRoot)) return [];
  let preservedDir = "";
  if (typeof preservingPathHint === "string") {
    const marker = "备份位置：";
    const idx = preservingPathHint.indexOf(marker);
    if (idx >= 0) {
      const rawPath = preservingPathHint.slice(idx + marker.length).trim();
      if (rawPath) {
        preservedDir = canonicalizePath(dirname(rawPath));
      }
    }
  }
  const stale = [];
  let entries = [];
  try {
    entries = readdirSync(updatesRoot);
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!name.startsWith("verified-")) continue;
    const full = join(updatesRoot, name);
    try {
      const lst = lstatSync(full);
      if (!lst.isDirectory() || lst.isSymbolicLink()) continue;
      if (preservedDir && canonicalizePath(full) === preservedDir) continue;
      stale.push(full);
    } catch {}
  }
  return stale;
}

export function stopChildProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  try {
    proc.kill("SIGTERM");
    setTimeout(() => {
      try {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      } catch {}
    }, 2000).unref?.();
  } catch {}
}

export function waitForChildExit(proc) {
  if (!proc || proc.exitCode !== null) return Promise.resolve();
  return new Promise((resolvePromise) => {
    proc.once("close", () => resolvePromise());
    proc.once("exit", () => resolvePromise());
    proc.once("error", () => resolvePromise());
  });
}

export function defaultRunCommand(executable, args, { timeoutMs = 90_000, signal = null } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new AppUpdateError("更新验证已取消"));
      return;
    }
    const child = execFile(
      executable,
      args,
      {
        maxBuffer: MAX_STDOUT_BYTES,
        timeout: timeoutMs,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        if (signal?.aborted) {
          rejectPromise(new AppUpdateError("更新验证已取消"));
          return;
        }
        if (err) {
          const wrapped = new AppUpdateError("本机更新验证未完成，请重试");
          wrapped.cause = err;
          wrapped.stdout = stdout || "";
          wrapped.stderr = stderr || "";
          rejectPromise(wrapped);
          return;
        }
        resolvePromise({ stdout: stdout || "", stderr: stderr || "" });
      },
    );
    const onAbort = () => {
      stopChildProcess(child);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export async function sha256File(filePath, signal = null) {
  if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    const onAbort = () => {
      stream.destroy(new AppUpdateError("更新验证已取消"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk) => {
      if (signal?.aborted) {
        onAbort();
        return;
      }
      hash.update(chunk);
    });
    stream.on("error", (err) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      rejectPromise(err instanceof AppUpdateError ? err : new AppUpdateError("无法校验安装包完整性"));
    });
    stream.on("end", () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        rejectPromise(new AppUpdateError("更新验证已取消"));
        return;
      }
      resolvePromise(hash.digest("hex"));
    });
  });
}

export async function readPlistJSON(plistPath, { runCommand = defaultRunCommand, signal = null } = {}) {
  const { stdout } = await runCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", plistPath], {
    timeoutMs: 15_000,
    signal,
  });
  return JSON.parse(stdout || "{}");
}

export async function readCurrentMacOSVersion({ runCommand = defaultRunCommand, signal = null } = {}) {
  try {
    const { stdout } = await runCommand("/usr/bin/sw_vers", ["-productVersion"], {
      timeoutMs: 10_000,
      signal,
    });
    return stdout.trim();
  } catch {
    // Darwin kernel major - 9 approximates macOS major version (e.g. 23 -> 14, 24 -> 15).
    const major = Number(os.release().split(".")[0]) || 23;
    return `${Math.max(14, major - 9)}.0`;
  }
}

export async function inspectSigningInfo(
  targetPath,
  { isBundle = true, expectedTeam = "", runCommand = defaultRunCommand, signal = null } = {},
) {
  if (expectedTeam !== "" && expectedTeam !== undefined && expectedTeam !== null) {
    if (typeof expectedTeam !== "string" || !TEAM_ID_RE.test(expectedTeam)) {
      throw new AppUpdateError("更新应用的发布者标识无效");
    }
  }
  const identityClause = isBundle ? ` and identifier "${BUNDLE_ID}"` : "";
  const teamClause = expectedTeam ? ` and certificate leaf[subject.OU] = "${expectedTeam}"` : "";
  const requirement = `=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists${identityClause}${teamClause}`;

  try {
    await runCommand(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", "--test-requirement", requirement, targetPath],
      { timeoutMs: 60_000, signal },
    );
  } catch (err) {
    if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
    const stderr = String(err?.stderr || "");
    if (
      !expectedTeam &&
      (stderr.includes("test-requirement: code failed to satisfy") ||
        stderr.includes("not signed at all") ||
        stderr.includes("adhoc"))
    ) {
      throw new AppUpdateError(
        "当前为开源自签名版本（无 Apple Developer ID 签名），请前往 GitHub Releases 下载新版安装包覆盖升级。",
      );
    }
    throw new AppUpdateError("更新应用的 Apple 签名无效或发布者不匹配");
  }

  let details = "";
  try {
    const res = await runCommand("/usr/bin/codesign", ["-dv", "--verbose=4", targetPath], {
      timeoutMs: 30_000,
      signal,
    });
    details = `${res.stdout}\n${res.stderr}`;
  } catch (err) {
    if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
    throw new AppUpdateError("无法读取应用签名");
  }

  const teamMatch = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(details);
  if (!teamMatch) {
    throw new AppUpdateError(
      "当前为开源自签名版本或本地构建（无 Apple Developer ID 签名），不支持应用内自动覆盖安装；请前往 GitHub Releases 下载新版安装包覆盖升级。",
    );
  }
  const actualTeam = teamMatch[1];
  if (!TEAM_ID_RE.test(actualTeam)) {
    throw new AppUpdateError("当前版本没有可验证的 Apple Developer ID 发布者，请前往 GitHub Releases 手动下载更新");
  }
  if (expectedTeam && actualTeam !== expectedTeam) {
    throw new AppUpdateError("更新应用的发布者不匹配");
  }
  return actualTeam;
}

export function validateAppTree(appPath, signal = null) {
  let rootStat;
  try {
    rootStat = lstatSync(appPath);
  } catch {
    throw new AppUpdateError("更新包中缺少有效的 LadyBox.app");
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new AppUpdateError("更新包中缺少有效的 LadyBox.app");
  }
  const realBase = realpathSync(appPath);
  const prefix = realBase.endsWith("/") ? realBase : `${realBase}/`;
  let count = 0;
  let totalBytes = 0;

  const stack = [realBase];
  while (stack.length > 0) {
    if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
    const currentDir = stack.pop();
    const entries = readdirSync(currentDir);
    for (const name of entries) {
      if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
      count += 1;
      if (count > MAX_APP_TREE_FILES) {
        throw new AppUpdateError("更新包包含越界文件或过多文件");
      }
      const entryPath = join(currentDir, name);
      const lst = lstatSync(entryPath);
      if (lst.isSymbolicLink()) {
        let resolved;
        try {
          resolved = realpathSync(entryPath);
        } catch {
          throw new AppUpdateError("更新包包含越界文件或过多文件");
        }
        if (resolved !== realBase && !resolved.startsWith(prefix)) {
          throw new AppUpdateError("更新包包含越界文件或过多文件");
        }
        continue;
      }
      if (!entryPath.startsWith(prefix)) {
        throw new AppUpdateError("更新包包含越界文件或过多文件");
      }
      if (lst.isDirectory()) {
        stack.push(entryPath);
      } else if (lst.isFile()) {
        totalBytes += lst.size;
        if (totalBytes > MAX_APP_TREE_BYTES) {
          throw new AppUpdateError("解包后的应用超过 1 GiB");
        }
      }
    }
  }
}

export async function verifyAppBundle(
  appPath,
  {
    version,
    team,
    gatekeeper = true,
    signal = null,
    runCommand = defaultRunCommand,
    inspectSigning = inspectSigningInfo,
    macosVersion = "",
  } = {},
) {
  if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
  let lst;
  try {
    lst = lstatSync(appPath);
  } catch {
    throw new AppUpdateError("更新包中缺少有效的 LadyBox.app");
  }
  if (!lst.isDirectory() || lst.isSymbolicLink() || !appPath.endsWith(".app")) {
    throw new AppUpdateError("更新包中缺少有效的 LadyBox.app");
  }

  const plistPath = join(appPath, "Contents", "Info.plist");
  let info;
  try {
    info = await readPlistJSON(plistPath, { runCommand, signal });
  } catch (err) {
    if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
    throw new AppUpdateError("更新包的应用身份或版本不匹配");
  }
  if (
    info.CFBundleIdentifier !== BUNDLE_ID ||
    info.CageVersion !== version ||
    info.CFBundleExecutable !== "Cage"
  ) {
    throw new AppUpdateError("更新包的应用身份或版本不匹配");
  }
  if (typeof info.LSMinimumSystemVersion === "string" && info.LSMinimumSystemVersion.trim()) {
    const currentMacOS = macosVersion || (await readCurrentMacOSVersion({ runCommand, signal }));
    if (!isVersionAtLeast(currentMacOS, info.LSMinimumSystemVersion)) {
      throw new AppUpdateError("此更新需要更高版本的 macOS");
    }
  }

  await inspectSigning(appPath, { isBundle: true, expectedTeam: team, runCommand, signal });
  verifyArm64MachO(join(appPath, "Contents", "MacOS", "Cage"), signal);

  for (const name of ["cage", "mihomo", "CageUpdateInstaller"]) {
    const nested = join(appPath, "Contents", "Resources", name);
    if (!existsSync(nested)) {
      throw new AppUpdateError("更新包缺少必要的应用组件");
    }
    await inspectSigning(nested, { isBundle: false, expectedTeam: team, runCommand, signal });
  }

  // Verify Electron shell entrypoint & helper presence for Electron-based LadyBox bundles.
  if (
    !existsSync(join(appPath, "Contents", "Resources", "app", "src", "main.mjs")) ||
    !existsSync(join(appPath, "Contents", "Frameworks", "LadyBox Helper.app", "Contents", "MacOS", "LadyBox Helper"))
  ) {
    throw new AppUpdateError("更新包缺少桌面运行时组件");
  }

  if (gatekeeper) {
    await runCommand("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", appPath], {
      timeoutMs: 60_000,
      signal,
    });
  }
  if (signal?.aborted) throw new AppUpdateError("更新验证已取消");
}

export async function extractAndVerifyDmg({
  archivePath,
  expectedSha256,
  version,
  team,
  directory,
  signal = null,
  runCommand = defaultRunCommand,
  inspectSigning = inspectSigningInfo,
}) {
  const actualHash = await sha256File(archivePath, signal);
  if (actualHash !== expectedSha256) {
    throw new AppUpdateError("安装包下载后发生变化，请重新下载");
  }

  const mountPoint = join(directory, "mount");
  ensurePrivateDir(mountPoint);

  let mounted = false;
  try {
    await runCommand(
      "/usr/bin/hdiutil",
      ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mountPoint, archivePath],
      { timeoutMs: 90_000, signal },
    );
    mounted = true;
    if (signal?.aborted) throw new AppUpdateError("更新验证已取消");

    const sourceApp = join(mountPoint, "LadyBox.app");
    validateAppTree(sourceApp, signal);
    await verifyAppBundle(sourceApp, { version, team, gatekeeper: true, signal, runCommand, inspectSigning });

    const targetApp = join(directory, "LadyBox.app");
    await runCommand("/usr/bin/ditto", [sourceApp, targetApp], { timeoutMs: 120_000, signal });
    validateAppTree(targetApp, signal);
    await verifyAppBundle(targetApp, { version, team, gatekeeper: true, signal, runCommand, inspectSigning });
    return targetApp;
  } finally {
    if (mounted) {
      try {
        await runCommand("/usr/bin/hdiutil", ["detach", mountPoint], { timeoutMs: 30_000 });
      } catch {
        try {
          await runCommand("/usr/bin/hdiutil", ["detach", "-force", mountPoint], { timeoutMs: 30_000 });
        } catch {}
      }
    }
    try {
      rmSync(mountPoint, { recursive: true, force: true });
    } catch {}
  }
}

export function readCurrentBundleVersion(bundlePath, fallback = "dev") {
  if (bundlePath) {
    const plistPath = join(bundlePath, "Contents", "Info.plist");
    if (existsSync(plistPath)) {
      try {
        // Fast synchronous XML plist read for CageVersion without shelling out on startup.
        const xml = readFileSync(plistPath, "utf8");
        const cageMatch = /<key>CageVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
        if (cageMatch?.[1]?.trim()) return cageMatch[1].trim();
        const shortMatch = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
        if (shortMatch?.[1]?.trim()) return shortMatch[1].trim();
      } catch {}
    }
  }
  return fallback;
}

/**
 * Full-featured macOS desktop application update controller for Electron shell.
 *
 * Parity with desktop/Updates.swift (CageAppUpdater):
 * - Discovers and downloads verified releases via `cage app-update check|download`
 * - Performs independent SHA-256, DMG mount, tree traversal, Apple Developer ID codesign,
 *   native arm64 Mach-O header, nested binary, and Gatekeeper spctl verification
 * - Hands off atomic replacement, rollback, and relaunch to `CageUpdateInstaller`
 * - Writes `launch-<token>.json` confirmation on `markLaunchReady()` to complete handshake
 */
export class AppUpdateController {
  constructor({
    configPath = "",
    bundlePath = undefined,
    cageBinary = "",
    env = process.env,
    parentPID = process.pid,
    electron = defaultElectron,
    onChange = () => {},
    onCommitQuit = () => {},
    onReconnect = () => {},
    confirmStop = async () => true,
    spawnProcess = spawn,
    runCommand = defaultRunCommand,
    inspectSigning = inspectSigningInfo,
    extractArchive = null,
    verifyApp = null,
  } = {}) {
    this.electron = electron;
    this.env = env;
    this.parentPID = parentPID;
    this.onChange = onChange;
    this.onCommitQuit = onCommitQuit;
    this.onReconnect = onReconnect;
    this.confirmStop = confirmStop;
    this.spawnProcess = spawnProcess;
    this.runCommand = runCommand;
    this.inspectSigning = inspectSigning;
    this.extractArchive = extractArchive;
    this.verifyApp = verifyApp;

    const resolvedBundlePath =
      bundlePath !== undefined
        ? bundlePath
        : resolveAppBundlePath(process.execPath, { isPackaged: electron?.app?.isPackaged });
    this.bundlePath = resolvedBundlePath ? this._safeRealpath(resolvedBundlePath) : "";
    this._explicitCageBinary = cageBinary;

    const resolvedConfigPath =
      configPath || env?.LADYBOX_CONFIG || join(os.homedir(), ".ladybox", "config.json");
    this.configPath = canonicalizePath(resolvedConfigPath);
    this.updatesRoot = canonicalizePath(join(dirname(this.configPath), "updates"));

    const fallbackVersion = electron?.app?.getVersion?.() || "dev";
    const currentVersion = readCurrentBundleVersion(this.bundlePath, fallbackVersion);

    this._installCapability = this._staticInstallCapability();
    this._capabilityPromise = null;
    this._finalizingCheck = false;

    this.currentState = {
      phase: "idle",
      currentVersion,
      installMode: this._installCapability?.installMode || "auto",
      manualReason: this._installCapability?.manualReason || "",
      message: "",
      receivedBytes: 0,
      totalBytes: 0,
      retryable: false,
      retryAt: "",
    };

    this.worker = null;
    this.validationAbort = null;
    this.validationPromise = null;
    this.installer = null;
    this.abortedInstallers = [];
    this.prepared = null; // { directory, appPath, version, team }
    this.generation = 0;
    this.launchAcknowledged = false;
    this.workbenchInitialized = false;
    this.waitingForTermination = false;
    this.installationCommitted = false;
    this.awaitingStopConfirmation = false;
    this._stateWaiters = new Set();

    // Load last-result.json written by CageUpdateInstaller & prune stale verified-* dirs.
    let preservingHint = "";
    const lastResultPath = join(this.updatesRoot, "last-result.json");
    try {
      if (existsSync(lastResultPath) && statSync(lastResultPath).size < MAX_RESULT_JSON_BYTES) {
        const result = JSON.parse(readFileSync(lastResultPath, "utf8"));
        const resultMessage = typeof result?.message === "string" ? result.message : "";
        const resultVersion = typeof result?.version === "string" ? result.version.trim() : "";
        const isStaleFailure =
          result?.success === false &&
          SEMVER_RE.test(resultVersion) &&
          SEMVER_RE.test(currentVersion) &&
          !isNewerSemver(resultVersion, currentVersion);
        if (result?.success === false) {
          if (!isStaleFailure) {
            this.currentState.phase = "failed";
            this.currentState.message = resultMessage;
            this.currentState.retryable = true;
            preservingHint = resultMessage;
          }
        } else if (result?.success === true && resultMessage) {
          this.currentState.message = resultMessage;
        }
      }
    } catch {}

    // During post-update confirmation window, CageUpdateInstaller is still running out of
    // its active verified-* directory and relies on previous.app for rollback; never prune it.
    if (!isValidUuid(this.env?.CAGE_UPDATE_CONFIRMATION)) {
      const staleDirs = findStaleVerifiedDirectories(this.updatesRoot, preservingHint);
      if (staleDirs.length > 0) {
        queueMicrotask(() => {
          for (const dir of staleDirs) {
            try {
              rmSync(dir, { recursive: true, force: true });
            } catch {}
          }
        });
      }
    }
  }

  _staticInstallCapability() {
    if (this.bundlePath?.startsWith("/Volumes/")) {
      return { installMode: "manual", manualReason: "dmg" };
    }
    if (!this.bundlePath || !this.bundlePath.endsWith(".app")) {
      return { installMode: "manual", manualReason: "dev" };
    }
    return null;
  }

  async _resolveInstallCapability() {
    if (this._installCapability) return this._installCapability;
    if (this._capabilityPromise) return this._capabilityPromise;
    const probe = (async () => {
      try {
        await this.inspectSigning(this.bundlePath, {
          isBundle: true,
          runCommand: this.runCommand,
        });
        this._installCapability = { installMode: "auto", manualReason: "" };
      } catch {
        this._installCapability = { installMode: "manual", manualReason: "adhoc" };
      }
      return this._installCapability;
    })();
    this._capabilityPromise = probe;
    try {
      return await probe;
    } finally {
      if (this._capabilityPromise === probe) {
        this._capabilityPromise = null;
      }
    }
  }

  _safeRealpath(target) {
    try {
      return realpathSync(target);
    } catch {
      return resolve(target);
    }
  }

  _resolveCage() {
    if (this._explicitCageBinary) return this._explicitCageBinary;
    if (this.bundlePath) {
      const bundled = join(this.bundlePath, "Contents", "Resources", "cage");
      if (existsSync(bundled)) return bundled;
    }
    return resolveCageBinary();
  }

  get isBusy() {
    return ACTIVE_PHASES.has(this.currentState.phase);
  }

  get hasPreparedUpdate() {
    return Boolean(this.prepared);
  }

  get awaitingInitialWorkbench() {
    const token = this.env?.CAGE_UPDATE_CONFIRMATION;
    if (!isValidUuid(token)) return false;
    return !this.workbenchInitialized;
  }

  getState() {
    return { ...this.currentState };
  }

  _isSettled() {
    if (this.installationCommitted) return true;
    return (
      !this.isBusy &&
      !this.awaitingStopConfirmation &&
      !this._finalizingCheck &&
      !this.worker &&
      !this.validationAbort &&
      !this.installer
    );
  }

  _notifyWaiters(snapshot = this.getState()) {
    for (const waiter of [...this._stateWaiters]) {
      try {
        if (waiter.predicate(snapshot)) {
          this._stateWaiters.delete(waiter);
          waiter.resolve(snapshot);
        }
      } catch {}
    }
  }

  _change(values, { clearCandidate = false } = {}) {
    const next = { ...this.currentState, ...values };
    if (this._installCapability) {
      next.installMode = this._installCapability.installMode;
      next.manualReason = this._installCapability.manualReason;
    }
    if (clearCandidate || next.phase === "current") {
      delete next.latestVersion;
      delete next.prerelease;
    }
    delete next.archivePath;
    delete next.sha256;
    this.currentState = next;
    const snapshot = { ...next };
    try {
      this.onChange(snapshot);
    } catch {}
    this._notifyWaiters(snapshot);
    return snapshot;
  }

  _failure(message, retryAt = "") {
    return this._change({
      phase: "failed",
      message: String(message || "更新未完成，请重试"),
      retryable: true,
      retryAt: retryAt || "",
    });
  }

  _clearPrepared() {
    const dir = this.prepared?.directory;
    this.prepared = null;
    if (dir) {
      queueMicrotask(() => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {}
      });
    }
  }

  waitForSettled(timeoutMs = 30_000) {
    if (this._isSettled()) return Promise.resolve(this.getState());
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        this._stateWaiters.delete(waiter);
        resolvePromise(this.getState());
      }, timeoutMs);
      timer.unref?.();
      const waiter = {
        predicate: () => this._isSettled(),
        resolve: (st) => {
          clearTimeout(timer);
          resolvePromise(st);
        },
      };
      this._stateWaiters.add(waiter);
    });
  }

  handle(operation, { manual = false } = {}) {
    if (operation === "status") {
      return this.getState();
    }

    if ((operation === "check" || operation === "install") && !manual && this.currentState.retryAt) {
      const retryMs = Date.parse(this.currentState.retryAt);
      if (Number.isFinite(retryMs) && retryMs > Date.now()) {
        return this.getState();
      }
    }

    const canStartNew =
      !this.isBusy &&
      !this.awaitingStopConfirmation &&
      !this._finalizingCheck &&
      !this.worker &&
      !this.validationAbort &&
      !this.installer;

    switch (operation) {
      case "check":
        if (canStartNew) {
          if (this.prepared) {
            if (!existsSync(this.prepared.appPath)) {
              this._clearPrepared();
              this._startWorker({ checkOnly: true, manual });
            } else if (manual) {
              this._startWorker({ checkOnly: true, manual: true });
            }
          } else {
            this._startWorker({ checkOnly: true, manual });
          }
        }
        return this.getState();

      case "install":
        if (canStartNew) {
          if (this.prepared) {
            if (existsSync(this.prepared.appPath)) {
              void this._beginInstallation();
            } else {
              this._clearPrepared();
              this._startWorker({ checkOnly: true, manual: true });
            }
          } else {
            void this._startDownloadWithPreflight();
          }
        }
        return this.getState();

      case "cancel":
        if (!this.installer && !this.awaitingStopConfirmation && this.currentState.phase !== "installing") {
          this.generation += 1;
          if (this.worker) stopChildProcess(this.worker);
          this.validationAbort?.abort();
          const nextPhase = this.prepared
            ? "ready"
            : this.currentState.latestVersion
              ? "available"
              : "idle";
          this._change({
            phase: nextPhase,
            message: "更新已取消，可稍后继续",
            retryable: true,
          });
        }
        return this.getState();

      default:
        return this.getState();
    }
  }

  markLaunchReady() {
    this.workbenchInitialized = true;
    const token = this.env?.CAGE_UPDATE_CONFIRMATION;
    if (this.launchAcknowledged || !isValidUuid(token)) {
      return;
    }
    try {
      ensurePrivateDir(this.updatesRoot);
      const payload = JSON.stringify({ version: this.currentState.currentVersion || "" });
      writePrivateFileAtomic(join(this.updatesRoot, `launch-${token.trim()}.json`), payload);
      this.launchAcknowledged = true;
      this._change({
        phase: "current",
        message: `LadyBox 已更新至 ${this.currentState.currentVersion}`,
        retryable: false,
        retryAt: "",
      });
    } catch {
      this._failure("更新已安装，但启动确认未能保存");
    }
  }

  cancelForTermination() {
    this.generation += 1;
    this.awaitingStopConfirmation = false;
    if (this.worker) stopChildProcess(this.worker);
    this.validationAbort?.abort();
    if (!this.installationCommitted && this.installer) {
      const helper = this.installer;
      this.installer = null;
      this.abortedInstallers.push(helper);
      try {
        helper.stdin?.end();
      } catch {}
      stopChildProcess(helper);
    }
  }

  /**
   * Returns true if termination had active update work to flush/clean asynchronously.
   * When `installationCommitted` is true, returns false immediately so macOS allows
   * the app to exit while `CageUpdateInstaller` performs atomic replacement.
   */
  hasPendingTerminationWork() {
    if (this.installationCommitted) return false;
    return Boolean(
      this.worker ||
        this.validationAbort ||
        this.validationPromise ||
        this.installer ||
        this.abortedInstallers.length > 0 ||
        this.prepared?.directory,
    );
  }

  async prepareForTermination() {
    if (this.installationCommitted) return;
    if (this.waitingForTermination) return;
    const worker = this.worker;
    const validationPromise = this.validationPromise;
    const installer = this.installer;
    const aborted = [...this.abortedInstallers];
    const preparedDir = this.prepared?.directory;

    this.cancelForTermination();
    if (!worker && !validationPromise && !installer && aborted.length === 0 && !preparedDir) {
      return;
    }

    this.waitingForTermination = true;
    this._change({ message: "正在取消更新并清理临时文件…" });
    try {
      const waits = [];
      if (worker) waits.push(waitForChildExit(worker));
      if (validationPromise) waits.push(validationPromise.catch(() => {}));
      if (installer) waits.push(waitForChildExit(installer));
      for (const h of aborted) {
        if (h !== installer) waits.push(waitForChildExit(h));
      }
      await Promise.all(waits);
      if (preparedDir) {
        try {
          rmSync(preparedDir, { recursive: true, force: true });
        } catch {}
      }
    } finally {
      this.prepared = null;
      this.waitingForTermination = false;
    }
  }

  async _startDownloadWithPreflight() {
    if (this.bundlePath?.startsWith("/Volumes/")) {
      this._failure("请先将 LadyBox 安装到应用程序目录，再自动更新");
      return;
    }
    if (!this.bundlePath || !this.bundlePath.endsWith(".app")) {
      this._failure(
        "当前为本地开发构建（非打包应用），不支持应用内自动覆盖安装；请前往 GitHub Releases 下载新版安装包。",
      );
      return;
    }
    this.generation += 1;
    const operation = this.generation;
    this._change({
      phase: "checking",
      message: "正在校验当前应用签名并准备下载更新",
      receivedBytes: 0,
      totalBytes: 0,
      retryable: false,
      retryAt: "",
    });
    const abortController = new AbortController();
    this.validationAbort = abortController;
    const p = (async () => {
      try {
        await this.inspectSigning(this.bundlePath, {
          isBundle: true,
          runCommand: this.runCommand,
          signal: abortController.signal,
        });
      } catch (err) {
        if (this.generation === operation) {
          this._failure(err?.message || "无法验证当前应用发布者签名");
        }
        return false;
      }
      return true;
    })();
    this.validationPromise = p;
    const ok = await p;
    if (this.validationAbort === abortController) this.validationAbort = null;
    if (this.validationPromise === p) this.validationPromise = null;
    if (!ok || this.generation !== operation || this.waitingForTermination) {
      this._notifyWaiters();
      return;
    }
    this._startWorker({ checkOnly: false, manual: true, existingOperation: operation });
  }

  _startWorker({ checkOnly, manual, existingOperation = null }) {
    const cageBin = this._resolveCage();
    if (!cageBin) {
      this._failure("无法启动更新检查，请确认应用组件完整");
      return;
    }
    const operation = existingOperation ?? ++this.generation;
    this._change(
      {
        phase: "checking",
        message: "正在检查更新，优先使用主机网络",
        receivedBytes: 0,
        totalBytes: 0,
        retryable: false,
        retryAt: "",
      },
      { clearCandidate: checkOnly && !this.prepared },
    );

    const args = ["app-update", checkOnly ? "check" : "download"];
    if (manual) args.push("--manual");

    if (checkOnly && !this._installCapability) {
      void this._resolveInstallCapability();
    }

    let child;
    try {
      child = this.spawnProcess(cageBin, args, {
        env: {
          ...this.env,
          LADYBOX_CONFIG: this.configPath,
          AGENT_VM_NOTIFY: "0",
        },
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      this._failure("无法启动更新检查，请确认应用组件完整");
      return;
    }

    this.worker = child;
    let pending = Buffer.alloc(0);
    let lastRaw = null;
    let pendingTerminal = null;

    child.stdout?.on("data", (chunk) => {
      if (this.generation !== operation) return;
      pending = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (pending.length > MAX_JSONL_BUFFER) {
        stopChildProcess(child);
        return;
      }
      let nl = pending.indexOf(10);
      while (nl >= 0) {
        const line = pending.subarray(0, nl).toString("utf8").trim();
        pending = pending.subarray(nl + 1);
        nl = pending.indexOf(10);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== "object") continue;
        lastRaw = parsed;
        const visible = { ...parsed };
        delete visible.archivePath;
        delete visible.sha256;
        const phase = typeof visible.phase === "string" ? visible.phase : "";
        if (phase === "available" || phase === "downloading" || phase === "downloaded") {
          visible.prerelease = Boolean(parsed.prerelease);
        }
        if (ACTIVE_PHASES.has(phase)) {
          pendingTerminal = null;
          if (this.generation === operation) {
            this._change(visible);
          }
        } else {
          pendingTerminal = visible;
        }
      }
    });

    child.once("error", () => {
      if (this.worker === child) this.worker = null;
      if (this.generation !== operation) return;
      this._failure("无法启动更新检查，请确认应用组件完整");
    });

    child.once("close", (code) => {
      if (this.worker === child) this.worker = null;
      if (this.generation !== operation || this.waitingForTermination) {
        this._notifyWaiters();
        return;
      }
      if (code !== 0) {
        const failed = { ...(pendingTerminal || {}) };
        failed.phase = "failed";
        failed.message =
          (typeof lastRaw?.message === "string" && lastRaw.message) || "更新请求未完成，请重试";
        failed.retryable = true;
        failed.retryAt = typeof lastRaw?.retryAt === "string" ? lastRaw.retryAt : "";
        const clearCandidate = checkOnly && !this.prepared;
        if (clearCandidate) {
          delete failed.latestVersion;
          delete failed.prerelease;
        }
        this._change(failed, { clearCandidate });
        return;
      }
      if (!checkOnly && lastRaw?.phase === "downloaded") {
        void this._verifyDownload(lastRaw, operation);
        return;
      }
      if (pendingTerminal) {
        const terminal = { ...pendingTerminal };
        if (terminal.phase === "available") {
          terminal.prerelease = Boolean(terminal.prerelease);
        }
        if (checkOnly && this.prepared) {
          if (terminal.phase === "current") {
            this._clearPrepared();
            this._change(terminal);
            return;
          }
          if (terminal.phase === "available") {
            const nextVersion =
              typeof terminal.latestVersion === "string" ? terminal.latestVersion.trim() : "";
            if (
              nextVersion &&
              nextVersion === this.prepared.version &&
              existsSync(this.prepared.appPath)
            ) {
              this._change({
                ...terminal,
                phase: "ready",
                latestVersion: this.prepared.version,
                message: "更新已下载并验证",
                retryable: true,
                retryAt: "",
              });
              return;
            }
            this._clearPrepared();
          }
        }
        if (checkOnly && terminal.phase === "available" && !this._installCapability) {
          this._finalizingCheck = true;
          void this._resolveInstallCapability().then((cap) => {
            this._finalizingCheck = false;
            if (this.generation !== operation || this.waitingForTermination) {
              this._notifyWaiters();
              return;
            }
            this._change({
              ...terminal,
              installMode: cap.installMode,
              manualReason: cap.manualReason,
            });
          });
          return;
        }
        const clearCandidate = checkOnly && terminal.phase === "waiting" && !this.prepared;
        if (clearCandidate) {
          delete terminal.latestVersion;
          delete terminal.prerelease;
        }
        this._change(terminal, { clearCandidate });
      }
      if (checkOnly && this.currentState.phase === "checking") {
        if (this.prepared) {
          this._clearPrepared();
        }
        this._change({ phase: "current", message: "当前已是最新版本", retryable: false, retryAt: "" });
      }
    });
  }

  async _verifyDownload(result, operation) {
    const rawArchivePath = typeof result?.archivePath === "string" ? result.archivePath : "";
    const hash = typeof result?.sha256 === "string" ? result.sha256.toLowerCase() : "";
    const version = typeof result?.latestVersion === "string" ? result.latestVersion.trim() : "";

    if (!rawArchivePath || !SHA256_RE.test(hash) || !version) {
      this._failure("下载进程返回了无效安装包");
      return;
    }
    if (
      SEMVER_RE.test(this.currentState.currentVersion) &&
      !isNewerSemver(version, this.currentState.currentVersion)
    ) {
      this._failure("下载的安装包版本不高于当前版本");
      return;
    }

    const realRoot = this._safeRealpath(this.updatesRoot);
    const realArchive = this._safeRealpath(rawArchivePath);
    if (
      !realArchive.startsWith(`${realRoot}/download-`) ||
      basename(realArchive) !== "LadyBox.dmg"
    ) {
      this._failure("安装包路径不属于本次私有下载");
      return;
    }

    this._change({
      phase: "verifying",
      message: "正在验证 Apple 签名和应用内容",
      retryable: false,
      retryAt: "",
    });

    const abortController = new AbortController();
    this.validationAbort = abortController;
    const verifiedDir = join(this.updatesRoot, `verified-${randomUUID()}`);

    const task = (async () => {
      try {
        if (abortController.signal.aborted) throw new AppUpdateError("更新验证已取消");
        ensurePrivateDir(verifiedDir);

        let extractedAppPath;
        let team;
        if (this.extractArchive) {
          const out = await this.extractArchive({
            archivePath: realArchive,
            expectedSha256: hash,
            version,
            directory: verifiedDir,
            signal: abortController.signal,
          });
          extractedAppPath = out.appPath;
          team = out.team;
        } else {
          team = await this.inspectSigning(this.bundlePath, {
            isBundle: true,
            runCommand: this.runCommand,
            signal: abortController.signal,
          });
          extractedAppPath = await extractAndVerifyDmg({
            archivePath: realArchive,
            expectedSha256: hash,
            version,
            team,
            directory: verifiedDir,
            signal: abortController.signal,
            runCommand: this.runCommand,
            inspectSigning: this.inspectSigning,
          });
        }

        if (this.generation !== operation || abortController.signal.aborted || this.waitingForTermination) {
          try {
            rmSync(verifiedDir, { recursive: true, force: true });
          } catch {}
          return;
        }

        try {
          rmSync(dirname(realArchive), { recursive: true, force: true });
        } catch {}

        this.prepared = { directory: verifiedDir, appPath: extractedAppPath, version, team };
        this._change({
          phase: "ready",
          latestVersion: version,
          prerelease: Boolean(result?.prerelease),
          message: "更新已下载并验证",
          retryable: true,
          retryAt: "",
        });
      } catch (err) {
        try {
          rmSync(verifiedDir, { recursive: true, force: true });
        } catch {}
        // Preserve download-resume archive on user cancellation; clean on genuine failure.
        if (!abortController.signal.aborted) {
          try {
            rmSync(dirname(realArchive), { recursive: true, force: true });
          } catch {}
        }
        if (this.generation === operation && !this.waitingForTermination) {
          this._failure(err?.message || "更新验证失败，请重试");
        }
        return;
      }
    })();

    this.validationPromise = task;
    await task;
    if (this.validationAbort === abortController) this.validationAbort = null;
    if (this.validationPromise === task) this.validationPromise = null;

    if (this.prepared && this.generation === operation && !this.waitingForTermination) {
      void this._beginInstallation();
    } else {
      this._notifyWaiters();
    }
  }

  async _beginInstallation() {
    if (!this.prepared || this.installer || this.waitingForTermination) return;
    const prepared = this.prepared;
    if (!existsSync(prepared.appPath)) {
      this._clearPrepared();
      this._startWorker({ checkOnly: true, manual: true });
      return;
    }

    this._change({
      phase: "installing",
      message: "正在准备安装更新",
      retryable: false,
      retryAt: "",
    });
    const operation = this.generation;
    const abortController = new AbortController();
    this.validationAbort = abortController;

    let preparedInvalid = false;
    let helperPath = "";
    let planPath = "";

    const task = (async () => {
      try {
        if (!this.bundlePath || this.bundlePath.startsWith("/Volumes/") || !this.bundlePath.endsWith(".app")) {
          throw new AppUpdateError("请先将 LadyBox 安装到应用程序目录，再自动更新");
        }

        preparedInvalid = true;
        if (this.verifyApp) {
          await this.verifyApp(prepared.appPath, {
            version: prepared.version,
            team: prepared.team,
            signal: abortController.signal,
          });
        } else {
          await verifyAppBundle(prepared.appPath, {
            version: prepared.version,
            team: prepared.team,
            gatekeeper: true,
            signal: abortController.signal,
            runCommand: this.runCommand,
            inspectSigning: this.inspectSigning,
          });
        }
        preparedInvalid = false;

        helperPath = join(prepared.directory, "CageUpdateInstaller");
        const originalHelper = join(this.bundlePath, "Contents", "Resources", "CageUpdateInstaller");
        if (!existsSync(originalHelper)) {
          throw new AppUpdateError("缺少安全安装组件 CageUpdateInstaller");
        }
        try {
          rmSync(helperPath, { force: true });
        } catch {}
        copyFileSync(originalHelper, helperPath);
        chmodSync(helperPath, 0o700);

        await this.inspectSigning(helperPath, {
          isBundle: false,
          expectedTeam: prepared.team,
          runCommand: this.runCommand,
          signal: abortController.signal,
        });

        const realPreparedDir = canonicalizePath(prepared.directory);
        const realCandidate = canonicalizePath(prepared.appPath);
        const realUpdatesRoot = canonicalizePath(this.updatesRoot);
        const plan = {
          version: prepared.version,
          team: prepared.team,
          target: this.bundlePath,
          candidate: realCandidate,
          backup: join(realPreparedDir, "previous.app"),
          parentPID: this.parentPID,
          resultPath: join(realUpdatesRoot, "last-result.json"),
        };
        planPath = join(realPreparedDir, "install.json");
        writePrivateFileAtomic(planPath, JSON.stringify(plan));
        if (abortController.signal.aborted) throw new AppUpdateError("更新验证已取消");
      } catch (err) {
        if (this.generation !== operation || this.waitingForTermination) return false;
        if (preparedInvalid) {
          this._clearPrepared();
          this._startWorker({ checkOnly: true, manual: true });
        } else {
          this._failure(err?.message || "安全安装准备失败");
        }
        return false;
      }
      return true;
    })();

    this.validationPromise = task;
    const readyToLaunch = await task;
    if (this.validationAbort === abortController) this.validationAbort = null;
    if (this.validationPromise === task) this.validationPromise = null;

    if (readyToLaunch && this.generation === operation && !this.waitingForTermination) {
      this._launchInstaller(helperPath, planPath, operation);
    } else {
      this._notifyWaiters();
    }
  }

  _launchInstaller(helperPath, planPath, operation) {
    let helper;
    try {
      helper = this.spawnProcess(helperPath, [planPath], {
        env: {
          ...this.env,
          LADYBOX_CONFIG: this.configPath,
          AGENT_VM_NOTIFY: "0",
        },
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      this._failure("无法启动安全安装程序");
      return;
    }

    this.installer = helper;
    helper.stdin?.on("error", () => {});
    let buf = Buffer.alloc(0);
    let settled = false;

    const finishHandshake = (response) => {
      if (settled) return;
      settled = true;
      if (this.installer !== helper || this.waitingForTermination || this.generation !== operation) {
        return;
      }
      if (response?.status === "ready") {
        this._prepareEnvironment(false, operation);
      } else {
        this._abortInstaller();
        this._failure(response?.message || "安全安装准备失败，原应用已保留");
      }
    };

    helper.stdout?.on("data", (chunk) => {
      if (settled) return;
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      const nl = buf.indexOf(10);
      if (nl >= 0) {
        const line = buf.subarray(0, nl).toString("utf8");
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {}
        finishHandshake(parsed);
        return;
      }
      if (buf.length >= MAX_INSTALLER_LINE_BYTES) {
        finishHandshake(null);
      }
    });

    helper.once("error", () => {
      finishHandshake(null);
    });

    helper.once("close", () => {
      if (!settled) {
        let parsed = null;
        try {
          parsed = JSON.parse(buf.toString("utf8"));
        } catch {}
        finishHandshake(parsed);
      }
    });
  }

  _abortInstaller() {
    const helper = this.installer;
    this.installer = null;
    if (!helper) return;
    try {
      helper.stdin?.end();
    } catch {}
    this.abortedInstallers.push(helper);
    stopChildProcess(helper);
    void waitForChildExit(helper).then(() => {
      const idx = this.abortedInstallers.indexOf(helper);
      if (idx >= 0) this.abortedInstallers.splice(idx, 1);
    });
  }

  _prepareEnvironment(stop, operation) {
    if (this.waitingForTermination || this.generation !== operation) return;
    const cageBin = this._resolveCage();
    if (!cageBin) {
      this._abortInstaller();
      this._failure("无法确认隔离环境状态");
      return;
    }

    this._change({
      phase: "installing",
      message: stop ? "正在停止环境，准备安装" : "正在检查环境是否可安全更新",
      retryable: false,
    });

    if (this.worker) stopChildProcess(this.worker);

    const args = ["prepare-update"];
    if (stop) args.push("--stop");
    args.push("--json");

    let proc;
    try {
      proc = this.spawnProcess(cageBin, args, {
        env: {
          ...this.env,
          LADYBOX_CONFIG: this.configPath,
          AGENT_VM_NOTIFY: "0",
        },
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (err) {
      this._abortInstaller();
      this._failure(err?.message || "无法确认环境是否可安全更新");
      return;
    }

    this.worker = proc;
    const chunks = [];
    let total = 0;
    const timeout = setTimeout(() => {
      stopChildProcess(proc);
    }, 180_000);
    timeout.unref?.();

    proc.stdout?.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total <= MAX_RESULT_JSON_BYTES) {
        chunks.push(buf);
      }
    });

    proc.once("error", () => {
      clearTimeout(timeout);
      if (this.worker === proc) this.worker = null;
      if (this.waitingForTermination || this.generation !== operation) return;
      this._abortInstaller();
      this._failure("无法确认环境已停止");
    });

    proc.once("close", async (code) => {
      clearTimeout(timeout);
      if (this.worker === proc) this.worker = null;
      if (this.waitingForTermination || this.generation !== operation) return;

      let result = null;
      if (total <= MAX_RESULT_JSON_BYTES) {
        try {
          result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {}
      }
      if (!result || typeof result !== "object") {
        this._abortInstaller();
        this._failure("无法确认环境已停止");
        return;
      }

      if (result.status === "prepared" && code === 0) {
        const helper = this.installer;
        if (!helper || helper.exitCode !== null || helper.killed || !helper.stdin || helper.stdin.destroyed) {
          this._abortInstaller();
          this._failure("安装程序已退出，原应用已保留");
          this.onReconnect();
          return;
        }
        try {
          await new Promise((resolveWrite, rejectWrite) => {
            let done = false;
            const settle = (err) => {
              if (done) return;
              done = true;
              helper.stdin?.off?.("error", onErr);
              if (err) rejectWrite(err);
              else resolveWrite();
            };
            const onErr = (err) => settle(err);
            helper.stdin.once("error", onErr);
            try {
              helper.stdin.end("COMMIT\n", "utf8", (err) => settle(err || null));
            } catch (err) {
              settle(err);
            }
          });
          if (this.waitingForTermination || this.generation !== operation || this.installer !== helper) {
            return;
          }
          this.installationCommitted = true;
          this._change({
            phase: "installing",
            message: "正在安装并重启 LadyBox",
            retryable: false,
          });
          this.onCommitQuit();
        } catch {
          this._abortInstaller();
          this._failure("无法开始安装，原应用已保留");
          this.onReconnect();
        }
        return;
      }

      if (result.status === "stop_required" && !stop) {
        const version = this.prepared?.version || this.currentState.latestVersion || "";
        const detail =
          (typeof result.message === "string" && result.message) ||
          "当前隔离环境正在运行，完成安装前需要先停止环境并重启应用。";
        this.awaitingStopConfirmation = true;
        this._change({
          phase: "ready",
          message: "新版本已验证就绪，等待确认停止隔离环境",
          retryable: true,
        });

        let confirmed = false;
        try {
          confirmed = Boolean(await this.confirmStop(version, detail));
        } catch {
          confirmed = false;
        }
        this.awaitingStopConfirmation = false;
        if (this.waitingForTermination || this.generation !== operation) {
          this._abortInstaller();
          return;
        }
        if (confirmed) {
          if (this.installer && this.installer.exitCode === null && !this.installer.killed) {
            this._prepareEnvironment(true, operation);
          } else {
            this._abortInstaller();
            void this._beginInstallation();
          }
        } else {
          this._abortInstaller();
          this._change({
            phase: "ready",
            message: "更新已准备就绪，可随时继续安装",
            retryable: true,
          });
        }
        return;
      }

      this._abortInstaller();
      this._failure(
        (typeof result.message === "string" && result.message) || "环境未能安全停止，更新未安装",
      );
    });
  }
}
