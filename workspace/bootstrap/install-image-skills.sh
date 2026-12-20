#!/bin/bash
# Install the skills that ship in the image (workspace/skills/ in the repo,
# BERTH_IMAGE_SKILLS_DIR here) into Claude's skills directory, which Codex's
# and pi's link to (link-shared-skills.sh). Every boot, after the config pull,
# so the copy always matches the image. They describe this pod, not the user,
# so they are machine-local: berth-config-sync never pushes them (MACHINE_LOCAL),
# which makes their names reserved. Each is copied aside and swapped in, so a
# failure keeps the previous copy. Never fatal.
set -uo pipefail

src_root="${BERTH_IMAGE_SKILLS_DIR:-/opt/berth/skills}"
dst_root="${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/skills"
[ -d "$src_root" ] || exit 0
mkdir -p "$dst_root" || { echo "[entrypoint] WARN: no skills directory for image skills" >&2; exit 0; }

for src in "$src_root"/*/; do
    [ -f "$src/SKILL.md" ] || continue
    name="$(basename "$src")"
    dst="$dst_root/$name"
    tmp="$dst_root/.$name.tmp"
    rm -rf "$tmp"
    if cp -R "$src" "$tmp"; then
        rm -rf "$dst" && mv "$tmp" "$dst" \
            || echo "[entrypoint] WARN: image skill $name not installed" >&2
    else
        rm -rf "$tmp"
        echo "[entrypoint] WARN: image skill $name not installed" >&2
    fi
done
exit 0
