import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildUpdatedManifest,
  checkManifestContent,
  parseSha512File,
  validateManifest,
} from "./update-prebaked-manifest.mjs";

const scriptPath = fileURLToPath(new URL("./update-prebaked-manifest.mjs", import.meta.url));

test("parseSha512File normalizes sha512sum output lines and rejects invalid hashes", () => {
  const hex = "a".repeat(128);
  assert.equal(parseSha512File(`${hex}  ladybox-debian-13-arm64.qcow2\n`), `sha512:${hex}`);
  assert.throws(() => parseSha512File("short-hash  image.qcow2"), /Invalid SHA-512/);
});

test("buildUpdatedManifest upserts arm64 HTTPS entries and rejects amd64/insecure URLs", () => {
  const base = {
    schema_version: 1,
    distro: "debian-13",
    version: "0.1.8",
    base_build: "20260712-2537",
    images: [],
  };
  const updated = buildUpdatedManifest(base, {
    version: "0.2.0",
    entries: [
      {
        arch: "arm64",
        location: "https://github.com/example/releases/download/v0.2.0/debian-arm64.qcow2",
        mirrorUrl: "https://mirror.example.com/debian-arm64.qcow2",
        sha512: "c".repeat(128),
      },
    ],
  });
  assert.equal(updated.version, "0.2.0");
  assert.equal(updated.images.length, 1);
  assert.equal(updated.images[0].arch, "aarch64");
  assert.equal(updated.images[0].mirror_url, "https://mirror.example.com/debian-arm64.qcow2");
  assert.throws(
    () =>
      buildUpdatedManifest(base, {
        entries: [{ arch: "amd64", location: "https://example.com/a.qcow2", sha512: "d".repeat(128) }],
      }),
    /Unsupported image arch/,
  );
  assert.throws(
    () =>
      buildUpdatedManifest(base, {
        entries: [{ arch: "arm64", location: "http://insecure.example.com/a.qcow2", sha512: "d".repeat(128) }],
      }),
    /must use https/,
  );
});

test("checkManifestContent validates canonical manifest and rejects drift or invalid entries", () => {
  const validObj = {
    schema_version: 1,
    distro: "debian-13",
    version: "0.2.0",
    base_build: "20260712-2537",
    images: [
      {
        arch: "aarch64",
        location: "https://github.com/example/releases/download/v0.2.0/debian-arm64.qcow2",
        digest: `sha512:${"c".repeat(128)}`,
        variant: "ladybox-prebaked",
      },
    ],
  };
  const canonical = JSON.stringify(validObj, null, 2) + "\n";
  assert.deepEqual(checkManifestContent(canonical, { requireImages: true }), validObj);

  // Version drift must fail
  assert.throws(() => checkManifestContent(canonical, { version: "0.2.1" }), /out of sync/);

  // Legacy x86_64 arch entry must fail
  assert.throws(
    () =>
      validateManifest({
        ...validObj,
        images: [{ ...validObj.images[0], arch: "x86_64" }],
      }),
    /Unsupported manifest image arch/,
  );

  // Empty images fails when requireImages is set, succeeds otherwise
  const emptyObj = { ...validObj, images: [] };
  const emptyCanonical = JSON.stringify(emptyObj, null, 2) + "\n";
  assert.equal(validateManifest(emptyObj), true);
  assert.throws(() => checkManifestContent(emptyCanonical, { requireImages: true }), /at least one image/);
  assert.deepEqual(checkManifestContent(emptyCanonical), emptyObj);

  // Non-HTTPS URL or invalid digest fails
  assert.throws(
    () =>
      validateManifest({
        ...validObj,
        images: [{ ...validObj.images[0], location: "http://example.com/a.qcow2" }],
      }),
    /must use https/,
  );
  assert.throws(
    () =>
      validateManifest({
        ...validObj,
        images: [{ ...validObj.images[0], digest: "sha512:not-hex" }],
      }),
    /Invalid SHA-512/,
  );

  const multipartObj = {
    ...validObj,
    images: [
      {
        arch: "aarch64",
        location: "https://github.com/example/releases/download/v0.2.0/debian-arm64.qcow2.part00",
        parts: [
          "https://github.com/example/releases/download/v0.2.0/debian-arm64.qcow2.part00",
          "https://github.com/example/releases/download/v0.2.0/debian-arm64.qcow2.part01",
        ],
        digest: `sha512:${"d".repeat(128)}`,
        variant: "ladybox-prebaked",
      },
    ],
  };
  assert.deepEqual(
    checkManifestContent(JSON.stringify(multipartObj, null, 2) + "\n", { requireImages: true }),
    multipartObj,
  );
  assert.throws(
    () =>
      validateManifest({
        ...multipartObj,
        images: [{ ...multipartObj.images[0], parts: ["http://insecure.example.com/part00"] }],
      }),
    /https:\/\/ URLs/,
  );
});

test("CLI --check exits 0 when manifest matches and exits non-zero without mutating on drift", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladybox-manifest-test-"));
  try {
    const manifestPath = join(dir, "prebaked-debian-13.json");
    const valid = {
      schema_version: 1,
      distro: "debian-13",
      version: "0.1.8",
      base_build: "20260712-2537",
      images: [
        {
          arch: "aarch64",
          location: "https://github.com/example/releases/download/v0.1.8/ladybox-debian-13-arm64.qcow2",
          digest: `sha512:${"a".repeat(128)}`,
          variant: "ladybox-prebaked",
        },
      ],
    };
    const originalText = JSON.stringify(valid, null, 2) + "\n";
    writeFileSync(manifestPath, originalText, "utf8");

    execFileSync(process.execPath, [scriptPath, "--check", "--require-images", "--manifest", manifestPath], {
      stdio: "pipe",
    });

    assert.throws(() => {
      execFileSync(
        process.execPath,
        [scriptPath, "--check", "--manifest", manifestPath, "--version", "9.9.9"],
        { stdio: "pipe" },
      );
    });
    // Ensure --check never modified the file on disk
    assert.equal(readFileSync(manifestPath, "utf8"), originalText);

    // Also verify the repository's committed manifest passes --check
    const repoManifest = resolve(scriptPath, "../../internal/vm/prebaked-debian-13.json");
    execFileSync(process.execPath, [scriptPath, "--check", "--manifest", repoManifest], {
      stdio: "pipe",
    });

    // Default version falls back dynamically to repository VERSION
    const repoVersion = readFileSync(resolve(scriptPath, "../../VERSION"), "utf8").trim();
    assert.equal(buildUpdatedManifest({}, {}).version, repoVersion);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
