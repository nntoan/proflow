#!/usr/bin/env node

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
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
import {
	PROTO_SCHEMA,
	decodeMessage,
	encodeMessage,
	encodeValue,
} from '../scripts/cursor-proxy/proto.mjs';
import {
	CLIENT_HEARTBEAT_INTERVAL_MS,
	EXEC_HEARTBEAT_INTERVAL_MS,
	SILENCE_WATCHDOG_MS,
	armExecHeartbeat,
	createSilenceWatchdog,
	getUsableModels,
	openAgentRunSession,
} from '../scripts/cursor-proxy/connect.mjs';
import {
	ALL_EXEC_SERVER_VARIANTS,
	DEFAULT_READ_CACHE_MAX_BYTES,
	buildExecClientResponse,
	buildInBandExecResponse,
	createBoundedReadCache,
	createStreamToolBridge,
	translateExecServerMessage,
} from '../scripts/cursor-proxy/tool-bridge.mjs';
import {createAuthService} from '../scripts/cursor-proxy/auth.mjs';
import {createCatalogService} from '../scripts/cursor-proxy/catalog.mjs';
import {writeAuthState} from '../scripts/cursor-proxy/state.mjs';
import {createLoopbackServer, truncateUtf8Bytes} from '../scripts/cursor-proxy/server.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TOOL_BRIDGE_PATH = join(ROOT, 'packages', 'mod-cursor', 'scripts', 'cursor-proxy', 'tool-bridge.mjs');

const suite = [];
const check = (name, fn) => suite.push([name, fn]);


function createFakeTimers(startMs = Date.UTC(2026, 11, 18, 12, 0, 0)) {
	let now = startMs;
	let nextId = 1;
	const tasks = new Map();

	return {
		now: () => now,
		setTimeout(fn, delay) {
			const id = nextId++;
			tasks.set(id, {id, fn, at: now + Math.max(0, Number(delay) || 0), interval: null});
			return id;
		},
		clearTimeout(id) {
			tasks.delete(id);
		},
		setInterval(fn, delay) {
			const id = nextId++;
			const ms = Math.max(1, Number(delay) || 1);
			tasks.set(id, {id, fn, at: now + ms, interval: ms});
			return id;
		},
		clearInterval(id) {
			tasks.delete(id);
		},
		async advance(ms, {awaitCallbacks = false} = {}) {
			const target = now + ms;
			while (true) {
				let earliest = null;
				for (const task of tasks.values()) {
					if (task.at <= target && (!earliest || task.at < earliest.at)) {
						earliest = task;
					}
				}
				if (!earliest) break;
				now = earliest.at;
				if (earliest.interval !== null) {
					earliest.at = now + earliest.interval;
				} else {
					tasks.delete(earliest.id);
				}
				const res = earliest.fn();
				if (awaitCallbacks) {
					await res;
				}
				await Promise.resolve();
				await Promise.resolve();
			}
			now = target;
		},
		pendingCount() {
			return tasks.size;
		},
	};
}

function parseSseEvents(rawText) {
	const blocks = rawText.split(/\r?\n\r?\n/).filter((b) => b.trim().length > 0);
	const events = [];
	for (const block of blocks) {
		let event = null;
		const dataLines = [];
		for (const line of block.split(/\r?\n/)) {
			if (line.startsWith('event:')) event = line.slice(6).trim();
			else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
		}
		if (event || dataLines.length > 0) {
			const dataStr = dataLines.join('\n');
			events.push({event, data: dataStr ? JSON.parse(dataStr) : null});
		}
	}
	return events;
}

function seedAuth(home, clock) {
	const accessToken = makeJwt({
		sub: 'user_bridge',
		email: 'bridge@example.com',
		exp: Math.floor((clock.now() + 3_600_000) / 1000),
	});
	const refreshToken = makeJwt({sub: 'user_bridge', typ: 'rt'});
	writeAuthState(home, {
		schemaVersion: 1,
		authMethod: 'pkce_browser',
		accessToken,
		refreshToken,
		expiresAt: clock.now() + 3_300_000,
		refreshable: true,
		accountId: 'user_bridge',
		email: 'bridge@example.com',
		updatedAt: new Date(clock.now()).toISOString(),
	});
	return {accessToken, refreshToken};
}

async function createBridgeDaemonHarness({runHandler, serverOptions = {}} = {}) {
	const tmp = createTempHome();
	const clock = createFakeClock();
	const secret = makeHexSecret();
	const tokens = seedAuth(tmp.home, clock);

	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/GetUsableModels': async (_stream, _headers, ctx) => {
			await ctx.readBody();
			ctx.sendUnaryProto(
				encodeMessage('GetUsableModelsResponse', {
					models: [{model_id: 'composer-1', display_name: 'Composer 1'}],
				}),
			);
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
		...serverOptions,
	});
	await srv.listen(0);
	await catalogService.refresh();

	return {
		tmp,
		clock,
		secret,
		tokens,
		h2,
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

const DEFAULT_ACTIVE_TOOLS = [
	{name: 'read_file', input_schema: {type: 'object', properties: {file_path: {type: 'string'}}}},
	{name: 'write_file', input_schema: {type: 'object', properties: {file_path: {type: 'string'}, content: {type: 'string'}}}},
	{name: 'edit_file', input_schema: {type: 'object', properties: {file_path: {type: 'string'}, old_string: {type: 'string'}, new_string: {type: 'string'}}}},
	{name: 'read_directory', input_schema: {type: 'object', properties: {path: {type: 'string'}}}},
	{name: 'grep', input_schema: {type: 'object', properties: {pattern: {type: 'string'}}}},
	{name: 'glob', input_schema: {type: 'object', properties: {pattern: {type: 'string'}}}},
	{name: 'shell_command', input_schema: {type: 'object', properties: {command: {type: 'string'}}}},
	{name: 'get_diagnostics', input_schema: {type: 'object', properties: {filePaths: {type: 'array'}}}},
	{name: 'web_fetch', input_schema: {type: 'object', properties: {url: {type: 'string'}}}},
	{name: 'github_list_prs', input_schema: {type: 'object', properties: {repo: {type: 'string'}}}},
];


check('tool-bridge: contains zero node:fs or node:child_process imports (sole execution via Command Code)', () => {
	const src = readFileSync(TOOL_BRIDGE_PATH, 'utf8');
	assert.doesNotMatch(src, /['"]node:fs(?:\/promises)?['"]/, 'tool-bridge.mjs must never import node:fs');
	assert.doesNotMatch(src, /['"]node:child_process['"]/, 'tool-bridge.mjs must never import node:child_process');
	assert.doesNotMatch(src, /\bfs\./, 'tool-bridge.mjs must never perform filesystem calls');
});


check('tool-bridge: ALL_EXEC_SERVER_VARIANTS covers all 40 protobuf ExecServerMessage oneof variants', () => {
	const schemaVariants = PROTO_SCHEMA.ExecServerMessage.fields
		.filter((f) => f.oneof)
		.map((f) => f.name)
		.sort();
	assert.equal(schemaVariants.length, 40, 'proto.mjs ExecServerMessage must declare 40 oneof variants');
	assert.deepEqual([...ALL_EXEC_SERVER_VARIANTS].sort(), schemaVariants);
});

check('tool-bridge: all 18 bridged ExecServerMessage variants translate with providerExecuted: false and encode exact ExecClientMessage wire round-trip', () => {
	const cwd = '/workspace/proj';
	const cases = [
		{
			variant: 'read_args',
			exec: {id: 1, exec_id: 'ex-read', read_args: {path: 'src/app.ts', tool_call_id: 'tc_1', offset: 10, limit: 50}},
			expectedTool: 'read_file',
			expectedInput: {file_path: 'src/app.ts', offset: 10, limit: 50},
			toolOutput: 'line1\nline2',
			clientField: 'read_result',
			assertResult: (r) => assert.equal(r.read_result.success.content, 'line1\nline2'),
		},
		{
			variant: 'write_args',
			exec: {id: 2, exec_id: 'ex-write', write_args: {path: 'out.txt', file_text: 'hello\nworld', return_file_content_after_write: true}},
			expectedTool: 'write_file',
			expectedInput: {file_path: 'out.txt', content: 'hello\nworld'},
			toolOutput: 'Wrote out.txt',
			clientField: 'write_result',
			assertResult: (r) => {
				assert.equal(r.write_result.success.path, 'out.txt');
				assert.equal(r.write_result.success.file_content_after_write, 'hello\nworld');
			},
		},
		{
			variant: 'delete_args',
			exec: {id: 3, exec_id: 'ex-del', delete_args: {path: 'tmp/old.log'}},
			expectedTool: 'shell_command',
			expectedInput: {command: 'rm', args: ['--', '/workspace/proj/tmp/old.log']},
			toolOutput: '',
			clientField: 'delete_result',
			assertResult: (r) => assert.equal(r.delete_result.success.deleted_file, '/workspace/proj/tmp/old.log'),
		},
		{
			variant: 'ls_args',
			exec: {id: 4, exec_id: 'ex-ls', ls_args: {path: 'src', ignore: ['node_modules']}},
			expectedTool: 'read_directory',
			expectedInput: {path: 'src', exclude: ['node_modules']},
			toolOutput: '├── sub/\n│   └── inner.ts\n└── index.ts',
			clientField: 'ls_result',
			assertResult: (r) => {
				const root = r.ls_result.success.directory_tree_root;
				assert.equal(root.children_were_processed, true);
				assert.ok(root.children_files.some((f) => f.name === 'index.ts'));
				assert.ok(root.children_dirs.some((d) => d.abs_path.endsWith('sub')));
			},
		},
		{
			variant: 'grep_args',
			exec: {
				id: 5,
				exec_id: 'ex-grep',
				grep_args: {
					pattern: 'foo.*bar',
					path: 'src',
					glob: '*.ts',
					output_mode: 'files_with_matches',
					context_before: 2,
					context_after: 3,
					case_insensitive: true,
					head_limit: 20,
				},
			},
			expectedTool: 'grep',
			expectedInput: {
				pattern: 'foo.*bar',
				path: 'src',
				glob: '*.ts',
				output_mode: 'files_with_matches',
				'-B': 2,
				'-A': 3,
				'-i': true,
				head_limit: 20,
			},
			toolOutput: 'src/a.ts\nsrc/b.ts',
			clientField: 'grep_result',
			assertResult: (r) => {
				const ws = Object.values(r.grep_result.success.workspace_results)[0];
				assert.deepEqual(ws.files.files, ['src/a.ts', 'src/b.ts']);
			},
		},
		{
			variant: 'shell_args',
			exec: {id: 6, exec_id: 'ex-sh', shell_args: {command: 'echo hi', working_directory: '/workspace/proj', timeout: 15, description: 'say hi'}},
			expectedTool: 'shell_command',
			expectedInput: {command: 'echo hi', cwd: '/workspace/proj', timeout: 15_000, description: 'say hi'},
			toolOutput: 'hi\n',
			clientField: 'shell_result',
			assertResult: (r) => {
				assert.equal(r.shell_result.success.exit_code, 0);
				assert.equal(r.shell_result.success.stdout, 'hi\n');
			},
		},
		{
			variant: 'shell_stream_args',
			exec: {id: 7, exec_id: 'ex-shs', shell_stream_args: {command: 'echo stream', working_directory: '/workspace/proj'}},
			expectedTool: 'shell_command',
			expectedInput: {command: 'echo stream', cwd: '/workspace/proj'},
			toolOutput: 'streamed\n',
			clientField: 'shell_stream',
			assertResult: (frames) => {
				assert.ok(Array.isArray(frames) && frames.length >= 3, 'shell_stream must emit start, stdout, exit frames');
				assert.ok(frames[0].exec_client_message.shell_stream.start);
				assert.equal(frames[1].exec_client_message.shell_stream.stdout.data, 'streamed\n');
				assert.equal(frames.at(-1).exec_client_message.shell_stream.exit.code, 0);
			},
		},
		{
			variant: 'mini_swe_agent_bash_args',
			exec: {id: 8, exec_id: 'ex-mini', mini_swe_agent_bash_args: {command: 'pwd'}},
			expectedTool: 'shell_command',
			expectedInput: {command: 'pwd', cwd},
			toolOutput: '/workspace/proj\n',
			clientField: 'mini_swe_agent_bash_result',
			assertResult: (r) => assert.equal(r.mini_swe_agent_bash_result.success.stdout, '/workspace/proj\n'),
		},
		{
			variant: 'diagnostics_args',
			exec: {id: 9, exec_id: 'ex-diag', diagnostics_args: {path: 'src/app.ts'}},
			expectedTool: 'get_diagnostics',
			expectedInput: {filePaths: ['src/app.ts']},
			toolOutput: 'src/app.ts:10:5: error TS2304: Cannot find name x',
			clientField: 'diagnostics_result',
			assertResult: (r) => assert.ok(r.diagnostics_result.success.total_diagnostics >= 1),
		},
		{
			variant: 'fetch_args',
			exec: {id: 10, exec_id: 'ex-fetch', fetch_args: {url: 'https://example.com/docs'}},
			expectedTool: 'web_fetch',
			expectedInput: {url: 'https://example.com/docs'},
			toolOutput: 'Example Domain',
			clientField: 'fetch_result',
			assertResult: (r) => assert.equal(r.fetch_result.success.content, 'Example Domain'),
		},
		{
			variant: 'mcp_args',
			exec: {
				id: 11,
				exec_id: 'ex-mcp',
				mcp_args: {
					name: 'github_list_prs',
					tool_name: 'github_list_prs',
					provider_identifier: 'commandcode',
					args: {repo: encodeValue('nntoan/proflow')},
				},
			},
			expectedTool: 'github_list_prs',
			expectedInput: {repo: 'nntoan/proflow'},
			toolOutput: '[{"number":1}]',
			clientField: 'mcp_result',
			assertResult: (r) => assert.equal(r.mcp_result.success.content[0].text.text, '[{"number":1}]'),
		},
		{
			variant: 'pi_read_args',
			exec: {id: 12, exec_id: 'ex-piread', pi_read_args: {path: 'README.md', offset: 1, limit: 25}},
			expectedTool: 'read_file',
			expectedInput: {file_path: 'README.md', offset: 1, limit: 25},
			toolOutput: '# Title',
			clientField: 'pi_read_result',
			assertResult: (r) => assert.equal(r.pi_read_result.success.output, '# Title'),
		},
		{
			variant: 'pi_bash_args',
			exec: {id: 13, exec_id: 'ex-pibash', pi_bash_args: {command: 'ls -la', timeout: 2.5}},
			expectedTool: 'shell_command',
			expectedInput: {command: 'ls -la', timeout: 2500},
			toolOutput: 'total 0',
			clientField: 'pi_bash_result',
			assertResult: (r) => assert.equal(r.pi_bash_result.success.output, 'total 0'),
		},
		{
			variant: 'pi_edit_args',
			exec: {id: 14, exec_id: 'ex-piedit', pi_edit_args: {path: 'a.js', edits: [{old_text: 'a', new_text: 'b'}]}},
			expectedTool: 'edit_file',
			expectedInput: {file_path: 'a.js', old_string: 'a', new_string: 'b'},
			toolOutput: 'Edited a.js',
			clientField: 'pi_edit_result',
			assertResult: (r) => assert.match(r.pi_edit_result.success.output, /Edited/),
		},
		{
			variant: 'pi_write_args',
			exec: {id: 15, exec_id: 'ex-piwrite', pi_write_args: {path: 'new.js', content: 'export const x = 1;'}},
			expectedTool: 'write_file',
			expectedInput: {file_path: 'new.js', content: 'export const x = 1;'},
			toolOutput: 'Wrote new.js',
			clientField: 'pi_write_result',
			assertResult: (r) => assert.match(r.pi_write_result.success.output, /Wrote/),
		},
		{
			variant: 'pi_grep_args',
			exec: {id: 16, exec_id: 'ex-pigrep', pi_grep_args: {pattern: 'a.b[0]+(x)', literal: true, ignore_case: true, context: 2, limit: 10, glob: '*.js', path: 'src'}},
			expectedTool: 'grep',
			expectedInput: {pattern: 'a\\.b\\[0\\]\\+\\(x\\)', '-i': true, '-C': 2, head_limit: 10, glob: '*.js', path: 'src'},
			toolOutput: 'src/x.js:1:a.b[0]+(x)',
			clientField: 'pi_grep_result',
			assertResult: (r) => assert.match(r.pi_grep_result.success.output, /src\/x\.js/),
		},
		{
			variant: 'pi_find_args',
			exec: {id: 17, exec_id: 'ex-pifind', pi_find_args: {pattern: '**/*.mjs', path: '', limit: 50}},
			expectedTool: 'glob',
			expectedInput: {pattern: '**/*.mjs', limit: 50},
			toolOutput: 'a.mjs\nb.mjs',
			clientField: 'pi_find_result',
			assertResult: (r) => assert.equal(r.pi_find_result.success.output, 'a.mjs\nb.mjs'),
		},
		{
			variant: 'pi_ls_args',
			exec: {id: 18, exec_id: 'ex-pils', pi_ls_args: {path: 'src', limit: 2}},
			expectedTool: 'read_directory',
			expectedInput: {path: 'src'},
			toolOutput: 'a.ts\nb.ts\nc.ts\nd.ts',
			clientField: 'pi_ls_result',
			assertResult: (r) => {
				assert.equal(r.pi_ls_result.success.entry_limit_reached, 2);
				assert.equal(r.pi_ls_result.success.truncation.truncated, true);
				assert.equal(r.pi_ls_result.success.output, 'a.ts\nb.ts');
			},
		},
	];

	assert.equal(cases.length, 18);

	for (const tc of cases) {
		const translated = translateExecServerMessage(tc.exec, {cwd, activeTools: DEFAULT_ACTIVE_TOOLS});
		assert.equal(translated.kind, 'tool_use', `${tc.variant} must bridge to Command Code tool_use`);
		assert.equal(translated.variant, tc.variant);
		assert.equal(translated.providerExecuted, false, `${tc.variant} MUST set providerExecuted: false`);
		assert.equal(translated.toolName, tc.expectedTool);
		assert.deepEqual(translated.toolInput, tc.expectedInput);
		assert.equal(translated.execMsgId, tc.exec.id);
		assert.equal(translated.execId, tc.exec.exec_id);

		const frames = buildExecClientResponse(translated, {
			kind: 'success',
			sourceClassification: 'text_heuristic',
			outputText: tc.toolOutput,
		}, {cwd});
		assert.ok(Array.isArray(frames) && frames.length >= 1);

		const roundTripped = frames.map((f) => {
			const encoded = encodeMessage('AgentClientMessage', f);
			return decodeMessage('AgentClientMessage', encoded);
		});

		if (tc.variant === 'shell_stream_args') {
			tc.assertResult(roundTripped);
		} else {
			assert.equal(roundTripped.length, 1);
			const ecm = roundTripped[0].exec_client_message;
			assert.equal(ecm.id, tc.exec.id);
			assert.equal(ecm.exec_id, tc.exec.exec_id);
			assert.ok(ecm[tc.clientField], `${tc.variant} must populate ExecClientMessage.${tc.clientField}`);
			tc.assertResult(ecm);
		}
	}
});

check('tool-bridge: all 22 unsupported/in-band variants + unknown variant return exact typed refusals/neutral replies and NEVER drop or downgrade security', () => {
	const cwd = '/workspace/proj';
	const inBandCases = [
		{
			variant: 'request_context_args',
			exec: {id: 100, exec_id: 'ex-100', request_context_args: {}},
			verify: (m) => {
				assert.ok(m.exec_client_message.request_context_result.success.request_context.env.workspace_paths.includes(cwd));
				assert.equal(m.exec_client_message.request_context_result.success.request_context.env.sandbox_enabled, false);
			},
		},
		{
			variant: 'background_shell_spawn_args',
			exec: {id: 101, exec_id: 'ex-101', background_shell_spawn_args: {command: 'sleep 99', working_directory: cwd}},
			verify: (m) => assert.match(m.exec_client_message.background_shell_spawn_result.rejected.reason, /not supported/i),
		},
		{
			variant: 'list_mcp_resources_exec_args',
			exec: {id: 102, exec_id: 'ex-102', list_mcp_resources_exec_args: {}},
			verify: (m) => assert.deepEqual(m.exec_client_message.list_mcp_resources_exec_result.success.resources, []),
		},
		{
			variant: 'read_mcp_resource_exec_args',
			exec: {id: 103, exec_id: 'ex-103', read_mcp_resource_exec_args: {server: 's', uri: 'file:///x'}},
			verify: (m) => assert.equal(m.exec_client_message.read_mcp_resource_exec_result.not_found.uri, 'file:///x'),
		},
		{
			variant: 'mcp_state_exec_args',
			exec: {id: 104, exec_id: 'ex-104', mcp_state_exec_args: {}},
			verify: (m) => assert.deepEqual(m.exec_client_message.mcp_state_exec_result.success.servers, []),
		},
		{
			variant: 'record_screen_args',
			exec: {id: 105, exec_id: 'ex-105', record_screen_args: {}},
			verify: (m) => assert.match(m.exec_client_message.record_screen_result.failure.error, /not supported/i),
		},
		{
			variant: 'computer_use_args',
			exec: {id: 106, exec_id: 'ex-106', computer_use_args: {}},
			verify: (m) => {
				const err = m.exec_client_message.computer_use_result.error;
				assert.match(err.error, /not supported/i);
				assert.equal(err.action_count, 0);
				assert.equal(err.duration_ms, 0);
			},
		},
		{
			variant: 'write_shell_stdin_args',
			exec: {id: 107, exec_id: 'ex-107', write_shell_stdin_args: {}},
			verify: (m) => assert.match(m.exec_client_message.write_shell_stdin_result.error.error, /not supported/i),
		},
		{
			variant: 'redacted_read_args',
			exec: {id: 108, exec_id: 'ex-108', redacted_read_args: {path: '.env'}},
			verify: (m) => {
				assert.equal(m.exec_client_message.redacted_read_result.rejected.path, '.env');
				assert.match(m.exec_client_message.redacted_read_result.rejected.reason, /not supported/i);
			},
		},
		{
			variant: 'execute_hook_args',
			exec: {id: 109, exec_id: 'ex-109', execute_hook_args: {request: {pre_tool_use: {}}}},
			verify: (m) => assert.ok(m.exec_client_message.execute_hook_result.response.pre_tool_use !== undefined),
		},
		{
			variant: 'subagent_args',
			exec: {id: 110, exec_id: 'ex-110', subagent_args: {}},
			verify: (m) => assert.match(m.exec_client_message.subagent_result.error.error, /not supported/i),
		},
		{
			variant: 'subagent_await_args',
			exec: {id: 111, exec_id: 'ex-111', subagent_await_args: {agent_id: 'ag-42', timeout_ms: 1000}},
			verify: (m) => assert.equal(m.exec_client_message.subagent_await_result.not_found.agent_id, 'ag-42'),
		},
		{
			variant: 'force_background_shell_args',
			exec: {id: 112, exec_id: 'ex-112', force_background_shell_args: {}},
			verify: (m) => assert.equal(m.exec_client_message.force_background_shell_result.status, 2),
		},
		{
			variant: 'force_background_subagent_args',
			exec: {id: 113, exec_id: 'ex-113', force_background_subagent_args: {}},
			verify: (m) => assert.equal(m.exec_client_message.force_background_subagent_result.status, 2),
		},
		{
			variant: 'smart_mode_classifier_args',
			exec: {id: 114, exec_id: 'ex-114', smart_mode_classifier_args: {}},
			verify: (m) => {
				const r = m.exec_client_message.smart_mode_classifier_result;
				assert.equal(r.success, undefined, 'MUST NEVER synthesize SmartModeClassifierSuccess / ALLOW');
				assert.match(r.error.error, /not supported/i);
			},
		},
		{
			variant: 'canvas_diagnostics_args',
			exec: {id: 115, exec_id: 'ex-115', canvas_diagnostics_args: {path: 'a.tsx'}},
			verify: (m) => {
				assert.equal(m.exec_client_message.canvas_diagnostics_result.error.path, 'a.tsx');
				assert.match(m.exec_client_message.canvas_diagnostics_result.error.error, /not supported/i);
			},
		},
		{
			variant: 'shell_allowlist_precheck_args',
			exec: {id: 116, exec_id: 'ex-116', shell_allowlist_precheck_args: {}},
			verify: (m) => assert.equal(Boolean(m.exec_client_message.shell_allowlist_precheck_result.allowlisted), false),
		},
		{
			variant: 'mcp_allowlist_precheck_args',
			exec: {id: 117, exec_id: 'ex-117', mcp_allowlist_precheck_args: {}},
			verify: (m) => assert.equal(Boolean(m.exec_client_message.mcp_allowlist_precheck_result.allowlisted), false),
		},
		{
			variant: 'web_fetch_allowlist_precheck_args',
			exec: {id: 118, exec_id: 'ex-118', web_fetch_allowlist_precheck_args: {}},
			verify: (m) => assert.equal(Boolean(m.exec_client_message.web_fetch_allowlist_precheck_result.allowlisted), false),
		},
		{
			variant: 'git_diff_request',
			exec: {id: 119, exec_id: 'ex-119', git_diff_request: {}},
			verify: (m) => {
				assert.equal(m.exec_client_control_message.throw.id, 119);
				assert.equal(m.exec_client_control_message.throw.error_code, 'exec_variant_unsupported');
			},
		},
		{
			variant: 'conversation_search_args',
			exec: {id: 120, exec_id: 'ex-120', conversation_search_args: {query: 'secret'}},
			verify: (m) => assert.match(m.exec_client_message.conversation_search_result.error.error, /not supported/i),
		},
		{
			variant: 'agent_store_conflict_args',
			exec: {id: 121, exec_id: 'ex-121', agent_store_conflict_args: {}},
			verify: (m) => assert.match(m.exec_client_message.agent_store_conflict_result.error.error, /not supported/i),
		},
	];

	assert.equal(inBandCases.length, 22);

	for (const tc of inBandCases) {
		const translated = translateExecServerMessage(tc.exec, {cwd, activeTools: DEFAULT_ACTIVE_TOOLS});
		assert.equal(translated.kind, 'in_band', `${tc.variant} must be answered in-band without emitting tool_use`);
		const frames = buildInBandExecResponse(translated);
		assert.ok(frames.length >= 2, `${tc.variant} must emit response frame + ExecClientStreamClose`);
		const roundTripped = frames.map((f) => decodeMessage('AgentClientMessage', encodeMessage('AgentClientMessage', f)));
		tc.verify(roundTripped[0]);
		const closeFrame = roundTripped.at(-1);
		assert.equal(closeFrame.exec_client_control_message.stream_close.id, tc.exec.id);
	}

	for (const hookCase of [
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
	]) {
		const tr = translateExecServerMessage({id: 150, execute_hook_args: {request: {[hookCase]: {}}}}, {cwd});
		assert.equal(tr.kind, 'in_band');
		const frames = buildInBandExecResponse(tr);
		const dec = decodeMessage('AgentClientMessage', encodeMessage('AgentClientMessage', frames[0]));
		assert.ok(dec.exec_client_message.execute_hook_result.response[hookCase] !== undefined);
	}
	const unknownHook = translateExecServerMessage({id: 151, execute_hook_args: {request: {}}}, {cwd});
	assert.equal(unknownHook.kind, 'in_band');
	const unknownHookFrames = buildInBandExecResponse(unknownHook);
	assert.equal(unknownHookFrames[0].exec_client_control_message.throw.error_code, 'unknown_hook_request');
	assert.equal(unknownHookFrames.at(-1).exec_client_control_message.stream_close.id, 151);

	const unknownVar = translateExecServerMessage({id: 152, exec_id: 'ex-unknown'}, {cwd});
	assert.equal(unknownVar.kind, 'in_band');
	const unknownVarFrames = buildInBandExecResponse(unknownVar);
	assert.equal(unknownVarFrames[0].exec_client_control_message.throw.id, 152);
	assert.equal(unknownVarFrames[0].exec_client_control_message.throw.error_code, 'exec_variant_unsupported');
	assert.equal(unknownVarFrames.at(-1).exec_client_control_message.stream_close.id, 152);
});


check('tool-bridge: refuses smart_mode_approval_only MCP, missing active tools, malformed args, pi_read limit<=0, and pi_bash timeouts accurately', () => {
	const cwd = '/workspace/proj';

	const mcpApprovalOnly = translateExecServerMessage(
		{id: 200, exec_id: 'ex-200', mcp_args: {name: 'github_list_prs', smart_mode_approval_only: true}},
		{cwd, activeTools: DEFAULT_ACTIVE_TOOLS},
	);
	assert.equal(mcpApprovalOnly.kind, 'in_band');
	assert.ok(mcpApprovalOnly.frames[0].exec_client_message.mcp_result.rejected);

	const mcpMissing = translateExecServerMessage(
		{id: 201, exec_id: 'ex-201', mcp_args: {name: 'nonexistent_tool'}},
		{cwd, activeTools: DEFAULT_ACTIVE_TOOLS},
	);
	assert.equal(mcpMissing.kind, 'in_band');
	assert.equal(mcpMissing.frames[0].exec_client_message.mcp_result.tool_not_found.name, 'nonexistent_tool');
	assert.ok(mcpMissing.frames[0].exec_client_message.mcp_result.tool_not_found.available_tools.includes('github_list_prs'));

	const mcpMalformed = translateExecServerMessage(
		{id: 202, exec_id: 'ex-202', mcp_args: {name: 'github_list_prs', args: {bad: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])}}},
		{cwd, activeTools: DEFAULT_ACTIVE_TOOLS},
	);
	assert.equal(mcpMalformed.kind, 'in_band');
	assert.ok(mcpMalformed.frames[0].exec_client_message.mcp_result.error);

	const noDiag = translateExecServerMessage(
		{id: 203, diagnostics_args: {path: 'a.ts'}},
		{cwd, activeTools: [{name: 'read_file'}]},
	);
	assert.equal(noDiag.kind, 'in_band');
	assert.ok(noDiag.frames[0].exec_client_message.diagnostics_result.rejected);

	const noFetch = translateExecServerMessage(
		{id: 204, fetch_args: {url: 'https://example.com'}},
		{cwd, activeTools: [{name: 'read_file'}]},
	);
	assert.equal(noFetch.kind, 'in_band');
	assert.ok(noFetch.frames[0].exec_client_message.fetch_result.error);

	const emptyGrep = translateExecServerMessage({id: 205, grep_args: {pattern: ''}}, {cwd, activeTools: DEFAULT_ACTIVE_TOOLS});
	assert.equal(emptyGrep.kind, 'in_band');
	assert.ok(emptyGrep.frames[0].exec_client_message.grep_result.error);

	for (const limit of [0, -5]) {
		const piReadZero = translateExecServerMessage({id: 206, pi_read_args: {path: 'a.txt', limit}}, {cwd, activeTools: DEFAULT_ACTIVE_TOOLS});
		assert.equal(piReadZero.kind, 'in_band');
		assert.equal(piReadZero.frames[0].exec_client_message.pi_read_result.success.output, '');
	}

	const pbZero = translateExecServerMessage({id: 207, pi_bash_args: {command: 'sleep 1', timeout: 0}}, {cwd, activeTools: DEFAULT_ACTIVE_TOOLS});
	assert.equal(pbZero.toolInput.timeout, 0);
	const pbNeg = translateExecServerMessage({id: 208, pi_bash_args: {command: 'sleep 1', timeout: -3}}, {cwd, activeTools: DEFAULT_ACTIVE_TOOLS});
	assert.equal('timeout' in pbNeg.toolInput, false);
	const pbAbsent = translateExecServerMessage({id: 209, pi_bash_args: {command: 'sleep 1'}}, {cwd, activeTools: DEFAULT_ACTIVE_TOOLS});
	assert.equal('timeout' in pbAbsent.toolInput, false);

	const writeBytes = translateExecServerMessage(
		{id: 210, write_args: {path: 'bin.txt', file_text: '', file_bytes: new TextEncoder().encode('from bytes')}},
		{cwd, activeTools: DEFAULT_ACTIVE_TOOLS},
	);
	assert.equal(writeBytes.toolInput.content, 'from bytes');
});

check('tool-bridge: deduplicates ccToolUseId for compound StrReplace reuse, preserves execMsgId & nullable execId, handles readCache & write read-before-write error, and settles once', () => {
	const bridge = createStreamToolBridge({cwd: '/workspace/proj', activeTools: DEFAULT_ACTIVE_TOOLS, runId: 'run_dedup'});

	const r1 = bridge.enqueueExec({id: 301, exec_id: 'ex-301', read_args: {path: 'src/a.ts', tool_call_id: 'call_strreplace_1'}});
	const r2 = bridge.enqueueExec({id: 302, write_args: {path: 'src/a.ts', file_text: 'updated', tool_call_id: 'call_strreplace_1'}});

	assert.equal(r1.kind, 'tool_use');
	assert.equal(r2.kind, 'tool_use');
	assert.notEqual(r1.item.ccToolUseId, r2.item.ccToolUseId, 'duplicate parent tool_call_id must receive distinct ccToolUseIds');
	assert.equal(r1.item.providerExecuted, false);
	assert.equal(r2.item.providerExecuted, false);
	assert.equal(r1.item.execMsgId, 301);
	assert.equal(r1.item.execId, 'ex-301');
	assert.equal(r2.item.execMsgId, 302);
	assert.equal(r2.item.execId, null, 'missing exec_id must be preserved as null');

	const res1 = bridge.resolveToolResult(r1.item.ccToolUseId, {content: 'original content'});
	assert.equal(res1.done, true);
	assert.equal(res1.frames[0].exec_client_message.read_result.success.content, 'original content');
	assert.equal(bridge.getActiveExec(r1.item.ccToolUseId), undefined);

	const r1Dup = bridge.enqueueExec({id: 303, exec_id: 'ex-303', read_args: {path: 'src/a.ts', tool_call_id: 'call_read_again'}});
	const res1Dup = bridge.resolveToolResult(r1Dup.item.ccToolUseId, {content: '[File already read; content unchanged]'});
	assert.equal(res1Dup.frames[0].exec_client_message.read_result.success.content, 'original content');

	const res2 = bridge.resolveToolResult(r2.item.ccToolUseId, {
		content: 'Error: File must be read before writing to src/a.ts',
	});
	assert.equal(res2.done, true);
	assert.ok(res2.frames[0].exec_client_message.write_result.error, 'read-before-write failure must produce WriteError');
	assert.equal(res2.frames[0].exec_client_message.write_result.success, undefined);
});


check('connect: 5s ClientHeartbeat, 3s callback-chained ExecClientHeartbeat (no stacking), and paused 30s watchdog survive >= 15 min wait', async () => {
	assert.equal(CLIENT_HEARTBEAT_INTERVAL_MS, 5_000);
	assert.equal(EXEC_HEARTBEAT_INTERVAL_MS, 3_000);
	assert.equal(SILENCE_WATCHDOG_MS, 30_000);

	const timers = createFakeTimers();

	let inFlightWrites = 0;
	let maxConcurrentWrites = 0;
	let writeCount = 0;
	let releaseSlowWrite;
	const stopHb = armExecHeartbeat(
		async (id) => {
			assert.equal(id, 77);
			writeCount += 1;
			inFlightWrites += 1;
			maxConcurrentWrites = Math.max(maxConcurrentWrites, inFlightWrites);
			if (writeCount === 1) {
				await new Promise((r) => {
					releaseSlowWrite = r;
				});
			}
			inFlightWrites -= 1;
		},
		77,
		{intervalMs: 3_000, timers},
	);

	await timers.advance(10_000);
	assert.equal(writeCount, 1, 'callback-chained exec heartbeat must never stack overlapping writes');
	assert.equal(maxConcurrentWrites, 1);

	releaseSlowWrite();
	await Promise.resolve();
	await Promise.resolve();
	await timers.advance(3_000);
	assert.equal(writeCount, 2);
	stopHb();
	await timers.advance(10_000);
	assert.equal(writeCount, 2, 'stop() must cancel further exec heartbeats');

	let stalled = 0;
	const watchdog = createSilenceWatchdog({
		timeoutMs: 30_000,
		timers,
		onStall: () => {
			stalled += 1;
		},
	});
	watchdog.start();
	await timers.advance(20_000);
	assert.equal(stalled, 0);

	watchdog.beginLocalWork();
	await timers.advance(16 * 60 * 1000);
	assert.equal(stalled, 0, '30s silence watchdog MUST remain paused across >= 15 min local tool/permission wait');

	watchdog.endLocalWork();
	await timers.advance(29_000);
	assert.equal(stalled, 0);
	await timers.advance(1_500);
	assert.equal(stalled, 1, 'watchdog must fire 30s after resuming with no inbound frame');
	watchdog.stop();

	const receivedClientHeartbeats = [];
	const receivedExecHeartbeats = [];
	const h2 = await createMockHttp2ConnectServer({
		'/agent.v1.AgentService/Run': async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.client_heartbeat !== undefined) {
					receivedClientHeartbeats.push(timers.now());
				} else if (msg.exec_client_control_message?.heartbeat) {
					receivedExecHeartbeats.push(msg.exec_client_control_message.heartbeat.id);
				} else if (msg.exec_client_control_message?.stream_close) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'survived-15m'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 10, output_tokens: 5}}}));
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const session = await openAgentRunSession({
			baseUrl: h2.url,
			accessToken: makeJwt({sub: 'hb'}),
			requestedModel: {model_id: 'composer-1', max_mode: false, parameters: []},
			userMessageText: 'wait 15m',
			timers,
		});
		session.beginLocalWork();
		const stopExecHb = session.armExecHeartbeat(55);

		for (let i = 0; i < 30; i += 1) {
			await timers.advance(30_000, {awaitCallbacks: true});
			await new Promise((r) => setTimeout(r, 2));
		}

		stopExecHb();
		session.endLocalWork();
		await session.sendExecStreamClose(55);

		let finalText = '';
		for await (const ev of session) {
			if (ev.type === 'interaction_update' && ev.update.text_delta) {
				finalText += ev.update.text_delta.text;
			}
		}
		session.close();

		assert.equal(finalText, 'survived-15m');
		assert.ok(receivedClientHeartbeats.length >= 100, `expected >= 100 5s client heartbeats over 15 min, got ${receivedClientHeartbeats.length}`);
		assert.ok(receivedExecHeartbeats.length >= 100, `expected >= 100 3s exec heartbeats over 15 min, got ${receivedExecHeartbeats.length}`);
		assert.ok(receivedExecHeartbeats.every((id) => id === 55));
	} finally {
		await h2.close();
	}
});


check('server: end-to-end suspended-stream coroutine yields providerExecuted:false tool_use, pauses watchdog, resumes with tool_result -> ExecClientMessage + StreamClose once -> end_turn', async () => {
	const execClientFrames = [];
	const streamCloseIds = [];
	const execHeartbeats = [];
	const clientHeartbeats = [];

	const harness = await createBridgeDaemonHarness({
		serverOptions: {
			connectOptions: {
				clientHeartbeatIntervalMs: 35,
				execHeartbeatIntervalMs: 25,
				silenceWatchdogMs: 120,
			},
		},
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'Reading file...'}}}));
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {
								id: 401,
								exec_id: 'exec-read-401',
								read_args: {path: 'README.md', tool_call_id: 'cursor_tc_read'},
							},
						}),
					);
				} else if (msg.client_heartbeat !== undefined) {
					clientHeartbeats.push(Date.now());
				} else if (msg.exec_client_control_message?.heartbeat) {
					execHeartbeats.push(msg.exec_client_control_message.heartbeat.id);
				} else if (msg.exec_client_message) {
					execClientFrames.push(msg.exec_client_message);
				} else if (msg.exec_client_control_message?.stream_close) {
					streamCloseIds.push(msg.exec_client_control_message.stream_close.id);
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'Done: file says hello!'}}}));
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {turn_ended: {input_tokens: 100, output_tokens: 25, cache_read_tokens: 20, cache_write_tokens: 10}},
						}),
					);
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const turn1Res = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-e2e'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 1024,
				stream: true,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [{role: 'user', content: 'Read README.md'}],
			}),
		});
		assert.equal(turn1Res.status, 200);
		const turn1Events = parseSseEvents(await turn1Res.text());

		const toolStart = turn1Events.find((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
		assert.ok(toolStart, 'Turn 1 must emit a tool_use content_block_start');
		assert.equal(toolStart.data.content_block.providerExecuted, false);
		assert.equal(toolStart.data.content_block.name, 'read_file');
		const ccToolUseId = toolStart.data.content_block.id;

		const jsonDelta = turn1Events.find((e) => e.event === 'content_block_delta' && e.data.delta.type === 'input_json_delta');
		assert.deepEqual(JSON.parse(jsonDelta.data.delta.partial_json), {file_path: 'README.md'});

		const msgDelta1 = turn1Events.find((e) => e.event === 'message_delta');
		assert.equal(msgDelta1.data.delta.stop_reason, 'tool_use');
		assert.equal(turn1Events.at(-1).event, 'message_stop');

		await new Promise((r) => setTimeout(r, 200));

		const statusMid = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(statusMid.suspendedRuns, 1);
		assert.equal(statusMid.activeStreams, 0);
		assert.equal(statusMid.activeSessions, 1);
		assert.ok(execHeartbeats.length >= 2, `expected exec heartbeats while suspended, got ${execHeartbeats.length}`);
		assert.ok(clientHeartbeats.length >= 2, `expected client heartbeats while suspended, got ${clientHeartbeats.length}`);

		const turn2Res = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-e2e'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 1024,
				stream: true,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [
					{role: 'user', content: 'Read README.md'},
					{role: 'assistant', content: [{type: 'tool_use', id: ccToolUseId, name: 'read_file', input: {file_path: 'README.md'}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: ccToolUseId, content: 'hello'}]},
				],
			}),
		});
		assert.equal(turn2Res.status, 200);
		const turn2Events = parseSseEvents(await turn2Res.text());
		const textChunks = turn2Events
			.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta')
			.map((e) => e.data.delta.text)
			.join('');
		assert.equal(textChunks, 'Done: file says hello!');
		assert.equal(turn2Events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'end_turn');

		assert.equal(execClientFrames.length, 1);
		assert.equal(execClientFrames[0].id, 401);
		assert.equal(execClientFrames[0].exec_id, 'exec-read-401');
		assert.equal(execClientFrames[0].read_result.success.content, 'hello');
		assert.deepEqual(streamCloseIds, [401]);

		const statusAfter = await fetch(`${harness.baseUrl}/control/status`, {
			headers: {authorization: `Bearer ${harness.secret}`},
		}).then((r) => r.json());
		assert.equal(statusAfter.suspendedRuns, 0);
		assert.equal(statusAfter.activeStreams, 0);
		assert.equal(statusAfter.activeSessions, 0);

		const staleRes = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 512,
				stream: false,
				messages: [
					{role: 'user', content: [{type: 'tool_result', tool_use_id: 'toolu_never_existed', content: 'x'}]},
				],
			}),
		});
		assert.equal(staleRes.status, 400);
		const staleJson = await staleRes.json();
		assert.equal(staleJson.error.type, 'stale_tool_result');
	} finally {
		await harness.close();
	}
});


check('server: pi_edit_args fans out multi-edit sequentially into one PiEditExecResult and stops on first failure', async () => {
	const receivedEditResults = [];
	let mode = 'success_3';

	const harness = await createBridgeDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {
								id: mode === 'success_3' ? 501 : 502,
								exec_id: `ex-${mode}`,
								pi_edit_args: {
									path: 'src/app.ts',
									edits: [
										{old_text: 'a', new_text: 'A'},
										{old_text: 'b', new_text: 'B'},
										{old_text: 'c', new_text: 'C'},
									],
								},
							},
						}),
					);
				} else if (msg.exec_client_message?.pi_edit_result) {
					receivedEditResults.push(msg.exec_client_message);
				} else if (msg.exec_client_control_message?.stream_close) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: `done-${mode}`}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 10, output_tokens: 5}}}));
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const postMsg = (messages) =>
			fetch(`${harness.baseUrl}/v1/messages`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify({model: 'composer-1', max_tokens: 512, stream: false, tools: DEFAULT_ACTIVE_TOOLS, messages}),
			}).then((r) => r.json());

		const t1 = await postMsg([{role: 'user', content: 'edit 3 places'}]);
		assert.equal(t1.stop_reason, 'tool_use');
		const u1 = t1.content.find((b) => b.type === 'tool_use');
		assert.equal(u1.name, 'edit_file');
		assert.equal(u1.providerExecuted, false);
		assert.deepEqual(u1.input, {file_path: 'src/app.ts', old_string: 'a', new_string: 'A'});

		const t2 = await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: u1.id, content: 'ok 1'}]}]);
		assert.equal(t2.stop_reason, 'tool_use');
		const u2 = t2.content.find((b) => b.type === 'tool_use');
		assert.notEqual(u2.id, u1.id);
		assert.deepEqual(u2.input, {file_path: 'src/app.ts', old_string: 'b', new_string: 'B'});

		const t3 = await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: u2.id, content: 'ok 2'}]}]);
		assert.equal(t3.stop_reason, 'tool_use');
		const u3 = t3.content.find((b) => b.type === 'tool_use');
		assert.deepEqual(u3.input, {file_path: 'src/app.ts', old_string: 'c', new_string: 'C'});

		assert.equal(receivedEditResults.length, 0);

		const t4 = await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: u3.id, content: 'ok 3'}]}]);
		assert.equal(t4.stop_reason, 'end_turn');
		assert.equal(t4.content[0].text, 'done-success_3');
		assert.equal(receivedEditResults.length, 1);
		assert.equal(receivedEditResults[0].id, 501);
		assert.ok(receivedEditResults[0].pi_edit_result.success);

		mode = 'fail_2';
		const f1 = await postMsg([{role: 'user', content: 'edit fail on 2'}]);
		const fu1 = f1.content.find((b) => b.type === 'tool_use');
		const f2 = await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: fu1.id, content: 'ok 1'}]}]);
		const fu2 = f2.content.find((b) => b.type === 'tool_use');
		const f3 = await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: fu2.id, content: 'Error: old_string not found'}]}]);
		assert.equal(f3.stop_reason, 'end_turn');
		assert.equal(f3.content[0].text, 'done-fail_2');
		assert.equal(receivedEditResults.length, 2);
		assert.equal(receivedEditResults[1].id, 502);
		assert.ok(receivedEditResults[1].pi_edit_result.error);
	} finally {
		await harness.close();
	}
});


check('server: concurrent ExecServerMessage burst queues in per-stream FIFO order and settles each execMsgId once', async () => {
	const settled = [];
	const closedIds = [];

	const harness = await createBridgeDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {exec_server_message: {id: 601, exec_id: 'b1', read_args: {path: 'one.txt'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {exec_server_message: {id: 602, exec_id: 'b2', read_args: {path: 'two.txt'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {exec_server_message: {id: 603, exec_id: 'b3', read_args: {path: 'three.txt'}}}));
				} else if (msg.exec_client_message?.read_result) {
					settled.push({
						id: msg.exec_client_message.id,
						exec_id: msg.exec_client_message.exec_id,
						content: msg.exec_client_message.read_result.success.content,
					});
				} else if (msg.exec_client_control_message?.stream_close) {
					closedIds.push(msg.exec_client_control_message.stream_close.id);
					if (closedIds.length === 3) {
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'all-3-done'}}}));
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 30, output_tokens: 10}}}));
						ctx.sendConnectEndStream({});
						break;
					}
				}
			}
		},
	});

	try {
		const post = (messages) =>
			fetch(`${harness.baseUrl}/v1/messages`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify({model: 'composer-1', max_tokens: 512, stream: false, tools: DEFAULT_ACTIVE_TOOLS, messages}),
			}).then((r) => r.json());

		const r1 = await post([{role: 'user', content: 'burst'}]);
		assert.equal(r1.stop_reason, 'tool_use');
		const u1 = r1.content[0];
		assert.equal(u1.input.file_path, 'one.txt');

		const r2 = await post([{role: 'user', content: [{type: 'tool_result', tool_use_id: u1.id, content: 'ONE'}]}]);
		assert.equal(r2.stop_reason, 'tool_use');
		const u2 = r2.content[0];
		assert.equal(u2.input.file_path, 'two.txt');

		const r3 = await post([{role: 'user', content: [{type: 'tool_result', tool_use_id: u2.id, content: 'TWO'}]}]);
		assert.equal(r3.stop_reason, 'tool_use');
		const u3 = r3.content[0];
		assert.equal(u3.input.file_path, 'three.txt');

		const r4 = await post([{role: 'user', content: [{type: 'tool_result', tool_use_id: u3.id, content: 'THREE'}]}]);
		assert.equal(r4.stop_reason, 'end_turn');
		assert.equal(r4.content[0].text, 'all-3-done');

		assert.deepEqual(settled, [
			{id: 601, exec_id: 'b1', content: 'ONE'},
			{id: 602, exec_id: 'b2', content: 'TWO'},
			{id: 603, exec_id: 'b3', content: 'THREE'},
		]);
		assert.deepEqual(closedIds, [601, 602, 603]);
	} finally {
		await harness.close();
	}
});


check('server: POST /control/event validates 6-variant union, returns 202, overrides stripped is_error, streams tool_update, and falls back to text heuristic when headless', async () => {
	const upstreamResults = [];
	let runIdx = 0;

	const harness = await createBridgeDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			const myIdx = ++runIdx;
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					if (myIdx === 5) {
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {exec_server_message: {id: 700 + myIdx, shell_stream_args: {command: 'echo live'}}}));
					} else {
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {exec_server_message: {id: 700 + myIdx, shell_args: {command: `cmd-${myIdx}`}}}));
					}
				} else if (msg.exec_client_message) {
					upstreamResults.push(msg.exec_client_message);
				} else if (msg.exec_client_control_message?.stream_close) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: `ok-${myIdx}`}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 5, output_tokens: 5}}}));
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		for (const bad of [
			{type: 'unknown_event'},
			{type: 'tool_errored', toolCallId: 't1'},
			{type: 'tool_denied', toolCallId: 't1', toolName: 'shell_command', redirected: 'nope'},
			{type: 'tool_update'},
		]) {
			const badRes = await fetch(`${harness.baseUrl}/control/event`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify(bad),
			});
			assert.equal(badRes.status, 400);
		}

		const postEvent = async (ev) => {
			const res = await fetch(`${harness.baseUrl}/control/event`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify(ev),
			});
			assert.equal(res.status, 202);
			assert.deepEqual(await res.json(), {ok: true, accepted: true});
		};
		const postMsg = (messages) =>
			fetch(`${harness.baseUrl}/v1/messages`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify({model: 'composer-1', max_tokens: 512, stream: false, tools: DEFAULT_ACTIVE_TOOLS, messages}),
			}).then((r) => r.json());

		const a1 = await postMsg([{role: 'user', content: 'run 1'}]);
		const id1 = a1.content[0].id;
		await postEvent({type: 'tool_errored', toolCallId: id1, toolName: 'shell_command', message: 'Process exited with code 2'});
		await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: id1, content: 'clean output'}]}]);
		assert.ok(upstreamResults.at(-1).shell_result.failure, 'tool_errored control event must force ShellFailure even with benign text');
		assert.match(upstreamResults.at(-1).shell_result.failure.stderr, /code 2/);

		const a2 = await postMsg([{role: 'user', content: 'run 2'}]);
		const id2 = a2.content[0].id;
		await postEvent({type: 'tool_hook_blocked', toolCallId: id2, toolName: 'shell_command', reason: 'Blocked by safety guard'});
		await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: id2, content: 'blocked'}]}]);
		assert.equal(upstreamResults.at(-1).shell_result.rejected.reason, 'Blocked by safety guard');

		const a3 = await postMsg([{role: 'user', content: 'run 3'}]);
		const id3 = a3.content[0].id;
		await postEvent({type: 'tool_denied', toolCallId: id3, toolName: 'shell_command', redirected: true, reason: 'Redirected to safer path'});
		await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: id3, content: 'ok'}]}]);
		assert.ok(upstreamResults.at(-1).shell_result.rejected, 'redirected tool_denied must never convert original action to success');
		assert.match(upstreamResults.at(-1).shell_result.rejected.reason, /Redirected/);

		const a4 = await postMsg([{role: 'user', content: 'run 4'}]);
		const id4 = a4.content[0].id;
		await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: id4, content: 'Blocked by safety guard: destructive rm'}]}]);
		assert.ok(upstreamResults.at(-1).shell_result.rejected, 'headless text heuristic must detect safety guard block');

		const before5 = upstreamResults.length;
		const a5 = await postMsg([{role: 'user', content: 'run 5'}]);
		const id5 = a5.content[0].id;
		await postEvent({type: 'tool_update', toolCallId: id5, chunk: 'live-chunk-1\n'});
		await postMsg([{role: 'user', content: [{type: 'tool_result', tool_use_id: id5, content: 'final-line\n'}]}]);
		const streamFrames = upstreamResults.slice(before5);
		assert.ok(streamFrames.some((m) => m.shell_stream?.start !== undefined));
		assert.ok(streamFrames.some((m) => m.shell_stream?.stdout?.data === 'live-chunk-1\n'));
		assert.ok(streamFrames.some((m) => m.shell_stream?.exit?.code === 0));
	} finally {
		await harness.close();
	}
});


check('server: cancellation, hard permission denial, run_end, interrupted, stale fresh turn, and ExecServerAbort tear down promptly (< 5s) with zero sibling interference', async () => {
	const abortedStreams = new Set();
	let execCounter = 800;

	const harness = await createBridgeDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			const myId = ++execCounter;
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			stream.once('aborted', () => abortedStreams.add(myId));
			stream.once('close', () => {
				if (stream.rstCode !== 0) abortedStreams.add(myId);
			});

			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					const userText = msg.run_request.action?.user_message_action?.user_message?.text ?? '';
					if (userText === 'server-abort') {
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {exec_server_message: {id: myId, shell_args: {command: 'long'}}}));
						setTimeout(() => {
							if (!stream.closed && !stream.destroyed) {
								ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {exec_server_control_message: {abort: {id: myId}}}));
								ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'after-server-abort'}}}));
								ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 1, output_tokens: 1}}}));
								ctx.sendConnectEndStream({});
							}
						}, 30);
					} else {
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {exec_server_message: {id: myId, shell_args: {command: `task-${myId}`}}}));
					}
				} else if (msg.exec_client_control_message?.stream_close && msg.exec_client_control_message.stream_close.id === myId) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: `sibling-survived-${myId}`}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 5, output_tokens: 5}}}));
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const postMsg = (messages, sessionId = 'sess-default') =>
			fetch(`${harness.baseUrl}/v1/messages`, {
				method: 'POST',
				headers: {...harness.headers, 'x-session-id': sessionId},
				body: JSON.stringify({model: 'composer-1', max_tokens: 512, stream: false, tools: DEFAULT_ACTIVE_TOOLS, messages}),
			}).then((r) => r.json());

		const postEvent = (ev) =>
			fetch(`${harness.baseUrl}/control/event`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify(ev),
			});

		const getStatus = () =>
			fetch(`${harness.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harness.secret}`},
			}).then((r) => r.json());

		const siblingTurn1 = await postMsg([{role: 'user', content: 'sibling'}], 'sess-sibling');
		const siblingToolId = siblingTurn1.content[0].id;
		assert.equal((await getStatus()).suspendedRuns, 1);

		const durations = [];
		for (let i = 0; i < 20; i += 1) {
			const sessionId = `sess-trial-${i}`;
			const t1 = await postMsg([{role: 'user', content: `trial-${i}`}], sessionId);
			const toolId = t1.content[0].id;
			const start = Date.now();

			const kind = i % 4;
			if (kind === 0) {
				await postEvent({type: 'tool_denied', toolCallId: toolId, toolName: 'shell_command', redirected: false, reason: 'Denied by user'});
			} else if (kind === 1) {
				await postEvent({type: 'run_end', toolCallIds: [toolId]});
			} else if (kind === 2) {
				await postEvent({type: 'interrupted', sessionId});
			} else {
				const fresh = await postMsg(
					[
						{role: 'user', content: `trial-${i}`},
						{role: 'assistant', content: [{type: 'tool_use', id: toolId, name: 'shell_command', input: {command: 'x'}}]},
						{role: 'user', content: 'new prompt after hard denial'},
					],
					sessionId,
				);
				await postEvent({type: 'run_end', toolCallIds: [fresh.content[0].id]});
			}

			while (Date.now() - start < 15_000) {
				const s = await getStatus();
				if (s.suspendedRuns === 1 && s.activeStreams === 0) break;
				await new Promise((r) => setTimeout(r, 10));
			}
			const elapsed = Date.now() - start;
			durations.push(elapsed);
		}

		const within5s = durations.filter((d) => d < 5_000).length;
		assert.ok(within5s / durations.length >= 0.95, `FR-033: expected >=95% within 5s, got ${within5s}/${durations.length}`);
		assert.ok(durations.every((d) => d < 15_000), 'FR-033: zero affected runs may remain active after 15s');

		const siblingTurn2 = await postMsg(
			[{role: 'user', content: [{type: 'tool_result', tool_use_id: siblingToolId, content: 'sibling ok'}]}],
			'sess-sibling',
		);
		assert.equal(siblingTurn2.stop_reason, 'end_turn');
		assert.match(siblingTurn2.content[0].text, /sibling-survived-/);

		const finalStatus = await getStatus();
		assert.equal(finalStatus.suspendedRuns, 0);
		assert.equal(finalStatus.activeStreams, 0);
		assert.equal(finalStatus.activeSessions, 0);
	} finally {
		await harness.close();
	}
});

check('tool-bridge: rejects malformed or empty args across read/write/delete/shell/fetch/mcp/pi_* variants cleanly in-band', () => {
	const cwd = '/workspace/proj';
	const malformedCases = [
		{label: 'read_args empty path', exec: {id: 301, read_args: {path: '   '}}, checkRes: (m) => Boolean(m.exec_client_message?.read_result?.error)},
		{label: 'write_args empty path', exec: {id: 302, write_args: {path: '', file_text: 'abc'}}, checkRes: (m) => Boolean(m.exec_client_message?.write_result?.error)},
		{label: 'delete_args empty path', exec: {id: 303, delete_args: {path: ''}}, checkRes: (m) => Boolean(m.exec_client_message?.delete_result?.error)},
		{label: 'shell_args empty command', exec: {id: 304, shell_args: {command: '   '}}, checkRes: (m) => Boolean(m.exec_client_message?.shell_result?.failure)},
		{label: 'fetch_args empty url', exec: {id: 305, fetch_args: {url: ''}}, checkRes: (m) => Boolean(m.exec_client_message?.fetch_result?.error)},
		{label: 'mcp_args empty name', exec: {id: 306, mcp_args: {name: ''}}, checkRes: (m) => Boolean(m.exec_client_message?.mcp_result?.tool_not_found || m.exec_client_message?.mcp_result?.error)},
		{label: 'mcp_args truncated Value wire', exec: {id: 307, mcp_args: {name: 'github_list_prs', args: {repo: new Uint8Array([0x1a, 0x40, 0x61])}}}, checkRes: (m) => Boolean(m.exec_client_message?.mcp_result?.error)},
		{label: 'pi_read_args empty path', exec: {id: 308, pi_read_args: {path: ''}}, checkRes: (m) => Boolean(m.exec_client_message?.pi_read_result?.error)},
		{label: 'pi_bash_args empty command', exec: {id: 309, pi_bash_args: {command: '  '}}, checkRes: (m) => Boolean(m.exec_client_message?.pi_bash_result?.error)},
		{label: 'pi_edit_args empty path', exec: {id: 310, pi_edit_args: {path: '', edits: [{old_text: 'a', new_text: 'b'}]}}, checkRes: (m) => Boolean(m.exec_client_message?.pi_edit_result?.error)},
		{label: 'pi_edit_args empty edits', exec: {id: 311, pi_edit_args: {path: 'a.txt', edits: []}}, checkRes: (m) => m.exec_client_message?.pi_edit_result?.success?.output === 'No edits requested'},
		{label: 'pi_write_args empty path', exec: {id: 312, pi_write_args: {path: '', content: 'x'}}, checkRes: (m) => Boolean(m.exec_client_message?.pi_write_result?.error)},
		{label: 'pi_grep_args empty pattern', exec: {id: 313, pi_grep_args: {pattern: ''}}, checkRes: (m) => Boolean(m.exec_client_message?.pi_grep_result?.error)},
		{label: 'pi_find_args empty pattern', exec: {id: 314, pi_find_args: {pattern: ''}}, checkRes: (m) => Boolean(m.exec_client_message?.pi_find_result?.error)},
	];

	for (const tc of malformedCases) {
		const res = translateExecServerMessage(tc.exec, {cwd, activeTools: DEFAULT_ACTIVE_TOOLS});
		assert.equal(res.kind, 'in_band', `${tc.label} must resolve in-band without bridging`);
		assert.ok(tc.checkRes(res.frames[0]), `${tc.label} must produce expected typed error result`);
	}
});

check('server: /control/event boundary validation (400/413/415) and secret redaction across tool-bridge responses', async () => {
	const crsrLeak = 'crsr_tool_bridge_redaction_key_42';
	const harness = await createBridgeDaemonHarness({
		serverOptions: {maxControlBodyBytes: 128},
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {text_delta: {text: `clean ${crsrLeak}`}},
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
		},
	});

	const allSecrets = [harness.secret, harness.tokens.accessToken, harness.tokens.refreshToken, crsrLeak];

	try {
		const rCorrupt = await fetch(`${harness.baseUrl}/control/event`, {
			method: 'POST',
			headers: harness.headers,
			body: `{"type":"tool_update","toolCallId":"${crsrLeak}`,
		});
		assert.equal(rCorrupt.status, 400);
		assertRedacted(await rCorrupt.text(), allSecrets);

		const rArray = await fetch(`${harness.baseUrl}/control/event`, {
			method: 'POST',
			headers: harness.headers,
			body: '[]',
		});
		assert.equal(rArray.status, 400);
		assertRedacted(await rArray.text(), allSecrets);

		const rOversized = await fetch(`${harness.baseUrl}/control/event`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({type: 'tool_update', toolCallId: 'z'.repeat(256)}),
		});
		assert.equal(rOversized.status, 413);
		const overText = await rOversized.text();
		assert.equal(JSON.parse(overText).error.type, 'payload_too_large');
		assertRedacted(overText, allSecrets);

		const rMedia = await fetch(`${harness.baseUrl}/control/event`, {
			method: 'POST',
			headers: {authorization: `Bearer ${harness.secret}`, 'content-type': 'text/plain'},
			body: '{}',
		});
		assert.equal(rMedia.status, 415);
		assertRedacted(await rMedia.text(), allSecrets);

		const rMsg = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({model: 'composer-1', max_tokens: 64, stream: true, messages: [{role: 'user', content: 'hi'}]}),
		});
		assert.equal(rMsg.status, 200);
		assertRedacted(await rMsg.text(), allSecrets);
	} finally {
		await harness.close();
	}
});



check('R017: two independent bridges receiving the exact same tool_call_id and runId ALWAYS produce distinct ccToolUseIds', () => {
	const bridgeA = createStreamToolBridge({runId: 'same-run', cwd: '/workspace'});
	const bridgeB = createStreamToolBridge({runId: 'same-run', cwd: '/workspace'});

	assert.notEqual(bridgeA.runEntropy, bridgeB.runEntropy, 'independent bridges must have distinct cryptographic runEntropy');
	assert.match(bridgeA.runEntropy, /^[0-9a-f]{12}$/);
	assert.match(bridgeB.runEntropy, /^[0-9a-f]{12}$/);

	const parentIds = [
		'toolu_parent_same_1',
		'raw_parent_same_2',
		'', 
	];

	for (let i = 0; i < parentIds.length; i += 1) {
		const execId = i + 1;
		const msg = {
			id: execId,
			exec_id: `exec_${execId}`,
			read_args: {path: 'src/index.js', tool_call_id: parentIds[i]},
		};
		const a = bridgeA.enqueueExec(msg);
		const b = bridgeB.enqueueExec(msg);

		assert.ok(a.item.ccToolUseId.startsWith(`toolu_${bridgeA.runEntropy}_`), `bridgeA ID must include runEntropy: ${a.item.ccToolUseId}`);
		assert.ok(b.item.ccToolUseId.startsWith(`toolu_${bridgeB.runEntropy}_`), `bridgeB ID must include runEntropy: ${b.item.ccToolUseId}`);
		assert.notEqual(
			a.item.ccToolUseId,
			b.item.ccToolUseId,
			`cross-run collision for tool_call_id="${parentIds[i]}": ${a.item.ccToolUseId}`,
		);
	}

	const dup1 = bridgeA.enqueueExec({
		id: 100,
		read_args: {path: 'a.txt', tool_call_id: 'toolu_dup'},
	});
	const dup2 = bridgeA.enqueueExec({
		id: 101,
		read_args: {path: 'b.txt', tool_call_id: 'toolu_dup'},
	});
	assert.notEqual(dup1.item.ccToolUseId, dup2.item.ccToolUseId);
	assert.ok(dup2.item.ccToolUseId.endsWith('_2'));
});


check('R034: readCache invalidates on write_args, pi_write_args, pi_edit_args, and delete_args and enforces LRU byte cap', () => {
	assert.equal(DEFAULT_READ_CACHE_MAX_BYTES, 16 * 1024 * 1024);

	const lru = createBoundedReadCache(10); 
	lru.set('/workspace/a.txt', '12345'); 
	lru.set('/workspace/b.txt', '67890'); 
	assert.equal(lru.get('/workspace/./a.txt'), '12345');
	lru.set('/workspace/c.txt', 'abcde');
	assert.equal(lru.get('/workspace/a.txt'), '12345');
	assert.equal(lru.get('/workspace/b.txt'), undefined);
	assert.equal(lru.get('/workspace/c.txt'), 'abcde');
	assert.equal(lru.totalBytes, 10);
	lru.set('/workspace/huge.txt', 'x'.repeat(20));
	assert.equal(lru.get('/workspace/huge.txt'), undefined);
	assert.equal(lru.totalBytes, 10);

	const bridge = createStreamToolBridge({runId: 'r034', cwd: '/workspace', readCacheMaxBytes: 1024});

	const seedRead = (id, relPath, content) => {
		const reg = bridge.enqueueExec({id, read_args: {path: relPath}});
		bridge.resolveToolResult(reg.item.ccToolUseId, {content, is_error: false});
		assert.equal(bridge.readCache.get(resolve('/workspace', relPath)), content);
	};

	seedRead(1, 'src/w.txt', 'old-w');
	const wReg = bridge.enqueueExec({id: 2, write_args: {path: './src/w.txt', file_text: 'new-w'}});
	bridge.resolveToolResult(wReg.item.ccToolUseId, {content: 'ok', is_error: false});
	assert.equal(bridge.readCache.get('/workspace/src/w.txt'), undefined, 'write_args must invalidate readCache');

	seedRead(3, 'src/pw.txt', 'old-pw');
	const pwReg = bridge.enqueueExec({id: 4, pi_write_args: {path: 'src/pw.txt', content: 'new-pw'}});
	bridge.resolveToolResult(pwReg.item.ccToolUseId, {content: 'ok', is_error: false});
	assert.equal(bridge.readCache.get('/workspace/src/pw.txt'), undefined, 'pi_write_args must invalidate readCache');

	seedRead(5, 'src/pe.txt', 'old-pe');
	const peReg = bridge.enqueueExec({
		id: 6,
		pi_edit_args: {path: 'src/pe.txt', edits: [{old_text: 'old', new_text: 'new'}]},
	});
	bridge.resolveToolResult(peReg.item.ccToolUseId, {content: 'edited', is_error: false});
	assert.equal(bridge.readCache.get('/workspace/src/pe.txt'), undefined, 'pi_edit_args must invalidate readCache');

	seedRead(7, 'src/del.txt', 'old-del');
	const dReg = bridge.enqueueExec({id: 8, delete_args: {path: 'src/del.txt'}});
	bridge.resolveToolResult(dReg.item.ccToolUseId, {content: 'deleted', is_error: false});
	assert.equal(bridge.readCache.get('/workspace/src/del.txt'), undefined, 'delete_args must invalidate readCache');

	seedRead(9, 'src/keep.txt', 'still-valid');
	const failWrite = bridge.enqueueExec({id: 10, write_args: {path: 'src/keep.txt', file_text: 'bad'}});
	bridge.resolveToolResult(failWrite.item.ccToolUseId, {content: 'EACCES', is_error: true});
	assert.equal(bridge.readCache.get('/workspace/src/keep.txt'), 'still-valid');
});


check('R020: ExecServerAbort invokes onHostToolAbort, closes upstream exec, and rejects stale late tool_result without re-sending', async () => {
	const hostAborts = [];
	const upstreamExecMsgs = [];
	const upstreamCloses = [];
	let sendAbortNow = null;

	const harness = await createBridgeDaemonHarness({
		serverOptions: {
			onHostToolAbort: (info) => {
				hostAborts.push(info);
			},
		},
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {id: 501, shell_args: {command: 'sleep 60'}},
						}),
					);
					sendAbortNow = () => {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								exec_server_control_message: {abort: {id: 501}},
							}),
						);
					};
				} else if (msg.exec_client_message) {
					upstreamExecMsgs.push(msg.exec_client_message);
				} else if (msg.exec_client_control_message?.stream_close) {
					upstreamCloses.push(msg.exec_client_control_message.stream_close.id);
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							interaction_update: {turn_ended: {input_tokens: 1, output_tokens: 1}},
						}),
					);
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const res1 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r020'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [{role: 'user', content: 'run long shell'}],
			}),
		});
		assert.equal(res1.status, 200);
		const body1 = await res1.json();
		assert.equal(body1.stop_reason, 'tool_use');
		const ccToolUseId = body1.content[0].id;

		assert.ok(typeof sendAbortNow === 'function');
		sendAbortNow();

		const deadline = Date.now() + 2_000;
		while ((hostAborts.length === 0 || upstreamCloses.length === 0) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 10));
		}

		assert.equal(hostAborts.length, 1, 'onHostToolAbort must be invoked exactly once');
		assert.equal(hostAborts[0].ccToolUseId, ccToolUseId);
		assert.equal(hostAborts[0].execMsgId, 501);
		assert.equal(hostAborts[0].toolName, 'shell_command');
		assert.match(hostAborts[0].reason, /ExecServerAbort/i);
		assert.deepEqual(upstreamCloses, [501], 'upstream must receive ExecClientStreamClose for aborted exec');

		const cleanDeadline = Date.now() + 2_000;
		let status = null;
		while (Date.now() < cleanDeadline) {
			status = await fetch(`${harness.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harness.secret}`},
			}).then((r) => r.json());
			if (status.suspendedRuns === 0 && status.activeSessions === 0) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.equal(status.suspendedRuns, 0);
		assert.equal(status.activeSessions, 0);

		const resLate = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r020'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [
					{role: 'user', content: 'run long shell'},
					{role: 'assistant', content: [{type: 'tool_use', id: ccToolUseId, name: 'shell_command', input: {command: 'sleep 60'}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: ccToolUseId, content: 'stale late output'}]},
				],
			}),
		});
		assert.equal(resLate.status, 400);
		const lateJson = await resLate.json();
		assert.equal(lateJson.type, 'error');
		assert.equal(lateJson.error.type, 'aborted_tool_result');
		assert.match(lateJson.error.message, /aborted|ExecServerAbort/i);
		assert.equal(upstreamExecMsgs.length, 0, 'late stale tool_result must NEVER be re-sent to Cursor');
	} finally {
		await harness.close();
	}
});


check('R024: throwing ExecClientMessage write still attempts ExecClientStreamClose in nested finally (both in-band and resumed)', async () => {
	const receivedCloses = [];
	const thrownExecIds = [];

	const faultyConnect = (authority, opts) => {
		const session = http2.connect(authority, opts);
		const origRequest = session.request.bind(session);
		session.request = (headers, reqOpts) => {
			const stream = origRequest(headers, reqOpts);
			const origWrite = stream.write.bind(stream);
			stream.write = (chunk, encoding, cb) => {
				const callback = typeof encoding === 'function' ? encoding : cb;
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				if (buf.length >= 5 && buf[0] === 0) {
					const len = buf.readUInt32BE(1);
					if (buf.length >= 5 + len) {
						try {
							const decoded = decodeMessage('AgentClientMessage', buf.subarray(5, 5 + len));
							if (decoded.exec_client_message) {
								thrownExecIds.push(decoded.exec_client_message.id);
								queueMicrotask(() => callback?.(new Error('injected ExecClientMessage write failure')));
								return false;
							}
						} catch (_err) {
							void _err;
						}
					}
				}
				return origWrite(chunk, encoding, cb);
			};
			return stream;
		};
		return session;
	};

	const harness = await createBridgeDaemonHarness({
		serverOptions: {
			connect: faultyConnect,
		},
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					const text = msg.run_request.action?.user_message_action?.user_message?.text ?? '';
					if (text === 'in-band-throw') {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								exec_server_message: {id: 601, request_context_args: {}},
							}),
						);
					} else {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								exec_server_message: {id: 602, shell_args: {command: 'echo r024'}},
							}),
						);
					}
				} else if (msg.exec_client_control_message?.stream_close) {
					receivedCloses.push(msg.exec_client_control_message.stream_close.id);
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'closed-ok'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 1, output_tokens: 1}}}));
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const rInBand = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r024-inband'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [{role: 'user', content: 'in-band-throw'}],
			}),
		});
		assert.ok(rInBand.status >= 400, 'in-band write failure surfaces error');
		const closeDeadlineA = Date.now() + 2_000;
		while (!receivedCloses.includes(601) && Date.now() < closeDeadlineA) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(thrownExecIds.includes(601), 'injected throw must have fired for in-band exec 601');
		assert.ok(receivedCloses.includes(601), 'R024: ExecClientStreamClose(601) MUST still be attempted in nested finally');

		const rStart = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r024-resume'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [{role: 'user', content: 'resume-throw'}],
			}),
		});
		const startJson = await rStart.json();
		assert.equal(startJson.stop_reason, 'tool_use');
		const toolId = startJson.content[0].id;

		const rResume = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r024-resume'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [
					{role: 'user', content: 'resume-throw'},
					{role: 'assistant', content: [{type: 'tool_use', id: toolId, name: 'shell_command', input: {command: 'echo r024'}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: toolId, content: 'ok'}]},
				],
			}),
		});
		assert.ok(rResume.status >= 400, 'resumed write failure must surface error');
		const closeDeadlineB = Date.now() + 2_000;
		while (!receivedCloses.includes(602) && Date.now() < closeDeadlineB) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(thrownExecIds.includes(602), 'injected throw must have fired for resumed exec 602');
		assert.ok(receivedCloses.includes(602), 'R024: ExecClientStreamClose(602) MUST still be attempted in nested finally');
	} finally {
		await harness.close();
	}
});


check('R037: multibyte emoji and CJK tool_update chunks truncate strictly <= 16 KiB with zero U+FFFD or broken surrogates', async () => {
	const hasBrokenSurrogate = (s) => /[�-�]/.test(s.replace(/[�-�][�-�]/g, ''));

	const emoji = '😀'; 
	const cjk = '中'; 
	const accented = 'é'; 

	for (const maxBytes of [0, 1, 2, 3, 4, 5, 7, 15, 16 * 1024]) {
		for (const sample of [emoji.repeat(5000), cjk.repeat(6000), 'a' + emoji.repeat(5000), 'ab' + cjk.repeat(6000), accented.repeat(9000)]) {
			const out = truncateUtf8Bytes(sample, maxBytes);
			assert.ok(Buffer.byteLength(out, 'utf8') <= maxBytes, `UTF-8 byte length must be <= ${maxBytes}`);
			assert.ok(!out.includes('\uFFFD'), 'truncated output must contain zero U+FFFD replacement chars');
			assert.equal(hasBrokenSurrogate(out), false, 'truncated output must contain zero lone UTF-16 surrogates');
		}
	}

	const receivedStdouts = [];
	const harness = await createBridgeDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {id: 701, shell_stream_args: {command: 'stream-unicode'}},
						}),
					);
				} else if (msg.exec_client_message?.shell_stream?.stdout?.data !== undefined) {
					receivedStdouts.push(msg.exec_client_message.shell_stream.stdout.data);
				} else if (msg.exec_client_control_message?.stream_close) {
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {text_delta: {text: 'done'}}}));
					ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 1, output_tokens: 1}}}));
					ctx.sendConnectEndStream({});
					break;
				}
			}
		},
	});

	try {
		const t1 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r037'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [{role: 'user', content: 'stream unicode'}],
			}),
		}).then((r) => r.json());
		const toolId = t1.content[0].id;

		const bigEmoji = 'X' + emoji.repeat(5_000);
		const bigCjk = 'YZ' + cjk.repeat(7_000);

		for (const chunk of [bigEmoji, bigCjk]) {
			const evRes = await fetch(`${harness.baseUrl}/control/event`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify({type: 'tool_update', toolCallId: toolId, chunk}),
			});
			assert.equal(evRes.status, 202);
		}

		const t2 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r037'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 128,
				stream: false,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [
					{role: 'user', content: 'stream unicode'},
					{role: 'assistant', content: [{type: 'tool_use', id: toolId, name: 'shell_command', input: {command: 'stream-unicode'}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: toolId, content: 'ok'}]},
				],
			}),
		}).then((r) => r.json());
		assert.equal(t2.stop_reason, 'end_turn');

		assert.ok(receivedStdouts.length >= 2, 'expected both streamed tool_update stdout chunks');
		for (const out of receivedStdouts.slice(0, 2)) {
			const bytes = Buffer.byteLength(out, 'utf8');
			assert.ok(bytes > 0 && bytes <= 16 * 1024, `streamed chunk bytes (${bytes}) must be strictly <= 16384`);
			assert.ok(!out.includes('\uFFFD'), 'streamed chunk must have zero U+FFFD replacement characters');
			assert.equal(hasBrokenSurrogate(out), false, 'streamed chunk must have zero broken UTF-16 surrogates');
		}
		assert.equal(Buffer.byteLength(receivedStdouts[0], 'utf8'), 16_381);
		assert.equal(Buffer.byteLength(receivedStdouts[1], 'utf8'), 16_382);
	} finally {
		await harness.close();
	}
});


check('R050: FR-033/SC-008 full 6-category independent timed matrix asserts user-visible and model-visible outcomes (< 5s target / 15s hard bound)', async () => {
	const modelEventsByPrompt = new Map(); 
	const hostAborts = [];
	const abortTriggersByPrompt = new Map();
	let execSeq = 900;

	const harness = await createBridgeDaemonHarness({
		serverOptions: {
			onHostToolAbort: (info) => hostAborts.push(info),
		},
		runHandler: async (stream, _headers, ctx) => {
			const myId = ++execSeq;
			let promptKey = null;
			const record = {execMsgs: [], closes: [], aborted: false};
			stream.once('aborted', () => {
				record.aborted = true;
			});
			stream.once('close', () => {
				if (stream.rstCode !== 0) record.aborted = true;
			});
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});

			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					promptKey = msg.run_request.action?.user_message_action?.user_message?.text ?? `run-${myId}`;
					modelEventsByPrompt.set(promptKey, record);
					if (promptKey.startsWith('exec-abort-')) {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								exec_server_message: {id: myId, shell_args: {command: promptKey}},
							}),
						);
						abortTriggersByPrompt.set(promptKey, () => {
							if (!stream.closed && !stream.destroyed) {
								ctx.sendConnectFrame(
									encodeMessage('AgentServerMessage', {
										exec_server_control_message: {abort: {id: myId}},
									}),
								);
							}
						});
					} else {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								exec_server_message: {id: myId, shell_args: {command: promptKey}},
							}),
						);
					}
				} else if (msg.exec_client_message) {
					record.execMsgs.push(msg.exec_client_message);
				} else if (msg.exec_client_control_message?.stream_close) {
					record.closes.push(msg.exec_client_control_message.stream_close.id);
					if (promptKey?.startsWith('exec-abort-')) {
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 1, output_tokens: 1}}}));
						ctx.sendConnectEndStream({});
						break;
					}
					if (promptKey?.startsWith('guard-block-') || promptKey?.startsWith('redirect-deny-') || promptKey === 'matrix-sibling') {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								interaction_update: {text_delta: {text: `model-handled:${promptKey}`}},
							}),
						);
						ctx.sendConnectFrame(encodeMessage('AgentServerMessage', {interaction_update: {turn_ended: {input_tokens: 5, output_tokens: 5}}}));
						ctx.sendConnectEndStream({});
						break;
					}
				}
			}
		},
	});

	try {
		const postMsg = async (messages, sessionId) => {
			const res = await fetch(`${harness.baseUrl}/v1/messages`, {
				method: 'POST',
				headers: {...harness.headers, 'x-session-id': sessionId},
				body: JSON.stringify({
					model: 'composer-1',
					max_tokens: 256,
					stream: false,
					tools: DEFAULT_ACTIVE_TOOLS,
					messages,
				}),
			});
			return {status: res.status, json: await res.json()};
		};

		const postEvent = (ev) =>
			fetch(`${harness.baseUrl}/control/event`, {
				method: 'POST',
				headers: harness.headers,
				body: JSON.stringify(ev),
			});

		const getStatus = () =>
			fetch(`${harness.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harness.secret}`},
			}).then((r) => r.json());

		const waitUntilSiblingOnly = async (startMs) => {
			while (Date.now() - startMs < 15_000) {
				const s = await getStatus();
				if (s.suspendedRuns === 1 && s.activeStreams === 0) return Date.now() - startMs;
				await new Promise((r) => setTimeout(r, 10));
			}
			return Date.now() - startMs;
		};

		const sib1 = await postMsg([{role: 'user', content: 'matrix-sibling'}], 'sess-matrix-sibling');
		assert.equal(sib1.status, 200);
		const siblingToolId = sib1.json.content[0].id;
		assert.equal((await getStatus()).suspendedRuns, 1);

		const categoryDurations = {};

		{
			const prompt = 'user-cancel-1';
			const t1 = await postMsg([{role: 'user', content: prompt}], 'sess-cat-1');
			assert.equal(t1.json.stop_reason, 'tool_use');
			const start = Date.now();
			const ev = await postEvent({type: 'interrupted', sessionId: 'sess-cat-1'});
			assert.equal(ev.status, 202);
			categoryDurations.userCancellation = await waitUntilSiblingOnly(start);
			const modelRec = modelEventsByPrompt.get(prompt);
			assert.ok(
				modelRec.aborted || modelRec.execMsgs.some((m) => m.shell_result?.rejected !== undefined),
				'Cat 1 model outcome: upstream must receive cancellation rejection or abort',
			);
		}

		{
			const prompt = 'hard-deny-2';
			const t1 = await postMsg([{role: 'user', content: prompt}], 'sess-cat-2');
			const toolId = t1.json.content[0].id;
			const start = Date.now();
			const ev = await postEvent({
				type: 'tool_denied',
				toolCallId: toolId,
				toolName: 'shell_command',
				redirected: false,
				reason: 'Hard permission denial by user',
			});
			assert.equal(ev.status, 202);
			categoryDurations.hardPermissionDenial = await waitUntilSiblingOnly(start);
			const modelRec = modelEventsByPrompt.get(prompt);
			assert.ok(
				modelRec.aborted || modelRec.execMsgs.some((m) => m.shell_result?.rejected !== undefined),
				'Cat 2 model outcome: upstream must receive typed rejection / abort on hard denial',
			);
		}

		{
			const prompt = 'guard-block-3';
			const t1 = await postMsg([{role: 'user', content: prompt}], 'sess-cat-3');
			const toolId = t1.json.content[0].id;
			const start = Date.now();
			const ev = await postEvent({
				type: 'tool_hook_blocked',
				toolCallId: toolId,
				toolName: 'shell_command',
				reason: 'Blocked by security guard hook',
			});
			assert.equal(ev.status, 202);
			const t2 = await postMsg(
				[
					{role: 'user', content: prompt},
					{role: 'assistant', content: [{type: 'tool_use', id: toolId, name: 'shell_command', input: {command: prompt}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: toolId, content: 'Blocked by security guard hook'}]},
				],
				'sess-cat-3',
			);
			categoryDurations.guardBlock = await waitUntilSiblingOnly(start);
			assert.equal(t2.status, 200);
			assert.equal(t2.json.stop_reason, 'end_turn');
			assert.equal(t2.json.content[0].text, `model-handled:${prompt}`);
			const modelRec = modelEventsByPrompt.get(prompt);
			assert.ok(modelRec.execMsgs.some((m) => m.shell_result?.rejected?.reason?.includes('security guard hook')));
			assert.equal(modelRec.closes.length, 1);
		}

		{
			const prompt = 'redirect-deny-4';
			const t1 = await postMsg([{role: 'user', content: prompt}], 'sess-cat-4');
			const toolId = t1.json.content[0].id;
			const start = Date.now();
			const ev = await postEvent({
				type: 'tool_denied',
				toolCallId: toolId,
				toolName: 'shell_command',
				redirected: true,
				reason: 'Use read_file instead of shell',
			});
			assert.equal(ev.status, 202);
			const t2 = await postMsg(
				[
					{role: 'user', content: prompt},
					{role: 'assistant', content: [{type: 'tool_use', id: toolId, name: 'shell_command', input: {command: prompt}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: toolId, content: 'Use read_file instead of shell'}]},
				],
				'sess-cat-4',
			);
			categoryDurations.redirectedDenial = await waitUntilSiblingOnly(start);
			assert.equal(t2.status, 200);
			assert.equal(t2.json.stop_reason, 'end_turn');
			assert.equal(t2.json.content[0].text, `model-handled:${prompt}`);
			const modelRec = modelEventsByPrompt.get(prompt);
			assert.ok(modelRec.execMsgs.some((m) => m.shell_result?.rejected?.reason?.includes('Use read_file instead')));
			assert.equal(modelRec.closes.length, 1);
		}

		{
			const prompt = 'exec-abort-5';
			const t1 = await postMsg([{role: 'user', content: prompt}], 'sess-cat-5');
			const toolId = t1.json.content[0].id;
			const start = Date.now();
			abortTriggersByPrompt.get(prompt)();
			categoryDurations.execServerAbort = await waitUntilSiblingOnly(start);
			assert.ok(hostAborts.some((a) => a.ccToolUseId === toolId), 'Cat 5 user outcome: onHostToolAbort must fire');
			const stale = await postMsg(
				[
					{role: 'user', content: prompt},
					{role: 'assistant', content: [{type: 'tool_use', id: toolId, name: 'shell_command', input: {command: prompt}}]},
					{role: 'user', content: [{type: 'tool_result', tool_use_id: toolId, content: 'late'}]},
				],
				'sess-cat-5',
			);
			assert.equal(stale.status, 400);
			assert.equal(stale.json.error.type, 'aborted_tool_result');
			const modelRec = modelEventsByPrompt.get(prompt);
			assert.equal(modelRec.closes.length, 1);
			assert.equal(modelRec.execMsgs.length, 0);
		}

		{
			const stalePrompt = 'turn-abort-stale-6';
			const t1 = await postMsg([{role: 'user', content: stalePrompt}], 'sess-cat-6');
			const staleToolId = t1.json.content[0].id;
			const start = Date.now();
			const fresh = await postMsg(
				[
					{role: 'user', content: stalePrompt},
					{role: 'assistant', content: [{type: 'tool_use', id: staleToolId, name: 'shell_command', input: {command: stalePrompt}}]},
					{role: 'user', content: 'turn-abort-fresh-6'},
				],
				'sess-cat-6',
			);
			assert.equal(fresh.status, 200);
			await postEvent({type: 'run_end', toolCallIds: [fresh.json.content[0].id]});
			categoryDurations.turnAbort = await waitUntilSiblingOnly(start);
			const staleModelRec = modelEventsByPrompt.get(stalePrompt);
			assert.ok(
				staleModelRec.aborted || staleModelRec.execMsgs.some((m) => m.shell_result?.rejected !== undefined),
				'Cat 6 model outcome: evicted stale run must be cancelled/aborted upstream',
			);
		}

		const keys = Object.keys(categoryDurations);
		assert.equal(keys.length, 6, 'all 6 FR-033/SC-008 categories must be independently measured');
		for (const [cat, ms] of Object.entries(categoryDurations)) {
			assert.ok(ms < 5_000, `FR-033 category "${cat}" exceeded 5s target: ${ms}ms`);
			assert.ok(ms < 15_000, `FR-033 category "${cat}" exceeded 15s hard bound: ${ms}ms`);
		}

		const sib2 = await postMsg(
			[{role: 'user', content: [{type: 'tool_result', tool_use_id: siblingToolId, content: 'sibling ok'}]}],
			'sess-matrix-sibling',
		);
		assert.equal(sib2.status, 200);
		assert.equal(sib2.json.stop_reason, 'end_turn');
		assert.equal(sib2.json.content[0].text, 'model-handled:matrix-sibling');

		const finalStatus = await getStatus();
		assert.equal(finalStatus.suspendedRuns, 0);
		assert.equal(finalStatus.activeStreams, 0);
		assert.equal(finalStatus.activeSessions, 0);
	} finally {
		await harness.close();
	}
});


check('R020: ExecServerAbort triggers default production host cancellation (no onHostToolAbort), returns abortedToolCallIds on /control/event, rejects late tool_result, and cleans up without hanging', async () => {
	const upstreamExecMsgs = [];
	const upstreamCloses = [];
	let sendAbortNow = null;

	const harness = await createBridgeDaemonHarness({
		runHandler: async (stream, _headers, ctx) => {
			stream.respond({':status': 200, 'content-type': 'application/connect+proto'});
			for await (const frame of ctx.readConnectFrames()) {
				const msg = decodeMessage('AgentClientMessage', frame.payload);
				if (msg.run_request) {
					ctx.sendConnectFrame(
						encodeMessage('AgentServerMessage', {
							exec_server_message: {id: 601, shell_args: {command: 'sleep 90'}},
						}),
					);
					sendAbortNow = () => {
						ctx.sendConnectFrame(
							encodeMessage('AgentServerMessage', {
								exec_server_control_message: {abort: {id: 601}},
							}),
						);
					};
				} else if (msg.exec_client_message) {
					upstreamExecMsgs.push(msg.exec_client_message);
				} else if (msg.exec_client_control_message?.stream_close) {
					upstreamCloses.push(msg.exec_client_control_message.stream_close.id);
				}
			}
		},
	});

	try {
		const res1 = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r020-prod'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [{role: 'user', content: 'run long shell'}],
			}),
		});
		assert.equal(res1.status, 200);
		const body1 = await res1.json();
		assert.equal(body1.stop_reason, 'tool_use');
		const ccToolUseId = body1.content[0].id;

		assert.ok(typeof sendAbortNow === 'function');
		sendAbortNow();

		const closeDeadline = Date.now() + 2_000;
		while (upstreamCloses.length === 0 && Date.now() < closeDeadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.deepEqual(upstreamCloses, [601], 'upstream must receive ExecClientStreamClose for aborted exec');

		const evRes = await fetch(`${harness.baseUrl}/control/event`, {
			method: 'POST',
			headers: harness.headers,
			body: JSON.stringify({
				type: 'tool_update',
				toolCallId: ccToolUseId,
				chunk: 'still running...',
			}),
		});
		assert.equal(evRes.status, 202);
		const evJson = await evRes.json();
		assert.equal(evJson.ok, true);
		assert.equal(evJson.accepted, true);
		assert.ok(
			Array.isArray(evJson.abortedToolCallIds) && evJson.abortedToolCallIds.includes(ccToolUseId),
			`/control/event 202 must include abortedToolCallIds containing ${ccToolUseId}, got: ${JSON.stringify(evJson)}`,
		);

		const lateRes = await fetch(`${harness.baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {...harness.headers, 'x-session-id': 'sess-r020-prod'},
			body: JSON.stringify({
				model: 'composer-1',
				max_tokens: 256,
				stream: false,
				tools: DEFAULT_ACTIVE_TOOLS,
				messages: [
					{role: 'user', content: 'run long shell'},
					{role: 'assistant', content: body1.content},
					{
						role: 'user',
						content: [{type: 'tool_result', tool_use_id: ccToolUseId, content: 'stale output'}],
					},
				],
			}),
		});
		assert.equal(lateRes.status, 400);
		const lateJson = await lateRes.json();
		assert.equal(lateJson.error?.type, 'aborted_tool_result');
		assert.equal(upstreamExecMsgs.length, 0, 'aborted tool_result must NEVER be forwarded to Cursor');

		const cleanDeadline = Date.now() + 2_000;
		let status = null;
		while (Date.now() < cleanDeadline) {
			status = await fetch(`${harness.baseUrl}/control/status`, {
				headers: {authorization: `Bearer ${harness.secret}`},
			}).then((r) => r.json());
			if (status.suspendedRuns === 0 && status.activeSessions === 0) break;
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(status.suspendedRuns, 0, 'last-exec ExecServerAbort must clean up suspended run');
		assert.equal(status.activeSessions, 0, 'last-exec ExecServerAbort must release session work');
	} finally {
		await harness.close();
	}
});


check('R057: pendingExecQueue cursor deque + tombstone Set handles 5,000 execs and out-of-order aborts in O(N) time', () => {
	const bridge = createStreamToolBridge({
		cwd: '/workspace',
		activeTools: DEFAULT_ACTIVE_TOOLS,
		runId: 'r057-run',
	});

	const t0 = performance.now();
	const items = [];
	for (let i = 1; i <= 5_000; i += 1) {
		const res = bridge.enqueueExec({id: i, read_args: {path: `src/file-${i}.ts`}});
		assert.equal(res.kind, 'tool_use');
		items.push(res.item);
	}
	assert.equal(bridge.pendingExecQueue.length, 5_000);

	for (let i = 1; i <= 5_000; i += 2) {
		const removed = bridge.removeByExecMsgId(i);
		assert.ok(removed && removed.execMsgId === i);
	}
	assert.equal(bridge.pendingExecQueue.length, 2_500);

	for (let i = 2; i <= 5_000; i += 2) {
		const next = bridge.peekNextUnexposed();
		assert.ok(next, `expected next unexposed item for id=${i}`);
		assert.equal(next.execMsgId, i);
		bridge.markExposed(next.ccToolUseId);
		const settled = bridge.resolveToolResult(next.ccToolUseId, {content: 'ok'});
		assert.equal(settled.done, true);
	}

	const elapsedMs = performance.now() - t0;
	assert.equal(bridge.pendingExecQueue.length, 0);
	assert.equal(bridge.peekNextUnexposed(), null);
	assert.ok(elapsedMs < 1_000, `O(1) cursor deque must process 5,000 execs quickly, took ${elapsedMs.toFixed(1)}ms`);
});


const passed = [];
for (const [name, fn] of suite) {
	await fn();
	passed.push(name);
}

console.log(`\n✓ mod-cursor tool-bridge test — ${passed.length} checks passed\n`);
for (const name of passed) console.log(`  ✓ ${name}`);
console.log('');
