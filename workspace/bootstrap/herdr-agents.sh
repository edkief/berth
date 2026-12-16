#!/bin/bash
# Introduce the agents to herdr and herdr to the agents (standalone editor,
# HERDR_ENABLE). Every boot, after the config pull: the pull rewrites
# settings.json, the image may carry a newer herdr, and both steps are
# idempotent. Never fatal: an agent without this still works, alone.
set -uo pipefail

# Integrations: a hook (Claude, Codex) or extension (pi) that gives herdr each
# agent's session identity, so a restarted server can resume it; pi's also
# reports its state. The Claude entries are machine-local --
# claude-config-sync never pushes them.
for agent in claude codex pi; do
    herdr integration install "$agent" >/dev/null \
        || echo "[entrypoint] WARN: herdr $agent integration not installed" >&2
done

# herdr's own skill: how an agent finds, prompts and reads the others. Claude
# Code's SendMessage reaches only other Claude sessions; this reaches any agent
# in a pane. One copy in Claude's directory, which Codex's and pi's link to
# (link-shared-skills.sh), taken from the installed binary so the two never
# drift. Machine-local too: claude-config-sync leaves it out of the bundle.
# Written aside and moved, so a failure keeps the previous copy.
skill="${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/skills/herdr/SKILL.md"
tmp="$skill.tmp"
if mkdir -p "$(dirname "$skill")" && herdr --skill > "$tmp" && [ -s "$tmp" ]; then
    mv -f "$tmp" "$skill"
else
    rm -f "$tmp"
    echo "[entrypoint] WARN: herdr skill not installed" >&2
fi
exit 0
