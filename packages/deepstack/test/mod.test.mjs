import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createMockHost } from './helpers/mock-mod-api.mjs';
import { DEEP_ROOT, loadMod } from './helpers/load-mod.mjs';

const tempHome = mkdtempSync(join(tmpdir(), 'deep-home-mod-'));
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
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), 'deep-cwd-mod-'));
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

test('deepstack mode starts off with no injected guidance and no indicator', async () => {
  const host = makeHost();
  assert.equal(await host.invokeAppendSystemPrompt(), undefined);
  assert.equal(host.ui.status, null);
  assert.equal(host.state.get(I.STATE_KEY), undefined);
});

test('explicit skill invocation arms deep_mode_activate, which pins mode, indicator, and block', async () => {
  const host = makeHost();
  host.emit('skill_loaded', { name: 'deep-mode' });
  assert.equal(host.state.get(I.STATE_KEY), undefined);

  const result = await host.callTool('deep_mode_activate');
  assert.equal(result.ok, true);
  assert.equal(result.content[0].text, 'deep-mode on');
  const state = host.state.get(I.STATE_KEY);
  assert.equal(state.active, true);
  assert.equal(state.skill, 'deep-mode');
  assert.equal(typeof state.block, 'string');
  assert.equal(state.blockHash, I.hashBlock(state.block));
  assert.equal(host.ui.status, '◆ deep-mode on');
  assert.equal(host.ui.statusCalls.at(-1), '◆ deep-mode on');

  const block = await host.invokeAppendSystemPrompt();
  assert.equal(block, state.block);
  assert.match(block, /Deepstack mode/);
  assert.match(block, /## Non-negotiables/);
  assert.match(block, /## Principles/);
  assert.match(block, /## Model roles/);
  for (const role of I.ROLE_KEYS) {
    assert.match(block, new RegExp(`${role}:`));
  }

  assert.equal(host.entries.at(-1).customType, I.CUSTOM_TYPE);
  const data = host.entries.at(-1).data;
  assert.equal(data.active, true);
  assert.equal(data.skill, 'deep-mode');
  assert.match(data.roleSection, /## Model roles/);

  const tool = host.tools.get('deep_mode_activate');
  assert.ok(tool);
  assert.equal(tool.readOnly, true);
  assert.deepEqual(tool.schema.input_schema.properties, {});
  assert.deepEqual(tool.schema.input_schema.required, []);
});

test('activation tool refuses without an explicit invocation gate and after the run ends', async () => {
  const host = makeHost();
  const refused = await host.callTool('deep_mode_activate');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /explicit \/deep-mode invocation/);
  assert.equal(host.state.get(I.STATE_KEY), undefined);
  assert.equal(await host.invokeAppendSystemPrompt(), undefined);

  host.emit('skill_loaded', { name: 'deep-mode' });
  host.emit('run_end', {});
  const refusedAfterRun = await host.callTool('deep_mode_activate');
  assert.equal(refusedAfterRun.ok, false);
  assert.equal(host.state.get(I.STATE_KEY), undefined);

  host.emit('skill_loaded', { name: 'tdd' });
  const refusedAfterOtherSkill = await host.callTool('deep_mode_activate');
  assert.equal(refusedAfterOtherSkill.ok, false);
});

test('invalid arguments and off-while-off leave mode unchanged while active mode remains active', async () => {
  const offHost = makeHost();
  offHost.emit('skill_loaded', { name: 'deep-mode' });
  // Invalid args: the skill renders usage and calls neither tool.
  assert.equal(offHost.state.get(I.STATE_KEY), undefined);
  const offWhileOff = await offHost.callTool('deep_mode_off');
  assert.equal(offWhileOff.ok, true);
  assert.match(offWhileOff.content[0].text, /already off/i);
  assert.equal(offHost.state.get(I.STATE_KEY)?.active ?? false, false);
  assert.equal(await offHost.invokeAppendSystemPrompt(), undefined);

  const activeHost = makeHost();
  await activate(activeHost);
  const before = activeHost.state.get(I.STATE_KEY);
  activeHost.emit('skill_loaded', { name: 'deep-mode' });
  // Invalid args while active: the skill does not call activate or off.
  const afterInvalid = activeHost.state.get(I.STATE_KEY);
  assert.equal(afterInvalid.active, true);
  assert.equal(afterInvalid.blockHash, before.blockHash);
  assert.equal(await activeHost.invokeAppendSystemPrompt(), before.block);
});

test('repeated deep-mode and other skills leave active mode unchanged', async () => {
  const host = makeHost();
  await activate(host);
  const before = host.state.get(I.STATE_KEY);

  host.emit('skill_loaded', { name: 'deep-mode' });
  const again = await host.callTool('deep_mode_activate');
  assert.equal(again.ok, true);
  assert.match(again.content[0].text, /already active/i);

  host.emit('skill_loaded', { name: 'tdd' });
  host.emit('activate_skill', { name: 'deep-mode' });

  const afterState = host.state.get(I.STATE_KEY);
  assert.equal(afterState.active, true);
  assert.equal(afterState.blockHash, before.blockHash);
});

test('other skills invoked while off do not create a mode', async () => {
  const host = makeHost();
  host.emit('skill_loaded', { name: 'tdd' });
  host.emit('skill_loaded', { name: 'why' });
  assert.equal(host.state.get(I.STATE_KEY), undefined);
  assert.equal(await host.invokeAppendSystemPrompt(), undefined);
  assert.equal(host.ui.status, null);
});

test('the injected block is byte-identical across rounds', async () => {
  const host = makeHost();
  await activate(host);
  const state = host.state.get(I.STATE_KEY);
  const first = await host.invokeAppendSystemPrompt();
  const second = await host.invokeAppendSystemPrompt();
  assert.equal(first, second);
  assert.equal(first, state.block);
  assert.equal(I.hashBlock(first), state.blockHash);
});

test('deep_mode_off tool is registered read-only, clears state, indicator, and is idempotent', async () => {
  const host = makeHost();
  await activate(host);

  const tool = host.tools.get('deep_mode_off');
  assert.ok(tool);
  assert.equal(tool.schema.name, 'deep_mode_off');
  assert.equal(tool.readOnly, true);
  assert.deepEqual(tool.schema.input_schema.required, []);
  assert.deepEqual(tool.schema.input_schema.properties, {});

  host.emit('skill_loaded', { name: 'deep-mode' });
  const result = await host.callTool('deep_mode_off');
  assert.equal(result.ok, true);
  assert.equal(result.content[0].text, 'deep-mode off');
  const state = host.state.get(I.STATE_KEY);
  assert.equal(state.active, false);
  assert.equal(state.skill, null);
  assert.equal(await host.invokeAppendSystemPrompt(), undefined);
  assert.equal(host.ui.status, null);
  assert.deepEqual(host.entries.at(-1).data, { active: false, skill: null });

  const again = await host.callTool('deep_mode_off');
  assert.equal(again.ok, true);
  assert.match(again.content[0].text, /already off/i);
});

test('SKILL.md documents the $ARGUMENTS exit, activation, and usage protocol', () => {
  const skill = readFileSync(join(DEEP_ROOT, 'skills', 'deep-mode', 'SKILL.md'), 'utf8');
  assert.match(skill, /deep_mode_off/);
  assert.match(skill, /deep_mode_activate/);
  assert.match(skill, /\/deep-mode off/);
  assert.match(skill, /Usage: \/deep-mode \(enter mode\) or \/deep-mode off \(exit mode\)/);
  assert.match(skill, /without changing the\s+active mode/);
  assert.match(skill, /Do not call `deep_mode_activate` or `deep_mode_off`/);
});

test('status indicator is capability-gated', async () => {
  const host = makeHost({ capabilities: { status: false, surface: false } });
  await activate(host);
  assert.equal(host.state.get(I.STATE_KEY).active, true);
  assert.equal(host.ui.statusCalls.length, 0);
  assert.equal(host.ui.widgets.length, 0);
  assert.ok(await host.invokeAppendSystemPrompt());
});
