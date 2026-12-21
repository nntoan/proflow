# deepstack

**pstack's engineering workflow concept, native to Command Code.**

`deepstack` is a self-contained Command Code package in the proflow workspace (`packages/deepstack/`) with
zero dependency on proflow. It carries pstack 0.15.51's full concept: one sticky `deep-mode` router,
35 workflow skills, 24 principles, 22 playbooks, two agent roles, the worker contract, and a guide.

## Install

Through the proflow installer (interactive wizard or flags):

```bash
npx @nntoan/proflow install                # choose "Deepstack workflow" in the wizard
npx @nntoan/proflow install --deepstack    # project scope
npx @nntoan/proflow install --global --deepstack
```

Or install the package directly as a Command Code mod:

```bash
cmd mods add ./packages/deepstack          # project scope (trust-gated)
cmd mods add -g ./packages/deepstack       # user scope (recommended for a personal mode)
cmd mods list                # expect: deepstack · <scope> · source

# reload the session or start a new one
```

The proflow installer copies the skills, agents, guide, and mod into `.commandcode/`; the flags and
wizard description are documented in [docs/install.md](../../docs/install.md).

- **Project scope** loads only in a trusted workspace (the host's trust prompt gates project mods).
- **User scope** (`-g`) applies across workspaces and is the recommended personal setup.
- **Headless**: print mode loads user-scope mods and `--mod` mods only; project mods require a
  trusted workspace (`--dangerously-skip-permissions`). Seed the mode with
  `--mod-option deep-mode=on` or `off`; invalid values report a warning and leave the mode off.
  Interactive slash commands are unavailable headless.
- The package has zero runtime dependencies and does not require proflow.

## Quick start

```text
/deep-setup                 # choose budget + scope; writes deep-models.json
/deep-mode                  # pin the sticky mode for this session
/deep-mode off              # exit deepstack mode
```

[`/deep-setup`](skills/deep-setup/SKILL.md) detects available host models, asks for a budget
(`large`, `medium`, or `small`), and writes all 10 role mappings to
`~/.commandcode/deep-models.json` or `<workspace>/.commandcode/deep-models.json`. Edits apply on
the next `/deep-mode` activation.

While `/deep-mode` is active its complete instruction set plus the captured model-role snapshot is
applied to every turn. Other skills invoked during the mode run one-shot inside the flow and do
not change the mode. Deepstack mode is orthogonal to Command Code's native permission modes
(`default`, `accept-edits`, `plan`, `yolo`, `dont-ask`) and never changes them.

## What is inside

- **35 workflow skills** including `deep-mode`, `deep-help`, and `deep-setup`
- **24 principles** (`principle-*` skills)
- **22 playbooks** under `skills/deep-mode/playbooks/`
- **2 agent roles**: `deep-agent` (delegation worker) and `comment-sicko` (read-only comment
  reviewer)
- **worker contract** at `skills/deep-mode/worker.md`
- **guide** under [docs/guide/](docs/guide/) (10 pages plus index)

## Differences and omissions from Cursor pstack

- The entry/router skill and setup/help names are adapted to `deep-mode`, `deep-setup`, and
  `deep-help`; `poteto-agent` is `deep-agent` and `setup-pstack` is `deep-setup`.
- Cursor Custom Mode becomes a package-managed `deep-mode` skill; there is no literal
  Option+Enter binding and no extension of `/mode`. An explicit `/deep-mode` invocation with no
  arguments calls the read-only `deep_mode_activate` action to pin the mode; `/deep-mode off`
  exits via `deep_mode_off`; invalid arguments do not change the mode.
- Per-role model routing uses `deep-models.json` (user/project JSON) and host model/effort
  controls instead of an always-applied editor rule file.
- Delegation is single-level: the main session owns all orchestration and worktrees. Cloud agents,
  remote subagent environments, and Cursor session paths are removed or mapped to local worktrees.
- `make-bot-ui` (host routines/webhooks, Grok Bot, Tailscale, secret connectors) and the `benny`
  automation pack (Cursor Automations, Slack, tracker) are omitted.
- External-toolchain workflows (formal verification, statechart rendering, app-driving
  verification harnesses) are optional: they check prerequisites first and fail fast with
  actionable guidance when a tool is missing, performing no partial work.

See [ATTRIBUTION.md](ATTRIBUTION.md) for full provenance and adaptation notes. Upstream pstack
0.15.51 is MIT licensed; its license is preserved verbatim in
[LICENSE.pstack](LICENSE.pstack).

## Uninstall

```bash
cmd mods remove ./packages/deepstack       # or -g for the user-scope install
cmd mods list                # expect: deepstack absent
```

Reload or start a fresh session. The mod's skills, agent roles (`deep-agent`, `comment-sicko`),
and session-scoped mode state are gone; no `◆ deep-mode on` indicator appears and fresh sessions
start with mode off. `deep-models.json` is user configuration and is not silently deleted; remove
it yourself if you want to forget model choices.

## Development

```bash
cd packages/deepstack
npm test          # node --test: mock-ModApi unit tests + corpus audit tests
npm run audit     # corpus counts, links, frontmatter, forbidden tokens, attribution, offline audit
npm pack --dry-run
```

The package lives at `packages/deepstack/` in the root proflow `packages/*` workspace, shares the root
version (`0.1.23`) and release process, and has no dependency on proflow or other workspace
packages. See [docs/guide/](docs/guide/) for setup, playbooks, principles, and pitfalls.
