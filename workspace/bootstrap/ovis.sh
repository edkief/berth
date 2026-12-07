#!/usr/bin/env bash
# Ovis for the standalone editor (OVIS_ENABLE), run by supervisord's
# [program:ovis] as ubuntu. entrypoint.sh decides whether it runs at all
# (editor mode, OVIS_ENABLE, the herdr server, a non-empty token file): see
# OVIS_SERVER there.
#
# Ovis is a browser/PWA frontend on the herdr server: the same session as the
# dashboard's /terminal/editor/, VS Code's `herdr` and SSH. It has no base-path
# option, so it is served at its own host (k8s/editor.yaml), behind the
# authz-proxy plus a Traefik middleware that injects this token. Ovis demands
# a token behind any proxy: without one, every visitor the proxy lets through
# would count as this computer.
#
# The token is read here, from the mounted Secret, into this process's env
# only -- never the pod's, where every herdr pane would inherit it.
#
# OVIS_DRY_RUN=1 prints the settings (token redacted) instead of exec'ing (tests).
set -euo pipefail

TOKEN_FILE="${OVIS_TOKEN_FILE:-/run/secrets/ovis-token/token}"
OVIS_HOME="${OVIS_HOME:-/opt/ovis}"

if [ ! -s "$TOKEN_FILE" ]; then
    # entrypoint.sh checked this already; the Secret went away since. Exit 0:
    # a clean EXITED, not a restart loop over a start that cannot succeed.
    echo "[ovis] $TOKEN_FILE is missing or empty; not starting" >&2
    exit 0
fi
OVIS_TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
export OVIS_TOKEN

PORT="${OVIS_PORT:-7317}"
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    echo "[ovis] OVIS_PORT=$PORT is not a port; using 7317" >&2
    PORT=7317
fi

# The pod IP, not loopback: Traefik reaches it there (NetworkPolicy admits
# nothing else). Every setting Ovis would otherwise pick for itself is pinned:
# herdr's socket (on the PVC, through ~/.config/herdr), state on the PVC, no
# in-app updates (the binary is root-owned and pinned in the image).
export HOST=0.0.0.0
export PORT
export OVIS_RUNTIME=herdr
export HERDR_SOCKET="${HERDR_SOCKET:-$HOME/.config/herdr/herdr.sock}"
export OVIS_STATE_DIR="${OVIS_STATE_DIR:-/workspace/_home/ovis}"
export OVIS_PTY_SIDECAR_BIN="$OVIS_HOME/ovis-pty-sidecar"
export OVIS_AUTO_UPDATE=0
export OVIS_TELEMETRY="${OVIS_TELEMETRY:-0}"

mkdir -p "$OVIS_STATE_DIR"

if [ "${OVIS_DRY_RUN:-}" = "1" ]; then
    for name in HOST PORT OVIS_RUNTIME HERDR_SOCKET OVIS_STATE_DIR OVIS_PTY_SIDECAR_BIN OVIS_AUTO_UPDATE OVIS_TELEMETRY; do
        echo "$name=${!name}"
    done
    echo "OVIS_TOKEN=${OVIS_TOKEN:+set}"
    exit 0
fi

exec "$OVIS_HOME/ovis-server" serve
