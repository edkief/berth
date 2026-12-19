'use strict';

// S3_ENCRYPTION_KEY: what berth-config-sync stores is unreadable without the
// key, and no mix-up of keys ever turns into plain text or a lost object.
// These run the CLI against a real S3 server (`rclone serve s3`), whose files
// on disk are the stored bytes.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', '..', 'shared', 'berth-config-sync', 'berth-config-sync');
const KEY = 'A'.repeat(20) + 'tenant/key+one==' + 'x'.repeat(8);
const OTHER = 'B'.repeat(20) + 'tenant/key+two==' + 'y'.repeat(8);
const SECRETS = ['verysecretclaude', 'verysecretgithub', 'verysecretsettings', KEY, OTHER];

const skip = spawnSync('rclone', ['version']).status !== 0 && 'no rclone';
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'encryption-'));
const STORE = path.join(ROOT, 's3');
let server;
let port;

test.before(async () => {
    if (skip) return;
    // Made before the server starts, which caches its directory listing.
    for (let i = 0; i < 20; i++) fs.mkdirSync(path.join(STORE, `bucket-${i}`), { recursive: true });
    port = await new Promise((resolve) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
            const p = s.address().port;
            s.close(() => resolve(p));
        });
    });
    server = spawn('rclone', ['--config', '/dev/null', 'serve', 's3', '--addr', `127.0.0.1:${port}`,
        '--auth-key', 'AKIATEST12345,s3secret12345', STORE], { stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
        const up = await new Promise((resolve) => {
            const c = net.connect(port, '127.0.0.1', () => { c.destroy(); resolve(true); });
            c.on('error', () => resolve(false));
        });
        if (up) return;
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('rclone serve s3 did not start');
});
test.after(() => { server?.kill(); });

let n = 0;
/** A bucket, and machines that sync with it. */
function bucket() {
    const name = `bucket-${n++}`;
    const dir = path.join(STORE, name);
    const b = {
        name,
        objects() {
            return fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort();
        },
        /** Store raw bytes, past any encryption. */
        put(f, body) {
            const src = path.join(fs.mkdtempSync(path.join(ROOT, 'put-')), 'f');
            const conf = `${src}.conf`;
            fs.writeFileSync(src, body);
            fs.writeFileSync(conf, `[raw]\ntype = s3\nprovider = Other\nendpoint = http://127.0.0.1:${port}\n`
                + 'access_key_id = AKIATEST12345\nsecret_access_key = s3secret12345\nforce_path_style = true\n');
            const p = spawnSync('rclone', ['--config', conf, 'copyto', '--ignore-times', src, `raw:${name}/${f}`]);
            assert.equal(p.status, 0, String(p.stderr));
        },
        bytes: (f) => fs.readFileSync(path.join(dir, f)),
        snapshot: () => Object.fromEntries(b.objects().map((f) => [f, b.bytes(f).toString('base64')])),
        encrypted: (f) => b.bytes(f).subarray(0, 8).toString() === 'RCLONE\0\0',
        machine(extra = {}, filled = true) {
            const home = fs.mkdtempSync(path.join(ROOT, 'home-'));
            const write = (f, body) => {
                fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
                fs.writeFileSync(path.join(home, f), body);
            };
            if (filled) {
                write('.claude/settings.json', '{"x":"verysecretsettings"}');
                write('.claude/skills/one/SKILL.md', 'skill');
                write('.claude/.credentials.json', JSON.stringify({ claudeAiOauth:
                    { accessToken: 'verysecretclaude', refreshToken: 'r', expiresAt: 9000 } }));
                write('git/gh/hosts.yml', 'github.com:\n    oauth_token: verysecretgithub\n');
            }
            const env = {
                PATH: process.env.PATH, HOME: home, GIT_SYNC_DIR: path.join(home, 'git'),
                GIT_SYNC_ENABLE: '1', WORKSPACE_MODE: 'editor', S3_BUCKET: name,
                S3_ENDPOINT: `http://127.0.0.1:${port}`, S3_ACCESS_KEY_ID: 'AKIATEST12345',
                S3_SECRET_ACCESS_KEY: 's3secret12345', ...extra,
            };
            const run = (...args) => {
                const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
                const out = r.stdout + r.stderr;
                for (const s of SECRETS) assert.ok(!out.includes(s), `${args.join(' ')} printed a secret`);
                return { code: r.status, out };
            };
            const ok = (...args) => { const r = run(...args); assert.equal(r.code, 0, r.out); return r; };
            return {
                home, write, run, ok,
                read: (f) => fs.readFileSync(path.join(home, f), 'utf8'),
                pushAll() { ok('claude', 'push'); ok('claude', 'token', 'push'); ok('git', 'push'); },
            };
        },
    };
    return b;
}

const STORED = ['auth/git.json', 'auth/token.json', 'config/settings.json', 'config/skills.tar.gz', 'manifest.json'];
const PUSHES = [['claude', 'push'], ['claude', 'push', '--force'], ['claude', 'token', 'push'],
    ['claude', 'token', 'push', '--force'], ['git', 'push'], ['git', 'push', '--force']];

test('everything is encrypted under its usual name, and comes back with the key', { skip }, () => {
    const b = bucket();
    b.machine({ S3_ENCRYPTION_KEY: KEY }).pushAll();
    assert.deepEqual(b.objects(), STORED);
    for (const f of b.objects()) {
        assert.ok(b.encrypted(f), `${f} is not encrypted`);
        for (const s of SECRETS) assert.ok(!b.bytes(f).includes(s), `${s} is readable in ${f}`);
    }
    const fresh = b.machine({ S3_ENCRYPTION_KEY: KEY }, false);
    fresh.ok('claude', 'pull');
    fresh.ok('git', 'pull');
    assert.match(fresh.read('.claude/settings.json'), /verysecretsettings/);
    assert.equal(fresh.read('.claude/skills/one/SKILL.md'), 'skill');
    assert.match(fresh.read('.claude/.credentials.json'), /verysecretclaude/);
    assert.match(fresh.read('git/gh/hosts.yml'), /verysecretgithub/);
});

test('without a key nothing changes: plain objects, and the same rclone config', { skip }, () => {
    const b = bucket();
    b.machine().pushAll();
    assert.match(b.bytes('auth/token.json').toString(), /verysecretclaude/);
    const { rcloneConfigBody } = require(CLI);
    Object.assign(process.env, { S3_ENDPOINT: 'http://e', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's' });
    assert.equal(rcloneConfigBody(null), ['[cfg]', 'type = s3', 'provider = Other', 'endpoint = http://e',
        'access_key_id = a', 'secret_access_key = s', 'region = garage', 'location_constraint = garage',
        'force_path_style = true', 'env_auth = false', ''].join('\n'));
    assert.ok(!rcloneConfigBody(KEY).includes(KEY));
});

test('a lost, wrong or unexpected key stops every command and changes nothing', { skip }, () => {
    const enc = bucket();
    enc.machine({ S3_ENCRYPTION_KEY: KEY }).pushAll();
    const plain = bucket();
    plain.machine().pushAll();
    for (const [b, env, why] of [
        [enc, {}, /is encrypted, but S3_ENCRYPTION_KEY is not set/],
        [enc, { S3_ENCRYPTION_KEY: OTHER }, /wrong S3_ENCRYPTION_KEY/],
        [plain, { S3_ENCRYPTION_KEY: KEY }, /is not encrypted, but S3_ENCRYPTION_KEY is set/],
    ]) {
        const before = b.snapshot();
        const m = b.machine(env);
        for (const cmd of [...PUSHES, ['claude', 'pull'], ['claude', 'token', 'pull'], ['git', 'pull']]) {
            const r = m.run(...cmd);
            assert.equal(r.code, 1, `${cmd.join(' ')}: ${r.out}`);
            assert.match(r.out, why, cmd.join(' '));
        }
        // `status` is how you find out, so it answers.
        for (const cmd of [['claude', 'status'], ['claude', 'token', 'status'], ['git', 'status']]) {
            assert.match(m.ok(...cmd).out, why, cmd.join(' '));
        }
        assert.deepEqual(b.snapshot(), before);
    }
});

test('a weak or malformed key is refused, and not quoted', { skip }, () => {
    const b = bucket();
    for (const bad of ['tooshort-tooshort-tooshort', `${KEY}\n`, `${KEY} ${KEY}`]) {
        const m = b.machine({ S3_ENCRYPTION_KEY: bad });
        for (const cmd of PUSHES) {
            const r = m.run(...cmd);
            assert.equal(r.code, 1);
            assert.match(r.out, /S3_ENCRYPTION_KEY must be at least 32 characters/);
            assert.ok(!r.out.includes(bad.trim()));
        }
    }
    assert.deepEqual(b.objects(), []);
});

test('S3_ENCRYPTION_REQUIRED without a key writes nothing, even to an empty bucket', { skip }, () => {
    const b = bucket();
    const m = b.machine({ S3_ENCRYPTION_REQUIRED: '1' });
    for (const cmd of [...PUSHES, ['claude', 'pull'], ['git', 'pull']]) {
        const r = m.run(...cmd);
        assert.equal(r.code, 1, r.out);
        assert.match(r.out, /S3_ENCRYPTION_REQUIRED is set but S3_ENCRYPTION_KEY is not/);
    }
    assert.deepEqual(b.objects(), []);
    const s = (env) => JSON.parse(b.machine(env).ok('git', 'status', '--json').out).encryption;
    assert.match(s({ S3_ENCRYPTION_REQUIRED: '1' }), /^error: S3_ENCRYPTION_REQUIRED/);
    assert.equal(s({ S3_ENCRYPTION_REQUIRED: '1', S3_ENCRYPTION_KEY: KEY }), 'on');
    assert.equal(s({}), 'off');
    b.machine({ S3_ENCRYPTION_REQUIRED: '1', S3_ENCRYPTION_KEY: KEY }).pushAll();
});

// ------------------------------------------------------------------- rekey

function keyFile(key, mode = 0o600) {
    const file = path.join(fs.mkdtempSync(path.join(ROOT, 'key-')), 'key');
    fs.writeFileSync(file, `${key}\n`); // as `openssl rand -base64 32 > file` leaves it
    fs.chmodSync(file, mode);
    return file;
}

/** Everything comes back under `key`, on a machine that never saw it. */
function assertReadable(b, key) {
    const m = b.machine({ S3_ENCRYPTION_KEY: key }, false);
    m.ok('claude', 'pull');
    m.ok('git', 'pull');
    assert.equal(m.read('.claude/skills/one/SKILL.md'), 'skill');
    assert.match(m.read('.claude/.credentials.json'), /verysecretclaude/);
    assert.match(m.read('git/gh/hosts.yml'), /verysecretgithub/);
}

test('rekey encrypts a plain bucket, then moves it to another key', { skip }, () => {
    const b = bucket();
    b.machine().pushAll();
    // S3_ENCRYPTION_REQUIRED must not stop the command that fixes it.
    const first = b.machine({ S3_ENCRYPTION_REQUIRED: '1' }, false).ok('rekey', '--new-key-file', keyFile(KEY));
    assert.match(first.out, /5 object\(s\) moved to the new key, 0 already/);
    assert.deepEqual(b.objects(), STORED);
    assert.ok(b.objects().every(b.encrypted));
    assertReadable(b, KEY);

    // In the pod: the current key is the environment's.
    b.machine({ S3_ENCRYPTION_KEY: KEY }, false).ok('rekey', `--new-key-file=${keyFile(OTHER)}`);
    assertReadable(b, OTHER);
    assert.match(b.machine({ S3_ENCRYPTION_KEY: KEY }).run('claude', 'push', '--force').out, /wrong S3_ENCRYPTION_KEY/);
});

test('rekey runs outside the pod, and --current-key-file wins over the environment', { skip }, () => {
    const b = bucket();
    b.machine({ S3_ENCRYPTION_KEY: KEY }).pushAll();
    const out = b.machine({ WORKSPACE_MODE: '', GIT_SYNC_ENABLE: '', S3_ENCRYPTION_KEY: OTHER }, false);
    const r = out.ok('rekey', '--current-key-file', keyFile(KEY), '--new-key-file', keyFile('C'.repeat(40)), '--json');
    assert.equal(JSON.parse(r.out).rekeyed.length, 5);
    assert.deepEqual(fs.readdirSync(out.home), [], 'no local files');
    assertReadable(b, 'C'.repeat(40));
});

test('an interrupted rekey is finished by running it again', { skip }, () => {
    const b = bucket();
    b.machine({ S3_ENCRYPTION_KEY: KEY }).pushAll();
    const old = b.bytes('auth/git.json');
    const m = b.machine({ S3_ENCRYPTION_KEY: KEY }, false);
    const file = keyFile(OTHER);
    m.ok('rekey', '--new-key-file', file);
    b.put('auth/git.json', old); // the one it had not reached
    assert.match(m.ok('rekey', '--new-key-file', file).out, /1 object\(s\) moved to the new key, 4 already/);
    assertReadable(b, OTHER);
});

test('rekey with a wrong, missing or bad key changes nothing', { skip }, () => {
    const b = bucket();
    b.machine({ S3_ENCRYPTION_KEY: KEY }).pushAll();
    const before = b.snapshot();
    const third = keyFile('C'.repeat(40));
    const m = b.machine({ S3_ENCRYPTION_KEY: KEY }, false);
    for (const [machine, args, code, why] of [
        [b.machine({ S3_ENCRYPTION_KEY: OTHER }, false), ['--new-key-file', third], 1, /neither the current key nor the new one; nothing was changed/],
        [b.machine({}, false), ['--new-key-file', third], 1, /neither the current key/],
        [m, ['--new-key-file', keyFile(KEY)], 1, /same as the current/],
        [m, ['--new-key-file', keyFile('short')], 1, /at least 32 characters/],
        [m, ['--new-key-file', '/nonexistent'], 1, /cannot read \/nonexistent \(ENOENT\)/],
        [m, [], 2, /--new-key-file is required/],
        [m, ['--new-key-file'], 2, /needs a file/],
        [m, ['--new-key-file', third, '--nope'], 2, /unknown argument/],
    ]) {
        const r = machine.run('rekey', ...args);
        assert.equal(r.code, code, r.out);
        assert.match(r.out, why);
    }
    assert.deepEqual(b.snapshot(), before);
    assert.match(m.ok('rekey', '--new-key-file', keyFile('C'.repeat(40), 0o644)).out, /can be read by other users/);
    assert.equal(m.ok('rekey', '--help').code, 0);
});
