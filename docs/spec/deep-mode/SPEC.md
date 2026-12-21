# Feature Specification: `/deepstack` — pstack's full concept, native to Command Code

**Feature Branch**: `deep-mode`

**Created**: 2026-12-19

**Status**: Draft

**Input**: User description: `docs/spec/deep-mode` (idea: `/deepstack — pstack's full concept, native to Command Code`, see `IDEA.md`)

## Objective

Command Code users cannot use pstack's engineering workflow natively. pstack is Cursor-first: it depends on a mode that pins a skill across turns, a per-role model rule file, cloud agents, Bugbot, Automations, and companion commands that Command Code does not have. This feature delivers a standalone, independent `/deepstack` package for Command Code that carries almost all of pstack 0.15.51's content and reproduces its sticky "Custom Mode" behavior natively, without depending on proflow.

Command Code's built-in `/mode` is a closed permission-mode switch with no documented extension point for mods, settings, or custom commands. Deepstack mode is therefore a separate skill, `/deep-mode` (renamed from pstack's `poteto-mode`), with package-managed state that is orthogonal to native permission modes: entering or leaving deepstack mode never changes `default`, `accept-edits`, `plan`, `yolo`, or `dont-ask`.

**Who it is for:** Command Code users (individuals and teams) who want pstack's engineering rigor — a task router, playbooks, 24 principles, verification gates, and delegation/review methods — and pstack/Cursor users moving to Command Code.

**Out of scope:** `make-bot-ui` (Cursor routines/webhooks, Grok Bot, Tailscale, secret connectors); the `benny` automation pack (Cursor Automations, Slack, tracker); a literal Option+Enter keybinding or custom permission modes; extending the host's built-in `/mode` or mode cycle (requires a Command Code core change); upstream vendoring/auto-sync; proflow integration; always-on default mode; nested subagent delegation; cloud agents/Cursor transcripts/`cursor-team-kit`; guidance mechanisms that rewrite the full prompt or observe only non-command typed text; continuation-forcing mechanisms as the stickiness mechanism; a separate `/deepstack on|off|status` control command.

## Clarifications

### Session 2026-12-19

- Q: What should be injected into the model on every turn while a deepstack mode is active? → A: Match poteto-mode exactly — the active skill's complete instruction set stays attached every turn (router, playbook routing, inline 24-principle index, non-negotiables, subagent policy, reply rules), plus pstack's per-role model router.
- Q: How should pstack's per-role model router be configured and applied in Command Code? → A: A setup flow (adapted from setup-pstack) detects available host models/effort, asks for a budget (large = xhigh, medium = high, small = medium), and records the 10 role-to-model/effort mappings in a user- or project-scope config; the router and delegates read it.
- Q: When a user invokes another skill while a mode is already active, what should happen? → A: Invoking another skill does not change the active mode. The sticky mode stays attached (as in Cursor Custom Mode) while other skills run as normal one-shot skills within the flow. Only an explicit `/deep-mode off` exits the mode; modes do not stack.
- Q: When no mode is active, what should happen when a user explicitly invokes a `/deepstack` skill? → A: Only `/deep-mode` is the mode skill: invoking it pins it as the active mode; other `/deepstack` skills remain one-shot and never change the mode.
- Q: Can Command Code's `/mode` be extended so deepstack mode is a native `/mode deepstack` mode? → A: No documented extension point — `/mode` is a closed permission-mode switch and the mod API has no mode registration or setter. `/deep-mode` is a separate skill with package-managed state orthogonal to `default`, `accept-edits`, `plan`, `yolo`, and `dont-ask`.
- Q: How should `/deep-mode` activation and exit work with a single mode command? → A: `/deep-mode` is a single skill: invoking it pins it as the active mode; `/deep-mode off` exits through its arguments and a package-provided exit action; no separate `/deepstack on|off|status` control command exists. Other skills run one-shot inside the mode and never change it.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Activate a sticky deepstack mode and stay guided across turns (Priority: P1)

A user invokes `/deep-mode` (from the skill menu or typed). A visible indicator shows the mode is active. On every following turn — including after tool calls and automated continuations — the `deep-mode` skill's complete instruction set stays in context, mirroring Cursor Custom Mode with poteto-mode (playbook router, inline principles index, and pstack's per-role model router). While the mode is active, the user can invoke any other skill or flow normally: those skills run for their use without replacing or stacking the active mode. Invoking `/deep-mode off` exits the mode. Deepstack mode never changes the host's permission mode; `default`, `accept-edits`, `plan`, `yolo`, and `dont-ask` remain independent.

**Why this priority**: This is the Command Code counterpart to Cursor's Custom Mode and the whole reason the feature exists; without it `/deepstack` is only a passive skill catalog.

**Independent Test**: Install/load the package, invoke `/deep-mode`, confirm the indicator, perform several turns including tool work and other skill invocations, confirm the guidance remains in force throughout, then run `/deep-mode off` and confirm guidance no longer applies.

**Acceptance Scenarios**:

1. **Given** the package is installed and no mode is active, **When** the user invokes `/deep-mode`, **Then** it becomes the active mode, its indicator is visible, and its full instruction set applies on subsequent turns.
2. **Given** a mode is active, **When** the user completes turns containing tool calls, follow-ups, or automated continuations, **Then** the active skill's complete instruction set remains attached on every turn without re-activation.
3. **Given** the user explicitly invokes `/deep-mode` (for example from the skill menu), **When** the invocation starts, **Then** it becomes the active mode for subsequent turns (when no mode is active); a model-initiated skill load does not change the active mode.
4. **Given** a mode is active, **When** the user runs `/deep-mode off`, **Then** the mode clears, the indicator disappears, and subsequent turns receive no mode guidance.
5. **Given** any mode state, **When** the user views the interface, **Then** the active-mode indicator is visible while a mode is active and absent when it is off.
6. **Given** a mode is active, **When** the user invokes `/deep-mode` again without `off`, **Then** the mode stays active (no toggle, no stacking).
7. **Given** a mode is active, **When** the user invokes another skill normally, **Then** the active mode remains unchanged and the invoked skill runs once within the flow.

---

### User Story 2 - Use the full pstack corpus natively (Priority: P1)

The user has the adapted pstack corpus available in Command Code: all 24 principles, all 22 playbooks, 35 workflow skills (everything except `make-bot-ui`), 2 agent roles (a delegation worker and a read-only comment reviewer), the worker contract, and the guide. The content is discoverable and invocable with its documented names, and every internal reference resolves.

**Why this priority**: The full concept is the deliverable; a truncated or partially adapted corpus would not satisfy the request.

**Independent Test**: Enumerate the installed corpus and confirm counts; invoke representative items from each group; verify cross-references resolve; verify Cursor-only steps are either re-expressed in Command Code terms or explicitly absent.

**Acceptance Scenarios**:

1. **Given** the package is installed, **When** the corpus inventory is inspected, **Then** 24 principles, 22 playbooks, 35 workflow skills, 2 agent roles, the worker contract, and the guide are present and discoverable.
2. **Given** any shipped skill, playbook, principle, agent, or guide page references another item, **When** the reference is resolved, **Then** it resolves to shipped content with no dangling reference.
3. **Given** a step that depended on a Cursor-only capability, **When** a user reaches it, **Then** it has been replaced by Command Code-native behavior or removed with a visible explanation; no workflow silently requires an unavailable feature.
4. **Given** the user searches for `make-bot-ui` or the `benny` automation pack, **When** they check the installed package, **Then** neither is shipped.

---

### User Story 3 - Run rigorous investigation, build, and verification workflows end-to-end (Priority: P2)

A user runs pstack workflows — investigation, bug fix, feature, refactoring, perf/hillclimb, prototype, shipping, autonomous runs, and others — from the main session. Any parallel work is owned by the main session and uses one level of delegation; no subagent is asked to spawn another subagent. Verification rules hold: prove the real artifact works, test behavior not implementation, explain measured numbers, and cite the evidence.

**Why this priority**: This is the practical value of the corpus; without runnable workflows the package is only prose.

**Independent Test**: Choose representative workflows, run them using only `/deepstack` content and Command Code capabilities, verify each produces its expected outcome and evidence, and confirm no step requires nested delegation or unavailable cloud services.

**Acceptance Scenarios**:

1. **Given** a feature, bug-fix, or investigation request, **When** routed through a `/deepstack` playbook, **Then** the main session owns any parallel work and every worker is one level deep.
2. **Given** a workflow fanning out competing attempts or reviewers, **When** it runs, **Then** alternatives run in isolation as available and the main session reports one aggregated result with evidence.
3. **Given** a workflow validating a change, **When** it completes, **Then** it records evidence from the real artifact (a run, test, output, or observed behavior), not self-report or compilation alone.
4. **Given** read-only constraints (such as plan mode), **When** the active mode is used, **Then** the workflow respects the host's read-only permissions and never attempts forbidden writes.
5. **Given** a configured model role map, **When** the router spawns a delegate for a role, **Then** the delegate uses that role's configured model and effort where the host supports it, or the documented session-model fallback with a visible note.

---

### User Story 4 - Mode and state survive real session lifecycles (Priority: P2)

Activation and identity survive a reload of the session/package and a session resume, and restore the visible indicator. Concurrent sessions do not share a mode. Headless or non-interactive runs can activate deepstack mode from a launch option.

**Why this priority**: A sticky mode is only dependable if reload, resume, concurrent sessions, and automated runs do not silently drop or leak it.

**Independent Test**: Activate a mode; reload; resume a session; run two concurrent sessions, activating deepstack mode in one only; start a headless run with and without the launch option. Check consistency throughout.

**Acceptance Scenarios**:

1. **Given** an active mode, **When** the session or package hot-reloads, **Then** the mode is preserved and its indicator is displayed again.
2. **Given** an active mode, **When** the session is resumed later, **Then** the active mode is restored.
3. **Given** two concurrent sessions, **When** one activates deepstack mode while the other remains off, **Then** each session sees only its own deep-mode state (no cross-session leakage).
4. **Given** a headless/non-interactive run, **When** a launch option activates deepstack mode, **Then** the mode is active for the run without interactive prompts; with no option, mode is off.
5. **Given** a session where a mode was cleared or ended, **When** another session starts later, **Then** no stale mode appears.

---

### User Story 5 - Optional external-toolchain workflows behave safely (Priority: P3)

Workflows that need an external toolchain — formal verification, statechart rendering, verification-harness generation — are opt-in and check their prerequisites first. If a prerequisite is missing, they report exactly what is missing and stop. When the toolchain is present, they work.

**Why this priority**: Keeps the full concept available without forcing heavy toolchains, and prevents confusing partial runs.

**Independent Test**: Invoke each optional workflow with and without its prerequisites. Confirm clear preflight failure with no partial side effects when missing, and a normal successful run when present.

**Acceptance Scenarios**:

1. **Given** an optional external-toolchain workflow, **When** one of its prerequisites is absent, **Then** the system reports the missing prerequisite with actionable guidance and performs no partial work.
2. **Given** its prerequisites are present, **When** the workflow is invoked, **Then** it runs as documented and reports evidence.

---

### User Story 6 - Install, update, and uninstall cleanly alongside other tools (Priority: P2)

A user installs `/deepstack` with one documented step, independent of proflow. Its skills, agent roles, and mode command work. Uninstalling removes every surface and any owned mode state. It does not collide with Command Code built-ins or with proflow, and user-wide vs project scope behaves predictably.

**Why this priority**: Independence from proflow and clean lifecycle behavior were explicit requirements.

**Independent Test**: Install with proflow absent and present; use the package; uninstall; confirm no leftovers; confirm no name collisions; test project scope with a trusted and untrusted workspace.

**Acceptance Scenarios**:

1. **Given** proflow is not installed, **When** the package is installed, **Then** installation succeeds and all of its skills, agent roles, and mode command are available.
2. **Given** proflow is installed, **When** this package is installed or used, **Then** proflow's behavior and files are unchanged and no command/agent name collision prevents use.
3. **Given** the package is installed, **When** it is uninstalled, **Then** its commands, skills, agent roles, and owned mode state are removed or inactive.
4. **Given** a project-scope install, **When** the workspace is trusted, **Then** its surfaces load; in an untrusted workspace they do not load silently.
5. **Given** a user invokes `/deep-mode` or a shipped skill, **Then** the name resolves unambiguously and does not collide with Command Code built-in commands or reserved agent names.

---

### Edge Cases

- Repeated `/deep-mode` invocations while active: the mode stays active (no toggle); only `/deep-mode off` clears it.
- `/deep-mode off` when no mode is active: no-op with a clear message.
- Unknown argument to `/deep-mode` (for example `/deep-mode foo`): the current mode is unchanged and a clear usage message is shown.
- Invoking any other skill while a mode is active (deepstack or not): the active mode is unchanged, and the invoked skill runs once as a normal skill for its message or flow.
- Invoking a non-`/deep-mode` skill while no mode is active: the skill runs one-shot and no mode is created.
- Model auto-loads a skill (not a user invocation): the active mode is unchanged.
- A shipped item references a dropped item: must not occur; a reference-resolution check fails if any dangling reference exists.
- Entering plan mode while a mode is active: mode state is preserved; mode guidance continues only where the host permits read-only behavior; leaving plan mode restores normal application; the behavior is documented; native permissions are unchanged.
- Entering or leaving `yolo`, `accept-edits`, or `dont-ask` while a mode is active (or vice versa): the other axis is unchanged.
- Reload during an active mode: the mode is preserved and the indicator is redrawn.
- Resume with a missing or unknown stored mode record: mode is off with a clear notice, not a crash.
- Concurrent sessions/workspaces: modes are independent and never leak between sessions.
- Long session or context compaction: the active mode remains effective because its instruction set is supplied again on each turn.
- Headless run: interactive commands are unavailable; activation comes from the launch option; an invalid value is rejected clearly and leaves mode off.
- `/deep-mode off` when the exit action cannot clear the mode: the mode remains active and a clear error is shown.
- Missing external toolchain: fails fast with guidance and no partial artifacts.
- Read-only reviewer attempting to modify a file or run a mutating command: blocked; no state change.
- Mode must never escalate or change the host's permission mode; host permission rules take precedence.
- Built-in command/reserved agent name collision: package names must avoid them; `/mode` is never claimed; `/deep-mode` resolves unambiguously.
- `exhaust-the-design-space` (upstream body truncated): replaced with a coherent rule; no adapted principle is silently omitted.
- A configured role model is rejected or unavailable at spawn time: the next candidate or session model is used without repeating the rejected identifier, and the choice is reported.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The package MUST ship an adapted corpus containing 24 principles, 22 playbooks, 35 workflow skills, 2 agent roles (delegation worker and read-only comment reviewer), the worker contract, and a user guide, derived from pstack 0.15.51.
- **FR-002**: The package MUST NOT ship `make-bot-ui` or the `benny` automation pack.
- **FR-003**: Every internal cross-reference among skills, playbooks, principles, agent roles, and the guide MUST resolve to shipped content; no dangling references may remain.
- **FR-004**: Every Cursor-only step MUST be replaced by Command Code-native behavior or removed with a visible explanation; no workflow may silently depend on unavailable Cursor-only features (custom keyboard mode, per-role model rule file, cloud agents, Bugbot, Automations, cursor-team-kit commands, transcripts, or Cursor built-ins).
- **FR-005**: Shipped skills MUST be discoverable and invocable through the host's native skill interface; skills that must not be auto-selected MUST remain user-invocable while excluded from automatic model selection.
- **FR-006**: Agent roles MUST enforce least privilege: the comment reviewer MUST be unable to edit files or run mutating commands; the delegation worker's tool access MUST match its role.
- **FR-007**: All workflows MUST assume single-level delegation: the main session owns orchestration, and no shipped skill or playbook may require a subagent to spawn another subagent.
- **FR-008**: Cloud-environment steps MUST map to local isolation (workspace or worktree) owned by the main session or be omitted with an explanation.
- **FR-009**: External-toolchain capabilities MUST be optional, MUST check prerequisites before starting work, and MUST report any missing prerequisite with actionable guidance without partial side effects.
- **FR-010**: While deepstack mode is active, the `deep-mode` skill's complete instruction set MUST be kept attached to the model on every turn, including after tool calls, automated continuations, and other skill invocations — matching Cursor Custom Mode, where poteto-mode stays in context every turn while the user uses any skill or flow.
- **FR-011**: While no deepstack mode is active, the system MUST NOT add mode guidance to model turns.
- **FR-012**: Users MUST activate deepstack mode by invoking `/deep-mode` and exit it with `/deep-mode off`; the same skill name handles both via its arguments, and no separate `/deepstack on|off|status` control command exists. Invalid arguments MUST leave the current mode unchanged and show a clear message.
- **FR-013**: When no mode is active, explicitly invoking `/deep-mode` MUST pin it as the active mode for subsequent turns. When a mode is active, invoking any other skill MUST run normally without changing the active mode; invoking `/deep-mode` without `off` MUST leave it active; a model-initiated skill load MUST NOT change the active mode.
- **FR-014**: Running `/deep-mode off` MUST clear the active mode and update the indicator; modes do not stack and there is no skill-switching syntax (`/deep-mode on <skill>`).
- **FR-015**: The system MUST show a persistent, visible indicator of the active mode whenever the host interface supports indicators; the indicator MUST clear on exit or session end and MUST be restored after reload or resume.
- **FR-016**: Mode state MUST survive a hot reload and a session resume and MUST be scoped per session so concurrent sessions cannot affect one another.
- **FR-017**: Non-interactive/headless runs MUST support activating deepstack mode through a launch option without interactive prompts; an invalid launch value MUST be rejected clearly and leave mode off.
- **FR-018**: Entering or leaving plan mode MUST NOT clear or corrupt mode state; the system MUST respect the host's read-only constraints and MUST document how the mode behaves in plan mode.
- **FR-019**: For a given active mode, the injected instruction block (the cached `deep-mode` instruction set plus the role-map snapshot captured at activation) MUST be identical on every turn until the mode is exited or re-entered; it MUST change only when the active mode or its captured snapshot changes.
- **FR-020**: Package command, skill, and agent names MUST NOT collide with Command Code built-in commands or reserved agent names; `/mode` MUST NOT be claimed; `/deep-mode` is the single mode command and MUST resolve unambiguously; `/deep-mode off` is handled by the skill's argument flow rather than a second command.
- **FR-021**: The package MUST be standalone: installing or using it MUST NOT require proflow, MUST NOT modify proflow's files or state, and MUST NOT depend on proflow.
- **FR-022**: The package MUST install in one documented step and make its skills, agent roles, and mode command available in every session where the package is loaded; it MUST support user-wide and project scope, with project scope gated by the host's trust prompt.
- **FR-023**: Uninstalling or removing the package MUST deactivate its command, skills, agent roles, and owned mode state so no stale surfaces remain.
- **FR-024**: Core workflows MUST function without network access; only explicitly external capabilities may require network or external toolchains.
- **FR-025**: The package MUST include pstack's MIT license and attribution and MUST record the upstream version (0.15.51) it derives from.
- **FR-026**: The corrupted upstream `exhaust-the-design-space` principle body MUST be replaced with a coherent rule derived from its published description; no other adapted principle may be silently dropped.
- **FR-027**: Per-role model behavior from pstack MUST be preserved as a model router using only capabilities the host actually offers and MUST degrade honestly to the session's model/effort when those capabilities are unavailable; no workflow may require an unavailable model or vendor.
- **FR-028**: The active mode MUST NOT change or escalate the host's permission mode or permissions; host permission rules take precedence.
- **FR-029**: The package MUST include a guide covering installation, mode activation and exit, playbook routing, the corpus inventory, and the differences and omissions from Cursor pstack.
- **FR-030**: Active-mode guidance MUST remain effective across long sessions and context compaction because it is supplied again each turn.
- **FR-031**: The package MUST document the platform behaviors it depends on (including plan-mode behavior, headless activation, and resume) and MUST be consistent with observed behavior in those environments.
- **FR-032**: The package-provided exit action invoked by `/deep-mode off` MUST be idempotent, MUST clear the active mode and indicator, and MUST return a clear result when the mode is already off or cannot be cleared.
- **FR-033**: The adapted entry/router skill (`deep-mode`) MUST preserve poteto-mode's behavior: goal restatement; task-to-playbook routing across all 22 playbooks with playbook steps copied into the todo/task ledger; the inline 24-principle index with the "cite only principles whose leaf you read this session" rule; non-negotiables; autonomy that pauses only for irreversible actions; subagent policy (fresh background delegates, worker contract read first, file pointers instead of inline context); and reply discipline.
- **FR-034**: The package MUST provide pstack's per-role model router: roles (feature, refactoring, bug-fix, perf-issue, hillclimb, judgment and prose, arena runners, arena cross-judge pool, swarm workers, interrogate reviewers) mapped to host model and effort, defaulting as pstack does where supported (no role above the chosen budget; named-model override; fallback when a configured model is rejected or unavailable). A setup flow (adapted from setup-pstack) MUST detect available host models/effort, ask for a budget (large = xhigh, medium = high, small = medium), and record the 10 role-to-model/effort mappings in a user- or project-scope config; the router and delegates MUST read that mapping. Delegates spawned by the router MUST use the role mapping where the host supports it, and MUST fall back to the session model with a visible note where it does not.
- **FR-035**: Deepstack mode MUST remain orthogonal to native permission modes: entering, exiting, or using deepstack mode MUST NOT change `default`, `accept-edits`, `plan`, `yolo`, or `dont-ask`, and changing the native permission mode MUST NOT clear or alter deepstack mode.
- **FR-036**: Deepstack mode MUST be implemented as a separate skill and package-managed state, not by extending or relying on Command Code's built-in `/mode` (no documented extension point exists).

### Key Entities

- **Deepstack skill**: a user-invocable skill shipped by `/deepstack` with instructions and any linked playbooks or references; includes the entry/router skill (`deep-mode`) and the adapted workflow skills.
- **Principle**: one of 24 short rule documents referenced by workflows.
- **Playbook**: one of 22 step sequences under the entry/router skill, selected to route a task.
- **Active mode**: the single pinned `deep-mode` skill for a session; has identity and active/off state, is visible to the user, persists across reload/resume within the session, and is unaffected by other skill invocations.
- **Agent role**: the delegation worker and the read-only comment reviewer, each a named role with a defined tool surface.
- **Worker contract**: the shared operating rules passed to delegated work.
- **Model role map**: the user- or project-scope configured mapping of the 10 pstack model roles to host model and effort, produced by the setup flow and read by the router and delegates.
- **Session mode record**: the per-session persisted record of the active skill used to restore mode after reload or resume.
- **Package**: the standalone installable unit containing the corpus, mode behavior, agent roles, guide, and license/attribution.
- **Install scope**: user-wide or project (trust-gated).

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A new user can install the package and enter sticky mode with one invocation of `/deep-mode`, and sees the active indicator within one turn.
- **SC-002**: The installed corpus contains all 35 workflow skills, 24 principles, 22 playbooks, 2 agent roles, the worker contract, and the guide; an automated inventory check reports zero missing items and zero unresolved internal references.
- **SC-003**: The only omitted pstack items are `make-bot-ui` and `benny`; 100% of shipped skills and playbooks contain zero unadapted requirements on Cursor-only capabilities, verified against a documented audit list.
- **SC-004**: 100% of shipped fan-out workflows complete without nested subagent spawning; every worker is one level from the main session.
- **SC-005**: In a multi-turn session including tool calls, continuations, and other skill invocations, `/deep-mode`'s complete instruction set is attached on 100% of turns until exit; with mode off, 0 turns receive mode guidance.
- **SC-006**: After a hot reload and after a session resume, the active mode is restored in 100% of tested cases; two concurrent sessions with independent deep-mode states show 0 cross-session leakage.
- **SC-007**: Headless mode activation through a launch option works in 100% of tested runs without interactive prompts; missing or invalid values leave mode off with a clear message.
- **SC-008**: At least 5 representative pstack workflows (drawn from investigation, bug fix, feature, refactoring, perf/hillclimb, prototype, shipping) complete end-to-end using only `/deepstack` content and Command Code capabilities, each with recorded verification evidence.
- **SC-009**: Repeated turns within an unchanged mode supply identical instruction text (0 unintended per-turn variation); when mode is off, 0 mode text is added.
- **SC-010**: Plan-mode entry and exit preserve mode state in 100% of tested cases, and documented behavior matches observed behavior.
- **SC-011**: 100% of external-toolchain workflows fail fast with actionable guidance when prerequisites are missing and perform no partial changes.
- **SC-012**: Installing without proflow present succeeds; installing alongside proflow changes 0 proflow files or behavior; uninstalling leaves 0 stale `/deepstack` commands, skills, agent roles, or mode state.
- **SC-013**: 0 name collisions occur with Command Code built-in commands or reserved agent names; a fresh user can invoke `/deep-mode` (including `/deep-mode off`) and all shipped skills by their documented names.
- **SC-014**: License and attribution are present, the upstream version is recorded, and the full corpus inventory is readable from the guide.
- **SC-015**: A setup flow detects available host models/effort, asks a budget, and records a mapping for all 10 pstack model roles in a user- or project-scope config; in 100% of tested delegate spawns for supported roles the configured role model/effort is used, and where the host cannot honor a role, a visible fallback to the session model occurs with no error.
- **SC-016**: In 100% of tested router runs, a task is routed to a playbook and the playbook's steps are copied into the todo/task ledger before execution, and only principles whose leaf was read in the session are cited.
- **SC-017**: While a mode is active, invoking any other skill leaves the active mode unchanged in 100% of tested cases; only `/deep-mode off` exits it, and invoking `/deep-mode` again without `off` keeps it active.
- **SC-018**: Deepstack mode state is independent of native permission modes in 100% of tested cases: switching among `default`, `accept-edits`, `plan`, `yolo`, and `dont-ask` never changes deepstack mode, and entering or exiting deepstack mode never changes the native permission mode.

## Assumptions

- **Target users**: Command Code users who want pstack's engineering rigor, and pstack/Cursor users moving to Command Code; maintainers own the package independently.
- **Package form**: The package lives at `packages/deepstack/` in the proflow workspace and shares the root version/release process per the constitution, while keeping zero runtime or install dependency on proflow; it remains liftable into its own repository.
- **Source**: Content derives from pstack 0.15.51 under the MIT license; there is no automatic upstream sync after this release.
- **Mode content**: Matching Cursor Custom Mode, active-mode guidance is the `deep-mode` skill's complete instruction set, not a pointer-only block.
- **Mode multiplicity**: There is exactly one active deepstack mode (`/deep-mode`) per session; modes do not stack. Invoking other skills does not change the active mode; only `/deep-mode off` exits it.
- **Auto-pin scope**: Only explicit user invocation of `/deep-mode` when no mode is active pins the mode; other `/deepstack` skills, model-initiated skill loads, and invocations while a mode is active do not change the mode.
- **Mode lifetime**: Mode state is per session. An optional cross-session "last mode" preference is out of MVP scope.
- **Platform behavior**: Command Code's built-in `/mode` is a closed permission-mode switch with no documented extension point; deepstack mode is a separate skill with package-managed state. The host can supply mode guidance on every turn, persist per-session state across reload/resume, and report explicit user skill invocations. Plan-mode behavior, headless activation, `/deep-mode off` argument/event timing, and resume behavior will be verified and documented per FR-031; if the host suppresses guidance in plan mode, the mode is preserved and documented as inactive there.
- **Delegation**: The host supports single-level subagent delegation only; fan-out playbooks are re-cut for main-session orchestration.
- **External toolchains**: TLA+, Lean, Pele, browser drivers, and similar tools are not bundled; optional workflows check for them.
- **Model roles**: pstack's per-role model router is reproduced through a setup flow that detects host models/effort, asks a budget, and records a user- or project-scope role-to-model/effort map; role defaults mirror pstack where the host's catalog permits; unavailable models fall back honestly and cross-vendor panel diversity is not guaranteed.
- **Naming**: The entry/router skill is renamed from `poteto-mode` to `deep-mode`, matching the single mode command; other pstack-branded names are renamed accordingly (`poteto-help` → `deep-help`, `setup-pstack` → `deep-setup`, `poteto-agent` → `deep-agent`). Other functional skill names keep their pstack names; `/mode` is a host built-in and is never claimed; there is no separate `/deepstack on|off|status` command.
- **Surfaces**: Interactive surfaces support an active-mode indicator; non-interactive or limited surfaces degrade gracefully without an indicator.
- **Dependencies**: The host's native skill, agent, session-resume, and packaging features; the ability to supply active-mode guidance on every turn; optionally installed external verification toolchains.

## Dependencies

- **Host**: Command Code's native skill/agent/session/packaging capabilities and the ability to supply active-mode guidance on every turn. No `/mode` extension is assumed.
- **Upstream source**: pstack 0.15.51 (MIT) as the adaptation source.
- **Optional external toolchains**: TLA+/TLC, Lean 4/Pele, browser automation harnesses, and similar tools required by specific optional workflows.
- **No dependency**: proflow is neither a prerequisite nor modified by this package.
