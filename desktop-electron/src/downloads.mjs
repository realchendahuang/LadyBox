import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";
import os from "node:os";
import { isValidDownloadName, sanitizeDownloadName } from "./policy.mjs";

const HISTORY_LIMIT = 50;
const ACTIVE_LIMIT = 50;
const GUID_RE = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const TERMINAL_STATES = new Set(["saved", "failed", "canceled"]);

export function applyQuarantineAttr(filePath, { runSync = execFileSync } = {}) {
  if (process.platform !== "darwin") return;
  const stamp = Math.floor(Date.now() / 1000).toString(16);
  const value = `0081;${stamp};LadyBox;`;
  runSync("/usr/bin/xattr", ["-w", "com.apple.quarantine", value, "--", filePath], {
    stdio: "ignore",
    timeout: 5000,
  });
}

/**
 * Copies `sourcePath` to `destPath` atomically via a same-directory temp file
 * that is quarantined BEFORE replacing `destPath`. On any failure (including
 * xattr failure), removes the temp file so an unquarantined file is never left
 * behind at `destPath`.
 */
export function copyQuarantinedFileAtomic(
  sourcePath,
  destPath,
  { applyQuarantine = applyQuarantineAttr } = {},
) {
  const tmpPath = join(dirname(destPath), `.ladybox-dl-${randomUUID()}.tmp`);
  try {
    copyFileSync(sourcePath, tmpPath);
    applyQuarantine(tmpPath);
    renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Moves a staged workbench/IDE download to its user-selected destination while
 * guaranteeing macOS `com.apple.quarantine` is applied before the file is
 * exposed at `finalPath` (falling back to atomic quarantined copy across volumes).
 */
export function finalizeQuarantinedFile(
  stagingPath,
  finalPath,
  { applyQuarantine = applyQuarantineAttr } = {},
) {
  applyQuarantine(stagingPath);
  try {
    renameSync(stagingPath, finalPath);
  } catch {
    copyQuarantinedFileAtomic(stagingPath, finalPath, { applyQuarantine });
    return;
  }
  try {
    applyQuarantine(finalPath);
  } catch (err) {
    try {
      unlinkSync(finalPath);
    } catch {}
    throw err;
  }
}

function uniqueDestPath(dir, filename) {
  let candidate = join(dir, filename);
  if (!existsSync(candidate)) return candidate;
  const ext = extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  for (let i = 1; i <= 999; i++) {
    candidate = join(dir, `${stem} (${i})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  return join(dir, `${stem}-${randomUUID().slice(0, 8)}${ext}`);
}

export class HostDownloadManager {
  constructor({ stateDir, changed = () => {}, applyQuarantine = applyQuarantineAttr }) {
    this.stateDir = stateDir;
    this.stagingDir = join(stateDir, "downloads-staging");
    this.manifest = join(stateDir, "download-state.json");
    this.downloadsDir = join(os.homedir(), "Downloads");
    this.changed = changed;
    this.applyQuarantine = applyQuarantine;
    this.records = new Map();
    this.activeItems = new Map(); // id -> Electron DownloadItem
    this.attachedSessions = new WeakSet();
    this.lastProgress = 0;
    mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
    this.restore();
  }

  setDownloadsDir(dir) {
    if (typeof dir === "string" && dir.trim()) {
      this.downloadsDir = dir.trim();
      try {
        mkdirSync(this.downloadsDir, { recursive: true });
      } catch {}
    }
  }

  get activeCount() {
    let n = 0;
    for (const r of this.records.values()) {
      if (!TERMINAL_STATES.has(r.state)) n++;
    }
    return n;
  }

  sourcePath(id) {
    return join(this.stagingDir, id);
  }

  sourceExists(id) {
    try {
      return GUID_RE.test(id) && lstatSync(this.sourcePath(id)).isFile();
    } catch {
      return false;
    }
  }

  removeSource(id) {
    if (!GUID_RE.test(id)) return;
    try {
      unlinkSync(this.sourcePath(id));
    } catch {}
  }

  restore() {
    try {
      if (!existsSync(this.manifest)) return;
      const raw = readFileSync(this.manifest, "utf8");
      const items = JSON.parse(raw);
      if (!Array.isArray(items) || items.length > ACTIVE_LIMIT + HISTORY_LIMIT) return;
      for (const item of items) {
        if (!GUID_RE.test(item.id) || !isValidDownloadName(item.name)) continue;
        const record = {
          id: item.id,
          name: item.name,
          state: item.state,
          receivedBytes: Number(item.receivedBytes) || 0,
          totalBytes: Number(item.totalBytes) || 0,
          updatedAt: item.updatedAt,
          sourceReady: item.sourceReady === true,
          ...(typeof item.path === "string" && item.path.length < 8192 ? { path: item.path } : {}),
          ...(typeof item.error === "string" ? { error: item.error.slice(0, 300) } : {}),
        };
        if (record.state === "downloading") {
          record.state = "failed";
          record.sourceReady = false;
          record.error = "下载被中断，请从原网页重新下载。";
          this.removeSource(record.id);
        } else if (record.state === "saving") {
          record.state = "failed";
          record.error = "保存过程被中断，可重试保存。";
        }
        if (!TERMINAL_STATES.has(record.state)) continue;
        record.retryable = record.state === "failed" && record.sourceReady && this.sourceExists(record.id);
        this.records.set(record.id, record);
      }
      this.persist();
    } catch {
      this.records.clear();
    }
  }

  prune() {
    const finished = [...this.records.values()].filter((r) => TERMINAL_STATES.has(r.state));
    for (const record of finished.slice(0, Math.max(0, finished.length - HISTORY_LIMIT))) {
      this.records.delete(record.id);
      this.removeSource(record.id);
    }
  }

  persist() {
    this.prune();
    const tmp = `${this.manifest}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify([...this.records.values()]), { mode: 0o600 });
      renameSync(tmp, this.manifest);
      return true;
    } catch {
      try {
        unlinkSync(tmp);
      } catch {}
      return false;
    }
  }

  publish(record, persist = true) {
    record.updatedAt = new Date().toISOString();
    if (persist) this.persist();
    this.changed();
  }

  attachSession(ses) {
    if (!ses || this.attachedSessions.has(ses)) return;
    this.attachedSessions.add(ses);
    ses.on("will-download", (_event, item) => {
      const id = randomUUID();
      const suggested = sanitizeDownloadName(item.getFilename(), item.getMimeType());
      if (this.activeCount >= ACTIVE_LIMIT) {
        item.cancel();
        const canceled = {
          id,
          name: suggested,
          state: "canceled",
          receivedBytes: 0,
          totalBytes: item.getTotalBytes() || 0,
          retryable: false,
          sourceReady: false,
          error: "同时下载的文件过多，请等待部分下载完成后重试。",
        };
        this.records.set(id, canceled);
        this.publish(canceled);
        return;
      }

      const staging = this.sourcePath(id);
      item.setSavePath(staging);
      this.activeItems.set(id, item);

      const record = {
        id,
        name: suggested,
        state: "downloading",
        receivedBytes: 0,
        totalBytes: item.getTotalBytes() || 0,
        retryable: false,
        sourceReady: false,
      };
      this.records.set(id, record);
      this.publish(record);

      item.on("updated", (_ev, state) => {
        if (record.state !== "downloading") return;
        record.receivedBytes = item.getReceivedBytes() || 0;
        record.totalBytes = item.getTotalBytes() || record.totalBytes;
        if (state === "progressing" && Date.now() - this.lastProgress >= 500) {
          this.lastProgress = Date.now();
          this.publish(record, false);
        }
      });

      item.once("done", (_ev, state) => {
        this.activeItems.delete(id);
        record.receivedBytes = item.getReceivedBytes() || record.receivedBytes;
        record.totalBytes = item.getTotalBytes() || record.totalBytes;
        if (state === "completed") {
          try {
            this.applyQuarantine(this.sourcePath(id));
            record.sourceReady = true;
            this._saveToDownloadsDir(record);
          } catch (error) {
            record.state = "failed";
            record.sourceReady = false;
            record.retryable = false;
            record.error = String(error?.message || "无法设置下载隔离属性").slice(0, 300);
            this.removeSource(id);
            this.publish(record);
          }
        } else if (state === "cancelled") {
          record.state = "canceled";
          record.sourceReady = false;
          record.retryable = false;
          record.error = "下载已取消，请从原网页重新下载。";
          this.removeSource(id);
          this.publish(record);
        } else {
          record.state = "failed";
          record.sourceReady = false;
          record.retryable = false;
          record.error = "下载未完成，请从原网页重新下载。";
          this.removeSource(id);
          this.publish(record);
        }
      });
    });
  }

  _saveToDownloadsDir(record) {
    if (!this.sourceExists(record.id)) {
      record.state = "failed";
      record.retryable = false;
      record.error = "下载源文件不可用，请从原网页重新下载。";
      this.publish(record);
      return;
    }
    record.state = "saving";
    record.retryable = false;
    delete record.error;
    this.publish(record);

    let dest = "";
    try {
      mkdirSync(this.downloadsDir, { recursive: true });
      dest = uniqueDestPath(this.downloadsDir, record.name);
      copyFileSync(this.sourcePath(record.id), dest);
      this.applyQuarantine(dest);
      record.state = "saved";
      record.path = dest;
      record.name = basename(dest);
      this.publish(record);
    } catch (error) {
      if (dest) {
        try {
          unlinkSync(dest);
        } catch {}
      }
      record.state = "failed";
      record.retryable = this.sourceExists(record.id);
      record.error = String(error?.message || "保存下载文件失败").slice(0, 300);
      this.publish(record);
    }
  }

  retry(id) {
    const record = this.records.get(id);
    if (record?.state === "saving") return { ok: true };
    if (!record || record.state !== "failed" || !record.sourceReady || !this.sourceExists(id)) {
      if (record) {
        record.retryable = false;
        record.error = "下载源文件已不可用，请从原网页重新下载。";
        this.publish(record);
      }
      throw new Error("下载源文件已不可用，请从原网页重新下载。");
    }
    this._saveToDownloadsDir(record);
    return { ok: true };
  }

  sourceFile(id) {
    const record = this.records.get(id);
    if (!record || record.state === "downloading" || record.state === "saving") {
      throw new Error("下载源文件不可用或尚未完成");
    }
    if (record.sourceReady && this.sourceExists(id)) {
      return this.sourcePath(id);
    }
    if (record.path && existsSync(record.path)) {
      return record.path;
    }
    throw new Error("下载源文件不可用或尚未完成");
  }

  cancelAll() {
    for (const item of this.activeItems.values()) {
      try {
        item.cancel();
      } catch {}
    }
    this.activeItems.clear();
  }

  snapshot() {
    return [...this.records.values()].reverse().map(({ sourceReady, ...rest }) => rest);
  }
}
