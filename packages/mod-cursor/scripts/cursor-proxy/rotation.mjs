
import {randomBytes, randomUUID} from 'node:crypto';
import {chmod, mkdir, open, rename, rm} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {
	MAX_CONVERSATION_ENTRIES,
	getStatePaths,
	parseConversationsState,
	readConversationsState,
} from './state.mjs';
import {CursorTransportError} from './connect.mjs';

export const MAX_CURSOR_CONVERSATION_ROTATIONS = 3;
export const CURSOR_CONVERSATION_LRU_MAX = MAX_CONVERSATION_ENTRIES; 
export const POISONED_CONVERSATION_MESSAGE =
	'Cursor conversation is poisoned for this session; use another provider';

async function writeJsonAtomicAsync(dest, obj, mode = 0o600) {
	const dir = dirname(dest);
	await mkdir(dir, {recursive: true, mode: 0o700});
	const tmp = join(dir, `.${basename(dest)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
	let fh;
	try {
		fh = await open(tmp, 'wx', mode);
		const buf = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, 'utf8');
		await fh.writeFile(buf);
		try {
			await fh.chmod(mode);
		} catch (_err) {
			void _err;
		}
		await fh.sync();
		await fh.close();
		fh = undefined;
		await chmod(tmp, mode);
		await rename(tmp, dest);
	} catch (err) {
		if (fh) {
			try {
				await fh.close();
			} catch (_err) {
				void _err;
			}
		}
		try {
			await rm(tmp, {force: true});
		} catch (_err) {
			void _err;
		}
		throw err;
	}
}

function capacityError(message) {
	return new CursorTransportError(message, {
		category: 'capacity',
		retryable: false,
		action: 'retry_later_or_select_another_available_model',
		code: 'conversation_rotation_capacity_exceeded',
	});
}

function nonNeg(v) {
	const n = Number(v ?? 0);
	return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function isZeroTokenResourceExhausted(err, usage = null) {
	if (!err || typeof err !== 'object') return false;

	const code = String(err.code ?? '').trim().toLowerCase();
	const message = String(err.message ?? '');
	const isResourceExhausted =
		code === 'resource_exhausted' ||
		((err.category === 'rate_limit' || err.category === 'context') && /resource_exhausted/i.test(message));

	if (!isResourceExhausted) return false;

	if (!usage || typeof usage !== 'object') return true;

	if (usage.anomalousCacheRead === true || usage.cacheReadAssessment?.kind === 'anomalous_cumulative') {
		return false;
	}

	const norm = usage.normalized ?? usage;
	const raw = usage.raw ?? null;
	const totalConsumed =
		nonNeg(norm.inputTokens ?? norm.input_tokens ?? norm.uncachedInputTokens) +
		nonNeg(norm.outputTokens ?? norm.output_tokens) +
		nonNeg(norm.cacheReadTokens ?? norm.cache_read_input_tokens ?? norm.cache_read_tokens) +
		nonNeg(norm.cacheWriteTokens ?? norm.cache_creation_input_tokens ?? norm.cache_write_tokens) +
		(raw
			? nonNeg(raw.inputTokens ?? raw.input_tokens) +
				nonNeg(raw.outputTokens ?? raw.output_tokens) +
				nonNeg(raw.cacheReadTokens ?? raw.cache_read_tokens) +
				nonNeg(raw.cacheWriteTokens ?? raw.cache_write_tokens)
			: 0);

	return totalConsumed === 0;
}

export function createConversationRotationStore({
	home = null,
	now = () => Date.now(),
	maxEntries = CURSOR_CONVERSATION_LRU_MAX,
	generateId = () => randomUUID(),
	migrateBlobs = null,
} = {}) {
	const effectiveMax =
		Number.isInteger(maxEntries) && maxEntries > 0
			? Math.min(maxEntries, CURSOR_CONVERSATION_LRU_MAX)
			: CURSOR_CONVERSATION_LRU_MAX;

	const entries = new Map();
	const pinCounts = new Map(); 
	const conversationsJsonPath = home ? getStatePaths(home).conversationsJson : null;

	let pendingSnapshot = null;
	let writeChain = null;
	let writeCount = 0;
	let lastWriteError = null;

	if (home) {
		const initial = readConversationsState(home);
		for (const item of initial.entries) {
			entries.set(item.baseConversationKey, {...item});
		}
	}

	function isoNow() {
		return new Date(now()).toISOString();
	}

	function isPinned(baseKey) {
		return (pinCounts.get(baseKey) ?? 0) > 0;
	}

	function findUnpinnedVictim(excludeKey = null) {
		for (const key of entries.keys()) {
			if (key === excludeKey) continue;
			if (!isPinned(key)) {
				return key;
			}
		}
		return null;
	}

	function ensureCapacityForNewEntry(newKey) {
		if (entries.has(newKey)) return;
		if (entries.size < effectiveMax) return;
		const victim = findUnpinnedVictim(newKey);
		if (victim === null) {
			throw capacityError(
				`Conversation rotation store reached maxEntries (${effectiveMax}) with all entries pinned in-flight; retry later or select another available model.`,
			);
		}
		entries.delete(victim);
	}

	function evictIfNeeded(protectedKey = null) {
		while (entries.size > effectiveMax) {
			const victim = findUnpinnedVictim(protectedKey);
			if (victim === null) {
				break;
			}
			entries.delete(victim);
		}
	}

	function touch(baseKey, entry) {
		entries.delete(baseKey);
		entry.updatedAt = isoNow();
		entries.set(baseKey, entry);
		evictIfNeeded(baseKey);
	}

	function schedulePersist() {
		if (!conversationsJsonPath || writeChain || pendingSnapshot === null) return;
		const run = (async () => {
			try {
				while (pendingSnapshot !== null) {
					const snapshot = pendingSnapshot;
					try {
						await writeJsonAtomicAsync(conversationsJsonPath, snapshot, 0o600);
						writeCount += 1;
						lastWriteError = null;
						if (pendingSnapshot === snapshot) {
							pendingSnapshot = null;
						}
					} catch (err) {
						lastWriteError = err;
						break;
					}
				}
			} finally {
				writeChain = null;
			}
		})();
		writeChain = run;
	}

	function persist() {
		if (!conversationsJsonPath) return;
		pendingSnapshot = parseConversationsState({
			schemaVersion: 1,
			maxEntries: CURSOR_CONVERSATION_LRU_MAX,
			entries: [...entries.values()],
		});
		schedulePersist();
	}

	async function flush() {
		if (writeChain) {
			await writeChain;
		}
		if (lastWriteError) {
			const err = lastWriteError;
			lastWriteError = null;
			throw err;
		}
		while (writeChain || pendingSnapshot !== null) {
			if (!writeChain && pendingSnapshot !== null) {
				schedulePersist();
			}
			const current = writeChain;
			if (current) {
				await current;
			}
			if (lastWriteError) {
				const err = lastWriteError;
				lastWriteError = null;
				throw err;
			}
		}
	}

	function normalizeBaseKey(baseKey) {
		if (typeof baseKey !== 'string' || baseKey.trim().length === 0) {
			throw new TypeError('baseConversationKey must be a non-empty string');
		}
		return baseKey.trim();
	}

	function getOrCreate(baseKey) {
		const key = normalizeBaseKey(baseKey);
		let entry = entries.get(key);
		if (!entry) {
			ensureCapacityForNewEntry(key);
			entry = {
				baseConversationKey: key,
				wireConversationId: generateId(),
				rotationCount: 0,
				compactionAttempted: false,
				updatedAt: isoNow(),
			};
		}
		touch(key, entry);
		persist();
		return {...entry};
	}

	function createAndPin(baseKey) {
		const key = normalizeBaseKey(baseKey);
		let entry = entries.get(key);
		if (!entry) {
			ensureCapacityForNewEntry(key);
			entry = {
				baseConversationKey: key,
				wireConversationId: generateId(),
				rotationCount: 0,
				compactionAttempted: false,
				updatedAt: isoNow(),
			};
		}
		const unpinFn = pin(key);
		touch(key, entry);
		persist();
		return {entry: {...entry}, unpin: unpinFn};
	}

	function peek(baseKey) {
		const key = normalizeBaseKey(baseKey);
		const entry = entries.get(key);
		return entry ? {...entry} : null;
	}

	function recordZeroTokenExhausted(baseKey, {migrateBlobs: perCallMigrate} = {}) {
		const key = normalizeBaseKey(baseKey);
		let entry = entries.get(key);
		if (!entry) {
			ensureCapacityForNewEntry(key);
			entry = {
				baseConversationKey: key,
				wireConversationId: generateId(),
				rotationCount: 0,
				compactionAttempted: false,
				updatedAt: isoNow(),
			};
		}

		if (!entry.compactionAttempted) {
			entry.compactionAttempted = true;
			touch(key, entry);
			persist();
			return {
				action: 'compact',
				baseConversationKey: key,
				wireConversationId: entry.wireConversationId,
				rotationCount: entry.rotationCount,
				compactionAttempted: true,
				message:
					'Cursor returned zero-token RESOURCE_EXHAUSTED for this conversation; reduce or compact conversation context and retry before rotating.',
			};
		}

		if (entry.rotationCount < MAX_CURSOR_CONVERSATION_ROTATIONS) {
			const previousWireConversationId = entry.wireConversationId;
			const nextWireId = generateId();
			entry.wireConversationId = nextWireId;
			entry.rotationCount += 1;
			touch(key, entry);
			persist();

			const migrateFn = typeof perCallMigrate === 'function' ? perCallMigrate : migrateBlobs;
			if (typeof migrateFn === 'function') {
				migrateFn(previousWireConversationId, nextWireId, key);
			}

			return {
				action: 'rotate',
				baseConversationKey: key,
				previousWireConversationId,
				wireConversationId: nextWireId,
				rotationCount: entry.rotationCount,
				compactionAttempted: true,
				message: `Rotated Cursor wire conversation (${entry.rotationCount}/${MAX_CURSOR_CONVERSATION_ROTATIONS}).`,
			};
		}

		touch(key, entry);
		persist();
		return {
			action: 'poisoned',
			baseConversationKey: key,
			wireConversationId: entry.wireConversationId,
			rotationCount: entry.rotationCount,
			compactionAttempted: true,
			message: POISONED_CONVERSATION_MESSAGE,
		};
	}

	function pin(baseKey) {
		const key = normalizeBaseKey(baseKey);
		pinCounts.set(key, (pinCounts.get(key) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			unpin(key);
		};
	}

	function unpin(baseKey) {
		const key = normalizeBaseKey(baseKey);
		const next = (pinCounts.get(key) ?? 0) - 1;
		if (next <= 0) pinCounts.delete(key);
		else pinCounts.set(key, next);
	}

	return {
		get size() {
			return entries.size;
		},
		get maxEntries() {
			return effectiveMax;
		},
		get persistWriteCount() {
			return writeCount;
		},
		getOrCreate,
		createAndPin,
		peek,
		recordZeroTokenExhausted,
		pin,
		unpin,
		flush,
		listEntries() {
			return [...entries.values()].map((e) => ({...e}));
		},
		delete(baseKey) {
			const key = normalizeBaseKey(baseKey);
			const existed = entries.delete(key);
			pinCounts.delete(key);
			if (existed) persist();
			return existed;
		},
		clear() {
			entries.clear();
			pinCounts.clear();
			persist();
		},
	};
}
