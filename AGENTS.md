# Berth

Browser-accessible Claude Code and Codex development environments on
Kubernetes. A small dashboard app manages **one pod per workspace**: pick a
repo and branch, get a web terminal with Claude Remote and a Codex UI attached,
a file browser, a per-repo persistent volume, and a scratch Postgres.

**Berth** is the product's name, and it is the *only* name it goes by:
the dashboard's title, header and the marketing page at `/welcome`
(`dashboard/public/landing.html` + `styles/landing.css`), the Kubernetes
object names (`berth`, `berth-dashboard`, `berth-workspace`, `berth-editor`), the workspace
pod label, the registry image paths, the `berth.kieffer.me/*` annotation keys,
and the `berth-ws-<repo>-<hash>` names `dashboard/lib/naming.js` generates for
every workspace Pod and PVC.

The `claude-*` names that remain are **Claude Code's own config bundle**, not
this product: the `claude-config-s3-rw`/`-ro` secrets, the `claude-config`
bucket, `~/.claude`. Those belong to the thing being synced and must not be
rebranded. The CLI that syncs it is Berth's and carries more than Claude's
config, so it is `berth-config-sync` (#45); `claude-config-sync` survives only
as a symlink to it, for callers outside this repo. Nothing else in the repo should say
`claude-workstation`, `claude-dashboard`, `claude-workspace`, `claude-ws-*` or
`claude.kieffer.me/*` — the pre-split single-pod manifests and their migration
steps were deleted rather than renamed, since a rename would have made them
name an object that never existed.

## Architecture

```
Browser
  │
  ▼  (Traefik ingress, authz-proxy middleware, one host/cert)
┌───────────────────────────────────────────┐
│ berth-dashboard (1 replica)               │
│   /welcome       Berth landing page       │
│   /api/*         session + PVC control    │──── Kubernetes API (namespaced Role)
│   /terminal/<id> mobile terminal shell    │
│   /tty/<id>/*    HTTP+WS reverse proxy    │────┐
│   /codex/<id>/*  HTTP+WS reverse proxy    │────┤
│   /ralph/<id>/*  HTTP proxy (opt-in)      │────┤
│   /files/<id>/*  HTTP proxy (sidecar)     │────┤
│   /code/<id>/*   HTTP+WS proxy (opt-in)   │────┤
│   /config-tty/   shared-config shell      │    │
│   /editor-tty/*  HTTP+WS proxy            │    │──── berth-editor Service :7681 (herdr ttyd)
└───────────────────────────────────────────┘    │
                                                  ▼
                        ┌────────────────────────────────────────┐
                        │ berth-workspace pod (one per repo)     │
                        │   :7681 ttyd     → byobu → claude remote│
                        │   :7684 codexapp → codex app-server    │
                        │   :4280 ralph daemon (opt-in) → UI     │
                        │   :7686 code-server (opt-in) → VS Code │
                        │   :7682 agent    → /healthz /disk      │
                        │   :5432 postgres (scratch)             │
                        │   /workspace ← per-repo PVC             │
                        ├╌╌ files sidecar (own container) ╌╌╌╌╌╌╌╌┤
                        │   :7685 filebrowser → same PVC          │
                        └────────────────────────────────────────┘
```

Beside them, outside the dashboard: the **standalone editor**, one
always-on code-server Deployment at its own host (`k8s/editor.yaml`, see
*Editor (standalone)* below). The dashboard links to it, and proxies one thing
into it: the herdr terminal's ttyd (`:7681`, through its Service). With
`OVIS_ENABLE`, the editor also serves Ovis (`:7317`), a browser/PWA frontend on
the same herdr session, at a host of its own (see *Ovis* below).

The dashboard creates Kubernetes objects; it never shells out. A runaway agent
now OOMs its own pod instead of taking down every session and the UI with it —
which is the reason this design replaced the previous single-pod one.

### Components

| Path | Purpose |
|---|---|
| `dashboard/server.js` | Express app, routes, and the raw `upgrade` handler for WebSockets |
| `dashboard/lib/workspaceKey.js` | **The one place that defines storage granularity** (see below) |
| `dashboard/lib/naming.js` | `workspaceId()` — deterministic, DNS-safe, ≤63 chars |
| `dashboard/lib/podTemplate.js` | `buildWorkspacePodManifest()` — pure function, unit-tested |
| `dashboard/lib/resourceProfiles.js` | PVC-backed workspace CPU/memory/storage profiles and default |
| `dashboard/lib/sessions.js` | Lifecycle + `deriveStatus()` (pod → UI status) |
| `dashboard/lib/pvcs.js` | Per-repo PVC create/describe/prune, `touchPvc()` |
| `dashboard/lib/ttyProxy.js` | Pod-IP resolution + HTTP/WebSocket proxying |
| `dashboard/lib/k8s.js` | Client, `TtlCache`, error helpers |
| `dashboard/lib/metrics.js` | `metrics.k8s.io` with graceful degradation |
| `dashboard/lib/tokenRefresh.js` | Renews the shared login and publishes it |
| `dashboard/lib/ttyProxy.js` (`CODEX_PORT`) | Also resolves and proxies the Codex UI target |
| `server.js` `/ralph/:id` + `agent.js` `probeRalph()` | Opt-in Ralph web UI proxy, and the probe that drives its button |
| `podTemplate.js` `filesContainer()` + `server.js` `/files/:id` | The filebrowser sidecar, and its proxy (incl. `filesToken()` in `ttyProxy.js`) |
| `workspace/bootstrap/code-server.sh` + `server.js` `/code/:id` | Opt-in browser VS Code: its launcher (a no-op without `CODE_ENABLE`), and its prefix-stripping proxy (`codeUpstreamPath()` in `ttyProxy.js`) |
| `k8s/editor.yaml` + `entrypoint.sh` `WORKSPACE_MODE=editor` | The standalone editor: Deployment, PVC, Service, Ingress, and the bootstrap/agent mode it runs in (`editorHealth()` in `agent.js`) |
| `supervisord.conf` `[program:herdr]` + `entrypoint.sh` `HERDR_SERVER` | The editor's opt-in background herdr server, its PVC state |
| `workspace/bootstrap/herdr-agents.sh` | At boot, herdr's integrations for Claude, Codex and pi, and its skill, so agents in its panes can reach each other |
| `workspace/bootstrap/git-sync.sh` + `entrypoint.sh` `GIT_SYNC` | The editor's opt-in own git credentials: volume, system git config, host keys, boot pull |
| `workspace/bootstrap/link-shared-skills.sh` | Links Codex's and pi's skills directories to the S3-backed `~/.claude/skills` |
| `workspace/skills/` + `bootstrap/install-image-skills.sh` | Skills about the pod itself (scratch Postgres, `berth-config-sync`), shipped in the image and installed into `~/.claude/skills` every boot; machine-local |
| `supervisord.conf` `[program:herdr-core]` + `entrypoint.sh` `HERDR_CORE_SERVER` | The editor's opt-in herdr-core (`hc`), what the herdr app attaches to over SSH |
| `supervisord.conf` `[program:ovis]` + `bootstrap/ovis.sh` + `entrypoint.sh` `OVIS_SERVER` | The editor's opt-in Ovis, a browser/PWA frontend on its herdr server, served at `ovis.kieffer.me` |
| `workspace/bootstrap/sshd.sh` + `ssh-session.sh` + `entrypoint.sh` `SSH_SERVER` | The editor's opt-in non-root sshd, and the forced command that lands a login in herdr |
| `supervisord.conf` `[program:agent-runner]` + `bootstrap/agent-runner.sh` + `entrypoint.sh` `WORKSPACE_MODE=agent` | Agent mode: a caller-supplied runner in place of `claude remote`, and its readiness/liveness (`runnerHealth()`, `runnerLive()` in `agent.js`) |
| `dashboard/lib/editor.js` | `editorStatus()` — the header's Editor dot from `app=berth-editor` pods; `editorTerminal()` — whether they run the herdr terminal; the `/editor-tty` route constants |
| `dashboard/public/js/ralph-state.mjs` | `ralphView()` — the Ralph button's state, dot and action; pure, unit-tested |
| `dashboard/prune-pvcs.js` | PVC pruner, run by a CronJob |
| `dashboard/public/index.html` | Single-file dashboard UI, no build step |
| `dashboard/public/landing.html` + `styles/landing.css` | The Berth marketing page served at `/welcome` |
| `dashboard/public/terminal.html` + `js/terminal-*.mjs` | Same-origin ttyd wrapper with mobile shortcut drawer |
| `workspace/entrypoint.sh` | Bootstrap: secrets → config pull → clone → seed → supervisord |
| `workspace/agent.js` | In-pod health/disk endpoint (this is why we need no `pods/exec`); also discovers the live Claude Remote URL from the pane |
| `workspace/supervisord.conf` | Runs ttyd, `codexapp` (Codex UI), the agent and Postgres; holds Ralph's daemon, which the agent starts |
| `workspace/bootstrap/clone.sh` | Clone/refresh into `/workspace/<branch-slug>` |
| `shared/berth-config-sync/` | S3 sync CLI, copied into **both** images |
| `k8s/dashboard.yaml` | SA, Role, RoleBinding, PVC, PriorityClass, ResourceQuotas, Deployment, Service, Ingress |
| `dashboard/lib/kubeAccess.js` + `lib/ciba.js` | The kubectl-access broker: polls workspace agents for a request, runs authz-proxy's CIBA approval (via `@authz-proxy/sdk`), verifies it, mints a token that dies with the pod |
| `workspace/kube-access.js` + `workspace/bin/berth-kube` | The in-pod half: the agent's `/kube/*` endpoints and the scriptlet that calls them |
| `workspace/bin/berth-restart` | Restarts the pod it is run in, by shutting supervisord down (see *Restarting it* under *Editor (standalone)*) |
| `k8s/kube-access.yaml` + `k8s/kube-access-intents.example.yaml` | The ServiceAccount per access level and what it may do, where `exec` is refused, the dashboard's TokenRequest right, and the authz-proxy intents |
| `dashboard/.env.example` | Every dashboard setting; a test asserts it matches `lib/config.js` |
| `workspace/.env.example` | The dashboard→pod env contract; a test asserts it matches `lib/podTemplate.js` |
| `docs/codex-migration.md` | The assessment behind the Codex UI's design (auth model, why remote control doesn't port); kept as background, not current status |

## Session lifecycle

1. `POST /api/sessions {project, branch, resourceProfile?, newBranch?, replace?, resetHard?}`.
2. The dashboard validates the inputs, derives `key = workspaceKey({repoUrl})`
   and `id = workspaceId(key)`, and checks whether a pod named `id` exists.
   - Exists and `replace` is not set → **409** with the running session and
     `actions: ["attach","replace"]`. The UI offers *Open terminal* or *Replace*.
   - Exists and `replace` is set → delete, wait for the pod to go (the RWO
     volume must detach), then recreate on the **same PVC**.
3. `ensurePvc()` creates the repo's PVC if absent; otherwise it is reused warm.
4. The Pod is created and the API returns **202** immediately. A cold start
   pulls a multi-GB image and clones a repo — 60–180 s is normal, far past any
   browser or ingress timeout, so the UI polls instead (2 s while anything is
   starting, 10 s otherwise).
5. Inside the pod, `entrypoint.sh` runs to completion *before* supervisord, so
   the readiness probe reports not-ready for the whole bootstrap and each phase
   is visible in the UI as text (`syncing Claude config…`, `cloning repository…`).
6. Readiness is the agent's `/healthz`: bootstrap done **and** the bootstrap
   `claude remote --name $CLAUDE_SESSION_NAME` present in `/proc`. Never a
   `tmux capture-pane` match — the pane is a scrolling transcript, so any banner
   it looks for leaves the viewport and the pod flaps to not-ready while claude
   is fine. Matching on the session name, not on "any claude", keeps a user's
   own second `claude` from holding the pod ready.
7. Nothing supervises claude: `entrypoint.sh` types it into the tmux pane, and
   supervisord runs only ttyd, codexapp, the agent and Postgres (plus Ralph's
   daemon and code-server when enabled, see below). So the agent self-heals —
   see below.

`POST /api/sessions/:id/activate` **no longer exists**, and must not come back:
terminals are per-session URLs now, not a global singleton with a 10-second
race window.

### Health, self-heal and restart

`/healthz` (readiness) and `/livez` (liveness) answer different questions, and
the split is the point:

| | fails when | consequence |
|---|---|---|
| `/healthz` | bootstrap unfinished, or the named `claude remote` is gone | UI shows the stage; **nothing restarts** |
| `/livez` | pod was ready once, claude is gone, and in-pane relaunch is exhausted | kubelet restarts the container |

Readiness gates only the UI here (a workspace Pod backs no Service), so a
readiness failure alone is *forever*: a pod once sat 503 for 8 h and 10 421
Unhealthy events without ever restarting. Liveness is the only lever, so it must
carry real meaning — never `{ok:true}` for "the agent process is alive".

The ladder, after `$WORKSPACE_STATE_DIR/ready` exists:

0. If the failure looks like a login, the agent first pulls the shared token:
   another holder may have published one since this pod booted, and adopting it
   clears the failure with no restart.
1. `/healthz` → 503, stage `session-lost` (surfaced as *Claude session lost;
   relaunching…*).
2. The agent retypes the launch command into the pane, `WORKSPACE_RELAUNCH_MAX`
   times (default 3), one per `WORKSPACE_RELAUNCH_BACKOFF_MS` (default 30 s).
   Cheap: pod, PVC, checkout and tmux session all survive.
3. Still gone → `/livez` 503 → container restart → `entrypoint.sh` reruns.
   `ready` lives on the container layer, so readiness is re-proved from scratch.

`/livez` never fails while `ready` is absent, so a slow clone is never shot, and
a claude that has *never* started stays 503 for a human rather than looping the
bootstrap. `WORKSPACE_SELF_HEAL=0` disables steps 2 and 3.

All of this is workspace mode. The editor and an agent pod judge health by
another process (code-server, the runner), see their sections.

### Terminal failures: never a permanent spinner

A pod whose claude cannot start is Running, its container is happy, and
Kubernetes has nothing to report — so a login failure used to render as
*starting Claude…* forever. The agent therefore classifies the absence of
claude instead of just reporting it, and `describePod()` promotes those stages
to status `failed`:

| stage | detected by | UI |
|---|---|---|
| `auth-failed` | a known auth line in the pane, or (after 30 s, and never with `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` set) missing / expired-without-refresh `~/.claude/.credentials.json` | *Claude login required (open the terminal and run /login)* + the reason |
| `launch-failed` | claude absent for `WORKSPACE_LAUNCH_TIMEOUT_MS` (default 180 s) with nothing in the pane explaining why | *Claude failed to start* + the pane tail |

Two rules keep this honest:

- **An auth failure stops the self-heal ladder.** Retyping the launch command
  cannot log anybody in, and a container restart re-runs a bootstrap that will
  fail the same way — so `/livez` stays 200 and the pod is left up, carrying its
  message, instead of crash-looping over it.
- **The terminal must stay reachable.** ttyd outlives claude, so `/healthz`
  reports `terminalReady` separately from `ready`, and `resolveTarget()` proxies
  a not-ready pod whose ttyd is up. Gating the terminal on readiness would lock
  the user out of the one place `/login` can be typed. The UI's Terminal button
  follows `terminalReady`, not `ready`.

The pane patterns are deliberately narrow (`AUTH_PATTERNS` in `agent.js`): a
false positive marks a healthy workspace failed. They are only ever consulted
while the bootstrap's `claude remote` is absent.

The card's status badge is the dashboard's *interpretation* of the probe; the
**Health panel** beside Logs shows the probe itself, polled while open. It
renders the agent's JSON as-is — the agent owns that schema and grows it, and
anything reshaped here is a field the panel would silently stop showing. The
three unreachable cases (no pod IP, no answer, an answer that is not JSON) stay
distinct for the same reason the terminal is never gated on readiness: a
workspace that cannot explain itself is the permanent spinner all over again.

### The Claude Remote link

`claude remote` prints its URL once, on registration:

```
Continue coding in the Claude mobile app or
https://claude.ai/code?environment=env_01HU1hDuzwnSKSL75Um5vukD
```

The agent greps every probe's pane capture (with scrollback, so it's still
found after the banner has scrolled off) for that pattern — or the older
`/code/session_<id>` form — and caches the last match as `claudeUrl` in its
health response. `sessions.js` re-validates it server-side
(`validClaudeUrl()`) before handing it to the UI, so a malformed or stale
capture never becomes a link. The dashboard surfaces it as **Claude** in the
card's launch group (Claude · Codex · Ralph), which jumps straight to the live
remote session instead of the terminal; the cached URL is cleared on relaunch
so a new registration is required before it is enabled again. In that group,
state is the dot (filled = can open), never the fill: a dimmed primary button
read as enabled.

## Codex

Every workspace also runs Codex, as a second agent alongside Claude rather
than a replacement for it — `docs/codex-migration.md` is the design
assessment that led here (its "implementation update" note at the top says
what shipped and what didn't; the rest of that file is background on
alternatives that were rejected, not current status).

- **Process**: `supervisord` runs `codexapp <workspace-dir> --port 7684
  --base-path /codex/<id> --no-tunnel --no-open --no-login --no-password
  --sandbox-mode danger-full-access --approval-policy never`. Unattended,
  unapproved full access is deliberate — the workspace pod is the containment
  boundary, the same trust model the terminal already has.
- **Version**: like Claude Code, codex is updated at every boot, in all three
  modes, to `CODEX_VERSION` (dashboard setting, default `latest`; an npm
  version, range or tag), before supervisord starts codexapp. The spec is
  resolved first and nothing is installed when it already matches: the
  platform binary is large. A registry that fails or hangs only warns and
  keeps the image's `CODEX_CLI_VERSION`. codexapp stays pinned in the image
  and drives whatever `codex` is installed as its app-server, so a codex
  release it cannot speak to breaks the Codex UI: set `CODEX_VERSION` to an
  exact version to hold workspaces started afterwards there.
- **Credentials**: `CODEX_HOME=/workspace/_home/codex`, on the repo's PVC, so
  a Codex login survives pod replace the same way `~/.claude` does. A symlink
  at `~/.codex` keeps an interactively-launched `codex` finding the same
  state. Unlike Claude's OAuth token, nothing here syncs or refreshes it —
  Codex is authenticated per workspace, interactively, through its own UI.
- **Proxy**: `dashboard/server.js` proxies `/codex/<id>/*` to `CODEX_PORT`
  (7684) the same way it proxies `/tty/<id>/*`, including the WebSocket
  upgrade for `codex app-server`'s JSON-RPC channel. Both proxy routes must
  see the raw request stream — `express.json()` is registered *after* them,
  because parsing a Codex RPC body first would forward its `Content-Length`
  with no bytes behind it and hang codexapp forever.
- **Skills**: `$CODEX_HOME/skills` is a symlink to the S3-backed
  `~/.claude/skills`, so both CLIs discover the same synced skills without a
  second copy. On PVCs from before this existed, any Codex-only skills are
  migrated into the shared directory (without clobbering same-named synced
  ones) before the symlink is created.
- **What doesn't exist**: no readiness gate on Codex the way `/healthz` gates
  Claude, no `AUTH_PATTERNS`-style failure classification, and no equivalent
  of Claude Remote — Codex has no headless remote-control surface to publish
  to (§1 of `docs/codex-migration.md`), so the only way into a Codex session
  is the workspace's own `/codex/<id>/` UI.

## Ralph (opt-in)

[Ralph](https://github.com/edkief/ralph) (`@edkief/ralph`, from the private
`npm.kieffer.me` registry) is an agent loop. In a workspace it runs as
`ralph daemon`, supervised, with its web UI proxied at `/ralph/<id>/`. It is
off unless the dashboard has `RALPH_ENABLE=1`, and takes effect only for
workspaces started afterwards.

- **Install is best-effort, twice.** The image installs `RALPH_VERSION`
  (default `latest`) and the entrypoint reinstalls `latest` at boot when
  enabled. Either failing only warns: the registry is private, and an
  unreachable one must never fail a build or a bootstrap. The boot install has
  a timeout so a hung registry cannot hold the workspace at *starting*.
  `/usr/local/bin/ralph` is linked even when the image install failed; it
  dangles until a boot install fills it.
- **Its harness ships in the image**: pi
  (`@earendil-works/pi-coding-agent`, Ralph's default), under *Bundled
  workspace tooling*, with its login on the PVC so it survives restarts, and
  `playwright-cli` for its browser checks. Ralph's other harness, OpenCode, is
  **not** in the image (it was 1.1 GB): a checkout whose `ralph.config.json`
  sets `"harness": "opencode"` exits 5 and ends `FATAL`, as does any daemon
  without a usable harness.
- **supervisord runs the daemon, headless.** `[program:ralph]` is
  `ralph daemon` in the checkout, `autostart=false`, and the agent decides
  when to start it (over supervisord's root-only socket, `sudo -n
  supervisorctl`: no `pods/exec`). Its rules are the point:
  `autorestart=unexpected` + `exitcodes=0`, so a deliberate shutdown
  (`ralph daemon shutdown`, or *Stop* in its UI) **stays down** while a crash
  is restarted; `startsecs`/`startretries` make a daemon that cannot start go
  `FATAL` after three tries instead of looping; TERM is Ralph's own clean
  shutdown. Not running it inside tmux is deliberate — the daemon takes no
  keyboard input, and supervising a tmux pane needs a fragile wait-for bridge.
  For visibility, starting it opens a byobu window `ralph` that tails
  `/var/log/supervisor/ralph.log`; closing that tab never touches the daemon.
- **When it starts.** A checkout with **`ralph.config.json` at its root** is
  set up for Ralph (`RALPH_CONFIG` in `agent.js`, the one place that path is
  decided): the agent starts the daemon **once per container**, recorded in
  `$WORKSPACE_STATE_DIR/ralph-autostarted`. That marker is on the container
  layer, so a restarted agent never revives a daemon the user shut down, but a
  restarted container autostarts again. Otherwise it starts only when asked:
  `POST /api/sessions/:id/ralph/start` → the agent's `POST /ralph/start`.
- **Setting a repo up is planning in Ralph's UI, not `ralph init`.** The
  daemon runs in an unconfigured checkout, and its **Plan** tab scaffolds
  `.ralph/` and `ralph.config.json` before the interview; the plan commit
  includes them, so the next boot autostarts. A daemon started and never
  planned leaves nothing behind.
- **Actions through the proxy need `RALPH_UI_ACTIONS=open`.** Off loopback,
  Ralph refuses Plan, Run, Pause and answers otherwise. The ingress auth in
  front of the dashboard is the boundary, as for the terminal.
- **A UI that answers always wins.** A `ralph` started by hand in the
  terminal is not adopted into supervisord (the supervised daemon would refuse
  to run beside it, and goes `FATAL`): the agent declines to start anything
  while a UI answers — probing it *live*, since the timer's last answer lags
  by up to `RALPH_PROBE_MS` — and the card simply opens it.
- The pod env (`podTemplate.js` `ralphEnv()`) is read by ralph itself, daemon
  or hand-run: the UI on `0.0.0.0:$RALPH_UI_PORT` (default 4280, Ralph's own)
  so the dashboard can reach the pod IP, under `RALPH_UI_BASE_PATH=/ralph/<id>`;
  `RALPH_UI=1` makes a hand-run loop serve it too.
- **Proxy rewrites nothing**, as for ttyd and codexapp: ralph strips its base
  path and its app's URLs are relative. A ralph without base-path support
  serves `index.html` for every path, which would load and then call its API
  on the dashboard's root — so the agent treats a non-JSON `/api/status` as
  *not usable*, not as up.
- **The button follows probes, not the pod.** Every `RALPH_PROBE_MS` (5 s),
  off the request path, the agent GETs `$RALPH_UI_BASE_PATH/api/status` on
  loopback and reads `supervisorctl status ralph`, and reports `ralph` in
  `/healthz` (`ui`, `configured`, `daemon`, `lastStart`); the sessions list
  re-reads `/healthz` on every poll. *Ralph* shows only when the dashboard has
  it enabled **and** the pod has a `ralph-ui` port. `ralphView()` turns that
  into one of five states, each its own dot:

  | state | when | dot | click |
  |---|---|---|---|
  | `running` | the UI answers (supervised or hand-run) | filled | open |
  | `starting` | supervisord says STARTING/BACKOFF, or RUNNING before the UI is up | pulsing | open (the page waits) |
  | `stopped` | configured, but STOPPED/EXITED/FATAL | ring | start + open |
  | `unset` | no `ralph.config.json`, nothing running | dashed ring, *Set up Ralph* | start + open |
  | `unknown` | agent unreachable, or too old to report setup (`configured: null`) | hollow, disabled | — |

  The click opens the UI synchronously, inside the gesture, so no popup
  blocker eats it; the proxy's not-running page refreshes until Ralph answers.
  Ralph never affects readiness or liveness.
- `RALPH_UI_PORT` is also in `k8s/networkpolicy.yaml`; change both together.

## VS Code (opt-in)

[code-server](https://github.com/coder/code-server) (browser VS Code) runs in
the workspace container when the dashboard has `CODE_ENABLE=1`, on the
checkout, proxied at `/code/<id>/` and linked as **VS Code** on the card. Off,
nothing changes: no port is declared and no process runs. Takes effect for
workspaces started afterwards. (For a laptop-like editor across every repo, see
*Editor (standalone)* below; this one is for live inspection of an agent's
checkout.)

- **In the workspace container, not a sidecar** like Files. The point is the
  same tree *and* the same environment as the agents: toolchains, `gh`/git
  credentials and the scratch Postgres are all in the workspace image, and an
  integrated terminal or language server in a sidecar image would have none
  of them. The cost is that a workspace OOM takes the editor down too.
- **Installed from a pinned release tarball** (`CODE_SERVER_VERSION` in the
  Dockerfile, into `/opt/code-server`). It bundles its own node, so it neither
  needs nor disturbs the nvm toolchain. Not the linuxserver image — that is a
  whole s6-based container.
- **Always on behind the flag, not lazy.** Measured on 4.141.0 (PSS, all of
  its processes):

  | state | memory |
  |---|---|
  | never opened | ~105 MB (~55 MB of it private; one Node HTTP server) |
  | one tab, terminal and a Markdown preview open | ~500 MB (adds extension host, file watcher, pty host, language servers) |
  | tab closed > 5 min | ~210 MB: the server keeps its grown heap, and the pty host keeps the terminal's shell so a reopened tab gets it back |

  `--reconnection-grace-time` is what reaps the extension host after the tab
  closes (VS Code's default is 3 h). `CODE_RECONNECT_GRACE` (seconds) sets it;
  unset, it is 300 in a workspace, where the editor is a quick look at an
  agent's changes, and 28800 (8 h) in the standalone editor, a long-lived dev
  environment whose terminal task must survive a laptop sleeping. Lazy start
  would save only the first row, at the cost of an agent start path and a
  waiting page; it would not touch the third.
- **Seeded user settings**, written once into a `settings.json` that does not
  exist yet, never over a user's own:
  - `security.workspace.trust.enabled: false`. Workspace trust guards against
    running an untrusted checkout's code, which the agents in the same pod
    already do with full access; left on, its prompt stood between the user
    and the integrated terminal. Installing an extension still asks to trust
    its publisher.
  - `chat.disableAIFeatures: true`. VS Code's built-in chat otherwise starts
    a Copilot runtime (~100 MB) on the first connect that outlives the tab.
    Claude and Codex are this workspace's agents and there is no Copilot
    login.
- **Supervised as a no-op when disabled.** `[program:code-server]` runs
  `bootstrap/code-server.sh`, which exits 0 at once without `CODE_ENABLE`
  (inherited from the pod env); `startsecs=0` + `exitcodes=0` make that a
  clean `EXITED`, not a `FATAL`. Enabled, it is restarted if it crashes.
- **The prefix is stripped — the one exception to "rewrite nothing".**
  code-server has no base-path option and needs none: every URL it emits,
  including its `./?folder=` redirect, is relative. So `/code/<id>/x` reaches it
  as `/x` (`codeUpstreamPath()`), WebSocket upgrades included, and a bare
  `/code/<id>` is redirected to `/code/<id>/` first, or those relative URLs
  resolve against `/code/`. It probes code-server's own `/healthz`.
- **`--auth none`.** The ingress auth plus the NetworkPolicy (port 7686) are
  the boundary, as for ttyd and codexapp. There is no separate password.
- **State on the repo PVC**, under `_home/code-server/` (`data/` for user
  settings and state, `extensions/`, `config.yaml`), like `CODEX_HOME`: it
  survives restart and replace, per repo, and is not synced through S3.
- **Availability follows the pod** (`codeAvailable()`: a `code-ui` port on the
  workspace container), like `filesUrl`: turning the flag off leaves a running
  editor reachable until its pod goes. The button is enabled once the pod runs;
  the proxy shows a self-refreshing page until code-server answers.

## Editor (standalone)

One always-on code-server for the usual end of a session: the agents worked a
branch to a PR, and it is reviewed and finished from a device. One place, any
repo (`git clone` / `gh pr checkout` from its terminal), with settings,
extensions and clones that persist because there is only one of it. Defined in
`k8s/editor.yaml`, served at `code.kieffer.me`. The per-workspace editor above
stays: this one cannot see an agent's uncommitted work, which is on another RWO
volume.

- **IaC, not dashboard-owned.** A singleton, like the dashboard: the Role
  gains no `create` on Deployments, and the editor outlives a dashboard
  rollout. The dashboard shows a read-only **Editor** link in its header when
  `EDITOR_URL` is set, with a dot from its pods (`GET /api/editor`,
  `editorStatus()`): filled running, pulsing starting, a red ring down,
  hollow unknown. It never creates or scales it — `kubectl scale` is the off
  switch, and scaling from the dashboard would fight the manifest and race the
  volume-rescuer. The one thing it proxies is the herdr terminal (see *herdr*
  below).
- **A Deployment, unlike a workspace.** `replicas: 1` + `Recreate`
  (RollingUpdate deadlocks on the RWO volume), so a lost node fails over: the
  cluster's volume-rescuer clears the stale attachment, and the
  `not-ready`/`unreachable` tolerations are 60 s so eviction does not first
  wait out the 300 s default.
- **Labelled `app=berth-editor`**, never `berth-workspace`, so workspace
  listings, `MAX_WORKSPACES`, metrics and the PVC pruner skip it with no
  special case. It also carries no `berth-workspace` PriorityClass, which is
  what keeps it out of the workspace quota (see *Kubernetes*); its requests
  can grow (dev servers, builds) without starving workspaces.
- **The workspace image, `WORKSPACE_MODE=editor`.** Toolchains, `gh`,
  Playwright and Postgres all come with it. The entrypoint skips the clone and
  the bootstrap `claude remote`, writes `/workspace` as the checkout (so trust
  is seeded there), implies `CODE_ENABLE`, and still pulls the shared Claude
  config and token, so `claude` works in its terminal — and the agent's token
  sync still publishes a renewal made there. `WORKSPACE_TERMINALS=false`
  leaves supervisord's ttyd and codexapp stopped: nothing proxies them (the
  herdr terminal is a separate program on ttyd's port, see below).
  Its code-server keeps a closed tab's extension host and terminals for 8 h,
  not a workspace's 5 min (`CODE_RECONNECT_GRACE` in `editor.yaml` overrides).
- **Its own volume**, PVC `berth-editor` (50 Gi): clones at the root,
  `_home/` exactly as on a workspace PVC (code-server's data and extensions
  under `_home/code-server/`, `~/.claude`, Codex, pi).
- **Readiness gates real traffic here**, unlike a workspace's, so in editor
  mode it means only *bootstrap done and code-server answers its `/healthz`*
  (`editorHealth()`, probed on a timer off the request path). `/livez` is
  always 200 in editor mode: supervisord restarts a crashed code-server, and
  there is no claude to lose.
- **Direct ingress, not the dashboard proxy**: code-server is served at `/`
  with nothing to strip, Service endpoints follow a rescheduled pod, it gets
  its own origin (service worker and storage apart from the dashboard), and it
  works while the dashboard is down. code-server runs `--auth none`, so the
  authz-proxy middleware on its Ingress is the only gate — never drop it.
- **Its NetworkPolicy** (`berth-editor-ingress` in `k8s/networkpolicy.yaml`)
  is what stops a pod inside the cluster — a workspace's agent, say — from
  reaching those unauthenticated ports past the ingress: 7686 only from k3s's
  Traefik (`kube-system`, `app.kubernetes.io/name=traefik`), 7681 and the
  agent (7682, for kubectl access) only from the dashboard (kubelet probes
  come from the node, which the CNI admits, as for workspaces). Apply it before `editor.yaml`. #13
  shipped without one; this reverses that.
- `k8s/editor.yaml` env is part of the pod contract: every variable it sets
  must be in `workspace/.env.example`, and a test fails on drift.
- Not here: port-forward subdomains (`--proxy-domain`; path-style
  `/proxy/<port>/` works), S3 sync of editor settings, more than one editor.

### herdr (editor only, `HERDR_ENABLE`)

[herdr](https://github.com/herdrdev/herdr) is an agent multiplexer: its server
owns the panes, shows each agent as working / blocked / done / idle, and
restores the layout (resuming supported agents) after a restart. In the editor
it is how agents keep working with **no VS Code tab open** — a VS Code
terminal's processes die with code-server's reconnect grace or a code-server
restart. `herdr` in any terminal attaches.

- **Editor mode only, behind a flag.** `k8s/editor.yaml` sets `HERDR_ENABLE=1`;
  `entrypoint.sh` turns that into `HERDR_SERVER=true` only when
  `WORKSPACE_MODE=editor`, so a workspace pod never runs it whatever its env.
  Workspaces have byobu and Claude Remote for the same job.
- **A supervised `herdr server`, not one a client spawns.** herdr's own
  headless mode for service setups: up from boot with nobody attached, and
  outside code-server's process group. `[program:herdr]` follows Ralph's rules:
  `autorestart=unexpected` + `exitcodes=0`, so `herdr server stop` stays down
  and a crash restarts; a server already holding the socket makes it exit 1
  and go `FATAL` after three tries. `SHELL` is set or panes get `/bin/sh`.
- **The binary is pinned in the image** (`HERDR_VERSION`, one static release
  asset), so it is present but idle wherever the flag is off.
- **State on the PVC**, linked by `persist_home` only when enabled:
  `~/.config/herdr` (config, sockets, named sessions) →
  `_home/herdr/config`, `~/.local/state/herdr` (the restored layout) →
  `_home/herdr/state`, `~/.herdr` (default worktrees) → `_home/herdr/home`. A
  `config.toml` with `onboarding = false` is seeded once, never over the
  user's.
- **Integrations every boot, after the config pull**
  (`bootstrap/herdr-agents.sh`). `herdr integration install claude|codex|pi`
  add a hook (an extension in `$PI_CODING_AGENT_DIR/extensions` for pi) that
  hands herdr each agent's session id, for resume; pi's also reports its state,
  which herdr otherwise reads off the screen. They run every boot because the
  pull rewrites `settings.json`; failure only warns. The Claude hook is
  **machine-local**: see the sync's `settings.json` rule under *Claude config*.
- **Agents reach each other through herdr's skill.** Claude Code's own
  `SendMessage` joins Claude sessions only; pi and Codex cannot see it. The
  route open to every harness is herdr's CLI (`herdr agent
  list|prompt|wait|read`), which works in any pane but which an agent has to be
  told about. So the same script writes `herdr --skill` to
  `~/.claude/skills/herdr`, which Codex's and pi's skills links expose to them
  too. It comes from the installed binary every boot, so it never drifts from
  the pin, and a failure keeps the previous copy. It is also machine-local:
  `berth-config-sync claude push` leaves it out, which makes `herdr` a reserved skill
  name.
- **Never readiness or liveness.** Agents in its panes share the editor
  container's memory limit.
- **A dashboard terminal into it, `/terminal/editor/`.** A VS Code terminal
  on a phone cannot send herdr's `Ctrl+B` prefix; the dashboard's wrapper and
  key drawer can. `[program:herdr-tty]` is a second ttyd on 7681 whose command
  is `herdr` (a client attaching to the server, so every tab shares one
  session), gated on `HERDR_SERVER` like the server; the workspace ttyd is off
  in editor mode, so the two never share the port. `editor.yaml` sets
  `TTY_BASE_PATH=/editor-tty` (`EDITOR_TTY_BASE` in `lib/editor.js`; a test
  holds them equal) and exposes `tty` on its Service.
  - **A fixed target, like the config shell's**: the dashboard proxies
    `/editor-tty/*` (HTTP and WebSocket, nothing rewritten) to
    `berth-editor:7681`, the Service, which follows a rescheduled pod. It is
    probed first (`resolveFixedTarget()` in `ttyProxy.js`, cached like a pod
    target and dropped on a proxy error), so a down editor gets a
    self-refreshing page, not a hang. Without `EDITOR_URL` both routes 404.
  - **The header's herdr link** appears only when `/api/editor` reports
    `terminalUrl`: a live editor pod with `HERDR_ENABLE` and a `tty` port
    (`editorTerminal()`, read from the pod like `codeAvailable()`). It shares
    the Editor dot and has no href unless the editor is running.

### Restarting it (`berth-restart`)

The editor's user may have no cluster access, so `berth-restart` restarts it
from its own terminal. It says what is lost and asks; `--yes` skips the
question, and without a terminal to ask on it refuses.

- **It ends the container, not the pod.** `sudo -n supervisorctl shutdown`
  stops every program cleanly and supervisord, the container's main process,
  exits; `restartPolicy: Always` starts it again and the whole bootstrap
  reruns. Keep `entrypoint.sh` exec'ing supervisord, or this stops working.
- **Not evict, delete or `rollout restart`.** Each needs a cluster credential
  in a pod that runs agents, or the dashboard as a go-between, and `patch` on
  the Deployment is a way to escalate. They also detach the RWO volume. The
  restarted container still gets a newer `:latest` (`imagePullPolicy: Always`)
  and changed Secrets in its env; manifest changes roll the pod when applied.
- **What it cannot do**: move the pod to another node, or help when no terminal
  opens. Restarts in quick succession meet the kubelet's back-off.
- It is not tied to editor mode: in a workspace it restarts that workspace.

### SSH (editor only, `SSH_ENABLE`)

A native client on a phone (Termius, Blink) is a better terminal than any
browser page, so the editor can also be reached over SSH, landing in the same
herdr session as `/terminal/editor/`. Off unless the pod sets
`SSH_ENABLE=1`; this repo's `k8s/editor.yaml` does not. The cluster's own
manifests expose it (LAN only, a LoadBalancer Service) and mount the keys.
#20 rejected SSH as the *dashboard's* way into herdr. This is different: a
device's client, with no browser in the path.

- **Editor mode only, and only with keys.** `entrypoint.sh` sets
  `SSH_SERVER=true` (supervisord's autostart for `[program:sshd]`) only with
  `WORKSPACE_MODE=editor`, `SSH_ENABLE`, and a non-empty
  `SSH_AUTHORIZED_KEYS` (default
  `/run/secrets/ssh-authorized-keys/authorized_keys`). That Secret is
  optional: without it, a warning and no sshd. Deciding in the entrypoint,
  not the launcher, keeps supervisord from retrying a start that cannot succeed.
- **Non-root, as `ubuntu`, on `SSH_PORT` (2222).** sshd needs root only to
  switch users and chroot its privsep child; one that runs as `ubuntu` can only
  log in as `ubuntu`. `bootstrap/sshd.sh` writes its own config (never the
  distro's) on every start: `UsePAM no`, public keys only, `AllowUsers`,
  local TCP forwards only (a key holder already has a shell), client-alive
  probes so a dropped phone link is reaped, and `StrictModes` **left on**.
- **Keys are copied, not read in place.** A Secret volume's file is a symlink
  into a root-owned `..data` dir, and `fsGroup` can leave dirs group-writable;
  StrictModes refuses both. Each start copies it into `~/.ssh/authorized_keys`
  (600, container layer), so `supervisorctl restart sshd` picks up a rotated
  Secret.
- **Host keys on the PVC**, `_home/ssh/` (ed25519 + RSA), generated once so a
  client sees the same host after a restart or a reschedule. Their mode is reset
  to 600 on each start: sshd refuses a group-readable key, and fsGroup can
  widen it. The image deletes the host keys `openssh-server`'s postinst makes,
  in the same layer, so no key is shared by every container of the image.
- **Every login runs `ssh-session.sh`** (`ForceCommand`). With no command it
  attaches `herdr` (a login shell without a herdr server), with `TERM`
  defaulted to `xterm-256color` and a UTF-8 `LANG`. With one, it runs it:
  `ssh editor ls`, `scp`, `rsync` (in the image for this) and sftp, whose
  subsystem path arrives as `SSH_ORIGINAL_COMMAND`. `ssh -t editor bash` is
  the plain-shell escape hatch. No command and no TTY gets a hint, not a hung
  herdr. sshd hands a session a near-empty environment, so `sshd.sh` writes the
  pod's (`CODEX_HOME`, `GITHUB_TOKEN`, `WORKSPACE_DIR`, …) to
  `~/.ssh/berth-env` (600), which the session sources.
- **The port has no authz-proxy in front.** Key possession is the only gate.
  Expose it only where you mean to, and keep its NetworkPolicy rule as narrow
  as the LoadBalancer allows.
- **Never readiness or liveness**, like herdr.

### herdr-core (editor only, `HERDR_CORE_ENABLE`)

The herdr Android app does not run `herdr` over SSH. It runs
[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`), a separate
terminal runtime: `sh -c '… command -v herdr-core … exec "$p" connect'`, which
speaks its protocol over the session's stdin/stdout. So the editor can run one,
supervised, for the app, and `hc ls` / `hc attach` in any shell (a herdr pane
included) see the same terminals as the phone. herdr itself is untouched: its
panes do not run through `hc`.

- **Editor mode only, behind its own flag.** `entrypoint.sh` sets
  `HERDR_CORE_SERVER=true` only with `WORKSPACE_MODE=editor` and
  `HERDR_CORE_ENABLE`, independent of `HERDR_ENABLE` (the app needs the core,
  not herdr). Off in this repo's `k8s/editor.yaml`, like SSH; the cluster's
  manifests turn both on.
- **Pinned by version and sha256** (`HERDR_CORE_VERSION`,
  `HERDR_CORE_SHA256`), at `/usr/local/bin/herdr-core` with `hc` linked
  beside it. There is no GitHub release: `releases.herdr.dev/core/<v>/manifest.json`
  lists each target's tarball and checksum. Bump both together. The image is
  x86_64 only. `hc update` cannot replace a root-owned binary, which fits the
  pin.
- **A supervised `herdr-core serve`, not one a client spawns.** Without
  systemd, an auto-spawned core "ends with whatever started it"; supervisord's
  outlives every client. `[program:herdr-core]` follows herdr's rules:
  `autorestart=unexpected` + `exitcodes=0`, so `hc server stop` stays down and
  a crash restarts; a core already holding the lock (one a client spawned
  first) makes it fail and end `FATAL`. `SHELL` is set for its terminals.
- **State on the PVC**, linked by `persist_home` only when enabled:
  `~/.local/state/herdr-core` (its terminal records) → `_home/herdr-core/state`,
  `~/.config/herdr-core` (`config.toml`, templates) → `_home/herdr-core/config`.
- **One socket for everyone.** The core resolves its socket from `HOME` and
  `XDG_RUNTIME_DIR` / `XDG_STATE_HOME` / `HC_SOCKET` / `HC_SESSION`, and a
  client that resolves another path spawns a second core. The pod sets none,
  and a non-PAM sshd adds none; `sshd.sh` still copies any that are set into
  `berth-env`, so a manifest that pins `HC_SOCKET` keeps SSH sessions and the
  supervised core (which inherits the pod env) agreeing.
- **Never readiness or liveness**, like herdr.

### Git credentials (editor only, `GIT_SYNC_ENABLE`)

By default the editor's git credentials are the `github-ssh-key` Secret and the
identity baked into the image: the owner's. With `GIT_SYNC_ENABLE=1` they are
the user's own, set up once with `berth-git setup` and kept in S3, for an editor
that belongs to somebody else. Off in this repo's `k8s/editor.yaml`.

- **What is synced**: `~/.config/gh/{hosts,config}.yml`, the regular files in
  `~/.ssh`, and `~/.gitconfig`, as one object, `GIT_S3_KEY` (default
  `auth/git.json`) in the token's bucket (`AUTH_S3_BUCKET`, else `S3_BUCKET`),
  outside the versioned bundle. The S3 key is the gate, as for the Claude
  token, so each user needs a bucket of their own, and should have an
  encryption key (see *Encryption*). Like the token, it
  is not gated on `CONFIG_PUSH_POLICY`.
- **On the volume**, `/workspace/_home/git/` (`GIT_SYNC_DIR`), with the home
  paths linked to it, so `gh auth login` or `git config --global` in a
  terminal survives a restart even before a push. Modes are reset at each boot:
  `fsGroup` can widen them, and ssh refuses such a key.
- **Neither side is overwritten unasked.** `sync-state.json` holds the
  generation and a hash of what was last synced. A pull adopts the remote only
  over an empty or unedited volume (deletions included); over unpushed edits it
  keeps them and exits 3, and `--force` backs them up first. A push exits 3 if
  the remote moved. `known_hosts` is merged and never counts as an edit.
- **`berth-git setup`** runs `gh auth login` (gh itself takes the browser code
  or pasted token), asks for name and email, offers an SSH key, then pushes. No
  command prints a secret; errors never quote the object's content.
- **At boot** (`bootstrap/git-sync.sh`, never failing the boot): the baked-in
  `~/.gitconfig` is replaced, and the *system* git config gets
  `user.useConfigOnly=true` (no identity, no commit) and gh as the credential
  helper, so neither ends up in the user's synced file. GitHub's published host
  keys (`bootstrap/github_known_hosts`) go to `/etc/ssh/ssh_known_hosts`; if
  GitHub rotates one, update that file.
- **The `github-ssh-key` Secret is ignored**, with a warning if mounted, and
  `GITHUB_TOKEN` is emptied: the key would be published as the user's, and a
  token in the environment wins over a gh login. An empty one does not.
- **sshd's files are never published**: `berth-env` holds the pod's tokens.
  They also move to `~/.ssh-server` (`SSH_STATE_DIR`), since `~/.ssh` is on the
  volume and StrictModes refuses a group-writable path.
- **Editor mode only, in the CLI too**: `setup`, `pull` and `push` refuse
  elsewhere, where `~/.ssh` holds the shared key. An SSH login has no S3
  settings in its environment, so run `berth-git` from VS Code or herdr.

### Ovis (editor only, `OVIS_ENABLE`)

[Ovis](https://github.com/ovis-sh/ovis) is a browser and phone frontend on
herdr: each agent as a chat, approvals and questions as cards, push alerts,
and the real terminal one click away. It installs as a PWA over HTTPS, so one
address serves desktop and phone. It **supplements** the herdr terminal: the
same session as `/terminal/editor/`, VS Code's `herdr` and SSH.

- **On the herdr server, not herdr-core.** One Ovis serves one runtime, and
  herdr is the session every other way in shares; the Herdr app keeps
  herdr-core. `bootstrap/ovis.sh` pins `OVIS_RUNTIME=herdr` and
  `HERDR_SOCKET` (under `~/.config/herdr`, on the PVC).
- **Editor mode only, with herdr and a token.** `entrypoint.sh` sets
  `OVIS_SERVER=true` (supervisord's autostart for `[program:ovis]`) only with
  `WORKSPACE_MODE=editor`, `OVIS_ENABLE`, `HERDR_SERVER`, and a non-empty
  `OVIS_TOKEN_FILE` (default `/run/secrets/ovis-token/token`, the optional
  `berth-ovis-token` Secret). Missing any of them: a warning and no Ovis.
  The token is not optional: behind a proxy, an Ovis without one counts every
  visitor the proxy admits as this computer.
- **The token stays out of the pod env.** The launcher reads it into its own
  process only; every herdr pane would otherwise inherit it.
- **Its own host, not a dashboard route.** Ovis has no base-path option, so it
  cannot sit under `/x/<id>/` like ttyd, codexapp or code-server. The
  `berth-editor-ovis` Ingress serves `ovis.kieffer.me` (an origin of its own
  for its service worker and PWA install) through the Service's `ovis` port.
  Traefik already does what Ovis asks of a proxy: it keeps `Host`, sends
  `X-Forwarded-For`/`-Proto`, and passes the `/ws` upgrade.
- **One sign-in.** The Ingress chains the authz-proxy middleware, then
  `berth-ovis-auth`, a Traefik headers Middleware that adds
  `Authorization: Bearer <token>` (and drops a visitor's
  `Tailscale-User-Login`). That Middleware holds the token, so it lives
  cluster-side with the Secret, not in this repo. Never drop the authz-proxy:
  past it, the injected token lets anyone in.
- **Its NetworkPolicy port**, 7317, admits only Traefik, like code-server.
- **Pinned in the image** (`OVIS_VERSION` plus three `OVIS_*_SHA256` from the
  release's `ovis-server.SHA256SUMS`, bumped together) at `/opt/ovis`: the
  compiled server (no Bun), its client in `dist/` beside it (where
  `ovis-server serve` looks), and the Rust PTY host (`OVIS_PTY_SIDECAR_BIN`;
  without it terminals are mirrored). The directory is root-owned and
  `OVIS_AUTO_UPDATE=0`, so the in-app updater cannot move off the pin.
- **State on the PVC**, `OVIS_STATE_DIR=/workspace/_home/ovis` (push keys,
  device subscriptions, settings).
- **Anonymous telemetry off** (`OVIS_TELEMETRY`, default 0). The Ovis relay,
  Tailscale serve and the LAN HTTPS listener stay off: the authz-proxy host
  covers phones.
- **Never readiness or liveness**, like herdr. A start that keeps failing
  ends `FATAL`.

## Agent mode (`WORKSPACE_MODE=agent`)

A third mode of the workspace image, for a pod that **another system** creates
to host headless Claude sessions (Agent SDK) that it drives from its own UI —
ProctorSafe runs one per user. The dashboard never creates one, and nothing
here proxies into it: the caller talks to its runner.

- **A workspace's bootstrap, minus the session.** Clone, config pull, seed and
  Postgres run exactly as in `workspace` mode; the bootstrap `claude remote`
  does not, and `WORKSPACE_TERMINALS=false` leaves ttyd and codexapp stopped.
- **The caller supplies the runner.** `AGENT_RUNNER_CMD` (a shell command,
  typically one an init container dropped into a shared volume) is run by
  `[program:agent-runner]` through `bootstrap/agent-runner.sh`, which loads nvm
  (supervisord's PATH has none) and execs it with bash in the checkout. A
  script, not an inline `command=`: an arbitrary command interpolated through
  `%(ENV_*)s` breaks on its own quoting. `AGENT_RUNNER` is its autostart,
  exported `false` in every other mode. `autorestart=true`: a headless service
  has nobody to stop it on purpose, so any exit restarts; three starts that die
  inside `startsecs` end `FATAL` instead of looping. Its output is the
  container log.
- **Missing config fails visibly.** Without `AGENT_RUNNER_CMD` or
  `AGENT_RUNNER_HEALTH_URL` the bootstrap goes to `failed` naming the variable,
  not to a permanent *starting*.
- **Readiness is the runner's health URL** answering 2xx
  (`AGENT_RUNNER_HEALTH_URL`, normally loopback), probed on a timer
  (`AGENT_RUNNER_PROBE_MS`, 3 s) off the request path, like the editor's
  code-server (`probeHttp()`). Before the first ready the stage is
  `starting-runner`, after it `runner-down`.
- **Liveness restarts only a runner that stays down.** `/livez` fails once a
  runner that was ready has been down for `AGENT_RUNNER_DOWN_MS` (2 min): long
  enough for supervisord's own restart of a crash to land first, so only a
  `FATAL` or wedged runner costs a container restart. Never before the first
  ready, and not at all with `WORKSPACE_SELF_HEAL=0`.
- **No shared login.** The pod brings its own credential,
  `CLAUDE_CODE_OAUTH_TOKEN` (which, like `ANTHROPIC_API_KEY`, stops a missing
  credentials file reading as `auth-failed`). `WORKSPACE_TOKEN_SYNC` defaults
  to 0 here, and with it 0 the boot pull is `berth-config-sync claude pull
  --no-token`: refresh tokens rotate, so a pod holding the shared login that
  renews it without publishing would leave every other holder a dead copy.
  Settings, skills and plugins still pull, read-only S3 keys included. An
  explicit `WORKSPACE_TOKEN_SYNC=1` restores both.

## kubectl access (opt-in, approved per request)

A workspace has no cluster access: `automountServiceAccountToken: false`, and
nothing hands it a credential. On the occasion an agent needs one,
`berth-kube view|ops|exec|admin` asks, **you approve it in authz-proxy**, and
the workspace gets a short-lived token. Off unless the dashboard has `KUBE_ACCESS_*`
(normally from the optional Secret `berth-kube-access`); takes effect for
workspaces started afterwards. authz-proxy needs no code change: it is its
backchannel (CIBA) approval over PrivilegedIntents
(`authz-proxy/docs/STEP_UP_APPROVAL.md`, *Backchannel*).

```
berth-kube exec --ttl 15m --reason "check the pgpass file in pgadmin"
  → agent :7682 POST /kube/request          (queued, in memory)
  ← dashboard polls GET /kube/request        (every KUBE_ACCESS_POLL_MS)
  → authz-proxy POST /api/auth/bc-authorize  (intent berth-kube-exec)
  → agent: pending + match code              (berth-kube prints it)
    … you approve: push / pending-approvals panel / passkey link …
  ← authz-proxy /api/auth/token → approval JWT, verified
  → Secret berth-kube-grant-*, owned by the Pod
  → TokenRequest berth-kube-exec, bound to that Secret, 10–30 min
  → agent: approved + kubeconfig             (~/.kube/config, 0600)
```

- **Pull, not push.** The dashboard polls each running workspace's agent; the
  workspace never calls the dashboard. No new network path into the dashboard,
  and no pod to authenticate: the requester is the pod that was polled, and the
  token dies with that pod (below). A pod replaced while the approval was
  pending gets nothing.
- **Bound to a Secret the pod owns, not to the pod.** The apiserver refuses
  to bind a token to a Pod running as another ServiceAccount (*cannot bind
  token for serviceaccount … to pod running with different serviceaccount
  name*), and a workspace runs as none of the kube-access ones. So each grant
  creates an empty Secret, `berth-kube-grant-*` (label
  `app=berth-kube-grant`), with an ownerReference to the requesting pod's
  uid, and binds the token to it (`grantSecretManifest()`,
  `tokenRequestBody()` in `k8s.js`). Deleting the pod garbage-collects the
  Secret, which invalidates the token; deleting the Secret revokes one grant
  early. The Secret holds nothing, and lingers until its pod goes.
- **The dashboard writes the binding message**, not the pod: level and TTL
  first, then `repo@branch` from the pod's annotations, then the agent's reason,
  last and truncated to authz-proxy's 140 characters. A misleading reason can
  only trail the facts. It is pre-sanitised exactly as authz-proxy sanitises it,
  so the hash it signs is the one verified.
- **Nothing is minted before the approval verifies** (`ciba.js` `verify()`): RS256 against authz-proxy's JWKS, `iss`
  (`KUBE_ACCESS_ISSUER`, its `NEXTAUTH_URL`), `aud` = our client id, `typ`
  `step-up-approval+jwt`, `exp`, the **intent** (an approval for one level
  cannot mint another), and the **binding-message hash**. The CIBA calls and this
  verification are authz-proxy's own SDK (`@authz-proxy/sdk/backchannel`,
  from `npm.kieffer.me` via `dashboard/.npmrc`), not a copy: the token format
  is authz-proxy's to evolve. `ciba.js` only adapts it (denial and expiry as
  results, network blips retried), and a test holds every binding message to
  the SDK's `sanitizeBindingMessage()`, which refuses one it would change.
- **What a token can do is IaC**, `k8s/kube-access.yaml`. The dashboard only
  chooses which ServiceAccount to mint for; change a binding there, never in
  code. One ServiceAccount and one intent per level:

  | level | ServiceAccount | intent | grants |
  |---|---|---|---|
  | `view` | `berth-kube-view` | `berth-kube-read` | the `view` ClusterRole, cluster-wide: no Secrets; and the custom resources in `berth-kube-view-crds` |
  | `ops` | `berth-kube-ops` | `berth-kube-ops` | `view` + delete/evict pods, delete Jobs, scale and `rollout restart` workloads |
  | `exec` | `berth-kube-exec` | `berth-kube-exec` | `ops` + exec, attach, port-forward, except in protected namespaces |
  | `admin` | `berth-kube-admin` | `berth-kube-admin` | `cluster-admin` |

  It is a ladder, each level including the one before, because a new grant
  replaces the current one: were `exec` without `ops`, "look inside, restart it,
  look again" would cost three approvals. `exec` can already kill a pod's main
  process, so that adds little; `ops` stays apart because a restart needs no way
  into a pod. `view` and `admin` were `ro` and `rw` until #39: the CLI keeps
  those as aliases, and `normalizeAccess()` accepts them from workspaces still
  on an older image. The levels are named in `LEVELS` (`lib/kubeAccess.js`)
  and `ACCESS` (`workspace/kube-access.js`); a test holds them equal.
- **`view` reads custom resources by name.** The built-in role has only those
  whose operator aggregates into it, and RBAC can say neither "every CRD" nor
  "all but" (`*` as the group includes Secrets). So `berth-kube-view-crds`
  lists them, bound to `view`, `ops` and `exec`; a newly installed operator's
  kinds are unreadable until added there. Kinds made to hold a credential stay
  in `admin`, named in the manifest with the reason: Traefik Middlewares (one
  holds the Ovis token), `helm.cattle.io`, `authz.io` and a few more. Read a
  kind's schema before adding it.
- **`exec` is only as small as its protected list.** Exec into a pod is that
  pod's rights: its mounted Secrets and its ServiceAccount token. Into the
  dashboard's, that is a `berth-kube-admin` token. So the API server refuses
  exec, attach and port-forward for `berth-kube-exec` in the namespaces listed
  in the ConfigMap `berth-kube-exec-protected`, through a
  ValidatingAdmissionPolicy that takes it as its parameter (Kubernetes 1.30+;
  RBAC has no "everywhere but"). The ConfigMap's own namespace, the
  dashboard's, is always protected, and a missing ConfigMap refuses exec
  everywhere. A namespace missing *from* the list is open: add every one whose
  pods run privileged, mount the host or hold a powerful ServiceAccount. What
  is left is accepted: an `exec` token still reaches whatever any other pod
  can. `pods/ephemeralcontainers` (`kubectl debug`) is not in it: it can add a
  privileged container.
- **Agents see that list before they ask.** The dashboard reads the same
  ConfigMap (a `get` on that one name, cached 60 s) and the broker posts it to
  each agent's `/kube/info`; `berth-kube help`, `status` (`execDeniedNamespaces`
  with `--json`) and an `exec` request show it. One source, so what is shown is
  what is enforced. The agent reports the list it holds with its request, so a
  change or a restarted agent is resent; until it has one it says *unknown*,
  never an empty list.
- **`ops` never changes what runs.** A pod template can name any image, Secret
  or ServiceAccount, so changing one is a way to cluster-admin. But `kubectl
  rollout restart` *is* a template patch, and RBAC cannot see fields. So the
  role grants `patch` on Deployments, StatefulSets and DaemonSets, and a second
  ValidatingAdmissionPolicy, `berth-kube-restart-only`, refuses it for `ops`
  and `exec` unless the template's `restartedAt` annotation is the only
  difference. It compares every key rather than listing known ones, so a new
  Kubernetes field is refused by default. **The role is only safe with that
  policy in place**: without it, `patch` is cluster-admin in two steps, so
  never apply or keep one without the other. `set image`, `edit`, `apply` and
  `rollout undo` stay in `admin`. `ops` is not limited by namespace: it can
  disrupt `kube-system`, not escalate from it.
- **The built-in `edit` role is not a level**, though it looks like the obvious
  middle: cluster-wide it can create a token for any ServiceAccount, so it is
  cluster-admin in one step. Reading Secrets and deleting PVCs/PVs also stay
  in `admin`.
- **Lifetime: 10 to 30 minutes.** 600 s is TokenRequest's minimum; 1800 s is a
  hard cap in `config.js` that `KUBE_ACCESS_TTL_MAX` can lower but not raise.
  Default 15 min. Early revocation is deleting its `berth-kube-grant-*`
  Secret, or the pod; there is no revoke button.
- **The ServiceAccounts live in `berth`**, because a token's bound object (the
  grant Secret, owned by a pod in `berth`) must be in its ServiceAccount's
  namespace. So anything that may create pods in `berth` could
  run as `berth-kube-admin`. Today that is only the dashboard; a test asserts the
  workspace pod template never names any of them, and keeps `automount` off.
- **Accepted risk: the dashboard can mint cluster-admin.** Its one new right is
  a namespaced Role, `create` on `serviceaccounts/token` for exactly those four
  names (and `create` on Secrets, for the grants), but the approval check is in the dashboard's code, not the apiserver.
  A compromised dashboard reaches past `berth`. That is why the whole feature is
  opt-in (apply `kube-access.yaml`, create the Secret), and why the CIBA
  client is backchannel-only: its secret can start approvals, never sign anyone
  in.
- **The credential crosses the pod network** from the dashboard to the agent
  in plain HTTP, like every other agent call; the NetworkPolicy admits only the
  dashboard to :7682. The agent's update endpoint is unauthenticated, so a
  process *inside* the pod could forge one, which only writes a kubeconfig it
  already had to have.
- **The agent keeps the credential in the file, not in memory**: it writes
  `~/.kube/config` atomically (0600, dir 0700), backs up a kubeconfig it did not
  write, deletes its own at expiry if unchanged, and reports
  `kube: {access, expiresAt}` in `/healthz`. The card shows that as a
  *kubectl exec · until 14:32* chip (red for admin), so a live grant is never
  invisible. One request at a time; one nobody picks up expires after 10 min
  (`STALE_MS`).
- **`berth-kube`** (bash, curl and jq) exits 0 approved, 2 denied, 3 expired
  unanswered, 4 not enabled, 5 a request already waiting, 1 otherwise.
  `kubectl`, `helm` and `k9s` are in the image, pinned by version and sha256.
  It is written to be driven by an agent as well as typed:
  - **The match code without the wait.** Asking blocks until the answer, and
    an agent's foreground command shows its output only at exit, so the code
    it must relay would stay hidden until nobody needs it. `--print-code`
    exits 0 once the code is printed, and `berth-kube wait` then blocks for the
    answer with the exit codes above. `--no-wait` exits at once, before a code
    exists.
  - **The code is never lost.** `status`, and the exit-5 refusal, show the
    binding message, match code and passkey link while a request is pending.
  - **An ended grant is not `approved`.** The agent's view reads
    `grant-expired` once an approved grant is past `expiresAt`
    (`publicView()`), distinct from `expired` (nobody answered); `wait` on it
    exits 1.
  - **`--json`** (`status`, `wait` and the levels): stdout carries only the
    agent's view of the request, one JSON line per state change; prose and
    errors go to stderr.
- **Workspaces, and the standalone editor if it opts in.** The broker polls
  `app=berth-workspace` and `app=berth-editor` pods, but only those whose
  `workspace` container was started with `KUBE_ACCESS_ENABLE=1`
  (`kubeAccessPod()`), read from the pod spec, so a pod without it costs no
  request. A workspace gets it from the dashboard; the editor from
  `editor.yaml` (`"0"` here, the deployment sets `"1"`), with its agent port
  open to the dashboard. The approval names it `editor` in place of
  `repo@branch`, and the grant Secret is owned by the editor pod, so a
  rescheduled editor asks again. Its live grant shows beside the header's
  Editor link (`editorKube()` in `lib/editor.js`, in `/api/editor` as `kube`),
  as a workspace's shows on its card. Agent-mode pods are not the
  dashboard's.

Setup: an authz-proxy OIDC client with only the CIBA grant; the intents in
`k8s/kube-access-intents.example.yaml` (applied where authz-proxy runs), with
that client in `allowedRequesters`; `kubectl apply -f k8s/kube-access.yaml`; the
`berth-kube-access` Secret (`k8s/secrets.example.yaml`); restart the dashboard.

## Files (filebrowser sidecar)

Every workspace pod also runs [filebrowser](https://github.com/filebrowser/filebrowser)
in a second container, `files`, over the whole repo PVC (`/workspace`: every
branch checkout and `_home/`), proxied at `/files/<id>/` and linked as
**Files** on the card. `FILES_ENABLE=0` leaves new pods single-container;
`FILES_IMAGE` picks the image.

- **A sidecar, not a supervisord program.** A runaway agent that OOMs the
  workspace container is exactly when you want its files; the sidecar has its
  own (fixed, small) limits and restarts on its own. It sees only the PVC — the
  container layer (`~`, `/tmp`, `pgdata`) is the workspace container's alone.
- **A regular container, not a native sidecar.** An init container with
  `restartPolicy: Always` must start before the workspace does, so a failed
  pull of this image would hold every workspace at `PodInitializing`, which
  `deriveStatus()` never sees. It has **no probes** either: pod readiness is
  the workspace's UI status, and the proxy probes `/files/<id>/health` itself.
- **The workspace container is found by name, never index.** The kubelet
  orders `status.containerStatuses` by name, so `files` is listed before
  `workspace`. `workspaceContainer()`/`workspaceContainerStatus()` in
  `podTemplate.js` are what `sessions.js` reads; `metrics.js` counts only the
  workspace container against its limit.
- **`--noauth`, behind the same boundary as ttyd.** Ingress auth and the
  NetworkPolicy (port 7685) are the boundary; the command runner is disabled.
  It can read `_home/` (the Claude/Codex logins) — so can the terminal.
- **`--baseURL /files/<id>`**, so the proxy rewrites no body. The command
  replaces the image's `init.sh`; its database (one noauth admin, settings,
  signing key) is throwaway, on an emptyDir with the read-only root's `/tmp`.
- **The proxy supplies `X-Auth` on header-less GETs.** filebrowser
  authenticates downloads and previews with an `auth` cookie it sets at
  `Path=/`, and every workspace shares the dashboard's origin, so a second
  Files tab overwrote the first one's cookie with a token its sidecar could not
  verify (401). `filesToken()` mints the sidecar's own token from its noauth
  `/api/login` (cached per pod IP) and X-Auth wins over the cookie.
- **Upstream is archived** (2026-09-01; v2.63.23 is the last release, no more
  security fixes). Kept anyway: its own guidance for continued use — behind an
  authenticating proxy, command runner off, unprivileged, one directory
  mounted — is this deployment. FileBrowser Quantum was the alternative, but
  its config schema was still churning; moving is an image and args change.

## Storage

**One PVC per repo**, named `workspaceId(key)`, holding every branch:

```
/workspace/                 ← the repo's PVC
  _home/claude/             ← mounted at ~/.claude (subPath)
  _home/claude.json         ← ~/.claude.json symlinks here
  _home/codex/              ← CODEX_HOME
  _home/pi/                 ← PI_CODING_AGENT_DIR (~/.pi/agent symlinks here)
  _home/herdr/{config,state,home}/ ← editor only, with HERDR_ENABLE
  _home/herdr-core/{state,config}/ ← editor only, with HERDR_CORE_ENABLE
  _home/ssh/                ← editor only, with SSH_ENABLE: sshd host keys
  _home/git/{gh,ssh,gitconfig} ← editor only, with GIT_SYNC_ENABLE
  _home/ovis/               ← editor only, with OVIS_ENABLE: OVIS_STATE_DIR
  main/                     ← checkout
  feature-x/                ← checkout
```

Terminating a session **deletes the pod and keeps the PVC**, so the next session
on that repo starts warm (checkout, `node_modules`, uncommitted work intact).
PVCs are reclaimed only by `prune-pvcs.js` (CronJob, 30 days) or an explicit
`DELETE /api/workspaces/:name`, which refuses while a pod holds the volume.

### Changing storage granularity

`dashboard/lib/workspaceKey.js` is the only file to touch. Today:

```js
function workspaceKey({ repoUrl, branch }) { return repoId(repoUrl); }
```

For one PVC per repo **and** branch, return `` `${repoId(repoUrl)}#${branch}` ``.
The `_home/` prefix and per-branch directory layout already match what that
change implies, so nothing else moves.

### Resource profiles

Workspace CPU, memory and ephemeral-storage requests/limits are selected from a
resource profile at session creation. The initial `default` profile is seeded
from the `WORKSPACE_*_REQUEST`/`WORKSPACE_*_LIMIT` environment variables. The
dashboard UI and `/api/resource-profiles/*` manage profiles and the selected
default in an atomically-written JSON file on the existing dashboard config PVC
(`RESOURCE_PROFILES_PATH`). A running pod keeps its concrete resources across a
restart even if its named profile is later edited or deleted.

## Claude config (shared, via S3)

Each workspace has its own `~/.claude`, so config must be distributed. `~/.claude`
is ~80 MB, of which ~71 MB is `projects/` (transcripts) — a blind mirror is not
viable. A **curated allowlist** (~8 MB) is synced instead:

| Synced | Never synced |
|---|---|
| `settings.json`, `CLAUDE.md` | `projects/`, `sessions/`, `session-env/`, `tasks/` |
| `skills/`, `plugins/`, `agents/`, `commands/` | `shell-snapshots/`, `history.jsonl`, `cache/` |
| `.claude.json` (**stripped**, see below) | `uploads/`, `telemetry/`, `backups/`, `file-history/` |

The S3-backed `~/.claude/skills` directory is canonical. Workspace bootstrap
links `$CODEX_HOME/skills` and `$PI_CODING_AGENT_DIR/skills` to it so Claude
Code, Codex and pi (Ralph's included) discover the same skills without
duplicating them. On older PVCs, existing Codex-only or pi-only skills are
migrated into the canonical directory without overwriting same-named synced
skills before the link is created.

`.claude.json` is **merged, never overwritten**. On push, machine-specific and
cache keys are stripped (`projects`, `machineID`, `userID`, `cached*`, `*Cache`,
`last*`, …) — 61 keys reduce to ~19, 123 KB to ~3 KB. On pull, the remote doc is
merged *over* the local one and `projects` is preserved, so each pod keeps the
trust entry that lets Claude start without a dialog.

`settings.json` travels verbatim, with one exception: hook handlers that run
herdr's `herdr-agent-state` script (the editor's herdr integration) point at a
file that is not in the bundle, so they are machine-local. `push` and `status`
leave them out, and `pull` re-appends the local ones to what it fetched. A
`settings.json` without one is published byte for byte.

`skills/` has exceptions too, listed in `MACHINE_LOCAL` in the CLI: `skills/herdr`,
which the editor generates from its herdr binary, and the **image skills**.
`push` leaves them out; `pull` overlays, so it keeps the local copy. Their
names are reserved.

The image skills describe the pod, not the user, so they ship in the
workspace image rather than in S3: `workspace/skills/<name>/` is copied to
`/opt/berth/skills/` and `bootstrap/install-image-skills.sh` installs each into
`~/.claude/skills` on every boot (all three modes), after the pull and before
the Codex/pi links, replacing the previous copy. Today: `scratch-postgres` (the
local server and its `postgres`/`postgres` login) and `berth-config-sync`
(what is shared, ask before pushing, exit 3/4). A new one is a directory there
plus a `MACHINE_LOCAL` entry; a test fails on drift.

**The OAuth token is not in the bundle.** It rotates on its own every few
hours, and inside a version-counted bundle every refresh bumps
`manifest.json`, so everybody else's `push` fails the staleness check (exit 3)
for a change they never made. It lives in its own object with its own
generation counter — `AUTH_S3_BUCKET`/`AUTH_S3_KEY`, defaulting to
`<S3_BUCKET>/auth/token.json` — and a plain `pull` merges it back into
`~/.claude`, so a workspace bootstrap is still one command.

```bash
berth-config-sync claude pull     # workspace entrypoint, dashboard boot (config + token)
berth-config-sync claude push     # after editing in the config shell
berth-config-sync claude status   # local vs remote divergence
berth-config-sync claude token pull|push|status
berth-config-sync git setup|pull|push|status   # an editor user's git credentials
berth-config-sync rekey --new-key-file F       # change the encryption key
```

Exit codes: `0` ok, `1` error, `3` stale (remote moved since your last pull),
`4` forbidden by `CONFIG_PUSH_POLICY`.

The first argument is the group. Called through a symlink, the CLI takes the
group from that name: `claude-config-sync pull` is `claude pull`, `berth-git
push` is `git push`. Symlinks, not shell aliases, which agents and scripts do
not load. The `git` group is described under *Git credentials*.

**Missing is not the same as failed.** rclone exits 3/4 for "not found";
everything else (SigV4 mismatch from a wrong `S3_REGION`, `AccessDenied`, TLS,
DNS, no such bucket) is a real error and must surface. Collapsing the two made
`pull` print *no remote config found; nothing to pull* and exit **0** on an auth
failure, and made `push` skip its version check — a null manifest reads as an
empty remote — and clobber whatever was there. Missing does not always
arrive as an exit code, though: the server can answer a `cat` for an absent
key with an *empty body and exit 0*, so `catMaybe()` folds empty into
missing (every caller wants JSON; a zero-byte object is not JSON). The reverse
also happens: S3 refuses an unknown key with "…does not exist in our records",
so `isMissing()` rules out a refused request before reading the wording. Three
rules follow:

- `manifest.json` lives at the bucket **root**, entries under `S3_PREFIX`.
  Objects under the prefix with no manifest is a broken remote, not an empty
  one: `pull` says so and exits 1 instead of reporting nothing to do.
- An entry listed in the manifest but absent from the bucket warns, and the pull
  **does not advance** `lastPullVersion` — otherwise the next `push` looks
  up-to-date and overwrites entries it never saw.
- `status` never throws on an unreachable remote: it prints `remote error` (and
  `orphan objects`). It is the command you run to find out why.

### S3 (Garage, not AWS)

Transport is rclone, configured from env into a 0600 config file — not
`RCLONE_CONFIG_<NAME>_*` env vars (remote-name casing is ambiguous) and not an
inline connection string (which would put the secret key in `ps` output).

| Variable | Required | Default | Notes |
|---|---|---|---|
| `S3_ENDPOINT` | yes | — | Garage S3 API endpoint |
| `S3_ACCESS_KEY_ID` | yes | — | |
| `S3_SECRET_ACCESS_KEY` | yes | — | |
| `S3_BUCKET` | no | `claude-config` | |
| `S3_REGION` | no | `garage` | **Must match Garage's `s3_region`** — it is part of the SigV4 credential scope, so a mismatch fails as a signature error |
| `S3_PROVIDER` | no | `Other` | rclone has **no** `Garage` provider value; `Other` is correct |
| `S3_FORCE_PATH_STYLE` | no | `true` | Garage serves `endpoint/bucket/key`, not `bucket.endpoint/key` |
| `S3_PREFIX` | no | `config` | |
| `S3_ENCRYPTION_KEY` | no | — | Encrypts everything stored (see *Encryption*) |
| `S3_ENCRYPTION_REQUIRED` | no | — | `1`: refuse to use S3 without a key |
| `CLAUDE_JSON_PATH` | no | `$HOME/.claude.json` | Override; used by the seed Job |

Verified against a live S3-compatible server: path-style addressing
(`GET /claude-config?...` with the bucket in the path), SigV4 scope picking up
`S3_REGION`, a full push→pull round-trip, the staleness refusal, and the
push-policy gate. Note rclone with `provider = Other` issues **ListObjects v1**,
which Garage supports.

The **config shell** runs inside the dashboard pod (`/config-tty/`, a localhost
hop, so it opens instantly) with its own 1 Gi PVC as the working copy. S3 is the
distribution artifact. The UI links it as `/terminal/config/`, not the raw
`/config-tty/`: it is a terminal like any other, and going straight to ttyd
leaves a phone with no way to type Esc, Ctrl or a function key.

### The shared login: watchdog, and keeping it fresh

`dashboard/lib/tokenCheck.js` re-reads the expiry of the config shell's
`.credentials.json` every `TOKEN_CHECK_MS` (default 30 min) and the UI shows a
banner for anything but a healthy verdict. This is the copy that every *new*
workspace pulls at bootstrap, so when it goes bad the symptom is "every session
I start from now on cannot log in".

The check itself is an **offline read of the token's own expiry claim**, on
purpose: a network probe would turn any upstream blip into a false alarm, and
the only endpoint that could confirm the token *rotates* it.

#### Whoever refreshes publishes

That rotation is also why reporting alone was not enough. Refresh tokens
rotate, so when any holder renews, every other copy — including the one new
workspaces bootstrap from — is dead. Preventing pods from renewing is not
possible; claude renews on its own schedule inside a session nothing here
drives. So the invariant is not "one designated refresher" but:

> **whoever refreshes publishes, and everyone else adopts the newest.**

Nobody has to win a race, which is what makes the whole thing cheap:

| | does |
|---|---|
| `tokenRefresh.js` (dashboard, every `TOKEN_TRIGGER_MS`, default 10 min) | adopt anything newer; renew if inside `TOKEN_REFRESH_LEAD_MS`; publish if ours is fresher |
| `agent.js` (each workspace, off the readiness probe, ≥ `WORKSPACE_TOKEN_SYNC_MS`) | adopt anything newer; publish a renewal claude made in this pod |

Adoption is decided by `expiresAt`, never by the generation counter: expiry is
monotone under refresh, so a newer generation carrying an older token is a
regression. The counter only orders writes.

The dashboard renews by **running Claude Code**, not by calling the OAuth
endpoint. The direct call's one advantage is choosing the moment, which would
matter only if it had to get there first; what is left is an undocumented
endpoint and a hardcoded client id guarding a credential whose corruption locks
every workspace out at once. Two rungs, both supported surfaces:

1. `claude -p /usage` — reaches the backend (it returns live plan-usage
   figures, which cannot come from a cache; `claude auth status` by contrast is
   served from `.claude.json`'s cached `oauthAccount` and never touches the
   network) while invoking no model, so it spends no tokens and consumes none
   of the session quota it reports.
2. a one-line prompt — an unambiguous model call, for the case where `/usage`
   turns out not to exercise the auth path. It costs tokens, so it only fires
   within `TOKEN_REFRESH_DEADLINE_MS` of expiry.

Nothing in the dashboard writes the credentials file: it runs a trigger and
checks whether `expiresAt` advanced — the write is Claude Code's own. A failed
trigger is therefore harmless, and `TOKEN_AUTO_REFRESH=0` restores exactly the
report-only behaviour. `claude` is run from a pre-trusted scratch directory
(`TOKEN_REFRESH_DIR`), because `-p` in an untrusted directory blocks on the
trust dialog, which non-interactively is a hang.

Two things follow that are easy to get wrong:

- **Writers tolerate an unreadable auth object; readers never do.** A
  truncated write or a hand-created placeholder would otherwise fail the
  shape check on every future `token push`, so the one operation that could
  repair the remote is the one refused. `push` overwrites it (keeping the
  generation counter monotone); `pull` still errors rather than adopt it.
- **`token push` is not gated on `CONFIG_PUSH_POLICY`.** A workspace forced to
  refresh must be able to publish even under `dashboard`, or the rotation is
  lost and every later pull hands out a dead refresh token. The gate is the S3
  key's permissions on `AUTH_S3_BUCKET` — a *bucket*, because Garage grants key
  permissions per bucket and a prefix cannot express "may publish a token, may
  not touch the config".
- **`TOKEN_REFRESH_LEAD_MS` is clamped to twice `TOKEN_TRIGGER_MS`**, or a
  token can slide from "not yet due" to expired between two passes.

| state | meaning |
|---|---|
| `valid` / `unknown` | nothing shown (`unknown` = no expiry claim to check) |
| `expiring` | inside `TOKEN_WARN_MS` (default 24 h) of expiry **and** with no refresh token — a renewable token always expires within hours, and warning on that would pin the banner up permanently |
| `stale` | expired but renewable: normally transient now, since the next pass renews and publishes it; persistent `stale` means the refresh loop is failing |
| `expired` | expired with no refresh token: new workspaces cannot log in |
| `missing` / `unreadable` | no credentials file, or not parseable |

The verdict never contains the token itself, only `hasRefreshToken`. Live
workspaces are covered separately by the agent's `auth-failed` stage, and by its
`/auth` endpoint.

Agent-mode pods (see *Agent mode*) stay out of this exchange by default: they
neither pull the shared login nor sync it.

### Encryption (opt-in, `S3_ENCRYPTION_KEY`)

With a key set, everything the CLI stores (manifest, config entries, Claude
token, git credentials) is encrypted before it leaves the pod, so a leaked S3
key or a copy of Garage's disks does not give away the logins. Meant for
editors that belong to somebody else: one bucket **and** one key each. The
owner's bucket has none.

- **rclone's `crypt`, not our own.** `rcloneConfigBody()` puts a crypt remote
  named `cfg` over the S3 one, so every path and call site is the same with and
  without a key. Contents only: object names stay readable.
- **The key** is at least 32 characters without whitespace (`openssl rand
  -base64 32`), in the same Secret as the S3 credentials, so every pod that
  gets those gets it. Every pod sharing a bucket needs the same one; with
  `CONFIG_PUSH_POLICY` in use, that is both Secrets. It never reaches argv, a
  log or `status`, which says only `on`, `off` or what is wrong.
- **Never plain text by accident.** A wrong key, or a key on plain data, makes
  rclone fail. *No* key on encrypted data does not: it would parse as a corrupt
  object, which a push repairs by overwriting it. `rclone()` recognises the
  header and throws, `--force` included. An empty bucket has no header, hence
  `S3_ENCRYPTION_REQUIRED=1`: set it in the manifest, apart from the Secret, so
  losing the Secret's key stops the sync. At boot all of these warn, and the
  pod starts without synced data.
- **`rekey`** moves a bucket to a new key, or from plain to encrypted. It alone
  takes keys from files: `--new-key-file`, and `--current-key-file`, which
  defaults to `S3_ENCRYPTION_KEY` (neither: the data is plain). So it works in
  the pod, and outside it with just the `S3_*` settings. It checks every object
  before writing any and reads each one back; running it again finishes an
  interrupted run. Afterwards change the Secret and restart the pods: until
  then their syncs fail with *wrong key* and change nothing.
- **Losing the key loses the data.** Keep a copy outside the cluster.
- **What it is not**: protection from anyone who can read the Secret or enter
  the pod, nor from objects being deleted or rolled back. The bucket per user is
  still what separates them.

### `CONFIG_PUSH_POLICY`

Set on the dashboard Deployment; propagated to workspace pods.

| Value | Effect |
|---|---|
| `any` (current) | Any pod may push |
| `dashboard` | Workspaces get read-only S3 credentials; only the config shell writes |
| `additive` | Pods may push `skills/`, `agents/`, `commands/` only |

Enforced in two layers, so it is not merely advisory: the CLI refuses, **and**
`buildWorkspacePodManifest()` hands out `claude-config-s3-ro` instead of
`claude-config-s3-rw` whenever the policy is not `any`. Both S3 users are
provisioned up front, so flipping the value and restarting the dashboard is the
whole change.

Pushes are per-entry and carry an optimistic version check against the remote
`manifest.json`: if the remote moved since your last pull, the push fails with
exit 3 rather than silently clobbering. Use `--force` to override. (This is a
compare-and-swap on a version counter, not an atomic S3 precondition — a
narrow TOCTOU window remains.)

## API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/info` | Namespace, workspace image, `metricsAvailable`, defaults, `kubeAccess` (enabled, TTLs) |
| `GET` | `/api/editor` | The standalone editor: `{url, status, terminalUrl, kube}` (`running`/`starting`/`down`/`unknown`; `terminalUrl` is `/terminal/editor/` when it runs herdr, else null; `kube` a live kubectl grant, else null), or `{url: null}` without `EDITOR_URL` |
| `GET` | `/api/repos`, `/api/branches?repo=` | GitHub listing |
| `GET` | `/api/sessions`, `/api/sessions/:id` | 30 s cache, skipped while anything is unsettled; each session carries `terminalUrl`, `codexUrl`, `filesUrl`, (once discovered) `claudeUrl`, and with Ralph enabled `ralphUrl` + `ralph`; `kube` while a kubectl grant is live |
| `POST` | `/api/sessions` | **202** / 400 / **409** / 429 |
| `GET` · `PUT` · `DELETE` | `/api/resource-profiles/*` | Manage PVC-backed requests/limits and the startup default |
| `DELETE` | `/api/sessions/:id` | 202; keeps the PVC unless `?deletePvc=true` |
| `POST` | `/api/sessions/:id/restart` | 202 |
| `GET` | `/api/sessions/:id/logs?tail=N` | `text/plain`; the UI polls this into a per-card panel |
| `GET` | `/api/sessions/:id/health` | The in-pod agent's `/healthz`, verbatim; always **200**, since "no answer" is a result to render |
| `POST` | `/api/sessions/:id/ralph/start` | Start the supervised Ralph daemon via the agent: **202**, or 200 if a Ralph UI already answers; 404 unless Ralph is enabled for the pod, 409 without a pod IP, 502 if the agent fails |
| `GET` | `/api/workspaces` · `DELETE /api/workspaces/:name` · `POST /api/workspaces/prune` | PVC view |
| `GET` | `/api/resources` | metrics-server, or `{source:"unavailable"}` with **200** |
| `GET` | `/api/disk` | Per-PVC; live via the agent, else the `last-used-bytes` annotation |
| `GET` | `/api/config/status` · `POST /api/config/push` | Config sync |
| `GET` | `/api/config/token` | Watchdog verdict + auto-refresh state; `?fresh=1` re-checks now |
| `POST` | `/api/config/token/refresh` | Run a maintenance pass now; `?force=1` renews even when not due |
| `GET` | `/terminal/:id/` | User-facing ttyd wrapper with mobile shortcut and function-key drawer; `:id` is a workspace, `config` for the shared-config shell, or `editor` for the standalone editor's herdr (404 without `EDITOR_URL`) |
| `ALL` | `/tty/:id/*`, `/codex/:id/*`, `/config-tty/*` | Proxied (incl. WebSocket upgrade) |
| `ALL` | `/editor-tty/*` | The editor's herdr ttyd, via its Service (incl. WebSocket upgrade); a self-refreshing page until it answers, 404 without `EDITOR_URL` |
| `ALL` | `/files/:id/*` | filebrowser, proxied; `X-Auth` added to header-less GETs. Sessions carry `filesUrl` only when their pod has the sidecar |
| `ALL` | `/code/:id/*` | code-server, proxied with the prefix stripped (incl. WebSocket upgrade); a self-refreshing page until it answers, 404 for a pod started without `CODE_ENABLE` |
| `GET` | `/ralph/:id/*` | Ralph's web UI, proxied; 404 unless `RALPH_ENABLE`, a self-refreshing *not running yet* page until it answers |
| `GET` | `/welcome` | The Berth landing page (`landing.html`); everything else falls through to the dashboard SPA |

## Kubernetes

Pods are labelled `app=berth-workspace` and carry the repo/branch as sanitised
label slugs plus full values in `berth.kieffer.me/*` annotations (label values
cannot hold a URL or a branch with slashes). **There is no `state.json`** —
Kubernetes is the source of truth, with a 30 s in-memory cache that is bypassed
whenever a pod is `starting`/`terminating` or a write just happened.

RBAC is a **namespaced Role** in `berth`. Two deliberate omissions:

- **`pods/exec`** — the obvious way to run `df` in a workspace, and also a root
  shell into every workspace held by an internet-facing service. The in-pod
  agent replaces it.
- **`pods/status`** — `get`/`list` on `pods` already returns `.status`; the
  subresource only matters for *writing* status.

`create` on pods is inherently escalation-adjacent (it can mount any Secret in
the namespace). Keep the Role namespaced, never a ClusterRole, and keep the
ingress auth middleware.

With kubectl access applied (`k8s/kube-access.yaml`), the dashboard also holds
a second namespaced Role: `create` on `serviceaccounts/token`, limited by
`resourceNames` to the four `berth-kube-*` level accounts, and `create` on
Secrets (each token is bound to one, owned by the requesting pod; `create`
cannot be narrowed by name, and adds little to `create pods`), and `get` on the
one ConfigMap listing where `exec` is refused. Those four are bound
cluster-wide (up to `cluster-admin`): the ClusterRoleBindings are theirs,
never the dashboard's. See *kubectl access*.

**The quota counts workspace pods only.** A ResourceQuota cannot select by
label, so workspace pods carry the `berth-workspace` PriorityClass (value 0, no
preemption: it changes no scheduling) and `berth-workspaces` is scoped to it —
the standalone editor shares the namespace and must not draw from it. A
PriorityClass-scoped quota may track only pod resources, so the PVC count is a
second, unscoped quota (`berth-workspace-pvcs`), which the editor's PVC does
count against. The PriorityClass must exist before the dashboard creates a
pod; a workspace started before it simply goes uncounted until replaced.

## Key constraints

- Workspaces are **bare Pods with `restartPolicy: Always`**, not Deployments. An
  OOMKill restarts the container in place: same pod IP (the proxy cache stays
  valid), PVC stays attached, checkout survives. A Deployment would try to
  reschedule, and the RWO iSCSI volume is node-bound, so that stalls on
  `Multi-Attach`.
- **Node loss leaves a workspace `Failed`, not rescheduled.** This is intended;
  the UI shows it with a Replace button.
- **Replace is slow.** iSCSI detach/attach can take 30–60 s, and `Pending:
  Multi-Attach error` during that window is normal. The pod's Warning events are
  surfaced as `session.message` so it does not look like a hang.
- `MAX_WORKSPACES` (default 4) returns **429**; a `ResourceQuota` is the backstop.
- `WORKSPACE_TIMEZONE` (an IANA name, empty by default) is injected as `TZ` into
  workspaces started afterwards; empty injects nothing and the image stays on
  UTC. It is not validated: glibc falls back to UTC on a name it does not know.
- ttyd is told its own base path (`TTY_BASE_PATH=/tty/<id>`) because it bakes
  that path into the JS it serves. The proxy therefore rewrites nothing — do not
  add prefix-stripping without also rewriting the response body. The
  user-facing `/terminal/<id>/` page embeds this raw endpoint same-origin so it
  can add mobile keys without forking or rewriting ttyd.
- **The key drawer never focuses the terminal, and never overlays it.** Focusing
  xterm's hidden textarea is what makes Android raise the soft keyboard, so
  opening the drawer or tapping a key only restores focus the iframe already
  had (`refocusTerminal()`); `term.input()` needs no focus. The drawer is a flow
  sibling of the iframe rather than a fixed overlay, and the page is `100dvh`
  minus a measured soft-keyboard inset (`--keyboard-inset`), so both the keys
  and the terminal's last lines stay above the keyboard instead of behind it.
  Never size the body to `visualViewport.height` directly: on Android Chrome
  that is the large viewport with the toolbar retracted, so the whole drawer
  lands below the fold and the panel opens invisible.
- The dashboard runs **1 replica**: the TTL and proxy-target caches are
  in-process.
- Pin `WORKSPACE_IMAGE` to an immutable tag once the image settles; with
  `:latest` + `Always`, every workspace start can pay a multi-GB re-pull.

## Development

```bash
cd dashboard && npm install
npm test                                  # pure-function tests, no cluster needed
NAMESPACE=berth node server.js              # runs against your kubeconfig

./docker-push.sh                          # both images (local/out-of-band)
./docker-push.sh dashboard --rollout      # one, then restart the dashboard
./docker-push.sh workspace --latest       # force :latest off a dirty branch
kubectl apply -f k8s/dashboard.yaml -f k8s/networkpolicy.yaml -f k8s/cleanup-cronjob.yaml
kubectl apply -f k8s/editor.yaml          # the standalone editor (code.kieffer.me), after networkpolicy.yaml
```

### Images

CI builds run through the cluster's Tekton pipeline, configured by
`.k8s-build.yaml`. Names follow the cluster convention `<registry>/<repo>/<name>`:

| | |
|---|---|
| `registry.kieffer.me/berth/dashboard` | `dashboard/Dockerfile` |
| `registry.kieffer.me/berth/workspace` | `workspace/Dockerfile` |

Three things about the build that are easy to get wrong:

- **Both builds use the repo root as context** (`context: .`), because each
  `COPY`s `shared/berth-config-sync/`. Neither can be scoped to its own
  subdirectory. `.dockerignore` is what keeps that context small.
- **The dashboard build needs `npm.kieffer.me`.** `@authz-proxy/sdk` is a
  hard dependency (anonymous reads, scoped by `dashboard/.npmrc`), so an
  unreachable registry fails the dashboard build. The workspace image only
  installs Ralph from it, best-effort.
- **`shared/**` appears in both `paths` filters**, so a change to
  `berth-config-sync` rebuilds both images — it ships inside each.

`docker-push.sh` mirrors the same naming (`REGISTRY`, `REPO_NAME`) and the same
`:latest`-only-on-`main` policy, so a local build and a pipeline build are
interchangeable. Keep the two in sync if either changes.

Secrets: see `k8s/secrets.example.yaml` (`github-ssh-key`,
`claude-config-s3-rw`, `claude-config-s3-ro`).

## Bundled workspace tooling

`kubectl`, `helm` and `k9s` are in the image, each pinned by version and
sha256 (`KUBECTL_*`, `HELM_*`, `K9S_*` in the Dockerfile; bump both together),
with `jq` for `berth-kube`. They hold no credential until a request is
approved; see *kubectl access*.

The workspace image also carries `gh` (GitHub CLI, pre-authenticated from the
same PAT used for cloning) and Playwright, with a `playwright-mcp` MCP server
registered in the shared `~/.claude.json` bundle for browser automation from
inside a session. `playwright`, `@playwright/mcp` and `@playwright/cli` are
separate globals that each bundle and launch their own pinned
`playwright-core`/chromium revision, so the Dockerfile installs the browser
through *each* package's own
`playwright-core` — installing it once through the `playwright` CLI alone
leaves the MCP server's pinned revision missing. The MCP config launches the
`playwright-mcp` binary already on `PATH` rather than `npx -y
@playwright/mcp@latest`, which would re-fetch from the registry on every start
and could lose the race against the connect timeout during bootstrap. That
binary is linked into `/usr/local/bin`: Claude Code launched from code-server
or supervisord has no nvm on its PATH and otherwise fails to start the server.

**GPU rendering** is optional, and off unless the pod is given a render node
(in the reference cluster, by requesting `devic.es/dri` from
generic-device-plugin). `entrypoint.sh` then makes `/dev/dri/renderD*`
writable, whatever the host's render GID. Chromium still renders in software
unless it is launched with `--use-angle=vulkan --enable-features=Vulkan
--ignore-gpu-blocklist`; the default headless shell accepts them too.
`--use-angle=gl-egl` silently falls back to SwiftShader. Pass the flags only
when the render node is writable: without one they select llvmpipe, which made
an ordinary click-and-screenshot step 2.5x slower. On an Intel UHD 630, WebGL
ran 19x to 69x faster than SwiftShader and ordinary pages no faster. Pixels
differ between renderers, so keep exact screenshot comparisons on software.

Claude Code (`CLAUDE_CODE_VERSION`) and Codex (`CODEX_VERSION`, see *Codex*)
are both updated at boot, default `latest`, so the image's versions are only
where a pod starts.

pi is `@earendil-works/pi-coding-agent` (bin `pi`), Ralph's harness —
**not** `@mariozechner/pi-coding-agent`, its deprecated predecessor frozen at
0.73.1, which Ralph rejects. Ralph accepts only `>=1.1.0 <2`, so pi is held to
the 1.x line rather than `latest`: the Dockerfile installs `@1`, and
`entrypoint.sh` reinstalls `PI_VERSION` (dashboard setting, default `1`, an npm
range or version) on every boot unless the installed version equals it. pi
itself has no install scripts, but two of its dependencies do (`@google/genai`,
`protobufjs`). It is a terminal tool only: no supervisord program, proxy
route or readiness gate (Ralph's daemon starts it as its own process).

herdr (`herdrdev/herdr`, one static binary pinned by `HERDR_VERSION`) is in
the image too, but only the standalone editor runs it, and only with
`HERDR_ENABLE` — see *herdr* under *Editor (standalone)*.

**npm 11 runs no install script it was not told to.** A package missing from
`--allow-scripts` only warns (`install-scripts not yet covered by
allowScripts`) and installs without it, which for claude-code means a
placeholder in place of the real binary. Every global install, at build and at
boot, therefore passes its own allowlist, and the build and boot lists must
cover the same packages: `@anthropic-ai/claude-code` and pi's
`@google/genai,protobufjs`. Ralph's tree has none.

**pi's login lives on the PVC**, like `CODEX_HOME`: `$HOME` is the container
layer, so otherwise every container restart logged it out and the autostarted
Ralph daemon failed its next batch. pi moves all of `~/.pi/agent` (auth,
`models.json`, settings, sessions) with `PI_CODING_AGENT_DIR`, set on the pod
to `/workspace/_home/pi`, and `entrypoint.sh`'s `persist_home` links
`~/.pi/agent` there too, for anything that drops the variable, merging anything
already on the container layer without overwriting the PVC's.

`@playwright/cli` (`playwright-cli`) is how Ralph has a **pi** agent check a
screen, pi having no MCP; `ralph doctor` warns without it. It pins a third
`playwright-core`, so its Chromium is installed through that core too. Left
alone it launches the *branded* Chrome channel, which the image lacks, so the
image sets `PLAYWRIGHT_MCP_BROWSER=chromium` — it reads the MCP server's
variables, and the MCP server already runs `--browser chromium`. It is linked
into `/usr/local/bin`, since the Ralph daemon's supervisord PATH has no nvm.

## Postgres

Each workspace runs its own Postgres on `localhost:5432` (`postgres`/`postgres`),
`PGDATA=/home/ubuntu/pgdata` on the **container layer**, so every pod start gets
a fresh, empty cluster. Local socket: `psql -h /home/ubuntu/pgdata -U postgres`
(trust auth) — `/var/run/postgresql` is owned by the distro `postgres` user and
cannot be chowned in-container. Anything worth keeping belongs in the repo.
Agents learn all this from the image's `scratch-postgres` skill (see *Claude
config*).
