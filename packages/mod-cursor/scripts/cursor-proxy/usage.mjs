
function toNonNegInt(value) {
	if (typeof value === 'bigint') {
		if (value <= 0n) return 0;
		const asNum = Number(value);
		return Number.isSafeInteger(asNum) ? asNum : Number.MAX_SAFE_INTEGER;
	}
	if (typeof value === 'number') {
		if (!Number.isFinite(value) || value <= 0) return 0;
		return Math.trunc(value);
	}
	if (typeof value === 'string' && value.trim().length > 0) {
		const parsed = Number(value);
		if (!Number.isFinite(parsed) || parsed <= 0) return 0;
		return Math.trunc(parsed);
	}
	return 0;
}

export function normalizeTurnUsage({raw = null, liveUsed = 0} = {}) {
	const rawInput = toNonNegInt(raw?.input_tokens ?? raw?.inputTokens);
	const rawOutput = toNonNegInt(raw?.output_tokens ?? raw?.outputTokens);
	const rawCacheRead = toNonNegInt(raw?.cache_read_tokens ?? raw?.cacheReadTokens);
	const rawCacheWrite = toNonNegInt(raw?.cache_write_tokens ?? raw?.cacheWriteTokens);
	const rawReasoning = toNonNegInt(raw?.reasoning_tokens ?? raw?.reasoningTokens);
	const safeLiveUsed = toNonNegInt(liveUsed);

	const retainedRaw = {
		inputTokens: rawInput,
		outputTokens: rawOutput,
		cacheReadTokens: rawCacheRead,
		cacheWriteTokens: rawCacheWrite,
		reasoningTokens: rawReasoning,
	};

	let cacheReadTokens = rawCacheRead;
	const cacheWriteTokens = rawCacheWrite;
	const outputTokens = rawOutput;
	let uncachedInputTokens = Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens);
	let anomalousCacheRead = false;
	let cacheReadAssessment = {kind: 'normal'};
	let totalTokens = uncachedInputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

	// Cumulative cache-read anomaly guard: Cursor occasionally emits cumulative
	// session-wide cache_read_tokens across multi-step turns instead of per-turn
	// cache reads. Clamp reported cacheRead to 0 and bound input occupancy to
	// liveUsed so anomalous counters never trigger compaction or rotation.
	if (safeLiveUsed > 0 && cacheReadTokens > safeLiveUsed * 3) {
		anomalousCacheRead = true;
		cacheReadAssessment = {
			kind: 'anomalous_cumulative',
			rule: 'cacheReadTokens > liveUsedTokens * 3',
			rawCacheReadTokens: rawCacheRead,
		};
		cacheReadTokens = 0;
		uncachedInputTokens =
			cacheWriteTokens <= safeLiveUsed
				? Math.max(0, safeLiveUsed - cacheWriteTokens)
				: safeLiveUsed;
		totalTokens = safeLiveUsed + outputTokens;
	}

	return {
		raw: retainedRaw,
		normalized: {
			inputTokens: uncachedInputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			uncachedInputTokens,
			totalTokens,
		},
		liveUsedTokens: safeLiveUsed,
		anomalousCacheRead,
		cacheReadAssessment,
	};
}

export function toAnthropicUsage(usageOrNormalized) {
	const norm =
		usageOrNormalized && typeof usageOrNormalized === 'object' && usageOrNormalized.normalized
			? usageOrNormalized.normalized
			: (usageOrNormalized ?? {});

	const inputTokens = toNonNegInt(norm.uncachedInputTokens ?? norm.inputTokens ?? norm.input_tokens);
	const outputTokens = toNonNegInt(norm.outputTokens ?? norm.output_tokens);
	const cacheReadTokens = toNonNegInt(norm.cacheReadTokens ?? norm.cache_read_input_tokens);
	const cacheWriteTokens = toNonNegInt(norm.cacheWriteTokens ?? norm.cache_creation_input_tokens);

	return {
		input_tokens: inputTokens,
		output_tokens: outputTokens,
		cache_read_input_tokens: cacheReadTokens,
		cache_creation_input_tokens: cacheWriteTokens,
	};
}
