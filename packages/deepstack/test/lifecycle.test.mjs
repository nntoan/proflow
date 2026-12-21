import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createMockHost } from './helpers/mock-mod-api.mjs';
import { loadMod } from './helpers/load-mod.mjs';

const tempHome = mkdtempSync(join(tmpdir(), 'deep-home-life-'));
const previousHome = process.env.HOME;
process.env.HOME = tempHome;
after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

const mod = await loadMod();
const factory = mod.default;
const I = mod.internals;

function makeHost(options = {}) {
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), 'deep-cwd-life-'));
  const host = createMockHost({ ...options, cwd });
  factory(host.cmd);
  return host;
}

async function activate(host) {
  host.emit('skill_loaded', { name: 'deep-mode' });
  const result = await host.callTool('deep_mode_activate');
  assert.equal(result.ok, true);
  return result;
}

test('session custom entries record activations and exits', async () => {
  const host = makeHost();
  await activate(host);
  assert.equal(host.entries.length, 1);
  assert.equal(host.entries[0].customType, I.CUSTOM_TYPE);
  const data = host.entries[0].data;
  assert.equal(data.active, true);
  assert.equal(data.skill, 'deep-mode');
  assert.match(data.roleSection, /## Model roles/);
  await host.callTool('deep_mode_off');
  assert.equal(host.entries.length, 2);
  assert.deepEqual(host.entries[1].data, { active: false, skill: null });
});

test('startup source applies launch flag and rejects invalid values', async () => {
  const onHost = makeHost({ flags: { 'deep-mode': 'on' } });
  await onHost.sessionStart('startup');
  assert.equal(onHost.state.get(I.STATE_KEY).active, true);
  assert.equal(onHost.ui.status, '◆ deep-mode on');

  const offHost = makeHost({ flags: { 'deep-mode': 'off' } });
  await offHost.sessionStart('startup');
  assert.equal(offHost.state.get(I.STATE_KEY).active, false);
  assert.equal(await offHost.invokeAppendSystemPrompt(), undefined);

  const badHost = makeHost({ flags: { 'deep-mode': 'bogus' } });
  await badHost.sessionStart('startup');
  assert.equal(badHost.state.get(I.STATE_KEY).active, false);
  assert.equal(badHost.state.get(I.STATE_KEY).active, false);
  assert.equal(await badHost.invokeAppendSystemPrompt(), undefined);
  assert.ok(badHost.ui.notifications.some(n => /invalid.*deep-mode/i.test(n.message)));
});

test('resume restores active mode and indicator; missing or unknown record starts off with notice', async () => {
  const active = { customType: I.CUSTOM_TYPE, data: { active: true, skill: 'deep-mode' } };
  const activeHost = makeHost({ sessionEntries: [active] });
  await activeHost.sessionStart('resume');
  const state = activeHost.state.get(I.STATE_KEY);
  assert.equal(state.active, true);
  assert.equal(activeHost.ui.status, '◆ deep-mode on');
  assert.ok(await activeHost.invokeAppendSystemPrompt());

  const inactiveHost = makeHost();
  await inactiveHost.sessionStart('resume');
  assert.equal(inactiveHost.state.get(I.STATE_KEY).active, false);
  assert.equal(await inactiveHost.invokeAppendSystemPrompt(), undefined);

  const unknownHost = makeHost({
    sessionEntries: [{ customType: I.CUSTOM_TYPE, data: { active: true, skill: 'other-skill' } }],
  });
  await unknownHost.sessionStart('resume');
  assert.equal(unknownHost.state.get(I.STATE_KEY).active, false);
  assert.ok(unknownHost.ui.notifications.some(n => /unknown/i.test(n.message)));
});

test('resume restores activation-time role snapshot after config changes while dormant', async () => {
  const savedHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), 'deep-home-snap-'));
  process.env.HOME = home;
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'deep-cwd-snap-'));
    const configDir = join(cwd, '.commandcode');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'deep-models.json'),
      JSON.stringify({ version: 1, roles: { feature: { model: 'model-a', effort: 'high' } } }),
    );

    const hostA = makeHost({ cwd });
    await activate(hostA);
    const saved = hostA.state.get(I.STATE_KEY);
    assert.match(saved.block, /model-a/);
    const activeEntry = hostA.entries.at(-1);
    assert.match(activeEntry.data.roleSection, /model-a/);

    writeFileSync(
      join(configDir, 'deep-models.json'),
      JSON.stringify({ version: 1, roles: { feature: { model: 'model-b', effort: 'high' } } }),
    );

    const hostB = createMockHost({
      cwd,
      sessionEntries: hostA.entries.map(entry => ({ ...entry, data: { ...entry.data } })),
    });
    factory(hostB.cmd);
    await hostB.sessionStart('resume');
    const restored = hostB.state.get(I.STATE_KEY);
    assert.equal(restored.active, true);
    assert.equal(restored.blockHash, saved.blockHash);
    assert.equal(restored.block, saved.block);
    assert.match(restored.block, /model-a/);
    assert.doesNotMatch(restored.block, /model-b/);
  } finally {
    process.env.HOME = savedHome;
  }
});

test('reload preserves cmd.state, block, and redraws the indicator', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'deep-cwd-reload-'));
  const hostA = makeHost({ cwd });
  await activate(hostA);
  const savedState = hostA.state.get(I.STATE_KEY);
  const savedEntries = hostA.entries.map(entry => ({ ...entry }));

  const hostB = createMockHost({
    cwd,
    sessionEntries: savedEntries,
    stateInitial: { [I.STATE_KEY]: savedState },
  });
  factory(hostB.cmd);
  await hostB.sessionStart('reload');
  const stateB = hostB.state.get(I.STATE_KEY);
  assert.equal(stateB.active, true);
  assert.equal(stateB.blockHash, savedState.blockHash);
  assert.equal(hostB.ui.status, '◆ deep-mode on');
  assert.equal(await hostB.invokeAppendSystemPrompt(), savedState.block);
});

test('concurrent sessions are isolated (one active, one off)', async () => {
  const cwdA = mkdtempSync(join(tmpdir(), 'deep-cwd-a-'));
  const cwdB = mkdtempSync(join(tmpdir(), 'deep-cwd-b-'));
  const hostA = makeHost({ cwd: cwdA });
  const hostB = makeHost({ cwd: cwdB });

  await activate(hostA);
  assert.equal(hostA.state.get(I.STATE_KEY).active, true);
  assert.equal(hostB.state.get(I.STATE_KEY), undefined);
  assert.equal(await hostB.invokeAppendSystemPrompt(), undefined);
  assert.equal(hostB.ui.status, null);

  await activate(hostB);
  assert.equal(hostB.state.get(I.STATE_KEY).active, true);
  assert.equal(hostA.state.get(I.STATE_KEY).active, true);
  await hostA.callTool('deep_mode_off');
  assert.equal(hostA.state.get(I.STATE_KEY).active, false);
  assert.equal(hostB.state.get(I.STATE_KEY).active, true);
  assert.equal(hostB.ui.status, '◆ deep-mode on');
});

test('onSessionEnd clears the indicator; reload keeps durable state', async () => {
  const host = makeHost();
  await activate(host);
  await host.sessionEnd('shutdown');
  assert.equal(host.ui.status, null);
  assert.equal(host.state.get(I.STATE_KEY).active, false);

  const reloadHost = makeHost();
  await activate(reloadHost);
  await reloadHost.sessionEnd('reload');
  assert.equal(reloadHost.ui.status, null);
  assert.equal(reloadHost.state.get(I.STATE_KEY).active, true);
});

test('headless capability suppresses badge/widget while keeping mode active', async () => {
  const host = makeHost({ capabilities: { status: false, surface: false } });
  await host.sessionStart('startup');
  await activate(host);
  assert.equal(host.state.get(I.STATE_KEY).active, true);
  assert.equal(host.ui.statusCalls.length, 0);
  assert.equal(host.ui.widgets.length, 0);
  assert.ok(await host.invokeAppendSystemPrompt());
});

test('permission mode changes leave deepstack mode untouched (orthogonal)', async () => {
  const host = makeHost();
  await activate(host);
  const before = host.state.get(I.STATE_KEY);
  for (const mode of ['default', 'accept-edits', 'plan', 'yolo', 'dont-ask', 'plan', 'default']) {
    host.emit('permission_mode_changed', { mode });
  }
  const afterState = host.state.get(I.STATE_KEY);
  assert.equal(afterState.active, true);
  assert.equal(afterState.blockHash, before.blockHash);
  assert.equal(await host.invokeAppendSystemPrompt(), before.block);
  assert.equal(host.ui.status, '◆ deep-mode on');
  assert.equal(host.hooks.has('onPermissionRequest'), false);
  assert.equal(host.eventHandlers.has('permission_mode_changed'), false);
});

test('compaction events re-supply the same block and keep mode active', async () => {
  const host = makeHost();
  await activate(host);
  const before = host.state.get(I.STATE_KEY);
  host.emit('compaction_start', {});
  host.emit('compaction_done', { tokensSaved: 120 });
  const block = await host.invokeAppendSystemPrompt();
  assert.equal(block, before.block);
  assert.equal(host.state.get(I.STATE_KEY).active, true);
  assert.equal(host.ui.status, '◆ deep-mode on');
});
