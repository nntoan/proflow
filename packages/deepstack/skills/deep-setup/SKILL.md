---
name: deep-setup
description: Configure which models deepstack uses per role and at what reasoning budget. Detects available models and writes deep-models.json. Use for /deep-setup, "configure deepstack models", or "deepstack budget".
---

# Deepstack setup

Write a role-map file that sets the model and effort for each deepstack role. The file is JSON with
comments and trailing commas allowed (JSONC), at one of these paths:

- User scope: `~/.commandcode/deep-models.json` (applies everywhere; lower priority).
- Project scope: `<workspace>/.commandcode/deep-models.json` (overrides the user file per role).

## Steps

### 1. Detect available models

Read the host's model catalog when available (for example the `command-code-knowledge` reference
`reference/models.md`), and enumerate model ids and supported efforts. If you cannot detect models,
ask the user to paste the ids they have access to. Never write a model id you have not confirmed is
available. `inherit` and `auto` are always valid and mean the session/parent model.

### 2. Load current state and defaults

If a user or project `deep-models.json` exists, read both (project overrides user) and treat its
`budget` and role values as the current choices. Otherwise start from the package defaults below.
Use the exact 10 role keys from the `## Role keys` section below. Ignore unknown/retired role keys
with a note.

Default mapping (mirrors the upstream role defaults where the host catalog permits):

| Role key | Default entries (model / effort) |
|---|---|
| `feature`, `refactoring` | `claude-opus-5-5` / `xhigh` |
| `bug-fix` | `claude-opus-5-5` / `xhigh` |
| `perf-issue` | `claude-opus-5-5` / `xhigh` |
| `hillclimb` | `claude-opus-5-5` / `xhigh` |
| `judgment-and-prose` | `claude-opus-5-5` / `xhigh` |
| `arena-runners` | `claude-fable-5-2` / `high`, `claude-opus-5-5` / `high`, `google/gemini-4-neon` / `xhigh` |
| `arena-cross-judge-pool` | `claude-opus-5-5` / `high`, `google/gemini-4-neon` / `xhigh` |
| `swarm-workers` | `claude-opus-5-5` / `high` |
| `interrogate-reviewers` | `claude-fable-5-2` / `high`, `claude-opus-5-5` / `high`, `google/gemini-4-neon` / `xhigh` |

### 3. Budget and scope

Ask the user, preferring the question tool:

- Budget: `large — xhigh reasoning`, `medium — high reasoning`, or `small — medium reasoning`.
- Scope: user (`~/.commandcode/deep-models.json`) or project
  (`<workspace>/.commandcode/deep-models.json`).

Budget maps to an effort cap: `large` → `xhigh`, `medium` → `high`, `small` → `medium`. No role may
run above the chosen cap. Set every real model entry's effort to the role's target effort at or
below the cap. `inherit`/`auto` entries do not change.

### 4. Show roles and confirm

Show every role with its model and effort; mark any real model id not in the detected set as
needing a choice. Ask whether to accept as-is or change specific roles, offering detected models at
`xhigh` or below plus `inherit` and `auto`. For panel roles (`arena-runners`,
`arena-cross-judge-pool`, `interrogate-reviewers`) the value is a list; one delegate runs per entry
for runners/reviewers, and one cross-judge is chosen from the pool preferring a different vendor
from the runner.

### 5. Validate and write

Every real model id written must be in the detected set and its effort at or below the budget cap.
If a chosen model is unavailable, stop and ask again. Write the complete file (overwrite so re-runs
are idempotent) with `version: 1`, `budget`, and all 10 roles under `roles`:

```json
{
  "version": 1,
  "budget": "large",
  "roles": {
    "feature": { "model": "claude-opus-5-5", "effort": "xhigh" },
    "refactoring": { "model": "claude-opus-5-5", "effort": "xhigh" },
    "bug-fix": { "model": "claude-opus-5-5", "effort": "xhigh" },
    "perf-issue": { "model": "claude-opus-5-5", "effort": "xhigh" },
    "hillclimb": { "model": "claude-opus-5-5", "effort": "xhigh" },
    "judgment-and-prose": { "model": "claude-opus-5-5", "effort": "xhigh" },
    "arena-runners": [
      { "model": "claude-fable-5-2", "effort": "high" },
      { "model": "claude-opus-5-5", "effort": "high" },
      { "model": "google/gemini-4-neon", "effort": "xhigh" }
    ],
    "arena-cross-judge-pool": [
      { "model": "claude-opus-5-5", "effort": "high" },
      { "model": "google/gemini-4-neon", "effort": "xhigh" }
    ],
    "swarm-workers": { "model": "claude-opus-5-5", "effort": "high" },
    "interrogate-reviewers": [
      { "model": "claude-fable-5-2", "effort": "high" },
      { "model": "claude-opus-5-5", "effort": "high" },
      { "model": "google/gemini-4-neon", "effort": "xhigh" }
    ]
  }
}
```

Write only that file; do not modify unrelated settings. Use the project scope when the user wants
per-repo choices; otherwise prefer user scope.

### 6. Confirm

Tell the user the file path and that edits apply when the mode is next activated (exit and re-enter
`/deep-mode`). Never re-enter the mode yourself. Re-running `/deep-setup` updates the map.

## Role keys

`feature`, `refactoring`, `bug-fix`, `perf-issue`, `hillclimb`, `judgment-and-prose`,
`arena-runners`, `arena-cross-judge-pool`, `swarm-workers`, `interrogate-reviewers`.

The human-readable labels from the upstream project map to keys as follows: `feature` → `feature`, `refactoring`
→ `refactoring`, `bug-fix` → `bug-fix`, `perf-issue` → `perf-issue`, `hillclimb` → `hillclimb`,
`judgment and prose` → `judgment-and-prose`, `arena runners` → `arena-runners`, `arena cross-judge
pool` → `arena-cross-judge-pool`, `swarm workers` → `swarm-workers`, `interrogate reviewers` →
`interrogate-reviewers`.

## Optional verification skills

If the project has no scripted way to drive the real app for proof, offer once to generate a
project-local verification skill with [`/create-verification-skill`](../create-verification-skill/SKILL.md).
If the project has no formal verification skill, offer once to generate one with
[`/create-formal-verification-skill`](../create-formal-verification-skill/SKILL.md). Do not push if
the user declines.
