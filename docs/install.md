# Installing proflow

```bash
npx @nntoan/proflow install
```

The installer provisions the agent-skills pack — and, optionally, the Magento 2 pack, the Deepstack
workflow pack, and the tool mods — into a Command Code **scope**.

## Scopes

| Scope | Location | Flag |
| --- | --- | --- |
| Project (default) | the git root's `.commandcode/` | — |
| Global | `~/.commandcode/` | `--global`, `-g` |
| A specific directory | `<dir>/.commandcode/` | `--project <dir>` |

Project scope is always allowed, including inside the proflow repository itself. The installer resolves
the target from the git root, so running it from a subdirectory still installs into the project root.

## What it writes

| Path | Content |
| --- | --- |
| `.commandcode/commands/` | 10 commands |
| `.commandcode/skills/` | 26 skills (each its own directory, with `references/` and `scripts/`) |
| `.commandcode/references/` | 7 shared checklists — the skills link to these, so they are required |
| `.commandcode/agents/` | 5 personas, usable as `agent` subagent types |
| `.commandcode/docs/agents.md` | the persona index the skills reference |
| `.commandcode/mods/proflow.ts` | the harness mod (guard + footer) |
| `.commandcode/proflow.jsonc` | the guard-config template, written only when no config exists yet |
| `.commandcode/proflow.manifest.json` | what was written, so uninstall removes exactly that |

Files proflow did not install are never overwritten — a foreign skill of the same name is skipped with a
warning (`--force` overrides, except for a foreign `provider.cursor` entry in `providers.json`, whose
ownership is never overridden).

## Interactive run

On a TTY the installer walks you through it:

1. an **action menu** when proflow is already installed there — *Reconfigure*, *Status*, *Uninstall*;
2. **scope** — project or global;
3. **optional packs** — Magento 2, Deepstack workflow, CodeGraph tools, Cursor provider, GitHub tools,
   Orca tools;
4. a **confirm per missing CLI** — anything a selected pack needs (`gh`, `orca`, `codegraph`), with a
   spinner while it installs via the platform manager (`brew`, `apt-get`, `winget`, or `npm -g`);
5. a **plan summary** — scope, counts, packs, target paths;
6. **one spinner per step**, then an outro.

`Ctrl-C` at any prompt cancels and writes nothing. With no TTY, `--yes` is required, so automation can
never trigger a surprise install.

## Flags

| Flag | Effect |
| --- | --- |
| `--global`, `-g` | target `~/.commandcode` instead of this project |
| `--project <dir>` | target a specific project directory |
| `--yes`, `-y` | no prompts; take the defaults. Required when stdin is not a TTY |
| `--force`, `-f` | overwrite files proflow did not install (never overrides foreign `provider.cursor` ownership) |
| `--dry-run` | print the plan, the resolved payload root and target scope, then write nothing |
| `--magento2` / `--no-magento2` | add or omit the Magento 2 pack |
| `--deepstack` / `--no-deepstack` | add or omit the Deepstack workflow pack |
| `--mod codegraph,cursor,gh,orca` | add the optional tool mods. `cursor` requires global scope |
| `-h`, `--help` / `-v`, `--version` | help / version |

```bash
npx @nntoan/proflow install --yes                    # no prompts (core only)
npx @nntoan/proflow install --global                 # all projects
npx @nntoan/proflow install --global --mod cursor    # Cursor provider (global only)
npx @nntoan/proflow install --magento2 --mod gh,orca
npx @nntoan/proflow install --deepstack              # Deepstack workflow pack
npx @nntoan/proflow install --magento2 --deepstack --mod gh,orca
npx @nntoan/proflow install --dry-run                # show the plan, write nothing
npx @nntoan/proflow uninstall                        # remove only what proflow wrote
npx @nntoan/proflow status                           # what is installed in this scope
```

## Missing CLIs

A pack whose CLI is absent is skipped rather than half-installed, and the installer says so. Nothing
fails the install. If you decline a CLI install, only that pack is dropped — the core always lands.

- `--mod gh` needs `gh` (and `gh auth login`)
- `--mod orca` needs the Orca CLI on `PATH`
- `--mod codegraph` needs `codegraph` (`npm i -g @colbymchenry/codegraph`)
- `--mod cursor` has no external CLI requirement
- `--magento2` has no CLI requirement
- `--deepstack` has no CLI requirement

## Cursor provider

Install the Cursor provider in global scope:

```bash
proflow install --global --mod cursor
```

`--mod cursor` rejects project scope, including `--project <dir>`, before it writes any files.

Use the management commands after you restart Command Code or run `/reload`:

| Command | Action |
| --- | --- |
| `/cursor login` | authenticate with browser sign-in, a Cursor dashboard API key, or an explicit local credential import |
| `/cursor logout` | clear the Cursor account credentials and model catalog |
| `/cursor models` | refresh the account's available models and reasoning efforts |
| `/cursor status` | show authentication, catalog, and local proxy status |

Cursor models use Command Code's native `/model`, `--model`, `--list-models`, `/connect`, `/effort`,
and `--resume` controls.

The provider connects directly to `api2.cursor.sh` over HTTP/2. It does not install or call an external
Cursor CLI. The connection fails if an HTTPS proxy or corporate interceptor strips HTTP/2 ALPN
negotiation.

The pack stores its state under `~/.commandcode/`. `cursor-proxy.json`, `cursor-proxy.lock`,
`cursor-auth.json`, `cursor-models.json`, `cursor-context-limits.json`, and
`cursor-conversations.json` use owner-only `0600` permissions.

Remove only the Cursor pack (while keeping the rest of your global proflow install) by re-running
global install without `--mod cursor`, or by deselecting **Cursor provider** in the interactive wizard:

```bash
proflow install --global --yes --mod ""
```

To remove the entire global proflow installation (including the core pack, all optional packs, and the
Cursor pack):

```bash
proflow uninstall --global
```

Both paths stop the local proxy, remove the Cursor files and the owned `provider.cursor` entry, and
preserve unrelated entries (and any foreign `provider.cursor`) in `~/.commandcode/providers.json`.

## Deepstack workflow

Install the full pstack-derived workflow pack into project or global scope:

```bash
proflow install --deepstack
proflow install --global --deepstack
```

It installs **59 skills** (35 workflow skills and 24 principles, including `/deep-mode`'s 22
playbooks), 2 agents (`deep-agent`, `comment-sicko`), the `deepstack.ts` mod, and the guide under
`.commandcode/docs/deepstack/`. Start with `/deep-setup`, pin the mode with `/deep-mode`, and leave it
with `/deep-mode off`. No external CLI is required to install or use the pack.

Deselect **Deepstack workflow** in the wizard or re-run with `--no-deepstack` to remove it while
keeping the rest of proflow. `proflow uninstall` removes all owned Deepstack files with everything
else.

## Working inside the proflow repository

`npx @nntoan/proflow` cannot start there: npm resolves the local package and finds no local `.bin`
(`sh: proflow: command not found`). Use the workspace script instead — the installer detects the case
and prints the same hint:

```bash
npm run proflow:install
npm run proflow:uninstall
```

## Uninstalling

`uninstall` deletes exactly what the manifest lists, prunes the directories it emptied, removes the
magento hook entry from `settings.json` (and that file, if this install created it), and leaves
everything else — including your `proflow.jsonc` edits — alone.

## Re-running the installer

Running `install` again on a scope that already has proflow pre-selects what is
actually installed there — detected from the files on disk, not from a record
file — so a re-run is "change something", not "start over". Options you clear are
removed from that scope; the core payload is always refreshed, and your
`proflow.jsonc` is never touched. Flags win over the detected state: `--mod gh`
keeps only gh, `--no-magento2` clears the Magento 2 pack, `--no-deepstack` clears the Deepstack
workflow pack, and `--yes` with no flags keeps everything as it is.

## The holiday calendar

The installer deploys `holidays.mjs` into `~/.commandcode/scripts/` and runs it once to write
`~/.commandcode/holidays-cn.json`. Best-effort: a failure prints a note and the install still
succeeds, in which case the footer degrades to peak windows plus weekends.

- `--no-holidays`, or `PROFLOW_HOLIDAYS=off`, skips the step entirely.
- `/proflow --refresh-holidays` rewrites the file on demand, bounded by a 5 s timeout.
- A **global** uninstall removes the calendar and the script; a project uninstall leaves them,
  because every scope reads the same machine-local file.
