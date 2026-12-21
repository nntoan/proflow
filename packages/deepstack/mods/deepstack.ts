import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Effort = 'inherit' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
type Budget = 'large' | 'medium' | 'small';
type ModelSpec = { model: string; effort: Effort };
type ModeState = {
  active: boolean;
  skill: 'deep-mode' | null;
  block?: string;
  blockHash?: string;
  roleSection?: string;
};

const STATE_KEY = 'deep/mode';
const CUSTOM_TYPE = 'deep/mode';
const INDICATOR = '◆ deep-mode on';
const RESERVED_AGENT_NAMES = new Set(['explore', 'plan', 'review', 'general']);

const ROLE_KEYS = [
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
] as const;

const EFFORTS: Effort[] = ['inherit', 'low', 'medium', 'high', 'xhigh', 'max'];
const ROLE_LABELS: Record<string, string> = {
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
};
const EFFORT_RANK: Record<string, number> = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
const BUDGET_CAPS: Record<Budget, Effort> = { large: 'xhigh', medium: 'high', small: 'medium' };

const PANEL_CANDIDATES: ModelSpec[] = [
  { model: 'claude-fable-5-2', effort: 'high' },
  { model: 'claude-opus-5-5', effort: 'high' },
  { model: 'google/gemini-4-neon', effort: 'xhigh' },
];
const CROSS_JUDGE_CANDIDATES: ModelSpec[] = [
  { model: 'claude-opus-5-5', effort: 'high' },
  { model: 'google/gemini-4-neon', effort: 'xhigh' },
];

const DEFAULT_ROLE_MAP: Record<string, ModelSpec[]> = {
  feature: [{ model: 'claude-opus-5-5', effort: 'xhigh' }],
  refactoring: [{ model: 'claude-opus-5-5', effort: 'xhigh' }],
  'bug-fix': [{ model: 'claude-opus-5-5', effort: 'xhigh' }],
  'perf-issue': [{ model: 'claude-opus-5-5', effort: 'xhigh' }],
  hillclimb: [{ model: 'claude-opus-5-5', effort: 'xhigh' }],
  'judgment-and-prose': [{ model: 'claude-opus-5-5', effort: 'xhigh' }],
  'arena-runners': PANEL_CANDIDATES.map(s => ({ ...s })),
  'arena-cross-judge-pool': CROSS_JUDGE_CANDIDATES.map(s => ({ ...s })),
  'swarm-workers': [{ model: 'claude-opus-5-5', effort: 'high' }],
  'interrogate-reviewers': PANEL_CANDIDATES.map(s => ({ ...s })),
};

type ModApi = {
  cwd?: string;
  name?: string;
  hooks: (hooks: Record<string, Function>) => unknown;
  on: (event: string, handler: Function) => unknown;
  addFlag?: (name: string, def: Record<string, unknown>) => unknown;
  getFlag?: (name: string) => unknown;
  addTool?: (tool: Record<string, unknown>) => unknown;
  addAgent?: (agent: Record<string, unknown>) => unknown;
  state: {
    get: (key: string) => unknown;
    set: (key: string, value: unknown) => void;
    subscribe?: (key: string, listener: Function) => unknown;
  };
  session?: {
    appendCustomEntry?: (entry: Record<string, unknown>) => unknown;
    getCustomEntries?: (query?: Record<string, unknown>) => unknown[];
  };
  store?: unknown;
  ui: {
    capabilities?: { status?: boolean; surface?: boolean };
    setStatus?: (text: string | null) => unknown;
    notify?: (message: string, level?: string) => unknown;
    widget?: (widget: Record<string, unknown>) => unknown;
    refreshWidgets?: () => unknown;
  };
};

function stripFrontmatter(text: string): string {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return m ? text.slice(m[0].length) : text;
}

function parseJsonc(text: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let quote = '';
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (inString) {
      out += c;
      if (c === '\\') {
        if (n !== undefined) {
          out += n;
          i += 2;
          continue;
        }
      }
      if (c === quote) inString = false;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      quote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && n === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function normalizeSpecs(
  value: unknown,
  role: string,
  warnings: string[],
): ModelSpec[] {
  const raw = Array.isArray(value) ? value : [value];
  const specs: ModelSpec[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      specs.push({ model: item.trim(), effort: 'inherit' });
      continue;
    }
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      if (typeof obj.model !== 'string' || !obj.model.trim()) {
        warnings.push(`role ${role}: model entry has no model id; ignored`);
        continue;
      }
      const eff = obj.effort === undefined ? 'inherit' : obj.effort;
      if (typeof eff !== 'string' || !EFFORTS.includes(eff as Effort)) {
        warnings.push(`role ${role}: invalid effort ${String(eff)}; entry ignored`);
        continue;
      }
      specs.push({ model: obj.model.trim(), effort: eff as Effort });
      continue;
    }
    warnings.push(`role ${role}: invalid model entry; ignored`);
  }
  return specs;
}

function clampEffort(effort: Effort, budget: Budget): Effort {
  if (effort === 'inherit') return 'inherit';
  const cap = BUDGET_CAPS[budget] ?? 'xhigh';
  const capRank = EFFORT_RANK[cap] ?? 4;
  const rank = EFFORT_RANK[effort] ?? 0;
  if (rank > capRank) return cap;
  return effort;
}

type ConfigLayer = { budget?: Budget; roles: Record<string, ModelSpec[]> };

function loadConfigLayer(file: string, label: string, warnings: string[]): ConfigLayer {
  const empty: ConfigLayer = { roles: {} };
  if (!file || !existsSync(file)) return empty;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    warnings.push(`${label} deep-models.json unreadable; ignored`);
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(parseJsonc(text));
  } catch (e) {
    warnings.push(`${label} deep-models.json malformed; ignored`);
    return empty;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnings.push(`${label} deep-models.json root must be an object; ignored`);
    return empty;
  }
  const obj = parsed as Record<string, unknown>;
  const layer: ConfigLayer = { roles: {} };
  if (obj.budget !== undefined) {
    if (typeof obj.budget === 'string' && ['large', 'medium', 'small'].includes(obj.budget)) {
      layer.budget = obj.budget as Budget;
    } else {
      warnings.push(`${label} budget ${String(obj.budget)} invalid; ignored`);
    }
  }
  if (obj.roles !== undefined) {
    if (!obj.roles || typeof obj.roles !== 'object' || Array.isArray(obj.roles)) {
      warnings.push(`${label} roles must be an object; ignored`);
      return layer;
    }
    for (const [role, value] of Object.entries(obj.roles as Record<string, unknown>)) {
      if (!(ROLE_KEYS as readonly string[]).includes(role)) {
        warnings.push(`${label} unknown role "${role}"; ignored`);
        continue;
      }
      const specs = normalizeSpecs(value, role, warnings);
      if (specs.length === 0) {
        warnings.push(`${label} role "${role}" has no valid entries; falls back`);
        continue;
      }
      layer.roles[role] = specs;
    }
  }
  return layer;
}

type ResolvedRoleMap = { budget: Budget; roles: Record<string, ModelSpec[]>; warnings: string[] };

function resolveRoleMap(opts?: { cwd?: string; homeDir?: string }): ResolvedRoleMap {
  const cwd = opts?.cwd ?? process.cwd();
  const homeDir = opts?.homeDir ?? process.env.HOME ?? homedir();
  const warnings: string[] = [];
  const userLayer = loadConfigLayer(
    join(homeDir, '.commandcode', 'deep-models.json'),
    'user',
    warnings,
  );
  const projectLayer = loadConfigLayer(
    join(cwd, '.commandcode', 'deep-models.json'),
    'project',
    warnings,
  );
  const budget: Budget = projectLayer.budget ?? userLayer.budget ?? 'large';
  const merged: Record<string, ModelSpec[]> = {};
  for (const role of ROLE_KEYS) {
    const specs = (DEFAULT_ROLE_MAP[role] ?? []).map(s => ({ ...s }));
    const lower = userLayer.roles[role];
    const upper = projectLayer.roles[role];
    const selected = upper ?? lower ?? specs;
    merged[role] = selected.map(s => ({
      model: s.model,
      effort: clampEffort(s.effort, budget),
    }));
  }
  return { budget, roles: merged, warnings };
}

function renderRoleSection(resolved: ResolvedRoleMap): string {
  const lines: string[] = [
    '## Model roles (captured at activation)',
    '',
    `Budget: ${resolved.budget}. Apply these role mappings when spawning delegates through the host's model/effort controls. If a model is rejected or unavailable, never retry that identifier: try the next candidate in the role list, then the session model, and report the fallback visibly.`,
    '',
  ];
  for (const role of ROLE_KEYS) {
    const entries = resolved.roles[role] ?? [];
    const rendered = entries
      .map(s => `${s.model} (${s.effort})`)
      .join('; ');
    lines.push(`- ${role}: ${rendered}`);
  }
  return lines.join('\n');
}

function buildBlock(skillBody: string, roleSection: string): string {
  return `${skillBody.trimEnd()}\n\n${roleSection.trimEnd()}\n`;
}

function hashBlock(block: string): string {
  return createHash('sha256').update(block, 'utf8').digest('hex');
}

function getPackageRoot(): string {
  const envRoot = process.env.DEEP_MODE_ROOT;
  if (envRoot) return resolve(envRoot);
  try {
    if (typeof __dirname === 'string' && __dirname) return resolve(__dirname, '..');
  } catch {
    // ignore
  }
  try {
    return resolve(dirname(fileURLToPath(import.meta.url)), '..');
  } catch {
    return process.cwd();
  }
}

function loadSkillBody(root: string): string {
  try {
    const text = readFileSync(join(root, 'skills', 'deep-mode', 'SKILL.md'), 'utf8');
    return stripFrontmatter(text);
  } catch {
    return '# Deepstack mode\n\nFollow the deepstack engineering workflow and verify work against real artifacts.\n';
  }
}

function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    meta[key] = value;
  }
  return { meta, body: text.slice(m[0].length) };
}

export function __internals() {
  return {
    STATE_KEY,
    CUSTOM_TYPE,
    ROLE_KEYS,
    ROLE_LABELS,
    EFFORTS,
    BUDGET_CAPS,
    DEFAULT_ROLE_MAP,
    stripFrontmatter,
    parseJsonc,
    resolveRoleMap,
    renderRoleSection,
    buildBlock,
    hashBlock,
    clampEffort,
    normalizeSpecs,
    parseFrontmatter,
  };
}

export const internals = __internals();

export default function deepModeMod(cmd: ModApi): void {
  const root = getPackageRoot();
  const skillBody = loadSkillBody(root);
  let boundSession = cmd.session;
  let explicitInvocationPending = false;

  function getSession() {
    return boundSession ?? cmd.session;
  }

  function readRoleSnapshot(): { roleSection: string } {
    const resolved = resolveRoleMap({ cwd: cmd.cwd });
    if (resolved.warnings.length && typeof cmd.ui?.notify === 'function') {
      for (const warning of resolved.warnings) {
        try {
          cmd.ui.notify(`deepstack role map: ${warning}`, 'warning');
        } catch {
          // ignore UI failure
        }
      }
    }
    return { roleSection: renderRoleSection(resolved) };
  }

  function getState(): ModeState | undefined {
    const value = cmd.state.get(STATE_KEY) as ModeState | undefined;
    return value && typeof value === 'object' ? value : undefined;
  }

  function writeSessionEntry(active: boolean, roleSection?: string): void {
    try {
      const session = getSession();
      if (session && typeof session.appendCustomEntry === 'function') {
        const data: Record<string, unknown> = {
          active,
          skill: active ? 'deep-mode' : null,
        };
        if (active && typeof roleSection === 'string' && roleSection.length > 0) {
          data.roleSection = roleSection;
        }
        session.appendCustomEntry({
          customType: CUSTOM_TYPE,
          data,
        });
      }
    } catch {
      // persistence failure must not block session operation
    }
  }

  function renderIndicator(): void {
    const active = !!getState()?.active;
    try {
      if (
        typeof cmd.ui?.setStatus === 'function' &&
        cmd.ui.capabilities?.status !== false
      ) {
        cmd.ui.setStatus(active ? INDICATOR : null);
      }
      if (typeof cmd.ui?.refreshWidgets === 'function') {
        cmd.ui.refreshWidgets();
      }
    } catch {
      // ignore UI failure
    }
  }

  function activateMode(): ModeState {
    const existing = getState();
    if (existing?.active) {
      const block =
        existing.block ??
        buildBlock(skillBody, readRoleSnapshot().roleSection);
      const state: ModeState = {
        active: true,
        skill: 'deep-mode',
        block,
        blockHash: hashBlock(block),
        roleSection: existing.roleSection,
      };
      cmd.state.set(STATE_KEY, state);
      renderIndicator();
      return state;
    }
    const snapshot = readRoleSnapshot();
    const block = buildBlock(skillBody, snapshot.roleSection);
    const state: ModeState = {
      active: true,
      skill: 'deep-mode',
      block,
      blockHash: hashBlock(block),
      roleSection: snapshot.roleSection,
    };
    cmd.state.set(STATE_KEY, state);
    writeSessionEntry(true, snapshot.roleSection);
    renderIndicator();
    return state;
  }

  function deactivateMode(): ModeState {
    const state: ModeState = { active: false, skill: null };
    cmd.state.set(STATE_KEY, state);
    writeSessionEntry(false);
    renderIndicator();
    return state;
  }

  function ensureOff(): ModeState {
    const existing = getState();
    if (existing?.active) {
      return deactivateMode();
    }
    if (!existing) {
      cmd.state.set(STATE_KEY, { active: false, skill: null });
    }
    renderIndicator();
    return getState() as ModeState;
  }

  function readLatestModeEntry(): {
    found: boolean;
    active: boolean;
    valid: boolean;
    roleSection?: string;
  } {
    try {
      const session = getSession();
      if (!session || typeof session.getCustomEntries !== 'function') {
        return { found: false, active: false, valid: true };
      }
      const entries = session.getCustomEntries({ customType: CUSTOM_TYPE }) ?? [];
      if (entries.length === 0) return { found: false, active: false, valid: true };
      const last = entries[entries.length - 1] as Record<string, unknown>;
      const data = (last?.data ?? last) as Record<string, unknown>;
      if (!data || typeof data !== 'object') return { found: true, active: false, valid: false };
      if (data.active === true && (data.skill === 'deep-mode' || data.skill === undefined)) {
        return {
          found: true,
          active: true,
          valid: true,
          roleSection:
            typeof data.roleSection === 'string' && data.roleSection.length > 0
              ? data.roleSection
              : undefined,
        };
      }
      if (data.active === false) return { found: true, active: false, valid: true };
      return { found: true, active: false, valid: false };
    } catch {
      return { found: false, active: false, valid: false };
    }
  }

  function restoreFromSession(notifyMissing: boolean): boolean {
    const record = readLatestModeEntry();
    if (!record.found || !record.valid) {
      if (record.found && !record.valid && notifyMissing && typeof cmd.ui?.notify === 'function') {
        try {
          cmd.ui.notify('deepstack mode: stored mode record is unknown; starting with mode off', 'warning');
        } catch {
          // ignore
        }
      }
      ensureOff();
      return false;
    }
    if (record.active) {
      const roleSection = record.roleSection ?? readRoleSnapshot().roleSection;
      const block = buildBlock(skillBody, roleSection);
      const state: ModeState = {
        active: true,
        skill: 'deep-mode',
        block,
        blockHash: hashBlock(block),
        roleSection,
      };
      cmd.state.set(STATE_KEY, state);
      renderIndicator();
      return true;
    }
    ensureOff();
    return false;
  }

  function readFlagValue(): string {
    if (typeof cmd.getFlag !== 'function') return '';
    const raw = cmd.getFlag('deep-mode');
    return typeof raw === 'string' ? raw.trim() : '';
  }

  function applyLaunchFlag(): void {
    const value = readFlagValue();
    if (!value) return;
    const lower = value.toLowerCase();
    if (lower === 'on') {
      if (!getState()?.active) activateMode();
      else renderIndicator();
      return;
    }
    if (lower === 'off') {
      ensureOff();
      return;
    }
    try {
      cmd.ui?.notify?.(
        `deepstack mode: invalid --mod-option deep-mode="${value}"; use on or off (mode left off)`,
        'warning',
      );
    } catch {
      // ignore
    }
    ensureOff();
  }

  function handleSessionStart(source: string): void {
    explicitInvocationPending = false;
    if (source === 'reload') {
      const existing = getState();
      if (existing?.active) {
        renderIndicator();
        return;
      }
      restoreFromSession(false);
      return;
    }
    if (source === 'resume') {
      restoreFromSession(true);
      return;
    }
    // startup
    applyLaunchFlag();
    if (!getState()) ensureOff();
    else renderIndicator();
  }

  // Flag declaration
  if (typeof cmd.addFlag === 'function') {
    cmd.addFlag('deep-mode', {
      type: 'string',
      default: '',
      description: 'Seed deepstack mode at startup: on or off.',
    });
  }

  // Mode hooks
  cmd.hooks({
    appendSystemPrompt: () => {
      const state = getState();
      return state?.active ? state.block : undefined;
    },
    onSessionStart: (payload: any, ctx?: any) => {
      if (ctx && ctx.session) boundSession = ctx.session;
      const source = payload && typeof payload === 'object' ? payload.source : undefined;
      handleSessionStart(typeof source === 'string' ? source : 'startup');
    },
    onSessionEnd: (payload: any) => {
      const reason = payload && typeof payload === 'object' ? payload.reason : undefined;
      explicitInvocationPending = false;
      try {
        if (
          typeof cmd.ui?.setStatus === 'function' &&
          cmd.ui.capabilities?.status !== false
        ) {
          cmd.ui.setStatus(null);
        }
      } catch {
        // ignore
      }
      if (reason !== 'reload') {
        try {
          cmd.state.set(STATE_KEY, { active: false, skill: null });
        } catch {
          // ignore
        }
      }
    },
  });

  // Observe events (never mutating permission state)
  cmd.on('skill_loaded', (event: any) => {
    const name =
      typeof event === 'string'
        ? event
        : event && typeof event === 'object'
          ? (event.name ?? event.skill)
          : undefined;
    if (name !== 'deep-mode') {
      explicitInvocationPending = false;
      return;
    }
    // The host skill_loaded payload carries only the name, not the arguments.
    // Arm a one-run gate so the skill's explicit-invocation handling decides
    // whether to pin (no args), exit (off), or leave state unchanged (invalid).
    explicitInvocationPending = true;
  });

  cmd.on('run_end', () => {
    explicitInvocationPending = false;
  });

  cmd.on('session_start', () => {
    const existing = getState();
    if (existing?.active) {
      renderIndicator();
      return;
    }
    restoreFromSession(false);
  });

  cmd.on('session_shutdown', () => {
    try {
      if (
        typeof cmd.ui?.setStatus === 'function' &&
        cmd.ui.capabilities?.status !== false
      ) {
        cmd.ui.setStatus(null);
      }
    } catch {
      // ignore
    }
  });

  // Activation tool (called by the skill only for an explicit /deep-mode invocation with no args)
  if (typeof cmd.addTool === 'function') {
    cmd.addTool({
      schema: {
        name: 'deep_mode_activate',
        description:
          'Pin deepstack mode for this session after an explicit /deep-mode invocation with no arguments.',
        input_schema: {
          type: 'object',
          properties: {},
          required: [],
        },
      },
      readOnly: true,
      run: async () => {
        if (!explicitInvocationPending) {
          return {
            ok: false,
            error: 'deepstack mode can only be activated by an explicit /deep-mode invocation',
          };
        }
        explicitInvocationPending = false;
        try {
          if (getState()?.active) {
            renderIndicator();
            return {
              ok: true,
              content: [{ type: 'text', text: 'deep-mode is already active' }],
            };
          }
          activateMode();
          return {
            ok: true,
            content: [{ type: 'text', text: 'deep-mode on' }],
          };
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          try {
            cmd.ui?.notify?.(`deepstack mode: could not activate mode: ${message}`, 'warning');
          } catch {
            // ignore
          }
          return { ok: false, error: `could not activate deepstack mode: ${message}` };
        }
      },
    });
  }

  // Exit tool
  if (typeof cmd.addTool === 'function') {
    cmd.addTool({
      schema: {
        name: 'deep_mode_off',
        description:
          'Exit deepstack mode for this session. Clears the active mode and indicator; idempotent.',
        input_schema: {
          type: 'object',
          properties: {},
          required: [],
        },
      },
      readOnly: true,
      run: async () => {
        explicitInvocationPending = false;
        try {
          const existing = getState();
          if (!existing?.active) {
            return {
              ok: true,
              content: [{ type: 'text', text: 'deep-mode is already off' }],
            };
          }
          deactivateMode();
          return {
            ok: true,
            content: [{ type: 'text', text: 'deep-mode off' }],
          };
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          try {
            cmd.ui?.notify?.(`deepstack mode: could not exit mode: ${message}`, 'warning');
          } catch {
            // ignore
          }
          return { ok: false, error: `could not clear deepstack mode: ${message}` };
        }
      },
    });
  }

  // Optional indicator widget (surface only)
  try {
    if (
      typeof cmd.ui?.widget === 'function' &&
      cmd.ui.capabilities?.surface !== false
    ) {
      cmd.ui.widget({
        id: 'deep-mode-indicator',
        placement: 'above-editor',
        render: () => (getState()?.active ? [{ type: 'text', text: INDICATOR }] : []),
      });
    }
  } catch {
    // ignore optional widget failures
  }

  // Agent registration
  if (typeof cmd.addAgent === 'function') {
    for (const file of ['deep-agent.md', 'comment-sicko.md']) {
      try {
        const text = readFileSync(join(root, 'agents', file), 'utf8');
        const { meta, body } = parseFrontmatter(text);
        const name = meta.name;
        if (!name || RESERVED_AGENT_NAMES.has(name)) continue;
        const definition: Record<string, unknown> = {
          name,
          description: meta.description ?? '',
          systemPrompt: body.trim(),
          tools: meta.tools ?? '*',
        };
        if (meta.disallowedTools) definition.disallowedTools = meta.disallowedTools;
        if (meta.model) definition.model = meta.model;
        if (meta.maxTurns && /^\d+$/.test(meta.maxTurns)) definition.maxTurns = Number(meta.maxTurns);
        cmd.addAgent(definition);
      } catch {
        // missing agent file must not crash the mod
      }
    }
  }
}
