# Feature Specification: Cursor Provider Optional Pack

**Feature Branch**: `001-cursor-provider-mod`

**Created**: 2026-12-18

**Status**: Draft

**Input**: User description: "Bring a Cursor provider mod into Command Code as an optional global-only proflow pack."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Install without disturbing existing setup (Priority: P1)

A Command Code user opts into the Cursor provider through the `proflow` installer. The installation adds the provider to the user's global Command Code setup and preserves every unrelated provider and project file.

**Why this priority**: Safe installation is the entry point to the feature. A pack that can overwrite provider settings or escape a project-scoped install is not acceptable.

**Independent Test**: Install the Cursor pack in a global test profile that already has unrelated providers. Verify that the Cursor provider is available and that all prior settings remain unchanged. Request the same pack in project-only scope and verify that the installer rejects it before any file outside the project changes.

**Acceptance Scenarios**:

1. **Given** a user with existing global Command Code providers, **When** the user runs `proflow install --global --mod cursor`, **Then** the Cursor provider is added and every unrelated provider remains unchanged.
2. **Given** a project-scoped `proflow` installation, **When** the user requests the Cursor pack, **Then** installation is rejected with guidance to use `--global`, and no path outside the project is changed.
3. **Given** a user who did not select the Cursor pack, **When** the user installs or updates core `proflow`, **Then** no Cursor provider configuration, credential, or background service is added.

---

### User Story 2 - Authenticate and discover usable models (Priority: P1)

A user signs in with a browser, enters a Cursor dashboard user API key, or explicitly imports credentials from the local Cursor application. The user then sees the models available to that account, grouped into clear model and reasoning-effort choices.

**Why this priority**: Account-scoped authentication and model discovery are required before the provider can produce a response.

**Independent Test**: Complete each authentication method in a separate clean profile. Verify account status, model refresh, secure credential handling, and explicit consent for local import.

**Acceptance Scenarios**:

1. **Given** an unauthenticated user, **When** the user runs `/cursor login` and chooses browser sign-in, **Then** Command Code opens or displays an authorization link, reports progress until authorization completes, and shows the signed-in account.
2. **Given** an unauthenticated user with a valid Cursor dashboard user API key, **When** the user selects API key sign-in and enters the key, **Then** the key is exchanged for an active account session without being placed in the user's global Command Code provider configuration.
3. **Given** a user with credentials in the local Cursor application, **When** the user explicitly requests local credential import, **Then** only the requested credentials are read and the imported account is confirmed.
4. **Given** a user who has not requested local import, **When** the pack starts or refreshes models, **Then** it does not read or use ambient Cursor application or Cursor CLI credentials.
5. **Given** an authenticated account, **When** the user refreshes the model catalog, **Then** only models usable by that account are shown and raw effort variants are grouped under understandable reasoning-effort choices.
6. **Given** an expired, revoked, remotely logged-out, or non-renewable session, **When** the user requests a model or checks status, **Then** the user receives one actionable re-authentication message and the pack does not retry indefinitely.

---

### User Story 3 - Use Cursor models through native Command Code controls (Priority: P1)

An authenticated user discovers, selects, and uses a Cursor-accessible model through the same Command Code controls used for other providers. The selected model and reasoning effort remain stable across interactive runs, print runs, and resumed sessions.

**Why this priority**: Native model use is the central value of the pack.

**Independent Test**: Select a discovered Cursor model through each supported model control. Run interactive and headless prompts, select a reasoning effort, and resume the session. Verify that Command Code uses the same model and effort without fallback.

**Acceptance Scenarios**:

1. **Given** a refreshed Cursor model catalog, **When** the user opens `/model`, `/connect`, `/effort`, or the standard interactive model picker, **Then** the available Cursor models appear with their supported reasoning-effort choices.
2. **Given** an available Cursor model, **When** the user selects it with `--model`, **Then** an interactive or non-interactive print run uses that exact model.
3. **Given** an authenticated Cursor account, **When** the user runs `--list-models`, **Then** the output includes the account's current Cursor model choices without exposing duplicate raw effort variants.
4. **Given** a Cursor session with a selected model and reasoning effort, **When** the user resumes it with `--resume`, **Then** Command Code restores that model and effort without an unavailable-model warning or silent fallback.
5. **Given** a machine without an external Cursor CLI installation, **When** an authenticated user selects a Cursor model, **Then** the model remains usable through direct communication with Cursor's service.

---

### User Story 4 - Keep Command Code in control of every tool action (Priority: P1)

A Cursor-hosted model can request files, edits, shell commands, searches, directory listings, deletions, and connected MCP tools. Command Code executes each supported action through its own permission prompts, workspace limits, built-in tools, and installed safety guards.

**Why this priority**: Tool execution must preserve Command Code's trust boundary. The provider must not gain a second path around user permissions or safety rules.

**Independent Test**: Run turns that request each supported tool category, permission decisions, safety-guard blocks, sequential tools, concurrent tools, cancellation, and an unsupported action. Verify the visible results and confirm that no provider-side tool execution occurs.

**Acceptance Scenarios**:

1. **Given** a model request for a built-in or connected MCP tool, **When** Command Code evaluates the request, **Then** the normal permission prompt, workspace restriction, and installed safety guard apply before execution.
2. **Given** a denied permission or a blocked dangerous command, **When** Command Code rejects the action, **Then** the action does not execute, the reason is returned clearly to the model and user, and the turn can stop or adjust without hanging.
3. **Given** an active response or tool action, **When** the user cancels the turn, **Then** streaming and pending work stop promptly and no background response remains attached to the session.
4. **Given** a turn with sequential or concurrent tool requests, **When** Command Code completes the tools, **Then** each result is matched to the correct request and the model receives the complete outcome once.
5. **Given** a long-running tool or a permission prompt left open for several minutes, **When** the user later completes or denies it, **Then** the active conversation continues without premature expiry.
6. **Given** a request for an unsupported provider-only action, **When** Command Code cannot map it to an allowed tool, **Then** the request is refused with a clear reason and the conversation remains responsive.

---

### User Story 5 - Stream, account for, and recover from long conversations (Priority: P2)

A user sees text and reasoning as they arrive, can cancel cleanly, and can inspect trustworthy usage and cache totals. Long conversations preserve prior turns while adapting to account limits, large tool results, and transient service interruptions.

**Why this priority**: Reliable streaming and context accounting make the provider usable for sustained work after the core model and safety flows are available.

**Independent Test**: Run streaming responses with visible reasoning, cancellation, cache use, oversized tool results, a context-limit change, and a simulated transient interruption. Verify usage totals, retained history, recovery order, and diagnostics.

**Acceptance Scenarios**:

1. **Given** a model that returns text and reasoning, **When** a response begins, **Then** both forms of output appear incrementally in their standard Command Code views.
2. **Given** a response with prompt, output, cache-read, and cache-write usage, **When** the turn completes, **Then** Command Code reports each category accurately and does not treat cumulative cache totals as new context.
3. **Given** an oversized tool result, **When** the conversation continues, **Then** the result is bounded with a visible notice and earlier conversation turns are not deleted.
4. **Given** a transient stream interruption, **When** continued use is safe, **Then** the pack recovers without duplicating visible output or tool actions.
5. **Given** a conversation state that cannot continue, **When** recovery is required, **Then** the pack first reduces retained context and only then starts a fresh service conversation, while preserving the Command Code session for the user.
6. **Given** an authentication failure, capacity limit, rate limit, or incompatible network proxy, **When** a request fails, **Then** the user sees the failure category and a concrete next action.

---

### User Story 6 - Share lifecycle safely and uninstall cleanly (Priority: P2)

Several Command Code sessions can use Cursor models at the same time. The local background provider starts only when needed, remains private to the machine, stays alive while responses are active, stops after an idle period, and is removed cleanly on uninstall.

**Why this priority**: Shared lifecycle behavior prevents one session from breaking another and leaves no hidden process or configuration behind.

**Independent Test**: Start several Command Code sessions, run overlapping Cursor responses, close one session, wait through the idle period, reinstall, and uninstall while the service is active. Verify isolation, authentication, shutdown, and preservation of unrelated settings.

**Acceptance Scenarios**:

1. **Given** no running background provider, **When** a user requests a Cursor model, **Then** the provider starts on demand and accepts requests only from the local machine after per-installation access authentication.
2. **Given** two or more active Command Code sessions, **When** one session exits or cancels, **Then** every other session's in-flight response continues.
3. **Given** no active response and no new request for the full idle period, **When** that period ends, **Then** the background provider stops automatically.
4. **Given** an active Cursor installation, **When** the user runs `/cursor status`, requests account state, refreshes models, or runs `/cursor logout`, **Then** the companion management commands report and coordinate the current lifecycle without exposing secrets.
5. **Given** an installed Cursor pack with an active background provider, **When** the user uninstalls the pack, **Then** the provider stops, only Cursor-owned configuration and files are removed, unrelated providers remain unchanged, and no orphaned process remains.

### Edge Cases

- Installation is interrupted after some Cursor-owned files are created but before provider registration completes.
- The same installation or uninstall command is retried after an interrupted attempt.
- A global provider entry already uses the Cursor provider name but was not created by this pack.
- The account has no usable models, loses access to a previously selected model, or receives a catalog update during a session.
- Browser authorization is denied, expires, or completes after the user cancels login.
- A user pastes an invalid, expired, or wrong-account Cursor dashboard user API key.
- The local Cursor application is absent, locked, or has credentials that cannot be imported.
- Credential permissions are broader than owner-only access at startup.
- A token expires during a streamed response or while Command Code waits for a tool result.
- Two sessions trigger startup, refresh, login, logout, or shutdown at the same time.
- A user closes one session while another session has an active response or permission prompt.
- A model issues duplicate tool requests, malformed arguments, a deletion request, or more concurrent requests than Command Code can run safely.
- A safety guard redirects a dangerous request to a safer alternative instead of returning a simple denial.
- A network proxy permits ordinary requests but blocks the provider's direct streaming connection.
- Cursor returns anomalous cumulative cache usage, a lower context limit than before, an incomplete stream, or a capacity response.
- Uninstall runs while login, model refresh, streaming, or tool execution is active.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The `proflow` installer MUST offer the Cursor provider as a separate optional pack and MUST NOT include it in a core installation unless the user selects it.
- **FR-002**: The installer MUST accept the Cursor pack only with global scope. A project-only request MUST stop before any path outside the project changes and MUST tell the user to install with `--global`.
- **FR-003**: Installation MUST add the Cursor provider to the user's global Command Code provider configuration without overwriting, renaming, or removing unrelated provider entries.
- **FR-004**: Repeated installation and interrupted-installation recovery MUST converge on one valid Cursor provider registration without duplicate entries or lost unrelated settings.
- **FR-005**: Uninstall, repeated uninstall, and retry after an interrupted uninstall MUST remove only Cursor-owned files and configuration, preserve every unrelated provider and file byte-for-byte, and converge on the same fully removed state.
- **FR-006**: Uninstall initiated during login, catalog refresh, streaming, or tool execution MUST interrupt active Cursor-owned background work and complete with zero orphaned Cursor-owned processes.
- **FR-007**: Available Cursor models MUST appear in Command Code's standard model list, interactive model picker, `/model`, `/connect`, `--model`, and `--list-models` experiences.
- **FR-008**: Command Code's standard `/effort` reasoning-effort control MUST show only the effort choices supported by the selected Cursor model.
- **FR-009**: The provider connection management screen MUST show Cursor account state and MUST support an on-demand refresh of the account's model catalog.
- **FR-010**: Resuming a Cursor-backed session with `--resume` MUST restore the selected model and reasoning effort when they remain available.
- **FR-011**: If a resumed session's prior model or effort is no longer available, Command Code MUST explain the change and require an explicit replacement choice. It MUST NOT silently select a different model.
- **FR-012**: The pack MUST support interactive sessions, non-interactive print runs, and at least five concurrent Command Code sessions.
- **FR-013**: The local background provider MUST start on demand when a Cursor model is requested and MUST remain running while any response, tool request, or permission decision is active.
- **FR-014**: The local background provider MUST accept access only from the local machine and MUST require each local Command Code client to present the installation's local access credential.
- **FR-015**: Raw Cursor account secrets MUST NOT appear in the user's global Command Code provider configuration, command output, status output, or diagnostics.
- **FR-016**: The local background provider MUST stop automatically after the configured idle period when no response, tool request, permission decision, login, or catalog refresh is active.
- **FR-017**: Closing, cancelling, or failing one Command Code session MUST NOT stop or corrupt another session's in-flight response.
- **FR-018**: The pack MUST communicate directly with Cursor's service and MUST NOT require an external Cursor CLI installation.
- **FR-019**: The companion management experience MUST provide `/cursor login`, `/cursor logout`, `/cursor status`, account inspection, and model refresh commands inside Command Code.
- **FR-020**: Browser sign-in MUST present an authorization link, report pending status, allow cancellation, and store the resulting session only after the user authorizes it.
- **FR-021**: Cursor dashboard user API key sign-in MUST exchange a user-entered key for an active session and MUST NOT retain the entered key after the exchange succeeds.
- **FR-022**: Local Cursor credential import MUST occur only after the user explicitly selects import and confirms the source account.
- **FR-023**: The pack MUST NOT silently read, reuse, hijack, or spend ambient Cursor application or Cursor CLI credentials.
- **FR-024**: Stored account sessions and local access credentials MUST be readable and writable only by their owner. The pack MUST reject use and explain remediation if it cannot enforce owner-only access.
- **FR-025**: The pack MUST refresh renewable session credentials before expiry without interrupting an active Command Code session.
- **FR-026**: Revoked, remotely logged-out, expired non-renewable, and otherwise unusable sessions MUST produce a single actionable re-authentication state instead of silent failure or unbounded retries.
- **FR-027**: Logout MUST stop new account requests, clear Cursor-owned account credentials, update visible account state, and preserve unrelated provider settings.
- **FR-028**: Model discovery MUST return the models that the authenticated account can currently use.
- **FR-029**: Model discovery MUST group raw thinking or effort variants into one model choice with clear reasoning-effort options.
- **FR-030**: Catalog refresh MUST add, update, and remove model choices without duplicate entries. It MUST identify any selected model that is no longer available.
- **FR-031**: Every model-requested tool action MUST execute through Command Code's built-in or connected MCP tools, permission prompts, workspace sandbox, and installed safety guards.
- **FR-032** *(Security Invariant)*: The provider pack MUST NOT bundle, invoke, or fall back to direct workspace or operating-system file, edit, delete, or command execution outside Command Code's tool runner, including when a model emits an unmapped or provider-only action.
- **FR-033**: Permission denial, safety-guard block, redirected denial, user cancellation, and turn abort MUST stop affected in-flight work within five seconds in 95% of healthy-connection tests, leave no affected request active after 15 seconds, and return a clear outcome to the model and user.
- **FR-034**: Sequential and concurrent multi-tool turns MUST preserve the association, ordering constraints, content, and success or failure state of every tool request and result.
- **FR-035**: File reads, edits, writes, searches, directory listings, shell commands, deletions, and connected MCP tools MUST retain Command Code's normal permission and safety behavior when requested by a Cursor model.
- **FR-036**: Unsupported provider-only actions and malformed tool requests MUST be refused clearly without hanging or ending an otherwise recoverable conversation.
- **FR-037**: Active conversations MUST remain available during tool executions and permission decisions that last at least 15 minutes.
- **FR-038**: Text and reasoning output MUST stream incrementally through their standard Command Code displays and MUST stop cleanly when the user cancels.
- **FR-039**: Each completed or cancelled response MUST report the available prompt, output, cache-read, and cache-write token usage without counting cumulative cache totals as newly consumed context.
- **FR-040**: Context management MUST adapt to the service's observed context limit and MUST bound oversized tool output with a visible explanation instead of deleting prior conversation turns.
- **FR-041**: Recovery from a transient stream interruption MUST avoid duplicate visible output and duplicate tool execution.
- **FR-042**: When an existing service conversation returns a zero-progress capacity rejection during a turn after standard pre-send context bounding has run, the pack MUST first surface the failure once so Command Code can perform context reduction, and on a subsequent zero-progress rejection MUST rotate to a fresh underlying service conversation identity (up to three rotations) before reporting a terminal recovery failure, while preserving the user's Command Code session.
- **FR-043**: Authentication failures, rate limits, capacity limits, and network or proxy incompatibilities MUST identify the failure category and give the user a concrete next action.
- **FR-044**: `/cursor status` and account inspection MUST report authentication state, account identity, catalog freshness, background provider state, and active-session count without exposing secrets.

### Key Entities

- **Cursor optional pack**: The opt-in `proflow` package that owns Cursor-specific installation, management, and removal.
- **Provider registration**: The Cursor entry in the user's global Command Code provider configuration, distinct from unrelated provider entries.
- **Cursor account session**: The authenticated account state, renewal capability, expiry state, and safe logout state.
- **Model catalog**: The account-specific set of available models, reasoning-effort choices, freshness state, and availability changes.
- **Local provider lifecycle**: The on-demand background provider's local access identity, active-work count, idle state, and shutdown state.
- **Command Code session**: An interactive, print, or resumed user session with a selected model, reasoning effort, conversation state, and tool activity.
- **Tool request and result**: A model-requested action and the exact Command Code-controlled outcome returned to the conversation.
- **Usage record**: Prompt, output, cache-read, and cache-write token totals associated with one response.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: In 100% of project-only installation tests, the Cursor pack is rejected before any path outside the project changes, and the guidance names `--global`.
- **SC-002**: Across installation, retry, logout, and uninstall tests with at least three unrelated providers, 100% of unrelated provider entries and files remain byte-for-byte unchanged.
- **SC-003**: A new user can complete browser sign-in, API key sign-in, or explicit local credential import and see account status within five minutes, excluding time spent approving the browser request.
- **SC-004**: After a catalog refresh on a healthy direct connection, all models available to the account appear in `/model`, `/connect`, and `--list-models` within ten seconds, with no duplicate raw effort variants.
- **SC-005**: In 100% of resume tests where the prior choice remains available, `--resume` restores the exact model and reasoning effort. In 100% of unavailable-choice tests, the user is prompted instead of receiving a silent fallback.
- **SC-006**: At least five concurrent Command Code sessions can complete overlapping responses, and closing any one session causes zero interrupted responses in the others.
- **SC-007**: In 100% of permission, sandbox, and safety-guard tests, a denied or blocked action produces no provider-side execution and returns a clear outcome to both the user and model.
- **SC-008**: User cancellation, permission denial, safety-guard block, redirected denial, and turn abort stop affected visible streaming and in-flight work within five seconds in 95% of healthy-connection tests and leave no affected request active after 15 seconds.
- **SC-009**: Conversations survive tool execution or an unanswered permission prompt for at least 15 minutes and continue with the correct tool result after the user responds.
- **SC-010**: Reported prompt, output, cache-read, and cache-write usage matches the service-reported values in 100% of test responses, and anomalous cumulative cache values never trigger context reduction by themselves.
- **SC-011**: Transient-interruption recovery tests produce zero duplicate tool executions and zero duplicated visible output.
- **SC-012**: The background provider accepts zero non-local connection attempts, rejects 100% of requests without the installation's local credential, and stops within one minute after the configured idle period ends.
- **SC-013**: Uninstall completes with zero Cursor-owned background processes and zero Cursor-owned credential or runtime files left behind in 100% of normal, repeated, and interrupted-operation tests.
- **SC-014**: For each tested authentication, rate, capacity, and proxy failure, the diagnostic names the correct failure category and at least one action that can resolve or isolate it.
- **SC-015**: In task-based acceptance testing, at least 90% of users can install, authenticate, select a Cursor model, set reasoning effort, and complete a first response without assistance.

## Assumptions

- Target users already use Command Code and have an active Cursor subscription or a valid Cursor dashboard user API key.
- The existing `proflow` installer remains the entry point for optional pack selection, global installation, update, and uninstall.
- Command Code continues to provide standard model discovery, model selection, reasoning-effort controls, provider connection management, session resume, built-in tools, connected MCP tools, permission prompts, workspace restrictions, and safety guards.
- Global installation permits Cursor-owned files in the user's global Command Code area. Project-only installation retains the existing guarantee that `proflow` does not write outside the project.
- The default idle period is ten minutes. A future planning decision may allow configuration, but active responses, tools, permission prompts, login, and catalog refresh never count as idle.
- Users have a network path that supports Cursor's direct streaming service. Managed proxies may require policy changes, and the pack reports this condition instead of silently switching to an unrelated route.
- Local credential import depends on the local Cursor application being installed and its credential store being available to the current user. No Cursor application or external Cursor CLI is required for browser or API key sign-in.
- One active Cursor account is managed per global installation. Switching accounts requires logout or an explicit replacement sign-in.
- Cursor remains the authority for account access, model availability, reasoning-effort support, token usage, context limits, rate limits, and capacity state.
- Billing, Cursor subscription management, organization administration, and changes to Command Code's core permission model are outside this feature's scope.
