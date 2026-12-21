import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, test } from 'node:test';
import { createMockHost } from './helpers/mock-mod-api.mjs';
import { DEEP_ROOT, loadMod } from './helpers/load-mod.mjs';

const tempHome = mkdtempSync(join(tmpdir(), 'deep-home-pkg-'));
const previousHome = process.env.HOME;
process.env.HOME = tempHome;
after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

const mod = await loadMod();
const factory = mod.default;
const I = mod.internals;

test('package manifest matches the standalone contract', () => {
  const pkgPath = join(DEEP_ROOT, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const rootPkg = JSON.parse(readFileSync(join(DEEP_ROOT, '..', '..', 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@ultra-cmd/deepstack');
  assert.equal(pkg.version, rootPkg.version);
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('cmd-mod'));
  assert.deepEqual(pkg.commandcode.mods, ['./mods/deepstack.ts']);
  assert.deepEqual(pkg.commandcode.skills, ['./skills']);
  for (const rel of [
    'mods/deepstack.ts',
    'skills',
    'agents',
    'docs/guide',
    'scripts',
    'README.md',
    'LICENSE',
    'LICENSE.pstack',
    'ATTRIBUTION.md',
  ]) {
    assert.ok(existsSync(join(DEEP_ROOT, rel)), `missing packaged path: ${rel}`);
  }
  for (const file of pkg.files) {
    assert.ok(existsSync(join(DEEP_ROOT, file)), `files entry missing: ${file}`);
  }
  assert.ok(DEEP_ROOT.split(sep).join('/').endsWith('/packages/deepstack'), 'package must live at packages/deepstack in the workspace');
  assert.deepEqual(pkg.scripts, {
    test: 'node --test test/*.test.mjs',
    audit: 'node scripts/audit.mjs',
  });
});

test('source has no proflow imports or persistent cmd.store usage', () => {
  const modSource = readFileSync(join(DEEP_ROOT, 'mods', 'deepstack.ts'), 'utf8');
  const auditSource = readFileSync(join(DEEP_ROOT, 'scripts', 'audit.mjs'), 'utf8');
  for (const source of [modSource, auditSource]) {
    assert.doesNotMatch(source, /from\s+['"]@(?:nntoan|ultra-cmd)\/(?!deepstack['"])/);
    assert.doesNotMatch(source, /@nntoan\/proflow/);
  }
  assert.doesNotMatch(modSource, /\bcmd\.store\b/);
});

test('agent definitions register with explicit least-privilege tool policy and no reserved names', () => {
  const host = createMockHost({ cwd: mkdtempSync(join(tmpdir(), 'deep-cwd-pkg-')) });
  factory(host.cmd);
  assert.equal(host.agents.length, 2);
  const names = host.agents.map(a => a.name).sort();
  assert.deepEqual(names, ['comment-sicko', 'deep-agent']);
  for (const name of names) {
    assert.equal(['explore', 'plan', 'review', 'general'].includes(name), false);
  }
  const worker = host.agents.find(a => a.name === 'deep-agent');
  assert.equal(worker.tools, '*');
  assert.ok(worker.systemPrompt.length > 0);
  assert.ok(worker.description.length > 0);

  const reviewer = host.agents.find(a => a.name === 'comment-sicko');
  const disallowed = String(reviewer.disallowedTools ?? '');
  for (const tool of ['write_file', 'edit_file', 'shell_command']) {
    assert.match(disallowed, new RegExp(tool));
  }
  assert.equal(reviewer.tools, '*');
  assert.ok(reviewer.systemPrompt.includes('Yes... Ha ha ha... Yes!'));
});

test('mod registers no control command and claims no /mode command', () => {
  const host = createMockHost({ cwd: mkdtempSync(join(tmpdir(), 'deep-cwd-pkg-')) });
  factory(host.cmd);
  assert.equal(host.commands.size, 0);
  const pkg = JSON.parse(readFileSync(join(DEEP_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.commandcode.commands, undefined);
});

test('missing agent files do not crash the mod factory', () => {
  const host = createMockHost({ cwd: mkdtempSync(join(tmpdir(), 'deep-cwd-pkg-')) });
  delete host.cmd.addAgent;
  assert.doesNotThrow(() => factory(host.cmd));
});

test('uninstall/fresh-session leaves no active mode and no persistent store state', async () => {
  const first = createMockHost({ cwd: mkdtempSync(join(tmpdir(), 'deep-cwd-pkg-')) });
  factory(first.cmd);
  first.emit('skill_loaded', { name: 'deep-mode' });
  const activation = await first.callTool('deep_mode_activate');
  assert.equal(activation.ok, true);
  assert.equal(first.state.get(I.STATE_KEY).active, true);
  assert.equal(first.store.size, 0);
  await first.callTool('deep_mode_off');
  assert.equal(first.state.get(I.STATE_KEY).active, false);
  assert.equal(first.store.size, 0);

  const fresh = createMockHost({ cwd: mkdtempSync(join(tmpdir(), 'deep-cwd-pkg-')) });
  factory(fresh.cmd);
  await fresh.sessionStart('startup');
  assert.equal(fresh.state.get(I.STATE_KEY).active, false);
  assert.equal(await fresh.invokeAppendSystemPrompt(), undefined);
  assert.equal(fresh.ui.status, null);
});
