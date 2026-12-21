
import {randomBytes} from 'node:crypto';
import http from 'node:http';
import {
	DEFAULT_IDLE_TIMEOUT_MS,
	StateSecurityError,
	StateValidationError,
	isValidLocalSecret,
	readContextLimitsState,
	redactSecrets,
	verifyLocalSecret,
} from './state.mjs';
import {CursorAuthError} from './auth.mjs';
import {recordObservedContextLimit} from './catalog.mjs';
import {
	CURSOR_API_URL,
	CursorTransportError,
	buildMcpToolDefinitions,
	buildRootPromptMessagesJson,
	measureRootPromptBlobBytes,
	openAgentRunSession,
	resolveRequestedModel,
} from './connect.mjs';
import {
	buildCancellationFrames,
	buildInBandExecResponse,
	createStreamToolBridge,
} from './tool-bridge.mjs';
import {ProviderOwnershipError} from './providers-json.mjs';
import {normalizeTurnUsage, toAnthropicUsage} from './usage.mjs';
import {admitCursorHistory} from './history.mjs';
import {createConversationRotationStore, isZeroTokenResourceExhausted} from './rotation.mjs';
import {createConversationBlobStore} from './kv-store.mjs';

const DEFAULT_MAX_CONTROL_BODY_BYTES = 1024 * 1024; 
const DEFAULT_MAX_INFERENCE_BODY_BYTES = 32 * 1024 * 1024; 
const MODELS_REFRESH_PROBE_TIMEOUT_MS = 4_500;
const DEFAULT_EVENT_CACHE_TTL_MS = 5 * 60 * 1000; 
const DEFAULT_ORPHAN_TTL_MS = 30 * 60 * 1000; 
const DEFAULT_SUSPENDED_INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000; 
const DEFAULT_ABORT_WRITE_TIMEOUT_MS = 250;
const DEFAULT_MAX_PENDING_EVENT_BYTES = 4 * 1024 * 1024; 
const MAX_CONTROL_EVENT_CACHE_ENTRIES = 2048;
const MAX_SHELL_UPDATE_CHUNK_BYTES = 16 * 1024;

export function truncateUtf8Bytes(text, maxBytes) {
	const str = typeof text === 'string' ? text : String(text ?? '');
	if (!Number.isInteger(maxBytes) || maxBytes <= 0) return '';
	const buf = Buffer.from(str, 'utf8');
	if (buf.length <= maxBytes) return str;
	let end = maxBytes;
	if ((buf[end] & 0xc0) === 0x80) {
		end -= 1;
		while (end > 0 && (buf[end] & 0xc0) === 0x80) {
			end -= 1;
		}
	}
	return buf.subarray(0, end).toString('utf8');
}

function createBoundedEventDeque(maxBytes = DEFAULT_MAX_PENDING_EVENT_BYTES) {
	const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_PENDING_EVENT_BYTES;
	let items = [];
	let head = 0;
	let totalBytes = 0;

	return {
		get length() {
			return items.length - head;
		},
		get totalBytes() {
			return totalBytes;
		},
		get maxBytes() {
			return limit;
		},
		push(update) {
			const bytes = Buffer.byteLength(JSON.stringify(update), 'utf8');
			if (totalBytes + bytes > limit) {
				return false;
			}
			items.push({update, bytes});
			totalBytes += bytes;
			return true;
		},
		shift() {
			if (head >= items.length) return undefined;
			const entry = items[head];
			items[head] = undefined;
			head += 1;
			totalBytes = Math.max(0, totalBytes - entry.bytes);
			if (head === items.length) {
				items = [];
				head = 0;
			} else if (head >= 64 && head * 2 >= items.length) {
				items = items.slice(head);
				head = 0;
			}
			return entry.update;
		},
		clear() {
			items = [];
			head = 0;
			totalBytes = 0;
		},
	};
}

function isVisibleInteractionUpdate(update) {
	if (!update || typeof update !== 'object') return false;
	if (update.thinking_delta) {
		const hasText = typeof update.thinking_delta.text === 'string' && update.thinking_delta.text.length > 0;
		const hasSig = typeof update.thinking_delta.signature === 'string' && update.thinking_delta.signature.length > 0;
		return hasText || hasSig;
	}
	if (update.thinking_completed) return true;
	if (update.signature_delta) {
		return typeof update.signature_delta.signature === 'string' && update.signature_delta.signature.length > 0;
	}
	if (update.text_delta) {
		return typeof update.text_delta.text === 'string' && update.text_delta.text.length > 0;
	}
	return false;
}

function isValidHostHeader(rawHost, expectedPort) {
	if (typeof rawHost !== 'string' || rawHost.length === 0) return false;
	const expectedPortStr = String(expectedPort);
	if (rawHost === `127.0.0.1:${expectedPortStr}`) return true;
	const lower = rawHost.toLowerCase();
	if (lower === `localhost:${expectedPortStr}`) return true;
	return false;
}

function extractPresentedCredentials(headers) {
	const out = [];
	const apiKey = headers['x-api-key'];
	if (apiKey !== undefined) {
		if (Array.isArray(apiKey) || typeof apiKey !== 'string') return null;
		out.push(apiKey);
	}
	const auth = headers.authorization;
	if (auth !== undefined) {
		if (Array.isArray(auth) || typeof auth !== 'string') return null;
		if (!auth.startsWith('Bearer ')) return null;
		out.push(auth.slice(7));
	}
	return out;
}

function authenticateRequest(req, expectedSecret) {
	const presented = extractPresentedCredentials(req.headers);
	if (!presented || presented.length === 0) return false;
	for (const candidate of presented) {
		if (!verifyLocalSecret(candidate, expectedSecret)) {
			return false;
		}
	}
	if (presented.length === 2 && !verifyLocalSecret(presented[0], presented[1])) {
		return false;
	}
	return true;
}

function sendJson(res, status, payload, secretsToRedact = []) {
	if (res.writableEnded) return;
	let body = JSON.stringify(payload);
	if (secretsToRedact.length > 0) {
		body = redactSecrets(body, secretsToRedact);
	}
	res.statusCode = status;
	res.setHeader('content-type', 'application/json; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	res.end(body);
}

function sendError(res, status, type, message, secretsToRedact = []) {
	sendJson(
		res,
		status,
		{
			type: 'error',
			error: {
				type,
				message: redactSecrets(message, secretsToRedact),
			},
		},
		secretsToRedact,
	);
}

function readJsonBody(req, maxBytes) {
	return new Promise((resolve, reject) => {
		const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
		const mediaType = contentType.split(';')[0].trim();
		if (mediaType !== 'application/json') {
			reject(Object.assign(new Error('Content-Type must be application/json'), {httpStatus: 415, errorType: 'unsupported_media_type'}));
			return;
		}

		const chunks = [];
		let total = 0;
		let aborted = false;

		req.on('data', (chunk) => {
			if (aborted) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			total += buf.length;
			if (total > maxBytes) {
				aborted = true;
				reject(Object.assign(new Error(`Request body exceeds ${maxBytes} bytes`), {httpStatus: 413, errorType: 'payload_too_large'}));
				req.resume();
				return;
			}
			chunks.push(buf);
		});

		req.on('end', () => {
			if (aborted) return;
			const text = Buffer.concat(chunks).toString('utf8');
			let parsed;
			try {
				parsed = JSON.parse(text);
			} catch {
				reject(Object.assign(new Error('Request body contains invalid JSON'), {httpStatus: 400, errorType: 'invalid_request_error'}));
				return;
			}
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				reject(Object.assign(new Error('Request body must be a JSON object'), {httpStatus: 400, errorType: 'invalid_request_error'}));
				return;
			}
			resolve(parsed);
		});

		req.on('error', (err) => {
			if (!aborted) reject(err);
		});
	});
}

function mapErrorToHttp(err) {
	if (typeof err?.httpStatus === 'number') {
		return {status: err.httpStatus, type: err.errorType ?? 'invalid_request_error', message: err.message};
	}
	if (err instanceof StateSecurityError) {
		return {status: 500, type: 'security_error', message: err.message};
	}
	if (err instanceof StateValidationError) {
		return {status: 400, type: 'invalid_request_error', message: err.message};
	}
	if (err instanceof ProviderOwnershipError) {
		return {status: 409, type: 'registration_conflict', message: err.message};
	}
	if (err instanceof CursorAuthError) {
		const status =
			typeof err.status === 'number' && err.status >= 400 && err.status < 600
				? err.status
				: err.category === 'rate_limit'
					? 429
					: err.category === 'transient'
						? 502
						: 401;
		return {status, type: err.category === 'authentication' ? 'authentication_error' : err.category, message: err.message};
	}
	if (err instanceof CursorTransportError) {
		if (err.code === 'conversation_poisoned') {
			return {status: 500, type: 'api_error', message: err.message};
		}
		if (err.code === 'deadline_exceeded') {
			return {status: 504, type: 'timeout_error', message: err.message};
		}
		if (err.category === 'authentication') {
			return {status: 401, type: 'authentication_error', message: err.message};
		}
		if (err.category === 'rate_limit') {
			return {status: 429, type: 'rate_limit_error', message: err.message};
		}
		if (err.category === 'capacity') {
			return {status: 529, type: 'overloaded_error', message: err.message};
		}
		if (err.category === 'network_proxy') {
			return {status: 502, type: 'api_error', message: err.message};
		}
		if (err.category === 'context') {
			return {status: 400, type: 'invalid_request_error', message: err.message};
		}
		if (err.category === 'malformed_protocol') {
			return {status: 400, type: 'invalid_request_error', message: err.message};
		}
		return {status: 502, type: 'api_error', message: err.message};
	}
	return {status: 500, type: 'api_error', message: err?.message ?? 'Internal server error'};
}

function invalidRequest(message) {
	return Object.assign(new Error(message), {httpStatus: 400, errorType: 'invalid_request_error'});
}

function validateAnthropicMessagesRequest(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw invalidRequest('Request body must be a JSON object');
	}
	if (typeof body.model !== 'string' || !body.model.trim()) {
		throw invalidRequest('Field "model" must be a non-empty string');
	}
	if (body.max_tokens !== undefined && (!Number.isInteger(body.max_tokens) || body.max_tokens <= 0)) {
		throw invalidRequest('Field "max_tokens" must be a positive integer');
	}
	if (body.stream !== undefined && typeof body.stream !== 'boolean') {
		throw invalidRequest('Field "stream" must be a boolean');
	}
	if (body.temperature !== undefined && (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 1)) {
		throw invalidRequest('Field "temperature" must be a finite number between 0 and 1');
	}
	if (body.system !== undefined && typeof body.system !== 'string') {
		if (!Array.isArray(body.system)) {
			throw invalidRequest('Field "system" must be a string or an array of text blocks');
		}
		for (const block of body.system) {
			if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
				throw invalidRequest('Each "system" block must be { "type": "text", "text": string }');
			}
		}
	}
	if (!Array.isArray(body.messages) || body.messages.length === 0) {
		throw invalidRequest('Field "messages" must be a non-empty array');
	}
	for (const msg of body.messages) {
		if (!msg || typeof msg !== 'object' || (msg.role !== 'user' && msg.role !== 'assistant')) {
			throw invalidRequest('Each message must have role "user" or "assistant"');
		}
		if (typeof msg.content === 'string') continue;
		if (!Array.isArray(msg.content)) {
			throw invalidRequest('Message "content" must be a string or an array of content blocks');
		}
		for (const block of msg.content) {
			if (!block || typeof block !== 'object' || typeof block.type !== 'string') {
				throw invalidRequest('Each content block must be an object with a string "type"');
			}
			switch (block.type) {
				case 'text':
					if (typeof block.text !== 'string') {
						throw invalidRequest('Text block requires string "text"');
					}
					break;
				case 'image':
					if (msg.role !== 'user' || !block.source || typeof block.source !== 'object') {
						throw invalidRequest('Image block is only allowed in user messages and requires "source"');
					}
					break;
				case 'thinking':
					if (msg.role !== 'assistant' || typeof block.thinking !== 'string') {
						throw invalidRequest('Thinking block is only allowed in assistant messages and requires string "thinking"');
					}
					break;
				case 'redacted_thinking':
					if (msg.role !== 'assistant' || typeof block.data !== 'string') {
						throw invalidRequest('Redacted thinking block is only allowed in assistant messages and requires string "data"');
					}
					break;
				case 'tool_use':
					if (
						msg.role !== 'assistant' ||
						typeof block.id !== 'string' ||
						!block.id ||
						typeof block.name !== 'string' ||
						!block.name ||
						!block.input ||
						typeof block.input !== 'object'
					) {
						throw invalidRequest('Tool-use block is only allowed in assistant messages with id, name, and object input');
					}
					break;
				case 'tool_result':
					if (
						msg.role !== 'user' ||
						typeof block.tool_use_id !== 'string' ||
						!block.tool_use_id ||
						block.content === undefined
					) {
						throw invalidRequest('Tool-result block is only allowed in user messages with tool_use_id and content');
					}
					break;
				default:
					throw invalidRequest(`Unsupported content block type "${block.type}"`);
			}
		}
	}
	if (body.tools !== undefined) {
		if (!Array.isArray(body.tools)) {
			throw invalidRequest('Field "tools" must be an array');
		}
		for (const tool of body.tools) {
			if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.trim()) {
				throw invalidRequest('Each tool must have a non-empty string "name"');
			}
			if (tool.input_schema !== undefined && (!tool.input_schema || typeof tool.input_schema !== 'object' || Array.isArray(tool.input_schema))) {
				throw invalidRequest(`Tool "${tool.name}" must have an object "input_schema"`);
			}
		}
	}
	if (body.output_config !== undefined) {
		if (!body.output_config || typeof body.output_config !== 'object' || Array.isArray(body.output_config)) {
			throw invalidRequest('Field "output_config" must be an object');
		}
		if (body.output_config.effort !== undefined && (typeof body.output_config.effort !== 'string' || !body.output_config.effort.trim())) {
			throw invalidRequest('Field "output_config.effort" must be a non-empty string');
		}
	}
	if (body.thinking !== undefined) {
		if (!body.thinking || typeof body.thinking !== 'object' || Array.isArray(body.thinking)) {
			throw invalidRequest('Field "thinking" must be an object');
		}
		const t = body.thinking.type;
		if (t !== 'disabled' && t !== 'enabled' && t !== 'adaptive') {
			throw invalidRequest('Field "thinking.type" must be "disabled", "enabled", or "adaptive"');
		}
		if (t === 'enabled' && body.thinking.budget_tokens !== undefined) {
			if (!Number.isInteger(body.thinking.budget_tokens) || body.thinking.budget_tokens <= 0) {
				throw invalidRequest('Field "thinking.budget_tokens" must be a positive integer');
			}
		}
	}
}

function computeTurnUsageResult(turnEnded, liveUsed = 0, partialOutputTokens = 0) {
	const raw =
		turnEnded ??
		(partialOutputTokens > 0
			? {input_tokens: 0, output_tokens: partialOutputTokens}
			: null);
	return normalizeTurnUsage({raw, liveUsed});
}

function computeAnthropicUsage(turnEnded, liveUsed = 0, partialOutputTokens = 0) {
	return toAnthropicUsage(computeTurnUsageResult(turnEnded, liveUsed, partialOutputTokens));
}

function resolveBaseConversationKey(req, body, fallbackKey) {
	const convHeader = typeof req.headers['x-conversation-id'] === 'string' ? req.headers['x-conversation-id'].trim() : '';
	if (convHeader) return convHeader;
	const metaConv = typeof body?.metadata?.conversation_id === 'string' ? body.metadata.conversation_id.trim() : '';
	if (metaConv) return metaConv;
	const metaSess = typeof body?.metadata?.session_id === 'string' ? body.metadata.session_id.trim() : '';
	if (metaSess) return metaSess;
	const sessHeader = typeof req.headers['x-session-id'] === 'string' ? req.headers['x-session-id'].trim() : '';
	if (sessHeader) return sessHeader;
	return fallbackKey;
}

function validateControlEvent(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw invalidRequest('Control event body must be a JSON object');
	}
	const type = body.type;
	switch (type) {
		case 'tool_errored':
			if (typeof body.toolCallId !== 'string' || !body.toolCallId.trim()) {
				throw invalidRequest('tool_errored requires non-empty string "toolCallId"');
			}
			if (typeof body.toolName !== 'string' || !body.toolName.trim()) {
				throw invalidRequest('tool_errored requires non-empty string "toolName"');
			}
			if (typeof body.message !== 'string') {
				throw invalidRequest('tool_errored requires string "message"');
			}
			return {
				type,
				toolCallId: body.toolCallId.trim(),
				toolName: body.toolName.trim(),
				message: body.message,
			};

		case 'tool_hook_blocked':
			if (typeof body.toolCallId !== 'string' || !body.toolCallId.trim()) {
				throw invalidRequest('tool_hook_blocked requires non-empty string "toolCallId"');
			}
			if (typeof body.toolName !== 'string' || !body.toolName.trim()) {
				throw invalidRequest('tool_hook_blocked requires non-empty string "toolName"');
			}
			if (typeof body.reason !== 'string') {
				throw invalidRequest('tool_hook_blocked requires string "reason"');
			}
			return {
				type,
				toolCallId: body.toolCallId.trim(),
				toolName: body.toolName.trim(),
				reason: body.reason,
			};

		case 'tool_denied':
			if (typeof body.toolCallId !== 'string' || !body.toolCallId.trim()) {
				throw invalidRequest('tool_denied requires non-empty string "toolCallId"');
			}
			if (typeof body.toolName !== 'string' || !body.toolName.trim()) {
				throw invalidRequest('tool_denied requires non-empty string "toolName"');
			}
			if (typeof body.redirected !== 'boolean') {
				throw invalidRequest('tool_denied requires boolean "redirected"');
			}
			if (body.reason !== undefined && typeof body.reason !== 'string') {
				throw invalidRequest('tool_denied optional "reason" must be a string');
			}
			return {
				type,
				toolCallId: body.toolCallId.trim(),
				toolName: body.toolName.trim(),
				redirected: body.redirected,
				...(body.reason !== undefined ? {reason: body.reason} : {}),
			};

		case 'run_end':
		case 'interrupted': {
			if (body.sessionId !== undefined && typeof body.sessionId !== 'string') {
				throw invalidRequest(`${type} optional "sessionId" must be a string`);
			}
			let toolCallIds;
			if (body.toolCallIds !== undefined) {
				if (!Array.isArray(body.toolCallIds)) {
					throw invalidRequest(`${type} optional "toolCallIds" must be an array of strings`);
				}
				toolCallIds = [];
				for (const id of body.toolCallIds) {
					if (typeof id !== 'string' || !id.trim()) {
						throw invalidRequest(`${type} "toolCallIds" entries must be non-empty strings`);
					}
					toolCallIds.push(id.trim());
				}
			}
			return {
				type,
				...(typeof body.sessionId === 'string' && body.sessionId.trim() ? {sessionId: body.sessionId.trim()} : {}),
				...(toolCallIds !== undefined ? {toolCallIds} : {}),
			};
		}

		case 'tool_update':
			if (typeof body.toolCallId !== 'string' || !body.toolCallId.trim()) {
				throw invalidRequest('tool_update requires non-empty string "toolCallId"');
			}
			if (body.chunk !== undefined && typeof body.chunk !== 'string') {
				throw invalidRequest('tool_update optional "chunk" must be a string');
			}
			return {
				type,
				toolCallId: body.toolCallId.trim(),
				...(body.chunk !== undefined ? {chunk: body.chunk} : {}),
			};

		default:
			throw invalidRequest(`Unsupported control event type "${String(type ?? '')}"`);
	}
}

function extractTrailingToolResults(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return [];
	const last = messages[messages.length - 1];
	if (!last || last.role !== 'user' || !Array.isArray(last.content)) return [];
	return last.content.filter((b) => b && typeof b === 'object' && b.type === 'tool_result');
}

function collectHistoricalToolUseIds(messages) {
	const ids = [];
	if (!Array.isArray(messages)) return ids;
	for (const msg of messages) {
		if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (block && typeof block === 'object' && block.type === 'tool_use' && typeof block.id === 'string' && block.id) {
				ids.push(block.id);
			}
		}
	}
	return ids;
}

async function writeSse(res, chunk, signal) {
	if (res.writableEnded || res.destroyed || signal?.aborted) return false;
	const ok = res.write(chunk);
	if (ok) return true;
	return new Promise((resolve) => {
		let settled = false;
		const finish = (written) => {
			if (settled) return;
			settled = true;
			res.off('drain', onDrain);
			res.off('close', onClose);
			res.off('error', onClose);
			signal?.removeEventListener('abort', onClose);
			resolve(written);
		};
		const onDrain = () => finish(true);
		const onClose = () => finish(false);
		res.once('drain', onDrain);
		res.once('close', onClose);
		res.once('error', onClose);
		signal?.addEventListener('abort', onClose, {once: true});
		if (res.writableEnded || res.destroyed || signal?.aborted) {
			finish(false);
		}
	});
}

function writeSseEvent(res, eventType, payload, secretsToRedact = [], signal = null) {
	if (res.writableEnded || res.destroyed || signal?.aborted) return Promise.resolve(false);
	let json = JSON.stringify(payload);
	if (secretsToRedact.length > 0) {
		json = redactSecrets(json, secretsToRedact);
	}
	return writeSse(res, `event: ${eventType}\ndata: ${json}\n\n`, signal);
}

function createTurnResponder({res, isStream, messageId, model, secrets, signal = null}) {
	let sseStarted = false;
	let nextBlockIndex = 0;
	let openBlock = null;
	const collectedBlocks = [];
	let activeCollectedBlock = null;
	let activeChunks = null;
	let finished = false;
	let deliberatelyDetached = false;
	let writeChain = Promise.resolve();

	const enqueueSse = (eventType, payload) => {
		writeChain = writeChain.then(() => writeSseEvent(res, eventType, payload, secrets, signal));
		return writeChain;
	};

	const ensureSseStarted = () => {
		if (sseStarted || !isStream || res.writableEnded || res.destroyed) return;
		sseStarted = true;
		res.statusCode = 200;
		res.setHeader('content-type', 'text/event-stream; charset=utf-8');
		res.setHeader('cache-control', 'no-store');
		res.setHeader('connection', 'keep-alive');
		enqueueSse('message_start', {
			type: 'message_start',
			message: {
				id: messageId,
				type: 'message',
				role: 'assistant',
				model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: 0,
					output_tokens: 0,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			},
		});
	};

	const closeOpenBlock = () => {
		if (!openBlock) return;
		if (isStream) {
			enqueueSse('content_block_stop', {type: 'content_block_stop', index: openBlock.index});
		} else if (activeCollectedBlock && activeChunks) {
			if (activeCollectedBlock.type === 'thinking') {
				activeCollectedBlock.thinking = activeChunks.join('');
			} else if (activeCollectedBlock.type === 'text') {
				activeCollectedBlock.text = activeChunks.join('');
			}
			activeChunks = null;
		}
		openBlock = null;
		activeCollectedBlock = null;
	};

	const ensureBlockOpen = (blockType) => {
		if (openBlock && openBlock.type === blockType) return openBlock;
		closeOpenBlock();
		const index = nextBlockIndex++;
		openBlock = {type: blockType, index};
		if (isStream) {
			ensureSseStarted();
			enqueueSse('content_block_start', {
				type: 'content_block_start',
				index,
				content_block: blockType === 'thinking' ? {type: 'thinking', thinking: ''} : {type: 'text', text: ''},
			});
		} else {
			activeChunks = [];
			activeCollectedBlock = blockType === 'thinking' ? {type: 'thinking', thinking: ''} : {type: 'text', text: ''};
			collectedBlocks.push(activeCollectedBlock);
		}
		return openBlock;
	};

	return {
		get res() {
			return res;
		},
		get sseStarted() {
			return sseStarted;
		},
		get finished() {
			return finished;
		},
		get deliberatelyDetached() {
			return deliberatelyDetached;
		},
		get writableEnded() {
			return Boolean(res.writableEnded || res.destroyed);
		},
		handleInteractionUpdate(update) {
			if (finished || !update || typeof update !== 'object') return Promise.resolve();
			if (update.thinking_delta) {
				const chunk = typeof update.thinking_delta.text === 'string' ? update.thinking_delta.text : '';
				if (chunk.length > 0) {
					const blk = ensureBlockOpen('thinking');
					if (isStream) {
						enqueueSse('content_block_delta', {
							type: 'content_block_delta',
							index: blk.index,
							delta: {type: 'thinking_delta', thinking: chunk},
						});
					} else if (activeChunks) {
						activeChunks.push(chunk);
					}
				}
				if (typeof update.thinking_delta.signature === 'string' && update.thinking_delta.signature.length > 0) {
					const blk = ensureBlockOpen('thinking');
					if (isStream) {
						enqueueSse('content_block_delta', {
							type: 'content_block_delta',
							index: blk.index,
							delta: {type: 'signature_delta', signature: update.thinking_delta.signature},
						});
					} else if (activeCollectedBlock) {
						activeCollectedBlock.signature = update.thinking_delta.signature;
					}
				}
				return writeChain;
			}

			if (update.thinking_completed) {
				const sig = update.thinking_completed.signature;
				if (typeof sig === 'string' && sig.length > 0) {
					const blk = ensureBlockOpen('thinking');
					if (isStream) {
						enqueueSse('content_block_delta', {
							type: 'content_block_delta',
							index: blk.index,
							delta: {type: 'signature_delta', signature: sig},
						});
					} else if (activeCollectedBlock) {
						activeCollectedBlock.signature = sig;
					}
				}
				if (openBlock?.type === 'thinking') {
					closeOpenBlock();
				}
				return writeChain;
			}

			if (
				update.signature_delta &&
				typeof update.signature_delta.signature === 'string' &&
				update.signature_delta.signature.length > 0
			) {
				const blk = ensureBlockOpen('thinking');
				if (isStream) {
					enqueueSse('content_block_delta', {
						type: 'content_block_delta',
						index: blk.index,
						delta: {type: 'signature_delta', signature: update.signature_delta.signature},
					});
				} else if (activeCollectedBlock) {
					activeCollectedBlock.signature = update.signature_delta.signature;
				}
				return writeChain;
			}

			if (update.text_delta) {
				const chunk = typeof update.text_delta.text === 'string' ? update.text_delta.text : '';
				if (chunk.length > 0) {
					const blk = ensureBlockOpen('text');
					if (isStream) {
						enqueueSse('content_block_delta', {
							type: 'content_block_delta',
							index: blk.index,
							delta: {type: 'text_delta', text: chunk},
						});
					} else if (activeChunks) {
						activeChunks.push(chunk);
					}
				}
			}
			return writeChain;
		},
		async finishWithToolUse(item, usage) {
			if (finished || res.writableEnded || res.destroyed) return;
			finished = true;
			deliberatelyDetached = true;
			closeOpenBlock();
			const inputObj = item.toolInput && typeof item.toolInput === 'object' ? item.toolInput : {};
			if (isStream) {
				ensureSseStarted();
				const index = nextBlockIndex++;
				enqueueSse('content_block_start', {
					type: 'content_block_start',
					index,
					content_block: {
						type: 'tool_use',
						id: item.ccToolUseId,
						name: item.toolName,
						input: {},
						providerExecuted: false,
					},
				});
				enqueueSse('content_block_delta', {
					type: 'content_block_delta',
					index,
					delta: {
						type: 'input_json_delta',
						partial_json: JSON.stringify(inputObj),
					},
				});
				enqueueSse('content_block_stop', {type: 'content_block_stop', index});
				enqueueSse('message_delta', {
					type: 'message_delta',
					delta: {stop_reason: 'tool_use', stop_sequence: null},
					usage,
				});
				enqueueSse('message_stop', {type: 'message_stop'});
				await writeChain;
				if (!res.writableEnded && !res.destroyed) {
					res.end();
				}
			} else {
				collectedBlocks.push({
					type: 'tool_use',
					id: item.ccToolUseId,
					name: item.toolName,
					input: inputObj,
					providerExecuted: false,
				});
				sendJson(
					res,
					200,
					{
						id: messageId,
						type: 'message',
						role: 'assistant',
						model,
						content: collectedBlocks,
						stop_reason: 'tool_use',
						stop_sequence: null,
						usage,
					},
					secrets,
				);
			}
		},
		async finishWithEndTurn(usage, stopReason = 'end_turn') {
			if (finished || res.writableEnded || res.destroyed) return;
			finished = true;
			deliberatelyDetached = true;
			if (isStream) {
				ensureSseStarted();
				closeOpenBlock();
				enqueueSse('message_delta', {
					type: 'message_delta',
					delta: {stop_reason: stopReason, stop_sequence: null},
					usage,
				});
				enqueueSse('message_stop', {type: 'message_stop'});
				await writeChain;
				if (!res.writableEnded && !res.destroyed) {
					res.end();
				}
			} else {
				closeOpenBlock();
				sendJson(
					res,
					200,
					{
						id: messageId,
						type: 'message',
						role: 'assistant',
						model,
						content: collectedBlocks,
						stop_reason: stopReason,
						stop_sequence: null,
						usage,
					},
					secrets,
				);
			}
		},
		async finishWithError(err) {
			if (finished || res.writableEnded || res.destroyed) return;
			finished = true;
			deliberatelyDetached = true;
			const mapped = mapErrorToHttp(err);
			if (sseStarted) {
				enqueueSse('error', {
					type: 'error',
					error: {
						type: mapped.type,
						message: redactSecrets(mapped.message, secrets),
					},
				});
				await writeChain;
				if (!res.writableEnded && !res.destroyed) {
					res.end();
				}
			} else {
				sendError(res, mapped.status, mapped.type, mapped.message, secrets);
			}
		},
	};
}

export function createLoopbackServer({
	home,
	secret,
	apiBaseUrl = CURSOR_API_URL,
	idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
	authService,
	catalogService,
	runAgent = null,
	connect,
	connectOptions = {},
	cwd = process.cwd(),
	clock = () => Date.now(),
	maxControlBodyBytes = DEFAULT_MAX_CONTROL_BODY_BYTES,
	maxInferenceBodyBytes = DEFAULT_MAX_INFERENCE_BODY_BYTES,
	eventCacheTtlMs = DEFAULT_EVENT_CACHE_TTL_MS,
	orphanTtlMs = DEFAULT_ORPHAN_TTL_MS,
	suspendedInactivityTimeoutMs = DEFAULT_SUSPENDED_INACTIVITY_TIMEOUT_MS,
	abortWriteTimeoutMs = DEFAULT_ABORT_WRITE_TIMEOUT_MS,
	maxPendingEventBytes = DEFAULT_MAX_PENDING_EVENT_BYTES,
	onHostToolAbort = null,
	getWorkCounters = null,
	blobStore = null,
	blobStoreOptions = {},
	rotationStore = null,
	rotationStoreOptions = {},
	onShutdown = null,
	onIdleShutdown = null,
} = {}) {
	if (!isValidLocalSecret(secret)) {
		throw new StateValidationError('Loopback server requires a valid 64-char lowercase hex secret');
	}

	const effectiveBlobStore = blobStore ?? createConversationBlobStore({now: clock, ...blobStoreOptions});
	const effectiveRotationStore =
		rotationStore ??
		createConversationRotationStore({
			home,
			now: clock,
			migrateBlobs: (fromId, toId) => effectiveBlobStore.copyConversation(fromId, toId),
			...rotationStoreOptions,
		});

	let boundPort = 0;
	let startedAtMs = clock();
	let internalActiveStreams = 0;
	let shuttingDown = false;
	let loggingOut = false;
	let logoutInFlightPromise = null;
	let shutdownMode = 'abort';
	let shutdownPromise = null;
	let idleSinceMs = null;
	let idleWatchdogTimer = null;
	const activeSessionCounts = new Map(); 
	const suspendedRunsByToolUseId = new Map(); 
	const activeRuns = new Set(); 
	const activeRunsBySessionId = new Map(); 
	const controlEventCache = new Map(); 
	const abortedToolCalls = new Map(); 

	function pruneAbortedToolCalls() {
		const now = clock();
		for (const [k, entry] of abortedToolCalls.entries()) {
			if (entry.expiresAt <= now) {
				abortedToolCalls.delete(k);
			}
		}
	}

	function recordAbortedToolUseId(ccToolUseId, info) {
		pruneAbortedToolCalls();
		if (abortedToolCalls.has(ccToolUseId)) {
			abortedToolCalls.delete(ccToolUseId);
		}
		while (abortedToolCalls.size >= MAX_CONTROL_EVENT_CACHE_ENTRIES) {
			const firstKey = abortedToolCalls.keys().next().value;
			if (firstKey === undefined) break;
			abortedToolCalls.delete(firstKey);
		}
		abortedToolCalls.set(ccToolUseId, {
			...info,
			expiresAt: clock() + eventCacheTtlMs,
		});
	}

	function getActiveAbortedToolCallIds() {
		pruneAbortedToolCalls();
		return [...abortedToolCalls.keys()];
	}

	function getAbortedToolUseInfo(ccToolUseId) {
		for (const run of activeRuns) {
			if (run.abortedExecToolIds?.has(ccToolUseId)) {
				return abortedToolCalls.get(ccToolUseId) ?? {
					runId: run.runId,
					reason: 'Aborted by Cursor server (ExecServerAbort)',
				};
			}
		}
		const entry = abortedToolCalls.get(ccToolUseId);
		if (!entry) return null;
		if (entry.expiresAt <= clock()) {
			abortedToolCalls.delete(ccToolUseId);
			return null;
		}
		return entry;
	}

	function getWorkSnapshot() {
		const extra = typeof getWorkCounters === 'function' ? getWorkCounters() : {};
		const activeStreams = internalActiveStreams + Math.max(0, Number(extra.activeStreams ?? 0) | 0);
		const suspendedRuns = countSuspendedRuns() + Math.max(0, Number(extra.suspendedRuns ?? 0) | 0);
		const activeAuthOps = Math.max(0, authService ? authService.getActiveAuthOpsCount() : 0);
		const activeCatalogOps = Math.max(0, catalogService ? catalogService.getActiveCatalogOpsCount() : 0);
		return {extra, activeStreams, suspendedRuns, activeAuthOps, activeCatalogOps};
	}

	function isIdleNow() {
		const {activeStreams, suspendedRuns, activeAuthOps, activeCatalogOps} = getWorkSnapshot();
		return activeStreams === 0 && suspendedRuns === 0 && activeAuthOps === 0 && activeCatalogOps === 0;
	}

	function updateIdleClock() {
		if (shuttingDown) return;
		if (isIdleNow()) {
			if (idleSinceMs === null) {
				idleSinceMs = clock();
			}
		} else {
			idleSinceMs = null;
		}
	}

	function addSessionWork(sessionKey) {
		activeSessionCounts.set(sessionKey, (activeSessionCounts.get(sessionKey) ?? 0) + 1);
		idleSinceMs = null;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = (activeSessionCounts.get(sessionKey) ?? 1) - 1;
			if (next <= 0) activeSessionCounts.delete(sessionKey);
			else activeSessionCounts.set(sessionKey, next);
			updateIdleClock();
		};
	}

	function trackLocalStreamStart(sessionKey) {
		internalActiveStreams += 1;
		const releaseSession = addSessionWork(sessionKey);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			internalActiveStreams = Math.max(0, internalActiveStreams - 1);
			releaseSession();
		};
	}

	function pruneControlEventCache() {
		const now = clock();
		for (const [k, entry] of controlEventCache.entries()) {
			if (entry.expiresAt <= now) {
				controlEventCache.delete(k);
			}
		}
		while (controlEventCache.size > MAX_CONTROL_EVENT_CACHE_ENTRIES) {
			const firstKey = controlEventCache.keys().next().value;
			if (firstKey === undefined) break;
			controlEventCache.delete(firstKey);
		}
	}

	function cacheControlEvent(toolCallId, event) {
		pruneControlEventCache();
		controlEventCache.set(toolCallId, {
			event,
			expiresAt: clock() + eventCacheTtlMs,
		});
	}

	function takeCachedControlEvent(toolCallId) {
		const entry = controlEventCache.get(toolCallId);
		if (!entry) return null;
		controlEventCache.delete(toolCallId);
		if (entry.expiresAt <= clock()) return null;
		return entry.event;
	}

	function countSuspendedRuns() {
		let count = 0;
		for (const run of activeRuns) {
			if (run.state === 'suspended_for_tools') count += 1;
		}
		return count;
	}

	function buildStatusPayload() {
		const {extra, activeStreams, suspendedRuns, activeAuthOps, activeCatalogOps} = getWorkSnapshot();
		const derivedSessions =
			activeSessionCounts.size > 0
				? activeSessionCounts.size
				: activeStreams + suspendedRuns + activeAuthOps + activeCatalogOps > 0
					? Math.max(1, activeStreams + suspendedRuns)
					: 0;
		const activeSessions =
			extra.activeSessions !== undefined
				? Math.max(0, Number(extra.activeSessions) | 0) + activeSessionCounts.size
				: derivedSessions;

		return {
			ok: true,
			pid: process.pid,
			port: boundPort,
			uptimeMs: Math.max(0, clock() - startedAtMs),
			idleTimeoutMs,
			activeSessions,
			activeStreams,
			suspendedRuns,
			activeAuthOps,
			activeCatalogOps,
			auth: authService
				? authService.getPublicStatus()
				: {
						authenticated: false,
						method: null,
						account: null,
						expiresAt: null,
						refreshable: false,
						needsReauth: false,
					},
			catalog: catalogService
				? catalogService.getPublicSummary()
				: {count: 0, updatedAt: null},
		};
	}

	function registerRunContext({
		sessionKey,
		baseConversationKey = sessionKey,
		wireConversationId = agentSession?.conversationId ?? '',
		model,
		resolved,
		activeTools,
		mcpToolDefs,
		agentSession,
		secrets,
		releasePinnedBlobs = null,
		releasePinnedConv = null,
	}) {
		const runId = `run_${randomBytes(8).toString('hex')}`;
		const bridge = createStreamToolBridge({
			cwd,
			activeTools,
			mcpToolDefs,
			runId,
			clock,
		});

		const releaseRunSession = addSessionWork(sessionKey);
		const execHeartbeats = new Map(); 
		const parkedToolUseIds = new Set();
		const abortedExecToolIds = new Set();
		const pendingOutputEvents = createBoundedEventDeque(maxPendingEventBytes);

		let attachedTurn = null; 
		let streamDone = false;
		let streamError = null;
		let cleanedUp = false;
		let flushing = false;
		let flushAgain = false;
		let abortPromise = null;
		let postAbortDrainTimer = null;

		function wireHostCancelController(controller, item, emittingTurn = null) {
			controller.signal.addEventListener(
				'abort',
				() => {
					const abortReason =
						typeof controller.signal.reason === 'string' && controller.signal.reason.trim()
							? controller.signal.reason.trim()
							: 'Aborted by Cursor server (ExecServerAbort)';
					abortedExecToolIds.add(item.ccToolUseId);
					recordAbortedToolUseId(item.ccToolUseId, {
						runId,
						execMsgId: item.execMsgId,
						toolName: item.toolName,
						reason: abortReason,
					});
					const candidateTurn =
						attachedTurn ??
						(emittingTurn?.res && !emittingTurn.res.writableEnded && !emittingTurn.res.destroyed
							? emittingTurn
							: null);
					if (candidateTurn?.res && !candidateTurn.res.writableEnded && !candidateTurn.res.destroyed) {
						const abortErr = Object.assign(
							new Error(`Tool "${item.toolName}" (${item.ccToolUseId}) aborted by Cursor server: ${abortReason}`),
							{httpStatus: 499, errorType: 'tool_aborted_error', category: 'cancelled'},
						);
						if (attachedTurn === candidateTurn) {
							attachedTurn = null;
						}
						if (candidateTurn.responder && !candidateTurn.responder.finished) {
							candidateTurn.responder.finishWithError(abortErr).catch(() => undefined);
						} else {
							writeSseEvent(
								candidateTurn.res,
								'error',
								{
									type: 'error',
									error: {
										type: 'tool_aborted_error',
										message: redactSecrets(abortErr.message, secrets),
									},
								},
								secrets,
							)
								.catch(() => undefined)
								.finally(() => {
									if (!candidateTurn.res.writableEnded && !candidateTurn.res.destroyed) {
										candidateTurn.res.end();
									}
								});
						}
						candidateTurn.resolveTurn?.({suspended: false, aborted: true, ccToolUseId: item.ccToolUseId});
					}
				},
				{once: true},
			);
		}

		const run = {
			runId,
			get activeTurn() {
				return attachedTurn;
			},
			sessionKey,
			baseConversationKey,
			wireConversationId,
			model,
			resolved,
			bridge,
			agentSession,
			secrets,
			abortedExecToolIds,
			pendingOutputEvents,
			state: 'streaming',
			createdAt: clock(),
			lastActivityAt: clock(),
			suspendedAt: null,
			orphanedAt: null,
			liveUsed: 0,
			partialOutputTokens: 0,
			turnEnded: null,

			stopExecHeartbeat(execMsgId) {
				const stop = execHeartbeats.get(execMsgId);
				if (stop) {
					execHeartbeats.delete(execMsgId);
					try {
						stop();
					} catch (_err) {
						void _err;
					}
				}
			},

			parkToolItem(item, emittingTurn = null) {
				const now = clock();
				bridge.markExposed(item.ccToolUseId);
				parkedToolUseIds.add(item.ccToolUseId);
				const hostCancelController = item.hostCancelController ?? new AbortController();
				if (!item.hostCancelController) {
					item.hostCancelController = hostCancelController;
					wireHostCancelController(hostCancelController, item, emittingTurn);
				}
				suspendedRunsByToolUseId.set(item.ccToolUseId, {
					toolUseId: item.ccToolUseId,
					upstreamRunId: runId,
					upstreamExecId: item.execMsgId,
					pendingExecQueuePosition: item.queuePosition,
					requestedToolName: item.toolName,
					createdAt: item.createdAt,
					lifecycleOutcome: bridge.getControlEvent(item.ccToolUseId),
					upstreamStream: agentSession,
					hostCancelController,
					hostCancelSignal: hostCancelController.signal,
					emittingTurn,
					run,
					item,
				});
				run.state = 'suspended_for_tools';
				run.suspendedAt = now;
				run.lastActivityAt = now;
				run.orphanedAt = null;
			},

			unparkToolUseId(ccToolUseId) {
				parkedToolUseIds.delete(ccToolUseId);
				suspendedRunsByToolUseId.delete(ccToolUseId);
			},

			async flushToAttached() {
				if (flushing) {
					flushAgain = true;
					return;
				}
				flushing = true;
				try {
					do {
						flushAgain = false;
						if (!attachedTurn || attachedTurn.responder.finished) return;

						while (pendingOutputEvents.length > 0 && attachedTurn && !attachedTurn.responder.finished) {
							const ev = pendingOutputEvents.shift();
							await attachedTurn.responder.handleInteractionUpdate(ev);
						}

						if (!attachedTurn || attachedTurn.responder.finished) return;

						const nextItem = bridge.peekNextUnexposed();
						if (nextItem) {
							const turn = attachedTurn;
							run.parkToolItem(nextItem, turn);
							const usage = computeAnthropicUsage(run.turnEnded, run.liveUsed, run.partialOutputTokens);
							attachedTurn = null;
							await turn.responder.finishWithToolUse(nextItem, usage);
							turn.resolveTurn({suspended: true, toolUseId: nextItem.ccToolUseId});
							return;
						}

						if (streamError) {
							const err = streamError;
							const turn = attachedTurn;
							attachedTurn = null;
							if (err?.category === 'cancelled' && !turn.responder.finished && !turn.responder.writableEnded) {
								const partialUsage = computeAnthropicUsage(run.turnEnded, run.liveUsed, run.partialOutputTokens);
								run.cleanup();
								await turn.responder.finishWithEndTurn(partialUsage, 'cancelled');
								turn.resolveTurn({suspended: false, cancelled: true, usage: partialUsage});
								return;
							}
							run.cleanup();
							turn.rejectTurn(err);
							return;
						}

						if (streamDone) {
							const usage = computeAnthropicUsage(run.turnEnded, run.liveUsed, run.partialOutputTokens);
							const turn = attachedTurn;
							attachedTurn = null;
							run.cleanup();
							await turn.responder.finishWithEndTurn(usage, 'end_turn');
							turn.resolveTurn({suspended: false});
							return;
						}
					} while (flushAgain);
				} finally {
					flushing = false;
				}
			},

			attachTurn(responder) {
				return new Promise((resolveTurn, rejectTurn) => {
					attachedTurn = {res: responder.res, responder, resolveTurn, rejectTurn};
					run.flushToAttached().catch((err) => {
						if (attachedTurn?.responder === responder) {
							attachedTurn = null;
							run.cleanup();
							rejectTurn(err);
						}
					});
				});
			},

			cleanup() {
				if (cleanedUp) return;
				cleanedUp = true;
				if (postAbortDrainTimer !== null) {
					clearTimeout(postAbortDrainTimer);
					postAbortDrainTimer = null;
				}
				run.state = 'closed';
				run.suspendedAt = null;
				pendingOutputEvents.clear();
				for (const stop of execHeartbeats.values()) {
					try {
						stop();
					} catch (_err) {
						void _err;
					}
				}
				execHeartbeats.clear();
				for (const id of parkedToolUseIds) {
					suspendedRunsByToolUseId.delete(id);
				}
				parkedToolUseIds.clear();
				activeRuns.delete(run);
				const sessionSet = activeRunsBySessionId.get(sessionKey);
				if (sessionSet) {
					sessionSet.delete(run);
					if (sessionSet.size === 0) activeRunsBySessionId.delete(sessionKey);
				}
				agentSession.close();
				try {
					releasePinnedBlobs?.();
				} catch (_err) {
					void _err;
				}
				try {
					releasePinnedConv?.();
				} catch (_err) {
					void _err;
				}
				releaseRunSession();
			},

			abortAndCleanup(reason = 'Cancelled', {reportPartialUsage = false} = {}) {
				if (cleanedUp) return Promise.resolve();
				if (abortPromise) return abortPromise;
				abortPromise = (async () => {
					run.state = 'aborted';
					const pendingItems = bridge.drainAllPending();
					for (const stop of execHeartbeats.values()) {
						try {
							stop();
						} catch (_err) {
							void _err;
						}
					}
					execHeartbeats.clear();
					for (const id of parkedToolUseIds) {
						suspendedRunsByToolUseId.delete(id);
					}
					parkedToolUseIds.clear();

					try {
						if (!agentSession.isClosed() && pendingItems.length > 0 && abortWriteTimeoutMs > 0) {
							let deadlineTimer = null;
							let timedOut = false;
							const deadlinePromise = new Promise((resolve) => {
								deadlineTimer = setTimeout(() => {
									timedOut = true;
									resolve();
								}, abortWriteTimeoutMs);
								deadlineTimer.unref?.();
							});
							const writePromise = (async () => {
								for (const item of pendingItems) {
									if (timedOut || agentSession.isClosed()) break;
									try {
										const frames = buildCancellationFrames(item, reason);
										for (const frame of frames) {
											if (timedOut || agentSession.isClosed()) break;
											await agentSession.sendAgentClientMessage(frame);
										}
									} catch {
										break;
									}
								}
							})();
							writePromise.catch(() => undefined);
							try {
								await Promise.race([writePromise, deadlinePromise]);
							} finally {
								if (deadlineTimer !== null) clearTimeout(deadlineTimer);
							}
						}
					} finally {
						const err = new CursorTransportError(reason, {
							category: 'cancelled',
							retryable: false,
							action: 'none',
							code: 'cancelled',
						});
						streamError = err;
						try {
							agentSession.abort(reason);
						} catch (_err) {
							void _err;
						}
						const turn = attachedTurn;
						attachedTurn = null;
						const partialUsage = computeAnthropicUsage(run.turnEnded, run.liveUsed, run.partialOutputTokens);
						run.cleanup();
						if (turn) {
							if (reportPartialUsage && !turn.responder.finished && !turn.responder.writableEnded) {
								await turn.responder.finishWithEndTurn(partialUsage, 'cancelled');
								turn.resolveTurn({suspended: false, cancelled: true, usage: partialUsage});
							} else {
								turn.rejectTurn(err);
							}
						}
					}
				})();
				return abortPromise;
			},
		};

		activeRuns.add(run);
		if (!activeRunsBySessionId.has(sessionKey)) {
			activeRunsBySessionId.set(sessionKey, new Set());
		}
		activeRunsBySessionId.get(sessionKey).add(run);

		(async () => {
			try {
				for await (const ev of agentSession) {
					if (cleanedUp) break;

					if (ev.type === 'checkpoint') {
						const td = ev.checkpoint?.token_details ?? ev.checkpoint?.tokenDetails;
						const used = Number(td?.used_tokens ?? td?.usedTokens ?? 0);
						if (Number.isSafeInteger(used) && used > 0) {
							run.liveUsed = used;
						}
						const maxTokens = td?.max_tokens ?? td?.maxTokens;
						if (Number.isSafeInteger(maxTokens) && maxTokens > 0) {
							if (typeof catalogService?.recordObservedContextLimit === 'function') {
								catalogService.recordObservedContextLimit(resolved.modelId, maxTokens);
							} else if (home) {
								recordObservedContextLimit(home, resolved.modelId, maxTokens, clock());
							}
						}
						continue;
					}

					if (ev.type === 'interaction_update') {
						const update = ev.update;
						if (update?.turn_ended) {
							run.turnEnded = update.turn_ended;
						}
						if (update?.token_delta && Number.isFinite(Number(update.token_delta.tokens))) {
							run.partialOutputTokens += Math.max(0, Math.trunc(Number(update.token_delta.tokens)));
						}
						if (isVisibleInteractionUpdate(update)) {
							if (!pendingOutputEvents.push(update)) {
								throw new CursorTransportError(
									`Pending visible SSE event buffer exceeded ${maxPendingEventBytes} bytes limit`,
									{
										category: 'capacity',
										retryable: false,
										action: 'retry_later_or_select_another_available_model',
										code: 'pending_event_buffer_exceeded',
									},
								);
							}
							await run.flushToAttached();
						}
						continue;
					}

					if (ev.type === 'exec_server_message') {
						const exec = ev.exec;
						const enqueued = bridge.enqueueExec(exec);
						if (enqueued.kind === 'in_band') {
							agentSession.beginLocalWork();
							try {
								const frames = buildInBandExecResponse(enqueued);
								const closeIdx = frames.findIndex(
									(f) => f?.exec_client_control_message?.stream_close !== undefined,
								);
								const closeFrame =
									closeIdx >= 0
										? frames[closeIdx]
										: exec?.id !== undefined
											? {exec_client_control_message: {stream_close: {id: exec.id}}}
											: null;
								const messageFrames = closeIdx >= 0 ? frames.filter((_, idx) => idx !== closeIdx) : frames;
								try {
									for (const frame of messageFrames) {
										await agentSession.sendAgentClientMessage(frame);
									}
								} finally {
									if (closeFrame) {
										try {
											await agentSession.sendAgentClientMessage(closeFrame);
										} catch (_err) {
											void _err;
										}
									}
								}
							} finally {
								agentSession.endLocalWork();
							}
							continue;
						}

						const item = enqueued.item;
						item.hostCancelController = new AbortController();
						wireHostCancelController(item.hostCancelController, item, attachedTurn);
						agentSession.beginLocalWork();
						if (!execHeartbeats.has(item.execMsgId)) {
							execHeartbeats.set(
								item.execMsgId,
								agentSession.armExecHeartbeat(item.execMsgId, {execId: item.execId ?? ''}),
							);
						}
						const preEvent = takeCachedControlEvent(item.ccToolUseId);
						if (preEvent) {
							bridge.recordControlEvent(item.ccToolUseId, preEvent);
						}
						await run.flushToAttached();
						continue;
					}

					if (ev.type === 'exec_server_control_message') {
						const abortControl = ev.control?.abort;
						const abortId = abortControl?.id;
						if (abortId !== undefined) {
							const abortedItem = bridge.removeByExecMsgId(abortId);
							run.stopExecHeartbeat(abortId);
							if (abortedItem) {
								const reason =
									typeof abortControl?.reason === 'string' && abortControl.reason.trim()
										? abortControl.reason.trim()
										: 'Aborted by Cursor server (ExecServerAbort)';
								abortedExecToolIds.add(abortedItem.ccToolUseId);
								recordAbortedToolUseId(abortedItem.ccToolUseId, {
									runId,
									execMsgId: abortId,
									toolName: abortedItem.toolName,
									reason,
								});
								const parkedEntry = suspendedRunsByToolUseId.get(abortedItem.ccToolUseId);
								run.unparkToolUseId(abortedItem.ccToolUseId);
								agentSession.endLocalWork();
								run.lastActivityAt = clock();
								const cancelController = parkedEntry?.hostCancelController ?? abortedItem.hostCancelController;
								try {
									cancelController?.abort(reason);
								} catch (_err) {
									void _err;
								}
								if (typeof onHostToolAbort === 'function') {
									try {
										await onHostToolAbort({
											ccToolUseId: abortedItem.ccToolUseId,
											execMsgId: abortId,
											toolName: abortedItem.toolName,
											reason,
										});
									} catch (_err) {
										void _err;
									}
								}
							}
							try {
								await agentSession.sendExecStreamClose(abortId);
							} catch (_err) {
								void _err;
							}
							await run.flushToAttached();
							if (
								!cleanedUp &&
								!attachedTurn &&
								parkedToolUseIds.size === 0 &&
								bridge.pendingExecQueue.length === 0
							) {
								run.state = 'orphaned';
								run.orphanedAt = clock();
								try {
									await agentSession.end?.();
								} catch (_err) {
									void _err;
								}
								if (postAbortDrainTimer === null && !cleanedUp) {
									const drainMs = Math.min(250, Math.max(25, orphanTtlMs));
									postAbortDrainTimer = setTimeout(() => {
										postAbortDrainTimer = null;
										if (
											!cleanedUp &&
											!attachedTurn &&
											parkedToolUseIds.size === 0 &&
											bridge.pendingExecQueue.length === 0
										) {
											run.cleanup();
										}
									}, drainMs);
									postAbortDrainTimer.unref?.();
								}
							}
						}
						continue;
					}

					if (ev.type === 'end_stream') {
						streamDone = true;
						await run.flushToAttached();
						if (!attachedTurn && !cleanedUp && (run.state === 'suspended_for_tools' || run.state === 'orphaned')) {
							run.cleanup();
						}
						break;
					}
				}
				if (!streamDone && !streamError && !cleanedUp) {
					streamDone = true;
					await run.flushToAttached();
					if (!attachedTurn && !cleanedUp && (run.state === 'suspended_for_tools' || run.state === 'orphaned')) {
						run.cleanup();
					}
				}
			} catch (err) {
				if (!cleanedUp) {
					streamError = err;
					await run.flushToAttached();
					if (!attachedTurn && !cleanedUp) {
						run.cleanup();
					}
				}
			}
		})();

		return run;
	}

	const reaperTickMs = Math.min(
		60_000,
		Math.max(10, Math.floor(Math.min(orphanTtlMs, suspendedInactivityTimeoutMs) / 4)),
	);
	const reaperInterval = setInterval(() => {
		const now = clock();
		for (const run of [...activeRuns]) {
			if (
				run.state === 'suspended_for_tools' &&
				run.lastActivityAt !== null &&
				now - run.lastActivityAt >= suspendedInactivityTimeoutMs
			) {
				run.state = 'orphaned';
				run.orphanedAt = now;
			}
			if (run.state === 'orphaned' && run.orphanedAt !== null && now - run.orphanedAt >= orphanTtlMs) {
				run.abortAndCleanup('Orphaned suspended run reaped after TTL').catch(() => undefined);
			}
		}
	}, reaperTickMs);
	reaperInterval.unref?.();

	function sendControlEventAccepted(res, secrets) {
		const abortedIds = getActiveAbortedToolCallIds();
		sendJson(
			res,
			202,
			abortedIds.length > 0 ? {ok: true, accepted: true, abortedToolCallIds: abortedIds} : {ok: true, accepted: true},
			secrets,
		);
	}

	async function handleControlEvent(req, res, secrets) {
		const body = await readJsonBody(req, maxControlBodyBytes);
		const event = validateControlEvent(body);

		if (event.type === 'tool_errored' || event.type === 'tool_hook_blocked') {
			const entry = suspendedRunsByToolUseId.get(event.toolCallId);
			if (entry) {
				entry.run.lastActivityAt = clock();
				entry.run.bridge.recordControlEvent(event.toolCallId, event);
				entry.lifecycleOutcome = event;
			} else {
				cacheControlEvent(event.toolCallId, event);
			}
			sendControlEventAccepted(res, secrets);
			return;
		}

		if (event.type === 'tool_denied') {
			const entry = suspendedRunsByToolUseId.get(event.toolCallId);
			if (entry) {
				entry.run.lastActivityAt = clock();
				entry.run.bridge.recordControlEvent(event.toolCallId, event);
				entry.lifecycleOutcome = event;
				if (event.redirected === false) {
					// Hard permission denial: Command Code 1.96.3 exits agentLoop without a resume request!
					await entry.run.abortAndCleanup(event.reason || 'Permission denied by user');
				}
			} else {
				cacheControlEvent(event.toolCallId, event);
			}
			sendControlEventAccepted(res, secrets);
			return;
		}

		if (event.type === 'run_end' || event.type === 'interrupted') {
			const targets = new Set();
			if (Array.isArray(event.toolCallIds)) {
				for (const id of event.toolCallIds) {
					const entry = suspendedRunsByToolUseId.get(id);
					if (entry) targets.add(entry.run);
				}
			}
			if (event.sessionId) {
				const sessionRuns = activeRunsBySessionId.get(event.sessionId);
				if (sessionRuns) {
					for (const run of sessionRuns) targets.add(run);
				}
			}
			for (const run of targets) {
				await run.abortAndCleanup(`Cancelled by ${event.type} control event`, {reportPartialUsage: true});
			}
			sendControlEventAccepted(res, secrets);
			return;
		}

		if (event.type === 'tool_update') {
			const entry = suspendedRunsByToolUseId.get(event.toolCallId);
			if (
				entry &&
				entry.item.variant === 'shell_stream_args' &&
				typeof event.chunk === 'string' &&
				event.chunk.length > 0 &&
				!entry.run.agentSession.isClosed()
			) {
				entry.run.lastActivityAt = clock();
				let safeChunk = redactSecrets(event.chunk, entry.run.secrets ?? secrets);
				if (Buffer.byteLength(safeChunk, 'utf8') > MAX_SHELL_UPDATE_CHUNK_BYTES) {
					safeChunk = truncateUtf8Bytes(safeChunk, MAX_SHELL_UPDATE_CHUNK_BYTES);
				}
				try {
					if (!entry.item.streamStarted) {
						entry.item.streamStarted = true;
						await entry.run.agentSession.sendExecClientMessage({
							id: entry.item.execMsgId,
							exec_id: entry.item.execId ?? '',
							shell_stream: {start: {}},
						});
					}
					await entry.run.agentSession.sendExecClientMessage({
						id: entry.item.execMsgId,
						exec_id: entry.item.execId ?? '',
						shell_stream: {stdout: {data: safeChunk}},
					});
				} catch (_err) {
					void _err;
				}
			}
			sendControlEventAccepted(res, secrets);
			return;
		}

		sendControlEventAccepted(res, secrets);
	}

	async function handleMessages(req, res, secrets) {
		if (loggingOut) {
			sendError(res, 401, 'authentication_error', 'Cursor logout is in progress; sign in again after logout completes', secrets);
			req.resume();
			return;
		}
		const body = await readJsonBody(req, maxInferenceBodyBytes);
		if (loggingOut) {
			sendError(res, 401, 'authentication_error', 'Cursor logout is in progress; sign in again after logout completes', secrets);
			return;
		}
		validateAnthropicMessagesRequest(body);

		const abortController = new AbortController();
		let activeRunForDisconnect = null;
		let activeResponder = null;

		const onDisconnect = () => {
			if (activeResponder?.deliberatelyDetached) return;
			if (!abortController.signal.aborted) {
				abortController.abort();
			}
			if (activeRunForDisconnect) {
				activeRunForDisconnect.abortAndCleanup('Client disconnected').catch(() => undefined);
			}
		};
		const onReqClose = () => {
			if (!req.complete) onDisconnect();
		};
		const onResClose = () => {
			if (!res.writableEnded && !activeResponder?.deliberatelyDetached) onDisconnect();
		};
		req.on('aborted', onDisconnect);
		req.on('close', onReqClose);
		res.on('close', onResClose);

		const sessionHeader = typeof req.headers['x-session-id'] === 'string' ? req.headers['x-session-id'].trim() : '';
		const sessionKey = sessionHeader || `req_${randomBytes(8).toString('hex')}`;
		const releaseStreamWork = trackLocalStreamStart(sessionKey);

		const messageId = `msg_${randomBytes(12).toString('hex')}`;
		const isStream = body.stream === true;
		const effort = body.output_config?.effort;

		try {
			const trailingToolResults = extractTrailingToolResults(body.messages);

			if (trailingToolResults.length > 0) {
				const matchedEntries = [];
				let targetRun = null;

				for (const tr of trailingToolResults) {
					const entry = suspendedRunsByToolUseId.get(tr.tool_use_id);
					if (!entry) {
						const abortedInfo = getAbortedToolUseInfo(tr.tool_use_id);
						if (abortedInfo) {
							throw Object.assign(
								new Error(
									`Trailing tool_result references tool_use_id "${tr.tool_use_id}" aborted by Cursor server (${abortedInfo.reason ?? 'ExecServerAbort'})`,
								),
								{httpStatus: 400, errorType: 'aborted_tool_result'},
							);
						}
						throw Object.assign(
							new Error(
								`Trailing tool_result references unknown or expired tool_use_id "${tr.tool_use_id}"`,
							),
							{httpStatus: 400, errorType: 'stale_tool_result'},
						);
					}
					if (targetRun && entry.run !== targetRun) {
						throw invalidRequest('Trailing tool_result blocks cannot span multiple upstream Cursor runs');
					}
					targetRun = entry.run;
					matchedEntries.push({tr, entry});
				}

				let fifoIdx = 0;
				for (const queuedItem of targetRun.bridge.pendingExecQueue) {
					if (fifoIdx >= matchedEntries.length) break;
					if (queuedItem.ccToolUseId !== matchedEntries[fifoIdx].tr.tool_use_id) {
						throw invalidRequest(
							`Trailing tool_result "${matchedEntries[fifoIdx].tr.tool_use_id}" violates per-stream FIFO queue order`,
						);
					}
					fifoIdx += 1;
				}
				if (fifoIdx < matchedEntries.length) {
					throw invalidRequest(
						`Trailing tool_result "${matchedEntries[fifoIdx].tr.tool_use_id}" violates per-stream FIFO queue order`,
					);
				}

				activeRunForDisconnect = targetRun;
				targetRun.state = 'resuming';
				targetRun.suspendedAt = null;
				targetRun.orphanedAt = null;
				targetRun.lastActivityAt = clock();

				const responder = createTurnResponder({
					res,
					isStream,
					messageId,
					model: body.model,
					secrets: targetRun.secrets,
					signal: abortController.signal,
				});
				activeResponder = responder;

				let fanOutNextItem = null;
				for (const {tr, entry} of matchedEntries) {
					const cachedEv = takeCachedControlEvent(tr.tool_use_id);
					const resolved = targetRun.bridge.resolveToolResult(tr.tool_use_id, tr, cachedEv);
					targetRun.unparkToolUseId(tr.tool_use_id);
					if (!resolved) {
						throw Object.assign(
							new Error(`Tool result "${tr.tool_use_id}" was already settled`),
							{httpStatus: 400, errorType: 'stale_tool_result'},
						);
					}

					if (!resolved.done) {
						fanOutNextItem = resolved.nextItem;
						break;
					}

					try {
						try {
							for (const frame of resolved.frames) {
								await targetRun.agentSession.sendAgentClientMessage(frame);
							}
						} finally {
							if (resolved.closeFrame) {
								try {
									await targetRun.agentSession.sendAgentClientMessage(resolved.closeFrame);
								} catch (_err) {
									void _err;
								}
							}
						}
					} finally {
						targetRun.stopExecHeartbeat(resolved.item.execMsgId);
						targetRun.agentSession.endLocalWork();
					}
				}

				if (fanOutNextItem) {
					targetRun.parkToolItem(fanOutNextItem);
					const usage = computeAnthropicUsage(targetRun.turnEnded, targetRun.liveUsed, targetRun.partialOutputTokens);
					await responder.finishWithToolUse(fanOutNextItem, usage);
					return;
				}

				targetRun.state = 'streaming';
				await targetRun.attachTurn(responder);
				return;
			}

			const historicalToolUseIds = collectHistoricalToolUseIds(body.messages);
			const staleRunsToEvict = new Set();
			for (const id of historicalToolUseIds) {
				const entry = suspendedRunsByToolUseId.get(id);
				if (entry) staleRunsToEvict.add(entry.run);
			}
			for (const staleRun of staleRunsToEvict) {
				await staleRun.abortAndCleanup('Evicted stale suspended run on new user turn');
			}

			const accessToken = await authService.getValidAccessToken({
				forceRefresh: false,
				signal: abortController.signal,
			});
			if (accessToken) secrets.push(accessToken);
			const allSecrets = secrets;

			let catalog = catalogService?.getCachedCatalog?.() ?? null;
			if (!catalog || catalog.fetchedAt === null) {
				if (catalogService?.refresh) {
					await catalogService.refresh({signal: abortController.signal});
					catalog = catalogService.getCachedCatalog();
				}
			}
			const resolved = resolveRequestedModel(body.model, effort, catalog, {
				thinking: body.thinking,
			});

			let effectiveContextWindow = resolved.modelEntry?.contextWindow?.effectiveTokens ?? 200_000;
			if (home) {
				try {
					const limits = readContextLimitsState(home).limits;
					const observed = limits[resolved.modelId]?.maxTokens ?? limits[resolved.wireModelId]?.maxTokens;
					if (Number.isSafeInteger(observed) && observed > 0) {
						effectiveContextWindow = observed;
					}
				} catch (_err) {
					void _err;
				}
			}
			const admitted = admitCursorHistory({
				system: body.system,
				messages: body.messages,
				contextWindow: effectiveContextWindow,
				measureBytes: (candidateSystem, candidateMessages) =>
					measureRootPromptBlobBytes({
						system: candidateSystem,
						messages: candidateMessages,
						tools: body.tools ?? [],
						modelId: resolved.modelId,
					}),
			});

			const prompt = buildRootPromptMessagesJson({
				system: admitted.system,
				messages: admitted.messages,
				tools: body.tools ?? [],
				modelId: resolved.modelId,
			});

			const baseConversationKey = resolveBaseConversationKey(req, body, sessionKey);
			let convEntry = effectiveRotationStore.getOrCreate(baseConversationKey);
			let wireConversationId = convEntry.wireConversationId;

			const responder = createTurnResponder({
				res,
				isStream,
				messageId,
				model: body.model,
				secrets: allSecrets,
				signal: abortController.signal,
			});
			activeResponder = responder;

			if (typeof runAgent === 'function') {
				let liveUsed = 0;
				let partialOutputTokens = 0;
				let turnEnded = null;
				const execCustom = (token, cid) =>
					runAgent({
						baseUrl: apiBaseUrl,
						accessToken: token,
						conversationId: cid,
						requestedModel: resolved.requestedModel,
						modelDetails: resolved.modelDetails,
						rootPromptBlobs: prompt.blobs,
						rootPromptBlobIds: prompt.blobIds,
						requestContextTools: body.tools ?? [],
						userMessageText: prompt.latestUserText,
						signal: abortController.signal,
						connect,
						onInteractionUpdate: (u) => {
							if (u?.turn_ended) turnEnded = u.turn_ended;
							if (u?.token_delta && Number.isFinite(Number(u.token_delta.tokens))) {
								partialOutputTokens += Math.max(0, Math.trunc(Number(u.token_delta.tokens)));
							}
							responder.handleInteractionUpdate(u);
						},
						onCheckpoint: (cp) => {
							const td = cp?.token_details ?? cp?.tokenDetails;
							const used = Number(td?.used_tokens ?? td?.usedTokens ?? 0);
							if (Number.isSafeInteger(used) && used > 0) liveUsed = used;
							const maxTokens = td?.max_tokens ?? td?.maxTokens;
							if (Number.isSafeInteger(maxTokens) && maxTokens > 0) {
								if (typeof catalogService?.recordObservedContextLimit === 'function') {
									catalogService.recordObservedContextLimit(resolved.modelId, maxTokens);
								} else if (home) {
									recordObservedContextLimit(home, resolved.modelId, maxTokens, clock());
								}
							}
						},
					});
				await execCustom(accessToken, wireConversationId);
				if (!abortController.signal.aborted && !responder.finished) {
					await responder.finishWithEndTurn(
						computeAnthropicUsage(turnEnded, liveUsed, partialOutputTokens),
						'end_turn',
					);
				}
				return;
			}

			const startRun = async (token, currentWireId, onRunCreated) => {
				if (abortController.signal.aborted || res.destroyed) {
					return;
				}
				if (loggingOut || shuttingDown) {
					throw Object.assign(
						new Error(
							loggingOut
								? 'Cursor logout is in progress; sign in again after logout completes'
								: 'Cursor local proxy daemon is shutting down',
						),
						{
							httpStatus: loggingOut ? 401 : 503,
							errorType: loggingOut ? 'authentication_error' : 'service_unavailable',
						},
					);
				}
				const mcpToolDefs = buildMcpToolDefinitions(body.tools ?? []);
				const pinnedKeys = [];
				for (const [hex, bytes] of prompt.blobs.entries()) {
					effectiveBlobStore.put(currentWireId, bytes, {key: hex});
					pinnedKeys.push(hex);
				}
				const releasePinnedBlobs = effectiveBlobStore.pin(currentWireId, pinnedKeys);
				const releasePinnedConv = effectiveRotationStore.pin(baseConversationKey);

				const sessionSignal = connectOptions?.signal
					? AbortSignal.any([abortController.signal, connectOptions.signal])
					: abortController.signal;

				let agentSession;
				try {
					agentSession = await openAgentRunSession({
						baseUrl: apiBaseUrl,
						accessToken: token,
						conversationId: currentWireId,
						requestedModel: resolved.requestedModel,
						modelDetails: resolved.modelDetails,
						rootPromptBlobs: effectiveBlobStore.createConversationView(currentWireId),
						rootPromptBlobIds: prompt.blobIds,
						requestContextTools: body.tools ?? [],
						userMessageText: prompt.latestUserText,
						connect,
						...connectOptions,
						signal: sessionSignal,
					});
				} catch (openErr) {
					releasePinnedBlobs();
					releasePinnedConv();
					throw openErr;
				}

				if (abortController.signal.aborted) {
					try {
						agentSession.abort('Client disconnected');
					} catch (_err) {
						void _err;
					}
					releasePinnedBlobs();
					releasePinnedConv();
					return;
				}

				const run = registerRunContext({
					sessionKey,
					baseConversationKey,
					wireConversationId: currentWireId,
					model: body.model,
					resolved,
					activeTools: body.tools ?? [],
					mcpToolDefs,
					agentSession,
					secrets: allSecrets,
					releasePinnedBlobs,
					releasePinnedConv,
				});
				onRunCreated?.(run);
				activeRunForDisconnect = run;
				if (abortController.signal.aborted) {
					await run.abortAndCleanup('Client disconnected');
					return;
				}
				await run.attachTurn(responder);
			};

			let currentToken = accessToken;
			let retriedAuth = false;

			for (;;) {
				let lastRun = null;
				try {
					await startRun(currentToken, wireConversationId, (r) => {
						lastRun = r;
					});
					break;
				} catch (err) {
					const classified = err instanceof CursorTransportError ? err : null;

					if (
						classified?.category === 'authentication' &&
						!retriedAuth &&
						!responder.sseStarted &&
						!abortController.signal.aborted
					) {
						retriedAuth = true;
						currentToken = await authService.getValidAccessToken({
							forceRefresh: true,
							signal: abortController.signal,
						});
						if (currentToken) allSecrets.push(currentToken);
						continue;
					}

					const turnUsage = lastRun
						? computeTurnUsageResult(lastRun.turnEnded, lastRun.liveUsed, lastRun.partialOutputTokens)
						: null;
					if (
						!responder.sseStarted &&
						!abortController.signal.aborted &&
						isZeroTokenResourceExhausted(err, turnUsage)
					) {
						const decision = effectiveRotationStore.recordZeroTokenExhausted(baseConversationKey);
						if (decision.action === 'compact') {
							throw new CursorTransportError(decision.message, {
								category: 'context',
								retryable: false,
								action: 'reduce_context_then_apply_rotation_policy',
								code: 'context_compaction_required',
								cause: err,
							});
						}
						if (decision.action === 'rotate') {
							wireConversationId = decision.wireConversationId;
							continue;
						}
						throw new CursorTransportError(decision.message, {
							category: 'context',
							retryable: false,
							action: 'reduce_context_then_apply_rotation_policy',
							code: 'conversation_poisoned',
							cause: err,
						});
					}

					throw err;
				}
			}
		} catch (err) {
			if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
				return;
			}
			if (activeResponder && !activeResponder.finished) {
				await activeResponder.finishWithError(err);
			} else {
				const mapped = mapErrorToHttp(err);
				sendError(res, mapped.status, mapped.type, mapped.message, secrets);
			}
		} finally {
			req.off('aborted', onDisconnect);
			req.off('close', onReqClose);
			res.off('close', onResClose);
			releaseStreamWork();
		}
	}

	async function handleAuthLogin(req, res, secrets) {
		const body = await readJsonBody(req, maxControlBodyBytes);
		const action = body.action;

		switch (action) {
			case 'pkce_start': {
				const result = authService.startPkceLogin();
				sendJson(res, 202, result, secrets);
				return;
			}
			case 'pkce_poll': {
				if (typeof body.operationId !== 'string' || !body.operationId) {
					sendError(res, 400, 'invalid_request_error', 'Missing operationId for pkce_poll', secrets);
					return;
				}
				const result = authService.pollPkceLogin(body.operationId);
				sendJson(res, 200, result, secrets);
				return;
			}
			case 'pkce_cancel': {
				if (typeof body.operationId !== 'string' || !body.operationId) {
					sendError(res, 400, 'invalid_request_error', 'Missing operationId for pkce_cancel', secrets);
					return;
				}
				const result = authService.cancelPkceLogin(body.operationId);
				sendJson(res, 200, result, secrets);
				return;
			}
			case 'api_key_exchange': {
				const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
				const extraSecrets = apiKey ? [...secrets, apiKey] : secrets;
				try {
					const result = await authService.exchangeApiKey(apiKey);
					sendJson(res, 200, result, extraSecrets);
				} catch (err) {
					const mapped = mapErrorToHttp(err);
					sendError(res, mapped.status, mapped.type, mapped.message, extraSecrets);
				}
				return;
			}
			case 'import_preview': {
				const source = body.source ?? 'cursor_app';
				const result = await authService.previewLocalImport({source});
				sendJson(res, 200, result, secrets);
				return;
			}
			case 'import_commit': {
				if (typeof body.operationId !== 'string' || !body.operationId) {
					sendError(res, 400, 'invalid_request_error', 'Missing operationId for import_commit', secrets);
					return;
				}
				if (typeof body.confirmAccount !== 'string' || !body.confirmAccount) {
					sendError(res, 400, 'invalid_request_error', 'Missing confirmAccount for import_commit', secrets);
					return;
				}
				const result = await authService.commitLocalImport({
					operationId: body.operationId,
					confirmAccount: body.confirmAccount,
				});
				sendJson(res, 200, result, secrets);
				return;
			}
			case 'import_cancel': {
				if (typeof body.operationId !== 'string' || !body.operationId) {
					sendError(res, 400, 'invalid_request_error', 'Missing operationId for import_cancel', secrets);
					return;
				}
				const result = authService.cancelLocalImport(body.operationId);
				sendJson(res, 200, result, secrets);
				return;
			}
			default:
				sendError(res, 400, 'invalid_request_error', `Unsupported login action: ${String(action ?? '')}`, secrets);
		}
	}

	async function abortAllActiveRuns(reason = 'Server shutting down') {
		for (const run of [...activeRuns]) {
			await run.abortAndCleanup(reason).catch(() => undefined);
		}
	}

	async function abortAndFlushAll(reason = 'Server shutting down') {
		await Promise.allSettled([
			abortAllActiveRuns(reason),
			Promise.resolve().then(() => authService?.abortAll?.()),
			Promise.resolve().then(() => catalogService?.abortAll?.(reason)),
		]);
		await Promise.allSettled([
			Promise.resolve().then(() => catalogService?.flush?.()),
			Promise.resolve().then(() => effectiveRotationStore?.flush?.()),
		]);
	}

	function stopIdleWatchdog() {
		if (idleWatchdogTimer !== null) {
			clearInterval(idleWatchdogTimer);
			idleWatchdogTimer = null;
		}
	}

	function triggerShutdown({mode = 'abort', timeoutMs = 5_000, reason = 'control_shutdown'} = {}) {
		if (shutdownPromise) return shutdownPromise;
		shuttingDown = true;
		shutdownMode = mode;
		stopIdleWatchdog();
		shutdownPromise = (async () => {
			if (mode === 'drain') {
				const deadline = clock() + Math.min(30_000, Math.max(1, timeoutMs));
				while (!isIdleNow() && clock() < deadline) {
					await new Promise((r) => setTimeout(r, 25));
				}
			}
			await abortAndFlushAll(reason === 'idle_timeout' ? 'Daemon idle timeout' : 'Daemon shutting down');
			if (reason === 'idle_timeout' && typeof onIdleShutdown === 'function') {
				await onIdleShutdown({reason, mode});
			} else if (typeof onShutdown === 'function') {
				await onShutdown({reason, mode});
			}
		})();
		return shutdownPromise;
	}

	function startIdleWatchdog() {
		stopIdleWatchdog();
		if (typeof onIdleShutdown !== 'function' && typeof onShutdown !== 'function') return;
		if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs <= 0) return;
		idleSinceMs = isIdleNow() ? clock() : null;
		const tickMs = Math.min(5_000, Math.max(10, Math.floor(idleTimeoutMs / 4)));
		idleWatchdogTimer = setInterval(() => {
			if (shuttingDown) {
				stopIdleWatchdog();
				return;
			}
			if (!isIdleNow()) {
				idleSinceMs = null;
				return;
			}
			if (idleSinceMs === null) {
				idleSinceMs = clock();
				return;
			}
			if (clock() - idleSinceMs >= idleTimeoutMs) {
				triggerShutdown({mode: 'abort', reason: 'idle_timeout'}).catch(() => undefined);
			}
		}, tickMs);
		idleWatchdogTimer.unref?.();
	}

	const server = http.createServer(async (req, res) => {
		const secrets = [secret];

		if (!isValidHostHeader(req.headers.host, boundPort)) {
			sendError(res, 403, 'forbidden', 'Invalid Host header; only 127.0.0.1:<port> or localhost:<port> is accepted', secrets);
			req.resume();
			return;
		}

		if (!authenticateRequest(req, secret)) {
			sendError(res, 401, 'authentication_error', 'Invalid local proxy credential', secrets);
			req.resume();
			return;
		}

		const urlObj = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
		const pathname = urlObj.pathname;
		const method = req.method ?? 'GET';

		try {
			if (method === 'GET' && pathname === '/control/status') {
				sendJson(res, 200, buildStatusPayload(), secrets);
				return;
			}

			if (method === 'POST' && pathname === '/control/shutdown') {
				const body = await readJsonBody(req, maxControlBodyBytes);
				const mode = body.mode ?? 'abort';
				if (mode !== 'abort' && mode !== 'drain') {
					throw invalidRequest('shutdown mode must be "abort" or "drain"');
				}
				const timeoutMs = body.timeoutMs ?? 5_000;
				if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000) {
					throw invalidRequest('shutdown timeoutMs must be an integer between 1 and 30000');
				}
				if (shuttingDown) {
					sendJson(res, 202, {ok: true, shuttingDown: true, mode: shutdownMode}, secrets);
					return;
				}
				shuttingDown = true;
				shutdownMode = mode;
				stopIdleWatchdog();
				let kicked = false;
				const kick = () => {
					if (kicked) return;
					kicked = true;
					triggerShutdown({mode, timeoutMs, reason: 'control_shutdown'}).catch(() => undefined);
				};
				res.once('finish', kick);
				sendJson(res, 202, {ok: true, shuttingDown: true, mode}, secrets);
				setImmediate(kick);
				return;
			}

			if (shuttingDown) {
				sendError(res, 503, 'service_unavailable', 'Cursor local proxy daemon is shutting down', secrets);
				req.resume();
				return;
			}

			if (method === 'POST' && pathname === '/control/auth/login') {
				if (loggingOut) {
					sendError(res, 409, 'conflict', 'Cursor logout is in progress; retry login after logout completes', secrets);
					req.resume();
					return;
				}
				try {
					await handleAuthLogin(req, res, secrets);
				} finally {
					updateIdleClock();
				}
				return;
			}

			if (method === 'POST' && pathname === '/control/auth/logout') {
				const acquiredLogoutGate = !loggingOut && !logoutInFlightPromise;
				if (acquiredLogoutGate) {
					loggingOut = true;
				}
				try {
					await readJsonBody(req, maxControlBodyBytes);
				} catch (err) {
					if (acquiredLogoutGate && !logoutInFlightPromise) {
						loggingOut = false;
					}
					throw err;
				}
				if (!logoutInFlightPromise) {
					loggingOut = true;
					logoutInFlightPromise = (async () => {
						try {
							await abortAllActiveRuns('Logged out of Cursor');
							if (catalogService?.abortAll) {
								await catalogService.abortAll('Catalog refresh aborted for logout');
							}
							const result = await authService.logout();
							effectiveRotationStore.clear();
							return result;
						} finally {
							loggingOut = false;
							logoutInFlightPromise = null;
							updateIdleClock();
						}
					})();
				}
				const result = await logoutInFlightPromise;
				sendJson(res, 200, result, secrets);
				return;
			}

			if (method === 'POST' && pathname === '/control/models/refresh') {
				if (loggingOut) {
					sendError(res, 409, 'conflict', 'Cursor logout is in progress; catalog refresh rejected', secrets);
					req.resume();
					return;
				}
				await readJsonBody(req, maxControlBodyBytes);
				if (loggingOut) {
					sendError(res, 409, 'conflict', 'Cursor logout is in progress; catalog refresh rejected', secrets);
					return;
				}
				try {
					const refreshed = await catalogService.refresh();
					sendJson(
						res,
						200,
						{
							ok: true,
							catalog: refreshed.catalog,
							models: refreshed.models,
						},
						secrets,
					);
				} finally {
					updateIdleClock();
				}
				return;
			}

			if (method === 'POST' && pathname === '/control/event') {
				await handleControlEvent(req, res, secrets);
				return;
			}

			if (method === 'POST' && pathname === '/v1/messages') {
				if (loggingOut) {
					sendError(res, 401, 'authentication_error', 'Cursor logout is in progress; sign in again after logout completes', secrets);
					req.resume();
					return;
				}
				await handleMessages(req, res, secrets);
				return;
			}

			if (method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
				if (loggingOut) {
					sendError(res, 409, 'conflict', 'Cursor logout is in progress', secrets);
					req.resume();
					return;
				}
				const forceRefresh = urlObj.searchParams.get('refresh') === '1';
				try {
					const models = await catalogService.getModels({
						refresh: forceRefresh,
						timeoutMs: forceRefresh ? MODELS_REFRESH_PROBE_TIMEOUT_MS : undefined,
					});
					sendJson(res, 200, models, secrets);
				} finally {
					updateIdleClock();
				}
				return;
			}

			sendError(res, 404, 'not_found', `Route not found: ${method} ${pathname}`, secrets);
		} catch (err) {
			const mapped = mapErrorToHttp(err);
			sendError(res, mapped.status, mapped.type, mapped.message, secrets);
		}
	});

	return {
		server,
		blobStore: effectiveBlobStore,
		rotationStore: effectiveRotationStore,
		get port() {
			return boundPort;
		},
		listen(port = 0) {
			return new Promise((resolve, reject) => {
				server.once('error', reject);
				server.listen(port, '127.0.0.1', () => {
					server.off('error', reject);
					const addr = server.address();
					boundPort = typeof addr === 'object' && addr ? addr.port : port;
					startedAtMs = clock();
					startIdleWatchdog();
					resolve(boundPort);
				});
			});
		},
		async close() {
			shuttingDown = true;
			stopIdleWatchdog();
			clearInterval(reaperInterval);
			await abortAndFlushAll('Server shutting down');
			if (typeof server.closeAllConnections === 'function') {
				server.closeAllConnections();
			}
			return new Promise((resolve) => {
				server.close(() => resolve());
			});
		},
	};
}
