#!/usr/bin/env node
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {stripTypeScriptTypes} from 'node:module';
import {fileURLToPath} from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = join(ROOT, 'packages');
const EXPECTED_REPO_URL = 'git+https://github.com/nntoan/proflow.git';
const IMPORT_RE =
	/(?:^|[^\w$])(?:import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|export\s+(?:[\s\S]*?\s+from\s+)?|import\s*\(\s*)['"]([^'"]+)['"]/gm;

export function collectImportSpecifiers(source) {
	const specs = [];
	for (const match of source.matchAll(IMPORT_RE)) {
		specs.push(match[1]);
	}
	return specs;
}

export function walkMjsFiles(dir) {
	const files = [];
	if (!existsSync(dir)) return files;
	for (const entry of readdirSync(dir).sort()) {
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			files.push(...walkMjsFiles(full));
		} else if (entry.endsWith('.mjs')) {
			files.push(full);
		}
	}
	return files;
}

export function assertPayloadZeroDependencies(pkgName, manifest) {
	if (pkgName === 'cli') return;
	const deps = Object.keys(manifest.dependencies ?? {});
	assert.equal(
		deps.length,
		0,
		`packages/${pkgName}/package.json must declare zero runtime dependencies (found: ${deps.join(', ')})`,
	);
}

export function assertModSelfContainedErasable(filePath, source) {
	const stripped = stripTypeScriptTypes(source, {mode: 'strip'});
	assert.ok(stripped.length > 0, `${filePath}: stripTypeScriptTypes returned empty output`);
	for (const spec of collectImportSpecifiers(stripped)) {
		assert.ok(
			spec.startsWith('node:'),
			`${filePath}: mod entrypoint may import only node: built-ins (found "${spec}")`,
		);
	}
}

export function assertPayloadScriptNoBareImports(filePath, source) {
	for (const spec of collectImportSpecifiers(source)) {
		assert.ok(
			spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
			`${filePath}: payload script must use node: built-ins or relative imports (found "${spec}")`,
		);
	}
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
	const checks = [];
	const check = (name, fn) => {
		fn();
		checks.push(name);
	};

	const pkgDirs = readdirSync(PACKAGES_DIR).sort();

	check('every non-cli payload package declares zero runtime dependencies', () => {
		for (const dir of pkgDirs) {
			const manifest = JSON.parse(readFileSync(join(PACKAGES_DIR, dir, 'package.json'), 'utf8'));
			assertPayloadZeroDependencies(dir, manifest);
		}
	});

	check('every workspace package repository.url matches OIDC trusted publishing', () => {
		for (const dir of pkgDirs) {
			const manifest = JSON.parse(readFileSync(join(PACKAGES_DIR, dir, 'package.json'), 'utf8'));
			assert.equal(
				manifest.repository?.url,
				EXPECTED_REPO_URL,
				`packages/${dir}/package.json repository.url must be ${EXPECTED_REPO_URL}`,
			);
		}
	});

	check('every mod entrypoint uses erasable TypeScript and node:-only imports', () => {
		let count = 0;
		for (const dir of pkgDirs) {
			const modsDir = join(PACKAGES_DIR, dir, 'mods');
			if (!existsSync(modsDir)) continue;
			for (const entry of readdirSync(modsDir).sort()) {
				if (!entry.endsWith('.ts')) continue;
				const full = join(modsDir, entry);
				assertModSelfContainedErasable(full, readFileSync(full, 'utf8'));
				count += 1;
			}
		}
		assert.ok(count >= 5, `expected at least 5 mod entrypoints, found ${count}`);
	});

	check('every non-cli payload .mjs script avoids bare npm imports', () => {
		let count = 0;
		for (const dir of pkgDirs) {
			if (dir === 'cli') continue;
			for (const full of walkMjsFiles(join(PACKAGES_DIR, dir, 'scripts'))) {
				assertPayloadScriptNoBareImports(full, readFileSync(full, 'utf8'));
				count += 1;
			}
		}
		assert.ok(count >= 14, `expected at least 14 payload .mjs scripts, found ${count}`);
	});

	console.log(`\n✓ proflow constitution structural checks — ${checks.length} checks passed\n`);
	for (const name of checks) console.log(`  ✓ ${name}`);
	console.log('');
}
