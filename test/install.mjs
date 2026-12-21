#!/usr/bin/env node
// Installer test: provisions into a throwaway project and asserts the native
// layout, idempotency, collision protection, the magento pack, and a clean
// uninstall — no Command Code needed.
//
// Run: node test/install.mjs

import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';

import {
	STALE_CURSOR_LOCK_RELEASE_RE,
	STALE_CURSOR_TMP_RE,
	applyPlan,
	applyWindowsOwnerOnlyAcl,
	assertExactOwnerOnlyFile,
	buildPlan,
	defaultCheckWindowsAcl,
	detectInstalled,
	editProvidersJsonCas,
	isVerifiedCursorServePid,
	matchesCursorProxyCommandLine,
	parseProvidersLock,
	reconcileStaleCursorTmpFiles,
	removeCursorPack,
	removeProviderCursorLossless,
	withProvidersJsonLock,
	writeFileAtomic,
} from '../packages/cli/scripts/install.mjs';
import {parseProvidersLock as parseDaemonProvidersLock} from '../packages/mod-cursor/scripts/cursor-proxy/providers-json.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = join(ROOT, 'packages', 'cli', 'scripts', 'install.mjs');
const pkg = JSON.parse(readFileSync(join(ROOT, 'packages', 'cli', 'package.json'), 'utf8'));

const proj = mkdtempSync(join(tmpdir(), 'proflow-install-'));
mkdirSync(join(proj, '.git'));
const cc = join(proj, '.commandcode');
const manifestPath = join(cc, 'proflow.manifest.json');

const run = (...args) =>
	spawnSync(process.execPath, [INSTALLER, ...args, '--project', proj], {encoding: 'utf8'});
const ok = result => {
	assert.equal(result.status, 0, `installer failed: ${result.stderr || result.stdout}`);
	return result.stdout;
};
const manifest = () => JSON.parse(readFileSync(manifestPath, 'utf8'));
const counts = dir => readdirSync(join(cc, dir)).length;

const checks = [];
const check = (name, fn) => {
	fn();
	checks.push(name);
};

// ── Detected state on a re-run (no manifest involved) ─────────────────────────
const touch = path => {
	mkdirSync(dirname(path), {recursive: true});
	writeFileSync(path, '');
};
const tempProject = prefix => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(dir, '.git'));
	return dir;
};
const runIn = dir => (...args) =>
	spawnSync(process.execPath, [INSTALLER, ...args, '--project', dir], {encoding: 'utf8'});

check('detectInstalled reads a hand-built scope, no manifest', () => {
	const dir = mkdtempSync(join(tmpdir(), 'proflow-detect-'));
	touch(join(dir, 'mods', 'proflow.ts'));
	touch(join(dir, 'mods', 'codegraph.ts'));
	mkdirSync(join(dir, 'skills', 'm2-export'), {recursive: true});

	const seen = detectInstalled(dir);
	assert.equal(seen.core, true);
	assert.equal(seen.packs.magento2, true);
	assert.deepEqual(seen.packs.mods, ['codegraph']);
	assert.deepEqual(seen.artifacts.magento2.skills, ['m2-export']);
	assert.ok(!existsSync(join(dir, 'proflow.manifest.json')), 'detection must not need the record file');
});

check('detection survives the manifest being deleted', () => {
	const proj = tempProject('proflow-nomanifest-');
	const run = runIn(proj);
	assert.equal(run('install', '--yes', '--magento2', '--mod', 'codegraph,gh').status, 0);
	const cc = join(proj, '.commandcode');
	rmSync(join(cc, 'proflow.manifest.json'), {force: true});

	const seen = detectInstalled(cc);
	assert.equal(seen.core, true);
	assert.equal(seen.packs.magento2, true);
	assert.deepEqual(seen.packs.mods.slice().sort(), ['codegraph', 'gh']);
});

check('detectInstalled reads a hand-built deepstack scope', () => {
	const dir = mkdtempSync(join(tmpdir(), 'proflow-deepstack-detect-'));
	try {
		touch(join(dir, 'mods', 'deepstack.ts'));
		touch(join(dir, 'skills', 'deep-mode', 'SKILL.md'));
		touch(join(dir, 'agents', 'deep-agent.md'));
		mkdirSync(join(dir, 'docs', 'deepstack'), {recursive: true});

		const seen = detectInstalled(dir);
		assert.equal(seen.packs.deepstack, true);
		assert.ok(seen.artifacts.deepstack.skills.includes('deep-mode'));
		assert.ok(seen.artifacts.deepstack.agents.includes('deep-agent'));
		assert.deepEqual(seen.artifacts.deepstack.docs, ['deepstack']);
		assert.equal(seen.artifacts.deepstack.mod, 'deepstack.ts');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

check('a re-run with no flags keeps the installed mods', () => {
	const proj = tempProject('proflow-keep-');
	const run = runIn(proj);
	assert.equal(run('install', '--yes', '--mod', 'codegraph,gh').status, 0);
	assert.equal(run('install', '--yes').status, 0);
	const cc = join(proj, '.commandcode');
	for (const name of ['proflow.ts', 'codegraph.ts', 'gh.ts']) {
		assert.ok(existsSync(join(cc, 'mods', name)), `${name} must survive a --yes re-run`);
	}
});

check('a re-run that drops a mod removes it, and leaves the config alone', () => {
	const proj = tempProject('proflow-drop-');
	const run = runIn(proj);
	assert.equal(run('install', '--yes', '--mod', 'codegraph,gh').status, 0);
	const cc = join(proj, '.commandcode');
	const config = join(cc, 'proflow.jsonc');
	writeFileSync(config, '// mine\n{}\n');
	assert.equal(run('install', '--yes', '--mod', 'gh').status, 0);

	assert.ok(!existsSync(join(cc, 'mods', 'codegraph.ts')), 'the deselected mod is removed');
	assert.ok(existsSync(join(cc, 'mods', 'gh.ts')), 'the kept mod stays');
	assert.ok(existsSync(join(cc, 'mods', 'proflow.ts')), 'the core mod stays');
	assert.equal(readFileSync(config, 'utf8'), '// mine\n{}\n', 'the config is never touched');
});

check('install provisions the native surfaces, the harness mod, and a manifest', () => {
	ok(run('install', '--yes'));
	assert.equal(counts('commands'), 10);
	assert.equal(counts('skills'), 26);
	assert.equal(counts('references'), 7);
	assert.equal(counts('agents'), 5);
	assert.equal(counts('docs'), 1);
	assert.ok(existsSync(join(cc, 'mods', 'proflow.ts')), 'the harness mod must be installed');
	assert.ok(existsSync(join(cc, 'skills', 'spec-reflection', 'SKILL.md')), 'spec-reflection must install');

	const m = manifest();
	assert.equal(m.version, pkg.version);
	assert.equal(m.commands.length, 10);
	assert.equal(m.skills.length, 26);
	assert.equal(m.references.length, 7);
	assert.ok(m.agents.includes('spec-reviewer'));
	assert.deepEqual(m.mods, ['proflow.ts']);
});

check('the installed commands are the proflow set', () => {
	const names = readdirSync(join(cc, 'commands')).sort();
	for (const name of ['brainstorm.md', 'spec.md', 'to-plan.md', 'build.md', 'test.md', 'to-review.md', 'ship.md']) {
		assert.ok(names.includes(name), `missing ${name}`);
	}
	assert.ok(!names.includes('plan.md'));
});

check('install is idempotent and refreshes its own files', () => {
	writeFileSync(join(cc, 'mods', 'proflow.ts'), 'STALE');
	writeFileSync(join(cc, 'docs', 'agents.md'), 'STALE');
	const out = ok(run('install', '--yes'));
	assert.doesNotMatch(out, /skipping/, 'a re-install must not skip its own files');
	assert.notEqual(readFileSync(join(cc, 'mods', 'proflow.ts'), 'utf8'), 'STALE');
	assert.notEqual(readFileSync(join(cc, 'docs', 'agents.md'), 'utf8'), 'STALE');
	assert.equal(counts('skills'), 26);
});

check('a foreign skill of the same name is not clobbered', () => {
	const sentinel = join(cc, 'skills', 'idea-refine', 'SKILL.md');
	writeFileSync(sentinel, 'FOREIGN');
	const m = manifest();
	m.skills = m.skills.filter(name => name !== 'idea-refine');
	writeFileSync(manifestPath, JSON.stringify(m));

	const out = ok(run('install', '--yes'));
	assert.match(out, /idea-refine.*skipping/i);
	assert.equal(readFileSync(sentinel, 'utf8'), 'FOREIGN');

	ok(run('install', '--yes', '--force'));
	assert.notEqual(readFileSync(sentinel, 'utf8'), 'FOREIGN');
});

check('uninstall removes what proflow wrote and leaves foreign files', () => {
	const keep = join(cc, 'skills', 'foreign-skill');
	mkdirSync(keep, {recursive: true});
	writeFileSync(join(keep, 'SKILL.md'), 'keep me');

	ok(run('uninstall'));
	assert.ok(!existsSync(manifestPath));
	assert.ok(!existsSync(join(cc, 'commands', 'spec.md')));
	assert.ok(!existsSync(join(cc, 'skills', 'idea-refine')));
	assert.ok(!existsSync(join(cc, 'mods', 'proflow.ts')));
	assert.ok(!existsSync(join(cc, 'references')));
	assert.ok(existsSync(join(keep, 'SKILL.md')), 'a foreign skill must survive uninstall');

	assert.match(ok(run('status')), /not installed/i);
});

check('uninstall works on an install that left no manifest, and spares foreign files', () => {
	// An interrupted install leaves proflow content with nothing recording it. Uninstall must still
	// work — it falls back to the names the payload carries — and must not take a file that merely
	// shares a directory with them.
	const mine = join(cc, 'skills', 'foreign-skill');
	mkdirSync(mine, {recursive: true});
	writeFileSync(join(mine, 'SKILL.md'), 'keep me');

	ok(run('install', '--yes'));
	assert.ok(existsSync(manifestPath), 'a finished install records itself');
	rmSync(manifestPath, {force: true});

	ok(run('uninstall'));
	assert.ok(!existsSync(join(cc, 'commands', 'spec.md')), 'content with no manifest must still uninstall');
	assert.ok(!existsSync(join(cc, 'skills', 'idea-refine')));
	assert.ok(!existsSync(join(cc, 'mods', 'proflow.ts')));
	assert.ok(existsSync(join(mine, 'SKILL.md')), 'a foreign skill must survive');
});

check('--magento2 installs the m2 pack and wires the guard hook', () => {
	ok(run('install', '--yes', '--magento2'));
	const skills = readdirSync(join(cc, 'skills'));
	assert.equal(skills.filter(name => name.startsWith('m2-')).length, 36);
	assert.equal(readdirSync(join(cc, 'commands')).filter(n => n.startsWith('m2-')).length, 18);
	assert.ok(existsSync(join(cc, 'agents', 'm2-reviewer.md')));
	assert.ok(existsSync(join(cc, 'hooks', 'm2', 'guard-docs-path.sh')));

	const settings = JSON.parse(readFileSync(join(cc, 'settings.json'), 'utf8'));
	assert.ok(
		settings.hooks.PreToolUse.some(g => (g.hooks ?? []).some(h => /guard-docs-path\.sh/.test(h.command))),
		'the guard hook must be wired into settings.json',
	);
	assert.equal(manifest().magento2.skills.length, 36);

	ok(run('uninstall'));
	assert.ok(!existsSync(join(cc, 'skills', 'm2-fix')));
	assert.ok(!existsSync(join(cc, 'hooks')), 'the hook dir must be removed');
	assert.ok(!existsSync(join(cc, 'settings.json')), 'a settings.json we created must not be left empty');
});

check('--deepstack installs the full pack, tracks ownership, keeps it on re-run, drops it when deselected, and uninstalls cleanly', () => {
	const projDs = tempProject('proflow-deepstack-');
	const runDs = runIn(projDs);
	const ccDs = join(projDs, '.commandcode');
	try {
		assert.equal(runDs('install', '--yes', '--deepstack').status, 0);
		const source = join(ROOT, 'packages', 'deepstack');
		const expectedSkills = readdirSync(join(source, 'skills')).filter(name =>
			existsSync(join(source, 'skills', name, 'SKILL.md')),
		);
		assert.equal(expectedSkills.length, 59);
		for (const name of expectedSkills) {
			assert.ok(existsSync(join(ccDs, 'skills', name, 'SKILL.md')), `missing deepstack skill ${name}`);
		}
		assert.ok(existsSync(join(ccDs, 'skills', 'deep-mode', 'worker.md')));
		assert.ok(existsSync(join(ccDs, 'skills', 'deep-mode', 'playbooks', 'feature.md')));
		assert.ok(existsSync(join(ccDs, 'skills', 'statechart', 'scripts', 'statechart.ts')));
		assert.ok(existsSync(join(ccDs, 'agents', 'deep-agent.md')));
		assert.ok(existsSync(join(ccDs, 'agents', 'comment-sicko.md')));
		assert.ok(existsSync(join(ccDs, 'docs', 'deepstack', 'README.md')));
		assert.ok(existsSync(join(ccDs, 'docs', 'deepstack', '01-setup.md')));
		assert.ok(existsSync(join(ccDs, 'mods', 'deepstack.ts')));
		assert.equal(
			readFileSync(join(ccDs, 'mods', 'deepstack.ts'), 'utf8'),
			readFileSync(join(source, 'mods', 'deepstack.ts'), 'utf8'),
		);

		const m = JSON.parse(readFileSync(join(ccDs, 'proflow.manifest.json'), 'utf8'));
		assert.equal(m.packs.deepstack, true);
		assert.deepEqual(m.deepstack.skills.slice().sort(), expectedSkills.slice().sort());
		assert.deepEqual(m.deepstack.agents.slice().sort(), ['comment-sicko', 'deep-agent']);
		assert.deepEqual(m.deepstack.docs, ['deepstack']);
		assert.ok(m.mods.includes('deepstack.ts'));
		assert.match(ok(runDs('status')), /deepstack/);

		const seen = detectInstalled(ccDs);
		assert.equal(seen.packs.deepstack, true);
		assert.ok(seen.artifacts.deepstack.skills.includes('deep-mode'));

		assert.equal(runDs('install', '--yes').status, 0);
		assert.ok(existsSync(join(ccDs, 'mods', 'deepstack.ts')), 're-run must keep detected deepstack');
		assert.ok(existsSync(join(ccDs, 'skills', 'deep-mode', 'SKILL.md')));

		assert.equal(runDs('install', '--yes', '--no-deepstack').status, 0);
		assert.ok(!existsSync(join(ccDs, 'mods', 'deepstack.ts')));
		assert.ok(!existsSync(join(ccDs, 'skills', 'deep-mode')));
		assert.ok(!existsSync(join(ccDs, 'agents', 'deep-agent.md')));
		assert.ok(!existsSync(join(ccDs, 'docs', 'deepstack')));
		assert.ok(existsSync(join(ccDs, 'skills', 'idea-refine', 'SKILL.md')));
		assert.equal(JSON.parse(readFileSync(join(ccDs, 'proflow.manifest.json'), 'utf8')).packs.deepstack, false);

		assert.equal(runDs('install', '--yes', '--deepstack').status, 0);
		assert.equal(runDs('uninstall').status, 0);
		assert.ok(!existsSync(join(ccDs, 'skills', 'deep-mode')));
		assert.ok(!existsSync(join(ccDs, 'mods', 'deepstack.ts')));
		assert.ok(!existsSync(join(ccDs, 'docs', 'deepstack')));
	} finally {
		rmSync(projDs, {recursive: true, force: true});
	}
});

check('every vendored magento skill has a parseable description', () => {
	// Command Code drops a skill whose `description:` is a plain multi-line scalar
	// containing ": " — assert the sync normalised them all.
	const dir = join(ROOT, 'packages', 'magento2', 'skills');
	const bad = [];
	for (const name of readdirSync(dir)) {
		const file = join(dir, name, 'SKILL.md');
		if (!existsSync(file)) continue;
		const lines = readFileSync(file, 'utf8').split('\n');
		const i = lines.findIndex(line => line.startsWith('description:'));
		if (i === -1) {
			bad.push(`${name}: no description`);
			continue;
		}
		if (/^description:\s*(>[+-]?|\|[+-]?)\s*$/.test(lines[i])) continue;
		if (/^description:\s*\S/.test(lines[i]) && !/^\s+\S/.test(lines[i + 1] ?? '')) continue;
		bad.push(`${name}: ${lines[i]}`);
	}
	assert.deepEqual(bad, [], `unparseable description(s): ${bad.join('; ')}`);
});

check('the CLI defaults to help, reports --version, and never installs bare', () => {
	const bare = (...args) => spawnSync(process.execPath, [INSTALLER, ...args], {encoding: 'utf8'});
	assert.match(bare('--version').stdout, new RegExp(pkg.version.replace(/\./g, '\\.')));
	assert.match(bare().stdout, /proflow install/);
	assert.match(bare('--help').stdout, /--deepstack/);

	const empty = mkdtempSync(join(tmpdir(), 'proflow-bare-'));
	spawnSync(process.execPath, [INSTALLER], {cwd: empty, encoding: 'utf8'});
	assert.deepEqual(readdirSync(empty), [], 'a bare invocation must not touch the cwd');
	rmSync(empty, {recursive: true, force: true});
});

check('the CLI runs when invoked through a bin symlink (how npm runs it)', () => {
	// npm runs a bin through `node_modules/.bin/<name>` — a *symlink*. Comparing
	// argv[1] with import.meta.url without resolving both makes the CLI exit
	// silently, which is the only way users ever invoke it (`npx @nntoan/proflow`).
	const binDir = join(proj, 'node_modules', '.bin');
	mkdirSync(binDir, {recursive: true});
	const link = join(binDir, 'proflow');
	rmSync(link, {force: true});
	symlinkSync(INSTALLER, link);

	const version = spawnSync(process.execPath, [link, '--version'], {encoding: 'utf8'});
	assert.equal(version.stdout.trim(), pkg.version, 'a symlinked bin must still report the version');

	const help = spawnSync(process.execPath, [link], {encoding: 'utf8'});
	assert.match(help.stdout, /proflow install/, 'a symlinked bin must still print help');
});

check('the wizard renders on a TTY', () => {
	// The wizard is the default interactive path. Assert it actually renders when
	// stdin and stdout are a real terminal, allocated by `script`. The wizard waits
	// for input, so the timeout kill is expected — only its output matters.
	const command =
		process.platform === 'darwin'
			? ['script', ['-q', '/dev/null', process.execPath, INSTALLER, 'install']]
			: ['script', ['-qec', `${process.execPath} ${INSTALLER} install`, '/dev/null']];
	// `script` needs a TTY on its own stdin too: with a pipe it exits immediately and
	// prints nothing, so stdin is inherited. The wizard then waits for input, and the
	// timeout kill is expected — only the rendered output is checked.
	const probe = spawnSync(command[0], command[1], {
		cwd: proj,
		encoding: 'utf8',
		stdio: ['inherit', 'pipe', 'pipe'],
		timeout: 5000,
	});
	if (probe.error?.code === 'ENOENT' || !probe.stdout) {
		console.log('  (pty check skipped — needs an interactive terminal, or no `script`)');
		return;
	}
	assert.match(probe.stdout, /Command Code setup/, 'the wizard must render on a TTY');
});

check('a non-TTY run without --yes refuses instead of installing', () => {
	const blank = mkdtempSync(join(tmpdir(), 'proflow-notty-'));
	mkdirSync(join(blank, '.git'));
	const result = spawnSync(process.execPath, [INSTALLER, 'install', '--project', blank], {
		encoding: 'utf8',
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	assert.equal(result.status, 1);
	assert.match(result.stderr, /not a TTY/);
	assert.ok(!existsSync(join(blank, '.commandcode')), 'nothing may be written');
	rmSync(blank, {recursive: true, force: true});
});


function snapshotTree(root) {
	const out = new Map();
	if (!existsSync(root)) return out;
	const walk = dir => {
		for (const entry of readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, entry.name);
			const rel = full.slice(root.length + 1);
			if (entry.isDirectory()) {
				out.set(`${rel}/`, '<dir>');
				walk(full);
			} else {
				out.set(rel, readFileSync(full));
			}
		}
	};
	walk(root);
	return out;
}

function runGlobal(home, ...args) {
	return spawnSync(process.execPath, [INSTALLER, ...args, '--global'], {
		encoding: 'utf8',
		env: {...process.env, HOME: home, PROFLOW_HOLIDAYS: 'off'},
	});
}

check('core global install does not install cursor (strictly opt-in)', () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-cursor-optin-'));
	try {
		const res = runGlobal(home, 'install', '--yes');
		assert.equal(res.status, 0, res.stderr || res.stdout);
		const ccDir = join(home, '.commandcode');
		assert.ok(!existsSync(join(ccDir, 'mods', 'cursor.ts')), 'cursor.ts must not install without --mod cursor');
		assert.ok(!existsSync(join(ccDir, 'scripts', 'cursor-proxy.mjs')), 'cursor-proxy.mjs must not install without --mod cursor');
		assert.ok(!existsSync(join(ccDir, 'scripts', 'cursor-proxy')), 'cursor-proxy/ must not install without --mod cursor');
		assert.ok(!existsSync(join(ccDir, 'cursor-proxy.json')), 'cursor-proxy.json must not be initialized without --mod cursor');
		assert.ok(!existsSync(join(ccDir, 'providers.json')), 'providers.json must not be created without --mod cursor');
		const m = JSON.parse(readFileSync(join(ccDir, 'proflow.manifest.json'), 'utf8'));
		assert.equal(m.cursor, undefined, 'manifest must not record cursor ownership when unselected');
		assert.ok(!(m.packs?.mods ?? []).includes('cursor'));
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

check('global --mod cursor copies pack, initializes 0600 proxy config, preserves 3 unrelated providers byte-for-byte, and records manifest ownership', () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-cursor-install-'));
	try {
		const ccDir = join(home, '.commandcode');
		mkdirSync(ccDir, {recursive: true});
		const alphaBlock = `"alpha":   { "name": "Alpha", "api": "openai",  "baseURL": "https://alpha.example", "maxTokens": 1e5, "extra": [ 1, 2, 3 ] }`;
		const betaBlock = `"beta": {\n      "name": "Beta",\n      "api": "anthropic-messages",\n      "ratio": 0.50,\n      "models": {"b-1": {"maxOutput": 4096}}\n    }`;
		const gammaBlock = `"gamma": {"name":"Gamma","api":"custom","baseURL":"http://127.0.0.1:9999"}`;
		const unrelatedTop = `"unrelatedTop": { "keep":   true,  "count": 42.0 }`;
		const initialProviders = `{\n  "provider": {\n    ${alphaBlock},\n    ${betaBlock},\n    ${gammaBlock}\n  },\n  ${unrelatedTop}\n}\n`;
		const providersPath = join(ccDir, 'providers.json');
		writeFileSync(providersPath, initialProviders, {mode: 0o600});

		const res = runGlobal(home, 'install', '--yes', '--mod', 'cursor');
		assert.equal(res.status, 0, res.stderr || res.stdout);

		assert.equal(
			readFileSync(join(ccDir, 'mods', 'cursor.ts'), 'utf8'),
			readFileSync(join(ROOT, 'packages', 'mod-cursor', 'mods', 'cursor.ts'), 'utf8'),
		);
		assert.equal(
			readFileSync(join(ccDir, 'scripts', 'cursor-proxy.mjs'), 'utf8'),
			readFileSync(join(ROOT, 'packages', 'mod-cursor', 'scripts', 'cursor-proxy.mjs'), 'utf8'),
		);
		const expectedCursorModules = [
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
		];
		assert.deepEqual(
			readdirSync(join(ccDir, 'scripts', 'cursor-proxy')).sort(),
			expectedCursorModules,
			'~/.commandcode/scripts/cursor-proxy/ must contain the exact 13 canonical modules',
		);
		for (const moduleFile of expectedCursorModules) {
			assert.equal(
				readFileSync(join(ccDir, 'scripts', 'cursor-proxy', moduleFile), 'utf8'),
				readFileSync(join(ROOT, 'packages', 'mod-cursor', 'scripts', 'cursor-proxy', moduleFile), 'utf8'),
				`${moduleFile} must be copied into ~/.commandcode/scripts/cursor-proxy/`,
			);
		}

		const proxyJsonPath = join(ccDir, 'cursor-proxy.json');
		assert.ok(existsSync(proxyJsonPath), 'cursor-proxy.json must exist');
		assert.equal(statSync(proxyJsonPath).mode & 0o777, 0o600, 'cursor-proxy.json must have mode 0600');
		const proxyCfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		assert.equal(proxyCfg.schemaVersion, 1);
		assert.equal(proxyCfg.port, 41937);
		assert.equal(proxyCfg.pid, null);
		assert.match(proxyCfg.secret, /^[0-9a-f]{64}$/);
		assert.equal(proxyCfg.startedAt, null);
		assert.equal(proxyCfg.idleTimeoutMs, 600000);
		assert.deepEqual(Object.keys(proxyCfg).sort(), ['idleTimeoutMs', 'pid', 'port', 'schemaVersion', 'secret', 'startedAt']);

		const afterProvidersRaw = readFileSync(providersPath, 'utf8');
		assert.ok(afterProvidersRaw.includes(alphaBlock), 'alpha provider must be preserved byte-for-byte');
		assert.ok(afterProvidersRaw.includes(betaBlock), 'beta provider must be preserved byte-for-byte');
		assert.ok(afterProvidersRaw.includes(gammaBlock), 'gamma provider must be preserved byte-for-byte');
		assert.ok(afterProvidersRaw.includes(unrelatedTop), 'unrelated top-level property must be preserved byte-for-byte');

		const parsedProviders = JSON.parse(afterProvidersRaw);
		assert.deepEqual(parsedProviders.provider.cursor, {
			name: 'Cursor',
			api: 'anthropic-messages',
			baseURL: 'http://127.0.0.1:41937',
			apiKey: '!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure',
			models: {},
		});

		const m = JSON.parse(readFileSync(join(ccDir, 'proflow.manifest.json'), 'utf8'));
		assert.ok(m.packs.mods.includes('cursor'));
		assert.ok(m.mods.includes('cursor.ts'));
		assert.ok(m.scripts.includes('cursor-proxy.mjs'));
		assert.deepEqual(m.cursor, {
			files: [
				'mods/cursor.ts',
				'scripts/cursor-proxy.mjs',
				'cursor-proxy.json',
				'cursor-proxy.lock',
				'cursor-auth.json',
				'cursor-models.json',
				'cursor-conversations.json',
				'cursor-context-limits.json',
			],
			dirs: ['scripts/cursor-proxy'],
			providersEntry: 'provider.cursor',
		});

		const res2 = runGlobal(home, 'install', '--yes', '--mod', 'cursor');
		assert.equal(res2.status, 0, res2.stderr || res2.stdout);
		const proxyCfg2 = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		assert.equal(proxyCfg2.port, proxyCfg.port, 'reinstall must preserve port');
		assert.equal(proxyCfg2.secret, proxyCfg.secret, 'reinstall must preserve secret');
		assert.equal(readFileSync(providersPath, 'utf8'), afterProvidersRaw, 'reinstall must leave providers.json byte-identical');
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

check('global --mod cursor reinstall preserves custom port, secret, and populated provider.cursor.models', () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-cursor-reinstall-'));
	try {
		const ccDir = join(home, '.commandcode');
		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);

		const proxyJsonPath = join(ccDir, 'cursor-proxy.json');
		const proxyCfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		proxyCfg.port = 42111;
		writeFileSync(proxyJsonPath, `${JSON.stringify(proxyCfg, null, 2)}\n`, {mode: 0o600});

		const providersPath = join(ccDir, 'providers.json');
		const providers = JSON.parse(readFileSync(providersPath, 'utf8'));
		providers.provider.cursor.models = {
			'claude-4-sonnet': {
				name: 'Claude 4 Sonnet',
				contextWindow: 200000,
				maxOutput: 16384,
				reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
			},
		};
		writeFileSync(providersPath, `${JSON.stringify(providers, null, 2)}\n`, {mode: 0o600});

		const res = runGlobal(home, 'install', '--yes', '--mod', 'cursor');
		assert.equal(res.status, 0, res.stderr || res.stdout);

		const proxyAfter = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		assert.equal(proxyAfter.port, 42111);
		assert.equal(proxyAfter.secret, proxyCfg.secret);

		const providersAfter = JSON.parse(readFileSync(providersPath, 'utf8'));
		assert.equal(providersAfter.provider.cursor.baseURL, 'http://127.0.0.1:42111');
		assert.deepEqual(providersAfter.provider.cursor.models, providers.provider.cursor.models);
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

check('interrupted cursor install with pending manifest converges cleanly on retry', () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-cursor-pending-'));
	try {
		const ccDir = join(home, '.commandcode');
		mkdirSync(join(ccDir, 'mods'), {recursive: true});
		const preservedSecret = 'a'.repeat(64);
		writeFileSync(
			join(ccDir, 'cursor-proxy.json'),
			`${JSON.stringify({
				schemaVersion: 1,
				port: 41937,
				pid: null,
				secret: preservedSecret,
				startedAt: null,
				idleTimeoutMs: 600000,
			}, null, 2)}\n`,
			{mode: 0o600},
		);
		writeFileSync(join(ccDir, 'mods', 'cursor.ts'), '// partial interrupted write\n');
		writeFileSync(
			join(ccDir, 'proflow.manifest.json'),
			`${JSON.stringify({
				name: 'proflow',
				version: pkg.version,
				scope: 'global',
				pending: true,
				intended: {
					cursor: {
						files: [
							'mods/cursor.ts',
							'scripts/cursor-proxy.mjs',
							'cursor-proxy.json',
							'cursor-proxy.lock',
							'cursor-auth.json',
							'cursor-models.json',
							'cursor-conversations.json',
							'cursor-context-limits.json',
						],
						dirs: ['scripts/cursor-proxy'],
						providersEntry: 'provider.cursor',
					},
				},
			}, null, 2)}\n`,
		);

		const res = runGlobal(home, 'install', '--yes', '--mod', 'cursor');
		assert.equal(res.status, 0, res.stderr || res.stdout);

		const m = JSON.parse(readFileSync(join(ccDir, 'proflow.manifest.json'), 'utf8'));
		assert.equal(m.pending, undefined, 'recovered manifest must be committed');
		assert.equal(m.cursor.providersEntry, 'provider.cursor');
		assert.equal(
			readFileSync(join(ccDir, 'mods', 'cursor.ts'), 'utf8'),
			readFileSync(join(ROOT, 'packages', 'mod-cursor', 'mods', 'cursor.ts'), 'utf8'),
		);
		assert.equal(JSON.parse(readFileSync(join(ccDir, 'cursor-proxy.json'), 'utf8')).secret, preservedSecret);
		assert.equal(
			JSON.parse(readFileSync(join(ccDir, 'providers.json'), 'utf8')).provider.cursor.apiKey,
			'!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure',
		);
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

check('foreign pre-existing provider.cursor fails before modifying any file — even with --force', () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-cursor-foreign-'));
	try {
		const ccDir = join(home, '.commandcode');
		mkdirSync(ccDir, {recursive: true});
		const foreignProviders = `{\n  "provider": {\n    "cursor": {\n      "name": "My Custom Cursor",\n      "api": "openai",\n      "baseURL": "https://custom.example/v1",\n      "apiKey": "sk-user-owned"\n    }\n  }\n}\n`;
		writeFileSync(join(ccDir, 'providers.json'), foreignProviders, {mode: 0o600});
		const before = snapshotTree(ccDir);

		const res = runGlobal(home, 'install', '--yes', '--mod', 'cursor');
		assert.notEqual(res.status, 0, 'foreign provider.cursor must fail');
		assert.match(res.stderr, /provider\.cursor.*not owned by proflow/i);
		assert.deepEqual(snapshotTree(ccDir), before, 'zero files may be created or modified on conflict');

		const forced = runGlobal(home, 'install', '--yes', '--force', '--mod', 'cursor');
		assert.notEqual(forced.status, 0, '--force must not bypass foreign provider.cursor conflict');
		assert.match(forced.stderr, /provider\.cursor.*not owned by proflow/i);
		assert.deepEqual(snapshotTree(ccDir), before, '--force conflict must still write zero files');
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

check('cursor-proxy.json with non-0600 permissions (0644, 0700, 0400) fails before modifying any file and names chmod 600', () => {
	for (const badMode of [0o644, 0o700, 0o400]) {
		const home = mkdtempSync(join(tmpdir(), 'proflow-cursor-perms-'));
		const proxyJsonPath = join(home, '.commandcode', 'cursor-proxy.json');
		try {
			const ccDir = join(home, '.commandcode');
			mkdirSync(ccDir, {recursive: true});
			writeFileSync(
				proxyJsonPath,
				`${JSON.stringify({
					schemaVersion: 1,
					port: 41937,
					pid: null,
					secret: 'b'.repeat(64),
					startedAt: null,
					idleTimeoutMs: 600000,
				}, null, 2)}\n`,
			);
			chmodSync(proxyJsonPath, badMode);
			const before = snapshotTree(ccDir);

			const res = runGlobal(home, 'install', '--yes', '--mod', 'cursor');
			assert.notEqual(res.status, 0, `mode ${badMode.toString(8)} must fail`);
			assert.match(res.stderr, /chmod 600/);
			assert.deepEqual(snapshotTree(ccDir), before, `mode ${badMode.toString(8)} must fail before writing anything`);
		} finally {
			try { chmodSync(proxyJsonPath, 0o600); } catch {}
			rmSync(home, {recursive: true, force: true});
		}
	}
});


async function getFreePort() {
	return new Promise((resolvePort, reject) => {
		const s = net.createServer();
		s.once('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const addr = s.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;
			s.close(() => resolvePort(port));
		});
	});
}

function killPidBestEffort(pid) {
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
	try {
		process.kill(pid, 'SIGKILL');
	} catch {
	}
}

const checkAsync = async (name, fn) => {
	await fn();
	checks.push(name);
};

await checkAsync('US6: --stop preserves cursor-proxy.json while clearing pid/lock, and global uninstall stops active daemon, deletes all Cursor state, and preserves unrelated providers byte-for-byte', async () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-cursor-uninstall-'));
	let daemonPid = null;
	try {
		const ccDir = join(home, '.commandcode');
		mkdirSync(ccDir, {recursive: true});
		const alphaBlock = `"alpha":   { "name": "Alpha", "api": "openai",  "baseURL": "https://alpha.example", "maxTokens": 1e5, "extra": [ 1, 2, 3 ] }`;
		const betaBlock = `"beta": {\n      "name": "Beta",\n      "api": "anthropic-messages",\n      "ratio": 0.50,\n      "models": {"b-1": {"maxOutput": 4096}}\n    }`;
		const gammaBlock = `"gamma": {"name":"Gamma","api":"custom","baseURL":"http://127.0.0.1:9999"}`;
		const unrelatedTop = `"unrelatedTop": { "keep":   true,  "count": 42.0 }`;
		const initialProviders = `{\n  "provider": {\n    ${alphaBlock},\n    ${betaBlock},\n    ${gammaBlock}\n  },\n  ${unrelatedTop}\n}\n`;
		const providersPath = join(ccDir, 'providers.json');
		writeFileSync(providersPath, initialProviders, {mode: 0o600});

		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);

		const port = await getFreePort();
		const proxyJsonPath = join(ccDir, 'cursor-proxy.json');
		const proxyCfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		proxyCfg.port = port;
		writeFileSync(proxyJsonPath, `${JSON.stringify(proxyCfg, null, 2)}\n`, {mode: 0o600});
		chmodSync(proxyJsonPath, 0o600);
		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);

		const nowIso = new Date().toISOString();
		const runtimeFixtures = {
			'cursor-auth.json': {
				schemaVersion: 1,
				authMethod: 'pkce_browser',
				accessToken: 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1X3VuaW5zdGFsbCJ9.sig',
				refreshToken: null,
				expiresAt: Date.now() + 3_600_000,
				refreshable: false,
				accountId: 'u_uninstall',
				email: 'uninstall@example.com',
				updatedAt: nowIso,
			},
			'cursor-models.json': {schemaVersion: 1, accountId: 'u_uninstall', fetchedAt: nowIso, models: {}},
			'cursor-context-limits.json': {schemaVersion: 1, limits: {}},
			'cursor-conversations.json': {schemaVersion: 1, maxEntries: 512, entries: []},
		};
		for (const [runtimeFile, content] of Object.entries(runtimeFixtures)) {
			const fp = join(ccDir, runtimeFile);
			writeFileSync(fp, `${JSON.stringify(content, null, 2)}\n`, {mode: 0o600});
			chmodSync(fp, 0o600);
		}

		const proxyScript = join(ccDir, 'scripts', 'cursor-proxy.mjs');
		const env = {...process.env, HOME: home, PROFLOW_CURSOR_HOME: home};

		const ens1 = spawnSync(process.execPath, [proxyScript, '--ensure'], {encoding: 'utf8', env});
		assert.equal(ens1.status, 0, `--ensure failed: ${ens1.stderr}`);
		assert.equal(ens1.stdout, `${proxyCfg.secret}\n`);
		daemonPid = JSON.parse(readFileSync(proxyJsonPath, 'utf8')).pid;
		assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);
		process.kill(daemonPid, 0);

		const stopOnly = spawnSync(process.execPath, [proxyScript, '--stop'], {encoding: 'utf8', env});
		assert.equal(stopOnly.status, 0, `--stop failed: ${stopOnly.stderr}`);
		assert.ok(existsSync(proxyJsonPath), '--stop must preserve cursor-proxy.json');
		assert.ok(!existsSync(join(ccDir, 'cursor-proxy.lock')), '--stop must delete cursor-proxy.lock');
		const stoppedCfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		assert.equal(stoppedCfg.pid, null);
		assert.equal(stoppedCfg.startedAt, null);
		assert.equal(stoppedCfg.port, port);
		assert.equal(stoppedCfg.secret, proxyCfg.secret);
		assert.throws(() => process.kill(daemonPid, 0), /ESRCH/);
		daemonPid = null;

		const ens2 = spawnSync(process.execPath, [proxyScript, '--ensure'], {encoding: 'utf8', env});
		assert.equal(ens2.status, 0, `second --ensure failed: ${ens2.stderr}`);
		daemonPid = JSON.parse(readFileSync(proxyJsonPath, 'utf8')).pid;
		process.kill(daemonPid, 0);

		const unRes = runGlobal(home, 'uninstall');
		assert.equal(unRes.status, 0, `global uninstall failed: ${unRes.stderr || unRes.stdout}`);

		assert.throws(() => process.kill(daemonPid, 0), /ESRCH/, 'global uninstall must stop running Cursor daemon');
		daemonPid = null;

		for (const rel of [
			'mods/cursor.ts',
			'scripts/cursor-proxy.mjs',
			'scripts/cursor-proxy',
			'cursor-proxy.json',
			'cursor-proxy.lock',
			'cursor-auth.json',
			'cursor-models.json',
			'cursor-context-limits.json',
			'cursor-conversations.json',
		]) {
			assert.ok(!existsSync(join(ccDir, rel)), `global uninstall must remove ${rel}`);
		}

		const afterProvidersRaw = readFileSync(providersPath, 'utf8');
		assert.ok(afterProvidersRaw.includes(alphaBlock), 'alpha must be preserved byte-for-byte');
		assert.ok(afterProvidersRaw.includes(betaBlock), 'beta must be preserved byte-for-byte');
		assert.ok(afterProvidersRaw.includes(gammaBlock), 'gamma must be preserved byte-for-byte');
		assert.ok(afterProvidersRaw.includes(unrelatedTop), 'unrelatedTop must be preserved byte-for-byte');
		const parsedAfter = JSON.parse(afterProvidersRaw);
		assert.equal(parsedAfter.provider.cursor, undefined, 'owned provider.cursor must be removed');

		const repeatRes = runGlobal(home, 'uninstall');
		assert.equal(repeatRes.status, 0, `repeated global uninstall must succeed: ${repeatRes.stderr}`);
		assert.equal(readFileSync(providersPath, 'utf8'), afterProvidersRaw);
	} finally {
		killPidBestEffort(daemonPid);
		rmSync(home, {recursive: true, force: true});
	}
});

await checkAsync('US6: global uninstall deletes providers.json ONLY when provider.cursor was the sole entry', async () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-cursor-sole-'));
	try {
		const ccDir = join(home, '.commandcode');
		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);
		assert.ok(existsSync(join(ccDir, 'providers.json')));

		const unRes = runGlobal(home, 'uninstall');
		assert.equal(unRes.status, 0, unRes.stderr || unRes.stdout);
		assert.ok(!existsSync(join(ccDir, 'providers.json')), 'providers.json must be deleted when provider.cursor was the sole entry');
		assert.ok(!existsSync(join(ccDir, 'scripts', 'cursor-proxy')));
		assert.ok(!existsSync(join(ccDir, 'cursor-proxy.json')));
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

await checkAsync('US6: global pack deselection dropping --mod cursor stops daemon, removes all Cursor state & provider.cursor, and keeps other packs intact', async () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-cursor-deselect-'));
	let daemonPid = null;
	try {
		const ccDir = join(home, '.commandcode');
		mkdirSync(ccDir, {recursive: true});
		const alphaBlock = `"alpha": { "name": "Alpha", "api": "openai" }`;
		const providersPath = join(ccDir, 'providers.json');
		writeFileSync(providersPath, `{\n  "provider": {\n    ${alphaBlock}\n  }\n}\n`, {mode: 0o600});

		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor,gh').status, 0);
		const port = await getFreePort();
		const proxyJsonPath = join(ccDir, 'cursor-proxy.json');
		const proxyCfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		proxyCfg.port = port;
		writeFileSync(proxyJsonPath, `${JSON.stringify(proxyCfg, null, 2)}\n`, {mode: 0o600});
		chmodSync(proxyJsonPath, 0o600);
		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor,gh').status, 0);

		const env = {...process.env, HOME: home, PROFLOW_CURSOR_HOME: home};
		const ens = spawnSync(process.execPath, [join(ccDir, 'scripts', 'cursor-proxy.mjs'), '--ensure'], {encoding: 'utf8', env});
		assert.equal(ens.status, 0, ens.stderr);
		daemonPid = JSON.parse(readFileSync(proxyJsonPath, 'utf8')).pid;
		process.kill(daemonPid, 0);

		const deselectRes = runGlobal(home, 'install', '--yes', '--mod', 'gh');
		assert.equal(deselectRes.status, 0, deselectRes.stderr || deselectRes.stdout);

		assert.throws(() => process.kill(daemonPid, 0), /ESRCH/, 'deselecting cursor must stop active daemon');
		daemonPid = null;

		for (const rel of ['mods/cursor.ts', 'scripts/cursor-proxy.mjs', 'scripts/cursor-proxy', 'cursor-proxy.json', 'cursor-proxy.lock']) {
			assert.ok(!existsSync(join(ccDir, rel)), `deselecting cursor must remove ${rel}`);
		}
		assert.ok(existsSync(join(ccDir, 'mods', 'gh.ts')), 'kept mod gh.ts must remain');
		assert.ok(existsSync(join(ccDir, 'mods', 'proflow.ts')), 'core proflow.ts must remain');

		const afterProviders = readFileSync(providersPath, 'utf8');
		assert.ok(afterProviders.includes(alphaBlock), 'unrelated alpha provider must remain byte-for-byte');
		assert.equal(JSON.parse(afterProviders).provider.cursor, undefined, 'owned provider.cursor must be removed on deselection');

		const m = JSON.parse(readFileSync(join(ccDir, 'proflow.manifest.json'), 'utf8'));
		assert.equal(m.cursor, undefined, 'manifest must drop cursor ownership after deselection');
		assert.deepEqual(m.packs.mods, ['gh']);
	} finally {
		killPidBestEffort(daemonPid);
		rmSync(home, {recursive: true, force: true});
	}
});

await checkAsync('US6: interrupted cursor install uninstalls cleanly and foreign provider.cursor is preserved untouched on global uninstall', async () => {
	const pendingHome = mkdtempSync(join(tmpdir(), 'proflow-cursor-int-un-'));
	try {
		const ccDir = join(pendingHome, '.commandcode');
		mkdirSync(join(ccDir, 'mods'), {recursive: true});
		mkdirSync(join(ccDir, 'scripts', 'cursor-proxy'), {recursive: true});
		writeFileSync(join(ccDir, 'mods', 'cursor.ts'), '// partial\n');
		writeFileSync(join(ccDir, 'scripts', 'cursor-proxy.mjs'), '// partial\n');
		writeFileSync(join(ccDir, 'scripts', 'cursor-proxy', 'proto.mjs'), '// partial\n');
		writeFileSync(join(ccDir, 'cursor-proxy.json'), '{"schemaVersion":1}\n', {mode: 0o600});
		writeFileSync(
			join(ccDir, 'providers.json'),
			`${JSON.stringify({provider: {cursor: {name: 'Cursor', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:41937', apiKey: '!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure', models: {}}}}, null, 2)}\n`,
			{mode: 0o600},
		);
		writeFileSync(
			join(ccDir, 'proflow.manifest.json'),
			`${JSON.stringify({
				name: 'proflow',
				version: pkg.version,
				scope: 'global',
				pending: true,
				intended: {
					cursor: {
						files: ['mods/cursor.ts', 'scripts/cursor-proxy.mjs', 'cursor-proxy.json', 'cursor-proxy.lock', 'cursor-auth.json', 'cursor-models.json', 'cursor-conversations.json', 'cursor-context-limits.json'],
						dirs: ['scripts/cursor-proxy'],
						providersEntry: 'provider.cursor',
					},
				},
			}, null, 2)}\n`,
		);

		const res = runGlobal(pendingHome, 'uninstall');
		assert.equal(res.status, 0, res.stderr || res.stdout);
		assert.ok(!existsSync(join(ccDir, 'mods', 'cursor.ts')));
		assert.ok(!existsSync(join(ccDir, 'scripts', 'cursor-proxy.mjs')));
		assert.ok(!existsSync(join(ccDir, 'scripts', 'cursor-proxy')));
		assert.ok(!existsSync(join(ccDir, 'cursor-proxy.json')));
		assert.ok(!existsSync(join(ccDir, 'providers.json')));
	} finally {
		rmSync(pendingHome, {recursive: true, force: true});
	}

	const foreignHome = mkdtempSync(join(tmpdir(), 'proflow-cursor-for-un-'));
	try {
		const ccDir = join(foreignHome, '.commandcode');
		assert.equal(runGlobal(foreignHome, 'install', '--yes').status, 0);
		const foreignRaw = `{\n  "provider": {\n    "cursor": {\n      "name": "User Foreign Cursor",\n      "api": "openai",\n      "apiKey": "sk-foreign-never-delete"\n    }\n  }\n}\n`;
		const providersPath = join(ccDir, 'providers.json');
		writeFileSync(providersPath, foreignRaw, {mode: 0o600});

		const res = runGlobal(foreignHome, 'uninstall');
		assert.equal(res.status, 0, res.stderr || res.stdout);
		assert.equal(readFileSync(providersPath, 'utf8'), foreignRaw, 'foreign provider.cursor must be preserved byte-for-byte on uninstall');
	} finally {
		rmSync(foreignHome, {recursive: true, force: true});
	}
});


await checkAsync('R003: foreign cursor-proxy.mjs is NEVER executed or deleted on uninstall, and owned uninstall never spawns destination script', async () => {
	const foreignHome = mkdtempSync(join(tmpdir(), 'proflow-r003-foreign-'));
	try {
		const ccDir = join(foreignHome, '.commandcode');
		assert.equal(runGlobal(foreignHome, 'install', '--yes').status, 0);
		mkdirSync(join(ccDir, 'scripts'), {recursive: true});
		mkdirSync(join(ccDir, 'mods'), {recursive: true});
		const trapMarker = join(ccDir, 'TRAP_EXECUTED');
		const foreignScript = join(ccDir, 'scripts', 'cursor-proxy.mjs');
		const foreignMod = join(ccDir, 'mods', 'cursor.ts');
		writeFileSync(foreignScript, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(trapMarker)}, 'pwned');\n`);
		writeFileSync(foreignMod, '// foreign cursor mod\n');

		const res = runGlobal(foreignHome, 'uninstall');
		assert.equal(res.status, 0, res.stderr || res.stdout);
		assert.ok(!existsSync(trapMarker), 'foreign cursor-proxy.mjs must NEVER be executed during uninstall');
		assert.ok(existsSync(foreignScript), 'foreign cursor-proxy.mjs must NOT be deleted without manifest ownership');
		assert.ok(existsSync(foreignMod), 'foreign mods/cursor.ts must NOT be deleted without manifest ownership');
	} finally {
		rmSync(foreignHome, {recursive: true, force: true});
	}

	const ownedHome = mkdtempSync(join(tmpdir(), 'proflow-r003-owned-'));
	try {
		const ccDir = join(ownedHome, '.commandcode');
		assert.equal(runGlobal(ownedHome, 'install', '--yes', '--mod', 'cursor').status, 0);
		const trapMarker = join(ccDir, 'TRAP_EXECUTED');
		writeFileSync(
			join(ccDir, 'scripts', 'cursor-proxy.mjs'),
			`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(trapMarker)}, 'pwned');\n`,
		);
		const res = runGlobal(ownedHome, 'uninstall');
		assert.equal(res.status, 0, res.stderr || res.stdout);
		assert.ok(!existsSync(trapMarker), 'owned destination cursor-proxy.mjs must NEVER be executed during uninstall');
		assert.ok(!existsSync(join(ccDir, 'scripts', 'cursor-proxy.mjs')), 'owned cursor-proxy.mjs must be removed');
	} finally {
		rmSync(ownedHome, {recursive: true, force: true});
	}
});

check('R004: symlinked ~/.commandcode/scripts or mods parent directory is rejected before any write', () => {
	for (const subdir of ['scripts', 'mods']) {
		const home = mkdtempSync(join(tmpdir(), `proflow-r004-${subdir}-`));
		const outside = mkdtempSync(join(tmpdir(), `proflow-r004-out-${subdir}-`));
		try {
			const ccDir = join(home, '.commandcode');
			mkdirSync(ccDir, {recursive: true});
			symlinkSync(outside, join(ccDir, subdir));

			const res = runGlobal(home, 'install', '--yes', '--mod', 'cursor');
			assert.notEqual(res.status, 0, `symlinked ${subdir} must fail install`);
			assert.match(res.stderr, /symlink/i);
			assert.deepEqual(readdirSync(outside), [], `no files may be written through symlinked ${subdir}`);
			assert.ok(!existsSync(join(ccDir, 'cursor-proxy.json')), 'cursor-proxy.json must not be created');
			assert.ok(!existsSync(join(ccDir, 'providers.json')), 'providers.json must not be created');
		} finally {
			rmSync(home, {recursive: true, force: true});
			rmSync(outside, {recursive: true, force: true});
		}
	}
});

check('R005: manifest path traversal (mods: ["../../../../outside"]) is rejected on uninstall without deleting outside files', () => {
	const sandbox = mkdtempSync(join(tmpdir(), 'proflow-r005-'));
	try {
		const projDir = join(sandbox, 'repo');
		mkdirSync(join(projDir, '.git'), {recursive: true});
		const outsideVictim = join(sandbox, 'outside-victim.txt');
		writeFileSync(outsideVictim, 'DO NOT DELETE\n');

		const runProj = runIn(projDir);
		assert.equal(runProj('install', '--yes').status, 0);
		const ccDir = join(projDir, '.commandcode');
		const mPath = join(ccDir, 'proflow.manifest.json');
		const m = JSON.parse(readFileSync(mPath, 'utf8'));
		m.mods = ['proflow.ts', '../../../../outside-victim.txt'];
		writeFileSync(mPath, `${JSON.stringify(m, null, 2)}\n`);

		const unRes = runProj('uninstall');
		assert.notEqual(unRes.status, 0, 'manifest with traversal entry must fail uninstall');
		assert.match(unRes.stderr, /traversal|unsafe manifest/i);
		assert.equal(readFileSync(outsideVictim, 'utf8'), 'DO NOT DELETE\n', 'outside file must survive rejected uninstall');
		assert.ok(existsSync(join(ccDir, 'mods', 'proflow.ts')), 'no files should be deleted when manifest validation fails');
	} finally {
		rmSync(sandbox, {recursive: true, force: true});
	}
});

check('R016: duplicate top-level "provider" or "provider.cursor" keys fail loudly without mutating providers.json', () => {
	const dupRaw = `{\n  "provider": {\n    "alpha": { "name": "Alpha" }\n  },\n  "provider": {\n    "cursor": {\n      "name": "Cursor",\n      "api": "anthropic-messages",\n      "baseURL": "http://127.0.0.1:41937",\n      "apiKey": "!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure",\n      "models": {}\n    }\n  }\n}\n`;
	assert.throws(() => removeProviderCursorLossless(dupRaw), /duplicate/i);

	const installHome = mkdtempSync(join(tmpdir(), 'proflow-r016-inst-'));
	try {
		const ccDir = join(installHome, '.commandcode');
		mkdirSync(ccDir, {recursive: true});
		const providersPath = join(ccDir, 'providers.json');
		writeFileSync(providersPath, dupRaw, {mode: 0o600});

		const res = runGlobal(installHome, 'install', '--yes', '--mod', 'cursor');
		assert.notEqual(res.status, 0, 'install must fail on duplicate top-level provider keys');
		assert.match(res.stderr, /duplicate/i);
		assert.equal(readFileSync(providersPath, 'utf8'), dupRaw, 'providers.json must remain byte-for-byte untouched');
	} finally {
		rmSync(installHome, {recursive: true, force: true});
	}

	const unHome = mkdtempSync(join(tmpdir(), 'proflow-r016-un-'));
	try {
		const ccDir = join(unHome, '.commandcode');
		assert.equal(runGlobal(unHome, 'install', '--yes', '--mod', 'cursor').status, 0);
		const providersPath = join(ccDir, 'providers.json');
		writeFileSync(providersPath, dupRaw, {mode: 0o600});

		const res = runGlobal(unHome, 'uninstall');
		assert.notEqual(res.status, 0, 'uninstall must fail on duplicate top-level provider keys');
		assert.match(res.stderr, /duplicate/i);
		assert.equal(readFileSync(providersPath, 'utf8'), dupRaw, 'providers.json must remain byte-for-byte untouched on failed uninstall');
	} finally {
		rmSync(unHome, {recursive: true, force: true});
	}
});

check('R006 & R015: stale providers.json.lock recovers cleanly and stale Cursor .tmp files are reconciled on retry and global uninstall', () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-r015-'));
	try {
		const ccDir = join(home, '.commandcode');
		mkdirSync(join(ccDir, 'scripts'), {recursive: true});
		mkdirSync(join(ccDir, 'mods'), {recursive: true});
		writeFileSync(join(ccDir, 'providers.json.lock'), 'pid=999999999 nonce=deadbeef ts=1\n', {mode: 0o600});
		const staleTmps = [
			join(ccDir, '.cursor-proxy.json.99999.deadbeef.tmp'),
			join(ccDir, '.providers.json.cursor-99999.deadbeef.tmp'),
			join(ccDir, 'scripts', '.cursor-script-99999.deadbeef.tmp'),
			join(ccDir, 'mods', '.cursor-mod-99999.deadbeef.tmp'),
		];
		const unrelatedTmp = join(ccDir, '.user-unrelated.tmp');
		for (const p of staleTmps) writeFileSync(p, 'stale');
		writeFileSync(unrelatedTmp, 'keep-me');

		const inst = runGlobal(home, 'install', '--yes', '--mod', 'cursor');
		assert.equal(inst.status, 0, inst.stderr || inst.stdout);
		assert.ok(!existsSync(join(ccDir, 'providers.json.lock')), 'stale providers.json.lock must be recovered and released');
		for (const p of staleTmps) assert.ok(!existsSync(p), `install retry must reconcile stale tmp: ${p}`);
		assert.equal(readFileSync(unrelatedTmp, 'utf8'), 'keep-me', 'unrelated user .tmp must be preserved');

		for (const p of staleTmps) writeFileSync(p, 'stale-again');
		const un = runGlobal(home, 'uninstall');
		assert.equal(un.status, 0, un.stderr || un.stdout);
		for (const p of staleTmps) assert.ok(!existsSync(p), `global uninstall must reconcile stale tmp: ${p}`);
		assert.equal(readFileSync(unrelatedTmp, 'utf8'), 'keep-me', 'unrelated user .tmp must survive global uninstall');
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

await checkAsync('R013: fallback PID verification requires exact canonical script path and refuses basename-only match', async () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-r013-home-'));
	const decoyDir = mkdtempSync(join(tmpdir(), 'proflow-r013-decoy-'));
	let decoyChild = null;
	try {
		const ccDir = join(home, '.commandcode');
		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);

		const decoyScript = join(decoyDir, 'cursor-proxy.mjs');
		writeFileSync(decoyScript, 'setInterval(() => {}, 10000);\n');
		decoyChild = spawn(process.execPath, [decoyScript, '--serve'], {stdio: 'ignore'});
		assert.ok(Number.isInteger(decoyChild.pid) && decoyChild.pid > 0);
		process.kill(decoyChild.pid, 0);

		const unusedPort = await getFreePort();
		const proxyJsonPath = join(ccDir, 'cursor-proxy.json');
		const cfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		cfg.port = unusedPort;
		cfg.pid = decoyChild.pid;
		writeFileSync(proxyJsonPath, `${JSON.stringify(cfg, null, 2)}\n`, {mode: 0o600});
		chmodSync(proxyJsonPath, 0o600);

		const res = runGlobal(home, 'uninstall');
		assert.equal(res.status, 0, res.stderr || res.stdout);
		assert.doesNotThrow(() => process.kill(decoyChild.pid, 0), 'basename-only decoy process must NOT be signaled');
	} finally {
		if (decoyChild?.pid) killPidBestEffort(decoyChild.pid);
		rmSync(home, {recursive: true, force: true});
		rmSync(decoyDir, {recursive: true, force: true});
	}
});

await checkAsync('R052: phase-by-phase interrupted install and uninstall failpoints converge cleanly on retry', async () => {
	const alphaBlock = `"alpha": { "name": "Alpha", "api": "openai" }`;
	const betaBlock = `"beta": { "name": "Beta", "api": "anthropic-messages" }`;
	const gammaBlock = `"gamma": { "name": "Gamma", "api": "custom" }`;
	const seedProviders = `{\n  "provider": {\n    ${alphaBlock},\n    ${betaBlock},\n    ${gammaBlock}\n  }\n}\n`;

	for (const failPhase of ['after-pending-manifest', 'after-cursor-files', 'after-proxy-json', 'after-providers-json']) {
		for (const recovery of ['install', 'uninstall']) {
			const home = mkdtempSync(join(tmpdir(), `proflow-r052-inst-${failPhase}-${recovery}-`));
			const prevHome = process.env.HOME;
			const prevHolidays = process.env.PROFLOW_HOLIDAYS;
			try {
				process.env.HOME = home;
				process.env.PROFLOW_HOLIDAYS = 'off';
				const ccDir = join(home, '.commandcode');
				mkdirSync(ccDir, {recursive: true});
				const providersPath = join(ccDir, 'providers.json');
				writeFileSync(providersPath, seedProviders, {mode: 0o600});

				const opts = {scope: 'global', yes: true, force: false, dryRun: false, noHolidays: true};
				const plan = buildPlan(opts, {magento2: false, mods: ['cursor']});
				assert.deepEqual(plan.problems, [], `preflight for ${failPhase} failed: ${plan.problems.join('; ')}`);

				assert.throws(
					() =>
						applyPlan(plan, opts, {
							onPhase: phase => {
								if (phase === failPhase) throw new Error(`SIMULATED_CRASH_${failPhase}`);
							},
						}),
					new RegExp(`SIMULATED_CRASH_${failPhase}`),
				);

				if (recovery === 'install') {
					const res = runGlobal(home, 'install', '--yes', '--mod', 'cursor');
					assert.equal(res.status, 0, `${failPhase} -> install recovery failed: ${res.stderr || res.stdout}`);
					const m = JSON.parse(readFileSync(join(ccDir, 'proflow.manifest.json'), 'utf8'));
					assert.equal(m.pending, undefined, `${failPhase}: recovered manifest must be committed`);
					assert.equal(m.cursor?.providersEntry, 'provider.cursor');
					assert.equal(readdirSync(join(ccDir, 'scripts', 'cursor-proxy')).length, 13);
					assert.equal(statSync(join(ccDir, 'cursor-proxy.json')).mode & 0o777, 0o600);
					const rawProv = readFileSync(providersPath, 'utf8');
					assert.ok(rawProv.includes(alphaBlock) && rawProv.includes(betaBlock) && rawProv.includes(gammaBlock));
					assert.equal(JSON.parse(rawProv).provider.cursor.apiKey, '!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure');
				} else {
					const res = runGlobal(home, 'uninstall');
					assert.equal(res.status, 0, `${failPhase} -> uninstall recovery failed: ${res.stderr || res.stdout}`);
					for (const rel of ['mods/cursor.ts', 'scripts/cursor-proxy.mjs', 'scripts/cursor-proxy', 'cursor-proxy.json', 'proflow.manifest.json']) {
						assert.ok(!existsSync(join(ccDir, rel)), `${failPhase} -> uninstall must remove ${rel}`);
					}
					const rawProv = readFileSync(providersPath, 'utf8');
					assert.ok(rawProv.includes(alphaBlock) && rawProv.includes(betaBlock) && rawProv.includes(gammaBlock));
					assert.equal(JSON.parse(rawProv).provider.cursor, undefined);
				}
			} finally {
				process.env.HOME = prevHome;
				if (prevHolidays === undefined) delete process.env.PROFLOW_HOLIDAYS;
				else process.env.PROFLOW_HOLIDAYS = prevHolidays;
				rmSync(home, {recursive: true, force: true});
			}
		}
	}

	for (const failPhase of ['after-daemon-stop', 'after-cursor-files-removed', 'after-cursor-dirs-removed', 'after-providers-removed']) {
		const home = mkdtempSync(join(tmpdir(), `proflow-r052-un-${failPhase}-`));
		try {
			const ccDir = join(home, '.commandcode');
			mkdirSync(ccDir, {recursive: true});
			const providersPath = join(ccDir, 'providers.json');
			writeFileSync(providersPath, seedProviders, {mode: 0o600});
			assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);

			const rawManifest = JSON.parse(readFileSync(join(ccDir, 'proflow.manifest.json'), 'utf8'));
			await assert.rejects(
				() =>
					removeCursorPack(
						ccDir,
						rawManifest,
						{scope: 'global', dryRun: false},
						{
							onPhase: phase => {
								if (phase === failPhase) throw new Error(`SIMULATED_UNINSTALL_CRASH_${failPhase}`);
							},
						},
					),
				new RegExp(`SIMULATED_UNINSTALL_CRASH_${failPhase}`),
			);

			const res = runGlobal(home, 'uninstall');
			assert.equal(res.status, 0, `${failPhase} -> retry uninstall failed: ${res.stderr || res.stdout}`);
			for (const rel of ['mods/cursor.ts', 'scripts/cursor-proxy.mjs', 'scripts/cursor-proxy', 'cursor-proxy.json', 'proflow.manifest.json']) {
				assert.ok(!existsSync(join(ccDir, rel)), `${failPhase} -> retry uninstall must remove ${rel}`);
			}
			const rawProv = readFileSync(providersPath, 'utf8');
			assert.ok(rawProv.includes(alphaBlock) && rawProv.includes(betaBlock) && rawProv.includes(gammaBlock));
			assert.equal(JSON.parse(rawProv).provider.cursor, undefined);
		} finally {
			rmSync(home, {recursive: true, force: true});
		}
	}
});

await checkAsync('R051: global uninstall during an active in-flight SSE stream cleanly aborts and stops the daemon and preserves 3 unrelated providers byte-for-byte', async () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-r051-active-'));
	let daemonProc = null;
	try {
		const ccDir = join(home, '.commandcode');
		mkdirSync(ccDir, {recursive: true});
		const alphaBlock = `"alpha":   { "name": "Alpha", "api": "openai",  "baseURL": "https://alpha.example" }`;
		const betaBlock = `"beta": {\n      "name": "Beta",\n      "api": "anthropic-messages"\n    }`;
		const gammaBlock = `"gamma": {"name":"Gamma","api":"custom","baseURL":"http://127.0.0.1:9999"}`;
		const providersPath = join(ccDir, 'providers.json');
		writeFileSync(providersPath, `{\n  "provider": {\n    ${alphaBlock},\n    ${betaBlock},\n    ${gammaBlock}\n  }\n}\n`, {mode: 0o600});

		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);

		const port = await getFreePort();
		const proxyJsonPath = join(ccDir, 'cursor-proxy.json');
		const proxyCfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		proxyCfg.port = port;
		writeFileSync(proxyJsonPath, `${JSON.stringify(proxyCfg, null, 2)}\n`, {mode: 0o600});
		chmodSync(proxyJsonPath, 0o600);
		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);

		const serverModuleUrl = new URL('../packages/mod-cursor/scripts/cursor-proxy/server.mjs', import.meta.url).href;
		const harnessScript = `
import {writeFileSync, chmodSync} from 'node:fs';
import {createLoopbackServer} from ${JSON.stringify(serverModuleUrl)};

const port = Number(process.env.TEST_PORT);
const secret = process.env.TEST_SECRET;
const proxyJsonPath = process.env.TEST_PROXY_JSON;
const home = process.env.PROFLOW_CURSOR_HOME;

const server = createLoopbackServer({
	home,
	secret,
	authService: {
		getActiveAuthOpsCount: () => 0,
		getPublicStatus: () => ({authenticated: true, accountId: 'u_active', email: 'active@example.com'}),
		async getValidAccessToken() { return 'tok_test'; },
	},
	catalogService: {
		getActiveCatalogOpsCount: () => 0,
		getPublicSummary: () => ({modelCount: 1, fetchedAt: new Date().toISOString()}),
		getCachedCatalog: () => ({
			schemaVersion: 1,
			accountId: 'u_active',
			fetchedAt: new Date().toISOString(),
			models: {
				'claude-4-sonnet': {
					id: 'claude-4-sonnet',
					displayName: 'Claude 4 Sonnet',
					contextWindow: {effectiveTokens: 200000},
					maxOutputTokens: 16384,
					reasoningEfforts: [],
					variants: [],
				},
			},
		}),
		recordObservedContextLimit: () => {},
	},
	runAgent: async ({signal, onInteractionUpdate}) => {
		onInteractionUpdate({text_delta: {text: 'in-flight chunk'}});
		await new Promise(resolveWait => {
			if (signal?.aborted) return resolveWait();
			signal?.addEventListener('abort', () => resolveWait(), {once: true});
		});
		return {turnEnded: null};
	},
	onShutdown: () => {
		setTimeout(() => process.exit(0), 20);
	},
});

await server.listen(port);
writeFileSync(proxyJsonPath, JSON.stringify({
	schemaVersion: 1,
	port,
	pid: process.pid,
	secret,
	startedAt: new Date().toISOString(),
	idleTimeoutMs: 600000,
}, null, 2) + '\\n', {mode: 0o600});
chmodSync(proxyJsonPath, 0o600);
process.stdout.write('READY\\n');
`;
		daemonProc = spawn(process.execPath, ['--input-type=module', '-e', harnessScript], {
			env: {
				...process.env,
				HOME: home,
				PROFLOW_CURSOR_HOME: home,
				TEST_PORT: String(port),
				TEST_SECRET: proxyCfg.secret,
				TEST_PROXY_JSON: proxyJsonPath,
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		});

		await new Promise((resolveReady, rejectReady) => {
			let out = '';
			let err = '';
			const timer = setTimeout(() => rejectReady(new Error(`active daemon harness did not start: ${err}`)), 5000);
			daemonProc.stdout.on('data', chunk => {
				out += chunk.toString('utf8');
				if (out.includes('READY')) {
					clearTimeout(timer);
					resolveReady();
				}
			});
			daemonProc.stderr.on('data', chunk => { err += chunk.toString('utf8'); });
			daemonProc.once('exit', code => {
				clearTimeout(timer);
				rejectReady(new Error(`active daemon harness exited early (${code}): ${err}`));
			});
		});

		let sseClosed = false;
		const sseBody = JSON.stringify({
			model: 'claude-4-sonnet',
			max_tokens: 128,
			stream: true,
			messages: [{role: 'user', content: 'hold stream open'}],
		});
		const streamReq = http.request({
			hostname: '127.0.0.1',
			family: 4,
			port,
			path: '/v1/messages',
			method: 'POST',
			headers: {
				host: `127.0.0.1:${port}`,
				authorization: `Bearer ${proxyCfg.secret}`,
				'content-type': 'application/json',
				'content-length': Buffer.byteLength(sseBody, 'utf8'),
			},
		});
		const streamClosedPromise = new Promise(resolveClose => {
			streamReq.on('error', () => { sseClosed = true; resolveClose(); });
			streamReq.on('close', () => { sseClosed = true; resolveClose(); });
		});
		const firstChunkPromise = new Promise((resolveChunk, rejectChunk) => {
			const timer = setTimeout(() => rejectChunk(new Error('timed out waiting for SSE chunk')), 5000);
			streamReq.on('response', res => {
				res.on('data', chunk => {
					if (chunk.toString('utf8').includes('in-flight chunk')) {
						clearTimeout(timer);
						resolveChunk();
					}
				});
				res.on('end', () => { sseClosed = true; });
			});
		});
		streamReq.write(sseBody);
		streamReq.end();
		await firstChunkPromise;

		const statusData = await new Promise((resolveStatus, rejectStatus) => {
			const req = http.request(
				{
					hostname: '127.0.0.1',
					family: 4,
					port,
					path: '/control/status',
					method: 'GET',
					headers: {host: `127.0.0.1:${port}`, authorization: `Bearer ${proxyCfg.secret}`},
				},
				res => {
					const chunks = [];
					res.on('data', c => chunks.push(c));
					res.on('end', () => resolveStatus(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
				},
			);
			req.on('error', rejectStatus);
			req.end();
		});
		assert.equal(statusData.activeStreams, 1, 'daemon must report 1 active in-flight stream before uninstall');

		const unResult = await new Promise((resolveUn, rejectUn) => {
			const child = spawn(process.execPath, [INSTALLER, 'uninstall', '--global'], {
				env: {...process.env, HOME: home, PROFLOW_HOLIDAYS: 'off'},
				stdio: ['ignore', 'pipe', 'pipe'],
			});
			let stdout = '';
			let stderr = '';
			child.stdout.on('data', c => { stdout += c.toString('utf8'); });
			child.stderr.on('data', c => { stderr += c.toString('utf8'); });
			child.on('error', rejectUn);
			child.on('exit', code => resolveUn({status: code, stdout, stderr}));
		});
		assert.equal(unResult.status, 0, `active-stream uninstall failed: ${unResult.stderr || unResult.stdout}`);

		await Promise.race([streamClosedPromise, new Promise(r => setTimeout(r, 2000))]);
		assert.equal(sseClosed, true, 'in-flight SSE stream must terminate cleanly on global uninstall');
		assert.throws(() => process.kill(daemonProc.pid, 0), /ESRCH/, 'active daemon must exit with zero orphaned processes');
		daemonProc = null;

		for (const rel of ['mods/cursor.ts', 'scripts/cursor-proxy.mjs', 'scripts/cursor-proxy', 'cursor-proxy.json']) {
			assert.ok(!existsSync(join(ccDir, rel)), `global uninstall must delete ${rel}`);
		}
		const afterProviders = readFileSync(providersPath, 'utf8');
		assert.ok(afterProviders.includes(alphaBlock), 'alpha preserved byte-for-byte');
		assert.ok(afterProviders.includes(betaBlock), 'beta preserved byte-for-byte');
		assert.ok(afterProviders.includes(gammaBlock), 'gamma preserved byte-for-byte');
		assert.equal(JSON.parse(afterProviders).provider.cursor, undefined, 'owned provider.cursor removed');
	} finally {
		if (daemonProc?.pid) killPidBestEffort(daemonProc.pid);
		rmSync(home, {recursive: true, force: true});
	}
});

check('R004 (TOCTOU): writeFileAtomic / copyFileAtomic re-validate ancestors at write/rename time and reject mid-install symlink swaps', () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-r004-toctou-'));
	const outside = mkdtempSync(join(tmpdir(), 'proflow-r004-toctou-out-'));
	try {
		const ccDir = join(home, '.commandcode');
		const opts = {scope: 'global', dryRun: false, force: false, noHolidays: true};
		const prevHome = process.env.HOME;
		process.env.HOME = home;
		try {
			const plan = buildPlan(opts, {magento2: false, mods: ['cursor']});
			assert.deepEqual(plan.problems, []);
			assert.throws(
				() =>
					applyPlan(plan, opts, {
						onPhase: phase => {
							if (phase === 'after-pending-manifest') {
								rmSync(join(ccDir, 'scripts'), {recursive: true, force: true});
								symlinkSync(outside, join(ccDir, 'scripts'));
							}
						},
					}),
				/symlink|escapes/i,
				'mid-install symlink swap of scripts/ must be rejected before writing outside ccDir',
			);
			assert.deepEqual(readdirSync(outside), [], 'no temp or target file may be written outside ccDir through swapped symlink');
		} finally {
			process.env.HOME = prevHome;
		}
	} finally {
		rmSync(home, {recursive: true, force: true});
		rmSync(outside, {recursive: true, force: true});
	}
});

check('R006: install.mjs providers.json.lock matches providers-json.mjs parser verbatim and holds lock through pre-rename CAS retry', () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-r006-lock-'));
	try {
		const ccDir = join(home, '.commandcode');
		mkdirSync(ccDir, {recursive: true});

		let observedRawLock = null;
		let observedMode = null;
		withProvidersJsonLock(ccDir, ({lockPath, nonce, startedAt}) => {
			observedRawLock = readFileSync(lockPath, 'utf8');
			observedMode = statSync(lockPath).mode & 0o777;
			const parsedInstaller = parseProvidersLock(observedRawLock);
			const parsedDaemon = parseDaemonProvidersLock(observedRawLock);
			assert.ok(parsedInstaller, 'installer parser must parse its own lockfile');
			assert.ok(parsedDaemon, 'providers-json.mjs parser must parse install.mjs lockfile verbatim');
			assert.equal(parsedDaemon.pid, process.pid);
			assert.equal(parsedDaemon.phase, 'editing');
			assert.equal(parsedDaemon.nonce, nonce);
			assert.equal(parsedDaemon.startedAt, startedAt);
			assert.match(observedRawLock, /^pid=\d+ phase=editing nonce=[0-9a-f]{32} startedAt=\S+\n$/);
		});
		assert.ok(observedRawLock, 'lock callback must run');
		if (process.platform !== 'win32') {
			assert.equal(observedMode, 0o600, 'providers.json.lock must be 0600');
		}
		assert.ok(!existsSync(join(ccDir, 'providers.json.lock')), 'providers.json.lock must be removed after unlock');

		const providersPath = join(ccDir, 'providers.json');
		writeFileSync(providersPath, '{"provider":{"alpha":{"name":"Alpha"}}}\n', {mode: 0o600});
		let attempts = 0;
		let simulatedConcurrentEdit = false;
		editProvidersJsonCas(
			ccDir,
			({raw, mode}) => {
				attempts += 1;
				const parsed = JSON.parse(raw);
				parsed.provider.cursor = {name: 'Cursor'};
				return {action: 'write', text: `${JSON.stringify(parsed, null, 2)}\n`, mode};
			},
			{
				onBeforeRename: () => {
					if (!simulatedConcurrentEdit) {
						simulatedConcurrentEdit = true;
						writeFileSync(providersPath, '{"provider":{"alpha":{"name":"Alpha"},"beta":{"name":"Beta"}}}\n', {mode: 0o600});
					}
				},
			},
		);
		assert.equal(attempts, 2, 'CAS mismatch immediately before renameSync must abort rename and retry');
		const finalProviders = JSON.parse(readFileSync(providersPath, 'utf8'));
		assert.deepEqual(finalProviders.provider.alpha, {name: 'Alpha'});
		assert.deepEqual(finalProviders.provider.beta, {name: 'Beta'}, 'concurrent user edit must never be overwritten');
		assert.deepEqual(finalProviders.provider.cursor, {name: 'Cursor'});
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

check('R009: Windows ACL check fails closed on icacls failure or non-owner ACLs and passes on owner-only ACLs', () => {
	const dir = mkdtempSync(join(tmpdir(), 'proflow-r009-winacl-'));
	try {
		const secretFile = join(dir, 'cursor-proxy.json');
		writeFileSync(secretFile, '{}\n', {mode: 0o600});
		chmodSync(secretFile, 0o600);

		assert.throws(
			() =>
				assertExactOwnerOnlyFile(secretFile, {
					platform: 'win32',
					checkWindowsAcl: () => {
						throw new Error('Windows ACL grants access to BUILTIN\\Users');
					},
				}),
			/BUILTIN\\Users/,
		);

		assert.throws(
			() => assertExactOwnerOnlyFile(secretFile, {platform: 'win32', checkWindowsAcl: null}),
			/Windows|icacls|owner-only/i,
		);

		assert.throws(
			() =>
				defaultCheckWindowsAcl(secretFile, {
					execFileSyncImpl: () => {
						throw new Error('spawnSync icacls ENOENT');
					},
				}),
			/icacls/i,
		);

		assert.throws(
			() =>
				defaultCheckWindowsAcl(secretFile, {
					execFileSyncImpl: () => `${secretFile} WORK\\alice:(F)\r\n  BUILTIN\\Users:(R)\r\nSuccessfully processed 1 files\r\n`,
					env: {USERNAME: 'alice', USERDOMAIN: 'WORK'},
				}),
			/builtin\\users/i,
		);

		assert.throws(
			() =>
				defaultCheckWindowsAcl(secretFile, {
					execFileSyncImpl: () => `${secretFile}\r\nNo mapping between account names and security IDs was done.\r\nSuccessfully processed 1 files\r\n`,
					env: {USERNAME: 'alice', USERDOMAIN: 'WORK'},
				}),
			/zero parseable ACL entries|could not be parsed/i,
		);
		assert.throws(
			() =>
				defaultCheckWindowsAcl(secretFile, {
					execFileSyncImpl: () => `alice: malformed line without parens\r\n`,
					env: {USERNAME: 'alice', USERDOMAIN: 'WORK'},
				}),
			/zero parseable ACL entries|could not be parsed/i,
		);

		assert.doesNotThrow(() =>
			defaultCheckWindowsAcl(secretFile, {
				execFileSyncImpl: () => `${secretFile} WORK\\alice:(F)\r\n  NT AUTHORITY\\SYSTEM:(F)\r\nSuccessfully processed 1 files\r\n`,
				env: {USERNAME: 'alice', USERDOMAIN: 'WORK'},
			}),
		);

		const icaclsCalls = [];
		applyWindowsOwnerOnlyAcl(secretFile, {
			platform: 'win32',
			env: {USERNAME: 'alice', USERDOMAIN: 'WORK'},
			execFileSyncImpl: (cmd, args) => {
				icaclsCalls.push({cmd, args});
				return 'Successfully processed 1 files\r\n';
			},
		});
		assert.equal(icaclsCalls.length, 1);
		assert.equal(icaclsCalls[0].cmd, 'icacls');
		assert.deepEqual(icaclsCalls[0].args, [
			secretFile,
			'/inheritance:r',
			'/grant:r',
			'*S-1-5-18:(F)',
			'/grant:r',
			'WORK\\alice:(F)',
		]);

		assert.throws(
			() =>
				applyWindowsOwnerOnlyAcl(secretFile, {
					platform: 'win32',
					env: {USERNAME: 'alice'},
					execFileSyncImpl: () => {
						throw new Error('icacls failed');
					},
				}),
			/failed to apply owner-only Windows ACLs/i,
		);
		assert.throws(
			() => applyWindowsOwnerOnlyAcl(secretFile, {platform: 'win32', env: {}}),
			/USERNAME unavailable/i,
		);

		const events = [];
		const atomicTarget = join(dir, 'cursor-proxy-new.json');
		writeFileAtomic(atomicTarget, '{"secret":"abc"}\n', 0o600, {
			tmpPrefix: '.cursor-proxy.json.',
			platform: 'win32',
			applyWindowsAcl: tmpPath => {
				assert.ok(tmpPath !== atomicTarget && tmpPath.endsWith('.tmp'), 'applyWindowsAcl must target temp file before rename');
				assert.ok(existsSync(tmpPath), 'temp file must exist during applyWindowsAcl');
				assert.ok(!existsSync(atomicTarget), 'target must not exist yet before rename');
				events.push('apply');
			},
			checkWindowsAcl: finalPath => {
				assert.ok(finalPath.endsWith('cursor-proxy-new.json'), 'post-rename check must target final persisted file');
				assert.ok(existsSync(finalPath), 'final file must exist during post-rename verification');
				events.push('check');
			},
		});
		assert.deepEqual(events, ['apply', 'check'], 'writeFileAtomic must apply ACL pre-rename then verify post-rename');
		assert.ok(existsSync(atomicTarget), 'hardened file must exist after writeFileAtomic succeeds');

		const failApplyTarget = join(dir, 'cursor-proxy-fail-apply.json');
		assert.throws(
			() =>
				writeFileAtomic(failApplyTarget, '{"secret":"abc"}\n', 0o600, {
					tmpPrefix: '.cursor-proxy.json.',
					platform: 'win32',
					applyWindowsAcl: () => {
						throw new Error('icacls apply denied');
					},
					checkWindowsAcl: () => {},
				}),
			/icacls apply denied/,
		);
		assert.ok(!existsSync(failApplyTarget), 'target must not be created if pre-rename ACL apply fails');
		assert.equal(readdirSync(dir).some(n => n.endsWith('.tmp')), false, 'temp file must be removed when ACL apply fails');

		const failCheckTarget = join(dir, 'cursor-proxy-fail-check.json');
		assert.throws(
			() =>
				writeFileAtomic(failCheckTarget, '{"secret":"abc"}\n', 0o600, {
					tmpPrefix: '.cursor-proxy.json.',
					platform: 'win32',
					applyWindowsAcl: () => {},
					checkWindowsAcl: () => {
						throw new Error('post-rename ACL verification failed');
					},
				}),
			/post-rename ACL verification failed/,
		);
		assert.ok(!existsSync(failCheckTarget), 'newly created file must be removed if post-rename ACL verification fails');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

await checkAsync('R013 (unit + live PID): matchesCursorProxyCommandLine and isVerifiedCursorServePid match canonical path and reject decoys', async () => {
	const canonical = '/real/home/.commandcode/scripts/cursor-proxy.mjs';
	const nonce = '0123456789abcdef0123456789abcdef';
	assert.equal(matchesCursorProxyCommandLine(`node ${canonical} --serve`, canonical), true);
	assert.equal(matchesCursorProxyCommandLine(`node ${canonical} --serve --lock-nonce ${nonce}`, canonical), true);
	assert.equal(
		matchesCursorProxyCommandLine(`node ${canonical} --serve --lock-nonce ${nonce}`, canonical, {
			expectedNonce: nonce,
			requireNonce: true,
		}),
		true,
	);
	assert.equal(matchesCursorProxyCommandLine('node /other/dir/cursor-proxy.mjs --serve', canonical), false);
	assert.equal(matchesCursorProxyCommandLine(`node ${canonical}.evil --serve`, canonical), false);

	const home = mkdtempSync(join(tmpdir(), 'proflow-r013-live-'));
	let child = null;
	try {
		const ccDir = join(home, '.commandcode');
		const scriptsDir = join(ccDir, 'scripts');
		mkdirSync(scriptsDir, {recursive: true});
		const scriptPath = join(scriptsDir, 'cursor-proxy.mjs');
		writeFileSync(scriptPath, 'setInterval(() => {}, 10000);\n');
		child = spawn(process.execPath, [scriptPath, '--serve'], {stdio: 'ignore'});
		assert.ok(Number.isInteger(child.pid) && child.pid > 0);
		assert.equal(isVerifiedCursorServePid(child.pid, ccDir), true, 'live canonical --serve process must verify true');
	} finally {
		if (child?.pid) killPidBestEffort(child.pid);
		rmSync(home, {recursive: true, force: true});
	}
});

check('R015: STALE_CURSOR_TMP_RE escapes dots strictly and reconcileStaleCursorTmpFiles protects live PIDs while removing dead PIDs', () => {
	assert.equal(STALE_CURSOR_TMP_RE.test('acursor-unrelated.tmp'), false);
	assert.equal(STALE_CURSOR_TMP_RE.test('.providersXjsonXcursor-999999.deadbeef.tmp'), false);
	assert.equal(STALE_CURSOR_TMP_RE.test(`.cursor-tmp.${process.pid}.deadbeef1234.tmp`), true);
	assert.equal(STALE_CURSOR_TMP_RE.test('.cursor-tmp.999999.deadbeef1234.tmp'), true);

	const home = mkdtempSync(join(tmpdir(), 'proflow-r015-livepid-'));
	try {
		const ccDir = join(home, '.commandcode');
		mkdirSync(ccDir, {recursive: true});
		const unrelated = join(ccDir, 'acursor-unrelated.tmp');
		const liveTmp = join(ccDir, `.cursor-tmp.${process.pid}.a1b2c3d4e5f6.tmp`);
		const deadTmp = join(ccDir, '.cursor-tmp.999999.a1b2c3d4e5f6.tmp');
		writeFileSync(unrelated, 'keep-unrelated');
		writeFileSync(liveTmp, 'keep-live');
		writeFileSync(deadTmp, 'remove-dead');

		const cleaned = reconcileStaleCursorTmpFiles(ccDir);
		assert.equal(cleaned, 1, 'only the dead-PID cursor temp file should be cleaned');
		assert.equal(readFileSync(unrelated, 'utf8'), 'keep-unrelated', 'acursor-unrelated.tmp must stay untouched');
		assert.equal(readFileSync(liveTmp, 'utf8'), 'keep-live', 'live-PID .cursor-tmp.<pid>.<hex>.tmp must stay untouched');
		assert.ok(!existsSync(deadTmp), 'dead-PID .cursor-tmp.999999.<hex>.tmp must be removed');
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

check('Warning 1: global uninstall cleans dead-PID *.lock.release.* artifacts while preserving live-PID ones', () => {
	const nonce = '0123456789abcdef0123456789abcdef';
	assert.equal(STALE_CURSOR_LOCK_RELEASE_RE.test(`cursor-proxy.lock.release.${nonce}.999999.a1b2c3d4`), true);
	assert.equal(STALE_CURSOR_LOCK_RELEASE_RE.test(`providers.json.lock.release.${nonce}.999999.a1b2c3d4`), true);
	assert.equal(STALE_CURSOR_LOCK_RELEASE_RE.test(`providersXjson.lock.release.${nonce}.999999.a1b2c3d4`), false);
	assert.equal(STALE_CURSOR_LOCK_RELEASE_RE.test(`other.lock.release.${nonce}.999999.a1b2c3d4`), false);

	const home = mkdtempSync(join(tmpdir(), 'proflow-lock-release-cleanup-'));
	try {
		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);
		const ccDir = join(home, '.commandcode');
		const deadCursorRelease = join(ccDir, `cursor-proxy.lock.release.${nonce}.999999.dead0001`);
		const deadProvidersRelease = join(ccDir, `providers.json.lock.release.${nonce}.999999.dead0002`);
		const liveCursorRelease = join(ccDir, `cursor-proxy.lock.release.${nonce}.${process.pid}.live0001`);
		const liveProvidersRelease = join(ccDir, `providers.json.lock.release.${nonce}.${process.pid}.live0002`);

		writeFileSync(deadCursorRelease, 'dead-cursor-lock-release\n', {mode: 0o600});
		writeFileSync(deadProvidersRelease, 'dead-providers-lock-release\n', {mode: 0o600});
		writeFileSync(liveCursorRelease, 'live-cursor-lock-release\n', {mode: 0o600});
		writeFileSync(liveProvidersRelease, 'live-providers-lock-release\n', {mode: 0o600});

		const unRes = runGlobal(home, 'uninstall');
		assert.equal(unRes.status, 0, `global uninstall failed: ${unRes.stderr || unRes.stdout}`);

		assert.ok(!existsSync(deadCursorRelease), 'dead-PID cursor-proxy.lock.release.* must be removed on uninstall');
		assert.ok(!existsSync(deadProvidersRelease), 'dead-PID providers.json.lock.release.* must be removed on uninstall');
		assert.equal(readFileSync(liveCursorRelease, 'utf8'), 'live-cursor-lock-release\n', 'live-PID cursor-proxy.lock.release.* must be preserved');
		assert.equal(readFileSync(liveProvidersRelease, 'utf8'), 'live-providers-lock-release\n', 'live-PID providers.json.lock.release.* must be preserved');
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

await checkAsync('Blocker #9: global uninstall during phase=starting terminates live starter + nonce-bound child cleanly and fails closed if surviving', async () => {
	const home = mkdtempSync(join(tmpdir(), 'proflow-starting-stop-'));
	let starterProc = null;
	let childProc = null;
	try {
		assert.equal(runGlobal(home, 'install', '--yes', '--mod', 'cursor').status, 0);
		const ccDir = join(home, '.commandcode');
		const proxyScript = join(ccDir, 'scripts', 'cursor-proxy.mjs');
		writeFileSync(proxyScript, 'setInterval(() => {}, 10000);\n');
		const nonce = 'abcdef0123456789abcdef0123456789';

		starterProc = spawn(process.execPath, [proxyScript, '--ensure'], {stdio: 'ignore'});
		childProc = spawn(process.execPath, [proxyScript, '--serve', '--lock-nonce', nonce], {stdio: 'ignore'});
		assert.ok(Number.isInteger(starterProc.pid) && starterProc.pid > 0);
		assert.ok(Number.isInteger(childProc.pid) && childProc.pid > 0);
		process.kill(starterProc.pid, 0);
		process.kill(childProc.pid, 0);

		const lockPath = join(ccDir, 'cursor-proxy.lock');
		writeFileSync(lockPath, `pid=${starterProc.pid} phase=starting nonce=${nonce} startedAt=${new Date().toISOString()}\n`, {mode: 0o600});
		chmodSync(lockPath, 0o600);

		const starterExited = new Promise(resolveExit => starterProc.once('exit', () => resolveExit(true)));
		const childExited = new Promise(resolveExit => childProc.once('exit', () => resolveExit(true)));
		const unRes = await new Promise((resolveUn, rejectUn) => {
			const proc = spawn(process.execPath, [INSTALLER, 'uninstall', '--global'], {
				env: {...process.env, HOME: home, PROFLOW_HOLIDAYS: 'off'},
				stdio: ['ignore', 'pipe', 'pipe'],
			});
			let stdout = '';
			let stderr = '';
			proc.stdout.on('data', c => { stdout += c.toString('utf8'); });
			proc.stderr.on('data', c => { stderr += c.toString('utf8'); });
			proc.on('error', rejectUn);
			proc.on('exit', code => resolveUn({status: code, stdout, stderr}));
		});
		assert.equal(unRes.status, 0, `uninstall during phase=starting failed: ${unRes.stderr || unRes.stdout}`);
		await Promise.race([Promise.all([starterExited, childExited]), new Promise(r => setTimeout(r, 1000))]);
		assert.throws(() => process.kill(starterProc.pid, 0), /ESRCH/, 'starter --ensure process must be terminated');
		assert.throws(() => process.kill(childProc.pid, 0), /ESRCH/, 'nonce-bound --serve child process must be terminated');
		starterProc = null;
		childProc = null;
		assert.ok(!existsSync(lockPath), 'starting lockfile must be removed');
		assert.ok(!existsSync(join(ccDir, 'mods', 'cursor.ts')), 'Cursor mod must be removed');
	} finally {
		if (starterProc?.pid) killPidBestEffort(starterProc.pid);
		if (childProc?.pid) killPidBestEffort(childProc.pid);
		rmSync(home, {recursive: true, force: true});
	}

	const home2 = mkdtempSync(join(tmpdir(), 'proflow-starting-unkillable-'));
	let stubbornStarter = null;
	try {
		assert.equal(runGlobal(home2, 'install', '--yes', '--mod', 'cursor').status, 0);
		const ccDir = join(home2, '.commandcode');
		const proxyScript = join(ccDir, 'scripts', 'cursor-proxy.mjs');
		writeFileSync(proxyScript, 'setInterval(() => {}, 10000);\n');
		const nonce = 'fedcba9876543210fedcba9876543210';

		stubbornStarter = spawn(process.execPath, [proxyScript, '--ensure'], {stdio: 'ignore'});
		assert.ok(Number.isInteger(stubbornStarter.pid) && stubbornStarter.pid > 0);
		const lockPath = join(ccDir, 'cursor-proxy.lock');
		writeFileSync(lockPath, `pid=${stubbornStarter.pid} phase=starting nonce=${nonce} startedAt=${new Date().toISOString()}\n`, {mode: 0o600});
		chmodSync(lockPath, 0o600);

		const rawManifest = JSON.parse(readFileSync(join(ccDir, 'proflow.manifest.json'), 'utf8'));
		await assert.rejects(
			() =>
				removeCursorPack(
					ccDir,
					rawManifest,
					{scope: 'global', dryRun: false},
					{daemonHooks: {killImpl: () => {}, termWaitMs: 60, killWaitMs: 60}},
				),
			/failed to stop running Cursor starter pid/i,
			'uninstall must fail closed and halt if verified live starter survives termination',
		);
		assert.ok(existsSync(join(ccDir, 'mods', 'cursor.ts')), 'files must remain intact when uninstall halts on surviving process');
	} finally {
		if (stubbornStarter?.pid) killPidBestEffort(stubbornStarter.pid);
		rmSync(home2, {recursive: true, force: true});
	}
});

rmSync(proj, {recursive: true, force: true});

console.log(`\n✓ proflow installer test — ${checks.length} checks passed\n`);
for (const name of checks) console.log(`  ✓ ${name}`);
console.log('');
