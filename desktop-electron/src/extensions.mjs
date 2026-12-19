import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import * as zlib from "node:zlib";
import { FORBIDDEN_EXTENSION_PERMISSIONS } from "./policy.mjs";

const EXTENSION_ID_RE = /^[a-p]{32}$/;
const FORBIDDEN_EXTENSION_PERMISSIONS_LOWER = new Set(
  [...FORBIDDEN_EXTENSION_PERMISSIONS].map((p) => p.toLowerCase()),
);

/**
 * Inspects manifest `permissions` and `optional_permissions` for leak-enabling
 * Chrome extension privileges that could override proxy/WebRTC/native boundaries.
 */
export function findForbiddenExtensionPermissions(manifest) {
  if (!manifest || typeof manifest !== "object") return [];
  const candidates = [
    ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
    ...(Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : []),
  ];
  const matched = [];
  const seen = new Set();
  for (const perm of candidates) {
    if (typeof perm !== "string") continue;
    const trimmed = perm.trim();
    const lower = trimmed.toLowerCase();
    if (FORBIDDEN_EXTENSION_PERMISSIONS_LOWER.has(lower) && !seen.has(lower)) {
      seen.add(lower);
      matched.push(trimmed);
    }
  }
  return matched;
}

function assertSafeExtensionManifest(manifest) {
  const forbidden = findForbiddenExtensionPermissions(manifest);
  if (forbidden.length > 0) {
    throw new Error(
      `扩展请求了禁止的高危权限（${forbidden.join("、")}），可能绕过代理或破坏防泄露隔离，已拒绝加载`,
    );
  }
}
export const EXTENSION_UPLOAD_LIMIT = 32 << 20;
export const EXTENSION_EXTRACTED_LIMIT = 128 << 20;
const MAX_EXTENSION_ENTRIES = 4000;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_FEED_CHUNK = 16 * 1024;
const UNIX_IFMT = 0o170000;
const UNIX_IFLNK = 0o120000;
const UNIX_IFREG = 0o100000;
const UNIX_IFDIR = 0o040000;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(buf, prev = 0) {
  if (typeof zlib.crc32 === "function") {
    return zlib.crc32(buf, prev) >>> 0;
  }
  let crc = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function idForBuffer(buf) {
  return createHash("sha256")
    .update(buf)
    .digest("hex")
    .slice(0, 32)
    .replace(/./g, (ch) => String.fromCharCode(97 + Number.parseInt(ch, 16)));
}

function findZipEocd(buf) {
  if (buf.length < 22) {
    throw new Error("扩展压缩包格式无效或已损坏");
  }
  const minPos = Math.max(0, buf.length - 65557);
  for (let pos = buf.length - 22; pos >= minPos; pos -= 1) {
    if (buf.readUInt32LE(pos) === ZIP_EOCD_SIG) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        return pos;
      }
    }
  }
  throw new Error("扩展压缩包格式无效或已损坏");
}

function parseZipEntries(buf) {
  const eocdPos = findZipEocd(buf);
  const diskNum = buf.readUInt16LE(eocdPos + 4);
  const cdStartDisk = buf.readUInt16LE(eocdPos + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdPos + 8);
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (
    diskNum !== 0 ||
    cdStartDisk !== 0 ||
    entriesOnDisk !== totalEntries ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("不支持分卷或 ZIP64 扩展压缩包");
  }
  if (totalEntries > MAX_EXTENSION_ENTRIES) {
    throw new Error("扩展包内文件数量过多");
  }
  if (cdOffset + cdSize > eocdPos) {
    throw new Error("扩展压缩包目录索引已损坏");
  }

  const entries = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdEnd || buf.readUInt32LE(cursor) !== ZIP_CD_SIG) {
      throw new Error("扩展压缩包目录索引已损坏");
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc32 = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdEnd) {
      throw new Error("扩展压缩包目录索引已损坏");
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error("不支持 ZIP64 扩展压缩包");
    }
    if ((flags & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw new Error("不支持加密的扩展压缩包");
    }
    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw new Error("扩展压缩包包含不支持的压缩方式");
    }

    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor = recordEnd;

    if (
      !name ||
      name.includes("\0") ||
      name.startsWith("/") ||
      name.includes("\\") ||
      name.split("/").some((part) => part === ".." || part === ".")
    ) {
      throw new Error("扩展压缩包包含非法路径");
    }

    const unixType = (externalAttr >>> 16) & UNIX_IFMT;
    if (unixType === UNIX_IFLNK) {
      throw new Error("扩展压缩包不支持符号链接");
    }
    if (unixType !== 0 && unixType !== UNIX_IFREG && unixType !== UNIX_IFDIR) {
      throw new Error("扩展压缩包包含不支持的文件类型");
    }
    const isDir = name.endsWith("/") || unixType === UNIX_IFDIR;

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== ZIP_LFH_SIG) {
      throw new Error("扩展压缩包文件头已损坏");
    }
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataOffset + compressedSize > cdOffset) {
      throw new Error("扩展压缩包文件数据越界或已损坏");
    }

    entries.push({
      name,
      isDir,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      dataOffset,
    });
  }
  return entries;
}

function inflateBoundedToFd(compressed, fd, { maxRemainingBytes, expectedCrc32, expectedSize }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const inflater = zlib.createInflateRaw({ chunkSize: ZIP_FEED_CHUNK });
    let entryBytes = 0;
    let actualCrc = 0;
    let settled = false;
    let feedOffset = 0;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      rejectPromise(err);
    };

    inflater.on("data", (chunk) => {
      if (settled) return;
      entryBytes += chunk.length;
      if (entryBytes > maxRemainingBytes) {
        fail(new Error("扩展解压后体积不能超过 128 MB"));
        return;
      }
      try {
        actualCrc = updateCrc32(chunk, actualCrc);
        writeSync(fd, chunk);
      } catch (err) {
        fail(err);
      }
    });

    inflater.on("error", (err) => {
      if (settled) return;
      fail(new Error(err?.message?.includes("128 MB") ? err.message : "扩展压缩包解压失败或已损坏"));
    });

    inflater.on("end", () => {
      if (settled) return;
      if ((actualCrc >>> 0) !== (expectedCrc32 >>> 0) || entryBytes !== expectedSize) {
        fail(new Error("扩展压缩包校验失败或已损坏"));
        return;
      }
      settled = true;
      resolvePromise(entryBytes);
    });

    const pump = () => {
      while (!settled && feedOffset < compressed.length) {
        const end = Math.min(feedOffset + ZIP_FEED_CHUNK, compressed.length);
        const slice = compressed.subarray(feedOffset, end);
        feedOffset = end;
        const ok = inflater.write(slice);
        if (!ok) {
          inflater.once("drain", pump);
          return;
        }
      }
      if (!settled) {
        inflater.end();
      }
    };
    pump();
  });
}

function findExtensionManifest(realDest) {
  const candidates = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    entries.sort();
    for (const name of entries) {
      const full = join(dir, name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) continue;
      if (lst.isFile() && name === "manifest.json") {
        const rel = relative(realDest, dir) || ".";
        candidates.push({ depth, rel, path: full, size: lst.size });
      } else if (lst.isDirectory() && depth < 2) {
        walk(full, depth + 1);
      }
    }
  };
  walk(realDest, 0);
  if (candidates.length === 0) {
    throw new Error("未找到 manifest.json，请确认上传的是有效的 Chrome 扩展 ZIP");
  }
  candidates.sort((a, b) => a.depth - b.depth || a.rel.localeCompare(b.rel));
  return candidates[0];
}

/**
 * Extracts and validates a Chrome extension ZIP natively using `node:zlib`
 * (zero external tools — no `/usr/bin/python3` CLT shim dependency; enforces
 * anti zip-slip, no symlinks/special files, CRC-32 integrity, streaming bounded
 * decompression against Zip Bombs, and manifest.json validation).
 */
export async function extractExtensionZip(
  archivePath,
  destinationDir,
  { maxExtractedBytes = EXTENSION_EXTRACTED_LIMIT } = {},
) {
  const archiveStat = statSync(archivePath);
  if (!archiveStat.isFile() || archiveStat.size > Math.max(EXTENSION_UPLOAD_LIMIT, maxExtractedBytes)) {
    throw new Error("扩展 ZIP 不能超过 32 MB");
  }

  const realDest = realpathSync(destinationDir);
  const destPrefix = realDest.endsWith(sep) ? realDest : `${realDest}${sep}`;
  const buf = readFileSync(archivePath);
  const entries = parseZipEntries(buf);

  let writtenTotal = 0;
  for (const entry of entries) {
    if (entry.uncompressedSize > maxExtractedBytes || writtenTotal + entry.uncompressedSize > maxExtractedBytes) {
      throw new Error("扩展解压后体积不能超过 128 MB");
    }
    const trimmed = entry.name.replace(/\/+$/, "");
    if (!trimmed) {
      if (entry.isDir) continue;
      throw new Error("扩展压缩包包含非法路径");
    }
    const target = resolve(realDest, trimmed);
    if (target !== realDest && !target.startsWith(destPrefix)) {
      throw new Error("扩展压缩包路径越界");
    }

    if (entry.isDir) {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      const resolvedDir = realpathSync(target);
      if (resolvedDir !== realDest && !resolvedDir.startsWith(destPrefix)) {
        throw new Error("扩展压缩包路径越界");
      }
      continue;
    }

    const parentDir = dirname(target);
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const resolvedParent = realpathSync(parentDir);
    if (resolvedParent !== realDest && !resolvedParent.startsWith(destPrefix)) {
      throw new Error("扩展压缩包路径越界");
    }

    const compressed = buf.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
    let fd = -1;
    try {
      fd = openSync(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      if (entry.method === ZIP_METHOD_STORE) {
        if (entry.compressedSize !== entry.uncompressedSize) {
          throw new Error("扩展压缩包校验失败或已损坏");
        }
        if (writtenTotal + compressed.length > maxExtractedBytes) {
          throw new Error("扩展解压后体积不能超过 128 MB");
        }
        if (updateCrc32(compressed, 0) !== (entry.crc32 >>> 0)) {
          throw new Error("扩展压缩包校验失败或已损坏");
        }
        if (compressed.length > 0) {
          writeSync(fd, compressed);
        }
        writtenTotal += compressed.length;
      } else {
        const entryWritten = await inflateBoundedToFd(compressed, fd, {
          maxRemainingBytes: maxExtractedBytes - writtenTotal,
          expectedCrc32: entry.crc32,
          expectedSize: entry.uncompressedSize,
        });
        writtenTotal += entryWritten;
      }
    } catch (err) {
      if (err?.code === "EEXIST") {
        throw new Error("扩展压缩包包含重复文件路径");
      }
      throw err;
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {}
      }
    }
  }

  const found = findExtensionManifest(realDest);
  if (found.size > MAX_MANIFEST_BYTES) {
    throw new Error("manifest.json 文件过大");
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(found.path, "utf8"));
  } catch {
    throw new Error("manifest.json 不是有效的 UTF-8 JSON 文件");
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || !manifest.name || !manifest.version) {
    throw new Error("manifest.json 缺少有效的 name 或 version 字段");
  }
  assertSafeExtensionManifest(manifest);
  return {
    relative: found.rel === "." ? "." : found.rel.replace(/\\/g, "/"),
    name: String(manifest.name || "").slice(0, 120),
    version: String(manifest.version || "").slice(0, 40),
    description: String(manifest.description || "").slice(0, 300),
    permissions: (Array.isArray(manifest.permissions) ? manifest.permissions : [])
      .filter((p) => typeof p === "string")
      .slice(0, 40)
      .map((p) => p.slice(0, 100)),
    hostPermissions: (Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [])
      .filter((p) => typeof p === "string")
      .slice(0, 40)
      .map((p) => p.slice(0, 200)),
    key: typeof manifest.key === "string" ? manifest.key : "",
  };
}

function getExtensionsApi(ses) {
  if (ses?.extensions && typeof ses.extensions.loadExtension === "function") {
    return {
      load: (dir) => ses.extensions.loadExtension(dir, { allowFileAccess: false }),
      remove: (id) => ses.extensions.removeExtension(id),
      list: () => ses.extensions.getAllExtensions(),
    };
  }
  return {
    load: (dir) => ses.loadExtension(dir, { allowFileAccess: false }),
    remove: (id) => ses.removeExtension(id),
    list: () => ses.getAllExtensions(),
  };
}

export class HostExtensionsManager {
  constructor({ stateDir }) {
    this.root = join(stateDir, "extensions");
    this.records = new Map();
    this.pending = new Map();
    mkdirSync(join(this.root, "packages"), { recursive: true, mode: 0o700 });
    rmSync(join(this.root, "staging"), { recursive: true, force: true });
    mkdirSync(join(this.root, "staging"), { recursive: true, mode: 0o700 });
    this._loadRegistry();
  }

  _loadRegistry() {
    try {
      const regPath = join(this.root, "registry.json");
      if (!existsSync(regPath)) return;
      const list = JSON.parse(readFileSync(regPath, "utf8"));
      if (!Array.isArray(list)) return;
      for (const entry of list) {
        if (
          EXTENSION_ID_RE.test(entry.id) &&
          /^[a-f0-9-]{36}$/.test(entry.package) &&
          typeof entry.relative === "string" &&
          !isAbsolute(entry.relative) &&
          !entry.relative.includes("\\") &&
          !entry.relative.split("/").includes("..")
        ) {
          this.records.set(entry.id, entry);
        }
      }
    } catch {}
  }

  _persist() {
    const tmp = join(this.root, "registry.json.tmp");
    writeFileSync(tmp, JSON.stringify([...this.records.values()]), { mode: 0o600 });
    renameSync(tmp, join(this.root, "registry.json"));
  }

  _packagePath(entry) {
    const pkgRoot = resolve(join(this.root, "packages", entry.package));
    const resolved = resolve(join(pkgRoot, entry.relative || "."));
    if (resolved !== pkgRoot && !resolved.startsWith(`${pkgRoot}${sep}`)) {
      throw new Error("扩展目录路径越界");
    }
    return resolved;
  }

  _assertPackageManifestSafe(extDir) {
    const manifestPath = join(extDir, "manifest.json");
    if (!existsSync(manifestPath)) return;
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      throw new Error("manifest.json 不是有效的 UTF-8 JSON 文件");
    }
    assertSafeExtensionManifest(manifest);
  }

  async restoreForSession(ses) {
    if (!ses) return;
    const api = getExtensionsApi(ses);
    const loaded = new Map(api.list().map((ext) => [ext.id, ext]));
    for (const entry of this.records.values()) {
      if (!entry.enabled) continue;
      if (loaded.has(entry.id)) continue;
      try {
        const pkgPath = this._packagePath(entry);
        this._assertPackageManifestSafe(pkgPath);
        await api.load(pkgPath);
        entry.error = "";
      } catch (error) {
        entry.error = String(error?.message || "扩展未能加载，请检查扩展文件或重新安装").slice(0, 200);
      }
    }
  }

  async upload(stream) {
    if (this.pending.size >= 4) {
      throw new Error("请先安装或取消之前选择的扩展");
    }
    const token = randomUUID();
    const dir = join(this.root, "staging", token);
    const archive = `${dir}.zip`;
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > EXTENSION_UPLOAD_LIMIT) {
          throw new Error("扩展 ZIP 不能超过 32 MB");
        }
        chunks.push(buf);
      }
      writeFileSync(archive, Buffer.concat(chunks, size), { mode: 0o600 });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const entry = await extractExtensionZip(archive, dir);
      this.pending.set(token, { ...entry, directory: dir });
      return {
        session: token,
        name: entry.name,
        version: entry.version,
        description: entry.description,
        permissions: entry.permissions,
        hostPermissions: entry.hostPermissions,
      };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      const msg =
        error?.stderr?.trim()?.split("\n")?.at(-1)?.replace(/^ValueError:\s*/, "") ||
        error?.message ||
        "扩展包解压失败";
      throw new Error(msg);
    } finally {
      rmSync(archive, { force: true });
    }
  }

  async request(input = {}, activeSessions = []) {
    const mode = input.mode || "list";
    if (mode === "cancel" || mode === "install") {
      const entry = this.pending.get(input.session);
      if (!entry) throw new Error("扩展选择已过期，请重新选择 ZIP");
      if (mode === "cancel") {
        rmSync(entry.directory, { recursive: true, force: true });
        this.pending.delete(input.session);
        return { ok: true };
      }
      const packageId = input.session;
      const destDir = join(this.root, "packages", packageId);
      if (input.target && [...this.records.values()].some((item) => item.source === input.target)) {
        throw new Error("此本机扩展已经导入");
      }
      const extDir = resolve(join(destDir, entry.relative || "."));
      const expectedId = entry.key
        ? idForBuffer(Buffer.from(entry.key, "base64"))
        : idForBuffer(Buffer.from(extDir, "utf8"));
      if (this.records.has(expectedId)) {
        throw new Error("此扩展已经安装，请先移除原有版本");
      }
      renameSync(entry.directory, destDir);
      this.pending.delete(input.session);
      let loadedId = expectedId;
      try {
        if (input.enabled !== false && activeSessions.length > 0) {
          for (const ses of activeSessions) {
            const loaded = await getExtensionsApi(ses).load(extDir);
            if (loaded?.id) loadedId = loaded.id;
          }
        }
        const { directory: _dir, key: _key, ...meta } = entry;
        this.records.set(loadedId, {
          ...meta,
          id: loadedId,
          package: packageId,
          enabled: input.enabled !== false,
          ...(typeof input.target === "string" && /^[a-f0-9]{32}:[a-p]{32}$/.test(input.target)
            ? { source: input.target }
            : {}),
        });
        this._persist();
      } catch (error) {
        for (const ses of activeSessions) {
          try {
            getExtensionsApi(ses).remove(loadedId);
          } catch {}
        }
        rmSync(destDir, { recursive: true, force: true });
        throw error;
      }
      return this.request({ mode: "list" }, activeSessions);
    }

    if (!["list", "enable", "disable", "remove", "options"].includes(mode)) {
      throw new Error("扩展操作无效");
    }
    if (mode !== "list" && !EXTENSION_ID_RE.test(input.id || "")) {
      throw new Error("扩展标识无效");
    }

    const record = this.records.get(input.id);
    if (mode === "enable" && record) {
      const pkgPath = this._packagePath(record);
      this._assertPackageManifestSafe(pkgPath);
      for (const ses of activeSessions) {
        const api = getExtensionsApi(ses);
        if (!api.list().some((e) => e.id === record.id)) {
          await api.load(pkgPath);
        }
      }
      record.enabled = true;
      record.error = "";
      this._persist();
    } else if (mode === "disable" && record) {
      for (const ses of activeSessions) {
        try {
          getExtensionsApi(ses).remove(record.id);
        } catch {}
      }
      record.enabled = false;
      this._persist();
    } else if (mode === "remove") {
      if (!record) return { native: true, id: input.id };
      for (const ses of activeSessions) {
        try {
          getExtensionsApi(ses).remove(record.id);
        } catch {}
      }
      this.records.delete(record.id);
      this._persist();
      rmSync(join(this.root, "packages", record.package), { recursive: true, force: true });
    } else if (mode === "options") {
      for (const ses of activeSessions) {
        const found = getExtensionsApi(ses)
          .list()
          .find((e) => e.id === input.id);
        const optionsPage = found?.manifest?.options_page || found?.manifest?.options_ui?.page;
        if (optionsPage) {
          return { url: `chrome-extension://${found.id}/${optionsPage.replace(/^\//, "")}` };
        }
      }
      return { url: "" };
    }

    const byId = new Map();
    for (const ses of activeSessions) {
      for (const ext of getExtensionsApi(ses).list()) {
        const optionsPage = ext.manifest?.options_page || ext.manifest?.options_ui?.page || "";
        byId.set(ext.id, {
          id: ext.id,
          name: ext.name || ext.manifest?.name || ext.id,
          version: ext.version || ext.manifest?.version || "",
          description: ext.manifest?.description || "",
          enabled: true,
          managed: this.records.has(ext.id),
          optionsUrl: optionsPage
            ? `chrome-extension://${ext.id}/${optionsPage.replace(/^\//, "")}`
            : "",
        });
      }
    }
    for (const entry of this.records.values()) {
      if (!byId.has(entry.id)) {
        byId.set(entry.id, {
          id: entry.id,
          name: entry.name,
          version: entry.version,
          description: entry.description || "",
          enabled: false,
          managed: true,
          optionsUrl: "",
        });
      }
      if (entry.source) byId.get(entry.id).source = entry.source;
      if (entry.error) byId.get(entry.id).error = entry.error;
    }
    return { items: [...byId.values()] };
  }
}
