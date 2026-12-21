
import {randomBytes} from 'node:crypto';
import {platform, release} from 'node:os';
import {basename, join, resolve} from 'node:path';
import {decodeValue} from './proto.mjs';

const textDecoder = new TextDecoder('utf-8');

export const DEFAULT_READ_CACHE_MAX_BYTES = 16 * 1024 * 1024; 

export function createBoundedReadCache(maxBytes = DEFAULT_READ_CACHE_MAX_BYTES) {
	const limit = Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : DEFAULT_READ_CACHE_MAX_BYTES;
	const map = new Map();
	let totalBytes = 0;

	const normKey = (key) => (typeof key === 'string' && key.length > 0 ? resolve(key) : '');

	return {
		get size() {
			return map.size;
		},
		get totalBytes() {
			return totalBytes;
		},
		get maxBytes() {
			return limit;
		},
		has(key) {
			const k = normKey(key);
			return k.length > 0 && map.has(k);
		},
		get(key) {
			const k = normKey(key);
			const entry = map.get(k);
			if (!entry) return undefined;
			map.delete(k);
			map.set(k, entry);
			return entry.value;
		},
		set(key, value) {
			const k = normKey(key);
			if (!k) return this;
			const str = typeof value === 'string' ? value : String(value ?? '');
			const bytes = Buffer.byteLength(str, 'utf8');
			const existing = map.get(k);
			if (existing) {
				totalBytes -= existing.bytes;
				map.delete(k);
			}
			if (bytes > limit) {
				return this;
			}
			while (totalBytes + bytes > limit && map.size > 0) {
				const oldestKey = map.keys().next().value;
				const oldest = map.get(oldestKey);
				map.delete(oldestKey);
				totalBytes -= oldest.bytes;
			}
			map.set(k, {value: str, bytes});
			totalBytes += bytes;
			return this;
		},
		delete(key) {
			const k = normKey(key);
			const existing = map.get(k);
			if (!existing) return false;
			totalBytes -= existing.bytes;
			return map.delete(k);
		},
		clear() {
			map.clear();
			totalBytes = 0;
		},
		keys() {
			return map.keys();
		},
	};
}

export const ALL_EXEC_SERVER_VARIANTS = Object.freeze([
	'shell_args',
	'write_args',
	'delete_args',
	'grep_args',
	'read_args',
	'ls_args',
	'diagnostics_args',
	'request_context_args',
	'mcp_args',
	'shell_stream_args',
	'background_shell_spawn_args',
	'list_mcp_resources_exec_args',
	'read_mcp_resource_exec_args',
	'fetch_args',
	'record_screen_args',
	'computer_use_args',
	'write_shell_stdin_args',
	'redacted_read_args',
	'mcp_state_exec_args',
	'execute_hook_args',
	'subagent_args',
	'force_background_shell_args',
	'force_background_subagent_args',
	'subagent_await_args',
	'smart_mode_classifier_args',
	'canvas_diagnostics_args',
	'shell_allowlist_precheck_args',
	'mcp_allowlist_precheck_args',
	'web_fetch_allowlist_precheck_args',
	'git_diff_request',
	'pi_read_args',
	'pi_bash_args',
	'pi_edit_args',
	'pi_write_args',
	'pi_grep_args',
	'pi_find_args',
	'pi_ls_args',
	'mini_swe_agent_bash_args',
	'conversation_search_args',
	'agent_store_conflict_args',
]);

const MODELED_HOOK_CASES = [
	'pre_compact',
	'subagent_start',
	'subagent_stop',
	'pre_tool_use',
	'post_tool_use',
	'post_tool_use_failure',
	'before_submit_prompt',
	'after_agent_response',
	'after_agent_thought',
	'stop',
];

const FORCE_BACKGROUND_STATUS_NOT_FOUND = 2;

const READ_DEDUP_NOTICE_RE =
	/^\[?(?:File already read|Already read|Content unchanged|Same content as previous read|Unchanged since last read)/i;
const GUARD_BLOCK_TEXT_RE =
	/^(?:Error:\s*)?(?:Blocked by (?:safety )?guard|Hook blocked|Tool call blocked by hook|Blocked by beforeToolCall)/i;
const USER_DENIED_TEXT_RE =
	/^(?:Error:\s*)?(?:Permission denied by user|User denied permission|Tool denied|Action denied by user|Denied by user|User rejected)/i;
const ERROR_TEXT_RE =
	/^(?:Error:\s*|Tool error:\s*|ENOENT:|EACCES:|EISDIR:|ENOTDIR:|File must be read before writing|You must read the file before writing|Process exited with code [1-9]\d*|Command failed with exit code [1-9]\d*)/i;


function makeStreamClose(execMsgId) {
	return {
		exec_client_control_message: {
			stream_close: {id: execMsgId},
		},
	};
}

function makeExecThrow(execMsgId, error, errorCode = 'exec_variant_unsupported') {
	return {
		exec_client_control_message: {
			throw: {
				id: execMsgId,
				error: String(error ?? 'Unsupported exec variant'),
				error_code: errorCode,
			},
		},
	};
}

function makeExecClient(execMsgId, execId, payload) {
	return {
		exec_client_message: {
			id: execMsgId,
			exec_id: execId ?? '',
			...payload,
		},
	};
}

function escapeRegexLiteral(pattern) {
	return String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeActiveToolSet(activeTools) {
	if (!activeTools) return null;
	const names = new Set();
	if (activeTools instanceof Set) {
		for (const item of activeTools) {
			if (typeof item === 'string' && item.trim()) names.add(item.trim());
		}
		return names;
	}
	if (Array.isArray(activeTools)) {
		for (const item of activeTools) {
			if (typeof item === 'string' && item.trim()) {
				names.add(item.trim());
			} else if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) {
				names.add(item.name.trim());
			}
		}
		return names;
	}
	return null;
}

export function detectExecVariant(exec) {
	if (!exec || typeof exec !== 'object') return null;
	for (const variant of ALL_EXEC_SERVER_VARIANTS) {
		if (exec[variant] !== undefined) return variant;
	}
	return null;
}

export function extractToolResultText(content) {
	if (typeof content === 'string') return content;
	if (content === null || content === undefined) return '';
	if (Array.isArray(content)) {
		const parts = [];
		for (const block of content) {
			if (typeof block === 'string') {
				parts.push(block);
			} else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
				parts.push(block.text);
			}
		}
		return parts.join('\n');
	}
	return String(content);
}

export function classifyToolOutcome(toolResultBlock, controlEvent = null) {
	const outputText = extractToolResultText(toolResultBlock?.content);

	if (controlEvent && typeof controlEvent === 'object') {
		if (controlEvent.type === 'tool_errored') {
			return {
				kind: 'error',
				sourceClassification: 'mod_event',
				outputText,
				message: String(controlEvent.message || outputText || 'Tool execution failed'),
			};
		}
		if (controlEvent.type === 'tool_hook_blocked') {
			return {
				kind: 'blocked_by_guard',
				sourceClassification: 'mod_event',
				outputText,
				reason: String(controlEvent.reason || outputText || 'Blocked by safety guard'),
			};
		}
		if (controlEvent.type === 'tool_denied') {
			const redirected = Boolean(controlEvent.redirected);
			return {
				kind: redirected ? 'redirected' : 'denied_by_user',
				sourceClassification: 'mod_event',
				outputText,
				redirected,
				reason: String(
					controlEvent.reason ||
						(redirected ? 'Tool call denied and redirected by user' : 'Permission denied by user'),
				),
			};
		}
	}

	const trimmed = outputText.trim();
	if (GUARD_BLOCK_TEXT_RE.test(trimmed)) {
		return {
			kind: 'blocked_by_guard',
			sourceClassification: 'text_heuristic',
			outputText,
			reason: trimmed,
		};
	}
	if (USER_DENIED_TEXT_RE.test(trimmed)) {
		return {
			kind: 'denied_by_user',
			sourceClassification: 'text_heuristic',
			outputText,
			redirected: false,
			reason: trimmed,
		};
	}
	if (toolResultBlock?.is_error === true || ERROR_TEXT_RE.test(trimmed)) {
		return {
			kind: 'error',
			sourceClassification: 'text_heuristic',
			outputText,
			message: trimmed || 'Tool execution failed',
		};
	}

	return {
		kind: 'success',
		sourceClassification: 'text_heuristic',
		outputText,
	};
}

function isRejectionOutcome(outcome) {
	return (
		outcome.kind === 'blocked_by_guard' ||
		outcome.kind === 'denied_by_user' ||
		outcome.kind === 'redirected'
	);
}


function parseLsDirectoryTree(absPath, rawText) {
	const root = {
		abs_path: absPath,
		children_dirs: [],
		children_files: [],
		children_were_processed: true,
		num_files: 0,
	};

	const text = String(rawText ?? '').trim();
	if (!text) return root;

	if (text.startsWith('[')) {
		try {
			const arr = JSON.parse(text);
			if (Array.isArray(arr)) {
				for (const item of arr) {
					const name = typeof item === 'string' ? item : String(item?.name ?? '');
					if (!name) continue;
					if (name.endsWith('/') || item?.type === 'directory') {
						const clean = name.replace(/\/+$/, '');
						root.children_dirs.push({
							abs_path: join(absPath, clean),
							children_dirs: [],
							children_files: [],
							children_were_processed: false,
							num_files: 0,
						});
					} else {
						root.children_files.push({name});
					}
				}
				root.num_files = root.children_files.length;
				return root;
			}
		} catch (_err) {
			void _err;
		}
	}

	const lines = text.split(/\r?\n/);
	const stack = [{depth: -1, node: root}];

	for (const rawLine of lines) {
		if (!rawLine.trim()) continue;
		if (rawLine.trim() === absPath || rawLine.trim() === `${absPath}/`) continue;

		const match = rawLine.match(/^([│\s├└─|+`-]*)(.+)$/);
		if (!match) continue;
		const prefix = match[1];
		const entryRaw = match[2].trim();
		if (!entryRaw) continue;

		const hasTreeChars = /[├└│]/.test(prefix);
		const depth = hasTreeChars ? Math.floor(prefix.length / 4) : Math.floor(prefix.length / 2);

		while (stack.length > 1 && stack[stack.length - 1].depth >= depth) {
			stack.pop();
		}
		const parent = stack[stack.length - 1].node;

		if (entryRaw.endsWith('/')) {
			const dirName = entryRaw.slice(0, -1).trim();
			if (!dirName) continue;
			const dirNode = {
				abs_path: join(parent.abs_path, dirName),
				children_dirs: [],
				children_files: [],
				children_were_processed: true,
				num_files: 0,
			};
			parent.children_dirs.push(dirNode);
			stack.push({depth, node: dirNode});
		} else {
			parent.children_files.push({name: basename(entryRaw)});
			parent.num_files = parent.children_files.length;
		}
	}

	const recount = (node) => {
		let count = node.children_files.length;
		for (const d of node.children_dirs) {
			count += recount(d);
		}
		node.num_files = count;
		return count;
	};
	recount(root);
	return root;
}

function parseGrepResult(args, outputText, cwd) {
	const workspaceKey = args.path ? resolve(cwd, args.path) : cwd;
	const mode = args.output_mode || 'content';
	const lines = String(outputText ?? '')
		.split(/\r?\n/)
		.map((l) => l.trimEnd())
		.filter((l) => l.length > 0);

	if (mode === 'files_with_matches') {
		return {
			pattern: args.pattern ?? '',
			path: args.path ?? cwd,
			output_mode: mode,
			workspace_results: {
				[workspaceKey]: {
					files: {
						files: lines,
						total_files: lines.length,
						client_truncated: false,
						ripgrep_truncated: false,
					},
				},
			},
		};
	}

	if (mode === 'count') {
		const counts = [];
		let totalMatches = 0;
		for (const line of lines) {
			const idx = line.lastIndexOf(':');
			if (idx > 0) {
				const file = line.slice(0, idx);
				const count = Number.parseInt(line.slice(idx + 1), 10) || 0;
				counts.push({file, count});
				totalMatches += count;
			}
		}
		return {
			pattern: args.pattern ?? '',
			path: args.path ?? cwd,
			output_mode: mode,
			workspace_results: {
				[workspaceKey]: {
					count: {
						counts,
						total_files: counts.length,
						total_matches: totalMatches,
						client_truncated: false,
						ripgrep_truncated: false,
					},
				},
			},
		};
	}

	const byFile = new Map();
	let totalLines = 0;
	let totalMatched = 0;
	for (const line of lines) {
		const m = line.match(/^([^:]+):(\d+):(.*)$/);
		const ctx = !m ? line.match(/^([^-]+)-(\d+)-(.*)$/) : null;
		const parsed = m || ctx;
		const file = parsed ? parsed[1] : args.path || cwd;
		const lineNumber = parsed ? Number.parseInt(parsed[2], 10) || 1 : 1;
		const content = parsed ? parsed[3] : line;
		const isContext = Boolean(ctx);
		if (!byFile.has(file)) byFile.set(file, []);
		byFile.get(file).push({
			line_number: lineNumber,
			content,
			content_truncated: false,
			is_context_line: isContext,
		});
		totalLines += 1;
		if (!isContext) totalMatched += 1;
	}

	const matches = [];
	for (const [file, fileMatches] of byFile.entries()) {
		matches.push({file, matches: fileMatches});
	}

	return {
		pattern: args.pattern ?? '',
		path: args.path ?? cwd,
		output_mode: mode,
		workspace_results: {
			[workspaceKey]: {
				content: {
					matches,
					total_lines: totalLines,
					total_matched_lines: totalMatched,
					client_truncated: false,
					ripgrep_truncated: false,
				},
			},
		},
	};
}

function parseDiagnosticsOutput(pathArg, outputText) {
	const text = String(outputText ?? '').trim();
	const diagnostics = [];
	if (!text) return {path: pathArg ?? '', diagnostics, total_diagnostics: 0};

	const severityMap = {
		error: 1,
		warning: 2,
		warn: 2,
		information: 3,
		info: 3,
		hint: 4,
	};

	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const m = trimmed.match(/^(.+?):(\d+):(\d+):\s*(error|warning|warn|information|info|hint)\s*([^:]*):\s*(.*)$/i);
		if (m) {
			const lineNum = Math.max(0, (Number.parseInt(m[2], 10) || 1) - 1);
			const colNum = Math.max(0, (Number.parseInt(m[3], 10) || 1) - 1);
			const sev = severityMap[m[4].toLowerCase()] ?? 1;
			diagnostics.push({
				severity: sev,
				range: {start: {line: lineNum, column: colNum}, end: {line: lineNum, column: colNum}},
				message: m[6].trim(),
				source: 'commandcode',
				code: m[5].trim(),
				is_stale: false,
			});
		} else {
			diagnostics.push({
				severity: 3,
				range: {start: {line: 0, column: 0}, end: {line: 0, column: 0}},
				message: trimmed,
				source: 'commandcode',
				code: '',
				is_stale: false,
			});
		}
	}

	return {
		path: pathArg ?? '',
		diagnostics,
		total_diagnostics: diagnostics.length,
	};
}

function countLines(text) {
	if (!text) return 0;
	return String(text).split(/\r?\n/).length;
}


export function translateExecServerMessage(exec, options = {}) {
	const cwd = options.cwd ?? process.cwd();
	const activeToolSet = normalizeActiveToolSet(options.activeTools);
	const mcpToolDefs = Array.isArray(options.mcpToolDefs) ? options.mcpToolDefs : [];

	const execMsgId = Number(exec?.id ?? 0);
	const execId = typeof exec?.exec_id === 'string' && exec.exec_id.length > 0 ? exec.exec_id : null;
	const variant = detectExecVariant(exec);

	const inBand = (replyFrames) => ({
		kind: 'in_band',
		variant: variant ?? 'unknown',
		execMsgId,
		execId,
		frames: [...replyFrames, makeStreamClose(execMsgId)],
	});

	const bridged = (toolName, toolInput, extra = {}) => ({
		kind: 'tool_use',
		variant,
		execMsgId,
		execId,
		parentToolCallId:
			typeof extra.parentToolCallId === 'string' && extra.parentToolCallId.length > 0
				? extra.parentToolCallId
				: null,
		toolName,
		toolInput,
		providerExecuted: false,
		rawArgs: exec[variant],
		...extra,
	});

	if (!variant) {
		return inBand([makeExecThrow(execMsgId, 'Unsupported exec variant', 'exec_variant_unsupported')]);
	}

	const args = exec[variant] ?? {};

	switch (variant) {
		case 'request_context_args': {
			const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
			return inBand([
				makeExecClient(execMsgId, execId, {
					request_context_result: {
						success: {
							request_context: {
								env: {
									os_version: `${platform()} ${release()}`,
									workspace_paths: [cwd],
									shell: process.env.SHELL || '/bin/sh',
									sandbox_enabled: false,
									terminals_folder: '',
									agent_shared_notes_folder: '',
									agent_conversation_notes_folder: '',
									time_zone: tz,
									project_folder: cwd,
									agent_transcripts_folder: '',
								},
								tools: mcpToolDefs,
							},
						},
					},
				}),
			]);
		}

		case 'background_shell_spawn_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					background_shell_spawn_result: {
						rejected: {
							command: args.command ?? '',
							working_directory: args.working_directory ?? '',
							reason: 'Background shell spawn is not supported',
							is_readonly: false,
						},
					},
				}),
			]);

		case 'write_shell_stdin_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					write_shell_stdin_result: {
						error: {error: 'Interactive shell stdin is not supported'},
					},
				}),
			]);

		case 'list_mcp_resources_exec_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					list_mcp_resources_exec_result: {
						success: {resources: []},
					},
				}),
			]);

		case 'read_mcp_resource_exec_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					read_mcp_resource_exec_result: {
						not_found: {uri: args.uri ?? ''},
					},
				}),
			]);

		case 'mcp_state_exec_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					mcp_state_exec_result: {
						success: {servers: []},
					},
				}),
			]);

		case 'record_screen_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					record_screen_result: {
						failure: {error: 'Screen recording is not supported'},
					},
				}),
			]);

		case 'computer_use_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					computer_use_result: {
						error: {
							error: 'Computer use is not supported',
							action_count: 0,
							duration_ms: 0,
						},
					},
				}),
			]);

		case 'redacted_read_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					redacted_read_result: {
						rejected: {
							path: args.path ?? '',
							reason: 'Redacted read is not supported',
						},
					},
				}),
			]);

		case 'execute_hook_args': {
			const reqObj = args.request ?? {};
			const matched = MODELED_HOOK_CASES.find((k) => reqObj[k] !== undefined);
			if (!matched) {
				return inBand([makeExecThrow(execMsgId, 'Unknown hook request', 'unknown_hook_request')]);
			}
			return inBand([
				makeExecClient(execMsgId, execId, {
					execute_hook_result: {
						response: {[matched]: {}},
					},
				}),
			]);
		}

		case 'subagent_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					subagent_result: {
						error: {error: 'Cursor server subagent exec is not supported'},
					},
				}),
			]);

		case 'subagent_await_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					subagent_await_result: {
						not_found: {agent_id: args.agent_id ?? ''},
					},
				}),
			]);

		case 'force_background_shell_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					force_background_shell_result: {
						status: FORCE_BACKGROUND_STATUS_NOT_FOUND,
					},
				}),
			]);

		case 'force_background_subagent_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					force_background_subagent_result: {
						status: FORCE_BACKGROUND_STATUS_NOT_FOUND,
					},
				}),
			]);

		case 'smart_mode_classifier_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					smart_mode_classifier_result: {
						error: {error: 'Smart mode classifier is not supported'},
					},
				}),
			]);

		case 'canvas_diagnostics_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					canvas_diagnostics_result: {
						error: {
							path: args.path ?? '',
							error: 'Canvas diagnostics is not supported',
						},
					},
				}),
			]);

		case 'shell_allowlist_precheck_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					shell_allowlist_precheck_result: {allowlisted: false},
				}),
			]);

		case 'mcp_allowlist_precheck_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					mcp_allowlist_precheck_result: {allowlisted: false},
				}),
			]);

		case 'web_fetch_allowlist_precheck_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					web_fetch_allowlist_precheck_result: {allowlisted: false},
				}),
			]);

		case 'git_diff_request':
			return inBand([
				makeExecThrow(execMsgId, 'git_diff_request is not supported', 'exec_variant_unsupported'),
			]);

		case 'conversation_search_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					conversation_search_result: {
						error: {error: 'Conversation search is not supported'},
					},
				}),
			]);

		case 'agent_store_conflict_args':
			return inBand([
				makeExecClient(execMsgId, execId, {
					agent_store_conflict_result: {
						error: {error: 'Agent store conflict resolution is not supported'},
					},
				}),
			]);

		case 'read_args': {
			if (typeof args.path !== 'string' || !args.path.trim()) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						read_result: {error: {path: '', error: 'Read path must be non-empty'}},
					}),
				]);
			}
			const input = {file_path: args.path};
			if (args.offset !== undefined) input.offset = args.offset;
			if (args.limit !== undefined) input.limit = args.limit;
			return bridged('read_file', input, {
				parentToolCallId: args.tool_call_id,
				absPath: resolve(cwd, args.path),
			});
		}

		case 'write_args': {
			if (typeof args.path !== 'string' || !args.path.trim()) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						write_result: {error: {path: '', error: 'Write path must be non-empty'}},
					}),
				]);
			}
			const hasFileText = typeof args.file_text === 'string' && args.file_text.length > 0;
			const content = hasFileText
				? args.file_text
				: args.file_bytes instanceof Uint8Array && args.file_bytes.byteLength > 0
					? textDecoder.decode(args.file_bytes)
					: typeof args.file_text === 'string'
						? args.file_text
						: '';
			return bridged(
				'write_file',
				{file_path: args.path, content},
				{
					parentToolCallId: args.tool_call_id,
					absPath: resolve(cwd, args.path),
					writtenContent: content,
				},
			);
		}

		case 'delete_args': {
			if (typeof args.path !== 'string' || !args.path.trim()) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						delete_result: {error: {path: '', error: 'Delete path must be non-empty'}},
					}),
				]);
			}
			const absPath = resolve(cwd, args.path);
			return bridged(
				'shell_command',
				{command: 'rm', args: ['--', absPath]},
				{
					parentToolCallId: args.tool_call_id,
					absPath,
				},
			);
		}

		case 'ls_args': {
			const targetPath = typeof args.path === 'string' && args.path.length > 0 ? args.path : cwd;
			const input = {path: targetPath};
			if (Array.isArray(args.ignore) && args.ignore.length > 0) {
				input.exclude = args.ignore;
			}
			return bridged('read_directory', input, {
				parentToolCallId: args.tool_call_id,
				absPath: resolve(cwd, targetPath),
			});
		}

		case 'grep_args': {
			if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						grep_result: {error: {error: 'Grep pattern must be non-empty'}},
					}),
				]);
			}
			const input = {pattern: args.pattern};
			if (args.path) input.path = args.path;
			if (args.glob) input.glob = args.glob;
			if (args.output_mode) input.output_mode = args.output_mode;
			if (args.context_before !== undefined) input['-B'] = args.context_before;
			if (args.context_after !== undefined) input['-A'] = args.context_after;
			if (args.context !== undefined) input['-C'] = args.context;
			if (args.case_insensitive !== undefined) input['-i'] = args.case_insensitive;
			if (args.type) input.type = args.type;
			if (args.head_limit !== undefined) input.head_limit = args.head_limit;
			if (args.offset !== undefined) input.offset = args.offset;
			if (args.multiline !== undefined) input.multiline = args.multiline;
			return bridged('grep', input, {parentToolCallId: args.tool_call_id});
		}

		case 'shell_args':
		case 'shell_stream_args':
		case 'mini_swe_agent_bash_args': {
			const workDir = args.working_directory || cwd;
			if (typeof args.command !== 'string' || !args.command.trim()) {
				if (variant === 'shell_stream_args') {
					return inBand([
						makeExecClient(execMsgId, execId, {
							shell_stream: {
								exit: {code: 1, cwd: workDir, aborted: false},
							},
						}),
					]);
				}
				const resultField = variant === 'mini_swe_agent_bash_args' ? 'mini_swe_agent_bash_result' : 'shell_result';
				return inBand([
					makeExecClient(execMsgId, execId, {
						[resultField]: {
							failure: {
								command: '',
								working_directory: workDir,
								exit_code: 1,
								signal: '',
								stdout: '',
								stderr: 'Shell command must be non-empty',
								execution_time: 0,
								aborted: false,
							},
						},
					}),
				]);
			}
			const input = {
				command: args.command,
				cwd: workDir,
			};
			if (typeof args.timeout === 'number' && Number.isFinite(args.timeout) && args.timeout > 0) {
				input.timeout = Math.round(args.timeout * 1000);
			}
			if (typeof args.description === 'string' && args.description.length > 0) {
				input.description = args.description;
			}
			return bridged('shell_command', input, {
				parentToolCallId: args.tool_call_id,
				workingDirectory: workDir,
				streamStarted: false,
			});
		}

		case 'diagnostics_args': {
			if (activeToolSet && !activeToolSet.has('get_diagnostics')) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						diagnostics_result: {
							rejected: {
								path: args.path ?? '',
								reason: 'get_diagnostics tool is not available in this Command Code session',
							},
						},
					}),
				]);
			}
			const input = {};
			if (typeof args.path === 'string' && args.path.length > 0) {
				input.filePaths = [args.path];
			}
			return bridged('get_diagnostics', input, {parentToolCallId: args.tool_call_id});
		}

		case 'fetch_args': {
			if (activeToolSet && !activeToolSet.has('web_fetch')) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						fetch_result: {
							error: {
								url: args.url ?? '',
								error: 'web_fetch tool is not available in this Command Code session',
							},
						},
					}),
				]);
			}
			if (typeof args.url !== 'string' || !args.url.trim()) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						fetch_result: {
							error: {url: '', error: 'Fetch url must be non-empty'},
						},
					}),
				]);
			}
			return bridged('web_fetch', {url: args.url}, {parentToolCallId: args.tool_call_id});
		}

		case 'mcp_args': {
			if (args.smart_mode_approval_only === true) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						mcp_result: {
							rejected: {
								reason: 'Smart mode approval-only preflight is not supported',
								is_readonly: false,
							},
						},
					}),
				]);
			}

			const requestedName =
				(typeof args.name === 'string' && args.name.trim()) ||
				(typeof args.tool_name === 'string' && args.tool_name.trim()) ||
				'';

			let resolvedName = requestedName;
			if (activeToolSet) {
				if (activeToolSet.has(requestedName)) {
					resolvedName = requestedName;
				} else if (typeof args.tool_name === 'string' && activeToolSet.has(args.tool_name.trim())) {
					resolvedName = args.tool_name.trim();
				} else {
					return inBand([
						makeExecClient(execMsgId, execId, {
							mcp_result: {
								tool_not_found: {
									name: requestedName,
									available_tools: [...activeToolSet],
								},
							},
						}),
					]);
				}
			}

			if (!resolvedName) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						mcp_result: {
							error: {error: 'MCP tool name must be non-empty'},
						},
					}),
				]);
			}

			const decodedInput = {};
			if (args.args && typeof args.args === 'object') {
				for (const [k, rawVal] of Object.entries(args.args)) {
					try {
						decodedInput[k] = rawVal instanceof Uint8Array ? decodeValue(rawVal) : rawVal;
					} catch (err) {
						return inBand([
							makeExecClient(execMsgId, execId, {
								mcp_result: {
									error: {error: `Malformed MCP argument "${k}": ${err?.message ?? String(err)}`},
								},
							}),
						]);
					}
				}
			}

			return bridged(resolvedName, decodedInput, {parentToolCallId: args.tool_call_id});
		}

		case 'pi_read_args': {
			if (args.limit !== undefined && args.limit <= 0) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						pi_read_result: {
							success: {output: ''},
						},
					}),
				]);
			}
			if (typeof args.path !== 'string' || !args.path.trim()) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						pi_read_result: {error: {error: 'Read path must be non-empty'}},
					}),
				]);
			}
			const input = {file_path: args.path};
			if (args.offset !== undefined) input.offset = args.offset;
			if (args.limit !== undefined) input.limit = args.limit;
			return bridged('read_file', input, {absPath: resolve(cwd, args.path)});
		}

		case 'pi_bash_args': {
			if (typeof args.command !== 'string' || !args.command.trim()) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						pi_bash_result: {error: {error: 'Shell command must be non-empty'}},
					}),
				]);
			}
			const input = {command: args.command};
			if (args.timeout === 0) {
				input.timeout = 0;
			} else if (typeof args.timeout === 'number' && Number.isFinite(args.timeout) && args.timeout > 0) {
				input.timeout = Math.round(args.timeout * 1000);
			}
			return bridged('shell_command', input, {workingDirectory: cwd});
		}

		case 'pi_edit_args': {
			if (typeof args.path !== 'string' || !args.path.trim()) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						pi_edit_result: {error: {error: 'Edit path must be non-empty'}},
					}),
				]);
			}
			const edits = Array.isArray(args.edits) ? args.edits : [];
			if (edits.length === 0) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						pi_edit_result: {success: {output: 'No edits requested', diff: '', patch: ''}},
					}),
				]);
			}
			const first = edits[0];
			return bridged(
				'edit_file',
				{
					file_path: args.path,
					old_string: first.old_text ?? '',
					new_string: first.new_text ?? '',
				},
				{
					absPath: resolve(cwd, args.path),
					piEdits: edits,
					piEditIndex: 0,
					piEditOutputs: [],
				},
			);
		}

		case 'pi_write_args': {
			if (typeof args.path !== 'string' || !args.path.trim()) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						pi_write_result: {error: {error: 'Write path must be non-empty'}},
					}),
				]);
			}
			const content = typeof args.content === 'string' ? args.content : '';
			return bridged(
				'write_file',
				{file_path: args.path, content},
				{
					absPath: resolve(cwd, args.path),
					writtenContent: content,
				},
			);
		}

		case 'pi_grep_args': {
			if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						pi_grep_result: {error: {error: 'Grep pattern must be non-empty'}},
					}),
				]);
			}
			const pattern = args.literal === true ? escapeRegexLiteral(args.pattern) : args.pattern;
			const input = {pattern};
			if (args.path) input.path = args.path;
			if (args.glob) input.glob = args.glob;
			if (args.ignore_case !== undefined) input['-i'] = args.ignore_case;
			if (args.context !== undefined) input['-C'] = args.context;
			if (args.limit !== undefined) input.head_limit = args.limit;
			return bridged('grep', input);
		}

		case 'pi_find_args': {
			if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
				return inBand([
					makeExecClient(execMsgId, execId, {
						pi_find_result: {error: {error: 'Find pattern must be non-empty'}},
					}),
				]);
			}
			const input = {pattern: args.pattern};
			if (typeof args.path === 'string' && args.path.length > 0) {
				input.path = args.path;
			}
			if (args.limit !== undefined) input.limit = args.limit;
			return bridged('glob', input);
		}

		case 'pi_ls_args': {
			const targetPath = typeof args.path === 'string' && args.path.length > 0 ? args.path : cwd;
			return bridged('read_directory', {path: targetPath}, {absPath: resolve(cwd, targetPath)});
		}

		default:
			return inBand([makeExecThrow(execMsgId, `Unsupported exec variant: ${variant}`, 'exec_variant_unsupported')]);
	}
}

export function buildInBandExecResponse(translated) {
	if (!translated || translated.kind !== 'in_band' || !Array.isArray(translated.frames)) {
		throw new TypeError('buildInBandExecResponse expects an in_band translated exec');
	}
	return translated.frames;
}

export function buildExecClientResponse(item, outcome, options = {}) {
	const cwd = options.cwd ?? process.cwd();
	const readCache = options.readCache ?? null;
	const execMsgId = item.execMsgId;
	const execId = item.execId ?? '';
	const args = item.rawArgs ?? {};
	const outputText = String(outcome.outputText ?? '');
	const rejected = isRejectionOutcome(outcome);
	const reason = outcome.reason || outcome.message || 'Tool execution rejected';
	const errorMsg = outcome.message || outputText || 'Tool execution failed';
	const execTimeMs = Number.isFinite(outcome.executionTimeMs) ? Math.max(0, Math.round(outcome.executionTimeMs)) : 0;

	switch (item.variant) {
		case 'read_args': {
			if (rejected) {
				return [makeExecClient(execMsgId, execId, {read_result: {rejected: {path: args.path ?? '', reason}}})];
			}
			if (outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {read_result: {error: {path: args.path ?? '', error: errorMsg}}})];
			}
			let content = outputText;
			if (readCache && item.absPath) {
				if (READ_DEDUP_NOTICE_RE.test(content.trim()) && readCache.has(item.absPath)) {
					content = readCache.get(item.absPath);
				} else if (args.offset === undefined && args.limit === undefined) {
					readCache.set(item.absPath, content);
				}
			}
			return [
				makeExecClient(execMsgId, execId, {
					read_result: {
						success: {
							path: args.path ?? '',
							content,
							total_lines: countLines(content),
							file_size: Buffer.byteLength(content, 'utf8'),
							truncated: false,
							range_applied: args.offset !== undefined || args.limit !== undefined,
						},
					},
				}),
			];
		}

		case 'write_args': {
			if (rejected) {
				return [makeExecClient(execMsgId, execId, {write_result: {rejected: {path: args.path ?? '', reason}}})];
			}
			if (outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {write_result: {error: {path: args.path ?? '', error: errorMsg}}})];
			}
			const content = item.writtenContent ?? item.toolInput?.content ?? '';
			if (readCache) {
				const absPath = item.absPath ?? (args.path ? resolve(cwd, args.path) : '');
				if (absPath) readCache.delete(absPath);
			}
			const success = {
				path: args.path ?? '',
				lines_created: countLines(content),
				file_size: Buffer.byteLength(content, 'utf8'),
			};
			if (args.return_file_content_after_write) {
				success.file_content_after_write = content;
			}
			return [makeExecClient(execMsgId, execId, {write_result: {success}})];
		}

		case 'delete_args': {
			if (rejected) {
				return [makeExecClient(execMsgId, execId, {delete_result: {rejected: {path: args.path ?? '', reason}}})];
			}
			if (outcome.kind === 'error') {
				if (/is a directory|EISDIR/i.test(errorMsg)) {
					return [makeExecClient(execMsgId, execId, {delete_result: {not_file: {path: args.path ?? '', actual_type: 'directory'}}})];
				}
				if (/no such file|ENOENT/i.test(errorMsg)) {
					return [makeExecClient(execMsgId, execId, {delete_result: {file_not_found: {path: args.path ?? ''}}})];
				}
				if (/permission denied|EACCES|EPERM/i.test(errorMsg)) {
					return [
						makeExecClient(execMsgId, execId, {
							delete_result: {permission_denied: {path: args.path ?? '', client_visible_error: errorMsg}},
						}),
					];
				}
				return [makeExecClient(execMsgId, execId, {delete_result: {error: {path: args.path ?? '', error: errorMsg}}})];
			}
			const absPath = item.absPath ?? resolve(cwd, args.path ?? '');
			const prevContent = readCache && readCache.has(absPath) ? readCache.get(absPath) : '';
			if (readCache) readCache.delete(absPath);
			return [
				makeExecClient(execMsgId, execId, {
					delete_result: {
						success: {
							path: args.path ?? '',
							deleted_file: absPath,
							file_size: Buffer.byteLength(prevContent, 'utf8'),
							prev_content: prevContent,
						},
					},
				}),
			];
		}

		case 'ls_args': {
			if (rejected) {
				return [makeExecClient(execMsgId, execId, {ls_result: {rejected: {path: args.path ?? cwd, reason}}})];
			}
			if (outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {ls_result: {error: {path: args.path ?? cwd, error: errorMsg}}})];
			}
			const absPath = item.absPath ?? resolve(cwd, args.path ?? '');
			return [
				makeExecClient(execMsgId, execId, {
					ls_result: {
						success: {
							directory_tree_root: parseLsDirectoryTree(absPath, outputText),
						},
					},
				}),
			];
		}

		case 'grep_args': {
			if (rejected || outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {grep_result: {error: {error: rejected ? reason : errorMsg}}})];
			}
			return [
				makeExecClient(execMsgId, execId, {
					grep_result: {
						success: parseGrepResult(args, outputText, cwd),
					},
				}),
			];
		}

		case 'shell_args':
		case 'mini_swe_agent_bash_args': {
			const field = variantToShellResultField(item.variant);
			const workDir = item.workingDirectory || args.working_directory || cwd;
			if (rejected) {
				return [
					makeExecClient(execMsgId, execId, {
						[field]: {
							rejected: {
								command: args.command ?? '',
								working_directory: workDir,
								reason,
								is_readonly: false,
							},
						},
					}),
				];
			}
			if (outcome.kind === 'error') {
				const codeMatch = errorMsg.match(/exit(?:ed with)? code\s+(\d+)/i);
				const exitCode = codeMatch ? Number.parseInt(codeMatch[1], 10) || 1 : 1;
				return [
					makeExecClient(execMsgId, execId, {
						[field]: {
							failure: {
								command: args.command ?? '',
								working_directory: workDir,
								exit_code: exitCode,
								signal: '',
								stdout: outputText,
								stderr: errorMsg,
								execution_time: execTimeMs,
								aborted: false,
								local_execution_time_ms: execTimeMs,
							},
						},
					}),
				];
			}
			return [
				makeExecClient(execMsgId, execId, {
					[field]: {
						success: {
							command: args.command ?? '',
							working_directory: workDir,
							exit_code: 0,
							signal: '',
							stdout: outputText,
							stderr: '',
							execution_time: execTimeMs,
							local_execution_time_ms: execTimeMs,
						},
					},
				}),
			];
		}

		case 'shell_stream_args': {
			const workDir = item.workingDirectory || args.working_directory || cwd;
			if (rejected) {
				return [
					makeExecClient(execMsgId, execId, {
						shell_stream: {
							rejected: {
								command: args.command ?? '',
								working_directory: workDir,
								reason,
								is_readonly: false,
							},
						},
					}),
				];
			}
			const frames = [];
			if (!item.streamStarted) {
				frames.push(makeExecClient(execMsgId, execId, {shell_stream: {start: {}}}));
			}
			if (outcome.kind === 'error') {
				if (outputText) {
					frames.push(makeExecClient(execMsgId, execId, {shell_stream: {stdout: {data: outputText}}}));
				}
				if (errorMsg && errorMsg !== outputText) {
					frames.push(makeExecClient(execMsgId, execId, {shell_stream: {stderr: {data: errorMsg}}}));
				}
				const codeMatch = errorMsg.match(/exit(?:ed with)? code\s+(\d+)/i);
				const exitCode = codeMatch ? Number.parseInt(codeMatch[1], 10) || 1 : 1;
				frames.push(
					makeExecClient(execMsgId, execId, {
						shell_stream: {
							exit: {
								code: exitCode,
								cwd: workDir,
								aborted: false,
								local_execution_time_ms: execTimeMs,
							},
						},
					}),
				);
				return frames;
			}
			if (outputText) {
				frames.push(makeExecClient(execMsgId, execId, {shell_stream: {stdout: {data: outputText}}}));
			}
			frames.push(
				makeExecClient(execMsgId, execId, {
					shell_stream: {
						exit: {
							code: 0,
							cwd: workDir,
							aborted: false,
							local_execution_time_ms: execTimeMs,
						},
					},
				}),
			);
			return frames;
		}

		case 'diagnostics_args': {
			if (rejected) {
				return [makeExecClient(execMsgId, execId, {diagnostics_result: {rejected: {path: args.path ?? '', reason}}})];
			}
			if (outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {diagnostics_result: {error: {path: args.path ?? '', error: errorMsg}}})];
			}
			return [
				makeExecClient(execMsgId, execId, {
					diagnostics_result: {
						success: parseDiagnosticsOutput(args.path ?? '', outputText),
					},
				}),
			];
		}

		case 'fetch_args': {
			if (rejected || outcome.kind === 'error') {
				return [
					makeExecClient(execMsgId, execId, {
						fetch_result: {error: {url: args.url ?? '', error: rejected ? reason : errorMsg}},
					}),
				];
			}
			return [
				makeExecClient(execMsgId, execId, {
					fetch_result: {
						success: {
							url: args.url ?? '',
							content: outputText,
							status_code: 200,
							content_type: 'text/plain',
						},
					},
				}),
			];
		}

		case 'mcp_args': {
			if (rejected) {
				return [makeExecClient(execMsgId, execId, {mcp_result: {rejected: {reason, is_readonly: false}}})];
			}
			if (outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {mcp_result: {error: {error: errorMsg}}})];
			}
			return [
				makeExecClient(execMsgId, execId, {
					mcp_result: {
						success: {
							content: [{text: {text: outputText}}],
							is_error: false,
						},
					},
				}),
			];
		}

		case 'pi_read_args': {
			if (rejected || outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {pi_read_result: {error: {error: rejected ? reason : errorMsg}}})];
			}
			let content = outputText;
			if (readCache && item.absPath) {
				if (READ_DEDUP_NOTICE_RE.test(content.trim()) && readCache.has(item.absPath)) {
					content = readCache.get(item.absPath);
				} else if (args.offset === undefined && args.limit === undefined) {
					readCache.set(item.absPath, content);
				}
			}
			return [makeExecClient(execMsgId, execId, {pi_read_result: {success: {output: content}}})];
		}

		case 'pi_bash_args': {
			if (rejected || outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {pi_bash_result: {error: {error: rejected ? reason : errorMsg}}})];
			}
			return [makeExecClient(execMsgId, execId, {pi_bash_result: {success: {output: outputText}}})];
		}

		case 'pi_edit_args': {
			if (rejected) {
				return [makeExecClient(execMsgId, execId, {pi_edit_result: {rejected: {reason}}})];
			}
			if (outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {pi_edit_result: {error: {error: errorMsg}}})];
			}
			if (readCache) {
				const absPath = item.absPath ?? (args.path ? resolve(cwd, args.path) : '');
				if (absPath) readCache.delete(absPath);
			}
			const combined =
				Array.isArray(item.piEditOutputs) && item.piEditOutputs.length > 0
					? [...item.piEditOutputs, outputText].filter(Boolean).join('\n')
					: outputText;
			return [
				makeExecClient(execMsgId, execId, {
					pi_edit_result: {
						success: {
							output: combined,
							diff: '',
							patch: '',
						},
					},
				}),
			];
		}

		case 'pi_write_args': {
			if (rejected) {
				return [makeExecClient(execMsgId, execId, {pi_write_result: {rejected: {reason}}})];
			}
			if (outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {pi_write_result: {error: {error: errorMsg}}})];
			}
			if (readCache) {
				const absPath = item.absPath ?? (args.path ? resolve(cwd, args.path) : '');
				if (absPath) readCache.delete(absPath);
			}
			return [makeExecClient(execMsgId, execId, {pi_write_result: {success: {output: outputText}}})];
		}

		case 'pi_grep_args': {
			if (rejected || outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {pi_grep_result: {error: {error: rejected ? reason : errorMsg}}})];
			}
			return [makeExecClient(execMsgId, execId, {pi_grep_result: {success: {output: outputText}}})];
		}

		case 'pi_find_args': {
			if (rejected || outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {pi_find_result: {error: {error: rejected ? reason : errorMsg}}})];
			}
			const lines = outputText ? outputText.split(/\r?\n/).filter(Boolean) : [];
			const success = {output: outputText};
			if (typeof args.limit === 'number' && args.limit > 0 && lines.length >= args.limit) {
				success.result_limit_reached = args.limit;
			}
			return [makeExecClient(execMsgId, execId, {pi_find_result: {success}})];
		}

		case 'pi_ls_args': {
			if (rejected || outcome.kind === 'error') {
				return [makeExecClient(execMsgId, execId, {pi_ls_result: {error: {error: rejected ? reason : errorMsg}}})];
			}
			const lines = outputText ? outputText.split(/\r?\n/).filter((l) => l.length > 0) : [];
			if (typeof args.limit === 'number' && args.limit > 0 && lines.length > args.limit) {
				const kept = lines.slice(0, args.limit);
				const out = kept.join('\n');
				return [
					makeExecClient(execMsgId, execId, {
						pi_ls_result: {
							success: {
								output: out,
								entry_limit_reached: args.limit,
								truncation: {
									truncated: true,
									truncated_by: 'limit',
									total_lines: lines.length,
									output_lines: kept.length,
									output_bytes: Buffer.byteLength(out, 'utf8'),
									max_lines: args.limit,
									first_line_exceeds_limit: false,
									last_line_partial: false,
								},
							},
						},
					}),
				];
			}
			return [makeExecClient(execMsgId, execId, {pi_ls_result: {success: {output: outputText}}})];
		}

		default:
			return [makeExecThrow(execMsgId, `Unsupported exec variant: ${item.variant}`, 'exec_variant_unsupported')];
	}
}

function variantToShellResultField(variant) {
	return variant === 'mini_swe_agent_bash_args' ? 'mini_swe_agent_bash_result' : 'shell_result';
}

export function buildCancellationFrames(item, reason = 'Cancelled by user') {
	const frames = buildExecClientResponse(item, {
		kind: 'denied_by_user',
		sourceClassification: 'mod_event',
		reason,
		outputText: '',
	});
	return [...frames, makeStreamClose(item.execMsgId)];
}


export function createStreamToolBridge({
	cwd = process.cwd(),
	activeTools = null,
	mcpToolDefs = [],
	runId = 'run',
	runEntropy = null,
	readCacheMaxBytes = DEFAULT_READ_CACHE_MAX_BYTES,
	clock = () => Date.now(),
} = {}) {
	const entropy =
		typeof runEntropy === 'string' && runEntropy.trim().length > 0
			? runEntropy.trim().replace(/[^A-Za-z0-9_-]/g, '_')
			: randomBytes(6).toString('hex');
	const usedToolUseIds = new Set();
	const activeExecs = new Map(); 
	const activeByExecMsgId = new Map(); 
	let queueItems = [];
	let queueHead = 0;
	let unexposedCursor = 0;
	let liveQueueCount = 0;
	const removedToolUseIds = new Set();
	const readCache = createBoundedReadCache(readCacheMaxBytes);
	const controlOutcomes = new Map(); 
	let seq = 0;

	function advanceQueueHead() {
		while (queueHead < queueItems.length) {
			const headItem = queueItems[queueHead];
			if (!headItem || headItem.settled || removedToolUseIds.has(headItem.ccToolUseId)) {
				queueItems[queueHead] = undefined;
				queueHead += 1;
			} else {
				break;
			}
		}
		if (queueHead === queueItems.length) {
			queueItems = [];
			queueHead = 0;
			unexposedCursor = 0;
			removedToolUseIds.clear();
		} else if (queueHead >= 64 && queueHead * 2 >= queueItems.length) {
			queueItems = queueItems.slice(queueHead);
			unexposedCursor = Math.max(0, unexposedCursor - queueHead);
			queueHead = 0;
		}
		if (unexposedCursor < queueHead) {
			unexposedCursor = queueHead;
		}
	}

	function removeFromPendingQueue(item) {
		if (!item) return;
		if (!removedToolUseIds.has(item.ccToolUseId)) {
			removedToolUseIds.add(item.ccToolUseId);
			liveQueueCount = Math.max(0, liveQueueCount - 1);
		}
		if (activeByExecMsgId.get(item.execMsgId) === item) {
			activeByExecMsgId.delete(item.execMsgId);
		}
		advanceQueueHead();
	}

	const pendingExecQueue = {
		get length() {
			advanceQueueHead();
			return liveQueueCount;
		},
		*[Symbol.iterator]() {
			advanceQueueHead();
			for (let i = queueHead; i < queueItems.length; i += 1) {
				const item = queueItems[i];
				if (item && !item.settled && !removedToolUseIds.has(item.ccToolUseId)) {
					yield item;
				}
			}
		},
		map(fn) {
			const out = [];
			let idx = 0;
			for (const item of this) {
				out.push(fn(item, idx));
				idx += 1;
			}
			return out;
		},
		toArray() {
			return [...this];
		},
	};

	function allocateToolUseId(parentToolCallId) {
		seq += 1;
		if (typeof parentToolCallId === 'string' && parentToolCallId.trim().length > 0) {
			const clean = parentToolCallId.trim().replace(/[^A-Za-z0-9_-]/g, '_');
			const stripped = clean.startsWith('toolu_') ? clean.slice(6) : clean;
			const base = `toolu_${entropy}_${stripped}`;
			if (!usedToolUseIds.has(base)) {
				usedToolUseIds.add(base);
				return base;
			}
			let suffix = 2;
			while (usedToolUseIds.has(`${base}_${suffix}`)) {
				suffix += 1;
			}
			const unique = `${base}_${suffix}`;
			usedToolUseIds.add(unique);
			return unique;
		}
		let candidate = `toolu_${entropy}_${runId}_${seq}`;
		while (usedToolUseIds.has(candidate)) {
			seq += 1;
			candidate = `toolu_${entropy}_${runId}_${seq}`;
		}
		usedToolUseIds.add(candidate);
		return candidate;
	}

	return {
		runEntropy: entropy,
		readCache,
		activeExecs,
		pendingExecQueue,

		recordControlEvent(toolCallId, event) {
			if (typeof toolCallId !== 'string' || !toolCallId) return;
			controlOutcomes.set(toolCallId, event);
		},

		getControlEvent(toolCallId) {
			return controlOutcomes.get(toolCallId) ?? null;
		},

		getActiveExec(ccToolUseId) {
			return activeExecs.get(ccToolUseId);
		},

		findByExecMsgId(execMsgId) {
			const item = activeByExecMsgId.get(execMsgId);
			if (!item || item.settled || removedToolUseIds.has(item.ccToolUseId)) {
				return undefined;
			}
			return item;
		},

		enqueueExec(exec) {
			const translated = translateExecServerMessage(exec, {cwd, activeTools, mcpToolDefs});
			if (translated.kind === 'in_band') {
				return translated;
			}

			const ccToolUseId = allocateToolUseId(translated.parentToolCallId);
			const item = {
				...translated,
				ccToolUseId,
				providerExecuted: false,
				createdAt: clock(),
				exposed: false,
				settled: false,
				queuePosition: liveQueueCount,
			};
			activeExecs.set(ccToolUseId, item);
			activeByExecMsgId.set(item.execMsgId, item);
			queueItems.push(item);
			liveQueueCount += 1;
			return {kind: 'tool_use', item};
		},

		peekNextUnexposed() {
			advanceQueueHead();
			while (unexposedCursor < queueItems.length) {
				const item = queueItems[unexposedCursor];
				if (!item || item.settled || removedToolUseIds.has(item.ccToolUseId) || item.exposed) {
					unexposedCursor += 1;
					continue;
				}
				return item;
			}
			return null;
		},

		markExposed(ccToolUseId) {
			const item = activeExecs.get(ccToolUseId);
			if (item) {
				item.exposed = true;
				if (unexposedCursor < queueItems.length && queueItems[unexposedCursor] === item) {
					unexposedCursor += 1;
				}
			}
			return item;
		},

		resolveToolResult(ccToolUseId, toolResultBlock, externalControlEvent = null) {
			const item = activeExecs.get(ccToolUseId);
			if (!item || item.settled) {
				return null;
			}

			const controlEvent = externalControlEvent ?? controlOutcomes.get(ccToolUseId) ?? null;
			const outcome = classifyToolOutcome(toolResultBlock, controlEvent);

			if (
				item.variant === 'pi_edit_args' &&
				outcome.kind === 'success' &&
				Array.isArray(item.piEdits) &&
				item.piEditIndex + 1 < item.piEdits.length
			) {
				const editedAbsPath = item.absPath ?? (item.rawArgs?.path ? resolve(cwd, item.rawArgs.path) : '');
				if (editedAbsPath) readCache.delete(editedAbsPath);
				activeExecs.delete(ccToolUseId);
				controlOutcomes.delete(ccToolUseId);
				item.piEditOutputs.push(outcome.outputText ?? '');
				item.piEditIndex += 1;
				const nextEdit = item.piEdits[item.piEditIndex];
				const nextToolUseId = allocateToolUseId(item.parentToolCallId);
				item.ccToolUseId = nextToolUseId;
				item.toolInput = {
					file_path: item.rawArgs.path,
					old_string: nextEdit.old_text ?? '',
					new_string: nextEdit.new_text ?? '',
				};
				item.exposed = false;
				activeExecs.set(nextToolUseId, item);
				unexposedCursor = queueHead;
				return {done: false, nextItem: item};
			}

			item.settled = true;
			activeExecs.delete(ccToolUseId);
			controlOutcomes.delete(ccToolUseId);
			removeFromPendingQueue(item);

			const responseFrames = buildExecClientResponse(
				item,
				{
					...outcome,
					executionTimeMs: Math.max(0, clock() - item.createdAt),
				},
				{cwd, readCache},
			);
			const closeFrame = makeStreamClose(item.execMsgId);

			return {
				done: true,
				item,
				outcome,
				frames: responseFrames,
				closeFrame,
			};
		},

		removeByExecMsgId(execMsgId) {
			const item = this.findByExecMsgId(execMsgId);
			if (!item) return null;
			item.settled = true;
			activeExecs.delete(item.ccToolUseId);
			controlOutcomes.delete(item.ccToolUseId);
			removeFromPendingQueue(item);
			return item;
		},

		drainAllPending() {
			const items = [...pendingExecQueue];
			queueItems = [];
			queueHead = 0;
			unexposedCursor = 0;
			liveQueueCount = 0;
			removedToolUseIds.clear();
			activeByExecMsgId.clear();
			activeExecs.clear();
			controlOutcomes.clear();
			for (const item of items) {
				item.settled = true;
			}
			return items;
		},
	};
}
