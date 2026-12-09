#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

export const requiredElectronLicenseFiles = ["LICENSE", "LICENSES.chromium.html"];

export function collectElectronLicenses(electronDist, target) {
  const electronLicenseDir = join(target, "electron");
  mkdirSync(electronLicenseDir, { recursive: true });
  for (const file of requiredElectronLicenseFiles) {
    const src = join(electronDist, file);
    if (!existsSync(src) || !statSync(src).isFile()) {
      throw new Error(`Missing required Electron license file: ${src}`);
    }
    cpSync(src, join(electronLicenseDir, file));
  }
}

export function collectAppLicenses(target, electronDist = resolve(import.meta.dirname, "../desktop-electron/node_modules/electron/dist")) {
  // Collect the licenses of the packages actually shipped in the workbench.
  if (!target) throw new Error("Usage: node scripts/collect-app-licenses.mjs <output-directory> [electron-dist]");
  const root = resolve(import.meta.dirname, "..");
  mkdirSync(target, { recursive: true });
  for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES"]) {
    cpSync(join(root, file), join(target, file));
  }
  cpSync(join(root, "internal/exitpolicy/data"), join(target, "exit-country-data"), { recursive: true });
  const lock = JSON.parse(readFileSync(join(root, "ui/package-lock.json"), "utf8"));
  const notices = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || entry.dev) continue;
    const source = join(root, "ui", path);
    const name = JSON.parse(readFileSync(join(source, "package.json"), "utf8")).name;
    const dest = join(target, "npm", name);
    const files = readdirSync(source).filter((file) => /^(licen[sc]e|copying|notice)(\.|$)/i.test(file) && statSync(join(source, file)).isFile());
    if (!files.length) throw new Error(`Missing license for ${name}@${entry.version}`);
    mkdirSync(dest, { recursive: true });
    for (const file of files) cpSync(join(source, file), join(dest, file));
    notices.push(`${name}@${entry.version}: ${entry.license || "see license files"}`);
  }
  writeFileSync(join(target, "npm", "NOTICE.txt"), `${notices.join("\n")}\n`);
  const novnc = join(root, "ui/vendor/novnc");
  for (const file of ["LICENSE.txt", "AUTHORS", "NOTICE.cage", "docs", "vendor/pako/LICENSE"]) {
    mkdirSync(join(target, "novnc", file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ""), { recursive: true });
    cpSync(join(novnc, file), join(target, "novnc", file), { recursive: true });
  }
  // MPL-covered source and local modifications travel with the executable.
  cpSync(join(root, "ui/.generated/novnc"), join(target, "novnc-source"), { recursive: true });
  // Electron & Chromium third-party licenses are required for redistribution compliance.
  collectElectronLicenses(electronDist, target);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  collectAppLicenses(process.argv[2], process.argv[3]);
}
