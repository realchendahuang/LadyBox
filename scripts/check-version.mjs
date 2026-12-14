import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageDirectories = ['ui', 'www', 'desktop-electron'];
export const versionPaths = [
  'VERSION',
  ...packageDirectories.flatMap((directory) => [
    `${directory}/package.json`,
    `${directory}/package-lock.json`,
  ]),
  'ui/openapi.json',
];

export function checkVersionConsistency(root = fileURLToPath(new URL('../', import.meta.url))) {
  const version = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  for (const directory of packageDirectories) {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, directory, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(root, directory, 'package-lock.json'), 'utf8'));
    for (const actual of [pkg.version, lock.version, lock.packages[''].version]) {
      assert.equal(actual, version, `${directory}: version differs from VERSION`);
    }
  }
  const openapiSpec = JSON.parse(fs.readFileSync(path.join(root, 'ui', 'openapi.json'), 'utf8'));
  assert.equal(openapiSpec?.info?.version, version, 'ui/openapi.json: info.version differs from VERSION');
  return version;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const version = checkVersionConsistency();
  console.log(`Application package versions match VERSION: ${version}`);
}
