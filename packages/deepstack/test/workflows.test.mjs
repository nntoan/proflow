import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLAYBOOKS, PRINCIPLES } from '../scripts/audit.mjs';
import { DEEP_ROOT } from './helpers/load-mod.mjs';

const skill = readFileSync(join(DEEP_ROOT, 'skills', 'deep-mode', 'SKILL.md'), 'utf8');
const playbookDir = join(DEEP_ROOT, 'skills', 'deep-mode', 'playbooks');

test('deep-mode references all 22 playbooks and all 24 principles, and the links resolve', () => {
  for (const name of PLAYBOOKS) {
    assert.ok(skill.includes(`playbooks/${name}.md`), `missing playbook reference: ${name}`);
    assert.ok(existsSync(join(playbookDir, `${name}.md`)), `missing playbook file: ${name}`);
  }
  for (const id of PRINCIPLES) {
    const link = `../principle-${id}/SKILL.md`;
    assert.ok(skill.includes(link), `missing principle reference: ${id}`);
    assert.ok(existsSync(join(DEEP_ROOT, 'skills', `principle-${id}`, 'SKILL.md')), `missing principle file: ${id}`);
  }
  assert.equal(readdirSync(playbookDir).filter(f => f.endsWith('.md')).length, 22);
});

test('deep-mode enforces the cite-only-if-read rule and the full router behavior list', () => {
  assert.match(skill, /Cite only principles whose leaf skill file you read\s+this session/i);
  assert.match(skill, /restate the user's goal/i);
  assert.match(skill, /Copy its steps into the todo\/task ledger/i);
  assert.match(skill, /## Non-negotiables/);
  assert.match(skill, /Always pause\*\*\s+for irreversible/i);
  assert.match(skill, /worker\.md before anything\s+else/);
  assert.match(skill, /fresh subagent|fresh subagents/i);
  assert.match(skill, /background/i);
  assert.match(skill, /file pointers/i);
  assert.match(skill, /one level deep/i);
  assert.match(skill, /Writing the reply/i);
  assert.match(skill, /measured, inferred, or guess/i);
  for (const role of [
    'feature',
    'refactoring',
    'bug-fix',
    'perf-issue',
    'hillclimb',
    'judgment-and-prose',
    'arena-runners',
    'arena-cross-judge-pool',
    'swarm-workers',
    'interrogate-reviewers',
  ]) {
    assert.ok(skill.includes(role), `missing model role: ${role}`);
  }
});

test('no playbook contains nested-subagent fan-out instructions', () => {
  const nestedPatterns = [
    /\bnested sub-?agents?\b/i,
    /\bsub-sub-?agents?\b/i,
    /\bsubagent (?:must|should|can|may) (?:spawn|start|create|delegate) (?:another )?(?:sub)?agent/i,
    /\bask (?:a |the )?subagent to (?:spawn|start|delegate)/i,
    /\bwait(?:s|ing)? on a nested (?:sub)?agent\b/i,
  ];
  for (const name of PLAYBOOKS) {
    const content = readFileSync(join(playbookDir, `${name}.md`), 'utf8');
    for (const pattern of nestedPatterns) {
      assert.doesNotMatch(content, pattern, `${name}.md matched ${pattern}`);
    }
  }
});

test('core playbooks include evidence/verification expectations', () => {
  for (const name of ['investigation', 'bug-fix', 'feature', 'refactoring', 'hillclimb', 'shipping']) {
    const content = readFileSync(join(playbookDir, `${name}.md`), 'utf8');
    assert.match(content, /verif|prove|evidence|test/i, `${name}.md lacks verification language`);
  }
});

test('PR playbooks use direct forge commands instead of the missing watch-pr helper', () => {
  for (const name of ['babysit', 'shipping']) {
    const content = readFileSync(join(playbookDir, `${name}.md`), 'utf8');
    assert.doesNotMatch(content, /scripts\/watch-pr/);
    assert.match(content, /gh pr checks <pr> --watch/);
  }
});

test('worker contract enforces single-level delegation', () => {
  const worker = readFileSync(join(DEEP_ROOT, 'skills', 'deep-mode', 'worker.md'), 'utf8');
  assert.match(worker, /Do not start another agent/);
  assert.match(worker, /Delegation is one level deep/);
  assert.doesNotMatch(worker, /If you start an agent/);
});

test('skills and playbooks contain no hard-coded Cursor-style model slugs', () => {
  const slug = /\b(?:claude-[a-z]+-\d[\w.-]*-(?:fast|xhigh|high|medium|low)|gemini-\d+-[a-z]+-(?:fast|xhigh|high|medium|low)|(?:grok|gpt)-\d[\w.-]*-(?:fast|xhigh|high|medium|low))\b/i;
  const files = [join(DEEP_ROOT, 'skills', 'deep-mode', 'SKILL.md')];
  for (const name of PLAYBOOKS) files.push(join(playbookDir, `${name}.md`));
  for (const file of files) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), slug, file);
  }
});

test('deep-setup contains detect-models, budget, scope, and write steps', () => {
  const setup = readFileSync(join(DEEP_ROOT, 'skills', 'deep-setup', 'SKILL.md'), 'utf8');
  assert.match(setup, /Detect available models/i);
  assert.match(setup, /budget/i);
  assert.match(setup, /user scope|project scope/i);
  assert.match(setup, /Write the complete file/i);
  assert.match(setup, /"version": 1/);
  for (const role of [
    'feature',
    'refactoring',
    'bug-fix',
    'perf-issue',
    'hillclimb',
    'judgment-and-prose',
    'arena-runners',
    'arena-cross-judge-pool',
    'swarm-workers',
    'interrogate-reviewers',
  ]) {
    assert.ok(setup.includes(role), `deep-setup missing role: ${role}`);
  }
});
