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

function parseByteLimitExpression(expression, label) {
  const cleaned = expression.trim();
  const shiftMatch = /^(\d[\d_]*)\s*<<\s*(\d+)$/.exec(cleaned);
  if (shiftMatch) {
    return Number(shiftMatch[1].replaceAll('_', '')) * 2 ** Number(shiftMatch[2]);
  }
  const factors = cleaned.split(/\s*\*\s*/);
  assert.ok(factors.length >= 1, `${label}: empty byte limit expression`);
  let total = 1;
  for (const factor of factors) {
    const powMatch = /^(\d[\d_]*)\s*\*\*\s*(\d+)$/.exec(factor);
    if (powMatch) {
      total *= Number(powMatch[1].replaceAll('_', '')) ** Number(powMatch[2]);
    } else if (/^\d[\d_]*$/.test(factor)) {
      total *= Number(factor.replaceAll('_', ''));
    } else {
      assert.fail(`${label}: unsupported byte limit expression "${expression}"`);
    }
  }
  return total;
}

test('512 MiB limit stays consistent across release prep, website sync, bootstrap, and desktop-files', async () => {
  const expectedBytes = 512 * 1024 * 1024;
  const targets = [
    {
      path: new URL('./prepare-release-assets.mjs', import.meta.url),
      pattern: /^const\s+maxInstaller\s*=\s*([^;]+);/m,
      label: 'scripts/prepare-release-assets.mjs:maxInstaller',
    },
    {
      path: new URL('../www/scripts/sync-release.mjs', import.meta.url),
      pattern: /^const\s+maxReleaseAssetBytes\s*=\s*([^;]+);/m,
      label: 'www/scripts/sync-release.mjs:maxReleaseAssetBytes',
    },
    {
      path: new URL('../www/public/agent-bootstrap.mjs', import.meta.url),
      pattern: /^const\s+maxReleaseAssetBytes\s*=\s*([^;]+);/m,
      label: 'www/public/agent-bootstrap.mjs:maxReleaseAssetBytes',
    },
    {
      path: new URL('../internal/cage/desktop-files.py', import.meta.url),
      pattern: /^UPLOAD_MAX_BYTES\s*=\s*([^\n#]+)/m,
      label: 'internal/cage/desktop-files.py:UPLOAD_MAX_BYTES',
    },
  ];
  const resolved = [];
  for (const target of targets) {
    const source = await readFile(target.path, 'utf8');
    const match = target.pattern.exec(source);
    assert.ok(match, `${target.label} declaration missing`);
    const bytes = parseByteLimitExpression(match[1], target.label);
    assert.equal(bytes, expectedBytes, `${target.label} must equal 512 MiB (${expectedBytes} bytes)`);
    resolved.push(bytes);
  }
  assert.equal(new Set(resolved).size, 1);
});
