#!/usr/bin/env node
// proflow installer — provisions the Command Code agent-skills pack natively
// (commands, skills, references, personas) plus the optional tool mods, into a
// project scope or the user scope.
//
//   npx @nntoan/proflow                 # no arguments: help. Never mutates anything.
//   proflow install [options]
//   proflow uninstall [options]
//   proflow status [--global]
//
// Two locations are resolved here and must never drift apart (see the plan's
// "target-location safety" section):
//
//   payload root   where the content packages live — resolved relative to THIS
//                  file, never relative to the cwd;
//   target scope   the git root's .commandcode/ (project) or ~/.commandcode/
//                  (global) — resolved from --project/--global, never the
//                  package directory.

import {execFileSync, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	copyFileSync,
	cpSync,
	existsSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from 'node:fs';
import http from 'node:http';
import {homedir} from 'node:os';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(join(SELF_DIR, '..', 'package.json'), 'utf8')).version;
const MANIFEST = 'proflow.manifest.json';
const CONFIG_NAMES = ['proflow.json', 'proflow.jsonc'];

const CURSOR_PORT = 41937;
const CURSOR_IDLE_MS = 600000;
const CURSOR_API_KEY = '!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure';
const CURSOR_SECRET_RE = /^[0-9a-f]{64}$/;
const CURSOR_PROXY_MODULES = Object.freeze([
	'auth.mjs',
	'catalog.mjs',
	'cli.mjs',
	'connect.mjs',
	'history.mjs',
	'kv-store.mjs',
	'proto.mjs',
	'providers-json.mjs',
	'rotation.mjs',
	'server.mjs',
	'state.mjs',
	'tool-bridge.mjs',
	'usage.mjs',
]);
const CURSOR_FILES = [
	'mods/cursor.ts',
	'scripts/cursor-proxy.mjs',
	'cursor-proxy.json',
	'cursor-proxy.lock',
	'cursor-auth.json',
	'cursor-models.json',
	'cursor-conversations.json',
	'cursor-context-limits.json',
];
const CURSOR_DIRS = ['scripts/cursor-proxy'];
const CURSOR_ENTRY = 'provider.cursor';
const PROVIDERS_LOCK = 'providers.json.lock';
const PROVIDERS_LOCK_STALE_MS = 30_000;
const CURSOR_LOCK_NONCE_RE = /^[0-9a-f]{32}$/;
export const STALE_CURSOR_TMP_RE =
	/^\.(?:cursor-tmp(?:\.[A-Za-z0-9._-]+)?\.|cursor-[a-z0-9-]+(?:\.[a-z0-9-]+)?[.-]|providers\.json\.cursor-(?:[a-z0-9-]+[.-])?)(\d+)\.[0-9a-f]+\.tmp$/;
export const STALE_CURSOR_LOCK_RELEASE_RE =
	/^(?:cursor-proxy|providers\.json)\.lock\.release\.[0-9a-f]+\.(\d+)\.[0-9a-f]+$/;

// Optional tool mods: package dir → the mod file it ships + the CLI it needs.
const MODS = {
	codegraph: {pkg: 'mod-codegraph', file: 'mods/codegraph.ts', scripts: [], scriptDirs: [], globalOnly: false, cli: 'codegraph'},
	cursor: {
		pkg: 'mod-cursor',
		file: 'mods/cursor.ts',
		scripts: ['scripts/cursor-proxy.mjs'],
		scriptDirs: ['scripts/cursor-proxy'],
		globalOnly: true,
		cli: null,
	},
	gh: {pkg: 'mod-gh', file: 'mods/gh.ts', scripts: [], scriptDirs: [], globalOnly: false, cli: 'gh'},
	orca: {pkg: 'mod-orca', file: 'mods/orca.ts', scripts: [], scriptDirs: [], globalOnly: false, cli: 'orca'},
};

/**
 * What this scope actually holds, from the filesystem alone — never from
 * proflow.manifest.json. The gate, the pre-selection and the removal share it.
 */
export function detectInstalled(ccDir, {scope} = {}) {
	const listing = dir => {
		try {
			return readdirSync(dir);
		} catch {
			return [];
		}
	};
	const modsDir = join(ccDir, 'mods');
	const skills = listing(join(ccDir, 'skills'));
	const m2Skills = skills.filter(name => name.startsWith('m2-'));
	const hook = existsSync(join(ccDir, 'hooks', 'm2'));
	const modIds = Object.keys(MODS).filter(id => {
		if (scope && scope !== 'global' && MODS[id].globalOnly) return false;
		return existsSync(join(modsDir, basename(MODS[id].file)));
	});
	const deepstackDir = findPackage('deepstack', 'skills');
	const deepstackSourceSkills = deepstackDir
		? listing(join(deepstackDir, 'skills')).filter(name => existsSync(join(deepstackDir, 'skills', name, 'SKILL.md')))
		: [];
	const deepstackSourceAgents = deepstackDir
		? listing(join(deepstackDir, 'agents'))
				.filter(name => name.endsWith('.md'))
				.map(name => name.replace(/\.md$/, ''))
		: [];
	const deepstackSkills = deepstackSourceSkills.filter(name => existsSync(join(ccDir, 'skills', name, 'SKILL.md')));
	const deepstackAgents = deepstackSourceAgents.filter(name => existsSync(join(ccDir, 'agents', `${name}.md`)));
	const deepstackDocs = existsSync(join(ccDir, 'docs', 'deepstack')) ? ['deepstack'] : [];
	const deepstackMod = existsSync(join(modsDir, 'deepstack.ts')) ? 'deepstack.ts' : null;
	const deepstack =
		Boolean(deepstackMod) || deepstackSkills.length > 0 || deepstackAgents.length > 0 || deepstackDocs.length > 0;
	const coreDirs = ['commands', 'skills', 'references', 'agents', 'docs'];
	return {
		core:
			coreDirs.some(dir => listing(join(ccDir, dir)).length > 0) ||
			existsSync(join(modsDir, 'proflow.ts')),
		packs: {magento2: m2Skills.length > 0 || hook, deepstack, mods: modIds},
		artifacts: {
			mods: modIds,
			magento2: {skills: m2Skills, hook},
			deepstack: {skills: deepstackSkills, agents: deepstackAgents, docs: deepstackDocs, mod: deepstackMod},
		},
	};
}

/**
 * Remove the observed optional components `keep` no longer selects. Never the
 * core payload, never the config. Returns labels for the caller to report.
 */
export async function removeObserved(ccDir, keep, opts) {
	const observed = detectInstalled(ccDir, {scope: opts?.scope});
	const removed = [];
	const drop = path => {
		if (!opts.dryRun) rmSync(path, {recursive: true, force: true});
	};
	for (const id of observed.artifacts.mods) {
		if ((keep.mods ?? []).includes(id)) continue;
		if (id === 'cursor' && opts?.scope === 'global') {
			const removedCursor = await removeCursorPack(ccDir, readManifest(ccDir), opts);
			if (removedCursor) removed.push(`${id} (mod)`);
		} else {
			drop(join(ccDir, 'mods', basename(MODS[id].file)));
			removed.push(`${id} (mod)`);
		}
	}
	if (observed.packs.magento2 && !keep.magento2) {
		for (const name of observed.artifacts.magento2.skills) drop(join(ccDir, 'skills', name));
		const settingsFile = join(ccDir, 'settings.json');
		try {
			const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
			for (const event of Object.keys(settings.hooks ?? {})) {
				settings.hooks[event] = (settings.hooks[event] ?? []).filter(
					group => !(group.hooks ?? []).some(h => String(h.command ?? '').includes('hooks/m2/')),
				);
				if (settings.hooks[event].length === 0) delete settings.hooks[event];
			}
			if (Object.keys(settings.hooks ?? {}).length === 0) delete settings.hooks;
			if (!opts.dryRun) writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
		} catch {
			// no settings file — nothing to unhook
		}
		drop(join(ccDir, 'hooks', 'm2'));
		removed.push('magento2');
	}
	if (observed.packs.deepstack && !keep.deepstack) {
		for (const name of observed.artifacts.deepstack.skills) drop(join(ccDir, 'skills', name));
		for (const name of observed.artifacts.deepstack.agents) drop(join(ccDir, 'agents', `${name}.md`));
		for (const name of observed.artifacts.deepstack.docs) drop(join(ccDir, 'docs', name));
		if (observed.artifacts.deepstack.mod) drop(join(ccDir, 'mods', observed.artifacts.deepstack.mod));
		removed.push('deepstack');
	}
	return removed;
}

const CLI_INSTALLERS = {
	darwin: {gh: ['brew', ['install', 'gh']], orca: null, codegraph: ['npm', ['i', '-g', '@colbymchenry/codegraph']]},
	linux: {gh: ['apt-get', ['install', '-y', 'gh']], orca: null, codegraph: ['npm', ['i', '-g', '@colbymchenry/codegraph']]},
	win32: {gh: ['winget', ['install', 'GitHub.cli']], orca: null, codegraph: ['npm', ['i', '-g', '@colbymchenry/codegraph']]},
};

// ── Plain output (the whole non-interactive path, and every failure) ───────────

const A = {reset: '\x1b[0m', dim: '\x1b[2m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m'};
const info = msg => console.log(msg);
const ok = msg => console.log(`${A.green}✓${A.reset} ${msg}`);
const warn = msg => console.log(`${A.yellow}!${A.reset} ${msg}`);
const fail = msg => {
	console.error(`${A.red}✗ ${msg}${A.reset}`);
	process.exitCode = 1;
};

// ── Locations ─────────────────────────────────────────────────────────────────

/**
 * Resolve a bundled payload package (the content pack, the magento pack, a mod
 * package) from THIS file's location. `marker` is a path that must exist inside
 * the package, so a same-named directory that is not the payload never matches.
 */
export function findPackage(name, marker) {
	const roots = [
		join(SELF_DIR, '..', '..', name), // monorepo checkout: packages/<name>
		join(SELF_DIR, '..', '..', '..', '@ultra-cmd', name), // installed: node_modules/@ultra-cmd/<name>
		...(process.env.PROFLOW_PAYLOAD_ROOT ? [join(process.env.PROFLOW_PAYLOAD_ROOT, name)] : []),
	];
	for (const dir of roots) {
		if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, marker))) return resolve(dir);
	}
	return null;
}

/** The nearest ancestor containing `.git`, else `start`. */
export function findProjectRoot(start) {
	let dir = resolve(start);
	for (;;) {
		if (existsSync(join(dir, '.git'))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return resolve(start);
		dir = parent;
	}
}

/** The scope's `.commandcode` directory. */
function scopeDir(opts) {
	return opts.scope === 'global'
		? join(homedir(), '.commandcode')
		: join(findProjectRoot(opts.project || process.cwd()), '.commandcode');
}

const scopeLabel = (opts, ccDir) =>
	opts.scope === 'global' ? '~/.commandcode' : `${relative(dirname(ccDir), ccDir) || ccDir}`;

// ── Args ──────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
	const opts = {
		scope: 'project',
		yes: false,
		force: false,
		dryRun: false,
		magento2: undefined, // undefined = ask (or default off with --yes)
		deepstack: undefined, // undefined = ask (or default off with --yes)
		mods: undefined, // undefined = ask
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--global' || arg === '-g') opts.scope = 'global';
		else if (arg === '--project' || arg === '--dir') opts.project = argv[++i];
		else if (arg === '--yes' || arg === '-y') opts.yes = true;
		else if (arg === '--force' || arg === '-f') opts.force = true;
		else if (arg === '--dry-run') opts.dryRun = true;
		else if (arg === '--magento2') opts.magento2 = true;
		else if (arg === '--no-magento2') opts.magento2 = false;
		else if (arg === '--deepstack') opts.deepstack = true;
		else if (arg === '--no-deepstack') opts.deepstack = false;
		else if (arg === '--no-holidays') opts.noHolidays = true;
		else if (arg === '--mod') {
			opts.mods = (argv[++i] ?? '')
				.split(',')
				.map(s => s.trim())
				.filter(Boolean);
		} else if (arg === '--help' || arg === '-h') opts.help = true;
		else fail(`unknown option: ${arg} (try --help)`);
	}
	for (const name of opts.mods ?? []) {
		if (!MODS[name]) fail(`unknown mod "${name}" (known: ${Object.keys(MODS).join(', ')})`);
	}
	return opts;
}

const findGlobalOnlyConflict = (opts, mods) =>
	opts.scope === 'global' ? null : (mods ?? []).find(name => MODS[name]?.globalOnly) ?? null;

function usage() {
	info(`proflow ${VERSION} — provision the Command Code agent-skills pack
  (also: \`npx @nntoan/proflow install\`)

  proflow install   [--global] [--project <dir>] [--yes] [--force] [--dry-run]
                    [--magento2] [--deepstack] [--mod codegraph,cursor,gh,orca]
  proflow uninstall [--global] [--dry-run]
  proflow status    [--global]
  proflow --version

  Interactive by default: scope, optional packs, and any missing CLI are asked.
  --yes takes the defaults without prompting (required when stdin is not a TTY).`);
}


const isObj = v => typeof v === 'object' && v !== null && !Array.isArray(v);
const sha256Hex = text => createHash('sha256').update(text, 'utf8').digest('hex');

function tryLstat(p) {
	try {
		return lstatSync(p);
	} catch (err) {
		if (err?.code === 'ENOENT') return null;
		throw err;
	}
}

function fsyncDirBestEffort(dirPath) {
	if (process.platform === 'win32') return;
	let dirFd;
	try {
		dirFd = openSync(dirPath, fsConstants.O_RDONLY);
		fsyncSync(dirFd);
	} catch {
		// best effort on filesystems that disallow directory fsync
	} finally {
		if (dirFd !== undefined) {
			try { closeSync(dirFd); } catch (_err) { void _err; }
		}
	}
}

function validateRelativePath(entry, {allowSubdirs = false, label = 'path'} = {}) {
	if (typeof entry !== 'string' || entry.length === 0) {
		throw new Error(`invalid ${label}: must be a non-empty string`);
	}
	if (entry.includes('\0')) {
		throw new Error(`invalid ${label}: null byte refused`);
	}
	if (isAbsolute(entry) || entry.startsWith('/') || entry.startsWith('\\') || /^[a-zA-Z]:/.test(entry)) {
		throw new Error(`invalid ${label}: absolute path refused (${entry})`);
	}
	const segments = entry.split(/[/\\]/);
	if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
		throw new Error(`invalid ${label}: path traversal or empty segment refused (${entry})`);
	}
	if (!allowSubdirs && segments.length !== 1) {
		throw new Error(`invalid ${label}: nested path refused (${entry})`);
	}
	return segments;
}

function assertSafeDestinationPath(ccDir, relPath, {allowSubdirs = true, expectDir = null, label = 'destination path'} = {}) {
	const segments = validateRelativePath(relPath, {allowSubdirs, label});
	const ccStat = tryLstat(ccDir);
	if (ccStat) {
		if (ccStat.isSymbolicLink()) {
			throw new Error(`refusing symlinked scope directory: ${ccDir}`);
		}
		if (!ccStat.isDirectory()) {
			throw new Error(`scope path is not a directory: ${ccDir}`);
		}
	}

	let cur = ccDir;
	let deepestExisting = ccStat ? ccDir : null;
	for (let i = 0; i < segments.length; i += 1) {
		cur = join(cur, segments[i]);
		const st = tryLstat(cur);
		if (!st) break;
		if (st.isSymbolicLink()) {
			throw new Error(`refusing symlinked destination path: ${cur}`);
		}
		const isLeaf = i === segments.length - 1;
		if (!isLeaf && !st.isDirectory()) {
			throw new Error(`destination ancestor is not a directory: ${cur}`);
		}
		if (isLeaf && expectDir === true && !st.isDirectory()) {
			throw new Error(`destination path must be a directory: ${cur}`);
		}
		if (isLeaf && expectDir === false && st.isDirectory()) {
			throw new Error(`destination path must be a regular file: ${cur}`);
		}
		deepestExisting = cur;
	}

	if (ccStat && deepestExisting) {
		const realCc = realpathSync(ccDir);
		const realDeep = realpathSync(deepestExisting);
		if (realDeep !== realCc && !realDeep.startsWith(`${realCc}${sep}`)) {
			throw new Error(`destination path escapes scope directory: ${cur}`);
		}
	}
	return join(ccDir, ...segments);
}

function isWithinRealDir(realBase, candidateReal) {
	return candidateReal === realBase || candidateReal.startsWith(`${realBase}${sep}`);
}

function assertCanonicalTargetInCcDir(ccDir, targetPath, {expectDir = null, allowMissingLeaf = true, label = 'destination path'} = {}) {
	const ccStat = tryLstat(ccDir);
	if (!ccStat) {
		throw new Error(`scope directory does not exist: ${ccDir}`);
	}
	if (ccStat.isSymbolicLink()) {
		throw new Error(`refusing symlinked scope directory: ${ccDir}`);
	}
	if (!ccStat.isDirectory()) {
		throw new Error(`scope path is not a directory: ${ccDir}`);
	}
	const realCc = realpathSync(ccDir);
	const rel = relative(ccDir, targetPath);
	const segments = validateRelativePath(rel, {allowSubdirs: true, label});

	let cur = ccDir;
	for (let i = 0; i < segments.length - 1; i += 1) {
		cur = join(cur, segments[i]);
		const st = tryLstat(cur);
		if (!st) {
			throw new Error(`destination ancestor does not exist: ${cur}`);
		}
		if (st.isSymbolicLink()) {
			throw new Error(`refusing symlinked destination path: ${cur}`);
		}
		if (!st.isDirectory()) {
			throw new Error(`destination ancestor is not a directory: ${cur}`);
		}
	}

	const parentPath = dirname(join(ccDir, ...segments));
	const realParent = realpathSync(parentPath);
	if (!isWithinRealDir(realCc, realParent)) {
		throw new Error(`destination parent escapes scope directory: ${parentPath}`);
	}

	const leafName = segments[segments.length - 1];
	const safeTarget = join(realParent, leafName);
	const leafStat = tryLstat(safeTarget);
	if (leafStat) {
		if (leafStat.isSymbolicLink()) {
			throw new Error(`refusing symlinked destination path: ${safeTarget}`);
		}
		if (expectDir === true && !leafStat.isDirectory()) {
			throw new Error(`destination path must be a directory: ${safeTarget}`);
		}
		if (expectDir === false && leafStat.isDirectory()) {
			throw new Error(`destination path must be a regular file: ${safeTarget}`);
		}
		const realLeaf = realpathSync(safeTarget);
		if (!isWithinRealDir(realCc, realLeaf)) {
			throw new Error(`destination path escapes scope directory: ${safeTarget}`);
		}
	} else if (!allowMissingLeaf) {
		return null;
	}

	return {realCc, realParent, safeTarget, leafStat};
}

function mkdirSafeInCcDir(ccDir, dirPath, mode = 0o755) {
	let ccStat = tryLstat(ccDir);
	if (!ccStat) {
		mkdirSync(ccDir, {recursive: true, mode});
		ccStat = tryLstat(ccDir);
	}
	if (!ccStat || ccStat.isSymbolicLink() || !ccStat.isDirectory()) {
		throw new Error(`refusing unsafe scope directory: ${ccDir}`);
	}
	const realCc = realpathSync(ccDir);
	const rel = relative(ccDir, dirPath);
	if (rel === '' || rel === '.') return realCc;

	const segments = validateRelativePath(rel, {allowSubdirs: true, label: 'directory'});
	let cur = ccDir;
	for (const seg of segments) {
		cur = join(cur, seg);
		let st = tryLstat(cur);
		if (!st) {
			try {
				mkdirSync(cur, {mode});
			} catch (err) {
				if (err?.code !== 'EEXIST') throw err;
			}
			st = tryLstat(cur);
		}
		if (!st || st.isSymbolicLink()) {
			throw new Error(`refusing symlinked destination path: ${cur}`);
		}
		if (!st.isDirectory()) {
			throw new Error(`destination ancestor is not a directory: ${cur}`);
		}
		const realCur = realpathSync(cur);
		if (!isWithinRealDir(realCc, realCur)) {
			throw new Error(`destination directory escapes scope directory: ${cur}`);
		}
	}
	return realpathSync(cur);
}

function unlinkSafeInCcDir(ccDir, targetPath, {expectedDev = null, expectedIno = null} = {}) {
	if (!tryLstat(ccDir)) return false;
	const checked = assertCanonicalTargetInCcDir(ccDir, targetPath, {expectDir: false, allowMissingLeaf: true, label: 'unlink target'});
	if (!checked || !checked.leafStat) return false;
	const st = tryLstat(checked.safeTarget);
	if (!st) return false;
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`refusing to unlink non-regular file: ${checked.safeTarget}`);
	}
	if (expectedDev !== null && st.dev !== expectedDev) return false;
	if (expectedIno !== null && st.ino !== expectedIno) return false;
	try {
		unlinkSync(checked.safeTarget);
		return true;
	} catch (err) {
		if (err?.code === 'ENOENT') return false;
		throw err;
	}
}

function rmSafeInCcDir(ccDir, targetPath, {recursive = false, force = true} = {}) {
	const ccStat = tryLstat(ccDir);
	if (!ccStat) {
		if (force) return false;
		throw new Error(`scope directory does not exist: ${ccDir}`);
	}
	if (ccStat.isSymbolicLink() || !ccStat.isDirectory()) {
		throw new Error(`refusing unsafe scope directory: ${ccDir}`);
	}
	const realCc = realpathSync(ccDir);
	const rel = relative(ccDir, targetPath);
	const segments = validateRelativePath(rel, {allowSubdirs: true, label: 'remove target'});

	let cur = ccDir;
	for (let i = 0; i < segments.length - 1; i += 1) {
		cur = join(cur, segments[i]);
		const st = tryLstat(cur);
		if (!st) {
			if (force) return false;
			throw new Error(`destination ancestor does not exist: ${cur}`);
		}
		if (st.isSymbolicLink()) {
			throw new Error(`refusing symlinked destination path: ${cur}`);
		}
		if (!st.isDirectory()) {
			throw new Error(`destination ancestor is not a directory: ${cur}`);
		}
	}

	const parentPath = dirname(join(ccDir, ...segments));
	const realParent = realpathSync(parentPath);
	if (!isWithinRealDir(realCc, realParent)) {
		throw new Error(`destination parent escapes scope directory: ${parentPath}`);
	}
	const safeTarget = join(realParent, segments[segments.length - 1]);
	const leafStat = tryLstat(safeTarget);
	if (!leafStat) {
		if (force) return false;
		throw new Error(`remove target does not exist: ${safeTarget}`);
	}
	if (leafStat.isSymbolicLink()) {
		throw new Error(`refusing symlinked destination path: ${safeTarget}`);
	}
	if (!recursive && leafStat.isDirectory()) {
		throw new Error(`destination path must be a regular file: ${safeTarget}`);
	}
	const realLeaf = realpathSync(safeTarget);
	if (!isWithinRealDir(realCc, realLeaf)) {
		throw new Error(`destination path escapes scope directory: ${safeTarget}`);
	}

	if (!recursive) {
		try {
			unlinkSync(safeTarget);
			return true;
		} catch (err) {
			if (force && err?.code === 'ENOENT') return false;
			throw err;
		}
	}
	rmSync(safeTarget, {recursive: true, force});
	return true;
}

export function defaultCheckWindowsAcl(filePath, {execFileSyncImpl = execFileSync, env = process.env} = {}) {
	let out;
	try {
		out = execFileSyncImpl('icacls', [filePath], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 2_000,
		});
	} catch {
		throw new Error(
			`${filePath} cannot be verified as owner-only on Windows (icacls unavailable); restrict ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r "%USERNAME%:F"), then retry`,
		);
	}
	const lines = String(out ?? '')
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(l => l.length > 0 && !/^Successfully processed/i.test(l));
	if (lines.length === 0) {
		throw new Error(
			`${filePath} Windows ACL verification returned no entries; restrict ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r "%USERNAME%:F"), then retry`,
		);
	}
	const username = (env?.USERNAME || '').toLowerCase();
	const userDomain = (env?.USERDOMAIN || '').toLowerCase();
	const allowedPrincipals = new Set([
		'nt authority\\system',
		...(username ? [username, ...(userDomain ? [`${userDomain}\\${username}`] : [])] : []),
	]);
	let parsedEntries = 0;
	for (const line of lines) {
		let entry = line;
		if (entry.toLowerCase().startsWith(filePath.toLowerCase())) {
			entry = entry.slice(filePath.length).trim();
		}
		const colonIdx = entry.indexOf(':');
		if (colonIdx <= 0) continue;
		const principal = entry.slice(0, colonIdx).trim().toLowerCase();
		const perms = entry.slice(colonIdx + 1).trim();
		if (!principal || !/^\([^)]+\)/.test(perms)) continue;
		parsedEntries += 1;
		if (!allowedPrincipals.has(principal)) {
			throw new Error(
				`${filePath} has unsafe Windows ACL granting access to "${principal}"; restrict ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r "%USERNAME%:F"), then retry`,
			);
		}
	}
	if (parsedEntries === 0) {
		throw new Error(
			`${filePath} Windows ACL output could not be parsed (zero parseable ACL entries); restrict ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r "%USERNAME%:F"), then retry`,
		);
	}
}

export function applyWindowsOwnerOnlyAcl(
	filePath,
	{execFileSyncImpl = execFileSync, env = process.env, platform = process.platform} = {},
) {
	if (platform !== 'win32') return;
	const username = String(env?.USERNAME || '').trim();
	const userDomain = String(env?.USERDOMAIN || '').trim();
	const userPrincipal = username ? (userDomain ? `${userDomain}\\${username}` : username) : '';
	if (!userPrincipal) {
		throw new Error(
			`${filePath} cannot be hardened as owner-only on Windows (USERNAME unavailable); restrict ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r "*S-1-5-18:(F)" /grant:r "%USERNAME%:(F)"), then retry`,
		);
	}
	try {
		execFileSyncImpl(
			'icacls',
			[filePath, '/inheritance:r', '/grant:r', '*S-1-5-18:(F)', '/grant:r', `${userPrincipal}:(F)`],
			{
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 5_000,
			},
		);
	} catch (err) {
		const detail = err?.message ? ` (${err.message})` : '';
		throw new Error(
			`${filePath} failed to apply owner-only Windows ACLs${detail}; restrict ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r "*S-1-5-18:(F)" /grant:r "%USERNAME%:(F)"), then retry`,
		);
	}
}

export function assertExactOwnerOnlyFile(filePath, {platform = process.platform, checkWindowsAcl = undefined} = {}) {
	const st = tryLstat(filePath);
	if (!st || st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`${filePath} must be a regular file`);
	}
	if (platform === 'win32') {
		const checker = checkWindowsAcl === undefined ? defaultCheckWindowsAcl : checkWindowsAcl;
		if (typeof checker !== 'function') {
			throw new Error(
				`${filePath} cannot be verified as owner-only on Windows; restrict ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r "%USERNAME%:F"), then retry`,
			);
		}
		checker(filePath);
		return st;
	}
	if (typeof checkWindowsAcl === 'function') {
		checkWindowsAcl(filePath);
	}
	if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
		throw new Error(`${filePath} is not owned by the current user; fix ownership and run chmod 600 ${filePath}, then retry`);
	}
	if ((st.mode & 0o777) !== 0o600) {
		throw new Error(`${filePath} has unsafe permissions; run chmod 600 ${filePath} and retry`);
	}
	return st;
}

function validateManifestForUninstall(ccDir, manifest) {
	if (!isObj(manifest)) throw new Error('manifest must be a JSON object');
	const checkList = (arr, subdir, {ext = '', allowSubdirs = false, label}) => {
		if (arr === undefined || arr === null) return;
		if (!Array.isArray(arr)) throw new Error(`invalid manifest ${label}: must be an array`);
		for (const item of arr) {
			validateRelativePath(item, {allowSubdirs, label: `manifest ${label}`});
			const rel = subdir ? join(subdir, `${item}${ext}`) : `${item}${ext}`;
			assertSafeDestinationPath(ccDir, rel, {allowSubdirs: true, label: `manifest ${label}`});
		}
	};

	checkList(manifest.commands, 'commands', {ext: '.md', label: 'commands'});
	checkList(manifest.references, 'references', {ext: '.md', label: 'references'});
	checkList(manifest.skills, 'skills', {label: 'skills'});
	checkList(manifest.agents, 'agents', {ext: '.md', label: 'agents'});
	checkList(manifest.mods, 'mods', {label: 'mods'});
	checkList(manifest.docs, 'docs', {label: 'docs'});
	checkList(manifest.scripts, 'scripts', {label: 'scripts'});

	if (manifest.config !== undefined && manifest.config !== null) {
		validateRelativePath(manifest.config, {allowSubdirs: false, label: 'manifest config'});
		assertSafeDestinationPath(ccDir, manifest.config, {allowSubdirs: false, label: 'manifest config'});
	}

	if (manifest.magento2 !== undefined && manifest.magento2 !== null) {
		if (!isObj(manifest.magento2)) throw new Error('invalid manifest magento2: must be an object');
		checkList(manifest.magento2.skills, 'skills', {label: 'magento2.skills'});
		checkList(manifest.magento2.commands, 'commands', {ext: '.md', label: 'magento2.commands'});
		checkList(manifest.magento2.agents, 'agents', {ext: '.md', label: 'magento2.agents'});
	}

	if (manifest.deepstack !== undefined && manifest.deepstack !== null) {
		if (!isObj(manifest.deepstack)) throw new Error('invalid manifest deepstack: must be an object');
		checkList(manifest.deepstack.skills, 'skills', {label: 'deepstack.skills'});
		checkList(manifest.deepstack.agents, 'agents', {ext: '.md', label: 'deepstack.agents'});
		checkList(manifest.deepstack.docs, 'docs', {label: 'deepstack.docs'});
	}

	const checkCursorSection = (section, prefix) => {
		if (section === undefined || section === null) return;
		if (!isObj(section)) throw new Error(`invalid manifest ${prefix}: must be an object`);
		checkList(section.files, '', {allowSubdirs: true, label: `${prefix}.files`});
		checkList(section.dirs, '', {allowSubdirs: true, label: `${prefix}.dirs`});
	};
	checkCursorSection(manifest.cursor, 'cursor');
	if (manifest.pending === true && isObj(manifest.intended)) {
		checkCursorSection(manifest.intended.cursor, 'intended.cursor');
	}
}

export function writeFileAtomic(
	dest,
	data,
	mode = 0o644,
	{
		tmpPrefix = null,
		ccDir = null,
		beforeRename = null,
		platform = process.platform,
		applyWindowsAcl = undefined,
		checkWindowsAcl = undefined,
	} = {},
) {
	let writeDir;
	let safeDest;
	if (ccDir) {
		mkdirSafeInCcDir(ccDir, dirname(dest));
		const pre = assertCanonicalTargetInCcDir(ccDir, dest, {expectDir: false, allowMissingLeaf: true, label: basename(dest)});
		writeDir = pre.realParent;
		safeDest = pre.safeTarget;
	} else {
		const dir = dirname(dest);
		const preDirStat = tryLstat(dir);
		if (preDirStat?.isSymbolicLink()) {
			throw new Error(`refusing symlinked destination directory: ${dir}`);
		}
		mkdirSync(dir, {recursive: true});
		const dirStat = tryLstat(dir);
		if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
			throw new Error(`refusing unsafe destination directory: ${dir}`);
		}
		const leafStat = tryLstat(dest);
		if (leafStat?.isSymbolicLink()) {
			throw new Error(`refusing symlinked destination path: ${dest}`);
		}
		writeDir = realpathSync(dir);
		safeDest = join(writeDir, basename(dest));
	}

	const tmpName = tmpPrefix
		? `${tmpPrefix}${process.pid}.${randomBytes(6).toString('hex')}.tmp`
		: `.${basename(dest)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
	const tmp = join(writeDir, tmpName);
	let fd;
	try {
		fd = openSync(tmp, 'wx', mode);
		const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
		for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off, buf.length - off);
		if (platform !== 'win32') {
			try { fchmodSync(fd, mode); } catch (_err) { void _err; }
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		if (platform !== 'win32') {
			try { chmodSync(tmp, mode); } catch (_err) { void _err; }
		}

		const enforceWindowsAcl =
			(mode === 0o600 && platform === 'win32') ||
			applyWindowsAcl !== undefined ||
			checkWindowsAcl !== undefined;

		if (enforceWindowsAcl) {
			if (applyWindowsAcl !== undefined) {
				if (typeof applyWindowsAcl !== 'function') {
					throw new Error(`${safeDest} cannot apply owner-only Windows ACLs: invalid applyWindowsAcl handler`);
				}
				applyWindowsAcl(tmp);
			} else if (platform === 'win32') {
				applyWindowsOwnerOnlyAcl(tmp, {platform});
			}
		}

		if (typeof beforeRename === 'function') {
			const decision = beforeRename({realParent: writeDir, safeDest, tmp});
			if (decision?.abort) {
				try { unlinkSync(tmp); } catch (_err) { void _err; }
				return {written: false};
			}
		}

		if (ccDir) {
			const post = assertCanonicalTargetInCcDir(ccDir, dest, {expectDir: false, allowMissingLeaf: true, label: basename(dest)});
			if (post.realParent !== writeDir) {
				throw new Error(`destination parent changed before rename: ${dest}`);
			}
			safeDest = post.safeTarget;
		} else {
			const dirStat = tryLstat(dirname(dest));
			if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory() || realpathSync(dirname(dest)) !== writeDir) {
				throw new Error(`destination directory changed before rename: ${dest}`);
			}
			const leafStat = tryLstat(safeDest);
			if (leafStat?.isSymbolicLink()) {
				throw new Error(`refusing symlinked destination path: ${safeDest}`);
			}
		}

		const tmpSt = tryLstat(tmp);
		if (!tmpSt || tmpSt.isSymbolicLink() || !tmpSt.isFile()) {
			throw new Error(`temporary file altered before rename: ${tmp}`);
		}
		const existedBeforeRename = tryLstat(safeDest) !== null;
		renameSync(tmp, safeDest);
		fsyncDirBestEffort(writeDir);
		if (enforceWindowsAcl) {
			try {
				assertExactOwnerOnlyFile(safeDest, {platform, checkWindowsAcl});
			} catch (aclErr) {
				if (!existedBeforeRename) {
					try { rmSync(safeDest, {force: true}); } catch (_err) { void _err; }
				}
				throw aclErr;
			}
		}
		return {written: true};
	} catch (error) {
		if (fd !== undefined) try { closeSync(fd); } catch (_err) { void _err; }
		try { rmSync(tmp, {force: true}); } catch (_err) { void _err; }
		throw error;
	}
}

const copyFileAtomic = (src, dest, mode = 0o644, opts = {}) => writeFileAtomic(dest, readFileSync(src), mode, opts);

export function reconcileStaleCursorTmpFiles(ccDir, {dryRun = false, isPidAliveImpl = isPidAlive} = {}) {
	const ccStat = tryLstat(ccDir);
	if (!ccStat || ccStat.isSymbolicLink() || !ccStat.isDirectory()) return 0;
	const realCc = realpathSync(ccDir);
	const scanDirs = [
		ccDir,
		join(ccDir, 'scripts'),
		join(ccDir, 'mods'),
		join(ccDir, 'scripts', 'cursor-proxy'),
	];
	let cleaned = 0;
	for (const dir of scanDirs) {
		const st = tryLstat(dir);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		const realDir = realpathSync(dir);
		if (!isWithinRealDir(realCc, realDir)) continue;
		let entries;
		try { entries = readdirSync(realDir); } catch { continue; }
		for (const name of entries) {
			const match =
				STALE_CURSOR_TMP_RE.exec(name) ??
				(dir === ccDir ? STALE_CURSOR_LOCK_RELEASE_RE.exec(name) : null);
			if (!match) continue;
			const embeddedPid = Number(match[1]);
			if (!Number.isSafeInteger(embeddedPid) || embeddedPid <= 0) continue;
			if (isPidAliveImpl(embeddedPid)) continue;
			const full = join(dir, name);
			const fst = tryLstat(join(realDir, name));
			if (!fst || fst.isSymbolicLink() || !fst.isFile()) continue;
			if (dryRun) {
				info(`  remove ${full}`);
			} else {
				try {
					if (unlinkSafeInCcDir(ccDir, full)) cleaned += 1;
				} catch (_err) {
					void _err;
				}
			}
		}
	}
	return cleaned;
}

function listFilesRecursive(rootDir, prefix = '') {
	const files = [];
	for (const entry of readdirSync(rootDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
		const rel = prefix ? join(prefix, entry.name) : entry.name;
		const full = join(rootDir, entry.name);
		if (entry.isSymbolicLink()) throw new Error(`unexpected symlink in package payload: ${full}`);
		if (entry.isDirectory()) files.push(...listFilesRecursive(full, rel));
		else if (entry.isFile()) files.push({rel, src: full});
	}
	return files;
}

function parseJsonSpans(text) {
	let pos = 0;
	const len = text.length;
	const ws = () => { while (pos < len && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\r' || text[pos] === '\n')) pos += 1; };
	const str = () => {
		const start = pos;
		if (text[pos++] !== '"') throw new SyntaxError(`Expected '"' at ${start}`);
		while (pos < len) {
			const ch = text[pos];
			if (ch === '\\') {
				if (++pos >= len) throw new SyntaxError('Unterminated escape');
				pos += text[pos] === 'u' ? 5 : 1;
				if (pos > len) throw new SyntaxError('Incomplete unicode escape');
			} else if (ch === '"') return {type: 'string', start, end: ++pos, value: JSON.parse(text.slice(start, pos))};
			else if (text.charCodeAt(pos) < 0x20) throw new SyntaxError(`Control char at ${pos}`);
			else pos += 1;
		}
		throw new SyntaxError('Unterminated string');
	};
	const val = () => {
		ws();
		if (pos >= len) throw new SyntaxError('Unexpected EOF');
		const ch = text[pos];
		if (ch === '{') {
			const start = pos++;
			const members = [];
			ws();
			if (text[pos] === '}') return {type: 'object', start, end: ++pos, members};
			for (;;) {
				ws();
				const k = str();
				ws();
				if (text[pos++] !== ':') throw new SyntaxError(`Expected ':' at ${pos - 1}`);
				const v = val();
				members.push({key: k.value, keyStart: k.start, valueStart: v.start, valueEnd: v.end, value: v});
				ws();
				if (text[pos] === ',') { pos += 1; continue; }
				if (text[pos] === '}') return {type: 'object', start, end: ++pos, members};
				throw new SyntaxError(`Expected ',' or '}' at ${pos}`);
			}
		}
		if (ch === '[') {
			const start = pos++;
			ws();
			if (text[pos] === ']') return {type: 'array', start, end: ++pos};
			for (;;) {
				val();
				ws();
				if (text[pos] === ',') { pos += 1; continue; }
				if (text[pos] === ']') return {type: 'array', start, end: ++pos};
				throw new SyntaxError(`Expected ',' or ']' at ${pos}`);
			}
		}
		if (ch === '"') return str();
		if (ch === '-' || (ch >= '0' && ch <= '9')) {
			const start = pos;
			const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos));
			if (!m) throw new SyntaxError(`Invalid number at ${pos}`);
			pos += m[0].length;
			return {type: 'primitive', start, end: pos};
		}
		for (const lit of ['true', 'false', 'null']) {
			if (text.startsWith(lit, pos)) { const start = pos; pos += lit.length; return {type: 'primitive', start, end: pos}; }
		}
		throw new SyntaxError(`Unexpected token at ${pos}`);
	};
	const root = val();
	ws();
	if (pos !== len) throw new SyntaxError(`Trailing token at ${pos}`);
	return root;
}

function inspectProvidersAst(raw) {
	const ast = parseJsonSpans(raw);
	if (ast.type !== 'object') throw new Error('providers.json root must be an object');
	const pIndices = [];
	for (let i = 0; i < ast.members.length; i += 1) {
		if (ast.members[i].key === 'provider') pIndices.push(i);
	}
	if (pIndices.length > 1) {
		throw new Error('providers.json contains duplicate top-level "provider" keys; resolve duplicates manually and retry');
	}
	if (pIndices.length === 0) {
		return {ast, pIdx: -1, pm: null, pObj: null, cIdx: -1, cm: null};
	}
	const pIdx = pIndices[0];
	const pm = ast.members[pIdx];
	if (pm.value.type !== 'object') throw new Error('"provider" in providers.json must be an object');
	const pObj = pm.value;
	const cIndices = [];
	for (let i = 0; i < pObj.members.length; i += 1) {
		if (pObj.members[i].key === 'cursor') cIndices.push(i);
	}
	if (cIndices.length > 1) {
		throw new Error('providers.json contains duplicate "provider.cursor" keys; resolve duplicates manually and retry');
	}
	const cIdx = cIndices.length === 1 ? cIndices[0] : -1;
	const cm = cIdx === -1 ? null : pObj.members[cIdx];
	return {ast, pIdx, pm, pObj, cIdx, cm};
}

const lineIndentAt = (text, i) => {
	const p = text.slice(text.lastIndexOf('\n', i - 1) + 1, i);
	return /^[ \t]*$/.test(p) ? p : null;
};

const fmtJson = (v, ind, unit, eol) =>
	JSON.stringify(v, null, unit).split('\n').map((l, i) => (i === 0 ? l : `${ind}${l}`)).join(eol);

function upsertProviderCursorLossless(raw, entry) {
	if (raw === null) return `${JSON.stringify({provider: {cursor: entry}}, null, 2)}\n`;
	const {ast, pm, pObj, cm} = inspectProvidersAst(raw);
	const eol = raw.includes('\r\n') ? '\r\n' : '\n';
	const im = /\n([ \t]+)"/.exec(raw);
	const unit = !im ? '  ' : im[1].startsWith('\t') ? '\t' : im[1].length >= 4 ? '    ' : '  ';

	let edited;
	if (pm) {
		if (cm) {
			if (isDeepStrictEqual(JSON.parse(raw.slice(cm.valueStart, cm.valueEnd)), entry)) return raw;
			const ind = lineIndentAt(raw, cm.keyStart);
			const val = ind !== null ? fmtJson(entry, ind, unit, eol) : JSON.stringify(entry);
			edited = raw.slice(0, cm.valueStart) + val + raw.slice(cm.valueEnd);
		} else if (pObj.members.length > 0) {
			const last = pObj.members.at(-1);
			const ind = lineIndentAt(raw, last.keyStart);
			const ins = ind !== null ? `,${eol}${ind}"cursor": ${fmtJson(entry, ind, unit, eol)}` : `, "cursor": ${JSON.stringify(entry)}`;
			edited = raw.slice(0, last.valueEnd) + ins + raw.slice(last.valueEnd);
		} else {
			const pInd = lineIndentAt(raw, pm.keyStart);
			const inner = pInd !== null ? `${eol}${pInd}${unit}"cursor": ${fmtJson(entry, pInd + unit, unit, eol)}${eol}${pInd}` : `"cursor": ${JSON.stringify(entry)}`;
			edited = raw.slice(0, pObj.start + 1) + inner + raw.slice(pObj.end - 1);
		}
	} else {
		const pVal = {cursor: entry};
		if (ast.members.length > 0) {
			const last = ast.members.at(-1);
			const ind = lineIndentAt(raw, last.keyStart);
			const ins = ind !== null ? `,${eol}${ind}"provider": ${fmtJson(pVal, ind, unit, eol)}` : `, "provider": ${JSON.stringify(pVal)}`;
			edited = raw.slice(0, last.valueEnd) + ins + raw.slice(last.valueEnd);
		} else {
			edited = raw.slice(0, ast.start + 1) + `${eol}${unit}"provider": ${fmtJson(pVal, unit, unit, eol)}${eol}` + raw.slice(ast.end - 1);
		}
	}
	JSON.parse(edited);
	return edited;
}

function removeMemberSpan(raw, members, targetIdx) {
	const target = members[targetIdx];
	if (targetIdx < members.length - 1) {
		const next = members[targetIdx + 1];
		return raw.slice(0, target.keyStart) + raw.slice(next.keyStart);
	}
	const prev = members[targetIdx - 1];
	return raw.slice(0, prev.valueEnd) + raw.slice(target.valueEnd);
}

export function removeProviderCursorLossless(raw) {
	const {ast, pIdx, pObj, cIdx} = inspectProvidersAst(raw);
	if (pIdx === -1 || cIdx === -1) return {changed: false, deleteFile: false, text: raw};

	let edited;
	if (pObj.members.length > 1) {
		edited = removeMemberSpan(raw, pObj.members, cIdx);
	} else if (ast.members.length > 1) {
		edited = removeMemberSpan(raw, ast.members, pIdx);
	} else {
		return {changed: true, deleteFile: true, text: null};
	}
	JSON.parse(edited);
	return {changed: true, deleteFile: false, text: edited};
}

function sleepSyncMs(ms) {
	const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(sleepBuf, 0, 0, ms);
}

export function parseProvidersLock(text) {
	const line = String(text ?? '').trim();
	if (!line || line.includes('\n') || line.includes('\r')) return null;
	const m = /^pid=(\d+)\s+phase=editing\s+nonce=([0-9a-f]{32})\s+startedAt=(\S+)$/.exec(line);
	if (!m) return null;
	const pid = Number(m[1]);
	const startedAtMs = Date.parse(m[3]);
	if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(startedAtMs)) return null;
	return {pid, phase: 'editing', nonce: m[2], startedAt: m[3], startedAtMs};
}

export function withProvidersJsonLock(ccDir, fn, {timeoutMs = 5000, staleMs = PROVIDERS_LOCK_STALE_MS} = {}) {
	const lockPath = assertSafeDestinationPath(ccDir, PROVIDERS_LOCK, {allowSubdirs: false, expectDir: false, label: PROVIDERS_LOCK});
	const realCc = mkdirSafeInCcDir(ccDir, ccDir);
	const checked = assertCanonicalTargetInCcDir(ccDir, lockPath, {expectDir: false, allowMissingLeaf: true, label: PROVIDERS_LOCK});
	const safeLockPath = checked.safeTarget;

	const nonce = randomBytes(16).toString('hex');
	const startedAt = new Date().toISOString();
	const sentinel = `pid=${process.pid} phase=editing nonce=${nonce} startedAt=${startedAt}\n`;
	const deadline = Date.now() + timeoutMs;
	let acquired = false;
	let lockDev = null;
	let lockIno = null;

	while (!acquired) {
		const tmpLock = join(realCc, `.providers.json.cursor-lock.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
		let fd;
		let eexist = false;
		try {
			fd = openSync(tmpLock, 'wx', 0o600);
			const buf = Buffer.from(sentinel, 'utf8');
			for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off, buf.length - off);
			if (process.platform !== 'win32') {
				try { fchmodSync(fd, 0o600); } catch (_err) { void _err; }
			}
			fsyncSync(fd);
			const tmpSt = fstatSync(fd);
			closeSync(fd);
			fd = undefined;
			if (process.platform !== 'win32') {
				try { chmodSync(tmpLock, 0o600); } catch (_err) { void _err; }
			}

			try {
				linkSync(tmpLock, safeLockPath);
				lockDev = tmpSt.dev;
				lockIno = tmpSt.ino;
				fsyncDirBestEffort(realCc);
				acquired = true;
			} catch (linkErr) {
				if (linkErr?.code === 'EEXIST') {
					eexist = true;
				} else if (linkErr?.code === 'EXDEV' || linkErr?.code === 'EPERM' || linkErr?.code === 'ENOTSUP') {
					// Fallback ONLY when hard links are unsupported on the filesystem.
					let fallbackFd;
					try {
						fallbackFd = openSync(safeLockPath, 'wx', 0o600);
						for (let off = 0; off < buf.length; ) off += writeSync(fallbackFd, buf, off, buf.length - off);
						if (process.platform !== 'win32') {
							try { fchmodSync(fallbackFd, 0o600); } catch (_err) { void _err; }
						}
						fsyncSync(fallbackFd);
						const fbSt = fstatSync(fallbackFd);
						closeSync(fallbackFd);
						fallbackFd = undefined;
						if (process.platform !== 'win32') {
							try { chmodSync(safeLockPath, 0o600); } catch (_err) { void _err; }
						}
						lockDev = fbSt.dev;
						lockIno = fbSt.ino;
						fsyncDirBestEffort(realCc);
						acquired = true;
					} catch (fbErr) {
						if (fallbackFd !== undefined) try { closeSync(fallbackFd); } catch (_err) { void _err; }
						if (fbErr?.code === 'EEXIST') {
							eexist = true;
						} else {
							throw fbErr;
						}
					}
				} else {
					throw linkErr;
				}
			}
		} finally {
			if (fd !== undefined) try { closeSync(fd); } catch (_err) { void _err; }
			try { unlinkSync(tmpLock); } catch (_err) { void _err; }
		}

		if (acquired) break;
		if (!eexist) continue;

		assertCanonicalTargetInCcDir(ccDir, lockPath, {expectDir: false, allowMissingLeaf: true, label: PROVIDERS_LOCK});
		const st = tryLstat(safeLockPath);
		if (!st) continue;
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new Error(`refusing symlinked lockfile: ${lockPath}`);
		}
		let recovered = false;
		try {
			const rawLock = readFileSync(safeLockPath, 'utf8');
			const parsed = parseProvidersLock(rawLock);
			let stale = false;
			if (parsed !== null) {
				stale = !isPidAlive(parsed.pid) || Date.now() - parsed.startedAtMs > staleMs;
			} else {
				const legacyPidMatch = /\bpid=(\d+)\b/.exec(rawLock);
				const legacyPid = legacyPidMatch ? Number(legacyPidMatch[1]) : null;
				stale =
					(Number.isSafeInteger(legacyPid) && legacyPid > 0 && !isPidAlive(legacyPid)) ||
					Date.now() - st.mtimeMs > 1_000;
			}
			if (stale) {
				const stCheck = tryLstat(safeLockPath);
				if (stCheck && !stCheck.isSymbolicLink() && stCheck.isFile() && stCheck.dev === st.dev && stCheck.ino === st.ino) {
					unlinkSafeInCcDir(ccDir, lockPath, {expectedDev: st.dev, expectedIno: st.ino});
					fsyncDirBestEffort(realCc);
					recovered = true;
				}
			}
		} catch (inspectErr) {
			if (inspectErr?.code === 'ENOENT') recovered = true;
		}
		if (recovered) continue;
		if (Date.now() >= deadline) {
			throw new Error(`timed out waiting for ${lockPath}`);
		}
		sleepSyncMs(25);
	}

	try {
		return fn({lockPath: safeLockPath, nonce, startedAt});
	} finally {
		try {
			assertCanonicalTargetInCcDir(ccDir, lockPath, {expectDir: false, allowMissingLeaf: true, label: PROVIDERS_LOCK});
			const st = tryLstat(safeLockPath);
			if (st && !st.isSymbolicLink() && st.isFile() && st.dev === lockDev && st.ino === lockIno) {
				const parsed = parseProvidersLock(readFileSync(safeLockPath, 'utf8'));
				if (parsed && parsed.nonce === nonce) {
					unlinkSafeInCcDir(ccDir, lockPath, {expectedDev: lockDev, expectedIno: lockIno});
					fsyncDirBestEffort(realCc);
				}
			}
		} catch (_err) {
			void _err;
		}
	}
}

function assertSafeProvidersJsonStat(providersPath, st) {
	if (!st) return;
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`${providersPath} must be a regular file`);
	}
	if (process.platform !== 'win32') {
		if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
			throw new Error(`${providersPath} is not owned by the current user`);
		}
		if ((st.mode & 0o022) !== 0) {
			throw new Error(`${providersPath} is group or world writable`);
		}
	}
}

export function editProvidersJsonCas(ccDir, compute, {maxAttempts = 5, onBeforeRename = null} = {}) {
	return withProvidersJsonLock(ccDir, () => {
		const providersPath = assertSafeDestinationPath(ccDir, 'providers.json', {allowSubdirs: false, expectDir: false, label: 'providers.json'});
		for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
			const pre = assertCanonicalTargetInCcDir(ccDir, providersPath, {expectDir: false, allowMissingLeaf: true, label: 'providers.json'});
			const st = pre.leafStat;
			assertSafeProvidersJsonStat(providersPath, st);
			const rawBefore = st ? readFileSync(pre.safeTarget, 'utf8') : null;
			const hashBefore = rawBefore === null ? null : sha256Hex(rawBefore);
			const mode = st ? st.mode & 0o777 : 0o600;

			const plan = compute({raw: rawBefore, mode, providersPath});
			if (!plan || plan.action === 'noop') return plan ?? {action: 'noop'};

			if (plan.action === 'delete') {
				if (typeof onBeforeRename === 'function') {
					onBeforeRename({attempt, providersPath, hashBefore, action: 'delete'});
				}
				const post = assertCanonicalTargetInCcDir(ccDir, providersPath, {expectDir: false, allowMissingLeaf: true, label: 'providers.json'});
				assertSafeProvidersJsonStat(providersPath, post.leafStat);
				const rawCheck = post.leafStat ? readFileSync(post.safeTarget, 'utf8') : null;
				const hashCheck = rawCheck === null ? null : sha256Hex(rawCheck);
				if (hashCheck !== hashBefore) continue;
				unlinkSafeInCcDir(ccDir, providersPath);
				fsyncDirBestEffort(post.realParent);
				return plan;
			}

			if (plan.action === 'write') {
				const res = writeFileAtomic(providersPath, plan.text, plan.mode ?? mode, {
					ccDir,
					tmpPrefix: '.providers.json.cursor-',
					beforeRename: ({safeDest}) => {
						if (typeof onBeforeRename === 'function') {
							onBeforeRename({attempt, providersPath, hashBefore, action: 'write'});
						}
						const stCheck = tryLstat(safeDest);
						assertSafeProvidersJsonStat(providersPath, stCheck);
						const rawCheck = stCheck ? readFileSync(safeDest, 'utf8') : null;
						const hashCheck = rawCheck === null ? null : sha256Hex(rawCheck);
						if (hashCheck !== hashBefore) {
							return {abort: true};
						}
						return {abort: false};
					},
				});
				if (!res.written) continue;
				return plan;
			}
			return plan;
		}
		throw new Error(`concurrent modification detected on ${providersPath}; retry failed after ${maxAttempts} attempts`);
	});
}

function isPidAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === 'EPERM';
	}
}

function escapeRegExp(str) {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesCursorProxyCommandLine(
	cmd,
	canonicalScript,
	{mode = 'serve', expectedNonce = null, requireNonce = false} = {},
) {
	if (typeof cmd !== 'string' || typeof canonicalScript !== 'string' || canonicalScript.length === 0) {
		return false;
	}
	const hasNode = /(?:^|\/|\\)node(?:\.exe)?(?:\s|$)/i.test(cmd);
	if (!hasNode) return false;
	const exactScriptRe = new RegExp(`(?:^|\\s+|['"])${escapeRegExp(canonicalScript)}(?:\\s+|['"]|$)`);
	if (!exactScriptRe.test(cmd)) return false;

	if (mode === 'serve') {
		if (!/(?:^|\s)--serve(?:\s|$)/.test(cmd)) return false;
	} else if (mode === 'ensure') {
		if (!/(?:^|\s)--ensure(?:\s|$)/.test(cmd)) return false;
	} else if (mode === 'any') {
		if (!/(?:^|\s)(?:--serve|--ensure)(?:\s|$)/.test(cmd)) return false;
	} else {
		return false;
	}

	const nonceMatch = /(?:^|\s)--lock-nonce\s+([0-9a-f]{32})(?:\s|$)/.exec(cmd);
	if (requireNonce) {
		if (typeof expectedNonce !== 'string' || !CURSOR_LOCK_NONCE_RE.test(expectedNonce)) return false;
		if (!nonceMatch || nonceMatch[1] !== expectedNonce) return false;
	} else if (typeof expectedNonce === 'string' && CURSOR_LOCK_NONCE_RE.test(expectedNonce) && nonceMatch) {
		if (nonceMatch[1] !== expectedNonce) return false;
	}
	return true;
}

function getCursorProxyScriptCandidates(ccDir) {
	const ccStat = tryLstat(ccDir);
	if (!ccStat || ccStat.isSymbolicLink() || !ccStat.isDirectory()) return null;
	const scriptsDir = join(ccDir, 'scripts');
	const scriptsStat = tryLstat(scriptsDir);
	if (scriptsStat && (scriptsStat.isSymbolicLink() || !scriptsStat.isDirectory())) return null;
	const rawScript = join(resolve(ccDir), 'scripts', 'cursor-proxy.mjs');
	const scriptStat = tryLstat(rawScript);
	if (scriptStat && (scriptStat.isSymbolicLink() || !scriptStat.isFile())) return null;
	const realCc = realpathSync(ccDir);
	const canonicalScript = join(realCc, 'scripts', 'cursor-proxy.mjs');
	const candidates = [canonicalScript];
	if (rawScript !== canonicalScript) {
		candidates.push(rawScript);
	}
	return {realCc, canonicalScript, candidates};
}

function getPsProcessInfo(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform === 'win32') return null;
	try {
		const out = execFileSync('ps', ['-p', String(pid), '-o', 'uid=,state=,command='], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 2000,
		}).trim();
		const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(out);
		if (!match) return null;
		if (match[2].startsWith('Z')) return null;
		return {uid: Number(match[1]), command: match[3]};
	} catch {
		return null;
	}
}

function isVerifiedCursorProxyPid(
	pid,
	ccDir,
	{
		mode = 'serve',
		expectedNonce = null,
		requireNonce = false,
		platform = process.platform,
		isPidAliveImpl = isPidAlive,
		getProcessInfoImpl = getPsProcessInfo,
	} = {},
) {
	if (!isPidAliveImpl(pid) || platform === 'win32') return false;
	let scriptInfo;
	try {
		scriptInfo = getCursorProxyScriptCandidates(ccDir);
	} catch {
		return false;
	}
	if (!scriptInfo) return false;
	const procInfo = getProcessInfoImpl(pid);
	if (!procInfo) return false;
	if (typeof process.getuid === 'function' && procInfo.uid !== process.getuid()) return false;
	return scriptInfo.candidates.some(candidate =>
		matchesCursorProxyCommandLine(procInfo.command, candidate, {mode, expectedNonce, requireNonce}),
	);
}

export function isVerifiedCursorServePid(pid, ccDir, opts = {}) {
	return isVerifiedCursorProxyPid(pid, ccDir, {...opts, mode: 'serve'});
}

function parseCursorProxyLock(text) {
	const line = String(text ?? '').trim();
	const m = /^pid=(\d+)\s+phase=(starting|serving)\s+nonce=([0-9a-f]{32})\s+startedAt=(\S+)$/.exec(line);
	if (!m) return null;
	const pid = Number(m[1]);
	const startedAtMs = Date.parse(m[4]);
	if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(startedAtMs)) return null;
	return {pid, phase: m[2], nonce: m[3], startedAt: m[4], startedAtMs};
}

function findVerifiedCursorServePidsByNonce(ccDir, nonce, {platform = process.platform} = {}) {
	if (platform === 'win32' || typeof nonce !== 'string' || !CURSOR_LOCK_NONCE_RE.test(nonce)) return [];
	let scriptInfo;
	try {
		scriptInfo = getCursorProxyScriptCandidates(ccDir);
	} catch {
		return [];
	}
	if (!scriptInfo) return [];
	const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
	try {
		const out = execFileSync('ps', ['-eo', 'pid=,uid=,command='], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 2000,
		});
		const pids = [];
		for (const rawLine of out.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line) continue;
			const m = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
			if (!m) continue;
			const pid = Number(m[1]);
			const uid = Number(m[2]);
			const cmd = m[3];
			if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
			if (myUid !== null && uid !== myUid) continue;
			if (
				scriptInfo.candidates.some(candidate =>
					matchesCursorProxyCommandLine(cmd, candidate, {mode: 'serve', expectedNonce: nonce, requireNonce: true}),
				)
			) {
				pids.push(pid);
			}
		}
		return pids;
	} catch {
		return [];
	}
}

function sleepAsync(ms) {
	return new Promise(resolveSleep => setTimeout(resolveSleep, ms));
}

async function waitPidExit(pid, timeoutMs, isPidAliveImpl = isPidAlive) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isPidAliveImpl(pid)) return true;
		await sleepAsync(40);
	}
	return !isPidAliveImpl(pid);
}

function requestLoopbackShutdown({port, secret, timeoutMs = 3000}) {
	return new Promise(resolveReq => {
		const payload = JSON.stringify({mode: 'abort', timeoutMs: 5000});
		let settled = false;
		const finish = result => {
			if (settled) return;
			settled = true;
			resolveReq(result);
		};
		const req = http.request(
			{
				hostname: '127.0.0.1',
				family: 4,
				port,
				path: '/control/shutdown',
				method: 'POST',
				headers: {
					host: `127.0.0.1:${port}`,
					authorization: `Bearer ${secret}`,
					accept: 'application/json',
					'content-type': 'application/json',
					'content-length': Buffer.byteLength(payload, 'utf8'),
				},
				timeout: timeoutMs,
			},
			res => {
				res.resume();
				res.on('end', () => {
					const status = res.statusCode ?? 0;
					finish({ok: status >= 200 && status < 300, status});
				});
			},
		);
		req.on('timeout', () => {
			req.destroy();
			finish({ok: false, status: 0, error: 'timeout'});
		});
		req.on('error', err => {
			finish({ok: false, status: 0, error: err?.code ?? err?.message ?? 'request_error'});
		});
		req.write(payload);
		req.end();
	});
}

async function terminateVerifiedCursorPid(
	pid,
	ccDir,
	{
		mode = 'serve',
		expectedNonce = null,
		requireNonce = false,
		label = 'Cursor daemon',
		platform = process.platform,
		isPidAliveImpl = isPidAlive,
		getProcessInfoImpl = getPsProcessInfo,
		killImpl = (targetPid, sig) => process.kill(targetPid, sig),
		termWaitMs = 3000,
		killWaitMs = 1000,
	} = {},
) {
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || !isPidAliveImpl(pid)) return;
	if (platform === 'win32') {
		throw new Error(`cannot verify or stop running ${label} pid ${pid} on Windows`);
	}
	const verifyOpts = {mode, expectedNonce, requireNonce, platform, isPidAliveImpl, getProcessInfoImpl};
	if (!isVerifiedCursorProxyPid(pid, ccDir, verifyOpts)) return;
	try {
		killImpl(pid, 'SIGTERM');
	} catch {
		if (!isPidAliveImpl(pid)) return;
	}
	if (!(await waitPidExit(pid, termWaitMs, isPidAliveImpl)) && isVerifiedCursorProxyPid(pid, ccDir, verifyOpts)) {
		try {
			killImpl(pid, 'SIGKILL');
		} catch (_err) {
			void _err;
		}
		await waitPidExit(pid, killWaitMs, isPidAliveImpl);
	}
	if (isPidAliveImpl(pid) && isVerifiedCursorProxyPid(pid, ccDir, verifyOpts)) {
		throw new Error(`failed to stop running ${label} pid ${pid}`);
	}
}

export async function stopCursorDaemon(ccDir, opts, hooks = {}) {
	if (opts?.dryRun) return;
	const {
		platform = process.platform,
		isPidAliveImpl = isPidAlive,
		getProcessInfoImpl = getPsProcessInfo,
		findServePidsByNonceImpl = findVerifiedCursorServePidsByNonce,
		killImpl = (pid, sig) => process.kill(pid, sig),
		termWaitMs = 3000,
		killWaitMs = 1000,
	} = hooks;

	const proxyJsonPath = assertSafeDestinationPath(ccDir, 'cursor-proxy.json', {allowSubdirs: false, expectDir: false, label: 'cursor-proxy.json'});
	const proxyLockPath = assertSafeDestinationPath(ccDir, 'cursor-proxy.lock', {allowSubdirs: false, expectDir: false, label: 'cursor-proxy.lock'});

	const inspectLock = () => {
		const st = tryLstat(proxyLockPath);
		if (!st) return null;
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new Error(`${proxyLockPath} must be a regular file`);
		}
		if (platform !== 'win32' && typeof process.getuid === 'function' && st.uid !== process.getuid()) {
			return null;
		}
		let raw;
		try {
			raw = readFileSync(proxyLockPath, 'utf8');
		} catch {
			return null;
		}
		const parsed = parseCursorProxyLock(raw);
		if (parsed) return {parsed, dev: st.dev, ino: st.ino};
		const legacyMatch = /\bpid=(\d+)\b/.exec(raw);
		if (legacyMatch) {
			const pid = Number(legacyMatch[1]);
			if (Number.isSafeInteger(pid) && pid > 0) {
				return {parsed: {pid, phase: 'serving', nonce: null, startedAt: null, startedAtMs: null}, dev: st.dev, ino: st.ino};
			}
		}
		return null;
	};

	const initialLock = inspectLock();
	if (initialLock?.parsed?.phase === 'starting') {
		const {pid: startingPid, nonce: startingNonce} = initialLock.parsed;
		const childPids = new Set(findServePidsByNonceImpl(ccDir, startingNonce, {platform}));

		unlinkSafeInCcDir(ccDir, proxyLockPath, {expectedDev: initialLock.dev, expectedIno: initialLock.ino});
		const realCc = realpathSync(ccDir);
		fsyncDirBestEffort(realCc);

		for (const childPid of findServePidsByNonceImpl(ccDir, startingNonce, {platform})) {
			childPids.add(childPid);
		}

		if (isPidAliveImpl(startingPid)) {
			if (platform === 'win32') {
				throw new Error(`cannot verify or stop starting Cursor process pid ${startingPid} on Windows`);
			}
			const isEnsureStarter = isVerifiedCursorProxyPid(startingPid, ccDir, {
				mode: 'ensure',
				platform,
				isPidAliveImpl,
				getProcessInfoImpl,
			});
			const isServeStarter = !isEnsureStarter && isVerifiedCursorProxyPid(startingPid, ccDir, {
				mode: 'serve',
				expectedNonce: startingNonce,
				platform,
				isPidAliveImpl,
				getProcessInfoImpl,
			});
			if (isEnsureStarter || isServeStarter) {
				await terminateVerifiedCursorPid(startingPid, ccDir, {
					mode: isEnsureStarter ? 'ensure' : 'serve',
					expectedNonce: isEnsureStarter ? null : startingNonce,
					requireNonce: false,
					label: 'Cursor starter',
					platform,
					isPidAliveImpl,
					getProcessInfoImpl,
					killImpl,
					termWaitMs,
					killWaitMs,
				});
			}
		}

		for (const childPid of findServePidsByNonceImpl(ccDir, startingNonce, {platform})) {
			childPids.add(childPid);
		}

		for (const childPid of childPids) {
			await terminateVerifiedCursorPid(childPid, ccDir, {
				mode: 'serve',
				expectedNonce: startingNonce,
				requireNonce: true,
				label: 'Cursor starting child daemon',
				platform,
				isPidAliveImpl,
				getProcessInfoImpl,
				killImpl,
				termWaitMs,
				killWaitMs,
			});
		}
	}

	let proxyCfg = null;
	const proxyStat = tryLstat(proxyJsonPath);
	if (proxyStat) {
		assertExactOwnerOnlyFile(proxyJsonPath);
		try {
			const parsed = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
			if (isObj(parsed)) proxyCfg = parsed;
		} catch {
			proxyCfg = null;
		}
	}

	const currentLock = inspectLock();
	const candidatePids = new Set();
	if (Number.isSafeInteger(proxyCfg?.pid) && proxyCfg.pid > 0) candidatePids.add(proxyCfg.pid);
	if (currentLock?.parsed?.pid) candidatePids.add(currentLock.parsed.pid);

	let httpShutdownOk = false;
	if (
		proxyCfg &&
		Number.isInteger(proxyCfg.port) &&
		proxyCfg.port >= 1 &&
		proxyCfg.port <= 65535 &&
		typeof proxyCfg.secret === 'string' &&
		CURSOR_SECRET_RE.test(proxyCfg.secret)
	) {
		const res = await requestLoopbackShutdown({port: proxyCfg.port, secret: proxyCfg.secret, timeoutMs: 3000});
		httpShutdownOk = res.ok;
		if (httpShutdownOk) {
			for (const pid of candidatePids) {
				await waitPidExit(pid, 5000, isPidAliveImpl);
			}
		}
	}

	for (const pid of candidatePids) {
		if (!isPidAliveImpl(pid)) continue;
		if (platform === 'win32') {
			// Windows lacks POSIX ps identity verification: fail closed without clearing pid or deleting state.
			throw new Error(`cannot verify or stop running Cursor daemon pid ${pid} on Windows after HTTP shutdown ${httpShutdownOk ? 'did not exit' : 'failed'}`);
		}
		await terminateVerifiedCursorPid(pid, ccDir, {
			mode: 'serve',
			label: 'Cursor daemon',
			platform,
			isPidAliveImpl,
			getProcessInfoImpl,
			killImpl,
			termWaitMs,
			killWaitMs,
		});
	}
}

export async function removeCursorPack(ccDir, rawManifest, opts, {onPhase, daemonHooks} = {}) {
	if (opts?.scope !== 'global') return false;

	const manifestCursor = isObj(rawManifest?.cursor)
		? rawManifest.cursor
		: rawManifest?.pending === true && isObj(rawManifest?.intended?.cursor)
			? rawManifest.intended.cursor
			: null;
	const manifestOwns = manifestCursor?.providersEntry === CURSOR_ENTRY;
	if (!manifestOwns) return false;

	const allowedFiles = new Set(CURSOR_FILES);
	const filesToRemove = Array.isArray(manifestCursor?.files)
		? manifestCursor.files.filter(f => allowedFiles.has(f))
		: CURSOR_FILES;
	for (const rel of filesToRemove) {
		assertSafeDestinationPath(ccDir, rel, {allowSubdirs: true, label: `cursor file ${rel}`});
	}
	const allowedDirs = new Set(CURSOR_DIRS);
	const dirsToRemove = Array.isArray(manifestCursor?.dirs)
		? manifestCursor.dirs.filter(d => allowedDirs.has(d))
		: CURSOR_DIRS;
	for (const relDir of dirsToRemove) {
		assertSafeDestinationPath(ccDir, relDir, {allowSubdirs: true, expectDir: true, label: `cursor dir ${relDir}`});
	}
	const providersPath = assertSafeDestinationPath(ccDir, 'providers.json', {allowSubdirs: false, expectDir: false, label: 'providers.json'});
	const providersStatPre = tryLstat(providersPath);
	if (providersStatPre && providersStatPre.isFile()) {
		const rawPre = readFileSync(providersPath, 'utf8');
		inspectProvidersAst(rawPre);
	}

	await stopCursorDaemon(ccDir, opts, daemonHooks);
	onPhase?.('after-daemon-stop');

	for (const rel of filesToRemove) {
		const target = assertSafeDestinationPath(ccDir, rel, {allowSubdirs: true, label: `cursor file ${rel}`});
		const st = tryLstat(target);
		if (!st) continue;
		if (opts.dryRun) info(`  remove ${target}`);
		else rmSafeInCcDir(ccDir, target, {recursive: false, force: true});
	}
	onPhase?.('after-cursor-files-removed');

	for (const relDir of dirsToRemove) {
		const dirPath = assertSafeDestinationPath(ccDir, relDir, {allowSubdirs: true, expectDir: true, label: `cursor dir ${relDir}`});
		const st = tryLstat(dirPath);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		if (opts.dryRun) info(`  remove ${dirPath}`);
		else rmSafeInCcDir(ccDir, dirPath, {recursive: true, force: true});
	}
	onPhase?.('after-cursor-dirs-removed');

	if (tryLstat(providersPath)) {
		if (opts.dryRun) {
			const raw = readFileSync(providersPath, 'utf8');
			const edit = removeProviderCursorLossless(raw);
			if (edit.deleteFile) info(`  remove ${providersPath}`);
			else if (edit.changed) info(`  update ${providersPath} (remove provider.cursor)`);
		} else {
			editProvidersJsonCas(ccDir, ({raw, mode}) => {
				if (raw === null) return {action: 'noop'};
				const {cm} = inspectProvidersAst(raw);
				if (!cm) return {action: 'noop'};
				const cur = JSON.parse(raw.slice(cm.valueStart, cm.valueEnd));
				const markerOwns = isObj(cur) && cur.apiKey === CURSOR_API_KEY;
				if (!manifestOwns && !markerOwns) {
					warn('providers.json contains provider.cursor not owned by proflow — preserving it untouched');
					return {action: 'noop'};
				}
				const edit = removeProviderCursorLossless(raw);
				if (edit.deleteFile) return {action: 'delete'};
				if (edit.changed) return {action: 'write', text: edit.text, mode};
				return {action: 'noop'};
			});
		}
	}
	onPhase?.('after-providers-removed');

	reconcileStaleCursorTmpFiles(ccDir, opts);
	pruneEmpty(ccDir, ['mods', 'scripts'], opts.dryRun);
	return true;
}

function validateCursorModuleDir(srcDir) {
	const st = tryLstat(srcDir);
	if (!st || st.isSymbolicLink() || !st.isDirectory()) {
		return `cursor script directory missing or invalid: ${srcDir}`;
	}
	let files;
	try {
		files = listFilesRecursive(srcDir);
	} catch (err) {
		return `cursor script directory invalid: ${err.message}`;
	}
	const actual = files.map(f => f.rel.replace(/\\/g, '/')).sort();
	const expected = [...CURSOR_PROXY_MODULES];
	const actualSet = new Set(actual);
	const expectedSet = new Set(expected);
	const missing = expected.filter(name => !actualSet.has(name));
	const unexpected = actual.filter(name => !expectedSet.has(name));
	if (missing.length > 0 || unexpected.length > 0) {
		const parts = [];
		if (missing.length > 0) parts.push(`missing: ${missing.join(', ')}`);
		if (unexpected.length > 0) parts.push(`unexpected: ${unexpected.join(', ')}`);
		return `cursor script directory ${srcDir} does not match canonical 13-module set (${parts.join('; ')})`;
	}
	return null;
}

function preflightCursor(ccDir, modEntry, opts) {
	const err = msg => ({problems: [msg], state: null});
	if (opts.scope !== 'global') return err('cursor is a global-only mod; run proflow install --global --mod cursor');
	if (!existsSync(modEntry.src)) return err(`cursor mod source is missing: ${modEntry.src}`);
	for (const s of modEntry.scripts) if (!existsSync(s.src)) return err(`cursor script missing: ${s.src}`);
	for (const d of modEntry.scriptDirs) {
		const modErr = validateCursorModuleDir(d.src);
		if (modErr) return err(modErr);
	}

	try {
		assertSafeDestinationPath(ccDir, MANIFEST, {allowSubdirs: false, expectDir: false, label: MANIFEST});
		assertSafeDestinationPath(ccDir, 'mods/cursor.ts', {allowSubdirs: true, expectDir: false, label: 'mods/cursor.ts'});
		assertSafeDestinationPath(ccDir, 'scripts/cursor-proxy.mjs', {allowSubdirs: true, expectDir: false, label: 'scripts/cursor-proxy.mjs'});
		assertSafeDestinationPath(ccDir, 'scripts/cursor-proxy', {allowSubdirs: true, expectDir: true, label: 'scripts/cursor-proxy'});
		for (const moduleFile of CURSOR_PROXY_MODULES) {
			assertSafeDestinationPath(ccDir, `scripts/cursor-proxy/${moduleFile}`, {allowSubdirs: true, expectDir: false, label: `scripts/cursor-proxy/${moduleFile}`});
		}
		assertSafeDestinationPath(ccDir, 'cursor-proxy.json', {allowSubdirs: false, expectDir: false, label: 'cursor-proxy.json'});
		assertSafeDestinationPath(ccDir, 'cursor-proxy.lock', {allowSubdirs: false, expectDir: false, label: 'cursor-proxy.lock'});
		assertSafeDestinationPath(ccDir, 'providers.json', {allowSubdirs: false, expectDir: false, label: 'providers.json'});
		assertSafeDestinationPath(ccDir, PROVIDERS_LOCK, {allowSubdirs: false, expectDir: false, label: PROVIDERS_LOCK});
	} catch (e) {
		return err(e.message);
	}

	let prev = null;
	const manifestFile = join(ccDir, MANIFEST);
	if (tryLstat(manifestFile)) {
		try { prev = JSON.parse(readFileSync(manifestFile, 'utf8')); }
		catch { return err(`${manifestFile} contains malformed JSON`); }
	}
	const manifestOwns =
		prev?.cursor?.providersEntry === CURSOR_ENTRY ||
		(prev?.pending === true && prev?.intended?.cursor?.providersEntry === CURSOR_ENTRY);

	const proxyJsonPath = join(ccDir, 'cursor-proxy.json');
	let proxyExists = false;
	let proxyConfig;
	if (tryLstat(proxyJsonPath)) {
		try {
			assertExactOwnerOnlyFile(proxyJsonPath);
		} catch (e) {
			return err(e.message);
		}
		try { proxyConfig = JSON.parse(readFileSync(proxyJsonPath, 'utf8')); }
		catch { return err(`${proxyJsonPath} contains malformed JSON`); }
		if (!isObj(proxyConfig)) return err(`${proxyJsonPath} must be a JSON object`);
		if (proxyConfig.schemaVersion !== 1) return err(`unsupported cursor-proxy.json schemaVersion (${proxyConfig.schemaVersion})`);
		if (!Number.isInteger(proxyConfig.port) || proxyConfig.port < 1 || proxyConfig.port > 65535) return err(`${proxyJsonPath} has an invalid port`);
		if (typeof proxyConfig.secret !== 'string' || !CURSOR_SECRET_RE.test(proxyConfig.secret)) return err(`${proxyJsonPath} has an invalid secret`);
		if (proxyConfig.pid !== null && (!Number.isSafeInteger(proxyConfig.pid) || proxyConfig.pid <= 0)) return err(`${proxyJsonPath} has an invalid pid`);
		if (proxyConfig.startedAt !== null && typeof proxyConfig.startedAt !== 'string') return err(`${proxyJsonPath} has an invalid startedAt`);
		if (proxyConfig.idleTimeoutMs !== undefined && (!Number.isSafeInteger(proxyConfig.idleTimeoutMs) || proxyConfig.idleTimeoutMs <= 0)) {
			return err(`${proxyJsonPath} has an invalid idleTimeoutMs`);
		}
		proxyExists = true;
	} else {
		const secret = randomBytes(32).toString('hex');
		proxyConfig = {schemaVersion: 1, port: CURSOR_PORT, pid: null, secret, startedAt: null, idleTimeoutMs: CURSOR_IDLE_MS};
	}

	const providersPath = join(ccDir, 'providers.json');
	let providersRaw = null;
	let providersMode = 0o600;
	let existingModels = {};
	let markerOwns = false;
	if (tryLstat(providersPath)) {
		const st = lstatSync(providersPath);
		if (!st.isFile()) return err(`${providersPath} must be a regular file`);
		if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return err(`${providersPath} is not owned by the current user`);
		if ((st.mode & 0o022) !== 0) return err(`${providersPath} is group or world writable`);
		providersMode = st.mode & 0o777;
		providersRaw = readFileSync(providersPath, 'utf8');
		let parsed;
		let astInfo;
		try {
			parsed = JSON.parse(providersRaw);
			astInfo = inspectProvidersAst(providersRaw);
		} catch (e) {
			return err(`${providersPath} is invalid: ${e.message}`);
		}
		if (!isObj(parsed)) return err(`${providersPath} root must be a JSON object`);
		if (parsed.provider !== undefined && !isObj(parsed.provider)) return err(`${providersPath} "provider" must be an object`);
		if (astInfo.cm) {
			const cur = JSON.parse(providersRaw.slice(astInfo.cm.valueStart, astInfo.cm.valueEnd));
			markerOwns = isObj(cur) && cur.apiKey === CURSOR_API_KEY;
			if (!manifestOwns && !markerOwns) {
				return err('providers.json already contains provider.cursor that is not owned by proflow; rename or remove that entry, then retry');
			}
			if (isObj(cur) && isObj(cur.models)) existingModels = cur.models;
		}
	}

	if (!manifestOwns && !markerOwns) {
		for (const target of [modEntry.dest, ...modEntry.scripts.map(s => s.dest), ...modEntry.scriptDirs.map(d => d.dest)]) {
			if (tryLstat(target)) return err(`${target} already exists and is not owned by proflow`);
		}
	}

	const providerEntry = {
		name: 'Cursor',
		api: 'anthropic-messages',
		baseURL: `http://127.0.0.1:${proxyConfig.port}`,
		apiKey: CURSOR_API_KEY,
		models: existingModels,
	};
	try { upsertProviderCursorLossless(providersRaw, providerEntry); }
	catch (e) { return err(`failed to plan providers.json update: ${e.message}`); }

	return {
		problems: [],
		state: {
			proxyJsonPath,
			proxyExists,
			proxyConfig,
			providersPath,
			providersMode,
			providerEntry,
			hadPriorOwnership: manifestOwns || markerOwns,
			ownership: {files: [...CURSOR_FILES], dirs: [...CURSOR_DIRS], providersEntry: CURSOR_ENTRY},
		},
	};
}

// ── Manifest ──────────────────────────────────────────────────────────────────

function readManifest(ccDir) {
	try {
		const file = join(ccDir, MANIFEST);
		const st = tryLstat(file);
		if (!st || st.isSymbolicLink() || !st.isFile()) return null;
		return JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return null;
	}
}

// ── Planning ──────────────────────────────────────────────────────────────────

export function buildPlan(opts, selection) {
	const ccDir = scopeDir(opts);
	const content = findPackage('proflow', 'commands');
	const plan = {ccDir, content, packs: selection, steps: [], problems: []};
	if (!content) {
		plan.problems.push('the proflow content package was not found next to the installer');
		return plan;
	}

	plan.steps.push({key: 'commands', title: 'commands', src: join(content, 'commands'), dest: join(ccDir, 'commands'), kind: 'files', ext: '.md', label: 'command'});
	plan.steps.push({key: 'skills', title: 'skills', src: join(content, 'skills'), dest: join(ccDir, 'skills'), kind: 'dirs', label: 'skill'});
	plan.steps.push({key: 'references', title: 'references', src: join(content, 'references'), dest: join(ccDir, 'references'), kind: 'files', ext: '.md', label: 'reference'});
	plan.steps.push({key: 'agents', title: 'agents', src: join(content, 'agents'), dest: join(ccDir, 'agents'), kind: 'files', ext: '.md', label: 'agent'});
	plan.steps.push({key: 'docs', title: 'docs', src: join(content, 'docs'), dest: join(ccDir, 'docs'), kind: 'files', ext: '.md', label: 'doc'});
	plan.steps.push({key: 'mod', title: 'harness mod', src: join(content, 'mods'), dest: join(ccDir, 'mods'), kind: 'files', ext: '.ts', label: 'mod'});

	if (selection.magento2) {
		const m2 = findPackage('magento2', 'skills');
		if (!m2) plan.problems.push('the magento2 pack was not found next to the installer');
		else plan.magento2 = {dir: m2, ccDir};
	}

	if (selection.deepstack) {
		const deepstack = findPackage('deepstack', 'mods/deepstack.ts');
		if (!deepstack) plan.problems.push('the deepstack pack was not found next to the installer');
		else plan.deepstack = {dir: deepstack, ccDir};
	}

	for (const name of selection.mods) {
		const spec = MODS[name];
		if (!spec) {
			plan.problems.push(`unknown mod "${name}"`);
			continue;
		}
		if (spec.globalOnly && opts.scope !== 'global') {
			plan.problems.push(`${name} is a global-only mod; run proflow install --global --mod ${name}`);
			continue;
		}
		const mod = findPackage(spec.pkg, 'mods');
		if (!mod) {
			plan.problems.push(`mod "${name}" was not found next to the installer`);
			continue;
		}
		const modEntry = {
			name,
			src: join(mod, spec.file),
			dest: join(ccDir, 'mods', basename(spec.file)),
			scripts: (spec.scripts ?? []).map(rel => ({rel, src: join(mod, rel), dest: join(ccDir, rel)})),
			scriptDirs: (spec.scriptDirs ?? []).map(rel => ({rel, src: join(mod, rel), dest: join(ccDir, rel)})),
		};
		(plan.modFiles ??= []).push(modEntry);
		if (name === 'cursor') {
			const pre = preflightCursor(ccDir, modEntry, opts);
			plan.problems.push(...pre.problems);
			if (pre.state) plan.cursor = pre.state;
		}
	}

	// The profile launcher is a separate published package with its own `bin`
	// (`@ultra-cmd/cmd-profiles`). It is deliberately NOT installed or linked by this installer: doing so
	// would be a global side effect from a project-scoped command. A host that provisions people
	// installs it explicitly — see packages/cmd-profiles/docs/README.md.

	plan.config = join(content, CONFIG_NAMES[1]);
	return plan;
}

// ── Applying ──────────────────────────────────────────────────────────────────

function copyFileInto(src, dest, dryRun) {
	if (dryRun) return;
	mkdirSync(dirname(dest), {recursive: true});
	cpSync(src, dest, {force: true});
}

function copyDirInto(src, dest, dryRun) {
	if (dryRun) return;
	rmSync(dest, {recursive: true, force: true});
	cpSync(src, dest, {recursive: true, force: true});
}

/** Place every entry of `step.src` into `step.dest`, skipping foreign collisions. */
function placeStep(step, {dryRun, force, owned}) {
	if (!existsSync(step.src)) return {placed: [], entries: [], skipped: []};
	const placed = [];
	const entries = [];
	const skipped = [];
	for (const name of readdirSync(step.src).sort()) {
		if (step.ext && !name.endsWith(step.ext)) continue;
		const bare = name.replace(/\.md$/, '').replace(/\.ts$/, '');
		if (step.kind === 'dirs' && !existsSync(join(step.src, name, 'SKILL.md'))) continue;
		const dest = join(step.dest, name);
		const mine = owned.has(bare) || owned.has(name);
		if (existsSync(dest) && !mine && !force) {
			skipped.push(name);
			continue;
		}
		if (step.kind === 'dirs') copyDirInto(join(step.src, name), dest, dryRun);
		else copyFileInto(join(step.src, name), dest, dryRun);
		placed.push(bare);
		entries.push(name);
	}
	return {placed, entries, skipped};
}

function mergeHookEntry(file, event, entry, dryRun) {
	let settings = {};
	if (existsSync(file)) {
		try {
			settings = JSON.parse(readFileSync(file, 'utf8'));
		} catch {
			warn(`could not parse ${file} — leaving it untouched`);
			return false;
		}
	}
	settings.hooks = settings.hooks ?? {};
	settings.hooks[event] = settings.hooks[event] ?? [];
	const command = entry.hooks[0].command;
	const already = settings.hooks[event].some(group => (group.hooks ?? []).some(h => h.command === command));
	if (!already) settings.hooks[event].push(entry);
	if (!dryRun) writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
	return true;
}

/** Drop a settings.json that only exists because this install created it (now `{}`). */
function removeEmptySettings(file, dryRun) {
	if (dryRun || !existsSync(file)) return;
	try {
		if (Object.keys(JSON.parse(readFileSync(file, 'utf8'))).length === 0) rmSync(file, {force: true});
	} catch {
		// An unparseable file is never ours to delete.
	}
}

function removeHookEntries(file, commands, dryRun) {
	if (!existsSync(file)) return;
	let settings;
	try {
		settings = JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return;
	}
	if (!settings.hooks) return;
	for (const event of Object.keys(settings.hooks)) {
		settings.hooks[event] = settings.hooks[event].filter(
			group => !(group.hooks ?? []).some(h => commands.includes(h.command)),
		);
		if (settings.hooks[event].length === 0) delete settings.hooks[event];
	}
	if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
	if (!dryRun) writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
}

export function applyPlan(plan, opts, {onStep, onPhase} = {}) {
	const prev = readManifest(plan.ccDir);
	const owned = {
		skills: new Set([...(prev?.skills ?? []), ...(prev?.magento2?.skills ?? []), ...(prev?.deepstack?.skills ?? [])]),
		agents: new Set([...(prev?.agents ?? []), ...(prev?.magento2?.agents ?? []), ...(prev?.deepstack?.agents ?? [])]),
		commands: new Set([...(prev?.commands ?? []), ...(prev?.magento2?.commands ?? [])]),
		references: new Set(prev?.references ?? []),
		docs: new Set([...(prev?.docs ?? []), ...(prev?.deepstack?.docs ?? [])]),
		mod: new Set(prev?.mods ?? []),
	};
	const result = {skills: [], agents: [], commands: [], references: [], docs: [], mods: [], magento2: null, deepstack: null, config: null, skipped: [], scripts: []};

	// Phase 1: a record exists before any content does, so an interrupted install leaves something
	// that says so rather than content nothing describes. The lists are the *intended* names — the
	// source after the same filters placeStep applies — and `pending` is why the uninstall may not
	// trust them: a foreign collision that placeStep would have skipped must not be removed on the
	// strength of an intent. The overwrite at the end replaces this with what was actually placed.
	if (!opts.dryRun) {
		const intended = {skills: [], agents: [], commands: [], references: [], docs: [], mods: []};
		for (const step of plan.steps) {
			if (!existsSync(step.src)) continue;
			const names = readdirSync(step.src)
				.sort()
				.filter(name => (!step.ext || name.endsWith(step.ext)) && (step.kind !== 'dirs' || existsSync(join(step.src, name, 'SKILL.md'))));
			// docs and mods keep their extension in the manifest — the uninstall deletes exact files.
			if (step.key === 'docs') intended.docs = names;
			else if (step.key === 'mod') intended.mods = names;
			else if (intended[step.key]) intended[step.key] = names.map(name => name.replace(/\.md$/, ''));
		}
		if (plan.cursor) intended.cursor = plan.cursor.ownership;
		if (plan.cursor) {
			assertSafeDestinationPath(plan.ccDir, MANIFEST, {allowSubdirs: false, expectDir: false, label: MANIFEST});
			reconcileStaleCursorTmpFiles(plan.ccDir, opts);
		}
		mkdirSafeInCcDir(plan.ccDir, plan.ccDir);
		writeFileAtomic(
			join(plan.ccDir, MANIFEST),
			`${JSON.stringify({name: 'proflow', version: VERSION, scope: opts.scope, pending: true, intended}, null, 2)}\n`,
			0o644,
			{ccDir: plan.ccDir},
		);
		onPhase?.('after-pending-manifest');
	}

	for (const step of plan.steps) {
		onStep?.(step.title);
		const ownedSet = owned[step.key] ?? new Set();
		const {placed, entries, skipped} = placeStep(step, {dryRun: opts.dryRun, force: opts.force, owned: ownedSet});
		result.skipped.push(...skipped);
		if (step.key === 'skills') result.skills = placed;
		else if (step.key === 'agents') result.agents = placed;
		else if (step.key === 'commands') result.commands = placed;
		else if (step.key === 'references') result.references = placed;
		else if (step.key === 'docs') result.docs = entries;
		// Mods are recorded with their extension: uninstall deletes the exact file.
		else if (step.key === 'mod') result.mods = entries;
	}

	// The holiday calendar: the script ships into the home scope and runs best-effort.
	const skipHolidays = opts.noHolidays || process.env.PROFLOW_HOLIDAYS === 'off';
	if (opts.dryRun || skipHolidays) {
		if (opts.dryRun) {
			onStep?.('holidays');
			process.stdout.write('holidays: skipped — dry run\n');
		}
	} else {
		onStep?.('holidays');
		const home = homedir();
		const script = join(home, '.commandcode', 'scripts', 'holidays.mjs');
		try {
			mkdirSync(dirname(script), {recursive: true});
			copyFileSync(join(SELF_DIR, 'holidays.mjs'), script);
			process.stdout.write(
				execFileSync(process.execPath, [script, '--out', join(home, '.commandcode', 'holidays-cn.json')], {
					encoding: 'utf8',
					timeout: 5000,
				}),
			);
			result.scripts = [basename(script)];
		} catch (error) {
			process.stdout.write(`holidays: skipped — ${error?.code ?? 'the script did not run'}\n`);
		}
	}

	// Rates are machine-local, so they are generated by the standalone script in
	// this directory — run as a child process, never imported. Best effort: the
	// footer reads the registry live when it cannot be written.
	if (!opts.dryRun) {
		onStep?.('rates');
		try {
			process.stdout.write(execFileSync(process.execPath, [join(dirname(realpathSync(fileURLToPath(import.meta.url))), 'rates.mjs')], {encoding: 'utf8'}));
		} catch (error) {
			process.stdout.write(`rates: skipped — ${error?.message ?? 'no message'}`
				+ `\n          code=${error?.code} status=${error?.status} stderr=${String(error?.stderr ?? '').trim().split('\n')[0] || 'none'}`
				+ `\n          url=${import.meta.url}`
				+ `\n          resolved=${join(dirname(realpathSync(fileURLToPath(import.meta.url))), 'rates.mjs')} exists=${existsSync(join(dirname(realpathSync(fileURLToPath(import.meta.url))), 'rates.mjs'))}\n`);
			process.stdout.write('          the footer reads the registry live in the meantime\n');
		}
	}

	if (plan.magento2) {
		const {dir, ccDir} = plan.magento2;
		const m2 = {skills: [], commands: [], agents: [], hooks: []};
		const sub = [
			{key: 'skills', src: join(dir, 'skills'), dest: join(ccDir, 'skills'), kind: 'dirs', label: 'skill'},
			{key: 'commands', src: join(dir, 'commands'), dest: join(ccDir, 'commands'), kind: 'files', ext: '.md', label: 'command'},
			{key: 'agents', src: join(dir, 'agents'), dest: join(ccDir, 'agents'), kind: 'files', ext: '.md', label: 'agent'},
		];
		for (const step of sub) {
			onStep?.(`magento2 ${step.key}`);
			const {placed} = placeStep(step, {dryRun: opts.dryRun, force: opts.force, owned: owned[step.key]});
			m2[step.key] = placed;
		}
		if (opts.hooks !== false) {
			onStep?.('magento2 hooks');
			const src = join(dir, 'hooks');
			if (existsSync(src)) {
				const destDir = join(ccDir, 'hooks', 'm2');
				for (const file of readdirSync(src).filter(f => f.endsWith('.sh'))) {
					copyFileInto(join(src, file), join(destDir, file), opts.dryRun);
				}
				const guard =
					opts.scope === 'global'
						? join(destDir, 'guard-docs-path.sh')
						: './.commandcode/hooks/m2/guard-docs-path.sh';
				const command = `bash ${guard}`;
				mergeHookEntry(join(ccDir, 'settings.json'), 'PreToolUse', {matcher: 'write|edit', hooks: [{type: 'command', command, timeout: 10}]}, opts.dryRun);
				m2.hooks = [command];
			}
		}
		result.magento2 = m2;
	}

	if (plan.deepstack) {
		const {dir, ccDir: targetCc} = plan.deepstack;
		const deepstack = {skills: [], agents: [], docs: []};
		const sub = [
			{key: 'skills', src: join(dir, 'skills'), dest: join(targetCc, 'skills'), kind: 'dirs', label: 'skill'},
			{key: 'agents', src: join(dir, 'agents'), dest: join(targetCc, 'agents'), kind: 'files', ext: '.md', label: 'agent'},
		];
		for (const step of sub) {
			onStep?.(`deepstack ${step.key}`);
			const {placed} = placeStep(step, {dryRun: opts.dryRun, force: opts.force, owned: owned[step.key]});
			deepstack[step.key] = placed;
		}
		const guideSrc = join(dir, 'docs', 'guide');
		if (existsSync(guideSrc)) {
			onStep?.('deepstack docs');
			const guideDest = join(targetCc, 'docs', 'deepstack');
			const mine = owned.docs?.has('deepstack');
			if (existsSync(guideDest) && !mine && !opts.force) {
				result.skipped.push('docs/deepstack');
			} else {
				copyDirInto(guideSrc, guideDest, opts.dryRun);
				deepstack.docs = ['deepstack'];
			}
		}
		onStep?.('deepstack mod');
		const modName = 'deepstack.ts';
		const modSrc = join(dir, 'mods', modName);
		const modDest = join(targetCc, 'mods', modName);
		if (existsSync(modDest) && !owned.mod?.has(modName) && !opts.force) {
			result.skipped.push(modName);
		} else {
			if (!opts.dryRun) copyFileAtomic(modSrc, modDest, 0o644, {ccDir: targetCc});
			if (!result.mods.includes(modName)) result.mods.push(modName);
		}
		result.deepstack = deepstack;
	}

	for (const file of plan.modFiles ?? []) {
		onStep?.(`mod ${file.name}`);
		const isCursor = file.name === 'cursor';
		if (!opts.dryRun) {
			if (isCursor) assertSafeDestinationPath(plan.ccDir, `mods/${basename(file.dest)}`, {allowSubdirs: true, expectDir: false});
			copyFileAtomic(file.src, file.dest, 0o644, {ccDir: plan.ccDir, ...(isCursor ? {tmpPrefix: '.cursor-mod-'} : {})});
		}
		result.mods.push(basename(file.dest));
		for (const script of file.scripts ?? []) {
			if (!opts.dryRun) {
				if (isCursor) assertSafeDestinationPath(plan.ccDir, script.rel, {allowSubdirs: true, expectDir: false});
				copyFileAtomic(script.src, script.dest, 0o644, {ccDir: plan.ccDir, ...(isCursor ? {tmpPrefix: '.cursor-script-'} : {})});
			}
			const scriptName = basename(script.dest);
			if (!result.scripts.includes(scriptName)) result.scripts.push(scriptName);
		}
		for (const dir of file.scriptDirs ?? []) {
			if (opts.dryRun) continue;
			if (isCursor) assertSafeDestinationPath(plan.ccDir, dir.rel, {allowSubdirs: true, expectDir: true});
			mkdirSafeInCcDir(plan.ccDir, dir.dest, 0o755);
			const files = listFilesRecursive(dir.src);
			for (const item of files) {
				const targetRel = join(dir.rel, item.rel);
				const target = isCursor
					? assertSafeDestinationPath(plan.ccDir, targetRel, {allowSubdirs: true, expectDir: false})
					: join(dir.dest, item.rel);
				mkdirSafeInCcDir(plan.ccDir, dirname(target), 0o755);
				copyFileAtomic(item.src, target, 0o644, {ccDir: plan.ccDir, ...(isCursor ? {tmpPrefix: '.cursor-mod-'} : {})});
			}
			for (const item of files) {
				const target = join(dir.dest, item.rel);
				if (!existsSync(target) || !readFileSync(target).equals(readFileSync(item.src))) {
					throw new Error(`verification failed for copied module: ${target}`);
				}
			}
		}
		if (!opts.dryRun && isCursor) {
			for (const pair of [[file.src, file.dest], ...(file.scripts ?? []).map(s => [s.src, s.dest])]) {
				if (!existsSync(pair[1]) || !readFileSync(pair[1]).equals(readFileSync(pair[0]))) {
					throw new Error(`verification failed for copied file: ${pair[1]}`);
				}
			}
			onPhase?.('after-cursor-files');
		}
	}

	if (plan.cursor && !opts.dryRun) {
		onStep?.('cursor provider');
		assertSafeDestinationPath(plan.ccDir, 'cursor-proxy.json', {allowSubdirs: false, expectDir: false});
		if (!plan.cursor.proxyExists) {
			writeFileAtomic(
				plan.cursor.proxyJsonPath,
				`${JSON.stringify(plan.cursor.proxyConfig, null, 2)}\n`,
				0o600,
				{
					ccDir: plan.ccDir,
					tmpPrefix: '.cursor-proxy.json.',
					...(opts.platform !== undefined ? {platform: opts.platform} : {}),
					...(opts.applyWindowsAcl !== undefined ? {applyWindowsAcl: opts.applyWindowsAcl} : {}),
					...(opts.checkWindowsAcl !== undefined ? {checkWindowsAcl: opts.checkWindowsAcl} : {}),
				},
			);
		}
		onPhase?.('after-proxy-json');
		editProvidersJsonCas(plan.ccDir, ({raw, mode}) => {
			let liveModels = plan.cursor.providerEntry.models ?? {};
			if (raw !== null) {
				const astInfo = inspectProvidersAst(raw);
				if (astInfo.cm) {
					const cur = JSON.parse(raw.slice(astInfo.cm.valueStart, astInfo.cm.valueEnd));
					const markerOwns = isObj(cur) && cur.apiKey === CURSOR_API_KEY;
					if (!plan.cursor.hadPriorOwnership && !markerOwns) {
						throw new Error('providers.json already contains provider.cursor that is not owned by proflow; rename or remove that entry, then retry');
					}
					if (isObj(cur) && isObj(cur.models)) liveModels = cur.models;
				}
			}
			const nextEntry = {...plan.cursor.providerEntry, models: liveModels};
			const nextRaw = upsertProviderCursorLossless(raw, nextEntry);
			if (raw !== null && nextRaw === raw) return {action: 'noop'};
			return {action: 'write', text: nextRaw, mode: raw === null ? plan.cursor.providersMode : mode};
		});
		onPhase?.('after-providers-json');
	}

	// The guard config template is written only when the scope has no config yet.
	if (existsSync(plan.config) && !CONFIG_NAMES.some(name => existsSync(join(plan.ccDir, name)))) {
		onStep?.(CONFIG_NAMES[1]);
		copyFileInto(plan.config, join(plan.ccDir, CONFIG_NAMES[1]), opts.dryRun);
		result.config = CONFIG_NAMES[1];
	}

	if (!opts.dryRun) {
		writeFileAtomic(
			join(plan.ccDir, MANIFEST),
			`${JSON.stringify(
				{
					name: 'proflow',
					version: VERSION,
					scope: opts.scope,
					installedAt: new Date().toISOString(),
					packs: {magento2: Boolean(result.magento2), deepstack: Boolean(result.deepstack), mods: (plan.modFiles ?? []).map(f => f.name)},
					skills: result.skills,
					agents: result.agents,
					commands: result.commands,
					references: result.references,
					docs: result.docs,
					mods: result.mods,
					scripts: result.scripts,
					magento2: result.magento2,
					deepstack: result.deepstack,
					config: result.config,
					...(plan.cursor ? {cursor: plan.cursor.ownership} : {}),
				},
				null,
				2,
			)}\n`,
			0o644,
			{ccDir: plan.ccDir},
		);
	}
	return result;
}

// ── Commands ──────────────────────────────────────────────────────────────────

async function install(opts, selection) {
	const blockedMod = findGlobalOnlyConflict(opts, selection.mods);
	if (blockedMod) {
		fail(`${blockedMod} is a global-only mod; run proflow install --global --mod ${blockedMod}`);
		return;
	}
	const plan = buildPlan(opts, selection);
	if (plan.problems.length > 0) {
		for (const problem of plan.problems) fail(problem);
		return;
	}
	try {
		for (const name of await removeObserved(scopeDir(opts), selection, opts)) info(`  remove ${name}`);
	} catch (err) {
		fail(err.message);
		return;
	}
	const where = scopeLabel(opts, plan.ccDir);
	info(`${opts.dryRun ? 'Planning' : 'Installing'} proflow ${VERSION} (${opts.scope}) → ${where}`);
	info(`${A.dim}payload ${plan.content}${A.reset}`);
	let result;
	try {
		result = applyPlan(plan, opts, {onStep: title => info(`  ${title}`)});
	} catch (err) {
		fail(err.message);
		return;
	}
	for (const name of result.skipped) warn(`${name} already exists and was not installed by proflow — skipping (use --force)`);
	info('');
	if (opts.dryRun) return info(`${A.yellow}Dry run — nothing written.${A.reset}`);
	ok(`proflow ${VERSION} installed in ${where}`);
	info(`  commands   ${result.commands.length} · skills ${result.skills.length} · references ${result.references.length} · agents ${result.agents.length}`);
	if (result.magento2) info(`  magento2   ${result.magento2.skills.length} skills · ${result.magento2.commands.length} commands · ${result.magento2.agents.length} agents`);
	if (result.deepstack) info(`  deepstack  ${result.deepstack.skills.length} skills · ${result.deepstack.agents.length} agents${result.deepstack.docs.length ? ' · guide' : ''}`);
	if (result.mods.length) info(`  mods       ${result.mods.join(', ')}`);
	info(`\nNext: restart Command Code (or run /reload).`);
}

async function uninstall(opts) {
	const ccDir = scopeDir(opts);
	const manifestFile = join(ccDir, MANIFEST);
	const manifestStat = tryLstat(manifestFile);
	if (manifestStat?.isSymbolicLink()) {
		fail(`refusing symlinked manifest: ${manifestFile}`);
		return;
	}

	const rawManifest = readManifest(ccDir);
	if (rawManifest) {
		try {
			validateManifestForUninstall(ccDir, rawManifest);
		} catch (err) {
			fail(`unsafe manifest in ${manifestFile}: ${err.message}`);
			return;
		}
	}

	let manifest = rawManifest;
	// With no manifest — or one recording an install that never finished — ownership falls back to the
	// names the payload carries: what proflow would have placed in this scope. Without that fallback an
	// interrupted install is unreachable from the wizard, and no user should have to know a flag to
	// uninstall what the tool itself just detected. Removals are printed below, so a collision with
	// someone else's file shows up rather than being silent.
	if (!manifest || manifest.pending) {
		const content = findPackage('proflow', 'commands');
		if (!content) return warn(`proflow is not installed in ${ccDir}`);
		const names = dir => {
			const src = join(content, dir);
			return existsSync(src)
				? readdirSync(src).filter(n => n.endsWith('.md') || n.endsWith('.ts') || existsSync(join(src, n, 'SKILL.md')))
				: [];
		};
		const bare = dir => names(dir).map(n => n.replace(/\.md$/, ''));
		manifest = {
			scope: opts.scope,
			commands: bare('commands'),
			references: bare('references'),
			skills: names('skills'),
			agents: bare('agents'),
			docs: names('docs'),
			mods: names('mods'),
		};
	}

	try {
		validateManifestForUninstall(ccDir, manifest);
	} catch (err) {
		fail(`unsafe uninstall target in ${ccDir}: ${err.message}`);
		return;
	}

	if (opts.scope === 'global') {
		try {
			await removeCursorPack(ccDir, rawManifest, opts);
			reconcileStaleCursorTmpFiles(ccDir, opts);
		} catch (err) {
			fail(err.message);
			return;
		}
		for (const name of [...(manifest.scripts ?? []), 'holidays.mjs']) {
			try {
				const scriptTarget = assertSafeDestinationPath(ccDir, join('scripts', name), {allowSubdirs: true, label: 'script'});
				if (!opts.dryRun) rmSafeInCcDir(ccDir, scriptTarget, {recursive: false, force: true});
			} catch {
				// already gone
			}
		}
		try {
			const holidayTarget = assertSafeDestinationPath(ccDir, 'holidays-cn.json', {allowSubdirs: false, label: 'holidays-cn.json'});
			if (!opts.dryRun) rmSafeInCcDir(ccDir, holidayTarget, {recursive: false, force: true});
		} catch {
			// nothing to remove
		}
	}

	try {
		const ratesTarget = assertSafeDestinationPath(ccDir, 'rates.json', {allowSubdirs: false, label: 'rates.json'});
		if (!opts.dryRun) rmSafeInCcDir(ccDir, ratesTarget, {recursive: false, force: true});
	} catch (_err) {
		void _err;
	}

	const removeRel = rel => {
		const target = assertSafeDestinationPath(ccDir, rel, {allowSubdirs: true, label: rel});
		if (opts.dryRun) return info(`  remove ${target}`);
		rmSafeInCcDir(ccDir, target, {recursive: true, force: true});
	};
	for (const name of manifest.commands ?? []) removeRel(join('commands', `${name}.md`));
	for (const name of manifest.references ?? []) removeRel(join('references', `${name}.md`));
	for (const name of manifest.skills ?? []) removeRel(join('skills', name));
	for (const name of manifest.agents ?? []) removeRel(join('agents', `${name}.md`));
	for (const name of manifest.mods ?? []) removeRel(join('mods', name));
	for (const name of manifest.docs ?? ['agents.md']) removeRel(join('docs', name));
	const m2 = manifest.magento2;
	if (m2) {
		for (const name of m2.skills ?? []) removeRel(join('skills', name));
		for (const name of m2.commands ?? []) removeRel(join('commands', `${name}.md`));
		for (const name of m2.agents ?? []) removeRel(join('agents', `${name}.md`));
		const settingsFile = assertSafeDestinationPath(ccDir, 'settings.json', {allowSubdirs: false, label: 'settings.json'});
		removeHookEntries(settingsFile, m2.hooks ?? [], opts.dryRun);
		removeEmptySettings(settingsFile, opts.dryRun);
		removeRel(join('hooks', 'm2'));
	}
	const ds = manifest.deepstack;
	if (ds) {
		for (const name of ds.skills ?? []) removeRel(join('skills', name));
		for (const name of ds.agents ?? []) removeRel(join('agents', `${name}.md`));
		for (const name of ds.docs ?? []) removeRel(join('docs', name));
	}
	if (manifest.config) removeRel(manifest.config);
	if (!opts.dryRun) {
		const safeManifest = assertSafeDestinationPath(ccDir, MANIFEST, {allowSubdirs: false, label: MANIFEST});
		rmSafeInCcDir(ccDir, safeManifest, {recursive: false, force: true});
	}
	pruneEmpty(ccDir, ['commands', 'references', 'docs', 'skills', 'agents', 'mods', 'scripts', 'hooks'], opts.dryRun);
	ok(`proflow uninstalled from ${ccDir}`);
}

function pruneEmpty(ccDir, dirs, dryRun) {
	if (dryRun) return;
	const ccStat = tryLstat(ccDir);
	if (!ccStat || ccStat.isSymbolicLink() || !ccStat.isDirectory()) return;
	const realCc = realpathSync(ccDir);
	for (const dir of dirs) {
		const path = join(ccDir, dir);
		try {
			const st = tryLstat(path);
			if (st && !st.isSymbolicLink() && st.isDirectory()) {
				const realDir = realpathSync(path);
				if (isWithinRealDir(realCc, realDir) && readdirSync(realDir).length === 0) {
					rmSafeInCcDir(ccDir, path, {recursive: true, force: true});
				}
			}
		} catch {
			// best effort
		}
	}
}

function status(opts) {
	const ccDir = scopeDir(opts);
	const manifest = readManifest(ccDir);
	if (!manifest) return info(`proflow: not installed in ${ccDir}`);
	info(`proflow ${manifest.version} (${manifest.scope}) in ${ccDir}`);
	info(`  commands   ${manifest.commands?.length ?? 0}`);
	info(`  skills     ${manifest.skills?.length ?? 0}`);
	info(`  references ${manifest.references?.length ?? 0}`);
	info(`  agents     ${manifest.agents?.length ?? 0}`);
	info(`  mods       ${(manifest.mods ?? []).join(', ') || '(none)'}`);
	if (manifest.magento2) {
		info(`  magento2   ${manifest.magento2.skills?.length ?? 0} skills · ${manifest.magento2.commands?.length ?? 0} commands · ${manifest.magento2.agents?.length ?? 0} agents`);
	}
	if (manifest.deepstack) {
		info(`  deepstack  ${manifest.deepstack.skills?.length ?? 0} skills · ${manifest.deepstack.agents?.length ?? 0} agents${manifest.deepstack.docs?.length ? ' · guide' : ''}`);
	}
	info(`  since      ${manifest.installedAt}`);
}

// ── CLI bootstrap ─────────────────────────────────────────────────────────────

function onPath(command) {
	const finder = process.platform === 'win32' ? 'where' : 'which';
	try {
		return spawnSync(finder, [command], {stdio: 'ignore'}).status === 0;
	} catch {
		return false;
	}
}

function cliInstaller(name) {
	const table = CLI_INSTALLERS[process.platform] ?? CLI_INSTALLERS.linux;
	return (table[name] ?? null) || (name === 'codegraph' ? ['npm', ['i', '-g', '@colbymchenry/codegraph']] : null);
}

function tryInstallCli(name) {
	const entry = cliInstaller(name);
	if (!entry) return false;
	const [command, args] = entry;
	info(`  ${command} ${args.join(' ')}`);
	return spawnSync(command, args, {stdio: 'inherit'}).status === 0;
}

// ── Wizard ────────────────────────────────────────────────────────────────────

async function wizard(opts) {
	const p = await import('@clack/prompts');
	const cancel = () => {
		p.cancel('Cancelled — nothing was written.');
		process.exit(0);
	};
	const guard = value => {
		if (p.isCancel(value)) cancel();
		return value;
	};

	const ccDir = scopeDir(opts);
	const prev = readManifest(ccDir);
	// The pre-selection comes from what this scope holds; flags, when given, win.
	const observed = detectInstalled(ccDir, {scope: opts.scope});
	const flagPacks =
		opts.mods !== undefined || opts.magento2 !== undefined || opts.deepstack !== undefined
			? [...(opts.magento2 ? ['magento2'] : []), ...(opts.deepstack ? ['deepstack'] : []), ...(opts.mods ?? [])]
			: null;
	p.intro(`proflow ${VERSION} — Command Code setup`);

	if (observed.core) {
		const action = guard(
			await p.select({
				// `prev` is the only evidence the uninstall accepts, so it is the only evidence this
				// menu may offer on: content with no manifest is an install that did not finish, and
				// offering a removal there produces a menu that refuses its own choice.
				message: prev
					? `proflow is already installed in ${scopeLabel(opts, ccDir)}.`
					: `proflow content is present in ${scopeLabel(opts, ccDir)}, but no manifest records it — ` +
						'an install that did not finish. Re-installing adopts it.',
				initialValue: 'reconfigure',
				options: [
					{value: 'reconfigure', label: 'Reconfigure', hint: 'add or remove packs, change what is installed'},
					{value: 'status', label: 'Status', hint: 'show what is installed'},
					{value: 'uninstall', label: 'Uninstall', hint: 'remove only what proflow wrote'},
				],
			}),
		);
		if (action === 'status') {
			status(opts);
			return p.outro('Nothing changed.');
		}
		if (action === 'uninstall') {
			const go = guard(await p.confirm({message: 'Remove proflow from this scope?', initialValue: false}));
			if (!go) return p.outro('Nothing changed.');
			await uninstall(opts);
			return p.outro('Done.');
		}
	}

	const answers = await p.group(
		{
			scope: () =>
				p.select({
					message: 'Install scope?',
					initialValue: opts.scope,
					options: [
						{
							value: 'project',
							label: 'Project',
							hint: `${relative(process.cwd(), scopeDir({...opts, scope: 'project'})) || '.'}/.commandcode — this project only`,
						},
						{value: 'global', label: 'Global', hint: '~/.commandcode — all projects'},
					],
				}),
			packs: ({results}) => {
				const chosen = results.scope ?? opts.scope;
				const seen = detectInstalled(scopeDir({...opts, scope: chosen}), {scope: chosen});
				const found = flagPacks ?? [...(seen.packs.magento2 ? ['magento2'] : []), ...(seen.packs.deepstack ? ['deepstack'] : []), ...seen.packs.mods];
				const initial = chosen === 'global' ? found : found.filter(v => !MODS[v]?.globalOnly);
				return p.multiselect({
					message: initial.length > 0 ? 'Optional packs (detected from this installation)' : 'Optional packs',
					initialValue: initial,
					required: false,
					options: [
						{value: 'magento2', label: 'Magento 2', hint: '36 skills · 18 commands · 2 personas · docs guard hook'},
						{value: 'deepstack', label: 'Deepstack workflow', hint: 'pstack workflow — 35 skills · 24 principles · 22 playbooks · 2 agents · deep-mode mod'},
						{value: 'codegraph', label: 'CodeGraph tools', hint: 'read-only explore/node/status — works in plan mode'},
						...(chosen === 'global'
							? [{value: 'cursor', label: 'Cursor provider', hint: 'native Cursor provider via local loopback proxy (global only)'}]
							: []),
						{value: 'gh', label: 'GitHub tools', hint: 'all of gh — read-only calls need no prompt'},
						{value: 'orca', label: 'Orca tools', hint: 'all of orca — worktrees, terminals, artifacts'},
					],
				});
			},
		},
		{onCancel: cancel},
	);

	const selection = {
		magento2: answers.packs.includes('magento2'),
		deepstack: answers.packs.includes('deepstack'),
		mods: answers.packs.filter(v => v !== 'magento2' && v !== 'deepstack'),
	};

	// Per-missing-CLI confirm: one question per selected pack whose CLI is absent.
	const usableMods = [];
	for (const name of selection.mods) {
		const cli = MODS[name].cli;
		if (cli === null || onPath(cli)) {
			usableMods.push(name);
			continue;
		}
		const entry = cliInstaller(name);
		const installIt = guard(
			await p.confirm({
				message: `${cli} was not found on PATH. Install it now?`,
				initialValue: Boolean(entry),
			}),
		);
		if (!installIt) {
			p.log.warn(`Skipping the ${name} pack — ${cli} is required.`);
			continue;
		}
		const spinner = p.spinner();
		spinner.start(`Installing ${cli}`);
		const done = entry ? tryInstallCli(cli) : false;
		spinner.stop(done && onPath(cli) ? `${cli} installed` : `${cli} could not be installed — skipping the ${name} pack`);
		if (done && onPath(cli)) usableMods.push(name);
	}
	selection.mods = usableMods;

	const plan = buildPlan({...opts, scope: answers.scope}, selection);
	if (plan.problems.length > 0) {
		for (const problem of plan.problems) p.log.error(problem);
		return p.outro('Nothing written.');
	}

	const removals = await removeObserved(scopeDir({...opts, scope: answers.scope}), selection, {...opts, scope: answers.scope});
	if (removals.length > 0) p.log.info(`removing (deselected): ${removals.join(', ')}`);

	const target = scopeLabel({...opts, scope: answers.scope}, plan.ccDir);
	const selectedMods = [selection.deepstack ? 'deepstack' : null, ...selection.mods].filter(Boolean);
	p.note(
		[
			`scope     ${answers.scope} → ${target}`,
			`commands  ${readdirSync(plan.steps[0].src).length} (native)`,
			`skills    ${readdirSync(plan.steps[1].src).length} native skills`,
			`references ${readdirSync(plan.steps[2].src).length} · agents ${readdirSync(plan.steps[3].src).length}`,
			`packs     ${[selection.magento2 ? 'magento2' : null, selection.deepstack ? 'deepstack' : null, ...selection.mods].filter(Boolean).join(', ') || 'core only'}`,
			`mods      proflow harness${selectedMods.length ? ` + ${selectedMods.join(', ')}` : ''}`,
		].join('\n'),
		'Plan',
	);

	const tasks = plan.steps.map(step => ({title: `install ${step.title}`, task: () => `${step.title}`}));
	const spinner = p.tasks(tasks);
	await spinner;

	const result = applyPlan(plan, {...opts, scope: answers.scope});
	for (const name of result.skipped) p.log.warn(`${name} already existed and was not installed by proflow — skipping`);
	p.outro(`Installed ${result.commands.length} commands · ${result.skills.length} skills · ${result.agents.length} personas. Restart Command Code or run /reload.`);
}

// ── Entry point ───────────────────────────────────────────────────────────────
// Guarded so the module can be imported by the tests without running the CLI.

async function main(argv) {
	if (argv.includes('--version') || argv.includes('-v') || argv[0] === 'version') {
		info(VERSION);
		return;
	}
	if (argv.length === 0) {
		// No subcommand: print help. A bare invocation must never mutate the cwd.
		usage();
		return;
	}
	const [command, ...rest] = argv[0].startsWith('-') ? ['install', ...argv] : argv;
	const opts = parseArgs(rest);
	if (process.exitCode) return;
	if (opts.help || command === 'help') {
		usage();
	} else if (command === 'uninstall' || command === 'remove') {
		await uninstall(opts);
	} else if (command === 'status') {
		status(opts);
	} else if (command === 'install') {
		const blockedMod = findGlobalOnlyConflict(opts, opts.mods);
		if (blockedMod) {
			fail(`${blockedMod} is a global-only mod; run proflow install --global --mod ${blockedMod}`);
			return;
		}
		const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
		if (opts.dryRun || opts.yes || !isTty) {
			if (!isTty && !opts.yes && !opts.dryRun) {
				fail('not a TTY — re-run with --yes (or pass flags) so nothing is installed by surprise');
			} else {
				const observed = detectInstalled(scopeDir(opts), {scope: opts.scope}).packs;
				await install(opts, {magento2: opts.magento2 ?? observed.magento2, deepstack: opts.deepstack ?? observed.deepstack, mods: opts.mods ?? observed.mods});
			}
		} else {
			await wizard(opts);
		}
	} else {
		fail(`unknown command: ${command} (try: install, uninstall, status; or --help)`);
	}
}

/**
 * True when this file is the process entry point. The paths must be *resolved*
 * before comparing: npm runs a bin through a symlink (`node_modules/.bin/proflow`),
 * so `argv[1]` is the link and `import.meta.url` is its target — a naive string
 * comparison fails and the CLI exits silently, which is the only way users invoke
 * it (`npx @nntoan/proflow`).
 */
function invokedDirectly() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (invokedDirectly()) await main(process.argv.slice(2));
