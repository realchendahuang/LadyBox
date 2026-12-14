import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const pr = readFileSync(".github/workflows/pr-checks.yml", "utf8");
const ci = readFileSync(".github/workflows/ci.yml", "utf8");
const www = readFileSync(".github/workflows/www.yml", "utf8");
const loop = pr.match(
  /          while IFS= read -r -d '' path; do\n([\s\S]*?)          done < "\$RUNNER_TEMP\/pr-files"/,
)?.[1];
const ignores = [...ci.matchAll(/^      - '([^']+)'$/gm)].map((match) => match[1]);
const wwwPathsRaw = www.match(/^\s*paths:\s*\[([^\]]+)\]/m)?.[1] ?? "";
const wwwPaths = [...wwwPathsRaw.matchAll(/'([^']+)'/g)].map((match) => match[1]);

function prScope(paths) {
  assert.ok(loop, "PR path classification exists");
  const script = `platforms=false; website=false\nwhile IFS= read -r -d '' path; do\n${loop}\ndone\nprintf '%s %s' "$platforms" "$website"`;
  const result = spawnSync("bash", ["-c", script], {
    input: Buffer.from(paths.map((p) => `${p}\0`).join("")),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function matchesAny(patterns, path) {
  return patterns.some((pattern) => {
    const regex = pattern
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("[^/]*"),
      )
      .join(".*");
    return new RegExp(`^${regex}$`).test(path);
  });
}

function ignoredOnPush(path) {
  return matchesAny(ignores, path);
}

function triggersWebsiteOnPush(path) {
  return matchesAny(wwwPaths, path);
}

test("www.yml push paths stay aligned with pr-checks.yml website classification", () => {
  assert.ok(wwwPaths.length > 0, "www.yml push paths exist");
  assert.ok(loop, "PR path classification exists");
  const prWebsiteLine = loop.match(/^\s*([^\n]+)\)\s*website=true\s*;;$/m)?.[1];
  assert.ok(prWebsiteLine, "PR website case patterns exist");
  const prWebsitePatterns = new Set(
    prWebsiteLine.split("|").filter((pattern) => pattern !== ".github/workflows/pr-checks.yml"),
  );
  const normalizedWwwPaths = new Set(wwwPaths.map((pattern) => pattern.replace(/\/\*\*$/, "/*")));
  assert.deepEqual(normalizedWwwPaths, prWebsitePatterns);

  const prPlatformsIgnoreLine = loop.match(/^\s*([^\n]+)\)\s*;;$/m)?.[1];
  assert.ok(prPlatformsIgnoreLine, "PR platforms ignore case patterns exist");
  assert.deepEqual(
    new Set(ignores.map((pattern) => pattern.replace(/\/\*\*$/, "/*"))),
    new Set(prPlatformsIgnoreLine.split("|")),
  );
});

test("website and README changes skip platforms on PR and main push while triggering www.yml", () => {
  for (const path of [
    "README.md",
    "README.zh-CN.md",
    "CODE_OF_CONDUCT.md",
    "www/src/components/CageHome.astro",
    "www/public/ladybox-hero.png",
    "docs/guide/index.md",
    "docs/releases/v0.1.12.md",
  ]) {
    const nonWebsite = path === "CODE_OF_CONDUCT.md" || path.startsWith("docs/releases/");
    assert.equal(prScope([path]), nonWebsite ? "false false" : "false true", path);
    assert.equal(ignoredOnPush(path), true, path);
    assert.equal(triggersWebsiteOnPush(path), !nonWebsite, path);
  }
});

test("shared website and platform triggers stay consistent across pr-checks.yml, ci.yml and www.yml", () => {
  for (const path of [
    "scripts/agent-bootstrap.mjs",
    ".github/workflows/www.yml",
    ".github/actions/build-website/action.yml",
  ]) {
    assert.equal(prScope([path]), "true true", path);
    assert.equal(ignoredOnPush(path), false, path);
    assert.equal(triggersWebsiteOnPush(path), true, path);
  }
});

test("mixed changes and unknown assets retain platform checks without spuriously triggering www.yml", () => {
  for (const path of [
    "assets/new-image.png",
    "logo.png",
    "internal/workbench/server.go",
    "scripts/build-app.sh",
  ]) {
    assert.equal(prScope([path]), "true false", path);
    assert.match(prScope(["README.md", path]), /^true /, path);
    assert.equal(ignoredOnPush(path), false, path);
    assert.equal(triggersWebsiteOnPush(path), false, path);
  }
});
