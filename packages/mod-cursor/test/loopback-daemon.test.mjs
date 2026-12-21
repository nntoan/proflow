#!/usr/bin/env node

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
	assertRedacted,
	createFakeClock,
	createMockHttp2ConnectServer,
	createTempHome,
	makeHexSecret,
	makeJwt,
} from './helpers.mjs';
import {decodeMessage, decodeValue, encodeMessage} from '../scripts/cursor-proxy/proto.mjs';
import {getUsableModels} from '../scripts/cursor-proxy/connect.mjs';
import {createAuthService} from '../scripts/cursor-proxy/auth.mjs';
import {createCatalogService} from '../scripts/cursor-proxy/catalog.mjs';
import {
	getStatePaths,
	readContextLimitsState,
	writeAuthState,
} from '../scripts/cursor-proxy/state.mjs';
import {createLoopbackServer} from '../scripts/cursor-proxy/server.mjs';

const suite = [];
const check = (name, fn) => suite.push([name, fn]);

function rawVarint(n) {
	let v = BigInt(n);
	const out = [];
	while (v >= 0x80n) {
		out.push(Number((v & 0x7fn) | 0x80n));
		v >>= 7n;
	}
	out.push(Number(v));
	return Uint8Array.from(out);
}

function concatBytes(...arrays) {
	const total = arrays.reduce((sum, a) => sum + a.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const a of arrays) {
		out.set(a, offset);
		offset += a.byteLength;
	}
	return out;
}

function encodeThinkingCompletedWithSignature(durationMs, signature) {
	const base = encodeMessage('ThinkingCompletedUpdate', {thinking_duration_ms: durationMs});
	let thinkingCompletedBytes = base;
	if (signature) {
		const sigUtf8 = new TextEncoder().encode(signature);
		thinkingCompletedBytes = concatBytes(
			base,
			rawVarint((2 << 3) | 2),
			rawVarint(sigUtf8.byteLength),
			sigUtf8,
		);
	}
	const interactionBytes = concatBytes(
		rawVarint((5 << 3) | 2),
		rawVarint(thinkingCompletedBytes.byteLength),
		thinkingCompletedBytes,
	);
	return concatBytes(
		rawVarint((1 << 3) | 2),
		rawVarint(interactionBytes.byteLength),
		interactionBytes,
	);
}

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

function seedAuthenticatedSession(home, clock) {
	const accessToken = makeJwt({
		sub: 'user_loopback',
		email: 'loopback@example.com',
		exp: Math.floor((clock.now() + 3_600_000) / 1000),
	});
	const refreshToken = makeJwt({sub: 'user_loopback', typ: 'rt'});
	writeAuthState(home, {
		schemaVersion: 1,
		authMethod: 'pkce_browser',
		accessToken,
		refreshToken,
		expiresAt: clock.now() + 3_300_000,
		refreshable: true,
		accountId: 'user_loopback',
		email: 'loopback@example.com',
		updatedAt: new Date(clock.now()).toISOString(),
	});
	return {accessToken, refreshToken};
}

const DEFAULT_RAW_MODELS = [
	{model_id: 'claude-sonnet-4-thinking-low', display_name: 'Claude Sonnet 4 (Low)'},
	{model_id: 'claude-sonnet-4-thinking-medium', display_name: 'Claude Sonnet 4 (Medium)'},
	{model_id: 'claude-sonnet-4-thinking-high', display_name: 'Claude Sonnet 4 (High)'},
	{model_id: 'composer-1', display_name: 'Composer 1'},
];

async function createDaemonHarness({
	runHandler,
	rawModels = DEFAULT_RAW_MODELS,
	authenticated = true,
	serverOptions = {},
	authOptions = {},
	catalogOptions = {},
} = {}) {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const secret = makeHexSecret();
	const tokens = authenticated ? seedAuthenticatedSession(tmp.home, clock) : null;

	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': async (_stream, _headers, ctx) => {
			await ctx.readBody();
			ctx.sendUnaryProto(encodeMessage('GetUsableModelsResponse', {models: rawModels}));
		},
		'/agent.v1.AgentService/Run': runHandler ?? (async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'default ok'}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {turn_ended: {input_tokens: 10, output_tokens: 5}},
						}),
					);
					ctx.sendConnectEndStream({});
					break;
				}
			}
		}),
	});

	const authService = createAuthService({
		home: tmp.home,
		clock: () => clock.now(),
		...authOptions,
	});
	const catalogService = createCatalogService({
		home: tmp.home,
		authService,
		clock: () => clock.now(),
		fetchUsableModels: ({accessToken, timeoutMs, signal}) =>
			getUsableModels({baseUrl: h2.url, accessToken, timeoutMs, signal}),
		...catalogOptions,
	});
	authService.setOnLogout(() => catalogService.clearForLogout());

	const srv = createLoopbackServer({
		home: tmp.home,
		secret,
		apiBaseUrl: h2.url,
		authService,
		catalogService,
		clock: () => clock.now(),
		...serverOptions,
	});
	await srv.listen(0);

	if (authenticated) {
		await catalogService.refresh();
	}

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


check('loopback: GET /v1/models and GET /models return exact account catalog', async () => {
	const harness = await createDaemonHarness();
	try {
		const res1 = await fetch(`${harness.baseUrl}/v1/models`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		});
		assert.equal(res1.status, 200);
		const body1 = await res1.json();

		const res2 = await fetch(`${harness.baseUrl}/models`, {
			headers: {'x-api-key': harness.secret},
		});
		assert.equal(res2.status, 200);
		const body2 = await res2.json();

		assert.deepEqual(body1, body2);
		assert.equal(body1.object, 'list');
		assert.deepEqual(
			body1.data.map((m) => m.id).sort(),
			['claude-sonnet-4', 'composer-1'],
		);

		const sonnet = body1.data.find((m) => m.id === 'claude-sonnet-4');
		assert.deepEqual(sonnet.reasoning_efforts, ['low', 'medium', 'high']);
		assert.equal(sonnet.supports_reasoning, true);
		assert.equal(sonnet.owned_by, 'cursor');

		const composer = body1.data.find((m) => m.id === 'composer-1');
		assert.deepEqual(composer.reasoning_efforts, []);
		assert.equal(composer.supports_reasoning, false);
	} finally {
		await harness.close();
	}
});


check('loopback: POST /v1/messages stream=true emits exact ordered Anthropic SSE sequence with thinking, signature, text, and 4-category usage', async () => {
	const harness = await createDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {thinking_delta: {text: 'Step 1: '}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {thinking_delta: {text: 'plan carefully.'}},
						}),
					);
					ctx.sendConnectFrame(encodeThinkingCompletedWithSignature(420, 'sig_opaque_abc123'));
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'Hello, '}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'world!'}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							conversation_checkpoint_update: {
								token_details: {used_tokens: 500, max_tokens: 180_000},
							},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {
								turn_ended: {
									input_tokens: 200,
									output_tokens: 45,
									cache_read_tokens: 60,
									cache_write_tokens: 20,
								},
							},
						}),
					);
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const res = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'claude-sonnet-4',
				max_tokens: 4096,
				stream: true,
				output_config: {effort: 'high'},
				system: 'You are concise.',
				messages: [{role: 'user', content: 'Say hello'}],
			}),
		});

		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/i);
		assert.equal(res.headers.get('cache-control'), 'no-store');

		const rawSse = await res.text();
		assertRedacted(rawSse, [harness.secret, harness.tokens.accessToken, harness.tokens.refreshToken]);

		const events = parseSseEvents(rawSse);
		assert.deepEqual(
			events.map((e) => e.event),
			[
				'message_start',
				'content_block_start',
				'content_block_delta',
				'content_block_delta',
				'content_block_delta',
				'content_block_stop',
				'content_block_start',
				'content_block_delta',
				'content_block_delta',
				'content_block_stop',
				'message_delta',
				'message_stop',
			],
		);

		const msgStart = events[0].data;
		assert.equal(msgStart.type, 'message_start');
		assert.match(msgStart.message.id, /^msg_/);
		assert.equal(msgStart.message.role, 'assistant');
		assert.equal(msgStart.message.model, 'claude-sonnet-4');
		assert.deepEqual(msgStart.message.content, []);
		assert.equal(msgStart.message.stop_reason, null);
		assert.deepEqual(msgStart.message.usage, {
			input_tokens: 0,
			output_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
		});

		assert.deepEqual(events[1].data, {
			type: 'content_block_start',
			index: 0,
			content_block: {type: 'thinking', thinking: ''},
		});
		assert.deepEqual(events[2].data, {
			type: 'content_block_delta',
			index: 0,
			delta: {type: 'thinking_delta', thinking: 'Step 1: '},
		});
		assert.deepEqual(events[3].data, {
			type: 'content_block_delta',
			index: 0,
			delta: {type: 'thinking_delta', thinking: 'plan carefully.'},
		});
		assert.deepEqual(events[4].data, {
			type: 'content_block_delta',
			index: 0,
			delta: {type: 'signature_delta', signature: 'sig_opaque_abc123'},
		});
		assert.deepEqual(events[5].data, {
			type: 'content_block_stop',
			index: 0,
		});

		assert.deepEqual(events[6].data, {
			type: 'content_block_start',
			index: 1,
			content_block: {type: 'text', text: ''},
		});
		assert.deepEqual(events[7].data, {
			type: 'content_block_delta',
			index: 1,
			delta: {type: 'text_delta', text: 'Hello, '},
		});
		assert.deepEqual(events[8].data, {
			type: 'content_block_delta',
			index: 1,
			delta: {type: 'text_delta', text: 'world!'},
		});
		assert.deepEqual(events[9].data, {
			type: 'content_block_stop',
			index: 1,
		});

		assert.deepEqual(events[10].data, {
			type: 'message_delta',
			delta: {stop_reason: 'end_turn', stop_sequence: null},
			usage: {
				input_tokens: 120,
				output_tokens: 45,
				cache_read_input_tokens: 60,
				cache_creation_input_tokens: 20,
			},
		});
		assert.deepEqual(events[11].data, {type: 'message_stop'});

		await harness.catalogService.flush();
		const limits = readContextLimitsState(harness.tmp.home);
		assert.equal(limits.limits['claude-sonnet-4']?.maxTokens, 180_000);
		const {contextLimitsJson} = getStatePaths(harness.tmp.home);
		assert.equal(statSync(contextLimitsJson).mode & 0o777, 0o600);
	} finally {
		await harness.close();
	}
});


check('loopback: POST /v1/messages stream=false returns complete Anthropic Message JSON', async () => {
	const harness = await createDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {thinking_delta: {text: 'Quick thought'}},
						}),
					);
					ctx.sendConnectFrame(encodeThinkingCompletedWithSignature(100, 'sig_nonstream'));
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'Complete answer.'}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {
								turn_ended: {
									input_tokens: 150,
									output_tokens: 30,
									cache_read_tokens: 40,
									cache_write_tokens: 10,
								},
							},
						}),
					);
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const res = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'claude-sonnet-4',
				max_tokens: 1024,
				stream: false,
				output_config: {effort: 'medium'},
				messages: [{role: 'user', content: 'Answer directly'}],
			}),
		});

		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-type') ?? '', /^application\/json/i);
		const msg = await res.json();

		assert.match(msg.id, /^msg_/);
		assert.equal(msg.type, 'message');
		assert.equal(msg.role, 'assistant');
		assert.equal(msg.model, 'claude-sonnet-4');
		assert.equal(msg.stop_reason, 'end_turn');
		assert.equal(msg.stop_sequence, null);
		assert.deepEqual(msg.content, [
			{type: 'thinking', thinking: 'Quick thought', signature: 'sig_nonstream'},
			{type: 'text', text: 'Complete answer.'},
		]);
		assert.deepEqual(msg.usage, {
			input_tokens: 100,
			output_tokens: 30,
			cache_read_input_tokens: 40,
			cache_creation_input_tokens: 10,
		});
	} finally {
		await harness.close();
	}
});


check('loopback: exact model + output_config.effort reach RequestedModel and unavailable choices return 400 with zero silent fallback', async () => {
	const observedRunRequests = [];
	const harness = await createDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					observedRunRequests.push(msg.run_request);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'exact'}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {turn_ended: {input_tokens: 20, output_tokens: 5}},
						}),
					);
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const okRes = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'claude-sonnet-4',
				max_tokens: 2048,
				stream: false,
				output_config: {effort: 'high'},
				messages: [{role: 'user', content: 'Hi'}],
			}),
		});
		assert.equal(okRes.status, 200);
		assert.equal(observedRunRequests.length, 1);

		const rr = observedRunRequests[0];
		assert.equal(rr.requested_model.model_id, 'claude-sonnet-4-thinking-high');
		assert.equal(rr.model_details.model_id, 'claude-sonnet-4-thinking-high');
		assert.equal(rr.model_details.display_model_id, 'claude-sonnet-4');
		const paramMap = Object.fromEntries(rr.requested_model.parameters.map((p) => [p.id, p.value]));
		assert.equal(paramMap.thinking, 'true');
		assert.equal(paramMap.effort, 'high');
		assert.equal(paramMap.reasoning, 'true');
		assert.equal(paramMap.reasoning_effort, 'high');

		const badModelRes = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'nonexistent-model-999',
				max_tokens: 1024,
				stream: false,
				messages: [{role: 'user', content: 'Hi'}],
			}),
		});
		assert.equal(badModelRes.status, 400);
		const badModelJson = await badModelRes.json();
		assert.equal(badModelJson.type, 'error');
		assert.equal(badModelJson.error.type, 'invalid_request_error');
		assert.match(badModelJson.error.message, /nonexistent-model-999/);
		assert.equal(observedRunRequests.length, 1, 'unknown model must never trigger an upstream fallback Run');

		const badEffortRes = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'claude-sonnet-4',
				max_tokens: 1024,
				stream: false,
				output_config: {effort: 'max'},
				messages: [{role: 'user', content: 'Hi'}],
			}),
		});
		assert.equal(badEffortRes.status, 400);
		const badEffortJson = await badEffortRes.json();
		assert.equal(badEffortJson.type, 'error');
		assert.equal(badEffortJson.error.type, 'invalid_request_error');
		assert.match(badEffortJson.error.message, /max/);
		assert.equal(observedRunRequests.length, 1, 'unsupported effort must never silently substitute');

		const nonReasonRes = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 1024,
				stream: false,
				output_config: {effort: 'high'},
				messages: [{role: 'user', content: 'Hi'}],
			}),
		});
		assert.equal(nonReasonRes.status, 400);
		const nonReasonJson = await nonReasonRes.json();
		assert.equal(nonReasonJson.error.type, 'invalid_request_error');
		assert.equal(observedRunRequests.length, 1);
	} finally {
		await harness.close();
	}
});


check('loopback: direct HTTP/2 AgentService/Run works with empty PATH (no cursor-agent), serves SHA-256 KV blobs and sanitized tool schemas', async () => {
	const servedBlobs = [];
	let receivedContextTools = null;
	let receivedStreamCloseId = null;

	const harness = await createDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			let requestedBlobs = false;
			let requestedContext = false;
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request && !requestedBlobs) {
					requestedBlobs = true;
					const blobIds = msg.run_request.conversation_state?.root_prompt_messages_json ?? [];
					assert.ok(blobIds.length >= 2, 'must send root_prompt_messages_json SHA-256 digests');
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							kv_server_message: {id: 1, get_blob_args: {blob_id: blobIds[0]}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							kv_server_message: {id: 2, get_blob_args: {blob_id: blobIds[blobIds.length - 1]}},
						}),
					);
					continue;
				}
				if (msg.kv_client_message?.get_blob_result?.blob_data) {
					const bytes = msg.kv_client_message.get_blob_result.blob_data;
					servedBlobs.push(JSON.parse(new TextDecoder().decode(bytes)));
					if (servedBlobs.length === 2 && !requestedContext) {
						requestedContext = true;
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								exec_server_message: {
									id: 77,
									exec_id: 'exec-ctx-1',
									request_context_args: {},
								},
							}),
						);
					}
					continue;
				}
				if (msg.exec_client_message?.request_context_result?.success) {
					receivedContextTools = msg.exec_client_message.request_context_result.success.request_context.tools;
					continue;
				}
				if (msg.exec_client_control_message?.stream_close) {
					receivedStreamCloseId = msg.exec_client_control_message.stream_close.id;
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'direct-h2-ok'}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {turn_ended: {input_tokens: 55, output_tokens: 12}},
						}),
					);
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	const prevPath = process.env.PATH;
	process.env.PATH = '';
	try {
		const res = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 1024,
				stream: false,
				system: 'Host system guidance',
				tools: [
					{
						name: 'read_file',
						description: 'Read a file',
						input_schema: {
							type: 'object',
							oneOf: [{required: ['path']}],
							properties: {
								path: {
									type: 'string',
									anyOf: [{minLength: 1}],
								},
							},
							required: ['path'],
						},
					},
				],
				messages: [{role: 'user', content: 'Check direct HTTP/2'}],
			}),
		});

		assert.equal(res.status, 200);
		const json = await res.json();
		assert.deepEqual(json.content, [{type: 'text', text: 'direct-h2-ok'}]);

		assert.equal(servedBlobs.length, 2);
		assert.equal(servedBlobs[0].role, 'system');
		assert.equal(servedBlobs[1].role, 'system');
		assert.equal(servedBlobs[1].content, 'Host system guidance');

		assert.ok(Array.isArray(receivedContextTools) && receivedContextTools.length === 1);
		assert.equal(receivedContextTools[0].name, 'read_file');
		const decodedSchema = decodeValue(receivedContextTools[0].input_schema);
		assert.equal(decodedSchema.oneOf, undefined);
		assert.equal(decodedSchema.properties.path.anyOf, undefined);
		assert.equal(decodedSchema.type, 'object');
		assert.deepEqual(decodedSchema.required, ['path']);
		assert.equal(receivedStreamCloseId, 77);
	} finally {
		process.env.PATH = prevPath;
		await harness.close();
	}
});


check('loopback: tracks activeStreams/activeSessions, aborts upstream on client disconnect, and returns 401 when unauthenticated', async () => {
	let releaseUpstream;
	let upstreamAborted = false;
	const upstreamStarted = new Promise((resolve) => {
		releaseUpstream = resolve;
	});

	let resolveHold;
	const holdPromise = new Promise((resolve) => {
		resolveHold = resolve;
	});

	const harness = await createDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			stream.once('aborted', () => {
				upstreamAborted = true;
			});
			stream.once('close', () => {
				if (stream.rstCode !== 0) {
					upstreamAborted = true;
				}
			});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					releaseUpstream();
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'partial '}},
						}),
					);
					await holdPromise;
					break;
				}
			}
		},
	});

	try {
		const reqPromise = new Promise((resolve) => {
			const req = http.request(
				{
					hostname: '127.0.0.1',
					port: harness.srv.port,
					path: '/v1/messages',
					method: 'POST',
					headers: {
						host: `127.0.0.1:${harness.srv.port}`,
						authorization: `Bearer ${harness.secret}`,
						'content-type': 'application/json',
					},
				},
				(res) => {
					res.once('data', () => {
						resolve({req, res});
					});
				},
			);
			req.on('error', () => {});
			req.end(
				JSON.stringify({
					model: 'composer-1',
					max_tokens: 512,
					stream: true,
					messages: [{role: 'user', content: 'Stream and cancel'}],
				}),
			);
		});

		await upstreamStarted;
		const {req, res} = await reqPromise;

		const statusMid = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(statusMid.activeStreams, 1);
		assert.ok(statusMid.activeSessions >= 1);

		req.destroy();
		res.destroy();

		for (let i = 0; i < 50; i += 1) {
			const s = await fetch(`${harness.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harness.secret}`},
			}).then((r) => r.json());
			if (s.activeStreams === 0 && s.activeSessions === 0 && upstreamAborted) break;
			await new Promise((r) => setTimeout(r, 20));
		}

		const statusAfter = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(statusAfter.activeStreams, 0);
		assert.equal(statusAfter.activeSessions, 0);
		assert.equal(upstreamAborted, true, 'client disconnect must abort upstream HTTP/2 stream');
	} finally {
		resolveHold();
		await harness.close();
	}

	const unauth = await createDaemonHarness({authenticated: false});
	try {
		const res = await fetch(`${unauth.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: unauth.headers,
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 512,
				stream: false,
				messages: [{role: 'user', content: 'Hi'}],
			}),
		});
		assert.equal(res.status, 401);
		const json = await res.json();
		assert.equal(json.type, 'error');
		assert.equal(json.error.type, 'authentication_error');
		assert.match(json.error.message, /\/cursor login/i);
	} finally {
		await unauth.close();
	}
});


check('loopback: validates Anthropic request shape (400) and maps pre-stream HTTP 464 / mid-stream Connect errors cleanly', async () => {
	let mode = 'http464';
	const harness = await createDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			if (mode === 'http464') {
				stream.respond({':status': 464, 'content-type': 'text/plain'});
				stream.end('Incompatible Protocol');
				return;
			}
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'before error'}},
						}),
					);
					ctx.sendConnectEndStream({error: {code: 'unavailable', message: 'backend overloaded'}});
					break;
				}
			}
		},
	});

	try {
		for (const badBody of [
			{model: '', messages: [{role: 'user', content: 'hi'}]},
			{model: 'composer-1', messages: []},
			{model: 'composer-1', max_tokens: 0, messages: [{role: 'user', content: 'hi'}]},
			{model: 'composer-1', messages: [{role: 'user', content: [{type: 'thinking', thinking: 'bad role'}]}]},
		]) {
			const res = await fetch(`${harness.baseUrl}/v1/messages`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify(badBody),
			});
			assert.equal(res.status, 400);
			const json = await res.json();
			assert.equal(json.type, 'error');
			assert.equal(json.error.type, 'invalid_request_error');
		}

		mode = 'http464';
		const res464 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: true,
				messages: [{role: 'user', content: 'hi'}],
			}),
		});
		assert.equal(res464.status, 502);
		const json464 = await res464.json();
		assert.equal(json464.type, 'error');
		assert.equal(json464.error.type, 'api_error');
		assert.match(json464.error.message, /HTTP\/2|464/i);

		mode = 'midstream_error';
		const resMid = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: true,
				messages: [{role: 'user', content: 'hi'}],
			}),
		});
		assert.equal(resMid.status, 200);
		const midEvents = parseSseEvents(await resMid.text());
		assert.equal(midEvents[0].event, 'message_start');
		assert.equal(midEvents.at(-1).event, 'error');
		assert.equal(midEvents.at(-1).data.error.type, 'overloaded_error');
		assert.ok(!midEvents.some((e) => e.event === 'message_stop'), 'mid-stream error must close without message_stop');
	} finally {
		await harness.close();
	}
});


check('loopback: pins KV blobs during active Run, releases pins on completion, and maps blob capacity exhaustion to HTTP 529', async () => {
	let pinnedDuringRun = 0;
	let harnessRef = null;

	const harness = await createDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					const st = harnessRef.srv.blobStore.stats();
					pinnedDuringRun = Object.values(st.conversations).reduce((sum, c) => sum + c.pinnedCount, 0);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'kv-pinned-ok'}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {turn_ended: {input_tokens: 30, output_tokens: 10}},
						}),
					);
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});
	harnessRef = harness;

	try {
		const res = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-kv-pin'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				messages: [{role: 'user', content: 'Verify KV pinning lifecycle'}],
			}),
		});
		assert.equal(res.status, 200);
		const json = await res.json();
		assert.deepEqual(json.content, [{type: 'text', text: 'kv-pinned-ok'}]);
		assert.ok(pinnedDuringRun >= 2, `expected prompt blobs pinned during active Run (got ${pinnedDuringRun})`);

		const afterStats = harness.srv.blobStore.stats();
		const pinnedAfter = Object.values(afterStats.conversations).reduce((sum, c) => sum + c.pinnedCount, 0);
		assert.equal(pinnedAfter, 0, 'all KV blob pins must be released after Run completes');
	} finally {
		await harness.close();
	}

	const tinyTmp = createTempHome('mod-cursor-kv529-');
	const tinyClock = createFakeClock();
	const tinySecret = makeHexSecret();
	seedAuthenticatedSession(tinyTmp.home, tinyClock);
	const tinyH2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': async (_s, _h, ctx) => {
			await ctx.readBody();
			ctx.sendUnaryProto(encodeMessage('GetUsableModelsResponse', {models: DEFAULT_RAW_MODELS}));
		},
	});
	const tinyAuth = createAuthService({home: tinyTmp.home, clock: () => tinyClock.now()});
	const tinyCatalog = createCatalogService({
		home: tinyTmp.home,
		authService: tinyAuth,
		clock: () => tinyClock.now(),
		fetchUsableModels: ({accessToken, timeoutMs, signal}) =>
			getUsableModels({baseUrl: tinyH2.url, accessToken, timeoutMs, signal}),
	});
	const tinySrv = createLoopbackServer({
		home: tinyTmp.home,
		secret: tinySecret,
		apiBaseUrl: tinyH2.url,
		authService: tinyAuth,
		catalogService: tinyCatalog,
		clock: () => tinyClock.now(),
		blobStoreOptions: {maxBytesPerConversation: 32, maxTotalBytes: 64},
	});
	await tinySrv.listen(0);
	await tinyCatalog.refresh();
	try {
		const res529 = await fetch(`http://127.0.0.1:${tinySrv.port}/v1/messages`, {
			method: 'POST',
			headers: {authorization: `Bearer ${tinySecret}`, 'content-type': 'application/json'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				messages: [{role: 'user', content: 'This prompt blob exceeds 32 bytes'}],
			}),
		});
		assert.equal(res529.status, 529);
		const json529 = await res529.json();
		assert.equal(json529.error.type, 'overloaded_error');
	} finally {
		await tinySrv.close();
		await tinyH2.close();
		tinyTmp.cleanup();
	}
});


const CLI_ENTRYPOINT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'cursor-proxy.mjs');

async function getFreePort() {
	return new Promise((resolvePort, reject) => {
		const s = net.createServer();
		s.once('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const addr = s.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;
			s.close(() => resolvePort(port));
		});
	});
}

function rawHttpRequest({port, method, path, headers = {}, body = null}) {
	return new Promise((resolveRes, reject) => {
		const req = http.request(
			{
				hostname: '127.0.0.1',
				port,
				path,
				method,
				headers,
			},
			(res) => {
				const chunks = [];
				res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
				res.on('end', () => {
					resolveRes({
						status: res.statusCode,
						headers: res.headers,
						body: Buffer.concat(chunks).toString('utf8'),
					});
				});
			},
		);
		req.on('error', reject);
		if (body !== null) req.write(body);
		req.end();
	});
}

function assertNoCorsHeaders(headers, label) {
	for (const key of Object.keys(headers)) {
		assert.ok(
			!key.toLowerCase().startsWith('access-control-'),
			`${label}: must emit zero CORS headers (saw ${key})`,
		);
	}
}

function runCliAsync(args, env) {
	return new Promise((resolveProc, reject) => {
		const child = spawn(process.execPath, [CLI_ENTRYPOINT, ...args], {
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (d) => {
			stdout += d.toString('utf8');
		});
		child.stderr.on('data', (d) => {
			stderr += d.toString('utf8');
		});
		child.on('error', reject);
		child.on('close', (code) => resolveProc({status: code, stdout, stderr}));
	});
}

function killPidBestEffort(pid) {
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
	try {
		process.kill(pid, 'SIGKILL');
	} catch (_err) {
		void _err;
	}
}

check('US6 security: all 9 routes enforce Host allowlist (403), 64-hex constant-time auth (401), zero CORS, and zero unauthenticated liveness route', async () => {
	let shutdownCalled = 0;
	const harness = await createDaemonHarness();
	const port = harness.srv.port;
	const wrongSecret = makeHexSecret();
	assert.notEqual(wrongSecret, harness.secret);

	const allNineRoutes = [
		{method: 'POST', path: '/v1/messages', body: JSON.stringify({model: 'composer-1', max_tokens: 16, messages: [{role: 'user', content: 'hi'}]})},
		{method: 'GET', path: '/v1/models', body: null},
		{method: 'GET', path: '/models', body: null},
		{method: 'GET', path: '/control/status', body: null},
		{method: 'POST', path: '/control/event', body: JSON.stringify({type: 'run_end'})},
		{method: 'POST', path: '/control/auth/login', body: JSON.stringify({action: 'pkce_start'})},
		{method: 'POST', path: '/control/auth/logout', body: JSON.stringify({})},
		{method: 'POST', path: '/control/models/refresh', body: JSON.stringify({})},
		{method: 'POST', path: '/control/shutdown', body: JSON.stringify({mode: 'abort'})},
	];

	try {
		for (const route of allNineRoutes) {
			const baseHeaders = route.body !== null ? {'content-type': 'application/json'} : {};

			const rMissing = await rawHttpRequest({
				port,
				method: route.method,
				path: route.path,
				headers: {host: `127.0.0.1:${port}`, ...baseHeaders},
				body: route.body,
			});
			assert.equal(rMissing.status, 401, `${route.method} ${route.path} missing secret must return 401`);
			assertNoCorsHeaders(rMissing.headers, `${route.method} ${route.path} missing`);
			assert.equal(rMissing.headers['cache-control'], 'no-store');
			assertRedacted(rMissing.body, [harness.secret]);

			const rWrong = await rawHttpRequest({
				port,
				method: route.method,
				path: route.path,
				headers: {host: `127.0.0.1:${port}`, authorization: `Bearer ${wrongSecret}`, ...baseHeaders},
				body: route.body,
			});
			assert.equal(rWrong.status, 401, `${route.method} ${route.path} wrong secret must return 401`);
			assertNoCorsHeaders(rWrong.headers, `${route.method} ${route.path} wrong`);

			const rNonHex = await rawHttpRequest({
				port,
				method: route.method,
				path: route.path,
				headers: {host: `127.0.0.1:${port}`, 'x-api-key': 'z'.repeat(64), ...baseHeaders},
				body: route.body,
			});
			assert.equal(rNonHex.status, 401, `${route.method} ${route.path} non-hex secret must return 401`);

			const rUpper = await rawHttpRequest({
				port,
				method: route.method,
				path: route.path,
				headers: {host: `127.0.0.1:${port}`, 'x-api-key': harness.secret.toUpperCase(), ...baseHeaders},
				body: route.body,
			});
			assert.equal(rUpper.status, 401, `${route.method} ${route.path} uppercase hex secret must return 401`);

			const rConflict = await rawHttpRequest({
				port,
				method: route.method,
				path: route.path,
				headers: {
					host: `127.0.0.1:${port}`,
					'x-api-key': harness.secret,
					authorization: `Bearer ${wrongSecret}`,
					...baseHeaders,
				},
				body: route.body,
			});
			assert.equal(rConflict.status, 401, `${route.method} ${route.path} conflicting auth headers must return 401`);

			for (const badHost of ['evil.example:' + port, '127.0.0.1', 'localhost', `127.0.0.1:${port + 1}`, `[::1]:${port}`, `127.0.0.1.:${port}`]) {
				const rBadHost = await rawHttpRequest({
					port,
					method: route.method,
					path: route.path,
					headers: {host: badHost, authorization: `Bearer ${harness.secret}`, ...baseHeaders},
					body: route.body,
				});
				assert.equal(rBadHost.status, 403, `${route.method} ${route.path} Host="${badHost}" must return 403`);
				assertNoCorsHeaders(rBadHost.headers, `${route.method} ${route.path} host=${badHost}`);
				assertRedacted(rBadHost.body, [harness.secret]);
			}
		}

		const rLocalhost = await rawHttpRequest({
			port,
			method: 'GET',
			path: '/control/status',
			headers: {host: `LocalHost:${port}`, authorization: `Bearer ${harness.secret}`},
		});
		assert.equal(rLocalhost.status, 200);
		assertNoCorsHeaders(rLocalhost.headers, 'localhost status');

		for (const probe of [
			{method: 'GET', path: '/'},
			{method: 'GET', path: '/health'},
			{method: 'OPTIONS', path: '/v1/messages'},
		]) {
			const rUnauth = await rawHttpRequest({
				port,
				method: probe.method,
				path: probe.path,
				headers: {host: `127.0.0.1:${port}`},
			});
			assert.equal(rUnauth.status, 401, `unauthenticated ${probe.method} ${probe.path} must return 401, never 200`);
			assertNoCorsHeaders(rUnauth.headers, `unauth ${probe.method} ${probe.path}`);

			const rAuth = await rawHttpRequest({
				port,
				method: probe.method,
				path: probe.path,
				headers: {host: `127.0.0.1:${port}`, authorization: `Bearer ${harness.secret}`},
			});
			assert.equal(rAuth.status, 404, `authenticated unknown ${probe.method} ${probe.path} must return 404`);
			assertNoCorsHeaders(rAuth.headers, `auth ${probe.method} ${probe.path}`);
		}

		const rShut = await rawHttpRequest({
			port,
			method: 'POST',
			path: '/control/shutdown',
			headers: {
				host: `127.0.0.1:${port}`,
				authorization: `Bearer ${harness.secret}`,
				'content-type': 'application/json',
			},
			body: JSON.stringify({mode: 'abort'}),
		});
		assert.equal(rShut.status, 202, 'POST /control/shutdown must return 202 Accepted');
		assertNoCorsHeaders(rShut.headers, 'POST /control/shutdown');
		const shutJson = JSON.parse(rShut.body);
		assert.equal(shutJson.ok, true);
		assert.equal(shutJson.shuttingDown, true);
		assert.equal(shutJson.mode, 'abort');
	} finally {
		await harness.close();
	}
	assert.equal(shutdownCalled, 0);
});


check('US6 concurrency: >= 5 overlapping streaming sessions run concurrently and cancelling 1 leaves the other 4 completing intact', async () => {
	const SESSION_COUNT = 5;
	let startedCount = 0;
	let resolveAllStarted;
	const allStarted = new Promise((r) => {
		resolveAllStarted = r;
	});
	let releaseSurvivors;
	const survivorsGate = new Promise((r) => {
		releaseSurvivors = r;
	});

	const abortedPrompts = new Set();

	const harness = await createDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			let promptTag = '';
			stream.once('aborted', () => abortedPrompts.add(promptTag));
			stream.once('close', () => {
				if (stream.rstCode !== 0) abortedPrompts.add(promptTag);
			});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					promptTag = msg.run_request.action?.user_message_action?.user_message?.text ?? '';
					startedCount += 1;
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: `start:${promptTag}|`}},
						}),
					);
					if (startedCount === SESSION_COUNT) resolveAllStarted();
					await survivorsGate;
					if (!stream.closed && !stream.destroyed) {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								interaction_update: {text_delta: {text: `end:${promptTag}`}},
							}),
						);
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								interaction_update: {turn_ended: {input_tokens: 20, output_tokens: 10}},
							}),
						);
						ctx.sendConnectEndStream({});
					}
					break;
				}
			}
		},
	});

	try {
		const openStream = (idx) =>
			new Promise((resolveStream, rejectStream) => {
				const chunks = [];
				let resolveDone;
				const done = new Promise((r) => {
					resolveDone = r;
				});
				const req = http.request(
					{
						hostname: '127.0.0.1',
						port: harness.srv.port,
						path: '/v1/messages',
						method: 'POST',
						headers: {
							host: `127.0.0.1:${harness.srv.port}`,
							authorization: `Bearer ${harness.secret}`,
							'content-type': 'application/json',
							'x-session-id': `sess-${idx}`,
						},
					},
					(res) => {
						let opened = false;
						res.on('data', (c) => {
							chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
							if (!opened) {
								opened = true;
								resolveStream({idx, req, res, done});
							}
						});
						res.on('end', () => resolveDone(Buffer.concat(chunks).toString('utf8')));
						res.on('close', () => resolveDone(Buffer.concat(chunks).toString('utf8')));
						res.on('error', () => resolveDone(Buffer.concat(chunks).toString('utf8')));
					},
				);
				req.on('error', (err) => {
					resolveDone('');
					if (idx !== 3) rejectStream(err);
				});
				req.end(
					JSON.stringify({
						model: 'composer-1',
						max_tokens: 256,
						stream: true,
						messages: [{role: 'user', content: `session-tag-${idx}`}],
					}),
				);
			});

		const streams = await Promise.all([1, 2, 3, 4, 5].map((i) => openStream(i)));
		await allStarted;

		const midStatus = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(midStatus.activeStreams, 5);
		assert.equal(midStatus.activeSessions, 5);

		const victim = streams.find((s) => s.idx === 3);
		victim.req.destroy();
		victim.res.destroy();

		for (let i = 0; i < 50; i += 1) {
			const s = await fetch(`${harness.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harness.secret}`},
			}).then((r) => r.json());
			if (s.activeStreams === 4 && s.activeSessions === 4) break;
			await new Promise((r) => setTimeout(r, 20));
		}

		const afterCancelStatus = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(afterCancelStatus.activeStreams, 4, 'cancelling 1 of 5 must leave 4 active streams');
		assert.equal(afterCancelStatus.activeSessions, 4, 'cancelling 1 of 5 must leave 4 active sessions');

		releaseSurvivors();
		for (const s of streams) {
			if (s.idx === 3) continue;
			const rawSse = await s.done;
			const events = parseSseEvents(rawSse);
			const text = events
				.filter((e) => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta')
				.map((e) => e.data.delta.text)
				.join('');
			assert.equal(text, `start:session-tag-${s.idx}|end:session-tag-${s.idx}`, `session ${s.idx} output must be exact and uncorrupted`);
			assert.equal(events.at(-1)?.event, 'message_stop', `session ${s.idx} must finish cleanly with message_stop`);
		}

		const finalStatus = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(finalStatus.activeStreams, 0);
		assert.equal(finalStatus.activeSessions, 0);
		assert.equal(finalStatus.suspendedRuns, 0);
	} finally {
		releaseSurvivors();
		await harness.close();
	}
});


check('US6 idle shutdown: fires ONLY after all 4 active-work counters stay zero for idleTimeoutMs (default 600_000 ms) and never blocked by inactive sessions', async () => {
	const tmp = createTempHome('mod-cursor-idle-');
	const secret = makeHexSecret();
	const realClock = {now: () => Date.now()};
	seedAuthenticatedSession(tmp.home, realClock);

	let releaseHold;
	const hold = new Promise((r) => {
		releaseHold = r;
	});
	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': async (_s, _h, ctx) => {
			await ctx.readBody();
			ctx.sendUnaryProto(encodeMessage('GetUsableModelsResponse', {models: DEFAULT_RAW_MODELS}));
		},
		'/agent.v1.AgentService/Run': async (stream, _h, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'busy'}}}));
					await hold;
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 5, output_tokens: 2}}}));
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	let idleTriggered = 0;
	let resolveIdle;
	const idleFired = new Promise((r) => {
		resolveIdle = r;
	});

	const authService = createAuthService({home: tmp.home});
	const catalogService = createCatalogService({
		home: tmp.home,
		authService,
		fetchUsableModels: ({accessToken, timeoutMs, signal}) =>
			getUsableModels({baseUrl: h2.url, accessToken, timeoutMs, signal}),
	});
	await catalogService.refresh();

	const defaultSrv = createLoopbackServer({
		home: tmp.home,
		secret,
		apiBaseUrl: h2.url,
		authService,
		catalogService,
	});
	await defaultSrv.listen(0);
	const defaultStatus = await fetch(`http://127.0.0.1:${defaultSrv.port}/control/status`, {
		headers: {authorization: `Bearer ${secret}`},
	}).then((r) => r.json());
	assert.equal(defaultStatus.idleTimeoutMs, 600_000, 'default idleTimeoutMs must be 600_000 ms');
	await defaultSrv.close();

	const srv = createLoopbackServer({
		home: tmp.home,
		secret,
		apiBaseUrl: h2.url,
		authService,
		catalogService,
		idleTimeoutMs: 180,
		onIdleShutdown: () => {
			idleTriggered += 1;
			resolveIdle();
		},
	});
	await srv.listen(0);

	try {
		const streamPromise = fetch(`http://127.0.0.1:${srv.port}/v1/messages`, {
			method: 'POST',
			headers: {authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'x-session-id': 'sess-busy'},
			body: JSON.stringify({model: 'composer-1', max_tokens: 64, stream: true, messages: [{role: 'user', content: 'hold'}]}),
		}).then((r) => r.text());

		await new Promise((r) => setTimeout(r, 320));
		assert.equal(idleTriggered, 0, 'idle shutdown must NEVER fire while activeStreams > 0');

		releaseHold();
		await streamPromise;

		const stAfter = await fetch(`http://127.0.0.1:${srv.port}/control/status`, {
			headers: {authorization: `Bearer ${secret}`},
		}).then((r) => r.json());
		assert.equal(stAfter.activeStreams, 0);
		assert.equal(stAfter.suspendedRuns, 0);
		assert.equal(stAfter.activeAuthOps, 0);
		assert.equal(stAfter.activeCatalogOps, 0);
		assert.equal(stAfter.activeSessions, 0);

		await Promise.race([
			idleFired,
			new Promise((_, reject) => setTimeout(() => reject(new Error('idle shutdown did not fire after idleTimeoutMs')), 2000)),
		]);
		assert.equal(idleTriggered, 1, 'idle shutdown must fire once after all 4 counters remain zero for idleTimeoutMs');
	} finally {
		releaseHold();
		await srv.close();
		await h2.close();
		tmp.cleanup();
	}
});


check('US6 CLI subprocess: concurrent cold --ensure serializes via O_EXCL 0600 lock, --status sanitizes, --stop clears pid/lock while preserving cursor-proxy.json', async () => {
	const tmp = createTempHome('mod-cursor-cli-');
	const port = await getFreePort();
	const secret = makeHexSecret();
	const ccDir = join(tmp.home, '.commandcode');
	const proxyJsonPath = join(ccDir, 'cursor-proxy.json');
	const proxyLockPath = join(ccDir, 'cursor-proxy.lock');
	const providersPath = join(ccDir, 'providers.json');

	writeFileSync(
		proxyJsonPath,
		`${JSON.stringify({schemaVersion: 1, port, pid: null, secret, startedAt: null, idleTimeoutMs: 600_000}, null, 2)}\n`,
		{mode: 0o600},
	);
	chmodSync(proxyJsonPath, 0o600);
	writeFileSync(
		providersPath,
		`${JSON.stringify({provider: {cursor: {name: 'Cursor', api: 'anthropic-messages', baseURL: `http://127.0.0.1:${port}`, apiKey: '!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure', models: {}}}}, null, 2)}\n`,
		{mode: 0o600},
	);

	const env = {...process.env, HOME: tmp.home, PROFLOW_CURSOR_HOME: tmp.home};
	let daemonPid = null;

	try {
		const results = await Promise.all([
			runCliAsync(['--ensure'], env),
			runCliAsync(['--ensure'], env),
			runCliAsync(['--ensure'], env),
			runCliAsync(['--ensure'], env),
		]);
		for (const r of results) {
			assert.equal(r.status, 0, `--ensure failed: ${r.stderr}`);
			assert.equal(r.stdout, `${secret}\n`, '--ensure stdout must be ONLY the 64-char hex secret plus newline');
		}

		assert.ok(existsSync(proxyLockPath), 'cursor-proxy.lock must exist after --ensure');
		assert.equal(statSync(proxyLockPath).mode & 0o777, 0o600, 'cursor-proxy.lock must be mode 0600');
		const lockText = readFileSync(proxyLockPath, 'utf8').trim();
		assert.match(
			lockText,
			/^pid=\d+ phase=serving nonce=[0-9a-f]{32} startedAt=\d{4}-\d{2}-\d{2}T\S+Z$/,
			`lock sentinel must match canonical key=value format (got "${lockText}")`,
		);
		const lockPid = Number(/^pid=(\d+)/.exec(lockText)[1]);

		const proxyAfter = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		assert.equal(proxyAfter.pid, lockPid, 'cursor-proxy.json pid must match serving lock pid');
		assert.equal(proxyAfter.port, port);
		assert.equal(proxyAfter.secret, secret);
		assert.ok(typeof proxyAfter.startedAt === 'string' && Number.isFinite(Date.parse(proxyAfter.startedAt)));
		daemonPid = lockPid;

		const stRes = await runCliAsync(['--status'], env);
		assert.equal(stRes.status, 0, `--status failed: ${stRes.stderr}`);
		assertRedacted(stRes.stdout + stRes.stderr, [secret]);
		const stJson = JSON.parse(stRes.stdout);
		assert.equal(stJson.ok, true);
		assert.equal(stJson.pid, daemonPid);
		assert.equal(stJson.port, port);
		assert.equal(stJson.activeSessions, 0);
		assert.equal(stJson.activeCatalogOps, 0);

		const stopRes = await runCliAsync(['--stop'], env);
		assert.equal(stopRes.status, 0, `--stop failed: ${stopRes.stderr}`);
		assertRedacted(stopRes.stdout + stopRes.stderr, [secret]);
		assert.ok(!existsSync(proxyLockPath), '--stop must delete cursor-proxy.lock');
		assert.ok(existsSync(proxyJsonPath), '--stop must preserve cursor-proxy.json');
		const proxyStopped = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		assert.equal(proxyStopped.schemaVersion, 1);
		assert.equal(proxyStopped.port, port);
		assert.equal(proxyStopped.secret, secret);
		assert.equal(proxyStopped.idleTimeoutMs, 600_000);
		assert.equal(proxyStopped.pid, null);
		assert.equal(proxyStopped.startedAt, null);

		assert.throws(() => process.kill(daemonPid, 0), /ESRCH/, 'daemon process must exit after --stop');
		daemonPid = null;

		const stDown = await runCliAsync(['--status'], env);
		assert.notEqual(stDown.status, 0);
		assertRedacted(stDown.stdout + stDown.stderr, [secret]);
		const stDownJson = JSON.parse(stDown.stdout);
		assert.equal(stDownJson.ok, false);
		assert.equal(stDownJson.running, false);
		assert.equal(stDownJson.port, port);

		const staleNonce = crypto.randomBytes(16).toString('hex');
		writeFileSync(
			proxyLockPath,
			`pid=99999999 phase=starting nonce=${staleNonce} startedAt=2026-01-01T00:00:00.000Z\n`,
			{mode: 0o600},
		);
		chmodSync(proxyLockPath, 0o600);
		const recRes = await runCliAsync(['--ensure'], env);
		assert.equal(recRes.status, 0, `stale lock recovery --ensure failed: ${recRes.stderr}`);
		assert.equal(recRes.stdout, `${secret}\n`);
		const recCfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		assert.ok(Number.isInteger(recCfg.pid) && recCfg.pid > 0 && recCfg.pid !== 99999999);
		daemonPid = recCfg.pid;

		const stopRes2 = await runCliAsync(['--stop'], env);
		assert.equal(stopRes2.status, 0);
		daemonPid = null;

		writeFileSync(
			providersPath,
			`${JSON.stringify({provider: {cursor: {name: 'Cursor', api: 'anthropic-messages', baseURL: `http://127.0.0.1:${port + 1}`, apiKey: '!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure', models: {}}}}, null, 2)}\n`,
			{mode: 0o600},
		);
		const mismatch = await runCliAsync(['--ensure'], env);
		assert.notEqual(mismatch.status, 0, 'port mismatch must fail');
		assert.equal(mismatch.stdout, '', 'failed --ensure must print nothing to stdout');
		assert.match(mismatch.stderr, /cursor-proxy\.json.*providers\.json|align/i);

		writeFileSync(
			providersPath,
			`${JSON.stringify({provider: {cursor: {name: 'Cursor', api: 'anthropic-messages', baseURL: `http://127.0.0.1:${port}`, apiKey: '!node ~/.commandcode/scripts/cursor-proxy.mjs --ensure', models: {}}}}, null, 2)}\n`,
			{mode: 0o600},
		);
		writeFileSync(
			proxyJsonPath,
			`${JSON.stringify({schemaVersion: 1, port, pid: null, secret, startedAt: null, idleTimeoutMs: 300}, null, 2)}\n`,
			{mode: 0o600},
		);
		chmodSync(proxyJsonPath, 0o600);
		const idleEnsure = await runCliAsync(['--ensure'], env);
		assert.equal(idleEnsure.status, 0, `idle-test --ensure failed: ${idleEnsure.stderr}`);
		const idlePid = JSON.parse(readFileSync(proxyJsonPath, 'utf8')).pid;
		daemonPid = idlePid;

		let exited = false;
		for (let i = 0; i < 60; i += 1) {
			try {
				process.kill(idlePid, 0);
			} catch {
				exited = true;
				break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.equal(exited, true, 'detached daemon subprocess must exit automatically after idleTimeoutMs');
		daemonPid = null;
		assert.ok(!existsSync(proxyLockPath), 'idle shutdown must remove cursor-proxy.lock');
		const afterIdleCfg = JSON.parse(readFileSync(proxyJsonPath, 'utf8'));
		assert.equal(afterIdleCfg.pid, null);
		assert.equal(afterIdleCfg.startedAt, null);
		assert.equal(afterIdleCfg.port, port);
		assert.equal(afterIdleCfg.secret, secret);
	} finally {
		if (daemonPid) killPidBestEffort(daemonPid);
		spawnSync(process.execPath, [CLI_ENTRYPOINT, '--stop'], {env, stdio: 'ignore', timeout: 5000});
		tmp.cleanup();
	}
});

check('loopback: HTTP boundary rejects oversized JSON (413), corrupt/non-object JSON (400), wrong Content-Type (415), and redacts all 4 secret classes in status & error envelopes', async () => {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const secret = makeHexSecret();
	const opaqueAccessToken = 'opaque_cursor_access_token_secret_998877';
	const refreshToken = makeJwt({sub: 'user_bnd', typ: 'rt'});
	const crsrLeak = 'crsr_loopback_boundary_secret_555';
	const allSecrets = [secret, opaqueAccessToken, refreshToken, crsrLeak];

	writeAuthState(tmp.home, {
		schemaVersion: 1,
		authMethod: 'pkce_browser',
		accessToken: opaqueAccessToken,
		refreshToken,
		expiresAt: clock.now() + 3_300_000,
		refreshable: true,
		accountId: 'user_bnd',
		email: 'bnd@example.com',
		updatedAt: new Date(clock.now()).toISOString(),
	});

	let mode = 'pre_error';
	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': async (_stream, _headers, ctx) => {
			await ctx.readBody();
			ctx.sendUnaryProto(encodeMessage('GetUsableModelsResponse', {models: DEFAULT_RAW_MODELS}));
		},
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				const leaked = `leaked ${secret} ${opaqueAccessToken} ${refreshToken} ${crsrLeak}`;
				if (mode === 'mid_error') {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'before'}}}));
				}
				ctx.sendConnectEndStream({error: {code: 'unavailable', message: leaked}});
				break;
			}
		},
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
		maxControlBodyBytes: 128,
		maxInferenceBodyBytes: 512,
	});
	await srv.listen(0);
	await catalogService.refresh();

	try {
		const baseUrl = `http://127.0.0.1:${srv.port}`;
		const headers = {authorization: `Bearer ${secret}`, 'content-type': 'application/json'};

		const stRes = await fetch(`${baseUrl}/control/status`, {headers: {authorization: `Bearer ${secret}`}});
		assert.equal(stRes.status, 200);
		assertRedacted(await stRes.text(), allSecrets);

		const bigInference = await fetch(`${baseUrl}/v1/messages`, {
			method: 'POST',
			headers,
			body: JSON.stringify({model: 'composer-1', max_tokens: 64, messages: [{role: 'user', content: 'a'.repeat(1024)}]}),
		});
		assert.equal(bigInference.status, 413);
		const bigInfText = await bigInference.text();
		assert.equal(JSON.parse(bigInfText).error.type, 'payload_too_large');
		assertRedacted(bigInfText, allSecrets);

		const bigControl = await fetch(`${baseUrl}/control/event`, {
			method: 'POST',
			headers,
			body: JSON.stringify({type: 'tool_update', toolCallId: 'b'.repeat(256)}),
		});
		assert.equal(bigControl.status, 413);
		assert.equal((await bigControl.json()).error.type, 'payload_too_large');

		for (const path of ['/v1/messages', '/control/event', '/control/shutdown']) {
			const rCorrupt = await fetch(`${baseUrl}${path}`, {method: 'POST', headers, body: '{"broken":'});
			assert.equal(rCorrupt.status, 400, `${path} corrupt JSON must return 400`);
			assertRedacted(await rCorrupt.text(), allSecrets);

			const rArr = await fetch(`${baseUrl}${path}`, {method: 'POST', headers, body: '[1,2,3]'});
			assert.equal(rArr.status, 400, `${path} array JSON must return 400`);
			assertRedacted(await rArr.text(), allSecrets);

			const rMedia = await fetch(`${baseUrl}${path}`, {
				method: 'POST',
				headers: {authorization: `Bearer ${secret}`, 'content-type': 'text/plain'},
				body: '{}',
			});
			assert.equal(rMedia.status, 415, `${path} non-JSON Content-Type must return 415`);
			assertRedacted(await rMedia.text(), allSecrets);
		}

		mode = 'pre_error';
		const rPre = await fetch(`${baseUrl}/v1/messages`, {
			method: 'POST',
			headers,
			body: JSON.stringify({model: 'composer-1', max_tokens: 64, stream: false, messages: [{role: 'user', content: 'hi'}]}),
		});
		assert.equal(rPre.status, 529);
		assertRedacted(await rPre.text(), allSecrets);

		mode = 'mid_error';
		const rMid = await fetch(`${baseUrl}/v1/messages`, {
			method: 'POST',
			headers,
			body: JSON.stringify({model: 'composer-1', max_tokens: 64, stream: true, messages: [{role: 'user', content: 'hi'}]}),
		});
		assert.equal(rMid.status, 200);
		assertRedacted(await rMid.text(), allSecrets);
	} finally {
		await srv.close();
		await h2.close();
		tmp.cleanup();
	}
});

check('US6 CLI subprocess: rejects 0644 on all 4 secret-bearing state files with exact chmod 600 <path> and redacts stderr diagnostics', async () => {
	const tmp = createTempHome('mod-cursor-perm-cli-');
	const ccDir = join(tmp.home, '.commandcode');
	const port = await getFreePort();
	const secret = makeHexSecret();
	const accessToken = makeJwt({sub: 'u_cli_perm', exp: 1_900_000_000});
	const refreshToken = makeJwt({sub: 'u_cli_perm', typ: 'rt'});
	const crsrLeak = 'crsr_cli_stderr_secret_12345';
	const allSecrets = [secret, accessToken, refreshToken, crsrLeak];
	const env = {...process.env, HOME: tmp.home, PROFLOW_CURSOR_HOME: tmp.home};

	const stateFiles = [
		{
			name: 'cursor-proxy.json',
			content: {schemaVersion: 1, port, pid: null, secret, startedAt: null, idleTimeoutMs: 600_000},
		},
		{
			name: 'cursor-auth.json',
			content: {
				schemaVersion: 1,
				authMethod: 'pkce_browser',
				accessToken,
				refreshToken,
				expiresAt: Date.UTC(2026, 11, 18, 14, 0, 0),
				refreshable: true,
				accountId: 'u_cli_perm',
				email: 'perm@example.com',
				updatedAt: '2026-12-18T12:00:00.000Z',
			},
		},
		{
			name: 'cursor-models.json',
			content: {schemaVersion: 1, accountId: 'u_cli_perm', fetchedAt: '2026-12-18T12:00:00.000Z', models: {}},
		},
		{
			name: 'cursor-conversations.json',
			content: {schemaVersion: 1, maxEntries: 512, entries: []},
		},
	];

	try {
		for (const sf of stateFiles) {
			const p = join(ccDir, sf.name);
			writeFileSync(p, `${JSON.stringify(sf.content, null, 2)}\n`, {mode: 0o600});
			chmodSync(p, 0o600);
		}

		for (const sf of stateFiles) {
			const p = join(ccDir, sf.name);
			chmodSync(p, 0o644);

			for (const flag of ['--ensure', '--serve']) {
				const res = await runCliAsync([flag], env);
				assert.notEqual(res.status, 0, `${flag} must reject 0644 ${sf.name}`);
				assert.equal(res.stdout, '', `failed ${flag} must write nothing to stdout`);
				assert.ok(
					res.stderr.includes(`chmod 600 ${p}`),
					`${flag} stderr must include exact "chmod 600 ${p}" remediation (got: ${res.stderr})`,
				);
				assertRedacted(res.stdout + res.stderr, allSecrets);
			}

			chmodSync(p, 0o600);
		}

		const badOpt = await runCliAsync(['--status', `--bogus=${crsrLeak}:${accessToken}`], env);
		assert.notEqual(badOpt.status, 0);
		assert.equal(badOpt.stdout, '');
		assertRedacted(badOpt.stdout + badOpt.stderr, allSecrets);
	} finally {
		spawnSync(process.execPath, [CLI_ENTRYPOINT, '--stop'], {env, stdio: 'ignore', timeout: 5000});
		tmp.cleanup();
	}
});


check('R018: client disconnect during stalled pre-registration openAgentRunSession aborts upstream HTTP/2 stream cleanly with zero leak', async () => {
	let streamDestroyed = false;
	let sessionDestroyed = false;
	let writeStartedResolve;
	const writeStarted = new Promise((r) => {
		writeStartedResolve = r;
	});

	const stalledInitialConnect = () => {
		const listeners = new Map();
		const emit = (ev, ...args) => {
			for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args);
		};
		const fakeStream = {
			destroyed: false,
			writableEnded: false,
			once(ev, fn) {
				const set = listeners.get(ev) ?? new Set();
				set.add(fn);
				listeners.set(ev, set);
				return fakeStream;
			},
			on(ev, fn) {
				return fakeStream.once(ev, fn);
			},
			write(_chunk, _cb) {
				writeStartedResolve();
				return false;
			},
			destroy() {
				if (fakeStream.destroyed) return;
				fakeStream.destroyed = true;
				streamDestroyed = true;
				emit('close');
			},
			close() {
				fakeStream.destroy();
			},
		};
		const fakeSession = {
			destroyed: false,
			closed: false,
			once() {
				return fakeSession;
			},
			request() {
				return fakeStream;
			},
			destroy() {
				fakeSession.destroyed = true;
				sessionDestroyed = true;
			},
			close() {
				fakeSession.closed = true;
			},
		};
		return fakeSession;
	};

	const harness = await createDaemonHarness({
		serverOptions: {
			connect: stalledInitialConnect,
		},
	});

	try {
		const ac = new AbortController();
		const fetchPromise = fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r018'},
			signal: ac.signal,
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: true,
				messages: [{role: 'user', content: 'stall connect'}],
			}),
		}).catch((err) => err);

		await writeStarted;
		ac.abort();
		await fetchPromise;

		const deadline = Date.now() + 2_000;
		let status = null;
		while (Date.now() < deadline) {
			status = await fetch(`${harness.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harness.secret}`},
			}).then((r) => r.json());
			if (streamDestroyed && status.activeStreams === 0 && status.suspendedRuns === 0 && status.activeSessions === 0) {
				break;
			}
			await new Promise((r) => setTimeout(r, 10));
		}

		assert.equal(streamDestroyed, true, 'R018: stalled pre-registration upstream stream MUST be destroyed on client disconnect');
		assert.equal(sessionDestroyed, true, 'R018: upstream HTTP/2 session MUST be destroyed on client disconnect');
		assert.equal(status.activeStreams, 0);
		assert.equal(status.suspendedRuns, 0);
		assert.equal(status.activeSessions, 0);
	} finally {
		await harness.close();
	}
});


check('R019: stalled HTTP/2 write during abortAndCleanup still aborts and releases all counters within bounded time (< 1s)', async () => {
	let stallWrites = false;

	const stallingConnect = (authority, opts) => {
		const session = http2.connect(authority, opts);
		const origRequest = session.request.bind(session);
		session.request = (headers, reqOpts) => {
			const stream = origRequest(headers, reqOpts);
			const origWrite = stream.write.bind(stream);
			stream.write = (chunk, encoding, cb) => {
				if (stallWrites) {
					return false;
				}
				return origWrite(chunk, encoding, cb);
			};
			return stream;
		};
		return session;
	};

	const harness = await createDaemonHarness({
		serverOptions: {
			connect: stallingConnect,
			abortWriteTimeoutMs: 120,
		},
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {id: 88, shell_args: {command: 'hang'}},
						}),
					);
				}
			}
		},
	});

	try {
		const r1 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r019'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: [{name: 'shell_command', input_schema: {type: 'object', properties: {}}}],
				messages: [{role: 'user', content: 'run tool'}],
			}),
		});
		assert.equal(r1.status, 200);
		const b1 = await r1.json();
		assert.equal(b1.stop_reason, 'tool_use');
		const toolId = b1.content[0].id;

		stallWrites = true;
		const start = Date.now();
		const evRes = await fetch(`${harness.baseUrl}/control/event`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				type: 'tool_denied',
				toolCallId: toolId,
				toolName: 'shell_command',
				redirected: false,
				reason: 'User denied while socket stalled',
			}),
		});
		const elapsed = Date.now() - start;
		assert.equal(evRes.status, 202);
		assert.ok(elapsed < 1_000, `R019: abortAndCleanup must complete within bounded time (< 1s), took ${elapsed}ms`);

		const status = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(status.activeStreams, 0);
		assert.equal(status.suspendedRuns, 0);
		assert.equal(status.activeSessions, 0);
	} finally {
		await harness.close();
	}
});


check('R021: clean upstream end while suspended immediately cleans up and allows idle shutdown; stale suspended runs orphan and reap', async () => {
	let closeUpstreamCleanly = null;
	let idleShutdownFired = false;
	let idleShutdownResolve;
	const idleShutdownPromise = new Promise((r) => {
		idleShutdownResolve = r;
	});

	const harnessA = await createDaemonHarness({
		serverOptions: {
			idleTimeoutMs: 60,
			clock: () => Date.now(),
			onIdleShutdown: () => {
				idleShutdownFired = true;
				idleShutdownResolve();
			},
		},
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {id: 91, shell_args: {command: 'echo wait'}},
						}),
					);
					await new Promise((resolve) => {
						closeUpstreamCleanly = resolve;
					});
					ctx.sendConnectEndStream({});
					return;
				}
			}
		},
	});

	try {
		const res = await fetch(`${harnessA.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harnessA.headers, 'x-session-id': 'sess-r021-a'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: [{name: 'shell_command', input_schema: {type: 'object', properties: {}}}],
				messages: [{role: 'user', content: 'suspend then end'}],
			}),
		});
		const body = await res.json();
		assert.equal(body.stop_reason, 'tool_use');

		const whileSuspended = await fetch(`${harnessA.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harnessA.secret}`},
		}).then((r) => r.json());
		assert.equal(whileSuspended.suspendedRuns, 1);
		assert.equal(whileSuspended.activeSessions, 1);
		assert.equal(idleShutdownFired, false, 'idle shutdown must NOT fire while suspended');

		closeUpstreamCleanly();

		const deadline = Date.now() + 2_000;
		let afterEnd = null;
		while (Date.now() < deadline) {
			afterEnd = await fetch(`${harnessA.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harnessA.secret}`},
			}).then((r) => r.json());
			if (afterEnd.suspendedRuns === 0 && afterEnd.activeSessions === 0) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.equal(afterEnd.suspendedRuns, 0, 'R021: suspendedRuns must immediately return to 0 on clean upstream end');
		assert.equal(afterEnd.activeSessions, 0, 'R021: activeSessions must immediately return to 0 on clean upstream end');

		await Promise.race([
			idleShutdownPromise,
			new Promise((_, rej) => setTimeout(() => rej(new Error('R021: idle shutdown never fired after suspended clean end')), 2_000)),
		]);
		assert.equal(idleShutdownFired, true);
	} finally {
		await harnessA.close();
	}

	const harnessB = await createDaemonHarness({
		serverOptions: {
			clock: () => Date.now(),
			suspendedInactivityTimeoutMs: 40,
			orphanTtlMs: 40,
		},
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {id: 92, shell_args: {command: 'echo orphan'}},
						}),
					);
				}
			}
		},
	});

	try {
		const res = await fetch(`${harnessB.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harnessB.headers, 'x-session-id': 'sess-r021-b'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: [{name: 'shell_command', input_schema: {type: 'object', properties: {}}}],
				messages: [{role: 'user', content: 'suspend and orphan'}],
			}),
		});
		const body = await res.json();
		assert.equal(body.stop_reason, 'tool_use');

		const deadline = Date.now() + 2_000;
		let status = null;
		while (Date.now() < deadline) {
			status = await fetch(`${harnessB.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harnessB.secret}`},
			}).then((r) => r.json());
			if (status.suspendedRuns === 0 && status.activeSessions === 0) break;
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(status.suspendedRuns, 0, 'R021: orphaned suspended run must be reaped');
		assert.equal(status.activeSessions, 0, 'R021: orphaned session work must be released after reap');
	} finally {
		await harnessB.close();
	}
});


check('R032 & R057: non-visible heartbeats never grow pending queue while suspended, and visible buffer enforces maxPendingEventBytes', async () => {
	let floodTrigger = null;
	const harness = await createDaemonHarness({
		serverOptions: {
			maxPendingEventBytes: 512,
		},
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					const text = msg.run_request.action?.user_message_action?.user_message?.text ?? '';
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {id: text === 'heartbeats' ? 101 : 102, shell_args: {command: text}},
						}),
					);
					await new Promise((r) => {
						floodTrigger = r;
					});
					if (text === 'heartbeats') {
						for (let i = 0; i < 100; i += 1) {
							ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {heartbeat: {}}}));
						}
					} else {
						for (let i = 0; i < 10; i += 1) {
							ctx.sendConnectFrame(
								encodeMessage('AgentServerMessage', {
									interaction_update: {text_delta: {text: 'V'.repeat(120)}},
								}),
							);
						}
					}
				} else if (msg.exec_client_control_message?.stream_close) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'hb-ok'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 1, output_tokens: 1}}}));
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const hb1 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r032-hb'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: [{name: 'shell_command', input_schema: {type: 'object', properties: {}}}],
				messages: [{role: 'user', content: 'heartbeats'}],
			}),
		}).then((r) => r.json());
		assert.equal(hb1.stop_reason, 'tool_use');
		const hbToolId = hb1.content[0].id;
		floodTrigger();
		await new Promise((r) => setTimeout(r, 40));

		const hb2 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r032-hb'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: [{name: 'shell_command', input_schema: {type: 'object', properties: {}}}],
				messages: [
					{role: 'user', content: 'heartbeats'},
					{role: 'assistant', content: [{type: 'tool_use', id: hbToolId, name: 'shell_command', input: {command: 'heartbeats'}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: hbToolId, content: 'ok'}]},
				],
			}),
		});
		assert.equal(hb2.status, 200, '100 heartbeat frames must NOT exceed 512-byte visible event buffer');
		assert.equal((await hb2.json()).content[0].text, 'hb-ok');

		const fl1 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r032-flood'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: [{name: 'shell_command', input_schema: {type: 'object', properties: {}}}],
				messages: [{role: 'user', content: 'flood'}],
			}),
		}).then((r) => r.json());
		assert.equal(fl1.stop_reason, 'tool_use');
		floodTrigger();

		const deadline = Date.now() + 2_000;
		let status = null;
		while (Date.now() < deadline) {
			status = await fetch(`${harness.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harness.secret}`},
			}).then((r) => r.json());
			if (status.suspendedRuns === 0 && status.activeSessions === 0) break;
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(status.suspendedRuns, 0, 'R032: runaway visible flood must terminate and clean up suspended run');
		assert.equal(status.activeSessions, 0);
	} finally {
		await harness.close();
	}

	const harnessBP = await createDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				for (let i = 0; i < 40; i += 1) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: `[${String(i).padStart(2, '0')}]` + 'B'.repeat(8192)}},
						}),
					);
				}
				ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 10, output_tokens: 40}}}));
				ctx.sendConnectEndStream({});
				break;
			}
		},
	});
	try {
		const rawSse = await new Promise((resolve, reject) => {
			const req = http.request(
				{
					host: '127.0.0.1',
					port: harnessBP.srv.port,
					path: '/v1/messages',
					method: 'POST',
					headers: harnessBP.headers,
				},
				(res) => {
					res.pause();
					const chunks = [];
					res.on('data', (c) => chunks.push(c));
					res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
					res.on('error', reject);
					setTimeout(() => res.resume(), 35);
				},
			);
			req.on('error', reject);
			req.end(
				JSON.stringify({
					model: 'composer-1',
					max_tokens: 256,
					stream: true,
					messages: [{role: 'user', content: 'backpressure'}],
				}),
			);
		});
		const events = parseSseEvents(rawSse);
		const textDeltas = events
			.filter((e) => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta')
			.map((e) => e.data.delta.text);
		assert.equal(textDeltas.length, 40, 'all 40 large SSE deltas must arrive under backpressure');
		for (let i = 0; i < 40; i += 1) {
			assert.ok(textDeltas[i].startsWith(`[${String(i).padStart(2, '0')}]`), `SSE delta ${i} arrived out of order`);
		}
		assert.equal(events.at(-1).event, 'message_stop');
	} finally {
		await harnessBP.close();
	}
});


check('R047: POST /control/shutdown aborts in-flight auth and catalog operations cleanly and flushes async stores', async () => {
	let authAborted = false;
	let catalogAborted = false;
	let authStartedResolve;
	const authStarted = new Promise((r) => {
		authStartedResolve = r;
	});
	let catalogStartedResolve;
	const catalogStarted = new Promise((r) => {
		catalogStartedResolve = r;
	});
	let shutdownCompletedResolve;
	const shutdownCompleted = new Promise((r) => {
		shutdownCompletedResolve = r;
	});

	let allowInitialCatalog = true;

	const harness = await createDaemonHarness({
		authOptions: {
			fetchImpl: (_url, {signal} = {}) => {
				authStartedResolve();
				return new Promise((_resolve, reject) => {
					signal?.addEventListener(
						'abort',
						() => {
							authAborted = true;
							reject(Object.assign(new Error('auth aborted'), {name: 'AbortError'}));
						},
						{once: true},
					);
				});
			},
		},
		catalogOptions: {
			fetchUsableModels: ({accessToken, timeoutMs, signal}) => {
				if (allowInitialCatalog) {
					allowInitialCatalog = false;
					return Promise.resolve(DEFAULT_RAW_MODELS);
				}
				catalogStartedResolve();
				return new Promise((_resolve, reject) => {
					signal?.addEventListener(
						'abort',
						() => {
							catalogAborted = true;
							reject(Object.assign(new Error('catalog aborted'), {name: 'AbortError'}));
						},
						{once: true},
					);
				});
			},
		},
		serverOptions: {
			onShutdown: () => {
				shutdownCompletedResolve();
			},
		},
	});

	try {
		const loginPromise = fetch(`${harness.baseUrl}/control/auth/login`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({action: 'api_key_exchange', apiKey: 'crsr_inflight_r047_test_key'}),
		}).then((r) => ({status: r.status}));

		const refreshPromise = fetch(`${harness.baseUrl}/control/models/refresh`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({}),
		}).then((r) => ({status: r.status}));

		await Promise.all([authStarted, catalogStarted]);

		const statusBefore = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.ok(statusBefore.activeAuthOps >= 1, 'auth op should be active before shutdown');
		assert.equal(statusBefore.activeCatalogOps, 1, 'catalog op should be active before shutdown');

		const shutRes = await fetch(`${harness.baseUrl}/control/shutdown`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({mode: 'abort', timeoutMs: 2_000}),
		});
		assert.equal(shutRes.status, 202);

		await Promise.race([
			shutdownCompleted,
			new Promise((_, rej) => setTimeout(() => rej(new Error('R047: shutdown did not complete')), 2_000)),
		]);
		const [loginResult, refreshResult] = await Promise.all([loginPromise, refreshPromise]);

		assert.equal(authAborted, true, 'R047: shutdown MUST abort in-flight auth operations');
		assert.equal(catalogAborted, true, 'R047: shutdown MUST abort in-flight catalog refresh');
		assert.ok(loginResult.status >= 400);
		assert.ok(refreshResult.status >= 400);

		const statusAfter = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(statusAfter.activeAuthOps, 0);
		assert.equal(statusAfter.activeCatalogOps, 0);
	} finally {
		await harness.close();
	}
});


check('R054: mid-tool token expiry refreshes cleanly for next turn and surfaces 401 when refresh is revoked', async () => {
	let refreshCalls = 0;
	let failRefresh = false;
	const seenAuthHeaders = [];

	const harness = await createDaemonHarness({
		authOptions: {
			fetchImpl: async () => {
				refreshCalls += 1;
				if (failRefresh) {
					return new Response(JSON.stringify({error: 'invalid_grant'}), {
						status: 401,
						headers: {'content-type': 'application/json'},
					});
				}
				const nextExp = Math.floor((harness.clock.now() + 3_600_000) / 1000);
				const nextJwt = makeJwt({sub: 'user_loopback', exp: nextExp});
				return new Response(
					JSON.stringify({
						access_token: nextJwt,
						refresh_token: 'rt_refreshed_r054',
						accessToken: nextJwt,
						refreshToken: 'rt_refreshed_r054',
					}),
					{status: 200, headers: {'content-type': 'application/json'}},
				);
			},
		},
		runHandler: async (stream, headers, ctx) => {
			seenAuthHeaders.push(headers.authorization);
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					const text = msg.run_request.action?.user_message_action?.user_message?.text ?? '';
					if (text === 'tool-turn') {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								exec_server_message: {id: 121, shell_args: {command: 'long-tool'}},
							}),
						);
					} else {
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'fresh-after-expiry'}}}));
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 5, output_tokens: 3}}}));
						ctx.sendConnectEndStream({});
						break;
					}
				} else if (msg.exec_client_control_message?.stream_close) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'resumed-ok'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 5, output_tokens: 3}}}));
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const t1 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r054-exp'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: [{name: 'shell_command', input_schema: {type: 'object', properties: {}}}],
				messages: [{role: 'user', content: 'tool-turn'}],
			}),
		}).then((r) => r.json());
		assert.equal(t1.stop_reason, 'tool_use');
		const toolId = t1.content[0].id;

		harness.clock.advance(4_000_000);

		const t2 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r054-exp'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: [{name: 'shell_command', input_schema: {type: 'object', properties: {}}}],
				messages: [
					{role: 'user', content: 'tool-turn'},
					{role: 'assistant', content: [{type: 'tool_use', id: toolId, name: 'shell_command', input: {command: 'long-tool'}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: toolId, content: 'done'}]},
				],
			}),
		});
		assert.equal(t2.status, 200);
		assert.equal((await t2.json()).content[0].text, 'resumed-ok');

		const t3 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r054-exp'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				messages: [{role: 'user', content: 'after expiry'}],
			}),
		});
		assert.equal(t3.status, 200);
		assert.equal((await t3.json()).content[0].text, 'fresh-after-expiry');
		assert.equal(refreshCalls, 1, 'expired token must trigger single-flight refresh');
		assert.notEqual(seenAuthHeaders[0], seenAuthHeaders[1], 'refreshed turn must use new access token');

		failRefresh = true;
		harness.clock.advance(4_000_000);
		const t4 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r054-exp'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				messages: [{role: 'user', content: 'revoked turn'}],
			}),
		});
		assert.equal(t4.status, 401);
		const j4 = await t4.json();
		assert.equal(j4.error.type, 'authentication_error');
		assertRedacted(JSON.stringify(j4), [harness.secret, harness.tokens.accessToken, harness.tokens.refreshToken, 'rt_refreshed_r054']);

		const status = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(status.activeStreams, 0);
		assert.equal(status.suspendedRuns, 0);
		assert.equal(status.activeSessions, 0);
	} finally {
		await harness.close();
	}
});

check('R054: concurrent login, logout, and shutdown race leaves zero resurrected credentials and zero active ops', async () => {
	let exchangeStartedResolve;
	const exchangeStarted = new Promise((r) => {
		exchangeStartedResolve = r;
	});
	let shutdownDoneResolve;
	const shutdownDone = new Promise((r) => {
		shutdownDoneResolve = r;
	});

	const harness = await createDaemonHarness({
		authOptions: {
			fetchImpl: async (_url, {signal} = {}) => {
				exchangeStartedResolve();
				await new Promise((resolve, reject) => {
					const timer = setTimeout(resolve, 60);
					signal?.addEventListener(
						'abort',
						() => {
							clearTimeout(timer);
							reject(Object.assign(new Error('aborted during race'), {name: 'AbortError'}));
						},
						{once: true},
					);
				});
				const exp = Math.floor((Date.now() + 3_600_000) / 1000);
				const jwt = makeJwt({sub: 'user_resurrected', email: 'resurrected@example.com', exp});
				return new Response(
					JSON.stringify({
						accessToken: jwt,
						refreshToken: 'rt_resurrected_should_never_persist',
					}),
					{status: 200, headers: {'content-type': 'application/json'}},
				);
			},
		},
		serverOptions: {
			onShutdown: () => {
				shutdownDoneResolve();
			},
		},
	});

	try {
		const loginPromise = fetch(`${harness.baseUrl}/control/auth/login`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({action: 'api_key_exchange', apiKey: 'crsr_race_test_key_054'}),
		}).then((r) => r.status);

		await exchangeStarted;

		const [logoutStatus, shutdownStatus, loginStatus] = await Promise.all([
			fetch(`${harness.baseUrl}/control/auth/logout`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify({}),
			}).then((r) => r.status),
			fetch(`${harness.baseUrl}/control/shutdown`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify({mode: 'abort', timeoutMs: 2_000}),
			}).then((r) => r.status),
			loginPromise,
		]);

		assert.equal(shutdownStatus, 202);
		assert.ok([200, 503].includes(logoutStatus), `logout status should be 200 or 503, got ${logoutStatus}`);
		assert.ok(loginStatus >= 400, `aborted login exchange must not succeed, got ${loginStatus}`);

		await Promise.race([
			shutdownDone,
			new Promise((_, rej) => setTimeout(() => rej(new Error('R054: shutdown did not settle')), 2_000)),
		]);

		const postShutLogin = await fetch(`${harness.baseUrl}/control/auth/login`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({action: 'pkce_start'}),
		});
		assert.equal(postShutLogin.status, 503);

		const {authJson} = getStatePaths(harness.tmp.home);
		if (existsSync(authJson)) {
			const diskAuth = JSON.parse(readFileSync(authJson, 'utf8'));
			assert.notEqual(diskAuth.accountId, 'user_resurrected', 'R054: aborted login must NEVER resurrect credentials');
		}

		const status = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(status.activeAuthOps, 0);
		assert.equal(status.activeCatalogOps, 0);
		assert.equal(status.activeStreams, 0);
		assert.equal(status.suspendedRuns, 0);
	} finally {
		await harness.close();
	}
});


check('R008: concurrent /v1/messages, /control/models/refresh, and /control/auth/login during logout are rejected and aborted refresh cannot repopulate models after logout', async () => {
	let resolveSlowFetch = null;
	let slowFetchStartedResolve = null;
	const slowFetchStarted = new Promise((r) => {
		slowFetchStartedResolve = r;
	});
	let releaseLogoutRunCleanup = null;
	const logoutGateActive = new Promise((r) => {
		releaseLogoutRunCleanup = r;
	});

	let blockNextFetch = false;
	const harness = await createDaemonHarness({
		catalogOptions: {
			fetchUsableModels: async ({signal}) => {
				if (!blockNextFetch) {
					return DEFAULT_RAW_MODELS;
				}
				slowFetchStartedResolve();
				return new Promise((resolve) => {
					resolveSlowFetch = () =>
						resolve([
							{
								model_id: 'resurrected-after-logout-model',
								display_name: 'Resurrected Model',
								usable: true,
								context_window: 200_000,
							},
						]);
					signal?.addEventListener('abort', () => {}, {once: true});
				});
			},
		},
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'active-before-logout'}},
						}),
					);
					await new Promise((resolve) => {
						stream.once('close', resolve);
						stream.once('error', resolve);
					});
					return;
				}
			}
		},
	});

	try {
		const paths = getStatePaths(harness.tmp.home);
		writeFileSync(
			paths.providersJson,
			JSON.stringify({providers: {cursor: {type: 'anthropic', baseURL: harness.baseUrl, models: {}}}}, null, 2),
			{mode: 0o600},
		);
		await harness.catalogService.refresh();
		assert.ok(Object.keys(harness.catalogService.getCachedCatalog().models).length > 0);
		harness.catalogService.recordObservedContextLimit('composer-1', 120_000);
		await harness.catalogService.flush();

		blockNextFetch = true;
		const slowRefreshPromise = harness.catalogService.refresh().catch((err) => err);
		await slowFetchStarted;

		const origLogout = harness.authService.logout;
		let allowLogoutProceed = null;
		const logoutPause = new Promise((r) => {
			allowLogoutProceed = r;
		});
		harness.authService.logout = async (...args) => {
			releaseLogoutRunCleanup();
			await logoutPause;
			return origLogout(...args);
		};

		const logoutReqPromise = fetch(`${harness.baseUrl}/control/auth/logout`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${harness.secret}`,
				'content-type': 'application/json',
			},
			body: '{}',
		});

		await new Promise((r) => setTimeout(r, 20));

		const [msgRes, refreshRes, loginRes] = await Promise.all([
			fetch(`${harness.baseUrl}/v1/messages`, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${harness.secret}`,
					'content-type': 'application/json',
				},
				body: JSON.stringify({
					model: 'composer-1',
					max_tokens: 64,
					stream: false,
					messages: [{role: 'user', content: 'should be blocked during logout'}],
				}),
			}),
			fetch(`${harness.baseUrl}/control/models/refresh`, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${harness.secret}`,
					'content-type': 'application/json',
				},
				body: '{}',
			}),
			fetch(`${harness.baseUrl}/control/auth/login`, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${harness.secret}`,
					'content-type': 'application/json',
				},
				body: JSON.stringify({action: 'pkce_start'}),
			}),
		]);

		assert.equal(msgRes.status, 401, 'concurrent /v1/messages during logout must be rejected with 401');
		assert.equal(refreshRes.status, 409, 'concurrent /control/models/refresh during logout must be rejected with 409');
		assert.equal(loginRes.status, 409, 'concurrent /control/auth/login during logout must be rejected with 409');

		resolveSlowFetch();
		await logoutGateActive;
		allowLogoutProceed();

		const logoutRes = await logoutReqPromise;
		assert.equal(logoutRes.status, 200);
		const slowRefreshOutcome = await slowRefreshPromise;
		assert.ok(slowRefreshOutcome instanceof Error, 'aborted catalog refresh must reject rather than commit');

		const modelsOnDisk = JSON.parse(readFileSync(paths.modelsJson, 'utf8'));
		assert.deepEqual(modelsOnDisk.models, {}, 'cursor-models.json must remain empty after logout');
		assert.equal(modelsOnDisk.accountId, null);
		assert.equal(modelsOnDisk.fetchedAt, null);

		const providersOnDisk = JSON.parse(readFileSync(paths.providersJson, 'utf8'));
		assert.deepEqual(
			providersOnDisk.providers.cursor.models,
			{},
			'provider.cursor.models must remain empty after logout',
		);
		assert.equal(existsSync(paths.contextLimitsJson), false, 'cursor-context-limits.json must stay cleared');
		assert.equal(harness.authService.getPublicStatus().authenticated, false);
	} finally {
		await harness.close();
	}
});


const passed = [];
for (const [name, fn] of suite) {
	await fn();
	passed.push(name);
}

console.log(`\n✓ mod-cursor loopback-daemon test — ${passed.length} checks passed\n`);
for (const name of passed) console.log(`  ✓ ${name}`);
console.log('');
