'use strict';

// berth-restart: restarts the pod it runs in by shutting supervisord down.
// `sudo` is a stub that records its arguments, so nothing here is restarted.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const WORKSPACE = path.join(__dirname, '..', '..', 'workspace');
const SCRIPT = path.join(WORKSPACE, 'bin', 'berth-restart');
const SHUTDOWN = '-n supervisorctl shutdown\n';

/** Run a command with the stub sudo first on PATH; report what sudo was asked. */
function run(t, command, args, { input = '', sudoExit = 0 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'berth-restart-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const log = path.join(dir, 'calls');
    fs.writeFileSync(path.join(dir, 'sudo'),
        `#!/bin/bash\necho "$*" >> '${log}'\necho 'stub output'\nexit ${sudoExit}\n`, { mode: 0o755 });
    const result = spawnSync(command, args, {
        env: { PATH: `${dir}:${process.env.PATH}` }, input, encoding: 'utf8', timeout: 10000,
    });
    return { ...result, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

const restart = (t, args, opts) => run(t, 'bash', [SCRIPT, ...args], opts);

/** Answer the question on a real pty (util-linux `script`). */
const answer = (t, input) => run(t, 'script', ['-qec', `bash '${SCRIPT}'`, '/dev/null'], { input });

test('--yes and -y shut supervisord down without asking', (t) => {
    for (const flag of ['--yes', '-y']) {
        const r = restart(t, [flag]);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.calls, SHUTDOWN);
        assert.doesNotMatch(r.stdout, /Restart now/);
    }
});

test('without a terminal it refuses, even when "y" is piped in', (t) => {
    const r = restart(t, [], { input: 'y\n' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--yes/);
    assert.equal(r.calls, '');
});

test('on a terminal it says what is lost and kept, and restarts on yes', (t) => {
    const r = answer(t, 'y\n');
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /Lost: .*Postgres/s);
    assert.match(r.stdout, /Kept: \/workspace/);
    assert.equal(r.calls, SHUTDOWN);
});

test('any other answer changes nothing', (t) => {
    for (const input of ['n\n', '\n', 'yep\n']) {
        const r = answer(t, input);
        assert.equal(r.status, 1, JSON.stringify(input));
        assert.match(r.stdout, /nothing was changed/);
        assert.equal(r.calls, '');
    }
});

test('an unknown option is refused, --yes or not', (t) => {
    const r = restart(t, ['--yes', '--force']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unknown option '--force'/);
    assert.equal(r.calls, '');
});

test('a failed shutdown is reported with its output', (t) => {
    const r = restart(t, ['--yes'], { sudoExit: 1 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /could not stop supervisord: stub output/);
    assert.doesNotMatch(r.stdout, /Restarting/);
});

test('--help prints usage and restarts nothing', (t) => {
    const r = restart(t, ['--help']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /berth-restart \[--yes\]/);
    assert.doesNotMatch(r.stdout, /^set /m);
    assert.equal(r.calls, '');
});

test('the image installs it, and supervisord is the main process it relies on', () => {
    const dockerfile = fs.readFileSync(path.join(WORKSPACE, 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /^COPY workspace\/bin\/berth-restart \/usr\/local\/bin\/berth-restart$/m);
    assert.match(dockerfile, /chmod \+x [^&]*\/usr\/local\/bin\/berth-restart/);
    const entrypoint = fs.readFileSync(path.join(WORKSPACE, 'entrypoint.sh'), 'utf8');
    assert.match(entrypoint.trim().split('\n').pop(), /^exec sudo -E \/usr\/bin\/supervisord -n /);
});
