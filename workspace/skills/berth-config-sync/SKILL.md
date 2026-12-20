---
name: berth-config-sync
description: >
  This workspace's ~/.claude config (CLAUDE.md, settings.json, skills/, agents/, commands/,
  plugins/, .claude.json) is shared with every other Berth workspace through S3 by
  `berth-config-sync`. Local edits stay in this pod until pushed, and a push reaches every
  workspace. Use whenever you create or change a skill, agent, slash command, settings.json or
  the user-level CLAUDE.md, when the user asks to share, sync, publish or pull Claude config,
  or when a push fails with exit 3 (stale) or 4 (forbidden). Also for the editor's git
  credentials (`berth-git`). Only works where `berth-config-sync` is on PATH; the skill checks.
---

# berth-config-sync: the shared Claude config

Availability when this skill loaded: !`command -v berth-config-sync || command -v claude-config-sync || echo "NOT AVAILABLE"`

If that shows `NOT AVAILABLE` (or nothing, and `command -v berth-config-sync` finds nothing),
this environment has no shared config: edit `~/.claude` as on any machine and stop here. On an
older image the CLI is only `claude-config-sync`, which takes the same commands without the
`claude` group word.

## What is shared

Synced: `settings.json`, `CLAUDE.md`, `skills/`, `plugins/`, `agents/`, `commands/`, and
`.claude.json` with its machine-specific keys stripped. Never synced: transcripts (`projects/`),
history, caches. The login token syncs on its own; leave it alone.

Machine-local and never pushed: the skills the workspace image installs at every boot
(`herdr`, `scratch-postgres`, `berth-config-sync`). Don't edit them here or create a skill under
those names: the next boot overwrites it.

## Changing config

1. `berth-config-sync claude status` first: it lists the entries that differ from the remote.
   A change you did not make (the user's own) shows here too.
2. Make the change in `~/.claude`.
3. **Ask the user before pushing.** A push publishes to every workspace, and it publishes each
   changed entry whole: the entire `skills/` directory, all of `CLAUDE.md`, including edits
   that are not yours. Say which entries `status` lists.
4. `berth-config-sync claude push`.

Exit codes: `0` ok, `1` error (read it; `status` prints `remote error` and why), `3` stale: the
remote moved since this pod's last pull, `4` forbidden by `CONFIG_PUSH_POLICY` (`dashboard`:
only the dashboard's config shell may push; `additive`: only `skills/`, `agents/`,
`commands/`). On `4`, tell the user, who can push from the config shell.

On `3`, don't reach for `--force`: it overwrites someone else's change. A `pull` replaces local
`CLAUDE.md` and `settings.json` with the remote's (skills are overlaid), so copy your edits
aside, `berth-config-sync claude pull`, reapply them, then push. Use `--force` only when the user
asks for it.

## Git credentials (`berth-git`)

Only in the standalone editor with `GIT_SYNC_ENABLE`: `berth-git setup` (interactive: `gh auth
login`, identity, SSH key; the user must run it, e.g. `! berth-git setup`), `berth-git status`,
`pull`, `push`. Same exit codes. Elsewhere these refuse; don't work around it.
