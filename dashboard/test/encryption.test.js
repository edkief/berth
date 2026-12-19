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
    fs.mkdirSync(STORE);
    port = await new Promise((resolve) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
            const p = s.address().port;
            s.close(() => resolve(p));
        });
    });
    // No directory cache: the tests also write to the store behind its back.
    server = spawn('rclone', ['--config', '/dev/null', 'serve', 's3', '--addr', `127.0.0.1:${port}`,
        '--auth-key', 'AKIATEST12345,s3secret12345', '--dir-cache-time', '0s', STORE], { stdio: 'ignore' });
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
    fs.mkdirSync(dir);
    const b = {
        name, dir,
        objects() {
            return fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort();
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
