import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectElectronLicenses } from "./collect-app-licenses.mjs";

test("collectElectronLicenses copies LICENSE and LICENSES.chromium.html when present", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cage-electron-licenses-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = join(root, "dist");
  const out = join(root, "out");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "LICENSE"), "MIT Electron");
  writeFileSync(join(dist, "LICENSES.chromium.html"), "<html>Chromium</html>");

  collectElectronLicenses(dist, out);
  assert.equal(readFileSync(join(out, "electron/LICENSE"), "utf8"), "MIT Electron");
  assert.equal(readFileSync(join(out, "electron/LICENSES.chromium.html"), "utf8"), "<html>Chromium</html>");
});

test("collectElectronLicenses fails hard when LICENSE or LICENSES.chromium.html is missing", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cage-electron-licenses-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const missingChromium = join(root, "missing-chromium");
  mkdirSync(missingChromium, { recursive: true });
  writeFileSync(join(missingChromium, "LICENSE"), "MIT Electron");
  assert.throws(
    () => collectElectronLicenses(missingChromium, join(root, "out-1")),
    /Missing required Electron license file:.*LICENSES\.chromium\.html/,
  );

  const missingElectron = join(root, "missing-electron");
  mkdirSync(missingElectron, { recursive: true });
  writeFileSync(join(missingElectron, "LICENSES.chromium.html"), "<html>Chromium</html>");
  assert.throws(
    () => collectElectronLicenses(missingElectron, join(root, "out-2")),
    /Missing required Electron license file:.*LICENSE/,
  );
});
