
import {execFileSync} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {
	deleteAuthState,
	readAuthState,
	redactSecrets,
	writeAuthState,
} from './state.mjs';

export const CURSOR_API_URL = 'https://api2.cursor.sh';
export const CURSOR_LOGIN_URL = 'https://cursor.com/loginDeepControl';

export const REFRESH_SKEW_MS = 300_000; 
export const FALLBACK_TTL_MS = 3_600_000; 

export const POLL_INITIAL_INTERVAL_MS = 1_000;
export const POLL_BACKOFF_MULTIPLIER = 1.2;
export const POLL_MAX_INTERVAL_MS = 10_000;
export const POLL_MAX_ATTEMPTS = 150;
export const POLL_MAX_CONSECUTIVE_TRANSIENT_FAILURES = 3;

const IMPORT_PREVIEW_TTL_MS = 300_000; 

export class CursorAuthError extends Error {
	constructor(message, options = {}) {
		super(message, options.cause !== undefined ? {cause: options.cause} : undefined);
		this.name = 'CursorAuthError';
		this.category = options.category ?? 'authentication';
		this.code = options.code ?? 'auth_error';
		this.reason = options.reason ?? 'invalid_session';
		this.status = options.status;
		this.terminal = Boolean(options.terminal);
		this.action = options.action ?? 'run_/cursor_login';
	}
}


export function createPkcePair() {
	const verifier = randomBytes(32).toString('base64url');
	const challenge = createHash('sha256').update(verifier).digest('base64url');
	const uuid = randomUUID();
	return {verifier, challenge, uuid};
}

export function buildLoginUrl({challenge, uuid, loginBaseUrl = CURSOR_LOGIN_URL}) {
	const url = new URL(loginBaseUrl);
	url.searchParams.set('challenge', challenge);
	url.searchParams.set('uuid', uuid);
	url.searchParams.set('mode', 'login');
	url.searchParams.set('redirectTarget', 'cli');
	return url.toString();
}

export function decodeJwtPayload(token) {
	if (typeof token !== 'string') return null;
	const parts = token.split('.');
	if (parts.length !== 3 || !parts[1]) return null;
	try {
		const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
		const parsed = JSON.parse(decoded);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

export function extractIdentityFromJwt(token) {
	const payload = decodeJwtPayload(token);
	if (!payload) return {accountId: null, email: null};
	const accountId =
		typeof payload.sub === 'string' && payload.sub.length > 0
			? payload.sub
			: typeof payload.userId === 'string' && payload.userId.length > 0
				? payload.userId
				: typeof payload.account_id === 'string' && payload.account_id.length > 0
					? payload.account_id
					: null;
	const email = typeof payload.email === 'string' && payload.email.length > 0 ? payload.email : null;
	return {accountId, email};
}

export function computeExpiryMs(accessToken, now = Date.now()) {
	if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
		throw new CursorAuthError('Cursor accessToken must be a non-empty string', {
			code: 'invalid_access_token',
			reason: 'invalid_session',
			terminal: true,
		});
	}
	if (typeof now !== 'number' || !Number.isFinite(now)) {
		throw new CursorAuthError('Invalid clock timestamp for expiry calculation', {
			code: 'invalid_clock',
			terminal: true,
		});
	}
	const payload = decodeJwtPayload(accessToken);
	if (payload && typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0) {
		const expiresAt = payload.exp * 1_000 - REFRESH_SKEW_MS;
		if (Number.isFinite(expiresAt)) return expiresAt;
	}
	const fallback = now + FALLBACK_TTL_MS - REFRESH_SKEW_MS;
	if (!Number.isFinite(fallback)) {
		throw new CursorAuthError('Computed token expiry is not finite', {
			code: 'invalid_expiry',
			terminal: true,
		});
	}
	return fallback;
}

export function normalizeToken(token) {
	return typeof token === 'string' ? token.trim() : '';
}

export function isDashboardApiKey(token) {
	return normalizeToken(token).toLowerCase().startsWith('crsr_');
}

export function isDpopRefreshToken(token) {
	return normalizeToken(token).startsWith('session_rt_');
}

export function buildPersistedAuthRecord({
	authMethod,
	accessToken,
	refreshToken = null,
	accountId = null,
	email = null,
	now = Date.now(),
}) {
	const normalizedAccessToken = normalizeToken(accessToken);
	if (!normalizedAccessToken) {
		throw new CursorAuthError('Cursor accessToken must be a non-empty string', {
			code: 'invalid_access_token',
			reason: 'invalid_session',
			terminal: true,
		});
	}
	if (isDashboardApiKey(normalizedAccessToken)) {
		throw new CursorAuthError('Dashboard API keys must never be persisted as access credentials', {
			code: 'forbidden_persistence',
			terminal: true,
		});
	}

	let normalizedRefreshToken = null;
	if (refreshToken !== null && refreshToken !== undefined) {
		if (typeof refreshToken !== 'string') {
			throw new CursorAuthError('Cursor refreshToken must be a string or null', {
				code: 'invalid_refresh_token',
				terminal: true,
			});
		}
		const trimmedRefresh = normalizeToken(refreshToken);
		if (isDashboardApiKey(trimmedRefresh)) {
			throw new CursorAuthError('Dashboard API keys must never be persisted as refresh credentials', {
				code: 'forbidden_persistence',
				terminal: true,
			});
		}
		if (trimmedRefresh.length > 0 && !isDpopRefreshToken(trimmedRefresh)) {
			normalizedRefreshToken = trimmedRefresh;
		}
	}

	const identity = extractIdentityFromJwt(normalizedAccessToken);
	const resolvedAccountId = accountId ?? identity.accountId ?? null;
	const resolvedEmail = email ?? identity.email ?? null;
	const expiresAt = computeExpiryMs(normalizedAccessToken, now);
	const hasUsableRefresh = normalizedRefreshToken !== null;

	return {
		schemaVersion: 1,
		authMethod,
		accessToken: normalizedAccessToken,
		refreshToken: normalizedRefreshToken,
		expiresAt,
		refreshable: hasUsableRefresh,
		accountId: resolvedAccountId,
		email: resolvedEmail,
		updatedAt: new Date(now).toISOString(),
	};
}


function defaultSleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(Object.assign(new Error('Aborted'), {name: 'AbortError'}));
			return;
		}
		const timer = setTimeout(() => {
			if (signal) signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(Object.assign(new Error('Aborted'), {name: 'AbortError'}));
		};
		if (signal) signal.addEventListener('abort', onAbort, {once: true});
	});
}

function isAbortErr(err, signal) {
	return Boolean(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
}

export async function pollForTokens({
	uuid,
	verifier,
	apiBaseUrl = CURSOR_API_URL,
	fetchImpl = globalThis.fetch,
	sleep = defaultSleep,
	clock = () => Date.now(),
	signal,
	maxAttempts = POLL_MAX_ATTEMPTS,
	initialIntervalMs = POLL_INITIAL_INTERVAL_MS,
	maxIntervalMs = POLL_MAX_INTERVAL_MS,
	backoffMultiplier = POLL_BACKOFF_MULTIPLIER,
	maxTransientFailures = POLL_MAX_CONSECUTIVE_TRANSIENT_FAILURES,
	onDelay,
}) {
	const pollUrl = new URL('/auth/poll', apiBaseUrl);
	pollUrl.searchParams.set('uuid', uuid);
	pollUrl.searchParams.set('verifier', verifier);

	let delayMs = initialIntervalMs;
	let consecutiveTransient = 0;

	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		if (signal?.aborted) {
			throw new CursorAuthError('Cursor browser login was cancelled', {
				category: 'cancelled',
				code: 'poll_cancelled',
				action: 'none',
				terminal: true,
			});
		}

		let res;
		try {
			res = await fetchImpl(pollUrl.toString(), {
				method: 'GET',
				headers: {accept: 'application/json'},
				signal,
			});
		} catch (err) {
			if (isAbortErr(err, signal)) {
				throw new CursorAuthError('Cursor browser login was cancelled', {
					category: 'cancelled',
					code: 'poll_cancelled',
					action: 'none',
					terminal: true,
					cause: err,
				});
			}
			consecutiveTransient += 1;
			if (consecutiveTransient >= maxTransientFailures) {
				throw new CursorAuthError(
					`Cursor login poll aborted after ${consecutiveTransient} consecutive transient network errors`,
					{
						category: 'transient',
						code: 'poll_transient_exhausted',
						action: 'run_/cursor_login',
						terminal: false,
						cause: err,
					},
				);
			}
			onDelay?.(delayMs);
			try {
				await sleep(delayMs, signal);
			} catch (sleepErr) {
				if (isAbortErr(sleepErr, signal)) {
					throw new CursorAuthError('Cursor browser login was cancelled', {
						category: 'cancelled',
						code: 'poll_cancelled',
						action: 'none',
						terminal: true,
					});
				}
				throw sleepErr;
			}
			delayMs = Math.min(maxIntervalMs, Math.round(delayMs * backoffMultiplier));
			continue;
		}

		if (res.status === 200) {
			let data;
			try {
				data = await res.json();
			} catch (err) {
				throw new CursorAuthError('Cursor /auth/poll returned invalid JSON', {
					code: 'poll_malformed',
					terminal: true,
					cause: err,
				});
			}
			const accessToken = normalizeToken(data?.accessToken);
			const refreshToken = normalizeToken(data?.refreshToken);
			if (!accessToken || !refreshToken) {
				throw new CursorAuthError('Cursor /auth/poll response missing accessToken or refreshToken', {
					code: 'poll_malformed',
					terminal: true,
				});
			}
			if (isDashboardApiKey(accessToken) || isDashboardApiKey(refreshToken)) {
				throw new CursorAuthError('Dashboard API keys must never be persisted as OAuth credentials', {
					code: 'forbidden_persistence',
					terminal: true,
				});
			}
			const now = clock();
			return {
				accessToken,
				refreshToken,
				expiresAt: computeExpiryMs(accessToken, now),
				...extractIdentityFromJwt(accessToken),
			};
		}

		if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 410) {
			throw new CursorAuthError(
				res.status === 410
					? 'Cursor browser login expired; run /cursor login to start a new sign-in.'
					: `Cursor browser login was rejected (HTTP ${res.status}); run /cursor login to try again.`,
				{
					category: 'authentication',
					code: res.status === 410 ? 'poll_expired' : 'poll_denied',
					status: res.status,
					terminal: true,
					action: 'run_/cursor_login',
				},
			);
		}

		if (res.status === 404) {
			consecutiveTransient = 0;
		} else if (res.status === 429) {
		} else if (res.status >= 500) {
			consecutiveTransient += 1;
			if (consecutiveTransient >= maxTransientFailures) {
				throw new CursorAuthError(
					`Cursor login poll aborted after ${consecutiveTransient} consecutive server errors (HTTP ${res.status})`,
					{
						category: 'transient',
						code: 'poll_transient_exhausted',
						status: res.status,
						action: 'run_/cursor_login',
						terminal: false,
					},
				);
			}
		} else {
			throw new CursorAuthError(`Unexpected Cursor /auth/poll HTTP status ${res.status}`, {
				code: 'poll_unexpected_status',
				status: res.status,
				terminal: true,
			});
		}

		if (attempt < maxAttempts) {
			onDelay?.(delayMs);
			try {
				await sleep(delayMs, signal);
			} catch (sleepErr) {
				if (isAbortErr(sleepErr, signal)) {
					throw new CursorAuthError('Cursor browser login was cancelled', {
						category: 'cancelled',
						code: 'poll_cancelled',
						action: 'none',
						terminal: true,
					});
				}
				throw sleepErr;
			}
			delayMs = Math.min(maxIntervalMs, Math.round(delayMs * backoffMultiplier));
		}
	}

	throw new CursorAuthError('Cursor browser login timed out waiting for approval; run /cursor login to retry.', {
		category: 'authentication',
		code: 'poll_expired',
		terminal: true,
		action: 'run_/cursor_login',
	});
}

export async function exchangeDashboardApiKey({
	apiKey,
	apiBaseUrl = CURSOR_API_URL,
	fetchImpl = globalThis.fetch,
	signal,
	clock = () => Date.now(),
}) {
	const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
	if (!trimmed || !trimmed.startsWith('crsr_')) {
		throw new CursorAuthError('Cursor dashboard API key must be a non-empty string starting with "crsr_".', {
			code: 'invalid_api_key',
			status: 400,
			terminal: true,
			action: 'run_/cursor_login',
		});
	}

	const url = new URL('/auth/exchange_user_api_key', apiBaseUrl).toString();
	let res;
	try {
		res = await fetchImpl(url, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${trimmed}`,
				'content-type': 'application/json',
				accept: 'application/json',
			},
			body: '{}',
			signal,
		});
	} catch (err) {
		if (isAbortErr(err, signal)) {
			throw new CursorAuthError('Cursor API key exchange was cancelled', {
				category: 'cancelled',
				code: 'exchange_cancelled',
				status: 409,
				terminal: true,
				action: 'none',
				cause: err,
			});
		}
		throw new CursorAuthError(`Failed to contact Cursor API key exchange endpoint: ${redactSecrets(err.message, [trimmed])}`, {
			category: 'transient',
			code: 'exchange_network_error',
			terminal: false,
			cause: err,
		});
	}

	if (!res.ok) {
		throw new CursorAuthError(
			`Cursor dashboard API key exchange failed (HTTP ${res.status}); verify your key and run /cursor login.`,
			{
				category: 'authentication',
				code: 'exchange_failed',
				status: res.status,
				terminal: res.status >= 400 && res.status < 500,
				action: 'run_/cursor_login',
			},
		);
	}

	let data;
	try {
		data = await res.json();
	} catch (err) {
		throw new CursorAuthError('Cursor API key exchange returned malformed JSON', {
			code: 'exchange_malformed',
			terminal: true,
			cause: err,
		});
	}

	const accessToken = normalizeToken(data?.accessToken);
	if (!accessToken) {
		throw new CursorAuthError('Cursor API key exchange response did not include an accessToken', {
			code: 'exchange_malformed',
			terminal: true,
		});
	}
	if (isDashboardApiKey(accessToken)) {
		throw new CursorAuthError('Cursor API key exchange returned a crsr_* key instead of a session token', {
			code: 'forbidden_persistence',
			terminal: true,
		});
	}

	let refreshToken = null;
	if (data.refreshToken !== undefined && data.refreshToken !== null) {
		if (typeof data.refreshToken !== 'string') {
			throw new CursorAuthError('Cursor API key exchange returned invalid refreshToken', {
				code: 'exchange_malformed',
				terminal: true,
			});
		}
		const trimmedRt = normalizeToken(data.refreshToken);
		if (isDashboardApiKey(trimmedRt)) {
			throw new CursorAuthError('Dashboard API keys must never be persisted as refresh credentials', {
				code: 'forbidden_persistence',
				terminal: true,
			});
		}
		refreshToken = trimmedRt.length > 0 ? trimmedRt : null;
	}

	return buildPersistedAuthRecord({
		authMethod: 'api_key_exchange',
		accessToken,
		refreshToken,
		now: clock(),
	});
}

export async function refreshOAuthToken({
	refreshToken,
	apiBaseUrl = CURSOR_API_URL,
	fetchImpl = globalThis.fetch,
	signal,
	clock = () => Date.now(),
}) {
	const normalizedInputRefresh = normalizeToken(refreshToken);
	if (isDpopRefreshToken(normalizedInputRefresh)) {
		// MUST NOT issue any network request for DPoP-bound session_rt_* tokens.
		throw new CursorAuthError(
			'DPoP-bound Cursor session refresh token (session_rt_*) cannot be refreshed without the original signer; run /cursor login to re-authenticate via CLI OAuth login.',
			{
				category: 'authentication',
				code: 'invalid_grant',
				reason: 'dpop_refresh_token',
				status: 400,
				terminal: true,
				action: 'run_/cursor_login',
			},
		);
	}

	if (!normalizedInputRefresh || isDashboardApiKey(normalizedInputRefresh)) {
		throw new CursorAuthError('Cursor session is not renewable; run /cursor login to authenticate again.', {
			category: 'authentication',
			code: 'invalid_grant',
			reason: 'expired_non_renewable',
			status: 400,
			terminal: true,
			action: 'run_/cursor_login',
		});
	}

	const url = new URL('/oauth/token', apiBaseUrl).toString();
	let res;
	try {
		res = await fetchImpl(url, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json',
			},
			body: JSON.stringify({
				grant_type: 'refresh_token',
				client_id: 'cli',
				refresh_token: normalizedInputRefresh,
			}),
			signal,
		});
	} catch (err) {
		if (isAbortErr(err, signal)) {
			throw new CursorAuthError('Cursor token refresh was cancelled', {
				category: 'cancelled',
				code: 'refresh_cancelled',
				reason: 'cancelled',
				status: 401,
				terminal: false,
				action: 'none',
				cause: err,
			});
		}
		throw new CursorAuthError(`Cursor token refresh network failure: ${redactSecrets(err.message, [normalizedInputRefresh])}`, {
			category: 'transient',
			code: 'refresh_network_error',
			reason: 'refresh_failed_terminally',
			terminal: false,
			action: 'retry_with_backoff',
			cause: err,
		});
	}

	let data = null;
	try {
		data = await res.json();
	} catch {
		data = null;
	}

	// CRITICAL: HTTP 200 with shouldLogout === true is terminal remote logout.
	if (data && data.shouldLogout === true) {
		throw new CursorAuthError(
			'Cursor service requested logout (shouldLogout: true); run /cursor login to re-authenticate.',
			{
				category: 'authentication',
				code: 'invalid_grant',
				reason: 'remote_logout',
				status: res.status,
				terminal: true,
				action: 'run_/cursor_login',
			},
		);
	}

	if (!res.ok) {
		if (res.status === 400 || res.status === 401 || res.status === 403) {
			throw new CursorAuthError(
				`Cursor token refresh was permanently rejected (HTTP ${res.status}); run /cursor login to re-authenticate.`,
				{
					category: 'authentication',
					code: 'invalid_grant',
					reason: 'revoked',
					status: res.status,
					terminal: true,
					action: 'run_/cursor_login',
				},
			);
		}
		if (res.status === 429) {
			throw new CursorAuthError('Cursor token refresh rate limited (HTTP 429); retry after backoff.', {
				category: 'rate_limit',
				code: 'rate_limited',
				status: 429,
				terminal: false,
				action: 'retry_after_server_time_or_backoff',
			});
		}
		throw new CursorAuthError(`Cursor token refresh failed transiently (HTTP ${res.status}).`, {
			category: 'transient',
			code: 'refresh_transient',
			status: res.status,
			terminal: false,
			action: 'retry_with_backoff',
		});
	}

	const nextAccessToken = normalizeToken(data?.access_token);
	if (!nextAccessToken) {
		throw new CursorAuthError('Cursor /oauth/token response missing access_token', {
			category: 'authentication',
			code: 'refresh_malformed',
			reason: 'refresh_failed_terminally',
			terminal: true,
			action: 'run_/cursor_login',
		});
	}
	if (isDashboardApiKey(nextAccessToken)) {
		throw new CursorAuthError('Cursor /oauth/token returned a forbidden crsr_* key', {
			category: 'authentication',
			code: 'forbidden_persistence',
			reason: 'refresh_failed_terminally',
			terminal: true,
			action: 'run_/cursor_login',
		});
	}

	const rotatedRefresh = normalizeToken(data?.refresh_token);
	if (isDashboardApiKey(rotatedRefresh)) {
		throw new CursorAuthError('Cursor /oauth/token returned a forbidden crsr_* refresh_token', {
			category: 'authentication',
			code: 'forbidden_persistence',
			reason: 'refresh_failed_terminally',
			terminal: true,
			action: 'run_/cursor_login',
		});
	}
	const nextRefreshToken = rotatedRefresh.length > 0 ? rotatedRefresh : normalizedInputRefresh;
	const now = clock();

	return {
		accessToken: nextAccessToken,
		refreshToken: nextRefreshToken,
		expiresAt: computeExpiryMs(nextAccessToken, now),
		...extractIdentityFromJwt(nextAccessToken),
	};
}


function defaultReadMacKeychain(service) {
	try {
		const out = execFileSync(
			'security',
			['find-generic-password', '-a', 'cursor-user', '-s', service, '-w'],
			{encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']},
		);
		const trimmed = out.trim();
		return trimmed.length > 0 ? trimmed : null;
	} catch {
		return null;
	}
}

function defaultReadJsonFile(filePath) {
	if (!existsSync(filePath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch {
		return null;
	}
}

export function detectLocalCredentials({
	platform = process.platform,
	homeDir = homedir(),
	env = process.env,
	readMacKeychain = defaultReadMacKeychain,
	readJsonFile = defaultReadJsonFile,
} = {}) {
	let source = null;
	let accessToken = null;
	let refreshToken = null;

	if (platform === 'darwin') {
		const kcAccess = readMacKeychain('cursor-access-token');
		const kcRefresh = readMacKeychain('cursor-refresh-token');
		if (typeof kcAccess === 'string' && kcAccess.trim().length > 0) {
			source = 'macos_keychain';
			accessToken = kcAccess.trim();
			refreshToken = typeof kcRefresh === 'string' && kcRefresh.trim().length > 0 ? kcRefresh.trim() : null;
		} else {
			const fallbackPath = join(homeDir, '.cursor', 'auth.json');
			const data = readJsonFile(fallbackPath);
			if (data && typeof data.accessToken === 'string' && data.accessToken.trim().length > 0) {
				source = 'cursor_auth_json';
				accessToken = data.accessToken.trim();
				refreshToken =
					typeof data.refreshToken === 'string' && data.refreshToken.trim().length > 0
						? data.refreshToken.trim()
						: null;
			}
		}
	} else if (platform === 'win32') {
		const appData = env.APPDATA || join(homeDir, 'AppData', 'Roaming');
		const winPath = join(appData, 'Cursor', 'auth.json');
		const data = readJsonFile(winPath);
		if (data && typeof data.accessToken === 'string' && data.accessToken.trim().length > 0) {
			source = 'cursor_auth_json';
			accessToken = data.accessToken.trim();
			refreshToken =
				typeof data.refreshToken === 'string' && data.refreshToken.trim().length > 0
					? data.refreshToken.trim()
					: null;
		}
	} else {
		const xdg = env.XDG_CONFIG_HOME || join(homeDir, '.config');
		const linuxPath = join(xdg, 'cursor', 'auth.json');
		const data = readJsonFile(linuxPath);
		if (data && typeof data.accessToken === 'string' && data.accessToken.trim().length > 0) {
			source = 'cursor_auth_json';
			accessToken = data.accessToken.trim();
			refreshToken =
				typeof data.refreshToken === 'string' && data.refreshToken.trim().length > 0
					? data.refreshToken.trim()
					: null;
		}
	}

	if (!accessToken || isDashboardApiKey(accessToken)) return null;
	if (refreshToken && isDashboardApiKey(refreshToken)) {
		refreshToken = null;
	}

	const identity = extractIdentityFromJwt(accessToken);
	const dpop = isDpopRefreshToken(refreshToken);
	const accountLabel = identity.email ?? identity.accountId ?? 'Cursor Account';

	return {
		source,
		accessToken,
		refreshToken,
		isDpopRefresh: dpop,
		accountId: identity.accountId,
		email: identity.email,
		accountLabel,
	};
}


export function projectPublicAuthStatus(persisted, {reauthRequired = false, now = Date.now()} = {}) {
	if (!persisted) {
		return {
			authenticated: false,
			method: null,
			account: null,
			expiresAt: null,
			refreshable: false,
			needsReauth: Boolean(reauthRequired),
		};
	}
	const expiredNonRefreshable = !persisted.refreshable && now >= persisted.expiresAt;
	const needsReauth = Boolean(reauthRequired || expiredNonRefreshable);
	return {
		authenticated: !needsReauth,
		method: persisted.authMethod,
		account: persisted.email ?? persisted.accountId ?? null,
		expiresAt: new Date(persisted.expiresAt).toISOString(),
		refreshable: Boolean(persisted.refreshable),
		needsReauth,
	};
}

export function createAuthService({
	home,
	apiBaseUrl = CURSOR_API_URL,
	loginBaseUrl = CURSOR_LOGIN_URL,
	fetchImpl = globalThis.fetch,
	sleep = defaultSleep,
	clock = () => Date.now(),
	localImportReaders = {},
	onLogout = null,
} = {}) {
	let cachedAuth;
	let loaded = false;
	let reauthState = null; 
	let refreshPromise = null;
	let refreshGeneration = -1;
	let commitChain = Promise.resolve();
	let activeExchangeOps = 0;
	let logoutHook = onLogout;
	let accountGeneration = 0;
	let loggingOut = false;
	let logoutPromise = null;

	const pkceOps = new Map(); 
	const importPreviews = new Map(); 
	const activeControllers = new Set(); 
	const activePromises = new Set(); 

	function loadPersisted() {
		if (!loaded) {
			cachedAuth = readAuthState(home);
			loaded = true;
		}
		return cachedAuth;
	}

	function serializeCommit(fn) {
		const next = commitChain.then(fn, fn);
		commitChain = next.catch(() => undefined);
		return next;
	}

	function assertNotLoggingOut(status = 409) {
		if (loggingOut) {
			throw new CursorAuthError('Cursor logout is in progress; retry after logout completes.', {
				category: 'authentication',
				code: 'logout_in_progress',
				reason: 'logout_in_progress',
				status,
				terminal: true,
				action: 'run_/cursor_login',
			});
		}
	}

	function makeLoggedOutError() {
		return new CursorAuthError('Cursor operation aborted because logout occurred; run /cursor login to sign in again.', {
			category: 'cancelled',
			code: 'logged_out',
			reason: 'logged_out',
			status: 401,
			terminal: true,
			action: 'run_/cursor_login',
		});
	}

	function trackOperation(controller, promise) {
		activeControllers.add(controller);
		const settled = Promise.resolve(promise).catch(() => undefined);
		activePromises.add(settled);
		settled.finally(() => {
			activeControllers.delete(controller);
			activePromises.delete(settled);
		});
		return promise;
	}

	function persistRecord(record, opGeneration) {
		if (opGeneration !== accountGeneration || loggingOut) {
			return null;
		}
		const written = writeAuthState(home, record);
		cachedAuth = written;
		loaded = true;
		reauthState = null;
		return written;
	}

	function pruneExpiredPreviews() {
		const now = clock();
		for (const [id, prev] of importPreviews.entries()) {
			if (now - prev.createdAt > IMPORT_PREVIEW_TTL_MS) {
				prev.accessToken = null;
				prev.refreshToken = null;
				importPreviews.delete(id);
			}
		}
	}

	function getActiveAuthOpsCount() {
		let count = activeExchangeOps + (refreshPromise ? 1 : 0);
		for (const op of pkceOps.values()) {
			if (op.status === 'pending') count += 1;
		}
		return count;
	}

	function getPublicStatus() {
		if (loggingOut) {
			return projectPublicAuthStatus(null, {reauthRequired: false, now: clock()});
		}
		const persisted = loadPersisted();
		return projectPublicAuthStatus(persisted, {
			reauthRequired: Boolean(reauthState),
			now: clock(),
		});
	}

	function getCurrentAccountId() {
		if (loggingOut) return null;
		const persisted = loadPersisted();
		return persisted ? (persisted.accountId ?? persisted.email ?? null) : null;
	}

	function markReauthRequired(reason = 'revoked', message = 'Cursor authentication required; run /cursor login.') {
		if (loggingOut) return;
		reauthState = {reason, message};
	}

	async function performSingleFlightRefresh(current, opGeneration) {
		if (refreshPromise && refreshGeneration === opGeneration) return refreshPromise;
		const controller = new AbortController();
		const run = (async () => {
			try {
				const refreshed = await refreshOAuthToken({
					refreshToken: current.refreshToken,
					apiBaseUrl,
					fetchImpl,
					signal: controller.signal,
					clock,
				});
				if (opGeneration !== accountGeneration || loggingOut || controller.signal.aborted) {
					throw makeLoggedOutError();
				}
				const updated = buildPersistedAuthRecord({
					authMethod: current.authMethod,
					accessToken: refreshed.accessToken,
					refreshToken: refreshed.refreshToken,
					accountId: refreshed.accountId ?? current.accountId,
					email: refreshed.email ?? current.email,
					now: clock(),
				});
				const persisted = await serializeCommit(() => persistRecord(updated, opGeneration));
				if (!persisted) {
					throw makeLoggedOutError();
				}
				return persisted.accessToken;
			} catch (err) {
				if (
					err instanceof CursorAuthError &&
					err.terminal &&
					opGeneration === accountGeneration &&
					!loggingOut &&
					!controller.signal.aborted
				) {
					reauthState = {reason: err.reason ?? 'refresh_failed_terminally', message: err.message};
				}
				throw err;
			} finally {
				if (refreshPromise === run) {
					refreshPromise = null;
					refreshGeneration = -1;
				}
			}
		})();
		refreshPromise = run;
		refreshGeneration = opGeneration;
		return trackOperation(controller, run);
	}

	async function getValidAccessToken({forceRefresh = false} = {}) {
		assertNotLoggingOut(401);
		const opGeneration = accountGeneration;
		const current = loadPersisted();
		if (!current) {
			throw new CursorAuthError('Not authenticated with Cursor; run /cursor login.', {
				code: 'unauthenticated',
				reason: 'invalid_session',
				status: 401,
				terminal: true,
				action: 'run_/cursor_login',
			});
		}

		if (reauthState) {
			throw new CursorAuthError(reauthState.message, {
				code: 'invalid_grant',
				reason: reauthState.reason,
				status: 401,
				terminal: true,
				action: 'run_/cursor_login',
			});
		}

		const now = clock();
		const needsRefresh = forceRefresh || now >= current.expiresAt;
		if (!needsRefresh) {
			return current.accessToken;
		}

		if (!current.refreshable || !current.refreshToken || isDpopRefreshToken(current.refreshToken)) {
			const reason = isDpopRefreshToken(current.refreshToken) ? 'dpop_refresh_token' : 'expired_non_renewable';
			const message =
				reason === 'dpop_refresh_token'
					? 'DPoP-bound session token cannot be refreshed; run /cursor login.'
					: 'Cursor session expired and is not renewable; run /cursor login.';
			reauthState = {reason, message};
			throw new CursorAuthError(message, {
				code: 'invalid_grant',
				reason,
				status: 401,
				terminal: true,
				action: 'run_/cursor_login',
			});
		}

		return performSingleFlightRefresh(current, opGeneration);
	}

	function startPkceLogin() {
		assertNotLoggingOut(409);
		const opGeneration = accountGeneration;
		const pair = createPkcePair();
		const authorizationUrl = buildLoginUrl({...pair, loginBaseUrl});
		const operationId = `pkce_${randomUUID()}`;
		const abortController = new AbortController();

		const op = {
			operationId,
			status: 'pending',
			authorizationUrl,
			pollAfterMs: POLL_INITIAL_INTERVAL_MS,
			abortController,
			auth: null,
			error: null,
			cancelled: false,
		};
		pkceOps.set(operationId, op);

		let verifier = pair.verifier;
		const uuid = pair.uuid;

		const pollPromise = pollForTokens({
			uuid,
			verifier,
			apiBaseUrl,
			fetchImpl,
			sleep,
			clock,
			signal: abortController.signal,
			onDelay(nextDelay) {
				op.pollAfterMs = nextDelay;
			},
		})
			.then(async (tokens) => {
				verifier = null;
				if (op.cancelled || opGeneration !== accountGeneration || loggingOut) {
					op.status = 'cancelled';
					return;
				}
				const record = buildPersistedAuthRecord({
					authMethod: 'pkce_browser',
					accessToken: tokens.accessToken,
					refreshToken: tokens.refreshToken,
					accountId: tokens.accountId,
					email: tokens.email,
					now: clock(),
				});
				const persisted = await serializeCommit(() => {
					if (op.cancelled || opGeneration !== accountGeneration || loggingOut) return null;
					return persistRecord(record, opGeneration);
				});
				if (!persisted || op.cancelled || opGeneration !== accountGeneration || loggingOut) {
					op.status = 'cancelled';
					return;
				}
				op.status = 'authenticated';
				op.auth = getPublicStatus();
			})
			.catch((err) => {
				verifier = null;
				if (
					op.cancelled ||
					opGeneration !== accountGeneration ||
					loggingOut ||
					err?.code === 'poll_cancelled' ||
					err?.category === 'cancelled'
				) {
					op.status = 'cancelled';
					return;
				}
				if (err?.code === 'poll_expired') {
					op.status = 'expired';
				} else if (err?.code === 'poll_denied') {
					op.status = 'denied';
				} else {
					op.status = 'failed';
				}
				op.error = redactSecrets(err?.message ?? 'Cursor browser login failed');
			});

		trackOperation(abortController, pollPromise);

		return {
			ok: true,
			operationId,
			status: 'pending',
			authorizationUrl,
			pollAfterMs: op.pollAfterMs,
		};
	}

	function pollPkceLogin(operationId) {
		const op = pkceOps.get(operationId);
		if (!op) {
			throw new CursorAuthError(`Unknown PKCE login operation: ${operationId}`, {
				code: 'unknown_operation',
				status: 404,
				terminal: true,
			});
		}
		const base = {
			ok: true,
			operationId,
			status: op.status,
		};
		if (op.status === 'pending') {
			base.pollAfterMs = op.pollAfterMs;
		} else if (op.status === 'authenticated') {
			base.auth = op.auth ?? getPublicStatus();
		} else if (op.error) {
			base.error = op.error;
		}
		return base;
	}

	function cancelPkceLogin(operationId) {
		const op = pkceOps.get(operationId);
		if (!op) {
			return {ok: true, operationId, status: 'cancelled'};
		}
		op.cancelled = true;
		op.status = 'cancelled';
		op.abortController.abort();
		return {ok: true, operationId, status: 'cancelled'};
	}

	async function exchangeApiKey(apiKey) {
		assertNotLoggingOut(409);
		const opGeneration = accountGeneration;
		const controller = new AbortController();
		activeExchangeOps += 1;
		const run = (async () => {
			try {
				const record = await exchangeDashboardApiKey({
					apiKey,
					apiBaseUrl,
					fetchImpl,
					signal: controller.signal,
					clock,
				});
				if (opGeneration !== accountGeneration || loggingOut || controller.signal.aborted) {
					throw makeLoggedOutError();
				}
				const persisted = await serializeCommit(() => persistRecord(record, opGeneration));
				if (!persisted) {
					throw makeLoggedOutError();
				}
				return {ok: true, auth: getPublicStatus()};
			} finally {
				activeExchangeOps -= 1;
			}
		})();
		return trackOperation(controller, run);
	}

	async function previewLocalImport({source = 'cursor_app'} = {}) {
		assertNotLoggingOut(409);
		if (source !== 'cursor_app') {
			throw new CursorAuthError(`Unsupported local import source: ${source}`, {
				code: 'invalid_import_source',
				status: 400,
				terminal: true,
			});
		}
		pruneExpiredPreviews();
		const found = detectLocalCredentials(localImportReaders);
		if (!found) {
			throw new CursorAuthError(
				'No local Cursor credentials were found on this machine. Use browser sign-in or a dashboard API key via /cursor login.',
				{
					code: 'no_local_credentials',
					status: 404,
					terminal: true,
					action: 'run_/cursor_login',
				},
			);
		}
		const operationId = `imp_${randomUUID()}`;
		importPreviews.set(operationId, {
			...found,
			generation: accountGeneration,
			createdAt: clock(),
		});
		return {
			ok: true,
			operationId,
			source: found.source,
			account: found.accountLabel,
			accountId: found.accountId,
			email: found.email,
			refreshable: !found.isDpopRefresh && Boolean(found.refreshToken),
		};
	}

	async function commitLocalImport({operationId, confirmAccount}) {
		assertNotLoggingOut(409);
		const opGeneration = accountGeneration;
		pruneExpiredPreviews();
		const preview = importPreviews.get(operationId);
		if (!preview || preview.generation !== opGeneration) {
			throw new CursorAuthError('Local import preview expired or not found; run /cursor login again.', {
				code: 'import_preview_expired',
				status: 404,
				terminal: true,
			});
		}
		const allowedMatches = new Set(
			[preview.accountLabel, preview.email, preview.accountId].filter((v) => typeof v === 'string' && v.length > 0),
		);
		if (typeof confirmAccount !== 'string' || !allowedMatches.has(confirmAccount)) {
			throw new CursorAuthError('Import confirmation account did not match previewed Cursor account.', {
				code: 'import_confirmation_mismatch',
				status: 400,
				terminal: true,
			});
		}

		const controller = new AbortController();
		activeExchangeOps += 1;
		const run = (async () => {
			try {
				const record = buildPersistedAuthRecord({
					authMethod: 'local_import',
					accessToken: preview.accessToken,
					refreshToken: preview.isDpopRefresh ? null : preview.refreshToken,
					accountId: preview.accountId,
					email: preview.email,
					now: clock(),
				});
				if (opGeneration !== accountGeneration || loggingOut || controller.signal.aborted) {
					throw makeLoggedOutError();
				}
				const persisted = await serializeCommit(() => persistRecord(record, opGeneration));
				if (!persisted) {
					throw makeLoggedOutError();
				}
				preview.accessToken = null;
				preview.refreshToken = null;
				importPreviews.delete(operationId);
				return {ok: true, auth: getPublicStatus()};
			} finally {
				activeExchangeOps -= 1;
			}
		})();
		return trackOperation(controller, run);
	}

	function cancelLocalImport(operationId) {
		const preview = importPreviews.get(operationId);
		if (preview) {
			preview.accessToken = null;
			preview.refreshToken = null;
			importPreviews.delete(operationId);
		}
		return {ok: true, operationId, status: 'cancelled'};
	}

	function abortActiveControllersAndPreviews() {
		for (const op of pkceOps.values()) {
			op.cancelled = true;
			op.status = 'cancelled';
			try {
				op.abortController.abort();
			} catch (_err) {
				void _err;
			}
		}
		pkceOps.clear();
		for (const prev of importPreviews.values()) {
			prev.accessToken = null;
			prev.refreshToken = null;
		}
		importPreviews.clear();
		for (const controller of [...activeControllers]) {
			try {
				controller.abort();
			} catch (_err) {
				void _err;
			}
		}
	}

	async function settleActivePromises(timeoutMs = 3_000) {
		const pending = [...activePromises];
		if (pending.length === 0) return;
		await Promise.race([
			Promise.allSettled(pending),
			new Promise((resolve) => {
				const timer = setTimeout(resolve, timeoutMs);
				timer.unref?.();
			}),
		]);
	}

	function abortAll({settleTimeoutMs = 2_000} = {}) {
		accountGeneration += 1;
		abortActiveControllersAndPreviews();
		return settleActivePromises(settleTimeoutMs);
	}

	async function logout({settleTimeoutMs = 3_000} = {}) {
		if (logoutPromise) {
			return logoutPromise;
		}
		logoutPromise = (async () => {
			accountGeneration += 1;
			loggingOut = true;
			try {
				abortActiveControllersAndPreviews();

				await settleActivePromises(settleTimeoutMs);

				await serializeCommit(() => {
					deleteAuthState(home);
					cachedAuth = null;
					loaded = true;
					reauthState = null;
					refreshPromise = null;
					refreshGeneration = -1;
				});

				if (typeof logoutHook === 'function') {
					await logoutHook();
				}
			} finally {
				loggingOut = false;
				logoutPromise = null;
			}

			return {ok: true, auth: getPublicStatus()};
		})();
		return logoutPromise;
	}

	function setOnLogout(fn) {
		logoutHook = fn;
	}

	return {
		getPublicStatus,
		getCurrentAccountId,
		getActiveAuthOpsCount,
		getValidAccessToken,
		markReauthRequired,
		startPkceLogin,
		pollPkceLogin,
		cancelPkceLogin,
		exchangeApiKey,
		previewLocalImport,
		commitLocalImport,
		cancelLocalImport,
		logout,
		abortAll,
		setOnLogout,
	};
}
