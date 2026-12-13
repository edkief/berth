'use strict';

// Ovis in the standalone editor: a browser/PWA frontend on the herdr server,
// supervised behind OVIS_ENABLE in WORKSPACE_MODE=editor only, served at its
// own host behind the authz-proxy plus a token-injecting middleware.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadAllYaml } = require('@kubernetes/client-node');

const ROOT = path.join(__dirname, '..', '..');
const WORKSPACE = path.join(ROOT, 'workspace');
const ENTRYPOINT = fs.readFileSync(path.join(WORKSPACE, 'entrypoint.sh'), 'utf8');
const LAUNCHER = path.join(WORKSPACE, 'bootstrap', 'ovis.sh');

const manifests = (file) => loadAllYaml(fs.readFileSync(path.join(ROOT, 'k8s', file), 'utf8'));

/** A `[program:<name>]` section of the workspace's supervisord config, as key=value pairs. */
function program(name) {
    const source = fs.readFileSync(path.join(WORKSPACE, 'supervisord.conf'), 'utf8');
    const match = source.match(new RegExp(`^\\[program:${name}\\]\\n([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm'));
    assert.ok(match, `[program:${name}] is missing`);
    return Object.fromEntries(match[1].split('\n')
        .filter((line) => /^\w+=/.test(line))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

/**
 * Run the entrypoint's mode block (from `export WORKSPACE_MODE=` to the end
 * of the OVIS_SERVER gate) and report what it exported.
 */
function modeBlock(env) {
    const start = ENTRYPOINT.indexOf('export WORKSPACE_MODE=');
    const gate = ENTRYPOINT.indexOf('export OVIS_SERVER=false');
    assert.ok(start > 0 && gate > start, 'mode block not found');
    const end = ENTRYPOINT.indexOf('\nfi\n', gate) + 4;
    const script = `${ENTRYPOINT.slice(start, end)}\necho "$OVIS_SERVER"`;
    return execFileSync('/bin/bash', ['-c', script], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function tokenFile(content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovis-'));
    const file = path.join(dir, 'token');
    fs.writeFileSync(file, content);
    return file;
}

test('supervisord runs bootstrap/ovis.sh, autostarted by OVIS_SERVER', () => {
    const p = program('ovis');
    assert.equal(p.command, '/home/ubuntu/bootstrap/ovis.sh');
    assert.equal(p.user, 'ubuntu');
    assert.equal(p.autostart, '%(ENV_OVIS_SERVER)s');
    // Nobody stops it on purpose: any exit restarts, a start that keeps
    // failing ends FATAL instead of looping.
    assert.equal(p.autorestart, 'true');
    assert.equal(p.startretries, '3');
    assert.match(p.environment, /HOME="\/home\/ubuntu"/);
    // The token reaches Ovis through the launcher, never supervisord's env.
    assert.doesNotMatch(p.environment, /OVIS_TOKEN/);
});

test('Ovis runs only in editor mode, with herdr and a token', () => {
    const token = tokenFile('secret\n');
    const empty = tokenFile('');
    const on = { WORKSPACE_MODE: 'editor', HERDR_ENABLE: '1', OVIS_ENABLE: '1', OVIS_TOKEN_FILE: token };
    const cases = [
        [{}, 'false'],
        [{ ...on, WORKSPACE_MODE: 'workspace' }, 'false'],
        [{ ...on, WORKSPACE_MODE: 'agent' }, 'false'],
        [{ ...on, OVIS_ENABLE: undefined }, 'false'],
        [{ ...on, OVIS_ENABLE: '0' }, 'false'],
        // herdr is its runtime: without it there is nothing to show.
        [{ ...on, HERDR_ENABLE: undefined }, 'false'],
        [{ ...on, HERDR_ENABLE: '0' }, 'false'],
        // Behind a proxy, no token means open to everyone the proxy admits.
        [{ ...on, OVIS_TOKEN_FILE: empty }, 'false'],
        [{ ...on, OVIS_TOKEN_FILE: '/nonexistent/token' }, 'false'],
        [on, 'true'],
        [{ ...on, OVIS_ENABLE: 'true', HERDR_ENABLE: 'yes' }, 'true'],
    ];
    for (const [env, expected] of cases) {
        const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined));
        assert.equal(modeBlock({ PATH: process.env.PATH, ...clean }), expected, JSON.stringify(env));
    }
});

test('the launcher pins herdr, the PVC state dir and no updates, and keeps the token to itself', () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ovis-state-'));
    const out = execFileSync('/bin/bash', [LAUNCHER], {
        encoding: 'utf8',
        env: {
            PATH: process.env.PATH, HOME: '/home/ubuntu', OVIS_DRY_RUN: '1',
            OVIS_TOKEN_FILE: tokenFile('s3cret\n'), OVIS_STATE_DIR: state,
        },
    });
    const vars = Object.fromEntries(out.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    assert.equal(vars.HOST, '0.0.0.0');
    assert.equal(vars.PORT, '7317');
    assert.equal(vars.OVIS_RUNTIME, 'herdr');
    assert.equal(vars.HERDR_SOCKET, '/home/ubuntu/.config/herdr/herdr.sock');
    assert.equal(vars.OVIS_PTY_SIDECAR_BIN, '/opt/ovis/ovis-pty-sidecar');
    assert.equal(vars.OVIS_AUTO_UPDATE, '0');
    assert.equal(vars.OVIS_TELEMETRY, '0');
    assert.equal(vars.OVIS_TOKEN, 'set');
    assert.doesNotMatch(out, /s3cret/);
    // The default state dir is on the PVC.
    assert.match(fs.readFileSync(LAUNCHER, 'utf8'), /OVIS_STATE_DIR="\$\{OVIS_STATE_DIR:-\/workspace\/_home\/ovis\}"/);
});

test('the launcher exits cleanly when the token went away', () => {
    // exit 0: a clean EXITED for supervisord, not a restart loop.
    execFileSync('/bin/bash', [LAUNCHER], {
        env: { PATH: process.env.PATH, HOME: '/home/ubuntu', OVIS_TOKEN_FILE: '/nonexistent/token' },
        stdio: 'ignore',
    });
});

test('the image pins Ovis by version and checksum, with dist/ beside the server', () => {
    const dockerfile = fs.readFileSync(path.join(WORKSPACE, 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /^ARG OVIS_VERSION=\d+\.\d+\.\d+$/m);
    for (const name of ['SERVER', 'DIST', 'PTY']) {
        assert.match(dockerfile, new RegExp(`^ARG OVIS_${name}_SHA256=[0-9a-f]{64}$`, 'm'));
    }
    assert.match(dockerfile, /\| sha256sum -c -/);
    // `ovis-server serve` serves the client from dist/ next to its binary.
    assert.match(dockerfile, /-C \/opt\/ovis\/dist/);
    assert.match(dockerfile, /-o \/opt\/ovis\/ovis-server /);
});

test('k8s/editor.yaml: Ovis on, its port, an optional token Secret, and its own host behind both middlewares', () => {
    const docs = manifests('editor.yaml');
    const d = docs.find((x) => x.kind === 'Deployment');
    const pod = d.spec.template.spec;
    const c = pod.containers[0];
    assert.equal(c.env.find((e) => e.name === 'OVIS_ENABLE').value, '1');
    assert.equal(c.env.find((e) => e.name === 'HERDR_ENABLE').value, '1');
    assert.ok(!c.env.some((e) => e.name === 'OVIS_TOKEN'), 'the token must not be in the pod env');
    assert.equal(c.ports.find((p) => p.name === 'ovis').containerPort, 7317);
    assert.equal(c.volumeMounts.find((m) => m.name === 'ovis-token').mountPath, '/run/secrets/ovis-token');
    const vol = pod.volumes.find((v) => v.name === 'ovis-token');
    assert.equal(vol.secret.secretName, 'berth-ovis-token');
    assert.equal(vol.secret.optional, true);

    const svc = docs.find((x) => x.kind === 'Service');
    assert.equal(svc.spec.ports.find((p) => p.name === 'ovis').targetPort, 'ovis');

    const ingress = docs.find((x) => x.kind === 'Ingress' && x.metadata.name === 'berth-editor-ovis');
    assert.ok(ingress, 'berth-editor-ovis Ingress is missing');
    // authz-proxy first (the only sign-in), then the token for Ovis.
    assert.deepEqual(
        ingress.metadata.annotations['traefik.ingress.kubernetes.io/router.middlewares'].split(','),
        ['authz-proxy-authz-reverse-proxy@kubernetescrd', 'berth-berth-ovis-auth@kubernetescrd'],
    );
    assert.equal(ingress.spec.rules[0].host, 'ovis.kieffer.me');
    assert.deepEqual(ingress.spec.tls[0].hosts, ['ovis.kieffer.me']);
    assert.equal(ingress.spec.rules[0].http.paths[0].backend.service.port.name, 'ovis');
});
