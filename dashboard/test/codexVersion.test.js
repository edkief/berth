'use strict';

// Codex is updated at boot to CODEX_VERSION, like Claude Code (#55). The
// block is run here for real, against a stub npm, since what matters is what
// it installs (or leaves alone) for each answer the registry can give.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.NAMESPACE = 'berth';
process.env.KUBERNETES_SERVICE_HOST = '';

const cfg = require('../lib/config');
const { buildWorkspacePodManifest, workspaceContainer } = require('../lib/podTemplate');

const ENTRYPOINT = fs.readFileSync(
    path.join(__dirname, '..', '..', 'workspace', 'entrypoint.sh'), 'utf8');
const BLOCK = /^# -+ codex\n[\s\S]*?(?=^# -+ pi\n)/m.exec(ENTRYPOINT)?.[0];

const ID = 'berth-ws-x-0badf00d';

test('workspace pods carry CODEX_VERSION, default latest', () => {
    assert.equal(cfg.codexVersion, 'latest');
    const m = buildWorkspacePodManifest({
        id: ID, key: 'github.com/e/r', repoUrl: 'git@github.com:e/r.git',
        repoFullName: 'e/r', branch: 'main', baseBranch: 'main',
        sessionName: 'r-main', pvcName: ID,
    });
    assert.deepEqual(
        workspaceContainer(m).env.find((e) => e.name === 'CODEX_VERSION'),
        { name: 'CODEX_VERSION', value: 'latest' });
});

test('the codex update runs in every mode, before supervisord starts codexapp', () => {
    assert.ok(BLOCK, 'codex block missing from entrypoint.sh');
    const at = ENTRYPOINT.indexOf(BLOCK);
    assert.ok(at < ENTRYPOINT.indexOf('exec sudo -E /usr/bin/supervisord'));
    // Not nested in a mode branch: the block starts at the top level.
    assert.match(BLOCK, /^CODEX_VERSION="\$\{CODEX_VERSION:-latest\}"$/m);
});

// Runs the block with a stub npm. `view` prints VIEW_OUT (failing when unset),
// `install` appends its spec to a log and exits INSTALL_RC.
function run({ spec, installed = '0.177.1', view, installRc = 0 }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-boot-'));
    const root = path.join(dir, 'root');
    fs.mkdirSync(path.join(root, '@openai', 'codex'), { recursive: true });
    fs.writeFileSync(path.join(root, '@openai', 'codex', 'package.json'),
        JSON.stringify({ version: installed }));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'npm'), `#!/bin/bash
case "$1" in
  root) echo "${root}" ;;
  view) [ -n "\${VIEW_OUT+x}" ] || exit 1; printf '%s\\n' "$VIEW_OUT" ;;
  install) echo "\${@: -1}" >> "${dir}/installs"; exit "$INSTALL_RC" ;;
esac
`, { mode: 0o755 });
    const env = {
        PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
        INSTALL_RC: String(installRc),
        ...(spec === undefined ? {} : { CODEX_VERSION: spec }),
        ...(view === undefined ? {} : { VIEW_OUT: view }),
    };
    const out = execFileSync('bash', ['-uo', 'pipefail', '-c', BLOCK], { env, encoding: 'utf8' });
    const log = path.join(dir, 'installs');
    const installs = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    fs.rmSync(dir, { recursive: true, force: true });
    return { out, installs };
}

test('latest installs the newest codex when the pod is behind', () => {
    const { installs } = run({ view: '0.179.0' });
    assert.deepEqual(installs, ['@openai/codex@0.179.0']);
});

test('an already-current codex is not reinstalled', () => {
    assert.deepEqual(run({ view: '0.177.1' }).installs, []);
    assert.deepEqual(run({ spec: '0.177.1' }).installs, []);
});

test('an exact version is installed without asking the registry', () => {
    // No VIEW_OUT: a registry lookup would fail and install nothing.
    assert.deepEqual(run({ spec: '0.176.0' }).installs, ['@openai/codex@0.176.0']);
});

test('a range takes the newest version npm lists', () => {
    const view = "@openai/codex@0.178.0 '0.178.0'\n@openai/codex@0.178.1 '0.178.1'";
    assert.deepEqual(run({ spec: '0.178', view }).installs, ['@openai/codex@0.178.1']);
});

test('an unreachable registry or a failed install only warns', () => {
    const lookup = run({});
    assert.deepEqual(lookup.installs, []);
    assert.match(lookup.out, /WARN: could not resolve @openai\/codex@latest; keeping 0\.177\.1/);

    const install = run({ view: '0.179.0', installRc: 1 });
    assert.match(install.out, /WARN: codex install failed, keeping 0\.177\.1/);
});
