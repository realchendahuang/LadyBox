import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDispatchArgs, computeTargetVersion, validateNotesPath } from './release-dispatch.mjs';

test('computeTargetVersion handles stable, prerelease channels, promotion, and reserved tags', () => {
  assert.equal(computeTargetVersion('0.1.10', 'rc'), '0.1.11-rc.1');
  assert.equal(computeTargetVersion('0.1.10', 'beta'), '0.1.11-beta.1');
  assert.equal(computeTargetVersion('0.1.10', 'alpha'), '0.1.11-alpha.1');
  assert.equal(computeTargetVersion('0.1.11-rc.1', 'rc'), '0.1.11-rc.2');
  assert.equal(computeTargetVersion('0.1.11-alpha.2', 'beta'), '0.1.11-beta.1');
  assert.equal(computeTargetVersion('0.1.11-beta.3', 'rc'), '0.1.11-rc.1');
  // Jumping backwards in label order (rc -> beta) advances patch instead of going backwards.
  assert.equal(computeTargetVersion('0.1.11-rc.1', 'beta'), '0.1.12-beta.1');
  // Promoting prerelease to stable via patch keeps the same X.Y.Z.
  assert.equal(computeTargetVersion('0.1.11-rc.2', 'patch'), '0.1.11');
  assert.equal(computeTargetVersion('0.1.10', 'patch'), '0.1.11');
  assert.equal(computeTargetVersion('0.1.10', 'minor'), '0.2.0');
  assert.equal(computeTargetVersion('0.1.10', 'major'), '1.0.0');
  // Respects higher reserved tags.
  assert.equal(computeTargetVersion('0.1.10', 'rc', ['v0.1.11-rc.1']), '0.1.11-rc.2');
  assert.equal(computeTargetVersion('0.1.10', 'patch', ['v0.1.11-rc.2']), '0.1.11');
  assert.equal(computeTargetVersion('0.1.10', 'explicit', ['v0.1.10'], 'v0.1.11-rc.1'), '0.1.11-rc.1');
  assert.throws(() => computeTargetVersion('0.1.10', 'explicit', [], '0.1.10'), /必须高于/);
  assert.throws(() => computeTargetVersion('0.1.10', 'explicit', ['v0.1.11'], '0.1.11-rc.1'), /必须高于/);
});

test('buildDispatchArgs emits exact gh workflow run arguments', () => {
  assert.deepEqual(
    buildDispatchArgs({ version: '0.1.11-rc.1', notesPath: 'docs/releases/v0.1.11-rc.1.md', signing: 'adhoc' }),
    [
      'workflow', 'run', 'release.yml',
      '--ref', 'main',
      '-f', 'bump=explicit',
      '-f', 'version=0.1.11-rc.1',
      '-f', 'signing=adhoc',
      '-f', 'notes_path=docs/releases/v0.1.11-rc.1.md',
    ],
  );
  assert.deepEqual(
    buildDispatchArgs({ version: '0.1.11', signing: 'developer-id' }),
    [
      'workflow', 'run', 'release.yml',
      '--ref', 'main',
      '-f', 'bump=explicit',
      '-f', 'version=0.1.11',
      '-f', 'signing=developer-id',
    ],
  );
  assert.throws(() => buildDispatchArgs({ version: '0.1.11', signing: 'self-signed' }), /不支持的签名模式/);
  assert.throws(() => buildDispatchArgs({ version: '0.1.11', notesPath: 'README.md', signing: 'adhoc' }), /docs\//);
});

test('validateNotesPath aligns with release-control docs/ Markdown and version matching rules', () => {
  assert.equal(validateNotesPath('', '0.1.11'), null);
  assert.equal(validateNotesPath('docs/releases/v0.1.11-rc.1.md', '0.1.11-rc.1'), null);
  assert.equal(validateNotesPath('docs/custom-notes.md', '0.1.11'), null);
  assert.equal(validateNotesPath('docs/sub/notes-v1.md', '0.1.11'), null);

  for (const invalid of ['README.md', '../private.md', 'docs/../private.md', 'docs/./notes.md', '/docs/notes.md', 'docs/notes.txt']) {
    assert.match(validateNotesPath(invalid, '0.1.11') || '', /docs\//);
  }
  assert.match(validateNotesPath('docs/releases/v0.1.11.md', '0.1.11-rc.1') || '', /必须与目标版本一致/);
  assert.match(validateNotesPath('docs/releases/0.1.11.md', '0.1.11') || '', /必须与目标版本一致/);
});
