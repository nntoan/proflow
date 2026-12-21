#!/usr/bin/env node

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {chmodSync, mkdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {
	assertRedacted,
	createFakeClock,
	createMockHttp2ConnectServer,
	createTempHome,
	makeHexSecret,
	makeJwt,
} from './helpers.mjs';
import {decodeMessage, encodeMessage} from '../scripts/cursor-proxy/proto.mjs';
import {
	CursorTransportError,
	classifyConnectError,
	classifyH2Error,
	buildRootPromptMessagesJson,
	createStreamDeduplicator,
	getUsableModels,
	measureRootPromptBlobBytes,
	runAgentStream,
} from '../scripts/cursor-proxy/connect.mjs';
import {createAuthService} from '../scripts/cursor-proxy/auth.mjs';
import {
	createCatalogService,
	flushObservedContextLimits,
	recordObservedContextLimit,
} from '../scripts/cursor-proxy/catalog.mjs';
import {
	StateSecurityError,
	getStatePaths,
	readContextLimitsState,
	readConversationsState,
	writeAuthState,
} from '../scripts/cursor-proxy/state.mjs';
import {createLoopbackServer} from '../scripts/cursor-proxy/server.mjs';
import {normalizeTurnUsage, toAnthropicUsage} from '../scripts/cursor-proxy/usage.mjs';
import {
	CURSOR_TOOL_RESULT_MAX_GRAPHEMES,
	admitCursorHistory,
	capGraphemes,
	countGraphemes,
} from '../scripts/cursor-proxy/history.mjs';
import {
	CURSOR_CONVERSATION_LRU_MAX,
	MAX_CURSOR_CONVERSATION_ROTATIONS,
	POISONED_CONVERSATION_MESSAGE,
	createConversationRotationStore,
	isZeroTokenResourceExhausted,
} from '../scripts/cursor-proxy/rotation.mjs';
import {
	DEFAULT_MAX_BYTES_PER_CONVERSATION,
	DEFAULT_MAX_CONVERSATIONS,
	DEFAULT_MAX_TOTAL_BYTES,
	createConversationBlobStore,
} from '../scripts/cursor-proxy/kv-store.mjs';

const suite = [];
const check = (name, fn) => suite.push([name, fn]);

function parseSseEvents(rawText) {
	const blocks = rawText.split(/\r?\n\r?\n/).filter((b) => b.trim().length > 0);
	const events = [];
	for (const block of blocks) {
		let event = null;
		const dataLines = [];
		for (const line of block.split(/\r?\n/)) {
			if (line.startsWith('event:')) {
				event = line.slice(6).trim();
			} else if (line.startsWith('data:')) {
				dataLines.push(line.slice(5).trim());
			}
		}
		if (event || dataLines.length > 0) {
			const dataStr = dataLines.join('\n');
			events.push({
				event,
				data: dataStr ? JSON.parse(dataStr) : null,
			});
		}
	}
	return events;
}

function seedAuth(home, clock) {
	const accessToken = makeJwt({
		sub: 'user_us5',
		email: 'us5@example.com',
		exp: Math.floor((clock.now() + 3_600_000) / 1000),
	});
	const refreshToken = makeJwt({sub: 'user_us5', typ: 'rt'});
	writeAuthState(home, {
		schemaVersion: 1,
		authMethod: 'pkce_browser',
		accessToken,
		refreshToken,
		expiresAt: clock.now() + 3_300_000,
		refreshable: true,
		accountId: 'user_us5',
		email: 'us5@example.com',
		updatedAt: new Date(clock.now()).toISOString(),
	});
	return {accessToken, refreshToken};
}

const DEFAULT_MODELS = [
	{model_id: 'claude-sonnet-4-thinking-low', display_name: 'Claude Sonnet 4 (Low)', context_window: 200_000},
	{model_id: 'claude-sonnet-4-thinking-high', display_name: 'Claude Sonnet 4 (High)', context_window: 200_000},
	{model_id: 'composer-1', display_name: 'Composer 1', context_window: 128_000},
];

async function createUs5Harness({runHandler, connectOptions = {}, blobStoreOptions, rotationStoreOptions} = {}) {
	const tmp = createTempHome('mod-cursor-us5-');
	const clock = createFakeClock();
	const secret = makeHexSecret();
	const tokens = seedAuth(tmp.home, clock);

	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': async (_stream, _headers, ctx) => {
			await ctx.readBody();
			ctx.sendUnaryProto(encodeMessage('GetUsableModelsResponse', {models: DEFAULT_MODELS}));
		},
		'/agent.v1.AgentService/Run': runHandler,
	});

	const authService = createAuthService({home: tmp.home, clock: () => clock.now()});
	const catalogService = createCatalogService({
		home: tmp.home,
		authService,
		clock: () => clock.now(),
		fetchUsableModels: ({accessToken, timeoutMs, signal}) =>
			getUsableModels({baseUrl: h2.url, accessToken, timeoutMs, signal}),
	});

	const srv = createLoopbackServer({
		home: tmp.home,
		secret,
		apiBaseUrl: h2.url,
		authService,
		catalogService,
		clock: () => clock.now(),
		connectOptions: {
			recoveryBaseDelayMs: 1,
			recoveryMaxDelayMs: 5,
			recoveryJitterMs: 0,
			...connectOptions,
		},
		blobStoreOptions,
		rotationStoreOptions,
	});
	await srv.listen(0);
	await catalogService.refresh();

	return {
		tmp,
		clock,
		secret,
		tokens,
		h2,
		authService,
		catalogService,
		srv,
		baseUrl: `http://127.0.0.1:${srv.port}`,
		headers: {
			authorization: `Bearer ${secret}`,
			'content-type': 'application/json',
		},
		async close() {
			await srv.close();
			await h2.close();
			tmp.cleanup();
		},
	};
}


check('usage: subtracts cacheRead and cacheWrite from cache-inclusive inputTokens and clamps at zero', () => {
	const res = normalizeTurnUsage({
		raw: {
			input_tokens: 1_000,
			output_tokens: 250,
			cache_read_tokens: 600,
			cache_write_tokens: 150,
			reasoning_tokens: 80,
		},
		liveUsed: 1_000,
	});

	assert.equal(res.anomalousCacheRead, false);
	assert.deepEqual(res.raw, {
		inputTokens: 1_000,
		outputTokens: 250,
		cacheReadTokens: 600,
		cacheWriteTokens: 150,
		reasoningTokens: 80,
	});
	assert.equal(res.normalized.uncachedInputTokens, 250);
	assert.equal(res.normalized.inputTokens, 250);
	assert.equal(res.normalized.outputTokens, 250);
	assert.equal(res.normalized.cacheReadTokens, 600);
	assert.equal(res.normalized.cacheWriteTokens, 150);
	assert.deepEqual(toAnthropicUsage(res.normalized), {
		input_tokens: 250,
		output_tokens: 250,
		cache_read_input_tokens: 600,
		cache_creation_input_tokens: 150,
	});

	const clamped = normalizeTurnUsage({
		raw: {inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 50},
		liveUsed: 100,
	});
	assert.equal(clamped.anomalousCacheRead, false);
	assert.equal(clamped.normalized.uncachedInputTokens, 0);
	assert.equal(clamped.normalized.inputTokens, 0);
});

check('usage: cumulative cache-read anomaly guard triggers strictly when liveUsed > 0 && cacheRead > liveUsed * 3', () => {
	const atBoundary = normalizeTurnUsage({
		raw: {input_tokens: 4_000, output_tokens: 100, cache_read_tokens: 3_000, cache_write_tokens: 200},
		liveUsed: 1_000,
	});
	assert.equal(atBoundary.anomalousCacheRead, false);
	assert.equal(atBoundary.normalized.cacheReadTokens, 3_000);
	assert.equal(atBoundary.normalized.uncachedInputTokens, 800);

	const zeroLive = normalizeTurnUsage({
		raw: {input_tokens: 5_000, output_tokens: 50, cache_read_tokens: 4_500, cache_write_tokens: 100},
		liveUsed: 0,
	});
	assert.equal(zeroLive.anomalousCacheRead, false);
	assert.equal(zeroLive.normalized.cacheReadTokens, 4_500);

	const anomalous = normalizeTurnUsage({
		raw: {input_tokens: 12_000, output_tokens: 90, cache_read_tokens: 9_500, cache_write_tokens: 200},
		liveUsed: 1_000,
	});
	assert.equal(anomalous.anomalousCacheRead, true);
	assert.equal(anomalous.raw.cacheReadTokens, 9_500);
	assert.equal(anomalous.raw.inputTokens, 12_000);
	assert.equal(anomalous.normalized.cacheReadTokens, 0);
	assert.equal(anomalous.normalized.cacheWriteTokens, 200);
	assert.equal(anomalous.normalized.uncachedInputTokens, 800);
	assert.equal(anomalous.normalized.inputTokens, 800);
	assert.equal(anomalous.normalized.outputTokens, 90);
	assert.deepEqual(toAnthropicUsage(anomalous.normalized), {
		input_tokens: 800,
		output_tokens: 90,
		cache_read_input_tokens: 0,
		cache_creation_input_tokens: 200,
	});

	const anomalousHighWrite = normalizeTurnUsage({
		raw: {input_tokens: 20_000, output_tokens: 40, cache_read_tokens: 15_000, cache_write_tokens: 2_000},
		liveUsed: 1_000,
	});
	assert.equal(anomalousHighWrite.anomalousCacheRead, true);
	assert.equal(anomalousHighWrite.normalized.cacheReadTokens, 0);
	assert.equal(anomalousHighWrite.normalized.uncachedInputTokens, 1_000);

	const fakeErr = classifyConnectError('resource_exhausted', 'quota');
	assert.equal(isZeroTokenResourceExhausted(fakeErr, anomalous), false);
});


check('history: capGraphemes enforces 2,000-grapheme cap without splitting multi-codepoint emoji or CJK clusters', () => {
	assert.equal(CURSOR_TOOL_RESULT_MAX_GRAPHEMES, 2_000);

	const family = '👨‍👩‍👧‍👦';
	const flag = '🇻🇳';
	const combining = 'e\u0301';
	const cjk = '漢';
	assert.equal(countGraphemes(family), 1);
	assert.equal(countGraphemes(flag), 1);
	assert.equal(countGraphemes(combining), 1);
	assert.equal(countGraphemes(cjk), 1);

	const exact2000 = family.repeat(500) + flag.repeat(500) + combining.repeat(500) + cjk.repeat(500);
	assert.equal(countGraphemes(exact2000), 2_000);
	assert.equal(capGraphemes(exact2000, 2_000), exact2000);

	const over2000 = exact2000 + family.repeat(50);
	const capped = capGraphemes(over2000, 2_000);
	assert.notEqual(capped, over2000);
	assert.ok(capped.startsWith(exact2000), 'must keep first 2,000 complete grapheme clusters intact');
	assert.match(capped, /truncat|cap/i, 'must append visible truncation notice');
	assert.equal(capped.isWellFormed(), true, 'capped string must contain zero lone UTF-16 surrogates');
});

check('history: admitCursorHistory caps tool results at 2,000 graphemes and binary-searches oldest tool results under contextWindow * 4 bytes without deleting any turn', () => {
	const messages = [];
	for (let i = 0; i < 10; i += 1) {
		messages.push({role: 'user', content: `Turn ${i}: inspect file_${i}.txt`});
		messages.push({
			role: 'assistant',
			content: [
				{type: 'text', text: `Reading file_${i}.txt`},
				{type: 'tool_use', id: `tu_${i}`, name: 'read_file', input: {file_path: `file_${i}.txt`}},
			],
		});
		messages.push({
			role: 'user',
			content: [
				{
					type: 'tool_result',
					tool_use_id: `tu_${i}`,
					content: `RESULT_${i}_` + 'x'.repeat(2_500),
				},
			],
		});
	}
	messages.push({role: 'user', content: 'Summarize all 10 files.'});
	const originalSnapshot = JSON.stringify(messages);

	const cappedOnly = admitCursorHistory({
		system: 'You are helpful.',
		messages,
		contextWindow: 200_000,
	});
	assert.equal(cappedOnly.state, 'tool_results_capped');
	assert.equal(cappedOnly.cappedResultCount, 10);
	assert.equal(cappedOnly.blankedResultCount, 0);
	assert.equal(cappedOnly.messages.length, messages.length, 'must NEVER delete turns');
	assert.equal(JSON.stringify(messages), originalSnapshot, 'must NOT mutate caller messages');
	for (let i = 0; i < 10; i += 1) {
		const tr = cappedOnly.messages[i * 3 + 2].content[0];
		assert.equal(tr.tool_use_id, `tu_${i}`);
		assert.match(tr.content, /truncat|cap/i);
	}

	const tight = admitCursorHistory({
		system: 'You are helpful.',
		messages,
		contextWindow: 3_000,
	});
	assert.equal(tight.state, 'oldest_results_blanked');
	assert.ok(tight.estimatedBytes <= 3_000 * 4, `estimatedBytes ${tight.estimatedBytes} must be <= ${3_000 * 4}`);
	assert.ok(tight.blankedResultCount >= 1 && tight.blankedResultCount < 10, `expected partial prefix blanking, got ${tight.blankedResultCount}`);
	assert.equal(tight.messages.length, messages.length, 'must preserve 100% of turns (zero deleted turns)');

	for (let i = 0; i < 10; i += 1) {
		const tr = tight.messages[i * 3 + 2].content[0];
		assert.equal(tr.tool_use_id, `tu_${i}`, 'tool_use_id pairing must remain intact');
		if (i < tight.blankedResultCount) {
			assert.match(tr.content, /blanked|omitted/i, `oldest tool result #${i} should be visibly blanked`);
		} else {
			assert.ok(tr.content.startsWith(`RESULT_${i}_`), `newer tool result #${i} must stay intact`);
		}
	}

	const impossible = admitCursorHistory({
		system: 'You are helpful.',
		messages,
		contextWindow: 200,
	});
	assert.equal(impossible.state, 'cannot_admit_without_deleting_turns');
	assert.equal(impossible.action, 'compact_then_rotate_policy');
	assert.equal(impossible.blankedResultCount, 10);
	assert.equal(impossible.messages.length, messages.length, 'must NEVER delete turns even when over budget');
});


check('rotation: FR-042 compact-before-rotate surfaces once for compaction, rotates up to 3 times, then emits terminal poisoned diagnostic', async () => {
	assert.equal(MAX_CURSOR_CONVERSATION_ROTATIONS, 3);
	assert.equal(CURSOR_CONVERSATION_LRU_MAX, 512);

	const tmp = createTempHome('mod-cursor-rot-');
	const clock = createFakeClock();
	const migrations = [];
	let seq = 0;

	try {
		const store = createConversationRotationStore({
			home: tmp.home,
			now: () => clock.now(),
			generateId: () => `wire-${++seq}`,
			migrateBlobs: (fromId, toId, baseKey) => migrations.push({fromId, toId, baseKey}),
		});

		const initial = store.getOrCreate('conv-alpha');
		assert.equal(initial.wireConversationId, 'wire-1');
		assert.equal(initial.rotationCount, 0);
		assert.equal(initial.compactionAttempted, false);

		clock.advance(1_000);
		const d1 = store.recordZeroTokenExhausted('conv-alpha');
		assert.equal(d1.action, 'compact');
		assert.equal(d1.wireConversationId, 'wire-1');
		assert.equal(d1.rotationCount, 0);
		assert.equal(d1.compactionAttempted, true);
		assert.equal(migrations.length, 0);

		clock.advance(1_000);
		const d2 = store.recordZeroTokenExhausted('conv-alpha');
		assert.equal(d2.action, 'rotate');
		assert.equal(d2.previousWireConversationId, 'wire-1');
		assert.equal(d2.wireConversationId, 'wire-2');
		assert.equal(d2.rotationCount, 1);
		assert.deepEqual(migrations[0], {fromId: 'wire-1', toId: 'wire-2', baseKey: 'conv-alpha'});

		clock.advance(1_000);
		const d3 = store.recordZeroTokenExhausted('conv-alpha');
		assert.equal(d3.action, 'rotate');
		assert.equal(d3.wireConversationId, 'wire-3');
		assert.equal(d3.rotationCount, 2);

		clock.advance(1_000);
		const d4 = store.recordZeroTokenExhausted('conv-alpha');
		assert.equal(d4.action, 'rotate');
		assert.equal(d4.wireConversationId, 'wire-4');
		assert.equal(d4.rotationCount, 3);

		clock.advance(1_000);
		const d5 = store.recordZeroTokenExhausted('conv-alpha');
		assert.equal(d5.action, 'poisoned');
		assert.equal(d5.wireConversationId, 'wire-4');
		assert.equal(d5.rotationCount, 3);
		assert.equal(d5.message, POISONED_CONVERSATION_MESSAGE);
		assert.match(d5.message, /poisoned/i);
		assert.equal(migrations.length, 3);

		await store.flush();
		const {conversationsJson} = getStatePaths(tmp.home);
		assert.equal(statSync(conversationsJson).mode & 0o777, 0o600);
		const persisted = readConversationsState(tmp.home);
		assert.equal(persisted.schemaVersion, 1);
		assert.equal(persisted.maxEntries, 512);
		assert.equal(persisted.entries.length, 1);
		assert.equal(persisted.entries[0].wireConversationId, 'wire-4');
		assert.equal(persisted.entries[0].rotationCount, 3);
		assert.equal(persisted.entries[0].compactionAttempted, true);

		const reloaded = createConversationRotationStore({home: tmp.home, now: () => clock.now()});
		const afterReload = reloaded.recordZeroTokenExhausted('conv-alpha');
		assert.equal(afterReload.action, 'poisoned');
		assert.equal(afterReload.rotationCount, 3);

		chmodSync(conversationsJson, 0o644);
		assert.throws(
			() => createConversationRotationStore({home: tmp.home}),
			(err) =>
				err instanceof StateSecurityError &&
				err.message.includes(`chmod 600 ${conversationsJson}`),
		);
		chmodSync(conversationsJson, 0o600);
	} finally {
		tmp.cleanup();
	}
});

check('rotation: enforces 512-entry LRU eviction order and spares recently-used and pinned entries', async () => {
	const tmp = createTempHome('mod-cursor-lru-');
	const clock = createFakeClock();
	try {
		const store = createConversationRotationStore({home: tmp.home, now: () => clock.now()});

		for (let i = 0; i < 512; i += 1) {
			clock.advance(10);
			store.getOrCreate(`k-${i}`);
		}
		assert.equal(store.size, 512);

		clock.advance(10);
		store.getOrCreate('k-0');
		store.pin('k-1');

		for (let i = 512; i < 517; i += 1) {
			clock.advance(10);
			store.getOrCreate(`k-${i}`);
		}

		assert.equal(store.size, 512);
		await store.flush();
		const persisted = readConversationsState(tmp.home);
		assert.equal(persisted.entries.length, 512);
		const keys = new Set(persisted.entries.map((e) => e.baseConversationKey));

		assert.equal(keys.has('k-0'), true, 'recently touched k-0 must survive eviction');
		assert.equal(keys.has('k-1'), true, 'pinned k-1 must survive eviction');
		for (let i = 2; i <= 6; i += 1) {
			assert.equal(keys.has(`k-${i}`), false, `oldest unpinned k-${i} must be evicted`);
		}
		assert.equal(keys.has('k-516'), true);
		store.unpin('k-1');
	} finally {
		tmp.cleanup();
	}
});


check('kv-store: enforces default constants, SHA-256 addressing, LRU eviction, pinned immunity, and classified capacity failure', () => {
	assert.equal(DEFAULT_MAX_CONVERSATIONS, 64);
	assert.equal(DEFAULT_MAX_BYTES_PER_CONVERSATION, 256 * 1024 * 1024);
	assert.equal(DEFAULT_MAX_TOTAL_BYTES, 1024 * 1024 * 1024);

	const clock = createFakeClock();
	const store = createConversationBlobStore({
		maxConversations: 2,
		maxBytesPerConversation: 100,
		maxTotalBytes: 150,
		now: () => clock.now(),
	});

	const b1 = new Uint8Array(40).fill(1);
	const b2 = new Uint8Array(40).fill(2);
	const b3 = new Uint8Array(40).fill(3);
	const expectedHex1 = crypto.createHash('sha256').update(b1).digest('hex');

	clock.advance(10);
	const r1 = store.put('c1', b1);
	assert.equal(r1.hex, expectedHex1);
	assert.deepEqual(store.get('c1', r1.hex), b1);

	clock.advance(10);
	const r2 = store.put('c1', b2);

	const unpin1 = store.pin('c1', [r1.hex]);
	clock.advance(10);
	const r3 = store.put('c1', b3);
	assert.equal(store.has('c1', r1.hex), true, 'pinned b1 must not be evicted');
	assert.equal(store.has('c1', r2.hex), false, 'unpinned b2 must be evicted under per-conversation cap');
	assert.equal(store.has('c1', r3.hex), true);

	const unpin3 = store.pin('c1', r3.hex);
	const b4 = new Uint8Array(40).fill(4);
	assert.throws(
		() => store.put('c1', b4),
		(err) => err instanceof CursorTransportError && err.category === 'capacity',
	);
	assert.equal(store.has('c1', r1.hex), true);
	assert.equal(store.has('c1', r3.hex), true);

	const c2a = new Uint8Array(70).fill(5);
	clock.advance(10);
	const rc2a = store.put('c2', c2a);
	assert.equal(store.stats().totalBytes, 150);

	const unpinC2 = store.pin('c2', rc2a.hex);
	assert.throws(
		() => store.put('c3', new Uint8Array(10).fill(6)),
		(err) => err instanceof CursorTransportError && err.category === 'capacity',
	);

	unpinC2();
	clock.advance(10);
	const rc3 = store.put('c3', new Uint8Array(30).fill(7));
	assert.equal(store.has('c2', rc2a.hex), false, 'unpinned c2 must be evicted under maxConversations cap');
	assert.equal(store.has('c3', rc3.hex), true);
	assert.equal(store.has('c1', r1.hex), true);

	unpin1();
	unpin3();
	store.deleteConversation('c1');
	store.copyConversation('c3', 'c4');
	assert.deepEqual(store.get('c4', rc3.hex), new Uint8Array(30).fill(7));

	const view = store.createConversationView('c4');
	assert.deepEqual(view.get(rc3.hex), new Uint8Array(30).fill(7));
});


check('connect: createStreamDeduplicator never replays committed text, thinking, signatures, or tool exec IDs across retries', () => {
	const dedup = createStreamDeduplicator();

	assert.deepEqual(dedup.filterInteractionUpdate({thinking_delta: {text: 'Plan A. '}}), {thinking_delta: {text: 'Plan A. '}});
	assert.deepEqual(dedup.filterInteractionUpdate({text_delta: {text: 'Hello, '}}), {text_delta: {text: 'Hello, '}});
	dedup.markCheckpoint();
	assert.deepEqual(dedup.filterInteractionUpdate({text_delta: {text: 'world'}}), {text_delta: {text: 'world'}});
	assert.equal(dedup.isDuplicateExec({id: 1, exec_id: 'exec-abc', read_args: {path: 'a.txt'}}), false);

	dedup.beginRecoveryAttempt();
	assert.equal(dedup.filterInteractionUpdate({thinking_delta: {text: 'Plan A. '}}), null);
	assert.deepEqual(dedup.filterInteractionUpdate({thinking_delta: {text: 'Plan B.'}}), {thinking_delta: {text: 'Plan B.'}});
	assert.equal(dedup.filterInteractionUpdate({text_delta: {text: 'Hello, '}}), null);
	assert.deepEqual(dedup.filterInteractionUpdate({text_delta: {text: 'world! Done.'}}), {text_delta: {text: '! Done.'}});
	assert.equal(dedup.isDuplicateExec({id: 1, exec_id: 'exec-abc', read_args: {path: 'a.txt'}}), true, 'duplicate exec_id must be suppressed');
	assert.equal(dedup.isDuplicateExec({id: 2, exec_id: 'exec-def', read_args: {path: 'b.txt'}}), false, 'new exec_id must pass through');
});

check('connect: runAgentStream performs checkpoint-only ResumeAction recovery on transient failure and does NOT retry without a checkpoint', async () => {
	const observedActions = [];
	let attempt = 0;

	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			attempt += 1;
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				observedActions.push(msg.run_request.action);

				if (attempt === 1) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {thinking_delta: {text: 'Think 1 '}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'Part 1 '}}}));
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							conversation_checkpoint_update: {
								token_details: {used_tokens: 300, max_tokens: 150_000},
							},
						}),
					);
					ctx.sendConnectEndStream({error: {code: 'unavailable', message: 'transient mid-stream drop'}});
					return;
				}

				if (attempt === 2) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {thinking_delta: {text: 'Think 1 '}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {thinking_delta: {text: 'Think 2'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'Part 1 '}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'Part 2'}}}));
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {turn_ended: {input_tokens: 300, output_tokens: 40}},
						}),
					);
					ctx.sendConnectEndStream({});
					return;
				}

				ctx.sendConnectEndStream({error: {code: 'unavailable', message: 'drop before checkpoint'}});
				return;
			}
		},
	});

	try {
		const texts = [];
		const thinkings = [];
		const recoveries = [];

		const result = await runAgentStream({
			baseUrl: h2.url,
			accessToken: 'tok-test',
			requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
			userMessageText: 'hello',
			recoveryBaseDelayMs: 1,
			recoveryMaxDelayMs: 5,
			recoveryJitterMs: 0,
			onRecovery: (info) => recoveries.push(info),
			onInteractionUpdate: (u) => {
				if (u.text_delta?.text) texts.push(u.text_delta.text);
				if (u.thinking_delta?.text) thinkings.push(u.thinking_delta.text);
			},
		});

		assert.equal(recoveries.length, 1);
		assert.equal(observedActions.length, 2);
		assert.ok(observedActions[0].user_message_action, 'attempt 1 must use UserMessageAction');
		assert.ok(observedActions[1].resume_action, 'attempt 2 must use ResumeAction');
		assert.equal(texts.join(''), 'Part 1 Part 2', 'committed text must never duplicate');
		assert.equal(thinkings.join(''), 'Think 1 Think 2', 'committed thinking must never duplicate');
		assert.equal(result.turnEnded?.output_tokens, 40);

		await assert.rejects(
			() =>
				runAgentStream({
					baseUrl: h2.url,
					accessToken: 'tok-test',
					requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
					userMessageText: 'no checkpoint',
					recoveryBaseDelayMs: 1,
					recoveryMaxDelayMs: 5,
					recoveryJitterMs: 0,
				}),
			(err) => err instanceof CursorTransportError && err.category === 'capacity',
		);
		assert.equal(attempt, 3, 'must NOT retry when no server checkpoint was received');
	} finally {
		await h2.close();
	}
});


check('server: POST /v1/messages recovers mid-stream via ResumeAction without duplicating SSE output or tool executions', async () => {
	let attempt = 0;
	const actions = [];

	const harness = await createUs5Harness({
		runHandler: async (stream, _headers, ctx) => {
			attempt += 1;
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				actions.push(msg.run_request.action);

				if (attempt === 1) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'Alpha '}}}));
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							conversation_checkpoint_update: {token_details: {used_tokens: 400, max_tokens: 96_000}},
						}),
					);
					ctx.sendConnectEndStream({error: {code: 'internal', message: 'transient upstream reset'}});
					return;
				}
				ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'Alpha '}}}));
				ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'Beta'}}}));
				ctx.sendConnectFrame(
					encodeMessage('AgentServerMessage', {
						interaction_update: {
							turn_ended: {
								input_tokens: 10_000,
								output_tokens: 30,
								cache_read_tokens: 5_000, 
								cache_write_tokens: 100,
							},
						},
					}),
				);
				ctx.sendConnectEndStream({});
				return;
			}
		},
	});

	try {
		const res = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-recover'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 512,
				stream: true,
				messages: [{role: 'user', content: 'Stream with checkpoint recovery'}],
			}),
		});
		assert.equal(res.status, 200);
		const sseText = await res.text();
		assertRedacted(sseText, [harness.secret, harness.tokens.accessToken, harness.tokens.refreshToken]);
		const events = parseSseEvents(sseText);

		assert.equal(attempt, 2);
		assert.ok(actions[0].user_message_action);
		assert.ok(actions[1].resume_action);

		const combinedText = events
			.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta')
			.map((e) => e.data.delta.text)
			.join('');
		assert.equal(combinedText, 'Alpha Beta', 'SSE text must contain zero duplicated deltas');

		const msgDelta = events.find((e) => e.event === 'message_delta');
		assert.deepEqual(msgDelta.data.usage, {
			input_tokens: 300,
			output_tokens: 30,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 100,
		});

		await harness.catalogService.flush();
		const limits = readContextLimitsState(harness.tmp.home);
		assert.equal(limits.limits['composer-1']?.maxTokens, 96_000);
		recordObservedContextLimit(harness.tmp.home, 'composer-1', 0, harness.clock.now());
		recordObservedContextLimit(harness.tmp.home, 'composer-1', -50, harness.clock.now());
		await flushObservedContextLimits(harness.tmp.home);
		assert.equal(readContextLimitsState(harness.tmp.home).limits['composer-1']?.maxTokens, 96_000);
	} finally {
		await harness.close();
	}
});

check('server: POST /v1/messages enforces FR-042 compact-before-rotate (1st -> 400 compact, 2nd..4th -> seamless rotation, after 3 -> terminal poisoned diagnostic)', async () => {
	const seenConvIds = [];
	let failMode = 'fail_all';
	let succeedOnConvIndex = -1;

	const harness = await createUs5Harness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				const cid = msg.run_request.conversation_id;
				seenConvIds.push(cid);

				if (failMode === 'succeed_on_index' && seenConvIds.length === succeedOnConvIndex) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: `rotated-ok-${cid}`}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 20, output_tokens: 5}}}));
					ctx.sendConnectEndStream({});
					return;
				}
				ctx.sendConnectEndStream({error: {code: 'resource_exhausted', message: 'conversation poisoned'}});
				return;
			}
		},
	});

	try {
		const post = (text) =>
			fetch(`${harness.baseUrl}/v1/messages`, {
				method: 'POST',
				headers: {...harness.headers, 'x-session-id': 'sess-poison-1'},
				body: JSON.stringify({
					model: 'composer-1',
					max_tokens: 256,
					stream: false,
					messages: [{role: 'user', content: text}],
				}),
			});

		const r1 = await post('turn 1');
		assert.equal(r1.status, 400);
		const j1 = await r1.json();
		assert.equal(j1.error.type, 'invalid_request_error');
		assert.match(j1.error.message, /compact|reduce/i);
		assert.equal(seenConvIds.length, 1, '1st failure must NOT rotate immediately');

		failMode = 'succeed_on_index';
		succeedOnConvIndex = 3; 
		const r2 = await post('turn 2 compacted');
		assert.equal(r2.status, 200);
		const j2 = await r2.json();
		assert.match(j2.content[0].text, /^rotated-ok-/);
		assert.equal(seenConvIds.length, 3);
		assert.equal(seenConvIds[0], seenConvIds[1], 'compacted retry must reuse the same wireConversationId first');
		assert.notEqual(seenConvIds[1], seenConvIds[2], 'rotation #1 must use a fresh wireConversationId');

		failMode = 'fail_all';
		const r3 = await post('turn 3 poisoned');
		assert.equal(r3.status, 500);
		const j3 = await r3.json();
		assert.equal(j3.type, 'error');
		assert.equal(j3.error.type, 'api_error');
		assert.equal(j3.error.message, POISONED_CONVERSATION_MESSAGE);

		await harness.srv.rotationStore.flush();
		const persisted = readConversationsState(harness.tmp.home);
		const entry = persisted.entries.find((e) => e.baseConversationKey === 'sess-poison-1');
		assert.ok(entry);
		assert.equal(entry.rotationCount, 3);
		assert.equal(entry.compactionAttempted, true);
		const uniqueWireIds = new Set(seenConvIds);
		assert.equal(uniqueWireIds.size, 4, 'initial + 3 rotations = 4 distinct wire IDs total, NEVER a 4th rotation');
	} finally {
		await harness.close();
	}
});

check('server: cancellation via POST /control/event reports partial usage cleanly in SSE response', async () => {
	let releaseHold;
	const hold = new Promise((r) => {
		releaseHold = r;
	});
	let resolveStarted;
	const started = new Promise((r) => {
		resolveStarted = r;
	});

	const harness = await createUs5Harness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'Partial output...'}}}));
				ctx.sendConnectFrame(
					encodeMessage('AgentServerMessage', {
						conversation_checkpoint_update: {token_details: {used_tokens: 420, max_tokens: 128_000}},
					}),
				);
				ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {token_delta: {tokens: 17}}}));
				resolveStarted();
				await hold;
				return;
			}
		},
	});

	try {
		const streamPromise = fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-cancel-usage'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 512,
				stream: true,
				messages: [{role: 'user', content: 'Long generation'}],
			}),
		});

		await started;
		await new Promise((r) => setTimeout(r, 40));

		const cancelRes = await fetch(`${harness.baseUrl}/control/event`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({type: 'interrupted', sessionId: 'sess-cancel-usage'}),
		});
		assert.equal(cancelRes.status, 202);

		const res = await streamPromise;
		assert.equal(res.status, 200);
		const events = parseSseEvents(await res.text());
		const msgDelta = events.find((e) => e.event === 'message_delta');
		assert.ok(msgDelta, 'cancelled SSE stream must emit message_delta with partial usage');
		assert.equal(msgDelta.data.delta.stop_reason, 'cancelled');
		assert.equal(msgDelta.data.usage.input_tokens, 0);
		assert.equal(msgDelta.data.usage.output_tokens, 17);
		assert.equal(events.at(-1).event, 'message_stop');
	} finally {
		releaseHold();
		await harness.close();
	}
});

check('connect + server: all 6 error categories carry clear user-facing next-action diagnostics', async () => {
	const cases = [
		{err: classifyConnectError('unauthenticated', 'expired'), category: 'authentication', actionRe: /\/cursor login/i},
		{err: classifyConnectError('resource_exhausted', 'rate limit exceeded'), category: 'rate_limit', actionRe: /retry|backoff/i},
		{err: classifyConnectError('unavailable', 'overloaded'), category: 'capacity', actionRe: /retry later|another.*model/i},
		{err: classifyConnectError('resource_exhausted', 'context length limit exceeded'), category: 'context', actionRe: /reduce|compact/i},
		{err: classifyConnectError('invalid_argument', 'bad field'), category: 'malformed_protocol', actionRe: /protocol|report/i},
		{err: classifyH2Error(null, 464), category: 'network_proxy', actionRe: /direct HTTP\/2/i},
	];

	for (const tc of cases) {
		assert.equal(tc.err.category, tc.category);
		assert.ok(typeof tc.err.action === 'string' && tc.err.action.length > 0);
		assert.match(tc.err.message, tc.actionRe, `Category ${tc.category} message must contain next-action guidance: ${tc.err.message}`);
	}

	let nextError = null;
	const harness = await createUs5Harness({
		runHandler: async (stream, _headers, ctx) => {
			if (nextError.httpStatus) {
				stream.respond({':status': nextError.httpStatus, 'content-type': 'text/plain'});
				stream.end('Protocol mismatch');
				return;
			}
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				if (nextError.emitUsage) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							conversation_checkpoint_update: {token_details: {used_tokens: 100, max_tokens: 128_000}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {token_delta: {tokens: 10}},
						}),
					);
				}
				ctx.sendConnectEndStream({error: {code: nextError.code, message: nextError.message}});
				return;
			}
		},
	});

	try {
		const crsrLeak = 'crsr_error_envelope_leak_guard_777';
		const leakSuffix = ` [${harness.secret} ${harness.tokens.accessToken} ${harness.tokens.refreshToken} ${crsrLeak}]`;
		const allSecrets = [harness.secret, harness.tokens.accessToken, harness.tokens.refreshToken, crsrLeak];

		const httpCases = [
			{code: 'resource_exhausted', message: `rate limit exceeded${leakSuffix}`, emitUsage: true, expectedStatus: 429, expectedType: 'rate_limit_error', re: /retry|backoff/i},
			{code: 'unavailable', message: `overloaded${leakSuffix}`, emitUsage: false, expectedStatus: 529, expectedType: 'overloaded_error', re: /retry later|another.*model/i},
			{code: 'resource_exhausted', message: `context length limit exceeded${leakSuffix}`, emitUsage: true, expectedStatus: 400, expectedType: 'invalid_request_error', re: /reduce|compact/i},
			{code: 'invalid_argument', message: `bad field${leakSuffix}`, emitUsage: false, expectedStatus: 400, expectedType: 'invalid_request_error', re: /protocol|report/i},
			{httpStatus: 464, expectedStatus: 502, expectedType: 'api_error', re: /HTTP\/2|464/i},
		];

		for (const hc of httpCases) {
			nextError = hc;
			const res = await fetch(`${harness.baseUrl}/v1/messages`, {
				method: 'POST',
				headers: {...harness.headers, 'x-session-id': `sess-err-${hc.expectedStatus}-${hc.code ?? 'h2'}`},
				body: JSON.stringify({
					model: 'composer-1',
					max_tokens: 256,
					stream: false,
					messages: [{role: 'user', content: 'trigger error'}],
				}),
			});
			assert.equal(res.status, hc.expectedStatus, `expected HTTP ${hc.expectedStatus} for ${hc.code ?? hc.httpStatus}`);
			const rawBody = await res.text();
			assertRedacted(rawBody, allSecrets);
			const json = JSON.parse(rawBody);
			assert.equal(json.error.type, hc.expectedType);
			assert.match(json.error.message, hc.re);
		}

		harness.authService.markReauthRequired('revoked', `Session revoked${leakSuffix}; run /cursor login.`);
		const resAuth = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-err-401-auth'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				messages: [{role: 'user', content: 'trigger auth error'}],
			}),
		});
		assert.equal(resAuth.status, 401);
		const rawAuthBody = await resAuth.text();
		assertRedacted(rawAuthBody, allSecrets);
		const authJson = JSON.parse(rawAuthBody);
		assert.equal(authJson.error.type, 'authentication_error');
		assert.match(authJson.error.message, /\/cursor login/i);
	} finally {
		await harness.close();
	}
});

check('server: lower observed context limit immediately drives next-turn history admission and KV blob serving without deleting turns', async () => {
	let turnCount = 0;
	const servedTurn2Blobs = [];

	const harness = await createUs5Harness({
		runHandler: async (stream, _headers, ctx) => {
			turnCount += 1;
			const thisTurn = turnCount;
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			let pendingBlobs = 0;
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					if (thisTurn === 1) {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								conversation_checkpoint_update: {token_details: {used_tokens: 500, max_tokens: 2_000}},
							}),
						);
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'turn1-ok'}}}));
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 500, output_tokens: 5}}}));
						ctx.sendConnectEndStream({});
						return;
					}
					const blobIds = msg.run_request.conversation_state?.root_prompt_messages_json ?? [];
					pendingBlobs = blobIds.length;
					for (let i = 0; i < blobIds.length; i += 1) {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								kv_server_message: {id: i + 1, get_blob_args: {blob_id: blobIds[i]}},
							}),
						);
					}
					continue;
				}
				if (msg.kv_client_message?.get_blob_result?.blob_data) {
					servedTurn2Blobs.push(JSON.parse(new TextDecoder().decode(msg.kv_client_message.get_blob_result.blob_data)));
					pendingBlobs -= 1;
					if (pendingBlobs === 0) {
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'turn2-admitted'}}}));
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 800, output_tokens: 10}}}));
						ctx.sendConnectEndStream({});
						return;
					}
				}
			}
		},
	});

	try {
		const r1 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-admit'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				messages: [{role: 'user', content: 'hi'}],
			}),
		});
		assert.equal(r1.status, 200);

		const historyMessages = [];
		for (let i = 0; i < 6; i += 1) {
			historyMessages.push({role: 'user', content: `Read file ${i}`});
			historyMessages.push({
				role: 'assistant',
				content: [{type: 'tool_use', id: `admit_tu_${i}`, name: 'read_file', input: {file_path: `f${i}.txt`}}],
			});
			historyMessages.push({
				role: 'user',
				content: [{type: 'tool_result', tool_use_id: `admit_tu_${i}`, content: `BODY_${i}_` + 'z'.repeat(2_500)}],
			});
		}
		historyMessages.push({role: 'user', content: 'Done?'});

		const r2 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-admit'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				messages: historyMessages,
			}),
		});
		assert.equal(r2.status, 200);

		const toolBlobs = servedTurn2Blobs.filter((b) => b.role === 'tool');
		assert.equal(toolBlobs.length, 6, 'all 6 tool turns must be preserved');
		assert.match(toolBlobs[0].content[0].result, /blanked/i, 'oldest tool result must be blanked under observed 2,000-token ceiling');
		assert.match(toolBlobs[5].content[0].result, /truncat|cap/i, 'newest oversized tool result must be grapheme-capped');
		assert.ok(toolBlobs[5].content[0].result.startsWith('BODY_5_'), 'newest tool result body must remain preserved');
	} finally {
		await harness.close();
	}
});

check('connect: checkpoint recovery suppresses duplicate tool exec_id on resumed stream', async () => {
	let attempt = 0;
	const seenExecIds = [];

	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			attempt += 1;
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;

				if (attempt === 1) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {id: 10, exec_id: 'exec-unique-1', read_args: {path: 'a.txt'}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							conversation_checkpoint_update: {token_details: {used_tokens: 200, max_tokens: 128_000}},
						}),
					);
					ctx.sendConnectEndStream({error: {code: 'unavailable', message: 'transient drop'}});
					return;
				}
				ctx.sendConnectFrame(
					encodeMessage('AgentServerMessage', {
						exec_server_message: {id: 10, exec_id: 'exec-unique-1', read_args: {path: 'a.txt'}},
					}),
				);
				ctx.sendConnectFrame(
					encodeMessage('AgentServerMessage', {
						exec_server_message: {id: 11, exec_id: 'exec-unique-2', read_args: {path: 'b.txt'}},
					}),
				);
				ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 200, output_tokens: 10}}}));
				ctx.sendConnectEndStream({});
				return;
			}
		},
	});

	try {
		await runAgentStream({
			baseUrl: h2.url,
			accessToken: 'tok-test',
			requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
			userMessageText: 'run tools',
			recoveryBaseDelayMs: 1,
			recoveryMaxDelayMs: 5,
			recoveryJitterMs: 0,
			onExecServerMessage: (exec) => {
				seenExecIds.push(exec.exec_id);
			},
		});
		assert.deepEqual(seenExecIds, ['exec-unique-1', 'exec-unique-2'], 'duplicate tool exec_id must never execute twice');
	} finally {
		await h2.close();
	}
});



check('R022: isZeroTokenResourceExhausted returns true with liveUsedTokens: 50000 and zero billed tokens', () => {
	const err = new CursorTransportError('resource exhausted', {
		category: 'rate_limit',
		code: 'resource_exhausted',
		retryable: true,
	});

	assert.equal(
		isZeroTokenResourceExhausted(err, {
			liveUsedTokens: 50_000,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		}),
		true,
	);
	assert.equal(
		isZeroTokenResourceExhausted(err, {
			liveUsed: 50_000,
			input_tokens: 0,
			output_tokens: 0,
		}),
		true,
	);

	assert.equal(
		isZeroTokenResourceExhausted(err, {
			liveUsedTokens: 50_000,
			anomalousCacheRead: true,
		}),
		false,
	);

	assert.equal(
		isZeroTokenResourceExhausted(err, {
			liveUsedTokens: 50_000,
			outputTokens: 1,
		}),
		false,
	);
	assert.equal(
		isZeroTokenResourceExhausted(err, {
			liveUsedTokens: 50_000,
			cacheReadTokens: 100,
		}),
		false,
	);
});


check('R039 & R036: pinned capacity throws typed capacity error instead of self-evicting, createAndPin is atomic, and writes coalesce asynchronously', async () => {
	const tmp = createTempHome('r039-');
	try {
		const clock = createFakeClock(Date.UTC(2026, 11, 18, 18, 0, 0));
		const store = createConversationRotationStore({
			home: tmp.home,
			now: () => clock.now(),
			maxEntries: 512,
		});

		const unpins = [];
		for (let i = 0; i < 512; i += 1) {
			clock.advance(1);
			const {entry, unpin} = store.createAndPin(`pinned-${i}`);
			unpins.push(unpin);
			assert.equal(entry.baseConversationKey, `pinned-${i}`);
		}
		assert.equal(store.size, 512);

		assert.throws(
			() => store.getOrCreate('overflow-513'),
			(err) =>
				err instanceof CursorTransportError &&
				err.category === 'capacity' &&
				err.code === 'conversation_rotation_capacity_exceeded',
		);
		assert.throws(
			() => store.createAndPin('overflow-513-pin'),
			(err) =>
				err instanceof CursorTransportError &&
				err.category === 'capacity' &&
				err.code === 'conversation_rotation_capacity_exceeded',
		);
		assert.equal(store.size, 512);
		assert.equal(store.peek('overflow-513'), null);
		assert.equal(store.peek('pinned-0')?.baseConversationKey, 'pinned-0');

		unpins[0]();
		const {entry: created} = store.createAndPin('overflow-513');
		assert.equal(created.baseConversationKey, 'overflow-513');
		assert.equal(store.size, 512);
		assert.equal(store.peek('pinned-0'), null);

		await store.flush();
		assert.ok(
			store.persistWriteCount < 50,
			`expected coalesced writes << 513, got ${store.persistWriteCount}`,
		);
		const persisted = readConversationsState(tmp.home);
		assert.equal(persisted.entries.length, 512);
		assert.ok(persisted.entries.some((e) => e.baseConversationKey === 'overflow-513'));
	} finally {
		tmp.cleanup();
	}
});


check('R040: KV store verifies SHA-256 on set/put and defensively copies bytes on ingress and egress', () => {
	const kv = createConversationBlobStore();
	const payload = new Uint8Array([10, 20, 30, 40]);

	const putRes = kv.put('conv-1', payload);
	payload[0] = 99;
	putRes.bytes[1] = 88;

	const fetched1 = kv.get('conv-1', putRes.hex);
	assert.deepEqual(Array.from(fetched1), [10, 20, 30, 40]);

	fetched1[2] = 77;
	const fetched2 = kv.get('conv-1', putRes.hex);
	assert.deepEqual(Array.from(fetched2), [10, 20, 30, 40]);

	const input2 = new Uint8Array([1, 2, 3]);
	const put2 = kv.put('conv-2', input2);
	const input2Copy = new Uint8Array([1, 2, 3]);
	kv.set('conv-3', put2.hex, input2Copy);
	input2Copy[0] = 255;
	assert.deepEqual(Array.from(kv.get('conv-3', put2.hex)), [1, 2, 3]);

	const wrongKey = '0'.repeat(64);
	assert.throws(
		() => kv.set('conv-1', wrongKey, new Uint8Array([5, 6, 7])),
		(err) =>
			err instanceof CursorTransportError &&
			err.category === 'malformed_protocol' &&
			err.code === 'kv_blob_digest_mismatch',
	);
	assert.throws(
		() => kv.put('conv-1', new Uint8Array([5, 6, 7]), {key: wrongKey}),
		(err) =>
			err instanceof CursorTransportError &&
			err.category === 'malformed_protocol' &&
			err.code === 'kv_blob_digest_mismatch',
	);
	assert.equal(kv.get('conv-1', wrongKey), undefined);
});


check('R041: admitCursorHistory includes prefixBytes and operatingPrefix/tools overhead in contextWindow * 4 byte budget', () => {
	const messages = [
		{role: 'user', content: 'run tools'},
		{role: 'assistant', content: [{type: 'tool_use', id: 't1', name: 'Read', input: {file_path: 'a.txt'}}]},
		{role: 'user', content: [{type: 'tool_result', tool_use_id: 't1', content: 'X'.repeat(300)}]},
		{role: 'assistant', content: [{type: 'tool_use', id: 't2', name: 'Read', input: {file_path: 'b.txt'}}]},
		{role: 'user', content: [{type: 'tool_result', tool_use_id: 't2', content: 'Y'.repeat(300)}]},
	];

	const withoutPrefix = admitCursorHistory({messages, contextWindow: 300});
	assert.equal(withoutPrefix.state, 'within_budget');
	assert.equal(withoutPrefix.overheadBytes, 0);
	assert.equal(withoutPrefix.blankedResultCount, 0);

	const withPrefix = admitCursorHistory({messages, contextWindow: 300, prefixBytes: 300});
	assert.equal(withPrefix.state, 'oldest_results_blanked');
	assert.equal(withPrefix.overheadBytes, 300);
	assert.ok(withPrefix.estimatedBytes <= 1_200, `total bytes (${withPrefix.estimatedBytes}) must fit within 1,200`);
	assert.ok(withPrefix.blankedResultCount >= 1, 'must blank oldest tool result once prefixBytes consumes budget');
	assert.equal(withPrefix.messages.length, messages.length, 'must never delete turns');

	const manyTools = Array.from({length: 12}, (_, i) => ({name: `tool_with_long_descriptive_name_${i}`}));
	const withTools = admitCursorHistory({
		messages: [{role: 'user', content: 'hi'}],
		contextWindow: 1_000,
		tools: manyTools,
		modelId: 'composer-1',
	});
	assert.equal(withTools.state, 'within_budget');
	assert.ok(withTools.overheadBytes > 200, `expected operating prefix + tools overhead > 200 bytes, got ${withTools.overheadBytes}`);
	assert.ok(withTools.estimatedBytes > withTools.overheadBytes);
});


check('R038: catalog single-flight refresh cancels only the cancelling caller, aborts upstream only when all callers cancel or abortAll() is called', async () => {
	const tmp = createTempHome('r038-');
	try {
		const clock = createFakeClock(Date.UTC(2026, 11, 18, 19, 0, 0));
		let fetchCalls = 0;
		let resolveFetch = null;
		let upstreamSignals = [];

		const catalog = createCatalogService({
			home: tmp.home,
			clock: () => clock.now(),
			authService: {
				getValidAccessToken: async () => 'tok-r038',
				getCurrentAccountId: () => 'acc-r038',
				markReauthRequired: () => {},
			},
			fetchUsableModels: ({signal}) => {
				fetchCalls += 1;
				upstreamSignals.push(signal);
				return new Promise((resolve, reject) => {
					resolveFetch = resolve;
					signal?.addEventListener('abort', () => {
						const err = new Error('upstream aborted');
						err.name = 'AbortError';
						reject(err);
					}, {once: true});
				});
			},
		});

		const acA = new AbortController();
		const acB = new AbortController();
		const pA = catalog.refresh({force: true, signal: acA.signal});
		const pB = catalog.refresh({force: true, signal: acB.signal});
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls, 1, 'single-flight must share one upstream request');

		acA.abort();
		await assert.rejects(() => pA, (err) => err.name === 'AbortError');
		assert.equal(upstreamSignals[0].aborted, false, 'upstream must NOT abort while Caller B is still waiting');

		resolveFetch([{model_id: 'composer-1', display_name: 'Composer 1', supports_thinking: false, supports_max_mode: false}]);
		const resB = await pB;
		assert.equal(resB.models.data.length, 1);
		assert.equal(resB.models.data[0].id, 'composer-1');

		const ac1 = new AbortController();
		const ac2 = new AbortController();
		const p1 = catalog.refresh({force: true, signal: ac1.signal});
		const p2 = catalog.refresh({force: true, signal: ac2.signal});
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls, 2);

		ac1.abort();
		await assert.rejects(() => p1, (err) => err.name === 'AbortError');
		assert.equal(upstreamSignals[1].aborted, false);
		ac2.abort();
		await assert.rejects(() => p2, (err) => err.name === 'AbortError');
		assert.equal(upstreamSignals[1].aborted, true, 'upstream must abort once all active waiters cancel');

		const pShutdown = catalog.refresh({force: true});
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls, 3);
		catalog.abortAll();
		assert.equal(upstreamSignals[2].aborted, true, 'abortAll() must abort upstream controller');
		await assert.rejects(() => pShutdown, (err) => err.name === 'AbortError' || err.category === 'cancelled');
	} finally {
		tmp.cleanup();
	}
});


check('R035: intermediate tool_use suspension and early cancellation report 0 input_tokens instead of liveUsed occupancy', async () => {
	const harness = await createUs5Harness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				ctx.sendConnectFrame(
					encodeMessage('AgentServerMessage', {
						conversation_checkpoint_update: {token_details: {used_tokens: 50_000, max_tokens: 200_000}},
					}),
				);
				ctx.sendConnectFrame(
					encodeMessage('AgentServerMessage', {
						exec_server_message: {id: 77, shell_args: {command: 'echo hi'}},
					}),
				);
				return;
			}
		},
	});

	try {
		const res = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r035'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				tools: [{name: 'shell_command', description: 'Run shell', input_schema: {type: 'object', properties: {}}}],
				messages: [{role: 'user', content: 'run tool'}],
			}),
		});
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.stop_reason, 'tool_use');
		assert.equal(body.usage.input_tokens, 0);
		assert.equal(body.usage.output_tokens, 0);
		assert.equal(body.usage.cache_read_input_tokens, 0);
		assert.equal(body.usage.cache_creation_input_tokens, 0);
	} finally {
		await harness.close();
	}
});


check('R041: server POST /v1/messages passes operating prefix overhead into admitCursorHistory', async () => {
	const capturedBlobs = [];
	const harness = await createUs5Harness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					const blobIds = msg.run_request.conversation_state?.root_prompt_messages_json ?? [];
					for (let i = 0; i < blobIds.length; i += 1) {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								kv_server_message: {id: i + 1, get_blob_args: {blob_id: blobIds[i]}},
							}),
						);
					}
				} else if (msg.kv_client_message?.get_blob_result?.blob_data) {
					capturedBlobs.push(Buffer.from(msg.kv_client_message.get_blob_result.blob_data).toString('utf8'));
					if (capturedBlobs.length >= 4) {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'admitted-ok'}}}),
						);
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 10, output_tokens: 2}}}),
						);
						ctx.sendConnectEndStream({});
						return;
					}
				}
			}
		},
	});

	try {
		harness.catalogService.recordObservedContextLimit('composer-1', 400);
		await harness.catalogService.flush();

		const manyTools = Array.from({length: 40}, (_, i) => ({
			name: `custom_workspace_tool_number_${i}`,
			description: 'desc',
			input_schema: {type: 'object', properties: {}},
		}));

		const res = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r041'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: manyTools,
				messages: [
					{role: 'user', content: 'step 1'},
					{role: 'assistant', content: [{type: 'tool_use', id: 'tu_r041_1', name: 'custom_workspace_tool_number_0', input: {}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: 'tu_r041_1', content: 'R041_PAYLOAD_' + 'a'.repeat(900)}]},
					{role: 'assistant', content: 'noted'},
					{role: 'user', content: 'continue'},
				],
			}),
		});
		assert.equal(res.status, 200);
		const joined = capturedBlobs.join('\n');
		assert.ok(
			joined.includes('[earlier tool result blanked to fit context budget]'),
			'R041: operating prefix overhead must trigger blanking of oldest tool_result when combined bytes exceed contextWindow * 4',
		);
	} finally {
		await harness.close();
	}
});


check('R041: admitCursorHistory with measureRootPromptBlobBytes keeps exact unique KV blobs <= contextWindow * 4 with zero expansion overshoot', () => {
	const tools = Array.from({length: 16}, (_, i) => ({
		name: `workspace_tool_${i}`,
		description: 'Tool for workspace operations',
		input_schema: {type: 'object', properties: {path: {type: 'string'}}},
	}));
	const modelId = 'composer-1';
	const system = 'You are an expert software engineer operating inside Command Code.';

	const messages = [];
	for (let i = 0; i < 12; i += 1) {
		messages.push({role: 'user', content: `Inspect module ${i} and verify its exports.`});
		messages.push({
			role: 'assistant',
			content: [
				{
					type: 'tool_use',
					id: `tu_exp_${i}`,
					name: `workspace_tool_${i % 4}`,
					input: {path: `packages/mod-cursor/src/module_${i}.mjs`, depth: 3},
				},
			],
		});
		messages.push({
			role: 'user',
			content: [
				{
					type: 'tool_result',
					tool_use_id: `tu_exp_${i}`,
					content: [
						{type: 'text', text: `LINE_${i}_A:` + 'a'.repeat(700)},
						{type: 'text', text: `LINE_${i}_B:` + 'b'.repeat(700)},
					],
				},
			],
		});
	}
	messages.push({role: 'user', content: 'Provide final summary.'});

	const contextWindow = 2_000;
	const byteBudget = contextWindow * 4;

	const admitted = admitCursorHistory({
		system,
		messages,
		contextWindow,
		measureBytes: (candSystem, candMessages) =>
			measureRootPromptBlobBytes({
				system: candSystem,
				messages: candMessages,
				tools,
				modelId,
			}),
	});

	assert.equal(admitted.state, 'oldest_results_blanked');
	assert.equal(admitted.messages.length, messages.length, 'must preserve 100% of turns');
	assert.ok(admitted.blankedResultCount >= 1 && admitted.blankedResultCount < 12);

	const prompt = buildRootPromptMessagesJson({
		system: admitted.system,
		messages: admitted.messages,
		tools,
		modelId,
	});
	let exactUniqueKvBytes = 0;
	for (const bytes of prompt.blobs.values()) {
		exactUniqueKvBytes += bytes.byteLength;
	}

	assert.equal(
		admitted.estimatedBytes,
		exactUniqueKvBytes,
		'admitCursorHistory estimatedBytes must match exact unique KV blob UTF-8 byte sum',
	);
	assert.ok(
		exactUniqueKvBytes <= byteBudget,
		`exact unique KV blob bytes (${exactUniqueKvBytes}) must be <= contextWindow * 4 (${byteBudget})`,
	);
});


check('Slice 2: background persistence write failures in catalog.mjs and rotation.mjs surface on flush() and retain snapshot for retry', async () => {
	const tmpCat = createTempHome('mod-cursor-cat-err-');
	try {
		const {contextLimitsJson} = getStatePaths(tmpCat.home);
		recordObservedContextLimit(tmpCat.home, 'composer-1', 150_000);
		await flushObservedContextLimits(tmpCat.home);

		rmSync(contextLimitsJson, {force: true});
		mkdirSync(contextLimitsJson, {recursive: true});
		writeFileSync(join(contextLimitsJson, 'blocker'), 'block');

		recordObservedContextLimit(tmpCat.home, 'composer-1', 90_000);
		await new Promise((r) => setTimeout(r, 30));

		await assert.rejects(
			() => flushObservedContextLimits(tmpCat.home),
			(err) => {
				assert.ok(err && typeof err.code === 'string', 'flush() must reject with real filesystem write error');
				return true;
			},
		);

		rmSync(contextLimitsJson, {recursive: true, force: true});
		await flushObservedContextLimits(tmpCat.home);
		const persisted = readContextLimitsState(tmpCat.home);
		assert.equal(persisted.limits['composer-1']?.maxTokens, 90_000);
	} finally {
		tmpCat.cleanup();
	}

	const tmpRot = createTempHome('mod-cursor-rot-err-');
	try {
		const {conversationsJson} = getStatePaths(tmpRot.home);
		const store = createConversationRotationStore({home: tmpRot.home});
		store.getOrCreate('conv-ok');
		await store.flush();

		rmSync(conversationsJson, {force: true});
		mkdirSync(conversationsJson, {recursive: true});
		writeFileSync(join(conversationsJson, 'blocker'), 'block');

		store.getOrCreate('conv-failed-write');
		await new Promise((r) => setTimeout(r, 30));

		await assert.rejects(
			() => store.flush(),
			(err) => {
				assert.ok(err && typeof err.code === 'string', 'rotation store flush() must reject with real filesystem write error');
				return true;
			},
		);

		rmSync(conversationsJson, {recursive: true, force: true});
		await store.flush();
		const persisted = readConversationsState(tmpRot.home);
		assert.ok(
			persisted.entries.some((e) => e.baseConversationKey === 'conv-failed-write'),
			'retained failed snapshot must persist once destination recovers',
		);
	} finally {
		tmpRot.cleanup();
	}
});


const passed = [];
for (const [name, fn] of suite) {
	await fn();
	passed.push(name);
}

console.log(`\n✓ mod-cursor history-and-usage test — ${passed.length} checks passed\n`);
for (const name of passed) console.log(`  ✓ ${name}`);
console.log('');
