FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
# Kubelet/CRI does not derive HOME from the image's USER the way `docker run`
# does, so without this the entrypoint (and the tmux server it starts, and
# therefore claude) can run with HOME unset. supervisord pins HOME for its
# own children; nothing pinned it for the bootstrap.
ENV HOME=/home/ubuntu
ENV NVM_DIR=/home/ubuntu/.nvm
ENV RUSTUP_HOME=/home/ubuntu/.rustup
ENV CARGO_HOME=/home/ubuntu/.cargo
ENV PATH="/home/ubuntu/.cargo/bin:${PATH}"

# openssh-server (and rsync, for rsync over it) is for the standalone editor's
# opt-in sshd (SSH_ENABLE, see bootstrap/sshd.sh). Its postinst generates host
# keys that every container of this image would share, so they are deleted in
# this same layer; the editor generates its own on its PVC.
RUN apt-get update && apt-get install -y \
    curl htop \
    git \
    build-essential \
    pkg-config \
    libssl-dev \
    ca-certificates \
    sudo \
    vim \
    byobu \
    supervisor \
    openssh-client \
    openssh-server \
    rsync \
    unzip \
    jq \
    python3 python3-venv \
    openjdk-21-jdk  \
    postgresql postgresql-contrib \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/ssh/ssh_host_*

RUN curl -Lo /tmp/gradle.zip https://services.gradle.org/distributions/gradle-9.9.4-bin.zip \
    && mkdir -p /opt/gradle \
    && unzip /tmp/gradle.zip -d /opt/gradle \
    && rm /tmp/gradle.zip \
    && ln -s /opt/gradle/gradle-9.9.4/bin/gradle /usr/local/bin/gradle

RUN curl -Lo /usr/local/bin/ttyd https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.x86_64 \
    && chmod +x /usr/local/bin/ttyd

# GitHub CLI (gh) from the official apt repo
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y gh \
    && rm -rf /var/lib/apt/lists/*

# code-server (browser VS Code), opt-in per dashboard via CODE_ENABLE. The
# release tarball is self-contained (it bundles its own node), so it neither
# depends on nor disturbs the nvm toolchain below. Pinned: bump deliberately.
ARG CODE_SERVER_VERSION=4.151.0
RUN curl -fsSL -o /tmp/code-server.tar.gz \
        "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-amd64.tar.gz" \
    && mkdir -p /opt/code-server \
    && tar -xzf /tmp/code-server.tar.gz -C /opt/code-server --strip-components=1 \
    && rm /tmp/code-server.tar.gz \
    && ln -s /opt/code-server/bin/code-server /usr/local/bin/code-server

# herdr (agent multiplexer), the standalone editor's only, behind HERDR_ENABLE:
# a single static binary. Pinned: bump deliberately.
ARG HERDR_VERSION=0.9.5
RUN curl -fsSL -o /usr/local/bin/herdr \
        "https://github.com/herdrdev/herdr/releases/download/v${HERDR_VERSION}/herdr-linux-x86_64" \
    && chmod +x /usr/local/bin/herdr

# herdr-core (`hc`), the editor's only, behind HERDR_CORE_ENABLE: the terminal
# runtime the herdr app reaches over SSH (`herdr-core connect`). Not a GitHub
# release: releases.herdr.dev serves a per-target tarball whose sha256 is in
# /core/<version>/manifest.json, checked here. Pinned: bump both together.
# `hc` is the name its docs and app use.
ARG HERDR_CORE_VERSION=0.1.23
ARG HERDR_CORE_SHA256=c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d
RUN curl -fsSL -o /tmp/herdr-core.tar.gz \
        "https://releases.herdr.dev/core/${HERDR_CORE_VERSION}/herdr-core-linux-x86_64.tar.gz" \
    && echo "${HERDR_CORE_SHA256}  /tmp/herdr-core.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/herdr-core.tar.gz --no-same-owner -C /usr/local/bin herdr-core \
    && chmod 755 /usr/local/bin/herdr-core \
    && ln -sf herdr-core /usr/local/bin/hc \
    && rm /tmp/herdr-core.tar.gz

# Cluster tools for approved kubectl access (berth-kube, KUBE_ACCESS_ENABLE):
# present everywhere, but a workspace holds no credential until a request is
# approved through authz-proxy and the dashboard hands it a short-lived token.
# Each is pinned by version and sha256, from its upstream checksum file: bump
# both together.
ARG KUBECTL_VERSION=1.37.4
ARG KUBECTL_SHA256=dbb78632a3ce9f64c5dbe98bf4200d3063ef67f806745cdf95caf0e1497f4ca8
ARG HELM_VERSION=4.3.3
ARG HELM_SHA256=6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656
ARG K9S_VERSION=0.60.0
ARG K9S_SHA256=5a85507b091a02d5891c90c2265d94f3ceb87b37bd9104f463fb919e7d71c53d
RUN curl -fsSL -o /usr/local/bin/kubectl \
        "https://dl.k8s.io/release/v${KUBECTL_VERSION}/bin/linux/amd64/kubectl" \
    && echo "${KUBECTL_SHA256}  /usr/local/bin/kubectl" | sha256sum -c - \
    && chmod 755 /usr/local/bin/kubectl \
    && curl -fsSL -o /tmp/helm.tar.gz "https://get.helm.sh/helm-v${HELM_VERSION}-linux-amd64.tar.gz" \
    && echo "${HELM_SHA256}  /tmp/helm.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/helm.tar.gz --no-same-owner --strip-components=1 -C /usr/local/bin linux-amd64/helm \
    && curl -fsSL -o /tmp/k9s.tar.gz \
        "https://github.com/derailed/k9s/releases/download/v${K9S_VERSION}/k9s_Linux_amd64.tar.gz" \
    && echo "${K9S_SHA256}  /tmp/k9s.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/k9s.tar.gz --no-same-owner -C /usr/local/bin k9s \
    && chmod 755 /usr/local/bin/helm /usr/local/bin/k9s \
    && rm /tmp/helm.tar.gz /tmp/k9s.tar.gz

# Ovis, the editor's only, behind OVIS_ENABLE: a browser/PWA frontend on the
# herdr server (bootstrap/ovis.sh). The release's compiled server (no Bun), its
# built client in dist/ beside it (where `ovis-server serve` looks), and the
# Rust PTY host (OVIS_PTY_SIDECAR_BIN; without it terminals are mirrored).
# Checksums are the release's ovis-server.SHA256SUMS. Pinned: bump all four
# together. Root-owned, so Ovis's in-app updater cannot replace it.
ARG OVIS_VERSION=0.5.18
ARG OVIS_SERVER_SHA256=6644f9692548628d042d32ae3d434ff36b6a6f445d7ab68adfed2f1faee05535
ARG OVIS_DIST_SHA256=4a81804217de6bd80339b9ddf855012fe3c6f3d0ec0acb8b8e98369882bf5bb2
ARG OVIS_PTY_SHA256=0da025484b78d421a4353dfa2207c73ce8556f48935b082cb6b505a6e7edbe31
RUN base="https://github.com/ovis-sh/ovis/releases/download/v${OVIS_VERSION}" \
    && mkdir -p /opt/ovis/dist \
    && curl -fsSL -o /opt/ovis/ovis-server "${base}/ovis-server-linux-x64" \
    && curl -fsSL -o /tmp/ovis-dist.tar.gz "${base}/ovis-dist.tar.gz" \
    && curl -fsSL -o /opt/ovis/ovis-pty-sidecar "${base}/ovis-pty-sidecar-linux-x64" \
    && printf '%s  %s\n' \
        "${OVIS_SERVER_SHA256}" /opt/ovis/ovis-server \
        "${OVIS_DIST_SHA256}" /tmp/ovis-dist.tar.gz \
        "${OVIS_PTY_SHA256}" /opt/ovis/ovis-pty-sidecar \
        | sha256sum -c - \
    && tar -xzf /tmp/ovis-dist.tar.gz --no-same-owner -C /opt/ovis/dist \
    && test -f /opt/ovis/dist/index.html \
    && chmod 755 /opt/ovis/ovis-server /opt/ovis/ovis-pty-sidecar \
    && rm /tmp/ovis-dist.tar.gz

RUN echo "ubuntu ALL=(ALL) NOPASSWD:ALL" >> /etc/sudoers

USER ubuntu

# Keep the browser client and the app-server it drives reproducible. Put these
# args immediately before their use so a version bump does not invalidate the
# expensive OS, Gradle and ttyd layers above it. CODEX_CLI_VERSION is only
# the version an image starts with: entrypoint.sh updates codex at boot to
# CODEX_VERSION (default latest), keeping this one if the registry fails.
ARG CODEX_CLI_VERSION=0.177.1
ARG CODEX_APP_VERSION=0.1.91
# 0.1.87 was republished in place with the --base-path CLI contract. Consume
# this arg in the install layer so builders cannot reuse the pre-republish
# package from Docker's cache.
ARG CODEX_APP_REVISION=2
# npm 11 blocks dependency lifecycle scripts unless explicitly allowed.
# codexapp/node-pty need theirs to select or build the native PTY binding;
# pi (@earendil-works/pi-coding-agent) is Ralph's harness. Ralph accepts
# only pi >=1.1.0 <2, so it is held to the 1.x line here and by PI_VERSION at
# boot; the old @mariozechner/pi-coding-agent stops at 0.73.1 and is rejected.
RUN curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash \
    && test -n "$CODEX_APP_REVISION" \
    && . "$NVM_DIR/nvm.sh" \
    && nvm install 26 \
    && nvm alias default 26 \
    && nvm use default \
    && npm config set @edkief:registry https://npm.kieffer.me/ \
    && npm install -g \
        --allow-scripts=@anthropic-ai/claude-code,@edkief/codexapp,node-pty,@firebase/util,protobufjs,@google/genai \
        pnpm @anthropic-ai/claude-code \
        "@earendil-works/pi-coding-agent@1" \
        "@openai/codex@${CODEX_CLI_VERSION}" \
        "@edkief/codexapp@${CODEX_APP_VERSION}"

# --locked builds wasm-pack against the Cargo.lock it was published with.
# Without it cargo re-resolves every dependency, and binary-install's
# `zip = "^2.1.3"` no longer resolves at all: every zip 2.x is yanked. A
# yanked version pinned by a lockfile still installs.
# The minimal profile plus rustfmt and clippy: the default profile's only other
# component is rust-docs, ~930 MB of offline HTML nobody opens in a pod.
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
        | sh -s -- -y --profile minimal --default-toolchain stable -c rustfmt -c clippy \
    && . "$CARGO_HOME/env" \
    && rustup target add wasm32-unknown-unknown \
    && cargo install --locked wasm-pack

# Symlink nvm-managed binaries into /usr/local/bin so supervisord (no .bashrc)
# and the byobu login shell (which reads .bash_profile, not nvm.sh) can find
# them. `claude` especially: entrypoint.sh types it into the tmux pane, and a
# `claude: command not found` there is invisible until the pod never goes ready.
USER root
RUN . "$NVM_DIR/nvm.sh" \
    && ln -s "$(which node)" /usr/local/bin/node \
    && ln -s "$(which npm)"  /usr/local/bin/npm \
    && ln -s "$(which npx)"  /usr/local/bin/npx \
    && ln -s "$(which pnpm)" /usr/local/bin/pnpm \
    && ln -s "$(which claude)" /usr/local/bin/claude \
    && ln -s "$(which codex)" /usr/local/bin/codex \
    && ln -s "$(which codexapp)" /usr/local/bin/codexapp \
    && ln -s "$(which codexui)" /usr/local/bin/codexui \
    && ln -s "$(which pi)" /usr/local/bin/pi
RUN ln -s /home/ubuntu/.cargo/bin/cargo     /usr/local/bin/cargo \
    && ln -s /home/ubuntu/.cargo/bin/rustc  /usr/local/bin/rustc \
    && ln -s /home/ubuntu/.cargo/bin/rustup /usr/local/bin/rustup \
    && ln -s /home/ubuntu/.cargo/bin/wasm-pack /usr/local/bin/wasm-pack

# Playwright: the CLI/library (as ubuntu) plus the MCP server so Claude can drive
# a browser for testing, and the Chromium browser + its OS deps installed to a
# shared, container-wide path (as root) so every process can find them.
# @playwright/cli (`playwright-cli`) is the same for agents without MCP: Ralph
# has pi check a screen with it, and `ralph doctor` warns when it is missing.
USER ubuntu
RUN . "$NVM_DIR/nvm.sh" \
    && npm install -g playwright @playwright/mcp @playwright/cli
USER root
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# playwright-cli otherwise launches the *branded* Chrome channel, which is not
# installed here; chromium is the browser installed below. It reads the MCP
# server's config variables, and the MCP server is already run with
# --browser chromium, so this changes nothing for it.
ENV PLAYWRIGHT_MCP_BROWSER=chromium
# Browsers are installed through *each* package's own playwright-core, because
# `playwright`, `@playwright/mcp` and `@playwright/cli` pin different revisions
# and each will only launch the one it pinned. Running just the `playwright` CLI
# here left the MCP server with chromium-1234 when its bundled core wanted 1243,
# so every browser_navigate failed with "Executable doesn't exist" long after
# the server itself had started fine. --with-deps once (as root) covers the OS
# packages for all three; the other installs only fetch their browser.
# playwright-cli is linked for the same reason as ralph below: the Ralph daemon
# runs under supervisord, with no nvm on its PATH. playwright-mcp likewise: the
# shared ~/.claude.json launches it by bare name, and Claude Code started from
# code-server or supervisord inherits that nvm-less PATH, so without the link
# the MCP server fails with "Executable not found in $PATH: playwright-mcp".
RUN . "$NVM_DIR/nvm.sh" \
    && apt-get update \
    && playwright install --with-deps chromium \
    && node "$(npm root -g)/@playwright/mcp/node_modules/playwright-core/cli.js" install chromium \
    && node "$(npm root -g)/@playwright/cli/node_modules/playwright-core/cli.js" install chromium \
    && ln -sf "$(which playwright-cli)" /usr/local/bin/playwright-cli \
    && ln -sf "$(which playwright-mcp)" /usr/local/bin/playwright-mcp \
    && rm -rf /var/lib/apt/lists/*

USER ubuntu

# Ralph, the agent loop, from the same private registry as codexapp. Optional:
# an unreachable registry leaves the image without it rather than failing the
# build. The entrypoint installs the latest at boot when RALPH_ENABLE is set,
# which is also what keeps a cached layer from pinning an old version; pass
# RALPH_VERSION to pin one here, or to bust that cache.
ARG RALPH_VERSION=latest
RUN . "$NVM_DIR/nvm.sh" \
    && { npm install -g --fetch-retries=1 "@edkief/ralph@${RALPH_VERSION}" \
         || echo "WARN: @edkief/ralph@${RALPH_VERSION} unavailable; building without ralph"; }
# Linked even when the install failed: it dangles until a boot install fills
# it, and the byobu login shell has no nvm on PATH to find it otherwise.
USER root
RUN . "$NVM_DIR/nvm.sh" \
    && ln -sf "$(dirname "$(which node)")/ralph" /usr/local/bin/ralph
USER ubuntu

# Agent + bootstrap scripts. No API server here any more: session management
# lives in the dashboard image, and this pod only runs one workspace.
COPY --chown=ubuntu:ubuntu workspace/agent.js workspace/kube-access.js /home/ubuntu/agent/
COPY --chown=ubuntu:ubuntu workspace/bootstrap/ /home/ubuntu/bootstrap/
RUN chmod +x /home/ubuntu/bootstrap/*.sh
# Skills about this pod (e.g. its scratch Postgres), installed into ~/.claude/skills
# at boot by bootstrap/install-image-skills.sh. Root-owned: the image is the source.
COPY --chown=root:root workspace/skills/ /opt/berth/skills/

# Bootstrap state (stage markers, checkout path) -- uid-1000 owned, container
# layer only, deliberately not on the PVC.
RUN mkdir -p /home/ubuntu/.workspace-state

# /workspace is the PVC mount point; it needs root to create and uid 1000 to
# use (fsGroup 1000 takes over once the volume is attached).
USER root
RUN mkdir -p /workspace && chown ubuntu:ubuntu /workspace
USER ubuntu

# Pre-select the tmux backend and the ctrl-a escape mode so byobu's first-run
# "Configure Byobu's ctrl-a behavior..." prompt never appears on pod restart.
RUN mkdir -p /home/ubuntu/.byobu \
    && byobu-select-backend tmux \
    && BYOBU_BACKEND=tmux byobu-ctrl-a screen

RUN git config --global user.name "Edouard Kieffer" \
    && git config --global user.email "edkief@users.noreply.github.com"

# A login shell drops the user into the workspace checkout. The old
# ~/.claude-session 10-second-mtime attach hack is gone: ttyd now attaches
# directly to the single named byobu session (see supervisord.conf).
RUN printf '%s\n' \
    'if [ -f "$HOME/.workspace-state/dir" ]; then' \
    '  cd "$(cat "$HOME/.workspace-state/dir")" || true' \
    'fi' \
    >> /home/ubuntu/.bash_profile

USER root

# rclone backs berth-config-sync (single static binary, native S3).
RUN curl -fsSL -o /tmp/rclone.zip https://downloads.rclone.org/rclone-current-linux-amd64.zip \
    && unzip -q -j /tmp/rclone.zip '*/rclone' -d /usr/local/bin \
    && chmod +x /usr/local/bin/rclone \
    && rm -f /tmp/rclone.zip

COPY shared/berth-config-sync/berth-config-sync /usr/local/bin/berth-config-sync
COPY workspace/supervisord.conf /etc/supervisor/conf.d/berth.conf
COPY workspace/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY workspace/bin/berth-kube /usr/local/bin/berth-kube
COPY workspace/bin/berth-restart /usr/local/bin/berth-restart
# The sync CLI picks its group from the name it is called by; claude-config-sync
# is also its former name.
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/berth-config-sync \
        /usr/local/bin/berth-kube /usr/local/bin/berth-restart \
    && ln -s berth-config-sync /usr/local/bin/claude-config-sync \
    && ln -s berth-config-sync /usr/local/bin/berth-git

USER ubuntu
WORKDIR /workspace

# 7681 ttyd, 7682 agent, 7684 Codex UI, 7686 code-server, 4280 Ralph UI (all
# dashboard-only), 5432 Postgres.
EXPOSE 7681 7682 7684 7686 4280 5432

CMD ["/usr/local/bin/entrypoint.sh"]
