# Set up deepstack

In this page you install the package, pick which models deepstack uses, and run your first task.

## Install the package

From the repository root (the package lives at `packages/deepstack/`), run:

```bash
cmd mods add ./packages/deepstack          # project scope (trust-gated)
cmd mods add -g ./packages/deepstack       # user scope (recommended for a personal mode)
cmd mods list                # confirm deepstack is loaded
```

Then `/reload` or start a new session. The package is standalone and does not depend on proflow.
Project scope loads only in a trusted workspace; user scope applies everywhere. Headless print
runs load user-scope or `--mod` mods and accept `--mod-option deep-mode=on|off`.

## Uninstall

```bash
cmd mods remove ./packages/deepstack       # or -g for the user-scope install
cmd mods list                # expect: deepstack absent
```

Reload or open a fresh session: the `deep-*` skills, principles, playbooks, and both agent roles
are gone, and a fresh session starts with mode off. `deep-models.json` is user configuration and
is not silently deleted; remove it yourself if you want to forget your model choices.

## Pick your models

Run:

```text
/deep-setup
```

[`/deep-setup`](../../skills/deep-setup/SKILL.md) detects the models you have access to, asks for a
reasoning budget (`large`, `medium`, or `small`), asks for user or project scope, and writes
`deep-models.json` at `~/.commandcode/deep-models.json` or
`<workspace>/.commandcode/deep-models.json`. Edits apply the next time `/deep-mode` is activated.

The defaults mirror the `large` budget: code, prose, and judgment roles use the strongest
configured reasoning level, review panels and swarm workers use `high`, and no role runs above the
budget cap. `medium` lowers the effort cap one step and `small` lowers it two. Roles can be set to
`inherit` or `auto` so they run on the session model. The human-readable role labels from the
upstream concept map to the config keys listed in `/deep-setup`.

A role with no entry keeps its default. Re-running `/deep-setup` overwrites the file idempotently
with all 10 roles, `version: 1`, and the chosen `budget`. Delete an entry or the file to fall back
to lower layers or defaults.

## Accept the verification offers, or don't

At the end of setup, `/deep-setup` looks for a way to prove app behavior in your project, either a
`verify-*` skill or an existing harness. If it finds neither, it offers once to generate one with
[`/create-verification-skill`](../../skills/create-verification-skill/SKILL.md).

Say yes and it writes `.commandcode/skills/verify-<app>/`, a project-local skill that teaches agents
to drive your app the way a user does. Say no and setup moves on. You can run
`/create-verification-skill` yourself any time. [Verify and ship](./06-verify-and-ship.md) covers
it in depth.

If you're new to deepstack, say yes. An agent that can check its own work keeps going until the check
passes. An agent that can't hands every result back to you to check by hand. Of everything in this
guide, the verification skill pays off the most.

Then setup offers once to generate a formal verification skill with
[`/create-formal-verification-skill`](../../skills/create-formal-verification-skill/SKILL.md),
unless the project already has one. Tests check the cases someone thought to write. A formal
verification skill checks one key property of your code, such as "a job never runs twice at once",
in every case within a stated scope. Say yes when your code has concurrency, retries, a state
machine, or a parser, where a bug is costly and tests rarely reach the case that breaks. Otherwise
say no, and run it later if that changes. [Verify and ship](./06-verify-and-ship.md) covers it.
These workflows are optional and require their external toolchains; they fail fast with guidance
when a prerequisite is missing.

After setup, activate `/deep-mode` in your session. The role-map snapshot is captured on
activation.

## Keep the cost in check

deepstack spends extra tokens on subagents and review panels. That's the price of the rigor. To spend
fewer:

- Rerun `/deep-setup` and pick a smaller reasoning budget or cheaper models. A strong model in the
  main session with cheaper, faster models in code roles is a good split.
- Set a role to `inherit` or `auto` so it runs on the session model.
- Shorten a panel list. Each entry runs one delegate.
- Save `/deep-mode` for work that needs rigor. A small, obvious edit doesn't.

## Run your first task

Pick something real but small, and describe it the way you'd describe it to a colleague:

```text
/deep-mode add a --json flag to this command. text output stays byte-identical. verify both.
```

Watch the todo/task ledger. Its first items are the matched playbook's steps copied in, the Feature
playbook for this prompt.

From here you can type normal follow-ups. `/deep-mode` keeps its complete instruction set attached
every turn until you run `/deep-mode off`. Other skills you invoke run one-shot inside the flow and
do not change the active mode.

Next: [Route work through `/deep-mode`](./02-deep-mode.md).
