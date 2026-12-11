#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function readDefaultRepoVersion() {
  try {
    const versionPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "VERSION");
    const value = readFileSync(versionPath, "utf8").trim();
    if (value) return value;
  } catch {
    // Fall back when VERSION is unavailable outside the repository layout.
  }
  return "0.1.8";
}

const ARCH_MAP = {
  arm64: "aarch64",
  aarch64: "aarch64",
};

const VALID_GUEST_ARCHES = new Set(["aarch64"]);

export function parseSha512File(raw) {
  const token = String(raw || "").trim().split(/\s+/)[0] || "";
  const hex = token.startsWith("sha512:") ? token.slice(7) : token;
  if (!/^[0-9a-f]{128}$/i.test(hex)) {
    throw new Error(`Invalid SHA-512 digest: ${token}`);
  }
  return `sha512:${hex.toLowerCase()}`;
}

export function validateManifest(manifest, { requireImages = false } = {}) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Manifest must be a JSON object");
  }
  if (manifest.schema_version !== 1) {
    throw new Error(`Unsupported schema_version: ${manifest.schema_version}`);
  }
  for (const field of ["distro", "version", "base_build"]) {
    if (typeof manifest[field] !== "string" || !manifest[field].trim()) {
      throw new Error(`Manifest missing required string field: ${field}`);
    }
  }
  if (!Array.isArray(manifest.images)) {
    throw new Error("Manifest images must be an array");
  }
  if (requireImages && manifest.images.length === 0) {
    throw new Error("Manifest must contain at least one image entry");
  }
  const seen = new Set();
  for (let i = 0; i < manifest.images.length; i++) {
    const entry = manifest.images[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Manifest image entry at index ${i} must be an object`);
    }
    if (!VALID_GUEST_ARCHES.has(entry.arch)) {
      throw new Error(`Unsupported manifest image arch: ${entry.arch}`);
    }
    if (seen.has(entry.arch)) {
      throw new Error(`Duplicate manifest image arch: ${entry.arch}`);
    }
    seen.add(entry.arch);
    if (typeof entry.location !== "string" || !entry.location.startsWith("https://")) {
      throw new Error(`Prebaked image location must use https://: ${entry.location}`);
    }
    if (entry.parts !== undefined) {
      if (
        !Array.isArray(entry.parts) ||
        entry.parts.length === 0 ||
        entry.parts.some((part) => typeof part !== "string" || !part.startsWith("https://"))
      ) {
        throw new Error(`Prebaked image parts must be a non-empty array of https:// URLs`);
      }
    }
    if (
      entry.mirror_url !== undefined &&
      (typeof entry.mirror_url !== "string" || !entry.mirror_url.startsWith("https://"))
    ) {
      throw new Error(`Prebaked mirror URL must use https://: ${entry.mirror_url}`);
    }
    const normalizedDigest = parseSha512File(entry.digest);
    if (entry.digest !== normalizedDigest) {
      throw new Error(`Manifest digest must be canonical lowercase sha512:<hex>: ${entry.digest}`);
    }
    if (typeof entry.variant !== "string" || !entry.variant.trim()) {
      throw new Error(`Manifest image entry for ${entry.arch} missing variant`);
    }
    if (i > 0 && manifest.images[i - 1].arch.localeCompare(entry.arch) > 0) {
      throw new Error("Manifest images must be sorted by arch");
    }
  }
  return true;
}

export function buildUpdatedManifest(existing, options) {
  const next = {
    schema_version: 1,
    distro: existing.distro || "debian-13",
    version: options.version || existing.version || readDefaultRepoVersion(),
    base_build: options.baseBuild || existing.base_build || "20260712-2537",
    images: Array.isArray(existing.images) ? [...existing.images] : [],
  };

  for (const item of options.entries || []) {
    const guestArch = ARCH_MAP[item.arch];
    if (!guestArch) {
      throw new Error(`Unsupported image arch: ${item.arch}`);
    }
    if (!String(item.location || "").startsWith("https://")) {
      throw new Error(`Prebaked image location must use https://: ${item.location}`);
    }
    if (item.mirrorUrl && !String(item.mirrorUrl).startsWith("https://")) {
      throw new Error(`Prebaked mirror URL must use https://: ${item.mirrorUrl}`);
    }
    let parts;
    if (item.parts !== undefined) {
      if (
        !Array.isArray(item.parts) ||
        item.parts.length === 0 ||
        item.parts.some((part) => typeof part !== "string" || !part.startsWith("https://"))
      ) {
        throw new Error("Prebaked image parts must be a non-empty array of https:// URLs");
      }
      parts = [...item.parts];
    }
    const digest = parseSha512File(item.sha512);
    const entry = {
      arch: guestArch,
      location: item.location,
      ...(parts ? { parts } : {}),
      ...(item.mirrorUrl ? { mirror_url: item.mirrorUrl } : {}),
      digest,
      variant: item.variant || "ladybox-prebaked",
    };
    const idx = next.images.findIndex((x) => x.arch === guestArch);
    if (idx >= 0) {
      next.images[idx] = entry;
    } else {
      next.images.push(entry);
    }
  }
  next.images.sort((a, b) => a.arch.localeCompare(b.arch));
  return next;
}

export function checkManifestContent(rawText, options = {}) {
  const normalizedRaw = String(rawText || "").replace(/\r\n/g, "\n");
  const current = JSON.parse(normalizedRaw);
  validateManifest(current, { requireImages: Boolean(options.requireImages) });
  const expected = buildUpdatedManifest(current, options);
  validateManifest(expected, { requireImages: Boolean(options.requireImages) });
  const expectedText = JSON.stringify(expected, null, 2) + "\n";
  if (normalizedRaw !== expectedText) {
    throw new Error("Prebaked manifest is out of sync with expected canonical content");
  }
  return expected;
}

function parseCliArgs(argv) {
  const out = {
    manifest: "internal/vm/prebaked-debian-13.json",
    entries: [],
    check: false,
    requireImages: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") out.check = true;
    else if (arg === "--require-images") out.requireImages = true;
    else if (arg === "--manifest") out.manifest = argv[++i];
    else if (arg === "--version") out.version = argv[++i];
    else if (arg === "--base-build") out.baseBuild = argv[++i];
    else if (arg === "--entry") {
      // format: <arch>,<https-url>,<sha512-file-or-hex>[,<https-mirror-url>]
      const parts = (argv[++i] || "").split(",");
      if (parts.length < 3) {
        throw new Error("--entry requires <arch>,<https-url>,<sha512-file-or-hex>[,<mirror-url>]");
      }
      const [arch, location, shaSource, mirrorUrl] = parts;
      const shaRaw = /^[0-9a-f:]{128,135}$/i.test(shaSource)
        ? shaSource
        : readFileSync(resolve(shaSource), "utf8");
      out.entries.push({ arch, location, sha512: shaRaw, mirrorUrl });
    } else if (arg === "--parts") {
      if (out.entries.length === 0) {
        throw new Error("--parts must follow --entry");
      }
      const partList = (argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
      out.entries[out.entries.length - 1].parts = partList;
    } else if (arg === "--from-manifest") {
      const sourceManifest = JSON.parse(readFileSync(resolve(argv[++i]), "utf8"));
      validateManifest(sourceManifest, { requireImages: true });
      out.version = out.version || sourceManifest.version;
      out.baseBuild = out.baseBuild || sourceManifest.base_build;
      for (const img of sourceManifest.images) {
        out.entries.push({
          arch: img.arch,
          location: img.location,
          ...(img.parts ? { parts: img.parts } : {}),
          ...(img.mirror_url ? { mirrorUrl: img.mirror_url } : {}),
          sha512: img.digest,
          variant: img.variant,
        });
      }
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  const manifestPath = resolve(opts.manifest);
  const raw = readFileSync(manifestPath, "utf8");
  if (opts.check) {
    checkManifestContent(raw, opts);
  } else {
    const current = JSON.parse(raw);
    const updated = buildUpdatedManifest(current, opts);
    validateManifest(updated, { requireImages: opts.requireImages });
    writeFileSync(manifestPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
  }
}
