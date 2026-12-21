
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, readFileSync} from 'node:fs';
import http from 'node:http';
import {homedir, userInfo} from 'node:os';
import {join} from 'node:path';

type Disposable = {dispose(): void};

type CommandResult = {message?: string; prompt?: string} | void;

type BeforeToolCallResult = {block: true; additionalContext?: string} | void;

interface ModApi {
	addCommand(command: {
		name: string;
		description?: string;
		argumentHint?: string;
		handler(input?: {args?: string}): CommandResult | Promise<CommandResult>;
	}): Disposable;
	hooks(hooks: {
		onSessionStart?: (input: {
			source?: string;
			sessionId?: string;
			model?: string;
			effort?: string;
		}) => void | Promise<void>;
		beforeToolCall?: (input: {
			toolCallId?: string;
			toolUseId?: string;
			id?: string;
			toolName?: string;
			name?: string;
			args?: unknown;
		}) => BeforeToolCallResult | Promise<BeforeToolCallResult>;
	}): Disposable;
	on(event: string, handler: (payload: Record<string, unknown>) => void): Disposable;
	cancelTool?(toolCallId: string): void | Promise<void>;
	getModel?(): string | undefined;
	setModel?(model: string): void | Promise<void>;
	getEffort?(): string | undefined;
	setEffort?(effort: string | null): void | Promise<void>;
	readonly ui: {
		select<T>(options: {
			title: string;
			message?: string;
			options: {value: T; label: string; hint?: string}[];
		}): Promise<T | undefined>;
		input(options: {
			title: string;
			message?: string;
			placeholder?: string;
			password?: boolean;
		}): Promise<string | undefined>;
		confirm(options: {title: string; message?: string}): Promise<boolean>;
		notify(message: string): void;
		setStatus(text: string | null): Disposable;
	};
}

type ProxyConfig = {
	port: number;
	secret: string;
	pid: number | null;
	idleTimeoutMs: number;
};

type PublicAuth = {
	authenticated: boolean;
	method: 'pkce_browser' | 'api_key_exchange' | 'local_import' | null;
	account: string | null;
	expiresAt: string | null;
	refreshable: boolean;
	needsReauth: boolean;
};

type StatusResponse = {
	ok: true;
	pid: number;
	port: number;
	uptimeMs: number;
	idleTimeoutMs: number;
	activeSessions: number;
	activeStreams: number;
	suspendedRuns: number;
	activeAuthOps: number;
	activeCatalogOps: number;
	auth: PublicAuth;
	catalog: {
		count: number;
		updatedAt: string | null;
	};
};

type ModelItem = {
	id: string;
	display_name?: string;
	reasoning_efforts?: string[];
};

const LOCAL_SECRET_RE = /^[0-9a-f]{64}$/;
const MAX_PKCE_POLLS = 180;
const CONTROL_EVENT_TIMEOUT_MS = 180;
const MAX_CONTROL_RESPONSE_BYTES = 64 * 1024;
const MAX_ABORTED_TOOL_CALL_IDS = 256;
const MAX_CONTROL_TEXT_LEN = 2000;
const SWITCH_MODEL_SENTINEL = '__switch_model__';
const CLEAR_EFFORT_SENTINEL = '__clear_effort__';

export type SecurityCheckOptions = {
	platform?: NodeJS.Platform;
	checkWindowsAcl?: (filePath: string) => void;
	runIcacls?: (filePath: string) => string;
	username?: string;
	userDomain?: string;
};

const USAGE = [
	'/cursor login',
	'/cursor logout',
	'/cursor models',
	'/cursor status',
].join('\n');

function resolveCommandCodeDir(): string {
	const baseHome = process.env.PROFLOW_CURSOR_HOME || homedir();
	return join(baseHome, '.commandcode');
}

function redact(text: string, secrets: string[]): string {
	let out = String(text ?? '');
	for (const s of secrets) {
		if (s && out.includes(s)) {
			out = out.split(s).join('[REDACTED]');
		}
	}
	out = out.replace(/crsr_[A-Za-z0-9._-]+/g, '[REDACTED_API_KEY]');
	out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');
	out = out.replace(/session_rt_[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]');
	out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
	return out;
}

export function verifyWindowsOwnerOnlyAcl(filePath: string, opts?: SecurityCheckOptions): void {
	const remediation = `restrict Windows ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r "%USERNAME%:(R,W)"), then retry.`;
	let out: string;
	try {
		out =
			typeof opts?.runIcacls === 'function'
				? opts.runIcacls(filePath)
				: execFileSync('icacls', [filePath], {
						encoding: 'utf8',
						stdio: ['ignore', 'pipe', 'ignore'],
						timeout: 2_000,
					});
	} catch {
		throw new Error(`${filePath} cannot be verified as owner-only on Windows (icacls unavailable); ${remediation}`);
	}

	const lines = String(out ?? '')
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !/^Successfully processed/i.test(l));
	if (lines.length === 0) {
		throw new Error(`${filePath} Windows ACL verification returned no entries; ${remediation}`);
	}

	let rawUsername = opts?.username ?? process.env.USERNAME ?? '';
	if (!rawUsername) {
		try {
			rawUsername = userInfo().username ?? '';
		} catch {
			rawUsername = '';
		}
	}
	const username = rawUsername.trim().toLowerCase();
	const userDomain = (opts?.userDomain ?? process.env.USERDOMAIN ?? '').trim().toLowerCase();
	if (!username) {
		throw new Error(`${filePath} cannot be verified as owner-only on Windows (current user unknown); ${remediation}`);
	}

	const allowedPrincipals = new Set<string>([
		'nt authority\\system',
		username,
		...(userDomain ? [`${userDomain}\\${username}`] : []),
	]);

	let parsedEntries = 0;
	for (const line of lines) {
		let entry = line;
		if (entry.toLowerCase().startsWith(filePath.toLowerCase())) {
			entry = entry.slice(filePath.length).trim();
		}
		const colonIdx = entry.indexOf(':');
		if (colonIdx <= 0) continue;
		parsedEntries += 1;
		const principal = entry.slice(0, colonIdx).trim().toLowerCase();
		if (!allowedPrincipals.has(principal)) {
			throw new Error(`${filePath} has unsafe Windows ACL granting access to "${principal}"; ${remediation}`);
		}
	}

	if (parsedEntries === 0) {
		throw new Error(`${filePath} Windows ACL verification returned no parseable ACL entries; ${remediation}`);
	}
}

export function assertOwnerOnlyFile(filePath: string, opts?: SecurityCheckOptions): void {
	const st = lstatSync(filePath);
	if (st.isSymbolicLink()) {
		throw new Error(`${filePath} must not be a symlink.`);
	}
	if (!st.isFile()) {
		throw new Error(`${filePath} must be a regular file.`);
	}
	const platform = opts?.platform ?? process.platform;
	if (platform === 'win32') {
		if (opts && Object.prototype.hasOwnProperty.call(opts, 'checkWindowsAcl')) {
			if (typeof opts.checkWindowsAcl !== 'function') {
				throw new Error(
					`${filePath} cannot be verified as owner-only on Windows; restrict Windows ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r "%USERNAME%:(R,W)"), then retry.`,
				);
			}
			opts.checkWindowsAcl(filePath);
			return;
		}
		verifyWindowsOwnerOnlyAcl(filePath, opts);
		return;
	}
	if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
		throw new Error(
			`${filePath} is not owned by the current user; fix ownership and run chmod 600 ${filePath}, then retry.`,
		);
	}
	if ((st.mode & 0o777) !== 0o600) {
		throw new Error(
			`${filePath} has unsafe permissions; set owner-only access with chmod 600 ${filePath}, then retry.`,
		);
	}
}

function readProxyConfig(ccDir: string, securityOpts?: SecurityCheckOptions): ProxyConfig {
	if (existsSync(ccDir)) {
		const dirSt = lstatSync(ccDir);
		if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
			throw new Error(`${ccDir} must be a real directory, not a symlink.`);
		}
	}
	const filePath = join(ccDir, 'cursor-proxy.json');
	try {
		assertOwnerOnlyFile(filePath, securityOpts);
	} catch (err) {
		if ((err as {code?: string})?.code === 'ENOENT') {
			throw new Error(
				`Cursor proxy configuration is missing (${filePath}); run "proflow install --global --mod cursor" first.`,
			);
		}
		throw err;
	}
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(readFileSync(filePath, 'utf8'));
	} catch {
		throw new Error(`${filePath} contains malformed JSON.`);
	}
	const port = parsed.port;
	const secret = parsed.secret;
	if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`${filePath} has an invalid port.`);
	}
	if (typeof secret !== 'string' || !LOCAL_SECRET_RE.test(secret)) {
		throw new Error(`${filePath} has an invalid local proxy credential.`);
	}
	return {
		port,
		secret,
		pid: typeof parsed.pid === 'number' ? parsed.pid : null,
		idleTimeoutMs: typeof parsed.idleTimeoutMs === 'number' ? parsed.idleTimeoutMs : 600_000,
	};
}

function ensureDaemonOnDemand(ccDir: string, knownSecrets: string[] = []): string | null {
	const scriptPath = join(ccDir, 'scripts', 'cursor-proxy.mjs');
	if (!existsSync(scriptPath)) return null;
	try {
		const out = execFileSync(process.execPath, [scriptPath, '--ensure'], {
			stdio: ['ignore', 'pipe', 'pipe'],
			encoding: 'utf8',
			timeout: 10_000,
		});
		const candidate = String(out ?? '').trim();
		return LOCAL_SECRET_RE.test(candidate) ? candidate : null;
	} catch (err) {
		const stderrText = String((err as {stderr?: string | Buffer})?.stderr ?? '').trim();
		const detail = stderrText || (err as Error)?.message || 'Failed to start Cursor local proxy daemon';
		throw new Error(redact(detail, knownSecrets));
	}
}

function loopbackRequest(
	cfg: ProxyConfig,
	method: 'GET' | 'POST',
	path: string,
	body?: Record<string, unknown>,
	timeoutMs = 15_000,
): Promise<{status: number; json: Record<string, unknown> | null; raw: string}> {
	return new Promise((resolve, reject) => {
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		const headers: Record<string, string | number> = {
			host: `127.0.0.1:${cfg.port}`,
			authorization: `Bearer ${cfg.secret}`,
			accept: 'application/json',
		};
		if (payload !== undefined) {
			headers['content-type'] = 'application/json';
			headers['content-length'] = Buffer.byteLength(payload, 'utf8');
		}

		const req = http.request(
			{
				hostname: '127.0.0.1',
				port: cfg.port,
				path,
				method,
				headers,
				timeout: timeoutMs,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
				res.on('end', () => {
					const raw = Buffer.concat(chunks).toString('utf8');
					let json: Record<string, unknown> | null = null;
					try {
						const parsed = JSON.parse(raw);
						if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
							json = parsed as Record<string, unknown>;
						}
					} catch {
						json = null;
					}
					resolve({status: res.statusCode ?? 0, json, raw});
				});
			},
		);

		req.on('timeout', () => {
			req.destroy(new Error(`Cursor local proxy request timed out (${method} ${path})`));
		});
		req.on('error', reject);

		if (payload !== undefined) {
			req.write(payload);
		}
		req.end();
	});
}

async function controlCall(
	ccDir: string,
	method: 'GET' | 'POST',
	path: string,
	body?: Record<string, unknown>,
	timeoutMs = 15_000,
	secrets?: string[],
	securityOpts?: SecurityCheckOptions,
): Promise<{status: number; json: Record<string, unknown> | null; raw: string; cfg: ProxyConfig}> {
	let cfg = readProxyConfig(ccDir, securityOpts);
	if (secrets) secrets.push(cfg.secret);
	try {
		const res = await loopbackRequest(cfg, method, path, body, timeoutMs);
		return {...res, cfg};
	} catch (err) {
		const code = (err as {code?: string})?.code;
		if (code === 'ECONNREFUSED' || code === 'ECONNRESET') {
			ensureDaemonOnDemand(ccDir, [cfg.secret, ...(secrets ?? [])]);
			cfg = readProxyConfig(ccDir, securityOpts);
			if (secrets) secrets.push(cfg.secret);
			const res = await loopbackRequest(cfg, method, path, body, timeoutMs);
			return {...res, cfg};
		}
		throw new Error(redact((err as Error)?.message ?? String(err), [cfg.secret, ...(secrets ?? [])]));
	}
}

function extractApiError(json: Record<string, unknown> | null, status: number, fallback: string): string {
	const errObj = json?.error as {message?: string} | undefined;
	if (errObj && typeof errObj.message === 'string' && errObj.message.length > 0) {
		return errObj.message;
	}
	if (typeof json?.message === 'string' && json.message.length > 0) {
		return json.message;
	}
	return `${fallback} (HTTP ${status})`;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve(true);
			return;
		}
		const timer = setTimeout(() => {
			if (signal) signal.removeEventListener('abort', onAbort);
			resolve(false);
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve(true);
		};
		if (signal) signal.addEventListener('abort', onAbort, {once: true});
	});
}

type ActivePkceRegistry = Map<string, {cancel(): void}>;

async function exchangeApiKey(
	cmd: ModApi,
	ccDir: string,
	securityOpts?: SecurityCheckOptions,
): Promise<{ok: true; auth: PublicAuth | undefined} | {ok: false; message: string}> {
	let entered = await cmd.ui.input({
		title: 'Cursor Dashboard API Key',
		message: 'Enter your Cursor dashboard API key (starts with crsr_). It is exchanged once and never stored.',
		placeholder: 'crsr_...',
		password: true,
	});

	if (entered === undefined) {
		return {ok: false, message: 'Cursor login cancelled.'};
	}

	let apiKey: string | null = entered.trim();
	entered = undefined;
	const localSecrets: string[] = [];

	try {
		if (apiKey) localSecrets.push(apiKey);
		if (!apiKey || !apiKey.startsWith('crsr_')) {
			return {
				ok: false,
				message:
					'Invalid Cursor dashboard API key: value must be non-empty and begin with "crsr_". Run /cursor login to retry.',
			};
		}

		const exRes = await controlCall(
			ccDir,
			'POST',
			'/control/auth/login',
			{
				action: 'api_key_exchange',
				apiKey,
			},
			15_000,
			localSecrets,
			securityOpts,
		);
		localSecrets.push(exRes.cfg.secret);

		if (exRes.status < 200 || exRes.status >= 300) {
			return {
				ok: false,
				message: redact(
					`Cursor API key exchange failed: ${extractApiError(exRes.json, exRes.status, 'Exchange failed')}`,
					localSecrets,
				),
			};
		}

		return {
			ok: true,
			auth: exRes.json?.auth as PublicAuth | undefined,
		};
	} catch (err) {
		return {
			ok: false,
			message: redact(`Cursor API key exchange failed: ${(err as Error)?.message ?? String(err)}`, localSecrets),
		};
	} finally {
		apiKey = null;
		localSecrets.length = 0;
	}
}

function formatDurationMs(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins > 0) return `${mins}m ${secs}s`;
	return `${secs}s`;
}

async function triggerCatalogRefresh(
	ccDir: string,
	secrets: string[],
	securityOpts?: SecurityCheckOptions,
): Promise<string> {
	try {
		const res = await controlCall(ccDir, 'POST', '/control/models/refresh', {}, 15_000, secrets, securityOpts);
		if (res.status >= 200 && res.status < 300) {
			const catalog = res.json?.catalog as {count?: number} | undefined;
			const count = typeof catalog?.count === 'number' ? catalog.count : 0;
			return `Catalog refreshed (${count} usable model${count === 1 ? '' : 's'}). Open /model or run /reload to update an open picker.`;
		}
		return `Catalog refresh failed: ${redact(extractApiError(res.json, res.status, 'Refresh failed'), secrets)}`;
	} catch (err) {
		return `Catalog refresh failed: ${redact((err as Error)?.message ?? String(err), secrets)}`;
	}
}

async function handleLogin(
	cmd: ModApi,
	ccDir: string,
	secrets: string[],
	activePkceOps: ActivePkceRegistry,
	securityOpts?: SecurityCheckOptions,
): Promise<{message: string}> {
	const choice = await cmd.ui.select<'pkce_browser' | 'api_key_exchange' | 'local_import'>({
		title: 'Sign in to Cursor',
		message: 'Choose an authentication method:',
		options: [
			{
				value: 'pkce_browser',
				label: 'Browser sign-in (PKCE)',
				hint: 'Open cursor.com/loginDeepControl and approve in your browser',
			},
			{
				value: 'api_key_exchange',
				label: 'Cursor dashboard API key',
				hint: 'Exchange a crsr_* dashboard key (discarded immediately after exchange)',
			},
			{
				value: 'local_import',
				label: 'Import local Cursor credentials (explicit)',
				hint: 'Inspect local Cursor app credentials and confirm before importing',
			},
		],
	});

	if (!choice) {
		return {message: 'Cursor login cancelled.'};
	}

	if (choice === 'pkce_browser') {
		const startRes = await controlCall(
			ccDir,
			'POST',
			'/control/auth/login',
			{action: 'pkce_start'},
			15_000,
			secrets,
			securityOpts,
		);
		secrets.push(startRes.cfg.secret);
		if (startRes.status !== 202 && startRes.status !== 200) {
			return {
				message: redact(
					`Cursor browser sign-in failed to start: ${extractApiError(startRes.json, startRes.status, 'Failed to start login')}`,
					secrets,
				),
			};
		}

		const operationId = String(startRes.json?.operationId ?? '');
		const authorizationUrl = String(startRes.json?.authorizationUrl ?? '');
		let pollAfterMs = typeof startRes.json?.pollAfterMs === 'number' ? startRes.json.pollAfterMs : 1000;

		cmd.ui.notify(`Open this URL in your browser to sign in to Cursor:\n${authorizationUrl}`);
		const statusHandle = cmd.ui.setStatus('Cursor login: waiting for browser approval');

		const pkceAbort = new AbortController();
		let authenticated = false;
		if (operationId) {
			activePkceOps.set(operationId, {
				cancel() {
					pkceAbort.abort();
				},
			});
		}

		try {
			for (let attempt = 0; attempt < MAX_PKCE_POLLS; attempt += 1) {
				const aborted = await sleepAbortable(Math.min(10_000, Math.max(1, pollAfterMs)), pkceAbort.signal);
				if (aborted || pkceAbort.signal.aborted) {
					return {message: 'Cursor browser sign-in was cancelled.'};
				}
				const pollRes = await controlCall(
					ccDir,
					'POST',
					'/control/auth/login',
					{
						action: 'pkce_poll',
						operationId,
					},
					15_000,
					secrets,
					securityOpts,
				);
				if (pkceAbort.signal.aborted) {
					return {message: 'Cursor browser sign-in was cancelled.'};
				}
				if (pollRes.status < 200 || pollRes.status >= 300) {
					return {
						message: redact(
							`Cursor login poll failed: ${extractApiError(pollRes.json, pollRes.status, 'Poll failed')}`,
							secrets,
						),
					};
				}
				const status = String(pollRes.json?.status ?? '');
				if (status === 'pending') {
					if (typeof pollRes.json?.pollAfterMs === 'number') {
						pollAfterMs = pollRes.json.pollAfterMs;
					}
					continue;
				}
				if (status === 'authenticated') {
					authenticated = true;
					cmd.ui.setStatus('Cursor login: authorized');
					const auth = pollRes.json?.auth as PublicAuth | undefined;
					const account = auth?.account ?? 'Cursor account';
					const refreshNote = await triggerCatalogRefresh(ccDir, secrets, securityOpts);
					return {
						message: redact(
							`Signed in to Cursor as ${account} (method: pkce_browser).\n${refreshNote}`,
							secrets,
						),
					};
				}
				if (status === 'cancelled') {
					return {message: 'Cursor browser sign-in was cancelled.'};
				}
				if (status === 'denied' || status === 'expired' || status === 'failed') {
					const detail = typeof pollRes.json?.error === 'string' ? pollRes.json.error : `Browser sign-in ${status}`;
					return {message: redact(`Cursor browser sign-in ${status}: ${detail}`, secrets)};
				}
			}
			return {message: 'Cursor browser sign-in timed out. Run /cursor login to try again.'};
		} finally {
			if (operationId) activePkceOps.delete(operationId);
			statusHandle.dispose();
			if (!authenticated && operationId) {
				await controlCall(
					ccDir,
					'POST',
					'/control/auth/login',
					{action: 'pkce_cancel', operationId},
					2_000,
					secrets,
					securityOpts,
				).catch(() => undefined);
			}
		}
	}

	if (choice === 'api_key_exchange') {
		const exchangeResult = await exchangeApiKey(cmd, ccDir, securityOpts);
		if (!exchangeResult.ok) {
			return {message: exchangeResult.message};
		}

		const auth = exchangeResult.auth;
		const account = auth?.account ?? 'Cursor account';
		const renewNote = auth?.refreshable === false ? ' (non-renewable session; re-run /cursor login on expiry)' : '';
		const refreshNote = await triggerCatalogRefresh(ccDir, secrets, securityOpts);
		return {
			message: redact(
				`Signed in to Cursor as ${account} (method: api_key_exchange)${renewNote}.\n${refreshNote}`,
				secrets,
			),
		};
	}

	const prevRes = await controlCall(
		ccDir,
		'POST',
		'/control/auth/login',
		{
			action: 'import_preview',
			source: 'cursor_app',
		},
		15_000,
		secrets,
		securityOpts,
	);
	secrets.push(prevRes.cfg.secret);
	if (prevRes.status < 200 || prevRes.status >= 300) {
		return {
			message: redact(
				`Local Cursor credential import unavailable: ${extractApiError(prevRes.json, prevRes.status, 'Preview failed')}`,
				secrets,
			),
		};
	}

	const operationId = String(prevRes.json?.operationId ?? '');
	const previewAccount = String(prevRes.json?.account ?? 'Cursor Account');
	const previewSource = String(prevRes.json?.source ?? 'local');
	const confirmed = await cmd.ui.confirm({
		title: 'Confirm Local Cursor Credential Import',
		message: `Import existing local Cursor credentials for ${previewAccount} (source: ${previewSource})?`,
	});

	if (!confirmed) {
		await controlCall(
			ccDir,
			'POST',
			'/control/auth/login',
			{action: 'import_cancel', operationId},
			15_000,
			secrets,
			securityOpts,
		).catch(() => undefined);
		return {message: 'Local Cursor credential import cancelled.'};
	}

	const commitRes = await controlCall(
		ccDir,
		'POST',
		'/control/auth/login',
		{
			action: 'import_commit',
			operationId,
			confirmAccount: previewAccount,
		},
		15_000,
		secrets,
		securityOpts,
	);
	if (commitRes.status < 200 || commitRes.status >= 300) {
		return {
			message: redact(
				`Local Cursor credential import failed: ${extractApiError(commitRes.json, commitRes.status, 'Import failed')}`,
				secrets,
			),
		};
	}

	const auth = commitRes.json?.auth as PublicAuth | undefined;
	const account = auth?.account ?? previewAccount;
	const refreshNote = await triggerCatalogRefresh(ccDir, secrets, securityOpts);
	return {
		message: redact(
			`Signed in to Cursor as ${account} (method: local_import).\n${refreshNote}`,
			secrets,
		),
	};
}

async function handleLogout(
	ccDir: string,
	secrets: string[],
	securityOpts?: SecurityCheckOptions,
): Promise<{message: string}> {
	const res = await controlCall(ccDir, 'POST', '/control/auth/logout', {}, 15_000, secrets, securityOpts);
	secrets.push(res.cfg.secret);
	if (res.status < 200 || res.status >= 300) {
		return {
			message: redact(
				`Cursor logout failed: ${extractApiError(res.json, res.status, 'Logout failed')}`,
				secrets,
			),
		};
	}
	return {
		message: 'Logged out of Cursor. Account credentials, catalog, and provider.cursor.models have been cleared.',
	};
}

async function handleModels(
	ccDir: string,
	secrets: string[],
	securityOpts?: SecurityCheckOptions,
): Promise<{message: string}> {
	const prevIds = new Set<string>();
	const prevEfforts = new Map<string, string>();
	try {
		const curRes = await controlCall(ccDir, 'GET', '/v1/models', undefined, 15_000, secrets, securityOpts);
		secrets.push(curRes.cfg.secret);
		if (curRes.status === 200 && Array.isArray(curRes.json?.data)) {
			for (const item of curRes.json.data as ModelItem[]) {
				if (item && typeof item.id === 'string') {
					prevIds.add(item.id);
					prevEfforts.set(item.id, (item.reasoning_efforts ?? []).join(','));
				}
			}
		}
	} catch (_err) {
		void _err;
	}

	const refRes = await controlCall(ccDir, 'POST', '/control/models/refresh', {}, 15_000, secrets, securityOpts);
	secrets.push(refRes.cfg.secret);
	if (refRes.status < 200 || refRes.status >= 300) {
		return {
			message: redact(
				`Cursor model refresh failed: ${extractApiError(refRes.json, refRes.status, 'Refresh failed')}`,
				secrets,
			),
		};
	}

	const modelsObj = refRes.json?.models as {data?: ModelItem[]} | undefined;
	const nextList = Array.isArray(modelsObj?.data) ? modelsObj.data : [];
	const nextIds = new Set<string>();
	const added: string[] = [];
	const changed: string[] = [];
	const removed: string[] = [];

	for (const item of nextList) {
		if (!item || typeof item.id !== 'string') continue;
		nextIds.add(item.id);
		if (!prevIds.has(item.id)) {
			added.push(item.id);
		} else if (prevEfforts.get(item.id) !== (item.reasoning_efforts ?? []).join(',')) {
			changed.push(item.id);
		}
	}
	for (const id of prevIds) {
		if (!nextIds.has(id)) removed.push(id);
	}

	const lines: string[] = [`Cursor models refreshed (${nextList.length} usable):`];
	for (const item of nextList) {
		const efforts = Array.isArray(item.reasoning_efforts) && item.reasoning_efforts.length > 0
			? ` [efforts: ${item.reasoning_efforts.join(', ')}]`
			: '';
		lines.push(`  - ${item.id}${efforts}`);
	}
	if (added.length > 0) lines.push(`Added: ${added.join(', ')}`);
	if (changed.length > 0) lines.push(`Changed: ${changed.join(', ')}`);
	if (removed.length > 0) {
		lines.push(`Removed: ${removed.join(', ')} (if selected, choose an explicit replacement; no silent fallback)`);
	}
	lines.push('Open /model or run /reload to refresh an already-open model picker.');

	return {message: redact(lines.join('\n'), secrets)};
}

async function handleStatus(
	ccDir: string,
	secrets: string[],
	securityOpts?: SecurityCheckOptions,
): Promise<{message: string}> {
	const res = await controlCall(ccDir, 'GET', '/control/status', undefined, 15_000, secrets, securityOpts);
	secrets.push(res.cfg.secret);
	if (res.status < 200 || res.status >= 300 || !res.json) {
		return {
			message: redact(
				`Cursor status failed: ${extractApiError(res.json, res.status, 'Status request failed')}`,
				secrets,
			),
		};
	}

	const s = res.json as unknown as StatusResponse;
	const authState = s.auth.authenticated
		? `authenticated (${s.auth.method ?? 'unknown'})`
		: s.auth.needsReauth
			? 'reauthentication required (run /cursor login)'
			: 'unauthenticated';
	const daemonState =
		s.activeStreams + s.suspendedRuns + s.activeAuthOps + s.activeCatalogOps > 0 ? 'running (active)' : 'running (idle)';
	const catalogFreshness = s.catalog.updatedAt
		? `updatedAt ${s.catalog.updatedAt}`
		: 'never fetched';

	const lines = [
		'Cursor Status:',
		`  Auth: ${authState}`,
		`  Account: ${s.auth.account ?? 'none'}`,
		`  Expires: ${s.auth.expiresAt ?? 'n/a'} (refreshable: ${s.auth.refreshable ? 'yes' : 'no'})`,
		`  Catalog: ${s.catalog.count} model(s) (${catalogFreshness})`,
		`  Daemon: ${daemonState}, pid ${s.pid}, port ${s.port}, uptime ${formatDurationMs(s.uptimeMs)}, idleTimeout ${formatDurationMs(s.idleTimeoutMs)}`,
		`  Counters: activeSessions: ${s.activeSessions}, activeStreams: ${s.activeStreams}, suspendedRuns: ${s.suspendedRuns}, activeAuthOps: ${s.activeAuthOps}, activeCatalogOps: ${s.activeCatalogOps}`,
	];

	return {message: redact(lines.join('\n'), secrets)};
}

type AvailableCursorModel = {
	id: string;
	displayName: string;
	reasoningEfforts: string[];
};

function readCachedModelsFile(
	ccDir: string,
	securityOpts?: SecurityCheckOptions,
): AvailableCursorModel[] | null {
	if (existsSync(ccDir)) {
		const dirSt = lstatSync(ccDir);
		if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
	}
	const filePath = join(ccDir, 'cursor-models.json');
	try {
		assertOwnerOnlyFile(filePath, securityOpts);
	} catch {
		return null;
	}
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(readFileSync(filePath, 'utf8'));
	} catch {
		return null;
	}
	const modelsObj = parsed.models;
	if (!modelsObj || typeof modelsObj !== 'object' || Array.isArray(modelsObj)) return null;
	const out: AvailableCursorModel[] = [];
	for (const [id, entry] of Object.entries(modelsObj as Record<string, Record<string, unknown>>)) {
		if (!id || !entry || typeof entry !== 'object') continue;
		const displayName =
			typeof entry.displayName === 'string' && entry.displayName.length > 0 ? entry.displayName : id;
		const reasoningEfforts = Array.isArray(entry.reasoningEfforts)
			? entry.reasoningEfforts.filter((e): e is string => typeof e === 'string')
			: [];
		out.push({id, displayName, reasoningEfforts});
	}
	return out;
}

async function loadAvailableCursorModels(
	ccDir: string,
	securityOpts?: SecurityCheckOptions,
): Promise<AvailableCursorModel[] | null> {
	try {
		const cfg = readProxyConfig(ccDir, securityOpts);
		const res = await loopbackRequest(cfg, 'GET', '/v1/models', undefined, 5_000);
		if (res.status === 200 && Array.isArray(res.json?.data)) {
			const out: AvailableCursorModel[] = [];
			for (const item of res.json.data as ModelItem[]) {
				if (!item || typeof item.id !== 'string' || !item.id) continue;
				out.push({
					id: item.id,
					displayName: typeof item.display_name === 'string' && item.display_name ? item.display_name : item.id,
					reasoningEfforts: Array.isArray(item.reasoning_efforts)
						? item.reasoning_efforts.filter((e): e is string => typeof e === 'string')
						: [],
				});
			}
			return out;
		}
	} catch (_err) {
		void _err;
	}
	return readCachedModelsFile(ccDir, securityOpts);
}

async function selectModelAndOptionalEffort(
	cmd: ModApi,
	available: AvailableCursorModel[],
	notice: string,
	currentEffort: string | undefined,
): Promise<{model: string; effort?: string | null} | null> {
	const selectedModel = await cmd.ui.select<string>({
		title: 'Select Replacement Cursor Model',
		message: `${notice} Choose a current Cursor model or cancel to leave the session unchanged:`,
		options: available.map((m) => ({
			value: `cursor/${m.id}`,
			label: `cursor/${m.id}`,
			hint:
				m.reasoningEfforts.length > 0
					? `${m.displayName} (efforts: ${m.reasoningEfforts.join(', ')})`
					: m.displayName,
		})),
	});

	if (!selectedModel) {
		return null;
	}

	const chosenModel = available.find((m) => `cursor/${m.id}` === selectedModel);
	if (
		chosenModel &&
		chosenModel.reasoningEfforts.length > 0 &&
		(!currentEffort || !chosenModel.reasoningEfforts.includes(currentEffort))
	) {
		const selectedEffort = await cmd.ui.select<string>({
			title: 'Select Reasoning Effort',
			message: `Choose a supported reasoning effort for cursor/${chosenModel.id} (or cancel to leave the session unchanged):`,
			options: chosenModel.reasoningEfforts.map((e) => ({
				value: e,
				label: e,
				hint: `Supported reasoning effort for ${chosenModel.displayName}`,
			})),
		});
		if (!selectedEffort) {
			return null;
		}
		return {model: selectedModel, effort: selectedEffort};
	}

	if (chosenModel && chosenModel.reasoningEfforts.length === 0 && currentEffort) {
		return {model: selectedModel, effort: null};
	}

	return {model: selectedModel};
}

async function applyModelAndEffort(
	cmd: ModApi,
	choice: {model: string; effort?: string | null},
): Promise<void> {
	if (typeof cmd.setModel === 'function') {
		await cmd.setModel(choice.model);
	}
	if (choice.effort !== undefined && typeof cmd.setEffort === 'function') {
		await cmd.setEffort(choice.effort);
	}
}

async function handleSessionResume(
	cmd: ModApi,
	input?: {source?: string; sessionId?: string; model?: string; effort?: string},
	securityOpts?: SecurityCheckOptions,
): Promise<void> {
	if (input?.source !== 'resume') return;

	const rawModel =
		typeof input?.model === 'string' && input.model.trim().length > 0
			? input.model.trim()
			: typeof cmd.getModel === 'function'
				? String(cmd.getModel() ?? '').trim()
				: '';

	if (!rawModel.startsWith('cursor/')) return;

	const modelId = rawModel.slice('cursor/'.length);
	const effort =
		typeof input?.effort === 'string' && input.effort.trim().length > 0
			? input.effort.trim()
			: typeof cmd.getEffort === 'function'
				? String(cmd.getEffort() ?? '').trim() || undefined
				: undefined;

	const ccDir = resolveCommandCodeDir();
	const available = await loadAvailableCursorModels(ccDir, securityOpts);
	if (!available) return;

	const match = available.find((m) => m.id === modelId);
	if (match && (!effort || match.reasoningEfforts.includes(effort))) {
		return;
	}

	const notice = !match
		? `Cursor model "cursor/${modelId}" is no longer available on this account.`
		: `Reasoning effort "${effort}" is no longer available for Cursor model "cursor/${modelId}".`;

	cmd.ui.notify(notice);

	if (available.length === 0) {
		cmd.ui.notify('No Cursor models are currently available. Run /cursor login or /cursor models.');
		return;
	}

	if (!match) {
		const choice = await selectModelAndOptionalEffort(cmd, available, notice, effort);
		if (!choice) {
			return;
		}
		await applyModelAndEffort(cmd, choice);
		return;
	}

	if (match.reasoningEfforts.length > 0) {
		const options: {value: string; label: string; hint?: string}[] = match.reasoningEfforts.map((e) => ({
			value: e,
			label: e,
			hint: `Keep cursor/${match.id} with "${e}" reasoning effort`,
		}));
		if (available.length > 1) {
			options.push({
				value: SWITCH_MODEL_SENTINEL,
				label: 'Switch to another Cursor model...',
				hint: 'Choose a different available Cursor model',
			});
		}

		const picked = await cmd.ui.select<string>({
			title: 'Select Supported Reasoning Effort',
			message: `${notice} Choose a supported reasoning effort for cursor/${match.id} or cancel to leave the session unchanged:`,
			options,
		});

		if (!picked) {
			return;
		}

		if (picked === SWITCH_MODEL_SENTINEL) {
			const modelChoice = await selectModelAndOptionalEffort(cmd, available, notice, effort);
			if (!modelChoice) {
				return;
			}
			await applyModelAndEffort(cmd, modelChoice);
			return;
		}

		if (typeof cmd.setEffort === 'function') {
			await cmd.setEffort(picked);
		}
		return;
	}

	if (available.length > 1) {
		const picked = await cmd.ui.select<string>({
			title: 'Clear Unsupported Reasoning Effort',
			message: `${notice} Cursor model "cursor/${match.id}" does not support reasoning efforts. Choose an action or cancel to leave the session unchanged:`,
			options: [
				{
					value: CLEAR_EFFORT_SENTINEL,
					label: `Keep cursor/${match.id} and clear reasoning effort`,
					hint: `Clear unsupported effort "${effort}"`,
				},
				{
					value: SWITCH_MODEL_SENTINEL,
					label: 'Switch to another Cursor model...',
					hint: 'Choose a reasoning-capable or other available Cursor model',
				},
			],
		});
		if (!picked) {
			return;
		}
		if (picked === CLEAR_EFFORT_SENTINEL) {
			if (typeof cmd.setEffort === 'function') {
				await cmd.setEffort(null);
			}
			return;
		}
		if (picked === SWITCH_MODEL_SENTINEL) {
			const switchChoice = await selectModelAndOptionalEffort(cmd, available, notice, effort);
			if (!switchChoice) {
				return;
			}
			await applyModelAndEffort(cmd, switchChoice);
		}
		return;
	}

	const confirmed = await cmd.ui.confirm({
		title: 'Clear Unsupported Reasoning Effort',
		message: `${notice} Cursor model "cursor/${match.id}" does not support reasoning efforts. Clear reasoning effort "${effort}"?`,
	});
	if (confirmed && typeof cmd.setEffort === 'function') {
		await cmd.setEffort(null);
	}
}

function sanitizeControlText(value: unknown, secrets: string[], fallback: string): string {
	const raw = typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
	const redacted = redact(raw, secrets).replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
	return redacted.length > MAX_CONTROL_TEXT_LEN ? redacted.slice(0, MAX_CONTROL_TEXT_LEN) : redacted;
}

function readSafeString(obj: Record<string, unknown>, keys: string[]): string {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === 'string' && v.trim().length > 0) return v.trim();
	}
	return '';
}

function buildAllowlistedControlEvent(
	eventName: string,
	payload: Record<string, unknown>,
	secrets: string[],
): Record<string, unknown> | null {
	if (!payload || typeof payload !== 'object') return null;

	if (eventName === 'tool_errored') {
		const toolCallId = readSafeString(payload, ['toolCallId', 'toolUseId', 'id']);
		const toolName = readSafeString(payload, ['toolName', 'name']);
		if (!toolCallId || !toolName) return null;
		const message = sanitizeControlText(payload.message ?? payload.error, secrets, 'Tool execution failed');
		return {type: 'tool_errored', toolCallId, toolName, message};
	}

	if (eventName === 'tool_hook_blocked') {
		const toolCallId = readSafeString(payload, ['toolCallId', 'toolUseId', 'id']);
		const toolName = readSafeString(payload, ['toolName', 'name']);
		if (!toolCallId || !toolName) return null;
		const reason = sanitizeControlText(payload.reason ?? payload.message, secrets, 'Blocked by safety guard');
		return {type: 'tool_hook_blocked', toolCallId, toolName, reason};
	}

	if (eventName === 'tool_denied') {
		const toolCallId = readSafeString(payload, ['toolCallId', 'toolUseId', 'id']);
		const toolName = readSafeString(payload, ['toolName', 'name']);
		if (!toolCallId || !toolName) return null;
		const body: Record<string, unknown> = {
			type: 'tool_denied',
			toolCallId,
			toolName,
			redirected: Boolean(payload.redirected),
		};
		if (typeof payload.reason === 'string' && payload.reason.trim().length > 0) {
			body.reason = sanitizeControlText(payload.reason, secrets, 'Permission denied');
		}
		return body;
	}

	if (eventName === 'run_end' || eventName === 'interrupted') {
		const body: Record<string, unknown> = {type: eventName};
		const sessionId = readSafeString(payload, ['sessionId']);
		if (sessionId) {
			body.sessionId = sanitizeControlText(sessionId, secrets, '');
		}
		if (Array.isArray(payload.toolCallIds)) {
			const ids = payload.toolCallIds
				.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
				.map((id) => id.trim());
			if (ids.length > 0) body.toolCallIds = ids;
		}
		return body;
	}

	if (eventName === 'tool_update') {
		const toolCallId = readSafeString(payload, ['toolCallId', 'toolUseId', 'id']);
		if (!toolCallId) return null;
		return {type: 'tool_update', toolCallId};
	}

	return null;
}

function addBoundedId(set: Set<string>, id: string, maxEntries: number): void {
	if (set.has(id)) return;
	while (set.size >= maxEntries) {
		const oldest = set.values().next().value;
		if (oldest === undefined) break;
		set.delete(oldest);
	}
	set.add(id);
}

function forwardControlEventNonblocking(
	eventName: string,
	payload: Record<string, unknown>,
	securityOpts?: SecurityCheckOptions,
	onAbortedToolCallIds?: (ids: string[], secrets: string[]) => void,
): void {
	let cfg: ProxyConfig;
	try {
		cfg = readProxyConfig(resolveCommandCodeDir(), securityOpts);
	} catch {
		return;
	}

	const body = buildAllowlistedControlEvent(eventName, payload, [cfg.secret]);
	if (!body) return;

	const serialized = JSON.stringify(body);
	let settled = false;
	let hardTimer: ReturnType<typeof setTimeout> | undefined;
	let activeRes: http.IncomingMessage | undefined;

	const cleanup = () => {
		if (settled) return;
		settled = true;
		if (hardTimer !== undefined) {
			clearTimeout(hardTimer);
			hardTimer = undefined;
		}
	};

	const abortRequest = (req: http.ClientRequest) => {
		cleanup();
		try {
			activeRes?.destroy();
		} catch (_err) {
			void _err;
		}
		try {
			req.destroy();
		} catch (_err) {
			void _err;
		}
	};

	try {
		const req = http.request(
			{
				hostname: '127.0.0.1',
				port: cfg.port,
				path: '/control/event',
				method: 'POST',
				headers: {
					host: `127.0.0.1:${cfg.port}`,
					authorization: `Bearer ${cfg.secret}`,
					'content-type': 'application/json',
					'content-length': Buffer.byteLength(serialized, 'utf8'),
				},
				timeout: CONTROL_EVENT_TIMEOUT_MS,
			},
			(res) => {
				activeRes = res;
				const chunks: Buffer[] = [];
				let totalBytes = 0;
				let overflow = false;

				res.on('data', (chunk: Buffer | string) => {
					if (settled || overflow) return;
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					totalBytes += buf.length;
					if (totalBytes > MAX_CONTROL_RESPONSE_BYTES) {
						overflow = true;
						chunks.length = 0;
						res.resume();
						return;
					}
					chunks.push(buf);
				});

				res.once('end', () => {
					const wasSettled = settled;
					cleanup();
					if (wasSettled || overflow || chunks.length === 0) return;
					try {
						const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
							abortedToolCallIds?: unknown;
						};
						if (parsed && typeof parsed === 'object' && Array.isArray(parsed.abortedToolCallIds)) {
							const ids = parsed.abortedToolCallIds
								.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
								.map((id) => id.trim());
							if (ids.length > 0) {
								onAbortedToolCallIds?.(ids, [cfg.secret]);
							}
						}
					} catch (_err) {
						void _err;
					}
				});

				res.once('error', cleanup);
			},
		);

		hardTimer = setTimeout(() => abortRequest(req), CONTROL_EVENT_TIMEOUT_MS);
		hardTimer.unref?.();

		req.on('timeout', () => abortRequest(req));
		req.on('error', cleanup);
		req.on('close', cleanup);
		req.end(serialized);
	} catch {
		cleanup();
	}
}

export default function cursorMod(cmd: ModApi, securityOpts?: SecurityCheckOptions): void {
	const activePkceOps: ActivePkceRegistry = new Map();
	const abortedToolCallIds = new Set<string>();
	const notifiedAbortedToolCallIds = new Set<string>();

	const handleAbortedToolCallIds = (ids: string[], secrets: string[]) => {
		const newlyAborted: string[] = [];
		for (const id of ids) {
			if (!id || notifiedAbortedToolCallIds.has(id)) continue;
			addBoundedId(notifiedAbortedToolCallIds, id, MAX_ABORTED_TOOL_CALL_IDS);
			addBoundedId(abortedToolCallIds, id, MAX_ABORTED_TOOL_CALL_IDS);
			newlyAborted.push(id);
		}
		if (newlyAborted.length === 0) return;

		const safeIds = newlyAborted.map((id) => redact(id, secrets));
		const notice =
			safeIds.length === 1
				? `Cursor cancelled tool call ${safeIds[0]} (ExecServerAbort).`
				: `Cursor cancelled ${safeIds.length} tool calls (${safeIds.join(', ')}) (ExecServerAbort).`;
		try {
			cmd.ui.notify(redact(notice, secrets));
		} catch (_err) {
			void _err;
		}

		if (typeof cmd.cancelTool === 'function') {
			for (const id of newlyAborted) {
				try {
					Promise.resolve(cmd.cancelTool(id)).catch(() => undefined);
				} catch (_err) {
					void _err;
				}
			}
		}
	};

	cmd.hooks({
		onSessionStart(input) {
			return handleSessionResume(cmd, input, securityOpts);
		},
		beforeToolCall(input) {
			if (!input || typeof input !== 'object') return undefined;
			const toolCallId = readSafeString(input as Record<string, unknown>, ['toolCallId', 'toolUseId', 'id']);
			if (!toolCallId || !abortedToolCallIds.has(toolCallId)) return undefined;
			abortedToolCallIds.delete(toolCallId);
			return {
				block: true,
				additionalContext: 'Tool call was cancelled by Cursor upstream (ExecServerAbort).',
			};
		},
	});

	for (const eventName of [
		'tool_errored',
		'tool_hook_blocked',
		'tool_denied',
		'run_end',
		'interrupted',
		'tool_update',
	]) {
		cmd.on(eventName, (payload) => {
			if (eventName === 'interrupted' || eventName === 'run_end') {
				for (const entry of [...activePkceOps.values()]) {
					entry.cancel();
				}
			}
			forwardControlEventNonblocking(eventName, payload, securityOpts, handleAbortedToolCallIds);
		});
	}

	cmd.addCommand({
		name: 'cursor',
		description: 'Manage Cursor authentication, models, and local proxy status',
		argumentHint: 'login|logout|models|status',
		async handler(input?: {args?: string}): Promise<{message: string}> {
			const raw = String(input?.args ?? '').trim();
			const subcommand = raw.split(/\s+/)[0] ?? '';
			if (!subcommand || (subcommand !== 'login' && subcommand !== 'logout' && subcommand !== 'models' && subcommand !== 'status')) {
				return {message: USAGE};
			}

			const ccDir = resolveCommandCodeDir();
			const secrets: string[] = [];

			try {
				if (subcommand === 'login') return await handleLogin(cmd, ccDir, secrets, activePkceOps, securityOpts);
				if (subcommand === 'logout') return await handleLogout(ccDir, secrets, securityOpts);
				if (subcommand === 'models') return await handleModels(ccDir, secrets, securityOpts);
				return await handleStatus(ccDir, secrets, securityOpts);
			} catch (err) {
				const msg = (err as Error)?.message ?? String(err);
				return {message: redact(`Cursor ${subcommand} error: ${msg}`, secrets)};
			}
		},
	});
}
