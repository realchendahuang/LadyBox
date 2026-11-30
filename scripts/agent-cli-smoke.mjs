// Exercise the shipped LadyBox CLI entry point against a disposable profile, without a VM.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const binary = process.argv[2];
assert.ok(binary && isAbsolute(binary), 'Pass an absolute LadyBox CLI binary path.');

const sandbox = await mkdtemp(join(tmpdir(), 'ladybox-cli-smoke-'));
const homeDir = join(sandbox, 'home');
const workDir = join(sandbox, 'unrelated-cwd');
const profileDir = join(sandbox, 'profile');
const configPath = join(profileDir, 'config.json');
await mkdir(homeDir, { recursive: true });
await mkdir(workDir, { recursive: true });

function invoke(args, expectedCode) {
  const result = spawnSync(binary, args, {
    cwd: workDir,
    env: {
      ...process.env,
      HOME: homeDir,
      LADYBOX_CONFIG: configPath,
    },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.ifError(result.error);
  if (expectedCode !== undefined) {
    assert.equal(
      result.status,
      expectedCode,
      `Unexpected exit from "${args.join(' ')}": status=${result.status} stdout=${result.stdout} stderr=${result.stderr}`,
    );
  }
  return result;
}

try {
  // Stateless commands must not create the profile directory.
  const help = invoke(['help'], 0);
  assert.ok(help.stdout.includes('LadyBox'), 'help must mention LadyBox');
  for (const command of ['ladybox list | status', 'ladybox name', 'ladybox info', 'ladybox update-tools']) {
    assert.ok(help.stdout.includes(command), `help must document ${command}`);
  }
  assert.ok(!help.stdout.includes('through the specified proxy'), 'help must not mention outdated proxy-only setup');

  const ver = invoke(['version'], 0);
  const versionText = ver.stdout.trim();
  assert.match(versionText, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
  invoke(['version', '--min', '0.0.0'], 0);
  invoke(['version', '--min', '99.0.0'], 1);

  const licenses = invoke(['licenses'], 0);
  assert.ok(licenses.stdout.includes('MIT License'), 'licenses output missing MIT License');
  await assert.rejects(stat(profileDir), { code: 'ENOENT' });

  // Initialize profile and verify idempotency (second init refuses overwrite).
  invoke(['init'], 0);
  const originalConfig = await readFile(configPath, 'utf8');
  invoke(['init'], 1);
  assert.equal(await readFile(configPath, 'utf8'), originalConfig);

  // `name` and `info` must target the same managed workspace regardless of cwd.
  const nameOut = invoke(['name'], 0).stdout.trim();
  assert.ok(nameOut.length > 0, 'name must return a non-empty managed VM name');
  const infoOut = invoke(['info'], 0).stdout;
  assert.ok(infoOut.includes(`vm_name=${nameOut}\n`), `info vm_name mismatch: expected ${nameOut} in:\n${infoOut}`);
  assert.ok(infoOut.includes('vm_exists=0\n'), `expected vm_exists=0 in:\n${infoOut}`);
  assert.ok(infoOut.includes('vm_running=0\n'), `expected vm_running=0 in:\n${infoOut}`);

  // `list` and `status` are both valid read-only management commands.
  const listOut = invoke(['list'], 0).stdout;
  const statusOut = invoke(['status'], 0).stdout;
  assert.equal(statusOut, listOut, 'status output must match list output');

  // `doctor` is read-only; without a base template it exits 1 and must not suggest unsupported hints.
  const doctor = invoke(['doctor'], 1);
  assert.ok(doctor.stdout.includes('no base template yet'), `unexpected doctor output:\n${doctor.stdout}`);
  for (const forbidden of ['env set', '--readonly', '--reset']) {
    assert.ok(!doctor.stdout.includes(forbidden), `doctor must not suggest unsupported "${forbidden}" in LadyBox mode`);
  }

  // Export redacted diagnostics bundle offline.
  const bundle = join(sandbox, 'ladybox-diagnostics.zip');
  const diag = invoke(['diagnostics', '--json', bundle], 0);
  assert.equal(JSON.parse(diag.stdout).status, 'ok');
  assert.ok((await stat(bundle)).size > 0, 'diagnostic bundle must be non-empty');

  // Unknown subcommands fail cleanly.
  const unknown = invoke(['not-a-real-subcommand'], 1);
  assert.ok(unknown.stderr.includes('unknown ladybox command'));

  console.log('PASS: real LadyBox CLI smoke (help, version, licenses, init, name, info, list, status, doctor, diagnostics).');
} finally {
  await rm(sandbox, { recursive: true, force: true });
}
