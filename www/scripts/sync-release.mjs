// Public downloads and metadata stay anonymous, including the manifest fallback.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const repository = "realchendahuang/LadyBox";
const repoURL = `https://github.com/${repository}`;
const apiURL = `https://api.github.com/repos/${repository}/releases`;
// Matches scripts/prepare-release-assets.mjs (512 MiB compressed DMG release gate,
// deliberately stricter than Electron/Swift 1 GiB unpacked .app and Go catalog.MaxArchive 2 GiB
// so published builds up to 0.1.8-rc can still self-update in place).
const maxReleaseAssetBytes = 512 * 1024 * 1024;
const sourceArchive = (name) => /^mihomo-v[\d.]+-source\.tar\.gz$/.test(name);
const canonicalSemverTag =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

export const isPrerelease = (release) =>
  Boolean(release?.prerelease) || String(release?.tag_name || "").includes("-");

function parseSemverTag(tag) {
  const match = canonicalSemverTag.exec(String(tag || ""));
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function comparePrereleaseIdentifiers(a, b) {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) {
    const diff = BigInt(a) - BigInt(b);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  }
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSemverTags(aTag, bTag) {
  const a = parseSemverTag(aTag);
  const b = parseSemverTag(bTag);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  for (const field of ["major", "minor", "patch"]) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const limit = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < limit; i++) {
    const cmp = comparePrereleaseIdentifiers(a.prerelease[i], b.prerelease[i]);
    if (cmp !== 0) return cmp;
  }
  return a.prerelease.length - b.prerelease.length;
}

function releaseTimestamp(release) {
  const raw = release?.published_at || release?.created_at || "";
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sortReleases(releases) {
  return [...releases].sort((a, b) => {
    const semverDiff = compareSemverTags(b?.tag_name, a?.tag_name);
    if (semverDiff !== 0) return semverDiff;
    return releaseTimestamp(b) - releaseTimestamp(a);
  });
}

export async function request(url, timeout = 180_000, { fetchImpl = fetch } = {}) {
  const target = new URL(url);
  const metadata =
    target.origin === "https://api.github.com" &&
    (target.pathname === `/repos/${repository}/releases` ||
      target.pathname.startsWith(`/repos/${repository}/releases/`));
  const options = {
    headers: {
      "User-Agent": "LadyBox-Release-Verification",
      Accept: metadata ? "application/vnd.github+json" : "application/octet-stream",
    },
    signal: AbortSignal.timeout(timeout),
  };
  let response = await fetchImpl(url, options);
  if (
    metadata &&
    response.status === 403 &&
    response.headers.get("x-ratelimit-remaining") === "0"
  ) {
    const tag = target.pathname.match(
      /^\/repos\/realchendahuang\/LadyBox\/releases\/tags\/(v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/,
    )?.[1];
    if (tag) {
      await response.body?.cancel();
      console.warn(
        "Anonymous GitHub API is rate limited; reading the requested version from its public checksum manifest.",
      );
      return new Response(JSON.stringify(await publicManifestRelease(tag, fetchImpl)));
    }
  }
  if (!response.ok)
    throw new Error(`Public download failed: HTTP ${response.status} (${new URL(url).pathname})`);
  return response;
}

export async function publicManifestRelease(tag, fetchImpl = fetch) {
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag))
    throw new Error("Invalid public release tag");
  const base = `${repoURL}/releases/download/${tag}/`;
  const manifest = await request(`${base}SHA256SUMS`, 180_000, { fetchImpl });
  const text = await manifest.text();
  if (!text.length || Buffer.byteLength(text) > 65536)
    throw new Error("Invalid public checksum manifest size");
  const names = new Map();
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    const match = /^([a-f0-9]{64}) [ *]([A-Za-z0-9][A-Za-z0-9._-]*)$/i.exec(line);
    if (!match || names.has(match[2]))
      throw new Error("Invalid or duplicate public checksum entry");
    names.set(match[2], match[1].toLowerCase());
  }
  const version = tag.slice(1);
  const allowed = (name) => name === `LadyBox-${version}-macos-arm64.dmg` || sourceArchive(name);
  if ([...names.keys()].some((name) => !allowed(name)))
    throw new Error("Unexpected public release asset");
  const assets = [
    {
      name: "SHA256SUMS",
      state: "uploaded",
      size: Buffer.byteLength(text),
      browser_download_url: `${base}SHA256SUMS`,
    },
  ];
  for (const [name, digest] of names) {
    const response = await fetchImpl(`${base}${name}`, {
      method: "HEAD",
      headers: { "User-Agent": "LadyBox-Release-Verification" },
      signal: AbortSignal.timeout(180_000),
    });
    const size = Number(response.headers.get("content-length"));
    if (!response.ok || !Number.isSafeInteger(size) || size <= 0 || size > maxReleaseAssetBytes)
      throw new Error(`Missing or incomplete public asset: ${name}`);
    assets.push({
      name,
      state: "uploaded",
      size,
      digest: `sha256:${digest}`,
      browser_download_url: `${base}${name}`,
    });
  }
  const release = { tag_name: tag, draft: false, prerelease: version.includes("-"), assets };
  releaseAssets(release);
  return release;
}

export function releaseAssets(release) {
  if (release.draft || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(release.tag_name)) {
    throw new Error("Expected a published LadyBox version tag");
  }
  const version = release.tag_name.slice(1);
  const names = [`LadyBox-${version}-macos-arm64.dmg`, "SHA256SUMS"];
  const assets = names.map((name) => release.assets.find((asset) => asset.name === name));
  const source = release.assets.find((asset) => sourceArchive(asset.name));
  assets.push(source);
  for (const asset of assets) {
    if (
      !asset ||
      asset.state !== "uploaded" ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      asset.size > maxReleaseAssetBytes
    ) {
      throw new Error(
        `Release ${release.tag_name} is missing a complete DMG, checksum file, or Mihomo source`,
      );
    }
    if (
      asset.browser_download_url !==
      `${repoURL}/releases/download/${release.tag_name}/${asset.name}`
    ) {
      throw new Error("Release asset is outside the expected repository and tag");
    }
  }
  if (assets[1].size > 64 * 1024) throw new Error("Checksum file is too large");
  return {
    version,
    archive: assets[0],
    checksums: assets[1],
    source,
  };
}

function optionalAsset(release, name) {
  const matches = release.assets.filter((asset) => asset.name === name);
  const asset = matches.length === 1 ? matches[0] : undefined;
  return asset &&
    asset.state === "uploaded" &&
    Number.isSafeInteger(asset.size) &&
    asset.size > 0 &&
    asset.size <= maxReleaseAssetBytes &&
    asset.browser_download_url === `${repoURL}/releases/download/${release.tag_name}/${name}`
    ? asset
    : undefined;
}

export function checksumFor(text, asset) {
  const entries = text
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length === 2 && fields[1].replace(/^\*/, "") === asset.name);
  if (entries.length !== 1 || !/^[a-f0-9]{64}$/i.test(entries[0][0]))
    throw new Error(`Missing or duplicate SHA-256 for ${asset.name}`);
  const digest = entries[0][0].toLowerCase();
  if (asset.digest && asset.digest.toLowerCase() !== `sha256:${digest}`)
    throw new Error(`GitHub digest disagrees with SHA256SUMS for ${asset.name}`);
  return digest;
}

export function releaseMetadata(release, text) {
  const { version, archive, source } = releaseAssets(release);
  checksumFor(text, archive);
  checksumFor(text, source);
  return {
    version,
    releaseURL: `${repoURL}/releases/tag/v${version}`,
    downloadURL: archive.browser_download_url,
  };
}

export function platformMetadata(release, text) {
  if (release.draft || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(release.tag_name)) return {};
  const version = release.tag_name.slice(1);
  const releaseURL = `${repoURL}/releases/tag/${release.tag_name}`;
  const asset = optionalAsset(release, `LadyBox-${version}-macos-arm64.dmg`);
  const source = release.assets.find((item) => sourceArchive(item.name));
  if (!asset || !source || !optionalAsset(release, source.name)) return {};
  try {
    checksumFor(text, asset);
    checksumFor(text, source);
    return {
      macos: {
        version,
        releaseURL,
        downloadURL: asset.browser_download_url,
      },
    };
  } catch {
    return {};
  }
}

export async function resolvePlatforms(
  releases,
  readChecksums = checksumText,
  { includePrerelease = true } = {},
) {
  for (const release of releases) {
    if (release.draft || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(release.tag_name)) continue;
    if (!includePrerelease && isPrerelease(release)) continue;
    const version = release.tag_name.slice(1);
    if (!optionalAsset(release, `LadyBox-${version}-macos-arm64.dmg`)) continue;
    try {
      const available = platformMetadata(release, await readChecksums(release));
      if (available.macos) return available;
    } catch (error) {
      console.warn(`Skipping unavailable macOS package in ${release.tag_name}: ${error.message}`);
    }
  }
  return {};
}

function hasCompleteReleaseAssets(item) {
  try {
    releaseAssets(item);
    return true;
  } catch {
    return false;
  }
}

export function selectPublicRelease(releases) {
  const ordered = sortReleases(releases);
  return (
    ordered.find((item) => !isPrerelease(item) && hasCompleteReleaseAssets(item)) ||
    ordered.find((item) => hasCompleteReleaseAssets(item))
  );
}

async function publishedReleases() {
  const releases = [];
  let url = `${apiURL}?per_page=100`;
  while (url) {
    const response = await request(url);
    releases.push(...(await response.json()));
    url = response.headers.get("link")?.match(/<([^>]+)>; rel="next"/)?.[1];
  }
  return sortReleases(releases);
}

async function checksumText(release) {
  const asset = optionalAsset(release, "SHA256SUMS");
  if (!asset || asset.size > 64 * 1024) throw new Error("Missing complete checksum file");
  const text = await (await request(asset.browser_download_url)).text();
  if (Buffer.byteLength(text) !== asset.size)
    throw new Error("Checksum file size differs from GitHub metadata");
  return text;
}

async function download(asset, digest, directory) {
  await mkdir(directory, { recursive: true });
  const path = join(directory, asset.name);
  const response = await request(asset.browser_download_url, 15 * 60 * 1000);
  const hash = createHash("sha256");
  let size = 0;
  try {
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, encoding, callback) {
          size += chunk.length;
          if (size > asset.size)
            return callback(new Error("Release asset exceeds its declared size"));
          hash.update(chunk);
          callback(null, chunk);
        },
      }),
      createWriteStream(`${path}.part`, { flags: "wx" }),
    );
    if (size !== asset.size || hash.digest("hex") !== digest)
      throw new Error(`Downloaded bytes do not match SHA256SUMS: ${asset.name}`);
    const { rename } = await import("node:fs/promises");
    await rename(`${path}.part`, path);
  } finally {
    await rm(`${path}.part`, { force: true });
  }
  console.log(`Verified public download: ${asset.name} (${size} bytes)`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      tag: { type: "string" },
      output: { type: "string", default: "www/src/data/release.json" },
      "archive-directory": { type: "string" },
    },
  });
  let release;
  let releases;
  if (values.tag) {
    release = await (await request(`${apiURL}/tags/${encodeURIComponent(values.tag)}`)).json();
    // LadyBox publishes Apple Silicon macOS assets together on the requested tag;
    // avoid an extra unauthenticated /releases?per_page=100 listing that can hit 403 rate limits.
    releases = [release];
  } else {
    releases = await publishedReleases();
    release = selectPublicRelease(releases);
    if (!release) throw new Error("No complete public LadyBox release is available");
  }
  const { version, archive, source } = releaseAssets(release);
  const text = await checksumText(release);
  const digest = checksumFor(text, archive);
  const sourceDigest = checksumFor(text, source);
  const metadata = releaseMetadata(release, text);
  metadata.platforms = await resolvePlatforms(
    releases,
    (item) => (item.tag_name === release.tag_name ? text : checksumText(item)),
    { includePrerelease: isPrerelease(release) },
  );
  if (values["archive-directory"]) {
    await download(archive, digest, values["archive-directory"]);
    await download(source, sourceDigest, values["archive-directory"]);
    await writeFile(join(values["archive-directory"], "SHA256SUMS"), text);
  }
  const output = resolve(values.output);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(metadata, null, 2)}\n`);
  console.log(`Website download: LadyBox ${version}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
