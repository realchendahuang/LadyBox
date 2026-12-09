import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

const runFile = promisify(execFile);
const EXTENSION_ID_RE = /^[a-p]{32}$/;
export const EXTENSION_UPLOAD_LIMIT = 32 << 20;
export const EXTENSION_EXTRACTED_LIMIT = 128 << 20;

function idForBuffer(buf) {
  return createHash("sha256")
    .update(buf)
    .digest("hex")
    .slice(0, 32)
    .replace(/./g, (ch) => String.fromCharCode(97 + Number.parseInt(ch, 16)));
}

/**
 * Extracts and validates a Chrome extension ZIP safely (anti zip-slip, streaming
 * bounded decompression against Zip Bombs, validates manifest.json).
 */
export async function extractExtensionZip(
  archivePath,
  destinationDir,
  { maxExtractedBytes = EXTENSION_EXTRACTED_LIMIT } = {},
) {
  const pyScript = `
import json, os, sys, zipfile
archive, dest = sys.argv[1], os.path.realpath(sys.argv[2])
max_total = int(sys.argv[3])
max_manifest = 1 * 1024 * 1024
chunk_size = 64 * 1024
written_total = 0
with zipfile.ZipFile(archive, "r") as zf:
    infos = zf.infolist()
    if len(infos) > 4000:
        raise ValueError("扩展包内文件数量过多")
    for info in infos:
        name = info.filename
        if not name or name.startswith("/") or "\\\\" in name or ".." in name.split("/"):
            raise ValueError("扩展压缩包包含非法路径")
        mode = (info.external_attr >> 16) & 0o170000
        if mode == 0o120000:
            raise ValueError("扩展压缩包不支持符号链接")
        # Fast-fail on obviously oversized header, but enforce actual decompressed byte count below.
        if info.file_size > max_total or written_total + info.file_size > max_total:
            raise ValueError("扩展解压后体积不能超过 128 MB")
        target = os.path.realpath(os.path.join(dest, name))
        if target != dest and not target.startswith(dest + os.sep):
            raise ValueError("扩展压缩包路径越界")
        if info.is_dir():
            os.makedirs(target, exist_ok=True)
        else:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with zf.open(info, "r") as src, open(target, "wb") as dst:
                while True:
                    remaining = max_total - written_total
                    chunk = src.read(min(chunk_size, remaining + 1))
                    if not chunk:
                        break
                    written_total += len(chunk)
                    if written_total > max_total:
                        raise ValueError("扩展解压后体积不能超过 128 MB")
                    dst.write(chunk)

candidates = []
for root, dirs, files in os.walk(dest):
    rel = os.path.relpath(root, dest)
    depth = 0 if rel == "." else rel.count(os.sep) + 1
    if depth > 2:
        dirs[:] = []
        continue
    if "manifest.json" in files:
        candidates.append((depth, rel, os.path.join(root, "manifest.json")))
if not candidates:
    raise ValueError("未找到 manifest.json，请确认上传的是有效的 Chrome 扩展 ZIP")
candidates.sort(key=lambda item: item[0])
_, rel, manifest_path = candidates[0]
if os.path.getsize(manifest_path) > max_manifest:
    raise ValueError("manifest.json 文件过大")
with open(manifest_path, "r", encoding="utf-8") as fh:
    manifest = json.load(fh)
if not isinstance(manifest, dict) or not manifest.get("name") or not manifest.get("version"):
    raise ValueError("manifest.json 缺少有效的 name 或 version 字段")
out = {
    "relative": "." if rel == "." else rel,
    "name": str(manifest.get("name", ""))[:120],
    "version": str(manifest.get("version", ""))[:40],
    "description": str(manifest.get("description", ""))[:300],
    "permissions": [str(p)[:100] for p in (manifest.get("permissions") or []) if isinstance(p, str)][:40],
    "hostPermissions": [str(p)[:200] for p in (manifest.get("host_permissions") or []) if isinstance(p, str)][:40],
    "key": manifest.get("key") if isinstance(manifest.get("key"), str) else "",
}
print(json.dumps(out))
`;
  const { stdout } = await runFile(
    "/usr/bin/python3",
    ["-c", pyScript, archivePath, destinationDir, String(maxExtractedBytes)],
    {
      maxBuffer: 1 << 20,
      timeout: 15000,
    },
  );
  return JSON.parse(stdout);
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
          entry.relative !== ".."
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
    return resolve(join(this.root, "packages", entry.package, entry.relative || "."));
  }

  async restoreForSession(ses) {
    if (!ses) return;
    const api = getExtensionsApi(ses);
    const loaded = new Map(api.list().map((ext) => [ext.id, ext]));
    for (const entry of this.records.values()) {
      if (!entry.enabled) continue;
      if (loaded.has(entry.id)) continue;
      try {
        await api.load(this._packagePath(entry));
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
      for (const ses of activeSessions) {
        const api = getExtensionsApi(ses);
        if (!api.list().some((e) => e.id === record.id)) {
          await api.load(this._packagePath(record));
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
