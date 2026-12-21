
import {createHash} from 'node:crypto';
import {CursorTransportError} from './connect.mjs';

export const DEFAULT_MAX_CONVERSATIONS = 64;
export const DEFAULT_MAX_BYTES_PER_CONVERSATION = 256 * 1024 * 1024; 
export const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024; 

function normalizeKey(key) {
	if (typeof key === 'string') return key.trim().toLowerCase();
	if (key instanceof Uint8Array) return Buffer.from(key).toString('hex');
	return '';
}

function toUint8Array(data) {
	if (data instanceof Uint8Array) return new Uint8Array(data);
	if (typeof data === 'string') return new TextEncoder().encode(data);
	return new Uint8Array(data ?? 0);
}

function digestMismatchError(providedHex, computedHex) {
	return new CursorTransportError(
		`KV blob SHA-256 digest mismatch: provided key "${providedHex || '<empty>'}" does not match content digest "${computedHex}"`,
		{
			category: 'malformed_protocol',
			retryable: false,
			action: 'report_protocol_failure_without_retry_loop',
			code: 'kv_blob_digest_mismatch',
		},
	);
}

function capacityError(message) {
	return new CursorTransportError(message, {
		category: 'capacity',
		retryable: false,
		action: 'retry_later_or_select_another_available_model',
		code: 'kv_blob_capacity_exceeded',
	});
}

function hasPinnedEntry(conv) {
	for (const entry of conv.entries.values()) {
		if (entry.pinCount > 0) return true;
	}
	return false;
}

function evictableBytesInConversation(conv) {
	let sum = 0;
	for (const entry of conv.entries.values()) {
		if (entry.pinCount === 0) sum += entry.bytes.byteLength;
	}
	return sum;
}

export function createConversationBlobStore({
	maxConversations = DEFAULT_MAX_CONVERSATIONS,
	maxBytesPerConversation = DEFAULT_MAX_BYTES_PER_CONVERSATION,
	maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
	now = () => Date.now(),
} = {}) {
	if (!Number.isSafeInteger(maxConversations) || maxConversations <= 0) {
		throw new RangeError('maxConversations must be a positive safe integer');
	}
	if (!Number.isSafeInteger(maxBytesPerConversation) || maxBytesPerConversation <= 0) {
		throw new RangeError('maxBytesPerConversation must be a positive safe integer');
	}
	if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes <= 0) {
		throw new RangeError('maxTotalBytes must be a positive safe integer');
	}

	const conversations = new Map();
	let totalBytes = 0;
	let accessSeq = 0;

	function nextTick() {
		accessSeq += 1;
		return now() * 1_000_000 + (accessSeq % 1_000_000);
	}

	function touchConversation(convId, conv) {
		conversations.delete(convId);
		conv.lastAccessAt = nextTick();
		conversations.set(convId, conv);
	}

	function touchBlob(conv, hex, entry) {
		conv.entries.delete(hex);
		entry.lastAccessAt = nextTick();
		conv.entries.set(hex, entry);
	}

	function removeBlob(convId, conv, hex) {
		const existing = conv.entries.get(hex);
		if (!existing) return 0;
		const size = existing.bytes.byteLength;
		conv.entries.delete(hex);
		conv.totalBytes -= size;
		totalBytes -= size;
		if (conv.entries.size === 0) {
			conversations.delete(convId);
		}
		return size;
	}

	function totalEvictableBytes() {
		let sum = 0;
		for (const conv of conversations.values()) {
			sum += evictableBytesInConversation(conv);
		}
		return sum;
	}

	function findEvictableConversation(excludeId = null) {
		for (const [id, conv] of conversations.entries()) {
			if (id === excludeId) continue;
			if (!hasPinnedEntry(conv)) {
				return {id, conv};
			}
		}
		return null;
	}

	function findGlobalOldestEvictableBlob() {
		let best = null;
		for (const [convId, conv] of conversations.entries()) {
			for (const [hex, entry] of conv.entries.entries()) {
				if (entry.pinCount > 0) continue;
				if (!best || entry.lastAccessAt < best.entry.lastAccessAt) {
					best = {convId, conv, hex, entry};
				}
				break;
			}
		}
		return best;
	}

	function put(convId, data, {key, pin: shouldPin = false} = {}) {
		if (typeof convId !== 'string' || convId.length === 0) {
			throw new TypeError('convId must be a non-empty string');
		}
		const bytes = toUint8Array(data);
		const digest = new Uint8Array(createHash('sha256').update(bytes).digest());
		const computedHex = Buffer.from(digest).toString('hex');
		const hex = key !== undefined ? normalizeKey(key) : computedHex;
		if (!hex) {
			throw new TypeError('Blob key must be a non-empty hex string or Uint8Array');
		}
		if (key !== undefined && hex !== computedHex) {
			throw digestMismatchError(hex, computedHex);
		}

		const size = bytes.byteLength;
		if (size > maxBytesPerConversation) {
			throw capacityError(
				`Blob size (${size} bytes) exceeds per-conversation limit (${maxBytesPerConversation} bytes); retry later or select another available model.`,
			);
		}
		if (size > maxTotalBytes) {
			throw capacityError(
				`Blob size (${size} bytes) exceeds process-wide blob store limit (${maxTotalBytes} bytes); retry later or select another available model.`,
			);
		}

		let conv = conversations.get(convId);

		if (conv && conv.entries.has(hex)) {
			const existing = conv.entries.get(hex);
			if (existing.bytes.byteLength === size) {
				existing.bytes = bytes;
				if (shouldPin) existing.pinCount += 1;
				touchBlob(conv, hex, existing);
				touchConversation(convId, conv);
				return {hex, digest: new Uint8Array(digest), bytes: new Uint8Array(bytes)};
			}
		}

		const existingEntry = conv?.entries.get(hex) ?? null;
		const deltaBytes = existingEntry ? size - existingEntry.bytes.byteLength : size;

		if (!conv && conversations.size >= maxConversations) {
			const candidate = findEvictableConversation(convId);
			if (!candidate) {
				throw capacityError(
					`Conversation blob store reached maxConversations (${maxConversations}) with all conversations pinned in-flight; retry later or select another available model.`,
				);
			}
		}

		if (conv && deltaBytes > 0) {
			const evictableInConv =
				evictableBytesInConversation(conv) -
				(existingEntry && existingEntry.pinCount === 0 ? existingEntry.bytes.byteLength : 0);
			const pinnedInConv = conv.totalBytes - evictableInConv - (existingEntry ? existingEntry.bytes.byteLength : 0);
			if (pinnedInConv + size > maxBytesPerConversation) {
				throw capacityError(
					`Conversation "${convId}" blob store capacity (${maxBytesPerConversation} bytes) exceeded by pinned in-flight entries; retry later or select another available model.`,
				);
			}
		}

		if (deltaBytes > 0) {
			const evictableAll =
				totalEvictableBytes() -
				(existingEntry && existingEntry.pinCount === 0 ? existingEntry.bytes.byteLength : 0);
			const pinnedAll = totalBytes - evictableAll - (existingEntry ? existingEntry.bytes.byteLength : 0);
			if (pinnedAll + size > maxTotalBytes) {
				throw capacityError(
					`Process-wide KV blob store capacity (${maxTotalBytes} bytes) exceeded by pinned in-flight entries; retry later or select another available model.`,
				);
			}
		}


		if (!conv) {
			while (conversations.size >= maxConversations) {
				const victim = findEvictableConversation(convId);
				if (!victim) {
					throw capacityError(
						`Conversation blob store reached maxConversations (${maxConversations}) with all conversations pinned in-flight.`,
					);
				}
				totalBytes -= victim.conv.totalBytes;
				conversations.delete(victim.id);
			}
			conv = {
				conversationKey: convId,
				entries: new Map(),
				totalBytes: 0,
				lastAccessAt: nextTick(),
			};
			conversations.set(convId, conv);
		}

		if (existingEntry) {
			const oldPinCount = existingEntry.pinCount;
			conv.entries.delete(hex);
			conv.totalBytes -= existingEntry.bytes.byteLength;
			totalBytes -= existingEntry.bytes.byteLength;
			existingEntry._preservedPinCount = oldPinCount;
		}

		while (conv.totalBytes + size > maxBytesPerConversation) {
			let evicted = false;
			for (const [entryHex, entry] of conv.entries.entries()) {
				if (entry.pinCount === 0) {
					conv.entries.delete(entryHex);
					conv.totalBytes -= entry.bytes.byteLength;
					totalBytes -= entry.bytes.byteLength;
					evicted = true;
					break;
				}
			}
			if (!evicted) {
				throw capacityError(
					`Conversation "${convId}" blob store capacity (${maxBytesPerConversation} bytes) exceeded by pinned in-flight entries.`,
				);
			}
		}

		while (totalBytes + size > maxTotalBytes) {
			const victim = findGlobalOldestEvictableBlob();
			if (!victim) {
				throw capacityError(
					`Process-wide KV blob store capacity (${maxTotalBytes} bytes) exceeded by pinned in-flight entries.`,
				);
			}
			victim.conv.entries.delete(victim.hex);
			victim.conv.totalBytes -= victim.entry.bytes.byteLength;
			totalBytes -= victim.entry.bytes.byteLength;
			if (victim.conv.entries.size === 0 && victim.convId !== convId) {
				conversations.delete(victim.convId);
			}
		}

		const nextEntry = {
			bytes,
			pinCount: (existingEntry?._preservedPinCount ?? 0) + (shouldPin ? 1 : 0),
			lastAccessAt: nextTick(),
		};
		conv.entries.set(hex, nextEntry);
		conv.totalBytes += size;
		totalBytes += size;
		touchConversation(convId, conv);

		return {hex, digest: new Uint8Array(digest), bytes: new Uint8Array(bytes)};
	}

	function set(convId, key, data, opts = {}) {
		return put(convId, data, {...opts, key});
	}

	function get(convId, key) {
		const conv = conversations.get(convId);
		if (!conv) return undefined;
		const hex = normalizeKey(key);
		const entry = conv.entries.get(hex);
		if (!entry) return undefined;
		touchBlob(conv, hex, entry);
		touchConversation(convId, conv);
		return new Uint8Array(entry.bytes);
	}

	function has(convId, key) {
		const conv = conversations.get(convId);
		if (!conv) return false;
		const hex = normalizeKey(key);
		return conv.entries.has(hex);
	}

	function pin(convId, keys) {
		const conv = conversations.get(convId);
		const keyList = Array.isArray(keys)
			? keys
			: typeof keys === 'string' || keys instanceof Uint8Array
				? [keys]
				: keys
					? [...keys]
					: [];
		const normalizedKeys = keyList.map(normalizeKey).filter(Boolean);
		if (conv) {
			for (const hex of normalizedKeys) {
				const entry = conv.entries.get(hex);
				if (entry) {
					entry.pinCount += 1;
				}
			}
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			unpin(convId, normalizedKeys);
		};
	}

	function unpin(convId, keys) {
		const conv = conversations.get(convId);
		if (!conv) return;
		const keyList = Array.isArray(keys)
			? keys
			: typeof keys === 'string' || keys instanceof Uint8Array
				? [keys]
				: keys
					? [...keys]
					: [];
		for (const rawKey of keyList) {
			const hex = normalizeKey(rawKey);
			const entry = conv.entries.get(hex);
			if (entry && entry.pinCount > 0) {
				entry.pinCount -= 1;
			}
		}
	}

	function copyConversation(fromId, toId) {
		if (fromId === toId) return 0;
		const src = conversations.get(fromId);
		if (!src) return 0;
		let copied = 0;
		for (const [hex, entry] of src.entries.entries()) {
			put(toId, entry.bytes, {key: hex, pin: false});
			copied += 1;
		}
		return copied;
	}

	function deleteConversation(convId) {
		const conv = conversations.get(convId);
		if (!conv) return false;
		totalBytes -= conv.totalBytes;
		conversations.delete(convId);
		return true;
	}

	function createConversationView(convId) {
		return {
			get(key) {
				return get(convId, key);
			},
			set(key, bytes) {
				put(convId, bytes, {key});
				return this;
			},
			has(key) {
				return has(convId, key);
			},
		};
	}

	function stats() {
		const convStats = {};
		for (const [id, conv] of conversations.entries()) {
			let pinnedCount = 0;
			for (const entry of conv.entries.values()) {
				if (entry.pinCount > 0) pinnedCount += 1;
			}
			convStats[id] = {
				entryCount: conv.entries.size,
				totalBytes: conv.totalBytes,
				pinnedCount,
			};
		}
		return {
			conversationCount: conversations.size,
			totalBytes,
			maxConversations,
			maxBytesPerConversation,
			maxTotalBytes,
			conversations: convStats,
		};
	}

	return {
		put,
		set,
		get,
		has,
		pin,
		unpin,
		copyConversation,
		deleteConversation,
		createConversationView,
		stats,
	};
}
