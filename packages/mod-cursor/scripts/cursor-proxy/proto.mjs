
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_NESTING_DEPTH = 100;

export class ProtoWireError extends Error {
	constructor(message, code = 'PROTO_WIRE_ERROR') {
		super(message);
		this.name = 'ProtoWireError';
		this.code = code;
	}
}


const RAW_SCHEMA = [
	'AgentClientMessage { oneof message{1:run_request=AgentRunRequest[M]; 2:exec_client_message=ExecClientMessage[M]; 5:exec_client_control_message=ExecClientControlMessage[M]; 3:kv_client_message=KvClientMessage[M]; 4:conversation_action=ConversationAction[M]; 6:interaction_response=InteractionResponse[M]; 7:client_heartbeat=ClientHeartbeat[M]; 8:prewarm_request=PrewarmRequest[M]} }',
	'AgentServerMessage { oneof message{1:interaction_update=InteractionUpdate[M]; 2:exec_server_message=ExecServerMessage[M]; 5:exec_server_control_message=ExecServerControlMessage[M]; 3:conversation_checkpoint_update=ConversationStateStructure[M]; 4:kv_server_message=KvServerMessage[M]; 7:interaction_query=InteractionQuery[M]} }',
	'AgentRunRequest { 1:conversation_state=ConversationStateStructure[M]; 2:action=ConversationAction[M]; 3:model_details=ModelDetails[M]; 9:requested_model=opt RequestedModel[M]; 4:mcp_tools=McpTools[M]; 5:conversation_id=opt string[S]; 6:mcp_file_system_options=opt McpFileSystemOptions[M]; 7:skill_options=opt SkillOptions[M]; 8:custom_system_prompt=opt string[S] }',
	'ConversationAction { oneof action{1:user_message_action=UserMessageAction[M]; 2:resume_action=ResumeAction[M]; 3:cancel_action=CancelAction[M]; 4:summarize_action=SummarizeAction[M]; 5:shell_command_action=ShellCommandAction[M]; 6:start_plan_action=StartPlanAction[M]; 7:execute_plan_action=ExecutePlanAction[M]; 8:async_ask_question_completion_action=AsyncAskQuestionCompletionAction[M]} }',
	'UserMessageAction { 1:user_message=UserMessage[M]; 2:request_context=RequestContext[M]; 3:send_to_interaction_listener=opt bool[V] }',
	'ResumeAction { 2:request_context=RequestContext[M] }',
	'ClientHeartbeat {}',
	'RequestedModel { 1:model_id=string[S]; 2:max_mode=bool[V]; 3:parameters=rep RequestedModel_ModelParameterbytes[M]; oneof credentials{4:api_key_credentials=ApiKeyCredentials[M]; 5:azure_credentials=AzureCredentials[M]; 6:bedrock_credentials=BedrockCredentials[M]} }',
	'RequestedModel_ModelParameterbytes { 1:id=string[S]; 2:value=string[S] }',
	'ModelDetails { 1:model_id=string[S]; 3:display_model_id=string[S]; 4:display_name=string[S]; 5:display_name_short=string[S]; 6:aliases=rep string[S]; 2:thinking_details=opt ThinkingDetails[M]; 7:max_mode=opt bool[V]; oneof credentials{8:api_key_credentials=ApiKeyCredentials[M]; 9:azure_credentials=AzureCredentials[M]; 10:bedrock_credentials=BedrockCredentials[M]} }',
	'ThinkingDetails {}',
	'GetUsableModelsRequest { 1:custom_model_ids=rep string[S] }',
	'GetUsableModelsResponse { 1:models=rep ModelDetails[M] }',

	'ConversationStateStructure { 2:turns_old=rep bytes[B]; 1:root_prompt_messages_json=rep bytes[B]; 8:turns=rep bytes[B]; 3:todos=rep bytes[B]; 4:pending_tool_calls=rep string[S]; 5:token_details=ConversationTokenDetails[M]; 6:summary=opt bytes[B]; 7:plan=opt bytes[B]; 9:previous_workspace_uris=rep string[S]; 10:mode=opt int32[V]; 11:summary_archive=opt bytes[B]; 12:file_states=map<string,bytes>[B]; 15:file_states_v2=map<string,FileStateStructure>[B]; 13:summary_archives=rep bytes[B]; 14:turn_timings=rep StepTiming[M]; 16:subagent_states=map<string,SubagentPersistedState>[B]; 17:self_summary_count=uint32[V]; 18:read_paths=rep string[S] }',
	'ConversationTokenDetails { 1:used_tokens=uint32[V]; 2:max_tokens=uint32[V] }',
	'ConversationTurnStructure { oneof turn{1:agent_conversation_turn=AgentConversationTurnStructure[M]; 2:shell_conversation_turn=ShellConversationTurnStructure[M]} }',
	'AgentConversationTurnStructure { 1:user_message=bytes[B]; 2:steps=rep bytes[B]; 3:request_id=opt string[S] }',
	'ConversationStep { oneof message{1:assistant_message=AssistantMessage[M]; 2:tool_call=ToolCall[M]; 3:thinking_message=ThinkingMessage[M]} }',
	'UserMessage { 1:text=string[S]; 2:message_id=string[S]; 3:selected_context=opt SelectedContext[M]; 4:mode=int32[V]; 5:is_simulated_msg=opt bool[V]; 6:best_of_n_group_id=opt string[S]; 7:try_use_best_of_n_promotion=opt bool[V]; 8:rich_text=opt string[S] }',
	'SelectedContext { 1:selected_images=rep SelectedImage[M]; 2:invocation_context=opt InvocationContext[M]; 3:extra_context=rep string[S]; 16:extra_context_entries=rep ExtraContextEntry[M]; 4:files=rep SelectedFile[M]; 5:code_selections=rep SelectedCodeSelection[M]; 6:terminals=rep SelectedTerminal[M]; 7:terminal_selections=rep SelectedTerminalSelection[M]; 8:folders=rep SelectedFolder[M]; 9:external_links=rep SelectedExternalLink[M]; 10:cursor_rules=rep SelectedCursorRule[M]; 18:git_diff=opt SelectedGitDiff[M]; 11:git_diff_from_branch_to_main=opt SelectedGitDiffFromBranchToMain[M]; 12:cursor_commands=rep SelectedCursorCommand[M]; 13:documentations=rep SelectedDocumentation[M]; 14:ui_elements=rep SelectedUIElement[M]; 15:console_logs=rep SelectedConsoleLog[M]; 17:git_commits=rep SelectedGitCommit[M]; 19:past_chats=rep SelectedPastChat[M]; 20:git_pr_diff_selections=rep SelectedGitPRDiffSelection[M]; 21:selected_pull_requests=rep SelectedPullRequest[M]; 22:selected_subagents=rep SelectedSubagent[M] }',
	'SelectedImage { 2:uuid=string[S]; 3:path=string[S]; 4:dimension=SelectedImage_Dimension[M]; 7:mime_type=string[S]; oneof data_or_blob_id{1:blob_id=bytes[B]; 8:data=bytes[B]; 9:blob_id_with_data=SelectedImage_BlobIdWithData[M]} }',
	'SelectedImage_Dimension { 1:width=int32[V]; 2:height=int32[V] }',
	'AssistantMessage { 1:text=string[S] }',
	'KvServerMessage { 1:id=uint32[V]; 4:span_context=opt SpanContext[M]; oneof message{2:get_blob_args=GetBlobArgs[M]; 3:set_blob_args=SetBlobArgs[M]} }',
	'KvClientMessage { 1:id=uint32[V]; oneof message{2:get_blob_result=GetBlobResult[M]; 3:set_blob_result=SetBlobResult[M]} }',
	'GetBlobArgs { 1:blob_id=bytes[B] }',
	'GetBlobResult { 1:blob_data=opt bytes[B] }',
	'SetBlobArgs { 1:blob_id=bytes[B]; 2:blob_data=bytes[B] }',
	'SetBlobResult { 1:error=opt Error[M] }',
	'Error { 1:message=string[S] }',

	'InteractionUpdate { oneof message{1:text_delta=TextDeltaUpdate[M]; 7:partial_tool_call=PartialToolCallUpdate[M]; 15:tool_call_delta=ToolCallDeltaUpdate[M]; 2:tool_call_started=ToolCallStartedUpdate[M]; 3:tool_call_completed=ToolCallCompletedUpdate[M]; 4:thinking_delta=ThinkingDeltaUpdate[M]; 5:thinking_completed=ThinkingCompletedUpdate[M]; 6:user_message_appended=UserMessageAppendedUpdate[M]; 8:token_delta=TokenDeltaUpdate[M]; 9:summary=SummaryUpdate[M]; 10:summary_started=SummaryStartedUpdate[M]; 11:summary_completed=SummaryCompletedUpdate[M]; 12:shell_output_delta=ShellOutputDeltaUpdate[M]; 13:heartbeat=HeartbeatUpdate[M]; 14:turn_ended=TurnEndedUpdate[M]; 16:step_started=StepStartedUpdate[M]; 17:step_completed=StepCompletedUpdate[M]} }',
	'TextDeltaUpdate { 1:text=string[S] }',
	'ThinkingDeltaUpdate { 1:text=string[S] }',
	'ThinkingCompletedUpdate { 1:thinking_duration_ms=int32[V] }',
	'ToolCallStartedUpdate { 1:call_id=string[S]; 2:tool_call=ToolCall[M]; 3:model_call_id=string[S] }',
	'ToolCallDeltaUpdate { 1:call_id=string[S]; 2:tool_call_delta=ToolCallDelta[M]; 3:model_call_id=string[S] }',
	'ToolCallDelta { oneof delta{1:shell_tool_call_delta=ShellToolCallDelta[M]; 2:task_tool_call_delta=TaskToolCallDelta[M]; 3:edit_tool_call_delta=EditToolCallDelta[M]} }',
	'PartialToolCallUpdate { 1:call_id=string[S]; 2:tool_call=ToolCall[M]; 3:args_text_delta=string[S]; 4:model_call_id=string[S] }',
	'ToolCallCompletedUpdate { 1:call_id=string[S]; 2:tool_call=ToolCall[M]; 3:model_call_id=string[S] }',
	'TurnEndedUpdate { 1:input_tokens=opt int64[V]; 2:output_tokens=opt int64[V]; 3:cache_read_tokens=opt int64[V]; 4:cache_write_tokens=opt int64[V]; 5:reasoning_tokens=opt int64[V] }',
	'TokenDeltaUpdate { 1:tokens=int32[V] }',
	'HeartbeatUpdate {}',
	'ToolCall { 57:tool_call_id=opt string[S]; oneof tool{1:shell_tool_call=ShellToolCall[M]; 3:delete_tool_call=DeleteToolCall[M]; 4:glob_tool_call=GlobToolCall[M]; 5:grep_tool_call=GrepToolCall[M]; 8:read_tool_call=ReadToolCall[M]; 9:update_todos_tool_call=UpdateTodosToolCall[M]; 10:read_todos_tool_call=ReadTodosToolCall[M]; 12:edit_tool_call=EditToolCall[M]; 13:ls_tool_call=LsToolCall[M]; 14:read_lints_tool_call=ReadLintsToolCall[M]; 15:mcp_tool_call=McpToolCall[M]; 16:sem_search_tool_call=SemSearchToolCall[M]; 17:create_plan_tool_call=CreatePlanToolCall[M]; 18:web_search_tool_call=WebSearchToolCall[M]; 19:task_tool_call=TaskToolCall[M]; 20:list_mcp_resources_tool_call=ListMcpResourcesToolCall[M]; 21:read_mcp_resource_tool_call=ReadMcpResourceToolCall[M]; 22:apply_agent_diff_tool_call=ApplyAgentDiffToolCall[M]; 23:ask_question_tool_call=AskQuestionToolCall[M]; 24:fetch_tool_call=FetchToolCall[M]; 25:switch_mode_tool_call=SwitchModeToolCall[M]; 26:exa_search_tool_call=ExaSearchToolCall[M]; 27:exa_fetch_tool_call=ExaFetchToolCall[M]; 28:generate_image_tool_call=GenerateImageToolCall[M]; 29:record_screen_tool_call=RecordScreenToolCall[M]; 30:computer_use_tool_call=ComputerUseToolCall[M]; 31:write_shell_stdin_tool_call=WriteShellStdinToolCall[M]; 32:reflect_tool_call=ReflectToolCall[M]; 33:setup_vm_environment_tool_call=SetupVmEnvironmentToolCall[M]; 34:truncated_tool_call=TruncatedToolCall[M]; 35:start_grind_execution_tool_call=StartGrindExecutionToolCall[M]; 36:start_grind_planning_tool_call=StartGrindPlanningToolCall[M]; 61:pi_read_tool_call=PiReadToolCall[M]; 62:pi_bash_tool_call=PiBashToolCall[M]; 63:pi_edit_tool_call=PiEditToolCall[M]; 64:pi_write_tool_call=PiWriteToolCall[M]; 65:pi_grep_tool_call=PiGrepToolCall[M]; 66:pi_find_tool_call=PiFindToolCall[M]; 67:pi_ls_tool_call=PiLsToolCall[M]; 68:connect_scm_tool_call=ConnectScmToolCall[M]; 69:search_conversations_tool_call=SearchConversationsToolCall[M]} }',

	'ExecServerMessage { 1:id=uint32[V]; 15:exec_id=string[S]; 19:span_context=opt SpanContext[M]; 55:accept_hook_additional_contexts=opt bool[V]; oneof message{2:shell_args=ShellArgs[M]; 3:write_args=WriteArgs[M]; 4:delete_args=DeleteArgs[M]; 5:grep_args=GrepArgs[M]; 7:read_args=ReadArgs[M]; 8:ls_args=LsArgs[M]; 9:diagnostics_args=DiagnosticsArgs[M]; 10:request_context_args=RequestContextArgs[M]; 11:mcp_args=McpArgs[M]; 14:shell_stream_args=ShellArgs[M]; 16:background_shell_spawn_args=BackgroundShellSpawnArgs[M]; 17:list_mcp_resources_exec_args=ListMcpResourcesExecArgs[M]; 18:read_mcp_resource_exec_args=ReadMcpResourceExecArgs[M]; 20:fetch_args=FetchArgs[M]; 21:record_screen_args=RecordScreenArgs[M]; 22:computer_use_args=ComputerUseArgs[M]; 23:write_shell_stdin_args=WriteShellStdinArgs[M]; 29:redacted_read_args=ReadArgs[M]; 36:mcp_state_exec_args=McpStateExecArgs[M]; 27:execute_hook_args=ExecuteHookArgs[M]; 28:subagent_args=SubagentArgs[M]; 30:force_background_shell_args=ForceBackgroundShellArgs[M]; 31:force_background_subagent_args=ForceBackgroundSubagentArgs[M]; 37:subagent_await_args=SubagentAwaitArgs[M]; 38:smart_mode_classifier_args=SmartModeClassifierArgs[M]; 40:canvas_diagnostics_args=CanvasDiagnosticsArgs[M]; 41:shell_allowlist_precheck_args=ShellAllowlistPrecheckArgs[M]; 42:mcp_allowlist_precheck_args=McpAllowlistPrecheckArgs[M]; 43:web_fetch_allowlist_precheck_args=WebFetchAllowlistPrecheckArgs[M]; 44:git_diff_request=GetDiffRequest[M]; 45:pi_read_args=PiReadExecArgs[M]; 46:pi_bash_args=PiBashExecArgs[M]; 47:pi_edit_args=PiEditExecArgs[M]; 48:pi_write_args=PiWriteExecArgs[M]; 49:pi_grep_args=PiGrepExecArgs[M]; 50:pi_find_args=PiFindExecArgs[M]; 51:pi_ls_args=PiLsExecArgs[M]; 52:mini_swe_agent_bash_args=ShellArgs[M]; 53:conversation_search_args=ConversationSearchArgs[M]; 54:agent_store_conflict_args=AgentStoreConflictArgs[M]} }',
	'ExecClientMessage { 1:id=uint32[V]; 15:exec_id=string[S]; 39:local_execution_time_ms=opt int32[V]; 45:hook_additional_contexts=rep HookAdditionalContext[M]; oneof message{2:shell_result=ShellResult[M]; 3:write_result=WriteResult[M]; 4:delete_result=DeleteResult[M]; 5:grep_result=GrepResult[M]; 7:read_result=ReadResult[M]; 8:ls_result=LsResult[M]; 9:diagnostics_result=DiagnosticsResult[M]; 10:request_context_result=RequestContextResult[M]; 11:mcp_result=McpResult[M]; 14:shell_stream=ShellStream[M]; 16:background_shell_spawn_result=BackgroundShellSpawnResult[M]; 17:list_mcp_resources_exec_result=ListMcpResourcesExecResult[M]; 18:read_mcp_resource_exec_result=ReadMcpResourceExecResult[M]; 20:fetch_result=FetchResult[M]; 21:record_screen_result=RecordScreenResult[M]; 22:computer_use_result=ComputerUseResult[M]; 23:write_shell_stdin_result=WriteShellStdinResult[M]; 29:redacted_read_result=ReadResult[M]; 36:mcp_state_exec_result=McpStateExecResult[M]; 27:execute_hook_result=ExecuteHookResult[M]; 28:subagent_result=SubagentResult[M]; 30:force_background_shell_result=ForceBackgroundShellResult[M]; 31:force_background_subagent_result=ForceBackgroundSubagentResult[M]; 37:subagent_await_result=SubagentAwaitResult[M]; 38:smart_mode_classifier_result=SmartModeClassifierResult[M]; 40:canvas_diagnostics_result=CanvasDiagnosticsResult[M]; 41:shell_allowlist_precheck_result=ShellAllowlistPrecheckResult[M]; 42:mcp_allowlist_precheck_result=McpAllowlistPrecheckResult[M]; 43:web_fetch_allowlist_precheck_result=WebFetchAllowlistPrecheckResult[M]; 44:git_diff_response=GetDiffResponse[M]; 46:pi_read_result=PiReadExecResult[M]; 47:pi_bash_result=PiBashExecResult[M]; 48:pi_edit_result=PiEditExecResult[M]; 49:pi_write_result=PiWriteExecResult[M]; 50:pi_grep_result=PiGrepExecResult[M]; 51:pi_find_result=PiFindExecResult[M]; 52:pi_ls_result=PiLsExecResult[M]; 53:conversation_search_result=ConversationSearchResult[M]; 54:agent_store_conflict_result=AgentStoreConflictResult[M]; 55:mini_swe_agent_bash_result=ShellResult[M]} }',
	'ExecServerControlMessage { oneof message{1:abort=ExecServerAbort[M]} }',
	'ExecServerAbort { 1:id=uint32[V] }',
	'ExecClientControlMessage { oneof message{1:stream_close=ExecClientStreamClose[M]; 2:throw=ExecClientThrow[M]; 3:heartbeat=ExecClientHeartbeat[M]} }',
	'ExecClientHeartbeat { 1:id=uint32[V] }',
	'ExecClientStreamClose { 1:id=uint32[V] }',
	'ExecClientThrow { 1:id=uint32[V]; 2:error=string[S]; 3:stack_trace=opt string[S]; 4:error_code=opt string[S] }',
	'RequestContextArgs { 2:notes_session_id=opt string[S]; 3:workspace_id=opt string[S]; 4:read_only_pinned_tree_sha=opt string[S]; 5:read_only_plugin_cache_root=opt string[S]; 7:use_cached=opt bool[V] }',
	'RequestContextResult { oneof result{1:success=RequestContextSuccess[M]; 2:error=RequestContextError[M]; 3:rejected=RequestContextRejected[M]} }',
	'RequestContextSuccess { 1:request_context=RequestContext[M]; 2:served_from_disk_cache=opt bool[V] }',
	'RequestContext { 2:rules=rep CursorRule[M]; 4:env=RequestContextEnv[M]; 6:repository_info=rep RepositoryIndexingInfo[M]; 7:tools=rep McpToolDefinition[M]; 8:conversation_notes_listing=opt string[S]; 9:shared_notes_listing=opt string[S]; 11:git_repos=rep GitRepoInfo[M]; 13:project_layouts=rep LsDirectoryTreeNode[M]; 14:mcp_instructions=rep McpInstructions[M]; 15:debug_mode_config=opt DebugModeConfig[M]; 16:cloud_rule=opt string[S]; 17:web_search_enabled=opt bool[V]; 18:skill_options=opt SkillOptions[M]; 19:repository_info_should_query_prod=opt bool[V]; 20:file_contents=map<string,string>[B]; 21:user_intent_summary=opt string[S]; 22:custom_subagents=rep CustomSubagent[M]; 23:mcp_file_system_options=opt McpFileSystemOptions[M] }',
	'RequestContextEnv { 1:os_version=string[S]; 2:workspace_paths=rep string[S]; 3:shell=string[S]; 5:sandbox_enabled=bool[V]; 7:terminals_folder=string[S]; 8:agent_shared_notes_folder=string[S]; 9:agent_conversation_notes_folder=string[S]; 10:time_zone=string[S]; 11:project_folder=string[S]; 12:agent_transcripts_folder=string[S] }',
	'McpToolDefinition { 1:name=string[S]; 4:provider_identifier=string[S]; 5:tool_name=string[S]; 2:description=string[S]; 3:input_schema=bytes[B]; 6:input_schema_json=opt string[S] }',
	'McpTools { 1:mcp_tools=rep McpToolDefinition[M] }',
	'McpArgs { 1:name=string[S]; 2:args=map<string,bytes>[B]; 3:tool_call_id=string[S]; 4:provider_identifier=string[S]; 5:tool_name=string[S]; 6:smart_mode_approval=opt SmartModeApproval[M]; 7:smart_mode_approval_only=bool[V]; 8:skip_approval=bool[V]; 9:server_identifier=string[S] }',
	'McpResult { oneof result{1:success=McpSuccess[M]; 2:error=McpError[M]; 3:rejected=McpRejected[M]; 4:permission_denied=McpPermissionDenied[M]; 5:tool_not_found=McpToolNotFound[M]; 6:server_not_found=McpServerNotFound[M]; 7:approved=McpApproved[M]} }',
	'McpSuccess { 1:content=rep McpToolResultContentItem[M]; 2:is_error=bool[V] }',
	'McpError { 1:error=string[S] }',
	'McpRejected { 1:reason=string[S]; 2:is_readonly=bool[V] }',
	'McpToolNotFound { 1:name=string[S]; 2:available_tools=rep string[S] }',
	'McpApproved {}',
	'McpTextContent { 1:text=string[S]; 2:output_location=opt OutputLocation[M] }',
	'McpImageContent { 1:data=bytes[B]; 2:mime_type=string[S] }',
	'McpToolResultContentItem { oneof content{1:text=McpTextContent[M]; 2:image=McpImageContent[M]} }',
	'McpToolCall { 1:args=McpArgs[M]; 2:result=McpToolResult[M]; 3:description=opt string[S] }',
	'McpToolResult { oneof result{1:success=McpSuccess[M]; 2:error=McpToolError[M]; 3:rejected=McpRejected[M]; 4:permission_denied=McpPermissionDenied[M]} }',
	'McpToolError { 1:error=string[S]; 2:read_tool_def_reminder=string[S] }',

	'ReadArgs { 1:path=string[S]; 2:tool_call_id=string[S]; 4:offset=opt int32[V]; 5:limit=opt uint32[V]; 6:encoding_hint=opt string[S] }',
	'ReadResult { oneof result{1:success=ReadSuccess[M]; 2:error=ReadError[M]; 3:rejected=ReadRejected[M]; 4:file_not_found=ReadFileNotFound[M]; 5:permission_denied=ReadPermissionDenied[M]; 6:invalid_file=ReadInvalidFile[M]} }',
	'ReadSuccess { 1:path=string[S]; 3:total_lines=int32[V]; 4:file_size=int64[V]; 6:truncated=bool[V]; 7:output_blob_id=opt bytes[B]; 8:range_applied=bool[V]; oneof output{2:content=string[S]; 5:data=bytes[B]} }',
	'ReadError { 1:path=string[S]; 2:error=string[S] }',
	'ReadRejected { 1:path=string[S]; 2:reason=string[S] }',
	'LsArgs { 1:path=string[S]; 2:ignore=rep string[S]; 3:tool_call_id=string[S]; 4:sandbox_policy=opt SandboxPolicy[M]; 5:timeout_ms=opt uint32[V] }',
	'LsResult { oneof result{1:success=LsSuccess[M]; 2:error=LsError[M]; 3:rejected=LsRejected[M]; 4:timeout=LsTimeout[M]} }',
	'LsSuccess { 1:directory_tree_root=LsDirectoryTreeNode[M] }',
	'LsError { 1:path=string[S]; 2:error=string[S] }',
	'LsRejected { 1:path=string[S]; 2:reason=string[S] }',
	'LsDirectoryTreeNode { 1:abs_path=string[S]; 2:children_dirs=rep LsDirectoryTreeNode[M]; 3:children_files=rep LsDirectoryTreeNode_File[M]; 4:children_were_processed=bool[V]; 5:full_subtree_extension_counts=map<string,int32>[B]; 6:num_files=int32[V] }',
	'LsDirectoryTreeNode_File { 1:name=string[S]; 2:terminal_metadata=opt TerminalMetadata[M] }',
	'GrepArgs { 1:pattern=string[S]; 2:path=opt string[S]; 3:glob=opt string[S]; 4:output_mode=opt string[S]; 5:context_before=opt int32[V]; 6:context_after=opt int32[V]; 7:context=opt int32[V]; 8:case_insensitive=opt bool[V]; 9:type=opt string[S]; 10:head_limit=opt int32[V]; 11:multiline=opt bool[V]; 12:sort=opt string[S]; 13:sort_ascending=opt bool[V]; 14:tool_call_id=string[S]; 15:sandbox_policy=opt SandboxPolicy[M]; 16:offset=opt int32[V] }',
	'GrepResult { oneof result{1:success=GrepSuccess[M]; 2:error=GrepError[M]} }',
	'GrepSuccess { 1:pattern=string[S]; 2:path=string[S]; 3:output_mode=string[S]; 4:workspace_results=map<string,GrepUnionResult>[B]; 5:active_editor_result=opt GrepUnionResult[M] }',
	'GrepError { 1:error=string[S] }',
	'GrepUnionResult { oneof result{1:count=GrepCountResult[M]; 2:files=GrepFilesResult[M]; 3:content=GrepContentResult[M]} }',
	'GrepFilesResult { 1:files=rep string[S]; 2:total_files=int32[V]; 3:client_truncated=bool[V]; 4:ripgrep_truncated=bool[V]; 5:head_limit_applied=opt int32[V]; 6:offset_applied=opt int32[V] }',
	'GrepCountResult { 1:counts=rep GrepFileCount[M]; 2:total_files=int32[V]; 3:total_matches=int32[V]; 4:client_truncated=bool[V]; 5:ripgrep_truncated=bool[V]; 6:head_limit_applied=opt int32[V]; 7:offset_applied=opt int32[V] }',
	'GrepContentResult { 1:matches=rep GrepFileMatch[M]; 2:total_lines=int32[V]; 3:total_matched_lines=int32[V]; 4:client_truncated=bool[V]; 5:ripgrep_truncated=bool[V]; 6:head_limit_applied=opt int32[V]; 7:offset_applied=opt int32[V] }',
	'GrepFileMatch { 1:file=string[S]; 2:matches=rep GrepContentMatch[M] }',
	'GrepContentMatch { 1:line_number=int32[V]; 2:content=string[S]; 3:content_truncated=bool[V]; 4:is_context_line=bool[V] }',
	'GrepFileCount { 1:file=string[S]; 2:count=int32[V] }',
	'WriteArgs { 1:path=string[S]; 2:file_text=string[S]; 3:tool_call_id=string[S]; 4:return_file_content_after_write=bool[V]; 5:file_bytes=bytes[B]; 6:encoding_hint=opt string[S] }',
	'WriteResult { oneof result{1:success=WriteSuccess[M]; 3:permission_denied=WritePermissionDenied[M]; 4:no_space=WriteNoSpace[M]; 5:error=WriteError[M]; 6:rejected=WriteRejected[M]} }',
	'WriteSuccess { 1:path=string[S]; 2:lines_created=int32[V]; 3:file_size=int32[V]; 4:file_content_after_write=opt string[S] }',
	'WriteError { 1:path=string[S]; 2:error=string[S] }',
	'WriteRejected { 1:path=string[S]; 2:reason=string[S] }',
	'DeleteArgs { 1:path=string[S]; 2:tool_call_id=string[S] }',
	'DeleteResult { oneof result{1:success=DeleteSuccess[M]; 2:file_not_found=DeleteFileNotFound[M]; 3:not_file=DeleteNotFile[M]; 4:permission_denied=DeletePermissionDenied[M]; 5:file_busy=DeleteFileBusy[M]; 6:rejected=DeleteRejected[M]; 7:error=DeleteError[M]} }',
	'DeleteSuccess { 1:path=string[S]; 2:deleted_file=string[S]; 3:file_size=int64[V]; 4:prev_content=string[S] }',
	'DeleteFileNotFound { 1:path=string[S] }',
	'DeleteNotFile { 1:path=string[S]; 2:actual_type=string[S] }',
	'DeletePermissionDenied { 1:path=string[S]; 2:client_visible_error=string[S]; 3:is_readonly=bool[V] }',
	'DeleteFileBusy { 1:path=string[S] }',
	'DeleteError { 1:path=string[S]; 2:error=string[S] }',
	'DeleteRejected { 1:path=string[S]; 2:reason=string[S] }',
	'ShellArgs { 1:command=string[S]; 2:working_directory=string[S]; 3:timeout=int32[V]; 4:tool_call_id=string[S]; 5:simple_commands=rep string[S]; 6:has_input_redirect=bool[V]; 7:has_output_redirect=bool[V]; 8:parsing_result=ShellCommandParsingResult[M]; 9:requested_sandbox_policy=opt SandboxPolicy[M]; 10:file_output_threshold_bytes=opt uint64[V]; 11:is_background=bool[V]; 12:skip_approval=bool[V]; 13:timeout_behavior=int32[V]; 14:hard_timeout=opt int32[V]; 15:description=opt string[S]; 16:classifier_result=opt CommandClassifierResult[M]; 17:close_stdin=bool[V]; 18:output_notification=opt ShellOutputNotificationConfig[M]; 19:smart_mode_approval=opt SmartModeApproval[M]; 20:hook_approval_requirement=opt ShellHookApprovalRequirement[M]; 21:conversation_id=opt string[S] }',
	'ShellResult { 101:sandbox_policy=opt SandboxPolicy[M]; 102:is_background=opt bool[V]; 103:terminals_folder=opt string[S]; 104:pid=opt uint32[V]; oneof result{1:success=ShellSuccess[M]; 2:failure=ShellFailure[M]; 3:timeout=ShellTimeout[M]; 4:rejected=ShellRejected[M]; 5:spawn_error=ShellSpawnError[M]; 7:permission_denied=ShellPermissionDenied[M]} }',
	'ShellSuccess { 1:command=string[S]; 2:working_directory=string[S]; 3:exit_code=int32[V]; 4:signal=string[S]; 5:stdout=string[S]; 6:stderr=string[S]; 7:execution_time=int32[V]; 8:output_location=opt OutputLocation[M]; 9:shell_id=opt uint32[V]; 10:interleaved_output=opt string[S]; 11:pid=opt uint32[V]; 12:ms_to_wait=opt int32[V]; 13:local_execution_time_ms=opt int32[V]; 14:background_reason=opt ShellBackgroundReason[V]; 15:output_head=opt string[S]; 16:output_tail=opt string[S]; 17:elided_chars=opt uint32[V] }',
	'ShellFailure { 1:command=string[S]; 2:working_directory=string[S]; 3:exit_code=int32[V]; 4:signal=string[S]; 5:stdout=string[S]; 6:stderr=string[S]; 7:execution_time=int32[V]; 8:output_location=opt OutputLocation[M]; 9:interleaved_output=opt string[S]; 10:abort_reason=opt int32[V]; 11:aborted=bool[V]; 12:local_execution_time_ms=opt int32[V]; 13:output_head=opt string[S]; 14:output_tail=opt string[S]; 15:elided_chars=opt uint32[V] }',
	'ShellRejected { 1:command=string[S]; 2:working_directory=string[S]; 3:reason=string[S]; 4:is_readonly=bool[V] }',
	'ShellStream { oneof event{1:stdout=ShellStreamStdout[M]; 2:stderr=ShellStreamStderr[M]; 3:exit=ShellStreamExit[M]; 4:start=ShellStreamStart[M]; 5:rejected=ShellRejected[M]; 6:permission_denied=ShellPermissionDenied[M]; 7:backgrounded=ShellStreamBackgrounded[M]; 8:hook_context=ShellStreamHookContext[M]} }',
	'ShellStreamStart { 1:sandbox_policy=opt SandboxPolicy[M] }',
	'ShellStreamStdout { 1:data=string[S] }',
	'ShellStreamStderr { 1:data=string[S] }',
	'ShellStreamExit { 1:code=uint32[V]; 2:cwd=string[S]; 3:output_location=opt OutputLocation[M]; 4:aborted=bool[V]; 5:abort_reason=opt int32[V]; 6:local_execution_time_ms=opt int32[V] }',
	'DiagnosticsArgs { 1:path=string[S]; 2:tool_call_id=string[S] }',
	'DiagnosticsResult { oneof result{1:success=DiagnosticsSuccess[M]; 2:error=DiagnosticsError[M]; 3:rejected=DiagnosticsRejected[M]; 4:file_not_found=DiagnosticsFileNotFound[M]; 5:permission_denied=DiagnosticsPermissionDenied[M]} }',
	'DiagnosticsSuccess { 1:path=string[S]; 2:diagnostics=rep Diagnostic[M]; 3:total_diagnostics=int32[V] }',
	'DiagnosticsError { 1:path=string[S]; 2:error=string[S] }',
	'DiagnosticsRejected { 1:path=string[S]; 2:reason=string[S] }',
	'Diagnostic { 1:severity=int32[V]; 2:range=Range[M]; 3:message=string[S]; 4:source=string[S]; 5:code=string[S]; 6:is_stale=bool[V] }',
	'Range { 1:start=Position[M]; 2:end=Position[M] }',
	'Position { 1:line=uint32[V]; 2:column=uint32[V] }',
	'FetchArgs { 1:url=string[S]; 2:tool_call_id=string[S] }',
	'FetchResult { oneof result{1:success=FetchSuccess[M]; 2:error=FetchError[M]} }',
	'FetchSuccess { 1:url=string[S]; 2:content=string[S]; 3:status_code=int32[V]; 4:content_type=string[S] }',
	'FetchError { 1:url=string[S]; 2:error=string[S] }',

	'PiTruncation { 1:truncated=bool[V]; 2:truncated_by=string[S]; 3:total_lines=uint32[V]; 4:output_lines=uint32[V]; 5:output_bytes=uint32[V]; 6:max_lines=opt uint32[V]; 7:max_bytes=opt uint32[V]; 8:first_line_exceeds_limit=bool[V]; 9:last_line_partial=bool[V] }',
	'PiEditReplacement { 1:old_text=string[S]; 2:new_text=string[S] }',
	'PiReadExecArgs { 1:path=string[S]; 2:offset=opt int32[V]; 3:limit=opt int32[V] }',
	'PiReadExecResult { oneof result{1:success=PiReadExecSuccess[M]; 2:error=PiReadExecError[M]} }',
	'PiReadExecSuccess { 1:output=string[S]; 2:truncation=opt PiTruncation[M] }',
	'PiReadExecError { 1:error=string[S] }',
	'PiBashExecArgs { 1:command=string[S]; 2:timeout=opt double[64] }',
	'PiBashExecResult { oneof result{1:success=PiBashExecSuccess[M]; 2:error=PiBashExecError[M]} }',
	'PiBashExecSuccess { 1:output=string[S]; 2:truncation=opt PiTruncation[M]; 3:full_output_path=opt string[S] }',
	'PiBashExecError { 1:error=string[S]; 2:truncation=opt PiTruncation[M]; 3:full_output_path=opt string[S] }',
	'PiEditExecArgs { 1:path=string[S]; 2:edits=rep PiEditReplacement[M] }',
	'PiEditExecResult { oneof result{1:success=PiEditExecSuccess[M]; 2:error=PiEditExecError[M]; 3:rejected=PiEditExecRejected[M]} }',
	'PiEditExecSuccess { 1:output=string[S]; 2:diff=string[S]; 3:patch=string[S]; 4:first_changed_line=opt uint32[V] }',
	'PiEditExecError { 1:error=string[S] }',
	'PiEditExecRejected { 1:reason=string[S] }',
	'PiWriteExecArgs { 1:path=string[S]; 2:content=string[S] }',
	'PiWriteExecResult { oneof result{1:success=PiWriteExecSuccess[M]; 2:error=PiWriteExecError[M]; 3:rejected=PiWriteExecRejected[M]} }',
	'PiWriteExecSuccess { 1:output=string[S] }',
	'PiWriteExecError { 1:error=string[S] }',
	'PiWriteExecRejected { 1:reason=string[S] }',
	'PiGrepExecArgs { 1:pattern=string[S]; 2:path=opt string[S]; 3:glob=opt string[S]; 4:ignore_case=opt bool[V]; 5:literal=opt bool[V]; 6:context=opt int32[V]; 7:limit=opt int32[V] }',
	'PiGrepExecResult { oneof result{1:success=PiGrepExecSuccess[M]; 2:error=PiGrepExecError[M]} }',
	'PiGrepExecSuccess { 1:output=string[S]; 2:truncation=opt PiTruncation[M]; 3:match_limit_reached=opt uint32[V]; 4:lines_truncated=bool[V] }',
	'PiGrepExecError { 1:error=string[S] }',
	'PiFindExecArgs { 1:pattern=string[S]; 2:path=opt string[S]; 3:limit=opt int32[V] }',
	'PiFindExecResult { oneof result{1:success=PiFindExecSuccess[M]; 2:error=PiFindExecError[M]} }',
	'PiFindExecSuccess { 1:output=string[S]; 2:truncation=opt PiTruncation[M]; 3:result_limit_reached=opt uint32[V] }',
	'PiFindExecError { 1:error=string[S] }',
	'PiLsExecArgs { 1:path=opt string[S]; 2:limit=opt int32[V] }',
	'PiLsExecResult { oneof result{1:success=PiLsExecSuccess[M]; 2:error=PiLsExecError[M]} }',
	'PiLsExecSuccess { 1:output=string[S]; 2:truncation=opt PiTruncation[M]; 3:entry_limit_reached=opt uint32[V] }',
	'PiLsExecError { 1:error=string[S] }',

	'BackgroundShellSpawnArgs { 1:command=string[S]; 2:working_directory=string[S]; 3:tool_call_id=string[S]; 4:parsing_result=ShellCommandParsingResult[M]; 5:sandbox_policy=opt SandboxPolicy[M]; 6:enable_write_shell_stdin_tool=bool[V]; 7:description=opt string[S]; 8:classifier_result=opt CommandClassifierResult[M]; 9:output_notification=opt ShellOutputNotificationConfig[M]; 10:smart_mode_approval=opt SmartModeApproval[M]; 11:hook_approval_requirement=opt ShellHookApprovalRequirement[M]; 12:skip_approval=bool[V]; 13:conversation_id=opt string[S] }',
	'BackgroundShellSpawnResult { oneof result{1:success=BackgroundShellSpawnSuccess[M]; 2:error=BackgroundShellSpawnError[M]; 3:rejected=ShellRejected[M]; 4:permission_denied=ShellPermissionDenied[M]} }',
	'WriteShellStdinResult { oneof result{1:success=WriteShellStdinSuccess[M]; 2:error=WriteShellStdinError[M]} }',
	'WriteShellStdinError { 1:error=string[S] }',
	'ListMcpResourcesExecResult { oneof result{1:success=ListMcpResourcesSuccess[M]; 2:error=ListMcpResourcesError[M]; 3:rejected=ListMcpResourcesRejected[M]} }',
	'ListMcpResourcesSuccess { 1:resources=rep ListMcpResourcesExecResult_McpResource[M] }',
	'ReadMcpResourceExecArgs { 1:server=string[S]; 2:uri=string[S]; 3:download_path=opt string[S]; 4:tool_call_id=string[S]; 5:smart_mode_approval=opt SmartModeApproval[M] }',
	'ReadMcpResourceExecResult { oneof result{1:success=ReadMcpResourceSuccess[M]; 2:error=ReadMcpResourceError[M]; 3:rejected=ReadMcpResourceRejected[M]; 4:not_found=ReadMcpResourceNotFound[M]} }',
	'ReadMcpResourceNotFound { 1:uri=string[S] }',
	'RecordScreenResult { oneof result{1:start_success=RecordScreenStartSuccess[M]; 2:save_success=RecordScreenSaveSuccess[M]; 3:discard_success=RecordScreenDiscardSuccess[M]; 4:failure=RecordScreenFailure[M]} }',
	'RecordScreenFailure { 1:error=string[S] }',
	'ComputerUseResult { oneof result{1:success=ComputerUseSuccess[M]; 2:error=ComputerUseError[M]} }',
	'ComputerUseError { 1:error=string[S]; 2:action_count=int32[V]; 3:duration_ms=int32[V]; 4:log=opt string[S]; 5:screenshot=opt string[S]; 6:screenshot_path=opt string[S] }',
	'McpStateExecArgs { 1:server_identifiers=rep string[S]; 2:kick_only=bool[V] }',
	'McpStateExecResult { oneof result{1:success=McpStateSuccess[M]; 2:error=McpStateError[M]; 3:rejected=McpStateRejected[M]} }',
	'McpStateSuccess { 1:servers=rep McpStateServer[M] }',
	'McpStateServer { 1:server_name=string[S]; 2:server_identifier=string[S]; 3:plugin=opt string[S]; 4:marketplace=opt string[S]; 5:tools=rep McpToolDefinition[M]; 6:instructions=rep McpInstructions[M]; 7:status=opt string[S] }',
	'ExecuteHookArgs { 1:request=ExecuteHookRequest[M] }',
	'ExecuteHookRequest { oneof request{1:pre_compact=PreCompactRequestQuery[M]; 2:subagent_start=SubagentStartRequestQuery[M]; 3:subagent_stop=SubagentStopRequestQuery[M]; 4:pre_tool_use=PreToolUseRequestQuery[M]; 5:post_tool_use=PostToolUseRequestQuery[M]; 6:post_tool_use_failure=PostToolUseFailureRequestQuery[M]; 7:before_submit_prompt=BeforeSubmitPromptRequestQuery[M]; 8:after_agent_response=AfterAgentResponseRequestQuery[M]; 9:after_agent_thought=AfterAgentThoughtRequestQuery[M]; 11:stop=StopRequestQuery[M]} }',
	'ExecuteHookResult { 1:response=ExecuteHookResponse[M] }',
	'ExecuteHookResponse { oneof response{1:pre_compact=PreCompactRequestResponse[M]; 2:subagent_start=SubagentStartRequestResponse[M]; 3:subagent_stop=SubagentStopRequestResponse[M]; 4:pre_tool_use=PreToolUseRequestResponse[M]; 5:post_tool_use=PostToolUseRequestResponse[M]; 6:post_tool_use_failure=PostToolUseFailureRequestResponse[M]; 7:before_submit_prompt=BeforeSubmitPromptRequestResponse[M]; 8:after_agent_response=AfterAgentResponseRequestResponse[M]; 9:after_agent_thought=AfterAgentThoughtRequestResponse[M]; 11:stop=StopRequestResponse[M]} }',
	'SubagentResult { oneof result{1:success=SubagentSuccess[M]; 2:error=SubagentError[M]} }',
	'SubagentError { 1:agent_id=opt string[S]; 2:error=string[S] }',
	'SubagentAwaitArgs { 1:agent_id=string[S]; 2:timeout_ms=uint32[V] }',
	'SubagentAwaitResult { oneof result{1:complete=SubagentAwaitComplete[M]; 2:still_running=SubagentAwaitStillRunning[M]; 3:not_found=SubagentAwaitNotFound[M]; 4:error=SubagentAwaitError[M]} }',
	'SubagentAwaitNotFound { 1:agent_id=string[S] }',
	'ForceBackgroundShellResult { 1:status=ForceBackgroundShellStatus[V]; 2:shell_result=opt ShellResult[M] }',
	'ForceBackgroundSubagentResult { 1:status=ForceBackgroundSubagentStatus[V] }',
	'SmartModeClassifierResult { oneof result{1:success=SmartModeClassifierSuccess[M]; 2:error=SmartModeClassifierError[M]} }',
	'SmartModeClassifierError { 1:error=string[S] }',
	'CanvasDiagnosticsArgs { 1:path=string[S]; 2:tool_call_id=string[S] }',
	'CanvasDiagnosticsResult { oneof result{1:success=CanvasDiagnosticsSuccess[M]; 2:error=CanvasDiagnosticsError[M]} }',
	'CanvasDiagnosticsError { 1:path=string[S]; 2:error=string[S] }',
	'ShellAllowlistPrecheckResult { 1:allowlisted=bool[V] }',
	'McpAllowlistPrecheckResult { 1:allowlisted=bool[V] }',
	'WebFetchAllowlistPrecheckResult { 1:allowlisted=bool[V] }',
	'ConversationSearchArgs { 1:query=string[S]; 2:tool_call_id=string[S]; 3:limit=opt int32[V] }',
	'ConversationSearchResult { oneof result{1:success=ConversationSearchSuccess[M]; 2:error=ConversationSearchError[M]} }',
	'ConversationSearchError { 1:error=string[S] }',
	'AgentStoreConflictResult { oneof result{1:success=AgentStoreConflictSuccess[M]; 2:error=AgentStoreConflictError[M]} }',
	'AgentStoreConflictError { 1:error=string[S] }',

	'google.protobuf.Value { oneof kind{1:null_value=NullValue[V]; 2:number_value=double[64]; 3:string_value=string[S]; 4:bool_value=bool[V]; 5:struct_value=google.protobuf.Struct[M]; 6:list_value=google.protobuf.ListValue[M]} }',
	'google.protobuf.Struct { 1:fields=map<string,google.protobuf.Value>[B] }',
	'google.protobuf.ListValue { 1:values=rep google.protobuf.Value[M] }',
];

const SCALAR_TYPES = new Set([
	'int32',
	'int64',
	'uint32',
	'uint64',
	'sint32',
	'sint64',
	'bool',
	'double',
	'float',
	'fixed32',
	'sfixed32',
	'fixed64',
	'sfixed64',
	'string',
	'bytes',
]);

const PACKABLE_WIRE_TYPES = new Set([0, 1, 5]);

function wireCodeToNumber(wireCode) {
	switch (wireCode) {
		case 'V':
			return 0;
		case '64':
			return 1;
		case 'S':
		case 'B':
		case 'M':
			return 2;
		case '32':
			return 5;
		default:
			throw new Error(`Unknown schema wire code: ${wireCode}`);
	}
}

function scalarWireType(typeName) {
	switch (typeName) {
		case 'int32':
		case 'int64':
		case 'uint32':
		case 'uint64':
		case 'sint32':
		case 'sint64':
		case 'bool':
			return 0;
		case 'double':
		case 'fixed64':
		case 'sfixed64':
			return 1;
		case 'string':
		case 'bytes':
			return 2;
		case 'float':
		case 'fixed32':
		case 'sfixed32':
			return 5;
		default:
			return 2; 
	}
}

function parseFieldEntry(spec, oneofName) {
	const m = spec.match(/^(\d+):([A-Za-z0-9_]+)=(?:(opt|rep)\s+)?([^\[]+)\[([^\]]+)\]$/);
	if (!m) {
		throw new Error(`Invalid schema field declaration: ${spec}`);
	}
	const number = Number(m[1]);
	const name = m[2];
	const mod = m[3] ?? '';
	const rawType = m[4].trim();
	const wireCode = m[5].trim();
	const wireType = wireCodeToNumber(wireCode);

	let mapKeyType = null;
	let mapValueType = null;
	const mapMatch = rawType.match(/^map<([^,]+),([^>]+)>$/);
	if (mapMatch) {
		mapKeyType = mapMatch[1].trim();
		mapValueType = mapMatch[2].trim();
	}

	const isMessage = wireCode === 'M';
	const isEnum = wireCode === 'V' && !SCALAR_TYPES.has(rawType);

	return Object.freeze({
		number,
		name,
		type: rawType,
		wire: wireCode,
		wireType,
		repeated: mod === 'rep',
		optional: mod === 'opt',
		oneof: oneofName,
		mapKeyType,
		mapValueType,
		isMessage,
		isEnum,
	});
}

function compileSchema(lines) {
	const schema = Object.create(null);
	let totalFields = 0;

	for (const line of lines) {
		const m = line.match(/^([A-Za-z0-9_.]+)\s*\{(.*)\}$/);
		if (!m) {
			throw new Error(`Invalid schema message declaration: ${line}`);
		}
		const msgName = m[1];
		const body = m[2].trim();
		const fields = [];
		const byNumber = new Map();
		const byName = new Map();
		const oneofs = Object.create(null);

		if (body.length > 0) {
			let idx = 0;
			while (idx < body.length) {
				while (idx < body.length && (body[idx] === ' ' || body[idx] === ';')) idx += 1;
				if (idx >= body.length) break;

				if (body.startsWith('oneof ', idx)) {
					const openBrace = body.indexOf('{', idx);
					const closeBrace = body.indexOf('}', openBrace);
					const oneofName = body.slice(idx + 6, openBrace).trim();
					const inner = body.slice(openBrace + 1, closeBrace).trim();
					const armNames = [];
					for (const part of inner.split(';')) {
						const trimmed = part.trim();
						if (!trimmed) continue;
						const f = parseFieldEntry(trimmed, oneofName);
						fields.push(f);
						byNumber.set(f.number, f);
						byName.set(f.name, f);
						armNames.push(f.name);
						totalFields += 1;
					}
					oneofs[oneofName] = Object.freeze(armNames);
					idx = closeBrace + 1;
				} else {
					let nextSemi = body.indexOf(';', idx);
					if (nextSemi === -1) nextSemi = body.length;
					const part = body.slice(idx, nextSemi).trim();
					if (part) {
						const f = parseFieldEntry(part, null);
						fields.push(f);
						byNumber.set(f.number, f);
						byName.set(f.name, f);
						totalFields += 1;
					}
					idx = nextSemi + 1;
				}
			}
		}

		schema[msgName] = Object.freeze({
			name: msgName,
			fields: Object.freeze(fields),
			byNumber,
			byName,
			oneofs: Object.freeze(oneofs),
		});
	}

	return {
		schema: Object.freeze(schema),
		stats: Object.freeze({
			messageCount: Object.keys(schema).length,
			fieldCount: totalFields,
		}),
	};
}

const compiled = compileSchema(RAW_SCHEMA);
export const PROTO_SCHEMA = compiled.schema;
export const PROTO_SCHEMA_STATS = compiled.stats;


class ByteWriter {
	constructor(initialCapacity = 64) {
		this.buf = new Uint8Array(initialCapacity);
		this.view = new DataView(this.buf.buffer);
		this.pos = 0;
	}

	ensure(extra) {
		const needed = this.pos + extra;
		if (needed <= this.buf.byteLength) return;
		let nextCap = this.buf.byteLength * 2;
		while (nextCap < needed) nextCap *= 2;
		const next = new Uint8Array(nextCap);
		next.set(this.buf.subarray(0, this.pos));
		this.buf = next;
		this.view = new DataView(next.buffer);
	}

	writeByte(b) {
		this.ensure(1);
		this.buf[this.pos++] = b & 0xff;
	}

	writeRaw(bytes) {
		this.ensure(bytes.byteLength);
		this.buf.set(bytes, this.pos);
		this.pos += bytes.byteLength;
	}

	writeVarint32(val) {
		let v = val >>> 0;
		this.ensure(5);
		while (v >= 0x80) {
			this.buf[this.pos++] = (v & 0x7f) | 0x80;
			v >>>= 7;
		}
		this.buf[this.pos++] = v;
	}

	writeVarintBig(val) {
		let v = BigInt.asUintN(64, val);
		this.ensure(10);
		while (v >= 0x80n) {
			this.buf[this.pos++] = Number((v & 0x7fn) | 0x80n);
			v >>= 7n;
		}
		this.buf[this.pos++] = Number(v);
	}

	writeTag(fieldNumber, wireType) {
		this.writeVarint32((fieldNumber << 3) | wireType);
	}

	writeFixed32(val) {
		this.ensure(4);
		this.view.setUint32(this.pos, val >>> 0, true);
		this.pos += 4;
	}

	writeSfixed32(val) {
		this.ensure(4);
		this.view.setInt32(this.pos, val | 0, true);
		this.pos += 4;
	}

	writeFloat(val) {
		this.ensure(4);
		this.view.setFloat32(this.pos, Number(val), true);
		this.pos += 4;
	}

	writeFixed64(val) {
		this.ensure(8);
		this.view.setBigUint64(this.pos, BigInt.asUintN(64, toBigInt(val)), true);
		this.pos += 8;
	}

	writeSfixed64(val) {
		this.ensure(8);
		this.view.setBigInt64(this.pos, BigInt.asIntN(64, toBigInt(val)), true);
		this.pos += 8;
	}

	writeDouble(val) {
		this.ensure(8);
		this.view.setFloat64(this.pos, Number(val), true);
		this.pos += 8;
	}

	writeLengthDelimited(bytes) {
		this.writeVarint32(bytes.byteLength);
		this.writeRaw(bytes);
	}

	finish() {
		return this.buf.slice(0, this.pos);
	}
}

class ByteReader {
	constructor(bytes) {
		if (!(bytes instanceof Uint8Array)) {
			throw new ProtoWireError('Expected Uint8Array wire buffer', 'INVALID_BUFFER');
		}
		this.buf = bytes;
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.pos = 0;
		this.end = bytes.byteLength;
	}

	eof() {
		return this.pos >= this.end;
	}

	readVarintBig() {
		let result = 0n;
		let shift = 0n;
		for (let i = 0; i < 10; i++) {
			if (this.pos >= this.end) {
				throw new ProtoWireError('Truncated varint', 'TRUNCATED_VARINT');
			}
			const b = this.buf[this.pos++];
			if (i === 9 && b > 0x01) {
				throw new ProtoWireError('Varint exceeds 64-bit unsigned range', 'VARINT_OVERFLOW');
			}
			result |= BigInt(b & 0x7f) << shift;
			if ((b & 0x80) === 0) {
				return result;
			}
			shift += 7n;
		}
		throw new ProtoWireError('Varint exceeds 10 bytes', 'VARINT_OVERFLOW');
	}

	readTag() {
		const tagBig = this.readVarintBig();
		if (tagBig > 0xffffffffn) {
			throw new ProtoWireError('Protobuf tag exceeds 32-bit range', 'INVALID_TAG');
		}
		const tag = Number(tagBig);
		const fieldNumber = tag >>> 3;
		const wireType = tag & 0x07;
		if (fieldNumber === 0) {
			throw new ProtoWireError('Invalid protobuf field number 0', 'INVALID_FIELD_NUMBER');
		}
		if (wireType === 3 || wireType === 4 || wireType === 6 || wireType === 7) {
			throw new ProtoWireError(`Unsupported protobuf wire type ${wireType}`, 'INVALID_WIRE_TYPE');
		}
		return {fieldNumber, wireType};
	}

	readLengthDelimited() {
		const lenBig = this.readVarintBig();
		if (lenBig > BigInt(this.end - this.pos)) {
			throw new ProtoWireError('Length-delimited field exceeds buffer bounds', 'TRUNCATED_LENGTH_DELIMITED');
		}
		const len = Number(lenBig);
		const slice = this.buf.subarray(this.pos, this.pos + len);
		this.pos += len;
		return slice;
	}

	readFixed32() {
		if (this.pos + 4 > this.end) {
			throw new ProtoWireError('Truncated 32-bit fixed value', 'TRUNCATED_FIXED32');
		}
		const val = this.view.getUint32(this.pos, true);
		this.pos += 4;
		return val;
	}

	readSfixed32() {
		if (this.pos + 4 > this.end) {
			throw new ProtoWireError('Truncated 32-bit signed fixed value', 'TRUNCATED_FIXED32');
		}
		const val = this.view.getInt32(this.pos, true);
		this.pos += 4;
		return val;
	}

	readFloat() {
		if (this.pos + 4 > this.end) {
			throw new ProtoWireError('Truncated float value', 'TRUNCATED_FIXED32');
		}
		const val = this.view.getFloat32(this.pos, true);
		this.pos += 4;
		return val;
	}

	readFixed64() {
		if (this.pos + 8 > this.end) {
			throw new ProtoWireError('Truncated 64-bit fixed value', 'TRUNCATED_FIXED64');
		}
		const u = this.view.getBigUint64(this.pos, true);
		this.pos += 8;
		return u <= MAX_SAFE_BIG ? Number(u) : u;
	}

	readSfixed64() {
		if (this.pos + 8 > this.end) {
			throw new ProtoWireError('Truncated 64-bit signed fixed value', 'TRUNCATED_FIXED64');
		}
		const s = this.view.getBigInt64(this.pos, true);
		this.pos += 8;
		return s >= MIN_SAFE_BIG && s <= MAX_SAFE_BIG ? Number(s) : s;
	}

	readDouble() {
		if (this.pos + 8 > this.end) {
			throw new ProtoWireError('Truncated double value', 'TRUNCATED_FIXED64');
		}
		const val = this.view.getFloat64(this.pos, true);
		this.pos += 8;
		return val;
	}

	skipField(wireType) {
		switch (wireType) {
			case 0:
				this.readVarintBig();
				return;
			case 1:
				if (this.pos + 8 > this.end) {
					throw new ProtoWireError('Truncated 64-bit unknown field', 'TRUNCATED_FIXED64');
				}
				this.pos += 8;
				return;
			case 2:
				this.readLengthDelimited();
				return;
			case 5:
				if (this.pos + 4 > this.end) {
					throw new ProtoWireError('Truncated 32-bit unknown field', 'TRUNCATED_FIXED32');
				}
				this.pos += 4;
				return;
			default:
				throw new ProtoWireError(`Unsupported protobuf wire type ${wireType}`, 'INVALID_WIRE_TYPE');
		}
	}
}

function toBigInt(val) {
	if (typeof val === 'bigint') return val;
	return BigInt(Math.trunc(Number(val)));
}

function toUint8Array(val) {
	if (val instanceof Uint8Array) return val;
	if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
	if (val instanceof ArrayBuffer) return new Uint8Array(val);
	throw new ProtoWireError('Expected Uint8Array for bytes field', 'INVALID_BYTES');
}


function writeScalarValue(writer, typeName, val, isEnum = false) {
	if (isEnum) {
		const n = val | 0;
		if (n < 0) writer.writeVarintBig(BigInt(n));
		else writer.writeVarint32(n);
		return;
	}
	switch (typeName) {
		case 'int32': {
			const n = val | 0;
			if (n < 0) writer.writeVarintBig(BigInt(n));
			else writer.writeVarint32(n);
			return;
		}
		case 'uint32':
			writer.writeVarint32(val >>> 0);
			return;
		case 'int64':
		case 'uint64':
			writer.writeVarintBig(toBigInt(val));
			return;
		case 'sint32': {
			const n = val | 0;
			writer.writeVarint32(((n << 1) ^ (n >> 31)) >>> 0);
			return;
		}
		case 'sint64': {
			const b = BigInt.asIntN(64, toBigInt(val));
			writer.writeVarintBig((b << 1n) ^ (b >> 63n));
			return;
		}
		case 'bool':
			writer.writeByte(val ? 1 : 0);
			return;
		case 'double':
			writer.writeDouble(val);
			return;
		case 'float':
			writer.writeFloat(val);
			return;
		case 'fixed32':
			writer.writeFixed32(val);
			return;
		case 'sfixed32':
			writer.writeSfixed32(val);
			return;
		case 'fixed64':
			writer.writeFixed64(val);
			return;
		case 'sfixed64':
			writer.writeSfixed64(val);
			return;
		case 'string':
			writer.writeLengthDelimited(textEncoder.encode(String(val)));
			return;
		case 'bytes':
			writer.writeLengthDelimited(toUint8Array(val));
			return;
		default:
			throw new ProtoWireError(`Unsupported scalar type: ${typeName}`, 'UNSUPPORTED_TYPE');
	}
}

function readScalarValue(reader, typeName, isEnum = false) {
	if (isEnum) {
		return Number(BigInt.asIntN(32, reader.readVarintBig()));
	}
	switch (typeName) {
		case 'int32':
			return Number(BigInt.asIntN(32, reader.readVarintBig()));
		case 'uint32':
			return Number(BigInt.asUintN(32, reader.readVarintBig()));
		case 'int64': {
			const s = BigInt.asIntN(64, reader.readVarintBig());
			return s >= MIN_SAFE_BIG && s <= MAX_SAFE_BIG ? Number(s) : s;
		}
		case 'uint64': {
			const u = BigInt.asUintN(64, reader.readVarintBig());
			return u <= MAX_SAFE_BIG ? Number(u) : u;
		}
		case 'sint32': {
			const u = Number(BigInt.asUintN(32, reader.readVarintBig()));
			return (u >>> 1) ^ -(u & 1);
		}
		case 'sint64': {
			const u = BigInt.asUintN(64, reader.readVarintBig());
			const s = (u >> 1n) ^ -(u & 1n);
			return s >= MIN_SAFE_BIG && s <= MAX_SAFE_BIG ? Number(s) : s;
		}
		case 'bool':
			return reader.readVarintBig() !== 0n;
		case 'double':
			return reader.readDouble();
		case 'float':
			return reader.readFloat();
		case 'fixed32':
			return reader.readFixed32();
		case 'sfixed32':
			return reader.readSfixed32();
		case 'fixed64':
			return reader.readFixed64();
		case 'sfixed64':
			return reader.readSfixed64();
		case 'string':
			return textDecoder.decode(reader.readLengthDelimited());
		case 'bytes':
			return new Uint8Array(reader.readLengthDelimited());
		default:
			throw new ProtoWireError(`Unsupported scalar type: ${typeName}`, 'UNSUPPORTED_TYPE');
	}
}

function defaultScalarValue(typeName, isEnum = false) {
	if (isEnum) return 0;
	switch (typeName) {
		case 'string':
			return '';
		case 'bytes':
			return new Uint8Array(0);
		case 'bool':
			return false;
		case 'int32':
		case 'uint32':
		case 'sint32':
		case 'fixed32':
		case 'sfixed32':
		case 'int64':
		case 'uint64':
		case 'sint64':
		case 'fixed64':
		case 'sfixed64':
		case 'double':
		case 'float':
			return 0;
		default:
			return {};
	}
}

function isDefaultImplicitScalar(typeName, val, isEnum = false) {
	if (isEnum) return (val | 0) === 0;
	switch (typeName) {
		case 'string':
			return val === '';
		case 'bytes':
			return toUint8Array(val).byteLength === 0;
		case 'bool':
			return !val;
		case 'int32':
		case 'uint32':
		case 'sint32':
		case 'fixed32':
		case 'sfixed32':
		case 'double':
		case 'float':
			return Number(val) === 0;
		case 'int64':
		case 'uint64':
		case 'sint64':
		case 'fixed64':
		case 'sfixed64':
			return typeof val === 'bigint' ? val === 0n : Number(val) === 0;
		default:
			return false;
	}
}

function encodeMapEntry(keyType, valType, key, val, depth) {
	const entry = new ByteWriter(32);
	const keyWire = scalarWireType(keyType);
	if (!isDefaultImplicitScalar(keyType, key)) {
		entry.writeTag(1, keyWire);
		writeScalarValue(entry, keyType, key);
	}
	if (val !== undefined && val !== null) {
		if (SCALAR_TYPES.has(valType)) {
			if (!isDefaultImplicitScalar(valType, val)) {
				entry.writeTag(2, scalarWireType(valType));
				writeScalarValue(entry, valType, val);
			}
		} else {
			const encoded = encodeMessageInner(valType, val, depth + 1);
			entry.writeTag(2, 2);
			entry.writeLengthDelimited(encoded);
		}
	}
	return entry.finish();
}

function decodeMapEntry(keyType, valType, slice, depth) {
	const reader = new ByteReader(slice);
	const keyWireExpected = scalarWireType(keyType);
	const valIsScalar = SCALAR_TYPES.has(valType);
	const valWireExpected = valIsScalar ? scalarWireType(valType) : 2;

	let key = defaultScalarValue(keyType);
	let val = valIsScalar ? defaultScalarValue(valType) : {};

	while (!reader.eof()) {
		const {fieldNumber, wireType} = reader.readTag();
		if (fieldNumber === 1) {
			if (wireType !== keyWireExpected) {
				throw new ProtoWireError(`Map key wire type mismatch: expected ${keyWireExpected}, got ${wireType}`, 'WIRE_TYPE_MISMATCH');
			}
			key = readScalarValue(reader, keyType);
		} else if (fieldNumber === 2) {
			if (wireType !== valWireExpected) {
				throw new ProtoWireError(`Map value wire type mismatch: expected ${valWireExpected}, got ${wireType}`, 'WIRE_TYPE_MISMATCH');
			}
			if (valIsScalar) {
				val = readScalarValue(reader, valType);
			} else {
				const nested = reader.readLengthDelimited();
				val = decodeMessageInner(valType, nested, depth + 1);
			}
		} else {
			reader.skipField(wireType);
		}
	}
	return [key, val];
}

function encodeMessageInner(typeName, obj, depth) {
	if (depth > MAX_NESTING_DEPTH) {
		throw new ProtoWireError('Maximum protobuf nesting depth exceeded', 'MAX_DEPTH_EXCEEDED');
	}
	const schema = PROTO_SCHEMA[typeName];
	if (!schema) {
		if (obj instanceof Uint8Array) return obj;
		if (obj && typeof obj === 'object' && Object.keys(obj).length > 0) {
			throw new ProtoWireError(
				`Unknown protobuf message type "${typeName}" cannot encode non-empty fields: ${Object.keys(obj).join(', ')}`,
				'UNKNOWN_MESSAGE_TYPE',
			);
		}
		return new Uint8Array(0);
	}
	if (!obj || typeof obj !== 'object') {
		return new Uint8Array(0);
	}

	const writer = new ByteWriter(64);
	for (const field of schema.fields) {
		const val = obj[field.name];
		if (val === undefined || val === null) continue;

		if (field.mapKeyType) {
			const entries = val instanceof Map ? val.entries() : Object.entries(val);
			for (const [k, v] of entries) {
				const entryBytes = encodeMapEntry(field.mapKeyType, field.mapValueType, k, v, depth);
				writer.writeTag(field.number, 2);
				writer.writeLengthDelimited(entryBytes);
			}
			continue;
		}

		if (field.repeated) {
			if (!Array.isArray(val) || val.length === 0) continue;
			if (field.isMessage) {
				for (const item of val) {
					const encoded = encodeMessageInner(field.type, item, depth + 1);
					writer.writeTag(field.number, 2);
					writer.writeLengthDelimited(encoded);
				}
			} else if (PACKABLE_WIRE_TYPES.has(field.wireType)) {
				const packed = new ByteWriter(val.length * 4);
				for (const item of val) {
					writeScalarValue(packed, field.type, item, field.isEnum);
				}
				writer.writeTag(field.number, 2);
				writer.writeLengthDelimited(packed.finish());
			} else {
				for (const item of val) {
					writer.writeTag(field.number, field.wireType);
					writeScalarValue(writer, field.type, item, field.isEnum);
				}
			}
			continue;
		}

		if (field.isMessage) {
			const encoded = encodeMessageInner(field.type, val, depth + 1);
			writer.writeTag(field.number, 2);
			writer.writeLengthDelimited(encoded);
			continue;
		}

		// proto3 explicit presence applies to `optional` and `oneof` fields;
		// implicit presence omits default zero/empty/false values.
		const explicitPresence = field.optional || field.oneof !== null;
		if (!explicitPresence && isDefaultImplicitScalar(field.type, val, field.isEnum)) {
			continue;
		}
		writer.writeTag(field.number, field.wireType);
		writeScalarValue(writer, field.type, val, field.isEnum);
	}

	return writer.finish();
}

function decodeMessageInner(typeName, bytes, depth) {
	if (depth > MAX_NESTING_DEPTH) {
		throw new ProtoWireError('Maximum protobuf nesting depth exceeded', 'MAX_DEPTH_EXCEEDED');
	}
	const reader = new ByteReader(bytes);
	const schema = PROTO_SCHEMA[typeName];
	if (!schema) {
		while (!reader.eof()) {
			const {wireType} = reader.readTag();
			reader.skipField(wireType);
		}
		return {};
	}

	const out = {};
	for (const field of schema.fields) {
		if (field.mapKeyType) {
			out[field.name] = Object.create(null);
		} else if (field.repeated) {
			out[field.name] = [];
		} else if (!field.optional && !field.oneof && !field.isMessage) {
			out[field.name] = defaultScalarValue(field.type, field.isEnum);
		}
	}

	while (!reader.eof()) {
		const {fieldNumber, wireType} = reader.readTag();
		const field = schema.byNumber.get(fieldNumber);
		if (!field) {
			reader.skipField(wireType);
			continue;
		}

		if (field.mapKeyType) {
			if (wireType !== 2) {
				throw new ProtoWireError(
					`Wire type mismatch for map field ${typeName}.${field.name}: expected 2, got ${wireType}`,
					'WIRE_TYPE_MISMATCH',
				);
			}
			const slice = reader.readLengthDelimited();
			const [k, v] = decodeMapEntry(field.mapKeyType, field.mapValueType, slice, depth);
			out[field.name][k] = v;
			continue;
		}

		if (field.repeated) {
			if (field.isMessage) {
				if (wireType !== 2) {
					throw new ProtoWireError(
						`Wire type mismatch for ${typeName}.${field.name}: expected 2, got ${wireType}`,
						'WIRE_TYPE_MISMATCH',
					);
				}
				const slice = reader.readLengthDelimited();
				out[field.name].push(decodeMessageInner(field.type, slice, depth + 1));
			} else if (PACKABLE_WIRE_TYPES.has(field.wireType) && wireType === 2) {
				const packedSlice = reader.readLengthDelimited();
				const packedReader = new ByteReader(packedSlice);
				while (!packedReader.eof()) {
					out[field.name].push(readScalarValue(packedReader, field.type, field.isEnum));
				}
			} else {
				if (wireType !== field.wireType) {
					throw new ProtoWireError(
						`Wire type mismatch for ${typeName}.${field.name}: expected ${field.wireType}, got ${wireType}`,
						'WIRE_TYPE_MISMATCH',
					);
				}
				out[field.name].push(readScalarValue(reader, field.type, field.isEnum));
			}
			continue;
		}

		if (wireType !== field.wireType) {
			throw new ProtoWireError(
				`Wire type mismatch for ${typeName}.${field.name}: expected ${field.wireType}, got ${wireType}`,
				'WIRE_TYPE_MISMATCH',
			);
		}

		if (field.oneof) {
			for (const arm of schema.oneofs[field.oneof]) {
				if (arm !== field.name && arm in out) {
					delete out[arm];
				}
			}
		}

		if (field.isMessage) {
			const slice = reader.readLengthDelimited();
			out[field.name] = decodeMessageInner(field.type, slice, depth + 1);
		} else {
			out[field.name] = readScalarValue(reader, field.type, field.isEnum);
		}
	}

	return out;
}


export function encodeMessage(typeName, obj = {}) {
	if (!PROTO_SCHEMA[typeName]) {
		throw new ProtoWireError(`Unknown protobuf message type: ${typeName}`, 'UNKNOWN_MESSAGE_TYPE');
	}
	return encodeMessageInner(typeName, obj, 0);
}

export function decodeMessage(typeName, bytes) {
	if (!PROTO_SCHEMA[typeName]) {
		throw new ProtoWireError(`Unknown protobuf message type: ${typeName}`, 'UNKNOWN_MESSAGE_TYPE');
	}
	return decodeMessageInner(typeName, toUint8Array(bytes), 0);
}


export function jsToProtoValue(jsVal) {
	if (jsVal === null || jsVal === undefined) {
		return {null_value: 0};
	}
	const t = typeof jsVal;
	if (t === 'boolean') {
		return {bool_value: jsVal};
	}
	if (t === 'number') {
		return {number_value: jsVal};
	}
	if (t === 'string') {
		return {string_value: jsVal};
	}
	if (Array.isArray(jsVal)) {
		return {
			list_value: {
				values: jsVal.map((item) => jsToProtoValue(item)),
			},
		};
	}
	if (t === 'object') {
		const fields = {};
		for (const [k, v] of Object.entries(jsVal)) {
			if (v === undefined) continue;
			fields[k] = jsToProtoValue(v);
		}
		return {struct_value: {fields}};
	}
	throw new ProtoWireError(`Unsupported JS value type for google.protobuf.Value: ${t}`, 'INVALID_WKT_VALUE');
}

export function protoValueToJs(protoVal) {
	if (!protoVal || typeof protoVal !== 'object') return null;
	if ('null_value' in protoVal) return null;
	if ('bool_value' in protoVal) return Boolean(protoVal.bool_value);
	if ('number_value' in protoVal) return Number(protoVal.number_value);
	if ('string_value' in protoVal) return String(protoVal.string_value);
	if ('list_value' in protoVal) {
		const list = protoVal.list_value?.values ?? [];
		return list.map((item) => protoValueToJs(item));
	}
	if ('struct_value' in protoVal) {
		const fields = protoVal.struct_value?.fields ?? {};
		const out = {};
		for (const [k, v] of Object.entries(fields)) {
			Object.defineProperty(out, k, {value: protoValueToJs(v), enumerable: true, writable: true, configurable: true});
		}
		return out;
	}
	return null;
}

export function encodeValue(jsVal) {
	return encodeMessage('google.protobuf.Value', jsToProtoValue(jsVal));
}

export function decodeValue(bytes) {
	return protoValueToJs(decodeMessage('google.protobuf.Value', bytes));
}

export function encodeStruct(obj) {
	const fields = {};
	for (const [k, v] of Object.entries(obj ?? {})) {
		if (v === undefined) continue;
		fields[k] = jsToProtoValue(v);
	}
	return encodeMessage('google.protobuf.Struct', {fields});
}

export function decodeStruct(bytes) {
	const decoded = decodeMessage('google.protobuf.Struct', bytes);
	const out = {};
	for (const [k, v] of Object.entries(decoded.fields ?? {})) {
		Object.defineProperty(out, k, {value: protoValueToJs(v), enumerable: true, writable: true, configurable: true});
	}
	return out;
}

export function encodeListValue(arr) {
	const values = (arr ?? []).map((item) => jsToProtoValue(item));
	return encodeMessage('google.protobuf.ListValue', {values});
}

export function decodeListValue(bytes) {
	const decoded = decodeMessage('google.protobuf.ListValue', bytes);
	return (decoded.values ?? []).map((item) => protoValueToJs(item));
}
