'use strict';

// herdr (agent multiplexer) in the standalone editor: a supervised background
// server, behind HERDR_ENABLE, in WORKSPACE_MODE=editor only.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { loadAllYaml } = require('@kubernetes/client-node');

const ROOT = path.join(__dirname, '..', '..');
const WORKSPACE = path.join(ROOT, 'workspace');
const ENTRYPOINT = fs.readFileSync(path.join(WORKSPACE, 'entrypoint.sh'), 'utf8');

/** The `[program:herdr]` section of the workspace's supervisord config. */
function herdrProgram() {
    const source = fs.readFileSync(path.join(WORKSPACE, 'supervisord.conf'), 'utf8');
    const match = source.match(/^\[program:herdr\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/m);
    assert.ok(match, '[program:herdr] is missing');
    return Object.fromEntries(match[1].split('\n')
        .filter((line) => /^\w+=/.test(line))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

/**
 * Run the entrypoint's mode block (from `export WORKSPACE_MODE=` to the end
 * of the HERDR_SERVER gate) and report what it exported.
 */
function modeBlock(env) {
    const start = ENTRYPOINT.indexOf('export WORKSPACE_MODE=');
    const gate = ENTRYPOINT.indexOf('export HERDR_SERVER=false');
    assert.ok(start > 0 && gate > start, 'mode block not found');
    const end = ENTRYPOINT.indexOf('\nfi\n', gate) + 4;
    const script = `${ENTRYPOINT.slice(start, end)}\necho "$HERDR_SERVER"`;
    return execFileSync('/bin/bash', ['-c', script], { env, encoding: 'utf8' }).trim();
}

test('supervisord runs herdr server, autostarted by HERDR_SERVER', () => {
    const p = herdrProgram();
    assert.equal(p.command, 'herdr server');
    assert.equal(p.user, 'ubuntu');
    assert.equal(p.directory, '%(ENV_WORKSPACE_DIR)s');
    assert.equal(p.autostart, '%(ENV_HERDR_SERVER)s');
    // A deliberate `herdr server stop` exits 0 and stays down; a crash restarts.
    assert.equal(p.autorestart, 'unexpected');
    assert.equal(p.exitcodes, '0');
    assert.equal(p.stopsignal, 'TERM');
    // Panes fall back to /bin/sh without SHELL.
    assert.match(p.environment, /SHELL="\/bin\/bash"/);
});

test('the herdr server runs only in editor mode with HERDR_ENABLE', () => {
    const cases = [
        [{}, 'false'],
        [{ HERDR_ENABLE: '1' }, 'false'],
        [{ WORKSPACE_MODE: 'workspace', HERDR_ENABLE: '1' }, 'false'],
        [{ WORKSPACE_MODE: 'editor' }, 'false'],
        [{ WORKSPACE_MODE: 'editor', HERDR_ENABLE: '0' }, 'false'],
        [{ WORKSPACE_MODE: 'editor', HERDR_ENABLE: 'false' }, 'false'],
        [{ WORKSPACE_MODE: 'editor', HERDR_ENABLE: '1' }, 'true'],
        [{ WORKSPACE_MODE: 'editor', HERDR_ENABLE: 'true' }, 'true'],
    ];
    for (const [env, expected] of cases) {
        assert.equal(modeBlock({ PATH: process.env.PATH, ...env }), expected, JSON.stringify(env));
    }
});

test('herdr state is on the PVC, and its integrations follow the config pull', () => {
    for (const [link, target] of [
        ['.config/herdr', '/workspace/_home/herdr/config'],
        ['.local/state/herdr', '/workspace/_home/herdr/state'],
        ['.herdr', '/workspace/_home/herdr/home'],
    ]) {
        assert.match(ENTRYPOINT, new RegExp(`persist_home ${link.replace(/\./g, '\\.')}\\s+${target}`));
    }
    const pull = ENTRYPOINT.indexOf('berth-config-sync claude pull');
    const link = ENTRYPOINT.indexOf('bootstrap/link-shared-skills.sh');
    const agents = ENTRYPOINT.indexOf('bootstrap/herdr-agents.sh');
    assert.ok(pull > 0 && agents > pull, 'integrations must be installed after the pull rewrites settings.json');
    assert.ok(link > pull && agents > link, 'Codex and pi see the skill through the links');
    assert.match(ENTRYPOINT, /if \[ "\$HERDR_SERVER" = "true" \]; then\n\s+\/home\/ubuntu\/bootstrap\/herdr-agents\.sh\nfi/);
});

/** Run herdr-agents.sh against a fake `herdr`; returns its calls and stderr. */
function runHerdrAgents(home, herdrBody) {
    const bin = path.join(home, 'bin');
    const calls = path.join(home, 'calls');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(calls, '');
    fs.writeFileSync(path.join(bin, 'herdr'),
        `#!/bin/sh\necho "$*" >> "${calls}"\n${herdrBody}\n`, { mode: 0o755 });
    // spawnSync, not execFileSync: the warnings go to stderr with exit 0.
    const run = spawnSync('/bin/bash', [path.join(WORKSPACE, 'bootstrap', 'herdr-agents.sh')],
        { env: { HOME: home, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
    assert.equal(run.status, 0, 'herdr setup must never fail the bootstrap');
    return { calls: fs.readFileSync(calls, 'utf8').trim().split('\n'), stderr: run.stderr };
}

test('every agent gets herdr: its integration, and the skill of the installed binary', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-agents-'));
    const dir = path.join(home, '.claude', 'skills', 'herdr');
    const skill = path.join(dir, 'SKILL.md');
    try {
        const first = runHerdrAgents(home, '[ "$1" = --skill ] && echo v1; exit 0');
        assert.deepEqual(first.calls, ['integration install claude', 'integration install codex',
            'integration install pi', '--skill']);
        assert.equal(first.stderr, '');
        assert.equal(fs.readFileSync(skill, 'utf8'), 'v1\n');

        // A newer binary's skill replaces it.
        runHerdrAgents(home, '[ "$1" = --skill ] && echo v2; exit 0');
        assert.equal(fs.readFileSync(skill, 'utf8'), 'v2\n');

        // A failure, partial output included, or no output keeps the last good one.
        for (const body of ['echo partial; exit 1', 'exit 0']) {
            const { calls, stderr } = runHerdrAgents(home, body);
            assert.equal(calls.length, 4, 'one failed step does not stop the others');
            assert.match(stderr, /WARN: herdr skill not installed/);
            assert.equal(fs.readFileSync(skill, 'utf8'), 'v2\n');
            assert.deepEqual(fs.readdirSync(dir), ['SKILL.md']);
        }
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test('the image pins herdr, and k8s/editor.yaml turns it on', () => {
    const dockerfile = fs.readFileSync(path.join(WORKSPACE, 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /^ARG HERDR_VERSION=\d+\.\d+\.\d+$/m);
    assert.match(dockerfile, /herdrdev\/herdr\/releases\/download\/v\$\{HERDR_VERSION\}\/herdr-linux-x86_64/);

    const docs = loadAllYaml(fs.readFileSync(path.join(ROOT, 'k8s', 'editor.yaml'), 'utf8'));
    const d = docs.find((doc) => doc.kind === 'Deployment');
    const c = d.spec.template.spec.containers.find((x) => x.name === 'workspace');
    assert.equal(c.env.find((e) => e.name === 'HERDR_ENABLE')?.value, '1');
});

/** A `[program:<name>]` section of the workspace's supervisord config, as key=value pairs. */
function program(name) {
    const source = fs.readFileSync(path.join(WORKSPACE, 'supervisord.conf'), 'utf8');
    const match = source.match(new RegExp(`^\\[program:${name}\\]\\n([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm'));
    assert.ok(match, `[program:${name}] is missing`);
    return Object.fromEntries(match[1].split('\n')
        .filter((line) => /^\w+=/.test(line))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

test('the herdr terminal is a ttyd running herdr, gated like the server', () => {
    const p = program('herdr-tty');
    assert.equal(p.command, 'ttyd -p 7681 -b "%(ENV_TTY_BASE_PATH)s" -W herdr');
    assert.equal(p.user, 'ubuntu');
    assert.equal(p.autostart, '%(ENV_HERDR_SERVER)s');
    assert.match(p.environment, /SHELL="\/bin\/bash"/);
    // It shares 7681 with the workspace terminal, which must never run beside
    // it: that one is off in editor mode, this one everywhere else.
    assert.equal(program('ttyd').autostart, '%(ENV_WORKSPACE_TERMINALS)s');
    assert.match(program('ttyd').command, /^ttyd -p 7681 /);
});

test('k8s/editor.yaml serves the herdr terminal under the dashboard route', () => {
    const docs = loadAllYaml(fs.readFileSync(path.join(ROOT, 'k8s', 'editor.yaml'), 'utf8'));
    const d = docs.find((doc) => doc.kind === 'Deployment');
    const c = d.spec.template.spec.containers.find((x) => x.name === 'workspace');
    assert.equal(c.env.find((e) => e.name === 'TTY_BASE_PATH')?.value, '/editor-tty');
    assert.deepEqual(c.ports.find((p) => p.name === 'tty'), { containerPort: 7681, name: 'tty' });

    const svc = docs.find((doc) => doc.kind === 'Service');
    const tty = svc.spec.ports.find((p) => p.name === 'tty');
    assert.equal(tty.port, 7681);
    assert.equal(tty.targetPort, 'tty');
    // The Ingress still routes only code-server.
    const ing = docs.find((doc) => doc.kind === 'Ingress');
    assert.equal(ing.spec.rules[0].http.paths[0].backend.service.port.name, 'http');
});
