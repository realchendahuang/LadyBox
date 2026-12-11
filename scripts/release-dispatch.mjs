#!/usr/bin/env node
// Local preflight and dispatch helper for GitHub Actions explicit releases (.github/workflows/release.yml).
// Defaults to dry-run preview; pass --execute to trigger the workflow via `gh`.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { compareVersions, nextVersion, parseVersion } from './release-version.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const prereleaseLabels = new Set(['alpha', 'beta', 'rc']);
const stableBumps = new Set(['patch', 'minor', 'major']);

export function computeTargetVersion(current, mode, existingTags = [], explicitVersion = '') {
  parseVersion(current);
  const cleanedExplicit = explicitVersion.trim().replace(/^v/, '');
  if (cleanedExplicit) {
    parseVersion(cleanedExplicit);
    if (compareVersions(cleanedExplicit, current) <= 0) {
      throw new Error(`目标版本 ${cleanedExplicit} 必须高于当前版本 ${current}`);
    }
    for (const tag of existingTags) {
      if (typeof tag !== 'string' || !tag.startsWith('v')) continue;
      const v = tag.slice(1);
      try { parseVersion(v); } catch { continue; }
      if (compareVersions(cleanedExplicit, v) <= 0) {
        throw new Error(`目标版本 ${cleanedExplicit} 必须高于已保留标签 ${tag}`);
      }
    }
    return cleanedExplicit;
  }

  if (stableBumps.has(mode)) {
    return nextVersion(current, mode, existingTags);
  }
  if (mode === 'prerelease') {
    return nextVersion(current, 'prerelease', existingTags);
  }
  if (!prereleaseLabels.has(mode)) {
    throw new Error(`不支持的发布模式：${mode}（可选：status, rc, beta, alpha, patch, minor, major）`);
  }

  // Find highest known version across current VERSION and reserved v* tags.
  let highest = current;
  for (const tag of existingTags) {
    if (typeof tag !== 'string' || !tag.startsWith('v')) continue;
    const v = tag.slice(1);
    try { parseVersion(v); } catch { continue; }
    if (compareVersions(v, highest) > 0) highest = v;
  }
  const parsed = parseVersion(highest);
  if (parsed.prerelease.length === 0) {
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1n}-${mode}.1`;
  }
  const [label, seq] = parsed.prerelease;
  if (label === mode && parsed.prerelease.length === 2 && /^(?:0|[1-9][0-9]*)$/.test(seq)) {
    return `${parsed.major}.${parsed.minor}.${parsed.patch}-${mode}.${BigInt(seq) + 1n}`;
  }
  const sameLine = `${parsed.major}.${parsed.minor}.${parsed.patch}-${mode}.1`;
  if (compareVersions(sameLine, highest) > 0) {
    return sameLine;
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1n}-${mode}.1`;
}

export function validateNotesPath(notesPath, targetVersion) {
  if (!notesPath) return null;
  if (
    typeof notesPath !== 'string' ||
    !/^docs\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.md$/.test(notesPath) ||
    notesPath.split('/').some(part => part === '.' || part === '..')
  ) {
    return `发行说明路径 ${notesPath} 无效：必须为 docs/ 目录下已提交的 Markdown 文件（不含 . 或 .. 路径段）`;
  }
  const defaultNotes = `docs/releases/v${targetVersion}.md`;
  if (notesPath.startsWith('docs/releases/') && notesPath !== defaultNotes) {
    return `发行说明路径 ${notesPath} 必须与目标版本一致（应为 ${defaultNotes}）`;
  }
  return null;
}

export function buildDispatchArgs({ version, notesPath = '', signing = 'adhoc' }) {
  parseVersion(version);
  if (signing !== 'adhoc' && signing !== 'developer-id') {
    throw new Error(`不支持的签名模式：${signing}（仅支持 adhoc 或 developer-id）`);
  }
  if (notesPath) {
    const notesError = validateNotesPath(notesPath, version);
    if (notesError) throw new Error(notesError);
  }
  const args = [
    'workflow', 'run', 'release.yml',
    '--ref', 'main',
    '-f', 'bump=explicit',
    '-f', `version=${version}`,
    '-f', `signing=${signing}`,
  ];
  if (notesPath) {
    args.push('-f', `notes_path=${notesPath}`);
  }
  return args;
}

function git(args, { allowFailure = false } = {}) {
  const res = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (res.status !== 0) {
    if (allowFailure) return null;
    throw new Error(`git ${args.join(' ')} failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return (res.stdout || '').trim();
}

function listRemoteVersionTags() {
  const out = git(['ls-remote', '--tags', '--refs', 'origin', 'refs/tags/v*'], { allowFailure: true });
  if (!out) {
    const local = git(['tag', '-l', 'v*'], { allowFailure: true }) || '';
    return local.split(/\r?\n/).filter(Boolean);
  }
  return out
    .split(/\r?\n/)
    .map(line => line.split('\t')[1]?.replace('refs/tags/', ''))
    .filter(Boolean);
}

function latestByChannel(tags) {
  let latestStable = '';
  let latestPrerelease = '';
  for (const tag of tags) {
    if (!tag.startsWith('v')) continue;
    const v = tag.slice(1);
    let parsed;
    try { parsed = parseVersion(v); } catch { continue; }
    if (parsed.prerelease.length === 0) {
      if (!latestStable || compareVersions(v, latestStable) > 0) latestStable = v;
    } else if (!latestPrerelease || compareVersions(v, latestPrerelease) > 0) {
      latestPrerelease = v;
    }
  }
  return { latestStable, latestPrerelease };
}

function fileCommittedInHead(relPath) {
  const res = spawnSync('git', ['cat-file', '-e', `HEAD:${relPath}`], { cwd: repoRoot });
  return res.status === 0;
}

function fileDiffersFromHead(relPath) {
  const res = spawnSync('git', ['diff', '--quiet', 'HEAD', '--', relPath], { cwd: repoRoot });
  return res.status !== 0;
}

function runPreflight({ targetVersion, notesPath }) {
  const issues = [];
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') {
    issues.push(`当前分支为 ${branch}，发版必须在 main 分支执行`);
  }
  const dirty = git(['status', '--porcelain']);
  if (dirty) {
    issues.push('工作区存在未提交改动，请先提交并推送到 origin/main');
  }
  const localHead = git(['rev-parse', 'HEAD']);
  const remoteHead = git(['ls-remote', 'origin', 'refs/heads/main'], { allowFailure: true })?.split(/\s+/)[0] || '';
  if (!remoteHead) {
    issues.push('无法获取 origin/main 提交信息，请检查网络或 git remote 配置');
  } else if (localHead !== remoteHead) {
    issues.push(`本地 main (${localHead.slice(0, 8)}) 与 origin/main (${remoteHead.slice(0, 8)}) 不一致，请先 git pull / git push`);
  }
  const repoFilesCheck = spawnSync(process.execPath, [join(repoRoot, 'scripts/check-repository-files.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (repoFilesCheck.status !== 0) {
    issues.push(`仓库文件边界校验未通过：${(repoFilesCheck.stderr || repoFilesCheck.stdout).trim()}`);
  }
  const versionCheck = spawnSync(process.execPath, [join(repoRoot, 'scripts/check-version.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (versionCheck.status !== 0) {
    issues.push(`版本一致性校验未通过：${(versionCheck.stderr || versionCheck.stdout).trim()}`);
  }
  const prebakedCheck = spawnSync(process.execPath, [join(repoRoot, 'scripts/update-prebaked-manifest.mjs'), '--check'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (prebakedCheck.status !== 0) {
    issues.push(`预烘焙镜像清单校验未通过：${(prebakedCheck.stderr || prebakedCheck.stdout).trim()}`);
  }

  let resolvedNotes = notesPath;
  const defaultNotes = `docs/releases/v${targetVersion}.md`;
  if (!resolvedNotes && existsSync(join(repoRoot, defaultNotes))) {
    if (fileCommittedInHead(defaultNotes) && !fileDiffersFromHead(defaultNotes)) {
      resolvedNotes = defaultNotes;
    } else {
      issues.push(`检测到 ${defaultNotes} 尚未提交到 HEAD，请提交并 push 后再发版`);
    }
  } else if (resolvedNotes) {
    const notesError = validateNotesPath(resolvedNotes, targetVersion);
    if (notesError) {
      issues.push(notesError);
    } else if (!fileCommittedInHead(resolvedNotes)) {
      issues.push(`发行说明 ${resolvedNotes} 尚未提交到 HEAD`);
    } else if (fileDiffersFromHead(resolvedNotes)) {
      issues.push(`发行说明 ${resolvedNotes} 存在未提交改动`);
    }
  }
  return { issues, resolvedNotes, branch, localHead, remoteHead };
}

function printHelp() {
  console.log(`LadyBox 发版预检与触发助手（基于 .github/workflows/release.yml）

用法:
  node scripts/release-dispatch.mjs status
  node scripts/release-dispatch.mjs <rc|beta|alpha|patch|minor|major> [选项]
  node scripts/release-dispatch.mjs --version 0.1.11-rc.1 [选项]

选项:
  --version <ver>                精确指定版本号（覆盖模式递增）
  --notes <docs/...md>           指定已提交的发行说明（若 docs/releases/v<ver>.md 已提交则自动探测）
  --signing <adhoc|developer-id> macOS 签名模式（默认 adhoc）
  --execute                      执行真实发版（默认仅做本地预检并打印 gh 命令）
  -h, --help                     显示帮助

说明:
  - 测试版（rc / beta / alpha，版本号带 "-"）仅发布到 GitHub Releases（prerelease=true），不会覆盖官网首页和 Latest。
  - 正式版（patch / minor / major，版本号无 "-"）会自动设为 Latest 并同步部署官网下载区。
  - 从测试版转正（如 0.1.11-rc.2 -> 0.1.11）直接运行: node scripts/release-dispatch.mjs patch --execute`);
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      version: { type: 'string', default: '' },
      notes: { type: 'string', default: '' },
      signing: { type: 'string', default: 'adhoc' },
      execute: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help || (positionals.length === 0 && !values.version)) {
    printHelp();
    return;
  }

  const current = readFileSync(join(repoRoot, 'VERSION'), 'utf8').trim();
  const tags = listRemoteVersionTags();
  const mode = positionals[0] || 'explicit';

  if (mode === 'status') {
    const { latestStable, latestPrerelease } = latestByChannel(tags);
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const dirty = Boolean(git(['status', '--porcelain']));
    console.log(`当前仓库 VERSION : ${current}`);
    console.log(`当前分支状态     : ${branch}${dirty ? '（有未提交改动）' : '（工作区干净）'}`);
    console.log(`远端最新正式版   : ${latestStable ? `v${latestStable}` : '无'}`);
    console.log(`远端最新测试版   : ${latestPrerelease ? `v${latestPrerelease}` : '无'}`);
    console.log('');
    console.log('可选下一版本号:');
    console.log(`  测试版 (rc)    : v${computeTargetVersion(current, 'rc', tags)}`);
    console.log(`  测试版 (beta)  : v${computeTargetVersion(current, 'beta', tags)}`);
    console.log(`  正式版 (patch) : v${computeTargetVersion(current, 'patch', tags)}`);
    console.log(`  正式版 (minor) : v${computeTargetVersion(current, 'minor', tags)}`);
    return;
  }

  const targetVersion = computeTargetVersion(current, mode, tags, values.version);
  const isPrerelease = targetVersion.includes('-');
  const { issues, resolvedNotes } = runPreflight({ targetVersion, notesPath: values.notes });
  const notesError = resolvedNotes ? validateNotesPath(resolvedNotes, targetVersion) : null;
  const dispatchArgs = buildDispatchArgs({
    version: targetVersion,
    notesPath: notesError ? '' : resolvedNotes,
    signing: values.signing,
  });

  console.log(`目标版本 : v${targetVersion} (${isPrerelease ? '测试版 Prerelease · 不更新官网与 Latest' : '正式版 Stable · 同步更新官网与 Latest'})`);
  console.log(`签名模式 : ${values.signing}`);
  console.log(`发行说明 : ${resolvedNotes || '（未指定，由 GitHub 自动生成）'}`);
  console.log(`触发命令 : gh ${dispatchArgs.join(' ')}`);

  if (issues.length > 0) {
    console.error('\n预检未通过:');
    for (const item of issues) console.error(`  - ${item}`);
    process.exitCode = 1;
    return;
  }
  console.log('\n本地预检全部通过。');
  if (!values.execute) {
    console.log('当前为预览模式（dry-run），确认无误后附加 --execute 即可触发 GitHub Actions 发版。');
    return;
  }
  execFileSync('gh', dispatchArgs, { cwd: repoRoot, stdio: 'inherit' });
  console.log(`\n已触发 LadyBox v${targetVersion} 发版流水线。发版完成前请勿向 main 推送新提交。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
