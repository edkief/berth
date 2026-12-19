#!/usr/bin/env node
'use strict';

/**
 * Tiny in-pod agent. Zero dependencies, binds 0.0.0.0:7682.
 *
 * This exists so the dashboard never needs `pods/exec` RBAC -- exec is a root
 * shell into every workspace, held by an internet-facing service. A ~100 line
 * HTTP endpoint behind a NetworkPolicy gets the same data.
 *
 *   GET /livez    the workspace is salvageable in place (see live())
 *   GET /healthz  readiness: bootstrap finished AND `claude remote` is running
 *                 (in editor mode: bootstrap finished AND code-server answers;
 *                 in agent mode: bootstrap finished AND AGENT_RUNNER_HEALTH_URL
 *                 answers 2xx)
 *   GET /disk     df of the workspace volume
 *   GET /session  what this pod is working on
 *
 * With RALPH_ENABLE set, /healthz and /session also carry `ralph`: whether
 * Ralph's web UI is answering, where its latest run stands, whether the
 * checkout is set up for it, and what supervisord says about its daemon.
 *
 *   POST /ralph/start  start the supervised `ralph daemon` (202)
 *
 * With KUBE_ACCESS_ENABLE set, /kube/* carries `berth-kube`'s request for an
 * approved kubectl credential (see kube-access.js), and /healthz reports a
 * live grant as `kube: {access, expiresAt}`.
 */

const http = require('http');
const fs = require('fs');
const { join } = require('path');
const { execFileSync, execFile } = require('child_process');
const { createKubeAccess } = require('./kube-access');

const PORT = Number(process.env.AGENT_PORT || 7682);
// Bootstrap state lives in a uid-1000-owned dir on the container layer:
// /run is root-owned, and this must not land on the PVC.
const STATE_DIR = process.env.WORKSPACE_STATE_DIR || '/home/ubuntu/.workspace-state';
const STAGE_FILE = `${STATE_DIR}/stage`;
const DIR_FILE = `${STATE_DIR}/dir`;
const ERROR_FILE = `${STATE_DIR}/error`;
const READY_FILE = `${STATE_DIR}/ready`;
const TMUX_SESSION = 'claude';
const SESSION_NAME = process.env.CLAUDE_SESSION_NAME || '';
const HOME = process.env.HOME || '/home/ubuntu';
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || `${HOME}/.claude`;
const CREDENTIALS_FILE = `${CLAUDE_DIR}/.credentials.json`;

// How long claude may take to appear in /proc after the pane launch before we
// call it a failed launch rather than a slow one. npm install + first run on a
// cold container layer is the slow case this has to clear.
const LAUNCH_TIMEOUT_MS = Number(process.env.WORKSPACE_LAUNCH_TIMEOUT_MS || 180000);

// Self-heal knobs. Claude is launched by entrypoint.sh with `send-keys` into
// the tmux pane, NOT by supervisord -- so nothing respawns it when it dies.
// The agent does: relaunch in place a few times, then fail /livez so the
// kubelet restarts the container (restartPolicy: Always, PVC stays attached).
const SELF_HEAL = process.env.WORKSPACE_SELF_HEAL !== '0';
const RELAUNCH_MAX = Number(process.env.WORKSPACE_RELAUNCH_MAX || 3);
const RELAUNCH_BACKOFF_MS = Number(process.env.WORKSPACE_RELAUNCH_BACKOFF_MS || 30000);

// Shared-login sync. See maintainToken(). Off by default in an agent pod
// (WORKSPACE_MODE=agent), which brings its own credential; entrypoint.sh
// exports the same default, and this one holds for an agent started by hand.
const TOKEN_SYNC = process.env.WORKSPACE_MODE === 'agent'
    ? process.env.WORKSPACE_TOKEN_SYNC === '1'
    : process.env.WORKSPACE_TOKEN_SYNC !== '0';
const TOKEN_SYNC_MS = Number(process.env.WORKSPACE_TOKEN_SYNC_MS || 300000);
// Floor for the forced sync an auth failure asks for, so a pod that cannot log
// in spawns rclone every 30s rather than on every probe.
const TOKEN_SYNC_FORCE_MS = 30000;

let missingSince = null;   // first probe that saw the session gone
let relaunches = 0;
let lastRelaunchAt = 0;
let launchingSince = null; // first probe that saw stage=starting without claude
let tokenSyncAt = 0;
let tokenSyncRunning = false;
let tokenSyncError = null;
let lastTokenSync = { at: null, adopted: false, published: false, error: null };
let claudeUrl = null;

const kubeAccess = createKubeAccess({
    enabled: process.env.KUBE_ACCESS_ENABLE === '1',
    // The first entry of a KUBECONFIG list, where kubectl writes too.
    kubeconfigPath: (process.env.KUBECONFIG || '').split(':')[0] || `${HOME}/.kube/config`,
});

// The standalone editor (WORKSPACE_MODE=editor, k8s/editor.yaml) runs this
// image with no bootstrap `claude remote`. Its readiness gates a real Service,
// so it means exactly "bootstrap done and code-server answers" -- probed on a
// timer, like Ralph, so a wedged code-server never slows a probe answer.
const EDITOR_MODE = process.env.WORKSPACE_MODE === 'editor';
const CODE_PORT = Number(process.env.CODE_PORT || 7686);
const CODE_PROBE_MS = Number(process.env.CODE_PROBE_MS || 3000);
let codeServer = { up: false, reason: 'not checked yet', checkedAt: null };

// An agent pod (WORKSPACE_MODE=agent) runs no bootstrap `claude remote`
// either: supervisord runs a caller-supplied runner ([program:agent-runner]),
// and readiness is its health URL answering 2xx, probed on a timer like
// code-server's. Liveness fails only once a runner that was up has stayed down
// for RUNNER_DOWN_MS -- long enough for supervisord's own restart of a crash
// to land first, so only a runner that cannot come back costs a container.
const AGENT_MODE = process.env.WORKSPACE_MODE === 'agent';
const RUNNER_HEALTH_URL = process.env.AGENT_RUNNER_HEALTH_URL || '';
const RUNNER_PROBE_MS = Number(process.env.AGENT_RUNNER_PROBE_MS || 3000);
const RUNNER_DOWN_MS = Number(process.env.AGENT_RUNNER_DOWN_MS || 120000);
let runner = { up: false, reason: 'not checked yet', checkedAt: null };
let runnerDownSince = null; // first probe that saw the runner down after ready

// Ralph's daemon runs headless under supervisord (`[program:ralph]`), which
// does not autostart it: the agent starts it once per container when the
// checkout is set up for Ralph, and whenever the dashboard asks. Everything
// about it is probed on a timer rather than per request, so a wedged ralph or
// supervisorctl can never slow a readiness answer.
const RALPH_ENABLED = /^(1|true|yes|on)$/i.test(process.env.RALPH_ENABLE || '');
const RALPH_UI_PORT = Number(process.env.RALPH_UI_PORT || 4280);
const RALPH_UI_BASE_PATH = (process.env.RALPH_UI_BASE_PATH || '').replace(/\/+$/, '');
const RALPH_PROBE_MS = Number(process.env.RALPH_PROBE_MS || 5000);
// The one place the config's location is decided: relative to the checkout.
// Its presence means "this repo uses Ralph", so the daemon autostarts.
const RALPH_CONFIG = 'ralph.config.json';
const RALPH_PROGRAM = 'ralph';
const RALPH_LOG = '/var/log/supervisor/ralph.log';
// Container layer, like READY_FILE: a restarted agent must not revive a
// daemon the user shut down, but a restarted container autostarts again.
const RALPH_AUTOSTARTED_FILE = `${STATE_DIR}/ralph-autostarted`;
let ralph = { ui: false, reason: 'not checked yet', checkedAt: null };
let ralphSetup = { configured: false, daemon: null, lastStart: null };
let ralphStarting = false;

// What `claude remote` actually prints once it has registered:
//
//     Continue coding in the Claude mobile app or
//     https://claude.ai/code?environment=env_01HU1hDuzwnSKSL75Um5vukD
//
// The id is the *environment*, not a session -- claude.ai resolves it to the
// live remote session. The older `/code/session_<id>` path form is matched too
// so an image running a different claude keeps working.
const CLAUDE_SESSION_URL_RE =
    /https:\/\/claude\.ai\/code(?:\?environment=env_[A-Za-z0-9_-]+|\/session_[A-Za-z0-9_-]+)/g;

/**
 * Terminal failures a *login* fixes. Claude prints these and exits (or sits at
 * a prompt), so the process is simply absent from /proc -- indistinguishable
 * from "still starting" unless the pane is read. Reporting them as
 * "starting Claude..." forever is the bug these patterns exist to fix.
 *
 * Kept narrow on purpose: a false positive marks a healthy workspace failed.
 */
const AUTH_PATTERNS = [
    /invalid api key/i,
    /please run\s*\/login/i,
    /run\s*`?\/login`?/i,
    /\blogin required\b/i,
    /authentication (failed|error|required)/i,
    /oauth (token )?(expired|revoked|invalid)/i,
    /(session|token|credentials) (has |have )?expired/i,
    /refresh token (is )?(expired|invalid)/i,
    /401 unauthorized/i,
    /\bunauthorized\b.*\b(token|api|auth)/i,
    /credit balance is too low/i,
];

function readFile(file) {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; }
}

function sh(cmd, args) {
    try {
        return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
        return null;
    }
}

function tmuxSessionExists() {
    try {
        execFileSync('tmux', ['has-session', '-t', TMUX_SESSION], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

// The launch command itself never ran: a missing binary, or a claude too old
// for `remote` / `--spawn`. Deliberately does NOT match a generic `Error:`.
const LAUNCH_FAILURE_RE = /command not found|unknown (?:option|command)|error: unknown/i;

function capturePane({ history = false } = {}) {
    const args = ['capture-pane', '-t', TMUX_SESSION, '-p'];
    // The Remote Control URL is printed once during startup. Join wrapped
    // lines and include scrollback so it remains discoverable after work has
    // pushed the banner out of the visible pane.
    if (history) args.push('-J', '-S', '-');
    return sh('tmux', args) || '';
}

function extractClaudeUrl(text) {
    const matches = String(text || '').match(CLAUDE_SESSION_URL_RE);
    return matches?.at(-1) || null;
}

function discoverClaudeUrl() {
    const found = extractClaudeUrl(capturePane({ history: true }));
    if (found) claudeUrl = found;
    return claudeUrl;
}

function withClaudeUrl(result) {
    return { ...result, claudeUrl: discoverClaudeUrl() };
}

/**
 * Is the bootstrap-launched `claude remote` running?
 *
 * Matched on `remote` + `--name <CLAUDE_SESSION_NAME>`, not on "any claude":
 * a user running their own `claude` in a second window must not hold the pod
 * ready, and quitting that instance must not take the pod out of service.
 *
 * Read from /proc rather than pgrep: procps is not an explicit image
 * dependency, and this needs no child process on a 3s probe.
 */
function claudeRemoteRunning() {
    let entries;
    try { entries = fs.readdirSync('/proc'); } catch { return false; }
    for (const pid of entries) {
        if (!/^\d+$/.test(pid)) continue;
        let cmdline;
        try { cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
        const argv = cmdline.split('\0').filter(Boolean);
        if (!argv.some((a) => /claude/.test(a))) continue;
        if (!argv.includes('remote')) continue;
        if (SESSION_NAME && !argv.includes(SESSION_NAME)) continue;
        return true;
    }
    return false;
}

/** Is ttyd up? Once it is, the terminal is reachable even if claude is not --
 * which is the only way a user can run /login to fix an expired token. */
function ttydRunning() {
    let entries;
    try { entries = fs.readdirSync('/proc'); } catch { return false; }
    for (const pid of entries) {
        if (!/^\d+$/.test(pid)) continue;
        let cmdline;
        try { cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
        if (/(^|\/)ttyd\0/.test(cmdline)) return true;
    }
    return false;
}

/**
 * The OAuth token as this pod sees it. Expiry is read, never validated against
 * the API: claude refreshes the token itself, and a network probe from a
 * readiness path would make the probe fail on an unrelated outage.
 */
function credentials() {
    let raw;
    try { raw = fs.readFileSync(CREDENTIALS_FILE, 'utf8'); } catch {
        return { present: false, expiresAt: null, expired: false };
    }
    let doc;
    try { doc = JSON.parse(raw); } catch {
        return { present: true, parseError: true, expiresAt: null, expired: false };
    }
    const oauth = doc.claudeAiOauth || doc.oauth || {};
    const expiresAt = Number(oauth.expiresAt) || null;
    return {
        present: true,
        expiresAt,
        expired: expiresAt !== null && expiresAt <= Date.now(),
        subscriptionType: oauth.subscriptionType || null,
        // A refresh token is what lets claude renew an expired access token on
        // its own, so "expired" alone is not yet a login failure.
        hasRefreshToken: Boolean(oauth.refreshToken),
    };
}

/** First pane line matching a known auth failure, or null. */
function paneAuthFailure(pane) {
    for (const line of pane.split('\n')) {
        if (AUTH_PATTERNS.some((re) => re.test(line))) return line.trim();
    }
    return null;
}

/**
 * Why claude is not running, when it should be. Returns an auth-failed result
 * or null. Checked before the relaunch ladder: retyping the launch command, or
 * restarting the container, cannot fix an expired login, and looping on it just
 * buries the one message the user needs to see.
 *
 * A pane message is conclusive immediately. The credentials file is only
 * circumstantial -- claude may simply not have started yet, and an
 * ANTHROPIC_API_KEY setup has no OAuth file at all -- so those verdicts wait
 * out a grace period and stand down entirely when the environment carries a
 * credential (see envAuthenticated()).
 */
const CRED_GRACE_MS = 30000;

/**
 * Credentials claude takes from the environment, ahead of the OAuth file: an
 * API key, or a long-lived token from `claude setup-token`. Either one makes
 * a missing or expired credentials file irrelevant.
 */
function envAuthenticated(env = process.env) {
    return Boolean(env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN);
}

/**
 * Keep this pod's copy of the shared login in step with S3.
 *
 * Two directions, and the second is the one that matters. Refresh tokens
 * rotate: when claude in *this* pod renews, the copy every other holder has --
 * including the one every new workspace bootstraps from -- is dead. Publishing
 * the renewal is what repairs that. Preventing pods from refreshing is not an
 * option; claude renews on its own schedule, inside a session we do not drive.
 * So the rule is the same everywhere: whoever refreshes publishes, and
 * everyone else adopts the newest.
 *
 * Driven off the readiness probe rather than its own timer -- the kubelet is
 * already calling every few seconds, and a second clock is one more thing to
 * get wrong. Fire-and-forget, so a slow bucket never delays a probe.
 *
 * `token push` is a no-op unless this pod's copy is strictly fresher, so the
 * usual cost of a pass is two reads. Under a read-only S3 key the push fails;
 * that is logged once per distinct error rather than every five minutes, and
 * is the reason AUTH_S3_BUCKET exists as a separate bucket.
 */
function maintainToken(force = false) {
    if (!TOKEN_SYNC || !process.env.S3_ENDPOINT) return;
    if (tokenSyncRunning) return;
    if (Date.now() - tokenSyncAt < (force ? TOKEN_SYNC_FORCE_MS : TOKEN_SYNC_MS)) return;
    tokenSyncAt = Date.now();
    tokenSyncRunning = true;

    const parse = (out) => { try { return JSON.parse(out); } catch { return {}; } };
    const opts = { timeout: 60000, encoding: 'utf8' };

    execFile('berth-config-sync', ['claude', 'token', 'pull', '--json'], opts, (pullErr, pullOut) => {
        const adopted = Boolean(parse(pullOut).adopted);
        if (adopted) console.log('[agent] adopted a newer shared token from S3');

        execFile('berth-config-sync', ['claude', 'token', 'push', '--json'], opts, (pushErr, pushOut) => {
            tokenSyncRunning = false;
            const published = Boolean(parse(pushOut).pushed);
            if (published) console.log('[agent] published this pod\'s token refresh to S3');

            const err = pullErr || pushErr;
            const message = err ? String(err.message).split('\n')[0].slice(0, 200) : null;
            // Same failure every five minutes is noise; a new one is news.
            if (message && message !== tokenSyncError) {
                console.warn(`[agent] token sync: ${message}`);
            }
            tokenSyncError = message;
            lastTokenSync = { at: new Date().toISOString(), adopted, published, error: message };
        });
    });
}

function authFailure(absentForMs = Infinity, pane = capturePane()) {
    const hit = paneAuthFailure(pane);
    if (hit) {
        return { reason: hit, detail: tail(pane) };
    }
    if (absentForMs < CRED_GRACE_MS || envAuthenticated()) return null;

    const creds = credentials();
    if (!creds.present) {
        // Step 0 of the ladder: another holder may have published a login
        // since this pod bootstrapped. Ask for it now -- the next probe
        // re-evaluates, and an adopted token clears this without a restart.
        maintainToken(true);
        return {
            reason: 'no Claude credentials in this workspace',
            detail: `${CREDENTIALS_FILE} is missing; run /login in the terminal, then `
                + '`berth-config-sync claude push` from the config shell.',
        };
    }
    if (creds.expired && !creds.hasRefreshToken) {
        maintainToken(true);
        return {
            reason: 'Claude OAuth token expired',
            detail: `token expired ${new Date(creds.expiresAt).toISOString()} and carries no `
                + 'refresh token; run /login in the terminal.',
        };
    }
    return null;
}

function wasReadyOnce() {
    return readFile(READY_FILE) !== null;
}

function markReady() {
    try { fs.writeFileSync(READY_FILE, String(Date.now())); } catch { /* best effort */ }
}

/**
 * Tier 1 self-heal: retype the launch command into the pane. Cheap -- the pod,
 * the checkout and the tmux session all survive. Rate-limited, and capped, so
 * a claude that cannot start becomes a liveness failure instead of a loop.
 */
function tryRelaunch() {
    if (!SELF_HEAL || relaunches >= RELAUNCH_MAX) return;
    if (Date.now() - lastRelaunchAt < RELAUNCH_BACKOFF_MS) return;
    lastRelaunchAt = Date.now();
    relaunches += 1;
    // A successful relaunch can register a different remote session. Keep the
    // action disabled while readiness is down, then select the newest URL from
    // tmux history once Claude is running again.
    claudeUrl = null;
    console.log(`[agent] claude session gone; relaunch attempt ${relaunches}/${RELAUNCH_MAX}`);
    sh('tmux', [
        'send-keys', '-t', TMUX_SESSION,
        `claude remote --name '${SESSION_NAME}' --spawn=same-dir`, 'Enter',
    ]);
}

/**
 * Readiness. The bootstrap writes a stage marker; once it reports `starting`,
 * we additionally require the bootstrap `claude remote` to be running.
 *
 * Readiness must NOT be a scrape of the visible tmux pane. The pane is a
 * scrolling transcript: claude's connect banner leaves the viewport as soon as
 * the agent produces output, so a pane match flips ready -> not-ready on a
 * healthy pod and the pod gets marked unhealthy while claude is fine. (It also
 * never matched `Reconnected after 3s`, which is what a live remote prints.)
 */
function health() {
    const stage = readFile(STAGE_FILE) || 'starting';
    if (EDITOR_MODE) {
        const h = editorHealth(stage, codeServer, readFile(ERROR_FILE));
        if (h.ready && !wasReadyOnce()) markReady();
        return h;
    }
    if (AGENT_MODE) {
        const h = runnerHealth(stage, runner, readFile(ERROR_FILE), wasReadyOnce());
        if (h.ready && !wasReadyOnce()) markReady();
        return h;
    }
    const terminalReady = ttydRunning();

    if (stage === 'failed') {
        return { ready: false, stage: 'failed', terminalReady,
                 detail: tail(readFile(ERROR_FILE) || '') };
    }
    if (stage !== 'starting') {
        return { ready: false, stage, terminalReady, detail: null };
    }
    if (!tmuxSessionExists()) {
        return { ready: false, stage: 'starting', terminalReady,
                 detail: 'tmux session not created yet' };
    }

    if (claudeRemoteRunning()) {
        missingSince = null;
        launchingSince = null;
        relaunches = 0;
        if (!wasReadyOnce()) markReady();
        return withClaudeUrl({ ready: true, stage: 'ready', terminalReady, detail: null });
    }

    // Claude is not running. Time the absence first, then ask whether a login
    // would fix it -- an auth failure is terminal, and neither relaunching in
    // the pane nor restarting the container clears it.
    if (wasReadyOnce()) {
        if (missingSince === null) missingSince = Date.now();
    } else if (launchingSince === null) {
        launchingSince = Date.now();
    }
    const absentSince = wasReadyOnce() ? missingSince : launchingSince;
    // One capture, reused: this runs on every 3s probe while claude is absent.
    const pane = capturePane();
    const auth = authFailure(Date.now() - absentSince, pane);
    if (auth) {
        return withClaudeUrl({
            ready: false,
            stage: 'auth-failed',
            terminalReady,
            reason: auth.reason,
            detail: auth.detail,
        });
    }

    // Ready once, gone now: a real regression. Not-ready immediately, and the
    // self-heal ladder starts. READY_FILE lives on the container layer, so a
    // container restart clears it and the pod re-proves readiness from scratch.
    if (wasReadyOnce()) {
        tryRelaunch();
        const secs = Math.round((Date.now() - missingSince) / 1000);
        return withClaudeUrl({
            ready: false,
            stage: 'session-lost',
            terminalReady,
            detail: `claude remote (--name ${SESSION_NAME || '?'}) not running for ${secs}s; `
                + `relaunch attempts ${relaunches}/${RELAUNCH_MAX}`,
        });
    }

    // Pre-ready only: the pane is still the bootstrap/launch transcript here,
    // so it is a usable failure signal and a usable progress message.
    //
    // The pattern must stay narrow. A bare /Error:/ matches any line claude
    // prints while starting (an MCP server that failed to attach, a warning
    // from a plugin), and a pre-ready 'failed' is terminal -- nothing clears
    // it, so a healthy pod that logged one scary line is stuck forever. Only
    // match the launch command never running at all, which self-heal cannot
    // fix either.
    if (LAUNCH_FAILURE_RE.test(pane)) {
        return withClaudeUrl({ ready: false, stage: 'failed', terminalReady, detail: tail(pane) });
    }

    // Claude has never come up and nothing in the pane says why. Left alone
    // this reads as "starting Claude..." indefinitely, so time it out into a
    // stage the UI shows as a failure with the pane attached.
    const waited = Date.now() - launchingSince;
    if (waited > LAUNCH_TIMEOUT_MS) {
        return withClaudeUrl({
            ready: false,
            stage: 'launch-failed',
            terminalReady,
            reason: `claude did not start within ${Math.round(waited / 1000)}s`,
            detail: tail(pane),
        });
    }
    return withClaudeUrl({ ready: false, stage: 'starting', terminalReady, detail: tail(pane) });
}

/**
 * Editor-mode readiness: nothing about Claude, which here is only whatever the
 * user runs in the editor's terminal. Pure, for the tests.
 */
function editorHealth(stage, code, error) {
    if (stage === 'failed') {
        return { ready: false, stage: 'failed', detail: tail(error || '') };
    }
    if (stage !== 'starting') return { ready: false, stage, detail: null };
    if (code.up) return { ready: true, stage: 'ready', detail: null };
    return { ready: false, stage: 'starting-editor', detail: `code-server: ${code.reason}` };
}

/**
 * Agent-mode readiness: the runner's health URL, nothing about Claude -- the
 * sessions are the runner's, and it reports on them itself. Pure, for the tests.
 */
function runnerHealth(stage, probe, error, readyOnce = false) {
    if (stage === 'failed') {
        return { ready: false, stage: 'failed', detail: tail(error || '') };
    }
    if (stage !== 'starting') return { ready: false, stage, detail: null };
    if (probe.up) return { ready: true, stage: 'ready', detail: null };
    // Up once, down now: a regression, which /livez times (runnerLive()).
    return {
        ready: false,
        stage: readyOnce ? 'runner-down' : 'starting-runner',
        detail: `agent runner: ${probe.reason}`,
    };
}

/**
 * Agent-mode liveness. Never fails before the pod was first ready (a slow
 * clone or a runner still installing must not be shot), nor while the runner
 * has been down for less than downMs. Pure, for the tests.
 */
function runnerLive({ selfHeal, readyOnce, up, downSince, now, downMs }) {
    if (!selfHeal) return { ok: true, reason: 'self-heal disabled' };
    if (!readyOnce) return { ok: true, reason: 'bootstrap in progress' };
    if (up || downSince === null) return { ok: true };
    const down = now - downSince;
    if (down < downMs) {
        return { ok: true, reason: `agent runner down for ${Math.round(down / 1000)}s` };
    }
    return {
        ok: false,
        reason: `agent runner down for ${Math.round(down / 1000)}s -- restarting container`,
    };
}

/**
 * GET a URL and report `{up, reason, checkedAt}`: up on any 2xx. The body is
 * discarded; a probe never holds a socket past its 2 s timeout.
 */
function probeHttp(url, done, timeout = 2000) {
    const checkedAt = () => new Date().toISOString();
    let finished = false;
    const finish = (result) => { if (!finished) { finished = true; done(result); } };
    let target;
    try { target = new URL(url); } catch {
        return finish({ up: false, reason: `invalid URL ${JSON.stringify(url)}`, checkedAt: checkedAt() });
    }
    const client = target.protocol === 'https:' ? require('https') : http;
    const req = client.get(target, { timeout }, (res) => {
        res.resume();
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        finish(ok
            ? { up: true, reason: null, checkedAt: checkedAt() }
            : { up: false, reason: `answered ${res.statusCode}`, checkedAt: checkedAt() });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (err) => finish({
        up: false,
        reason: err.code === 'ECONNREFUSED' ? 'not running' : `no answer (${err.code || err.message})`,
        checkedAt: checkedAt(),
    }));
}

/** Re-read whether code-server answers its own /healthz. */
function probeCodeServer() {
    probeHttp(`http://127.0.0.1:${CODE_PORT}/healthz`, (r) => { codeServer = r; });
}

/** Re-read the runner's health, and time how long it has been down since ready. */
function probeRunner() {
    probeHttp(RUNNER_HEALTH_URL, (r) => {
        runner = r;
        if (r.up || !wasReadyOnce()) runnerDownSince = null;
        else if (runnerDownSince === null) runnerDownSince = Date.now();
    });
}

/**
 * Liveness. Deliberately NOT "the agent process is up" -- that answer is always
 * yes, which is why a workspace could sit 503 on readiness for 8 hours without
 * ever being restarted. Readiness gates Endpoints; only liveness restarts.
 *
 * Fails only once the pod was ready, claude is gone, and in-pane relaunch has
 * been exhausted. Never fails during bootstrap: a slow clone must not be shot.
 */
function live() {
    // Nothing here for a restart to fix: supervisord restarts a crashed
    // code-server, and there is no claude to lose.
    if (EDITOR_MODE) return { ok: true, reason: 'editor mode' };
    if (AGENT_MODE) {
        return runnerLive({
            selfHeal: SELF_HEAL,
            readyOnce: wasReadyOnce(),
            up: runner.up,
            downSince: runnerDownSince,
            now: Date.now(),
            downMs: RUNNER_DOWN_MS,
        });
    }
    if (!SELF_HEAL) return { ok: true, reason: 'self-heal disabled' };
    if (!wasReadyOnce()) return { ok: true, reason: 'bootstrap in progress' };
    if (claudeRemoteRunning()) return { ok: true };
    // A restart cannot log anybody in. Keep the container up so the user can
    // open the terminal and run /login; readiness already reports the failure.
    if (authFailure(Date.now() - (missingSince ?? 0))) {
        return { ok: true, reason: 'authentication required' };
    }
    if (relaunches < RELAUNCH_MAX) {
        return { ok: true, reason: `relaunching (${relaunches}/${RELAUNCH_MAX})` };
    }
    return {
        ok: false,
        reason: `claude remote gone; ${relaunches} in-pane relaunches failed -- restarting container`,
    };
}

function tail(text, lines = 8) {
    return text.split('\n').filter(Boolean).slice(-lines).join('\n') || null;
}

function disk() {
    const out = sh('df', ['-B1', '--output=size,used,avail', '/workspace']);
    if (!out) return null;
    const row = out.trim().split('\n').pop().trim().split(/\s+/);
    if (row.length < 3) return null;
    return {
        capacityBytes: Number(row[0]),
        usedBytes: Number(row[1]),
        availBytes: Number(row[2]),
    };
}

function session() {
    return {
        workspaceId: process.env.WORKSPACE_ID || null,
        workspaceDir: readFile(DIR_FILE),
        branch: process.env.BRANCH || null,
        sessionName: process.env.CLAUDE_SESSION_NAME || null,
        mode: EDITOR_MODE ? 'editor' : AGENT_MODE ? 'agent' : 'workspace',
        stage: readFile(STAGE_FILE) || 'starting',
        claudeConnected: EDITOR_MODE || AGENT_MODE ? null : health().ready,
        ...(AGENT_MODE ? { runner } : {}),
        credentials: credentials(),
        tokenSync: lastTokenSync,
        ...withRalph({}),
    };
}

/**
 * Turn Ralph's `/api/status` answer into what the dashboard shows.
 *
 * A 200 that is not JSON is its own case, not "not running": a ralph without
 * base-path support serves its app for every unknown path, so the probe gets
 * index.html. Its UI would load but request its API from the dashboard's
 * root, so the button must stay off and say why.
 */
function ralphFromStatus(statusCode, body) {
    const checkedAt = new Date().toISOString();
    if (statusCode !== 200) {
        return { ui: false, reason: `web UI answered ${statusCode}`, checkedAt };
    }
    let status;
    try { status = JSON.parse(body); } catch { status = null; }
    if (!status || typeof status !== 'object') {
        return {
            ui: false,
            reason: 'web UI does not serve its API under RALPH_UI_BASE_PATH; update ralph',
            checkedAt,
        };
    }
    const run = status.run || null;
    return {
        ui: true,
        tasks: status.tasks
            ? { passed: status.tasks.passed ?? null, total: status.tasks.total ?? null }
            : null,
        run: run && {
            runId: run.runId ?? null,
            status: run.status ?? null,
            live: Boolean(run.live),
            iteration: run.iteration ?? null,
            maxIterations: run.maxIterations ?? null,
            taskId: run.taskId ?? null,
        },
        checkedAt,
    };
}

/** Re-read whether Ralph's web UI answers; `done` runs once `ralph` is updated. */
function probeRalph(done = () => {}) {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; done(); } };
    const req = http.get({
        host: '127.0.0.1',
        port: RALPH_UI_PORT,
        path: `${RALPH_UI_BASE_PATH}/api/status`,
        timeout: 2000,
    }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (body.length < 1 << 20) body += c; });
        res.on('end', () => { ralph = ralphFromStatus(res.statusCode, body); finish(); });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (err) => {
        ralph = {
            ui: false,
            reason: err.code === 'ECONNREFUSED' ? 'not running' : `no answer (${err.code || err.message})`,
            checkedAt: new Date().toISOString(),
        };
        finish();
    });
}

function withKube(result) {
    const kube = kubeAccess.health();
    return kube ? { ...result, kube } : result;
}

function withRalph(result) {
    return RALPH_ENABLED ? { ...result, ralph: { ...ralph, ...ralphSetup } } : result;
}

const SUPERVISOR_STATES = new Set([
    'STOPPED', 'STARTING', 'RUNNING', 'BACKOFF', 'STOPPING', 'EXITED', 'FATAL', 'UNKNOWN',
]);

/**
 * One program's line of `supervisorctl status`, e.g.
 *
 *     ralph                            RUNNING   pid 812, uptime 0:04:13
 *     ralph                            FATAL     Exited too quickly (process log may have details)
 *
 * Anything else -- `ralph: ERROR (no such process)`, a socket error -- is
 * null: supervisord could not say, which is not the same as "stopped".
 */
function parseSupervisorStatus(text, program = RALPH_PROGRAM) {
    for (const line of String(text || '').split('\n')) {
        const m = line.match(/^(\S+)\s+([A-Z]+)(?:\s+(.*))?$/);
        if (m && m[1] === program && SUPERVISOR_STATES.has(m[2])) {
            return { state: m[2], detail: (m[3] || '').trim() || null };
        }
    }
    return null;
}

/** supervisorctl over its root-only socket; this user has NOPASSWD sudo. */
function supervisorctl(args, cb) {
    execFile('sudo', ['-n', 'supervisorctl', ...args], { encoding: 'utf8', timeout: 60000 },
        (err, stdout, stderr) => cb(err, `${stdout || ''}${stderr || ''}`.trim()));
}

function ralphConfigured() {
    const dir = readFile(DIR_FILE);
    return Boolean(dir) && fs.existsSync(join(dir, RALPH_CONFIG));
}

/** The supervisor half of Ralph's state; probeRalph() is the web-UI half. */
function probeRalphDaemon() {
    ralphSetup = { ...ralphSetup, configured: ralphConfigured() };
    // `status` exits non-zero for any state but RUNNING, so read its output.
    supervisorctl(['status', RALPH_PROGRAM], (_err, out) => {
        ralphSetup = { ...ralphSetup, daemon: parseSupervisorStatus(out) };
    });
}

/**
 * A byobu window tailing the daemon's log, so Ralph shows up as a tab next to
 * Claude. Visibility only: the daemon never depends on it, and closing it is
 * harmless -- the next start opens another.
 */
function openRalphLogWindow() {
    if (!tmuxSessionExists()) return;
    const names = (sh('tmux', ['list-windows', '-t', TMUX_SESSION, '-F', '#{window_name}']) || '')
        .split('\n');
    if (names.includes(RALPH_PROGRAM)) return;
    sh('tmux', [
        'new-window', '-d', '-t', `${TMUX_SESSION}:`, '-n', RALPH_PROGRAM,
        `sudo -n tail -n 200 -F ${RALPH_LOG}`,
    ]);
}

// The control socket not answering yet is worth a retry; a daemon that will
// not start is not -- supervisord has already retried it (startretries).
const SUPERVISOR_UNREACHABLE_RE = /refused connection|no such file|SHUTDOWN_STATE/i;

function startRalph(why, attempt = 1) {
    if (ralphStarting) return;
    ralphStarting = true;
    openRalphLogWindow();
    console.log(`[agent] starting ralph daemon (${why})`);
    supervisorctl(['start', RALPH_PROGRAM], (err, out) => {
        ralphStarting = false;
        if (err && SUPERVISOR_UNREACHABLE_RE.test(out) && attempt < 5) {
            setTimeout(() => startRalph(why, attempt + 1), 3000);
            return;
        }
        ralphSetup = {
            ...ralphSetup,
            lastStart: { at: new Date().toISOString(), ok: !err || /already started/.test(out), output: tail(out, 3) },
        };
        if (err) console.log(`[agent] ralph start: ${out}`);
        probeRalphDaemon();
    });
}

/** Once per container: a checkout set up for Ralph comes up with it running. */
function autostartRalph() {
    if (fs.existsSync(RALPH_AUTOSTARTED_FILE) || !ralphConfigured()) return;
    try { fs.writeFileSync(RALPH_AUTOSTARTED_FILE, new Date().toISOString()); } catch { /* best effort */ }
    startRalph(`${RALPH_CONFIG} found`);
}

function send(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
}

function startServer() {
    return http.createServer((req, res) => {
        const path = (req.url || '').split('?')[0];

        if (path === '/livez') {
            const l = live();
            return send(res, l.ok ? 200 : 503, l);
        }

        if (path === '/healthz') {
            // Throttled and fire-and-forget: the probe answers from local state.
            maintainToken();
            const h = withKube(health());
            return send(res, h.ready ? 200 : 503, withRalph(h));
        }

        if (path === '/disk') {
            const d = disk();
            return d ? send(res, 200, d) : send(res, 503, { error: 'df failed' });
        }

        if (path === '/session') return send(res, 200, session());

        // A UI that already answers wins: a ralph someone started by hand in
        // the terminal is left alone (the daemon would refuse to run beside
        // it anyway), and the dashboard simply opens it.
        if (path === '/ralph/start') {
            if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
            if (!RALPH_ENABLED) return send(res, 404, { error: 'Ralph is not enabled' });
            // Probed now, not from the timer's last answer: a daemon that
            // died seconds ago would otherwise still read as running.
            return probeRalph(() => {
                if (ralph.ui) return send(res, 200, { started: false, reason: 'already running' });
                startRalph('requested by the dashboard');
                return send(res, 202, { started: true });
            });
        }

        // Token state only -- never the token. The dashboard polls this to warn
        // before a login expires rather than after a session mysteriously dies.
        if (path === '/auth') return send(res, 200, credentials());

        if (kubeAccess.route(req, res, path, send)) return undefined;

        send(res, 404, { error: 'not found' });
    }).listen(PORT, '0.0.0.0', () => {
        console.log(`[agent] listening on ${PORT}`);
    });
}

if (require.main === module) {
    startServer();
    if (process.env.KUBE_ACCESS_ENABLE === '1') setInterval(kubeAccess.sweep, 30_000);
    if (EDITOR_MODE) {
        probeCodeServer();
        setInterval(probeCodeServer, CODE_PROBE_MS);
    }
    if (AGENT_MODE) {
        probeRunner();
        setInterval(probeRunner, RUNNER_PROBE_MS);
    }
    if (RALPH_ENABLED) {
        const probe = () => { probeRalph(); probeRalphDaemon(); };
        probe();
        setInterval(probe, RALPH_PROBE_MS);
        autostartRalph();
    }
}

module.exports = {
    extractClaudeUrl, envAuthenticated, ralphFromStatus, parseSupervisorStatus,
    editorHealth, runnerHealth, runnerLive, probeHttp, startServer,
};
