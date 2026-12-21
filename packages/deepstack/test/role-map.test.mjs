import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMockHost } from './helpers/mock-mod-api.mjs';
import { loadMod } from './helpers/load-mod.mjs';

const mod = await loadMod();
const factory = mod.default;
const I = mod.internals;

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeConfig(baseDir, content) {
  const dir = join(baseDir, '.commandcode');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'deep-models.json'), content, 'utf8');
}

const PANEL = [
  { model: 'claude-fable-5-2', effort: 'high' },
  { model: 'claude-opus-5-5', effort: 'high' },
  { model: 'google/gemini-4-neon', effort: 'xhigh' },
];
const CROSS_JUDGE = [
  { model: 'claude-opus-5-5', effort: 'high' },
  { model: 'google/gemini-4-neon', effort: 'xhigh' },
];

test('default role map covers all 10 roles with the documented defaults', () => {
  const cwd = tempDir('deep-rm-cwd-');
  const home = tempDir('deep-rm-home-');
  const resolved = I.resolveRoleMap({ cwd, homeDir: home });
  assert.deepEqual(Object.keys(resolved.roles).sort(), [...I.ROLE_KEYS].sort());
  for (const role of ['feature', 'refactoring', 'bug-fix', 'perf-issue', 'hillclimb', 'judgment-and-prose']) {
    assert.deepEqual(resolved.roles[role], [{ model: 'claude-opus-5-5', effort: 'xhigh' }]);
  }
  assert.deepEqual(resolved.roles['arena-runners'], PANEL);
  assert.deepEqual(resolved.roles['arena-cross-judge-pool'], CROSS_JUDGE);
  assert.deepEqual(resolved.roles['interrogate-reviewers'], PANEL);
  assert.deepEqual(resolved.roles['swarm-workers'], [{ model: 'claude-opus-5-5', effort: 'high' }]);
  assert.equal(resolved.budget, 'large');
  assert.deepEqual(resolved.warnings, []);
});

test('user→project merge overrides per role and parses JSONC comments/trailing commas', () => {
  const cwd = tempDir('deep-rm-cwd-');
  const home = tempDir('deep-rm-home-');
  writeConfig(
    home,
    `{
      // user choices
      "version": 1,
      "budget": "medium",
      "roles": {
        "feature": { "model": "user-feature", "effort": "xhigh", },
        "bug-fix": { "model": "user-bug", "effort": "high" },
      },
    }`,
  );
  writeConfig(
    cwd,
    JSON.stringify({
      version: 1,
      budget: 'large',
      roles: {
        feature: { model: 'proj-feature', effort: 'xhigh' },
        refactoring: { model: 'proj-refactor', effort: 'high' },
      },
    }),
  );
  const resolved = I.resolveRoleMap({ cwd, homeDir: home });
  assert.equal(resolved.budget, 'large');
  assert.deepEqual(resolved.roles.feature, [{ model: 'proj-feature', effort: 'xhigh' }]);
  assert.deepEqual(resolved.roles['bug-fix'], [{ model: 'user-bug', effort: 'high' }]);
  assert.deepEqual(resolved.roles.refactoring, [{ model: 'proj-refactor', effort: 'high' }]);
});

test('budget caps clamp roles and never clamp inherit', () => {
  assert.equal(I.clampEffort('max', 'large'), 'xhigh');
  assert.equal(I.clampEffort('xhigh', 'medium'), 'high');
  assert.equal(I.clampEffort('high', 'small'), 'medium');
  assert.equal(I.clampEffort('low', 'small'), 'low');
  assert.equal(I.clampEffort('inherit', 'small'), 'inherit');

  const cwd = tempDir('deep-rm-cwd-');
  const home = tempDir('deep-rm-home-');
  writeConfig(
    cwd,
    JSON.stringify({
      version: 1,
      budget: 'small',
      roles: {
        feature: { model: 'm-feature', effort: 'xhigh' },
        hillclimb: { model: 'm-hill', effort: 'inherit' },
        'arena-runners': [
          { model: 'm-a', effort: 'xhigh' },
          { model: 'm-b', effort: 'inherit' },
        ],
      },
    }),
  );
  const resolved = I.resolveRoleMap({ cwd, homeDir: home });
  assert.equal(resolved.budget, 'small');
  assert.deepEqual(resolved.roles.feature, [{ model: 'm-feature', effort: 'medium' }]);
  assert.deepEqual(resolved.roles.hillclimb, [{ model: 'm-hill', effort: 'inherit' }]);
  assert.deepEqual(resolved.roles['arena-runners'], [
    { model: 'm-a', effort: 'medium' },
    { model: 'm-b', effort: 'inherit' },
  ]);
  for (const specs of Object.values(resolved.roles)) {
    for (const spec of specs) {
      assert.ok(spec.effort === 'inherit' || ['low', 'medium'].includes(spec.effort));
    }
  }
});

test('malformed JSONC is ignored with a warning and defaults remain in effect', () => {
  const cwd = tempDir('deep-rm-cwd-');
  const home = tempDir('deep-rm-home-');
  writeConfig(cwd, '{"version": 1, "roles": {');
  const resolved = I.resolveRoleMap({ cwd, homeDir: home });
  assert.ok(resolved.warnings.some(w => /malformed/i.test(w)));
  assert.deepEqual(resolved.roles.feature, [{ model: 'claude-opus-5-5', effort: 'xhigh' }]);
});

test('unknown role keys are ignored with a warning while valid roles apply', () => {
  const cwd = tempDir('deep-rm-cwd-');
  const home = tempDir('deep-rm-home-');
  writeConfig(
    cwd,
    JSON.stringify({
      version: 1,
      roles: {
        'hardest tasks': { model: 'nope', effort: 'high' },
        feature: { model: 'ok-model', effort: 'high' },
      },
    }),
  );
  const resolved = I.resolveRoleMap({ cwd, homeDir: home });
  assert.ok(resolved.warnings.some(w => /unknown role/i.test(w)));
  assert.deepEqual(resolved.roles.feature, [{ model: 'ok-model', effort: 'high' }]);
});

test('ModelSpec | ModelSpec[] normalization and role label mapping', () => {
  const warnings = [];
  assert.deepEqual(I.normalizeSpecs('model-x', 'feature', warnings), [
    { model: 'model-x', effort: 'inherit' },
  ]);
  assert.deepEqual(I.normalizeSpecs({ model: 'model-y' }, 'feature', warnings), [
    { model: 'model-y', effort: 'inherit' },
  ]);
  assert.deepEqual(
    I.normalizeSpecs(
      [
        { model: 'a', effort: 'high' },
        { model: 'b', effort: 'inherit' },
      ],
      'arena-runners',
      warnings,
    ),
    [
      { model: 'a', effort: 'high' },
      { model: 'b', effort: 'inherit' },
    ],
  );
  assert.deepEqual(I.ROLE_LABELS, {
    feature: 'feature',
    refactoring: 'refactoring',
    'bug-fix': 'bug-fix',
    'perf-issue': 'perf-issue',
    hillclimb: 'hillclimb',
    'judgment-and-prose': 'judgment and prose',
    'arena-runners': 'arena runners',
    'arena-cross-judge-pool': 'arena cross-judge pool',
    'swarm-workers': 'swarm workers',
    'interrogate-reviewers': 'interrogate reviewers',
  });
  for (const key of I.ROLE_KEYS) assert.equal(typeof I.ROLE_LABELS[key], 'string');
});

test('role section states fallback order and is byte-stable when config is unchanged', () => {
  const cwd = tempDir('deep-rm-cwd-');
  const home = tempDir('deep-rm-home-');
  const first = I.resolveRoleMap({ cwd, homeDir: home });
  const second = I.resolveRoleMap({ cwd, homeDir: home });
  const section1 = I.renderRoleSection(first);
  const section2 = I.renderRoleSection(second);
  assert.equal(section1, section2);
  assert.match(section1, /never retry that identifier/i);
  assert.match(section1, /next candidate/i);
  assert.match(section1, /session model/i);
  assert.match(
    section1,
    /arena-runners: claude-fable-5-2 \(high\); claude-opus-5-5 \(high\); google\/gemini-4-neon \(xhigh\)/,
  );
  assert.match(
    section1,
    /arena-cross-judge-pool: claude-opus-5-5 \(high\); google\/gemini-4-neon \(xhigh\)/,
  );
  assert.equal(I.hashBlock(I.buildBlock('skill', section1)), I.hashBlock(I.buildBlock('skill', section2)));
});

test('role-map snapshot captured at activation ignores live config edits until re-activation', async () => {
  const tempHome = tempDir('deep-rm-home-snap-');
  const previousHome = process.env.HOME;
  process.env.HOME = tempHome;
  try {
    const cwd = tempDir('deep-rm-cwd-snap-');
    writeConfig(
      cwd,
      JSON.stringify({ version: 1, roles: { feature: { model: 'model-a', effort: 'high' } } }),
    );
    const host = createMockHost({ cwd });
    factory(host.cmd);
    host.emit('skill_loaded', { name: 'deep-mode' });
    const firstActivation = await host.callTool('deep_mode_activate');
    assert.equal(firstActivation.ok, true);
    const firstState = host.state.get(I.STATE_KEY);
    assert.match(firstState.block, /model-a/);
    const firstBlock = await host.invokeAppendSystemPrompt();

    writeConfig(
      cwd,
      JSON.stringify({ version: 1, roles: { feature: { model: 'model-b', effort: 'high' } } }),
    );
    const still = await host.invokeAppendSystemPrompt();
    assert.equal(still, firstBlock);
    assert.doesNotMatch(still, /model-b/);

    await host.callTool('deep_mode_off');
    host.emit('skill_loaded', { name: 'deep-mode' });
    const secondActivation = await host.callTool('deep_mode_activate');
    assert.equal(secondActivation.ok, true);
    const secondState = host.state.get(I.STATE_KEY);
    assert.match(secondState.block, /model-b/);
    assert.notEqual(secondState.blockHash, firstState.blockHash);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});
