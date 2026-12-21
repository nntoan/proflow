#!/usr/bin/env node

import assert from 'node:assert/strict';
import {chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync} from 'node:fs';
import net from 'node:net';
import {basename, join} from 'node:path';
import {
	assertRedacted,
	createFakeClock,
	createMockHttp2ConnectServer,
	createMockHttpServer,
	createTempHome,
	makeHexSecret,
	makeJwt,
} from './helpers.mjs';
import {encodeMessage} from '../scripts/cursor-proxy/proto.mjs';
import {getUsableModels, callWithAuthRetry, CursorTransportError} from '../scripts/cursor-proxy/connect.mjs';
import {
	MIN_MALFORMED_LOCK_AGE_MS,
	StateSecurityError,
	StateValidationError,
	applyWindowsOwnerOnlyAcl,
	assertOwnerOnlyFile,
	defaultCheckWindowsAcl,
	makeCursorTempPath,
	parseAuthState,
	parseContextLimitsState,
	parseConversationsState,
	parseModelsState,
	parseProxyState,
	readAuthState,
	readContextLimitsState,
	readConversationsState,
	readModelsState,
	readProxyState,
	reconcileStaleTempFiles,
	verifyLocalSecret,
	writeAuthState,
	writeContextLimitsState,
	writeFileAtomic,
	writeConversationsState,
	writeModelsState,
	writeProxyState,
} from '../scripts/cursor-proxy/state.mjs';
import {
	buildLoginUrl,
	buildPersistedAuthRecord,
	computeExpiryMs,
	createAuthService,
	createPkcePair,
	detectLocalCredentials,
	exchangeDashboardApiKey,
	pollForTokens,
	refreshOAuthToken,
} from '../scripts/cursor-proxy/auth.mjs';
import {
	createCatalogService,
	diffCatalog,
	normalizeCursorCatalog,
	recordObservedContextLimit,
	toOpenAiModelsList,
} from '../scripts/cursor-proxy/catalog.mjs';
import {
	ProviderOwnershipError,
	acquireProvidersLock,
	formatProvidersLock,
	parseProvidersLock,
	releaseProvidersLock,
	syncCursorModelsToProvidersJson,
	syncProviderCursorModels,
	updateProviderCursorModelsLossless,
} from '../scripts/cursor-proxy/providers-json.mjs';
import {
	acquireStartLock,
	handleEnsure,
	handleServe,
	handleStop,
	handoffLockToServing,
	isCursorProxyProcess,
	readLockSentinel,
	readLockSentinelWithIdentity,
	releaseLockIfOwned,
} from '../scripts/cursor-proxy/cli.mjs';
import {createLoopbackServer} from '../scripts/cursor-proxy/server.mjs';

const suite = [];
const check = (name, fn) => suite.push([name, fn]);


check('state: writeProxyState and writeAuthState enforce 0600 and canonical schema', () => {
	const tmp = createTempHome();
	try {
		const secret = makeHexSecret();
		const proxy = {
			schemaVersion: 1,
			port: 41937,
			pid: null,
			secret,
			startedAt: null,
			idleTimeoutMs: 600_000,
		};
		writeProxyState(tmp.home, proxy);
		const proxyPath = join(tmp.commandcodeDir, 'cursor-proxy.json');
		assert.equal(statSync(proxyPath).mode & 0o777, 0o600);
		assert.deepEqual(readProxyState(tmp.home), proxy);

		const now = Date.UTC(2026, 11, 18, 12, 0, 0);
		const accessToken = makeJwt({sub: 'user_abc', email: 'dev@example.com', exp: Math.floor((now + 3_600_000) / 1000)});
		const refreshToken = makeJwt({sub: 'user_abc', typ: 'refresh'});
		const authRecord = {
			schemaVersion: 1,
			authMethod: 'pkce_browser',
			accessToken,
			refreshToken,
			expiresAt: computeExpiryMs(accessToken, now),
			refreshable: true,
			accountId: 'user_abc',
			email: 'dev@example.com',
			updatedAt: new Date(now).toISOString(),
		};
		writeAuthState(tmp.home, authRecord);
		const authPath = join(tmp.commandcodeDir, 'cursor-auth.json');
		assert.equal(statSync(authPath).mode & 0o777, 0o600);
		assert.deepEqual(readAuthState(tmp.home), authRecord);
	} finally {
		tmp.cleanup();
	}
});

check('state: rejects files with mode & 0o077 !== 0 and includes exact chmod 600 remediation', () => {
	const tmp = createTempHome();
	try {
		const authPath = join(tmp.commandcodeDir, 'cursor-auth.json');
		writeFileSync(authPath, JSON.stringify({schemaVersion: 1}), {mode: 0o644});
		chmodSync(authPath, 0o644);
		assert.throws(
			() => assertOwnerOnlyFile(authPath),
			(err) => {
				assert.match(err.message, new RegExp(`chmod 600 ${authPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
				return true;
			},
		);

		const proxyPath = join(tmp.commandcodeDir, 'cursor-proxy.json');
		writeFileSync(proxyPath, JSON.stringify({schemaVersion: 1}), {mode: 0o640});
		chmodSync(proxyPath, 0o640);
		assert.throws(
			() => readProxyState(tmp.home),
			(err) => {
				assert.match(err.message, new RegExp(`chmod 600 ${proxyPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
				return true;
			},
		);
	} finally {
		tmp.cleanup();
	}
});

check('state: verifyLocalSecret requires 64 lowercase hex chars and constant-time equality', () => {
	const secret = makeHexSecret();
	const other = makeHexSecret();
	assert.equal(verifyLocalSecret(secret, secret), true);
	assert.equal(verifyLocalSecret(other, secret), false);
	assert.equal(verifyLocalSecret(secret.toUpperCase(), secret), false);
	assert.equal(verifyLocalSecret(secret.slice(0, 62), secret), false);
	assert.equal(verifyLocalSecret('not-hex', secret), false);
	assert.equal(verifyLocalSecret('', secret), false);
	assert.equal(verifyLocalSecret(null, secret), false);
});

check('state: context limits and 512-entry conversations LRU round-trip with mode 0600', () => {
	const tmp = createTempHome();
	try {
		const limits = {
			schemaVersion: 1,
			limits: {
				'claude-sonnet-4': {maxTokens: 180000, observedAt: '2026-12-18T12:00:00.000Z'},
			},
		};
		writeContextLimitsState(tmp.home, limits);
		assert.equal(statSync(join(tmp.commandcodeDir, 'cursor-context-limits.json')).mode & 0o777, 0o600);
		assert.deepEqual(readContextLimitsState(tmp.home), limits);

		const convs = {
			schemaVersion: 1,
			maxEntries: 512,
			entries: [
				{
					baseConversationKey: 'a'.repeat(64),
					wireConversationId: '11111111-1111-4111-8111-111111111111',
					rotationCount: 0,
					compactionAttempted: false,
					updatedAt: '2026-12-18T12:00:00.000Z',
				},
			],
		};
		writeConversationsState(tmp.home, convs);
		assert.equal(statSync(join(tmp.commandcodeDir, 'cursor-conversations.json')).mode & 0o777, 0o600);
		assert.deepEqual(readConversationsState(tmp.home), convs);
	} finally {
		tmp.cleanup();
	}
});


check('auth: computeExpiryMs uses exp * 1000 - 300_000 for valid JWT and deterministic 55m fallback otherwise', () => {
	const clock = createFakeClock(Date.UTC(2026, 11, 18, 12, 0, 0));
	const expSec = 1_800_000_000;
	const validJwt = makeJwt({sub: 'u1', exp: expSec});
	assert.equal(computeExpiryMs(validJwt, clock.now()), expSec * 1_000 - 300_000);

	const noExpJwt = makeJwt({sub: 'u1'});
	assert.equal(computeExpiryMs(noExpJwt, clock.now()), clock.now() + 3_600_000 - 300_000);

	const badExpJwt = makeJwt({sub: 'u1', exp: 'not-a-number'});
	assert.equal(computeExpiryMs(badExpJwt, clock.now()), clock.now() + 3_600_000 - 300_000);

	assert.equal(computeExpiryMs('opaque-non-jwt-token', clock.now()), clock.now() + 3_600_000 - 300_000);
	assert.throws(() => computeExpiryMs('', clock.now()));
});


check('auth: PKCE pair and loginDeepControl URL format', () => {
	const pair = createPkcePair();
	assert.match(pair.verifier, /^[A-Za-z0-9_-]{43}$/);
	assert.match(pair.challenge, /^[A-Za-z0-9_-]{43}$/);
	assert.notEqual(pair.verifier, pair.challenge);
	assert.match(pair.uuid, /^[0-9a-f-]{36}$/i);

	const url = new URL(buildLoginUrl(pair));
	assert.equal(url.origin, 'https://cursor.com');
	assert.equal(url.pathname, '/loginDeepControl');
	assert.equal(url.searchParams.get('challenge'), pair.challenge);
	assert.equal(url.searchParams.get('uuid'), pair.uuid);
	assert.equal(url.searchParams.get('mode'), 'login');
	assert.equal(url.searchParams.get('redirectTarget'), 'cli');
});

check('auth: GET /auth/poll backs off 1000ms -> 10000ms across 404/429 and returns tokens on 200', async () => {
	const clock = createFakeClock();
	const sleeps = [];
	const sleep = async (ms) => {
		sleeps.push(ms);
		clock.advance(ms);
	};

	const accessToken = makeJwt({sub: 'user_pkce', email: 'pkce@example.com', exp: Math.floor((clock.now() + 3_600_000) / 1000)});
	const refreshToken = makeJwt({sub: 'user_pkce', typ: 'refresh'});

	let calls = 0;
	const server = await createMockHttpServer({
		'GET /auth/poll': (req, res) => {
			calls += 1;
			if (calls <= 14) {
				if (calls === 2 || calls === 3) {
					res.statusCode = 502;
					res.end('bad gateway');
					return;
				}
				if (calls === 5) {
					res.statusCode = 429;
					res.end('rate limited');
					return;
				}
				res.statusCode = 404;
				res.end('pending');
				return;
			}
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({accessToken, refreshToken}));
		},
	});

	try {
		const pair = createPkcePair();
		const result = await pollForTokens({
			uuid: pair.uuid,
			verifier: pair.verifier,
			apiBaseUrl: server.url,
			sleep,
			clock: () => clock.now(),
		});
		assert.equal(result.accessToken, accessToken);
		assert.equal(result.refreshToken, refreshToken);
		assert.equal(sleeps[0], 1000);
		assert.ok(sleeps[1] > sleeps[0], 'delay must increase');
		assert.equal(sleeps.at(-1), 10_000, 'delay must cap at 10000ms');
		assert.ok(sleeps.every((d) => d >= 1000 && d <= 10_000));
	} finally {
		await server.close();
	}
});

check('auth: GET /auth/poll hard-fails on 400/401/403/410, aborts after 3 consecutive 5xx, and supports cancellation', async () => {
	for (const status of [400, 401, 403, 410]) {
		let count = 0;
		const srv = await createMockHttpServer({
			'GET /auth/poll': (_req, res) => {
				count += 1;
				res.statusCode = status;
				res.end('denied');
			},
		});
		try {
			await assert.rejects(
				() => pollForTokens({uuid: 'u', verifier: 'v', apiBaseUrl: srv.url, sleep: async () => {}}),
				(err) => err.terminal === true && err.status === status,
			);
			assert.equal(count, 1, `HTTP ${status} must abort immediately without retry`);
		} finally {
			await srv.close();
		}
	}

	let transientCount = 0;
	const srv5xx = await createMockHttpServer({
		'GET /auth/poll': (_req, res) => {
			transientCount += 1;
			res.statusCode = 503;
			res.end('unavailable');
		},
	});
	try {
		await assert.rejects(
			() => pollForTokens({uuid: 'u', verifier: 'v', apiBaseUrl: srv5xx.url, sleep: async () => {}}),
			(err) => err.code === 'poll_transient_exhausted',
		);
		assert.equal(transientCount, 3);
	} finally {
		await srv5xx.close();
	}

	const controller = new AbortController();
	let pollCalls = 0;
	const srvPending = await createMockHttpServer({
		'GET /auth/poll': (_req, res) => {
			pollCalls += 1;
			res.statusCode = 404;
			res.end('pending');
		},
	});
	try {
		await assert.rejects(
			() =>
				pollForTokens({
					uuid: 'u',
					verifier: 'v',
					apiBaseUrl: srvPending.url,
					signal: controller.signal,
					sleep: async () => {
						controller.abort();
					},
				}),
			(err) => err.category === 'cancelled',
		);
		assert.equal(pollCalls, 1);
	} finally {
		await srvPending.close();
	}
});


check('auth: POST /oauth/token sends client_id "cli", preserves unrotated refreshToken, and treats HTTP 200 {shouldLogout:true} as terminal', async () => {
	const clock = createFakeClock();
	const newAccess = makeJwt({sub: 'user_1', exp: Math.floor((clock.now() + 7_200_000) / 1000)});
	const origRefresh = makeJwt({sub: 'user_1', typ: 'refresh'});

	const srv = await createMockHttpServer({
		'POST /oauth/token': (_req, res, {body}) => {
			const payload = JSON.parse(body.toString('utf8'));
			assert.equal(payload.grant_type, 'refresh_token');
			assert.equal(payload.client_id, 'cli');
			if (payload.refresh_token === 'logout_me_token') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({shouldLogout: true}));
				return;
			}
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({access_token: newAccess}));
		},
	});

	try {
		const refreshed = await refreshOAuthToken({
			refreshToken: origRefresh,
			apiBaseUrl: srv.url,
			clock: () => clock.now(),
		});
		assert.equal(refreshed.accessToken, newAccess);
		assert.equal(refreshed.refreshToken, origRefresh);

		await assert.rejects(
			() => refreshOAuthToken({refreshToken: 'logout_me_token', apiBaseUrl: srv.url, clock: () => clock.now()}),
			(err) => err.terminal === true && err.reason === 'remote_logout' && err.status === 200 && err.code === 'invalid_grant',
		);
	} finally {
		await srv.close();
	}
});

check('auth: session_rt_* DPoP refresh token is rejected locally without issuing any network call', async () => {
	let networkCalled = false;
	const fetchImpl = async () => {
		networkCalled = true;
		throw new Error('should never be called');
	};
	await assert.rejects(
		() => refreshOAuthToken({refreshToken: 'session_rt_dpop_bound_secret', fetchImpl}),
		(err) => {
			assert.equal(err.terminal, true);
			assert.equal(err.status, 400);
			assert.equal(err.code, 'invalid_grant');
			assert.equal(err.reason, 'dpop_refresh_token');
			assert.match(err.message, /\/cursor login/i);
			assertRedacted(err.message, ['session_rt_dpop_bound_secret']);
			return true;
		},
	);
	assert.equal(networkCalled, false);
});

check('auth: single-flight concurrent refresh issues only one /oauth/token request and transitions to reauth_required on shouldLogout', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const expiredAccess = makeJwt({sub: 'u_sf', email: 'sf@example.com', exp: Math.floor((clock.now() - 10_000) / 1000)});
	const freshAccess = makeJwt({sub: 'u_sf', email: 'sf@example.com', exp: Math.floor((clock.now() + 7_200_000) / 1000)});
	const rt = makeJwt({sub: 'u_sf', typ: 'rt'});

	writeAuthState(tmp.home, {
		schemaVersion: 1,
		authMethod: 'pkce_browser',
		accessToken: expiredAccess,
		refreshToken: rt,
		expiresAt: computeExpiryMs(expiredAccess, clock.now()),
		refreshable: true,
		accountId: 'u_sf',
		email: 'sf@example.com',
		updatedAt: new Date(clock.now()).toISOString(),
	});

	let refreshCalls = 0;
	let returnLogout = false;
	const srv = await createMockHttpServer({
		'POST /oauth/token': async (_req, res) => {
			refreshCalls += 1;
			await new Promise((r) => setTimeout(r, 25));
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			if (returnLogout) {
				res.end(JSON.stringify({shouldLogout: true}));
			} else {
				res.end(JSON.stringify({access_token: freshAccess}));
			}
		},
	});

	try {
		const auth = createAuthService({
			home: tmp.home,
			apiBaseUrl: srv.url,
			clock: () => clock.now(),
		});

		const tokens = await Promise.all([
			auth.getValidAccessToken(),
			auth.getValidAccessToken(),
			auth.getValidAccessToken(),
			auth.getValidAccessToken(),
		]);
		assert.deepEqual(tokens, [freshAccess, freshAccess, freshAccess, freshAccess]);
		assert.equal(refreshCalls, 1, 'concurrent callers must share one single-flight refresh');

		returnLogout = true;
		clock.advance(8_000_000);
		await assert.rejects(() => auth.getValidAccessToken(), (err) => err.terminal === true && err.reason === 'remote_logout');
		assert.equal(refreshCalls, 2);

		await assert.rejects(() => auth.getValidAccessToken(), (err) => err.terminal === true);
		assert.equal(refreshCalls, 2, 'terminal reauth_required must stop automatic retries');
		assert.equal(auth.getPublicStatus().needsReauth, true);
		assert.equal(auth.getPublicStatus().authenticated, false);
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});


check('auth: POST /auth/exchange_user_api_key discards crsr_* key immediately and handles missing refreshToken', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const crsrKey = 'crsr_live_super_secret_dashboard_key_999';
	const exchangedJwt = makeJwt({sub: 'user_key', email: 'key@example.com', exp: Math.floor((clock.now() + 3_600_000) / 1000)});

	const srv = await createMockHttpServer({
		'POST /auth/exchange_user_api_key': (req, res, {body}) => {
			assert.equal(req.headers.authorization, `Bearer ${crsrKey}`);
			assert.equal(body.toString('utf8'), '{}');
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({accessToken: exchangedJwt}));
		},
	});

	try {
		const auth = createAuthService({
			home: tmp.home,
			apiBaseUrl: srv.url,
			clock: () => clock.now(),
		});
		const result = await auth.exchangeApiKey(crsrKey);
		assert.equal(result.ok, true);
		assert.equal(result.auth.authenticated, true);
		assert.equal(result.auth.method, 'api_key_exchange');
		assert.equal(result.auth.refreshable, false);
		assert.equal(result.auth.account, 'key@example.com');

		const rawDisk = readFileSync(join(tmp.commandcodeDir, 'cursor-auth.json'), 'utf8');
		assertRedacted(rawDisk, [crsrKey]);
		assertRedacted(JSON.stringify(result), [crsrKey, exchangedJwt]);

		const persisted = readAuthState(tmp.home);
		assert.equal(persisted.authMethod, 'api_key_exchange');
		assert.equal(persisted.refreshToken, null);
		assert.equal(persisted.refreshable, false);

		const badKey = 'not_a_crsr_secret_xyz';
		await assert.rejects(
			() => exchangeDashboardApiKey({apiKey: badKey, apiBaseUrl: srv.url}),
			(err) => {
				assertRedacted(err.message, [badKey]);
				return true;
			},
		);
	} finally {
		await srv.close();
		tmp.cleanup();
	}
});

check('auth: ambient credentials are never read automatically; explicit opt-in local import requires confirmation', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const ambientJwt = makeJwt({sub: 'user_local', email: 'local@example.com', exp: Math.floor((clock.now() + 3_600_000) / 1000)});
	let readerInvoked = 0;

	const localImportReaders = {
		platform: 'darwin',
		readMacKeychain: (service) => {
			readerInvoked += 1;
			if (service === 'cursor-access-token') return ambientJwt;
			if (service === 'cursor-refresh-token') return 'session_rt_dpop_local';
			return null;
		},
		readJsonFile: () => null,
	};

	try {
		const auth = createAuthService({
			home: tmp.home,
			clock: () => clock.now(),
			localImportReaders,
		});

		assert.equal(auth.getPublicStatus().authenticated, false);
		assert.equal(readerInvoked, 0, 'startup/status must not read ambient credentials');

		const preview = await auth.previewLocalImport({source: 'cursor_app'});
		assert.ok(readerInvoked > 0);
		assert.equal(preview.source, 'macos_keychain');
		assert.equal(preview.account, 'local@example.com');
		assert.equal(preview.refreshable, false, 'DPoP session_rt_* is non-refreshable');
		assertRedacted(JSON.stringify(preview), [ambientJwt, 'session_rt_dpop_local']);
		assert.equal(existsSync(join(tmp.commandcodeDir, 'cursor-auth.json')), false, 'preview must not write credentials');

		await assert.rejects(() => auth.commitLocalImport({operationId: preview.operationId, confirmAccount: 'wrong@example.com'}));
		assert.equal(existsSync(join(tmp.commandcodeDir, 'cursor-auth.json')), false);

		const committed = await auth.commitLocalImport({operationId: preview.operationId, confirmAccount: 'local@example.com'});
		assert.equal(committed.ok, true);
		assert.equal(committed.auth.method, 'local_import');
		assert.equal(committed.auth.authenticated, true);
		assert.equal(committed.auth.refreshable, false);

		const diskRaw = readFileSync(join(tmp.commandcodeDir, 'cursor-auth.json'), 'utf8');
		assertRedacted(diskRaw, ['session_rt_dpop_local']);
		const persisted = readAuthState(tmp.home);
		assert.equal(persisted.refreshToken, null);
		assert.equal(persisted.refreshable, false);

		let linuxPathSeen = null;
		const linuxCreds = detectLocalCredentials({
			platform: 'linux',
			homeDir: '/home/dev',
			env: {XDG_CONFIG_HOME: '/home/dev/.xdg'},
			readJsonFile: (p) => {
				linuxPathSeen = p;
				return {accessToken: ambientJwt, refreshToken: 'rt_linux_ok'};
			},
		});
		assert.equal(linuxPathSeen, '/home/dev/.xdg/cursor/auth.json');
		assert.equal(linuxCreds.source, 'cursor_auth_json');
		assert.equal(linuxCreds.refreshToken, 'rt_linux_ok');
	} finally {
		tmp.cleanup();
	}
});


check('catalog: GetUsableModels over mock HTTP/2 groups effort variants, keeps -fast flat, preserves lower observed limits, and projects losslessly into providers.json', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const accessToken = makeJwt({sub: 'user_cat', email: 'cat@example.com', exp: Math.floor((clock.now() + 3_600_000) / 1000)});

	writeAuthState(tmp.home, {
		schemaVersion: 1,
		authMethod: 'pkce_browser',
		accessToken,
		refreshToken: makeJwt({sub: 'user_cat', typ: 'rt'}),
		expiresAt: computeExpiryMs(accessToken, clock.now()),
		refreshable: true,
		accountId: 'user_cat',
		email: 'cat@example.com',
		updatedAt: new Date(clock.now()).toISOString(),
	});

	const providersPath = join(tmp.commandcodeDir, 'providers.json');
	const initialProviders = [
		'{',
		'  "unrelatedTop": 1.000,',
		'  "provider": {',
		'    "anthropic": { "name": "Anthropic", "api": "anthropic-messages", "timeout": 30000 },',
		'    "cursor": {',
		'      "name": "Cursor",',
		'      "api": "anthropic-messages",',
		'      "baseURL": "http://127.0.0.1:41937",',
		'      "apiKey": "!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure",',
		'      "models": {}',
		'    },',
		'    "openai": { "name": "OpenAI", "api": "openai-responses", "extra": [1, 2, 3] },',
		'    "google": { "name": "Google", "api": "google" }',
		'  }',
		'}',
		'',
	].join('\n');
	writeFileSync(providersPath, initialProviders, {mode: 0o600});

	recordObservedContextLimit(tmp.home, 'claude-sonnet-4', 128_000, clock.now());
	recordObservedContextLimit(tmp.home, 'claude-sonnet-4', 0, clock.now() + 1000);
	recordObservedContextLimit(tmp.home, 'claude-sonnet-4', -50, clock.now() + 2000);

	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': (_stream, headers, ctx) => {
			assert.equal(headers.authorization, `Bearer ${accessToken}`);
			assert.equal(headers['content-type'], 'application/proto');
			const resp = encodeMessage('GetUsableModelsResponse', {
				models: [
					{model_id: 'claude-sonnet-4-low', display_name: 'Claude Sonnet 4 Low'},
					{model_id: 'claude-sonnet-4-medium', display_name: 'Claude Sonnet 4 Medium'},
					{model_id: 'claude-sonnet-4-high', display_name: 'Claude Sonnet 4 High'},
					{model_id: 'claude-sonnet-4-extra-high', display_name: 'Claude Sonnet 4 Extra High'},
					{model_id: 'claude-sonnet-4-fast', display_name: 'Claude Sonnet 4 Fast'},
					{model_id: 'gpt-5-max', display_name: 'GPT-5 Max'},
				],
			});
			ctx.sendUnaryProto(resp);
		},
	});

	try {
		const auth = createAuthService({home: tmp.home, clock: () => clock.now()});
		const catalog = createCatalogService({
			home: tmp.home,
			authService: auth,
			clock: () => clock.now(),
			fetchUsableModels: ({accessToken: tok, timeoutMs, signal}) =>
				getUsableModels({baseUrl: h2.url, accessToken: tok, timeoutMs, signal}),
		});

		const refreshed = await catalog.refresh();
		const models = refreshed.persisted.models;

		assert.ok(models['claude-sonnet-4'], 'grouped base model must exist');
		assert.equal(models['claude-sonnet-4-low'], undefined, 'raw effort variant must not be exposed separately');
		assert.equal(models['claude-sonnet-4-high'], undefined, 'raw effort variant must not be exposed separately');
		assert.deepEqual(models['claude-sonnet-4'].reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
		assert.equal(models['claude-sonnet-4'].thinkingLevelMap.xhigh, 'claude-sonnet-4-extra-high');
		assert.equal(models['claude-sonnet-4'].thinkingLevelMap.max, null);
		assert.equal(models['claude-sonnet-4'].contextWindow.effectiveTokens, 128_000, 'lower observed limit must win');

		assert.ok(models['claude-sonnet-4-fast'], '-fast variant must remain flat');
		assert.equal(models['claude-sonnet-4-fast'].fast.kind, 'flat_variant');
		assert.deepEqual(models['claude-sonnet-4-fast'].reasoningEfforts, []);

		assert.ok(models['gpt-5-max'], 'single effort variant must remain ungrouped');

		const list = toOpenAiModelsList(refreshed.persisted);
		assert.equal(list.object, 'list');
		const sonnet = list.data.find((m) => m.id === 'claude-sonnet-4');
		assert.equal(sonnet.context_window, 128_000);
		assert.deepEqual(sonnet.reasoning_efforts, ['low', 'medium', 'high', 'xhigh']);
		assert.equal(sonnet.default_reasoning_effort, 'medium');
		assert.equal(sonnet.supports_reasoning, true);

		const updatedProvidersRaw = readFileSync(providersPath, 'utf8');
		assert.ok(updatedProvidersRaw.includes('"unrelatedTop": 1.000,'), 'unrelated number spelling preserved');
		assert.ok(
			updatedProvidersRaw.includes('"anthropic": { "name": "Anthropic", "api": "anthropic-messages", "timeout": 30000 },'),
			'unrelated anthropic bytes preserved',
		);
		assert.ok(
			updatedProvidersRaw.includes('"openai": { "name": "OpenAI", "api": "openai-responses", "extra": [1, 2, 3] },'),
			'unrelated openai bytes preserved',
		);
		assert.ok(
			updatedProvidersRaw.includes('"google": { "name": "Google", "api": "google" }'),
			'unrelated google bytes preserved',
		);
		const parsedProviders = JSON.parse(updatedProvidersRaw);
		assert.deepEqual(parsedProviders.provider.cursor.models['claude-sonnet-4'].reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
		assert.equal(parsedProviders.provider.cursor.models['claude-sonnet-4'].contextWindow, 128_000);

		const nextNormalized = normalizeCursorCatalog([
			{id: 'claude-sonnet-4-low', displayName: 'Claude Sonnet 4 Low'},
			{id: 'claude-sonnet-4-medium', displayName: 'Claude Sonnet 4 Medium'},
		]);
		const diffRemovedModel = diffCatalog(models, nextNormalized, {modelId: 'gpt-5-max'});
		assert.equal(diffRemovedModel.selection.kind, 'unavailable_selected_model');
		assert.equal(diffRemovedModel.selection.action, 'require_explicit_replacement');

		const diffRemovedEffort = diffCatalog(models, nextNormalized, {modelId: 'claude-sonnet-4', effort: 'high'});
		assert.equal(diffRemovedEffort.selection.kind, 'unavailable_selected_effort');
		assert.equal(diffRemovedEffort.selection.action, 'require_explicit_replacement');

		const foreignProviders = JSON.stringify({provider: {cursor: {name: 'Foreign', apiKey: 'other', models: {}}}});
		writeFileSync(providersPath, foreignProviders, {mode: 0o600});
		assert.throws(() => syncProviderCursorModels(tmp.home, {}), /not owned by proflow/i);
		assert.equal(readFileSync(providersPath, 'utf8'), foreignProviders);
	} finally {
		await h2.close();
		tmp.cleanup();
	}
});

check('catalog: updateProviderCursorModelsLossless is a byte-identical no-op when models match', () => {
	const raw = '{\n  "provider": {\n    "cursor": {\n      "name": "Cursor",\n      "models": {}\n    }\n  }\n}\n';
	assert.equal(updateProviderCursorModelsLossless(raw, {}), raw);
});

check('connect: callWithAuthRetry performs single forced refresh on 401 and surfaces terminal auth failure cleanly', async () => {
	let refreshForced = 0;
	let calls = 0;
	const res = await callWithAuthRetry({
		getAccessToken: async ({forceRefresh}) => {
			if (forceRefresh) {
				refreshForced += 1;
				return 'tok_fresh';
			}
			return 'tok_stale';
		},
		execute: async (tok) => {
			calls += 1;
			if (tok === 'tok_stale') {
				throw new CursorTransportError('unauthenticated', {
					category: 'authentication',
					retryable: false,
					status: 401,
				});
			}
			return 'ok_data';
		},
	});
	assert.equal(res, 'ok_data');
	assert.equal(refreshForced, 1);
	assert.equal(calls, 2);
});


check('server: enforces Host allowlist (403), secret auth on all routes (401), no CORS, and full auth/catalog/status flows', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const secret = makeHexSecret();
	const accessToken = makeJwt({sub: 'user_srv', email: 'srv@example.com', exp: Math.floor((clock.now() + 3_600_000) / 1000)});

	const providersPath = join(tmp.commandcodeDir, 'providers.json');
	const unrelatedAnthropicLine = '    "anthropic": { "name": "Anthropic", "api": "anthropic-messages", "timeout": 30000 },';
	const unrelatedOpenAiLine = '    "openai": { "name": "OpenAI", "api": "openai-responses", "extra": [1, 2, 3] },';
	const unrelatedGoogleLine = '    "google": { "name": "Google", "api": "google", "weight": 1.000 }';
	writeFileSync(
		providersPath,
		[
			'{',
			'  "unrelatedTop": 1.000,',
			'  "provider": {',
			unrelatedAnthropicLine,
			'    "cursor": {',
			'      "name": "Cursor",',
			'      "api": "anthropic-messages",',
			'      "baseURL": "http://127.0.0.1:41937",',
			'      "apiKey": "!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure",',
			'      "models": {}',
			'    },',
			unrelatedOpenAiLine,
			unrelatedGoogleLine,
			'  }',
			'}',
			'',
		].join('\n'),
		{mode: 0o600},
	);

	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': (_stream, _headers, ctx) => {
			ctx.sendUnaryProto(
				encodeMessage('GetUsableModelsResponse', {
					models: [
						{model_id: 'claude-sonnet-4-low', display_name: 'Claude Sonnet 4'},
						{model_id: 'claude-sonnet-4-high', display_name: 'Claude Sonnet 4'},
					],
				}),
			);
		},
	});

	const apiMock = await createMockHttpServer({
		'POST /auth/exchange_user_api_key': (_req, res) => {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({accessToken}));
		},
	});

	const authService = createAuthService({
		home: tmp.home,
		apiBaseUrl: apiMock.url,
		clock: () => clock.now(),
	});
	const catalogService = createCatalogService({
		home: tmp.home,
		authService,
		clock: () => clock.now(),
		fetchUsableModels: ({accessToken: tok, timeoutMs, signal}) =>
			getUsableModels({baseUrl: h2.url, accessToken: tok, timeoutMs, signal}),
	});
	authService.setOnLogout(() => catalogService.clearForLogout());

	const srv = createLoopbackServer({
		home: tmp.home,
		secret,
		authService,
		catalogService,
		clock: () => clock.now(),
	});
	await srv.listen(0);

	try {
		const baseUrl = `http://127.0.0.1:${srv.port}`;

		const httpMod = await import('node:http');
		const rawReq = (opts) =>
			new Promise((resolve, reject) => {
				const req = httpMod.request({hostname: '127.0.0.1', port: srv.port, method: 'GET', ...opts}, (res) => {
					const chunks = [];
					res.on('data', (c) => chunks.push(c));
					res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')}));
				});
				req.on('error', reject);
				if (opts.body) req.write(opts.body);
				req.end();
			});

		for (const badHost of ['evil.example.com:41937', `127.0.0.1:${srv.port + 1}`, `localhost.:${srv.port}`, `[::1]:${srv.port}`]) {
			const r = await rawReq({path: '/control/status', headers: {host: badHost, authorization: `Bearer ${secret}`}});
			assert.equal(r.status, 403, `Host "${badHost}" must return 403`);
			assert.equal(r.headers['access-control-allow-origin'], undefined);
			assert.equal(r.headers['cache-control'], 'no-store');
			assertRedacted(r.body, [secret]);
		}

		const localhostOk = await rawReq({path: '/control/status', headers: {host: `LOCALHOST:${srv.port}`, authorization: `Bearer ${secret}`}});
		assert.equal(localhostOk.status, 200);

		const conflictAuth = await rawReq({
			path: '/control/status',
			headers: {host: `127.0.0.1:${srv.port}`, 'x-api-key': secret, authorization: `Bearer ${makeHexSecret()}`},
		});
		assert.equal(conflictAuth.status, 401);

		const optionsRes = await rawReq({
			method: 'OPTIONS',
			path: '/control/status',
			headers: {host: `127.0.0.1:${srv.port}`, authorization: `Bearer ${secret}`},
		});
		assert.equal(optionsRes.status, 404);
		assert.equal(optionsRes.headers['access-control-allow-origin'], undefined);

		const badMedia = await rawReq({
			method: 'POST',
			path: '/control/auth/login',
			headers: {host: `127.0.0.1:${srv.port}`, authorization: `Bearer ${secret}`, 'content-type': 'text/plain'},
			body: '{}',
		});
		assert.equal(badMedia.status, 415);

		const badJson = await rawReq({
			method: 'POST',
			path: '/control/auth/login',
			headers: {host: `127.0.0.1:${srv.port}`, authorization: `Bearer ${secret}`, 'content-type': 'application/json'},
			body: '{invalid',
		});
		assert.equal(badJson.status, 400);

		for (const path of ['/control/status', '/v1/models', '/models', '/nonexistent']) {
			const r = await fetch(`${baseUrl}${path}`);
			assert.equal(r.status, 401, `${path} must require auth`);
			assert.equal(r.headers.get('access-control-allow-origin'), null);
			assert.equal(r.headers.get('cache-control'), 'no-store');
		}

		const statusRes = await fetch(`${baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${secret}`},
		});
		assert.equal(statusRes.status, 200);
		const statusJson = await statusRes.json();
		assert.equal(statusJson.ok, true);
		assert.equal(statusJson.port, srv.port);
		assert.equal(statusJson.activeSessions, 0);
		assert.equal(statusJson.activeStreams, 0);
		assert.equal(statusJson.suspendedRuns, 0);
		assert.equal(statusJson.activeAuthOps, 0);
		assert.equal(statusJson.activeCatalogOps, 0);
		assert.equal(statusJson.auth.authenticated, false);
		assertRedacted(JSON.stringify(statusJson), [secret]);

		const sc003Start = Date.now();
		const crsrKey = 'crsr_server_route_test_key';
		const loginRes = await fetch(`${baseUrl}/control/auth/login`, {
			method: 'POST',
			headers: {'x-api-key': secret, 'content-type': 'application/json'},
			body: JSON.stringify({action: 'api_key_exchange', apiKey: crsrKey}),
		});
		assert.equal(loginRes.status, 200);
		const loginJson = await loginRes.json();
		assert.equal(loginJson.ok, true);
		assert.equal(loginJson.auth.authenticated, true);
		assert.equal(loginJson.auth.method, 'api_key_exchange');
		const statusAfterLogin = await fetch(`${baseUrl}/control/status`, {headers: {authorization: `Bearer ${secret}`}});
		assert.equal(statusAfterLogin.status, 200);
		const sc003ElapsedMs = Date.now() - sc003Start;
		assert.ok(sc003ElapsedMs < 300_000, `SC-003 auth+status must complete within 5 minutes (took ${sc003ElapsedMs}ms)`);
		assertRedacted(JSON.stringify(loginJson), [secret, crsrKey, accessToken]);

		const sc004Start = Date.now();
		const refreshRes = await fetch(`${baseUrl}/control/models/refresh`, {
			method: 'POST',
			headers: {authorization: `Bearer ${secret}`, 'content-type': 'application/json'},
			body: '{}',
		});
		assert.equal(refreshRes.status, 200);
		const refreshJson = await refreshRes.json();
		assert.equal(refreshJson.ok, true);
		assert.equal(refreshJson.catalog.count, 1);
		assert.equal(refreshJson.models.data[0].id, 'claude-sonnet-4');

		const v1Models = await fetch(`${baseUrl}/v1/models`, {headers: {'x-api-key': secret}});
		assert.equal(v1Models.status, 200);
		assert.equal((await v1Models.json()).data[0].id, 'claude-sonnet-4');
		const sc004ElapsedMs = Date.now() - sc004Start;
		assert.ok(sc004ElapsedMs < 10_000, `SC-004 catalog refresh + /v1/models must complete within 10s (took ${sc004ElapsedMs}ms)`);

		const aliasModels = await fetch(`${baseUrl}/models`, {headers: {authorization: `Bearer ${secret}`}});
		assert.equal(aliasModels.status, 200);
		assert.equal((await aliasModels.json()).data[0].id, 'claude-sonnet-4');

		const logoutRes = await fetch(`${baseUrl}/control/auth/logout`, {
			method: 'POST',
			headers: {authorization: `Bearer ${secret}`, 'content-type': 'application/json'},
			body: '{}',
		});
		assert.equal(logoutRes.status, 200);
		const logoutJson = await logoutRes.json();
		assert.equal(logoutJson.ok, true);
		assert.equal(logoutJson.auth.authenticated, false);
		assert.equal(logoutJson.auth.needsReauth, false);
		assert.equal(readAuthState(tmp.home), null);
		assert.deepEqual(readModelsState(tmp.home).models, {});
		const providersAfterRaw = readFileSync(providersPath, 'utf8');
		assert.ok(providersAfterRaw.includes('"unrelatedTop": 1.000,'), 'top-level number spelling preserved byte-for-byte');
		assert.ok(providersAfterRaw.includes(unrelatedAnthropicLine), 'unrelated anthropic provider preserved byte-for-byte');
		assert.ok(providersAfterRaw.includes(unrelatedOpenAiLine), 'unrelated openai provider preserved byte-for-byte');
		assert.ok(providersAfterRaw.includes(unrelatedGoogleLine), 'unrelated google provider preserved byte-for-byte');
		const providersAfter = JSON.parse(providersAfterRaw);
		assert.deepEqual(providersAfter.provider.cursor.models, {});
	} finally {
		await srv.close();
		await h2.close();
		await apiMock.close();
		tmp.cleanup();
	}
});

check('server: PKCE start/cancel tracks activeAuthOps and prevents late commit; concurrent model refresh shares one RPC and keeps cache on error', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const secret = makeHexSecret();
	const accessToken = makeJwt({sub: 'user_conc', email: 'conc@example.com', exp: Math.floor((clock.now() + 3_600_000) / 1000)});

	let h2Calls = 0;
	let failNextH2 = false;
	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': async (_stream, _headers, ctx) => {
			h2Calls += 1;
			await new Promise((r) => setTimeout(r, 30));
			if (failNextH2) {
				ctx.sendUnaryProto(new Uint8Array(0), {status: 503});
				return;
			}
			ctx.sendUnaryProto(
				encodeMessage('GetUsableModelsResponse', {
					models: [{model_id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4'}],
				}),
			);
		},
	});

	const apiMock = await createMockHttpServer({
		'GET /auth/poll': async (_req, res) => {
			await new Promise((r) => setTimeout(r, 40));
			res.statusCode = 404;
			res.end('pending');
		},
	});

	const authService = createAuthService({
		home: tmp.home,
		apiBaseUrl: apiMock.url,
		clock: () => clock.now(),
	});
	const catalogService = createCatalogService({
		home: tmp.home,
		authService,
		clock: () => clock.now(),
		fetchUsableModels: ({accessToken: tok, timeoutMs, signal}) =>
			getUsableModels({baseUrl: h2.url, accessToken: tok, timeoutMs, signal}),
	});

	const srv = createLoopbackServer({
		home: tmp.home,
		secret,
		authService,
		catalogService,
		clock: () => clock.now(),
	});
	await srv.listen(0);

	try {
		const baseUrl = `http://127.0.0.1:${srv.port}`;
		const headers = {authorization: `Bearer ${secret}`, 'content-type': 'application/json'};

		const startRes = await fetch(`${baseUrl}/control/auth/login`, {
			method: 'POST',
			headers,
			body: JSON.stringify({action: 'pkce_start'}),
		});
		assert.equal(startRes.status, 202);
		const startJson = await startRes.json();
		assert.match(startJson.authorizationUrl, /^https:\/\/cursor\.com\/loginDeepControl\?/);

		const stDuring = await (await fetch(`${baseUrl}/control/status`, {headers: {authorization: `Bearer ${secret}`}})).json();
		assert.equal(stDuring.activeAuthOps, 1);

		const cancelRes = await fetch(`${baseUrl}/control/auth/login`, {
			method: 'POST',
			headers,
			body: JSON.stringify({action: 'pkce_cancel', operationId: startJson.operationId}),
		});
		assert.equal(cancelRes.status, 200);
		assert.equal((await cancelRes.json()).status, 'cancelled');
		assert.equal(readAuthState(tmp.home), null);

		const stAfterCancel = await (await fetch(`${baseUrl}/control/status`, {headers: {authorization: `Bearer ${secret}`}})).json();
		assert.equal(stAfterCancel.activeAuthOps, 0);

		writeAuthState(tmp.home, {
			schemaVersion: 1,
			authMethod: 'pkce_browser',
			accessToken,
			refreshToken: makeJwt({sub: 'user_conc', typ: 'rt'}),
			expiresAt: computeExpiryMs(accessToken, clock.now()),
			refreshable: true,
			accountId: 'user_conc',
			email: 'conc@example.com',
			updatedAt: new Date(clock.now()).toISOString(),
		});
		const auth2 = createAuthService({home: tmp.home, apiBaseUrl: apiMock.url, clock: () => clock.now()});
		const cat2 = createCatalogService({
			home: tmp.home,
			authService: auth2,
			clock: () => clock.now(),
			fetchUsableModels: ({accessToken: tok, timeoutMs, signal}) =>
				getUsableModels({baseUrl: h2.url, accessToken: tok, timeoutMs, signal}),
		});
		const r1 = cat2.refresh();
		assert.equal(cat2.getActiveCatalogOpsCount(), 1);
		const [a, b, c] = await Promise.all([r1, cat2.refresh(), cat2.refresh()]);
		assert.equal(h2Calls, 1, 'concurrent catalog refresh must share one GetUsableModels RPC');
		assert.equal(cat2.getActiveCatalogOpsCount(), 0);
		assert.equal(a.catalog.count, 1);
		assert.equal(b.catalog.count, 1);
		assert.equal(c.catalog.count, 1);

		const cached = await cat2.getModels({refresh: false});
		assert.equal(h2Calls, 1);
		assert.equal(cached.data[0].id, 'claude-sonnet-4');

		failNextH2 = true;
		await assert.rejects(() => cat2.refresh());
		const stillCached = await cat2.getModels({refresh: false});
		assert.equal(stillCached.data[0].id, 'claude-sonnet-4');
	} finally {
		await srv.close();
		await h2.close();
		await apiMock.close();
		tmp.cleanup();
	}
});

check('state: enforces 0600 owner-only rejection with exact chmod 600 <path> across all secret-bearing state files', () => {
	const tmp = createTempHome();
	try {
		const secret = makeHexSecret();
		const accessToken = makeJwt({sub: 'u_perm', exp: 1_900_000_000});
		const refreshToken = makeJwt({sub: 'u_perm', typ: 'rt'});
		const nowIso = '2026-12-18T12:00:00.000Z';

		writeProxyState(tmp.home, {schemaVersion: 1, port: 41937, pid: null, secret, startedAt: null, idleTimeoutMs: 600_000});
		writeAuthState(tmp.home, {
			schemaVersion: 1,
			authMethod: 'pkce_browser',
			accessToken,
			refreshToken,
			expiresAt: Date.UTC(2026, 11, 18, 13, 0, 0),
			refreshable: true,
			accountId: 'u_perm',
			email: 'perm@example.com',
			updatedAt: nowIso,
		});
		writeModelsState(tmp.home, {schemaVersion: 1, accountId: 'u_perm', fetchedAt: nowIso, models: {}});
		writeConversationsState(tmp.home, {schemaVersion: 1, maxEntries: 512, entries: []});
		writeContextLimitsState(tmp.home, {schemaVersion: 1, limits: {}});

		const targets = [
			{file: 'cursor-proxy.json', reader: () => readProxyState(tmp.home)},
			{file: 'cursor-auth.json', reader: () => readAuthState(tmp.home)},
			{file: 'cursor-models.json', reader: () => readModelsState(tmp.home)},
			{file: 'cursor-conversations.json', reader: () => readConversationsState(tmp.home)},
			{file: 'cursor-context-limits.json', reader: () => readContextLimitsState(tmp.home)},
		];

		for (const {file, reader} of targets) {
			const filePath = join(tmp.commandcodeDir, file);
			const escaped = filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			for (const badMode of [0o700, 0o400, 0o000, 0o644, 0o640, 0o604, 0o660, 0o601]) {
				chmodSync(filePath, badMode);
				assert.throws(
					() => reader(),
					(err) => {
						assert.ok(err instanceof StateSecurityError, `${file} (${badMode.toString(8)}) must throw StateSecurityError`);
						assert.match(err.message, new RegExp(`chmod 600 ${escaped}`));
						assertRedacted(err.message, [secret, accessToken, refreshToken]);
						return true;
					},
				);
			}
			chmodSync(filePath, 0o600);
			assert.ok(reader() !== null, `${file} must read cleanly once restored to 0600`);
		}
	} finally {
		tmp.cleanup();
	}
});

check('server: redacts accessToken, refreshToken, crsr_*, and 64-hex secret across /control/status, /control/event, and error envelopes', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const secret = makeHexSecret();
	const accessToken = makeJwt({sub: 'u_redact', email: 'redact@example.com', exp: Math.floor((clock.now() + 3_600_000) / 1000)});
	const refreshToken = makeJwt({sub: 'u_redact', typ: 'rt'});
	const crsrKey = 'crsr_live_audit_redaction_secret_12345';
	const allSecrets = [secret, accessToken, refreshToken, crsrKey];

	writeAuthState(tmp.home, {
		schemaVersion: 1,
		authMethod: 'pkce_browser',
		accessToken,
		refreshToken,
		expiresAt: computeExpiryMs(accessToken, clock.now()),
		refreshable: true,
		accountId: 'u_redact',
		email: 'redact@example.com',
		updatedAt: new Date(clock.now()).toISOString(),
	});

	const apiMock = await createMockHttpServer({
		'POST /auth/exchange_user_api_key': (_req, res) => {
			res.statusCode = 401;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({error: `rejected ${crsrKey} ${accessToken} ${refreshToken} ${secret}`}));
		},
	});

	const authService = createAuthService({home: tmp.home, apiBaseUrl: apiMock.url, clock: () => clock.now()});
	const catalogService = createCatalogService({home: tmp.home, authService, clock: () => clock.now()});
	const srv = createLoopbackServer({
		home: tmp.home,
		secret,
		authService,
		catalogService,
		clock: () => clock.now(),
		maxControlBodyBytes: 256,
	});
	await srv.listen(0);

	try {
		const baseUrl = `http://127.0.0.1:${srv.port}`;
		const headers = {authorization: `Bearer ${secret}`, 'content-type': 'application/json'};

		const stRes = await fetch(`${baseUrl}/control/status`, {headers: {authorization: `Bearer ${secret}`}});
		assert.equal(stRes.status, 200);
		assertRedacted(await stRes.text(), allSecrets);

		const failEx = await fetch(`${baseUrl}/control/auth/login`, {
			method: 'POST',
			headers,
			body: JSON.stringify({action: 'api_key_exchange', apiKey: crsrKey}),
		});
		assert.equal(failEx.status, 401);
		assertRedacted(await failEx.text(), allSecrets);

		const evOk = await fetch(`${baseUrl}/control/event`, {
			method: 'POST',
			headers,
			body: JSON.stringify({type: 'tool_update', toolCallId: 'toolu_r1'}),
		});
		assert.equal(evOk.status, 202);
		assertRedacted(await evOk.text(), allSecrets);

		const evBad = await fetch(`${baseUrl}/control/event`, {
			method: 'POST',
			headers,
			body: JSON.stringify({type: `bad_${crsrKey}_${secret}`}),
		});
		assert.equal(evBad.status, 400);
		assertRedacted(await evBad.text(), allSecrets);

		const evCorrupt = await fetch(`${baseUrl}/control/event`, {
			method: 'POST',
			headers,
			body: `{"broken": "${crsrKey}"`,
		});
		assert.equal(evCorrupt.status, 400);
		assertRedacted(await evCorrupt.text(), allSecrets);

		const evOversized = await fetch(`${baseUrl}/control/event`, {
			method: 'POST',
			headers,
			body: JSON.stringify({type: 'tool_update', toolCallId: 'x'.repeat(400)}),
		});
		assert.equal(evOversized.status, 413);
		const evOversizedText = await evOversized.text();
		assert.equal(JSON.parse(evOversizedText).error.type, 'payload_too_large');
		assertRedacted(evOversizedText, allSecrets);

		const evWrongCt = await fetch(`${baseUrl}/control/event`, {
			method: 'POST',
			headers: {authorization: `Bearer ${secret}`, 'content-type': 'text/plain'},
			body: '{}',
		});
		assert.equal(evWrongCt.status, 415);
		assertRedacted(await evWrongCt.text(), allSecrets);
	} finally {
		await srv.close();
		await apiMock.close();
		tmp.cleanup();
	}
});



check('state: rejects symlinks (file, dangling, parent dir) and fails closed on win32 ACL check (R009)', () => {
	const tmp = createTempHome();
	try {
		const realTarget = join(tmp.home, 'real-auth.json');
		writeFileSync(realTarget, JSON.stringify({schemaVersion: 1}), {mode: 0o600});
		chmodSync(realTarget, 0o600);

		const symlinkAuth = join(tmp.commandcodeDir, 'cursor-auth.json');
		symlinkSync(realTarget, symlinkAuth);
		assert.throws(() => assertOwnerOnlyFile(symlinkAuth), (err) => err instanceof StateSecurityError && err.code === 'SYMLINK_NOT_ALLOWED');
		assert.throws(() => readAuthState(tmp.home), (err) => err instanceof StateSecurityError && err.code === 'SYMLINK_NOT_ALLOWED');
		rmSync(symlinkAuth, {force: true});

		const danglingProxy = join(tmp.commandcodeDir, 'cursor-proxy.json');
		symlinkSync(join(tmp.home, 'does-not-exist.json'), danglingProxy);
		assert.throws(() => readProxyState(tmp.home), (err) => err instanceof StateSecurityError && err.code === 'SYMLINK_NOT_ALLOWED');
		rmSync(danglingProxy, {force: true});

		const tmpSym = createTempHome('mod-cursor-symdir-');
		try {
			const realCc = join(tmpSym.home, 'real-cc');
			mkdirSync(realCc, {recursive: true, mode: 0o700});
			rmSync(tmpSym.commandcodeDir, {recursive: true, force: true});
			symlinkSync(realCc, tmpSym.commandcodeDir);
			writeFileSync(join(realCc, 'cursor-proxy.json'), '{}', {mode: 0o600});
			chmodSync(join(realCc, 'cursor-proxy.json'), 0o600);
			assert.throws(
				() => assertOwnerOnlyFile(join(tmpSym.commandcodeDir, 'cursor-proxy.json')),
				(err) => err instanceof StateSecurityError && err.code === 'SYMLINK_NOT_ALLOWED',
			);
		} finally {
			tmpSym.cleanup();
		}

		assert.throws(
			() => assertOwnerOnlyFile(realTarget, {platform: 'win32', checkWindowsAcl: null}),
			(err) => err instanceof StateSecurityError && err.code === 'UNSAFE_PERMISSIONS',
		);
		assert.throws(
			() =>
				assertOwnerOnlyFile(realTarget, {
					platform: 'win32',
					checkWindowsAcl: () => {
						throw new StateSecurityError('unsafe acl', 'UNSAFE_PERMISSIONS');
					},
				}),
			(err) => err instanceof StateSecurityError && err.code === 'UNSAFE_PERMISSIONS',
		);
		assert.ok(assertOwnerOnlyFile(realTarget, {platform: 'win32', checkWindowsAcl: () => {}}));
	} finally {
		tmp.cleanup();
	}
});

check('state & auth: rejects leading-whitespace crsr_* and whitespace-only tokens at every boundary (R010)', async () => {
	const tmp = createTempHome();
	const now = Date.UTC(2026, 11, 18, 12, 0, 0);
	const validJwt = makeJwt({sub: 'u_ws', exp: Math.floor((now + 3_600_000) / 1000)});

	try {
		for (const badAccess of [' crsr_secret_leading', '\tcrsr_secret_tab', '  CRSR_upper_secret', '   ', '']) {
			assert.throws(
				() =>
					parseAuthState({
						schemaVersion: 1,
						authMethod: 'api_key_exchange',
						accessToken: badAccess,
						refreshToken: null,
						expiresAt: now + 3_000_000,
						refreshable: false,
						accountId: 'u_ws',
						email: null,
						updatedAt: new Date(now).toISOString(),
					}),
				StateValidationError,
			);
			assert.throws(
				() =>
					buildPersistedAuthRecord({
						authMethod: 'api_key_exchange',
						accessToken: badAccess,
						refreshToken: null,
						now,
					}),
			);
		}

		for (const badRefresh of [' crsr_rt_leading', '\ncrsr_rt_newline', '   ']) {
			assert.throws(
				() =>
					parseAuthState({
						schemaVersion: 1,
						authMethod: 'pkce_browser',
						accessToken: validJwt,
						refreshToken: badRefresh,
						expiresAt: now + 3_000_000,
						refreshable: true,
						accountId: 'u_ws',
						email: null,
						updatedAt: new Date(now).toISOString(),
					}),
				StateValidationError,
			);
		}

		let mode = 'bad_access';
		const srv = await createMockHttpServer({
			'POST /auth/exchange_user_api_key': (_req, res) => {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				if (mode === 'bad_access') {
					res.end(JSON.stringify({accessToken: ' crsr_leaked_back_as_access'}));
				} else {
					res.end(JSON.stringify({accessToken: validJwt, refreshToken: '  crsr_leaked_back_as_refresh'}));
				}
			},
			'POST /oauth/token': (_req, res) => {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({access_token: ' crsr_from_refresh'}));
			},
			'GET /auth/poll': (_req, res) => {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({accessToken: ' crsr_from_poll', refreshToken: 'rt_ok'}));
			},
		});

		try {
			const auth = createAuthService({home: tmp.home, apiBaseUrl: srv.url, clock: () => now});
			await assert.rejects(() => auth.exchangeApiKey('crsr_input_key'), (err) => err.code === 'forbidden_persistence');
			assert.equal(existsSync(join(tmp.commandcodeDir, 'cursor-auth.json')), false);

			mode = 'bad_refresh';
			await assert.rejects(() => auth.exchangeApiKey('crsr_input_key'), (err) => err.code === 'forbidden_persistence');
			assert.equal(existsSync(join(tmp.commandcodeDir, 'cursor-auth.json')), false);

			await assert.rejects(
				() => refreshOAuthToken({refreshToken: 'rt_valid', apiBaseUrl: srv.url, clock: () => now}),
				(err) => err.code === 'forbidden_persistence',
			);
			await assert.rejects(
				() => pollForTokens({uuid: 'u', verifier: 'v', apiBaseUrl: srv.url, sleep: async () => {}}),
				(err) => err.code === 'forbidden_persistence',
			);
		} finally {
			await srv.close();
		}
	} finally {
		tmp.cleanup();
	}
});

check('state: preserves validated unknown top-level JSON fields on round-trip and rejects unsupported schemaVersion (R046)', () => {
	const tmp = createTempHome();
	const nowIso = '2026-12-18T12:00:00.000Z';
	const secret = makeHexSecret();
	const jwt = makeJwt({sub: 'u_ext', exp: 1_900_000_000});

	try {
		const proxy = {
			schemaVersion: 1,
			port: 41937,
			pid: null,
			secret,
			startedAt: null,
			idleTimeoutMs: 600_000,
			customMeta: {owner: 'team-a', rev: 3},
		};
		writeProxyState(tmp.home, proxy);
		assert.deepEqual(readProxyState(tmp.home).customMeta, {owner: 'team-a', rev: 3});

		const auth = {
			schemaVersion: 1,
			authMethod: 'pkce_browser',
			accessToken: jwt,
			refreshToken: null,
			expiresAt: Date.UTC(2026, 11, 18, 13, 0, 0),
			refreshable: false,
			accountId: 'u_ext',
			email: null,
			updatedAt: nowIso,
			extraFlag: true,
		};
		writeAuthState(tmp.home, auth);
		assert.equal(readAuthState(tmp.home).extraFlag, true);

		writeModelsState(tmp.home, {schemaVersion: 1, accountId: 'u_ext', fetchedAt: nowIso, models: {}, note: 'keep'});
		assert.equal(readModelsState(tmp.home).note, 'keep');

		writeContextLimitsState(tmp.home, {schemaVersion: 1, limits: {}, source: 'obs'});
		assert.equal(readContextLimitsState(tmp.home).source, 'obs');

		writeConversationsState(tmp.home, {schemaVersion: 1, maxEntries: 512, entries: [], tag: 'c1'});
		assert.equal(readConversationsState(tmp.home).tag, 'c1');

		for (const parser of [
			parseProxyState,
			parseAuthState,
			parseModelsState,
			parseContextLimitsState,
			parseConversationsState,
		]) {
			assert.throws(() => parser({schemaVersion: 2}), StateValidationError);
		}
	} finally {
		tmp.cleanup();
	}
});

check('state: reconcileStaleTempFiles removes only dead-PID Cursor-prefixed .tmp files (R015)', () => {
	const tmp = createTempHome();
	try {
		const stale1 = join(tmp.commandcodeDir, '.cursor-tmp.cursor-auth.json.999999.abcdef012345.tmp');
		const stale2 = join(tmp.commandcodeDir, '.cursor-proxy.json.999999.abcdef012345.tmp');
		const liveOther = join(tmp.commandcodeDir, '.cursor-tmp.cursor-models.json.424242.abcdef012345.tmp');
		const foreignTmp = join(tmp.commandcodeDir, 'user-scratch.tmp');

		for (const f of [stale1, stale2, liveOther, foreignTmp]) {
			writeFileSync(f, 'x', {mode: 0o600});
		}

		const removed = reconcileStaleTempFiles(tmp.home, {
			isPidAlive: (pid) => pid === 424242,
		});
		assert.equal(removed.length, 2);
		assert.equal(existsSync(stale1), false);
		assert.equal(existsSync(stale2), false);
		assert.equal(existsSync(liveOther), true, 'live-PID temp file must not be removed');
		assert.equal(existsSync(foreignTmp), true, 'non-Cursor temp file must never be removed');
	} finally {
		tmp.cleanup();
	}
});

check('providers-json: enforces lock + stale-PID recovery, SHA-256 CAS retry, ownership recheck, and duplicate key rejection (R006)', () => {
	const tmp = createTempHome();
	const providersPath = join(tmp.commandcodeDir, 'providers.json');
	const lockPath = join(tmp.commandcodeDir, 'providers.json.lock');

	try {
		const dupTop =
			'{\n  "provider": {"cursor": {"apiKey": "!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure", "models": {}}},\n  "provider": {"other": {}}\n}\n';
		writeFileSync(providersPath, dupTop, {mode: 0o600});
		assert.throws(
			() => syncCursorModelsToProvidersJson(tmp.home, {'claude-sonnet-4': {name: 'Claude Sonnet 4', reasoning: false}}),
			(err) => err instanceof StateValidationError && err.code === 'DUPLICATE_KEY',
		);
		assert.equal(readFileSync(providersPath, 'utf8'), dupTop);

		const dupCursor =
			'{\n  "provider": {\n    "cursor": {"apiKey": "!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure", "models": {}},\n    "cursor": {"apiKey": "!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure", "models": {}}\n  }\n}\n';
		writeFileSync(providersPath, dupCursor, {mode: 0o600});
		assert.throws(
			() => syncCursorModelsToProvidersJson(tmp.home, {'claude-sonnet-4': {name: 'Claude Sonnet 4', reasoning: false}}),
			(err) => err instanceof StateValidationError && err.code === 'DUPLICATE_KEY',
		);
		assert.equal(readFileSync(providersPath, 'utf8'), dupCursor);

		const baseProviders = [
			'{',
			'  "provider": {',
			'    "anthropic": { "name": "Anthropic" },',
			'    "cursor": {',
			'      "name": "Cursor",',
			'      "apiKey": "!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure",',
			'      "models": {}',
			'    }',
			'  }',
			'}',
			'',
		].join('\n');
		writeFileSync(providersPath, baseProviders, {mode: 0o600});
		writeFileSync(lockPath, `pid=999999 phase=editing nonce=${'a'.repeat(32)} startedAt=2020-01-01T00:00:00.000Z\n`, {mode: 0o600});

		let injectedConcurrentEdit = false;
		const res = syncCursorModelsToProvidersJson(
			tmp.home,
			{'claude-sonnet-4': {name: 'Claude Sonnet 4', reasoning: false}},
			{
				onBeforeRename: ({attempt}) => {
					if (attempt === 0 && !injectedConcurrentEdit) {
						injectedConcurrentEdit = true;
						const concurrentRaw = baseProviders.replace(
							'    "anthropic": { "name": "Anthropic" },',
							'    "anthropic": { "name": "Anthropic" },\n    "openai": { "name": "OpenAI Concurrent" },',
						);
						writeFileSync(providersPath, concurrentRaw, {mode: 0o600});
					}
				},
			},
		);
		assert.equal(res.updated, true);
		assert.equal(injectedConcurrentEdit, true);
		assert.equal(existsSync(lockPath), false, 'lockfile must be cleaned up after sync');
		const afterCas = readFileSync(providersPath, 'utf8');
		assert.ok(afterCas.includes('"openai": { "name": "OpenAI Concurrent" },'), 'CAS retry must preserve concurrent unrelated edit');
		assert.ok(JSON.parse(afterCas).provider.cursor.models['claude-sonnet-4'], 'CAS retry must still write cursor models');

		assert.throws(
			() =>
				syncCursorModelsToProvidersJson(
					tmp.home,
					{'composer-1': {name: 'Composer 1', reasoning: false}},
					{
						onBeforeRename: () => {
							writeFileSync(
								providersPath,
								JSON.stringify({provider: {cursor: {name: 'Foreign', apiKey: 'other', models: {}}}}),
								{mode: 0o600},
							);
						},
					},
				),
			ProviderOwnershipError,
		);
		assert.equal(existsSync(lockPath), false);
	} finally {
		tmp.cleanup();
	}
});

check('cli: production handleServe wires authService.setOnLogout -> catalogService.clearForLogout and preserves 3 unrelated providers (R007, R053)', async () => {
	const tmp = createTempHome('mod-cursor-r007-');
	const secret = makeHexSecret();
	const nowIso = '2026-12-18T12:00:00.000Z';
	const accessToken = makeJwt({sub: 'u_prod_logout', email: 'prod@example.com', exp: Math.floor((Date.now() + 3_600_000) / 1000)});

	const port = await new Promise((resolvePort, reject) => {
		const s = net.createServer();
		s.once('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const addr = s.address();
			const p = typeof addr === 'object' && addr ? addr.port : 0;
			s.close(() => resolvePort(p));
		});
	});

	writeProxyState(tmp.home, {
		schemaVersion: 1,
		port,
		pid: null,
		secret,
		startedAt: null,
		idleTimeoutMs: 600_000,
	});
	writeAuthState(tmp.home, {
		schemaVersion: 1,
		authMethod: 'pkce_browser',
		accessToken,
		refreshToken: makeJwt({sub: 'u_prod_logout', typ: 'rt'}),
		expiresAt: Date.now() + 3_000_000,
		refreshable: true,
		accountId: 'u_prod_logout',
		email: 'prod@example.com',
		updatedAt: nowIso,
	});
	writeModelsState(tmp.home, {
		schemaVersion: 1,
		accountId: 'u_prod_logout',
		fetchedAt: nowIso,
		models: {
			'claude-sonnet-4': {
				id: 'claude-sonnet-4',
				displayName: 'Claude Sonnet 4',
				reasoningEfforts: ['low', 'high'],
				thinkingLevelMap: {low: 'claude-sonnet-4-low', high: 'claude-sonnet-4-high'},
				contextWindow: {declaredTokens: 200000, observedContextLimits: {}, effectiveTokens: 200000},
				maxOutputTokens: 16384,
				inputModalities: ['text'],
				fast: {kind: 'none'},
			},
		},
	});
	writeContextLimitsState(tmp.home, {
		schemaVersion: 1,
		limits: {'claude-sonnet-4': {maxTokens: 128000, observedAt: nowIso}},
	});
	writeConversationsState(tmp.home, {
		schemaVersion: 1,
		maxEntries: 512,
		entries: [
			{
				baseConversationKey: 'b'.repeat(64),
				wireConversationId: '22222222-2222-4222-8222-222222222222',
				rotationCount: 0,
				compactionAttempted: false,
				updatedAt: nowIso,
			},
		],
	});

	const p1 = '    "anthropic": { "name": "Anthropic", "api": "anthropic-messages", "timeout": 30000 },';
	const p2 = '    "openai": { "name": "OpenAI", "api": "openai-responses", "extra": [1, 2, 3] },';
	const p3 = '    "google": { "name": "Google", "api": "google", "precision": 2.500 }';
	const providersPath = join(tmp.commandcodeDir, 'providers.json');
	writeFileSync(
		providersPath,
		[
			'{',
			'  "provider": {',
			p1,
			'    "cursor": {',
			'      "name": "Cursor",',
			'      "api": "anthropic-messages",',
			`      "baseURL": "http://127.0.0.1:${port}",`,
			'      "apiKey": "!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure",',
			'      "models": {',
			'        "claude-sonnet-4": { "name": "Claude Sonnet 4", "reasoning": true }',
			'      }',
			'    },',
			p2,
			p3,
			'  }',
			'}',
			'',
		].join('\n'),
		{mode: 0o600},
	);

	let stderrBuf = '';
	const servePromise = handleServe({
		home: tmp.home,
		entrypointPath: join(tmp.home, 'cursor-proxy.mjs'),
		stderr: {write: (s) => (stderrBuf += s)},
		exitOnShutdown: false,
	});

	try {
		const baseUrl = `http://127.0.0.1:${port}`;
		let ready = false;
		for (let i = 0; i < 60; i += 1) {
			try {
				const r = await fetch(`${baseUrl}/control/status`, {headers: {authorization: `Bearer ${secret}`}});
				if (r.status === 200) {
					ready = true;
					break;
				}
			} catch (_err) {
				void _err;
			}
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.equal(ready, true, `handleServe must listen cleanly (stderr: ${stderrBuf})`);

		const logoutRes = await fetch(`${baseUrl}/control/auth/logout`, {
			method: 'POST',
			headers: {authorization: `Bearer ${secret}`, 'content-type': 'application/json'},
			body: '{}',
		});
		assert.equal(logoutRes.status, 200);

		assert.equal(readAuthState(tmp.home), null);
		assert.deepEqual(readModelsState(tmp.home).models, {});
		assert.deepEqual(readContextLimitsState(tmp.home).limits, {});
		assert.deepEqual(readConversationsState(tmp.home).entries, []);

		const rawProvidersAfter = readFileSync(providersPath, 'utf8');
		assert.ok(rawProvidersAfter.includes(p1), 'provider 1 preserved byte-for-byte');
		assert.ok(rawProvidersAfter.includes(p2), 'provider 2 preserved byte-for-byte');
		assert.ok(rawProvidersAfter.includes(p3), 'provider 3 preserved byte-for-byte');
		assert.deepEqual(JSON.parse(rawProvidersAfter).provider.cursor.models, {});

		await fetch(`${baseUrl}/control/shutdown`, {
			method: 'POST',
			headers: {authorization: `Bearer ${secret}`, 'content-type': 'application/json'},
			body: JSON.stringify({mode: 'abort', timeoutMs: 2000}),
		});
		const exitCode = await servePromise;
		assert.equal(exitCode, 0);
	} finally {
		tmp.cleanup();
	}
});

check('auth: logout serializes, aborts in-flight API-key exchange & token refresh, and prevents credential resurrection (R008)', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const expiredAccess = makeJwt({sub: 'u_race', email: 'race@example.com', exp: Math.floor((clock.now() - 10_000) / 1000)});
	const freshAccess = makeJwt({sub: 'u_race', email: 'race@example.com', exp: Math.floor((clock.now() + 3_600_000) / 1000)});
	const rt = makeJwt({sub: 'u_race', typ: 'rt'});

	let releaseExchange;
	let exchangeReached;
	let releaseRefresh;
	let refreshReached;
	const exchangeEntered = new Promise((r) => {
		exchangeReached = r;
	});
	const refreshEntered = new Promise((r) => {
		refreshReached = r;
	});

	const slowFetch = (url, init) =>
		new Promise((resolve, reject) => {
			if (String(url).includes('/auth/exchange_user_api_key')) {
				exchangeReached();
				releaseExchange = () => {
					resolve({
						ok: true,
						status: 200,
						async json() {
							return {accessToken: freshAccess};
						},
					});
				};
				init?.signal?.addEventListener('abort', () => {
					setTimeout(() => {
						resolve({
							ok: true,
							status: 200,
							async json() {
								return {accessToken: freshAccess};
							},
						});
					}, 15);
				});
				return;
			}
			if (String(url).includes('/oauth/token')) {
				refreshReached();
				releaseRefresh = () => {
					resolve({
						ok: true,
						status: 200,
						async json() {
							return {access_token: freshAccess};
						},
					});
				};
				init?.signal?.addEventListener('abort', () => {
					setTimeout(() => {
						resolve({
							ok: true,
							status: 200,
							async json() {
								return {access_token: freshAccess};
							},
						});
					}, 15);
				});
				return;
			}
			reject(new Error(`unexpected url: ${url}`));
		});

	try {
		let hookEntered;
		let releaseHook;
		const hookReached = new Promise((r) => {
			hookEntered = r;
		});
		const auth = createAuthService({
			home: tmp.home,
			fetchImpl: slowFetch,
			clock: () => clock.now(),
			onLogout: async () => {
				hookEntered();
				await new Promise((r) => {
					releaseHook = r;
				});
			},
		});

		const exPromise = auth.exchangeApiKey('crsr_race_secret_key');
		await exchangeEntered;
		const logoutPromise = auth.logout();
		await hookReached;

		await assert.rejects(() => auth.getValidAccessToken(), (err) => err.code === 'logout_in_progress');
		await assert.rejects(() => auth.exchangeApiKey('crsr_during_logout'), (err) => err.code === 'logout_in_progress');

		releaseHook();
		releaseExchange?.();
		await assert.rejects(() => exPromise, (err) => err.code === 'logged_out' || err.category === 'cancelled');
		await logoutPromise;
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(existsSync(join(tmp.commandcodeDir, 'cursor-auth.json')), false, 'exchange must NOT resurrect cursor-auth.json');

		writeAuthState(tmp.home, {
			schemaVersion: 1,
			authMethod: 'pkce_browser',
			accessToken: expiredAccess,
			refreshToken: rt,
			expiresAt: computeExpiryMs(expiredAccess, clock.now()),
			refreshable: true,
			accountId: 'u_race',
			email: 'race@example.com',
			updatedAt: new Date(clock.now()).toISOString(),
		});
		const auth2 = createAuthService({home: tmp.home, fetchImpl: slowFetch, clock: () => clock.now()});
		const refreshPromise = auth2.getValidAccessToken();
		await refreshEntered;
		const logout2 = auth2.logout();
		releaseRefresh?.();
		await assert.rejects(() => refreshPromise, (err) => err.code === 'logged_out' || err.category === 'cancelled');
		await logout2;
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(existsSync(join(tmp.commandcodeDir, 'cursor-auth.json')), false, 'refresh must NOT resurrect cursor-auth.json');
		assert.equal(auth2.getPublicStatus().needsReauth, false, 'aborted refresh during logout must not pollute reauthState');

		const auth3 = createAuthService({
			home: tmp.home,
			fetchImpl: async (_url, {signal}) =>
				new Promise((_res, rej) => {
					signal?.addEventListener('abort', () => rej(Object.assign(new Error('Aborted'), {name: 'AbortError'})));
				}),
			clock: () => clock.now(),
		});
		auth3.startPkceLogin();
		assert.equal(auth3.getActiveAuthOpsCount(), 1);
		await auth3.abortAll();
		assert.equal(auth3.getActiveAuthOpsCount(), 0);
	} finally {
		tmp.cleanup();
	}
});

check('cli: lock ownership, handoff TOCTOU, canonical PID verification, --stop during phase=starting, and win32 stop failure (R011, R012, R014)', async () => {
	const tmp = createTempHome('mod-cursor-cli-hardening-');
	const {proxyLock} = {proxyLock: join(tmp.commandcodeDir, 'cursor-proxy.lock')};
	const scriptPath = join(tmp.home, 'scripts', 'cursor-proxy.mjs');
	mkdirSync(join(tmp.home, 'scripts'), {recursive: true});
	writeFileSync(scriptPath, '// stub\n', {mode: 0o600});
	const secret = makeHexSecret();

	try {
		writeProxyState(tmp.home, {
			schemaVersion: 1,
			port: 41937,
			pid: null,
			secret,
			startedAt: null,
			idleTimeoutMs: 600_000,
		});
		let serveStderr = '';
		const missingLockRc = await handleServe({
			home: tmp.home,
			entrypointPath: scriptPath,
			lockNonce: 'a'.repeat(32),
			stderr: {write: (s) => (serveStderr += s)},
			exitOnShutdown: false,
		});
		assert.equal(missingLockRc, 1);
		assert.match(serveStderr, /missing/i);
		assert.equal(existsSync(proxyLock), false);

		assert.throws(
			() => handoffLockToServing(proxyLock, {pid: process.pid, nonce: 'b'.repeat(32)}),
			StateValidationError,
		);
		const nonce1 = '1'.repeat(32);
		const nonce2 = '2'.repeat(32);
		assert.equal(acquireStartLock(proxyLock, {pid: process.pid, nonce: nonce1}).acquired, true);
		const id1 = readLockSentinelWithIdentity(proxyLock);
		assert.throws(() => handoffLockToServing(proxyLock, {pid: process.pid, nonce: nonce2}), StateValidationError);
		handoffLockToServing(proxyLock, {pid: process.pid, nonce: nonce1});
		assert.equal(readLockSentinel(proxyLock).phase, 'serving');

		assert.equal(
			releaseLockIfOwned(proxyLock, {nonce: nonce1, expectedDev: id1.dev, expectedIno: id1.ino}),
			false,
			'stale inode identity must never unlink newer lockfile',
		);
		assert.equal(existsSync(proxyLock), true);
		const idServed = readLockSentinelWithIdentity(proxyLock);
		assert.equal(
			releaseLockIfOwned(proxyLock, {nonce: nonce1, expectedDev: idServed.dev, expectedIno: idServed.ino}),
			true,
		);
		assert.equal(existsSync(proxyLock), false);

		const mockUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
		const okArgs = {
			expectedScriptPath: scriptPath,
			requireServe: true,
			expectedNonce: nonce1,
			requireNonce: true,
			isProcessAliveImpl: () => true,
		};
		assert.equal(
			isCursorProxyProcess(1234, {
				...okArgs,
				getProcessInfoImpl: () => ({uid: mockUid, command: `node ${scriptPath} --serve --lock-nonce ${nonce1}`}),
			}),
			true,
		);
		assert.equal(
			isCursorProxyProcess(1234, {
				...okArgs,
				getProcessInfoImpl: () => ({uid: mockUid, command: `node /tmp/evil/cursor-proxy.mjs --serve --lock-nonce ${nonce1}`}),
			}),
			false,
		);
		assert.equal(
			isCursorProxyProcess(1234, {
				...okArgs,
				getProcessInfoImpl: () => ({uid: mockUid, command: `node ${scriptPath} --serve --lock-nonce ${nonce2}`}),
			}),
			false,
		);
		assert.equal(
			isCursorProxyProcess(1234, {
				expectedScriptPath: null,
				requireServe: false,
				isProcessAliveImpl: () => true,
				getProcessInfoImpl: () => ({uid: mockUid, command: 'node /any/cursor-proxy.mjs --ensure'}),
			}),
			false,
		);

		const starterPid = 55555;
		const startingNonce = 'c'.repeat(32);
		acquireStartLock(proxyLock, {pid: starterPid, nonce: startingNonce});
		let starterAlive = true;
		const killed = [];
		const stopRc = await handleStop({
			home: tmp.home,
			entrypointPath: scriptPath,
			platform: 'darwin',
			requestShutdownImpl: async () => ({ok: false, status: 0, error: 'ECONNREFUSED'}),
			probeStatusImpl: async () => ({ok: false, status: 0, error: 'ECONNREFUSED'}),
			isProcessAliveImpl: (p) => (p === starterPid ? starterAlive : false),
			getProcessInfoImpl: (p) =>
				p === starterPid ? {uid: mockUid, command: `node ${scriptPath} --ensure`} : null,
			findServePidsByNonceImpl: () => [],
			killImpl: (p, sig) => {
				killed.push([p, sig]);
				if (p === starterPid) starterAlive = false;
			},
		});
		assert.equal(stopRc, 0);
		assert.deepEqual(killed, [[starterPid, 'SIGTERM']]);
		assert.equal(existsSync(proxyLock), false, 'starting lock must be invalidated by --stop');
		assert.throws(
			() => handoffLockToServing(proxyLock, {pid: 55556, nonce: startingNonce}),
			StateValidationError,
		);

		writeProxyState(tmp.home, {
			schemaVersion: 1,
			port: 41937,
			pid: 77777,
			secret,
			startedAt: '2026-12-18T12:00:00.000Z',
			idleTimeoutMs: 600_000,
		});
		let winStderr = '';
		const winStopRc = await handleStop({
			home: tmp.home,
			entrypointPath: scriptPath,
			platform: 'win32',
			stderr: {write: (s) => (winStderr += s)},
			requestShutdownImpl: async () => ({ok: false, status: 0, error: 'ECONNREFUSED'}),
			isProcessAliveImpl: (p) => p === 77777,
			findServePidsByNonceImpl: () => [],
		});
		assert.equal(winStopRc, 1, 'win32 stop must return non-zero when live pid cannot be verified/stopped');
		assert.match(winStderr, /77777/);
		assert.equal(readProxyState(tmp.home).pid, 77777, 'win32 stop failure must preserve pid in cursor-proxy.json');
	} finally {
		tmp.cleanup();
	}
});

check('edge-cases: empty usable-model catalog, missing/locked local credentials, wrong-account API key, and double concurrent logout (R054)', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const accessToken = makeJwt({sub: 'u_empty', email: 'empty@example.com', exp: Math.floor((clock.now() + 3_600_000) / 1000)});
	const providersPath = join(tmp.commandcodeDir, 'providers.json');
	writeFileSync(
		providersPath,
		JSON.stringify(
			{
				provider: {
					cursor: {
						name: 'Cursor',
						api: 'anthropic-messages',
						baseURL: 'http://127.0.0.1:41937',
						apiKey: '!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure',
						models: {'old-model': {name: 'Old', reasoning: false}},
					},
				},
			},
			null,
			2,
		) + '\n',
		{mode: 0o600},
	);

	const apiMock = await createMockHttpServer({
		'POST /auth/exchange_user_api_key': (_req, res) => {
			res.statusCode = 403;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({error: 'API key belongs to another account or is unauthorized'}));
		},
	});
	const h2Empty = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': (_stream, _headers, ctx) => {
			ctx.sendUnaryProto(encodeMessage('GetUsableModelsResponse', {models: []}));
		},
	});

	try {
		const auth = createAuthService({
			home: tmp.home,
			apiBaseUrl: apiMock.url,
			clock: () => clock.now(),
			localImportReaders: {
				platform: 'darwin',
				readMacKeychain: () => null,
				readJsonFile: () => null,
			},
		});
		await assert.rejects(
			() => auth.previewLocalImport({source: 'cursor_app'}),
			(err) => err.code === 'no_local_credentials' && err.status === 404,
		);
		assert.equal(existsSync(join(tmp.commandcodeDir, 'cursor-auth.json')), false);

		const wrongKey = 'crsr_wrong_account_secret_key_555';
		await assert.rejects(
			() => auth.exchangeApiKey(wrongKey),
			(err) => {
				assert.equal(err.code, 'exchange_failed');
				assert.equal(err.status, 403);
				assertRedacted(err.message, [wrongKey]);
				return true;
			},
		);
		assert.equal(existsSync(join(tmp.commandcodeDir, 'cursor-auth.json')), false);

		writeAuthState(tmp.home, {
			schemaVersion: 1,
			authMethod: 'pkce_browser',
			accessToken,
			refreshToken: null,
			expiresAt: computeExpiryMs(accessToken, clock.now()),
			refreshable: false,
			accountId: 'u_empty',
			email: 'empty@example.com',
			updatedAt: new Date(clock.now()).toISOString(),
		});
		const authEmpty = createAuthService({home: tmp.home, apiBaseUrl: apiMock.url, clock: () => clock.now()});
		const catalog = createCatalogService({
			home: tmp.home,
			authService: authEmpty,
			clock: () => clock.now(),
			fetchUsableModels: ({accessToken: tok, timeoutMs, signal}) =>
				getUsableModels({baseUrl: h2Empty.url, accessToken: tok, timeoutMs, signal}),
		});
		const refreshed = await catalog.refresh();
		assert.equal(refreshed.catalog.count, 0);
		assert.deepEqual(refreshed.models.data, []);
		assert.deepEqual(JSON.parse(readFileSync(providersPath, 'utf8')).provider.cursor.models, {});

		authEmpty.setOnLogout(() => catalog.clearForLogout());
		const [l1, l2] = await Promise.all([authEmpty.logout(), authEmpty.logout()]);
		assert.equal(l1.ok, true);
		assert.equal(l2.ok, true);
		assert.equal(readAuthState(tmp.home), null);
	} finally {
		await h2Empty.close();
		await apiMock.close();
		tmp.cleanup();
	}
});


check('providers-json: providers.json.lock uses canonical phase=editing format, atomic linkSync creation (+ EXDEV/EPERM/ENOTSUP fallback), and non-clobbering release (R006)', () => {
	const tmp = createTempHome('mod-cursor-r006-lock-');
	const lockPath = join(tmp.commandcodeDir, 'providers.json.lock');

	try {
		const linkCalls = [];
		const handle = acquireProvidersLock(lockPath, {
			linkSyncImpl: (srcPath, dstPath) => {
				const st = statSync(srcPath);
				const contentBeforeLink = readFileSync(srcPath, 'utf8');
				linkCalls.push({
					srcBase: basename(srcPath),
					dstPath,
					mode: st.mode & 0o777,
					contentBeforeLink,
				});
				linkSync(srcPath, dstPath);
			},
		});

		assert.equal(linkCalls.length, 1, 'acquireProvidersLock must create lock via linkSync');
		assert.match(
			linkCalls[0].srcBase,
			/^\.cursor-tmp\.\d+\.[0-9a-f]{12}\.tmp$/,
			'temp lock file must use PID-bearing .cursor-tmp.<pid>.<hex>.tmp convention',
		);
		assert.equal(linkCalls[0].dstPath, lockPath);
		assert.equal(linkCalls[0].mode, 0o600);
		assert.match(
			linkCalls[0].contentBeforeLink,
			/^pid=\d+ phase=editing nonce=[0-9a-f]{32} startedAt=\S+\n$/,
			'providers.json.lock must use exact canonical phase=editing format before linkSync',
		);
		assert.equal(handle.usedFallback, false);
		assert.equal(statSync(lockPath).mode & 0o777, 0o600);
		const parsed = parseProvidersLock(readFileSync(lockPath, 'utf8'));
		assert.equal(parsed.pid, process.pid);
		assert.equal(parsed.phase, 'editing');
		assert.equal(parsed.nonce, handle.nonce);
		assert.equal(
			readdirSync(tmp.commandcodeDir).some((n) => n.startsWith('.cursor-tmp.')),
			false,
			'temp lock file must be unlinked immediately after linkSync',
		);

		const replacementNonce = 'e'.repeat(32);
		let replacementIno = null;
		const released = releaseProvidersLock(handle, {
			onBeforeRename: () => {
				unlinkSync(lockPath);
				writeFileSync(
					lockPath,
					formatProvidersLock({
						pid: process.pid,
						nonce: replacementNonce,
						startedAt: new Date().toISOString(),
					}),
					{mode: 0o600},
				);
				chmodSync(lockPath, 0o600);
				replacementIno = statSync(lockPath).ino;
			},
		});
		assert.equal(released, false, 'releaseProvidersLock must return false when lock was concurrently replaced');
		assert.equal(existsSync(lockPath), true, 'replacement owner lock must be restored and never lost');
		assert.equal(statSync(lockPath).ino, replacementIno, 'restored lock must preserve replacement inode');
		assert.equal(parseProvidersLock(readFileSync(lockPath, 'utf8')).nonce, replacementNonce);
		assert.equal(
			readdirSync(tmp.commandcodeDir).some((n) => n.includes('.release.')),
			false,
			'no private .release. file may remain after restore',
		);

		const repSt = statSync(lockPath);
		assert.equal(
			releaseProvidersLock({lockPath, nonce: replacementNonce, dev: repSt.dev, ino: repSt.ino}),
			true,
		);
		assert.equal(existsSync(lockPath), false);

		for (const code of ['EXDEV', 'EPERM', 'ENOTSUP']) {
			const fbHandle = acquireProvidersLock(lockPath, {
				linkSyncImpl: () => {
					const err = new Error(`simulated ${code}`);
					err.code = code;
					throw err;
				},
			});
			assert.equal(fbHandle.usedFallback, true, `expected fallback on ${code}`);
			assert.equal(parseProvidersLock(readFileSync(lockPath, 'utf8')).nonce, fbHandle.nonce);
			assert.equal(releaseProvidersLock(fbHandle), true);
			assert.equal(existsSync(lockPath), false);
		}

		writeFileSync(lockPath, 'partial-write-in-progress', {mode: 0o600});
		chmodSync(lockPath, 0o600);
		assert.throws(
			() => acquireProvidersLock(lockPath, {maxWaitMs: 120}),
			(err) => err instanceof StateValidationError && err.code === 'LOCK_CONTENTION',
		);
		assert.equal(existsSync(lockPath), true, 'fresh malformed lockfile younger than 2s must not be removed');

		const oldTime = new Date(Date.now() - MIN_MALFORMED_LOCK_AGE_MS - 1_000);
		utimesSync(lockPath, oldTime, oldTime);
		const recoveredHandle = acquireProvidersLock(lockPath, {maxWaitMs: 250});
		assert.equal(parseProvidersLock(readFileSync(lockPath, 'utf8')).nonce, recoveredHandle.nonce);
		assert.equal(releaseProvidersLock(recoveredHandle), true);
	} finally {
		tmp.cleanup();
	}
});

check('cli & state: cursor-proxy.lock uses atomic linkSync creation (zero partial exposure), <2s malformed guard, non-clobbering release, and PID-bearing .cursor-tmp.<pid>.<hex>.tmp cleanup (R014)', async () => {
	const tmp = createTempHome('mod-cursor-r014-lock-');
	const proxyLock = join(tmp.commandcodeDir, 'cursor-proxy.lock');

	try {
		const nonce1 = 'a'.repeat(32);
		const linkCalls = [];
		const acq = acquireStartLock(proxyLock, {
			pid: process.pid,
			nonce: nonce1,
			linkSyncImpl: (srcPath, dstPath) => {
				const st = statSync(srcPath);
				const contentBeforeLink = readFileSync(srcPath, 'utf8');
				linkCalls.push({
					srcBase: basename(srcPath),
					dstPath,
					mode: st.mode & 0o777,
					contentBeforeLink,
				});
				linkSync(srcPath, dstPath);
			},
		});
		assert.equal(acq.acquired, true);
		assert.equal(acq.usedFallback, false);
		assert.equal(linkCalls.length, 1);
		assert.match(linkCalls[0].srcBase, /^\.cursor-tmp\.\d+\.[0-9a-f]{12}\.tmp$/);
		assert.equal(linkCalls[0].mode, 0o600);
		assert.match(
			linkCalls[0].contentBeforeLink,
			new RegExp(`^pid=${process.pid} phase=starting nonce=${nonce1} startedAt=\\S+\\n$`),
		);
		assert.equal(
			readdirSync(tmp.commandcodeDir).some((n) => n.startsWith('.cursor-tmp.')),
			false,
			'temp lock file must be removed after linkSync',
		);

		const nonce2 = 'b'.repeat(32);
		assert.equal(acquireStartLock(proxyLock, {pid: process.pid, nonce: nonce2}).acquired, false);
		assert.equal(readLockSentinel(proxyLock).nonce, nonce1);

		const id1 = readLockSentinelWithIdentity(proxyLock);
		let id2 = null;
		const raceReleased = releaseLockIfOwned(proxyLock, {
			nonce: nonce1,
			expectedDev: id1.dev,
			expectedIno: id1.ino,
			onBeforeRename: () => {
				unlinkSync(proxyLock);
				const acq2 = acquireStartLock(proxyLock, {pid: process.pid, nonce: nonce2});
				assert.equal(acq2.acquired, true);
				id2 = readLockSentinelWithIdentity(proxyLock);
			},
		});
		assert.equal(raceReleased, false, 'releaseLockIfOwned must not clobber a replacement owner lock');
		assert.equal(existsSync(proxyLock), true, 'replacement cursor-proxy.lock must be restored');
		const afterRace = readLockSentinelWithIdentity(proxyLock);
		assert.equal(afterRace.lock.nonce, nonce2);
		assert.equal(afterRace.ino, id2.ino);
		assert.equal(
			readdirSync(tmp.commandcodeDir).some((n) => n.includes('.release.')),
			false,
			'no private .release. file may remain after restore',
		);

		assert.equal(
			releaseLockIfOwned(proxyLock, {nonce: nonce2, expectedDev: id2.dev, expectedIno: id2.ino}),
			true,
		);
		assert.equal(existsSync(proxyLock), false);

		for (const code of ['EXDEV', 'EPERM', 'ENOTSUP']) {
			const fbNonce = 'c'.repeat(32);
			const fb = acquireStartLock(proxyLock, {
				pid: process.pid,
				nonce: fbNonce,
				linkSyncImpl: () => {
					const err = new Error(`simulated ${code}`);
					err.code = code;
					throw err;
				},
			});
			assert.equal(fb.acquired, true);
			assert.equal(fb.usedFallback, true);
			assert.equal(readLockSentinel(proxyLock).nonce, fbNonce);
			assert.equal(releaseLockIfOwned(proxyLock, {nonce: fbNonce}), true);
		}

		const port = await new Promise((resolvePort, reject) => {
			const s = net.createServer();
			s.once('error', reject);
			s.listen(0, '127.0.0.1', () => {
				const addr = s.address();
				const p = typeof addr === 'object' && addr ? addr.port : 0;
				s.close(() => resolvePort(p));
			});
		});
		writeProxyState(tmp.home, {
			schemaVersion: 1,
			port,
			pid: null,
			secret: makeHexSecret(),
			startedAt: null,
			idleTimeoutMs: 600_000,
		});
		writeFileSync(proxyLock, 'incomplete-lock', {mode: 0o600});
		chmodSync(proxyLock, 0o600);
		const ensureRc = await handleEnsure({
			home: tmp.home,
			entrypointPath: join(tmp.commandcodeDir, 'scripts', 'cursor-proxy.mjs'),
			readinessTimeoutMs: 200,
			stdout: {write: () => {}},
			stderr: {write: () => {}},
		});
		assert.equal(ensureRc, 1);
		assert.equal(existsSync(proxyLock), true, 'fresh malformed cursor-proxy.lock (<2s) must not be deleted');
		assert.equal(readFileSync(proxyLock, 'utf8'), 'incomplete-lock');

		const generatedTmp = basename(makeCursorTempPath(tmp.commandcodeDir));
		assert.match(generatedTmp, new RegExp(`^\\.cursor-tmp\\.${process.pid}\\.[0-9a-f]{12}\\.tmp$`));

		const deadPidTmp = join(tmp.commandcodeDir, '.cursor-tmp.999999.0123456789ab.tmp');
		const livePidTmp = join(tmp.commandcodeDir, '.cursor-tmp.424242.0123456789ab.tmp');
		const pidlessTmp = join(tmp.commandcodeDir, '.cursor-tmp.nopid.tmp');
		for (const f of [deadPidTmp, livePidTmp, pidlessTmp]) {
			writeFileSync(f, 'x', {mode: 0o600});
		}
		const removed = reconcileStaleTempFiles(tmp.home, {isPidAlive: (pid) => pid === 424242});
		assert.ok(removed.includes(deadPidTmp), 'dead-PID .cursor-tmp.<pid>.<hex>.tmp must be removed');
		assert.equal(existsSync(deadPidTmp), false);
		assert.equal(existsSync(livePidTmp), true, 'live-PID .cursor-tmp.<pid>.<hex>.tmp must never be removed');
		assert.equal(existsSync(pidlessTmp), true, 'PID-less .cursor-tmp file must never be blindly removed');
	} finally {
		tmp.cleanup();
	}
});

check("state: defaultCheckWindowsAcl fails closed on zero-parsed-entry icacls output and writeFileAtomic enforces Windows ACLs on 0600 writes (R009)", () => {
	const tmp = createTempHome("mod-cursor-winacl-");
	try {
		const targetPath = join(tmp.commandcodeDir, "cursor-auth.json");
		writeFileSync(targetPath, "{}", {mode: 0o600});
		chmodSync(targetPath, 0o600);

		for (const unparseable of [
			`${targetPath}\r\n`,
			"No mapping between account names and security IDs was done.\r\n",
			":missing-principal\r\n",
		]) {
			assert.throws(
				() =>
					defaultCheckWindowsAcl(targetPath, {
						runIcacls: () => unparseable,
						username: "alice",
						userDomain: "MYPC",
					}),
				(err) => {
					assert.ok(err instanceof StateSecurityError);
					assert.equal(err.code, "UNSAFE_PERMISSIONS");
					assert.match(err.message, /no parseable ACL entries/i);
					assert.match(err.message, /icacls/i);
					return true;
				},
			);
		}

		defaultCheckWindowsAcl(targetPath, {
			runIcacls: () =>
				`${targetPath} NT AUTHORITY\\SYSTEM:(F)\r\n             MYPC\\alice:(F)\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`,
			username: "alice",
			userDomain: "MYPC",
		});
		assert.throws(
			() =>
				defaultCheckWindowsAcl(targetPath, {
					runIcacls: () => `${targetPath} BUILTIN\\Users:(R)\r\n`,
					username: "alice",
					userDomain: "MYPC",
				}),
			(err) => err instanceof StateSecurityError && err.code === "UNSAFE_PERMISSIONS",
		);

		let capturedArgs = null;
		applyWindowsOwnerOnlyAcl(targetPath, {
			execIcacls: (args) => {
				capturedArgs = args;
			},
			username: "alice",
			userDomain: "MYPC",
		});
		assert.deepEqual(capturedArgs, [
			targetPath,
			"/inheritance:r",
			"/grant:r",
			"*S-1-5-18:(F)",
			"MYPC\\alice:(F)",
		]);

		const events = [];
		const proxyPath = join(tmp.commandcodeDir, "cursor-proxy.json");
		writeFileAtomic(proxyPath, JSON.stringify({ok: true}), 0o600, {
			applyWindowsAcl: (p) => {
				events.push({step: "apply", path: p, exists: existsSync(p)});
				assert.notEqual(p, proxyPath, "ACL must be applied to temp file before rename");
			},
			checkWindowsAcl: (p) => {
				events.push({step: "check", path: p, exists: existsSync(p)});
				assert.equal(p, proxyPath, "post-rename ACL verification must check final target path");
			},
		});
		assert.equal(events.length, 2);
		assert.equal(events[0].step, "apply");
		assert.equal(events[0].exists, true);
		assert.equal(events[1].step, "check");
		assert.equal(events[1].exists, true);

		const secret = makeHexSecret();
		assert.throws(
			() =>
				writeProxyState(
					tmp.home,
					{
						schemaVersion: 1,
						port: 41937,
						pid: process.pid,
						secret,
						startedAt: new Date().toISOString(),
						idleTimeoutMs: 600_000,
					},
					{
						applyWindowsAcl: () => {},
						runIcacls: () => "unparseable-output-without-colon\r\n",
						username: "alice",
						userDomain: "MYPC",
					},
				),
			(err) => err instanceof StateSecurityError && err.code === "UNSAFE_PERMISSIONS",
		);
		assert.throws(
			() =>
				writeAuthState(
					tmp.home,
					{
						schemaVersion: 1,
						authMethod: "api_key_exchange",
						accessToken: makeJwt({sub: "u_win", exp: Math.floor(Date.now() / 1000) + 3600}),
						refreshToken: null,
						expiresAt: Date.now() + 3_000_000,
						refreshable: false,
						accountId: "u_win",
						email: null,
						updatedAt: new Date().toISOString(),
					},
					{
						applyWindowsAcl: () => {
							throw new StateSecurityError("icacls failed", "UNSAFE_PERMISSIONS");
						},
						checkWindowsAcl: () => {},
					},
				),
			(err) => err instanceof StateSecurityError && err.code === "UNSAFE_PERMISSIONS",
		);
	} finally {
		tmp.cleanup();
	}
});

check("state: reconcileStaleTempFiles cleans dead-PID *.lock.release.* artifacts while preserving live-PID ones (Warning 1)", () => {
	const tmp = createTempHome("mod-cursor-lockrel-");
	try {
		const deadProxyRel = join(tmp.commandcodeDir, "cursor-proxy.lock.release.deadbeef01.999999.abcd12");
		const deadProvRel = join(
			tmp.commandcodeDir,
			"providers.json.lock.release.0123456789abcdef0123456789abcdef.999998.feedface",
		);
		const liveProxyRel = join(tmp.commandcodeDir, "cursor-proxy.lock.release.aabbccdd.424242.11223344");
		const liveProvRel = join(tmp.commandcodeDir, "providers.json.lock.release.112233445566.424242.aabb");
		const foreignRel = join(tmp.commandcodeDir, "other.lock.release.deadbeef.999999.abcd");

		for (const f of [deadProxyRel, deadProvRel, liveProxyRel, liveProvRel, foreignRel]) {
			writeFileSync(f, "lock-release-artifact", {mode: 0o600});
		}

		const removed = reconcileStaleTempFiles(tmp.home, {
			isPidAlive: (pid) => pid === 424242,
		});
		assert.equal(removed.length, 2);
		assert.equal(existsSync(deadProxyRel), false, "dead-PID cursor-proxy.lock.release.* must be cleaned");
		assert.equal(existsSync(deadProvRel), false, "dead-PID providers.json.lock.release.* must be cleaned");
		assert.equal(existsSync(liveProxyRel), true, "live-PID cursor-proxy.lock.release.* must be preserved");
		assert.equal(existsSync(liveProvRel), true, "live-PID providers.json.lock.release.* must be preserved");
		assert.equal(existsSync(foreignRel), true, "non-cursor/non-providers lock.release artifact must never be removed");
	} finally {
		tmp.cleanup();
	}
});

const passed = [];
for (const [name, fn] of suite) {
	await fn();
	passed.push(name);
}

console.log(`\n✓ mod-cursor auth-and-catalog test — ${passed.length} checks passed\n`);
for (const name of passed) console.log(`  ✓ ${name}`);
console.log('');
