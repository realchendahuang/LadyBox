import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareSemverTags,
  isPrerelease,
  releaseAssets,
  checksumFor,
  releaseMetadata,
  platformMetadata,
  resolvePlatforms,
  selectPublicRelease,
  sortReleases,
  request,
  publicManifestRelease,
} from "./sync-release.mjs";

const hash = "a".repeat(64);

function fixture(version = "0.2.0-alpha.10") {
  const tag = `v${version}`;
  return {
    tag_name: tag,
    draft: false,
    prerelease: version.includes("-"),
    assets: [
      `LadyBox-${version}-macos-arm64.dmg`,
      "SHA256SUMS",
      "mihomo-v1.19.33-source.tar.gz",
    ].map((name) => ({
      name,
      state: "uploaded",
      size: 100,
      digest: `sha256:${hash}`,
      browser_download_url: `https://github.com/realchendahuang/LadyBox/releases/download/${tag}/${name}`,
    })),
  };
}

const sums = (release) =>
  release.assets
    .filter((asset) => asset.name !== "SHA256SUMS")
    .map((asset) => `${hash}  ${asset.name}\n`)
    .join("");

test("exhausted version API falls back to anonymous public manifest and attachment checks", async () => {
  const calls = [];
  const tag = "v0.2.0";
  const manifest = `${"a".repeat(64)}  LadyBox-0.2.0-macos-arm64.dmg\n${"b".repeat(64)}  mihomo-v1.19.33-source.tar.gz\n`;
  const fetchImpl = async (url, options) => {
    calls.push({ url, ...options });
    assert.equal(options.headers.Authorization, undefined);
    if (url.startsWith("https://api.github.com/"))
      return new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    if (url.endsWith("/SHA256SUMS")) return new Response(manifest);
    assert.equal(options.method, "HEAD");
    return new Response("", { headers: { "content-length": "100" } });
  };
  const response = await request(
    `https://api.github.com/repos/realchendahuang/LadyBox/releases/tags/${tag}`,
    1000,
    { fetchImpl },
  );
  assert.equal(releaseAssets(await response.json()).version, "0.2.0");
  assert.equal(calls.length, 4);
});

test("ordinary API errors, unversioned lists and other origins do not use a fallback", async () => {
  for (const [url, status, headers] of [
    ["https://api.github.com/repos/realchendahuang/LadyBox/releases/tags/v0.2.0", 404, {}],
    ["https://api.github.com/repos/realchendahuang/LadyBox/releases/tags/v0.2.0", 403, {}],
    [
      "https://api.github.com/repos/realchendahuang/LadyBox/releases",
      403,
      { "x-ratelimit-remaining": "0" },
    ],
    [
      "https://github.com/realchendahuang/LadyBox/releases/download/v0.2.0/SHA256SUMS",
      403,
      { "x-ratelimit-remaining": "0" },
    ],
    [
      "https://example.test/repos/realchendahuang/LadyBox/releases",
      403,
      { "x-ratelimit-remaining": "0" },
    ],
  ]) {
    let count = 0;
    await assert.rejects(
      request(url, 1000, {
        fetchImpl: async (_url, options) => {
          count++;
          assert.equal(options.headers.Authorization, undefined);
          return new Response("", { status, headers });
        },
      }),
    );
    assert.equal(count, 1);
  }
});

test("manifest fallback rejects missing bytes, duplicate digests, traversal, wrong versions and non-macOS assets", async () => {
  const valid = `${"a".repeat(64)}  LadyBox-0.2.0-macos-arm64.dmg\n${"b".repeat(64)}  mihomo-v1.19.33-source.tar.gz\n`;
  for (const [text, missing] of [
    [valid, true],
    [valid + valid, false],
    [valid.replace("LadyBox-", "../LadyBox-"), false],
    [valid.replace("0.2.0-macos", "0.1.0-macos"), false],
    [`${valid}${"c".repeat(64)}  LadyBox-0.2.0-windows-amd64-setup.exe\n`, false],
    [`${valid}${"c".repeat(64)}  LadyBox-0.2.0-linux-amd64.deb\n`, false],
    ["", false],
  ]) {
    await assert.rejects(
      publicManifestRelease("v0.2.0", async (url) => {
        if (url.endsWith("/SHA256SUMS")) return new Response(text);
        return new Response("", {
          status: missing ? 404 : 200,
          headers: { "content-length": "100" },
        });
      }),
    );
  }
});

test("accept complete Alpha release; reject drafts, incomplete uploads and cross-version assets", () => {
  assert.equal(releaseAssets(fixture()).version, "0.2.0-alpha.10");
  for (const mutate of [
    (r) => {
      r.draft = true;
    },
    (r) => {
      r.assets.pop();
    },
    (r) => {
      r.assets[0].state = "new";
    },
    (r) => {
      r.assets[0].size = 0;
    },
    (r) => {
      r.assets[0].size = 512 * 1024 * 1024 + 1;
    },
    (r) => {
      r.assets[0].browser_download_url = r.assets[0].browser_download_url.replace(
        "/v0.2.0-alpha.10/",
        "/v0.1.0/",
      );
    },
  ]) {
    const release = fixture();
    mutate(release);
    assert.throws(() => releaseAssets(release));
  }
});

test("checksum must uniquely match the archive and GitHub digest", () => {
  const archive = fixture().assets[0];
  const line = `${hash}  ${archive.name}\n`;
  assert.equal(checksumFor(line, archive), hash);
  for (const text of [
    "",
    line + line,
    `${"b".repeat(64)}  ${archive.name}`,
    `${hash}  another.dmg`,
  ]) {
    assert.throws(() => checksumFor(text, archive));
  }
});

test("releaseMetadata emits verified Apple Silicon macOS release fields only", () => {
  const mac = fixture();
  assert.deepEqual(releaseMetadata(mac, sums(mac)), {
    version: "0.2.0-alpha.10",
    releaseURL: "https://github.com/realchendahuang/LadyBox/releases/tag/v0.2.0-alpha.10",
    downloadURL: mac.assets[0].browser_download_url,
  });
});

test("drafts, invalid assets, missing checksums and failed manifests fall back to older verified macOS release", async () => {
  const older = fixture("0.2.0");
  for (const mutate of [
    (r) => {
      r.draft = true;
    },
    (r) => {
      r.assets[0].state = "new";
    },
    (r) => {
      r.assets[0].browser_download_url = older.assets[0].browser_download_url;
    },
    (r) => {
      r.assets.push({ ...r.assets[0] });
    },
    (r) => {
      r.assets[0].digest = `sha256:${"b".repeat(64)}`;
    },
    (r) => {
      r.assets.pop();
    },
  ]) {
    const invalid = fixture("0.3.0");
    mutate(invalid);
    const platforms = await resolvePlatforms([invalid, older], async (release) => sums(release));
    assert.deepEqual(platforms, platformMetadata(older, sums(older)));
    assert.equal(platforms.macos.version, "0.2.0");
  }
  for (const fail of [false, true]) {
    const latest = fixture("0.3.0");
    const platforms = await resolvePlatforms([latest, older], async (release) => {
      if (release === latest) {
        if (fail) throw new Error("manifest unavailable");
        return "";
      }
      return sums(release);
    });
    assert.equal(platforms.macos.version, "0.2.0");
  }
});

test("website CLI discovers paginated releases, verifies downloads and writes macOS release metadata", () => {
  const directory = mkdtempSync(join(tmpdir(), "cage-macos-sync-"));
  const latest = fixture("0.3.0");
  latest.published_at = "2026-11-14T00:00:00Z";
  const older = fixture("0.2.0");
  older.published_at = "2026-11-13T00:00:00Z";
  const payloads = {};
  for (const release of [latest, older]) {
    for (const asset of release.assets.filter((item) => item.name !== "SHA256SUMS")) {
      const bytes = Buffer.from(`fixture bytes for ${release.tag_name}/${asset.name}\n`);
      asset.size = bytes.length;
      asset.digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      payloads[asset.browser_download_url] = bytes.toString("base64");
    }
    const text = release.assets
      .filter((item) => item.name !== "SHA256SUMS")
      .map((item) => `${item.digest.slice(7)}  ${item.name}\n`)
      .join("");
    const checksums = release.assets.find((item) => item.name === "SHA256SUMS");
    checksums.size = Buffer.byteLength(text);
    payloads[checksums.browser_download_url] = Buffer.from(text).toString("base64");
  }
  const mock = join(directory, "fetch-fixture.mjs");
  writeFileSync(
    mock,
    `
    const releases = ${JSON.stringify([latest, older])};
    const payloads = ${JSON.stringify(payloads)};
    globalThis.fetch = async (url, options) => {
      if (options.headers.Authorization) throw new Error('Public download used authentication');
      if (url.endsWith('releases?per_page=100')) return new Response(JSON.stringify([releases[0]]), { headers: { link: '<https://api.github.com/repos/realchendahuang/LadyBox/releases?page=2>; rel="next"' } });
      if (url.endsWith('releases?page=2')) return new Response(JSON.stringify([releases[1]]));
      for (const release of releases) {
        if (url.endsWith('/tags/' + release.tag_name)) return new Response(JSON.stringify(release));
      }
      if (payloads[url]) return new Response(Buffer.from(payloads[url], 'base64'));
      throw new Error('Unexpected request: ' + url);
    };
  `,
  );
  try {
    for (const tag of [undefined, latest.tag_name, older.tag_name]) {
      const output = join(directory, "release.json");
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          mock,
          fileURLToPath(new URL("./sync-release.mjs", import.meta.url)),
          "--output",
          output,
          ...(tag ? ["--tag", tag] : []),
        ],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      const metadata = JSON.parse(readFileSync(output, "utf8"));
      assert.deepEqual(Object.keys(metadata.platforms), ["macos"]);
      assert.equal(metadata.platforms.macos.version, tag === older.tag_name ? "0.2.0" : "0.3.0");
    }

    const output = join(directory, "archived-release.json");
    const downloads = join(directory, "downloads");
    const archived = spawnSync(
      process.execPath,
      [
        "--import",
        mock,
        fileURLToPath(new URL("./sync-release.mjs", import.meta.url)),
        "--tag",
        latest.tag_name,
        "--output",
        output,
        "--archive-directory",
        downloads,
      ],
      { encoding: "utf8" },
    );
    assert.equal(archived.status, 0, archived.stderr);
    const dmg = latest.assets[0];
    assert.deepEqual(
      readFileSync(join(downloads, dmg.name)),
      Buffer.from(payloads[dmg.browser_download_url], "base64"),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("website CLI --tag succeeds under API 403 rate limit without requesting /releases list", () => {
  const directory = mkdtempSync(join(tmpdir(), "cage-macos-sync-ratelimit-"));
  const target = fixture("0.3.1");
  const payloads = {};
  for (const asset of target.assets.filter((item) => item.name !== "SHA256SUMS")) {
    const bytes = Buffer.from(`rate-limited fixture for ${asset.name}\n`);
    asset.size = bytes.length;
    asset.digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    payloads[asset.browser_download_url] = bytes.toString("base64");
  }
  const text = target.assets
    .filter((item) => item.name !== "SHA256SUMS")
    .map((item) => `${item.digest.slice(7)}  ${item.name}\n`)
    .join("");
  const checksums = target.assets.find((item) => item.name === "SHA256SUMS");
  checksums.size = Buffer.byteLength(text);
  payloads[checksums.browser_download_url] = Buffer.from(text).toString("base64");

  const mock = join(directory, "fetch-ratelimit.mjs");
  writeFileSync(
    mock,
    `
    const payloads = ${JSON.stringify(payloads)};
    globalThis.fetch = async (url, options = {}) => {
      if (options.headers?.Authorization) throw new Error("Public download used authentication");
      if (String(url).includes("/releases?")) {
        throw new Error("Unexpected /releases list request when --tag is specified: " + url);
      }
      if (String(url).startsWith("https://api.github.com/")) {
        return new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
      }
      if (payloads[url]) {
        const bytes = Buffer.from(payloads[url], "base64");
        if (options.method === "HEAD") {
          return new Response("", { headers: { "content-length": String(bytes.length) } });
        }
        return new Response(bytes);
      }
      throw new Error("Unexpected request: " + url);
    };
  `,
  );
  try {
    const output = join(directory, "release.json");
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        mock,
        fileURLToPath(new URL("./sync-release.mjs", import.meta.url)),
        "--tag",
        target.tag_name,
        "--output",
        output,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const metadata = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(metadata.version, "0.3.1");
    assert.equal(metadata.platforms.macos.version, "0.3.1");
    assert.equal(metadata.platforms.macos.downloadURL, target.assets[0].browser_download_url);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("automatic website release selection prefers stable over newer prerelease while explicit --tag still allows prerelease", async () => {
  const rc = fixture("0.3.1-rc.1");
  rc.published_at = "2026-11-15T00:00:00Z";
  const stable = fixture("0.3.0");
  stable.published_at = "2026-11-14T00:00:00Z";

  assert.equal(isPrerelease(rc), true);
  assert.equal(isPrerelease(stable), false);
  assert.equal(selectPublicRelease([rc, stable])?.tag_name, "v0.3.0");
  assert.equal(selectPublicRelease([rc])?.tag_name, "v0.3.1-rc.1");

  const stableOnlyPlatforms = await resolvePlatforms([rc, stable], async (r) => sums(r), {
    includePrerelease: false,
  });
  assert.equal(stableOnlyPlatforms.macos.version, "0.3.0");

  const includePrePlatforms = await resolvePlatforms([rc, stable], async (r) => sums(r), {
    includePrerelease: true,
  });
  assert.equal(includePrePlatforms.macos.version, "0.3.1-rc.1");

  const directory = mkdtempSync(join(tmpdir(), "cage-macos-sync-pre-"));
  const payloads = {};
  for (const release of [rc, stable]) {
    for (const asset of release.assets.filter((item) => item.name !== "SHA256SUMS")) {
      const bytes = Buffer.from(`fixture bytes for ${release.tag_name}/${asset.name}\n`);
      asset.size = bytes.length;
      asset.digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      payloads[asset.browser_download_url] = bytes.toString("base64");
    }
    const text = release.assets
      .filter((item) => item.name !== "SHA256SUMS")
      .map((item) => `${item.digest.slice(7)}  ${item.name}\n`)
      .join("");
    const checksums = release.assets.find((item) => item.name === "SHA256SUMS");
    checksums.size = Buffer.byteLength(text);
    payloads[checksums.browser_download_url] = Buffer.from(text).toString("base64");
  }
  const mock = join(directory, "fetch-pre.mjs");
  writeFileSync(
    mock,
    `
    const releases = ${JSON.stringify([rc, stable])};
    const payloads = ${JSON.stringify(payloads)};
    globalThis.fetch = async (url) => {
      if (url.endsWith('releases?per_page=100')) return new Response(JSON.stringify(releases));
      for (const release of releases) {
        if (url.endsWith('/tags/' + release.tag_name)) return new Response(JSON.stringify(release));
      }
      if (payloads[url]) return new Response(Buffer.from(payloads[url], 'base64'));
      throw new Error('Unexpected request: ' + url);
    };
  `,
  );
  try {
    const autoOut = join(directory, "auto.json");
    const autoRes = spawnSync(
      process.execPath,
      [
        "--import",
        mock,
        fileURLToPath(new URL("./sync-release.mjs", import.meta.url)),
        "--output",
        autoOut,
      ],
      { encoding: "utf8" },
    );
    assert.equal(autoRes.status, 0, autoRes.stderr);
    const autoMeta = JSON.parse(readFileSync(autoOut, "utf8"));
    assert.equal(autoMeta.version, "0.3.0");
    assert.equal(autoMeta.platforms.macos.version, "0.3.0");

    const explicitOut = join(directory, "explicit.json");
    const explicitRes = spawnSync(
      process.execPath,
      [
        "--import",
        mock,
        fileURLToPath(new URL("./sync-release.mjs", import.meta.url)),
        "--tag",
        rc.tag_name,
        "--output",
        explicitOut,
      ],
      { encoding: "utf8" },
    );
    assert.equal(explicitRes.status, 0, explicitRes.stderr);
    const explicitMeta = JSON.parse(readFileSync(explicitOut, "utf8"));
    assert.equal(explicitMeta.version, "0.3.1-rc.1");
    assert.equal(explicitMeta.platforms.macos.version, "0.3.1-rc.1");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("release sorting orders by canonical SemVer descending with timestamp tiebreaker and NaN guard", () => {
  assert.ok(compareSemverTags("v0.2.0", "v0.1.10") > 0);
  assert.ok(compareSemverTags("v0.2.0", "v0.2.0-rc.1") > 0);
  assert.ok(compareSemverTags("v0.2.0-alpha.10", "v0.2.0-alpha.2") > 0);
  assert.ok(compareSemverTags("v0.2.0-beta.1", "v0.2.0-alpha.99") > 0);
  assert.ok(compareSemverTags("v0.2.0-rc.1", "v0.2.0-1") > 0);
  assert.ok(compareSemverTags("v0.2.0-rc.1.1", "v0.2.0-rc.1") > 0);
  assert.ok(compareSemverTags("v0.1.0", "guest-image-v0.1.9") > 0);

  const backport = fixture("0.1.10");
  backport.published_at = "2026-12-20T00:00:00Z";
  const newerStable = fixture("0.2.0");
  newerStable.published_at = "2026-12-10T00:00:00Z";
  const missingTimestamp = fixture("0.1.9");
  missingTimestamp.published_at = undefined;
  missingTimestamp.created_at = "not-a-date";
  const nonSemver = {
    tag_name: "guest-image-v0.1.9",
    published_at: "2026-12-25T00:00:00Z",
    draft: false,
    prerelease: false,
    assets: [],
  };

  const ordered = sortReleases([nonSemver, missingTimestamp, backport, newerStable]);
  assert.deepEqual(
    ordered.map((r) => r.tag_name),
    ["v0.2.0", "v0.1.10", "v0.1.9", "guest-image-v0.1.9"],
  );
  // Higher SemVer wins over a newer published_at backport.
  assert.equal(selectPublicRelease([backport, newerStable])?.tag_name, "v0.2.0");

  // Same SemVer tag falls back cleanly to timestamp tiebreaker without NaN corruption.
  const newerCopy = { ...fixture("0.2.0"), published_at: "2026-12-12T00:00:00Z" };
  const olderCopy = { ...fixture("0.2.0"), published_at: "invalid" };
  assert.equal(sortReleases([olderCopy, newerCopy])[0], newerCopy);
});
