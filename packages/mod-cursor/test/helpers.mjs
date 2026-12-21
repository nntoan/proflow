
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {chmodSync, mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const NETWORK_GUARD_KEY = Symbol.for('proflow.mod_cursor.no_external_network_guard');

function extractTargetHost(target) {
	if (typeof target === 'string') {
		try {
			return new URL(target).hostname.toLowerCase();
		} catch {
			return target.toLowerCase();
		}
	}
	if (target instanceof URL) {
		return target.hostname.toLowerCase();
	}
	if (target && typeof target === 'object') {
		if (typeof target.url === 'string') {
			try {
				return new URL(target.url).hostname.toLowerCase();
			} catch {
				return target.url.toLowerCase();
			}
		}
		const h = target.hostname ?? target.host;
		if (typeof h === 'string') {
			return h.replace(/:\d+$/, '').toLowerCase();
		}
	}
	return 'localhost';
}

function assertLoopbackTarget(apiName, target) {
	const host = extractTargetHost(target);
	if (!LOOPBACK_HOSTS.has(host)) {
		throw new assert.AssertionError({
			message: `Forbidden live external network call during tests via ${apiName}: host "${host}" is not loopback`,
		});
	}
}

export function installNoExternalNetworkGuard() {
	if (globalThis[NETWORK_GUARD_KEY]) return;
	globalThis[NETWORK_GUARD_KEY] = true;

	if (typeof globalThis.fetch === 'function') {
		const origFetch = globalThis.fetch.bind(globalThis);
		globalThis.fetch = function guardedFetch(input, init) {
			assertLoopbackTarget('fetch', input);
			return origFetch(input, init);
		};
	}

	const origHttpRequest = http.request.bind(http);
	http.request = function guardedHttpRequest(urlOrOpts, ...rest) {
		assertLoopbackTarget('http.request', urlOrOpts);
		return origHttpRequest(urlOrOpts, ...rest);
	};

	const origHttpsRequest = https.request.bind(https);
	https.request = function guardedHttpsRequest(urlOrOpts, ...rest) {
		assertLoopbackTarget('https.request', urlOrOpts);
		return origHttpsRequest(urlOrOpts, ...rest);
	};

	const origHttp2Connect = http2.connect.bind(http2);
	http2.connect = function guardedHttp2Connect(authority, ...rest) {
		assertLoopbackTarget('http2.connect', authority);
		return origHttp2Connect(authority, ...rest);
	};
}

installNoExternalNetworkGuard();

function encodeConnectFrame(payload, flags = 0) {
	const bytes = payload instanceof Uint8Array ? payload : Buffer.from(payload);
	const out = Buffer.allocUnsafe(5 + bytes.byteLength);
	out[0] = flags & 0xff;
	out.writeUInt32BE(bytes.byteLength, 1);
	out.set(bytes, 5);
	return out;
}

export function createTempHome(prefix = 'mod-cursor-test-') {
	const home = mkdtempSync(join(tmpdir(), prefix));
	const commandcodeDir = join(home, '.commandcode');
	mkdirSync(commandcodeDir, {mode: 0o700});
	chmodSync(commandcodeDir, 0o700);
	return {
		home,
		commandcodeDir,
		cleanup() {
			rmSync(home, {recursive: true, force: true});
		},
	};
}

export function createFakeClock(startMs = Date.UTC(2026, 11, 18, 12, 0, 0)) {
	let current = Number(startMs);
	if (!Number.isFinite(current)) {
		throw new TypeError(`Invalid fake clock startMs: ${startMs}`);
	}
	return {
		now() {
			return current;
		},
		advance(ms) {
			const delta = Number(ms);
			if (!Number.isFinite(delta)) {
				throw new TypeError(`Invalid fake clock advance delta: ${ms}`);
			}
			current += delta;
			return current;
		},
		set(ms) {
			const next = Number(ms);
			if (!Number.isFinite(next)) {
				throw new TypeError(`Invalid fake clock timestamp: ${ms}`);
			}
			current = next;
			return current;
		},
	};
}

export async function createMockHttp2ConnectServer(handlers = {}) {
	const requests = [];
	const sessions = new Set();
	const server = http2.createServer();

	server.on('session', (session) => {
		sessions.add(session);
		session.once('close', () => sessions.delete(session));
	});

	server.on('stream', (stream, headers) => {
		const path = String(headers[':path'] ?? '');
		const method = String(headers[':method'] ?? '');
		const record = {
			method,
			path,
			headers: {...headers},
			frames: [],
			rawChunks: [],
			body: Buffer.alloc(0),
		};
		requests.push(record);

		const ctx = {
			record,
			readBody() {
				return new Promise((resolve, reject) => {
					const chunks = [];
					stream.on('data', (chunk) => {
						const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
						record.rawChunks.push(buf);
						chunks.push(buf);
					});
					stream.once('end', () => {
						record.body = Buffer.concat(chunks);
						resolve(record.body);
					});
					stream.once('error', reject);
				});
			},
			readConnectFrames() {
				const frameQueue = [];
				const frameWaiters = [];
				let ended = false;
				let streamErr = null;
				let pending = Buffer.alloc(0);

				const wake = () => {
					while (frameWaiters.length > 0) {
						if (frameQueue.length > 0) {
							frameWaiters.shift().resolve({value: frameQueue.shift(), done: false});
						} else if (streamErr) {
							frameWaiters.shift().reject(streamErr);
						} else if (ended) {
							frameWaiters.shift().resolve({value: undefined, done: true});
						} else {
							break;
						}
					}
				};

				const onData = (chunk) => {
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					record.rawChunks.push(buf);
					pending = pending.length === 0 ? buf : Buffer.concat([pending, buf]);
					while (pending.length >= 5) {
						const flags = pending[0];
						const len = pending.readUInt32BE(1);
						if (pending.length < 5 + len) break;
						const payload = new Uint8Array(pending.subarray(5, 5 + len));
						pending = pending.subarray(5 + len);
						const frame = {flags, payload};
						record.frames.push(frame);
						frameQueue.push(frame);
					}
					wake();
				};

				const onEnd = () => {
					ended = true;
					wake();
				};

				const onError = (err) => {
					streamErr = err;
					ended = true;
					wake();
				};

				stream.on('data', onData);
				stream.once('end', onEnd);
				stream.once('error', onError);

				return {
					[Symbol.asyncIterator]() {
						return {
							next() {
								if (frameQueue.length > 0) {
									return Promise.resolve({value: frameQueue.shift(), done: false});
								}
								if (streamErr) {
									return Promise.reject(streamErr);
								}
								if (ended) {
									return Promise.resolve({value: undefined, done: true});
								}
								return new Promise((resolve, reject) => {
									frameWaiters.push({resolve, reject});
								});
							},
							return() {
								stream.off('data', onData);
								stream.off('end', onEnd);
								stream.off('error', onError);
								ended = true;
								return Promise.resolve({value: undefined, done: true});
							},
						};
					},
				};
			},
			sendConnectFrame(payload, flags = 0) {
				stream.write(encodeConnectFrame(payload, flags));
			},
			sendConnectEndStream(obj = {}) {
				const json = Buffer.from(JSON.stringify(obj), 'utf8');
				stream.write(encodeConnectFrame(json, 0x02));
				stream.end();
			},
			sendUnaryProto(payload, options = {}) {
				const {status = 200, contentType = 'application/proto', extraHeaders = {}} = options;
				stream.respond({
					':status': status,
					'content-type': contentType,
					...extraHeaders,
				});
				stream.end(payload instanceof Uint8Array ? Buffer.from(payload) : Buffer.from(payload ?? ''));
			},
			sendConnectUnary(payload, options = {}) {
				const {
					status = 200,
					endStream = {},
					contentType = 'application/connect+proto',
					extraHeaders = {},
				} = options;
				stream.respond({
					':status': status,
					'content-type': contentType,
					...extraHeaders,
				});
				if (payload !== null && payload !== undefined) {
					stream.write(encodeConnectFrame(payload, 0x00));
				}
				const json = Buffer.from(JSON.stringify(endStream), 'utf8');
				stream.end(encodeConnectFrame(json, 0x02));
			},
		};

		const fn =
			typeof handlers === 'function'
				? handlers
				: (handlers[path] ?? handlers['*']);

		if (!fn) {
			stream.respond({':status': 404, 'content-type': 'application/json'});
			stream.end(JSON.stringify({code: 'not_found', message: `Unhandled mock path: ${path}`}));
			return;
		}

		Promise.resolve(fn(stream, headers, ctx)).catch((err) => {
			if (!stream.closed && !stream.destroyed) {
				try {
					if (!stream.headersSent) {
						stream.respond({':status': 500, 'content-type': 'application/json'});
					}
					stream.end(JSON.stringify({code: 'internal', message: err?.message ?? String(err)}));
				} catch {
					stream.destroy();
				}
			}
		});
	});

	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});

	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;
	const url = `http://127.0.0.1:${port}`;

	return {
		server,
		port,
		url,
		requests,
		close() {
			for (const session of sessions) {
				try {
					session.destroy();
				} catch (_err) {
					void _err;
				}
			}
			sessions.clear();
			return new Promise((resolve) => {
				server.close(() => resolve());
			});
		},
	};
}

export async function createMockHttpServer(handler = {}) {
	const requests = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		req.on('end', () => {
			const body = Buffer.concat(chunks);
			const record = {
				method: req.method,
				url: req.url,
				headers: {...req.headers},
				body,
			};
			requests.push(record);

			const pathname = (req.url ?? '/').split('?')[0];
			const fn =
				typeof handler === 'function'
					? handler
					: (handler[`${req.method} ${pathname}`] ?? handler[pathname] ?? handler['*']);

			if (!fn) {
				res.statusCode = 404;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({error: `Unhandled mock route: ${req.method} ${req.url}`}));
				return;
			}

			Promise.resolve(fn(req, res, {body, record})).catch((err) => {
				if (!res.headersSent) {
					res.statusCode = 500;
					res.setHeader('content-type', 'application/json');
				}
				if (!res.writableEnded) {
					res.end(JSON.stringify({error: err?.message ?? String(err)}));
				}
			});
		});
	});

	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});

	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;
	const url = `http://127.0.0.1:${port}`;

	return {
		server,
		port,
		url,
		requests,
		close() {
			if (typeof server.closeAllConnections === 'function') {
				server.closeAllConnections();
			}
			return new Promise((resolve) => {
				server.close(() => resolve());
			});
		},
	};
}

export function assertRedacted(text, secrets) {
	const haystack = String(text ?? '');
	let index = 0;
	for (const secret of secrets) {
		if (typeof secret === 'string' && secret.length > 0 && haystack.includes(secret)) {
			assert.fail(
				`Secret #${index} (length ${secret.length}) leaked into output`,
			);
		}
		index += 1;
	}
}

export function makeJwt(payload = {}, header = {alg: 'HS256', typ: 'JWT'}) {
	const enc = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
	const sig = crypto.createHash('sha256').update(`${enc(header)}.${enc(payload)}`).digest('base64url');
	return `${enc(header)}.${enc(payload)}.${sig}`;
}

export function makeHexSecret() {
	return crypto.randomBytes(32).toString('hex');
}
