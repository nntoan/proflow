
import {randomBytes} from 'node:crypto';
import {chmod, mkdir, open, rename, rm} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {
	REASONING_EFFORT_ORDER,
	deleteContextLimitsState,
	deleteConversationsState,
	getStatePaths,
	parseContextLimitsState,
	readContextLimitsState,
	readModelsState,
	writeModelsState,
} from './state.mjs';
import {projectProviderModels, syncProviderCursorModels} from './providers-json.mjs';
import {callWithAuthRetry, getUsableModels} from './connect.mjs';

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

const contextLimitQueues = new Map();

function getContextLimitSlot(home) {
	const {contextLimitsJson} = getStatePaths(home);
	let slot = contextLimitQueues.get(contextLimitsJson);
	if (!slot) {
		slot = {
			path: contextLimitsJson,
			state: readContextLimitsState(home),
			pendingSnapshot: null,
			writeChain: null,
			writeCount: 0,
			lastWriteError: null,
			generation: 0,
		};
		contextLimitQueues.set(contextLimitsJson, slot);
	}
	return slot;
}

function scheduleContextLimitWrite(slot) {
	if (slot.writeChain) return;
	const run = (async () => {
		try {
			while (slot.pendingSnapshot !== null) {
				const snapshot = slot.pendingSnapshot;
				const writeGen = slot.generation;
				try {
					await writeJsonAtomicAsync(slot.path, snapshot, 0o600);
					slot.writeCount += 1;
					slot.lastWriteError = null;
					if (slot.pendingSnapshot === snapshot) {
						slot.pendingSnapshot = null;
					}
				} catch (err) {
					if (slot.generation !== writeGen) {
						slot.pendingSnapshot = null;
						break;
					}
					slot.lastWriteError = err;
					break;
				}
			}
		} finally {
			slot.writeChain = null;
		}
	})();
	slot.writeChain = run;
}

export async function flushObservedContextLimits(home) {
	const {contextLimitsJson} = getStatePaths(home);
	const slot = contextLimitQueues.get(contextLimitsJson);
	if (!slot) return;
	if (slot.writeChain) {
		await slot.writeChain;
	}
	if (slot.lastWriteError) {
		const err = slot.lastWriteError;
		slot.lastWriteError = null;
		throw err;
	}
	while (slot.writeChain || slot.pendingSnapshot !== null) {
		if (!slot.writeChain && slot.pendingSnapshot !== null) {
			scheduleContextLimitWrite(slot);
		}
		const current = slot.writeChain;
		if (current) {
			await current;
		}
		if (slot.lastWriteError) {
			const err = slot.lastWriteError;
			slot.lastWriteError = null;
			throw err;
		}
	}
}

const DEFAULT_DECLARED_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
const KNOWN_MODALITIES = new Set(['text', 'image']);

const EFFORT_SUFFIX_RE = /^(.*?)(?:-thinking)?-(extra-high|xhigh|low|medium|high|max)$/i;

function canonicalEffort(rawEffort) {
	if (typeof rawEffort !== 'string') return null;
	const norm = rawEffort.trim().toLowerCase();
	if (norm === 'extra-high' || norm === 'extra_high' || norm === 'xhigh') return 'xhigh';
	if (norm === 'low' || norm === 'medium' || norm === 'high' || norm === 'max') return norm;
	return null;
}

function formatDisplayNameFromId(id) {
	return id
		.split('-')
		.filter(Boolean)
		.map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
		.join(' ');
}

function stripEffortFromDisplayName(displayName) {
	if (typeof displayName !== 'string' || !displayName.trim()) return '';
	return displayName
		.replace(/\s*\((?:extra[- ]?high|xhigh|low|medium|high|max|thinking)\)\s*$/i, '')
		.replace(/\s+(?:thinking\s+)?(?:extra[- ]?high|xhigh|low|medium|high|max)\s*$/i, '')
		.trim();
}

function normalizeModalities(rawList) {
	if (!Array.isArray(rawList) || rawList.length === 0) return ['text'];
	const out = [];
	const seen = new Set();
	for (const item of rawList) {
		const norm = typeof item === 'string' ? item.trim().toLowerCase() : '';
		if (KNOWN_MODALITIES.has(norm) && !seen.has(norm)) {
			seen.add(norm);
			out.push(norm);
		}
	}
	return out.length > 0 ? out : ['text'];
}

function parseRawModel(raw) {
	if (!raw || typeof raw !== 'object') return null;
	if (raw.usable === false) return null;
	const id = String(raw.model_id ?? raw.id ?? '').trim();
	if (!id) return null;
	const displayName = String(raw.display_name ?? raw.displayName ?? '').trim() || formatDisplayNameFromId(id);
	const declaredContext =
		Number.isSafeInteger(raw.contextWindow) && raw.contextWindow > 0
			? raw.contextWindow
			: Number.isSafeInteger(raw.context_window) && raw.context_window > 0
				? raw.context_window
				: DEFAULT_DECLARED_CONTEXT_WINDOW;
	const maxOutputTokens =
		Number.isSafeInteger(raw.maxOutputTokens) && raw.maxOutputTokens > 0
			? raw.maxOutputTokens
			: Number.isSafeInteger(raw.max_output_tokens) && raw.max_output_tokens > 0
				? raw.max_output_tokens
				: DEFAULT_MAX_OUTPUT_TOKENS;
	const inputModalities = normalizeModalities(raw.inputModalities ?? raw.input_modalities);
	const isFast = Boolean(raw.fast) || /-fast$/i.test(id);
	const explicitEffort = canonicalEffort(raw.thinkingLevel ?? raw.thinking_level ?? null);
	return {
		id,
		displayName,
		declaredContext,
		maxOutputTokens,
		inputModalities,
		isFast,
		explicitEffort,
	};
}

function resolveContextWindow(baseId, variantIds, declaredTokens, observedLimitsMap) {
	const observedContextLimits = {};
	let latestObserved = null;
	let latestObservedAt = -1;

	const idsToCheck = [baseId, ...variantIds];
	for (const id of idsToCheck) {
		const rec = observedLimitsMap?.[id];
		if (!rec) continue;
		const maxTokens = typeof rec === 'number' ? rec : rec.maxTokens;
		if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) continue;
		observedContextLimits[id] = maxTokens;
		const ts = typeof rec === 'object' && rec.observedAt ? Date.parse(rec.observedAt) : 0;
		const score = Number.isFinite(ts) ? ts : 0;
		if (latestObserved === null || score > latestObservedAt || (score === latestObservedAt && id === baseId)) {
			latestObserved = maxTokens;
			latestObservedAt = score;
		}
	}

	return {
		declaredTokens,
		observedContextLimits,
		effectiveTokens: latestObserved !== null ? latestObserved : declaredTokens,
	};
}

export function normalizeCursorCatalog(rawModels = [], observedLimitsMap = {}) {
	const parsed = [];
	const seenRawIds = new Set();
	for (const item of rawModels) {
		const m = parseRawModel(item);
		if (!m || seenRawIds.has(m.id)) continue;
		seenRawIds.add(m.id);
		parsed.push(m);
	}

	const effortBuckets = new Map(); 
	const baseRawById = new Map(); 
	const ungroupedCandidates = [];

	for (const m of parsed) {
		const match = EFFORT_SUFFIX_RE.exec(m.id);
		if (match && match[1]) {
			const baseId = match[1];
			const effort = canonicalEffort(match[2]);
			if (effort) {
				let bucket = effortBuckets.get(baseId);
				if (!bucket) {
					bucket = new Map();
					effortBuckets.set(baseId, bucket);
				}
				if (!bucket.has(effort)) {
					bucket.set(effort, m);
				}
				continue;
			}
		}
		baseRawById.set(m.id, m);
		ungroupedCandidates.push(m);
	}

	const models = {};

	const groupedBaseIds = new Set();
	for (const [baseId, bucket] of effortBuckets.entries()) {
		if (bucket.size >= 2) {
			groupedBaseIds.add(baseId);
			const baseRaw = baseRawById.get(baseId) ?? null;
			const variants = [...bucket.values()];
			const first = baseRaw ?? variants[0];

			const thinkingLevelMap = {};
			const reasoningEfforts = [];
			for (const effort of REASONING_EFFORT_ORDER) {
				const variant = bucket.get(effort);
				if (variant) {
					thinkingLevelMap[effort] = variant.id;
					reasoningEfforts.push(effort);
				} else {
					thinkingLevelMap[effort] = null;
				}
			}

			const strippedName = baseRaw
				? baseRaw.displayName
				: stripEffortFromDisplayName(first.displayName) || formatDisplayNameFromId(baseId);
			const declaredTokens = Math.max(...(baseRaw ? [baseRaw.declaredContext] : []), ...variants.map((v) => v.declaredContext));
			const maxOutputTokens = Math.max(...(baseRaw ? [baseRaw.maxOutputTokens] : []), ...variants.map((v) => v.maxOutputTokens));
			const modalitySet = [];
			for (const src of [baseRaw, ...variants].filter(Boolean)) {
				for (const mod of src.inputModalities) {
					if (!modalitySet.includes(mod)) modalitySet.push(mod);
				}
			}
			const isFast = Boolean(baseRaw?.isFast) || /-fast$/i.test(baseId);

			models[baseId] = {
				id: baseId,
				displayName: strippedName,
				thinkingLevelMap,
				reasoningEfforts,
				contextWindow: resolveContextWindow(
					baseId,
					variants.map((v) => v.id),
					declaredTokens,
					observedLimitsMap,
				),
				maxOutputTokens,
				inputModalities: modalitySet.length > 0 ? modalitySet : ['text'],
				fast: isFast
					? {kind: 'flat_variant', id: baseId, displayName: strippedName}
					: {kind: 'none'},
			};
		} else {
			for (const v of bucket.values()) {
				ungroupedCandidates.push(v);
			}
		}
	}

	for (const m of ungroupedCandidates) {
		if (groupedBaseIds.has(m.id) || models[m.id]) continue;
		models[m.id] = {
			id: m.id,
			displayName: m.displayName,
			thinkingLevelMap: {},
			reasoningEfforts: [],
			contextWindow: resolveContextWindow(m.id, [], m.declaredContext, observedLimitsMap),
			maxOutputTokens: m.maxOutputTokens,
			inputModalities: m.inputModalities,
			fast: m.isFast
				? {kind: 'flat_variant', id: m.id, displayName: m.displayName}
				: {kind: 'none'},
		};
	}

	return models;
}

export function diffCatalog(previousModels = {}, nextModels = {}, selection = null) {
	const prev = previousModels ?? {};
	const next = nextModels ?? {};
	const added = [];
	const updated = [];
	const removed = [];

	for (const id of Object.keys(next)) {
		if (!(id in prev)) {
			added.push(id);
		} else if (!isDeepStrictEqual(prev[id], next[id])) {
			updated.push(id);
		}
	}
	for (const id of Object.keys(prev)) {
		if (!(id in next)) {
			removed.push(id);
		}
	}

	let selectionStatus = {kind: 'still_available'};
	if (selection && typeof selection.modelId === 'string' && selection.modelId.length > 0) {
		const target = next[selection.modelId];
		if (!target) {
			selectionStatus = {
				kind: 'unavailable_selected_model',
				modelId: selection.modelId,
				...(selection.effort ? {previousEffort: selection.effort} : {}),
				action: 'require_explicit_replacement',
			};
		} else if (selection.effort && !target.reasoningEfforts.includes(selection.effort)) {
			selectionStatus = {
				kind: 'unavailable_selected_effort',
				modelId: selection.modelId,
				effort: selection.effort,
				action: 'require_explicit_replacement',
			};
		}
	}

	return {
		added,
		updated,
		removed,
		selection: selectionStatus,
	};
}

export function recordObservedContextLimit(home, modelId, maxTokens, now = Date.now()) {
	const slot = getContextLimitSlot(home);
	if (typeof modelId !== 'string' || !modelId.trim()) return slot.state;
	if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
		return slot.state;
	}
	const next = parseContextLimitsState({
		schemaVersion: 1,
		limits: {
			...slot.state.limits,
			[modelId]: {
				maxTokens,
				observedAt: new Date(now).toISOString(),
			},
		},
	});
	slot.state = next;
	slot.pendingSnapshot = next;
	scheduleContextLimitWrite(slot);
	return next;
}

export function toOpenAiModelsList(persistedCatalog, now = Date.now()) {
	const createdSec = persistedCatalog?.fetchedAt
		? Math.floor(Date.parse(persistedCatalog.fetchedAt) / 1000)
		: Math.floor(now / 1000);
	const models = persistedCatalog?.models ?? {};
	const data = Object.values(models).map((m) => {
		const efforts = Array.isArray(m.reasoningEfforts) ? [...m.reasoningEfforts] : [];
		const defaultEffort = efforts.length === 0 ? null : efforts.includes('medium') ? 'medium' : efforts[0];
		return {
			id: m.id,
			object: 'model',
			display_name: m.displayName,
			created: Number.isFinite(createdSec) ? createdSec : 0,
			owned_by: 'cursor',
			context_window: m.contextWindow?.effectiveTokens ?? DEFAULT_DECLARED_CONTEXT_WINDOW,
			max_output_tokens: m.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
			reasoning_efforts: efforts,
			default_reasoning_effort: defaultEffort,
			supports_reasoning: efforts.length > 0,
		};
	});
	return {object: 'list', data};
}

export function createCatalogService({
	home,
	authService,
	fetchUsableModels = getUsableModels,
	syncProviders = syncProviderCursorModels,
	clock = () => Date.now(),
} = {}) {
	let cachedCatalog;
	let loaded = false;
	let inflight = null;
	let catalogGeneration = 0;
	let clearingForLogout = false;

	function loadCatalog() {
		if (!loaded) {
			cachedCatalog = readModelsState(home);
			loaded = true;
		}
		return cachedCatalog;
	}

	function getActiveCatalogOpsCount() {
		return inflight ? 1 : 0;
	}

	function getPublicSummary() {
		const cat = loadCatalog();
		return {
			count: cat ? Object.keys(cat.models).length : 0,
			updatedAt: cat?.fetchedAt ?? null,
		};
	}

	function abortAll(reason = 'Catalog refresh aborted') {
		const current = inflight;
		if (!current) return Promise.resolve();
		const err = Object.assign(new Error(reason), {name: 'AbortError'});
		try {
			current.controller.abort(err);
		} catch (_err) {
			void _err;
		}
		return current.basePromise.then(
			() => undefined,
			() => undefined,
		);
	}

	async function refresh({timeoutMs = 10_000, signal, selection = null} = {}) {
		if (signal?.aborted || clearingForLogout) {
			throw Object.assign(new Error('Catalog refresh aborted'), {name: 'AbortError'});
		}

		if (!inflight) {
			const opGen = catalogGeneration;
			const sharedController = new AbortController();
			const flight = {
				generation: opGen,
				controller: sharedController,
				waiters: new Set(),
				basePromise: null,
			};
			flight.basePromise = (async () => {
				try {
					const response = await callWithAuthRetry({
						getAccessToken: ({forceRefresh, signal: s}) =>
							authService.getValidAccessToken({forceRefresh, signal: s}),
						onUnauthorized: (err) => authService.markReauthRequired('revoked', err?.message),
						execute: (accessToken) =>
							fetchUsableModels({accessToken, timeoutMs, signal: sharedController.signal}),
						signal: sharedController.signal,
					});
					if (opGen !== catalogGeneration || sharedController.signal.aborted || clearingForLogout) {
						throw Object.assign(new Error('Catalog refresh aborted'), {name: 'AbortError'});
					}
					const rawModels = Array.isArray(response) ? response : (response?.models ?? []);
					await flushObservedContextLimits(home);
					if (opGen !== catalogGeneration || sharedController.signal.aborted || clearingForLogout) {
						throw Object.assign(new Error('Catalog refresh aborted'), {name: 'AbortError'});
					}
					const limitsState = readContextLimitsState(home);
					const previous = loadCatalog()?.models ?? {};
					const normalized = normalizeCursorCatalog(rawModels, limitsState.limits);
					const fetchedAt = new Date(clock()).toISOString();

					if (opGen !== catalogGeneration || sharedController.signal.aborted || clearingForLogout) {
						throw Object.assign(new Error('Catalog refresh aborted'), {name: 'AbortError'});
					}
					const persisted = writeModelsState(home, {
						schemaVersion: 1,
						accountId: authService.getCurrentAccountId(),
						fetchedAt,
						models: normalized,
					});
					cachedCatalog = persisted;
					loaded = true;

					const providerModels = projectProviderModels(normalized);
					if (opGen !== catalogGeneration || sharedController.signal.aborted || clearingForLogout) {
						throw Object.assign(new Error('Catalog refresh aborted'), {name: 'AbortError'});
					}
					syncProviders(home, providerModels);

					return {
						previous,
						normalized,
						persisted,
						catalog: {
							count: Object.keys(normalized).length,
							updatedAt: fetchedAt,
						},
						models: toOpenAiModelsList(persisted, clock()),
					};
				} finally {
					if (inflight === flight) {
						inflight = null;
					}
				}
			})();
			flight.basePromise.catch(() => undefined);
			inflight = flight;
		}

		const currentFlight = inflight;
		return new Promise((resolve, reject) => {
			let settled = false;
			const waiter = {cancel: null};
			currentFlight.waiters.add(waiter);

			const cleanupWaiter = () => {
				currentFlight.waiters.delete(waiter);
				if (signal && waiter.cancel) {
					signal.removeEventListener('abort', waiter.cancel);
				}
			};

			if (signal) {
				waiter.cancel = () => {
					if (settled) return;
					settled = true;
					cleanupWaiter();
					if (currentFlight.waiters.size === 0) {
						try {
							currentFlight.controller.abort(
								Object.assign(new Error('All catalog refresh waiters aborted'), {name: 'AbortError'}),
							);
						} catch (_err) {
							void _err;
						}
					}
					reject(Object.assign(new Error('Catalog refresh aborted'), {name: 'AbortError'}));
				};
				signal.addEventListener('abort', waiter.cancel, {once: true});
			}

			currentFlight.basePromise.then(
				(res) => {
					if (settled) return;
					settled = true;
					cleanupWaiter();
					resolve({
						ok: true,
						persisted: res.persisted,
						diff: diffCatalog(res.previous, res.normalized, selection),
						catalog: res.catalog,
						models: res.models,
					});
				},
				(err) => {
					if (settled) return;
					settled = true;
					cleanupWaiter();
					reject(err);
				},
			);
		});
	}

	async function getModels({refresh: forceRefresh = false, timeoutMs, signal} = {}) {
		const existing = loadCatalog();
		if (!forceRefresh && existing && existing.fetchedAt !== null) {
			return toOpenAiModelsList(existing, clock());
		}
		const refreshed = await refresh({timeoutMs, signal});
		return refreshed.models;
	}

	function recordModelObservedContextLimit(modelId, maxTokens) {
		const opGen = catalogGeneration;
		if (clearingForLogout) return readContextLimitsState(home);
		const next = recordObservedContextLimit(home, modelId, maxTokens, clock());
		if (opGen !== catalogGeneration || clearingForLogout) return next;
		if (typeof modelId === 'string' && modelId.trim() && Number.isSafeInteger(maxTokens) && maxTokens > 0) {
			const trimmed = modelId.trim();
			const cat = loadCatalog();
			if (cat?.models) {
				const direct = cat.models[trimmed];
				if (direct?.contextWindow) {
					direct.contextWindow = {
						...direct.contextWindow,
						effectiveTokens: maxTokens,
						observedContextLimits: {
							...(direct.contextWindow.observedContextLimits ?? {}),
							[trimmed]: maxTokens,
						},
					};
				} else {
					for (const entry of Object.values(cat.models)) {
						const variants = entry?.thinkingLevelMap ? Object.values(entry.thinkingLevelMap) : [];
						if (variants.includes(trimmed) && entry.contextWindow) {
							entry.contextWindow = {
								...entry.contextWindow,
								effectiveTokens: maxTokens,
								observedContextLimits: {
									...(entry.contextWindow.observedContextLimits ?? {}),
									[trimmed]: maxTokens,
								},
							};
							break;
						}
					}
				}
			}
		}
		return next;
	}

	async function flush() {
		await flushObservedContextLimits(home);
	}

	async function clearForLogout() {
		catalogGeneration += 1;
		clearingForLogout = true;
		try {
			await abortAll('Catalog refresh aborted for logout');
			const {contextLimitsJson} = getStatePaths(home);
			const slot = contextLimitQueues.get(contextLimitsJson);
			if (slot) {
				slot.generation += 1;
				slot.pendingSnapshot = null;
				slot.lastWriteError = null;
				if (slot.writeChain) {
					await slot.writeChain.catch(() => undefined);
				}
				contextLimitQueues.delete(contextLimitsJson);
			}
			deleteContextLimitsState(home);
			deleteConversationsState(home);
			const empty = writeModelsState(home, {
				schemaVersion: 1,
				accountId: null,
				fetchedAt: null,
				models: {},
			});
			cachedCatalog = empty;
			loaded = true;
			try {
				syncProviders(home, {});
			} catch (err) {
				if (err?.code === 'REGISTRATION_CONFLICT') throw err;
			}
			return empty;
		} finally {
			clearingForLogout = false;
		}
	}

	return {
		getActiveCatalogOpsCount,
		getPublicSummary,
		getCachedCatalog: loadCatalog,
		refresh,
		getModels,
		recordObservedContextLimit: recordModelObservedContextLimit,
		flush,
		abortAll,
		clearForLogout,
	};
}
