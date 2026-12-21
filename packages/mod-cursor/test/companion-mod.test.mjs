#!/usr/bin/env node

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import net from 'node:net';
import {stripTypeScriptTypes} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
	assertRedacted,
	createMockHttpServer,
	createTempHome,
	makeHexSecret,
	makeJwt,
} from './helpers.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MOD_PATH = join(ROOT, 'packages', 'mod-cursor', 'mods', 'cursor.ts');

const suite = [];
const check = (name, fn) => suite.push([name, fn]);

async function loadCursorMod(uiOverrides = {}, securityOpts = undefined) {
	const source = readFileSync(MOD_PATH, 'utf8');
	const stripped = stripTypeScriptTypes(source, {mode: 'strip'});
	const url = 'data:text/javascript;base64,' + Buffer.from(stripped).toString('base64');
	const mod = await import(url);

	const commands = new Map();
	const registeredHooks = [];
	const eventListeners = new Map();
	const notifications = [];
	const statuses = [];
	const selectCalls = [];
	const inputCalls = [];
	const confirmCalls = [];
	const setModelCalls = [];
	const setEffortCalls = [];
	const cancelToolCalls = [];
	let currentModel = uiOverrides.currentModel ?? undefined;
	let currentEffort = uiOverrides.currentEffort ?? undefined;

	const cmd = {
		addCommand(command) {
			commands.set(command.name, command);
			return {dispose() {}};
		},
		hooks(h) {
			registeredHooks.push(h);
			return {dispose() {}};
		},
		on(event, handler) {
			if (!eventListeners.has(event)) eventListeners.set(event, []);
			eventListeners.get(event).push(handler);
			return {
				dispose() {
					const list = eventListeners.get(event);
					if (!list) return;
					const idx = list.indexOf(handler);
					if (idx >= 0) list.splice(idx, 1);
				},
			};
		},
		...(uiOverrides.omitCancelTool
			? {}
			: {
					cancelTool(toolCallId) {
						cancelToolCalls.push(toolCallId);
						return uiOverrides.cancelTool?.(toolCallId);
					},
				}),
		getModel() {
			return currentModel;
		},
		setModel(next) {
			setModelCalls.push(next);
			currentModel = next;
		},
		getEffort() {
			return currentEffort;
		},
		setEffort(next) {
			setEffortCalls.push(next);
			currentEffort = next;
		},
		ui: {
			async select(opts) {
				selectCalls.push(opts);
				if (uiOverrides.select) return uiOverrides.select(opts);
				return undefined;
			},
			async input(opts) {
				inputCalls.push(opts);
				if (uiOverrides.input) return uiOverrides.input(opts);
				return undefined;
			},
			async confirm(opts) {
				confirmCalls.push(opts);
				if (uiOverrides.confirm) return uiOverrides.confirm(opts);
				return false;
			},
			notify(msg) {
				notifications.push(String(msg));
			},
			setStatus(text) {
				statuses.push(text);
				return {dispose() {}};
			},
		},
	};

	mod.default(cmd, securityOpts);
	return {
		mod,
		cursor: commands.get('cursor'),
		hooks: registeredHooks,
		eventListeners,
		emitEvent(event, payload) {
			const handlers = eventListeners.get(event) ?? [];
			const results = [];
			for (const h of handlers) results.push(h(payload));
			return results;
		},
		notifications,
		statuses,
		selectCalls,
		inputCalls,
		confirmCalls,
		setModelCalls,
		setEffortCalls,
		cancelToolCalls,
		getCurrentModel: () => currentModel,
		getCurrentEffort: () => currentEffort,
	};
}

function writeProxyConfig(home, port, secret) {
	const p = join(home, '.commandcode', 'cursor-proxy.json');
	writeFileSync(
		p,
		JSON.stringify(
			{
				schemaVersion: 1,
				port,
				pid: process.pid,
				secret,
				startedAt: new Date().toISOString(),
				idleTimeoutMs: 600_000,
			},
			null,
			2,
		) + '\n',
		{mode: 0o600},
	);
	chmodSync(p, 0o600);
	return p;
}

async function withCursorHome(home, fn) {
	const prev = process.env.PROFLOW_CURSOR_HOME;
	process.env.PROFLOW_CURSOR_HOME = home;
	try {
		return await fn();
	} finally {
		if (prev === undefined) delete process.env.PROFLOW_CURSOR_HOME;
		else process.env.PROFLOW_CURSOR_HOME = prev;
	}
}

check('companion-mod: /cursor usage on absent or unknown subcommand', async () => {
	const {cursor} = await loadCursorMod();
	for (const args of ['', '   ', 'unknown']) {
		const res = await cursor.handler({args});
		assert.match(res?.message ?? '', /\/cursor login/);
		assert.match(res?.message ?? '', /\/cursor logout/);
		assert.match(res?.message ?? '', /\/cursor models/);
		assert.match(res?.message ?? '', /\/cursor status/);
	}
});

check('companion-mod: /cursor login offers 3 choices and completes pkce_browser flow without leaking secrets', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	const fakeAccessToken = makeJwt({sub: 'u_browser', email: 'browser@example.com'});
	const fakeRefreshToken = makeJwt({sub: 'u_browser', typ: 'rt'});

	let pollCount = 0;
	let refreshCalled = 0;

	const srv = await createMockHttpServer({
		'POST /control/auth/login': (req, res, {body}) => {
			assert.equal(req.headers.authorization, `Bearer ${secret}`);
			const payload = JSON.parse(body.toString('utf8'));
			res.statusCode = payload.action === 'pkce_start' ? 202 : 200;
			res.setHeader('content-type', 'application/json');
			if (payload.action === 'pkce_start') {
				res.end(
					JSON.stringify({
						ok: true,
						operationId: 'op_pkce_1',
						status: 'pending',
						authorizationUrl: 'https://cursor.com/loginDeepControl?challenge=abc&uuid=123&mode=login&redirectTarget=cli',
						pollAfterMs: 1,
					}),
				);
				return;
			}
			if (payload.action === 'pkce_poll') {
				pollCount += 1;
				if (pollCount === 1) {
					res.end(JSON.stringify({ok: true, operationId: 'op_pkce_1', status: 'pending', pollAfterMs: 1}));
					return;
				}
				res.end(
					JSON.stringify({
						ok: true,
						operationId: 'op_pkce_1',
						status: 'authenticated',
						auth: {
							authenticated: true,
							method: 'pkce_browser',
							account: 'browser@example.com',
							expiresAt: '2026-12-18T13:00:00.000Z',
							refreshable: true,
							needsReauth: false,
						},
					}),
				);
				return;
			}
			res.statusCode = 400;
			res.end(JSON.stringify({error: 'unexpected'}));
		},
		'POST /control/models/refresh': (_req, res) => {
			refreshCalled += 1;
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					catalog: {count: 2, updatedAt: '2026-12-18T12:00:00.000Z'},
					models: {object: 'list', data: [{id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4', reasoning_efforts: ['low', 'high']}]},
				}),
			);
		},
	});

	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const loaded = await loadCursorMod({
			select: async (opts) => {
				assert.equal(opts.options.length, 3, '/cursor login must offer exactly 3 choices');
				assert.deepEqual(
					opts.options.map((o) => o.value),
					['pkce_browser', 'api_key_exchange', 'local_import'],
				);
				return 'pkce_browser';
			},
		});

		const result = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'login'}));
		assert.equal(pollCount, 2);
		assert.equal(refreshCalled, 1);
		assert.ok(
			loaded.notifications.some((n) => n.includes('https://cursor.com/loginDeepControl?')),
			'browser URL must be displayed before polling completes',
		);
		assert.match(result?.message ?? '', /browser@example\.com/);
		assert.match(result?.message ?? '', /pkce_browser/);

		const allOutput = [result?.message ?? '', ...loaded.notifications, ...loaded.statuses.map(String)].join('\n');
		assertRedacted(allOutput, [secret, fakeAccessToken, fakeRefreshToken]);
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check('companion-mod: /cursor login api_key_exchange uses masked input and never leaks crsr_* key', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	const crsrKey = 'crsr_mod_masked_secret_key_42';

	const srv = await createMockHttpServer({
		'POST /control/auth/login': (req, res, {body}) => {
			assert.equal(req.headers.authorization, `Bearer ${secret}`);
			const payload = JSON.parse(body.toString('utf8'));
			assert.equal(payload.action, 'api_key_exchange');
			assert.equal(payload.apiKey, crsrKey);
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					auth: {
						authenticated: true,
						method: 'api_key_exchange',
						account: 'key-user@example.com',
						expiresAt: '2026-12-18T13:00:00.000Z',
						refreshable: false,
						needsReauth: false,
					},
				}),
			);
		},
		'POST /control/models/refresh': (_req, res) => {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({ok: true, catalog: {count: 1, updatedAt: '2026-12-18T12:00:00.000Z'}, models: {object: 'list', data: []}}));
		},
	});

	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const loaded = await loadCursorMod({
			select: async () => 'api_key_exchange',
			input: async (opts) => {
				assert.equal(opts.password, true, 'API key prompt must enable password/masked input');
				return crsrKey;
			},
		});

		const res = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'login'}));
		assert.match(res?.message ?? '', /key-user@example\.com/);
		assert.match(res?.message ?? '', /api_key_exchange/);

		const allOutput = [res?.message ?? '', ...loaded.notifications, ...loaded.statuses.map(String)].join('\n');
		assertRedacted(allOutput, [secret, crsrKey]);

		const badKey = 'sk_wrong_secret_value';
		const loadedBad = await loadCursorMod({
			select: async () => 'api_key_exchange',
			input: async () => badKey,
		});
		const badRes = await withCursorHome(tmp.home, () => loadedBad.cursor.handler({args: 'login'}));
		assert.match(badRes?.message ?? '', /crsr_/);
		assertRedacted(badRes?.message ?? '', [secret, badKey]);
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check('companion-mod: /cursor login local_import requires explicit confirmation and cancels when declined', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	const actions = [];

	const srv = await createMockHttpServer({
		'POST /control/auth/login': (_req, res, {body}) => {
			const payload = JSON.parse(body.toString('utf8'));
			actions.push(payload.action);
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			if (payload.action === 'import_preview') {
				res.end(
					JSON.stringify({
						ok: true,
						operationId: 'op_imp_1',
						source: 'macos_keychain',
						account: 'local-dev@example.com',
						refreshable: true,
					}),
				);
				return;
			}
			if (payload.action === 'import_cancel') {
				res.end(JSON.stringify({ok: true, operationId: payload.operationId, status: 'cancelled'}));
				return;
			}
			if (payload.action === 'import_commit') {
				assert.equal(payload.confirmAccount, 'local-dev@example.com');
				res.end(
					JSON.stringify({
						ok: true,
						auth: {
							authenticated: true,
							method: 'local_import',
							account: 'local-dev@example.com',
							expiresAt: '2026-12-18T13:00:00.000Z',
							refreshable: true,
							needsReauth: false,
						},
					}),
				);
			}
		},
		'POST /control/models/refresh': (_req, res) => {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({ok: true, catalog: {count: 1, updatedAt: '2026-12-18T12:00:00.000Z'}, models: {object: 'list', data: []}}));
		},
	});

	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const declined = await loadCursorMod({
			select: async () => 'local_import',
			confirm: async (opts) => {
				assert.match(opts.message ?? '', /local-dev@example\.com/);
				return false;
			},
		});
		const declineRes = await withCursorHome(tmp.home, () => declined.cursor.handler({args: 'login'}));
		assert.match(declineRes?.message ?? '', /cancel/i);
		assert.deepEqual(actions, ['import_preview', 'import_cancel']);

		actions.length = 0;
		const accepted = await loadCursorMod({
			select: async () => 'local_import',
			confirm: async () => true,
		});
		const acceptRes = await withCursorHome(tmp.home, () => accepted.cursor.handler({args: 'login'}));
		assert.deepEqual(actions, ['import_preview', 'import_commit']);
		assert.match(acceptRes?.message ?? '', /local-dev@example\.com/);
		assert.match(acceptRes?.message ?? '', /local_import/);
		assertRedacted(acceptRes?.message ?? '', [secret]);
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check('companion-mod: /cursor logout, /cursor models, and /cursor status report full sanitized state', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	const forbiddenToken = makeJwt({sub: 'never-leak'});

	const srv = await createMockHttpServer({
		'GET /control/status': (req, res) => {
			assert.equal(req.headers.authorization, `Bearer ${secret}`);
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					pid: 43210,
					port: srv.port,
					uptimeMs: 65_000,
					idleTimeoutMs: 600_000,
					activeSessions: 3,
					activeStreams: 2,
					suspendedRuns: 1,
					activeAuthOps: 0,
					activeCatalogOps: 1,
					auth: {
						authenticated: true,
						method: 'pkce_browser',
						account: 'status@example.com',
						expiresAt: '2026-12-18T14:00:00.000Z',
						refreshable: true,
						needsReauth: false,
					},
					catalog: {
						count: 8,
						updatedAt: '2026-12-18T12:00:00.000Z',
					},
				}),
			);
		},
		'GET /v1/models': (_req, res) => {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					object: 'list',
					data: [
						{id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4', reasoning_efforts: ['low', 'high']},
						{id: 'old-removed-model', display_name: 'Old Model', reasoning_efforts: []},
					],
				}),
			);
		},
		'POST /control/models/refresh': (_req, res) => {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					catalog: {count: 2, updatedAt: '2026-12-18T12:05:00.000Z'},
					models: {
						object: 'list',
						data: [
							{id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4', reasoning_efforts: ['low', 'medium', 'high']},
							{id: 'new-model-x', display_name: 'New Model X', reasoning_efforts: []},
						],
					},
				}),
			);
		},
		'POST /control/auth/logout': (_req, res) => {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					auth: {
						authenticated: false,
						method: null,
						account: null,
						expiresAt: null,
						refreshable: false,
						needsReauth: false,
					},
				}),
			);
		},
	});

	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const loaded = await loadCursorMod();

		const statusRes = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'status'}));
		const statusText = statusRes?.message ?? '';
		assert.match(statusText, /status@example\.com/);
		assert.match(statusText, /43210/);
		assert.match(statusText, /activeSessions[:\s]+3/i);
		assert.match(statusText, /activeStreams[:\s]+2/i);
		assert.match(statusText, /suspendedRuns[:\s]+1/i);
		assert.match(statusText, /activeAuthOps[:\s]+0/i);
		assert.match(statusText, /activeCatalogOps[:\s]+1/i);
		assert.match(statusText, /8/);
		assertRedacted(statusText, [secret, forbiddenToken]);

		const modelsRes = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'models'}));
		const modelsText = modelsRes?.message ?? '';
		assert.match(modelsText, /new-model-x/);
		assert.match(modelsText, /old-removed-model/);
		assert.match(modelsText, /\/model|\/reload/);
		assertRedacted(modelsText, [secret, forbiddenToken]);

		const logoutRes = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'logout'}));
		const logoutText = logoutRes?.message ?? '';
		assert.match(logoutText, /logged out/i);
		assertRedacted(logoutText, [secret, forbiddenToken]);
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check('companion-mod: rejects unsafe 0644 cursor-proxy.json with exact chmod 600 remediation', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	const proxyPath = writeProxyConfig(tmp.home, 41937, secret);
	chmodSync(proxyPath, 0o644);

	try {
		const loaded = await loadCursorMod();
		const res = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'status'}));
		assert.match(res?.message ?? '', new RegExp(`chmod 600 ${proxyPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
		assertRedacted(res?.message ?? '', [secret]);
	} finally {
		tmp.cleanup();
	}
});

check('companion-mod: /cursor login handles cancellation at menu, API-key prompt, and PKCE denial cleanly', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();

	const srv = await createMockHttpServer({
		'POST /control/auth/login': (_req, res, {body}) => {
			const payload = JSON.parse(body.toString('utf8'));
			res.statusCode = payload.action === 'pkce_start' ? 202 : 200;
			res.setHeader('content-type', 'application/json');
			if (payload.action === 'pkce_start') {
				res.end(
					JSON.stringify({
						ok: true,
						operationId: 'op_denied',
						status: 'pending',
						authorizationUrl: 'https://cursor.com/loginDeepControl?challenge=x&uuid=y&mode=login&redirectTarget=cli',
						pollAfterMs: 1,
					}),
				);
				return;
			}
			if (payload.action === 'pkce_poll') {
				res.end(JSON.stringify({ok: true, operationId: 'op_denied', status: 'denied', error: 'Browser login rejected (HTTP 403)'}));
				return;
			}
			res.end(JSON.stringify({ok: true, status: 'cancelled'}));
		},
	});
	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const m1 = await loadCursorMod({select: async () => undefined});
		const r1 = await withCursorHome(tmp.home, () => m1.cursor.handler({args: 'login'}));
		assert.match(r1?.message ?? '', /cancel/i);

		const m2 = await loadCursorMod({select: async () => 'api_key_exchange', input: async () => undefined});
		const r2 = await withCursorHome(tmp.home, () => m2.cursor.handler({args: 'login'}));
		assert.match(r2?.message ?? '', /cancel/i);

		const m3 = await loadCursorMod({select: async () => 'pkce_browser'});
		const r3 = await withCursorHome(tmp.home, () => m3.cursor.handler({args: 'login'}));
		assert.match(r3?.message ?? '', /denied/i);
		assertRedacted(r3?.message ?? '', [secret]);
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check('companion-mod: onSessionStart resume preserves available Cursor model+effort silently and prompts ONLY with Cursor models when unavailable', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();

	const srv = await createMockHttpServer({
		'GET /v1/models': (req, res) => {
			assert.equal(req.headers.authorization, `Bearer ${secret}`);
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					object: 'list',
					data: [
						{id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4', reasoning_efforts: ['low', 'medium', 'high']},
						{id: 'composer-1', display_name: 'Composer 1', reasoning_efforts: []},
					],
				}),
			);
		},
	});
	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const avail = await loadCursorMod({currentModel: 'cursor/claude-sonnet-4'});
		assert.ok(avail.hooks.length >= 1 && typeof avail.hooks[0].onSessionStart === 'function', 'must register onSessionStart hook');
		await withCursorHome(tmp.home, () =>
			avail.hooks[0].onSessionStart({source: 'resume', model: 'cursor/claude-sonnet-4', effort: 'high'}),
		);
		assert.equal(avail.selectCalls.length, 0);
		assert.equal(avail.notifications.length, 0);
		assert.equal(avail.setModelCalls.length, 0);

		await withCursorHome(tmp.home, () =>
			avail.hooks[0].onSessionStart({source: 'new', model: 'cursor/removed-model'}),
		);
		await withCursorHome(tmp.home, () =>
			avail.hooks[0].onSessionStart({source: 'resume', model: 'anthropic/claude-sonnet-4'}),
		);
		assert.equal(avail.selectCalls.length, 0);
		assert.equal(avail.setModelCalls.length, 0);

		const replaced = await loadCursorMod({
			currentModel: 'cursor/removed-model',
			select: async (opts) => {
				assert.deepEqual(
					opts.options.map((o) => o.value),
					['cursor/claude-sonnet-4', 'cursor/composer-1'],
					'resume replacement picker must contain ONLY current Cursor models',
				);
				return 'cursor/composer-1';
			},
		});
		await withCursorHome(tmp.home, () =>
			replaced.hooks[0].onSessionStart({source: 'resume', model: 'cursor/removed-model'}),
		);
		assert.equal(replaced.selectCalls.length, 1);
		assert.ok(
			replaced.notifications.some((n) => n.includes('removed-model')),
			'must notify naming the removed model',
		);
		assert.deepEqual(replaced.setModelCalls, ['cursor/composer-1']);
		assert.equal(replaced.getCurrentModel(), 'cursor/composer-1');

		const badEffort = await loadCursorMod({
			currentModel: 'cursor/claude-sonnet-4',
			currentEffort: 'max',
			select: async (opts) => {
				assert.deepEqual(
					opts.options.map((o) => o.value),
					['low', 'medium', 'high', '__switch_model__'],
					'effort replacement picker must offer supported efforts plus switch-model option',
				);
				return 'high';
			},
		});
		await withCursorHome(tmp.home, () =>
			badEffort.hooks[0].onSessionStart({source: 'resume', model: 'cursor/claude-sonnet-4', effort: 'max'}),
		);
		assert.equal(badEffort.selectCalls.length, 1);
		assert.ok(badEffort.notifications.some((n) => n.includes('max')));
		assert.deepEqual(badEffort.setModelCalls, []);
		assert.deepEqual(badEffort.setEffortCalls, ['high']);
		assert.equal(badEffort.getCurrentModel(), 'cursor/claude-sonnet-4');
		assert.equal(badEffort.getCurrentEffort(), 'high');

		const badEffortCancel = await loadCursorMod({
			currentModel: 'cursor/claude-sonnet-4',
			currentEffort: 'max',
			select: async () => undefined,
		});
		await withCursorHome(tmp.home, () =>
			badEffortCancel.hooks[0].onSessionStart({source: 'resume', model: 'cursor/claude-sonnet-4', effort: 'max'}),
		);
		assert.equal(badEffortCancel.selectCalls.length, 1);
		assert.deepEqual(badEffortCancel.setModelCalls, []);
		assert.deepEqual(badEffortCancel.setEffortCalls, []);
		assert.equal(badEffortCancel.getCurrentModel(), 'cursor/claude-sonnet-4');
		assert.equal(badEffortCancel.getCurrentEffort(), 'max');

		let switchStep = 0;
		const badEffortSwitch = await loadCursorMod({
			currentModel: 'cursor/claude-sonnet-4',
			currentEffort: 'max',
			select: async (opts) => {
				switchStep += 1;
				if (switchStep === 1) return '__switch_model__';
				assert.deepEqual(
					opts.options.map((o) => o.value),
					['cursor/claude-sonnet-4', 'cursor/composer-1'],
				);
				return 'cursor/composer-1';
			},
		});
		await withCursorHome(tmp.home, () =>
			badEffortSwitch.hooks[0].onSessionStart({source: 'resume', model: 'cursor/claude-sonnet-4', effort: 'max'}),
		);
		assert.equal(badEffortSwitch.selectCalls.length, 2);
		assert.deepEqual(badEffortSwitch.setModelCalls, ['cursor/composer-1']);
		assert.deepEqual(badEffortSwitch.setEffortCalls, [null]);
		assert.equal(badEffortSwitch.getCurrentModel(), 'cursor/composer-1');
		assert.equal(badEffortSwitch.getCurrentEffort(), null);

		let modelAndEffortStep = 0;
		const replacedWithEffort = await loadCursorMod({
			currentModel: 'cursor/removed-model',
			currentEffort: 'max',
			select: async (opts) => {
				modelAndEffortStep += 1;
				if (modelAndEffortStep === 1) return 'cursor/claude-sonnet-4';
				assert.deepEqual(
					opts.options.map((o) => o.value),
					['low', 'medium', 'high'],
				);
				return 'medium';
			},
		});
		await withCursorHome(tmp.home, () =>
			replacedWithEffort.hooks[0].onSessionStart({source: 'resume', model: 'cursor/removed-model', effort: 'max'}),
		);
		assert.equal(replacedWithEffort.selectCalls.length, 2);
		assert.deepEqual(replacedWithEffort.setModelCalls, ['cursor/claude-sonnet-4']);
		assert.deepEqual(replacedWithEffort.setEffortCalls, ['medium']);
		assert.equal(replacedWithEffort.getCurrentModel(), 'cursor/claude-sonnet-4');
		assert.equal(replacedWithEffort.getCurrentEffort(), 'medium');

		let cancelEffortStep = 0;
		const cancelSecondPrompt = await loadCursorMod({
			currentModel: 'cursor/removed-model',
			currentEffort: 'max',
			select: async () => {
				cancelEffortStep += 1;
				return cancelEffortStep === 1 ? 'cursor/claude-sonnet-4' : undefined;
			},
		});
		await withCursorHome(tmp.home, () =>
			cancelSecondPrompt.hooks[0].onSessionStart({source: 'resume', model: 'cursor/removed-model', effort: 'max'}),
		);
		assert.equal(cancelSecondPrompt.selectCalls.length, 2);
		assert.deepEqual(cancelSecondPrompt.setModelCalls, []);
		assert.deepEqual(cancelSecondPrompt.setEffortCalls, []);
		assert.equal(cancelSecondPrompt.getCurrentModel(), 'cursor/removed-model');
		assert.equal(cancelSecondPrompt.getCurrentEffort(), 'max');

		const cancelled = await loadCursorMod({
			currentModel: 'cursor/removed-model',
			select: async () => undefined,
		});
		await withCursorHome(tmp.home, () =>
			cancelled.hooks[0].onSessionStart({source: 'resume'}),
		);
		assert.equal(cancelled.selectCalls.length, 1);
		assert.deepEqual(cancelled.setModelCalls, []);
		assert.equal(cancelled.getCurrentModel(), 'cursor/removed-model');
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check('companion-mod: onSessionStart resume falls back to cached 0600 cursor-models.json when daemon is offline', async () => {
	const tmp = createTempHome();
	const modelsPath = join(tmp.home, '.commandcode', 'cursor-models.json');
	writeFileSync(
		modelsPath,
		JSON.stringify(
			{
				schemaVersion: 1,
				accountId: 'u_cached',
				fetchedAt: '2026-12-18T12:00:00.000Z',
				models: {
					'composer-1': {
						id: 'composer-1',
						displayName: 'Composer 1',
						reasoningEfforts: [],
					},
				},
			},
			null,
			2,
		) + '\n',
		{mode: 0o600},
	);
	chmodSync(modelsPath, 0o600);

	try {
		const loaded = await loadCursorMod({
			currentModel: 'cursor/gone-model',
			select: async (opts) => {
				assert.deepEqual(
					opts.options.map((o) => o.value),
					['cursor/composer-1'],
				);
				return 'cursor/composer-1';
			},
		});
		await withCursorHome(tmp.home, () =>
			loaded.hooks[0].onSessionStart({source: 'resume', model: 'cursor/gone-model'}),
		);
		assert.equal(loaded.selectCalls.length, 1);
		assert.deepEqual(loaded.setModelCalls, ['cursor/composer-1']);
	} finally {
		tmp.cleanup();
	}
});

check('companion-mod: forwards allowlisted, strictly redacted POST /control/event payloads for all 6 lifecycle events with 202 Accepted', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	const leakedArg = 'SUPER_SECRET_TOOL_ARG_VALUE';
	const leakedStdout = 'SUPER_SECRET_STDOUT_OUTPUT';
	const leakedStderr = 'SUPER_SECRET_STDERR_OUTPUT';
	const leakedEnv = 'SUPER_SECRET_ENV_TOKEN';
	const leakedHeader = 'SUPER_SECRET_AUTH_HEADER';
	const leakedApiKey = 'crsr_never_forward_this_key';
	const leakedJwt = makeJwt({sub: 'never-forward-jwt'});

	const received = [];
	const srv = await createMockHttpServer({
		'POST /control/event': (req, res, {body}) => {
			assert.equal(req.headers.authorization, `Bearer ${secret}`);
			assert.equal(req.headers.host, `127.0.0.1:${srv.port}`);
			const rawBody = body.toString('utf8');
			assertRedacted(rawBody, [
				secret,
				leakedArg,
				leakedStdout,
				leakedStderr,
				leakedEnv,
				leakedHeader,
				leakedApiKey,
				leakedJwt,
			]);
			received.push(JSON.parse(rawBody));
			res.statusCode = 202;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({ok: true, accepted: true}));
		},
	});
	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const loaded = await loadCursorMod();
		for (const ev of ['tool_errored', 'tool_hook_blocked', 'tool_denied', 'run_end', 'interrupted', 'tool_update']) {
			assert.ok(
				(loaded.eventListeners.get(ev)?.length ?? 0) >= 1,
				`companion mod must subscribe via cmd.on('${ev}', ...)`,
			);
		}

		await withCursorHome(tmp.home, async () => {
			loaded.emitEvent('tool_errored', {
				toolCallId: 'toolu_err_1',
				toolName: 'shell_command',
				message: `Command failed with ${leakedApiKey} and ${leakedJwt}`,
				args: {cmd: leakedArg},
				stdout: leakedStdout,
				stderr: leakedStderr,
				env: {SECRET: leakedEnv},
				headers: {authorization: leakedHeader},
			});
			loaded.emitEvent('tool_hook_blocked', {
				toolCallId: 'toolu_blk_1',
				toolName: 'shell_command',
				reason: 'Blocked by safety guard',
				args: {cmd: leakedArg},
				env: {SECRET: leakedEnv},
			});
			loaded.emitEvent('tool_denied', {
				toolCallId: 'toolu_den_1',
				toolName: 'shell_command',
				redirected: false,
				reason: 'Permission denied',
				args: {cmd: leakedArg},
				output: leakedStdout,
			});
			loaded.emitEvent('run_end', {
				sessionId: 'sess_safe_1',
				toolCallIds: ['toolu_den_1'],
				env: {SECRET: leakedEnv},
				headers: {authorization: leakedHeader},
			});
			loaded.emitEvent('interrupted', {
				sessionId: 'sess_safe_2',
				toolCallIds: ['toolu_int_1'],
				stdout: leakedStdout,
			});
			loaded.emitEvent('tool_update', {
				toolCallId: 'toolu_upd_1',
				chunk: leakedStdout,
				stdout: leakedStdout,
				stderr: leakedStderr,
				args: {cmd: leakedArg},
				env: {SECRET: leakedEnv},
				headers: {authorization: leakedHeader},
			});

			for (let i = 0; i < 50 && received.length < 6; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
		});

		assert.equal(received.length, 6, `expected all 6 /control/event payloads, received ${received.length}`);

		const byType = Object.fromEntries(received.map((r) => [r.type, r]));
		assert.deepEqual(Object.keys(byType.tool_errored).sort(), ['message', 'toolCallId', 'toolName', 'type']);
		assert.equal(byType.tool_errored.toolCallId, 'toolu_err_1');
		assert.equal(byType.tool_errored.toolName, 'shell_command');

		assert.deepEqual(Object.keys(byType.tool_hook_blocked).sort(), ['reason', 'toolCallId', 'toolName', 'type']);
		assert.equal(byType.tool_hook_blocked.reason, 'Blocked by safety guard');

		assert.deepEqual(Object.keys(byType.tool_denied).sort(), ['reason', 'redirected', 'toolCallId', 'toolName', 'type']);
		assert.equal(byType.tool_denied.redirected, false);

		assert.deepEqual(byType.run_end, {type: 'run_end', sessionId: 'sess_safe_1', toolCallIds: ['toolu_den_1']});
		assert.deepEqual(byType.interrupted, {type: 'interrupted', sessionId: 'sess_safe_2', toolCallIds: ['toolu_int_1']});

		assert.deepEqual(byType.tool_update, {type: 'tool_update', toolCallId: 'toolu_upd_1'});
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check('companion-mod: POST /control/event forwarding is nonblocking and aborts hung/down daemon within <= 250 ms', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	let requestClosedAt = 0;
	let requestStartedAt = 0;

	const hungServer = await createMockHttpServer({
		'POST /control/event': (req) => {
			requestStartedAt = Date.now();
			req.on('close', () => {
				requestClosedAt = Date.now();
			});
		},
	});
	writeProxyConfig(tmp.home, hungServer.port, secret);

	try {
		const loaded = await loadCursorMod();
		await withCursorHome(tmp.home, async () => {
			const scheduledDelays = [];
			const origSetTimeout = globalThis.setTimeout;
			globalThis.setTimeout = (fn, delay, ...args) => {
				scheduledDelays.push(delay);
				return origSetTimeout(fn, delay, ...args);
			};
			try {
				const t0 = Date.now();
				const ret = loaded.emitEvent('tool_denied', {
					toolCallId: 'toolu_hung_1',
					toolName: 'shell_command',
					redirected: false,
					reason: 'Denied',
				});
				const syncElapsed = Date.now() - t0;
				assert.ok(syncElapsed < 50, `hook handler must be nonblocking (< 50 ms), took ${syncElapsed}ms`);
				assert.ok(ret.every((v) => v === undefined), 'event listener must not return a Promise to block Command Code');
			} finally {
				globalThis.setTimeout = origSetTimeout;
			}
			assert.ok(
				scheduledDelays.some((d) => typeof d === 'number' && d > 0 && d <= 250),
				`must schedule a hard-abort timeout strictly <= 250ms (saw ${JSON.stringify(scheduledDelays)})`,
			);

			for (let i = 0; i < 40 && requestClosedAt === 0; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			assert.ok(requestStartedAt > 0, 'POST /control/event should have reached the mock server');
			assert.ok(requestClosedAt > 0, 'hung POST /control/event must be aborted by timeout');
			const timeoutElapsed = requestClosedAt - requestStartedAt;
			assert.ok(timeoutElapsed <= 250, `hung POST /control/event must abort within <= 250ms (saw ${timeoutElapsed}ms)`);
		});

		await hungServer.close();
		await withCursorHome(tmp.home, async () => {
			const t0 = Date.now();
			loaded.emitEvent('run_end', {sessionId: 'sess_down', toolCallIds: ['toolu_down']});
			assert.ok(Date.now() - t0 < 50, 'down daemon must never block event emission');
			await new Promise((r) => setTimeout(r, 50));
		});
	} finally {
		await hungServer.close().catch(() => undefined);
		tmp.cleanup();
	}
});

check('companion-mod: on-demand --ensure starts stopped daemon silently without leaking secret and returns sanitized status with activeSessions and activeCatalogOps', async () => {
	const tmp = createTempHome('mod-cursor-ensure-');
	const ccDir = join(tmp.home, '.commandcode');
	const scriptsDir = join(ccDir, 'scripts');
	mkdirSync(scriptsDir, {recursive: true});
	cpSync(join(ROOT, 'packages', 'mod-cursor', 'scripts', 'cursor-proxy.mjs'), join(scriptsDir, 'cursor-proxy.mjs'));
	cpSync(join(ROOT, 'packages', 'mod-cursor', 'scripts', 'cursor-proxy'), join(scriptsDir, 'cursor-proxy'), {recursive: true});

	const port = await new Promise((resolvePort, reject) => {
		const s = net.createServer();
		s.once('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const addr = s.address();
			const p = typeof addr === 'object' && addr ? addr.port : 0;
			s.close(() => resolvePort(p));
		});
	});
	const secret = makeHexSecret();
	const proxyJsonPath = join(ccDir, 'cursor-proxy.json');
	writeFileSync(
		proxyJsonPath,
		`${JSON.stringify({schemaVersion: 1, port, pid: null, secret, startedAt: null, idleTimeoutMs: 600_000}, null, 2)}\n`,
		{mode: 0o600},
	);
	chmodSync(proxyJsonPath, 0o600);

	const env = {...process.env, HOME: tmp.home, PROFLOW_CURSOR_HOME: tmp.home};

	try {
		const loaded = await loadCursorMod();
		const statusRes = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'status'}));
		const text = statusRes?.message ?? '';
		assert.match(text, /Cursor Status:/i, `expected live status after on-demand --ensure (got: ${text})`);
		assert.match(text, new RegExp(`port ${port}`));
		assert.match(text, /activeSessions:\s*0/i);
		assert.match(text, /activeCatalogOps:\s*0/i);

		const allOutput = [text, ...loaded.notifications, ...loaded.statuses.map(String)].join('\n');
		assertRedacted(allOutput, [secret]);

		const cfgAfter = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		assert.ok(Number.isInteger(cfgAfter.pid) && cfgAfter.pid > 0, 'on-demand --ensure must record live daemon pid');
		assert.ok(existsSync(join(ccDir, 'cursor-proxy.lock')), 'on-demand --ensure must leave serving lockfile');
	} finally {
		spawnSync(process.execPath, [join(scriptsDir, 'cursor-proxy.mjs'), '--stop'], {env, stdio: 'ignore', timeout: 5000});
		try {
			const cfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
			if (typeof cfg?.pid === 'number' && cfg.pid > 0) process.kill(cfg.pid, 'SIGKILL');
		} catch (_err) {
			void _err;
		}
		tmp.cleanup();
	}
});

check('companion-mod: redacts accessToken, refreshToken, crsr_*, Bearer tokens, and 64-hex secret across all /cursor error outputs', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	const accessToken = makeJwt({sub: 'u_err_mod', email: 'err@example.com'});
	const refreshToken = makeJwt({sub: 'u_err_mod', typ: 'rt'});
	const crsrKey = 'crsr_companion_err_secret_999';
	const opaqueBearer = 'opaque_bearer_secret_xyz123';
	const leaked = `boom ${secret} ${accessToken} ${refreshToken} ${crsrKey} Bearer ${opaqueBearer}`;
	const allSecrets = [secret, accessToken, refreshToken, crsrKey, opaqueBearer];

	const srv = await createMockHttpServer({
		'GET /control/status': (_req, res) => {
			res.statusCode = 500;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({type: 'error', error: {type: 'api_error', message: leaked}}));
		},
		'GET /v1/models': (_req, res) => {
			res.statusCode = 500;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({type: 'error', error: {type: 'api_error', message: leaked}}));
		},
		'POST /control/models/refresh': (_req, res) => {
			res.statusCode = 502;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({type: 'error', error: {type: 'api_error', message: leaked}}));
		},
		'POST /control/auth/logout': (_req, res) => {
			res.statusCode = 500;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({type: 'error', error: {type: 'api_error', message: leaked}}));
		},
		'POST /control/auth/login': (_req, res) => {
			res.statusCode = 401;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({type: 'error', error: {type: 'authentication_error', message: leaked}}));
		},
	});
	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const loaded = await loadCursorMod({
			select: async () => 'api_key_exchange',
			input: async () => crsrKey,
		});

		for (const sub of ['status', 'models', 'logout', 'login']) {
			const res = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: sub}));
			assert.ok(typeof res?.message === 'string' && res.message.length > 0, `/cursor ${sub} must return an error message`);
			assertRedacted(res.message, allSecrets);
		}
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check('companion-mod: onSessionStart offline resume refuses unsafe 0644 cursor-models.json', async () => {
	const tmp = createTempHome();
	const modelsPath = join(tmp.home, '.commandcode', 'cursor-models.json');
	writeFileSync(
		modelsPath,
		JSON.stringify(
			{
				schemaVersion: 1,
				accountId: 'u_unsafe',
				fetchedAt: '2026-12-18T12:00:00.000Z',
				models: {'composer-1': {id: 'composer-1', displayName: 'Composer 1', reasoningEfforts: []}},
			},
			null,
			2,
		) + '\n',
		{mode: 0o644},
	);
	chmodSync(modelsPath, 0o644);

	try {
		const loaded = await loadCursorMod({
			currentModel: 'cursor/gone-model',
			select: async () => 'cursor/composer-1',
		});
		await withCursorHome(tmp.home, () =>
			loaded.hooks[0].onSessionStart({source: 'resume', model: 'cursor/gone-model'}),
		);
		assert.equal(loaded.selectCalls.length, 0, 'unsafe 0644 cursor-models.json must not be loaded');
		assert.equal(loaded.setModelCalls.length, 0);
	} finally {
		tmp.cleanup();
	}
});

check('companion-mod: rejects exact non-0600 modes (0700, 0400, 0000, 0644) on cursor-proxy.json and cursor-models.json (R009)', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	const proxyPath = writeProxyConfig(tmp.home, 41937, secret);
	const modelsPath = join(tmp.home, '.commandcode', 'cursor-models.json');
	writeFileSync(
		modelsPath,
		JSON.stringify(
			{
				schemaVersion: 1,
				accountId: 'u_perm',
				fetchedAt: '2026-12-18T12:00:00.000Z',
				models: {'composer-1': {id: 'composer-1', displayName: 'Composer 1', reasoningEfforts: []}},
			},
			null,
			2,
		) + '\n',
		{mode: 0o600},
	);

	try {
		const loaded = await loadCursorMod();
		const escaped = proxyPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		for (const badMode of [0o700, 0o400, 0o000, 0o644]) {
			chmodSync(proxyPath, badMode);
			const res = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'status'}));
			assert.match(
				res?.message ?? '',
				new RegExp(`chmod 600 ${escaped}`),
				`mode 0${badMode.toString(8)} must be rejected with chmod 600 remediation`,
			);
			assertRedacted(res?.message ?? '', [secret]);
		}
		chmodSync(proxyPath, 0o600);

		for (const badMode of [0o700, 0o400, 0o000, 0o644]) {
			chmodSync(modelsPath, badMode);
			const offline = await loadCursorMod({
				currentModel: 'cursor/gone-model',
				select: async () => 'cursor/composer-1',
			});
			writeProxyConfig(tmp.home, 1, secret);
			await withCursorHome(tmp.home, () =>
				offline.hooks[0].onSessionStart({source: 'resume', model: 'cursor/gone-model'}),
			);
			assert.equal(
				offline.selectCalls.length,
				0,
				`cursor-models.json mode 0${badMode.toString(8)} must be rejected`,
			);
		}
		chmodSync(modelsPath, 0o600);
	} finally {
		try {
			chmodSync(proxyPath, 0o600);
			chmodSync(modelsPath, 0o600);
		} catch (_err) {
			void _err;
		}
		tmp.cleanup();
	}
});

check('companion-mod: PKCE login cancels immediately via pkce_cancel on session interrupted / run_end (R043)', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();

	for (const triggerEvent of ['interrupted', 'run_end']) {
		const actions = [];
		const cancelledOps = [];
		let pollStartedResolve;
		const pollStarted = new Promise((r) => {
			pollStartedResolve = r;
		});

		const srv = await createMockHttpServer({
			'POST /control/auth/login': (_req, res, {body}) => {
				const payload = JSON.parse(body.toString('utf8'));
				actions.push(payload.action);
				res.setHeader('content-type', 'application/json');
				if (payload.action === 'pkce_start') {
					res.statusCode = 202;
					res.end(
						JSON.stringify({
							ok: true,
							operationId: `op_int_${triggerEvent}`,
							status: 'pending',
							authorizationUrl: 'https://cursor.com/loginDeepControl?challenge=c&uuid=u&mode=login&redirectTarget=cli',
							pollAfterMs: 5000,
						}),
					);
					pollStartedResolve();
					return;
				}
				if (payload.action === 'pkce_cancel') {
					cancelledOps.push(payload.operationId);
					res.statusCode = 200;
					res.end(JSON.stringify({ok: true, operationId: payload.operationId, status: 'cancelled'}));
					return;
				}
				res.statusCode = 200;
				res.end(JSON.stringify({ok: true, operationId: payload.operationId, status: 'pending', pollAfterMs: 5000}));
			},
			'POST /control/event': (_req, res) => {
				res.statusCode = 202;
				res.end(JSON.stringify({ok: true, accepted: true}));
			},
		});
		writeProxyConfig(tmp.home, srv.port, secret);

		try {
			const loaded = await loadCursorMod({select: async () => 'pkce_browser'});
			const loginPromise = withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'login'}));
			await pollStarted;
			await new Promise((r) => setTimeout(r, 20));
			loaded.emitEvent(triggerEvent, {sessionId: 'sess_pkce_int'});
			const res = await loginPromise;
			assert.match(res?.message ?? '', /cancel/i, `${triggerEvent} must cancel PKCE login`);
			assert.deepEqual(cancelledOps, [`op_int_${triggerEvent}`], `${triggerEvent} must invoke pkce_cancel in finally`);
			assert.ok(actions.includes('pkce_cancel'));
		} finally {
			await srv.close();
		}
	}
	tmp.cleanup();
});

check('companion-mod: api_key_exchange scopes crsr_* strictly to exchange and handles empty usable-model catalog on resume (R042, R054)', async () => {
	const tmp = createTempHome();
	const secret = makeHexSecret();
	const crsrKey = 'crsr_isolated_scope_secret_777';

	const srv = await createMockHttpServer({
		'POST /control/auth/login': (_req, res) => {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					auth: {
						authenticated: true,
						method: 'api_key_exchange',
						account: 'isolated@example.com',
						expiresAt: '2026-12-18T13:00:00.000Z',
						refreshable: false,
						needsReauth: false,
					},
				}),
			);
		},
		'POST /control/models/refresh': (_req, res) => {
			res.statusCode = 502;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({error: {message: 'Upstream catalog unavailable'}}));
		},
		'GET /v1/models': (_req, res) => {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({object: 'list', data: []}));
		},
	});
	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const loaded = await loadCursorMod({
			select: async () => 'api_key_exchange',
			input: async () => crsrKey,
		});
		const res = await withCursorHome(tmp.home, () => loaded.cursor.handler({args: 'login'}));
		assert.match(res?.message ?? '', /isolated@example\.com/);
		assert.match(res?.message ?? '', /Catalog refresh failed/i);
		assertRedacted(res?.message ?? '', [secret, crsrKey]);

		const emptyResume = await loadCursorMod({currentModel: 'cursor/claude-sonnet-4'});
		await withCursorHome(tmp.home, () =>
			emptyResume.hooks[0].onSessionStart({source: 'resume', model: 'cursor/claude-sonnet-4', effort: 'high'}),
		);
		assert.equal(emptyResume.selectCalls.length, 0);
		assert.equal(emptyResume.setModelCalls.length, 0);
		assert.equal(emptyResume.setEffortCalls.length, 0);
		assert.ok(emptyResume.notifications.some((n) => /no cursor models/i.test(n)));
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});


check('companion-mod: onSessionStart clears stale effort via setEffort(null) on non-reasoning replacement or non-reasoning resumed model (R002)', async () => {
	const tmp = createTempHome('mod-cursor-r002-clear-');
	const secret = makeHexSecret();
	const srv = await createMockHttpServer({
		'GET /v1/models': (req, res) => {
			assert.equal(req.headers.authorization, `Bearer ${secret}`);
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					object: 'list',
					data: [
						{id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4', reasoning_efforts: ['low', 'medium', 'high']},
						{id: 'composer-1', display_name: 'Composer 1', reasoning_efforts: []},
					],
				}),
			);
		},
	});

	try {
		writeProxyConfig(tmp.home, srv.port, secret);

		const nonReasoningReplacement = await loadCursorMod({
			currentModel: 'cursor/removed-model',
			currentEffort: 'max',
			select: async () => 'cursor/composer-1',
		});
		await withCursorHome(tmp.home, () =>
			nonReasoningReplacement.hooks[0].onSessionStart({
				source: 'resume',
				model: 'cursor/removed-model',
				effort: 'max',
			}),
		);
		assert.equal(nonReasoningReplacement.selectCalls.length, 1);
		assert.deepEqual(nonReasoningReplacement.setModelCalls, ['cursor/composer-1']);
		assert.deepEqual(nonReasoningReplacement.setEffortCalls, [null]);
		assert.equal(nonReasoningReplacement.getCurrentModel(), 'cursor/composer-1');
		assert.equal(nonReasoningReplacement.getCurrentEffort(), null);

		const keepAndClear = await loadCursorMod({
			currentModel: 'cursor/composer-1',
			currentEffort: 'max',
			select: async (opts) => {
				assert.deepEqual(
					opts.options.map((o) => o.value),
					['__clear_effort__', '__switch_model__'],
				);
				return '__clear_effort__';
			},
		});
		await withCursorHome(tmp.home, () =>
			keepAndClear.hooks[0].onSessionStart({
				source: 'resume',
				model: 'cursor/composer-1',
				effort: 'max',
			}),
		);
		assert.equal(keepAndClear.selectCalls.length, 1);
		assert.deepEqual(keepAndClear.setModelCalls, []);
		assert.deepEqual(keepAndClear.setEffortCalls, [null]);
		assert.equal(keepAndClear.getCurrentModel(), 'cursor/composer-1');
		assert.equal(keepAndClear.getCurrentEffort(), null);

		const cancelClear = await loadCursorMod({
			currentModel: 'cursor/composer-1',
			currentEffort: 'max',
			select: async () => undefined,
		});
		await withCursorHome(tmp.home, () =>
			cancelClear.hooks[0].onSessionStart({
				source: 'resume',
				model: 'cursor/composer-1',
				effort: 'max',
			}),
		);
		assert.deepEqual(cancelClear.setModelCalls, []);
		assert.deepEqual(cancelClear.setEffortCalls, []);
		assert.equal(cancelClear.getCurrentEffort(), 'max');

		let step = 0;
		const switchToReasoning = await loadCursorMod({
			currentModel: 'cursor/composer-1',
			currentEffort: 'max',
			select: async () => {
				step += 1;
				if (step === 1) return '__switch_model__';
				if (step === 2) return 'cursor/claude-sonnet-4';
				return 'high';
			},
		});
		await withCursorHome(tmp.home, () =>
			switchToReasoning.hooks[0].onSessionStart({
				source: 'resume',
				model: 'cursor/composer-1',
				effort: 'max',
			}),
		);
		assert.equal(switchToReasoning.selectCalls.length, 3);
		assert.deepEqual(switchToReasoning.setModelCalls, ['cursor/claude-sonnet-4']);
		assert.deepEqual(switchToReasoning.setEffortCalls, ['high']);
		assert.equal(switchToReasoning.getCurrentModel(), 'cursor/claude-sonnet-4');
		assert.equal(switchToReasoning.getCurrentEffort(), 'high');
	} finally {
		await srv.close();
		tmp.cleanup();
	}

	const tmpSingle = createTempHome('mod-cursor-r002-single-');
	try {
		writeFileSync(
			join(tmpSingle.commandcodeDir, 'cursor-models.json'),
			JSON.stringify({
				schemaVersion: 1,
				accountId: 'u_single',
				fetchedAt: '2026-12-18T12:00:00.000Z',
				models: {'composer-1': {displayName: 'Composer 1', reasoningEfforts: []}},
			}),
			{mode: 0o600},
		);
		chmodSync(join(tmpSingle.commandcodeDir, 'cursor-models.json'), 0o600);

		const confirmedSingle = await loadCursorMod({
			currentModel: 'cursor/composer-1',
			currentEffort: 'max',
			confirm: async () => true,
		});
		await withCursorHome(tmpSingle.home, () =>
			confirmedSingle.hooks[0].onSessionStart({
				source: 'resume',
				model: 'cursor/composer-1',
				effort: 'max',
			}),
		);
		assert.equal(confirmedSingle.confirmCalls.length, 1);
		assert.deepEqual(confirmedSingle.setEffortCalls, [null]);
		assert.equal(confirmedSingle.getCurrentEffort(), null);

		const declinedSingle = await loadCursorMod({
			currentModel: 'cursor/composer-1',
			currentEffort: 'max',
			confirm: async () => false,
		});
		await withCursorHome(tmpSingle.home, () =>
			declinedSingle.hooks[0].onSessionStart({
				source: 'resume',
				model: 'cursor/composer-1',
				effort: 'max',
			}),
		);
		assert.equal(declinedSingle.confirmCalls.length, 1);
		assert.deepEqual(declinedSingle.setEffortCalls, []);
		assert.equal(declinedSingle.getCurrentEffort(), 'max');
	} finally {
		tmpSingle.cleanup();
	}
});

check('companion-mod: win32 ACL check via icacls enforces owner-only access on cursor-proxy.json and cursor-models.json and fails closed (R009)', async () => {
	const tmp = createTempHome('mod-cursor-r009-win32-');
	const secret = makeHexSecret();
	const srv = await createMockHttpServer({
		'GET /control/status': (req, res) => {
			assert.equal(req.headers.authorization, `Bearer ${secret}`);
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					pid: 1234,
					port: srv.port,
					uptimeMs: 1000,
					idleTimeoutMs: 600_000,
					activeSessions: 0,
					activeStreams: 0,
					suspendedRuns: 0,
					activeAuthOps: 0,
					activeCatalogOps: 0,
					auth: {
						authenticated: false,
						method: null,
						account: null,
						expiresAt: null,
						refreshable: false,
						needsReauth: false,
					},
					catalog: {count: 0, updatedAt: null},
				}),
			);
		},
	});

	try {
		const proxyPath = writeProxyConfig(tmp.home, srv.port, secret);
		const modelsPath = join(tmp.commandcodeDir, 'cursor-models.json');
		writeFileSync(
			modelsPath,
			JSON.stringify({
				schemaVersion: 1,
				accountId: 'u_win',
				fetchedAt: '2026-12-18T12:00:00.000Z',
				models: {'composer-1': {displayName: 'Composer 1', reasoningEfforts: []}},
			}),
			{mode: 0o600},
		);
		chmodSync(modelsPath, 0o600);

		const {mod} = await loadCursorMod();

		mod.assertOwnerOnlyFile(proxyPath, {
			platform: 'win32',
			username: 'alice',
			userDomain: 'CORP',
			runIcacls: (p) => `${p} CORP\\alice:(F)\n NT AUTHORITY\\SYSTEM:(F)\nSuccessfully processed 1 files; Failed processing 0 files\n`,
		});

		assert.throws(
			() =>
				mod.assertOwnerOnlyFile(proxyPath, {
					platform: 'win32',
					username: 'alice',
					userDomain: 'CORP',
					runIcacls: (p) => `${p} CORP\\alice:(F)\n BUILTIN\\Users:(R)\n`,
				}),
			/unsafe Windows ACL.*builtin\\users.*icacls/i,
		);

		assert.throws(
			() =>
				mod.assertOwnerOnlyFile(proxyPath, {
					platform: 'win32',
					username: 'alice',
					userDomain: 'CORP',
					runIcacls: () => {
						throw new Error('ENOENT icacls');
					},
				}),
			/icacls unavailable.*icacls/i,
		);

		assert.throws(
			() =>
				mod.assertOwnerOnlyFile(proxyPath, {
					platform: 'win32',
					username: 'alice',
					userDomain: 'CORP',
					runIcacls: () => '',
				}),
			/returned no entries.*icacls/i,
		);

		const unsafeStatusMod = await loadCursorMod(
			{},
			{
				platform: 'win32',
				username: 'alice',
				userDomain: 'CORP',
				runIcacls: (p) => `${p} CORP\\alice:(F)\n Everyone:(R)\n`,
			},
		);
		const unsafeRes = await withCursorHome(tmp.home, () => unsafeStatusMod.cursor.handler({args: 'status'}));
		assert.match(unsafeRes?.message ?? '', /unsafe Windows ACL/i);
		assert.match(unsafeRes?.message ?? '', /icacls/i);

		const safeStatusMod = await loadCursorMod(
			{},
			{
				platform: 'win32',
				username: 'alice',
				userDomain: 'CORP',
				runIcacls: (p) => `${p} CORP\\alice:(F)\n NT AUTHORITY\\SYSTEM:(F)\n`,
			},
		);
		const safeRes = await withCursorHome(tmp.home, () => safeStatusMod.cursor.handler({args: 'status'}));
		assert.match(safeRes?.message ?? '', /Cursor Status:/);

		writeProxyConfig(tmp.home, 1, secret); 
		const unsafeOffline = await loadCursorMod(
			{select: async () => 'cursor/composer-1'},
			{
				platform: 'win32',
				username: 'alice',
				userDomain: 'CORP',
				runIcacls: (p) => `${p} CORP\\alice:(F)\n BUILTIN\\Users:(R)\n`,
			},
		);
		await withCursorHome(tmp.home, () =>
			unsafeOffline.hooks[0].onSessionStart({source: 'resume', model: 'cursor/gone-model'}),
		);
		assert.equal(unsafeOffline.selectCalls.length, 0, 'unsafe win32 ACL on cursor-models.json must fail closed');
		assert.equal(unsafeOffline.setModelCalls.length, 0);

		const safeOffline = await loadCursorMod(
			{select: async () => 'cursor/composer-1'},
			{
				platform: 'win32',
				username: 'alice',
				userDomain: 'CORP',
				runIcacls: (p) => `${p} CORP\\alice:(F)\n NT AUTHORITY\\SYSTEM:(F)\n`,
			},
		);
		await withCursorHome(tmp.home, () =>
			safeOffline.hooks[0].onSessionStart({source: 'resume', model: 'cursor/gone-model'}),
		);
		assert.equal(safeOffline.selectCalls.length, 1, 'owner-only win32 ACL on cursor-models.json must be accepted');
		assert.deepEqual(safeOffline.setModelCalls, ['cursor/composer-1']);
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check("companion-mod: consumes abortedToolCallIds from POST /control/event, cancels/notifies once, blocks via beforeToolCall, and preserves <= 250ms nonblocking bound (R020)", async () => {
	const tmp = createTempHome("mod-cursor-r020-abort-");
	const secret = makeHexSecret();
	let postCount = 0;

	const srv = await createMockHttpServer({
		"POST /control/event": (_req, res) => {
			postCount += 1;
			res.statusCode = 202;
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					ok: true,
					accepted: true,
					abortedToolCallIds: ["toolu_abc"],
				}),
			);
		},
	});
	writeProxyConfig(tmp.home, srv.port, secret);

	try {
		const loaded = await loadCursorMod();
		assert.equal(typeof loaded.hooks[0]?.beforeToolCall, "function", "must register beforeToolCall hook");

		await withCursorHome(tmp.home, async () => {
			const ret = loaded.emitEvent("tool_update", {toolCallId: "toolu_trigger_1"});
			assert.ok(ret.every((v) => v === undefined), "event listener must remain synchronous/nonblocking");

			for (let i = 0; i < 50 && loaded.cancelToolCalls.length === 0; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}

			assert.deepEqual(loaded.cancelToolCalls, ["toolu_abc"], "must invoke cmd.cancelTool for abortedToolCallIds");
			assert.equal(loaded.notifications.length, 1, "must notify user once for aborted tool call");
			assert.match(loaded.notifications[0], /toolu_abc/);
			assertRedacted(loaded.notifications[0], [secret]);

			assert.equal(
				loaded.hooks[0].beforeToolCall({toolCallId: "toolu_allowed", toolName: "shell_command"}),
				undefined,
			);

			const blocked = loaded.hooks[0].beforeToolCall({toolCallId: "toolu_abc", toolName: "shell_command"});
			assert.deepEqual(blocked, {
				block: true,
				additionalContext: "Tool call was cancelled by Cursor upstream (ExecServerAbort).",
			});
			assert.equal(
				loaded.hooks[0].beforeToolCall({toolCallId: "toolu_abc", toolName: "shell_command"}),
				undefined,
				"aborted toolCallId must be deleted from Set once consumed",
			);

			loaded.emitEvent("tool_update", {toolCallId: "toolu_trigger_2"});
			for (let i = 0; i < 50 && postCount < 2; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(loaded.cancelToolCalls, ["toolu_abc"]);
			assert.equal(loaded.notifications.length, 1);
		});
	} finally {
		await srv.close();
	}

	let bodyStartedAt = 0;
	let bodyClosedAt = 0;
	const stallBodyServer = await createMockHttpServer({
		"POST /control/event": (_req, res) => {
			bodyStartedAt = Date.now();
			res.statusCode = 202;
			res.setHeader("content-type", "application/json");
			res.write("{\"ok\":true,\"abortedToolCallIds\":[");
			res.on("close", () => {
				bodyClosedAt = Date.now();
			});
		},
	});
	writeProxyConfig(tmp.home, stallBodyServer.port, secret);

	try {
		const loaded = await loadCursorMod();
		await withCursorHome(tmp.home, async () => {
			const t0 = Date.now();
			const ret = loaded.emitEvent("tool_update", {toolCallId: "toolu_stall_body"});
			assert.ok(Date.now() - t0 < 50, "event listener must return synchronously (< 50ms)");
			assert.ok(ret.every((v) => v === undefined));

			for (let i = 0; i < 40 && bodyClosedAt === 0; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			assert.ok(bodyStartedAt > 0, "stalled-body POST /control/event should have reached mock server");
			assert.ok(bodyClosedAt > 0, "stalled-body response must be aborted by hard timeout");
			const elapsed = bodyClosedAt - bodyStartedAt;
			assert.ok(elapsed <= 250, `stalled-body POST /control/event must abort within <= 250ms (saw ${elapsed}ms)`);
		});
	} finally {
		await stallBodyServer.close().catch(() => undefined);
		tmp.cleanup();
	}
});

const passed = [];
for (const [name, fn] of suite) {
	await fn();
	passed.push(name);
}

console.log(`\n✓ mod-cursor companion-mod test — ${passed.length} checks passed\n`);
for (const name of passed) console.log(`  ✓ ${name}`);
console.log('');
