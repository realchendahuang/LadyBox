import test from "node:test";
import assert from "node:assert/strict";
import { buildUpdatedManifest, parseSha512File } from "./update-prebaked-manifest.mjs";

test("parseSha512File normalizes sha512sum output lines and rejects invalid hashes", () => {
  const hex = "a".repeat(128);
  assert.equal(parseSha512File(`${hex}  ladybox-debian-13-amd64.qcow2\n`), `sha512:${hex}`);
  assert.throws(() => parseSha512File("short-hash  image.qcow2"), /Invalid SHA-512/);
});

test("buildUpdatedManifest upserts amd64 and arm64 HTTPS entries sorted by arch", () => {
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
        arch: "amd64",
        location: "https://github.com/example/releases/download/v0.2.0/debian-amd64.qcow2",
        mirrorUrl: "https://mirror.example.com/debian-amd64.qcow2",
        sha512: "b".repeat(128),
      },
      {
        arch: "arm64",
        location: "https://github.com/example/releases/download/v0.2.0/debian-arm64.qcow2",
        sha512: "c".repeat(128),
      },
    ],
  });
  assert.equal(updated.version, "0.2.0");
  assert.equal(updated.images.length, 2);
  assert.equal(updated.images[0].arch, "aarch64");
  assert.equal(updated.images[1].arch, "x86_64");
  assert.equal(updated.images[1].mirror_url, "https://mirror.example.com/debian-amd64.qcow2");
  assert.throws(
    () =>
      buildUpdatedManifest(base, {
        entries: [{ arch: "amd64", location: "http://insecure.example.com/a.qcow2", sha512: "d".repeat(128) }],
      }),
    /must use https/,
  );
});
