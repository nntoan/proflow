import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEEP_ROOT } from './helpers/load-mod.mjs';

const EXTERNAL_SKILLS = [
  'statechart',
  'create-formal-verification-skill',
  'maintain-formal-verification-skill',
  'create-verification-skill',
  'maintain-verification-skill',
];

test('external-toolchain skills contain prerequisite preflight and fail-fast guidance', () => {
  for (const name of EXTERNAL_SKILLS) {
    const content = readFileSync(join(DEEP_ROOT, 'skills', name, 'SKILL.md'), 'utf8');
    assert.match(content, /## External toolchain preflight/i, `${name}: missing preflight heading`);
    assert.match(content, /prerequisite|required external/i, `${name}: missing prerequisite check`);
    assert.match(content, /missing/i, `${name}: missing missing-prerequisite guidance`);
    assert.match(content, /install|next-step|guidance/i, `${name}: missing actionable guidance`);
    assert.match(content, /no partial work/i, `${name}: missing no-partial-work rule`);
    assert.match(content, /Never assume|not bundled|optional/i, `${name}: missing bundled-toolchain assumption`);
  }
});

test('statechart ships its runtime helper scripts and documents the runtime preflight', () => {
  const scripts = join(DEEP_ROOT, 'skills', 'statechart', 'scripts');
  for (const rel of [
    'statechart',
    'statechart.ts',
    'ir.ts',
    'run.ts',
    'pipeline.ts',
    'worker.ts',
    'lean/Extract.lean',
    'lean/pipeline.ts',
  ]) {
    assert.ok(existsSync(join(scripts, rel)), `missing statechart runtime file: ${rel}`);
  }
  if (process.platform !== 'win32') {
    assert.notEqual(statSync(join(scripts, 'statechart')).mode & 0o111, 0, 'statechart launcher must be executable');
  }
  const skill = readFileSync(join(DEEP_ROOT, 'skills', 'statechart', 'SKILL.md'), 'utf8');
  assert.match(skill, /Node 22\.18/);
  assert.match(skill, /helper scripts under `scripts\/` are included/);
});
