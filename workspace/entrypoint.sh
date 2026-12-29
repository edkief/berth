#!/bin/bash
# Workspace pod bootstrap.
#
# Runs to completion BEFORE supervisord starts, so the readiness probe (which
# the agent serves) naturally reports "not ready" for the whole clone/sync, and
# `kubectl logs` shows any failure. Each phase writes a stage marker that the
# agent surfaces to the dashboard as human-readable progress text.
set -uo pipefail

STATE_DIR="${WORKSPACE_STATE_DIR:-/home/ubuntu/.workspace-state}"
export WORKSPACE_STATE_DIR="$STATE_DIR"
mkdir -p "$STATE_DIR"

stage() { echo "$1" > "$STATE_DIR/stage"; echo "[entrypoint] stage: $1"; }

# supervisord interpolates %(ENV_*)s and refuses to start if any are unset.
# The dashboard always sets these; defaults keep a manual `docker run` usable.
export WORKSPACE_ID="${WORKSPACE_ID:-local}"
export BRANCH="${BRANCH:-main}"
export BRANCH_SLUG="${BRANCH_SLUG:-$(echo "$BRANCH" | tr -c 'a-zA-Z0-9-' '-')}"
export CLAUDE_SESSION_NAME="${CLAUDE_SESSION_NAME:-$WORKSPACE_ID}"
export TTY_BASE_PATH="${TTY_BASE_PATH:-/tty/$WORKSPACE_ID}"
export CODEX_HOME="${CODEX_HOME:-/workspace/_home/codex}"
export PI_CODING_AGENT_DIR="${PI_CODING_AGENT_DIR:-/workspace/_home/pi}"
export GITHUB_TOKEN="${GITHUB_TOKEN:-}"
# Everything below (and the tmux server, and claude inside it) resolves
# ~/.claude from HOME; CRI does not set it from the image user.
export HOME="${HOME:-/home/ubuntu}"
# `editor` is the standalone VS Code Deployment (k8s/editor.yaml): same image,
# no repo of its own and no bootstrap `claude remote` -- code-server on the
# whole volume is the point, and the agent judges readiness by it instead.
# `agent` is a pod another system creates to host headless Claude sessions
# (Agent SDK) it drives itself: the clone and the config pull as in a
# workspace, but instead of `claude remote` supervisord runs the caller's
# AGENT_RUNNER_CMD, and readiness is AGENT_RUNNER_HEALTH_URL answering.
export WORKSPACE_MODE="${WORKSPACE_MODE:-workspace}"
# AGENT_RUNNER is supervisord's autostart for [program:agent-runner].
export AGENT_RUNNER=false
if [ "$WORKSPACE_MODE" = "editor" ]; then
    export CODE_ENABLE=1
    # ttyd and codexapp are reached only through the dashboard's per-workspace
    # proxy, which the editor has none of; supervisord leaves them stopped.
    # (Its herdr terminal is a separate ttyd, [program:herdr-tty], gated on
    # HERDR_SERVER below.)
    export WORKSPACE_TERMINALS=false
elif [ "$WORKSPACE_MODE" = "agent" ]; then
    # Nothing proxies an agent pod's terminals either: its caller talks to
    # the runner.
    export WORKSPACE_TERMINALS=false
    export AGENT_RUNNER=true
    # The shared login is the dashboard's workspaces', and refresh tokens
    # rotate: a pod that renews it must publish the renewal, or every other
    # holder is left with a dead one. An agent pod brings its own credential
    # (CLAUDE_CODE_OAUTH_TOKEN), so by default it neither syncs the shared
    # one nor, below, pulls it at all. An explicit 1 opts back in.
    export WORKSPACE_TOKEN_SYNC="${WORKSPACE_TOKEN_SYNC:-0}"
else
    export WORKSPACE_TERMINALS=true
fi
# herdr (agent multiplexer) is the editor's only: there, its server keeps
# agents running with no VS Code tab open. HERDR_SERVER is supervisord's
# autostart for [program:herdr], so it is exported either way.
export HERDR_SERVER=false
if [ "$WORKSPACE_MODE" = "editor" ]; then
    case "${HERDR_ENABLE:-}" in
        1|true|yes|on) export HERDR_SERVER=true ;;
    esac
fi
# herdr-core (`hc`), the terminal runtime the herdr app attaches to over SSH
# (`herdr-core connect`): editor mode only, and independent of HERDR_ENABLE --
# the app needs the core, not herdr. HERDR_CORE_SERVER is supervisord's
# autostart for [program:herdr-core]. Supervised, not auto-spawned by the
# first client: without systemd, a spawned core ends with whatever started it.
export HERDR_CORE_SERVER=false
if [ "$WORKSPACE_MODE" = "editor" ]; then
    case "${HERDR_CORE_ENABLE:-}" in
        1|true|yes|on) export HERDR_CORE_SERVER=true ;;
    esac
fi
# SSH into the editor, landing in herdr: editor mode only, like herdr, and
# only with keys to let anyone in. SSH_SERVER is supervisord's autostart for
# [program:sshd]. A missing keys file (the Secret is optional) leaves it off
# with a warning: deciding here, not in sshd.sh, is what keeps supervisord
# from retrying a start that cannot succeed.
export SSH_AUTHORIZED_KEYS="${SSH_AUTHORIZED_KEYS:-/run/secrets/ssh-authorized-keys/authorized_keys}"
export SSH_SERVER=false
if [ "$WORKSPACE_MODE" = "editor" ]; then
    case "${SSH_ENABLE:-}" in
        1|true|yes|on)
            if [ -s "$SSH_AUTHORIZED_KEYS" ]; then
                export SSH_SERVER=true
            else
                echo "[entrypoint] WARN: SSH_ENABLE is set but $SSH_AUTHORIZED_KEYS is missing or empty; sshd stays off" >&2
            fi
            ;;
    esac
fi
# Ovis, a browser/PWA frontend on the herdr server: editor mode only, and only
# with herdr (its runtime) and a token. Behind a proxy an Ovis without a token
# lets in everyone the proxy does, so a missing token file (the Secret is
# optional) leaves it off with a warning, as for SSH. OVIS_SERVER is
# supervisord's autostart for [program:ovis].
export OVIS_TOKEN_FILE="${OVIS_TOKEN_FILE:-/run/secrets/ovis-token/token}"
export OVIS_SERVER=false
if [ "$WORKSPACE_MODE" = "editor" ]; then
    case "${OVIS_ENABLE:-}" in
        1|true|yes|on)
            if [ "$HERDR_SERVER" != "true" ]; then
                echo "[entrypoint] WARN: OVIS_ENABLE is set but HERDR_ENABLE is not; Ovis stays off" >&2
            elif [ ! -s "$OVIS_TOKEN_FILE" ]; then
                echo "[entrypoint] WARN: OVIS_ENABLE is set but $OVIS_TOKEN_FILE is missing or empty; Ovis stays off" >&2
            else
                export OVIS_SERVER=true
            fi
            ;;
    esac
fi
# The editor user's own git credentials, synced through S3 (berth-git): editor
# mode only. They replace the github-ssh-key Secret entirely -- copied into the
# synced ~/.ssh it would be published as the user's, and its token in the
# environment would win over their gh login. sshd's files leave ~/.ssh, which
# is then on the volume: StrictModes refuses a path fsGroup made group-writable.
export GIT_SYNC=false
if [ "$WORKSPACE_MODE" = "editor" ]; then
    case "${GIT_SYNC_ENABLE:-}" in
        1|true|yes|on)
            export GIT_SYNC=true
            export GITHUB_TOKEN=""
            export SSH_STATE_DIR="${SSH_STATE_DIR:-$HOME/.ssh-server}"
            ;;
    esac
fi

fail() {
    echo "$1" > "$STATE_DIR/error"
    stage failed
    echo "[entrypoint] FAILED: $1" >&2
    # Stay alive so the dashboard can show logs and the user can open a shell
    # to debug, rather than crash-looping the pod.
    exec sleep infinity
}

stage starting-bootstrap

# An agent pod with nothing to run, or no way to tell it is up, would sit at
# "starting" forever; say which variable is missing instead.
if [ "$WORKSPACE_MODE" = "agent" ]; then
    [ -n "${AGENT_RUNNER_CMD:-}" ] || fail "WORKSPACE_MODE=agent needs AGENT_RUNNER_CMD"
    [ -n "${AGENT_RUNNER_HEALTH_URL:-}" ] || fail "WORKSPACE_MODE=agent needs AGENT_RUNNER_HEALTH_URL"
fi

# ------------------------------------------------------------------ ssh keys
SSH_SECRET_DIR="/run/secrets/github-ssh"
if [ "$GIT_SYNC" = "true" ]; then
    if [ -e "$SSH_SECRET_DIR/id_rsa" ] || [ -e "$SSH_SECRET_DIR/github_token" ]; then
        echo "[entrypoint] WARN: GIT_SYNC_ENABLE is set; ignoring the key and token in $SSH_SECRET_DIR" >&2
    fi
elif [ -f "$SSH_SECRET_DIR/id_rsa" ]; then
    mkdir -p /home/ubuntu/.ssh
    cp "$SSH_SECRET_DIR/id_rsa" /home/ubuntu/.ssh/id_rsa
    chmod 600 /home/ubuntu/.ssh/id_rsa
    ssh-keyscan -H github.com >> /home/ubuntu/.ssh/known_hosts 2>/dev/null
fi
if [ "$GIT_SYNC" != "true" ] && [ -f "$SSH_SECRET_DIR/github_token" ]; then
    GITHUB_TOKEN="$(cat "$SSH_SECRET_DIR/github_token")"
    export GITHUB_TOKEN
fi
export GH_TOKEN="${GITHUB_TOKEN:-}"

export NVM_DIR="/home/ubuntu/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

# --------------------------------------------------------- ~/.claude.json link
# ~/.claude.json must live on the PVC so a token refresh survives a restart.
#
# This MUST run before the config pull. ~/.claude.json is on the container
# layer, so it is a plain file (or absent) on every container start and never
# already a symlink -- meaning the `rm -f` below would delete whatever the pull
# had just written and relink to the PVC copy. That silently threw away the
# pulled auth on every start after the first: claude then read a `{}` written
# back when pull was failing, and reported "not logged in". Linking first makes
# the pull write *through* the symlink onto the PVC, which is also what the
# merge wants -- the local side it merges the remote over is the PVC copy,
# carrying the `projects` trust entries forward.
CLAUDE_CONFIG_FILE="/home/ubuntu/.claude.json"
CLAUDE_CONFIG_TARGET="/workspace/_home/claude.json"
mkdir -p /workspace/_home
mkdir -p "$CODEX_HOME"
chmod 700 "$CODEX_HOME"
# CODEX_HOME is authoritative; the symlink keeps an interactive `codex` from
# the web terminal on the same persistent state even if a child drops the env.
if [ ! -e /home/ubuntu/.codex ]; then
    ln -s "$CODEX_HOME" /home/ubuntu/.codex
fi

# Ralph's harnesses keep their logins and model config in $HOME, which is the
# container layer: without this, every container restart logs them out and the
# autostarted Ralph daemon fails its next batch. Same answer as for Codex --
# the state lives under /workspace/_home on the repo's PVC.
#
# persist_home <path under $HOME> <dir on the PVC>: make the home path a
# symlink to the PVC dir. Anything already at the home path (a first boot
# with state on the container layer) is merged in without overwriting what
# the PVC already holds.
persist_home() {
    local link="/home/ubuntu/$1" target="$2"
    mkdir -p "$target"
    chmod 700 "$target"
    if [ -L "$link" ]; then
        [ "$(readlink "$link")" = "$target" ] && return 0
        rm -f "$link"
    elif [ -d "$link" ]; then
        cp -an "$link/." "$target/" 2>/dev/null || true
        rm -rf "$link"
    fi
    mkdir -p "$(dirname "$link")"
    ln -s "$target" "$link"
}
# pi moves its whole ~/.pi/agent (auth, models.json, settings, sessions) with
# PI_CODING_AGENT_DIR, set on the pod; the link covers anything that drops it.
persist_home .pi/agent "$PI_CODING_AGENT_DIR"
# herdr's config dir also holds its sockets and named sessions, its state dir
# the layout it restores (and agents it resumes) after a restart, and ~/.herdr
# its default worktrees. The first-run onboarding is skipped once, in a config
# that is the user's from then on.
if [ "$HERDR_SERVER" = "true" ]; then
    persist_home .config/herdr      /workspace/_home/herdr/config
    persist_home .local/state/herdr /workspace/_home/herdr/state
    persist_home .herdr             /workspace/_home/herdr/home
    if [ ! -e /workspace/_home/herdr/config/config.toml ]; then
        echo 'onboarding = false' > /workspace/_home/herdr/config/config.toml
    fi
fi
# herdr-core keeps its record of terminals (and what to restore) in its state
# dir, and config.toml and templates in its config dir. Its socket and lock
# resolve from the same paths, so every client agrees with the supervised core.
if [ "$HERDR_CORE_SERVER" = "true" ]; then
    persist_home .local/state/herdr-core /workspace/_home/herdr-core/state
    persist_home .config/herdr-core      /workspace/_home/herdr-core/config
fi
# The user's gh login and SSH keys; ~/.gitconfig is a file, linked by git-sync.sh.
if [ "$GIT_SYNC" = "true" ]; then
    persist_home .config/gh /workspace/_home/git/gh
    persist_home .ssh       /workspace/_home/git/ssh
fi
if [ ! -e "$CLAUDE_CONFIG_TARGET" ]; then
    if [ -f "$CLAUDE_CONFIG_FILE" ] && [ ! -L "$CLAUDE_CONFIG_FILE" ]; then
        mv "$CLAUDE_CONFIG_FILE" "$CLAUDE_CONFIG_TARGET"
    else
        echo '{}' > "$CLAUDE_CONFIG_TARGET"
    fi
fi
if [ ! -L "$CLAUDE_CONFIG_FILE" ]; then
    rm -f "$CLAUDE_CONFIG_FILE"
    ln -s "$CLAUDE_CONFIG_TARGET" "$CLAUDE_CONFIG_FILE"
fi

# ----------------------------------------------------- claude config from S3
# The PVC's ~/.claude is per-repo, so a brand-new repo starts with an empty
# config. Pull the shared, curated config (auth, settings, skills, plugins)
# before anything tries to run claude.
stage syncing-config
# Without token sync, the shared login is not pulled either: a pod that holds
# it and renews it without publishing kills everyone else's copy (see the mode
# block). Settings, skills and plugins still come down, read-only keys or not.
PULL_ARGS=()
if [ "$WORKSPACE_MODE" = "agent" ] && [ "$WORKSPACE_TOKEN_SYNC" = "0" ]; then
    PULL_ARGS+=(--no-token)
fi
if [ -n "${S3_ENDPOINT:-}" ]; then
    berth-config-sync claude pull "${PULL_ARGS[@]}" || echo "[entrypoint] WARN: config pull failed, continuing"
else
    echo "[entrypoint] S3_ENDPOINT unset; skipping config sync"
fi

if [ "$GIT_SYNC" = "true" ]; then
    /home/ubuntu/bootstrap/git-sync.sh
fi

# Skills that ship in the image (workspace/skills/), describing this pod: after
# the pull so the image's copy wins, before the links so Codex and pi see them.
/home/ubuntu/bootstrap/install-image-skills.sh

# Skills are synced into Claude's native directory. Codex and pi have their own
# discovery paths, so expose the same files there rather than maintaining a
# second copy.
/home/ubuntu/bootstrap/link-shared-skills.sh \
    || echo "[entrypoint] WARN: shared skills could not be linked for Codex or pi"

# herdr's integrations and its skill, for every agent that can run in a pane.
# After the pull, which rewrites settings.json, and after the links above,
# through which Codex and pi see the skill.
if [ "$HERDR_SERVER" = "true" ]; then
    /home/ubuntu/bootstrap/herdr-agents.sh
fi

# The pull is the only thing that can supply credentials, so an empty config
# here means claude will start at a login prompt. Say so in the log rather than
# leaving it to be discovered inside the terminal. A credential in the
# environment (API key, or a `claude setup-token` token) needs no file.
if [ -z "${ANTHROPIC_API_KEY:-}${CLAUDE_CODE_OAUTH_TOKEN:-}" ] \
    && [ ! -s /home/ubuntu/.claude/.credentials.json ]; then
    echo "[entrypoint] WARN: no ~/.claude/.credentials.json after sync; claude will not be logged in"
fi

# ----------------------------------------------------------------- the repo
if [ "$WORKSPACE_MODE" = "editor" ]; then
    # Clones are the user's, made from the editor's terminal; the volume root
    # is what code-server opens and what claude is trusted in.
    echo /workspace > "$STATE_DIR/dir"
else
    stage cloning
    /home/ubuntu/bootstrap/clone.sh || fail "git clone failed -- see logs"
fi
export WORKSPACE_DIR="$(cat "$STATE_DIR/dir")"

node /home/ubuntu/bootstrap/seed-claude-config.js || fail "could not seed claude config"

# ------------------------------------------------------------------ postgres
# PGDATA is on the container layer, not the PVC: every pod start gets a fresh,
# empty scratch database.
export PGDATA="/home/ubuntu/pgdata"
PG_BIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)"
if [ -n "$PG_BIN" ] && [ ! -s "$PGDATA/PG_VERSION" ]; then
    mkdir -p "$PGDATA"
    chmod 700 "$PGDATA"
    echo 'postgres' > /tmp/pgpw
    "$PG_BIN/initdb" -D "$PGDATA" -U postgres \
        --auth-local=trust --auth-host=scram-sha-256 --pwfile=/tmp/pgpw \
        || echo "[entrypoint] WARN: postgres initdb failed"
    rm -f /tmp/pgpw
fi
if [ -s "$PGDATA/PG_VERSION" ]; then
    # /var/run/postgresql is owned by the distro postgres user and cannot be
    # chowned in-container, so the socket dir is pinned to PGDATA.
    echo "unix_socket_directories = '$PGDATA'" > "$PGDATA/postgresql.auto.conf"
fi

# --------------------------------------------------------------------- gpu
# A pod given a GPU render node (a device plugin's /dev/dri/renderD*) gets it
# as root:render 0660, with the host's render GID, which differs between hosts.
# Joining that group would not help: sudo and supervisord reset the groups. So
# open the node up instead. It is the container's own, on its /dev; one bind
# mounted from the host is on another filesystem, and is left alone.
DRI_DIR="${DRI_DIR:-/dev/dri}"
for node in "$DRI_DIR"/renderD*; do
    [ -e "$node" ] || continue
    if [ -r "$node" ] && [ -w "$node" ]; then
        echo "[entrypoint] GPU render node $node is usable"
    elif [ "$(stat -c %d "$node")" != "$(stat -c %d "$(dirname "$DRI_DIR")")" ]; then
        echo "[entrypoint] WARN: $node is mounted from the host; leaving its permissions, so no GPU"
    elif sudo -n chmod 666 "$node"; then
        echo "[entrypoint] GPU render node $node opened to this user"
    else
        echo "[entrypoint] WARN: could not open $node; browsers will render in software"
    fi
done

# -------------------------------------------------------------- claude code
# Its postinstall places the real binary, so npm 11 must be told to run it.
CLAUDE_CODE_VERSION="${CLAUDE_CODE_VERSION:-latest}"
if command -v npm >/dev/null 2>&1; then
    CURRENT_VERSION="$(claude --version 2>/dev/null | awk '{print $1}' || true)"
    if [ "$CLAUDE_CODE_VERSION" = "latest" ] || [ "$CURRENT_VERSION" != "$CLAUDE_CODE_VERSION" ]; then
        npm install -g --allow-scripts=@anthropic-ai/claude-code "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
            || echo "[entrypoint] WARN: claude-code install failed, keeping ${CURRENT_VERSION:-unknown}"
    fi
fi

# -------------------------------------------------------------------- codex
# CODEX_VERSION is an npm version, range or tag, default `latest`. codexapp
# (pinned in the image) spawns this `codex` as its app-server, so this runs
# before supervisord. Resolved first, and installed only when it differs: the
# platform binary is large. No install scripts. A registry that fails or hangs
# only warns and keeps the image's codex.
CODEX_VERSION="${CODEX_VERSION:-latest}"
codex_version() {
    node -p "require('$(npm root -g)/@openai/codex/package.json').version" 2>/dev/null
}
if command -v npm >/dev/null 2>&1; then
    CURRENT_VERSION="$(codex_version || true)"
    if [[ "$CODEX_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+].*)?$ ]]; then
        CODEX_TARGET="$CODEX_VERSION"
    else
        CODEX_TARGET="$(timeout 30 npm view "@openai/codex@${CODEX_VERSION}" version 2>/dev/null \
            | tail -1 | sed -E "s/^.*'(.*)'$/\\1/" || true)"
    fi
    if [ -z "$CODEX_TARGET" ]; then
        echo "[entrypoint] WARN: could not resolve @openai/codex@${CODEX_VERSION}; keeping ${CURRENT_VERSION:-unknown}"
    elif [ "$CURRENT_VERSION" != "$CODEX_TARGET" ]; then
        if timeout 180 npm install -g "@openai/codex@${CODEX_TARGET}" >/dev/null; then
            echo "[entrypoint] codex ${CURRENT_VERSION:-none} -> $(codex_version || echo '?')"
        else
            echo "[entrypoint] WARN: codex install failed, keeping ${CURRENT_VERSION:-unknown}"
        fi
    fi
fi

# ----------------------------------------------------------------------- pi
# Ralph's harness. PI_VERSION is an npm range or version, default `1`:
# Ralph accepts only pi >=1.1.0 <2, so `latest` would let pi 2 break it. Read
# from package.json, which is stable where `pi --version`'s output may not be.
# Two of its dependencies carry install scripts (@google/genai, protobufjs).
PI_VERSION="${PI_VERSION:-1}"
if command -v npm >/dev/null 2>&1; then
    CURRENT_VERSION="$(node -p "require('$(npm root -g)/@earendil-works/pi-coding-agent/package.json').version" 2>/dev/null || true)"
    if [ "$CURRENT_VERSION" != "$PI_VERSION" ]; then
        npm install -g --allow-scripts=@google/genai,protobufjs \
            "@earendil-works/pi-coding-agent@${PI_VERSION}" >/dev/null \
            || echo "[entrypoint] WARN: pi install failed, keeping ${CURRENT_VERSION:-unknown}"
    fi
fi

# -------------------------------------------------------------------- ralph
# Opt-in, and from a private registry: a failure here warns and keeps whatever
# the image shipped, never fails the bootstrap. The timeout stops an
# unresponsive registry holding the workspace at "starting Claude…".
ralph_version() {
    node -p "require('$(npm root -g)/@edkief/ralph/package.json').version" 2>/dev/null
}
case "${RALPH_ENABLE:-}" in
    1|true|yes|on)
        RALPH_BEFORE="$(ralph_version || true)"
        if timeout 120 npm install -g --fetch-retries=1 @edkief/ralph@latest >/dev/null; then
            echo "[entrypoint] ralph $(ralph_version || echo '?') installed"
        else
            echo "[entrypoint] WARN: could not install @edkief/ralph@latest; keeping ${RALPH_BEFORE:-no ralph}"
        fi
        ;;
esac

if command -v claude >/dev/null 2>&1; then
    claude mcp get playwright >/dev/null 2>&1 \
        || claude mcp add playwright --scope user -- \
             npx -y @playwright/mcp@latest --headless --browser chromium >/dev/null 2>&1 \
        || echo "[entrypoint] WARN: could not register playwright MCP server"
fi

# --------------------------------------------------------- the claude session
# Created here rather than by the API (as the old single-pod design did), so the
# session exists whether or not a browser is attached. ttyd then attaches to it.
# The editor has none: claude there is whatever the user runs in its terminal.
# Nor has an agent pod: its runner, under supervisord, is the session host.
stage starting
if [ "$WORKSPACE_MODE" = "workspace" ]; then
    SESSION_NAME="${CLAUDE_SESSION_NAME:-workspace}"
    byobu new-session -d -s claude -c "$WORKSPACE_DIR" 2>/dev/null \
        || echo "[entrypoint] WARN: byobu session already exists"
    byobu send-keys -t claude \
        "claude remote --name '${SESSION_NAME}' --spawn=same-dir" Enter
fi

echo "[entrypoint] bootstrap complete; handing off to supervisord"
exec sudo -E /usr/bin/supervisord -n -c /etc/supervisor/supervisord.conf
