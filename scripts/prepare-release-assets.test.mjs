import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareReleaseAssets } from './prepare-release-assets.mjs';
import { checksumFor } from '../www/scripts/sync-release.mjs';

const version = (await readFile(new URL('../VERSION', import.meta.url), 'utf8')).trim();
const macCore = (await readFile(new URL('./fetch-proxy-core.sh', import.meta.url), 'utf8')).match(/^version=(v[\d.]+)$/m)[1];
const names = {
  mac: `LadyBox-${version}-macos-arm64.dmg`,
  macSource: `mihomo-${macCore}-source.tar.gz`,
};
const digest = data => createHash('sha256').update(data).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cage-release-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, mac: join(root, 'mac'), output: join(root, 'publish') };
}

async function platform(directory, assets) {
  await mkdir(directory, { recursive: true });
  for (const [name, data] of Object.entries(assets)) await writeFile(join(directory, name), data);
  await writeFile(join(directory, 'SHA256SUMS'), Object.entries(assets).map(([name, data]) => `${digest(data)}  ${name}\n`).join(''));
}

const macAssets = () => ({ [names.mac]: 'mac package fixture', [names.macSource]: 'Mihomo source fixture' });

test('prepares verified macOS installer and Mihomo source while keeping website checksum lookup valid', async t => {
  const f = await fixture(t);
  await platform(f.mac, macAssets());
  const result = await prepareReleaseAssets({ inputs: [f.mac], output: f.output });
  const expected = new Map(Object.entries(macAssets()));
  assert.deepEqual(new Set(await readdir(f.output)), new Set([...expected.keys(), 'SHA256SUMS']));
  assert.equal(result.version, version);
  assert.equal(result.assets.length, 2);
  const sums = await readFile(join(f.output, 'SHA256SUMS'), 'utf8');
  for (const [name, data] of expected) {
    assert.equal(await readFile(join(f.output, name), 'utf8'), data);
    assert.equal(checksumFor(sums, { name }), digest(data));
  }
  assert.equal(sums.trimEnd().split('\n').length, expected.size);
});

test('requires Mihomo corresponding source in the same verified manifest', async t => {
  const f = await fixture(t);
  await platform(f.mac, { [names.mac]: 'mac package fixture' });
  await assert.rejects(prepareReleaseAssets({ inputs: [f.mac], output: f.output }), /Missing macOS Mihomo source/);
});

test('rejects corrupted bytes before creating the output', async t => {
  const f = await fixture(t);
  await platform(f.mac, macAssets());
  await writeFile(join(f.mac, names.mac), 'changed after packaging');
  await assert.rejects(prepareReleaseAssets({ inputs: [f.mac], output: f.output }), /SHA-256 mismatch/);
  await assert.rejects(lstat(f.output), { code: 'ENOENT' });
});

test('rejects conflicting contents under the same asset name', async t => {
  const f = await fixture(t);
  const second = join(f.root, 'second-mac');
  await platform(f.mac, macAssets());
  await platform(second, { ...macAssets(), [names.macSource]: 'different source archive' });
  await assert.rejects(prepareReleaseAssets({ inputs: [f.mac, second], output: f.output }), /Conflicting same-name/);
});

test('checks duplicate input bytes even when their manifests claim identical digests', async t => {
  const f = await fixture(t);
  const second = join(f.root, 'second-mac');
  await platform(f.mac, macAssets());
  await platform(second, macAssets());
  await writeFile(join(second, names.macSource), 'corrupted duplicate');
  await assert.rejects(prepareReleaseAssets({ inputs: [f.mac, second], output: f.output }), /SHA-256 mismatch/);
});

test('rejects unsupported platform packages, wrong versions and manifest paths outside the release directory', async t => {
  const f = await fixture(t);
  await platform(f.mac, { ...macAssets(), [`LadyBox-${version}-linux-amd64.deb`]: 'unsupported linux deb' });
  await assert.rejects(prepareReleaseAssets({ inputs: [f.mac], output: f.output }), /Unsupported asset or version/);
  await platform(f.mac, { ...macAssets(), 'LadyBox-99.0.0-macos-arm64.dmg': 'wrong version' });
  await assert.rejects(prepareReleaseAssets({ inputs: [f.mac], output: f.output }), /Unsupported asset or version/);
  await writeFile(join(f.mac, 'SHA256SUMS'), `${digest('outside')}  ../escape.dmg\n`);
  await assert.rejects(prepareReleaseAssets({ inputs: [f.mac], output: f.output }), /Invalid or duplicate/);
});

test('never overwrites an existing output, including an empty one', async t => {
  const f = await fixture(t);
  await platform(f.mac, macAssets());
  await mkdir(f.output);
  await assert.rejects(prepareReleaseAssets({ inputs: [f.mac], output: f.output }), /Output must be a new directory/);
  await writeFile(join(f.output, 'published-asset'), 'keep');
  await assert.rejects(prepareReleaseAssets({ inputs: [f.mac], output: f.output }), /Output must be a new directory/);
  assert.equal(await readFile(join(f.output, 'published-asset'), 'utf8'), 'keep');
});
