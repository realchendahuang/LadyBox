import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateArtifacts } from './gen-native-bridge.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaPath = path.join(root, 'desktop', 'native-bridge.schema.json');
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

function extractSwitchCases(source, switchHeader) {
  const start = source.indexOf(switchHeader);
  assert.notEqual(start, -1, `Missing switch header: ${switchHeader}`);
  const openBrace = source.indexOf('{', start);
  assert.notEqual(openBrace, -1, `Missing opening brace for: ${switchHeader}`);

  let depth = 0;
  let blockEnd = -1;
  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        blockEnd = i;
        break;
      }
    }
  }
  assert.notEqual(blockEnd, -1, `Unclosed switch block for: ${switchHeader}`);

  // Walk the switch body line-by-line tracking brace depth so nested switches
  // (e.g. appReference kind) are excluded from the action list.
  const body = source.slice(openBrace + 1, blockEnd);
  const actions = new Set();
  let innerDepth = 0;
  for (const line of body.split('\n')) {
    if (innerDepth === 0) {
      const match = line.match(/^\s*case\s+"([^"]+)"\s*:/);
      if (match?.[1]) actions.add(match[1]);
    }
    for (const ch of line) {
      if (ch === '{') innerDepth += 1;
      else if (ch === '}') innerDepth -= 1;
    }
  }
  return actions;
}

function extractLinuxActions(source) {
  const start = source.indexOf('gboolean cage_bridge_received(');
  assert.notEqual(start, -1, 'Missing cage_bridge_received in cage-bridge.c');
  const end = source.indexOf('\n}\n', start);
  const body = source.slice(start, end === -1 ? source.length : end);
  const actions = new Set();
  for (const match of body.matchAll(/!strcmp\(\s*name\s*,\s*"([^"]+)"\s*\)/g)) {
    if (match[1]) actions.add(match[1]);
  }
  return actions;
}

function walkUiFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkUiFiles(full, out);
    } else if ((entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) && !entry.name.includes('.test.')) {
      out.push(full);
    }
  }
  return out;
}

function extractUiNativeActions() {
  const calls = new Map();
  const pattern = /\bnative(?:<[^>]*>)?\(\s*["']([^"']+)["']/g;
  for (const file of walkUiFiles(path.join(root, 'ui', 'src'))) {
    const rel = path.relative(root, file);
    const content = fs.readFileSync(file, 'utf8');
    for (const match of content.matchAll(pattern)) {
      const action = match[1];
      if (!action) continue;
      if (!calls.has(action)) calls.set(action, []);
      calls.get(action).push(rel);
    }
  }
  return calls;
}

function expectedForPlatform(platform) {
  const expected = new Set();
  for (const [name, def] of Object.entries(schema.$defs || {})) {
    if (!Array.isArray(def['x-platforms'])) continue;
    assert.equal(def.properties?.action?.const, name, `$defs.${name}.properties.action.const must equal ${name}`);
    if (def['x-platforms'].includes(platform)) expected.add(name);
  }
  return expected;
}

function assertSetParity(label, actual, expected) {
  const missing = [...expected].filter((x) => !actual.has(x)).sort();
  const unexpected = [...actual].filter((x) => !expected.has(x)).sort();
  assert.deepEqual(missing, [], `${label} missing schema actions: ${missing.join(', ')}`);
  assert.deepEqual(unexpected, [], `${label} has undocumented actions: ${unexpected.join(', ')}`);
}

test('schema oneOf covers all platform-scoped bridge actions', () => {
  const refs = new Set((schema.oneOf || []).map((entry) => entry.$ref));
  for (const [name, def] of Object.entries(schema.$defs || {})) {
    if (Array.isArray(def['x-platforms'])) {
      assert.ok(refs.has(`#/$defs/${name}`), `oneOf missing #/$defs/${name}`);
    }
  }
});

test('macOS WKWebView bridge matches desktop/native-bridge.schema.json', () => {
  const swift = fs.readFileSync(path.join(root, 'desktop', 'Cage.swift'), 'utf8');
  const actual = extractSwitchCases(swift, 'switch action {');
  assertSetParity('macOS (desktop/Cage.swift)', actual, expectedForPlatform('macos'));
});

test('Windows WebView2 bridge matches desktop/native-bridge.schema.json', () => {
  const cs = fs.readFileSync(path.join(root, 'desktop', 'windows', 'MainWindow.cs'), 'utf8');
  const actual = extractSwitchCases(cs, 'switch (request.Text("action"))');
  assertSetParity('Windows (desktop/windows/MainWindow.cs)', actual, expectedForPlatform('windows'));
});

test('Linux WebKitGTK bridge matches desktop/native-bridge.schema.json', () => {
  const c = fs.readFileSync(path.join(root, 'desktop', 'linux', 'cage-bridge.c'), 'utf8');
  const actual = extractLinuxActions(c);
  assertSetParity('Linux (desktop/linux/cage-bridge.c)', actual, expectedForPlatform('linux'));
});

test('every UI native() action is declared for all 3 desktop platforms', () => {
  const macos = expectedForPlatform('macos');
  const windows = expectedForPlatform('windows');
  const linux = expectedForPlatform('linux');
  const uiCalls = extractUiNativeActions();
  assert.ok(uiCalls.size > 0, 'Expected native() calls in ui/src');
  for (const [action, files] of uiCalls.entries()) {
    assert.ok(schema.$defs?.[action], `UI action "${action}" (${files.join(', ')}) missing from native-bridge.schema.json`);
    assert.ok(macos.has(action), `UI action "${action}" (${files.join(', ')}) not declared for macos`);
    assert.ok(windows.has(action), `UI action "${action}" (${files.join(', ')}) not declared for windows`);
    assert.ok(linux.has(action), `UI action "${action}" (${files.join(', ')}) not declared for linux`);
  }
});

test('generated 4-platform Native Bridge contract files are up to date with schema', () => {
  const expected = generateArtifacts(schema);
  for (const [rel, content] of Object.entries(expected)) {
    const actual = fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(actual, content, `${rel} is out of sync with desktop/native-bridge.schema.json; run node scripts/gen-native-bridge.mjs`);
  }
});
