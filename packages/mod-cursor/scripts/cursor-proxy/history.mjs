
export const CURSOR_TOOL_RESULT_MAX_GRAPHEMES = 2_000;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000;
export const TOOL_RESULT_BLANKED_MARKER = '[earlier tool result blanked to fit context budget]';

const graphemeSegmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

export function countGraphemes(text) {
	const str = typeof text === 'string' ? text : String(text ?? '');
	if (str.length === 0) return 0;
	let count = 0;
	for (const _seg of graphemeSegmenter.segment(str)) {
		count += 1;
	}
	return count;
}

function buildTruncationMarker(max, omitted) {
	return `\n[tool result truncated: capped at ${max} graphemes (${omitted} omitted)]`;
}

export function capGraphemes(text, max = CURSOR_TOOL_RESULT_MAX_GRAPHEMES) {
	const str = typeof text === 'string' ? text : String(text ?? '');
	const limit = Number.isInteger(max) && max >= 0 ? max : CURSOR_TOOL_RESULT_MAX_GRAPHEMES;
	if (str.length === 0) return str;

	let count = 0;
	let cutIndex = -1;
	for (const seg of graphemeSegmenter.segment(str)) {
		if (count === limit) {
			cutIndex = seg.index;
		}
		count += 1;
	}

	if (count <= limit) {
		return str;
	}

	const kept = cutIndex >= 0 ? str.slice(0, cutIndex) : '';
	return `${kept}${buildTruncationMarker(limit, count - limit)}`;
}

function capToolResultContent(content, maxGraphemes) {
	if (typeof content === 'string') {
		const capped = capGraphemes(content, maxGraphemes);
		return {content: capped, truncated: capped !== content};
	}
	if (!Array.isArray(content)) {
		return {content, truncated: false};
	}

	let remaining = maxGraphemes;
	let anyTruncated = false;
	let omittedTotal = 0;
	const outBlocks = [];

	for (const block of content) {
		if (!block || typeof block !== 'object') {
			outBlocks.push(block);
			continue;
		}
		if (block.type !== 'text' || typeof block.text !== 'string') {
			outBlocks.push({...block});
			continue;
		}

		const segCount = countGraphemes(block.text);
		if (segCount <= remaining) {
			remaining -= segCount;
			outBlocks.push({...block});
		} else {
			anyTruncated = true;
			const omitted = segCount - remaining;
			omittedTotal += omitted;
			if (remaining > 0) {
				let seen = 0;
				let cutIndex = block.text.length;
				for (const seg of graphemeSegmenter.segment(block.text)) {
					if (seen === remaining) {
						cutIndex = seg.index;
						break;
					}
					seen += 1;
				}
				outBlocks.push({
					...block,
					text: `${block.text.slice(0, cutIndex)}${buildTruncationMarker(maxGraphemes, omitted)}`,
				});
				remaining = 0;
			} else {
				outBlocks.push({
					...block,
					text: `[tool result block omitted: exceeded ${maxGraphemes} grapheme cap (${omitted} omitted)]`,
				});
			}
		}
	}

	if (anyTruncated && omittedTotal > 0) {
		return {content: outBlocks, truncated: true};
	}
	return {content: outBlocks, truncated: false};
}

function cloneMessageWithCappedToolResults(msg, maxGraphemes, stats) {
	if (!msg || typeof msg !== 'object') return msg;
	if (!Array.isArray(msg.content)) {
		return {...msg};
	}

	const nextContent = msg.content.map((block) => {
		if (!block || typeof block !== 'object') return block;

		if (block.type === 'tool_result') {
			const {content, truncated} = capToolResultContent(block.content, maxGraphemes);
			if (truncated) stats.cappedResultCount += 1;
			return {...block, content};
		}

		if (block.type === 'tool-result' && typeof block.result === 'string') {
			const capped = capGraphemes(block.result, maxGraphemes);
			if (capped !== block.result) stats.cappedResultCount += 1;
			return {...block, result: capped};
		}

		return {...block};
	});

	return {...msg, content: nextContent};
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

function estimateVercelKvPromptBytes(system, messages, overheadBytes = 0) {
	const serializedMessages = [];
	const toolNameById = new Map();

	for (const msg of Array.isArray(messages) ? messages : []) {
		if (!msg || typeof msg !== 'object') continue;
		if (msg.role === 'user') {
			if (typeof msg.content === 'string') {
				serializedMessages.push({role: 'user', content: msg.content});
			} else if (Array.isArray(msg.content)) {
				const toolResults = [];
				const userParts = [];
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
		} else if (msg.role === 'tool' || msg.role === 'system') {
			serializedMessages.push(msg);
		}
	}

	const hostSystemText = normalizeSystemPromptText(system);
	if (hostSystemText.length > 0) {
		serializedMessages.push({
			role: 'system',
			content: hostSystemText,
		});
	}

	const seen = new Set();
	let totalBytes = overheadBytes;
	for (const entry of serializedMessages) {
		const json = JSON.stringify(entry);
		if (!seen.has(json)) {
			seen.add(json);
			totalBytes += Buffer.byteLength(json, 'utf8');
		}
	}
	return totalBytes;
}

const COMPOSER_MODEL_RE = /(?:^|[-_/])composer(?:[-_.\d]|$)/i;

function computeOperatingPrefixOverheadBytes(operatingPrefix, tools, modelId) {
	if (typeof operatingPrefix === 'string' && operatingPrefix.length > 0) {
		return Buffer.byteLength(JSON.stringify({role: 'system', content: operatingPrefix}), 'utf8');
	}
	if (!Array.isArray(tools) && !(typeof modelId === 'string' && modelId.length > 0)) {
		return 0;
	}
	const toolNames = Array.isArray(tools)
		? tools
				.map((t) => (t && typeof t.name === 'string' ? t.name.trim() : typeof t === 'string' ? t.trim() : ''))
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
	return Buffer.byteLength(JSON.stringify({role: 'system', content: lines.join('\n')}), 'utf8');
}

function collectEligibleToolResultRefs(messages) {
	const markerJsonBytes = Buffer.byteLength(JSON.stringify(TOOL_RESULT_BLANKED_MARKER), 'utf8');
	const refs = [];

	for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
		const msg = messages[msgIndex];
		if (!msg || !Array.isArray(msg.content)) continue;
		for (let blockIndex = 0; blockIndex < msg.content.length; blockIndex += 1) {
			const block = msg.content[blockIndex];
			if (!block || typeof block !== 'object') continue;

			if (block.type === 'tool_result') {
				const currentBytes = Buffer.byteLength(JSON.stringify(block.content ?? ''), 'utf8');
				if (currentBytes > markerJsonBytes) {
					refs.push({msgIndex, blockIndex, field: 'content', savings: currentBytes - markerJsonBytes});
				}
			} else if (block.type === 'tool-result') {
				const currentBytes = Buffer.byteLength(JSON.stringify(block.result ?? ''), 'utf8');
				if (currentBytes > markerJsonBytes) {
					refs.push({msgIndex, blockIndex, field: 'result', savings: currentBytes - markerJsonBytes});
				}
			}
		}
	}

	return refs;
}

function applyBlankPrefix(baseMessages, eligibleRefs, prefixCount) {
	if (prefixCount <= 0) return baseMessages;
	const blankSetByMsg = new Map();
	for (let i = 0; i < prefixCount; i += 1) {
		const ref = eligibleRefs[i];
		let list = blankSetByMsg.get(ref.msgIndex);
		if (!list) {
			list = [];
			blankSetByMsg.set(ref.msgIndex, list);
		}
		list.push(ref);
	}

	return baseMessages.map((msg, msgIndex) => {
		const refsForMsg = blankSetByMsg.get(msgIndex);
		if (!refsForMsg) return msg;
		const nextContent = msg.content.slice();
		for (const ref of refsForMsg) {
			nextContent[ref.blockIndex] = {
				...nextContent[ref.blockIndex],
				[ref.field]: TOOL_RESULT_BLANKED_MARKER,
			};
		}
		return {...msg, content: nextContent};
	});
}

export function admitCursorHistory({
	system,
	messages = [],
	contextWindow = DEFAULT_CONTEXT_WINDOW_TOKENS,
	maxGraphemes = CURSOR_TOOL_RESULT_MAX_GRAPHEMES,
	prefixBytes = 0,
	operatingPrefix,
	tools,
	modelId,
	measureBytes = null,
} = {}) {
	const safeWindow =
		typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0
			? contextWindow
			: DEFAULT_CONTEXT_WINDOW_TOKENS;
	const byteBudget = Math.floor(safeWindow * 4);
	const explicitPrefixBytes =
		typeof prefixBytes === 'number' && Number.isFinite(prefixBytes) && prefixBytes > 0
			? Math.trunc(prefixBytes)
			: 0;
	const hasCustomMeasure = typeof measureBytes === 'function';
	const overheadBytes = hasCustomMeasure
		? explicitPrefixBytes
		: explicitPrefixBytes + computeOperatingPrefixOverheadBytes(operatingPrefix, tools, modelId);
	const measureCandidate = hasCustomMeasure
		? (candSystem, candMessages) => measureBytes(candSystem, candMessages) + explicitPrefixBytes
		: (candSystem, candMessages) => estimateVercelKvPromptBytes(candSystem, candMessages, overheadBytes);

	const stats = {cappedResultCount: 0};
	const cappedMessages = Array.isArray(messages)
		? messages.map((m) => cloneMessageWithCappedToolResults(m, maxGraphemes, stats))
		: [];

	const initialBytes = measureCandidate(system, cappedMessages);
	if (initialBytes <= byteBudget) {
		return {
			state: stats.cappedResultCount > 0 ? 'tool_results_capped' : 'within_budget',
			system,
			messages: cappedMessages,
			estimatedBytes: initialBytes,
			overheadBytes,
			byteBudget,
			cappedResultCount: stats.cappedResultCount,
			blankedResultCount: 0,
		};
	}

	const eligibleRefs = collectEligibleToolResultRefs(cappedMessages);
	if (eligibleRefs.length === 0) {
		return {
			state: 'cannot_admit_without_deleting_turns',
			action: 'compact_then_rotate_policy',
			system,
			messages: cappedMessages,
			estimatedBytes: initialBytes,
			overheadBytes,
			byteBudget,
			cappedResultCount: stats.cappedResultCount,
			blankedResultCount: 0,
		};
	}

	const allBlankedMessages = applyBlankPrefix(cappedMessages, eligibleRefs, eligibleRefs.length);
	const allBlankedBytes = measureCandidate(system, allBlankedMessages);
	if (allBlankedBytes > byteBudget) {
		return {
			state: 'cannot_admit_without_deleting_turns',
			action: 'compact_then_rotate_policy',
			system,
			messages: allBlankedMessages,
			estimatedBytes: allBlankedBytes,
			overheadBytes,
			byteBudget,
			cappedResultCount: stats.cappedResultCount,
			blankedResultCount: eligibleRefs.length,
		};
	}

	let lo = 1;
	let hi = eligibleRefs.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const candidate = applyBlankPrefix(cappedMessages, eligibleRefs, mid);
		const candidateBytes = measureCandidate(system, candidate);
		if (candidateBytes <= byteBudget) {
			hi = mid;
		} else {
			lo = mid + 1;
		}
	}

	const finalMessages = applyBlankPrefix(cappedMessages, eligibleRefs, lo);
	const finalBytes = measureCandidate(system, finalMessages);

	return {
		state: 'oldest_results_blanked',
		system,
		messages: finalMessages,
		estimatedBytes: finalBytes,
		overheadBytes,
		byteBudget,
		cappedResultCount: stats.cappedResultCount,
		blankedResultCount: lo,
	};
}
