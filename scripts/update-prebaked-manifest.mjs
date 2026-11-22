#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ARCH_MAP = {
  amd64: "x86_64",
  x86_64: "x86_64",
  arm64: "aarch64",
  aarch64: "aarch64",
};

export function parseSha512File(raw) {
  const token = String(raw || "").trim().split(/\s+/)[0] || "";
  const hex = token.startsWith("sha512:") ? token.slice(7) : token;
  if (!/^[0-9a-f]{128}$/i.test(hex)) {
    throw new Error(`Invalid SHA-512 digest: ${token}`);
  }
  return `sha512:${hex.toLowerCase()}`;
}

export function buildUpdatedManifest(existing, options) {
  const next = {
    schema_version: 1,
    distro: existing.distro || "debian-13",
    version: options.version || existing.version || "0.1.8",
    base_build: options.baseBuild || existing.base_build || "20260712-2537",
    images: Array.isArray(existing.images) ? [...existing.images] : [],
  };

  for (const item of options.entries || []) {
    const limaArch = ARCH_MAP[item.arch];
    if (!limaArch) {
      throw new Error(`Unsupported image arch: ${item.arch}`);
    }
    if (!String(item.location || "").startsWith("https://")) {
      throw new Error(`Prebaked image location must use https://: ${item.location}`);
    }
    if (item.mirrorUrl && !String(item.mirrorUrl).startsWith("https://")) {
      throw new Error(`Prebaked mirror URL must use https://: ${item.mirrorUrl}`);
    }
    const digest = parseSha512File(item.sha512);
    const entry = {
      arch: limaArch,
      location: item.location,
      ...(item.mirrorUrl ? { mirror_url: item.mirrorUrl } : {}),
      digest,
      variant: item.variant || "ladybox-prebaked",
    };
    const idx = next.images.findIndex((x) => x.arch === limaArch);
    if (idx >= 0) {
      next.images[idx] = entry;
    } else {
      next.images.push(entry);
    }
  }
  next.images.sort((a, b) => a.arch.localeCompare(b.arch));
  return next;
}

function parseCliArgs(argv) {
  const out = { manifest: "internal/vm/prebaked-debian-13.json", entries: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--manifest") out.manifest = argv[++i];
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
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseCliArgs(process.argv.slice(2));
  const manifestPath = resolve(opts.manifest);
  const current = JSON.parse(readFileSync(manifestPath, "utf8"));
  const updated = buildUpdatedManifest(current, opts);
  writeFileSync(manifestPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
}
