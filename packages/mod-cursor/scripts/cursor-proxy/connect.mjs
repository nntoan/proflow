
import {createHash, randomUUID} from 'node:crypto';
import http2 from 'node:http2';
import {ProtoWireError, decodeMessage, encodeMessage, encodeValue} from './proto.mjs';

export const CURSOR_API_URL = 'https://api2.cursor.sh';
export const CURSOR_CLIENT_VERSION = 'cli-2026.07.23-e383d2b';
export const CURSOR_CLIENT_TYPE = 'cli';
export const GET_USABLE_MODELS_PATH = '/agent.v1.AgentService/GetUsableModels';
export const AGENT_RUN_PATH = '/agent.v1.AgentService/Run';

export const CONNECT_FLAG_UNCOMPRESSED = 0x00;
export const CONNECT_FLAG_COMPRESSED = 0x01;
export const CONNECT_FLAG_END_STREAM = 0x02;

export const DEFAULT_MAX_FRAME_BYTES = 64 * 1024 * 1024; 
export const DEFAULT_MAX_QUEUE_BYTES = 8 * 1024 * 1024; 
export const DEFAULT_UNARY_TIMEOUT_MS = 10_000;

const textDecoder = new TextDecoder('utf-8');

const FORBIDDEN_CALLER_HEADERS = new Set([
	'connection',
	'keep-alive',
	'proxy-connection',
	'transfer-encoding',
	'upgrade',
	'http2-settings',
	'te',
	'host',
	'content-length',
	'content-type',
	'connect-protocol-version',
	'authorization',
	'x-ghost-mode',
	'x-cursor-client-version',
	'x-cursor-client-type',
	'x-request-id',
]);


export class CursorTransportError extends Error {
	constructor(message, options = {}) {
		super(message, options.cause !== undefined ? {cause: options.cause} : undefined);
		this.name = 'CursorTransportError';
		this.category = options.category ?? 'transient';
		this.retryable = Boolean(options.retryable);
		this.action = options.action ?? 'retry_with_backoff';
		this.code = options.code;
		this.status = options.status;
		this.detail = options.detail;
		this.retryAt = options.retryAt;
	}
}

export function classifyH2Error(err, status) {
	if (err instanceof CursorTransportError) {
		return err;
	}

	const rawMsg = err instanceof Error ? err.message : String(err ?? '');
	const errCode = typeof err?.code === 'string' ? err.code : '';
	const errName = typeof err?.name === 'string' ? err.name : '';

	if (status === 464 || errCode === 'ERR_HTTP2_ERROR' || /h2 is not supported|alpn.*h2|http\/2.*required/i.test(rawMsg)) {
		return new CursorTransportError(
			`Cursor requires direct HTTP/2 (ALPN h2) and rejected or failed negotiation (${status === 464 ? 'HTTP 464 Incompatible Protocol' : errCode || rawMsg}). An HTTPS proxy or corporate MITM may be stripping ALPN h2; test a direct HTTP/2 connection to api2.cursor.sh.`,
			{
				category: 'network_proxy',
				retryable: false,
				action: 'test_a_direct_http2_path',
				code: status === 464 ? 'http_464' : errCode || 'h2_alpn_failed',
				status: status ?? undefined,
				detail: 'http_464_or_h2_alpn_failed',
				cause: err ?? undefined,
			},
		);
	}

	if (err instanceof ProtoWireError) {
		return new CursorTransportError(
			`Malformed Cursor protobuf response: ${err.message}; report this protocol failure without retrying.`,
			{
				category: 'malformed_protocol',
				retryable: false,
				action: 'report_protocol_failure_without_retry_loop',
				code: err.code,
				cause: err,
			},
		);
	}

	if (errName === 'AbortError' || errCode === 'ABORT_ERR') {
		return new CursorTransportError('Cursor request was cancelled', {
			category: 'cancelled',
			retryable: false,
			action: 'none',
			code: 'cancelled',
			cause: err,
		});
	}

	if (status === 401 || status === 403) {
		return new CursorTransportError(`Cursor authentication failed (HTTP ${status}); run /cursor login.`, {
			category: 'authentication',
			retryable: false,
			action: 'run_/cursor_login',
			code: status === 401 ? 'unauthenticated' : 'permission_denied',
			status,
			cause: err ?? undefined,
		});
	}

	if (status === 429) {
		return new CursorTransportError('Cursor rate limit reached (HTTP 429); retry after server retry time or backoff.', {
			category: 'rate_limit',
			retryable: true,
			action: 'retry_after_server_time_or_backoff',
			code: 'resource_exhausted',
			status,
			cause: err ?? undefined,
		});
	}

	if (status === 503 || status === 529) {
		return new CursorTransportError(
			`Cursor service temporarily at capacity (HTTP ${status}); retry later or select another available model.`,
			{
				category: 'capacity',
				retryable: true,
				action: 'retry_later_or_select_another_available_model',
				code: 'unavailable',
				status,
				cause: err ?? undefined,
			},
		);
	}

	if (typeof status === 'number' && status >= 400 && status < 500) {
		return new CursorTransportError(
			`Cursor rejected request with HTTP ${status}${rawMsg ? `: ${rawMsg}` : ''}; report this protocol failure without retrying.`,
			{
				category: 'malformed_protocol',
				retryable: false,
				action: 'report_protocol_failure_without_retry_loop',
				code: `http_${status}`,
				status,
				cause: err ?? undefined,
			},
		);
	}

	return new CursorTransportError(
		`Cursor HTTP/2 transport failure${status ? ` (HTTP ${status})` : ''}${rawMsg ? `: ${rawMsg}` : ''}`,
		{
			category: 'transient',
			retryable: true,
			action: 'retry_with_backoff',
			code: errCode || (status ? `http_${status}` : 'transport_error'),
			status: status ?? undefined,
			cause: err ?? undefined,
		},
	);
}

export function classifyConnectError(code, message = '') {
	const normCode = String(code ?? 'unknown').trim().toLowerCase();
	const msg = String(message ?? '').trim();
	const suffix = msg ? `: ${msg}` : '';

	switch (normCode) {
		case 'unauthenticated':
		case 'permission_denied':
			return new CursorTransportError(
				`Cursor authentication error (${normCode})${suffix}; run /cursor login to reauthenticate.`,
				{
					category: 'authentication',
					retryable: false,
					action: 'run_/cursor_login',
					code: normCode,
				},
			);

		case 'resource_exhausted':
			if (/context.*(length|limit|window|too long)|token limit|prompt.*too long/i.test(msg)) {
				return new CursorTransportError(
					`Cursor context limit exhausted (${normCode})${suffix}; reduce or compact conversation context and retry.`,
					{
						category: 'context',
						retryable: false,
						action: 'reduce_context_then_apply_rotation_policy',
						code: normCode,
					},
				);
			}
			return new CursorTransportError(
				`Cursor rate or quota limit exhausted (${normCode})${suffix}; retry after server retry time or backoff.`,
				{
					category: 'rate_limit',
					retryable: false,
					action: 'retry_after_server_time_or_backoff',
					code: normCode,
				},
			);

		case 'unavailable':
			return new CursorTransportError(
				`Cursor service unavailable (${normCode})${suffix}; retry later or select another available model.`,
				{
					category: 'capacity',
					retryable: true,
					action: 'retry_later_or_select_another_available_model',
					code: normCode,
				},
			);

		case 'canceled':
		case 'cancelled':
			return new CursorTransportError(`Cursor RPC cancelled (${normCode})${suffix}`, {
				category: 'cancelled',
				retryable: false,
				action: 'none',
				code: normCode,
			});

		case 'invalid_argument':
		case 'not_found':
		case 'failed_precondition':
		case 'out_of_range':
		case 'unimplemented':
		case 'data_loss':
			return new CursorTransportError(
				`Cursor protocol error (${normCode})${suffix}; report this protocol failure without retrying.`,
				{
					category: 'malformed_protocol',
					retryable: false,
					action: 'report_protocol_failure_without_retry_loop',
					code: normCode,
				},
			);

		case 'deadline_exceeded':
		case 'aborted':
		case 'internal':
		case 'unknown':
		default:
			return new CursorTransportError(`Cursor transient RPC error (${normCode})${suffix}`, {
				category: 'transient',
				retryable: true,
				action: 'retry_with_backoff',
				code: normCode,
			});
	}
}


export function sanitizeCallerHeaders(headers) {
	const out = {};
	if (!headers || typeof headers !== 'object') return out;
	for (const [rawName, val] of Object.entries(headers)) {
		if (val === undefined || val === null) continue;
		const name = String(rawName).trim().toLowerCase();
		if (!name || name.startsWith(':')) continue;
		if (FORBIDDEN_CALLER_HEADERS.has(name)) continue;
		out[name] = Array.isArray(val) ? val.map(String) : String(val);
	}
	return out;
}

export const sanitizeCursorCallerHeaders = sanitizeCallerHeaders;

function buildCursorHeaders({
	path,
	accessToken,
	contentType,
	isConnectStream,
	headers,
	clientVersion = CURSOR_CLIENT_VERSION,
	requestId = randomUUID(),
}) {
	const sanitized = sanitizeCallerHeaders(headers);
	const out = {
		...sanitized,
		':method': 'POST',
		':path': path,
		'content-type': contentType,
		te: 'trailers',
		'x-ghost-mode': 'true',
		'x-cursor-client-version': clientVersion,
		'x-cursor-client-type': CURSOR_CLIENT_TYPE,
		'x-request-id': requestId,
	};
	if (isConnectStream) {
		out['connect-protocol-version'] = '1';
	}
	if (accessToken) {
		out.authorization = `Bearer ${accessToken}`;
	}
	return {headers: out, requestId};
}


export function frameConnectMessage(payload, flags = CONNECT_FLAG_UNCOMPRESSED) {
	if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) {
		throw new CursorTransportError(`Invalid Connect frame flags byte: ${flags}`, {
			category: 'malformed_protocol',
			retryable: false,
			action: 'report_protocol_failure_without_retry_loop',
			code: 'invalid_connect_flags',
		});
	}
	const bytes =
		payload instanceof Uint8Array
			? payload
			: payload === undefined || payload === null
				? new Uint8Array(0)
				: new Uint8Array(payload);
	const framed = new Uint8Array(5 + bytes.byteLength);
	framed[0] = flags & 0xff;
	new DataView(framed.buffer, framed.byteOffset, framed.byteLength).setUint32(1, bytes.byteLength, false);
	framed.set(bytes, 5);
	return framed;
}

export class ConnectFrameDecoder {
	constructor(options = {}) {
		this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
		this._pending = new Uint8Array(0);
	}

	hasPendingBytes() {
		return this._pending.byteLength > 0;
	}

	push(chunk) {
		const incoming =
			chunk instanceof Uint8Array
				? chunk
				: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		if (incoming.byteLength === 0) return [];

		let buf;
		if (this._pending.byteLength === 0) {
			buf = incoming;
		} else {
			buf = new Uint8Array(this._pending.byteLength + incoming.byteLength);
			buf.set(this._pending, 0);
			buf.set(incoming, this._pending.byteLength);
		}

		const frames = [];
		let offset = 0;
		const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

		while (buf.byteLength - offset >= 5) {
			const flags = buf[offset];
			if ((flags & ~0x03) !== 0) {
				this._pending = new Uint8Array(0);
				throw new CursorTransportError(
					`Invalid Connect frame flags byte: 0x${flags.toString(16)}`,
					{
						category: 'malformed_protocol',
						retryable: false,
						action: 'report_protocol_failure_without_retry_loop',
						code: 'invalid_connect_flags',
					},
				);
			}
			const length = view.getUint32(offset + 1, false);
			if (length > this.maxFrameBytes) {
				this._pending = new Uint8Array(0);
				throw new CursorTransportError(
					`Connect frame length ${length} exceeds maximum allowed ${this.maxFrameBytes} bytes`,
					{
						category: 'malformed_protocol',
						retryable: false,
						action: 'report_protocol_failure_without_retry_loop',
						code: 'frame_too_large',
					},
				);
			}
			if (buf.byteLength - offset < 5 + length) {
				break;
			}
			const payload = buf.slice(offset + 5, offset + 5 + length);
			frames.push({flags, payload});
			offset += 5 + length;
		}

		this._pending = offset < buf.byteLength ? buf.slice(offset) : new Uint8Array(0);
		return frames;
	}

	finish() {
		if (this._pending.byteLength > 0) {
			const remaining = this._pending.byteLength;
			this._pending = new Uint8Array(0);
			throw new CursorTransportError(
				`Truncated Connect frame at end of stream (${remaining} trailing bytes)`,
				{
					category: 'malformed_protocol',
					retryable: false,
					action: 'report_protocol_failure_without_retry_loop',
					code: 'truncated_connect_frame',
				},
			);
		}
	}
}

export function parseConnectEndStream(payload) {
	const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload ?? 0);
	if (bytes.byteLength === 0) return {};
	let parsed;
	try {
		parsed = JSON.parse(textDecoder.decode(bytes));
	} catch (err) {
		throw new CursorTransportError(`Malformed Connect end-stream JSON: ${err.message}`, {
			category: 'malformed_protocol',
			retryable: false,
			action: 'report_protocol_failure_without_retry_loop',
			code: 'malformed_end_stream',
			cause: err,
		});
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new CursorTransportError('Connect end-stream payload must be a JSON object', {
			category: 'malformed_protocol',
			retryable: false,
			action: 'report_protocol_failure_without_retry_loop',
			code: 'malformed_end_stream',
		});
	}
	const out = {};
	if (parsed.error && typeof parsed.error === 'object') {
		out.error = {
			code: parsed.error.code !== undefined ? String(parsed.error.code) : 'unknown',
			message: parsed.error.message !== undefined ? String(parsed.error.message) : '',
			...(parsed.error.details !== undefined ? {details: parsed.error.details} : {}),
		};
	}
	if (parsed.metadata && typeof parsed.metadata === 'object') {
		out.metadata = parsed.metadata;
	}
	return out;
}

function tryParseConnectErrorJson(bytes) {
	if (!bytes || bytes.byteLength === 0) return null;
	try {
		const obj = JSON.parse(textDecoder.decode(bytes));
		if (obj && typeof obj === 'object' && typeof obj.code === 'string') {
			return {code: obj.code, message: typeof obj.message === 'string' ? obj.message : ''};
		}
	} catch (_err) {
		void _err;
	}
	return null;
}

function createDeque() {
	let items = [];
	let head = 0;
	return {
		get length() {
			return items.length - head;
		},
		push(item) {
			items.push(item);
		},
		shift() {
			if (head >= items.length) return undefined;
			const item = items[head];
			items[head] = undefined;
			head += 1;
			if (head === items.length) {
				items = [];
				head = 0;
			} else if (head >= 64 && head * 2 >= items.length) {
				items = items.slice(head);
				head = 0;
			}
			return item;
		},
	};
}

const GRPC_STATUS_TO_CONNECT_CODE = Object.freeze({
	1: 'canceled',
	2: 'unknown',
	3: 'invalid_argument',
	4: 'deadline_exceeded',
	5: 'not_found',
	6: 'already_exists',
	7: 'permission_denied',
	8: 'resource_exhausted',
	9: 'failed_precondition',
	10: 'aborted',
	11: 'out_of_range',
	12: 'unimplemented',
	13: 'internal',
	14: 'unavailable',
	15: 'data_loss',
	16: 'unauthenticated',
});

function parseGrpcTrailersError(headersOrTrailers) {
	if (!headersOrTrailers || typeof headersOrTrailers !== 'object') return null;
	const rawStatus = headersOrTrailers['grpc-status'];
	if (rawStatus === undefined || rawStatus === null || rawStatus === '') return null;
	const statusVal = Array.isArray(rawStatus) ? rawStatus[0] : rawStatus;
	const statusNum = Number(statusVal);
	if (!Number.isInteger(statusNum) || statusNum === 0) return null;
	const connectCode = GRPC_STATUS_TO_CONNECT_CODE[statusNum] ?? 'unknown';
	const rawMsg = headersOrTrailers['grpc-message'];
	let msg = Array.isArray(rawMsg) ? String(rawMsg[0] ?? '') : String(rawMsg ?? '');
	if (msg) {
		try {
			msg = decodeURIComponent(msg);
		} catch (_err) {
			void _err;
		}
	}
	return classifyConnectError(connectCode, msg || `gRPC error status ${statusNum}`);
}

function safeCloseSession(session, destroy = false) {
	if (!session || session.destroyed) return;
	try {
		if (destroy) {
			session.destroy();
		} else {
			session.close();
		}
	} catch (_err) {
		void _err;
	}
}

function decodeUnaryResponseBytes(buf, contentType, responseType, maxFrameBytes) {
	const isExplicitConnect = contentType.includes('application/connect+proto');
	const looksLikeConnect = buf.byteLength >= 5 && (buf[0] & ~0x03) === 0;

	let protoBytes = buf;

	if (isExplicitConnect || looksLikeConnect) {
		if (buf.byteLength > 0 && (buf[0] & CONNECT_FLAG_COMPRESSED) !== 0) {
			throw new CursorTransportError('Unsupported compressed Connect-RPC response frame (flags & 0x01)', {
				category: 'malformed_protocol',
				retryable: false,
				action: 'report_protocol_failure_without_retry_loop',
				code: 'unsupported_compression',
			});
		}

		const decoder = new ConnectFrameDecoder({maxFrameBytes});
		const frames = decoder.push(buf);
		decoder.finish();

		let messagePayload = null;
		for (const frame of frames) {
			if ((frame.flags & CONNECT_FLAG_COMPRESSED) !== 0) {
				throw new CursorTransportError('Unsupported compressed Connect-RPC response frame (flags & 0x01)', {
					category: 'malformed_protocol',
					retryable: false,
					action: 'report_protocol_failure_without_retry_loop',
					code: 'unsupported_compression',
				});
			}
			if ((frame.flags & CONNECT_FLAG_END_STREAM) !== 0) {
				const endData = parseConnectEndStream(frame.payload);
				if (endData.error) {
					throw classifyConnectError(endData.error.code, endData.error.message);
				}
				continue;
			}
			messagePayload = frame.payload;
		}
		protoBytes = messagePayload ?? new Uint8Array(0);
	}

	if (!responseType) return protoBytes;
	try {
		return decodeMessage(responseType, protoBytes);
	} catch (err) {
		throw classifyH2Error(err);
	}
}


export async function unaryProtoRpc({
	baseUrl = CURSOR_API_URL,
	path,
	accessToken,
	requestType,
	requestBody = {},
	responseType,
	timeoutMs = DEFAULT_UNARY_TIMEOUT_MS,
	headers,
	signal,
	connect = http2.connect,
	clientVersion = CURSOR_CLIENT_VERSION,
	requestId,
	maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
}) {
	if (signal?.aborted) {
		throw classifyH2Error(Object.assign(new Error('Aborted'), {name: 'AbortError'}));
	}

	const payload =
		requestBody instanceof Uint8Array
			? requestBody
			: requestType
				? encodeMessage(requestType, requestBody)
				: new Uint8Array(0);

	const origin = new URL(baseUrl).origin;
	const {headers: reqHeaders} = buildCursorHeaders({
		path,
		accessToken,
		contentType: 'application/proto',
		isConnectStream: false,
		headers,
		clientVersion,
		requestId,
	});

	let session;
	try {
		session = connect(origin);
	} catch (err) {
		throw classifyH2Error(err);
	}

	return new Promise((resolve, reject) => {
		let settled = false;
		let status = 0;
		let contentType = '';
		let receivedBytes = 0;
		let trailerError = null;
		const chunks = [];
		let stream;
		let timer;

		const cleanup = (destroySession) => {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			if (signal) {
				signal.removeEventListener('abort', onAbort);
			}
			safeCloseSession(session, destroySession);
		};

		const fail = (err, httpStatus) => {
			if (settled) return;
			settled = true;
			if (stream && !stream.destroyed) {
				try {
					stream.destroy();
				} catch (_err) {
					void _err;
				}
			}
			cleanup(true);
			reject(classifyH2Error(err, httpStatus));
		};

		const onAbort = () => {
			fail(Object.assign(new Error('Request aborted'), {name: 'AbortError'}));
		};

		if (signal) {
			signal.addEventListener('abort', onAbort, {once: true});
		}

		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				fail(
					new CursorTransportError(`Unary RPC ${path} timed out after ${timeoutMs}ms`, {
						category: 'transient',
						retryable: true,
						action: 'retry_with_backoff',
						code: 'deadline_exceeded',
					}),
				);
			}, timeoutMs);
		}

		session.once('error', (err) => fail(err));

		try {
			stream = session.request(reqHeaders);
		} catch (err) {
			fail(err);
			return;
		}

		stream.once('error', (err) => fail(err, status || undefined));

		stream.once('response', (resHeaders) => {
			status = Number(resHeaders[':status'] ?? 0);
			contentType = String(resHeaders['content-type'] ?? '').toLowerCase();
			if (status === 464) {
				fail(null, 464);
				return;
			}
			const headerGrpcErr = parseGrpcTrailersError(resHeaders);
			if (headerGrpcErr) {
				trailerError = headerGrpcErr;
			}
		});

		stream.on('trailers', (trailers) => {
			const grpcErr = parseGrpcTrailersError(trailers);
			if (grpcErr) {
				trailerError = grpcErr;
			}
		});

		stream.on('data', (chunk) => {
			if (settled) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			receivedBytes += buf.byteLength;
			const byteLimit = contentType.includes('connect') && status === 200 ? maxFrameBytes + 5 : maxFrameBytes;
			if (receivedBytes > byteLimit) {
				fail(
					new CursorTransportError(
						`Unary response exceeded maximum allowed ${maxFrameBytes} bytes`,
						{
							category: 'malformed_protocol',
							retryable: false,
							action: 'report_protocol_failure_without_retry_loop',
							code: 'frame_too_large',
						},
					),
				);
				return;
			}
			chunks.push(buf);
		});

		stream.once('end', () => {
			if (settled) return;
			if (trailerError) {
				settled = true;
				cleanup(false);
				reject(trailerError);
				return;
			}
			const bodyBuf = Buffer.concat(chunks);
			const bodyU8 = new Uint8Array(bodyBuf.buffer, bodyBuf.byteOffset, bodyBuf.byteLength);

			if (status !== 200) {
				const connectErr = tryParseConnectErrorJson(bodyU8);
				if (connectErr) {
					settled = true;
					cleanup(false);
					reject(classifyConnectError(connectErr.code, connectErr.message));
					return;
				}
				fail(null, status);
				return;
			}

			try {
				const decoded = decodeUnaryResponseBytes(bodyU8, contentType, responseType, maxFrameBytes);
				settled = true;
				cleanup(false);
				resolve(decoded);
			} catch (err) {
				settled = true;
				cleanup(false);
				reject(classifyH2Error(err));
			}
		});

		stream.end(Buffer.from(payload));
	});
}


export function openBidiConnectStream({
	baseUrl = CURSOR_API_URL,
	path = '/agent.v1.AgentService/Run',
	accessToken,
	headers,
	signal,
	connect = http2.connect,
	clientVersion = CURSOR_CLIENT_VERSION,
	requestId,
	maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
	maxQueueBytes = DEFAULT_MAX_QUEUE_BYTES,
}) {
	const origin = new URL(baseUrl).origin;
	const {headers: reqHeaders, requestId: activeRequestId} = buildCursorHeaders({
		path,
		accessToken,
		contentType: 'application/connect+proto',
		isConnectStream: true,
		headers,
		clientVersion,
		requestId,
	});

	const frameListeners = new Set();
	const endStreamListeners = new Set();
	const errorListeners = new Set();
	const closeListeners = new Set();

	const effectiveMaxQueueBytes =
		Number.isFinite(maxQueueBytes) && maxQueueBytes > 0 ? Math.floor(maxQueueBytes) : DEFAULT_MAX_QUEUE_BYTES;
	const pauseHighWaterBytes = Math.max(1, Math.floor(effectiveMaxQueueBytes / 2));
	const resumeLowWaterBytes = Math.floor(effectiveMaxQueueBytes / 4);
	const queue = createDeque();
	const waiters = createDeque();
	let queuedBytes = 0;
	let internalPaused = false;
	let externalPaused = false;
	let streamPaused = false;
	let done = false;
	let terminalError = null;
	let closed = false;

	let resolveResponseHeaders;
	let rejectResponseHeaders;
	const responseHeadersPromise = new Promise((res, rej) => {
		resolveResponseHeaders = res;
		rejectResponseHeaders = rej;
	});
	responseHeadersPromise.catch(() => undefined);

	const decoder = new ConnectFrameDecoder({maxFrameBytes});
	let session = null;
	let stream = null;
	let httpStatus = 0;
	let non200Bytes = 0;
	let trailerError = null;
	const non200Chunks = [];

	const syncStreamFlow = () => {
		if (!stream || stream.destroyed || done || terminalError) return;
		const shouldPause = internalPaused || externalPaused;
		if (shouldPause && !streamPaused) {
			streamPaused = true;
			if (typeof stream.pause === 'function') stream.pause();
		} else if (!shouldPause && streamPaused) {
			streamPaused = false;
			if (typeof stream.resume === 'function') stream.resume();
		}
	};

	const measureBidiEventBytes = (event) => {
		if (!event || typeof event !== 'object') return 0;
		if (event.payload instanceof Uint8Array) return event.payload.byteLength;
		if (event.data !== undefined) {
			try {
				return Buffer.byteLength(JSON.stringify(event.data), 'utf8');
			} catch {
				return 64;
			}
		}
		return 0;
	};

	const dequeueEvent = () => {
		const entry = queue.shift();
		if (!entry) return undefined;
		queuedBytes = Math.max(0, queuedBytes - entry.bytes);
		if (internalPaused && queuedBytes < resumeLowWaterBytes) {
			internalPaused = false;
			syncStreamFlow();
		}
		return entry.event;
	};

	const clearQueuedEvents = () => {
		while (queue.length > 0) queue.shift();
		queuedBytes = 0;
	};

	const notifyQueue = () => {
		while (waiters.length > 0) {
			if (queue.length > 0) {
				const item = dequeueEvent();
				waiters.shift().resolve({value: item, done: false});
			} else if (terminalError) {
				const err = terminalError;
				waiters.shift().reject(err);
			} else if (done) {
				waiters.shift().resolve({value: undefined, done: true});
			} else {
				break;
			}
		}
	};

	const pushEvent = (event) => {
		if (done || terminalError) return;
		if (waiters.length > 0 && queue.length === 0) {
			waiters.shift().resolve({value: event, done: false});
			return;
		}
		const bytes = measureBidiEventBytes(event);
		if (queuedBytes + bytes > effectiveMaxQueueBytes) {
			clearQueuedEvents();
			finishError(
				new CursorTransportError(
					`Inbound HTTP/2 stream queue exceeded maxQueueBytes (${effectiveMaxQueueBytes})`,
					{
						category: 'capacity',
						retryable: false,
						action: 'retry_later_or_select_another_available_model',
						code: 'inbound_queue_overflow',
					},
				),
			);
			return;
		}
		queuedBytes += bytes;
		queue.push({event, bytes});
		if (!internalPaused && queuedBytes >= pauseHighWaterBytes) {
			internalPaused = true;
			syncStreamFlow();
		}
		notifyQueue();
	};

	const finishError = (err, statusOverride) => {
		if (terminalError || done) return;
		const classified = classifyH2Error(err, statusOverride);
		terminalError = classified;
		done = true;
		rejectResponseHeaders(classified);
		for (const fn of errorListeners) fn(classified);
		notifyQueue();
		teardown(true);
	};

	const finishClean = () => {
		if (done) return;
		done = true;
		notifyQueue();
		teardown(false);
	};

	const onAbort = () => {
		finishError(Object.assign(new Error('Stream aborted'), {name: 'AbortError'}));
	};

	const teardown = (destroySession) => {
		if (closed) return;
		closed = true;
		if (signal) {
			signal.removeEventListener('abort', onAbort);
		}
		if (stream && !stream.destroyed) {
			try {
				if (destroySession) stream.destroy();
				else stream.close();
			} catch (_err) {
				void _err;
			}
		}
		safeCloseSession(session, destroySession);
		for (const fn of closeListeners) fn();
	};

	if (signal?.aborted) {
		finishError(Object.assign(new Error('Stream aborted'), {name: 'AbortError'}));
	} else {
		if (signal) {
			signal.addEventListener('abort', onAbort, {once: true});
		}

		try {
			session = connect(origin);
			session.once('error', (err) => finishError(err));

			stream = session.request(reqHeaders);
			stream.once('error', (err) => finishError(err, httpStatus || undefined));

			stream.once('response', (resHeaders) => {
				httpStatus = Number(resHeaders[':status'] ?? 0);
				resolveResponseHeaders({...resHeaders});
				if (httpStatus === 464) {
					finishError(null, 464);
					return;
				}
				const headerGrpcErr = parseGrpcTrailersError(resHeaders);
				if (headerGrpcErr) {
					trailerError = headerGrpcErr;
				}
			});

			stream.on('trailers', (trailers) => {
				const grpcErr = parseGrpcTrailersError(trailers);
				if (grpcErr) {
					trailerError = grpcErr;
					finishError(grpcErr);
				}
			});

			stream.on('data', (chunk) => {
				if (done || terminalError) return;
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				if (httpStatus !== 0 && httpStatus !== 200) {
					non200Bytes += buf.byteLength;
					if (non200Bytes > maxFrameBytes) {
						finishError(
							new CursorTransportError(
								`Non-200 HTTP/2 response body exceeded maximum allowed ${maxFrameBytes} bytes`,
								{
									category: 'malformed_protocol',
									retryable: false,
									action: 'report_protocol_failure_without_retry_loop',
									code: 'frame_too_large',
								},
							),
						);
						return;
					}
					non200Chunks.push(buf);
					return;
				}
				try {
					const frames = decoder.push(buf);
					for (const frame of frames) {
						if ((frame.flags & CONNECT_FLAG_COMPRESSED) !== 0) {
							finishError(
								new CursorTransportError(
									'Unsupported compressed Connect-RPC stream frame (flags & 0x01)',
									{
										category: 'malformed_protocol',
										retryable: false,
										action: 'report_protocol_failure_without_retry_loop',
										code: 'unsupported_compression',
									},
								),
							);
							return;
						}
						if ((frame.flags & CONNECT_FLAG_END_STREAM) !== 0) {
							const endData = parseConnectEndStream(frame.payload);
							if (endData.error) {
								finishError(classifyConnectError(endData.error.code, endData.error.message));
								return;
							}
							for (const fn of endStreamListeners) fn(endData);
							pushEvent({type: 'end_stream', data: endData});
						} else {
							const msgEvent = {
								type: 'message',
								flags: frame.flags,
								payload: frame.payload,
								decode(typeName) {
									return decodeMessage(typeName, frame.payload);
								},
							};
							for (const fn of frameListeners) fn(msgEvent);
							pushEvent(msgEvent);
						}
					}
				} catch (err) {
					finishError(err);
				}
			});

			stream.once('end', () => {
				if (done || terminalError) return;
				if (trailerError) {
					finishError(trailerError);
					return;
				}
				if (httpStatus !== 0 && httpStatus !== 200) {
					const bodyBuf = Buffer.concat(non200Chunks);
					const bodyU8 = new Uint8Array(bodyBuf.buffer, bodyBuf.byteOffset, bodyBuf.byteLength);
					const connectErr = tryParseConnectErrorJson(bodyU8);
					if (connectErr) {
						finishError(classifyConnectError(connectErr.code, connectErr.message));
						return;
					}
					finishError(null, httpStatus);
					return;
				}
				try {
					decoder.finish();
					finishClean();
				} catch (err) {
					finishError(err);
				}
			});
		} catch (err) {
			finishError(err);
		}
	}

	return {
		requestId: activeRequestId,
		responseHeaders: responseHeadersPromise,

		send(typeNameOrBytes, msg) {
			if (signal?.aborted) {
				return Promise.reject(classifyH2Error(Object.assign(new Error('Stream aborted'), {name: 'AbortError'})));
			}
			if (terminalError) return Promise.reject(terminalError);
			if (!stream || stream.destroyed || stream.writableEnded) {
				return Promise.reject(
					new CursorTransportError('Cannot send on closed Cursor HTTP/2 stream', {
						category: 'transient',
						retryable: true,
						action: 'retry_with_backoff',
						code: 'stream_closed',
					}),
				);
			}
			const rawBytes =
				typeNameOrBytes instanceof Uint8Array
					? typeNameOrBytes
					: encodeMessage(typeNameOrBytes, msg);
			const framed = frameConnectMessage(rawBytes, CONNECT_FLAG_UNCOMPRESSED);
			return new Promise((resolve, reject) => {
				let settled = false;
				const onSendAbort = () => {
					if (settled) return;
					settled = true;
					reject(classifyH2Error(Object.assign(new Error('Stream aborted'), {name: 'AbortError'})));
				};
				if (signal) {
					signal.addEventListener('abort', onSendAbort, {once: true});
				}
				stream.write(Buffer.from(framed), (err) => {
					if (signal) signal.removeEventListener('abort', onSendAbort);
					if (settled) return;
					settled = true;
					if (err) reject(classifyH2Error(err));
					else resolve();
				});
			});
		},

		fail(err) {
			finishError(err);
		},

		end() {
			if (!stream || stream.destroyed || stream.writableEnded) {
				return Promise.resolve();
			}
			return new Promise((resolve) => {
				stream.end(() => resolve());
			});
		},

		pause() {
			externalPaused = true;
			syncStreamFlow();
		},

		resume() {
			externalPaused = false;
			syncStreamFlow();
		},

		get queuedBytes() {
			return queuedBytes;
		},

		get isPaused() {
			return streamPaused;
		},

		close() {
			done = true;
			notifyQueue();
			teardown(true);
		},

		onFrame(fn) {
			frameListeners.add(fn);
			return () => frameListeners.delete(fn);
		},

		onEndStream(fn) {
			endStreamListeners.add(fn);
			return () => endStreamListeners.delete(fn);
		},

		onError(fn) {
			errorListeners.add(fn);
			return () => errorListeners.delete(fn);
		},

		onClose(fn) {
			closeListeners.add(fn);
			return () => closeListeners.delete(fn);
		},

		[Symbol.asyncIterator]() {
			return {
				next() {
					if (queue.length > 0) {
						return Promise.resolve({value: dequeueEvent(), done: false});
					}
					if (terminalError) {
						return Promise.reject(terminalError);
					}
					if (done) {
						return Promise.resolve({value: undefined, done: true});
					}
					return new Promise((resolve, reject) => {
						waiters.push({resolve, reject});
					});
				},
				return() {
					done = true;
					notifyQueue();
					teardown(true);
					return Promise.resolve({value: undefined, done: true});
				},
			};
		},
	};
}


export async function getUsableModels({
	baseUrl = CURSOR_API_URL,
	accessToken,
	customModelIds = [],
	timeoutMs = DEFAULT_UNARY_TIMEOUT_MS,
	headers,
	signal,
	connect = http2.connect,
	clientVersion = CURSOR_CLIENT_VERSION,
	requestId,
	maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
} = {}) {
	return unaryProtoRpc({
		baseUrl,
		path: GET_USABLE_MODELS_PATH,
		accessToken,
		requestType: 'GetUsableModelsRequest',
		requestBody: {custom_model_ids: Array.isArray(customModelIds) ? customModelIds : []},
		responseType: 'GetUsableModelsResponse',
		timeoutMs,
		headers,
		signal,
		connect,
		clientVersion,
		requestId,
		maxFrameBytes,
	});
}

function defaultRetrySleep(ms, signal) {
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

export async function callWithAuthRetry({
	getAccessToken,
	onUnauthorized,
	execute,
	maxTransientRetries = 2,
	retryDelayMs = 250,
	sleep = defaultRetrySleep,
	signal,
}) {
	let accessToken = await getAccessToken({forceRefresh: false, signal});
	let refreshedAfterAuthFail = false;

	for (let attempt = 0; ; attempt += 1) {
		try {
			return await execute(accessToken);
		} catch (err) {
			const classified = err instanceof CursorTransportError ? err : classifyH2Error(err);

			if (classified.category === 'authentication') {
				if (!refreshedAfterAuthFail) {
					refreshedAfterAuthFail = true;
					try {
						accessToken = await getAccessToken({forceRefresh: true, signal});
						continue;
					} catch (refreshErr) {
						onUnauthorized?.(refreshErr);
						throw refreshErr;
					}
				}
				onUnauthorized?.(classified);
				throw classified;
			}

			if (classified.retryable && attempt < maxTransientRetries) {
				await sleep(retryDelayMs * (attempt + 1), signal);
				continue;
			}

			throw classified;
		}
	}
}


const textEncoder = new TextEncoder();
const COMPOSER_MODEL_RE = /(?:^|[/:._-])composer(?:[/:._-]|\d|$)/i;
const DISALLOWED_SCHEMA_KEYWORDS = new Set(['oneOf', 'anyOf', 'allOf']);

export function sanitizeCursorToolSchema(schema) {
	if (Array.isArray(schema)) {
		return schema.map((item) => sanitizeCursorToolSchema(item));
	}
	if (!schema || typeof schema !== 'object') {
		return schema;
	}
	const out = {};
	for (const [key, val] of Object.entries(schema)) {
		if (DISALLOWED_SCHEMA_KEYWORDS.has(key)) continue;
		out[key] = sanitizeCursorToolSchema(val);
	}
	return out;
}

export function buildMcpToolDefinitions(tools = []) {
	if (!Array.isArray(tools) || tools.length === 0) return [];
	const out = [];
	for (const tool of tools) {
		if (!tool || typeof tool !== 'object') continue;
		if (tool.input_schema instanceof Uint8Array && typeof tool.name === 'string') {
			out.push(tool);
			continue;
		}
		const name = typeof tool.name === 'string' ? tool.name.trim() : '';
		if (!name) continue;
		const rawSchema =
			tool.input_schema && typeof tool.input_schema === 'object' && !Array.isArray(tool.input_schema)
				? tool.input_schema
				: {type: 'object', properties: {}};
		const sanitized = sanitizeCursorToolSchema(rawSchema);
		out.push({
			name,
			provider_identifier: typeof tool.provider_identifier === 'string' ? tool.provider_identifier : 'commandcode',
			tool_name: typeof tool.tool_name === 'string' ? tool.tool_name : name,
			description: typeof tool.description === 'string' ? tool.description : '',
			input_schema: encodeValue(sanitized),
			input_schema_json: JSON.stringify(sanitized),
		});
	}
	return out;
}

function normalizeSystemPromptText(system) {
	if (typeof system === 'string') return system;
	if (Array.isArray(system)) {
		const parts = [];
		for (const item of system) {
			if (typeof item === 'string') {
				parts.push(item);
			} else if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
				parts.push(item.text);
			}
		}
		return parts.join('\n\n');
	}
	return '';
}

function normalizeToolResultPayload(content) {
	if (typeof content === 'string') return content;
	if (content === null || content === undefined) return '';
	if (Array.isArray(content)) {
		if (content.length === 0) return '';
		const parts = [];
		for (const block of content) {
			if (typeof block === 'string') {
				parts.push(block);
			} else if (block && typeof block === 'object') {
				if (block.type === 'text' && typeof block.text === 'string') {
					parts.push(block.text);
				} else if (block.type === 'image' && block.source) {
					const uri =
						block.source.type === 'base64'
							? `data:${block.source.media_type};base64,${block.source.data}`
							: String(block.source.url ?? block.source.data ?? '');
					parts.push(`[image: ${uri}]`);
				}
			}
		}
		return parts.join('\n');
	}
	return String(content);
}

export function buildOperatingPrefix(tools, modelId) {
	const toolNames = Array.isArray(tools)
		? tools
				.map((t) => (t && typeof t.name === 'string' ? t.name.trim() : ''))
				.filter(Boolean)
		: [];
	const lines = [
		'You are operating through Command Code via the Cursor local provider bridge.',
		'Use only the tools declared in the active Command Code session; do not assume Cursor IDE-only UI features.',
	];
	if (COMPOSER_MODEL_RE.test(String(modelId ?? ''))) {
		lines.push(
			'Composer operating mode: adhere strictly to Command Code tool contracts and never assume implicit Cursor editor state.',
		);
	}
	if (toolNames.length > 0) {
		lines.push(`Active Command Code tools: ${toolNames.join(', ')}.`);
	}
	return lines.join('\n');
}

export function estimateOperatingPrefixBytes({tools = [], modelId = ''} = {}) {
	return Buffer.byteLength(JSON.stringify({role: 'system', content: buildOperatingPrefix(tools, modelId)}), 'utf8');
}

export function buildRootPromptMessagesJson({system, messages = [], tools = [], modelId = ''} = {}) {
	const serializedMessages = [];
	const toolNameById = new Map();
	let latestUserText = '';

	serializedMessages.push({
		role: 'system',
		content: buildOperatingPrefix(tools, modelId),
	});

	for (const msg of Array.isArray(messages) ? messages : []) {
		if (!msg || typeof msg !== 'object') continue;
		if (msg.role === 'user') {
			if (typeof msg.content === 'string') {
				latestUserText = msg.content;
				serializedMessages.push({role: 'user', content: msg.content});
			} else if (Array.isArray(msg.content)) {
				const toolResults = [];
				const userParts = [];
				const textChunks = [];
				for (const block of msg.content) {
					if (!block || typeof block !== 'object') continue;
					if (block.type === 'tool_result') {
						toolResults.push({
							type: 'tool-result',
							toolCallId: String(block.tool_use_id ?? ''),
							toolName: toolNameById.get(block.tool_use_id) ?? 'unknown',
							result: normalizeToolResultPayload(block.content),
						});
					} else if (block.type === 'text' && typeof block.text === 'string') {
						textChunks.push(block.text);
						userParts.push({type: 'text', text: block.text});
					} else if (block.type === 'image' && block.source && typeof block.source === 'object') {
						const imageUri =
							block.source.type === 'base64'
								? `data:${block.source.media_type};base64,${block.source.data}`
								: String(block.source.url ?? block.source.data ?? '');
						userParts.push({type: 'image', image: imageUri});
					}
				}
				if (toolResults.length > 0) {
					serializedMessages.push({role: 'tool', content: toolResults});
				}
				if (userParts.length > 0) {
					if (textChunks.length > 0) latestUserText = textChunks.join('\n');
					serializedMessages.push({role: 'user', content: userParts});
				}
			}
		} else if (msg.role === 'assistant') {
			if (typeof msg.content === 'string') {
				serializedMessages.push({
					role: 'assistant',
					content: [{type: 'text', text: msg.content}],
				});
			} else if (Array.isArray(msg.content)) {
				const parts = [];
				for (const block of msg.content) {
					if (!block || typeof block !== 'object') continue;
					if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
					if (block.type === 'text' && typeof block.text === 'string') {
						parts.push({type: 'text', text: block.text});
					} else if (block.type === 'tool_use') {
						const id = String(block.id ?? '');
						const name = String(block.name ?? '');
						if (id && name) toolNameById.set(id, name);
						parts.push({
							type: 'tool-call',
							toolCallId: id,
							toolName: name,
							args: block.input && typeof block.input === 'object' ? block.input : {},
						});
					}
				}
				serializedMessages.push({
					role: 'assistant',
					content: parts.length > 0 ? parts : [{type: 'text', text: ''}],
				});
			}
		}
	}

	const hostSystemText = normalizeSystemPromptText(system);
	let hostPromptIndex = -1;
	if (hostSystemText.length > 0) {
		hostPromptIndex = serializedMessages.length;
		serializedMessages.push({
			role: 'system',
			content: hostSystemText,
		});
	}

	const blobs = new Map();
	const blobIds = [];
	for (const entry of serializedMessages) {
		const bytes = textEncoder.encode(JSON.stringify(entry));
		const digest = new Uint8Array(createHash('sha256').update(bytes).digest());
		const hex = Buffer.from(digest).toString('hex');
		blobs.set(hex, bytes);
		blobIds.push(digest);
	}

	return {
		blobs,
		blobIds,
		serializedMessages,
		latestUserText,
		hostPromptIndex,
	};
}

export function measureRootPromptBlobBytes({system, messages = [], tools = [], modelId = ''} = {}) {
	const {blobs} = buildRootPromptMessagesJson({system, messages, tools, modelId});
	let totalBytes = 0;
	for (const bytes of blobs.values()) {
		totalBytes += bytes.byteLength;
	}
	return totalBytes;
}

export function resolveRequestedModel(modelId, effort, catalog, options = {}) {
	if (typeof modelId !== 'string' || !modelId.trim()) {
		throw Object.assign(new Error('Invalid request: "model" must be a non-empty string.'), {
			httpStatus: 400,
			errorType: 'invalid_request_error',
		});
	}

	const modelsMap =
		catalog && typeof catalog === 'object' && catalog.models && typeof catalog.models === 'object'
			? catalog.models
			: catalog && typeof catalog === 'object'
				? catalog
				: {};

	const entry = modelsMap[modelId];
	if (!entry || typeof entry !== 'object') {
		throw Object.assign(
			new Error(
				`Cursor model "${modelId}" is not available for this account; run /cursor models to refresh and select an available model.`,
			),
			{
				httpStatus: 400,
				errorType: 'invalid_request_error',
			},
		);
	}

	const reasoningEfforts = Array.isArray(entry.reasoningEfforts) ? entry.reasoningEfforts : [];
	const thinkingLevelMap =
		entry.thinkingLevelMap && typeof entry.thinkingLevelMap === 'object' ? entry.thinkingLevelMap : {};

	let resolvedEffort = null;
	if (effort !== undefined && effort !== null) {
		if (typeof effort !== 'string' || !effort.trim()) {
			throw Object.assign(new Error('Invalid request: "output_config.effort" must be a non-empty string.'), {
				httpStatus: 400,
				errorType: 'invalid_request_error',
			});
		}
		const explicitlyDisabled =
			Object.prototype.hasOwnProperty.call(thinkingLevelMap, effort) && thinkingLevelMap[effort] === null;
		if (!reasoningEfforts.includes(effort) || explicitlyDisabled) {
			const supported = reasoningEfforts.length > 0 ? reasoningEfforts.join(', ') : 'none';
			throw Object.assign(
				new Error(
					`Reasoning effort "${effort}" is not available for Cursor model "${modelId}" (supported: ${supported}); run /cursor models and choose an available model or effort.`,
				),
				{
					httpStatus: 400,
					errorType: 'invalid_request_error',
				},
			);
		}
		resolvedEffort = effort;
	}

	const variantId =
		resolvedEffort && typeof thinkingLevelMap[resolvedEffort] === 'string' && thinkingLevelMap[resolvedEffort].length > 0
			? thinkingLevelMap[resolvedEffort]
			: (entry.id ?? modelId);

	const parameters = [];
	const thinking = options?.thinking;
	const thinkingEnabled = Boolean(resolvedEffort) || thinking?.type === 'enabled' || thinking?.type === 'adaptive';

	if (resolvedEffort) {
		parameters.push(
			{id: 'thinking', value: 'true'},
			{id: 'effort', value: resolvedEffort},
			{id: 'reasoning', value: 'true'},
			{id: 'reasoning_effort', value: resolvedEffort},
		);
	} else if (thinking?.type === 'enabled' || thinking?.type === 'adaptive') {
		parameters.push({id: 'thinking', value: 'true'}, {id: 'reasoning', value: 'true'});
	} else if (thinking?.type === 'disabled') {
		parameters.push({id: 'thinking', value: 'false'});
	}

	if (thinking?.type === 'enabled' && Number.isInteger(thinking.budget_tokens) && thinking.budget_tokens > 0) {
		parameters.push({id: 'thinking_budget_tokens', value: String(thinking.budget_tokens)});
	}

	const requestedModel = {
		model_id: variantId,
		max_mode: Boolean(options?.maxMode),
		parameters,
	};

	const displayName = typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : (entry.id ?? modelId);
	const modelDetails = {
		model_id: variantId,
		display_model_id: entry.id ?? modelId,
		display_name: displayName,
		display_name_short: displayName,
		...(thinkingEnabled ? {thinking_details: {}} : {}),
	};

	return {
		modelEntry: entry,
		modelId: entry.id ?? modelId,
		wireModelId: variantId,
		effort: resolvedEffort,
		requestedModel,
		modelDetails,
	};
}

export function buildAgentRunRequest({
	conversationId = randomUUID(),
	requestedModel,
	modelDetails,
	rootPromptBlobIds = [],
	mcpTools = [],
	userMessageText = '',
	customSystemPrompt,
	conversationState,
	requestContext,
	resume = false,
} = {}) {
	const toolDefs = buildMcpToolDefinitions(mcpTools);
	const effectiveModelId = requestedModel?.model_id ?? modelDetails?.model_id ?? '';
	const resolvedModelDetails = modelDetails ?? {
		model_id: effectiveModelId,
		display_model_id: effectiveModelId,
		display_name: effectiveModelId,
		display_name_short: effectiveModelId,
	};
	const resolvedRequestContext = requestContext ?? {
		tools: toolDefs,
	};
	const resolvedConversationState = conversationState
		? {
				...conversationState,
				...(Array.isArray(conversationState.root_prompt_messages_json) &&
				conversationState.root_prompt_messages_json.length > 0
					? {}
					: rootPromptBlobIds.length > 0
						? {root_prompt_messages_json: rootPromptBlobIds}
						: {}),
			}
		: {
				root_prompt_messages_json: rootPromptBlobIds,
			};

	const action = resume
		? {
				resume_action: {
					request_context: resolvedRequestContext,
				},
			}
		: {
				user_message_action: {
					user_message: {
						text: String(userMessageText ?? ''),
						message_id: randomUUID(),
						mode: 0,
					},
					request_context: resolvedRequestContext,
				},
			};

	const req = {
		conversation_state: resolvedConversationState,
		action,
		model_details: resolvedModelDetails,
		requested_model: requestedModel,
		mcp_tools: {mcp_tools: toolDefs},
		conversation_id: conversationId,
	};

	if (typeof customSystemPrompt === 'string' && customSystemPrompt.length > 0) {
		req.custom_system_prompt = customSystemPrompt;
	}

	return req;
}

function findRawLengthDelimitedField(bytes, targetFieldNumber) {
	if (!(bytes instanceof Uint8Array)) return null;
	let pos = 0;
	const end = bytes.byteLength;
	while (pos < end) {
		let tag = 0;
		let shift = 0;
		let read = 0;
		while (pos < end && read < 10) {
			const b = bytes[pos++];
			tag |= (b & 0x7f) << shift;
			read += 1;
			if ((b & 0x80) === 0) break;
			shift += 7;
		}
		const fieldNum = tag >>> 3;
		const wireType = tag & 0x07;
		if (fieldNum === 0) return null;

		if (wireType === 0) {
			let vread = 0;
			while (pos < end && vread < 10) {
				const b = bytes[pos++];
				vread += 1;
				if ((b & 0x80) === 0) break;
			}
		} else if (wireType === 1) {
			pos += 8;
		} else if (wireType === 5) {
			pos += 4;
		} else if (wireType === 2) {
			let len = 0;
			let lshift = 0;
			let lread = 0;
			while (pos < end && lread < 10) {
				const b = bytes[pos++];
				len |= (b & 0x7f) << lshift;
				lread += 1;
				if ((b & 0x80) === 0) break;
				lshift += 7;
			}
			if (len < 0 || pos + len > end) return null;
			const slice = bytes.subarray(pos, pos + len);
			if (fieldNum === targetFieldNumber) return slice;
			pos += len;
		} else {
			return null;
		}
	}
	return null;
}

function extractThinkingSignatureFromRawFrame(agentServerBytes) {
	const iuBytes = findRawLengthDelimitedField(agentServerBytes, 1);
	if (!iuBytes) return null;
	const tcBytes = findRawLengthDelimitedField(iuBytes, 5) ?? findRawLengthDelimitedField(iuBytes, 4);
	if (!tcBytes) return null;
	const sigBytes = findRawLengthDelimitedField(tcBytes, 2);
	if (!sigBytes || sigBytes.byteLength === 0) return null;
	return textDecoder.decode(sigBytes);
}

export const DEFAULT_MAX_RECOVERY_RETRIES = 10;
export const DEFAULT_RECOVERY_BASE_DELAY_MS = 1_000;
export const DEFAULT_RECOVERY_MAX_DELAY_MS = 60_000;
export const DEFAULT_RECOVERY_JITTER_RATIO = 0.2;
export const DEFAULT_RECOVERY_JITTER_MS = 0;

function canRecoverAfterCheckpoint(err, latestCheckpoint, attempt, maxRetries, signal) {
	if (!latestCheckpoint || signal?.aborted || attempt >= maxRetries) return false;
	const classified = err instanceof CursorTransportError ? err : classifyH2Error(err);
	if (!classified.retryable) return false;
	if (
		classified.category === 'cancelled' ||
		classified.category === 'authentication' ||
		classified.category === 'malformed_protocol' ||
		classified.category === 'network_proxy' ||
		classified.category === 'context' ||
		classified.category === 'rate_limit'
	) {
		return false;
	}
	return true;
}

export function computeRecoveryDelayMs(
	attempt,
	{
		baseDelayMs = DEFAULT_RECOVERY_BASE_DELAY_MS,
		maxDelayMs = DEFAULT_RECOVERY_MAX_DELAY_MS,
		jitterMs = DEFAULT_RECOVERY_JITTER_MS,
		jitterRatio = DEFAULT_RECOVERY_JITTER_RATIO,
		random = Math.random,
	} = {},
) {
	const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
	const jitter =
		typeof jitterMs === 'number' && jitterMs > 0
			? Math.floor(random() * jitterMs)
			: typeof jitterRatio === 'number' && jitterRatio > 0
				? Math.floor(exp * jitterRatio * random())
				: 0;
	return Math.max(0, exp + jitter);
}

function materializeCommitted(state) {
	if (state.chunks.length > 0) {
		const joined = state.chunks.join('');
		state.materialized = state.materialized ? state.materialized + joined : joined;
		state.chunks.length = 0;
	}
	return state.materialized;
}

function appendCommitted(state, chunk) {
	if (!chunk) return;
	state.chunks.push(chunk);
	state.length += chunk.length;
}

function deduplicateDeltaText(chunk, state) {
	if (!chunk) return '';
	if (!state.replayActive) {
		appendCommitted(state, chunk);
		return chunk;
	}

	const committed = materializeCommitted(state);
	const remainingLen = state.length - state.replayPos;
	if (chunk.length <= remainingLen && committed.startsWith(chunk, state.replayPos)) {
		state.replayPos += chunk.length;
		if (state.replayPos >= state.length) {
			state.replayActive = false;
		}
		return '';
	}
	if (chunk.length > remainingLen && chunk.startsWith(committed.slice(state.replayPos))) {
		const novel = chunk.slice(remainingLen);
		state.replayPos = state.length;
		state.replayActive = false;
		appendCommitted(state, novel);
		return novel;
	}

	if (state.replayPos === 0 && state.checkpointLen > 0 && state.checkpointLen < state.length) {
		const tailLen = state.length - state.checkpointLen;
		if (chunk.length <= tailLen && committed.startsWith(chunk, state.checkpointLen)) {
			state.replayPos = state.checkpointLen + chunk.length;
			if (state.replayPos >= state.length) {
				state.replayActive = false;
			}
			return '';
		}
		if (chunk.length > tailLen && chunk.startsWith(committed.slice(state.checkpointLen))) {
			const novel = chunk.slice(tailLen);
			state.replayPos = state.length;
			state.replayActive = false;
			appendCommitted(state, novel);
			return novel;
		}
	}

	state.replayActive = false;
	appendCommitted(state, chunk);
	return chunk;
}

function computeExecDedupKey(exec) {
	if (!exec || typeof exec !== 'object') return null;
	if (exec.request_context_args !== undefined) return null;
	if (typeof exec.exec_id === 'string' && exec.exec_id.trim().length > 0) {
		return `exec_id:${exec.exec_id.trim()}`;
	}
	if (exec.id !== undefined && exec.id !== null) {
		const variantKey = Object.keys(exec).find((k) => k !== 'id' && k !== 'exec_id' && exec[k] !== undefined) ?? '';
		return `id:${exec.id}:${variantKey}`;
	}
	return null;
}

export function createStreamDeduplicator() {
	const textState = {chunks: [], length: 0, materialized: '', checkpointLen: 0, replayActive: false, replayPos: 0};
	const thinkingState = {chunks: [], length: 0, materialized: '', checkpointLen: 0, replayActive: false, replayPos: 0};
	const committedSignatures = new Set();
	const emittedToolKeys = new Set();
	let thinkingCompletedEmitted = false;
	let newThinkingSinceCompleted = false;

	return {
		markCheckpoint() {
			textState.checkpointLen = textState.length;
			thinkingState.checkpointLen = thinkingState.length;
		},

		beginRecoveryAttempt() {
			if (textState.length > 0) materializeCommitted(textState);
			if (thinkingState.length > 0) materializeCommitted(thinkingState);
			textState.replayActive = textState.length > 0;
			textState.replayPos = 0;
			thinkingState.replayActive = thinkingState.length > 0;
			thinkingState.replayPos = 0;
		},

		filterInteractionUpdate(update) {
			if (!update || typeof update !== 'object') return null;

			if (update.text_delta) {
				const rawChunk = typeof update.text_delta.text === 'string' ? update.text_delta.text : '';
				const novel = deduplicateDeltaText(rawChunk, textState);
				if (novel.length === 0) return null;
				return {...update, text_delta: {...update.text_delta, text: novel}};
			}

			if (update.thinking_delta) {
				const rawChunk = typeof update.thinking_delta.text === 'string' ? update.thinking_delta.text : '';
				const novel = deduplicateDeltaText(rawChunk, thinkingState);
				if (novel.length > 0) newThinkingSinceCompleted = true;

				const rawSig = typeof update.thinking_delta.signature === 'string' ? update.thinking_delta.signature : '';
				let novelSig = '';
				if (rawSig && !committedSignatures.has(rawSig)) {
					committedSignatures.add(rawSig);
					novelSig = rawSig;
				}
				if (novel.length === 0 && !novelSig) return null;
				const nextDelta = {...update.thinking_delta, text: novel};
				if (novelSig) nextDelta.signature = novelSig;
				else delete nextDelta.signature;
				return {...update, thinking_delta: nextDelta};
			}

			if (update.thinking_completed) {
				const rawSig = typeof update.thinking_completed.signature === 'string' ? update.thinking_completed.signature : '';
				let novelSig = '';
				if (rawSig && !committedSignatures.has(rawSig)) {
					committedSignatures.add(rawSig);
					novelSig = rawSig;
				}
				if (thinkingCompletedEmitted && !newThinkingSinceCompleted && !novelSig) {
					return null;
				}
				thinkingCompletedEmitted = true;
				newThinkingSinceCompleted = false;
				const nextCompleted = {...update.thinking_completed};
				if (novelSig) nextCompleted.signature = novelSig;
				else delete nextCompleted.signature;
				return {...update, thinking_completed: nextCompleted};
			}

			if (update.signature_delta && typeof update.signature_delta.signature === 'string') {
				const sig = update.signature_delta.signature;
				if (!sig || committedSignatures.has(sig)) return null;
				committedSignatures.add(sig);
				return update;
			}

			return update;
		},

		isDuplicateExec(exec) {
			const key = computeExecDedupKey(exec);
			if (!key) return false;
			if (emittedToolKeys.has(key)) return true;
			emittedToolKeys.add(key);
			return false;
		},

		getCommittedTextLength() {
			return textState.committed.length;
		},

		getCommittedThinkingLength() {
			return thinkingState.committed.length;
		},
	};
}

export async function runAgentStream({
	baseUrl = CURSOR_API_URL,
	accessToken,
	requestedModel,
	modelDetails,
	conversationId = randomUUID(),
	rootPromptBlobs = new Map(),
	rootPromptBlobIds = [],
	requestContextTools = [],
	userMessageText = '',
	customSystemPrompt,
	headers,
	signal,
	onInteractionUpdate,
	onCheckpoint,
	onExecServerMessage,
	onRecovery,
	connect = http2.connect,
	clientVersion = CURSOR_CLIENT_VERSION,
	requestId,
	maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
	maxRecoveryRetries = DEFAULT_MAX_RECOVERY_RETRIES,
	recoveryBaseDelayMs = DEFAULT_RECOVERY_BASE_DELAY_MS,
	recoveryMaxDelayMs = DEFAULT_RECOVERY_MAX_DELAY_MS,
	recoveryJitterMs = DEFAULT_RECOVERY_JITTER_MS,
	recoveryJitterRatio = DEFAULT_RECOVERY_JITTER_RATIO,
	sleep = defaultRetrySleep,
	random = Math.random,
} = {}) {
	const mcpToolDefs = buildMcpToolDefinitions(requestContextTools);
	const dedup = createStreamDeduplicator();

	let latestCheckpoint = null;
	let turnEnded = null;
	let endStream = null;
	let lastRequestId = requestId;
	let recoveryAttempt = 0;

	for (;;) {
		const isResume = recoveryAttempt > 0;
		const bidi = openBidiConnectStream({
			baseUrl,
			path: AGENT_RUN_PATH,
			accessToken,
			headers,
			signal,
			connect,
			clientVersion,
			requestId: isResume ? undefined : requestId,
			maxFrameBytes,
		});
		lastRequestId = bidi.requestId;

		try {
			const runRequest = buildAgentRunRequest({
				conversationId,
				requestedModel,
				modelDetails,
				rootPromptBlobIds,
				mcpTools: mcpToolDefs,
				userMessageText,
				customSystemPrompt,
				conversationState: isResume ? latestCheckpoint : undefined,
				resume: isResume,
			});
			await bidi.send('AgentClientMessage', {run_request: runRequest});

			for await (const ev of bidi) {
				if (ev.type === 'end_stream') {
					endStream = ev.data;
					break;
				}
				if (ev.type !== 'message') continue;

				let serverMsg;
				try {
					serverMsg = decodeMessage('AgentServerMessage', ev.payload);
				} catch (err) {
					throw classifyH2Error(err);
				}

				if (serverMsg.kv_server_message) {
					const kv = serverMsg.kv_server_message;
					if (kv.get_blob_args) {
						const blobId = kv.get_blob_args.blob_id;
						const hex = blobId instanceof Uint8Array ? Buffer.from(blobId).toString('hex') : '';
						const found = hex ? rootPromptBlobs.get(hex) : undefined;
						await bidi.send('AgentClientMessage', {
							kv_client_message: {
								id: kv.id,
								get_blob_result: found ? {blob_data: found} : {},
							},
						});
					} else if (kv.set_blob_args) {
						const blobId = kv.set_blob_args.blob_id;
						const blobData = kv.set_blob_args.blob_data;
						if (blobId instanceof Uint8Array && blobData instanceof Uint8Array) {
							rootPromptBlobs.set(Buffer.from(blobId).toString('hex'), blobData);
						}
						await bidi.send('AgentClientMessage', {
							kv_client_message: {
								id: kv.id,
								set_blob_result: {},
							},
						});
					}
					continue;
				}

				if (serverMsg.exec_server_message) {
					const exec = serverMsg.exec_server_message;
					if (exec.request_context_args !== undefined) {
						await bidi.send('AgentClientMessage', {
							exec_client_message: {
								id: exec.id,
								exec_id: exec.exec_id ?? '',
								request_context_result: {
									success: {
										request_context: {
											tools: mcpToolDefs,
										},
									},
								},
							},
						});
						await bidi.send('AgentClientMessage', {
							exec_client_control_message: {
								stream_close: {id: exec.id},
							},
						});
					} else if (!dedup.isDuplicateExec(exec) && typeof onExecServerMessage === 'function') {
						await onExecServerMessage(exec, bidi);
					}
					continue;
				}

				if (serverMsg.conversation_checkpoint_update) {
					latestCheckpoint = serverMsg.conversation_checkpoint_update;
					dedup.markCheckpoint();
					if (typeof onCheckpoint === 'function') {
						await onCheckpoint(latestCheckpoint);
					}
					continue;
				}

				if (serverMsg.interaction_update) {
					const update = serverMsg.interaction_update;
					if (update.thinking_completed || update.thinking_delta) {
						const sig = extractThinkingSignatureFromRawFrame(ev.payload);
						if (sig) {
							if (update.thinking_completed) {
								update.thinking_completed = {...update.thinking_completed, signature: sig};
							} else if (update.thinking_delta) {
								update.thinking_delta = {...update.thinking_delta, signature: sig};
							}
						}
					}
					if (update.turn_ended) {
						turnEnded = update.turn_ended;
					}
					const filtered = dedup.filterInteractionUpdate(update);
					if (filtered && typeof onInteractionUpdate === 'function') {
						await onInteractionUpdate(filtered);
					}
				}
			}

			if (!turnEnded && latestCheckpoint && !signal?.aborted) {
				throw new CursorTransportError(
					'Cursor stream ended cleanly before turn_ended after checkpoint',
					{
						category: 'transient',
						retryable: true,
						action: 'retry_with_backoff',
						code: 'clean_end',
					},
				);
			}

			return {
				conversationId,
				requestId: lastRequestId,
				latestCheckpoint,
				turnEnded,
				endStream,
				recoveryAttempts: recoveryAttempt,
			};
		} catch (err) {
			const classified = err instanceof CursorTransportError ? err : classifyH2Error(err);
			if (canRecoverAfterCheckpoint(classified, latestCheckpoint, recoveryAttempt, maxRecoveryRetries, signal)) {
				const delayMs = computeRecoveryDelayMs(recoveryAttempt, {
					baseDelayMs: recoveryBaseDelayMs,
					maxDelayMs: recoveryMaxDelayMs,
					jitterMs: recoveryJitterMs,
					jitterRatio: recoveryJitterRatio,
					random,
				});
				recoveryAttempt += 1;
				onRecovery?.({attempt: recoveryAttempt, checkpoint: latestCheckpoint, error: classified, delayMs});
				bidi.close();
				await sleep(delayMs, signal);
				dedup.beginRecoveryAttempt();
				continue;
			}
			throw classified;
		} finally {
			bidi.close();
		}
	}
}



export const CLIENT_HEARTBEAT_INTERVAL_MS = 5_000;
export const EXEC_HEARTBEAT_INTERVAL_MS = 3_000;
export const SILENCE_WATCHDOG_MS = 30_000;
export const TURN_END_DRAIN_TIMEOUT_MS = 5_000;

const DEFAULT_TIMERS = {
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (id) => clearTimeout(id),
	setInterval: (fn, ms) => setInterval(fn, ms),
	clearInterval: (id) => clearInterval(id),
};

export function armExecHeartbeat(
	sendHeartbeatFn,
	execMsgId,
	{intervalMs = EXEC_HEARTBEAT_INTERVAL_MS, timers = DEFAULT_TIMERS, onError, maxConsecutiveErrors = 3} = {},
) {
	let stopped = false;
	let timer = null;
	let consecutiveErrors = 0;

	const isFatalHeartbeatError = (err, count) => {
		if (count >= maxConsecutiveErrors) return true;
		if (!err || typeof err !== "object") return false;
		if (err.code === "stream_closed" || err.retryable === false) return true;
		if (
			err.category === "cancelled" ||
			err.category === "authentication" ||
			err.category === "malformed_protocol"
		) {
			return true;
		}
		return false;
	};

	const schedule = () => {
		if (stopped || intervalMs <= 0) return;
		timer = timers.setTimeout(async () => {
			timer = null;
			if (stopped) return;
			try {
				await sendHeartbeatFn(execMsgId);
				consecutiveErrors = 0;
			} catch (err) {
				if (stopped) return;
				consecutiveErrors += 1;
				const fatal = isFatalHeartbeatError(err, consecutiveErrors);
				onError?.(err, {execMsgId, consecutiveErrors, fatal});
				if (fatal) {
					stopped = true;
					return;
				}
			}
			if (!stopped) {
				schedule();
			}
		}, intervalMs);
		if (timer && typeof timer === "object" && typeof timer.unref === "function") {
			timer.unref();
		}
	};

	schedule();

	return function stopExecHeartbeat() {
		if (stopped) return;
		stopped = true;
		if (timer !== null) {
			timers.clearTimeout(timer);
			timer = null;
		}
	};
}

export function createSilenceWatchdog({
	timeoutMs = SILENCE_WATCHDOG_MS,
	onStall,
	timers = DEFAULT_TIMERS,
} = {}) {
	let active = false;
	let localWorkCount = 0;
	let timer = null;

	const clear = () => {
		if (timer !== null) {
			timers.clearTimeout(timer);
			timer = null;
		}
	};

	const arm = () => {
		clear();
		if (!active || localWorkCount > 0 || timeoutMs <= 0) return;
		timer = timers.setTimeout(() => {
			timer = null;
			if (active && localWorkCount === 0) {
				active = false;
				onStall?.();
			}
		}, timeoutMs);
		if (timer && typeof timer === "object" && typeof timer.unref === "function") {
			timer.unref();
		}
	};

	return {
		start() {
			active = true;
			arm();
		},
		reset() {
			if (active && localWorkCount === 0) arm();
		},
		beginLocalWork() {
			localWorkCount += 1;
			clear();
		},
		endLocalWork() {
			localWorkCount = Math.max(0, localWorkCount - 1);
			if (localWorkCount === 0 && active) {
				arm();
			}
		},
		getLocalWorkCount() {
			return localWorkCount;
		},
		stop() {
			active = false;
			clear();
		},
	};
}

export function estimateDecodedEventBytes(value, seen = new Set()) {
	if (value === null || value === undefined) return 4;
	const t = typeof value;
	if (t === "string") return Buffer.byteLength(value, "utf8");
	if (t === "number" || t === "boolean") return 8;
	if (t === "bigint") return 16;
	if (t === "symbol" || t === "function") return 8;
	if (Buffer.isBuffer(value)) return value.byteLength;
	if (value instanceof Uint8Array) return value.byteLength;
	if (ArrayBuffer.isView(value)) return value.byteLength;
	if (value instanceof ArrayBuffer) return value.byteLength;
	if (t !== "object") return 8;

	if (seen.has(value)) return 8;
	seen.add(value);

	if (Array.isArray(value)) {
		let total = 16;
		for (let i = 0; i < value.length; i += 1) {
			total += estimateDecodedEventBytes(value[i], seen);
		}
		return total;
	}
	if (value instanceof Map) {
		let total = 16;
		for (const [k, v] of value.entries()) {
			total += estimateDecodedEventBytes(k, seen) + estimateDecodedEventBytes(v, seen);
		}
		return total;
	}
	if (value instanceof Set) {
		let total = 16;
		for (const item of value.values()) {
			total += estimateDecodedEventBytes(item, seen);
		}
		return total;
	}
	let total = 16;
	const keys = Object.keys(value);
	for (let i = 0; i < keys.length; i += 1) {
		const key = keys[i];
		total += Buffer.byteLength(key, "utf8") + 8 + estimateDecodedEventBytes(value[key], seen);
	}
	return total;
}

export async function openAgentRunSession({
	baseUrl = CURSOR_API_URL,
	accessToken,
	requestedModel,
	modelDetails,
	conversationId = randomUUID(),
	rootPromptBlobs = new Map(),
	rootPromptBlobIds = [],
	requestContextTools = [],
	userMessageText = "",
	customSystemPrompt,
	headers,
	signal,
	connect = http2.connect,
	clientVersion = CURSOR_CLIENT_VERSION,
	requestId,
	maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
	maxQueueBytes = DEFAULT_MAX_QUEUE_BYTES,
	clientHeartbeatIntervalMs = CLIENT_HEARTBEAT_INTERVAL_MS,
	execHeartbeatIntervalMs = EXEC_HEARTBEAT_INTERVAL_MS,
	silenceWatchdogMs = SILENCE_WATCHDOG_MS,
	turnEndDrainTimeoutMs = TURN_END_DRAIN_TIMEOUT_MS,
	timers = DEFAULT_TIMERS,
	maxRecoveryRetries = DEFAULT_MAX_RECOVERY_RETRIES,
	recoveryBaseDelayMs = DEFAULT_RECOVERY_BASE_DELAY_MS,
	recoveryMaxDelayMs = DEFAULT_RECOVERY_MAX_DELAY_MS,
	recoveryJitterMs = DEFAULT_RECOVERY_JITTER_MS,
	recoveryJitterRatio = DEFAULT_RECOVERY_JITTER_RATIO,
	maxHeartbeatErrors = 3,
	onHeartbeatError,
	sleep = defaultRetrySleep,
	random = Math.random,
	onRecovery,
} = {}) {
	if (signal?.aborted) {
		throw classifyH2Error(Object.assign(new Error("Stream aborted"), {name: "AbortError"}));
	}

	const mcpToolDefs = buildMcpToolDefinitions(requestContextTools);
	const dedup = createStreamDeduplicator();
	const openStream = (reqIdOverride) =>
		openBidiConnectStream({
			baseUrl,
			path: AGENT_RUN_PATH,
			accessToken,
			headers,
			signal,
			connect,
			clientVersion,
			requestId: reqIdOverride,
			maxFrameBytes,
			maxQueueBytes,
		});

	const effectiveMaxQueueBytes =
		Number.isFinite(maxQueueBytes) && maxQueueBytes > 0 ? Math.floor(maxQueueBytes) : DEFAULT_MAX_QUEUE_BYTES;
	const sessionPauseHighWaterBytes = Math.max(1, Math.floor(effectiveMaxQueueBytes / 2));
	const sessionResumeLowWaterBytes = Math.floor(effectiveMaxQueueBytes / 4);

	let currentBidi = openStream(requestId);
	const eventQueue = createDeque();
	const eventWaiters = createDeque();
	let eventQueuedBytes = 0;
	let bidiPausedForBackpressure = false;
	const activeExecHeartbeats = new Map(); 
	const localWorkDrainWaiters = new Set();
	let closed = false;
	let done = false;
	let terminalError = null;
	let clientHbTimer = null;
	let clientHbConsecutiveErrors = 0;
	let turnEndDrainTimer = null;
	let latestCheckpoint = null;
	let turnEnded = null;
	let recoveryAttempt = 0;

	const dequeueSessionEvent = () => {
		const entry = eventQueue.shift();
		if (!entry) return undefined;
		eventQueuedBytes = Math.max(0, eventQueuedBytes - entry.bytes);
		if (bidiPausedForBackpressure && eventQueuedBytes < sessionResumeLowWaterBytes && !closed && !done) {
			bidiPausedForBackpressure = false;
			currentBidi.resume?.();
		}
		return entry.ev;
	};

	const clearSessionQueue = () => {
		while (eventQueue.length > 0) eventQueue.shift();
		eventQueuedBytes = 0;
	};

	const notify = () => {
		while (eventWaiters.length > 0) {
			if (eventQueue.length > 0) {
				eventWaiters.shift().resolve({value: dequeueSessionEvent(), done: false});
			} else if (terminalError) {
				const err = terminalError;
				eventWaiters.shift().reject(err);
			} else if (done) {
				eventWaiters.shift().resolve({value: undefined, done: true});
			} else {
				break;
			}
		}
	};

	const push = (ev) => {
		if (done || terminalError) return;
		if (eventWaiters.length > 0 && eventQueue.length === 0) {
			eventWaiters.shift().resolve({value: ev, done: false});
			return;
		}
		const bytes = estimateDecodedEventBytes(ev);
		if (eventQueuedBytes + bytes > effectiveMaxQueueBytes) {
			clearSessionQueue();
			failSession(
				new CursorTransportError(
					`Inbound agent session queue exceeded maxQueueBytes (${effectiveMaxQueueBytes})`,
					{
						category: 'capacity',
						retryable: false,
						action: 'retry_later_or_select_another_available_model',
						code: 'inbound_queue_overflow',
					},
				),
			);
			return;
		}
		eventQueuedBytes += bytes;
		eventQueue.push({ev, bytes});
		if (!bidiPausedForBackpressure && eventQueuedBytes >= sessionPauseHighWaterBytes) {
			bidiPausedForBackpressure = true;
			currentBidi.pause?.();
		}
		notify();
	};

	const wakeLocalWorkDrainWaiters = () => {
		for (const fn of [...localWorkDrainWaiters]) {
			localWorkDrainWaiters.delete(fn);
			fn();
		}
	};

	const waitForLocalWorkDrain = (timeoutMs) => {
		if (closed || done || watchdog.getLocalWorkCount() === 0 || timeoutMs <= 0) {
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			let settled = false;
			let drainTimer = null;
			const finish = () => {
				if (settled) return;
				settled = true;
				localWorkDrainWaiters.delete(finish);
				if (drainTimer !== null) {
					timers.clearTimeout(drainTimer);
					drainTimer = null;
				}
				resolve();
			};
			localWorkDrainWaiters.add(finish);
			drainTimer = timers.setTimeout(finish, timeoutMs);
			if (drainTimer && typeof drainTimer === "object" && typeof drainTimer.unref === "function") {
				drainTimer.unref();
			}
		});
	};

	const clearTurnEndDrainTimer = () => {
		if (turnEndDrainTimer !== null) {
			timers.clearTimeout(turnEndDrainTimer);
			turnEndDrainTimer = null;
		}
	};

	const onSignalAbort = () => {
		failSession(Object.assign(new Error("Stream aborted"), {name: "AbortError"}));
	};

	const stopAllExecHeartbeatHandles = () => {
		for (const record of activeExecHeartbeats.values()) {
			if (record.stopHandle) {
				const stopFn = record.stopHandle;
				record.stopHandle = null;
				try {
					stopFn();
				} catch (_err) {
					void _err;
				}
			}
		}
	};

	const armSingleExecHeartbeat = (record) => {
		if (closed || done) return;
		if (record.stopHandle) {
			try {
				record.stopHandle();
			} catch (_err) {
				void _err;
			}
			record.stopHandle = null;
		}
		const targetBidi = currentBidi;
		record.stopHandle = armExecHeartbeat(
			(id) =>
				targetBidi.send("AgentClientMessage", {
					exec_client_control_message: {heartbeat: {id}},
				}),
			record.execMsgId,
			{
				intervalMs: record.intervalMs,
				timers,
				maxConsecutiveErrors: record.maxConsecutiveErrors,
				onError: (err, meta) => {
					if (targetBidi !== currentBidi) return;
					const classified = err instanceof CursorTransportError ? err : classifyH2Error(err);
					record.onError?.(classified, meta);
					onHeartbeatError?.(classified, {kind: "exec", ...meta});
					if (meta?.fatal) {
						triggerHeartbeatFailure(classified);
					}
				},
			},
		);
	};

	const rearmAllExecHeartbeats = () => {
		if (closed || done) return;
		for (const record of activeExecHeartbeats.values()) {
			armSingleExecHeartbeat(record);
		}
	};

	const stopAllTimers = () => {
		watchdog.stop();
		clearTurnEndDrainTimer();
		wakeLocalWorkDrainWaiters();
		if (signal) {
			signal.removeEventListener("abort", onSignalAbort);
		}
		if (clientHbTimer !== null) {
			timers.clearTimeout(clientHbTimer);
			clientHbTimer = null;
		}
		stopAllExecHeartbeatHandles();
		activeExecHeartbeats.clear();
	};

	const failSession = (err) => {
		if (terminalError || done) return;
		terminalError = err instanceof CursorTransportError ? err : classifyH2Error(err);
		done = true;
		closed = true;
		stopAllTimers();
		currentBidi.close();
		notify();
	};

	const finishSession = () => {
		if (done) return;
		done = true;
		closed = true;
		stopAllTimers();
		currentBidi.close();
		notify();
	};

	const triggerHeartbeatFailure = (err) => {
		if (closed || done) return;
		const classified = err instanceof CursorTransportError ? err : classifyH2Error(err);
		if (canRecoverAfterCheckpoint(classified, latestCheckpoint, recoveryAttempt, maxRecoveryRetries, signal)) {
			currentBidi.fail(classified);
		} else {
			failSession(classified);
		}
	};

	const watchdog = createSilenceWatchdog({
		timeoutMs: silenceWatchdogMs,
		timers,
		onStall: () => {
			if (closed || done || watchdog.getLocalWorkCount() > 0) return;
			const stallErr = new CursorTransportError(
				`Cursor stream stalled after ${silenceWatchdogMs}ms of inbound silence`,
				{
					category: "transient",
					retryable: true,
					action: "retry_with_backoff",
					code: "stream_stalled",
				},
			);
			if (canRecoverAfterCheckpoint(stallErr, latestCheckpoint, recoveryAttempt, maxRecoveryRetries, signal)) {
				currentBidi.fail(stallErr);
			} else {
				failSession(stallErr);
			}
		},
	});

	const scheduleClientHeartbeat = () => {
		if (closed || done || turnEnded || clientHeartbeatIntervalMs <= 0) return;
		if (clientHbTimer !== null) {
			timers.clearTimeout(clientHbTimer);
			clientHbTimer = null;
		}
		clientHbTimer = timers.setTimeout(async () => {
			clientHbTimer = null;
			if (closed || done || turnEnded) return;
			try {
				await currentBidi.send("AgentClientMessage", {client_heartbeat: {}});
				clientHbConsecutiveErrors = 0;
			} catch (err) {
				if (closed || done || turnEnded) return;
				clientHbConsecutiveErrors += 1;
				const classified = err instanceof CursorTransportError ? err : classifyH2Error(err);
				const fatal =
					classified.code === "stream_closed" ||
					classified.retryable === false ||
					clientHbConsecutiveErrors >= maxHeartbeatErrors;
				onHeartbeatError?.(classified, {
					kind: "client",
					consecutiveErrors: clientHbConsecutiveErrors,
					fatal,
				});
				if (fatal) {
					triggerHeartbeatFailure(classified);
					return;
				}
			}
			if (!closed && !done) {
				scheduleClientHeartbeat();
			}
		}, clientHeartbeatIntervalMs);
		if (clientHbTimer && typeof clientHbTimer === "object" && typeof clientHbTimer.unref === "function") {
			clientHbTimer.unref();
		}
	};

	if (signal) {
		signal.addEventListener("abort", onSignalAbort, {once: true});
	}

	const runRequest = buildAgentRunRequest({
		conversationId,
		requestedModel,
		modelDetails,
		rootPromptBlobIds,
		mcpTools: mcpToolDefs,
		userMessageText,
		customSystemPrompt,
	});

	try {
		await currentBidi.send("AgentClientMessage", {run_request: runRequest});
	} catch (err) {
		failSession(err);
		throw terminalError;
	}

	watchdog.start();
	scheduleClientHeartbeat();

	(async () => {
		for (;;) {
			const activeBidi = currentBidi;
			try {
				for await (const ev of activeBidi) {
					if (closed || done) break;
					if (ev.type === "end_stream") {
						if (!turnEnded && latestCheckpoint && !signal?.aborted) {
							throw new CursorTransportError(
								"Cursor stream ended cleanly before turn_ended after checkpoint",
								{
									category: "transient",
									retryable: true,
									action: "retry_with_backoff",
									code: "clean_end",
								},
							);
						}
						clearTurnEndDrainTimer();
						if (turnEnded && watchdog.getLocalWorkCount() > 0 && turnEndDrainTimeoutMs > 0) {
							await waitForLocalWorkDrain(turnEndDrainTimeoutMs);
							if (closed || done) return;
						}
						push({type: "end_stream", data: ev.data});
						finishSession();
						return;
					}
					if (ev.type !== "message") continue;

					watchdog.reset();

					let serverMsg;
					try {
						serverMsg = decodeMessage("AgentServerMessage", ev.payload);
					} catch (err) {
						failSession(err);
						return;
					}

					if (serverMsg.kv_server_message) {
						const kv = serverMsg.kv_server_message;
						if (kv.get_blob_args) {
							const blobId = kv.get_blob_args.blob_id;
							const hex = blobId instanceof Uint8Array ? Buffer.from(blobId).toString("hex") : "";
							const found = hex ? rootPromptBlobs.get(hex) : undefined;
							await activeBidi.send("AgentClientMessage", {
								kv_client_message: {
									id: kv.id,
									get_blob_result: found ? {blob_data: found} : {},
								},
							});
						} else if (kv.set_blob_args) {
							const blobId = kv.set_blob_args.blob_id;
							const blobData = kv.set_blob_args.blob_data;
							if (blobId instanceof Uint8Array && blobData instanceof Uint8Array) {
								rootPromptBlobs.set(Buffer.from(blobId).toString("hex"), blobData);
							}
							await activeBidi.send("AgentClientMessage", {
								kv_client_message: {
									id: kv.id,
									set_blob_result: {},
								},
							});
						}
						continue;
					}

					if (serverMsg.conversation_checkpoint_update) {
						latestCheckpoint = serverMsg.conversation_checkpoint_update;
						dedup.markCheckpoint();
						push({type: "checkpoint", checkpoint: latestCheckpoint});
						continue;
					}

					if (serverMsg.exec_server_message) {
						const exec = serverMsg.exec_server_message;
						if (!dedup.isDuplicateExec(exec)) {
							push({type: "exec_server_message", exec});
						}
						continue;
					}

					if (serverMsg.exec_server_control_message) {
						push({type: "exec_server_control_message", control: serverMsg.exec_server_control_message});
						continue;
					}

					if (serverMsg.interaction_update) {
						const update = serverMsg.interaction_update;
						if (update.thinking_completed || update.thinking_delta) {
							const sig = extractThinkingSignatureFromRawFrame(ev.payload);
							if (sig) {
								if (update.thinking_completed) {
									update.thinking_completed = {...update.thinking_completed, signature: sig};
								} else if (update.thinking_delta) {
									update.thinking_delta = {...update.thinking_delta, signature: sig};
								}
							}
						}
						if (update.turn_ended) {
							turnEnded = update.turn_ended;
							if (clientHbTimer !== null) {
								timers.clearTimeout(clientHbTimer);
								clientHbTimer = null;
							}
							if (turnEndDrainTimeoutMs > 0 && turnEndDrainTimer === null) {
								turnEndDrainTimer = timers.setTimeout(() => {
									turnEndDrainTimer = null;
									if (!closed && !done) {
										finishSession();
									}
								}, turnEndDrainTimeoutMs);
								if (
									turnEndDrainTimer &&
									typeof turnEndDrainTimer === "object" &&
									typeof turnEndDrainTimer.unref === "function"
								) {
									turnEndDrainTimer.unref();
								}
							}
						}
						const filtered = dedup.filterInteractionUpdate(update);
						if (filtered) {
							push({type: "interaction_update", update: filtered});
						}
					}
				}
				if (!closed && !done && !turnEnded && latestCheckpoint && !signal?.aborted) {
					throw new CursorTransportError(
						"Cursor stream ended cleanly before turn_ended after checkpoint",
						{
							category: "transient",
							retryable: true,
							action: "retry_with_backoff",
							code: "clean_end",
						},
					);
				}
				clearTurnEndDrainTimer();
				if (!closed && !done && turnEnded && watchdog.getLocalWorkCount() > 0 && turnEndDrainTimeoutMs > 0) {
					await waitForLocalWorkDrain(turnEndDrainTimeoutMs);
					if (closed || done) return;
				}
				finishSession();
				return;
			} catch (err) {
				const classified = err instanceof CursorTransportError ? err : classifyH2Error(err);
				if (
					!closed &&
					!done &&
					canRecoverAfterCheckpoint(classified, latestCheckpoint, recoveryAttempt, maxRecoveryRetries, signal)
				) {
					const delayMs = computeRecoveryDelayMs(recoveryAttempt, {
						baseDelayMs: recoveryBaseDelayMs,
						maxDelayMs: recoveryMaxDelayMs,
						jitterMs: recoveryJitterMs,
						jitterRatio: recoveryJitterRatio,
						random,
					});
					recoveryAttempt += 1;
					onRecovery?.({attempt: recoveryAttempt, checkpoint: latestCheckpoint, error: classified, delayMs});
					watchdog.stop();
					if (clientHbTimer !== null) {
						timers.clearTimeout(clientHbTimer);
						clientHbTimer = null;
					}
					stopAllExecHeartbeatHandles();
					activeBidi.close();
					try {
						await sleep(delayMs, signal);
						if (closed || done || signal?.aborted) return;
						dedup.beginRecoveryAttempt();
						const resumedBidi = openStream(undefined);
						currentBidi = resumedBidi;
						if (bidiPausedForBackpressure) {
							resumedBidi.pause?.();
						}
						const resumeReq = buildAgentRunRequest({
							conversationId,
							requestedModel,
							modelDetails,
							rootPromptBlobIds,
							mcpTools: mcpToolDefs,
							userMessageText,
							customSystemPrompt,
							conversationState: latestCheckpoint,
							resume: true,
						});
						await resumedBidi.send("AgentClientMessage", {run_request: resumeReq});
						clientHbConsecutiveErrors = 0;
						watchdog.start();
						scheduleClientHeartbeat();
						rearmAllExecHeartbeats();
						continue;
					} catch (resumeErr) {
						failSession(resumeErr);
						return;
					}
				}
				failSession(classified);
				return;
			}
		}
	})();

	return {
		conversationId,
		get requestId() {
			return currentBidi.requestId;
		},
		mcpToolDefs,
		get latestCheckpoint() {
			return latestCheckpoint;
		},
		get turnEnded() {
			return turnEnded;
		},
		get recoveryAttempts() {
			return recoveryAttempt;
		},
		isClosed() {
			return closed || done;
		},
		send(typeNameOrBytes, msg) {
			return currentBidi.send(typeNameOrBytes, msg);
		},
		sendAgentClientMessage(msg) {
			return currentBidi.send("AgentClientMessage", msg);
		},
		sendExecClientMessage(execClientMessage) {
			return currentBidi.send("AgentClientMessage", {exec_client_message: execClientMessage});
		},
		sendExecStreamClose(execMsgId) {
			return currentBidi.send("AgentClientMessage", {
				exec_client_control_message: {stream_close: {id: execMsgId}},
			});
		},
		sendExecThrow(execMsgId, error, errorCode = "exec_variant_unsupported") {
			return currentBidi.send("AgentClientMessage", {
				exec_client_control_message: {
					throw: {id: execMsgId, error: String(error), error_code: errorCode},
				},
			});
		},
		armExecHeartbeat(execMsgId, opts = {}) {
			const existing = activeExecHeartbeats.get(execMsgId);
			if (existing?.stopHandle) {
				try {
					existing.stopHandle();
				} catch (_err) {
					void _err;
				}
			}
			const record = {
				execMsgId,
				execId: opts.execId ?? "",
				intervalMs: opts.intervalMs ?? execHeartbeatIntervalMs,
				maxConsecutiveErrors: opts.maxConsecutiveErrors ?? maxHeartbeatErrors,
				onError: opts.onError,
				stopHandle: null,
			};
			activeExecHeartbeats.set(execMsgId, record);
			armSingleExecHeartbeat(record);
			return () => {
				if (activeExecHeartbeats.get(execMsgId) === record) {
					activeExecHeartbeats.delete(execMsgId);
				}
				if (record.stopHandle) {
					const stopFn = record.stopHandle;
					record.stopHandle = null;
					stopFn();
				}
			};
		},
		end() {
			return currentBidi.end();
		},
		beginLocalWork() {
			watchdog.beginLocalWork();
		},
		endLocalWork() {
			watchdog.endLocalWork();
			if (watchdog.getLocalWorkCount() === 0) {
				wakeLocalWorkDrainWaiters();
			}
		},
		async trackLocalWork(fn) {
			watchdog.beginLocalWork();
			try {
				return await fn();
			} finally {
				watchdog.endLocalWork();
				if (watchdog.getLocalWorkCount() === 0) {
					wakeLocalWorkDrainWaiters();
				}
			}
		},
		getLocalWorkCount() {
			return watchdog.getLocalWorkCount();
		},
		close() {
			finishSession();
		},
		abort(reason = "Stream aborted") {
			failSession(Object.assign(new Error(reason), {name: "AbortError"}));
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					if (eventQueue.length > 0) {
						return Promise.resolve({value: dequeueSessionEvent(), done: false});
					}
					if (terminalError) {
						return Promise.reject(terminalError);
					}
					if (done) {
						return Promise.resolve({value: undefined, done: true});
					}
					return new Promise((resolve, reject) => {
						eventWaiters.push({resolve, reject});
					});
				},
				return() {
					finishSession();
					return Promise.resolve({value: undefined, done: true});
				},
			};
		},
	};
}
