
import {createHash, randomBytes} from 'node:crypto';
import {
	chmodSync,
	closeSync,
	existsSync,
	fchmodSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeSync,
} from 'node:fs';
import {dirname, join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {
	CURSOR_API_KEY_COMMAND,
	MIN_MALFORMED_LOCK_AGE_MS,
	REASONING_EFFORT_ORDER,
	StateSecurityError,
	StateValidationError,
	assertSafeParentDir,
	createLockFileAtomic,
	fsyncDirBestEffort,
	getStatePaths,
	makeCursorTempPath,
	releaseLockFileAtomic,
} from './state.mjs';

const REASONING_EFFORT_SET = new Set(REASONING_EFFORT_ORDER);

export class ProviderOwnershipError extends Error {
	constructor(message) {
		super(message);
		this.name = 'ProviderOwnershipError';
		this.code = 'REGISTRATION_CONFLICT';
	}
}

function parseJsonSpans(text) {
	let pos = 0;
	const len = text.length;
	const ws = () => {
		while (pos < len && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\r' || text[pos] === '\n')) {
			pos += 1;
		}
	};
	const str = () => {
		const start = pos;
		if (text[pos++] !== '"') throw new SyntaxError(`Expected '"' at ${start}`);
		while (pos < len) {
			const ch = text[pos];
			if (ch === '\\') {
				if (++pos >= len) throw new SyntaxError('Unterminated escape');
				pos += text[pos] === 'u' ? 5 : 1;
				if (pos > len) throw new SyntaxError('Incomplete unicode escape');
			} else if (ch === '"') {
				return {type: 'string', start, end: ++pos, value: JSON.parse(text.slice(start, pos))};
			} else if (text.charCodeAt(pos) < 0x20) {
				throw new SyntaxError(`Control char at ${pos}`);
			} else {
				pos += 1;
			}
		}
		throw new SyntaxError('Unterminated string');
	};
	const val = () => {
		ws();
		if (pos >= len) throw new SyntaxError('Unexpected EOF');
		const ch = text[pos];
		if (ch === '{') {
			const start = pos++;
			const members = [];
			ws();
			if (text[pos] === '}') return {type: 'object', start, end: ++pos, members};
			for (;;) {
				ws();
				const k = str();
				ws();
				if (text[pos++] !== ':') throw new SyntaxError(`Expected ':' at ${pos - 1}`);
				const v = val();
				members.push({key: k.value, keyStart: k.start, valueStart: v.start, valueEnd: v.end, value: v});
				ws();
				if (text[pos] === ',') {
					pos += 1;
					continue;
				}
				if (text[pos] === '}') return {type: 'object', start, end: ++pos, members};
				throw new SyntaxError(`Expected ',' or '}' at ${pos}`);
			}
		}
		if (ch === '[') {
			const start = pos++;
			ws();
			if (text[pos] === ']') return {type: 'array', start, end: ++pos};
			for (;;) {
				val();
				ws();
				if (text[pos] === ',') {
					pos += 1;
					continue;
				}
				if (text[pos] === ']') return {type: 'array', start, end: ++pos};
				throw new SyntaxError(`Expected ',' or ']' at ${pos}`);
			}
		}
		if (ch === '"') return str();
		if (ch === '-' || (ch >= '0' && ch <= '9')) {
			const start = pos;
			const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos));
			if (!m) throw new SyntaxError(`Invalid number at ${pos}`);
			pos += m[0].length;
			return {type: 'primitive', start, end: pos};
		}
		for (const lit of ['true', 'false', 'null']) {
			if (text.startsWith(lit, pos)) {
				const start = pos;
				pos += lit.length;
				return {type: 'primitive', start, end: pos};
			}
		}
		throw new SyntaxError(`Unexpected token at ${pos}`);
	};
	const root = val();
	ws();
	if (pos !== len) throw new SyntaxError(`Unexpected trailing content at ${pos}`);
	return root;
}

function lineIndentAt(text, idx) {
	const lineStart = text.lastIndexOf('\n', idx - 1) + 1;
	const prefix = text.slice(lineStart, idx);
	return /^[ \t]*$/.test(prefix) ? prefix : null;
}

function fmtJson(value, baseIndent, unit, eol) {
	const rendered = JSON.stringify(value, null, unit);
	const lines = rendered.split('\n');
	if (lines.length === 1) return rendered;
	return lines.map((line, i) => (i === 0 ? line : `${baseIndent}${line}`)).join(eol);
}

export function projectProviderModels(catalogModels) {
	if (!catalogModels || typeof catalogModels !== 'object' || Array.isArray(catalogModels)) {
		throw new StateValidationError('catalogModels must be an object map');
	}
	const out = {};
	for (const [id, model] of Object.entries(catalogModels)) {
		if (!id || !model || typeof model !== 'object') {
			throw new StateValidationError(`Invalid model entry "${id}" for provider projection`);
		}
		const contextWindow =
			model.contextWindow && typeof model.contextWindow === 'object'
				? model.contextWindow.effectiveTokens
				: model.contextWindow;
		const maxOutput = model.maxOutputTokens ?? model.maxOutput;
		const rawEfforts = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : [];
		const effortSet = new Set();
		for (const e of rawEfforts) {
			if (REASONING_EFFORT_SET.has(e)) effortSet.add(e);
		}
		const reasoningEfforts = REASONING_EFFORT_ORDER.filter((e) => effortSet.has(e));
		const entry = {};
		const displayName = model.displayName ?? model.name;
		if (typeof displayName === 'string' && displayName.length > 0) {
			entry.name = displayName;
		}
		if (Number.isSafeInteger(contextWindow) && contextWindow > 0) {
			entry.contextWindow = contextWindow;
		}
		if (Number.isSafeInteger(maxOutput) && maxOutput > 0) {
			entry.maxOutput = maxOutput;
		}
		entry.reasoning = reasoningEfforts.length > 0;
		if (reasoningEfforts.length > 0) {
			entry.reasoningEfforts = reasoningEfforts;
		}
		out[id] = entry;
	}
	return out;
}

export function isProviderCursorOwned(providersObj, manifestObj) {
	if (
		manifestObj?.cursor?.providersEntry === 'provider.cursor' ||
		(manifestObj?.pending === true && manifestObj?.intended?.cursor?.providersEntry === 'provider.cursor')
	) {
		return true;
	}
	if (providersObj?.provider?.cursor?.apiKey === CURSOR_API_KEY_COMMAND) {
		return true;
	}
	return false;
}

export function updateProviderCursorModelsLossless(raw, modelsMap) {
	if (typeof raw !== 'string') {
		throw new StateValidationError('providers.json source must be a string');
	}
	const ast = parseJsonSpans(raw);
	if (ast.type !== 'object') {
		throw new StateValidationError('providers.json root must be a JSON object');
	}
	const eol = raw.includes('\r\n') ? '\r\n' : '\n';
	const im = /\n([ \t]+)"/.exec(raw);
	const unit = !im ? '  ' : im[1].startsWith('\t') ? '\t' : im[1].length >= 4 ? '    ' : '  ';

	const pList = ast.members.filter((m) => m.key === 'provider');
	if (pList.length !== 1) {
		throw new StateValidationError('providers.json does not contain a unique "provider" object');
	}
	const pObj = pList[0].value;
	if (pObj.type !== 'object') {
		throw new StateValidationError('"provider" in providers.json must be an object');
	}
	const cList = pObj.members.filter((m) => m.key === 'cursor');
	if (cList.length !== 1) {
		throw new StateValidationError('providers.json does not contain a unique "provider.cursor" entry');
	}
	const cMember = cList[0];
	const cObj = cMember.value;
	if (cObj.type !== 'object') {
		throw new StateValidationError('"provider.cursor" in providers.json must be an object');
	}

	const mList = cObj.members.filter((m) => m.key === 'models');
	if (mList.length > 1) {
		throw new StateValidationError('duplicate "provider.cursor.models" key');
	}

	let edited;
	if (mList.length === 1) {
		const mm = mList[0];
		const existingModels = JSON.parse(raw.slice(mm.valueStart, mm.valueEnd));
		if (isDeepStrictEqual(existingModels, modelsMap)) {
			return raw;
		}
		const ind = lineIndentAt(raw, mm.keyStart);
		const formatted = ind !== null ? fmtJson(modelsMap, ind, unit, eol) : JSON.stringify(modelsMap);
		edited = raw.slice(0, mm.valueStart) + formatted + raw.slice(mm.valueEnd);
	} else if (cObj.members.length > 0) {
		const last = cObj.members.at(-1);
		const ind = lineIndentAt(raw, last.keyStart);
		const ins =
			ind !== null
				? `,${eol}${ind}"models": ${fmtJson(modelsMap, ind, unit, eol)}`
				: `, "models": ${JSON.stringify(modelsMap)}`;
		edited = raw.slice(0, last.valueEnd) + ins + raw.slice(last.valueEnd);
	} else {
		const cInd = lineIndentAt(raw, cMember.keyStart);
		const inner =
			cInd !== null
				? `${eol}${cInd}${unit}"models": ${fmtJson(modelsMap, cInd + unit, unit, eol)}${eol}${cInd}`
				: `"models": ${JSON.stringify(modelsMap)}`;
		edited = raw.slice(0, cObj.start + 1) + inner + raw.slice(cObj.end - 1);
	}

	JSON.parse(edited);
	return edited;
}

const PROVIDERS_LOCK_STALE_MS = 30_000;
const PROVIDERS_LOCK_MAX_WAIT_MS = 2_000;
const PROVIDERS_CAS_MAX_RETRIES = 5;

function sha256Hex(text) {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sleepSync(ms) {
	if (ms <= 0) return;
	const sab = new SharedArrayBuffer(4);
	const view = new Int32Array(sab);
	Atomics.wait(view, 0, 0, ms);
}

function isPidAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === 'EPERM';
	}
}

const PROVIDERS_LOCK_NONCE_RE = /^[0-9a-f]{32}$/;

export function formatProvidersLock({
	pid = process.pid,
	nonce = randomBytes(16).toString('hex'),
	startedAt = new Date().toISOString(),
} = {}) {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		throw new StateValidationError('providers.json.lock pid must be a positive safe integer');
	}
	if (typeof nonce !== 'string' || !PROVIDERS_LOCK_NONCE_RE.test(nonce)) {
		throw new StateValidationError('providers.json.lock nonce must be 32 lowercase hexadecimal characters');
	}
	if (typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt)) || /\s/.test(startedAt)) {
		throw new StateValidationError('providers.json.lock startedAt must be a valid ISO-8601 timestamp');
	}
	return `pid=${pid} phase=editing nonce=${nonce} startedAt=${startedAt}\n`;
}

export function parseProvidersLock(text) {
	const line = String(text ?? '').trim();
	if (!line || line.includes('\n') || line.includes('\r')) return null;
	const m = /^pid=(\d+)\s+phase=editing\s+nonce=([0-9a-f]{32})\s+startedAt=(\S+)$/.exec(line);
	if (!m) return null;
	const pid = Number(m[1]);
	const startedAtMs = Date.parse(m[3]);
	if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(startedAtMs)) return null;
	return {pid, phase: 'editing', nonce: m[2], startedAt: m[3], startedAtMs};
}

export function acquireProvidersLock(
	lockPath,
	{
		maxWaitMs = PROVIDERS_LOCK_MAX_WAIT_MS,
		staleMs = PROVIDERS_LOCK_STALE_MS,
		linkSyncImpl = undefined,
		isPidAliveImpl = isPidAlive,
	} = {},
) {
	const nonce = randomBytes(16).toString('hex');
	const startedAt = new Date().toISOString();
	const line = formatProvidersLock({pid: process.pid, nonce, startedAt});
	const deadline = Date.now() + maxWaitMs;
	const createOpts = linkSyncImpl ? {linkSyncImpl} : {};
	const releaseLinkOpts = linkSyncImpl ? {linkSyncImpl} : {};

	for (;;) {
		const res = createLockFileAtomic(lockPath, line, createOpts);
		if (res.acquired) {
			return {
				lockPath,
				pid: process.pid,
				phase: 'editing',
				nonce,
				startedAt,
				dev: res.dev,
				ino: res.ino,
				usedFallback: res.usedFallback,
			};
		}

		let recovered = false;
		try {
			const st = lstatSync(lockPath);
			if (st.isSymbolicLink() || !st.isFile()) {
				throw new StateSecurityError(`${lockPath} must be a regular lockfile`, 'SYMLINK_NOT_ALLOWED');
			}
			const rawLock = readFileSync(lockPath, 'utf8');
			const parsed = parseProvidersLock(rawLock);
			const ageMs = Date.now() - st.mtimeMs;
			if (parsed === null) {
				if (ageMs >= MIN_MALFORMED_LOCK_AGE_MS) {
					recovered = releaseLockFileAtomic(lockPath, {
						expectedDev: st.dev,
						expectedIno: st.ino,
						parseLock: parseProvidersLock,
						allowMalformedOlderThanMs: MIN_MALFORMED_LOCK_AGE_MS,
						...releaseLinkOpts,
					});
				}
			} else if (!isPidAliveImpl(parsed.pid) || Date.now() - parsed.startedAtMs > staleMs) {
				recovered = releaseLockFileAtomic(lockPath, {
					expectedNonce: parsed.nonce,
					expectedDev: st.dev,
					expectedIno: st.ino,
					parseLock: parseProvidersLock,
					...releaseLinkOpts,
				});
			}
		} catch (inspectErr) {
			if (inspectErr instanceof StateSecurityError) throw inspectErr;
			if (inspectErr?.code === 'ENOENT') recovered = true;
		}

		if (recovered) continue;
		if (Date.now() >= deadline) {
			throw new StateValidationError(`Timed out acquiring ${lockPath}; another writer holds the lock`, 'LOCK_CONTENTION');
		}
		sleepSync(20);
	}
}

export function releaseProvidersLock(handle, {onBeforeRename = null, linkSyncImpl = undefined} = {}) {
	if (!handle) return false;
	const {lockPath, nonce, dev, ino} = handle;
	const releaseOpts = {
		expectedNonce: nonce,
		expectedDev: dev,
		expectedIno: ino,
		parseLock: parseProvidersLock,
		onBeforeRename,
	};
	if (linkSyncImpl) releaseOpts.linkSyncImpl = linkSyncImpl;
	return releaseLockFileAtomic(lockPath, releaseOpts);
}

function assertSafeProvidersFile(providersJson) {
	assertSafeParentDir(dirname(providersJson));
	const st = lstatSync(providersJson);
	if (st.isSymbolicLink()) {
		throw new StateSecurityError(`${providersJson} must not be a symlink`, 'SYMLINK_NOT_ALLOWED');
	}
	if (!st.isFile()) {
		throw new StateSecurityError(`${providersJson} must be a regular file`, 'NOT_REGULAR_FILE');
	}
	if (process.platform !== 'win32') {
		if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
			throw new StateSecurityError(`${providersJson} is not owned by the current user`, 'UNSAFE_OWNER');
		}
		if ((st.mode & 0o022) !== 0) {
			throw new StateSecurityError(
				`${providersJson} is group or world writable; restrict permissions before updating provider.cursor`,
				'UNSAFE_PERMISSIONS',
			);
		}
	}
	return st;
}

function inspectProvidersRaw(raw, providersJson) {
	let ast;
	try {
		ast = parseJsonSpans(raw);
	} catch (err) {
		throw new StateValidationError(`${providersJson} contains malformed JSON: ${err.message}`, 'MALFORMED_JSON');
	}
	if (ast.type !== 'object') {
		throw new StateValidationError(`${providersJson} root must be a JSON object`, 'MALFORMED_JSON');
	}
	const pList = ast.members.filter((m) => m.key === 'provider');
	if (pList.length > 1) {
		throw new StateValidationError(`${providersJson} contains duplicate top-level "provider" keys`, 'DUPLICATE_KEY');
	}
	if (pList.length === 0) {
		return {hasCursor: false, parsed: JSON.parse(raw)};
	}
	const pObj = pList[0].value;
	if (pObj.type !== 'object') {
		throw new StateValidationError('"provider" in providers.json must be an object', 'MALFORMED_JSON');
	}
	const cList = pObj.members.filter((m) => m.key === 'cursor');
	if (cList.length > 1) {
		throw new StateValidationError(`${providersJson} contains duplicate "provider.cursor" keys`, 'DUPLICATE_KEY');
	}
	if (cList.length === 0) {
		return {hasCursor: false, parsed: JSON.parse(raw)};
	}
	const cObj = cList[0].value;
	if (cObj.type !== 'object') {
		throw new StateValidationError('"provider.cursor" in providers.json must be an object', 'MALFORMED_JSON');
	}
	const mList = cObj.members.filter((m) => m.key === 'models');
	if (mList.length > 1) {
		throw new StateValidationError('duplicate "provider.cursor.models" key', 'DUPLICATE_KEY');
	}
	return {hasCursor: true, parsed: JSON.parse(raw)};
}

function readManifestSafe(manifestJson) {
	if (!existsSync(manifestJson)) return null;
	try {
		const st = lstatSync(manifestJson);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		return JSON.parse(readFileSync(manifestJson, 'utf8'));
	} catch {
		return null;
	}
}

export function syncProviderCursorModels(
	home,
	modelsMap,
	{maxCasRetries = PROVIDERS_CAS_MAX_RETRIES, onBeforeRename = null} = {},
) {
	const {commandcodeDir, providersJson, manifestJson} = getStatePaths(home);
	try {
		lstatSync(providersJson);
	} catch (err) {
		if (err?.code === 'ENOENT') {
			return {updated: false, reason: 'missing', path: providersJson};
		}
		throw err;
	}

	const lockPath = join(commandcodeDir, 'providers.json.lock');
	const lockHandle = acquireProvidersLock(lockPath);

	try {
		for (let attempt = 0; attempt < maxCasRetries; attempt += 1) {
			let st;
			try {
				st = assertSafeProvidersFile(providersJson);
			} catch (err) {
				if (err?.code === 'ENOENT') {
					return {updated: false, reason: 'missing', path: providersJson};
				}
				throw err;
			}

			const raw = readFileSync(providersJson, 'utf8');
			const hashBefore = sha256Hex(raw);
			const {hasCursor, parsed} = inspectProvidersRaw(raw, providersJson);
			if (!hasCursor) {
				return {updated: false, reason: 'cursor_absent', path: providersJson};
			}

			const manifestObj = readManifestSafe(manifestJson);
			if (!isProviderCursorOwned(parsed, manifestObj)) {
				throw new ProviderOwnershipError(
					'providers.json already contains provider.cursor that is not owned by proflow; rename or remove that entry, then retry',
				);
			}

			const edited = updateProviderCursorModelsLossless(raw, modelsMap);
			if (edited === raw) {
				return {updated: false, reason: 'unchanged', path: providersJson};
			}

			const safeMode = st.mode & 0o777;
			const dir = dirname(providersJson);
			const tmp = makeCursorTempPath(dir);
			let fd;
			try {
				fd = openSync(tmp, 'wx', safeMode);
				const buf = Buffer.from(edited, 'utf8');
				for (let off = 0; off < buf.length; ) {
					off += writeSync(fd, buf, off, buf.length - off);
				}
				if (process.platform !== 'win32') {
					try {
						fchmodSync(fd, safeMode);
					} catch (chmodErr) {
						if (chmodErr?.code !== 'ENOTSUP' && chmodErr?.code !== 'ENOSYS') {
							throw chmodErr;
						}
					}
				}
				fsyncSync(fd);
				closeSync(fd);
				fd = undefined;
				if (process.platform !== 'win32') {
					chmodSync(tmp, safeMode);
				}

				if (typeof onBeforeRename === 'function') {
					onBeforeRename({attempt, providersJson, hashBefore});
				}

				assertSafeProvidersFile(providersJson);
				const rawNow = readFileSync(providersJson, 'utf8');
				const {hasCursor: hasCursorNow, parsed: parsedNow} = inspectProvidersRaw(rawNow, providersJson);
				if (!hasCursorNow) {
					rmSync(tmp, {force: true});
					return {updated: false, reason: 'cursor_absent', path: providersJson};
				}
				const manifestNow = readManifestSafe(manifestJson);
				if (!isProviderCursorOwned(parsedNow, manifestNow)) {
					rmSync(tmp, {force: true});
					throw new ProviderOwnershipError(
						'providers.json already contains provider.cursor that is not owned by proflow; rename or remove that entry, then retry',
					);
				}
				if (sha256Hex(rawNow) !== hashBefore) {
					rmSync(tmp, {force: true});
					continue;
				}

				renameSync(tmp, providersJson);
				fsyncDirBestEffort(dir);
				return {updated: true, reason: 'synced', path: providersJson};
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

		throw new StateValidationError(
			`${providersJson} changed concurrently during sync; retry failed after ${maxCasRetries} attempts`,
			'CAS_CONFLICT',
		);
	} finally {
		releaseProvidersLock(lockHandle);
	}
}

export const syncCursorModelsToProvidersJson = syncProviderCursorModels;
