#!/usr/bin/env bash
# The editor user's own git credentials (GIT_SYNC_ENABLE), run by entrypoint.sh
# once ~/.ssh and ~/.config/gh are linked to the volume. They set them up with
# `berth-git setup`; S3 is the copy that outlives the volume.
#
# Nothing here may fail the boot: the editor must come up for the user to fix
# their credentials in it.
GIT_SYNC_DIR="${GIT_SYNC_DIR:-/workspace/_home/git}"
BOOTSTRAP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
warn() { echo "[git-sync] WARN: $*" >&2; }
# No tight umask here: it would reach /etc/gitconfig through sudo and make it
# unreadable to the user. The chmod below covers the volume.
mkdir -p "$GIT_SYNC_DIR"

# ~/.gitconfig in the image names the image's owner: replaced, never merged.
# git and gh write through the link.
ln -sfn "$GIT_SYNC_DIR/gitconfig" "$HOME/.gitconfig"

# fsGroup can widen modes when the volume is attached, and ssh refuses a key or
# config that others can read or write.
chmod -R go-rwx "$GIT_SYNC_DIR" || warn "could not reset modes in $GIT_SYNC_DIR"

# System scope, so neither ends up in the user's synced file:
# - no identity, no commit: git would otherwise invent one from the hostname.
# - git over HTTPS uses the gh login, including one restored from S3.
sudo git config --system user.useConfigOnly true \
    || warn "could not set user.useConfigOnly"
for host in github.com gist.github.com; do
    sudo git config --system --replace-all "credential.https://$host.helper" '!gh auth git-credential' \
        || warn "could not set the credential helper for $host"
done

# GitHub's published host keys (https://api.github.com/meta), so the first
# `git clone git@github.com:…` neither prompts nor trusts whoever answers.
sudo install -m 644 "$BOOTSTRAP_DIR/github_known_hosts" /etc/ssh/ssh_known_hosts \
    || warn "could not install github.com's host keys"

if [ -n "${S3_ENDPOINT:-}" ]; then
    # Exit 3: local changes were never pushed. They are kept.
    berth-config-sync git pull || warn "git credentials not pulled; using what is on the volume"
else
    warn "S3_ENDPOINT unset; git credentials stay on this volume only"
fi
[ -s "$GIT_SYNC_DIR/gitconfig" ] || echo "[git-sync] no git identity yet: run 'berth-git setup' in a terminal"
exit 0
