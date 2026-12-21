
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {EventEmitter} from 'node:events';
import {statSync} from 'node:fs';
import http2 from 'node:http2';
import {
	assertRedacted,
	createFakeClock,
	createMockHttp2ConnectServer,
	createMockHttpServer,
	createTempHome,
	makeHexSecret,
	makeJwt,
} from './helpers.mjs';
import {
	PROTO_SCHEMA,
	PROTO_SCHEMA_STATS,
	ProtoWireError,
	decodeListValue,
	decodeMessage,
	decodeStruct,
	decodeValue,
	encodeListValue,
	encodeMessage,
	encodeStruct,
	encodeValue,
} from '../scripts/cursor-proxy/proto.mjs';
import {
	CURSOR_API_URL,
	CURSOR_CLIENT_VERSION,
	DEFAULT_MAX_RECOVERY_RETRIES,
	TURN_END_DRAIN_TIMEOUT_MS,
	ConnectFrameDecoder,
	CursorTransportError,
	armExecHeartbeat,
	buildAgentRunRequest,
	buildRootPromptMessagesJson,
	classifyConnectError,
	classifyH2Error,
	computeRecoveryDelayMs,
	createStreamDeduplicator,
	frameConnectMessage,
	openAgentRunSession,
	openBidiConnectStream,
	parseConnectEndStream,
	resolveRequestedModel,
	runAgentStream,
	sanitizeCallerHeaders,
	estimateDecodedEventBytes,
	sanitizeCursorToolSchema,
	unaryProtoRpc,
} from '../scripts/cursor-proxy/connect.mjs';

const tests = [];
function test(name, fn) {
	tests.push({name, fn});
}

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

function readFirstTag(bytes) {
	let shift = 0;
	let tag = 0;
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		tag |= (b & 0x7f) << shift;
		if ((b & 0x80) === 0) {
			return {fieldNumber: tag >>> 3, wireType: tag & 0x07};
		}
		shift += 7;
	}
	throw new Error('Truncated tag');
}

function syntheticFieldValue(field, depth = 0) {
	if (field.mapKeyType) {
		const k = 'k1';
		const v = syntheticScalarOrMessage(field.mapValueType, depth + 1);
		const m = Object.create(null);
		m[k] = v;
		return m;
	}
	if (field.repeated) {
		if (field.isMessage && depth >= 2) return [];
		return [syntheticScalarOrMessage(field.type, depth + 1)];
	}
	return syntheticScalarOrMessage(field.type, depth + 1);
}

function syntheticScalarOrMessage(typeName, depth) {
	switch (typeName) {
		case 'string':
			return `val_${depth}`;
		case 'bytes':
			return new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
		case 'bool':
			return true;
		case 'int32':
		case 'sint32':
		case 'sfixed32':
			return -42;
		case 'uint32':
		case 'fixed32':
			return 12345;
		case 'int64':
		case 'sint64':
		case 'sfixed64':
			return 9876543210;
		case 'uint64':
		case 'fixed64':
			return 123456789012;
		case 'double':
			return 3.5;
		case 'float':
			return 1.25;
		case 'NullValue':
			return 0;
		case 'ForceBackgroundShellStatus':
		case 'ForceBackgroundSubagentStatus':
		case 'ShellBackgroundReason':
			return 2;
		default: {
			const msgSchema = PROTO_SCHEMA[typeName];
			if (!msgSchema) {
				return {};
			}
			if (depth >= 2) {
				return decodeMessage(typeName, new Uint8Array(0));
			}
			return buildSyntheticMessage(typeName, depth);
		}
	}
}

function buildSyntheticMessage(typeName, depth = 0) {
	const schema = PROTO_SCHEMA[typeName];
	const obj = {};
	const pickedOneofs = new Set();
	for (const field of schema.fields) {
		if (field.oneof) {
			if (pickedOneofs.has(field.oneof)) continue;
			pickedOneofs.add(field.oneof);
		}
		obj[field.name] = syntheticFieldValue(field, depth);
	}
	return obj;
}


test('test helpers: temp home (0700), fake clock, hex secret, JWT, redaction, mock HTTP server', async () => {
	const tmp = createTempHome();
	try {
		const mode = statSync(tmp.commandcodeDir).mode & 0o777;
		assert.equal(mode, 0o700);
	} finally {
		tmp.cleanup();
	}

	const clock = createFakeClock(1_700_000_000_000);
	assert.equal(clock.now(), 1_700_000_000_000);
	assert.equal(clock.advance(5_000), 1_700_000_005_000);
	assert.equal(clock.set(1_800_000_000_000), 1_800_000_000_000);

	const secret = makeHexSecret();
	assert.match(secret, /^[0-9a-f]{64}$/);

	const jwt = makeJwt({sub: 'user_123', email: 'dev@example.com', exp: 1_900_000_000});
	const parts = jwt.split('.');
	assert.equal(parts.length, 3);
	const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
	assert.equal(claims.sub, 'user_123');
	assert.equal(claims.exp, 1_900_000_000);

	assertRedacted('clean status output without credentials', [secret, jwt]);
	assert.throws(() => assertRedacted(`leaked: ${secret}`, [secret]), (err) => {
		assert.ok(!err.message.includes(secret), 'assertion failure must not echo raw secret');
		return true;
	});

	const srv = await createMockHttpServer({
		'GET /ping': (_req, res) => {
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({ok: true}));
		},
	});
	try {
		const resp = await fetch(`${srv.url}/ping`);
		assert.equal(resp.status, 200);
		assert.deepEqual(await resp.json(), {ok: true});
		assert.equal(srv.requests.length, 1);
	} finally {
		await srv.close();
	}
});


test('protobuf schema declares all 206 verified messages (202 base + 4 Delete* schemas) and 867 fields', () => {
	const names = Object.keys(PROTO_SCHEMA);
	let fieldCount = 0;
	for (const name of names) {
		fieldCount += PROTO_SCHEMA[name].fields.length;
	}
	assert.equal(names.length, 206, `expected 206 messages, got ${names.length}`);
	assert.equal(fieldCount, 867, `expected 867 fields, got ${fieldCount}`);
	assert.equal(PROTO_SCHEMA_STATS.messageCount, 206);
	assert.equal(PROTO_SCHEMA_STATS.fieldCount, 867);
});

test('every single one of the 202 messages and all 860 fields round-trip cleanly', () => {
	let roundTrippedMessages = 0;
	let roundTrippedFields = 0;

	for (const [typeName, schema] of Object.entries(PROTO_SCHEMA)) {
		const sample = buildSyntheticMessage(typeName, 0);
		const encoded = encodeMessage(typeName, sample);
		assert.ok(encoded instanceof Uint8Array, `${typeName} encode must return Uint8Array`);
		const decoded = decodeMessage(typeName, encoded);

		for (const field of schema.fields) {
			if (!field.oneof) {
				assert.deepEqual(
					decoded[field.name],
					sample[field.name],
					`round-trip mismatch on ${typeName}.${field.name} (#${field.number})`,
				);
				roundTrippedFields += 1;
			}
		}

		for (const field of schema.fields) {
			if (!field.oneof) continue;
			const armValue = syntheticFieldValue(field, 0);
			const armPayload = {[field.name]: armValue};
			const armBytes = encodeMessage(typeName, armPayload);
			assert.ok(armBytes.byteLength > 0, `${typeName}.${field.name} oneof arm must emit bytes`);
			const armDecoded = decodeMessage(typeName, armBytes);
			assert.deepEqual(
				armDecoded[field.name],
				armValue,
				`oneof round-trip mismatch on ${typeName}.${field.name} (#${field.number})`,
			);
			roundTrippedFields += 1;
		}

		roundTrippedMessages += 1;
	}

	assert.equal(roundTrippedMessages, 206);
	assert.equal(roundTrippedFields, 867);
});


test('decoder skips unknown fields across wire types 0, 1, 2, and 5 while preserving known fields', () => {
	const known1 = encodeMessage('Error', {message: 'hello'});
	const unkVarint = concatBytes(rawVarint((90 << 3) | 0), rawVarint(150));
	const unk64 = concatBytes(rawVarint((91 << 3) | 1), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
	const unkLen = concatBytes(rawVarint((92 << 3) | 2), rawVarint(4), new Uint8Array([9, 8, 7, 6]));
	const unk32 = concatBytes(rawVarint((93 << 3) | 5), new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]));

	const combined = concatBytes(unkVarint, unk64, known1, unkLen, unk32);
	const decoded = decodeMessage('Error', combined);
	assert.equal(decoded.message, 'hello');
});

test('decoder rejects malformed protobuf wire inputs with ProtoWireError', () => {
	const cases = [
		['truncated tag varint', new Uint8Array([0x80])],
		['truncated value varint', new Uint8Array([0x08, 0x80, 0x81])],
		['varint exceeding 10 bytes', new Uint8Array([0x08, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x01])],
		['out-of-bounds length-delimited', new Uint8Array([0x0a, 0x20, 0x41, 0x42])],
		['negative/huge 64-bit length-delimited', concatBytes(new Uint8Array([0x0a]), new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]))],
		['invalid wire type 3 (SGROUP)', concatBytes(rawVarint((99 << 3) | 3))],
		['invalid wire type 4 (EGROUP)', concatBytes(rawVarint((99 << 3) | 4))],
		['invalid wire type 6', concatBytes(rawVarint((99 << 3) | 6))],
		['invalid wire type 7', concatBytes(rawVarint((99 << 3) | 7))],
		['illegal field number 0', new Uint8Array([0x00, 0x01])],
		['truncated 64-bit fixed', concatBytes(rawVarint((99 << 3) | 1), new Uint8Array([1, 2, 3]))],
		['truncated 32-bit fixed', concatBytes(rawVarint((99 << 3) | 5), new Uint8Array([1, 2]))],
		['wire type mismatch on known string field', concatBytes(rawVarint((1 << 3) | 0), rawVarint(7))],
	];

	for (const [label, payload] of cases) {
		assert.throws(
			() => decodeMessage('Error', payload),
			(err) => err instanceof ProtoWireError,
			`expected ProtoWireError for case: ${label}`,
		);
	}
});


test('google.protobuf.Value / Struct / ListValue JSON <-> binary round-trip', () => {
	const values = [
		null,
		true,
		false,
		0,
		-42,
		3.1415926535,
		'',
		'hello world 🚀 日本語',
		[],
		{},
		[null, true, false, 0, 1.5, 'x', [], {}],
		{
			type: 'object',
			required: ['file_path'],
			additionalProperties: false,
			properties: {
				file_path: {type: 'string', description: 'Absolute path'},
				offset: {type: 'number', minimum: 0},
				nested: {items: [1, null, {deep: [true, 'ok']}]},
			},
			emptyObj: {},
			emptyArr: [],
		},
	];

	for (const val of values) {
		const encoded = encodeValue(val);
		const decoded = decodeValue(encoded);
		assert.deepEqual(decoded, val);
	}

	const structObj = {a: 1, b: 'two', c: [true, null], d: {nested: 'yes'}};
	assert.deepEqual(decodeStruct(encodeStruct(structObj)), structObj);

	const listArr = [1, 'two', false, null, {k: 'v'}, []];
	assert.deepEqual(decodeListValue(encodeListValue(listArr)), listArr);
});


test('ExecServerMessage and ExecClientMessage obey exact #45..#55 wire field asymmetry', () => {
	const serverExpected = [
		['pi_read_args', 45, {path: '/tmp/a.txt'}],
		['pi_bash_args', 46, {command: 'echo hi', timeout: 5}],
		['pi_edit_args', 47, {path: '/tmp/a.txt', edits: [{old_text: 'a', new_text: 'b'}]}],
		['pi_write_args', 48, {path: '/tmp/a.txt', content: 'hello'}],
		['pi_grep_args', 49, {pattern: 'foo'}],
		['pi_find_args', 50, {pattern: '*.mjs'}],
		['pi_ls_args', 51, {path: '/tmp'}],
		['mini_swe_agent_bash_args', 52, {command: 'ls', working_directory: '/tmp', timeout: 30, tool_call_id: 'tc1'}],
		['conversation_search_args', 53, {query: 'auth', tool_call_id: 'tc2'}],
		['agent_store_conflict_args', 54, {}],
	];

	const serverSchema = PROTO_SCHEMA.ExecServerMessage;
	assert.equal(serverSchema.byName.get('accept_hook_additional_contexts').number, 55);

	for (const [fieldName, expectedNum, payload] of serverExpected) {
		const def = serverSchema.byName.get(fieldName);
		assert.ok(def, `missing ExecServerMessage.${fieldName}`);
		assert.equal(def.number, expectedNum, `ExecServerMessage.${fieldName} must be #${expectedNum}`);

		const wire = encodeMessage('ExecServerMessage', {[fieldName]: payload});
		const tag = readFirstTag(wire);
		assert.equal(tag.fieldNumber, expectedNum, `wire tag for ExecServerMessage.${fieldName}`);
		assert.equal(tag.wireType, 2);

		const decoded = decodeMessage('ExecServerMessage', wire);
		assert.ok(decoded[fieldName] !== undefined);
	}

	const clientExpected = [
		['hook_additional_contexts', 45, [{}]],
		['pi_read_result', 46, {success: {output: 'line1'}}],
		['pi_bash_result', 47, {success: {output: 'ok'}}],
		['pi_edit_result', 48, {success: {output: 'edited', diff: '', patch: ''}}],
		['pi_write_result', 49, {success: {output: 'written'}}],
		['pi_grep_result', 50, {success: {output: 'match', lines_truncated: false}}],
		['pi_find_result', 51, {success: {output: 'a.mjs'}}],
		['pi_ls_result', 52, {success: {output: 'dir/'}}],
		['conversation_search_result', 53, {error: {error: 'unsupported'}}],
		['agent_store_conflict_result', 54, {error: {error: 'unsupported'}}],
		['mini_swe_agent_bash_result', 55, {rejected: {command: 'ls', working_directory: '/tmp', reason: 'no', is_readonly: false}}],
	];

	const clientSchema = PROTO_SCHEMA.ExecClientMessage;
	for (const [fieldName, expectedNum, payload] of clientExpected) {
		const def = clientSchema.byName.get(fieldName);
		assert.ok(def, `missing ExecClientMessage.${fieldName}`);
		assert.equal(def.number, expectedNum, `ExecClientMessage.${fieldName} must be #${expectedNum}`);

		const wire = encodeMessage('ExecClientMessage', {[fieldName]: payload});
		const tag = readFirstTag(wire);
		assert.equal(tag.fieldNumber, expectedNum, `wire tag for ExecClientMessage.${fieldName}`);
		assert.equal(tag.wireType, 2);

		const decoded = decodeMessage('ExecClientMessage', wire);
		assert.ok(decoded[fieldName] !== undefined);
	}
});


test('Connect 5-byte envelope framing handles split chunks, multi-frame chunks, end-stream JSON, and oversized guard', () => {
	const p1 = encodeMessage('TextDeltaUpdate', {text: 'chunk-one'});
	const p2 = encodeMessage('TextDeltaUpdate', {text: 'chunk-two'});
	const endJson = new TextEncoder().encode(JSON.stringify({error: {code: 'resource_exhausted', message: 'quota'}}));

	const f1 = frameConnectMessage(p1, 0x00);
	assert.equal(f1[0], 0x00);
	assert.equal(new DataView(f1.buffer, f1.byteOffset, f1.byteLength).getUint32(1, false), p1.byteLength);
	assert.equal(f1.byteLength, 5 + p1.byteLength);

	const f2 = frameConnectMessage(p2, 0x00);
	const f3 = frameConnectMessage(endJson, 0x02);
	const combined = concatBytes(f1, f2, f3);

	const byteDecoder = new ConnectFrameDecoder();
	const streamed = [];
	for (let i = 0; i < combined.byteLength; i++) {
		streamed.push(...byteDecoder.push(combined.subarray(i, i + 1)));
	}
	byteDecoder.finish();
	assert.equal(streamed.length, 3);
	assert.equal(streamed[0].flags, 0x00);
	assert.deepEqual(decodeMessage('TextDeltaUpdate', streamed[0].payload), {text: 'chunk-one'});
	assert.deepEqual(decodeMessage('TextDeltaUpdate', streamed[1].payload), {text: 'chunk-two'});
	assert.equal(streamed[2].flags, 0x02);
	assert.deepEqual(parseConnectEndStream(streamed[2].payload), {
		error: {code: 'resource_exhausted', message: 'quota'},
	});

	const bulkDecoder = new ConnectFrameDecoder();
	const bulk = bulkDecoder.push(combined);
	bulkDecoder.finish();
	assert.equal(bulk.length, 3);

	assert.deepEqual(parseConnectEndStream(new Uint8Array(0)), {});
	assert.deepEqual(parseConnectEndStream(new TextEncoder().encode('{}')), {});

	assert.throws(
		() => parseConnectEndStream(new TextEncoder().encode('{not-json')),
		(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol',
	);

	const smallGuard = new ConnectFrameDecoder({maxFrameBytes: 16});
	const hugeHeader = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x00]); 
	assert.throws(
		() => smallGuard.push(hugeHeader),
		(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol' && err.retryable === false,
	);

	const truncDecoder = new ConnectFrameDecoder();
	truncDecoder.push(new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x05, 0x01, 0x02]));
	assert.throws(
		() => truncDecoder.finish(),
		(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol',
	);
});


test('sanitizeCallerHeaders strips hop-by-hop, pseudo, and reserved headers while preserving safe headers', () => {
	const cleaned = sanitizeCallerHeaders({
		':method': 'GET',
		':path': '/evil',
		Connection: 'keep-alive',
		'Keep-Alive': 'timeout=5',
		'Proxy-Connection': 'keep-alive',
		'Transfer-Encoding': 'chunked',
		Upgrade: 'h2c',
		'HTTP2-Settings': 'abc',
		TE: 'gzip',
		Host: 'evil.example',
		'Content-Length': '999',
		'Content-Type': 'text/plain',
		'Connect-Protocol-Version': '99',
		Authorization: 'Bearer stolen',
		'X-Ghost-Mode': 'false',
		'X-Cursor-Client-Version': 'fake',
		'X-Cursor-Client-Type': 'web',
		'X-Request-Id': 'fixed',
		'X-Safe-Trace': 'trace-123',
		'User-Agent': 'proflow-test/1',
		'X-Empty': undefined,
	});

	assert.deepEqual(cleaned, {
		'x-safe-trace': 'trace-123',
		'user-agent': 'proflow-test/1',
	});
});

test('classifyH2Error and classifyConnectError categorize HTTP 464, ALPN h2, and Connect errors accurately', () => {
	const e464 = classifyH2Error(null, 464);
	assert.ok(e464 instanceof CursorTransportError);
	assert.equal(e464.category, 'network_proxy');
	assert.equal(e464.retryable, false);
	assert.equal(e464.action, 'test_a_direct_http2_path');
	assert.equal(e464.detail, 'http_464_or_h2_alpn_failed');

	const h2Err = Object.assign(new Error('HTTP/2 session failed'), {code: 'ERR_HTTP2_ERROR'});
	const eH2 = classifyH2Error(h2Err);
	assert.equal(eH2.category, 'network_proxy');
	assert.equal(eH2.retryable, false);

	const alpnErr = new Error('ALPN negotiation failed: h2 is not supported by remote server');
	const eAlpn = classifyH2Error(alpnErr);
	assert.equal(eAlpn.category, 'network_proxy');
	assert.equal(eAlpn.retryable, false);

	const unauth = classifyConnectError('unauthenticated', 'token expired');
	assert.equal(unauth.category, 'authentication');
	assert.equal(unauth.retryable, false);
	assert.equal(unauth.action, 'run_/cursor_login');

	const quota = classifyConnectError('resource_exhausted', 'rate limit exceeded');
	assert.equal(quota.category, 'rate_limit');
	assert.equal(quota.retryable, false);

	const ctxErr = classifyConnectError('resource_exhausted', 'context length exceeded max token limit');
	assert.equal(ctxErr.category, 'context');
	assert.equal(ctxErr.retryable, false);

	const unavail = classifyConnectError('unavailable', 'backend overloaded');
	assert.equal(unavail.category, 'capacity');
	assert.equal(unavail.retryable, true);

	const notFound = classifyConnectError('not_found', 'missing route');
	assert.equal(notFound.category, 'malformed_protocol');
	assert.equal(notFound.retryable, false);

	const invalidArg = classifyConnectError('invalid_argument', 'bad payload');
	assert.equal(invalidArg.category, 'malformed_protocol');
	assert.equal(invalidArg.retryable, false);

	assert.equal(CURSOR_API_URL, 'https://api2.cursor.sh');
	assert.equal(CURSOR_CLIENT_VERSION, 'cli-2026.07.23-e383d2b');
});


test('openBidiConnectStream sends exact Cursor HTTP/2 headers, sanitizes caller headers, and exchanges framed protobuf messages', async () => {
	const receivedClientMsgs = [];
	const server = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				receivedClientMsgs.push(msg);
				if (msg.run_request) {
					const delta = encodeMessage('AgentServerMessage', {
						interaction_update: {text_delta: {text: 'hello from cursor'}},
					});
					const ended = encodeMessage('AgentServerMessage', {
						interaction_update: {
							turn_ended: {input_tokens: 120, output_tokens: 45, cache_read_tokens: 20},
						},
					});
					ctx.sendConnectFrame(delta, 0x00);
					ctx.sendConnectFrame(ended, 0x00);
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const bidi = openBidiConnectStream({
			baseUrl: server.url,
			path: '/agent.v1.AgentService/Run',
			accessToken: 'tok_test_abc',
			headers: {
				Connection: 'keep-alive',
				Authorization: 'Bearer spoofed',
				Host: 'spoofed.local',
				'X-Ghost-Mode': 'false',
				'X-Custom-Client': 'ok',
			},
		});

		await bidi.send('AgentClientMessage', {
			run_request: {
				conversation_id: 'conv-1',
				model_details: {model_id: 'claude-4-sonnet', display_model_id: 'claude-4-sonnet'},
			},
		});
		await bidi.end();

		const serverMessages = [];
		let endStreamPayload = null;
		for await (const ev of bidi) {
			if (ev.type === 'message') {
				serverMessages.push(decodeMessage('AgentServerMessage', ev.payload));
			} else if (ev.type === 'end_stream') {
				endStreamPayload = ev.data;
			}
		}
		bidi.close();

		assert.equal(server.requests.length, 1);
		const hdrs = server.requests[0].headers;
		assert.equal(hdrs[':method'], 'POST');
		assert.equal(hdrs[':path'], '/agent.v1.AgentService/Run');
		assert.equal(hdrs['content-type'], 'application/connect+proto');
		assert.equal(hdrs['connect-protocol-version'], '1');
		assert.equal(hdrs['te'], 'trailers');
		assert.equal(hdrs['authorization'], 'Bearer tok_test_abc');
		assert.equal(hdrs['x-ghost-mode'], 'true');
		assert.equal(hdrs['x-cursor-client-version'], CURSOR_CLIENT_VERSION);
		assert.equal(hdrs['x-cursor-client-type'], 'cli');
		assert.match(hdrs['x-request-id'], /^[0-9a-f-]{36}$/i);
		assert.equal(hdrs['x-custom-client'], 'ok');
		assert.equal(hdrs['connection'], undefined);
		assert.equal(hdrs['host'], undefined);

		assert.equal(receivedClientMsgs.length, 1);
		assert.equal(receivedClientMsgs[0].run_request.conversation_id, 'conv-1');

		assert.equal(serverMessages.length, 2);
		assert.equal(serverMessages[0].interaction_update.text_delta.text, 'hello from cursor');
		assert.equal(serverMessages[1].interaction_update.turn_ended.input_tokens, 120);
		assert.deepEqual(endStreamPayload, {});
	} finally {
		await server.close();
	}
});

test('unaryProtoRpc GetUsableModels decodes both raw application/proto and Connect-envelope fallback responses', async () => {
	let callCount = 0;
	const server = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': async (_stream, _headers, ctx) => {
			const reqBytes = await ctx.readBody();
			const req = decodeMessage('GetUsableModelsRequest', reqBytes);
			assert.deepEqual(req.custom_model_ids, ['custom-1']);

			const payload = encodeMessage('GetUsableModelsResponse', {
				models: [
					{
						model_id: 'claude-4.5-sonnet-thinking',
						display_model_id: 'claude-4.5-sonnet',
						display_name: 'Claude 4.5 Sonnet',
						display_name_short: 'Sonnet 4.5',
						aliases: ['sonnet'],
						max_mode: true,
					},
				],
			});

			callCount += 1;
			if (callCount === 1) {
				ctx.sendUnaryProto(payload);
			} else if (callCount === 2) {
				ctx.sendConnectUnary(payload);
			} else {
				_stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
				_stream.end(frameConnectMessage(payload, 0x01));
			}
		},
	});

	try {
		const res1 = await unaryProtoRpc({
			baseUrl: server.url,
			path: '/agent.v1.AgentService/GetUsableModels',
			accessToken: 'tok_models',
			requestType: 'GetUsableModelsRequest',
			requestBody: {custom_model_ids: ['custom-1']},
			responseType: 'GetUsableModelsResponse',
		});
		assert.equal(res1.models.length, 1);
		assert.equal(res1.models[0].model_id, 'claude-4.5-sonnet-thinking');
		assert.equal(server.requests[0].headers['content-type'], 'application/proto');
		assert.equal(server.requests[0].headers['authorization'], 'Bearer tok_models');

		const res2 = await unaryProtoRpc({
			baseUrl: server.url,
			path: '/agent.v1.AgentService/GetUsableModels',
			accessToken: 'tok_models',
			requestType: 'GetUsableModelsRequest',
			requestBody: {custom_model_ids: ['custom-1']},
			responseType: 'GetUsableModelsResponse',
		});
		assert.equal(res2.models.length, 1);
		assert.equal(res2.models[0].display_name, 'Claude 4.5 Sonnet');

		await assert.rejects(
			() =>
				unaryProtoRpc({
					baseUrl: server.url,
					path: '/agent.v1.AgentService/GetUsableModels',
					accessToken: 'tok_models',
					requestType: 'GetUsableModelsRequest',
					requestBody: {custom_model_ids: ['custom-1']},
					responseType: 'GetUsableModelsResponse',
				}),
			(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol',
		);
	} finally {
		await server.close();
	}
});

test('HTTP 464 and typed Connect end-stream errors classify cleanly over live HTTP/2 mock server', async () => {
	const errorCases = [
		{path: '/err/unauthenticated', code: 'unauthenticated', message: 'bad token', category: 'authentication', retryable: false},
		{path: '/err/resource_exhausted', code: 'resource_exhausted', message: 'too many requests', category: 'rate_limit', retryable: false},
		{path: '/err/unavailable', code: 'unavailable', message: 'try again', category: 'capacity', retryable: true},
		{path: '/err/not_found', code: 'not_found', message: 'unknown rpc', category: 'malformed_protocol', retryable: false},
		{path: '/err/invalid_argument', code: 'invalid_argument', message: 'bad field', category: 'malformed_protocol', retryable: false},
	];

	const routes = {
		'/err/464': (stream) => {
			stream.respond({':status': 464, 'content-type': 'text/plain'});
			stream.end('Incompatible Protocol');
		},
	};
	for (const c of errorCases) {
		routes[c.path] = (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			ctx.sendConnectEndStream({error: {code: c.code, message: c.message}});
		};
	}

	const server = await createMockHttp2ConnectServer(routes);
	try {
		await assert.rejects(
			() =>
				unaryProtoRpc({
					baseUrl: server.url,
					path: '/err/464',
					accessToken: 'tok',
					requestType: 'GetUsableModelsRequest',
					requestBody: {},
					responseType: 'GetUsableModelsResponse',
				}),
			(err) =>
				err instanceof CursorTransportError &&
				err.category === 'network_proxy' &&
				err.retryable === false &&
				err.detail === 'http_464_or_h2_alpn_failed',
		);

		const bidi464 = openBidiConnectStream({
			baseUrl: server.url,
			path: '/err/464',
			accessToken: 'tok',
		});
		await assert.rejects(
			async () => {
				for await (const _ev of bidi464) {
				}
			},
			(err) => err instanceof CursorTransportError && err.category === 'network_proxy',
		);
		bidi464.close();

		for (const c of errorCases) {
			const bidi = openBidiConnectStream({
				baseUrl: server.url,
				path: c.path,
				accessToken: 'tok',
			});
			await assert.rejects(
				async () => {
					for await (const _ev of bidi) {
					}
				},
				(err) =>
					err instanceof CursorTransportError &&
					err.category === c.category &&
					err.retryable === c.retryable &&
					err.code === c.code,
				`expected classified error for ${c.code}`,
			);
			bidi.close();
		}
	} finally {
		await server.close();
	}
});

test('ALPN h2 / ERR_HTTP2_ERROR connect failures and AbortSignal cancellation classify deterministically', async () => {
	const failingConnect = () => {
		throw Object.assign(new Error('ALPN negotiation failed: h2 is not supported'), {
			code: 'ERR_HTTP2_ERROR',
		});
	};

	await assert.rejects(
		() =>
			unaryProtoRpc({
				baseUrl: 'https://api2.cursor.sh',
				path: '/agent.v1.AgentService/GetUsableModels',
				accessToken: 'tok',
				requestType: 'GetUsableModelsRequest',
				requestBody: {},
				responseType: 'GetUsableModelsResponse',
				connect: failingConnect,
			}),
		(err) =>
			err instanceof CursorTransportError &&
			err.category === 'network_proxy' &&
			err.retryable === false &&
			err.action === 'test_a_direct_http2_path',
	);

	const bidiFail = openBidiConnectStream({
		baseUrl: 'https://api2.cursor.sh',
		path: '/agent.v1.AgentService/Run',
		accessToken: 'tok',
		connect: failingConnect,
	});
	await assert.rejects(
		async () => {
			for await (const _ev of bidiFail) {
			}
		},
		(err) =>
			err instanceof CursorTransportError &&
			err.category === 'network_proxy' &&
			err.retryable === false,
	);
	bidiFail.close();

	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(
		() =>
			unaryProtoRpc({
				baseUrl: 'https://api2.cursor.sh',
				path: '/agent.v1.AgentService/GetUsableModels',
				accessToken: 'tok',
				requestType: 'GetUsableModelsRequest',
				requestBody: {},
				responseType: 'GetUsableModelsResponse',
				signal: aborted.signal,
				connect: failingConnect,
			}),
		(err) => err instanceof CursorTransportError && err.category === 'cancelled',
	);
});


test('sanitizeCursorToolSchema recursively strips oneOf/anyOf/allOf without mutating input', () => {
	const original = {
		type: 'object',
		oneOf: [{required: ['a']}, {required: ['b']}],
		allOf: [{type: 'object'}],
		not: {required: ['forbidden']},
		additionalProperties: false,
		properties: {
			a: {
				type: 'string',
				description: 'Field A',
				anyOf: [{minLength: 1}, {maxLength: 10}],
			},
			items_list: {
				type: 'array',
				items: {
					type: 'object',
					oneOf: [{properties: {x: {type: 'number'}}}],
					properties: {
						x: {type: 'number', minimum: 0},
					},
				},
			},
		},
		required: ['a'],
	};
	const snapshot = structuredClone(original);
	const sanitized = sanitizeCursorToolSchema(original);

	assert.deepEqual(original, snapshot, 'input schema must not be mutated');
	assert.equal(sanitized.oneOf, undefined);
	assert.equal(sanitized.allOf, undefined);
	assert.deepEqual(sanitized.not, {required: ['forbidden']});
	assert.equal(sanitized.additionalProperties, false);
	assert.equal(sanitized.properties.a.anyOf, undefined);
	assert.equal(sanitized.properties.a.description, 'Field A');
	assert.equal(sanitized.properties.items_list.items.oneOf, undefined);
	assert.equal(sanitized.properties.items_list.items.properties.x.minimum, 0);
	assert.deepEqual(sanitized.required, ['a']);
});

test('buildRootPromptMessagesJson converts Anthropic messages into SHA-256 Vercel-AI-SDK KV blobs', () => {
	const built = buildRootPromptMessagesJson({
		modelId: 'composer-2',
		system: [{type: 'text', text: 'Host system prompt'}],
		tools: [{name: 'read_file', description: 'Read file', input_schema: {type: 'object'}}],
		messages: [
			{
				role: 'user',
				content: [
					{type: 'text', text: 'Inspect this'},
					{type: 'image', source: {type: 'base64', media_type: 'image/png', data: 'AAAA'}},
				],
			},
			{
				role: 'assistant',
				content: [
					{type: 'thinking', thinking: 'secret thought', signature: 'sig1'},
					{type: 'redacted_thinking', data: 'opaque'},
					{type: 'text', text: 'Calling tool'},
					{type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {path: 'README.md'}},
				],
			},
			{
				role: 'user',
				content: [{type: 'tool_result', tool_use_id: 'toolu_1', content: ''}],
			},
		],
	});

	assert.ok(built.blobs instanceof Map);
	assert.equal(built.blobIds.length, 5); 
	assert.equal(built.blobs.size, 5);

	const decoded = built.blobIds.map((digest) => {
		assert.equal(digest.byteLength, 32);
		const hex = Buffer.from(digest).toString('hex');
		const raw = built.blobs.get(hex);
		assert.ok(raw instanceof Uint8Array);
		const verifyHex = crypto.createHash('sha256').update(raw).digest('hex');
		assert.equal(verifyHex, hex);
		return JSON.parse(new TextDecoder().decode(raw));
	});

	assert.equal(decoded[0].role, 'system');
	assert.match(decoded[0].content, /read_file/);
	assert.equal(decoded[1].role, 'user');
	assert.deepEqual(decoded[1].content, [
		{type: 'text', text: 'Inspect this'},
		{type: 'image', image: 'data:image/png;base64,AAAA'},
	]);
	assert.equal(decoded[2].role, 'assistant');
	assert.deepEqual(decoded[2].content, [
		{type: 'text', text: 'Calling tool'},
		{type: 'tool-call', toolCallId: 'toolu_1', toolName: 'read_file', args: {path: 'README.md'}},
	]);
	assert.equal(decoded[3].role, 'tool');
	assert.deepEqual(decoded[3].content, [
		{type: 'tool-result', toolCallId: 'toolu_1', toolName: 'read_file', result: ''},
	]);
	assert.equal(decoded[4].role, 'system');
	assert.equal(decoded[4].content, 'Host system prompt');
});

test('resolveRequestedModel and buildAgentRunRequest enforce exact model/effort selection with zero fallback', () => {
	const catalog = {
		models: {
			'claude-sonnet-4': {
				id: 'claude-sonnet-4',
				displayName: 'Claude Sonnet 4',
				reasoningEfforts: ['low', 'medium', 'high'],
				thinkingLevelMap: {
					low: 'claude-sonnet-4-thinking-low',
					medium: 'claude-sonnet-4-thinking-medium',
					high: 'claude-sonnet-4-thinking-high',
					xhigh: null,
					max: null,
				},
			},
			'composer-1': {
				id: 'composer-1',
				displayName: 'Composer 1',
				reasoningEfforts: [],
				thinkingLevelMap: {},
			},
		},
	};

	const resolved = resolveRequestedModel('claude-sonnet-4', 'high', catalog);
	assert.equal(resolved.wireModelId, 'claude-sonnet-4-thinking-high');
	assert.equal(resolved.requestedModel.model_id, 'claude-sonnet-4-thinking-high');
	const params = Object.fromEntries(resolved.requestedModel.parameters.map((p) => [p.id, p.value]));
	assert.equal(params.thinking, 'true');
	assert.equal(params.effort, 'high');
	assert.equal(params.reasoning, 'true');
	assert.equal(params.reasoning_effort, 'high');

	const runReq = buildAgentRunRequest({
		conversationId: 'conv-42',
		requestedModel: resolved.requestedModel,
		modelDetails: resolved.modelDetails,
		rootPromptBlobIds: [new Uint8Array(32).fill(0xab)],
		mcpTools: [],
		userMessageText: 'Hello',
	});
	const roundTripped = decodeMessage('AgentRunRequest', encodeMessage('AgentRunRequest', runReq));
	assert.equal(roundTripped.conversation_id, 'conv-42');
	assert.equal(roundTripped.requested_model.model_id, 'claude-sonnet-4-thinking-high');
	assert.equal(roundTripped.conversation_state.root_prompt_messages_json.length, 1);
	assert.equal(roundTripped.action.user_message_action.user_message.text, 'Hello');

	assert.throws(
		() => resolveRequestedModel('unknown-model', undefined, catalog),
		(err) => err.httpStatus === 400 && err.errorType === 'invalid_request_error',
	);

	assert.throws(
		() => resolveRequestedModel('claude-sonnet-4', 'xhigh', catalog),
		(err) => err.httpStatus === 400 && err.errorType === 'invalid_request_error',
	);

	assert.throws(
		() => resolveRequestedModel('composer-1', 'low', catalog),
		(err) => err.httpStatus === 400 && err.errorType === 'invalid_request_error',
	);
});

test('runAgentStream services KV get/set blobs, request_context_args, thinking/signature/text/usage, checkpoints, and Connect end-stream errors', async () => {
	const prompt = buildRootPromptMessagesJson({
		system: 'Sys',
		messages: [{role: 'user', content: 'Run test'}],
	});
	const setBlobBytes = new TextEncoder().encode(JSON.stringify({saved: true}));
	const setBlobId = new Uint8Array(crypto.createHash('sha256').update(setBlobBytes).digest());
	const missingBlobId = new Uint8Array(32).fill(0x01);

	let gotFoundBlob = null;
	let gotMissingBlob = null;
	let gotSetAck = false;
	let gotContextTools = null;
	let gotStreamClose = false;

	function buildThinkingCompletedWithSig(durationMs, sig) {
		const base = encodeMessage('ThinkingCompletedUpdate', {thinking_duration_ms: durationMs});
		const sigBytes = new TextEncoder().encode(sig);
		const tc = concatBytes(base, rawVarint((2 << 3) | 2), rawVarint(sigBytes.byteLength), sigBytes);
		const iu = concatBytes(rawVarint((5 << 3) | 2), rawVarint(tc.byteLength), tc);
		return concatBytes(rawVarint((1 << 3) | 2), rawVarint(iu.byteLength), iu);
	}

	const server = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			let stage = 0;
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request && stage === 0) {
					stage = 1;
					if (msg.run_request.conversation_id === 'conv-error') {
						ctx.sendConnectEndStream({error: {code: 'resource_exhausted', message: 'rate limit hit'}});
						break;
					}
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							kv_server_message: {id: 10, get_blob_args: {blob_id: prompt.blobIds[0]}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							kv_server_message: {id: 11, get_blob_args: {blob_id: missingBlobId}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							kv_server_message: {id: 12, set_blob_args: {blob_id: setBlobId, blob_data: setBlobBytes}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {id: 20, exec_id: 'rc-1', request_context_args: {}},
						}),
					);
					continue;
				}
				if (msg.kv_client_message?.id === 10) {
					gotFoundBlob = msg.kv_client_message.get_blob_result?.blob_data ?? null;
				} else if (msg.kv_client_message?.id === 11) {
					gotMissingBlob = msg.kv_client_message.get_blob_result?.blob_data ?? null;
				} else if (msg.kv_client_message?.id === 12) {
					gotSetAck = msg.kv_client_message.set_blob_result !== undefined;
				} else if (msg.exec_client_message?.id === 20) {
					gotContextTools = msg.exec_client_message.request_context_result?.success?.request_context?.tools ?? null;
				} else if (msg.exec_client_control_message?.stream_close?.id === 20) {
					gotStreamClose = true;
				}

				if (gotFoundBlob && gotSetAck && gotContextTools && gotStreamClose && stage === 1) {
					stage = 2;
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {thinking_delta: {text: 'Thinking...'}},
						}),
					);
					ctx.sendConnectFrame(buildThinkingCompletedWithSig(250, 'sig_wire_xyz'));
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'Answer text'}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							conversation_checkpoint_update: {
								token_details: {used_tokens: 300, max_tokens: 128_000},
							},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {
								turn_ended: {
									input_tokens: 90,
									output_tokens: 25,
									cache_read_tokens: 15,
									cache_write_tokens: 5,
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
		const updates = [];
		const checkpoints = [];

		await runAgentStream({
			baseUrl: server.url,
			accessToken: 'tok_run',
			requestedModel: {model_id: 'claude-sonnet-4-thinking-high', max_mode: false, parameters: []},
			conversationId: 'conv-ok',
			rootPromptBlobs: prompt.blobs,
			rootPromptBlobIds: prompt.blobIds,
			requestContextTools: [
				{
					name: 'shell_command',
					description: 'Run command',
					input_schema: {type: 'object', anyOf: [{required: ['cmd']}], properties: {cmd: {type: 'string'}}},
				},
			],
			onInteractionUpdate: (u) => updates.push(u),
			onCheckpoint: (cp) => checkpoints.push(cp),
		});

		assert.ok(gotFoundBlob instanceof Uint8Array && gotFoundBlob.byteLength > 0);
		assert.equal(gotMissingBlob, null);
		assert.equal(gotSetAck, true);
		assert.ok(prompt.blobs.has(Buffer.from(setBlobId).toString('hex')), 'set_blob_args must persist into blob map');
		assert.equal(gotContextTools.length, 1);
		assert.equal(decodeValue(gotContextTools[0].input_schema).anyOf, undefined);
		assert.equal(gotStreamClose, true);

		assert.equal(updates[0].thinking_delta.text, 'Thinking...');
		assert.equal(updates[1].thinking_completed.thinking_duration_ms, 250);
		assert.equal(updates[1].thinking_completed.signature, 'sig_wire_xyz');
		assert.equal(updates[2].text_delta.text, 'Answer text');
		assert.equal(updates[3].turn_ended.input_tokens, 90);
		assert.equal(updates[3].turn_ended.output_tokens, 25);
		assert.equal(checkpoints.length, 1);
		assert.equal(checkpoints[0].token_details.max_tokens, 128_000);

		await assert.rejects(
			() =>
				runAgentStream({
					baseUrl: server.url,
					accessToken: 'tok_run',
					requestedModel: {model_id: 'claude-sonnet-4', max_mode: false, parameters: []},
					conversationId: 'conv-error',
					rootPromptBlobs: prompt.blobs,
					rootPromptBlobIds: prompt.blobIds,
				}),
			(err) => err instanceof CursorTransportError && err.category === 'rate_limit' && err.code === 'resource_exhausted',
		);
	} finally {
		await server.close();
	}
});


test('zero external network guard blocks live fetches to api2.cursor.sh and cursor.com', async () => {
	assert.throws(
		() => fetch('https://api2.cursor.sh/agent.v1.AgentService/GetUsableModels'),
		/Forbidden live external network call.*api2\.cursor\.sh/,
	);
	assert.throws(
		() => fetch('https://cursor.com/loginDeepControl?mode=login'),
		/Forbidden live external network call.*cursor\.com/,
	);
	assert.throws(
		() => http2.connect('https://api2.cursor.sh'),
		/Forbidden live external network call.*api2\.cursor\.sh/,
	);
});

test('live HTTP/2 transport rejects truncated Connect frames, invalid flags, corrupt protobuf payloads, and classifies context errors', async () => {
	const server = await createMockHttp2ConnectServer({
		'/err/truncated-frame': (stream) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			stream.end(new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x20, 0x01, 0x02, 0x03, 0x04]));
		},
		'/err/bad-flags': (stream) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			stream.end(new Uint8Array([0x04, 0x00, 0x00, 0x00, 0x01, 0x00]));
		},
		'/err/truncated-unary-proto': (stream, _headers, ctx) => {
			ctx.sendUnaryProto(new Uint8Array([0x0a, 0x20, 0x41, 0x42]));
		},
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				if (msg.run_request.conversation_id === 'conv-bad-proto') {
					ctx.sendConnectFrame(new Uint8Array([0x0a, 0x30, 0x01, 0x02]), 0x00);
					ctx.sendConnectEndStream({});
					break;
				}
				if (msg.run_request.conversation_id === 'conv-ctx-limit') {
					ctx.sendConnectEndStream({
						error: {code: 'resource_exhausted', message: 'context length limit exceeded'},
					});
					break;
				}
			}
		},
	});

	try {
		const truncBidi = openBidiConnectStream({baseUrl: server.url, path: '/err/truncated-frame', accessToken: 'tok'});
		await assert.rejects(
			async () => {
				for await (const _ev of truncBidi) {
				}
			},
			(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol' && err.retryable === false,
		);
		truncBidi.close();

		const badFlagsBidi = openBidiConnectStream({baseUrl: server.url, path: '/err/bad-flags', accessToken: 'tok'});
		await assert.rejects(
			async () => {
				for await (const _ev of badFlagsBidi) {
				}
			},
			(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol' && err.retryable === false,
		);
		badFlagsBidi.close();

		await assert.rejects(
			() =>
				unaryProtoRpc({
					baseUrl: server.url,
					path: '/err/truncated-unary-proto',
					accessToken: 'tok',
					requestType: 'GetUsableModelsRequest',
					requestBody: {},
					responseType: 'GetUsableModelsResponse',
				}),
			(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol' && err.retryable === false,
		);

		const prompt = buildRootPromptMessagesJson({messages: [{role: 'user', content: 'hi'}]});
		await assert.rejects(
			() =>
				runAgentStream({
					baseUrl: server.url,
					accessToken: 'tok',
					requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
					conversationId: 'conv-bad-proto',
					rootPromptBlobs: prompt.blobs,
					rootPromptBlobIds: prompt.blobIds,
				}),
			(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol' && err.retryable === false,
		);

		await assert.rejects(
			() =>
				runAgentStream({
					baseUrl: server.url,
					accessToken: 'tok',
					requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
					conversationId: 'conv-ctx-limit',
					rootPromptBlobs: prompt.blobs,
					rootPromptBlobIds: prompt.blobIds,
				}),
			(err) => err instanceof CursorTransportError && err.category === 'context' && err.retryable === false,
		);
	} finally {
		await server.close();
	}
});



test('R048: hand-computed independent golden binary wire hex fixtures verify encode & decode byte-for-byte', () => {
	const fixtures = [
		{
			label: 'AgentClientMessage.client_heartbeat (#7)',
			type: 'AgentClientMessage',
			obj: {client_heartbeat: {}},
			hex: '3a00',
			checkDecoded: (d) => assert.deepEqual(d.client_heartbeat, {}),
		},
		{
			label: 'AgentClientMessage.exec_client_control_message.stream_close (#5 -> #1 -> #1=42)',
			type: 'AgentClientMessage',
			obj: {exec_client_control_message: {stream_close: {id: 42}}},
			hex: '2a040a02082a',
			checkDecoded: (d) => assert.equal(d.exec_client_control_message.stream_close.id, 42),
		},
		{
			label: 'ExecServerMessage #45 pi_read_args',
			type: 'ExecServerMessage',
			obj: {id: 7, exec_id: 'e1', pi_read_args: {path: 'a.txt'}},
			hex: '08077a026531ea02070a05612e747874',
			checkDecoded: (d) => {
				assert.equal(d.id, 7);
				assert.equal(d.exec_id, 'e1');
				assert.equal(d.pi_read_args.path, 'a.txt');
			},
		},
		{
			label: 'ExecServerMessage #52 mini_swe_agent_bash_args',
			type: 'ExecServerMessage',
			obj: {id: 9, mini_swe_agent_bash_args: {command: 'ls'}},
			hex: '0809a203040a026c73',
			checkDecoded: (d) => {
				assert.equal(d.id, 9);
				assert.equal(d.mini_swe_agent_bash_args.command, 'ls');
			},
		},
		{
			label: 'ExecClientMessage #46 pi_read_result',
			type: 'ExecClientMessage',
			obj: {id: 7, pi_read_result: {success: {output: 'ok'}}},
			hex: '0807f202060a040a026f6b',
			checkDecoded: (d) => {
				assert.equal(d.id, 7);
				assert.equal(d.pi_read_result.success.output, 'ok');
			},
		},
		{
			label: 'ExecClientMessage #55 mini_swe_agent_bash_result',
			type: 'ExecClientMessage',
			obj: {id: 9, mini_swe_agent_bash_result: {success: {command: 'ls', stdout: 'hi'}}},
			hex: '0809ba030a0a080a026c732a026869',
			checkDecoded: (d) => {
				assert.equal(d.id, 9);
				assert.equal(d.mini_swe_agent_bash_result.success.command, 'ls');
				assert.equal(d.mini_swe_agent_bash_result.success.stdout, 'hi');
			},
		},
		{
			label: 'google.protobuf.Value string_value',
			type: 'google.protobuf.Value',
			obj: {string_value: 'hi'},
			hex: '1a026869',
			checkDecoded: (d) => assert.equal(d.string_value, 'hi'),
		},
		{
			label: 'google.protobuf.Value bool_value',
			type: 'google.protobuf.Value',
			obj: {bool_value: true},
			hex: '2001',
			checkDecoded: (d) => assert.equal(d.bool_value, true),
		},
		{
			label: 'google.protobuf.Value null_value',
			type: 'google.protobuf.Value',
			obj: {null_value: 0},
			hex: '0800',
			checkDecoded: (d) => assert.equal(d.null_value, 0),
		},
		{
			label: 'DeleteNotFile',
			type: 'DeleteNotFile',
			obj: {path: 'dir', actual_type: 'directory'},
			hex: '0a0364697212096469726563746f7279',
			checkDecoded: (d) => {
				assert.equal(d.path, 'dir');
				assert.equal(d.actual_type, 'directory');
			},
		},
	];

	for (const f of fixtures) {
		const encoded = encodeMessage(f.type, f.obj);
		assert.equal(Buffer.from(encoded).toString('hex'), f.hex, `golden encode mismatch for ${f.label}`);
		const decoded = decodeMessage(f.type, new Uint8Array(Buffer.from(f.hex, 'hex')));
		f.checkDecoded(decoded);
	}
});

test('R027: rejects overflowing 10-byte varints with 10th byte > 0x01 while accepting valid 64-bit max', () => {
	const overflow02 = new Uint8Array([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]);
	assert.throws(
		() => decodeMessage('TurnEndedUpdate', overflow02),
		(err) => err instanceof ProtoWireError && err.code === 'VARINT_OVERFLOW',
	);

	const overflow7f = new Uint8Array([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]);
	assert.throws(
		() => decodeMessage('TurnEndedUpdate', overflow7f),
		(err) => err instanceof ProtoWireError && err.code === 'VARINT_OVERFLOW',
	);

	const validNegOne = new Uint8Array([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
	const decoded = decodeMessage('TurnEndedUpdate', validNegOne);
	assert.equal(decoded.input_tokens, -1);
});

test('R028: decoded protobuf maps use Object.create(null) and keep __proto__ enumerable without polluting Object.prototype', () => {
	const beforeProto = Object.prototype.polluted_r028;
	const rcWire = encodeMessage('RequestContext', {
		file_contents: new Map([
			['__proto__', 'safe-value'],
			['normal.txt', 'hello'],
		]),
	});
	const decoded = decodeMessage('RequestContext', rcWire);
	assert.equal(Object.getPrototypeOf(decoded.file_contents), null, 'decoded map must have null prototype');
	assert.ok(Object.keys(decoded.file_contents).includes('__proto__'), '__proto__ key must remain enumerable');
	assert.equal(decoded.file_contents['__proto__'], 'safe-value');
	assert.equal(decoded.file_contents['normal.txt'], 'hello');
	assert.equal(Object.prototype.polluted_r028, beforeProto);

	const structWire = encodeMessage('google.protobuf.Struct', {
		fields: new Map([['__proto__', {struct_value: {fields: new Map([['polluted_r028', {bool_value: true}]])}}]]),
	});
	const decodedStruct = decodeStruct(structWire);
	assert.equal(Object.prototype.polluted_r028, undefined);
	assert.ok(Object.keys(decodedStruct).includes('__proto__'));
});

test('R029: Delete* schemas round-trip fields and encodeMessage rejects unknown nested message types with non-empty fields', () => {
	const delNotFile = decodeMessage(
		'DeleteResult',
		encodeMessage('DeleteResult', {not_file: {path: '/tmp/d', actual_type: 'directory'}}),
	);
	assert.deepEqual(delNotFile.not_file, {path: '/tmp/d', actual_type: 'directory'});

	const delPerm = decodeMessage(
		'DeleteResult',
		encodeMessage('DeleteResult', {
			permission_denied: {path: '/root/x', client_visible_error: 'EACCES', is_readonly: true},
		}),
	);
	assert.deepEqual(delPerm.permission_denied, {
		path: '/root/x',
		client_visible_error: 'EACCES',
		is_readonly: true,
	});

	assert.throws(
		() => encodeMessage('KvServerMessage', {id: 1, span_context: {trace_id: 'abc'}}),
		(err) => err instanceof ProtoWireError && err.code === 'UNKNOWN_MESSAGE_TYPE',
	);

	const emptyOk = encodeMessage('KvServerMessage', {id: 1, span_context: {}});
	assert.ok(emptyOk.byteLength > 0);
});


test('R030: unaryProtoRpc and openBidiConnectStream classify non-zero HTTP/2 grpc-status trailers as CursorTransportError', async () => {
	const server = await createMockHttp2ConnectServer({
		'/grpc/unary-trailer-err': (stream) => {
			stream.respond({':status': 200, 'content-type': 'application/proto'}, {waitForTrailers: true});
			stream.on('wantTrailers', () => {
				stream.sendTrailers({
					'grpc-status': '16',
					'grpc-message': 'token%20expired',
				});
			});
			stream.end();
		},
		'/grpc/bidi-trailer-err': (stream) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'}, {waitForTrailers: true});
			stream.on('wantTrailers', () => {
				stream.sendTrailers({
					'grpc-status': '8',
					'grpc-message': 'quota%20exhausted',
				});
			});
			stream.end();
		},
	});

	try {
		await assert.rejects(
			() =>
				unaryProtoRpc({
					baseUrl: server.url,
					path: '/grpc/unary-trailer-err',
					accessToken: 'tok',
					requestType: 'GetUsableModelsRequest',
					requestBody: {},
					responseType: 'GetUsableModelsResponse',
				}),
			(err) =>
				err instanceof CursorTransportError &&
				err.category === 'authentication' &&
				err.code === 'unauthenticated' &&
				/token expired/i.test(err.message),
		);

		const bidi = openBidiConnectStream({
			baseUrl: server.url,
			path: '/grpc/bidi-trailer-err',
			accessToken: 'tok',
		});
		await assert.rejects(
			async () => {
				for await (const _ev of bidi) {
				}
			},
			(err) =>
				err instanceof CursorTransportError &&
				err.category === 'rate_limit' &&
				err.code === 'resource_exhausted' &&
				/quota exhausted/i.test(err.message),
		);
		bidi.close();
	} finally {
		await server.close();
	}
});

test('R031: unary and non-200 HTTP/2 responses abort incrementally when exceeding maxFrameBytes', async () => {
	const server = await createMockHttp2ConnectServer({
		'/err/unary-huge': (stream) => {
			stream.respond({':status': 200, 'content-type': 'application/proto'});
			stream.write(Buffer.alloc(128, 0x41));
			stream.write(Buffer.alloc(128, 0x42));
			stream.end();
		},
		'/err/non200-huge': (stream) => {
			stream.respond({':status': 500, 'content-type': 'application/json'});
			stream.write(Buffer.alloc(128, 0x43));
			stream.write(Buffer.alloc(128, 0x44));
			stream.end();
		},
	});

	try {
		await assert.rejects(
			() =>
				unaryProtoRpc({
					baseUrl: server.url,
					path: '/err/unary-huge',
					accessToken: 'tok',
					requestType: 'GetUsableModelsRequest',
					requestBody: {},
					responseType: 'GetUsableModelsResponse',
					maxFrameBytes: 100,
				}),
			(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol' && err.code === 'frame_too_large',
		);

		const bidi = openBidiConnectStream({
			baseUrl: server.url,
			path: '/err/non200-huge',
			accessToken: 'tok',
			maxFrameBytes: 100,
		});
		await assert.rejects(
			async () => {
				for await (const _ev of bidi) {
				}
			},
			(err) => err instanceof CursorTransportError && err.category === 'malformed_protocol' && err.code === 'frame_too_large',
		);
		bidi.close();
	} finally {
		await server.close();
	}
});

test('R023: 10-retry recovery budget with backoff+jitter, clean-end recovery before turnEnded, TURN_END_DRAIN_TIMEOUT_MS, and AbortSignal', async () => {
	assert.equal(DEFAULT_MAX_RECOVERY_RETRIES, 10);
	assert.equal(TURN_END_DRAIN_TIMEOUT_MS, 5_000);

	assert.equal(computeRecoveryDelayMs(0, {random: () => 0}), 1_000);
	assert.equal(computeRecoveryDelayMs(0, {random: () => 0.999999}), 1_199);
	assert.equal(computeRecoveryDelayMs(3, {random: () => 0}), 8_000);
	assert.equal(computeRecoveryDelayMs(10, {random: () => 0}), 60_000);
	assert.equal(computeRecoveryDelayMs(10, {random: () => 0.5}), 66_000);

	let cleanEndAttempts = 0;
	const actions = [];
	const server = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (!msg.run_request) continue;
				const cid = msg.run_request.conversation_id;

				if (cid === 'conv-clean-end-10') {
					cleanEndAttempts += 1;
					actions.push(msg.run_request.action);
					if (cleanEndAttempts === 1) {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								conversation_checkpoint_update: {token_details: {used_tokens: 100, max_tokens: 128_000}},
							}),
						);
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'part1 '}}}));
					}
					if (cleanEndAttempts <= 10) {
						ctx.sendConnectEndStream({});
						return;
					}
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'part2'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 100, output_tokens: 10}}}));
					ctx.sendConnectEndStream({});
					return;
				}

				if (cid === 'conv-drain-test') {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'done'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 10, output_tokens: 5}}}));
					ctx.sendConnectEndStream({});
					return;
				}
			}
		},
	});

	try {
		const texts = [];
		const res = await runAgentStream({
			baseUrl: server.url,
			accessToken: 'tok',
			requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
			conversationId: 'conv-clean-end-10',
			userMessageText: 'test clean end 10 retries',
			sleep: async () => {},
			onInteractionUpdate: (u) => {
				if (u.text_delta?.text) texts.push(u.text_delta.text);
			},
		});
		assert.equal(cleanEndAttempts, 11, 'must support default 10 recovery retries');
		assert.equal(res.recoveryAttempts, 10);
		assert.equal(texts.join(''), 'part1 part2');
		assert.ok(actions[0].user_message_action);
		for (let i = 1; i <= 10; i += 1) {
			assert.ok(actions[i].resume_action, `retry #${i} must send ResumeAction`);
		}

		const session = await openAgentRunSession({
			baseUrl: server.url,
			accessToken: 'tok',
			requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
			conversationId: 'conv-drain-test',
			userMessageText: 'drain test',
			turnEndDrainTimeoutMs: 120,
		});
		session.beginLocalWork();
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(session.isClosed(), false, 'session must wait for localWorkCount drain after turnEnded');
		session.endLocalWork();
		const drainedEvents = [];
		for await (const ev of session) {
			drainedEvents.push(ev);
		}
		assert.equal(session.isClosed(), true);
		assert.ok(drainedEvents.some((e) => e.type === 'end_stream'));

		const ac = new AbortController();
		ac.abort();
		await assert.rejects(
			() =>
				openAgentRunSession({
					baseUrl: server.url,
					accessToken: 'tok',
					requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
					conversationId: 'conv-aborted',
					signal: ac.signal,
				}),
			(err) => err instanceof CursorTransportError && err.category === 'cancelled',
		);
	} finally {
		await server.close();
	}
});

test('R025: armExecHeartbeat retries transient errors without silently disabling liveness, and fails deterministically after maxConsecutiveErrors', async () => {
	const tasks = [];
	const fakeTimers = {
		setTimeout(fn, ms) {
			const t = {fn, ms, cancelled: false};
			tasks.push(t);
			return t;
		},
		clearTimeout(t) {
			if (t) t.cancelled = true;
		},
	};
	const runNextTick = async () => {
		const next = tasks.find((t) => !t.cancelled);
		assert.ok(next, 'expected scheduled heartbeat timer');
		next.cancelled = true;
		await next.fn();
	};

	let callNum = 0;
	const errors = [];
	const stop = armExecHeartbeat(
		async () => {
			callNum += 1;
			if (callNum <= 2) {
				throw new CursorTransportError('transient backpressure', {
					category: 'transient',
					retryable: true,
					code: 'backpressure',
				});
			}
			if (callNum === 3) return; 
			throw new CursorTransportError('persistent failure', {
				category: 'transient',
				retryable: true,
				code: 'write_err',
			});
		},
		99,
		{
			intervalMs: 3_000,
			timers: fakeTimers,
			maxConsecutiveErrors: 3,
			onError: (err, meta) => errors.push({code: err.code, ...meta}),
		},
	);

	await runNextTick();
	await runNextTick();
	assert.equal(errors.length, 2);
	assert.equal(errors[0].fatal, false);
	assert.equal(errors[1].fatal, false);

	await runNextTick();
	assert.equal(callNum, 3);

	await runNextTick();
	await runNextTick();
	await runNextTick();
	assert.equal(errors.length, 5);
	assert.equal(errors[4].fatal, true);
	assert.equal(errors[4].consecutiveErrors, 3);
	assert.equal(tasks.some((t) => !t.cancelled), false, 'must stop after fatal heartbeat failure');
	stop();
});

test('R033: createStreamDeduplicator handles 20,000 1-byte deltas in linear O(N) time and deduplicates replay cleanly', () => {
	const dedup = createStreamDeduplicator();
	const count = 20_000;
	const t0 = performance.now();
	for (let i = 0; i < count; i += 1) {
		const out = dedup.filterInteractionUpdate({text_delta: {text: 'a'}});
		assert.equal(out.text_delta.text, 'a');
	}
	dedup.markCheckpoint();
	dedup.beginRecoveryAttempt();
	const replayed = 'a'.repeat(count) + 'xyz';
	const afterReplay = dedup.filterInteractionUpdate({text_delta: {text: replayed}});
	const elapsedMs = performance.now() - t0;
	assert.equal(afterReplay.text_delta.text, 'xyz');
	assert.ok(elapsedMs < 2_000, `expected O(N) deduplication to finish well under 2s, took ${elapsedMs.toFixed(1)}ms`);
});

test('R025/R023: openAgentRunSession handles ClientHeartbeat errors via onHeartbeatError and enforces TURN_END_DRAIN_TIMEOUT_MS timeout', async () => {
	let receivedHeartbeats = 0;
	const server = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.client_heartbeat) {
					receivedHeartbeats += 1;
					if (receivedHeartbeats === 1) {
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 1, output_tokens: 1}}}));
						ctx.sendConnectEndStream({});
						return;
					}
				}
			}
		},
	});

	try {
		const hbErrors = [];
		const session = await openAgentRunSession({
			baseUrl: server.url,
			accessToken: 'tok',
			requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
			conversationId: 'conv-hb-drain-timeout',
			userMessageText: 'hb + drain timeout',
			clientHeartbeatIntervalMs: 25,
			turnEndDrainTimeoutMs: 60,
			onHeartbeatError: (err, meta) => hbErrors.push({code: err?.code, ...meta}),
		});
		session.beginLocalWork();
		const t0 = performance.now();
		const events = [];
		for await (const ev of session) {
			events.push(ev);
		}
		const elapsed = performance.now() - t0;
		assert.ok(receivedHeartbeats >= 1, 'ClientHeartbeat must fire on openAgentRunSession');
		assert.equal(session.isClosed(), true, 'session must close after TURN_END_DRAIN_TIMEOUT_MS even if local work is still active');
		assert.ok(elapsed >= 50, `expected drain timeout wait >= 50ms, got ${elapsed.toFixed(1)}ms`);
		assert.ok(events.some((e) => e.type === 'end_stream'));
		assert.equal(hbErrors.length, 0);
	} finally {
		await server.close();
	}
});


test('R023: silence watchdog stall after checkpoint triggers ResumeAction recovery and completes cleanly', async () => {
	let attemptCount = 0;
	const receivedRequests = [];
	const recoveries = [];

	const server = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			attemptCount += 1;
			const currentAttempt = attemptCount;
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					receivedRequests.push(msg.run_request);
					if (currentAttempt === 1) {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								conversation_checkpoint_update: {
									token_details: {used_tokens: 120, max_tokens: 200_000},
								},
							}),
						);
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								interaction_update: {text_delta: {text: 'before-stall '}},
							}),
						);
						await new Promise((resolve) => {
							stream.once('close', resolve);
							stream.once('error', resolve);
						});
						return;
					}
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'before-stall '}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: 'after-stall'}},
						}),
					);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {turn_ended: {input_tokens: 120, output_tokens: 12}},
						}),
					);
					ctx.sendConnectEndStream({});
					return;
				}
			}
		},
	});

	try {
		const session = await openAgentRunSession({
			baseUrl: server.url,
			accessToken: 'tok-stall-recovery',
			requestedModel: {model_id: 'composer-1'},
			conversationId: 'conv-stall-recovery',
			silenceWatchdogMs: 45,
			clientHeartbeatIntervalMs: 0,
			recoveryBaseDelayMs: 5,
			recoveryJitterMs: 0,
			onRecovery: (info) => recoveries.push(info),
		});

		let text = '';
		for await (const ev of session) {
			if (ev.type === 'interaction_update' && ev.update.text_delta?.text) {
				text += ev.update.text_delta.text;
			}
		}

		assert.equal(attemptCount, 2, 'must open a replacement HTTP/2 stream after silence watchdog stall');
		assert.equal(session.recoveryAttempts, 1);
		assert.equal(recoveries.length, 1);
		assert.equal(recoveries[0].error.code, 'stream_stalled');
		assert.equal(recoveries[0].error.retryable, true);
		assert.ok(receivedRequests[1].action?.resume_action, 'recovery must send ResumeAction');
		assert.equal(text, 'before-stall after-stall', 'deduplicator must prevent replaying pre-stall text');
	} finally {
		await server.close();
	}
});


test('Slice 2: active exec heartbeat re-arms immediately on replacement HTTP/2 stream after checkpoint recovery', async () => {
	let attemptCount = 0;
	const stream1Heartbeats = [];
	const stream2Heartbeats = [];
	let releaseStream2End = null;
	const stream2GotHeartbeat = new Promise((resolve) => {
		releaseStream2End = resolve;
	});

	const server = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			attemptCount += 1;
			const currentAttempt = attemptCount;
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					if (currentAttempt === 1) {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								conversation_checkpoint_update: {
									token_details: {used_tokens: 50, max_tokens: 200_000},
								},
							}),
						);
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								exec_server_message: {id: 77, exec_id: 'ex-77', shell_args: {command: 'sleep 10'}},
							}),
						);
					}
				} else if (msg.exec_client_control_message?.heartbeat) {
					const hbId = msg.exec_client_control_message.heartbeat.id;
					if (currentAttempt === 1) {
						stream1Heartbeats.push(hbId);
						stream.on('error', () => {});
						stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
						return;
					} else {
						stream2Heartbeats.push(hbId);
						releaseStream2End();
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								interaction_update: {turn_ended: {input_tokens: 50, output_tokens: 5}},
							}),
						);
						ctx.sendConnectEndStream({});
						return;
					}
				}
			}
		},
	});

	try {
		const session = await openAgentRunSession({
			baseUrl: server.url,
			accessToken: 'tok-hb-rearm',
			requestedModel: {model_id: 'composer-1'},
			conversationId: 'conv-hb-rearm',
			execHeartbeatIntervalMs: 25,
			clientHeartbeatIntervalMs: 0,
			silenceWatchdogMs: 5_000,
			recoveryBaseDelayMs: 5,
			recoveryJitterMs: 0,
			turnEndDrainTimeoutMs: 50,
		});

		let stopHb = null;
		for await (const ev of session) {
			if (ev.type === 'exec_server_message' && ev.exec.id === 77) {
				session.beginLocalWork();
				stopHb = session.armExecHeartbeat(77, {execId: 'ex-77'});
			}
			if (ev.type === 'interaction_update' && ev.update.turn_ended) {
				stopHb?.();
				session.endLocalWork();
			}
		}

		await stream2GotHeartbeat;
		assert.equal(attemptCount, 2, 'must recover onto a 2nd HTTP/2 stream');
		assert.ok(stream1Heartbeats.includes(77), 'stream 1 must receive initial exec heartbeat for id 77');
		assert.ok(stream2Heartbeats.includes(77), 'replacement stream 2 must receive re-armed exec heartbeat for id 77');
	} finally {
		await server.close();
	}
});


test('Slice 2: inbound HTTP/2 streaming queues pause/resume on backpressure and reject overflow cleanly', async () => {
	let pauseCount = 0;
	let resumeCount = 0;
	let mockStream = null;

	const makeMockConnect = () => () => {
		const sess = new EventEmitter();
		sess.destroyed = false;
		sess.closed = false;
		sess.close = () => {
			sess.closed = true;
		};
		sess.destroy = () => {
			sess.destroyed = true;
		};
		sess.request = () => {
			const s = new EventEmitter();
			s.destroyed = false;
			s.writableEnded = false;
			s.pause = () => {
				pauseCount += 1;
			};
			s.resume = () => {
				resumeCount += 1;
			};
			s.write = (_buf, cb) => cb?.();
			s.end = (cb) => {
				s.writableEnded = true;
				cb?.();
			};
			s.close = () => {
				s.destroyed = true;
			};
			s.destroy = () => {
				s.destroyed = true;
			};
			mockStream = s;
			return s;
		};
		return sess;
	};

	const bidi = openBidiConnectStream({
		baseUrl: 'http://127.0.0.1:9999',
		accessToken: 'tok-bp',
		connect: makeMockConnect(),
		maxQueueBytes: 1000,
	});
	mockStream.emit('response', {':status': 200});

	const chunk300 = new Uint8Array(300).fill(0x41);
	mockStream.emit('data', Buffer.from(frameConnectMessage(chunk300)));
	assert.equal(pauseCount, 0, '300 bytes (< 500) must not pause yet');
	mockStream.emit('data', Buffer.from(frameConnectMessage(chunk300)));
	assert.equal(pauseCount, 1, '600 bytes (>= maxQueueBytes / 2) must pause HTTP/2 stream');
	assert.equal(bidi.isPaused, true);

	const iter = bidi[Symbol.asyncIterator]();
	const first = await iter.next();
	assert.equal(first.value.payload.byteLength, 300);
	assert.equal(resumeCount, 0, '300 bytes (>= maxQueueBytes / 4) must keep stream paused');
	const second = await iter.next();
	assert.equal(second.value.payload.byteLength, 300);
	assert.equal(resumeCount, 1, 'draining below maxQueueBytes / 4 must resume HTTP/2 stream');
	assert.equal(bidi.isPaused, false);

	const chunk600 = new Uint8Array(600).fill(0x42);
	mockStream.emit('data', Buffer.from(frameConnectMessage(chunk600)));
	mockStream.emit('data', Buffer.from(frameConnectMessage(chunk600))); 
	await assert.rejects(
		() => iter.next(),
		(err) => {
			assert.ok(err instanceof CursorTransportError);
			assert.equal(err.category, 'capacity');
			assert.equal(err.code, 'inbound_queue_overflow');
			assert.equal(err.retryable, false);
			return true;
		},
	);
	bidi.close();

	let sessionMockStream = null;
	const session = await openAgentRunSession({
		baseUrl: 'http://127.0.0.1:9999',
		accessToken: 'tok-sess-bp',
		requestedModel: {model_id: 'composer-1'},
		conversationId: 'conv-sess-bp',
		connect: () => {
			const sess = new EventEmitter();
			sess.destroyed = false;
			sess.closed = false;
			sess.close = () => {
				sess.closed = true;
			};
			sess.destroy = () => {
				sess.destroyed = true;
			};
			sess.request = () => {
				const s = new EventEmitter();
				s.destroyed = false;
				s.writableEnded = false;
				s.pause = () => {};
				s.resume = () => {};
				s.write = (_buf, cb) => cb?.();
				s.end = (cb) => {
					s.writableEnded = true;
					cb?.();
				};
				s.close = () => {
					s.destroyed = true;
				};
				s.destroy = () => {
					s.destroyed = true;
				};
				sessionMockStream = s;
				return s;
			};
			return sess;
		},
		maxQueueBytes: 500,
		clientHeartbeatIntervalMs: 0,
		silenceWatchdogMs: 5_000,
	});
	sessionMockStream.emit('response', {':status': 200});
	const bigDelta = encodeMessage('AgentServerMessage', {
		interaction_update: {text_delta: {text: 'Z'.repeat(600)}},
	});
	sessionMockStream.emit('data', Buffer.from(frameConnectMessage(bigDelta)));
	await new Promise((r) => setImmediate(r));
	const sessIter = session[Symbol.asyncIterator]();
	await assert.rejects(
		() => sessIter.next(),
		(err) => {
			assert.ok(err instanceof CursorTransportError);
			assert.equal(err.category, 'capacity');
			assert.equal(err.code, 'inbound_queue_overflow');
			assert.equal(err.retryable, false);
			return true;
		},
	);
});

test("Warning 2: estimateDecodedEventBytes counts raw Uint8Array bytes and rejects 2000-byte checkpoint under maxQueueBytes: 500", async () => {
	const payload2000 = new Uint8Array(2000).fill(0x5a);
	const checkpointEvent = {type: "checkpoint", checkpoint: {summary: payload2000}};
	const measured = estimateDecodedEventBytes(checkpointEvent);
	assert.ok(measured >= 2000, `expected >= 2000 bytes for 2000-byte Uint8Array checkpoint, got ${measured}`);
	assert.ok(estimateDecodedEventBytes(Buffer.alloc(2000)) >= 2000, "Buffer byteLength must be counted directly");
	assert.equal(estimateDecodedEventBytes("🚀".repeat(100)), 400, "UTF-8 string byte length must be exact");

	const cyclic = {name: "loop", buf: new Uint8Array(32)};
	cyclic.self = cyclic;
	assert.ok(estimateDecodedEventBytes(cyclic) >= 32, "cyclic object must terminate and count nested bytes");

	let sessionMockStream = null;
	const session = await openAgentRunSession({
		baseUrl: "http://127.0.0.1:9999",
		accessToken: "tok-checkpoint-overflow",
		requestedModel: {model_id: "composer-1"},
		conversationId: "conv-checkpoint-overflow",
		connect: () => {
			const sess = new EventEmitter();
			sess.destroyed = false;
			sess.closed = false;
			sess.close = () => {
				sess.closed = true;
			};
			sess.destroy = () => {
				sess.destroyed = true;
			};
			sess.request = () => {
				const s = new EventEmitter();
				s.destroyed = false;
				s.writableEnded = false;
				s.pause = () => {};
				s.resume = () => {};
				s.write = (_buf, cb) => cb?.();
				s.end = (cb) => {
					s.writableEnded = true;
					cb?.();
				};
				s.close = () => {
					s.destroyed = true;
				};
				s.destroy = () => {
					s.destroyed = true;
				};
				sessionMockStream = s;
				return s;
			};
			return sess;
		},
		maxQueueBytes: 500,
		clientHeartbeatIntervalMs: 0,
		silenceWatchdogMs: 5_000,
	});

	sessionMockStream.emit("response", {":status": 200});
	const bigCheckpoint = encodeMessage("AgentServerMessage", {
		conversation_checkpoint_update: {
			summary: new Uint8Array(2000).fill(0x5a),
		},
	});
	sessionMockStream.emit("data", Buffer.from(frameConnectMessage(bigCheckpoint)));
	await new Promise((r) => setImmediate(r));
	const sessIter = session[Symbol.asyncIterator]();
	await assert.rejects(
		() => sessIter.next(),
		(err) => {
			assert.ok(err instanceof CursorTransportError);
			assert.equal(err.category, "capacity");
			assert.equal(err.code, "inbound_queue_overflow");
			assert.equal(err.retryable, false);
			assert.match(err.message, /Inbound agent session queue exceeded maxQueueBytes \(500\)/);
			return true;
		},
	);
});


let passed = 0;
for (const {name, fn} of tests) {
	await fn();
	passed += 1;
	console.log(`  ✓ ${name}`);
}
console.log(`\n✓ mod-cursor proto-codec — ${passed} checks passed\n`);
