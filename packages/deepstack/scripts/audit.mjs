import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WORKFLOW_SKILLS = [
  'deep-mode', 'deep-help', 'deep-setup',
  'in-your-own-words', 'sharpen', 'reframe', 'how', 'why', 'recall',
  'ketchup', 'ketchup-video', 'blast-radius', 'architect', 'arena', 'swarm', 'interrogate', 'automate-me',
  'reflect', 'correct', 'no-prose', 'teach', 'tdd', 'benchmark-checklist', 'no-comments', 'typescript-best-practices', 'figure-it-out',
  'show-me-your-work', 'create-verification-skill', 'maintain-verification-skill',
  'create-formal-verification-skill', 'maintain-formal-verification-skill', 'statechart',
  'unslop', 'bro', 'technical-writing',
];

export const PRINCIPLES = [
  'laziness-protocol', 'foundational-thinking', 'redesign-from-first-principles', 'attack-the-premise',
  'subtract-before-you-add', 'minimize-reader-load', 'outcome-oriented-execution', 'experience-first',
  'exhaust-the-design-space', 'build-the-lever', 'model-the-domain', 'boundary-discipline',
  'type-system-discipline', 'make-operations-idempotent', 'migrate-callers-then-delete-legacy-apis',
  'separate-before-serializing-shared-state', 'prove-it-works', 'fix-root-causes',
  'sequence-verifiable-units', 'test-behavior-not-implementation', 'explain-the-number',
  'guard-the-context-window', 'never-block-on-the-human', 'encode-lessons-in-structure',
];

export const PLAYBOOKS = [
  'investigation', 'bug-fix', 'perf-issue', 'hillclimb', 'runtime-forensics', 'trace-forensics',
  'feature', 'refactoring', 'prototype', 'visual-parity', 'authoring-a-skill', 'eval', 'babysit',
  'shipping', 'autonomous-run', 'autopilot-full', 'autopilot-stack', 'session-pickup',
  'pause-safely', 'multi-phase-plan', 'worktree-cleanup', 'opening-a-pr',
];

export const AGENTS = ['deep-agent.md', 'comment-sicko.md'];
export const RESERVED_AGENT_NAMES = new Set(['explore', 'plan', 'review', 'general']);

export const FORBIDDEN_TOKENS = [
  { id: 'cursor-path', re: /\.cursor\b/i },
  { id: 'pstack-models', re: /pstack-models\.mdc/i },
  { id: 'agent-transcripts', re: /agent-transcripts/i },
  { id: 'cursor-team-kit', re: /cursor-team-kit/i },
  { id: 'bugbot', re: /\bBugbot\b/i },
  { id: 'cursor-automations', re: /Cursor [Aa]utomations?|cursor\.(?:sh|com)\/automations/i },
  { id: 'cloud-env', re: /environment:\s*["']?cloud|cloud_base_branch/i },
  { id: 'create-skill', re: /(?:^|[\s`'"(\[])\/create-skill\b/i },
  { id: 'autopilot-builtin', re: /(?:^|[\s`'"(\[])\/autopilot\b/i },
  { id: 'control-skill', re: /\bcontrol-(?:ui|cli)\b/i },
  { id: 'deslop', re: /\/deslop\b/i },
  { id: 'old-poteto', re: /\bpoteto(?:-(?:mode|help|agent))?\b/i },
  { id: 'old-setup-pstack', re: /\bsetup-pstack\b/i },
  { id: 'dropped-make-bot-ui', re: /\bmake-bot-ui\b/i },
  { id: 'benny', re: /\bbenny\b/i },
  { id: 'pstack-name', re: /\bpstack\b/i },
  { id: 'cursor-model-slug', re: /\b(?:claude-[a-z]+-\d[\w.-]*-(?:fast|xhigh|high|medium|low)|gemini-\d+-[a-z]+-(?:fast|xhigh|high|medium|low)|(?:grok|gpt)-\d[\w.-]*-(?:fast|xhigh|high|medium|low))\b/i },
  { id: 'claude-ask', re: /\bAskUserQuestion\b/i },
  { id: 'todo-write', re: /\bTodoWrite\b/i },
  { id: 'general-purpose', re: /\bsubagent_type:\s*["']?generalPurpose\b/i },
];

export const OFFLINE_NETWORK_RE = /\b(?:web_fetch|web_search|curl\s|wget\s|gh\s+api|npm\s+view)\b/i;
export const NETWORK_ALLOWLIST = new Set([
  'deep-help', 'deep-setup', 'reframe', 'prototype', 'ketchup', 'recall', 'automate-me',
  'babysit', 'shipping', 'opening-a-pr', 'statechart',
  'create-verification-skill', 'maintain-verification-skill',
  'create-formal-verification-skill', 'maintain-formal-verification-skill',
]);

export function parseFrontmatter(text) {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return { meta: null, body: text };
  const re = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
  const m = text.match(re);
  if (!m) return { meta: null, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    meta[key] = value;
  }
  return { meta, body: text.slice(m[0].length) };
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

export function stripCodeBlocks(markdown) {
  return markdown.replace(/```[\s\S]*?```/g, '');
}

export function findLinks(markdown) {
  const text = stripCodeBlocks(markdown);
  const links = [];
  const re = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  let m;
  while ((m = re.exec(text))) links.push(m[1]);
  return links;
}

function skillNameFromPath(root, file) {
  const rel = relative(join(root, 'skills'), file);
  return rel.split(/[\\/]/)[0];
}

export function auditPackage(root = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const errors = [];
  const err = (code, message) => errors.push({ code, message });
  const counts = { workflow: 0, principles: 0, playbooks: 0, agents: 0, guidePages: 0 };

  // Workspace root manifest (when the package is inside the proflow workspace)
  let rootPkg = null;
  const rootPkgPath = resolve(root, '..', '..', 'package.json');
  if (existsSync(rootPkgPath)) {
    try {
      const candidate = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
      if (candidate && Array.isArray(candidate.workspaces) && candidate.workspaces.includes('packages/*')) {
        rootPkg = candidate;
      }
    } catch {
      // leave rootPkg null
    }
  }

  // Package manifest
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) {
    err('package-missing', 'missing package.json');
  } else {
    let pkg = null;
    try { pkg = JSON.parse(readFileSync(pkgPath, 'utf8')); }
    catch (e) { err('package-json', `invalid package.json: ${e.message}`); }
    if (pkg) {
      if (pkg.name !== '@ultra-cmd/deepstack') err('package-name', `package name must be @ultra-cmd/deepstack (got ${pkg.name})`);
      if (rootPkg) {
        if (pkg.version !== rootPkg.version) {
          err('package-version', `package version must match workspace root ${rootPkg.version} (got ${pkg.version})`);
        }
      } else if (typeof pkg.version !== 'string' || !pkg.version) {
        err('package-version', 'package version missing');
      }
      if (pkg.dependencies && Object.keys(pkg.dependencies).length) err('package-deps', 'runtime dependencies must be zero');
      if (!Array.isArray(pkg.keywords) || !pkg.keywords.includes('cmd-mod')) err('package-keywords', 'keywords must include cmd-mod');
      if (!pkg.commandcode || !Array.isArray(pkg.commandcode.mods) || !pkg.commandcode.mods.includes('./mods/deepstack.ts')) {
        err('package-manifest', 'commandcode.mods must include ./mods/deepstack.ts');
      }
      if (!pkg.commandcode || !Array.isArray(pkg.commandcode.skills) || !pkg.commandcode.skills.includes('./skills')) {
        err('package-manifest', 'commandcode.skills must include ./skills');
      }
      if (pkg.files && (!pkg.files.includes('LICENSE.pstack') || !pkg.files.includes('ATTRIBUTION.md'))) {
        err('package-files', 'package files must include LICENSE.pstack and ATTRIBUTION.md');
      }
    }
  }

  // No proflow/other workspace import dependencies
  for (const dir of ['mods', 'scripts']) {
    for (const file of walk(join(root, dir)).filter(f => /\.(?:ts|mjs|js)$/.test(f))) {
      const text = readFileSync(file, 'utf8');
      if (/from\s+['"]@(?:nntoan|ultra-cmd)\/(?!deepstack['"])/.test(text) || /@nntoan\/proflow/.test(text)) {
        err('proflow-dependency', `${relative(root, file)} imports a proflow/workspace package`);
      }
    }
  }

  // Corpus counts and frontmatter
  const skillsDir = join(root, 'skills');
  const skillDirs = existsSync(skillsDir)
    ? readdirSync(skillsDir).filter(d => statSync(join(skillsDir, d)).isDirectory())
    : [];
  const principleSet = new Set(PRINCIPLES.map(id => `principle-${id}`));
  const workflowSet = new Set(WORKFLOW_SKILLS);
  const actualPrincipleDirs = new Set(skillDirs.filter(d => d.startsWith('principle-')));
  const actualWorkflowDirs = new Set(skillDirs.filter(d => !d.startsWith('principle-')));

  for (const id of PRINCIPLES) {
    if (!actualPrincipleDirs.has(`principle-${id}`)) err('missing-principle', `missing principle-${id}`);
  }
  for (const id of actualPrincipleDirs) {
    if (!principleSet.has(id)) err('extra-principle', `unexpected principle directory ${id}`);
  }
  for (const name of WORKFLOW_SKILLS) {
    if (!actualWorkflowDirs.has(name)) err('missing-skill', `missing workflow skill ${name}`);
  }
  for (const name of actualWorkflowDirs) {
    if (!workflowSet.has(name)) err('extra-skill', `unexpected workflow skill ${name}`);
  }
  counts.workflow = WORKFLOW_SKILLS.filter(n => actualWorkflowDirs.has(n)).length;
  counts.principles = PRINCIPLES.filter(id => actualPrincipleDirs.has(`principle-${id}`)).length;

  for (const dir of actualPrincipleDirs) {
    if (!existsSync(join(skillsDir, dir, 'SKILL.md'))) err('skill-file', `skills/${dir}/SKILL.md missing`);
  }
  for (const name of actualWorkflowDirs) {
    if (!existsSync(join(skillsDir, name, 'SKILL.md'))) err('skill-file', `skills/${name}/SKILL.md missing`);
  }

  // Forbidden/extra skill names
  if (existsSync(join(skillsDir, 'make-bot-ui'))) err('dropped-skill', 'make-bot-ui must not be shipped');
  if (existsSync(join(root, 'automations', 'benny'))) err('dropped-pack', 'benny automation pack must not be shipped');

  // Skill frontmatter validation
  const skillFiles = walk(skillsDir).filter(f => f.endsWith(`${join('', 'SKILL.md')}`) && f.endsWith('SKILL.md'));
  for (const file of skillFiles) {
    const rel = relative(root, file);
    const text = readFileSync(file, 'utf8');
    const { meta, body } = parseFrontmatter(text);
    if (!meta) { err('frontmatter', `${rel}: missing frontmatter`); continue; }
    const dirName = dirname(file).split(/[\\/]/).pop();
    const expected = dirName;
    if (!meta.name) err('frontmatter', `${rel}: missing name`);
    if (!meta.description) err('frontmatter', `${rel}: missing description`);
    if (meta.name && meta.name !== expected) err('frontmatter', `${rel}: name ${meta.name} does not match directory ${expected}`);
    if (meta.name && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(meta.name) || meta.name.length > 64)) {
      err('frontmatter', `${rel}: invalid name ${meta.name}`);
    }
    if (meta.description && meta.description.length > 1024) err('frontmatter', `${rel}: description longer than 1024 chars`);
    for (const bad of ['icon', 'color', 'paths']) {
      if (Object.prototype.hasOwnProperty.call(meta, bad)) err('frontmatter', `${rel}: forbidden frontmatter field ${bad}`);
    }
    if (!body.trim()) err('frontmatter', `${rel}: empty body`);
  }

  // Worker contract
  if (!existsSync(join(skillsDir, 'deep-mode', 'worker.md'))) err('worker', 'skills/deep-mode/worker.md missing');

  // Playbooks
  const pbDir = join(skillsDir, 'deep-mode', 'playbooks');
  const pbFiles = existsSync(pbDir) ? readdirSync(pbDir).filter(f => f.endsWith('.md')) : [];
  const pbNames = new Set(pbFiles.map(f => f.replace(/\.md$/, '')));
  for (const p of PLAYBOOKS) {
    if (!pbNames.has(p)) err('missing-playbook', `missing playbook ${p}`);
  }
  for (const p of pbNames) {
    if (!PLAYBOOKS.includes(p)) err('extra-playbook', `unexpected playbook ${p}`);
  }
  counts.playbooks = PLAYBOOKS.filter(p => pbNames.has(p)).length;

  // Agents
  const agentsDir = join(root, 'agents');
  const agentFiles = existsSync(agentsDir) ? readdirSync(agentsDir).filter(f => f.endsWith('.md')) : [];
  for (const a of AGENTS) {
    if (!agentFiles.includes(a)) err('missing-agent', `missing agent ${a}`);
  }
  for (const a of agentFiles) {
    if (!AGENTS.includes(a)) err('extra-agent', `unexpected agent ${a}`);
  }
  counts.agents = AGENTS.filter(a => agentFiles.includes(a)).length;
  for (const a of agentFiles) {
    const rel = relative(root, join(agentsDir, a));
    const text = readFileSync(join(agentsDir, a), 'utf8');
    const { meta, body } = parseFrontmatter(text);
    if (!meta) { err('agent-frontmatter', `${rel}: missing frontmatter`); continue; }
    const dirName = a.replace(/\.md$/, '');
    if (meta.name !== dirName) err('agent-frontmatter', `${rel}: name must be ${dirName}`);
    if (!meta.description) err('agent-frontmatter', `${rel}: missing description`);
    if (!meta.tools) err('agent-frontmatter', `${rel}: explicit tools field required`);
    if (RESERVED_AGENT_NAMES.has(meta.name)) err('agent-name', `${rel}: reserved agent name ${meta.name}`);
    if (!body.trim()) err('agent-frontmatter', `${rel}: empty body`);
  }
  const sicko = join(agentsDir, 'comment-sicko.md');
  if (existsSync(sicko)) {
    const { meta } = parseFrontmatter(readFileSync(sicko, 'utf8'));
    const dis = String(meta?.disallowedTools ?? '');
    for (const tool of ['write_file', 'edit_file', 'shell_command']) {
      if (!dis.includes(tool)) err('agent-least-privilege', `comment-sicko disallowedTools missing ${tool}`);
    }
  }

  // Guide
  const guideDir = join(root, 'docs', 'guide');
  const guideFiles = existsSync(guideDir) ? readdirSync(guideDir).filter(f => f.endsWith('.md')) : [];
  const guidePages = guideFiles.filter(f => /^\d\d-/.test(f));
  counts.guidePages = guidePages.length;
  if (!guideFiles.includes('README.md')) err('guide', 'docs/guide/README.md missing');
  if (guidePages.length < 10) err('guide', `expected at least 10 guide pages, found ${guidePages.length}`);

  // Forbidden tokens in skills and agents (allow explicit skip lines)
  const tokenFiles = [...walk(skillsDir).filter(f => f.endsWith('.md')), ...walk(agentsDir).filter(f => f.endsWith('.md'))];
  for (const file of tokenFiles) {
    const rel = relative(root, file);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('Skipped in Command Code:')) continue;
      for (const token of FORBIDDEN_TOKENS) {
        if (token.re.test(line)) err('forbidden-token', `${rel}:${i + 1}: ${token.id}: ${line.trim().slice(0, 160)}`);
      }
    }
  }

  // Relative link resolution across markdown in the package
  const mdFiles = [
    ...walk(skillsDir).filter(f => f.endsWith('.md')),
    ...walk(join(root, 'docs')).filter(f => f.endsWith('.md')),
    ...walk(agentsDir).filter(f => f.endsWith('.md')),
    join(root, 'README.md'),
    join(root, 'ATTRIBUTION.md'),
  ].filter(f => existsSync(f));
  for (const file of mdFiles) {
    const rel = relative(root, file);
    const text = readFileSync(file, 'utf8');
    for (const link of findLinks(text)) {
      if (/^(?:https?:|mailto:|#)/i.test(link) || link.startsWith('data:')) continue;
      const clean = link.split('#')[0].split('?')[0];
      if (!clean) continue;
      const target = resolve(dirname(file), decodeURIComponent(clean));
      if (!existsSync(target)) err('broken-link', `${rel}: link target missing: ${link}`);
    }
  }

  // Offline network allowlist (skills only; allow explicitly external skills)
  for (const file of walk(skillsDir).filter(f => f.endsWith('SKILL.md'))) {
    const skill = skillNameFromPath(root, file);
    const text = readFileSync(file, 'utf8');
    if (OFFLINE_NETWORK_RE.test(text) && !NETWORK_ALLOWLIST.has(skill)) {
      err('offline-network', `skills/${skill}/SKILL.md requires network/external tool but is not on the offline allowlist`);
    }
  }

  // Attribution and licenses
  for (const [name, needles] of [
    ['LICENSE', ['MIT License']],
    ['LICENSE.pstack', ['MIT License', 'Lauren Tan']],
    ['ATTRIBUTION.md', ['pstack', '0.15.51', 'LICENSE.pstack']],
  ]) {
    const p = join(root, name);
    if (!existsSync(p)) { err('attribution', `${name} missing`); continue; }
    const text = readFileSync(p, 'utf8');
    for (const needle of needles) {
      if (!text.includes(needle)) err('attribution', `${name} missing required text: ${needle}`);
    }
  }

  return { ok: errors.length === 0, errors, counts, summary: { totalFiles: mdFiles.length, skillFiles: skillFiles.length } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const result = auditPackage(root);
  console.log(`deepstack audit — workflow=${result.counts.workflow} principles=${result.counts.principles} playbooks=${result.counts.playbooks} agents=${result.counts.agents} guidePages=${result.counts.guidePages}`);
  if (result.ok) {
    console.log('PASS — 0 errors');
  } else {
    console.error(`FAIL — ${result.errors.length} error(s)`);
    for (const e of result.errors) console.error(`  [${e.code}] ${e.message}`);
    process.exitCode = 1;
  }
}
