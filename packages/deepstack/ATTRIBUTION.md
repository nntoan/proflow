# Attribution and upstream notes

`deepstack` is a hand re-authored derivative of **pstack 0.15.51** from
[`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack), originally by
Lauren Tan (`@poteto`) under the MIT license. The upstream license is preserved verbatim in
[LICENSE.pstack](LICENSE.pstack).

## What was adapted

- The entry/router skill `poteto-mode` was rewritten as `deep-mode`; `poteto-help` became
  `deep-help`; `setup-pstack` became `deep-setup`; `poteto-agent` became `deep-agent`.
- All 35 workflow skills, 24 principles, 22 playbooks, 2 agent roles, the worker contract, and
  the guide were rewritten for Command Code's host surfaces (native skills, the `agent` tool,
  session state, status indicator, and the model catalog). Cursor-only steps were replaced by
  Command Code-native behavior or removed with a visible note.
- Nested fan-out and cloud-agent steps were re-cut for Command Code's single-level delegation
  and local/worktree isolation.
- Per-role model routing was re-expressed through `deep-models.json` and the host's model/effort
  controls instead of an always-applied Cursor rule file.
- The corrupted upstream `exhaust-the-design-space` principle body was rewritten from its
  published description.

## Model role default verification

The 10 role defaults were checked against pstack 0.15.51 `setup-pstack` (`# defaults: 3`
block) and mapped to Command Code model IDs and effort fields. Code, bug-fix, perf-issue,
hillclimb, and judgment/prose roles default to `claude-opus-5-5` at `xhigh`; `swarm-workers`
defaults to `claude-opus-5-5` at `high`; `arena-runners` and `interrogate-reviewers` default to
the three-entry panel (`claude-fable-5-2` high, `claude-opus-5-5` high, `google/gemini-4-neon`
xhigh); `arena-cross-judge-pool` defaults to two entries (`claude-opus-5-5` high and
`google/gemini-4-neon` xhigh) because cross-judging prefers a different vendor from the runner
and Fable/Opus share the Claude vendor. The upstream combined `feature, refactoring` line maps to
the two separate role keys required by the `/deepstack` spec.

## Omitted items

- `make-bot-ui` (Cursor routines/webhooks, Grok Bot, Tailscale, secret connectors) is not
  shipped.
- The `automations/benny` pack (Cursor Automations, Slack, tracker) is not shipped.

## Deliberately not included

- `cursor-team-kit` commands (`/deslop`, `control-ui`, `control-cli`), Bugbot, Cursor
  Automations, and Cursor built-ins (`/create-skill`, `/autopilot`) are not required by any
  shipped workflow.
- Upstream pstack's own test harnesses/test corpus and generated harness trees are not carried;
  portable runtime helpers needed by shipped workflows (the statechart runtime and
  `show-me-your-work` log helper) are included, and the package ships its own Command Code test
  suite, audit script, and validation guide.
