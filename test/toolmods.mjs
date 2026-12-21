#!/usr/bin/env node
// Tool-mod tests: mod-codegraph / mod-gh / mod-orca.
//
//  1. Each loads with a mock ModApi and registers the expected tools, with the
//     right read-only gating.
//  2. `*_read` refuses anything off its allowlist, so the no-prompt fast path can
//     never be used to smuggle a write.
//  3. The installer copies a selected mod into the scope, and uninstall removes it.
//
// Run: node test/toolmods.mjs

import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Checks register here and run sequentially at the end: several are async and
// share each mod's recorded calls.
const suite = [];
const check = (name, fn) => suite.push([name, fn]);

/** Load a mod with a mock ModApi; returns {tools, calls}. */
async function loadMod(relativePath) {
	const source = readFileSync(join(ROOT, relativePath), 'utf8');
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(stripTypeScriptTypes(source, {mode: 'strip'})).toString('base64');
	const mod = await import(url);
	const tools = new Map();
	const calls = [];
	const cmd = {
		addTool: tool => {
			tools.set(tool.schema.name, tool);
			return {dispose() {}};
		},
		exec: async ({command, args}) => {
			calls.push([command, ...args]);
			return {stdout: `ran ${command} ${args.join(' ')}`, stderr: '', code: 0};
		},
	};
	mod.default(cmd);
	return {mod, tools, calls};
}

const codegraph = await loadMod('packages/mod-codegraph/mods/codegraph.ts');
const gh = await loadMod('packages/mod-gh/mods/gh.ts');
const orca = await loadMod('packages/mod-orca/mods/orca.ts');

check('mod-codegraph registers read-only tools and shells out correctly', async () => {
	assert.deepEqual([...codegraph.tools.keys()], ['codegraph_explore', 'codegraph_node', 'codegraph_status']);
	for (const tool of codegraph.tools.values()) assert.equal(tool.readOnly, true, 'every codegraph tool must be read-only');
	const result = await codegraph.tools.get('codegraph_explore').run({input: {query: 'where is auth'}});
	assert.equal(result.ok, true);
	assert.deepEqual(codegraph.calls[0], ['codegraph', 'explore', 'where is auth']);
});

check('mod-gh exposes the full surface with a validated read gate', async () => {
	assert.deepEqual([...gh.tools.keys()], ['gh_read', 'gh_run']);
	assert.equal(gh.tools.get('gh_read').readOnly, true);
	assert.notEqual(gh.tools.get('gh_run').readOnly, true);
});

check('gh_read refuses write subcommands but accepts read ones', async () => {
	const refused = await gh.tools.get('gh_read').run({input: {args: ['pr', 'create', '--title', 'x']}});
	assert.equal(refused.ok, false);
	assert.match(refused.error, /allowlist/);
	assert.deepEqual(gh.calls, [], 'a refused call must never reach the CLI');

	const view = await gh.tools.get('gh_read').run({input: {args: ['pr', 'view', '12', '--json', 'title']}});
	assert.equal(view.ok, true);
	assert.deepEqual(gh.calls.at(-1), ['gh', 'pr', 'view', '12', '--json', 'title']);

	for (const args of [['issue', 'close', '3'], ['release', 'create', 'v1'], ['repo', 'delete', 'x/y']]) {
		assert.equal((await gh.tools.get('gh_read').run({input: {args}})).ok, false, `${args.join(' ')} must be refused`);
	}
});

check('gh_run carries writes through', async () => {
	const result = await gh.tools.get('gh_run').run({input: {args: ['pr', 'create', '--title', 'x']}});
	assert.equal(result.ok, true);
	assert.deepEqual(gh.calls.at(-1), ['gh', 'pr', 'create', '--title', 'x']);
});

check('orca_read refuses mutations and orca_run carries them', async () => {
	assert.equal((await orca.tools.get('orca_read').run({input: {args: ['worktree', 'create', 'x']}})).ok, false);
	assert.equal((await orca.tools.get('orca_read').run({input: {args: ['terminal', 'send', 'x', 'y']}})).ok, false);
	assert.equal((await orca.tools.get('orca_read').run({input: {args: ['worktree', 'list']}})).ok, true);
	assert.equal((await orca.tools.get('orca_run').run({input: {args: ['worktree', 'rm', 'x']}})).ok, true);
	assert.equal(orca.tools.get('orca_read').readOnly, true);
	assert.notEqual(orca.tools.get('orca_run').readOnly, true);
});

check('gh_read allows a read-only `gh api` and refuses a mutating one', async () => {
	const call = args => gh.tools.get('gh_read').run({input: {args}});
	// GET (implicit or explicit) is a read.
	assert.equal((await call(['api', 'repos/nntoan/proflow/contents/docs'])).ok, true);
	assert.equal((await call(['api', '--method', 'GET', 'user'])).ok, true);
	assert.equal((await call(['api', '--method=GET', 'user'])).ok, true);
	// Anything that can mutate is not.
	assert.equal((await call(['api', '--method=POST', 'repos/x/y/issues'])).ok, false);
	assert.equal((await call(['api', '-X', 'POST', 'repos/x/y/issues'])).ok, false);
	assert.equal((await call(['api', '-X', 'DELETE', 'repos/x/y'])).ok, false);
	// Field flags imply a POST, even with no method given.
	assert.equal((await call(['api', '-f', 'title=x', 'repos/x/y/issues'])).ok, false);
	assert.equal((await call(['api', '--input', 'payload.json', 'repos/x/y/issues'])).ok, false);
	// And it still refuses everything else that is not on the allowlist.
	assert.equal((await call(['pr', 'create', '--title', 'x'])).ok, false);
});

check('the installer ships a selected mod and uninstall removes it', () => {
	const proj = mkdtempSync(join(tmpdir(), 'proflow-mod-'));
	mkdirSync(join(proj, '.git'));
	const installer = join(ROOT, 'packages', 'cli', 'scripts', 'install.mjs');
	const run = (...args) => spawnSync(process.execPath, [installer, ...args, '--project', proj], {encoding: 'utf8'});

	const install = run('install', '--yes', '--mod', 'codegraph,gh');
	assert.equal(install.status, 0, install.stderr);
	const cc = join(proj, '.commandcode');
	for (const name of ['proflow.ts', 'codegraph.ts', 'gh.ts']) {
		assert.ok(existsSync(join(cc, 'mods', name)), `${name} must be installed`);
	}
	assert.ok(!existsSync(join(cc, 'mods', 'orca.ts')), 'an unselected mod must not install');

	const uninstall = run('uninstall');
	assert.equal(uninstall.status, 0, uninstall.stderr);
	assert.ok(!existsSync(join(cc, 'mods')), 'uninstall must remove the mods directory');
	rmSync(proj, {recursive: true, force: true});
});

check('mod-cursor survives stripTypeScriptTypes, registers /cursor without addProvider or non-node imports, and ships daemon files', async () => {
	const modPath = join(ROOT, 'packages', 'mod-cursor', 'mods', 'cursor.ts');
	assert.ok(existsSync(modPath), 'packages/mod-cursor/mods/cursor.ts must exist');
	const source = readFileSync(modPath, 'utf8');

	const importSpecifiers = [];
	for (const match of source.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
		importSpecifiers.push(match[1]);
	}
	for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
		importSpecifiers.push(match[1]);
	}
	for (const spec of importSpecifiers) {
		assert.ok(spec.startsWith('node:'), `cursor.ts must not import non-node specifier: ${spec}`);
	}
	assert.doesNotMatch(source, /\baddProvider\b/, 'cursor.ts must never reference or call addProvider');

	const stripped = stripTypeScriptTypes(source, {mode: 'strip'});
	const url = 'data:text/javascript;base64,' + Buffer.from(stripped).toString('base64');
	const loaded = await import(url);
	assert.equal(typeof loaded.default, 'function', 'cursor.ts must default-export a factory function');

	const commands = new Map();
	let addProviderCalled = false;
	const mockCmd = {
		addCommand(command) {
			commands.set(command.name, command);
			return {dispose() {}};
		},
		addProvider() {
			addProviderCalled = true;
			throw new Error('cursor mod must never call addProvider');
		},
		hooks() {
			return {dispose() {}};
		},
		on() {
			return {dispose() {}};
		},
		ui: {
			async select() { return undefined; },
			async input() { return undefined; },
			async confirm() { return false; },
			notify() {},
			setStatus() { return {dispose() {}}; },
		},
	};
	loaded.default(mockCmd);

	assert.equal(addProviderCalled, false, 'cursor mod must never call addProvider');
	assert.deepEqual([...commands.keys()], ['cursor'], 'cursor mod must register only /cursor');

	const usageResult = await commands.get('cursor').handler({});
	assert.match(usageResult?.message ?? '', /\/cursor login/);
	assert.match(usageResult?.message ?? '', /\/cursor logout/);
	assert.match(usageResult?.message ?? '', /\/cursor models/);
	assert.match(usageResult?.message ?? '', /\/cursor status/);

	const expectedPackEntries = [
		'LICENSE',
		'mods/cursor.ts',
		'package.json',
		'scripts/cursor-proxy.mjs',
		'scripts/cursor-proxy/auth.mjs',
		'scripts/cursor-proxy/catalog.mjs',
		'scripts/cursor-proxy/cli.mjs',
		'scripts/cursor-proxy/connect.mjs',
		'scripts/cursor-proxy/history.mjs',
		'scripts/cursor-proxy/kv-store.mjs',
		'scripts/cursor-proxy/proto.mjs',
		'scripts/cursor-proxy/providers-json.mjs',
		'scripts/cursor-proxy/rotation.mjs',
		'scripts/cursor-proxy/server.mjs',
		'scripts/cursor-proxy/state.mjs',
		'scripts/cursor-proxy/tool-bridge.mjs',
		'scripts/cursor-proxy/usage.mjs',
	].sort();
	for (const rel of expectedPackEntries) {
		assert.ok(existsSync(join(ROOT, 'packages', 'mod-cursor', rel)), `packages/mod-cursor/${rel} must exist`);
	}
	const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
	const packRes = spawnSync(npmBin, ['pack', '--dry-run', '--json', '-w', 'packages/mod-cursor'], {
		cwd: ROOT,
		encoding: 'utf8',
	});
	assert.equal(packRes.status, 0, `npm pack --dry-run --json failed: ${packRes.stderr || packRes.stdout}`);
	const packJson = JSON.parse(packRes.stdout);
	assert.equal(packJson.length, 1, 'npm pack --json must return one package entry for mod-cursor');
	const actualPackEntries = packJson[0].files.map(f => f.path).sort();
	assert.equal(packJson[0].entryCount, 17, 'mod-cursor tarball must contain exactly 17 entries');
	assert.deepEqual(actualPackEntries, expectedPackEntries, 'mod-cursor packed entries must match canonical 17 files');
});

check('R049: real installed command-code CLI lists cursor/claude-sonnet-4-6 and jiti evaluates installed cursor.ts cleanly', async () => {
	const locator = process.platform === 'win32' ? 'where' : 'which';
	const whichRes = spawnSync(locator, ['command-code'], {encoding: 'utf8'});
	const versionRes = spawnSync('command-code', ['--version'], {encoding: 'utf8'});
	if (whichRes.status !== 0 || versionRes.status !== 0) {
		return;
	}

	const ccBinPath = whichRes.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
	const home = mkdtempSync(join(tmpdir(), 'proflow-r049-cc-'));
	const installer = join(ROOT, 'packages', 'cli', 'scripts', 'install.mjs');
	const env = {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		PROFLOW_HOLIDAYS: 'off',
		NO_UPDATE_NOTIFIER: '1',
	};

	try {
		const installRes = spawnSync(
			process.execPath,
			[installer, 'install', '--global', '--yes', '--mod', 'cursor', '--no-holidays'],
			{encoding: 'utf8', env},
		);
		assert.equal(installRes.status, 0, `global cursor install failed: ${installRes.stderr || installRes.stdout}`);

		const providersPath = join(home, '.commandcode', 'providers.json');
		assert.ok(existsSync(providersPath), 'providers.json must exist after global cursor install');
		const providers = JSON.parse(readFileSync(providersPath, 'utf8'));
		assert.ok(providers?.provider?.cursor, 'provider.cursor must exist in providers.json');
		providers.provider.cursor.models = {
			...(providers.provider.cursor.models ?? {}),
			'claude-sonnet-4-6': {
				name: 'Claude Sonnet 4.6',
				contextWindow: 200000,
				reasoningEfforts: ['low', 'high'],
			},
		};
		writeFileSync(providersPath, `${JSON.stringify(providers, null, 2)}\n`, 'utf8');

		const listRes = spawnSync('command-code', ['--list-models'], {encoding: 'utf8', env});
		assert.equal(listRes.status, 0, `command-code --list-models failed: ${listRes.stderr || listRes.stdout}`);
		assert.match(
			listRes.stdout,
			/\bcursor\/claude-sonnet-4-6\b/,
			`command-code --list-models must list cursor/claude-sonnet-4-6; got:\n${listRes.stdout}`,
		);

		let jitiEntry = null;
		if (ccBinPath) {
			let dir = dirname(realpathSync(ccBinPath));
			for (let depth = 0; depth < 5; depth++) {
				const candidate = join(dir, 'node_modules', 'jiti', 'lib', 'jiti.mjs');
				if (existsSync(candidate)) {
					jitiEntry = candidate;
					break;
				}
				const parent = dirname(dir);
				if (parent === dir) break;
				dir = parent;
			}
		}

		if (jitiEntry) {
			const {createJiti} = await import(pathToFileURL(jitiEntry).href);
			assert.equal(typeof createJiti, 'function', 'command-code jiti must export createJiti');
			const jiti = createJiti(import.meta.url, {fsCache: false, moduleCache: false});
			const installedModPath = join(home, '.commandcode', 'mods', 'cursor.ts');
			assert.ok(existsSync(installedModPath), 'installed cursor.ts must exist');
			const loaded = await jiti.import(installedModPath);
			const factory = typeof loaded?.default === 'function' ? loaded.default : loaded;
			assert.equal(typeof factory, 'function', 'jiti must load cursor.ts default export factory');

			const commands = new Map();
			let addProviderCalled = false;
			const mockCmd = {
				addCommand(command) {
					commands.set(command.name, command);
					return {dispose() {}};
				},
				addProvider() {
					addProviderCalled = true;
					throw new Error('cursor mod must never call addProvider');
				},
				hooks() {
					return {dispose() {}};
				},
				on() {
					return {dispose() {}};
				},
				ui: {
					async select() { return undefined; },
					async input() { return undefined; },
					async confirm() { return false; },
					notify() {},
					setStatus() { return {dispose() {}}; },
				},
			};
			factory(mockCmd);

			assert.equal(addProviderCalled, false, 'jiti-loaded cursor.ts must never call addProvider');
			assert.deepEqual([...commands.keys()], ['cursor'], 'jiti-loaded cursor.ts must register /cursor');
			const usageResult = await commands.get('cursor').handler({});
			assert.match(usageResult?.message ?? '', /\/cursor login/);
			assert.match(usageResult?.message ?? '', /\/cursor status/);
		}
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
});

const passed = [];
for (const [name, fn] of suite) {
	await fn();
	passed.push(name);
}

console.log(`\n✓ proflow tool-mod test — ${passed.length} checks passed\n`);
for (const name of passed) console.log(`  ✓ ${name}`);
console.log('');
