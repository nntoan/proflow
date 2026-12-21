#!/usr/bin/env node
// Target-location safety (§7 of the plan). The 0.1.1 bug was a *location* bug, so
// these assertions pin the two locations the CLI resolves — the payload root and
// the target scope — and prove an install writes nothing outside the target.
//
// Run: node test/locations.mjs

import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import net from 'node:net';
import {homedir, tmpdir} from 'node:os';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildPlan, findPackage, findProjectRoot} from '../packages/cli/scripts/install.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checks = [];
const check = (name, fn) => {
	fn();
	checks.push(name);
};

const tmp = mkdtempSync(join(tmpdir(), 'proflow-locations-'));
const gitRepo = join(tmp, 'repo');
mkdirSync(join(gitRepo, '.git'), {recursive: true});
mkdirSync(join(gitRepo, 'packages', 'deep', 'inside'), {recursive: true});
const plainDir = join(tmp, 'plain');
mkdirSync(plainDir);

check('the payload root is found next to the installer, not from the cwd', () => {
	const before = findPackage('proflow', 'commands');
	assert.ok(before, 'proflow payload not found');
	assert.equal(before, join(ROOT, 'packages', 'proflow'));

	const cwd = process.cwd();
	process.chdir(plainDir);
	try {
		assert.equal(findPackage('proflow', 'commands'), before, 'resolution must not depend on the cwd');
	} finally {
		process.chdir(cwd);
	}
});

check('a project scope resolves to the git root, from anywhere inside it', () => {
	assert.equal(findProjectRoot(join(gitRepo, 'packages', 'deep', 'inside')), gitRepo);
	const fromRoot = buildPlan({scope: 'project', project: gitRepo}, {magento2: false, mods: []});
	assert.equal(fromRoot.ccDir, join(gitRepo, '.commandcode'));
	const fromDeep = buildPlan(
		{scope: 'project', project: join(gitRepo, 'packages', 'deep', 'inside')},
		{magento2: false, mods: []},
	);
	assert.equal(fromDeep.ccDir, join(gitRepo, '.commandcode'), 'a subdirectory must still target the git root');
});

check('a non-git directory targets itself; --project targets the given directory', () => {
	assert.equal(findProjectRoot(plainDir), plainDir);
	assert.equal(buildPlan({scope: 'project', project: plainDir}, {magento2: false, mods: []}).ccDir, join(plainDir, '.commandcode'));
	const other = join(tmp, 'other');
	assert.equal(buildPlan({scope: 'project', project: other}, {magento2: false, mods: []}).ccDir, join(other, '.commandcode'));
});

check('a global scope targets ~/.commandcode', () => {
	assert.equal(buildPlan({scope: 'global'}, {magento2: false, mods: []}).ccDir, join(homedir(), '.commandcode'));
});

check('the planned steps are the native surfaces plus the harness mod', () => {
	const plan = buildPlan({scope: 'project', project: gitRepo}, {magento2: false, mods: []});
	assert.deepEqual(
		plan.steps.map(step => step.key),
		['commands', 'skills', 'references', 'agents', 'docs', 'mod'],
	);
	assert.deepEqual(plan.problems, []);
	for (const step of plan.steps) {
		assert.equal(relative(plan.ccDir, step.dest).startsWith('..'), false, `${step.key} must land inside the scope`);
	}
});

check('an install writes nothing outside the target scope', () => {
	const before = readdirSync(tmp).sort();
	execFileSync(
		process.execPath,
		[join(ROOT, 'packages', 'cli', 'scripts', 'install.mjs'), 'install', '--yes', '--project', gitRepo],
		{encoding: 'utf8'},
	);
	assert.deepEqual(readdirSync(tmp).sort(), before, 'the fixture tree outside the target must be untouched');
	assert.ok(existsSync(join(gitRepo, '.commandcode', 'proflow.manifest.json')));
});

function snapshotTree(root) {
	const entries = [];
	if (!existsSync(root)) return entries;
	const walk = dir => {
		for (const entry of readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, entry.name);
			const rel = full.slice(root.length + 1);
			if (entry.isDirectory()) {
				entries.push([`${rel}/`, '<dir>']);
				walk(full);
			} else {
				entries.push([rel, readFileSync(full).toString('base64')]);
			}
		}
	};
	walk(root);
	return entries;
}

check('project-scoped --mod cursor fails before any write inside project or HOME', () => {
	const installer = join(ROOT, 'packages', 'cli', 'scripts', 'install.mjs');
	const isolatedHome = join(tmp, 'cursor-isolated-home');
	const cursorProj = join(tmp, 'cursor-proj');
	mkdirSync(isolatedHome, {recursive: true});
	mkdirSync(join(cursorProj, '.git'), {recursive: true});

	const env = {...process.env, HOME: isolatedHome, PROFLOW_HOLIDAYS: 'off'};
	const cases = [
		{label: '--project with --yes', args: ['install', '--yes', '--project', cursorProj, '--mod', 'cursor'], cwd: tmp},
		{label: '--project without --yes', args: ['install', '--project', cursorProj, '--mod', 'cursor'], cwd: tmp},
		{label: 'implicit cwd project with --yes', args: ['install', '--yes', '--mod', 'cursor'], cwd: cursorProj},
		{label: 'implicit cwd project without --yes', args: ['install', '--mod', 'cursor'], cwd: cursorProj},
		{label: 'mixed --mod cursor,gh', args: ['install', '--yes', '--project', cursorProj, '--mod', 'cursor,gh'], cwd: tmp},
	];

	for (const tc of cases) {
		const beforeProj = snapshotTree(join(cursorProj, '.commandcode'));
		const beforeHome = snapshotTree(join(isolatedHome, '.commandcode'));
		const res = spawnSync(process.execPath, [installer, ...tc.args], {encoding: 'utf8', cwd: tc.cwd, env});
		assert.notEqual(res.status, 0, `${tc.label}: must exit non-zero`);
		assert.match(res.stderr, /--global/, `${tc.label}: stderr must name --global`);
		assert.deepEqual(snapshotTree(join(cursorProj, '.commandcode')), beforeProj, `${tc.label}: must write zero files in project .commandcode`);
		assert.deepEqual(snapshotTree(join(isolatedHome, '.commandcode')), beforeHome, `${tc.label}: must write zero files in HOME .commandcode`);
	}

	const seed = spawnSync(process.execPath, [installer, 'install', '--yes', '--project', cursorProj, '--mod', 'gh'], {encoding: 'utf8', env});
	assert.equal(seed.status, 0, seed.stderr || seed.stdout);
	const beforeSeededProj = snapshotTree(join(cursorProj, '.commandcode'));
	const beforeSeededHome = snapshotTree(join(isolatedHome, '.commandcode'));
	const blocked = spawnSync(process.execPath, [installer, 'install', '--yes', '--project', cursorProj, '--mod', 'cursor'], {encoding: 'utf8', env});
	assert.notEqual(blocked.status, 0);
	assert.match(blocked.stderr, /--global/);
	assert.deepEqual(snapshotTree(join(cursorProj, '.commandcode')), beforeSeededProj, 'existing project files (including gh.ts) must be untouched');
	assert.deepEqual(snapshotTree(join(isolatedHome, '.commandcode')), beforeSeededHome, 'HOME must remain untouched');
});

await (async () => {
	const name = 'US6: project-scoped proflow uninstall NEVER reads, stops, signals, or removes a running global Cursor daemon or global file';
	const installer = join(ROOT, 'packages', 'cli', 'scripts', 'install.mjs');
	const isolatedHome = join(tmp, 'cursor-global-home');
	const projDir = join(tmp, 'cursor-proj-uninstall');
	mkdirSync(isolatedHome, {recursive: true});
	mkdirSync(join(projDir, '.git'), {recursive: true});

	const env = {...process.env, HOME: isolatedHome, PROFLOW_CURSOR_HOME: isolatedHome, PROFLOW_HOLIDAYS: 'off'};
	let daemonPid = null;

	try {
		const globalInstall = spawnSync(process.execPath, [installer, 'install', '--global', '--yes', '--mod', 'cursor'], {encoding: 'utf8', env});
		assert.equal(globalInstall.status, 0, globalInstall.stderr || globalInstall.stdout);

		const ccGlobal = join(isolatedHome, '.commandcode');
		const port = await new Promise((resolvePort, reject) => {
			const s = net.createServer();
			s.once('error', reject);
			s.listen(0, '127.0.0.1', () => {
				const addr = s.address();
				const p = typeof addr === 'object' && addr ? addr.port : 0;
				s.close(() => resolvePort(p));
			});
		});
		const proxyJsonPath = join(ccGlobal, 'cursor-proxy.json');
		const proxyCfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		proxyCfg.port = port;
		writeFileSync(proxyJsonPath, `${JSON.stringify(proxyCfg, null, 2)}\n`, {mode: 0o600});
		chmodSync(proxyJsonPath, 0o600);
		assert.equal(spawnSync(process.execPath, [installer, 'install', '--global', '--yes', '--mod', 'cursor'], {encoding: 'utf8', env}).status, 0);

		const proxyScript = join(ccGlobal, 'scripts', 'cursor-proxy.mjs');
		const ens = spawnSync(process.execPath, [proxyScript, '--ensure'], {encoding: 'utf8', env});
		assert.equal(ens.status, 0, `--ensure failed: ${ens.stderr}`);
		daemonPid = JSON.parse(readFileSync(proxyJsonPath, 'utf8')).pid;
		assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);
		process.kill(daemonPid, 0);

		const globalSnapshotBefore = snapshotTree(ccGlobal);

		const projInstall = spawnSync(process.execPath, [installer, 'install', '--yes', '--project', projDir], {encoding: 'utf8', env});
		assert.equal(projInstall.status, 0, projInstall.stderr || projInstall.stdout);
		assert.ok(existsSync(join(projDir, '.commandcode', 'proflow.manifest.json')));

		const projUninstall = spawnSync(process.execPath, [installer, 'uninstall', '--project', projDir], {encoding: 'utf8', env});
		assert.equal(projUninstall.status, 0, projUninstall.stderr || projUninstall.stdout);
		assert.ok(!existsSync(join(projDir, '.commandcode', 'proflow.manifest.json')), 'project uninstall must remove project files');

		assert.doesNotThrow(() => process.kill(daemonPid, 0), 'project uninstall must never stop or signal global Cursor daemon');
		assert.deepEqual(snapshotTree(ccGlobal), globalSnapshotBefore, 'project uninstall must leave ~/.commandcode/ byte-for-byte untouched');
	} finally {
		spawnSync(process.execPath, [join(isolatedHome, '.commandcode', 'scripts', 'cursor-proxy.mjs'), '--stop'], {env, stdio: 'ignore', timeout: 5000});
		if (daemonPid) {
			try {
				process.kill(daemonPid, 'SIGKILL');
			} catch {
			}
		}
	}
	checks.push(name);
})();

rmSync(tmp, {recursive: true, force: true});

console.log(`\n✓ proflow target-location test — ${checks.length} checks passed\n`);
for (const name of checks) console.log(`  ✓ ${name}`);
console.log('');
