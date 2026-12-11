import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseArgs, selectAsset, checksumFor, makePlan, downloadPlan, httpsResponse } from '../www/public/agent-bootstrap.mjs';

const tag = 'v0.1.0-test';
const prefix = `https://github.com/realchendahuang/LadyBox/releases/download/${tag}/`;
const data = Buffer.from('fake package fixture');
const hash = createHash('sha256').update(data).digest('hex');

function release() {
  const name = `LadyBox-${tag.slice(1)}-macos-arm64.dmg`;
  return {
    tag_name: tag,
    assets: [
      { name, size: data.length, browser_download_url: prefix + name },
      { name: 'SHA256SUMS', browser_download_url: prefix + 'SHA256SUMS' },
    ],
  };
}

test('select only exact Apple Silicon macOS artifacts and reject unsupported platforms', () => {
  const options = parseArgs(['plan', '--platform', 'darwin-arm64', '--version', tag]);
  const selected = selectAsset(release(), options);
  assert.equal(selected.tag, tag);
  assert.equal(selected.asset.name, `LadyBox-${tag.slice(1)}-macos-arm64.dmg`);
  for (const unsupported of ['darwin-amd64', 'win32-amd64', 'linux-amd64']) {
    assert.throws(() => parseArgs(['plan', '--platform', unsupported]), { code: 'unsupported_platform' });
  }
  assert.throws(() => parseArgs(['download', '--destination', 'relative']), { code: 'invalid_input' });
  assert.throws(() => parseArgs(['--version', '../../bad']), { code: 'invalid_input', message: /v\d+\.\d+\.\d+/ });
  assert.throws(() => parseArgs(['plan', '--allow-unsigned']), { code: 'invalid_input' });
  const wrong = release();
  wrong.assets[0].browser_download_url = 'https://example.org/package';
  assert.throws(() => selectAsset(wrong, { platform: 'darwin-arm64' }), { code: 'invalid_release' });
  const oversized = release();
  oversized.assets[0].size = 512 * 1024 * 1024 + 1;
  assert.throws(() => selectAsset(oversized, { platform: 'darwin-arm64' }), { code: 'invalid_release' });
});

test('checksum manifest must identify exactly one package', () => {
  assert.equal(checksumFor(`${hash}  LadyBox.dmg\r\n`, 'LadyBox.dmg'), hash);
  assert.throws(() => checksumFor(`${hash}  other.dmg`, 'LadyBox.dmg'), { code: 'invalid_checksum_manifest' });
  assert.throws(() => checksumFor(`${hash}  LadyBox.dmg\n${hash} *LadyBox.dmg`, 'LadyBox.dmg'), { code: 'invalid_checksum_manifest' });
});

test('plan pins metadata and sums to one release; downloads are verified and exclusive', async t => {
  const options = parseArgs(['plan', '--platform', 'darwin-arm64', '--version', tag]);
  const metadata = release();
  const fetchFixture = async url => {
    if (String(url).startsWith('https://api.github.com/')) return new Response(JSON.stringify(metadata));
    if (String(url).endsWith('SHA256SUMS')) return new Response(`${hash}  ${metadata.assets[0].name}\n`);
    return new Response(data);
  };
  const plan = await makePlan(options, fetchFixture);
  assert.equal(plan.sha256, hash);
  assert.equal(plan.cli, '/Applications/LadyBox.app/Contents/Resources/cage');
  assert.deepEqual(plan.cli_candidates, [
    '/Applications/LadyBox.app/Contents/Resources/cage',
    '~/Applications/LadyBox.app/Contents/Resources/cage',
  ]);
  const stepsText = plan.installation.steps.join('\n');
  assert.ok(!stepsText.includes('agent capabilities'));
  assert.ok(stepsText.includes('SHA256SUMS'));
  assert.ok(stepsText.includes('codesign --verify --deep --strict'));
  assert.ok(stepsText.includes('Ad-hoc'));
  assert.ok(stepsText.includes('explicit user approval'));
  assert.ok(!stepsText.includes('spctl'));
  const directory = await mkdtemp(join(tmpdir(), 'cage-bootstrap-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const result = await downloadPlan(plan, directory, fetchFixture);
  assert.deepEqual(await readFile(result.path), data);
  await writeFile(result.path, 'existing user file');
  await assert.rejects(downloadPlan(plan, directory, fetchFixture), { code: 'EEXIST' });
  assert.equal(await readFile(result.path, 'utf8'), 'existing user file');
  await assert.rejects(downloadPlan({ ...plan, asset: 'bad.dmg', sha256: '0'.repeat(64) }, directory, fetchFixture), { code: 'checksum_mismatch' });
  assert.deepEqual(await readdir(directory), [plan.asset]);
});

test('refuse HTTP redirects and redact transport failures at the CLI boundary', async () => {
  await assert.rejects(httpsResponse('https://example.org/', async () => new Response(null, { status: 302, headers: { location: 'http://example.org/' } })), { code: 'unsafe_download' });
  await assert.rejects(httpsResponse('https://example.org/', async () => { throw new Error('https://secret.example/private?token=do-not-echo'); }), error => error.code === 'download_connection_failed' && !error.message.includes('do-not-echo'));
});
