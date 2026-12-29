'use strict';

// A GPU render node arrives root:render 0660 with the host's GID, so the
// entrypoint opens it up. The block is run here for real, on plain files in
// place of the device and against a stub sudo.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ENTRYPOINT = fs.readFileSync(
    path.join(__dirname, '..', '..', 'workspace', 'entrypoint.sh'), 'utf8');
const BLOCK = /^# -+ gpu\n[\s\S]*?(?=^# -+ claude code\n)/m.exec(ENTRYPOINT)?.[0];

// `mode` is the render node's (none: the pod has no GPU). `foreign` makes stat
// report the node on another filesystem than /dev, as a host bind mount is.
function run({ mode, foreign = false, sudoRc = 0 }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-boot-'));
    try {
        const dri = path.join(dir, 'dev', 'dri');
        const node = path.join(dri, 'renderD128');
        const bin = path.join(dir, 'bin');
        const log = path.join(dir, 'sudo.log');
        fs.mkdirSync(bin);
        if (mode !== undefined) {
            fs.mkdirSync(dri, { recursive: true });
            fs.writeFileSync(node, '');
            fs.chmodSync(node, mode);
        }
        fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/bash
echo "$*" >> "${log}"
[ "${sudoRc}" = 0 ] || exit ${sudoRc}
shift; exec "$@"
`, { mode: 0o755 });
        if (foreign) {
            fs.writeFileSync(path.join(bin, 'stat'),
                '#!/bin/bash\ncase "$3" in *renderD*) echo 1 ;; *) echo 2 ;; esac\n',
                { mode: 0o755 });
        }
        const out = execFileSync('bash', ['-uo', 'pipefail', '-c', BLOCK], {
            env: { PATH: `${bin}:${process.env.PATH}`, DRI_DIR: dri }, encoding: 'utf8',
        });
        return {
            out,
            sudo: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().replace(node, 'NODE') : null,
            mode: mode === undefined ? null : fs.statSync(node).mode & 0o777,
        };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// Root passes every -r/-w check, so the unwritable cases need another user.
const skip = process.getuid() === 0 && 'needs a non-root user';

test('the gpu block runs in every mode, before supervisord', () => {
    assert.ok(BLOCK, 'gpu block missing from entrypoint.sh');
    assert.ok(ENTRYPOINT.indexOf(BLOCK) < ENTRYPOINT.indexOf('exec sudo -E /usr/bin/supervisord'));
    assert.match(BLOCK, /^for node in /m); // top level, not in a mode branch
});

test('a pod without a GPU does nothing and says nothing', () => {
    const r = run({});
    assert.equal(r.out, '');
    assert.equal(r.sudo, null);
});

test('an inaccessible render node is opened up', { skip }, () => {
    const r = run({ mode: 0o000 });
    assert.equal(r.sudo, '-n chmod 666 NODE');
    assert.equal(r.mode, 0o666);
});

test('a usable render node is left as it is', () => {
    const r = run({ mode: 0o600 });
    assert.equal(r.sudo, null);
    assert.equal(r.mode, 0o600);
});

test('a render node mounted from the host is never changed', { skip }, () => {
    const r = run({ mode: 0o000, foreign: true });
    assert.equal(r.sudo, null);
    assert.equal(r.mode, 0o000);
    assert.match(r.out, /WARN: .* mounted from the host/);
});

test('a failed chmod warns and does not stop the boot', { skip }, () => {
    const r = run({ mode: 0o000, sudoRc: 1 });
    assert.match(r.out, /WARN: could not open/);
});
