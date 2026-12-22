# Berth

Browser-accessible Claude Code and Codex development environments on Kubernetes.
Claude workspaces plug directly into Claude Remote; Codex is available through
an authenticated, per-workspace web client backed by `codex app-server`.

A small **dashboard** app lets you browse your GitHub repos, pick a branch, and
launch a workspace. Each workspace is **its own Kubernetes pod** with a web
terminal ([ttyd](https://github.com/tsl0922/ttyd)), Codex UI, a file browser
([filebrowser](https://github.com/filebrowser/filebrowser), as a sidecar), a
persistent per-repo volume, and a scratch Postgres. The dashboard proxies every
browser interface directly to that pod. Workspaces also ship the `gh` CLI and a
Playwright MCP server for browser automation from inside a session.

## How it works

```
Browser
  │  https://berth.example.com   (one host, one cert, one auth middleware)
  ▼
┌─────────────────────────────────────────┐
│ berth-dashboard                         │
│   /welcome      Berth landing page      │
│   /api/*        session + storage API   │──── Kubernetes API
│   /terminal/<id> mobile terminal shell  │
│   /tty/<id>/*   reverse proxy (HTTP+WS) │────┐
│   /codex/<id>/* reverse proxy (HTTP+WS) │────┤
│   /files/<id>/* reverse proxy (HTTP)    │────┤
│   /code/<id>/*  reverse proxy (opt-in)  │────┤
│   /config-tty/  shared-config shell     │    │
└─────────────────────────────────────────┘    ▼
                        ┌──────────────────────────────────────┐
                        │ berth-workspace pod (one per repo)   │
                        │   ttyd → byobu → claude remote       │
                        │   codexapp → codex app-server        │
                        │   code-server (opt-in VS Code)       │
                        │   agent (health/disk), postgres      │
                        │   /workspace ← per-repo PVC          │
                        │   files sidecar: filebrowser → PVC   │
                        └──────────────────────────────────────┘
```

The dashboard creates Kubernetes objects rather than shelling out. One workspace
can no longer exhaust the memory of every other one — the motivation for this
design.

## Repository layout

```
.
├── dashboard/          # control plane + UI (slim image)
│   ├── Dockerfile  server.js  prune-pvcs.js
│   ├── lib/        k8s client, pod template, proxy, metrics, validation
│   ├── public/     dashboard, landing page, and mobile terminal shell
│   └── test/       pure-function tests (no cluster required)
├── workspace/          # the dev environment (fat image)
│   ├── Dockerfile  entrypoint.sh  supervisord.conf  agent.js
│   └── bootstrap/  clone.sh, seed-claude-config.js
├── shared/berth-config-sync/    # S3 config sync CLI, used by both images
├── k8s/                # manifests
├── docs/codex-migration.md      # the assessment behind the Codex UI, kept as background
└── docker-push.sh
```

## Prerequisites

- Docker, `kubectl`
- A Kubernetes cluster with:
  - [Traefik](https://traefik.io/) ingress controller
  - [cert-manager](https://cert-manager.io/) with a `letsencrypt-production` ClusterIssuer
  - An auth-proxy middleware configured as a Traefik CRD
  - A `ReadWriteOnce` StorageClass (default here: `truenas-iscsi-ssd`)
  - Optionally [metrics-server](https://github.com/kubernetes-sigs/metrics-server)
    — the UI degrades gracefully without it
- An S3-compatible bucket for the shared Claude config
- A GitHub SSH key and Personal Access Token

## Installation

### 1. Namespace and secrets

The manifests deploy into the `berth` namespace.

```bash
kubectl create namespace berth
cp k8s/secrets.example.yaml k8s/secrets.yaml   # gitignored
```

Fill in the GitHub key/PAT and both sets of S3 credentials, then apply. Or
create them directly:

```bash
kubectl create secret generic github-ssh-key -n berth \
  --from-file=id_rsa=$HOME/.ssh/id_rsa \
  --from-literal=github_token=ghp_yourtoken

kubectl create secret generic claude-config-s3-rw -n berth \
  --from-literal=S3_ENDPOINT=https://s3.example.com \
  --from-literal=S3_BUCKET=claude-config \
  --from-literal=S3_ACCESS_KEY_ID=... \
  --from-literal=S3_SECRET_ACCESS_KEY=...
# ...and claude-config-s3-ro with a read-only key.
```

Both S3 users are created up front so `CONFIG_PUSH_POLICY` can be changed later
without new cluster objects.

### 2. Build and push

Pushing to a branch builds both images through the cluster's Tekton pipeline —
see `.k8s-build.yaml`. For local or out-of-band builds:

```bash
./docker-push.sh                       # both images
./docker-push.sh dashboard             # just one
```

Both paths produce the same references, following the cluster convention
`<registry>/<repo>/<name>`:

| Image | Reference |
|---|---|
| Dashboard | `registry.kieffer.me/berth/dashboard` |
| Workspace | `registry.kieffer.me/berth/workspace` |

Each is tagged `git-<sha>` and `<branch>-<sha>`; `latest` is added only from the
default branch. Override with `REGISTRY=...` / `REPO_NAME=...`.

### 3. Adjust the manifests

| Field | Default | Where |
|---|---|---|
| Ingress host / TLS host | `berth.kieffer.me` | `k8s/dashboard.yaml` |
| Auth middleware | `authz-proxy-authz-reverse-proxy@kubernetescrd` | `k8s/dashboard.yaml` |
| `WORKSPACE_STORAGE_CLASS` | `truenas-iscsi-ssd` | dashboard env |
| `WORKSPACE_IMAGE` | `registry.kieffer.me/berth/workspace:latest` | dashboard env |
| `REPO_NAME` | `berth` | `docker-push.sh` (must match the repo name) |
| `K8S_NAMESPACE` | `berth` | `docker-push.sh --rollout` target |
| `DEFAULT_BRANCH` | `main` | branch that may tag `:latest` |
| `MAX_WORKSPACES` | `4` | dashboard env |
| `FILES_ENABLE` | `1` | dashboard env (filebrowser sidecar) |
| `FILES_IMAGE` | `filebrowser/filebrowser:v2.63.23` | dashboard env |
| `CODE_ENABLE` | `0` | dashboard env (browser VS Code; port 7686 in `k8s/networkpolicy.yaml`) |
| Editor host / TLS host | `code.kieffer.me` | `k8s/editor.yaml` |
| `EDITOR_URL` | `https://code.kieffer.me` | dashboard env (header link; empty hides it) |

### 4. Deploy

```bash
kubectl apply -f k8s/dashboard.yaml \
               -f k8s/networkpolicy.yaml \
               -f k8s/cleanup-cronjob.yaml
kubectl apply -f k8s/editor.yaml      # optional: the standalone editor (after networkpolicy.yaml)
kubectl apply -f k8s/kube-access.yaml # optional: approved kubectl access for workspaces and the editor (see AGENTS.md)
```

`k8s/dashboard.yaml` also creates the cluster-scoped `berth-workspace`
PriorityClass, which scopes the workspace quota, so applying it needs rights
to create one.

Verify RBAC before anything else — a missing Role is the most common first
failure (the UI will tell you, but this is faster):

```bash
kubectl auth can-i create pods -n berth \
  --as=system:serviceaccount:berth:berth-dashboard
```

### 5. Seed the shared Claude config

Open `/config-tty/` from the dashboard, run `claude` and log in, then:

```bash
berth-config-sync claude push
```

Every workspace created afterwards inherits that config on first boot.
Skills remain stored once under `~/.claude/skills`; workspace bootstrap links
`$CODEX_HOME/skills` and `$PI_CODING_AGENT_DIR/skills` to that directory so
Claude Code, Codex and pi discover the same S3-synced skills. Existing
Codex-only or pi-only skills are migrated into the
shared directory on the first restart, without replacing same-named synced
skills.

The bucket and keys need to exist in Garage first:

```bash
garage bucket create claude-config
garage key create claude-config-rw
garage key create claude-config-ro
garage bucket allow --read --write claude-config --key claude-config-rw
garage bucket allow --read        claude-config --key claude-config-ro
```

`S3_REGION` must match Garage's configured `s3_region` (default `garage` here):
it is part of the SigV4 credential scope, so a mismatch surfaces as a signature
error rather than an obvious misconfiguration.

To encrypt what is stored, add `S3_ENCRYPTION_KEY` (`openssl rand -base64 32`) to
the S3 Secrets before the first push, and set `S3_ENCRYPTION_REQUIRED=1` on the
pods so a missing key can never mean plain text. **Losing the key loses the
data**: keep a copy outside the cluster. To change it, or to encrypt a bucket
already in use:

```bash
(umask 077; openssl rand -base64 32 > /tmp/new.key)
berth-config-sync rekey --new-key-file /tmp/new.key
# then put the new key in the Secrets and restart the pods that use the bucket
```

Outside a pod, set its `S3_*` values and add `--current-key-file old.key`.

## Using it

- **Start a session** — pick a repo and branch, press *Start Session*. The card
  shows `starting` with live progress, then `running`.
- **Open Codex** — press *Codex* on a running workspace. The first use of each
  repo volume may require a Codex login; its state persists under
  `/workspace/_home/codex` when the pod is replaced.
- **Open Claude/terminal** — press *Terminal*, or attach through Claude Remote
  as before. Codex and Claude run alongside each other in the same checkout.
- **Files** — browse, upload, download (incl. zipped folders) and edit
  anything on the repo's volume: every branch checkout and `_home/`. It runs in
  its own container, so it stays up when the workspace is OOMKilled. Files
  outside the volume (`~`, `/tmp`) are not visible.
- **VS Code** — with `CODE_ENABLE=1` on the dashboard, a browser VS Code
  (code-server) on the workspace checkout, in the same container as the agents:
  their edits show up live, and its terminal has the same tools and
  credentials. Settings and extensions persist per repo under
  `/workspace/_home/code-server`. Off by default; affects workspaces started
  afterwards.
- **Editor** — the header link (with `EDITOR_URL` set) opens the standalone
  editor at `code.kieffer.me`: one always-on VS Code with its own volume, for
  any repo. Clone or `gh pr checkout` from its terminal; settings, extensions
  and clones persist. The dot shows whether it is up. It is managed with
  `kubectl` (`k8s/editor.yaml`), not from the dashboard. With `HERDR_ENABLE`
  (on in the manifest) it also runs a background [herdr](https://github.com/herdrdev/herdr)
  server: type `herdr` in a terminal, start agents in its panes, and they keep
  working after the tab closes. Claude, Codex and pi agents there can find and
  message each other: ask one to use herdr. The header's **herdr** link opens that same
  session from the dashboard, in the terminal page with the key drawer, so
  herdr's `Ctrl+B` works from a phone. `k8s/networkpolicy.yaml` lets only the
  ingress controller reach its VS Code and only the dashboard its terminal.
  With `SSH_ENABLE=1` and an `authorized_keys` Secret mounted, the editor also
  runs an sshd (port 2222, keys only) whose logins land in that herdr session,
  for a native phone client such as Termius or Blink; `scp`/`rsync`/sftp work
  too. Exposing the port is up to your cluster manifests.
  To restart the editor, run `berth-restart` in any of its terminals (`--yes`
  skips the question): no `kubectl` needed, and `/workspace` is kept.
  For an editor that belongs to somebody else, `GIT_SYNC_ENABLE=1` replaces your
  GitHub key, token and commit identity with theirs: they run `berth-git setup`
  once (GitHub login, name, email, optional SSH key) and `berth-git push` after
  later changes. Give each user their own S3 bucket and an encryption key
  (below).
- **kubectl** — workspaces have no cluster access by default. With kube access
  set up (`k8s/kube-access.yaml`, the `berth-kube-access` Secret, and a
  PrivilegedIntent per level in authz-proxy), `berth-kube <level>` in a
  workspace asks authz-proxy to have you approve it (push, the pending-approvals
  panel with the printed match code, or a passkey link). On approval the
  workspace gets a 10–30 minute token, bound to its pod, in `~/.kube/config`;
  the card shows it while it lasts. The levels are `view` (read-only), `ops`
  (plus restarting and scaling workloads, and deleting pods and Jobs), `exec` (plus exec and port-forward,
  except in protected namespaces, which `berth-kube status` lists) and `admin`
  (`cluster-admin`). Review the protected namespaces in `k8s/kube-access.yaml`
  for your cluster. `kubectl`,
  `helm` and `k9s` are in the image.
- **Open Claude** appears once the workspace's Claude Remote session has
  actually printed a `claude.ai/code` link in its pane — the card links straight
  to that live session instead of just the terminal.
- **Already running?** Storage is per repo and only one pod may hold it, so
  starting a second session for the same repo returns a conflict and the UI
  offers **Open Codex**, **Open terminal**, or **Replace**.
- **Terminate** stops the pod but **keeps the storage**, so the next session on
  that repo starts warm. Storage is reclaimed by the nightly prune (30 days) or
  explicitly from the *Workspace Storage* card.
- **`degraded`** with a `restarted N× (OOMKilled)` chip means that workspace hit
  its memory limit and restarted — on its own, without touching anything else.

## Local development

```bash
cd dashboard
npm install
npm test                        # pure-function tests, no cluster
NAMESPACE=berth node server.js    # runs against your kubeconfig
```

Every setting is documented in `dashboard/.env.example` (and
`workspace/.env.example` for the pod contract). Nothing loads them
automatically — there is no `dotenv` dependency — but they work as a shell
source, and tests assert they stay in step with the code:

```bash
cp dashboard/.env.example dashboard/.env     # .env is gitignored
set -a; . ./dashboard/.env; set +a
node dashboard/server.js
```

Unlike the previous version (which needed tmux and a live byobu), the dashboard
runs anywhere a kubeconfig does. The UI is served at `http://localhost:3000`.

## Further reading

`AGENTS.md` covers the design in depth: the workspace-key abstraction and how to
switch to per-branch storage, the config allowlist and merge rules, the RBAC
omissions and why, and the constraints around RWO volumes and bare Pods.
