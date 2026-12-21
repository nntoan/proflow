
import {execFileSync, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {
	chmodSync,
	closeSync,
	existsSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeSync,
} from 'node:fs';
import http from 'node:http';
import {dirname} from 'node:path';
import {
	DEFAULT_IDLE_TIMEOUT_MS,
	DEFAULT_PORT,
	MIN_MALFORMED_LOCK_AGE_MS,
	StateSecurityError,
	StateValidationError,
	assertOwnerOnlyFile,
	assertSafeParentDir,
	createLockFileAtomic,
	fsyncDirBestEffort,
	generateLocalSecret,
	getStatePaths,
	isValidLocalSecret,
	makeCursorTempPath,
	parseProxyState,
	readProxyState,
	reconcileStaleTempFiles,
	redactSecrets,
	releaseLockFileAtomic,
	writeProxyState,
} from './state.mjs';
import {createAuthService} from './auth.mjs';
import {createCatalogService} from './catalog.mjs';
import {createLoopbackServer} from './server.mjs';

export const PUBLIC_MODES = new Set(['--ensure', '--serve', '--status', '--stop']);
export const DEFAULT_READINESS_TIMEOUT_MS = 5_000;
export const LOCK_NONCE_RE = /^[0-9a-f]{32}$/;
const LOCK_PHASES = new Set(['starting', 'serving']);


export function formatLockSentinel({pid, phase, nonce, startedAt}) {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		throw new StateValidationError('Lock sentinel pid must be a positive safe integer');
	}
	if (!LOCK_PHASES.has(phase)) {
		throw new StateValidationError(`Lock sentinel phase must be "starting" or "serving" (got "${phase}")`);
	}
	if (typeof nonce !== 'string' || !LOCK_NONCE_RE.test(nonce)) {
		throw new StateValidationError('Lock sentinel nonce must be 32 lowercase hexadecimal characters');
	}
	if (typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt)) || /\s/.test(startedAt)) {
		throw new StateValidationError('Lock sentinel startedAt must be a valid ISO-8601 timestamp');
	}
	return `pid=${pid} phase=${phase} nonce=${nonce} startedAt=${startedAt}\n`;
}

export function parseLockSentinel(text) {
	if (typeof text !== 'string') {
		throw new StateValidationError('Lock sentinel must be text');
	}
	const line = text.trim();
	if (!line || line.includes('\n') || line.includes('\r')) {
		throw new StateValidationError('Lock sentinel must be a single line');
	}
	const parts = line.split(/\s+/);
	if (parts.length !== 4) {
		throw new StateValidationError(`Lock sentinel must have 4 key=value fields (got ${parts.length})`);
	}
	const map = {};
	for (const part of parts) {
		const eq = part.indexOf('=');
		if (eq <= 0) {
			throw new StateValidationError(`Invalid lock sentinel token "${part}"`);
		}
		const key = part.slice(0, eq);
		const value = part.slice(eq + 1);
		if (Object.prototype.hasOwnProperty.call(map, key)) {
			throw new StateValidationError(`Duplicate lock sentinel key "${key}"`);
		}
		map[key] = value;
	}
	if (!/^\d+$/.test(map.pid ?? '')) {
		throw new StateValidationError('Lock sentinel pid must be a positive integer');
	}
	const pid = Number(map.pid);
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		throw new StateValidationError('Lock sentinel pid must be a positive safe integer');
	}
	if (!LOCK_PHASES.has(map.phase)) {
		throw new StateValidationError(`Lock sentinel phase "${map.phase}" is invalid`);
	}
	if (!LOCK_NONCE_RE.test(map.nonce ?? '')) {
		throw new StateValidationError('Lock sentinel nonce must be 32 lowercase hex characters');
	}
	if (!map.startedAt || !Number.isFinite(Date.parse(map.startedAt))) {
		throw new StateValidationError('Lock sentinel startedAt must be a valid ISO-8601 timestamp');
	}
	return {
		pid,
		phase: map.phase,
		nonce: map.nonce,
		startedAt: map.startedAt,
	};
}

export function readLockSentinelWithIdentity(lockPath) {
	try {
		lstatSync(lockPath);
	} catch (err) {
		if (err?.code === 'ENOENT') return null;
		throw err;
	}
	assertOwnerOnlyFile(lockPath);
	let fd;
	try {
		fd = openSync(lockPath, 'r');
		const st = fstatSync(fd);
		const text = readFileSync(fd, 'utf8');
		return {
			lock: parseLockSentinel(text),
			dev: st.dev,
			ino: st.ino,
		};
	} catch (err) {
		if (err?.code === 'ENOENT') return null;
		throw err;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch (_err) {
				void _err;
			}
		}
	}
}

export function readLockSentinel(lockPath) {
	const res = readLockSentinelWithIdentity(lockPath);
	return res ? res.lock : null;
}

export function acquireStartLock(
	lockPath,
	{
		pid = process.pid,
		nonce = randomBytes(16).toString('hex'),
		startedAt = new Date().toISOString(),
		linkSyncImpl = undefined,
	} = {},
) {
	const line = formatLockSentinel({pid, phase: 'starting', nonce, startedAt});
	const res = createLockFileAtomic(lockPath, line, linkSyncImpl ? {linkSyncImpl} : {});
	if (!res.acquired) {
		return {acquired: false, lock: null};
	}
	return {
		acquired: true,
		lock: {pid, phase: 'starting', nonce, startedAt},
		dev: res.dev,
		ino: res.ino,
		usedFallback: res.usedFallback,
	};
}

export function handoffLockToServing(
	lockPath,
	{pid = process.pid, nonce, startedAt = new Date().toISOString()},
) {
	const line = formatLockSentinel({pid, phase: 'serving', nonce, startedAt});
	const current = readLockSentinelWithIdentity(lockPath);
	if (!current) {
		throw new StateValidationError('Startup lock cursor-proxy.lock is missing; refusing to hand off to serving');
	}
	if (current.lock.phase !== 'starting') {
		throw new StateValidationError(
			`Startup lock cursor-proxy.lock must be in "starting" phase for handoff (got "${current.lock.phase}")`,
		);
	}
	if (current.lock.nonce !== nonce) {
		throw new StateValidationError('Startup lock nonce mismatch; refusing to hand off cursor-proxy.lock');
	}

	const dir = dirname(lockPath);
	assertSafeParentDir(dir);
	const tmp = makeCursorTempPath(dir);
	let fd;
	try {
		fd = openSync(tmp, 'wx', 0o600);
		const buf = Buffer.from(line, 'utf8');
		for (let off = 0; off < buf.length; ) {
			off += writeSync(fd, buf, off, buf.length - off);
		}
		if (process.platform !== 'win32') {
			try {
				fchmodSync(fd, 0o600);
			} catch (_err) {
				void _err;
			}
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		if (process.platform !== 'win32') {
			chmodSync(tmp, 0o600);
		}

		const check = readLockSentinelWithIdentity(lockPath);
		if (!check || check.dev !== current.dev || check.ino !== current.ino || check.lock.nonce !== nonce) {
			throw new StateValidationError('Startup lock ownership changed during handoff; refusing to overwrite cursor-proxy.lock');
		}

		renameSync(tmp, lockPath);
		fsyncDirBestEffort(dir);
		return {pid, phase: 'serving', nonce, startedAt};
	} catch (err) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch (_err) {
				void _err;
			}
		}
		try {
			rmSync(tmp, {force: true});
		} catch (_err) {
			void _err;
		}
		throw err;
	}
}

export function releaseLockIfOwned(
	lockPath,
	{
		pid = null,
		nonce = null,
		expectedDev = null,
		expectedIno = null,
		onBeforeRename = null,
		linkSyncImpl = undefined,
	} = {},
) {
	const opts = {
		expectedNonce: nonce,
		expectedPid: pid,
		expectedDev,
		expectedIno,
		parseLock: parseLockSentinel,
		onBeforeRename,
	};
	if (linkSyncImpl) opts.linkSyncImpl = linkSyncImpl;
	return releaseLockFileAtomic(lockPath, opts);
}

function tryReleaseMalformedLockIfAged(lockPath) {
	let st;
	try {
		st = lstatSync(lockPath);
	} catch {
		return false;
	}
	if (st.isSymbolicLink() || !st.isFile()) return false;
	if (Date.now() - st.mtimeMs < MIN_MALFORMED_LOCK_AGE_MS) {
		return false;
	}
	return releaseLockFileAtomic(lockPath, {
		expectedDev: st.dev,
		expectedIno: st.ino,
		parseLock: parseLockSentinel,
		allowMalformedOlderThanMs: MIN_MALFORMED_LOCK_AGE_MS,
	});
}


export function isProcessAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === 'EPERM';
	}
}

export function getProcessInfo(pid, {platform = process.platform} = {}) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	if (platform === 'win32') return null;
	try {
		const out = execFileSync('ps', ['-p', String(pid), '-o', 'uid=,command='], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 2_000,
		}).trim();
		if (!out) return null;
		const match = /^(\d+)\s+(.+)$/.exec(out);
		if (!match) return null;
		return {
			uid: Number(match[1]),
			command: match[2].trim(),
		};
	} catch {
		return null;
	}
}

function safeRealpath(p) {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

function commandHasExactPath(cmd, candidatePath) {
	if (!candidatePath) return false;
	const escaped = candidatePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const re = new RegExp(`(?:^|[\\s"'])${escaped}(?=$|[\\s"'])`);
	return re.test(cmd);
}

export function isCursorProxyProcess(
	pid,
	{
		expectedScriptPath = null,
		requireServe = false,
		expectedNonce = null,
		requireNonce = false,
		platform = process.platform,
		getProcessInfoImpl = getProcessInfo,
		isProcessAliveImpl = isProcessAlive,
	} = {},
) {
	if (!isProcessAliveImpl(pid)) return false;
	if (typeof expectedScriptPath !== 'string' || expectedScriptPath.trim().length === 0) return false;
	const info = getProcessInfoImpl(pid, {platform});
	if (!info) return false;
	if (platform !== 'win32' && typeof process.getuid === 'function' && info.uid !== process.getuid()) {
		return false;
	}
	const cmd = info.command;
	const hasNode = /(?:^|\/|\\)node(?:\.exe)?(?:\s|$)/i.test(cmd);
	if (!hasNode) return false;

	const realExpected = safeRealpath(expectedScriptPath);
	const matchesScript =
		commandHasExactPath(cmd, realExpected) ||
		(expectedScriptPath !== realExpected &&
			safeRealpath(expectedScriptPath) === realExpected &&
			commandHasExactPath(cmd, expectedScriptPath));
	if (!matchesScript) return false;

	if (requireServe) {
		if (!/(?:^|\s)--serve(?:\s|$)/.test(cmd)) return false;
	} else if (!/(?:^|\s)(?:--serve|--ensure)(?:\s|$)/.test(cmd)) {
		return false;
	}

	const nonceMatch = /(?:^|\s)--lock-nonce\s+([0-9a-f]{32})(?:\s|$)/.exec(cmd);
	if (requireNonce) {
		if (!expectedNonce || !LOCK_NONCE_RE.test(expectedNonce)) return false;
		if (!nonceMatch || nonceMatch[1] !== expectedNonce) return false;
	} else if (expectedNonce && LOCK_NONCE_RE.test(expectedNonce) && nonceMatch) {
		if (nonceMatch[1] !== expectedNonce) return false;
	}

	return true;
}

function findCursorServePidsByNonce(expectedScriptPath, nonce, {platform = process.platform} = {}) {
	if (platform === 'win32' || !expectedScriptPath || !nonce || !LOCK_NONCE_RE.test(nonce)) return [];
	const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
	const realExpected = safeRealpath(expectedScriptPath);
	try {
		const out = execFileSync('ps', ['-eo', 'pid=,uid=,command='], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 2_000,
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
			if (!/(?:^|\/|\\)node(?:\.exe)?(?:\s|$)/i.test(cmd)) continue;
			if (
				!commandHasExactPath(cmd, realExpected) &&
				!(expectedScriptPath !== realExpected && commandHasExactPath(cmd, expectedScriptPath))
			) {
				continue;
			}
			if (!/(?:^|\s)--serve(?:\s|$)/.test(cmd)) continue;
			const nonceMatch = /(?:^|\s)--lock-nonce\s+([0-9a-f]{32})(?:\s|$)/.exec(cmd);
			if (nonceMatch && nonceMatch[1] === nonce) {
				pids.push(pid);
			}
		}
		return pids;
	} catch {
		return [];
	}
}


export function assertPortMatchesProviders(home, port) {
	const {providersJson, proxyJson} = getStatePaths(home);
	if (!existsSync(providersJson)) return;
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(providersJson, 'utf8'));
	} catch {
		return;
	}
	const baseURL = parsed?.provider?.cursor?.baseURL;
	if (typeof baseURL !== 'string' || baseURL.trim().length === 0) return;

	let url;
	try {
		url = new URL(baseURL);
	} catch {
		throw new StateValidationError(
			`Configuration error: provider.cursor.baseURL ("${baseURL}") in ${providersJson} is invalid; align port (${port}) in ${proxyJson} and provider.cursor.baseURL in ${providersJson}, then retry.`,
		);
	}
	const host = url.hostname.toLowerCase();
	const urlPort = url.port ? Number(url.port) : url.protocol === 'http:' ? 80 : 443;
	if (url.protocol !== 'http:' || (host !== '127.0.0.1' && host !== 'localhost') || urlPort !== port) {
		throw new StateValidationError(
			`Configuration error: port (${port}) in ${proxyJson} conflicts with provider.cursor.baseURL (${baseURL}) in ${providersJson}; align port in ${proxyJson} and provider.cursor.baseURL in ${providersJson}, then retry.`,
		);
	}
}

function readOrInitializeProxyState(home) {
	const {proxyJson} = getStatePaths(home);
	const existing = readProxyState(home);
	if (existing) return existing;

	mkdirSync(dirname(proxyJson), {recursive: true, mode: 0o700});
	const initial = parseProxyState({
		schemaVersion: 1,
		port: DEFAULT_PORT,
		pid: null,
		secret: generateLocalSecret(),
		startedAt: null,
		idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
	});
	const serialized = `${JSON.stringify(initial, null, 2)}\n`;
	let fd;
	try {
		fd = openSync(proxyJson, 'wx', 0o600);
		const buf = Buffer.from(serialized, 'utf8');
		for (let off = 0; off < buf.length; ) {
			off += writeSync(fd, buf, off, buf.length - off);
		}
		try {
			fchmodSync(fd, 0o600);
		} catch (_err) {
			void _err;
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		chmodSync(proxyJson, 0o600);
		return initial;
	} catch (err) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch (_err) {
				void _err;
			}
		}
		if (err?.code === 'EEXIST') {
			return readProxyState(home);
		}
		throw err;
	}
}

function verifyExistingOwnerOnlyStateFiles(home) {
	const paths = getStatePaths(home);
	for (const p of [paths.proxyJson, paths.authJson, paths.modelsJson, paths.contextLimitsJson, paths.conversationsJson]) {
		if (existsSync(p)) {
			assertOwnerOnlyFile(p);
		}
	}
}


function loopbackJsonRequest({port, secret, method, path, body = undefined, timeoutMs = 1_500}) {
	return new Promise((resolve) => {
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		const headers = {
			host: `127.0.0.1:${port}`,
			authorization: `Bearer ${secret}`,
			accept: 'application/json',
		};
		if (payload !== undefined) {
			headers['content-type'] = 'application/json';
			headers['content-length'] = Buffer.byteLength(payload, 'utf8');
		}

		let settled = false;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			resolve(result);
		};

		const req = http.request(
			{
				hostname: '127.0.0.1',
				port,
				path,
				method,
				headers,
				timeout: timeoutMs,
			},
			(res) => {
				const chunks = [];
				res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
				res.on('end', () => {
					const raw = Buffer.concat(chunks).toString('utf8');
					let json = null;
					try {
						json = JSON.parse(raw);
					} catch {
						json = null;
					}
					finish({
						ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
						status: res.statusCode ?? 0,
						data: json,
						raw,
					});
				});
			},
		);

		req.on('timeout', () => {
			req.destroy();
			finish({ok: false, status: 0, error: 'timeout'});
		});
		req.on('error', (err) => {
			finish({ok: false, status: 0, error: err?.code ?? err?.message ?? 'request_error'});
		});

		if (payload !== undefined) req.write(payload);
		req.end();
	});
}

export async function probeStatus({port, secret, timeoutMs = 1_500}) {
	const res = await loopbackJsonRequest({port, secret, method: 'GET', path: '/control/status', timeoutMs});
	if (res.ok && res.status === 200 && res.data && res.data.ok === true) {
		return {ok: true, status: 200, data: res.data};
	}
	return {ok: false, status: res.status ?? 0, error: res.error ?? 'unhealthy'};
}

export async function requestShutdown({port, secret, mode = 'abort', timeoutMs = 5_000}) {
	return loopbackJsonRequest({
		port,
		secret,
		method: 'POST',
		path: '/control/shutdown',
		body: {mode, timeoutMs},
		timeoutMs: Math.min(timeoutMs, 3_000),
	});
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForProcessExit(pid, timeoutMs, isProcessAliveImpl = isProcessAlive) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return true;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isProcessAliveImpl(pid)) return true;
		await sleep(40);
	}
	return !isProcessAliveImpl(pid);
}


export async function handleEnsure({
	home,
	entrypointPath,
	readinessTimeoutMs = DEFAULT_READINESS_TIMEOUT_MS,
	stdout = process.stdout,
	stderr = process.stderr,
} = {}) {
	if (typeof process.umask === 'function') process.umask(0o077);
	const {proxyLock} = getStatePaths(home);

	let state;
	try {
		reconcileStaleTempFiles(home);
		state = readOrInitializeProxyState(home);
		assertPortMatchesProviders(home, state.port);
		verifyExistingOwnerOnlyStateFiles(home);
	} catch (err) {
		stderr.write(`cursor-proxy --ensure: ${redactSecrets(err?.message ?? String(err), state?.secret ? [state.secret] : [])}\n`);
		return 1;
	}

	const secrets = [state.secret];

	const initialProbe = await probeStatus({port: state.port, secret: state.secret, timeoutMs: 1_000});
	if (initialProbe.ok) {
		stdout.write(`${state.secret}\n`);
		return 0;
	}

	const deadline = Date.now() + readinessTimeoutMs;

	while (Date.now() < deadline) {
		const nonce = randomBytes(16).toString('hex');
		let acquired;
		try {
			acquired = acquireStartLock(proxyLock, {pid: process.pid, nonce});
		} catch (err) {
			stderr.write(`cursor-proxy --ensure: ${redactSecrets(err?.message ?? String(err), secrets)}\n`);
			return 1;
		}

		if (acquired.acquired) {
			const recheck = await probeStatus({port: state.port, secret: state.secret, timeoutMs: 600});
			if (recheck.ok) {
				releaseLockIfOwned(proxyLock, {pid: process.pid, nonce});
				stdout.write(`${state.secret}\n`);
				return 0;
			}

			let spawnedChildPid = null;
			try {
				const child = spawn(
					process.execPath,
					[entrypointPath, '--serve', '--lock-nonce', nonce],
					{
						detached: true,
						stdio: 'ignore',
						env: process.env,
					},
				);
				spawnedChildPid = child.pid ?? null;
				child.unref();
			} catch (err) {
				releaseLockIfOwned(proxyLock, {pid: process.pid, nonce});
				stderr.write(`cursor-proxy --ensure: failed to spawn daemon: ${redactSecrets(err?.message ?? String(err), secrets)}\n`);
				return 1;
			}

			while (Date.now() < deadline) {
				const probe = await probeStatus({port: state.port, secret: state.secret, timeoutMs: 600});
				if (probe.ok) {
					stdout.write(`${state.secret}\n`);
					return 0;
				}
				if (!existsSync(proxyLock)) break;
				await sleep(40);
			}

			if (
				spawnedChildPid &&
				isCursorProxyProcess(spawnedChildPid, {
					expectedScriptPath: entrypointPath,
					requireServe: true,
					expectedNonce: nonce,
					requireNonce: true,
				})
			) {
				try {
					process.kill(spawnedChildPid, 'SIGTERM');
				} catch (_err) {
					void _err;
				}
				await waitForProcessExit(spawnedChildPid, 1_000);
			}
			releaseLockIfOwned(proxyLock, {pid: process.pid, nonce});
			stderr.write(
				`cursor-proxy --ensure: daemon did not become healthy on 127.0.0.1:${state.port} within ${readinessTimeoutMs} ms\n`,
			);
			return 1;
		}

		let existingLockInfo = null;
		try {
			existingLockInfo = readLockSentinelWithIdentity(proxyLock);
		} catch (err) {
			if (err instanceof StateSecurityError) {
				stderr.write(`cursor-proxy --ensure: ${redactSecrets(err.message, secrets)}\n`);
				return 1;
			}
			const probe = await probeStatus({port: state.port, secret: state.secret, timeoutMs: 500});
			if (probe.ok) {
				stdout.write(`${state.secret}\n`);
				return 0;
			}
			if (!tryReleaseMalformedLockIfAged(proxyLock)) {
				await sleep(50);
			}
			continue;
		}

		if (!existingLockInfo) {
			continue;
		}
		const existingLock = existingLockInfo.lock;

		const probe = await probeStatus({port: state.port, secret: state.secret, timeoutMs: 500});
		if (probe.ok) {
			stdout.write(`${state.secret}\n`);
			return 0;
		}

		const isLiveOwner = isCursorProxyProcess(existingLock.pid, {
			expectedScriptPath: entrypointPath,
			requireServe: existingLock.phase === 'serving',
			expectedNonce: existingLock.nonce,
		});

		if (!isLiveOwner) {
			releaseLockIfOwned(proxyLock, {
				nonce: existingLock.nonce,
				expectedDev: existingLockInfo.dev,
				expectedIno: existingLockInfo.ino,
			});
			continue;
		}

		await sleep(50);
	}

	const finalProbe = await probeStatus({port: state.port, secret: state.secret, timeoutMs: 500});
	if (finalProbe.ok) {
		stdout.write(`${state.secret}\n`);
		return 0;
	}

	stderr.write(
		`cursor-proxy --ensure: timed out waiting for Cursor daemon on 127.0.0.1:${state.port} after ${readinessTimeoutMs} ms\n`,
	);
	return 1;
}

export async function handleServe({
	home,
	entrypointPath,
	lockNonce = null,
	stderr = process.stderr,
	exitOnShutdown = true,
} = {}) {
	if (typeof process.umask === 'function') process.umask(0o077);
	const {proxyJson, proxyLock} = getStatePaths(home);

	let state;
	try {
		reconcileStaleTempFiles(home);
		state = readProxyState(home);
		if (!state) {
			throw new StateValidationError(
				`${proxyJson} is missing; run "proflow install --global --mod cursor" or "--ensure" first`,
			);
		}
		assertPortMatchesProviders(home, state.port);
		verifyExistingOwnerOnlyStateFiles(home);
	} catch (err) {
		stderr.write(`cursor-proxy --serve: ${redactSecrets(err?.message ?? String(err))}\n`);
		return 1;
	}

	const secrets = [state.secret];
	let activeNonce = lockNonce;
	let lockOwnedBySelf = false;
	let ownedLockDev = null;
	let ownedLockIno = null;

	try {
		if (activeNonce) {
			if (!LOCK_NONCE_RE.test(activeNonce)) {
				throw new StateValidationError('Invalid --lock-nonce value');
			}
			const existingInfo = readLockSentinelWithIdentity(proxyLock);
			if (!existingInfo) {
				throw new StateValidationError('Startup lock cursor-proxy.lock is missing; refusing to serve without matching starting lock');
			}
			if (existingInfo.lock.phase !== 'starting') {
				throw new StateValidationError(
					`Startup lock phase must be "starting" (got "${existingInfo.lock.phase}"); refusing to serve`,
				);
			}
			if (existingInfo.lock.nonce !== activeNonce) {
				throw new StateValidationError('Startup lock nonce mismatch; another starter owns cursor-proxy.lock');
			}
			lockOwnedBySelf = true;
			ownedLockDev = existingInfo.dev;
			ownedLockIno = existingInfo.ino;
		} else {
			activeNonce = randomBytes(16).toString('hex');
			for (let attempt = 0; attempt < 3; attempt += 1) {
				const acq = acquireStartLock(proxyLock, {pid: process.pid, nonce: activeNonce});
				if (acq.acquired) {
					const info = readLockSentinelWithIdentity(proxyLock);
					lockOwnedBySelf = true;
					ownedLockDev = info?.dev ?? null;
					ownedLockIno = info?.ino ?? null;
					break;
				}
				let existingInfo;
				try {
					existingInfo = readLockSentinelWithIdentity(proxyLock);
				} catch (readErr) {
					if (readErr instanceof StateSecurityError) throw readErr;
					if (tryReleaseMalformedLockIfAged(proxyLock)) continue;
					await sleep(50);
					continue;
				}
				if (!existingInfo) continue;
				const existing = existingInfo.lock;
				const live = isCursorProxyProcess(existing.pid, {
					expectedScriptPath: entrypointPath,
					requireServe: existing.phase === 'serving',
					expectedNonce: existing.nonce,
				});
				if (!live) {
					releaseLockIfOwned(proxyLock, {
						nonce: existing.nonce,
						expectedDev: existingInfo.dev,
						expectedIno: existingInfo.ino,
					});
					continue;
				}
				throw new StateValidationError(`Another Cursor daemon (pid ${existing.pid}) already owns ${proxyLock}`);
			}
			if (!lockOwnedBySelf) {
				throw new StateValidationError(`Unable to acquire startup lock ${proxyLock}`);
			}
		}
	} catch (err) {
		stderr.write(`cursor-proxy --serve: ${redactSecrets(err?.message ?? String(err), secrets)}\n`);
		return 1;
	}

	const authService = createAuthService({home});
	const catalogService = createCatalogService({home, authService});
	authService.setOnLogout(() => catalogService.clearForLogout());

	let shuttingDown = false;
	let resolveStopped;
	const stoppedPromise = new Promise((resolve) => {
		resolveStopped = resolve;
	});

	let srv = null;

	const persistStoppedStateAndCleanup = () => {
		try {
			let base = state;
			try {
				const disk = readProxyState(home);
				if (disk) base = disk;
			} catch (_err) {
				void _err;
			}
			writeProxyState(home, {
				...base,
				schemaVersion: 1,
				port: base.port,
				pid: null,
				secret: base.secret,
				startedAt: null,
				idleTimeoutMs: base.idleTimeoutMs,
			});
		} catch (err) {
			stderr.write(`cursor-proxy --serve: failed to write stopped state: ${redactSecrets(err?.message ?? String(err), secrets)}\n`);
		}
		if (lockOwnedBySelf) {
			releaseLockIfOwned(proxyLock, {
				pid: process.pid,
				nonce: activeNonce,
				expectedDev: ownedLockDev,
				expectedIno: ownedLockIno,
			});
		}
	};

	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		process.off('SIGINT', onSignal);
		process.off('SIGTERM', onSignal);
		try {
			await authService.abortAll?.();
		} catch (_err) {
			void _err;
		}
		try {
			await catalogService.abortAll?.();
		} catch (_err) {
			void _err;
		}
		try {
			if (srv) await srv.close();
		} catch (_err) {
			void _err;
		}
		persistStoppedStateAndCleanup();
		resolveStopped(0);
		if (exitOnShutdown) {
			process.exit(0);
		}
	};

	const onSignal = () => {
		shutdown().catch(() => {
			if (exitOnShutdown) process.exit(0);
		});
	};

	srv = createLoopbackServer({
		home,
		secret: state.secret,
		idleTimeoutMs: state.idleTimeoutMs,
		authService,
		catalogService,
		onShutdown: () => {
			shutdown().catch(() => undefined);
		},
		onIdleShutdown: () => {
			shutdown().catch(() => undefined);
		},
	});

	try {
		await srv.listen(state.port);
		const startedAt = new Date().toISOString();
		handoffLockToServing(proxyLock, {
			pid: process.pid,
			nonce: activeNonce,
			startedAt,
		});
		const servedLockInfo = readLockSentinelWithIdentity(proxyLock);
		ownedLockDev = servedLockInfo?.dev ?? null;
		ownedLockIno = servedLockInfo?.ino ?? null;
		lockOwnedBySelf = true;
		writeProxyState(home, {
			...state,
			schemaVersion: 1,
			port: state.port,
			pid: process.pid,
			secret: state.secret,
			startedAt,
			idleTimeoutMs: state.idleTimeoutMs,
		});
	} catch (err) {
		if (srv) {
			await srv.close().catch(() => undefined);
		}
		if (lockOwnedBySelf) {
			releaseLockIfOwned(proxyLock, {
				pid: process.pid,
				nonce: activeNonce,
				expectedDev: ownedLockDev,
				expectedIno: ownedLockIno,
			});
		}
		stderr.write(`cursor-proxy --serve: startup failed: ${redactSecrets(err?.message ?? String(err), secrets)}\n`);
		return 1;
	}

	process.on('SIGINT', onSignal);
	process.on('SIGTERM', onSignal);

	return stoppedPromise;
}

export async function handleStatus({
	home,
	stdout = process.stdout,
	stderr = process.stderr,
} = {}) {
	let state;
	try {
		state = readProxyState(home);
	} catch (err) {
		stderr.write(`cursor-proxy --status: ${redactSecrets(err?.message ?? String(err))}\n`);
		return 1;
	}

	if (!state) {
		stdout.write(`${JSON.stringify({ok: false, running: false})}\n`);
		return 1;
	}

	const probe = await probeStatus({port: state.port, secret: state.secret, timeoutMs: 1_500});
	if (probe.ok) {
		const sanitized = redactSecrets(JSON.stringify(probe.data), [state.secret]);
		stdout.write(`${sanitized}\n`);
		return 0;
	}

	stdout.write(`${JSON.stringify({ok: false, running: false, port: state.port})}\n`);
	return 1;
}

export async function handleStop({
	home,
	entrypointPath,
	stderr = process.stderr,
	platform = process.platform,
	isProcessAliveImpl = isProcessAlive,
	getProcessInfoImpl = getProcessInfo,
	requestShutdownImpl = requestShutdown,
	probeStatusImpl = probeStatus,
	findServePidsByNonceImpl = findCursorServePidsByNonce,
	killImpl = (pid, sig) => process.kill(pid, sig),
} = {}) {
	const {proxyLock} = getStatePaths(home);

	try {
		reconcileStaleTempFiles(home, {isPidAlive: isProcessAliveImpl});
	} catch (_err) {
		void _err;
	}

	async function terminateVerifiedPid(pid, {requireServe, expectedNonce}) {
		if (!pid || pid === process.pid || !isProcessAliveImpl(pid)) return {ok: true};
		if (platform === 'win32') {
			stderr.write(
				`cursor-proxy --stop: HTTP shutdown failed and recorded daemon pid ${pid} is still alive on win32; refusing to clear pid or signal an unverified Windows process. Stop pid ${pid} manually and retry.\n`,
			);
			return {ok: false, reason: 'win32_unverifiable_alive'};
		}
		const verified = isCursorProxyProcess(pid, {
			expectedScriptPath: entrypointPath,
			requireServe,
			expectedNonce,
			platform,
			getProcessInfoImpl,
			isProcessAliveImpl,
		});
		if (!verified) {
			return {ok: true, unverified: true};
		}
		try {
			killImpl(pid, 'SIGTERM');
		} catch (_err) {
			void _err;
		}
		const exitedAfterTerm = await waitForProcessExit(pid, 3_000, isProcessAliveImpl);
		if (
			!exitedAfterTerm &&
			isCursorProxyProcess(pid, {
				expectedScriptPath: entrypointPath,
				requireServe,
				expectedNonce,
				platform,
				getProcessInfoImpl,
				isProcessAliveImpl,
			})
		) {
			try {
				killImpl(pid, 'SIGKILL');
			} catch (_err) {
				void _err;
			}
			const exitedAfterKill = await waitForProcessExit(pid, 1_500, isProcessAliveImpl);
			if (!exitedAfterKill) {
				stderr.write(`cursor-proxy --stop: daemon pid ${pid} failed to exit after SIGKILL\n`);
				return {ok: false, reason: 'sigkill_failed'};
			}
		}
		return {ok: true};
	}

	let state;
	try {
		state = readProxyState(home);
	} catch (err) {
		stderr.write(`cursor-proxy --stop: ${redactSecrets(err?.message ?? String(err))}\n`);
		return 1;
	}

	let initialLockInfo = null;
	if (existsSync(proxyLock)) {
		try {
			initialLockInfo = readLockSentinelWithIdentity(proxyLock);
		} catch {
			initialLockInfo = null;
		}
	}

	if (initialLockInfo?.lock?.phase === 'starting') {
		const startingLock = initialLockInfo.lock;
		releaseLockIfOwned(proxyLock, {
			nonce: startingLock.nonce,
			expectedDev: initialLockInfo.dev,
			expectedIno: initialLockInfo.ino,
		});

		const starterCandidates = new Set();
		if (startingLock.pid && startingLock.pid !== process.pid) {
			starterCandidates.add(startingLock.pid);
		}
		for (const childPid of findServePidsByNonceImpl(entrypointPath, startingLock.nonce, {platform})) {
			starterCandidates.add(childPid);
		}

		for (const pid of starterCandidates) {
			const res = await terminateVerifiedPid(pid, {
				requireServe: false,
				expectedNonce: startingLock.nonce,
			});
			if (!res.ok) return 1;
		}
	}

	if (!state) {
		if (existsSync(proxyLock)) {
			try {
				const lockInfo = readLockSentinelWithIdentity(proxyLock);
				if (
					lockInfo &&
					!isCursorProxyProcess(lockInfo.lock.pid, {
						expectedScriptPath: entrypointPath,
						expectedNonce: lockInfo.lock.nonce,
						platform,
						getProcessInfoImpl,
						isProcessAliveImpl,
					})
				) {
					releaseLockIfOwned(proxyLock, {
						nonce: lockInfo.lock.nonce,
						expectedDev: lockInfo.dev,
						expectedIno: lockInfo.ino,
					});
				}
			} catch (_err) {
				void _err;
			}
		}
		return 0;
	}

	const secrets = [state.secret];

	const shutRes = await requestShutdownImpl({
		port: state.port,
		secret: state.secret,
		mode: 'abort',
		timeoutMs: 5_000,
	});

	let latestState = state;
	try {
		const refreshed = readProxyState(home);
		if (refreshed) latestState = refreshed;
	} catch (_err) {
		void _err;
	}
	let currentLockInfo = null;
	if (existsSync(proxyLock)) {
		try {
			currentLockInfo = readLockSentinelWithIdentity(proxyLock);
		} catch {
			currentLockInfo = null;
		}
	}

	let targetPid = latestState.pid;
	let servingNonce = null;
	if (currentLockInfo?.lock?.phase === 'serving') {
		servingNonce = currentLockInfo.lock.nonce;
		if (!targetPid) targetPid = currentLockInfo.lock.pid;
	}

	if (shutRes.ok && targetPid) {
		await waitForProcessExit(targetPid, 5_000, isProcessAliveImpl);
	}

	if (targetPid && isProcessAliveImpl(targetPid)) {
		const termRes = await terminateVerifiedPid(targetPid, {
			requireServe: true,
			expectedNonce: servingNonce,
		});
		if (!termRes.ok) {
			return 1;
		}
		if (termRes.unverified) {
			const stillUp = await probeStatusImpl({port: latestState.port, secret: latestState.secret, timeoutMs: 500});
			if (stillUp.ok) {
				stderr.write(
					`cursor-proxy --stop: refused to signal unverified pid ${targetPid} while daemon still responds on 127.0.0.1:${latestState.port}\n`,
				);
				return 1;
			}
		}
	}

	try {
		writeProxyState(home, {
			...latestState,
			schemaVersion: 1,
			port: latestState.port,
			pid: null,
			secret: latestState.secret,
			startedAt: null,
			idleTimeoutMs: latestState.idleTimeoutMs,
		});
	} catch (err) {
		stderr.write(`cursor-proxy --stop: failed to persist stopped state: ${redactSecrets(err?.message ?? String(err), secrets)}\n`);
		return 1;
	}

	if (existsSync(proxyLock)) {
		try {
			const lockInfo = readLockSentinelWithIdentity(proxyLock);
			if (!lockInfo) {
			} else if (
				!isCursorProxyProcess(lockInfo.lock.pid, {
					expectedScriptPath: entrypointPath,
					expectedNonce: lockInfo.lock.nonce,
					platform,
					getProcessInfoImpl,
					isProcessAliveImpl,
				})
			) {
				releaseLockIfOwned(proxyLock, {
					nonce: lockInfo.lock.nonce,
					expectedDev: lockInfo.dev,
					expectedIno: lockInfo.ino,
				});
			}
		} catch (err) {
			if (!(err instanceof StateSecurityError)) {
				tryReleaseMalformedLockIfAged(proxyLock);
			}
		}
	}

	return 0;
}


export async function runCli(
	argv = process.argv.slice(2),
	{
		home = undefined,
		entrypointPath,
		stdout = process.stdout,
		stderr = process.stderr,
		exitOnShutdown = true,
	} = {},
) {
	if (!Array.isArray(argv) || argv.length === 0) {
		stderr.write('Usage: cursor-proxy.mjs <--ensure|--serve|--status|--stop>\n');
		return 1;
	}

	if (argv[0] === '--help' || argv[0] === '-h') {
		stderr.write('Usage: cursor-proxy.mjs <--ensure|--serve|--status|--stop>\n');
		return 0;
	}

	const modes = argv.filter((a) => PUBLIC_MODES.has(a));
	if (modes.length !== 1 || !PUBLIC_MODES.has(argv[0])) {
		stderr.write('Usage: cursor-proxy.mjs <--ensure|--serve|--status|--stop>\n');
		return 1;
	}

	const mode = argv[0];
	let lockNonce = null;

	for (let i = 1; i < argv.length; i += 1) {
		if (mode === '--serve' && argv[i] === '--lock-nonce' && i + 1 < argv.length) {
			lockNonce = argv[i + 1];
			i += 1;
			continue;
		}
		stderr.write(`cursor-proxy: unknown or conflicting option "${redactSecrets(argv[i])}" for ${mode}\n`);
		stderr.write('Usage: cursor-proxy.mjs <--ensure|--serve|--status|--stop>\n');
		return 1;
	}

	if (mode === '--ensure') {
		return handleEnsure({home, entrypointPath, stdout, stderr});
	}
	if (mode === '--serve') {
		return handleServe({home, entrypointPath, lockNonce, stderr, exitOnShutdown});
	}
	if (mode === '--status') {
		return handleStatus({home, stdout, stderr});
	}
	return handleStop({home, entrypointPath, stderr});
}
