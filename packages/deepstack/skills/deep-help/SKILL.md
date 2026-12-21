---
name: deep-help
description: Guides users through deepstack setup, /deep-mode, and picking the skill, playbook, or principle for a task. Use /deep-help with a question.
disable-model-invocation: true
---

# Deepstack help

Answer the user's question about `deepstack`, hand them a prompt they can send when useful, and link
the file the answer came from. For a help question, do not start the work; let the user send the
prompt.

If the message asks for work rather than help, read [`deep-mode`](../deep-mode/SKILL.md), do the
work under it, and mention once that `/deep-mode` keeps the style on.

## Get set up

1. Install the package: `cmd mods add ./deepstack` for this project, or `cmd mods add -g ./deepstack` for
   your user. Restart Command Code or run `/reload`.
2. Run [`/deep-setup`](../deep-setup/SKILL.md). It detects the models available to you, asks for a
   reasoning budget, and writes the role map to `deep-models.json` (user or project scope).
3. Start a task with `/deep-mode`, a goal, and a check that can pass or fail. End it with
   `/deep-mode off`.

`/deep-mode` keeps the generated skill instructions attached every turn. Other skills invoked while
it is active run once inside the flow and do not change the mode.

If cost is the worry, rerun `/deep-setup` and pick a smaller budget or cheaper models. A role set
to `inherit` or `auto` runs on the session model. A shorter panel list runs fewer subagents.

## Start a task with `/deep-mode`

`/deep-mode` matches the task to a playbook, copies the playbook's steps into the todo/task ledger,
and runs the other skills as the steps need them. A good prompt states the goal and how to tell it
is done. `/deep-mode off` ends the mode.

## Pick a skill

| The user wants to | Skill |
|---|---|
| Do any non-trivial task with rigor | [`/deep-mode`](../deep-mode/SKILL.md) |
| Check that the agent understood their goal first | [`/in-your-own-words`](../in-your-own-words/SKILL.md) |
| Get a prompt rewritten deeper before sending it | [`/sharpen`](../sharpen/SKILL.md) |
| Learn the expert words for what they are building | [`/reframe`](../reframe/SKILL.md) |
| Know how code works now, or where new code should live | [`/how`](../how/SKILL.md) |
| Know why code is shaped this way, or where a number came from | [`/why`](../why/SKILL.md) |
| Understand a change or subsystem explained plainly | [`/teach`](../teach/SKILL.md) |
| Catch up on their own recent work on a topic | [`/recall`](../recall/SKILL.md) |
| Catch up on what changed in this chat since their last message | [`/ketchup`](../ketchup/SKILL.md) |
| Catch up as a short subtitled slide video | [`/ketchup-video`](../ketchup-video/SKILL.md) |
| Know what a small diff could break outside itself | [`/blast-radius`](../blast-radius/SKILL.md) |
| Settle types and module shape before code across a boundary | [`/architect`](../architect/SKILL.md) |
| Get several attempts at one brief, merged into the best one | [`/arena`](../arena/SKILL.md) |
| Run parallel checks over slices, or race workers | [`/swarm`](../swarm/SKILL.md) |
| Have different models review a diff and try to break it | [`/interrogate`](../interrogate/SKILL.md) |
| Fix a bug test-first when a cheap local test exists | [`/tdd`](../tdd/SKILL.md) |
| Apply TypeScript rules to `.ts` or `.tsx` work | [`/typescript-best-practices`](../typescript-best-practices/SKILL.md) |
| Strip comments before review | [`/no-comments`](../no-comments/SKILL.md) |
| Clean AI tells out of prose | [`/unslop`](../unslop/SKILL.md) |
| Write docs, an RFC, a README, a PR description, or a commit message | [`/technical-writing`](../technical-writing/SKILL.md) |
| Hear the last reply again in plain words | [`/bro`](../bro/SKILL.md) |
| Give agents a scripted way to drive the app and prove behavior | [`/create-verification-skill`](../create-verification-skill/SKILL.md) |
| Bring a verification skill and its feature map back in line | [`/maintain-verification-skill`](../maintain-verification-skill/SKILL.md) |
| Formally verify a race, invariant, or other property tests rarely reach | [`/create-formal-verification-skill`](../create-formal-verification-skill/SKILL.md) |
| Bring a formal verification back in line after code changes | [`/maintain-formal-verification-skill`](../maintain-formal-verification-skill/SKILL.md) |
| Show a TLA+ model or a Lean 4 proof as Mermaid charts | [`/statechart`](../statechart/SKILL.md) |
| Vet a performance number before reporting or acting on it | [`/benchmark-checklist`](../benchmark-checklist/SKILL.md) |
| Run a large or cross-cutting change | [`/figure-it-out`](../figure-it-out/SKILL.md) |
| Keep a decision log during a run and review it afterward | [`/show-me-your-work`](../show-me-your-work/SKILL.md) |
| Pick a model for each role and a reasoning budget | [`/deep-setup`](../deep-setup/SKILL.md) |
| Turn their own working habits into a personal mode skill | [`/automate-me`](../automate-me/SKILL.md) |
| Turn what a finished task taught into skill edits | [`/reflect`](../reflect/SKILL.md) |
| Stop agents from repeating the same mistakes in this repo | [`/correct`](../correct/SKILL.md) |
| Audit agent-facing prose and replace enforceable rules with checks | [`/no-prose`](../no-prose/SKILL.md) |

Close calls:

- `/how` explains what the code does. `/why` explains the reasons. `/teach` runs one or both and
  explains the result plainly.
- `/arena` gives every worker the same brief and merges the best parts. `/swarm` splits work into
  slices or a race and returns one report.
- `/interrogate` reviews the diff. `/blast-radius` looks for breakage outside the diff.
- `/recall` rebuilds context across recent chats. `/ketchup` covers only this chat since the
  user's last message.
- `/figure-it-out` designs one rigorous run; the Autonomous run playbook drives one task to a
  finish condition.
- `/correct` starts from recurring mistakes and encodes fixes. `/no-prose` audits existing docs,
  rules, and skills top-down.

## Playbooks and principles

Playbooks are step lists inside `/deep-mode`, not separate skills. Describing the task picks one;
phrases such as "babysit this pr", "land the stack", "take over this branch", "pause safely",
"full autopilot on this queue", "autopilot, don't merge", and "run the eval playbook" name one
directly.

The [`deep-mode`](../deep-mode/SKILL.md) skill lists every playbook. Principles are one-rule
skills that `/deep-mode` reads and cites when they shape a decision. The user can steer with their
names, as in "apply prove it works and show the real output"; typing `/principle-<name>` loads one
on demand.

## Fix a run that went wrong

| Symptom | Fix |
|---|---|
| The mode stopped applying | Invoke `/deep-mode` when no mode is active; end with `/deep-mode off`. |
| A question was treated as the next step of the last task | Say "new task", or state that the turn does not need the mode. |
| A new model choice had no effect | Run `/deep-mode off` then `/deep-mode` to capture the new role-map snapshot. |
| Runs cost more than expected | Rerun `/deep-setup` with a smaller budget or cheaper models. |
| Parallel agents overwrote each other | Give each agent its own worktree, or avoid concurrent writes to the same files. |
| An overnight run moved but finished nothing | `/loop` needs a check that can pass or fail, not a duration. |
| The reply claims success from a green build | Ask for the real command, flow, stored value, or profile. |

## Reply

Lead with the answer. Give at most one example prompt in a code block, then the link to the file
that holds the detail. Keep it short unless the user asked for the whole map.
