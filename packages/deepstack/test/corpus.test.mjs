import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  auditPackage,
  OFFLINE_NETWORK_RE,
  PLAYBOOKS,
  parseFrontmatter,
  PRINCIPLES,
  WORKFLOW_SKILLS,
} from '../scripts/audit.mjs';
import { DEEP_ROOT } from './helpers/load-mod.mjs';

const result = auditPackage(DEEP_ROOT);
const skillsDir = join(DEEP_ROOT, 'skills');
const playbookDir = join(skillsDir, 'deep-mode', 'playbooks');

test('audit reports exact corpus counts and zero errors', () => {
  assert.equal(result.ok, true, JSON.stringify(result.errors.slice(0, 10), null, 2));
  assert.equal(result.counts.workflow, 35);
  assert.equal(result.counts.principles, 24);
  assert.equal(result.counts.playbooks, 22);
  assert.equal(result.counts.agents, 2);
  assert.equal(result.counts.guidePages, 10);
  assert.equal(result.errors.filter(e => e.code === 'broken-link').length, 0);
  assert.equal(result.errors.filter(e => e.code === 'forbidden-token').length, 0);
  assert.equal(result.errors.filter(e => e.code === 'frontmatter').length, 0);
});

test('dropped items are absent', () => {
  assert.equal(existsSync(join(skillsDir, 'make-bot-ui')), false);
  assert.equal(existsSync(join(DEEP_ROOT, 'automations', 'benny')), false);
  const allMarkdown = readdirSync(skillsDir)
    .flatMap(entry => {
      const full = join(skillsDir, entry, 'SKILL.md');
      return existsSync(full) ? [full] : [];
    })
    .map(file => readFileSync(file, 'utf8'))
    .join('\n');
  assert.doesNotMatch(allMarkdown, /\bmake-bot-ui\b/i);
});

test('every skill frontmatter has valid name/description and no host-only fields', () => {
  const dirs = readdirSync(skillsDir).filter(entry => existsSync(join(skillsDir, entry, 'SKILL.md')));
  assert.equal(dirs.length, WORKFLOW_SKILLS.length + PRINCIPLES.length);
  for (const dir of dirs) {
    const text = readFileSync(join(skillsDir, dir, 'SKILL.md'), 'utf8');
    const { meta, body } = parseFrontmatter(text);
    assert.ok(meta, `${dir}: frontmatter missing`);
    assert.equal(meta.name, dir, `${dir}: name mismatch`);
    assert.match(meta.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${dir}: invalid name`);
    assert.ok(meta.name.length <= 64, `${dir}: name too long`);
    assert.ok(meta.description && meta.description.length <= 1024, `${dir}: description invalid`);
    for (const bad of ['icon', 'color', 'paths']) {
      assert.equal(Object.prototype.hasOwnProperty.call(meta, bad), false, `${dir}: has ${bad}`);
    }
    assert.ok(body.trim().length > 0, `${dir}: empty body`);
  }
  const skillNames = new Set(dirs.filter(d => !d.startsWith('principle-')));
  assert.deepEqual([...skillNames].sort(), [...WORKFLOW_SKILLS].sort());
  const principleNames = new Set(dirs.filter(d => d.startsWith('principle-')).map(d => d.replace(/^principle-/, '')));
  assert.deepEqual([...principleNames].sort(), [...PRINCIPLES].sort());
});

test('all relative links resolve and all playbooks exist', () => {
  assert.deepEqual(
    readdirSync(playbookDir).filter(f => f.endsWith('.md')).map(f => f.replace(/\.md$/, '')).sort(),
    [...PLAYBOOKS].sort(),
  );
  assert.equal(result.errors.filter(e => e.code === 'broken-link').length, 0);
  assert.equal(result.errors.filter(e => e.code === 'missing-playbook').length, 0);
});

test('attribution and pstack license/version are present', () => {
  const license = readFileSync(join(DEEP_ROOT, 'LICENSE.pstack'), 'utf8');
  assert.match(license, /MIT License/);
  assert.match(license, /Lauren Tan/);
  const attribution = readFileSync(join(DEEP_ROOT, 'ATTRIBUTION.md'), 'utf8');
  assert.match(attribution, /pstack/);
  assert.match(attribution, /0\.15\.51/);
  assert.match(attribution, /LICENSE\.pstack/);
  assert.match(attribution, /setup-pstack/);
  assert.match(attribution, /arena-cross-judge-pool/);
  assert.match(readFileSync(join(DEEP_ROOT, 'LICENSE'), 'utf8'), /MIT License/);
});

test('shipped helper launchers are executable', () => {
  if (process.platform === 'win32') return;
  for (const rel of [
    'skills/show-me-your-work/scripts/log.sh',
    'skills/statechart/scripts/statechart',
  ]) {
    const file = join(DEEP_ROOT, rel);
    assert.ok(existsSync(file), `${rel} missing`);
    assert.notEqual(statSync(file).mode & 0o111, 0, `${rel} must be executable`);
  }
});

test('no proflow dependency or workspace import is present', () => {
  const pkgText = readFileSync(join(DEEP_ROOT, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgText);
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(pkg.devDependencies ?? {}, {});
  assert.doesNotMatch(pkgText, /@nntoan\/proflow/);
  assert.equal(pkg.name, '@ultra-cmd/deepstack');
  assert.equal(result.errors.filter(e => e.code === 'proflow-dependency').length, 0);
});

test('offline allowlist holds and representative core playbooks need no network', () => {
  assert.equal(result.errors.filter(e => e.code === 'offline-network').length, 0);
  for (const name of ['investigation', 'bug-fix', 'feature', 'refactoring', 'hillclimb']) {
    const content = readFileSync(join(playbookDir, `${name}.md`), 'utf8');
    assert.doesNotMatch(content, OFFLINE_NETWORK_RE, `${name}.md mentions a network requirement`);
  }
});
