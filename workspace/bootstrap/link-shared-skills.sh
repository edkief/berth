#!/bin/bash
# Make the S3-backed Claude skill directory visible to Codex and pi without
# keeping a second copy. Skills an older PVC holds only in one of their own
# directories are migrated once.
set -uo pipefail

CLAUDE_SKILLS_DIR="${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/skills"

# link_skills <agent name> <that agent's skills dir>
link_skills() {
    local agent="$1" dir="$2"

    mkdir -p "$CLAUDE_SKILLS_DIR" "$(dirname "$dir")" || return 1

    if [ -L "$dir" ]; then
        if [ "$(readlink "$dir")" != "$CLAUDE_SKILLS_DIR" ]; then
            echo "[entrypoint] WARN: $dir is already a symlink; leaving it unchanged" >&2
        fi
        return 0
    fi

    if [ -d "$dir" ]; then
        # Preserve the S3/Claude copy on name collisions while carrying forward
        # skills that were installed directly into the agent on an older
        # workspace.
        cp -a --update=none "$dir/." "$CLAUDE_SKILLS_DIR/" || {
            echo "[entrypoint] WARN: could not migrate existing $agent skills" >&2
            return 1
        }
        rm -rf -- "$dir"
    elif [ -e "$dir" ]; then
        echo "[entrypoint] WARN: $dir exists and is not a directory; leaving it unchanged" >&2
        return 0
    fi

    ln -s "$CLAUDE_SKILLS_DIR" "$dir"
}

# Each on its own: one agent's failure must not cost the other its skills.
status=0
link_skills Codex "${CODEX_HOME:-${HOME}/.codex}/skills" || status=1
link_skills pi "${PI_CODING_AGENT_DIR:-${HOME}/.pi/agent}/skills" || status=1
exit "$status"
