
import {execFileSync} from 'node:child_process';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {
	chmodSync,
	closeSync,
	existsSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeSync,
} from 'node:fs';
import {homedir, userInfo} from 'node:os';
import {basename, dirname, join} from 'node:path';

export const DEFAULT_PORT = 41937;
export const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
export const MAX_CONVERSATION_ENTRIES = 512;
export const LOCAL_SECRET_RE = /^[0-9a-f]{64}$/;
export const CURSOR_API_KEY_COMMAND = '!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure';
export const AUTH_METHODS = new Set(['pkce_browser', 'api_key_exchange', 'local_import']);
export const REASONING_EFFORT_ORDER = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const REASONING_EFFORT_SET = new Set(REASONING_EFFORT_ORDER);

export class StateSecurityError extends Error {
	constructor(message, code = 'STATE_SECURITY_ERROR') {
		super(message);
		this.name = 'StateSecurityError';
		this.code = code;
	}
}

export class StateValidationError extends Error {
	constructor(message, code = 'STATE_VALIDATION_ERROR') {
		super(message);
		this.name = 'StateValidationError';
		this.code = code;
	}
}

function isPlainObject(v) {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidIsoTimestamp(v) {
	if (typeof v !== 'string' || v.length < 10) return false;
	return Number.isFinite(Date.parse(v));
}

export function resolveCommandCodeDir(home = process.env.PROFLOW_CURSOR_HOME || homedir()) {
	return join(home, '.commandcode');
}

export function getStatePaths(home = process.env.PROFLOW_CURSOR_HOME || homedir()) {
	const commandcodeDir = resolveCommandCodeDir(home);
	return {
		commandcodeDir,
		proxyJson: join(commandcodeDir, 'cursor-proxy.json'),
		proxyLock: join(commandcodeDir, 'cursor-proxy.lock'),
		authJson: join(commandcodeDir, 'cursor-auth.json'),
		modelsJson: join(commandcodeDir, 'cursor-models.json'),
		contextLimitsJson: join(commandcodeDir, 'cursor-context-limits.json'),
		conversationsJson: join(commandcodeDir, 'cursor-conversations.json'),
		providersJson: join(commandcodeDir, 'providers.json'),
		manifestJson: join(commandcodeDir, 'proflow.manifest.json'),
	};
}


export const MIN_MALFORMED_LOCK_AGE_MS = 2_000;
const FORBIDDEN_UNKNOWN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CURSOR_STALE_TMP_PATTERNS = [
	/^\.cursor-tmp\.(\d+)\.[0-9a-f]{8,32}\.tmp$/,
	/^\.cursor-tmp\.[A-Za-z0-9._-]+\.(\d+)\.[0-9a-f]{8,32}\.tmp$/,
	/^\.cursor-(?:proxy|auth|models|context-limits|conversations)\.(?:json|lock)\.(\d+)\.[0-9a-f]{8,32}\.tmp$/,
	/^(?:cursor-proxy|providers\.json)\.lock\.release\.[0-9a-f]+\.(\d+)\.[0-9a-f]+$/,
];

export function makeCursorTempPath(dir) {
	return join(dir, `.cursor-tmp.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
}

function isPidAliveDefault(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === 'EPERM';
	}
}

export function assertSafeParentDir(dirPath) {
	let st;
	try {
		st = lstatSync(dirPath);
	} catch (err) {
		if (err?.code === 'ENOENT') return null;
		throw err;
	}
	if (st.isSymbolicLink()) {
		throw new StateSecurityError(`${dirPath} must not be a symlink`, 'SYMLINK_NOT_ALLOWED');
	}
	if (!st.isDirectory()) {
		throw new StateSecurityError(`${dirPath} must be a directory`, 'NOT_A_DIRECTORY');
	}
	return st;
}

export function applyWindowsOwnerOnlyAcl(
	filePath,
	{
		execIcacls = (args) =>
			execFileSync('icacls', args, {
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 5_000,
			}),
		username,
		userDomain,
	} = {},
) {
	const remediation = `restrict Windows ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r *S-1-5-18:(F) "%USERNAME%:(F)"), then retry`;
	let rawUsername = username ?? process.env.USERNAME ?? '';
	if (!rawUsername) {
		try {
			rawUsername = userInfo().username ?? '';
		} catch {
			rawUsername = '';
		}
	}
	const trimmedUser = String(rawUsername).trim();
	if (!trimmedUser) {
		throw new StateSecurityError(
			`${filePath} cannot apply owner-only Windows ACL (current user unknown); ${remediation}`,
			'UNSAFE_PERMISSIONS',
		);
	}
	const trimmedDomain = String(userDomain ?? process.env.USERDOMAIN ?? '').trim();
	const userPrincipal =
		trimmedDomain && !trimmedUser.includes('\\') ? `${trimmedDomain}\\${trimmedUser}` : trimmedUser;
	const args = [filePath, '/inheritance:r', '/grant:r', '*S-1-5-18:(F)', `${userPrincipal}:(F)`];
	try {
		execIcacls(args);
	} catch (err) {
		if (err instanceof StateSecurityError) throw err;
		throw new StateSecurityError(
			`${filePath} failed to apply owner-only Windows ACL via icacls; ${remediation}`,
			'UNSAFE_PERMISSIONS',
		);
	}
}

export function defaultCheckWindowsAcl(filePath, {runIcacls, username, userDomain} = {}) {
	const remediation = `restrict Windows ACLs to the current user only (e.g. icacls "${filePath}" /inheritance:r /grant:r *S-1-5-18:(F) "%USERNAME%:(F)"), then retry`;
	let out;
	try {
		out =
			typeof runIcacls === 'function'
				? runIcacls(filePath)
				: execFileSync('icacls', [filePath], {
						encoding: 'utf8',
						stdio: ['ignore', 'pipe', 'ignore'],
						timeout: 2_000,
					});
	} catch {
		throw new StateSecurityError(
			`${filePath} cannot be verified as owner-only on Windows (icacls unavailable); ${remediation}`,
			'UNSAFE_PERMISSIONS',
		);
	}
	const lines = String(out ?? '')
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !/^Successfully processed/i.test(l));
	if (lines.length === 0) {
		throw new StateSecurityError(
			`${filePath} Windows ACL verification returned no entries; ${remediation}`,
			'UNSAFE_PERMISSIONS',
		);
	}
	let rawUsername = username ?? process.env.USERNAME ?? '';
	if (!rawUsername) {
		try {
			rawUsername = userInfo().username ?? '';
		} catch {
			rawUsername = '';
		}
	}
	const normalizedUsername = String(rawUsername).trim().toLowerCase();
	const normalizedDomain = String(userDomain ?? process.env.USERDOMAIN ?? '').trim().toLowerCase();
	if (!normalizedUsername) {
		throw new StateSecurityError(
			`${filePath} cannot be verified as owner-only on Windows (current user unknown); ${remediation}`,
			'UNSAFE_PERMISSIONS',
		);
	}
	const allowedPrincipals = new Set([
		'nt authority\\system',
		normalizedUsername,
		...(normalizedDomain ? [`${normalizedDomain}\\${normalizedUsername}`] : []),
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
			throw new StateSecurityError(
				`${filePath} has unsafe Windows ACL granting access to "${principal}"; ${remediation}`,
				'UNSAFE_PERMISSIONS',
			);
		}
	}
	if (parsedEntries === 0) {
		throw new StateSecurityError(
			`${filePath} Windows ACL verification returned no parseable ACL entries; ${remediation}`,
			'UNSAFE_PERMISSIONS',
		);
	}
}

export function assertOwnerOnlyFile(filePath, opts = {}) {
	const platform = opts?.platform ?? process.platform;
	const hasCheckWindowsAcl = Object.prototype.hasOwnProperty.call(opts ?? {}, 'checkWindowsAcl');
	const checkWindowsAcl = hasCheckWindowsAcl ? opts.checkWindowsAcl : defaultCheckWindowsAcl;

	assertSafeParentDir(dirname(filePath));
	const st = lstatSync(filePath);
	if (st.isSymbolicLink()) {
		throw new StateSecurityError(`${filePath} must not be a symlink`, 'SYMLINK_NOT_ALLOWED');
	}
	if (!st.isFile()) {
		throw new StateSecurityError(`${filePath} must be a regular file`, 'NOT_REGULAR_FILE');
	}
	if (platform === 'win32') {
		if (typeof checkWindowsAcl !== 'function') {
			throw new StateSecurityError(
				`${filePath} cannot be verified as owner-only on Windows; restrict ACLs to the current user only, then retry`,
				'UNSAFE_PERMISSIONS',
			);
		}
		checkWindowsAcl(filePath, opts);
		return st;
	}
	if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
		throw new StateSecurityError(
			`${filePath} is not owned by the current user; fix ownership and set owner-only access with chmod 600 ${filePath}, then retry`,
			'UNSAFE_OWNER',
		);
	}
	const perms = st.mode & 0o777;
	if (perms !== 0o600) {
		throw new StateSecurityError(
			`${filePath} has unsafe permissions (mode 0${perms.toString(8)}); set owner-only access with chmod 600 ${filePath}, then retry`,
			'UNSAFE_PERMISSIONS',
		);
	}
	return st;
}

export function fsyncDirBestEffort(dir) {
	if (process.platform === 'win32') return;
	let dirFd;
	try {
		dirFd = openSync(dir, 'r');
		fsyncSync(dirFd);
	} catch {
		// Best-effort: some filesystems do not support fsync on directory fds.
	} finally {
		if (dirFd !== undefined) {
			try {
				closeSync(dirFd);
			} catch (_err) {
				void _err;
			}
		}
	}
}

export function writeFileAtomic(dest, data, mode = 0o600, opts = {}) {
	const platform = opts?.platform ?? process.platform;
	const hasApplyWindowsAcl = Object.prototype.hasOwnProperty.call(opts ?? {}, 'applyWindowsAcl');
	const hasCheckWindowsAcl = Object.prototype.hasOwnProperty.call(opts ?? {}, 'checkWindowsAcl');
	const useWindowsAcl = mode === 0o600 && (platform === 'win32' || hasApplyWindowsAcl || hasCheckWindowsAcl);

	const dir = dirname(dest);
	assertSafeParentDir(dir);
	mkdirSync(dir, {recursive: true, mode: 0o700});
	assertSafeParentDir(dir);
	try {
		const dstSt = lstatSync(dest);
		if (dstSt.isSymbolicLink()) {
			throw new StateSecurityError(`${dest} must not be a symlink`, 'SYMLINK_NOT_ALLOWED');
		}
	} catch (err) {
		if (err instanceof StateSecurityError) throw err;
		if (err?.code !== 'ENOENT') throw err;
	}
	const tmp = makeCursorTempPath(dir);
	let fd;
	try {
		fd = openSync(tmp, 'wx', mode);
		const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
		for (let off = 0; off < buf.length; ) {
			off += writeSync(fd, buf, off, buf.length - off);
		}
		if (process.platform !== 'win32') {
			try {
				fchmodSync(fd, mode);
			} catch (err) {
				if (err?.code !== 'ENOTSUP' && err?.code !== 'ENOSYS') {
					throw err;
				}
			}
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		if (process.platform !== 'win32') {
			chmodSync(tmp, mode);
		}
		if (useWindowsAcl) {
			const applyAcl = hasApplyWindowsAcl ? opts.applyWindowsAcl : applyWindowsOwnerOnlyAcl;
			if (typeof applyAcl !== 'function') {
				throw new StateSecurityError(
					`${tmp} cannot apply owner-only Windows ACL; restrict Windows ACLs to the current user only, then retry`,
					'UNSAFE_PERMISSIONS',
				);
			}
			applyAcl(tmp, opts);
		}
		renameSync(tmp, dest);
		fsyncDirBestEffort(dir);
		if (useWindowsAcl) {
			assertOwnerOnlyFile(dest, {...opts, platform: 'win32'});
		} else if (mode === 0o600) {
			assertOwnerOnlyFile(dest, {...opts, platform});
		}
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

export const atomicWriteText = writeFileAtomic;

export function writeJsonAtomic(dest, obj, mode = 0o600, opts = {}) {
	writeFileAtomic(dest, `${JSON.stringify(obj, null, 2)}\n`, mode, opts);
}

export const atomicWriteJson = writeJsonAtomic;

export function reconcileStaleTempFiles(home, {isPidAlive = isPidAliveDefault} = {}) {
	const {commandcodeDir} = getStatePaths(home);
	const removed = [];
	if (!existsSync(commandcodeDir)) return removed;
	const dirSt = lstatSync(commandcodeDir);
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return removed;

	for (const name of readdirSync(commandcodeDir)) {
		let matched = false;
		let embeddedPid = null;
		for (const re of CURSOR_STALE_TMP_PATTERNS) {
			const m = re.exec(name);
			if (m) {
				matched = true;
				if (m[1]) {
					const parsed = Number(m[1]);
					if (Number.isSafeInteger(parsed) && parsed > 0) embeddedPid = parsed;
				}
				break;
			}
		}
		if (!matched || embeddedPid === null) continue;
		if (isPidAlive(embeddedPid)) {
			continue;
		}
		const fullPath = join(commandcodeDir, name);
		try {
			const st = lstatSync(fullPath);
			if (st.isSymbolicLink() || !st.isFile()) continue;
			rmSync(fullPath, {force: true});
			removed.push(fullPath);
		} catch (_err) {
			void _err;
		}
	}
	return removed;
}

const LINK_FALLBACK_ERRNOS = new Set(['EXDEV', 'EPERM', 'ENOTSUP']);

export function createLockFileAtomic(lockPath, content, {linkSyncImpl = linkSync} = {}) {
	const dir = dirname(lockPath);
	assertSafeParentDir(dir);
	mkdirSync(dir, {recursive: true, mode: 0o700});
	assertSafeParentDir(dir);

	const buf = Buffer.from(String(content), 'utf8');
	const tmpLock = makeCursorTempPath(dir);
	let fd;
	let tmpStat;
	try {
		fd = openSync(tmpLock, 'wx', 0o600);
		for (let off = 0; off < buf.length; ) {
			off += writeSync(fd, buf, off, buf.length - off);
		}
		if (process.platform !== 'win32') {
			try {
				fchmodSync(fd, 0o600);
			} catch (err) {
				if (err?.code !== 'ENOTSUP' && err?.code !== 'ENOSYS') {
					throw err;
				}
			}
		}
		fsyncSync(fd);
		tmpStat = fstatSync(fd);
		closeSync(fd);
		fd = undefined;
		if (process.platform !== 'win32') {
			chmodSync(tmpLock, 0o600);
		}
	} catch (err) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch (_err) {
				void _err;
			}
		}
		try {
			rmSync(tmpLock, {force: true});
		} catch (_err) {
			void _err;
		}
		throw err;
	}

	try {
		linkSyncImpl(tmpLock, lockPath);
		try {
			unlinkSync(tmpLock);
		} catch (_err) {
			void _err;
		}
		fsyncDirBestEffort(dir);
		return {acquired: true, dev: tmpStat.dev, ino: tmpStat.ino, usedFallback: false};
	} catch (err) {
		try {
			rmSync(tmpLock, {force: true});
		} catch (_err) {
			void _err;
		}
		if (err?.code === 'EEXIST') {
			return {acquired: false, dev: null, ino: null, usedFallback: false};
		}
		if (!LINK_FALLBACK_ERRNOS.has(err?.code)) {
			throw err;
		}
	}

	// Fallback for filesystems that disallow hard links (EXDEV / EPERM / ENOTSUP)
	let fbFd;
	try {
		fbFd = openSync(lockPath, 'wx', 0o600);
		for (let off = 0; off < buf.length; ) {
			off += writeSync(fbFd, buf, off, buf.length - off);
		}
		if (process.platform !== 'win32') {
			try {
				fchmodSync(fbFd, 0o600);
			} catch (_err) {
				void _err;
			}
		}
		fsyncSync(fbFd);
		const fbStat = fstatSync(fbFd);
		closeSync(fbFd);
		fbFd = undefined;
		if (process.platform !== 'win32') {
			chmodSync(lockPath, 0o600);
		}
		fsyncDirBestEffort(dir);
		return {acquired: true, dev: fbStat.dev, ino: fbStat.ino, usedFallback: true};
	} catch (err) {
		if (fbFd !== undefined) {
			try {
				closeSync(fbFd);
			} catch (_err) {
				void _err;
			}
		}
		if (err?.code === 'EEXIST') {
			return {acquired: false, dev: null, ino: null, usedFallback: true};
		}
		throw err;
	}
}

function readRegularFileWithIdentity(filePath) {
	const st = lstatSync(filePath);
	if (st.isSymbolicLink() || !st.isFile()) return null;
	let fd;
	try {
		fd = openSync(filePath, 'r');
		const fst = fstatSync(fd);
		if (fst.dev !== st.dev || fst.ino !== st.ino) return null;
		const text = readFileSync(fd, 'utf8');
		return {st: fst, text};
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

function restoreLockPath(privatePath, lockPath, linkSyncImpl) {
	let restoredByRename = false;
	try {
		linkSyncImpl(privatePath, lockPath);
	} catch (err) {
		if (err?.code !== 'EEXIST' && LINK_FALLBACK_ERRNOS.has(err?.code) && !existsSync(lockPath)) {
			try {
				renameSync(privatePath, lockPath);
				restoredByRename = true;
			} catch (_err) {
				void _err;
			}
		}
	}
	if (!restoredByRename) {
		try {
			unlinkSync(privatePath);
		} catch (_err) {
			void _err;
		}
	}
	fsyncDirBestEffort(dirname(lockPath));
}

export function releaseLockFileAtomic(
	lockPath,
	{
		expectedNonce = null,
		expectedPid = null,
		expectedDev = null,
		expectedIno = null,
		parseLock = null,
		allowMalformedOlderThanMs = null,
		onBeforeRename = null,
		linkSyncImpl = linkSync,
	} = {},
) {
	const parseSafe = (raw) => {
		if (typeof parseLock !== 'function') return null;
		try {
			return parseLock(raw);
		} catch {
			return null;
		}
	};

	const matchesTarget = (st, parsed) => {
		if (expectedDev !== null && st.dev !== expectedDev) return false;
		if (expectedIno !== null && st.ino !== expectedIno) return false;
		if (parsed) {
			const nonceMatches = typeof expectedNonce === 'string' && parsed.nonce === expectedNonce;
			const pidMatches = typeof expectedPid === 'number' && parsed.pid === expectedPid;
			return nonceMatches || (expectedNonce === null && pidMatches);
		}
		return (
			allowMalformedOlderThanMs !== null &&
			expectedNonce === null &&
			expectedPid === null &&
			Date.now() - st.mtimeMs >= allowMalformedOlderThanMs
		);
	};

	let initial;
	try {
		initial = readRegularFileWithIdentity(lockPath);
	} catch (err) {
		if (err?.code === 'ENOENT') return false;
		return false;
	}
	if (!initial) return false;

	const initialParsed = parseSafe(initial.text);
	if (!matchesTarget(initial.st, initialParsed)) {
		return false;
	}

	const verifiedDev = expectedDev ?? initial.st.dev;
	const verifiedIno = expectedIno ?? initial.st.ino;
	const verifiedNonce = expectedNonce ?? initialParsed?.nonce ?? null;

	if (typeof onBeforeRename === 'function') {
		onBeforeRename({lockPath, dev: verifiedDev, ino: verifiedIno, nonce: verifiedNonce});
	}

	const dir = dirname(lockPath);
	const nonceTag =
		typeof verifiedNonce === 'string' && /^[0-9a-f]{32}$/.test(verifiedNonce)
			? verifiedNonce
			: randomBytes(16).toString('hex');
	const privatePath = join(dir, `${basename(lockPath)}.release.${nonceTag}.${process.pid}.${randomBytes(4).toString('hex')}`);

	try {
		renameSync(lockPath, privatePath);
	} catch {
		return false;
	}

	try {
		const moved = readRegularFileWithIdentity(privatePath);
		if (!moved) {
			restoreLockPath(privatePath, lockPath, linkSyncImpl);
			return false;
		}
		const movedParsed = parseSafe(moved.text);
		const identityStillMatches =
			moved.st.dev === verifiedDev &&
			moved.st.ino === verifiedIno &&
			matchesTarget(moved.st, movedParsed) &&
			(verifiedNonce === null || movedParsed?.nonce === verifiedNonce);

		if (identityStillMatches) {
			unlinkSync(privatePath);
			fsyncDirBestEffort(dir);
			return true;
		}

		restoreLockPath(privatePath, lockPath, linkSyncImpl);
		return false;
	} catch {
		restoreLockPath(privatePath, lockPath, linkSyncImpl);
		return false;
	}
}

function extractUnknownTopLevelFields(raw, knownKeys) {
	const extra = {};
	for (const key of Object.keys(raw)) {
		if (knownKeys.has(key) || FORBIDDEN_UNKNOWN_KEYS.has(key)) continue;
		const val = raw[key];
		if (val === undefined) continue;
		try {
			extra[key] = JSON.parse(JSON.stringify(val));
		} catch {
			throw new StateValidationError(`Unknown field "${key}" must be JSON-serializable`);
		}
	}
	return extra;
}

export function readOwnerOnlyJson(filePath) {
	try {
		lstatSync(filePath);
	} catch (err) {
		if (err?.code === 'ENOENT') return null;
		throw err;
	}
	assertOwnerOnlyFile(filePath);
	const raw = readFileSync(filePath, 'utf8');
	try {
		return JSON.parse(raw);
	} catch (err) {
		throw new StateValidationError(`${filePath} contains malformed JSON: ${err.message}`, 'MALFORMED_JSON');
	}
}

export function removeFileIfExists(filePath) {
	try {
		rmSync(filePath, {force: true});
	} catch (_err) {
		void _err;
	}
}


export function generateLocalSecret() {
	return randomBytes(32).toString('hex');
}

export function isValidLocalSecret(value) {
	return typeof value === 'string' && LOCAL_SECRET_RE.test(value);
}

export function verifyLocalSecret(provided, expected) {
	if (!isValidLocalSecret(provided) || !isValidLocalSecret(expected)) {
		return false;
	}
	const a = Buffer.from(provided, 'hex');
	const b = Buffer.from(expected, 'hex');
	if (a.length !== 32 || b.length !== 32) {
		return false;
	}
	return timingSafeEqual(a, b);
}

export function redactSecrets(input, extraSecrets = []) {
	let text = String(input ?? '');
	for (const s of extraSecrets) {
		if (typeof s === 'string' && s.length > 0 && text.includes(s)) {
			text = text.split(s).join('[REDACTED]');
		}
	}
	text = text.replace(/crsr_[A-Za-z0-9._-]+/g, '[REDACTED_API_KEY]');
	text = text.replace(/session_rt_[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]');
	text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');
	text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
	return text;
}


const PROXY_KNOWN_KEYS = new Set(['schemaVersion', 'port', 'pid', 'secret', 'startedAt', 'idleTimeoutMs']);
const AUTH_KNOWN_KEYS = new Set([
	'schemaVersion',
	'authMethod',
	'accessToken',
	'refreshToken',
	'expiresAt',
	'refreshable',
	'accountId',
	'email',
	'updatedAt',
]);
const MODELS_KNOWN_KEYS = new Set(['schemaVersion', 'accountId', 'fetchedAt', 'models']);
const CONTEXT_LIMITS_KNOWN_KEYS = new Set(['schemaVersion', 'limits']);
const CONVERSATIONS_KNOWN_KEYS = new Set(['schemaVersion', 'maxEntries', 'entries']);

export function parseProxyState(raw) {
	if (!isPlainObject(raw)) {
		throw new StateValidationError('cursor-proxy.json must be a JSON object');
	}
	if (raw.schemaVersion !== 1) {
		throw new StateValidationError(`Unsupported cursor-proxy.json schemaVersion: ${raw.schemaVersion}`);
	}
	if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
		throw new StateValidationError(`cursor-proxy.json port must be an integer in 1..65535 (got ${raw.port})`);
	}
	if (raw.pid !== null && (!Number.isSafeInteger(raw.pid) || raw.pid <= 0)) {
		throw new StateValidationError(`cursor-proxy.json pid must be null or a positive safe integer`);
	}
	if (!isValidLocalSecret(raw.secret)) {
		throw new StateValidationError('cursor-proxy.json secret must be 64 lowercase hexadecimal characters');
	}
	if (raw.startedAt !== null && !isValidIsoTimestamp(raw.startedAt)) {
		throw new StateValidationError('cursor-proxy.json startedAt must be null or a valid ISO timestamp');
	}
	const idleTimeoutMs = raw.idleTimeoutMs === undefined ? DEFAULT_IDLE_TIMEOUT_MS : raw.idleTimeoutMs;
	if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs <= 0) {
		throw new StateValidationError('cursor-proxy.json idleTimeoutMs must be a positive safe integer');
	}
	const extra = extractUnknownTopLevelFields(raw, PROXY_KNOWN_KEYS);
	return {
		...extra,
		schemaVersion: 1,
		port: raw.port,
		pid: raw.pid,
		secret: raw.secret,
		startedAt: raw.startedAt,
		idleTimeoutMs,
	};
}

export function readProxyState(home) {
	const {proxyJson} = getStatePaths(home);
	const raw = readOwnerOnlyJson(proxyJson);
	return raw === null ? null : parseProxyState(raw);
}

export function writeProxyState(home, state, opts) {
	const {proxyJson} = getStatePaths(home);
	const parsed = parseProxyState(state);
	writeJsonAtomic(proxyJson, parsed, 0o600, opts);
	return parsed;
}

export function parseAuthState(raw) {
	if (!isPlainObject(raw)) {
		throw new StateValidationError('cursor-auth.json must be a JSON object');
	}
	if (raw.schemaVersion !== 1) {
		throw new StateValidationError(`Unsupported cursor-auth.json schemaVersion: ${raw.schemaVersion}`);
	}
	if (!AUTH_METHODS.has(raw.authMethod)) {
		throw new StateValidationError(`Unsupported cursor-auth.json authMethod: ${raw.authMethod}`);
	}
	if (typeof raw.accessToken !== 'string') {
		throw new StateValidationError('cursor-auth.json accessToken must be a non-empty string');
	}
	const accessToken = raw.accessToken.trim();
	if (accessToken.length === 0) {
		throw new StateValidationError('cursor-auth.json accessToken must be a non-empty string');
	}
	if (accessToken.toLowerCase().startsWith('crsr_')) {
		throw new StateValidationError('cursor-auth.json must never persist a dashboard crsr_* API key');
	}
	let refreshToken = raw.refreshToken ?? null;
	if (refreshToken !== null) {
		if (typeof refreshToken !== 'string') {
			throw new StateValidationError('cursor-auth.json refreshToken must be null or a non-empty string');
		}
		const trimmedRefresh = refreshToken.trim();
		if (trimmedRefresh.length === 0) {
			throw new StateValidationError('cursor-auth.json refreshToken must be null or a non-empty string');
		}
		if (trimmedRefresh.toLowerCase().startsWith('crsr_')) {
			throw new StateValidationError('cursor-auth.json must never persist a dashboard crsr_* API key as refreshToken');
		}
		if (trimmedRefresh.startsWith('session_rt_')) {
			refreshToken = null;
		} else {
			refreshToken = trimmedRefresh;
		}
	}
	if (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt)) {
		throw new StateValidationError('cursor-auth.json expiresAt must be a finite number');
	}
	if (typeof raw.refreshable !== 'boolean') {
		throw new StateValidationError('cursor-auth.json refreshable must be a boolean');
	}
	const refreshable = refreshToken !== null && raw.refreshable;
	if (raw.accountId !== null && raw.accountId !== undefined && typeof raw.accountId !== 'string') {
		throw new StateValidationError('cursor-auth.json accountId must be a string or null');
	}
	if (raw.email !== null && raw.email !== undefined && typeof raw.email !== 'string') {
		throw new StateValidationError('cursor-auth.json email must be a string or null');
	}
	if (!isValidIsoTimestamp(raw.updatedAt)) {
		throw new StateValidationError('cursor-auth.json updatedAt must be a valid ISO timestamp');
	}
	const extra = extractUnknownTopLevelFields(raw, AUTH_KNOWN_KEYS);
	return {
		...extra,
		schemaVersion: 1,
		authMethod: raw.authMethod,
		accessToken,
		refreshToken,
		expiresAt: raw.expiresAt,
		refreshable,
		accountId: raw.accountId ?? null,
		email: raw.email ?? null,
		updatedAt: raw.updatedAt,
	};
}

export function readAuthState(home) {
	const {authJson} = getStatePaths(home);
	const raw = readOwnerOnlyJson(authJson);
	return raw === null ? null : parseAuthState(raw);
}

export function writeAuthState(home, state, opts) {
	const {authJson} = getStatePaths(home);
	const parsed = parseAuthState(state);
	writeJsonAtomic(authJson, parsed, 0o600, opts);
	return parsed;
}

export function deleteAuthState(home) {
	const {authJson} = getStatePaths(home);
	removeFileIfExists(authJson);
}

export function parseModelsState(raw) {
	if (!isPlainObject(raw)) {
		throw new StateValidationError('cursor-models.json must be a JSON object');
	}
	if (raw.schemaVersion !== 1) {
		throw new StateValidationError(`Unsupported cursor-models.json schemaVersion: ${raw.schemaVersion}`);
	}
	if (raw.accountId !== null && raw.accountId !== undefined && typeof raw.accountId !== 'string') {
		throw new StateValidationError('cursor-models.json accountId must be a string or null');
	}
	if (raw.fetchedAt !== null && raw.fetchedAt !== undefined && !isValidIsoTimestamp(raw.fetchedAt)) {
		throw new StateValidationError('cursor-models.json fetchedAt must be null or a valid ISO timestamp');
	}
	if (!isPlainObject(raw.models)) {
		throw new StateValidationError('cursor-models.json models must be an object');
	}
	const models = {};
	for (const [id, entry] of Object.entries(raw.models)) {
		if (!id || !isPlainObject(entry)) {
			throw new StateValidationError(`Invalid model entry for key "${id}"`);
		}
		if (Array.isArray(entry.reasoningEfforts)) {
			for (const effort of entry.reasoningEfforts) {
				if (!REASONING_EFFORT_SET.has(effort)) {
					throw new StateValidationError(`Invalid reasoningEffort "${effort}" in model "${id}"`);
				}
			}
		}
		models[id] = entry;
	}
	const extra = extractUnknownTopLevelFields(raw, MODELS_KNOWN_KEYS);
	return {
		...extra,
		schemaVersion: 1,
		accountId: raw.accountId ?? null,
		fetchedAt: raw.fetchedAt ?? null,
		models,
	};
}

export function readModelsState(home) {
	const {modelsJson} = getStatePaths(home);
	const raw = readOwnerOnlyJson(modelsJson);
	return raw === null ? null : parseModelsState(raw);
}

export function writeModelsState(home, state) {
	const {modelsJson} = getStatePaths(home);
	const parsed = parseModelsState(state);
	writeJsonAtomic(modelsJson, parsed, 0o600);
	return parsed;
}

export function parseContextLimitsState(raw) {
	if (!isPlainObject(raw)) {
		throw new StateValidationError('cursor-context-limits.json must be a JSON object');
	}
	if (raw.schemaVersion !== 1) {
		throw new StateValidationError(`Unsupported cursor-context-limits.json schemaVersion: ${raw.schemaVersion}`);
	}
	if (!isPlainObject(raw.limits)) {
		throw new StateValidationError('cursor-context-limits.json limits must be an object');
	}
	const limits = {};
	for (const [modelId, entry] of Object.entries(raw.limits)) {
		if (!modelId || !isPlainObject(entry)) {
			throw new StateValidationError(`Invalid context limit entry for "${modelId}"`);
		}
		if (!Number.isSafeInteger(entry.maxTokens) || entry.maxTokens <= 0) {
			throw new StateValidationError(`Context limit maxTokens for "${modelId}" must be a positive safe integer`);
		}
		if (!isValidIsoTimestamp(entry.observedAt)) {
			throw new StateValidationError(`Context limit observedAt for "${modelId}" must be a valid ISO timestamp`);
		}
		limits[modelId] = {
			maxTokens: entry.maxTokens,
			observedAt: entry.observedAt,
		};
	}
	const extra = extractUnknownTopLevelFields(raw, CONTEXT_LIMITS_KNOWN_KEYS);
	return {...extra, schemaVersion: 1, limits};
}

export function readContextLimitsState(home) {
	const {contextLimitsJson} = getStatePaths(home);
	const raw = readOwnerOnlyJson(contextLimitsJson);
	return raw === null ? {schemaVersion: 1, limits: {}} : parseContextLimitsState(raw);
}

export function writeContextLimitsState(home, state) {
	const {contextLimitsJson} = getStatePaths(home);
	const parsed = parseContextLimitsState(state);
	writeJsonAtomic(contextLimitsJson, parsed, 0o600);
	return parsed;
}

export function deleteContextLimitsState(home) {
	const {contextLimitsJson} = getStatePaths(home);
	removeFileIfExists(contextLimitsJson);
}

export function parseConversationsState(raw) {
	if (!isPlainObject(raw)) {
		throw new StateValidationError('cursor-conversations.json must be a JSON object');
	}
	if (raw.schemaVersion !== 1) {
		throw new StateValidationError(`Unsupported cursor-conversations.json schemaVersion: ${raw.schemaVersion}`);
	}
	const maxEntries = raw.maxEntries ?? MAX_CONVERSATION_ENTRIES;
	if (maxEntries !== MAX_CONVERSATION_ENTRIES) {
		throw new StateValidationError(`cursor-conversations.json maxEntries must be ${MAX_CONVERSATION_ENTRIES}`);
	}
	if (!Array.isArray(raw.entries)) {
		throw new StateValidationError('cursor-conversations.json entries must be an array');
	}
	if (raw.entries.length > MAX_CONVERSATION_ENTRIES) {
		throw new StateValidationError(`cursor-conversations.json entries exceeds maxEntries (${MAX_CONVERSATION_ENTRIES})`);
	}
	const seen = new Set();
	const entries = [];
	for (const item of raw.entries) {
		if (!isPlainObject(item)) {
			throw new StateValidationError('cursor-conversations.json entry must be an object');
		}
		if (typeof item.baseConversationKey !== 'string' || item.baseConversationKey.length === 0) {
			throw new StateValidationError('Invalid baseConversationKey in cursor-conversations.json');
		}
		if (seen.has(item.baseConversationKey)) {
			throw new StateValidationError(`Duplicate baseConversationKey "${item.baseConversationKey}"`);
		}
		seen.add(item.baseConversationKey);
		if (typeof item.wireConversationId !== 'string' || item.wireConversationId.length === 0) {
			throw new StateValidationError('Invalid wireConversationId in cursor-conversations.json');
		}
		if (!Number.isInteger(item.rotationCount) || item.rotationCount < 0 || item.rotationCount > 3) {
			throw new StateValidationError('rotationCount must be an integer in 0..3');
		}
		if (typeof item.compactionAttempted !== 'boolean') {
			throw new StateValidationError('compactionAttempted must be a boolean');
		}
		if (!isValidIsoTimestamp(item.updatedAt)) {
			throw new StateValidationError('updatedAt must be a valid ISO timestamp');
		}
		entries.push({
			baseConversationKey: item.baseConversationKey,
			wireConversationId: item.wireConversationId,
			rotationCount: item.rotationCount,
			compactionAttempted: item.compactionAttempted,
			updatedAt: item.updatedAt,
		});
	}
	const extra = extractUnknownTopLevelFields(raw, CONVERSATIONS_KNOWN_KEYS);
	return {
		...extra,
		schemaVersion: 1,
		maxEntries: MAX_CONVERSATION_ENTRIES,
		entries,
	};
}

export function readConversationsState(home) {
	const {conversationsJson} = getStatePaths(home);
	const raw = readOwnerOnlyJson(conversationsJson);
	return raw === null ? {schemaVersion: 1, maxEntries: MAX_CONVERSATION_ENTRIES, entries: []} : parseConversationsState(raw);
}

export function writeConversationsState(home, state) {
	const {conversationsJson} = getStatePaths(home);
	const parsed = parseConversationsState(state);
	writeJsonAtomic(conversationsJson, parsed, 0o600);
	return parsed;
}

export function deleteConversationsState(home) {
	const {conversationsJson} = getStatePaths(home);
	removeFileIfExists(conversationsJson);
}
