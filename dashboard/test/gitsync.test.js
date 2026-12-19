'use strict';

// `berth-config-sync git`: an editor user's own git credentials. The promises
// under test: nothing local is lost, nothing secret is printed, and nothing is
// published from a pod that did not opt in.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', '..', 'shared', 'berth-config-sync', 'berth-config-sync');
const TOKEN = 'gho_verysecrettoken';
const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nverysecretkey\n-----END OPENSSH PRIVATE KEY-----\n';
const HOSTS = `github.com:\n    oauth_token: ${TOKEN}\n    user: tenant\n    git_protocol: https\n`;
const IDENTITY = '[user]\n\tname = Secret Tenant\n\temail = tenant@example.com\n';

const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;

/** A bucket shared by any number of volumes. */
function bucket() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitsync-'));
    const bin = path.join(root, 'bin');
    const store = path.join(root, 's3');
    fs.mkdirSync(bin);
    fs.mkdirSync(store);
    // rclone --config F cat R | copyto SRC R; 4 is its "object not found".
    fs.writeFileSync(path.join(bin, 'rclone'), [
        '#!/bin/sh',
        `[ -e "${root}/down" ] && { echo "connection refused" >&2; exit 1; }`,
        'case "$3" in',
        `  cat) f="${store}/\${4#cfg:}"; [ -e "$f" ] || exit 4; cat "$f" ;;`,
        `  copyto) f="${store}/\${5#cfg:}"; mkdir -p "$(dirname "$f")"; cp "$4" "$f" ;;`,
        'esac',
    ].join('\n'), { mode: 0o755 });
    return { root, bin, store, object: path.join(store, 'claude-config', 'auth', 'git.json') };
}

let n = 0;
function volume(b, files = {}, extraEnv = {}) {
    const dir = path.join(b.root, `vol${n++}`);
    fs.mkdirSync(dir);
    const env = {
        PATH: `${b.bin}:${process.env.PATH}`, HOME: b.root, GIT_SYNC_DIR: dir,
        GIT_SYNC_ENABLE: '1', WORKSPACE_MODE: 'editor', GITHUB_TOKEN: '', GH_TOKEN: '',
        S3_ENDPOINT: 'http://s3.test', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's3secret', ...extraEnv,
    };
    const v = {
        dir, env,
        file: (name) => path.join(dir, name),
        read: (name) => fs.readFileSync(path.join(dir, name), 'utf8'),
        write(name, body) {
            fs.mkdirSync(path.dirname(v.file(name)), { recursive: true });
            fs.writeFileSync(v.file(name), body);
        },
        run(...args) {
            const r = spawnSync(process.execPath, [CLI, 'git', ...args], { env, encoding: 'utf8' });
            const out = r.stdout + r.stderr;
            for (const secret of [TOKEN, 'verysecretkey', 'Secret Tenant', 'tenant@example.com', 's3secret']) {
                assert.ok(!out.includes(secret), `git ${args.join(' ')} printed ${secret}`);
            }
            return { code: r.status, out };
        },
        ok(...args) {
            const r = v.run(...args);
            assert.equal(r.code, 0, r.out);
            return r;
        },
        json: (...args) => JSON.parse(v.run(...args, '--json').out),
        backups: () => fs.readdirSync(dir).filter((f) => f.startsWith('backup-')),
    };
    for (const [name, body] of Object.entries(files)) v.write(name, body);
    return v;
}

const FULL = { gitconfig: IDENTITY, 'gh/hosts.yml': HOSTS, 'gh/config.yml': 'version: "1"\n',
    'ssh/id_ed25519': KEY, 'ssh/config': 'Host x\n', 'ssh/known_hosts': 'a ssh-rsa AAA\n' };

test('a push restores in full on an empty volume, with private modes', () => {
    const b = bucket();
    volume(b, FULL).ok('push');
    const fresh = volume(b);
    fresh.ok('pull');
    for (const [name, body] of Object.entries(FULL)) {
        assert.equal(fresh.read(name), body, name);
        assert.equal(fs.statSync(fresh.file(name)).mode & 0o777, 0o600, name);
    }
    assert.equal(fs.statSync(fresh.file('ssh')).mode & 0o777, 0o700);
    assert.equal(fresh.json('status').unpushed, false);
    assert.equal(fresh.json('pull').reason, 'already up to date');
});

test('no remote object is nothing to pull; an unreachable one is an error', () => {
    const b = bucket();
    const v = volume(b, FULL);
    assert.equal(v.json('pull').reason, 'no remote git credentials');
    assert.equal(v.read('gitconfig'), IDENTITY);
    fs.writeFileSync(path.join(b.root, 'down'), '');
    for (const cmd of ['pull', 'push']) assert.equal(v.run(cmd).code, 1);
    const s = v.json('status');
    assert.match(s.remoteError, /connection refused/);
});

test('an unedited volume adopts a newer remote, deletions included', () => {
    const b = bucket();
    const one = volume(b, FULL);
    one.ok('push');
    const two = volume(b);
    two.ok('pull');

    fs.unlinkSync(one.file('ssh/id_ed25519'));
    one.write('ssh/config', 'Host y\n');
    one.ok('push');

    // A host ssh learned meanwhile is not an edit, and survives.
    fs.appendFileSync(two.file('ssh/known_hosts'), 'b ssh-rsa BBB\n');
    two.ok('pull');
    assert.equal(two.read('ssh/config'), 'Host y\n');
    assert.ok(!fs.existsSync(two.file('ssh/id_ed25519')));
    assert.equal(two.read('ssh/known_hosts'), 'a ssh-rsa AAA\nb ssh-rsa BBB\n');
    assert.deepEqual(two.backups(), []);
});

test('a pull never overwrites unpushed edits; --force keeps a backup', () => {
    const b = bucket();
    const one = volume(b, FULL);
    one.ok('push');
    const two = volume(b);
    two.ok('pull');

    two.write('ssh/config', 'Host mine\n');
    assert.equal(two.json('status').unpushed, true);
    assert.equal(two.run('pull').code, 3, 'remote unchanged');
    one.write('ssh/config', 'Host theirs\n');
    one.ok('push');
    const r = two.run('pull');
    assert.equal(r.code, 3);
    assert.match(r.out, /not pushed, and the remote changed too/);
    assert.equal(two.read('ssh/config'), 'Host mine\n');
    assert.equal(two.run('push').code, 3, 'and a push would clobber theirs');

    two.ok('pull', '--force');
    assert.equal(two.read('ssh/config'), 'Host theirs\n');
    const [backup] = two.backups();
    assert.equal(two.read(`${backup}/ssh/config`), 'Host mine\n');
    assert.equal(fs.statSync(two.file(`${backup}/ssh/id_ed25519`)).mode & 0o777, 0o600);
});

test('local files that were never synced are kept too', () => {
    const b = bucket();
    volume(b, FULL).ok('push');
    const v = volume(b, { gitconfig: '[user]\n\tname = other\n' });
    assert.equal(v.run('pull').code, 3);
    assert.equal(v.read('gitconfig'), '[user]\n\tname = other\n');
});

test('push --force replaces a newer remote, and the generation keeps rising', () => {
    const b = bucket();
    const one = volume(b, FULL);
    const two = volume(b, { gitconfig: IDENTITY });
    one.ok('push');
    assert.equal(two.run('push').code, 3);
    assert.equal(two.json('push', '--force').generation, 2);
    assert.equal(two.json('push').pushed, false);
});

test('a pull interrupted halfway is finished by the next one', () => {
    const b = bucket();
    volume(b, FULL).ok('push');
    const v = volume(b, { gitconfig: IDENTITY, 'sync-state.json': '{"adopting":true}' });
    v.ok('pull');
    assert.equal(v.read('ssh/id_ed25519'), KEY);
    assert.equal(v.backups().length, 1);
});

test("the editor's own sshd files, links and sockets are never published", () => {
    const b = bucket();
    const v = volume(b, { ...FULL, 'ssh/authorized_keys': 'k', 'ssh/sshd_config': 'Port 2222',
        'ssh/berth-env': `export GITHUB_TOKEN=${TOKEN}`, 'ssh/sub/key': 'x', 'gh/other': 'x' });
    fs.symlinkSync('/etc/passwd', v.file('ssh/link'));
    v.ok('push');
    const doc = JSON.parse(fs.readFileSync(b.object, 'utf8'));
    assert.deepEqual(Object.keys(doc.files).sort(), Object.keys(FULL).sort());
});

test('a remote entry outside the synced set is refused, not written', () => {
    const b = bucket();
    fs.mkdirSync(path.dirname(b.object), { recursive: true });
    const x = Buffer.from('x').toString('base64');
    for (const name of ['../evil', 'ssh/../../evil', 'ssh/..', 'ssh/authorized_keys', '/etc/evil']) {
        fs.writeFileSync(b.object, JSON.stringify({ generation: 1, files: { [name]: x } }));
        const v = volume(b);
        assert.equal(v.run('pull').code, 1, name);
        assert.deepEqual(fs.readdirSync(v.dir), [], name);
    }
    // Unreadable content is not quoted back (JSON.parse errors do), and a push repairs it.
    fs.writeFileSync(b.object, `${TOKEN} not json`);
    const v = volume(b, FULL);
    assert.equal(v.run('pull').code, 1);
    v.ok('push');
});

test('GIT_S3_KEY and AUTH_S3_BUCKET place the object', () => {
    const b = bucket();
    volume(b, FULL, { AUTH_S3_BUCKET: 'auth-bucket', GIT_S3_KEY: 'x/me.json' }).ok('push');
    assert.ok(fs.existsSync(path.join(b.store, 'auth-bucket', 'x', 'me.json')));
});

test('off unless the flag is set in editor mode; status still answers', () => {
    const b = bucket();
    for (const env of [{ GIT_SYNC_ENABLE: '' }, { GIT_SYNC_ENABLE: '0' }, { WORKSPACE_MODE: 'workspace' }]) {
        const v = volume(b, FULL, env);
        for (const cmd of ['setup', 'pull', 'push']) {
            const r = v.run(cmd);
            assert.equal(r.code, 1);
            assert.match(r.out, /git sync is off/);
        }
        assert.equal(v.json('status').enabled, false);
    }
    assert.ok(!fs.existsSync(b.object));
});

test('status says what is set, and an empty volume has nothing to push', () => {
    const b = bucket();
    const s = volume(b, FULL).json('status');
    assert.deepEqual([s.githubLogin, s.nameSet, s.emailSet, s.unpushed], [true, true, true, true]);
    assert.deepEqual(s.sshFiles, ['config', 'id_ed25519', 'known_hosts']);
    volume(b, FULL).ok('status');
    assert.equal(volume(b).run('push').code, 1);
    assert.equal(volume(b).run('nonsense').code, 2);
});

test('berth-git is the git group', () => {
    const { resolveGroup } = require(CLI);
    assert.deepEqual(resolveGroup('/usr/local/bin/berth-git', ['setup']), { group: 'git', argv: ['setup'] });
});

/** Run `git setup` on a terminal, answering each prompt as it appears. */
function answer(env, steps) {
    return new Promise((resolve) => {
        const child = spawn('script', ['-qec', `${process.execPath} ${CLI} git setup`, '/dev/null'], { env });
        let stdout = '';
        let from = 0;
        child.stdout.on('data', (c) => {
            stdout += c;
            const at = steps.length ? stdout.indexOf(steps[0][0], from) : -1;
            if (at < 0) return;
            from = at + 1;
            child.stdin.write(`${steps.shift()[1]}\n`);
        });
        const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
        child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout }); });
    });
}

test('setup logs in with gh, sets the identity, makes a key and pushes', { skip: !has('script') || !has('ssh-keygen') }, async () => {
    const b = bucket();
    // gh: `api user` answers only once `auth login` wrote a login, and neither
    // may see a token from the environment.
    fs.writeFileSync(path.join(b.bin, 'gh'), [
        '#!/bin/sh',
        '[ -n "${GH_TOKEN+x}${GITHUB_TOKEN+x}" ] && exit 9',
        'case "$1 $2" in',
        `  "auth login") printf '${HOSTS.replace(/\n/g, '\\n')}' > "$GH_CONFIG_DIR/hosts.yml" ;;`,
        '  "api user") [ -s "$GH_CONFIG_DIR/hosts.yml" ] && echo \'{"login":"tenant","id":7,"name":null}\' ;;',
        'esac',
    ].join('\n'), { mode: 0o755 });
    const v = volume(b, {}, { GITHUB_TOKEN: 'env-token' });
    assert.match(v.run('setup').out, /run it in a terminal/);

    // Each prompt is answered once it shows: gh needs the terminal in between.
    const r = await answer(v.env, [['Sign in to GitHub', 'y'], ['Name on', 'A Tenant'],
        ['Email on', ''], ['Create an SSH key', 'y']]);
    assert.equal(r.status, 0, r.stdout);
    assert.ok(!r.stdout.includes(TOKEN));
    assert.match(r.stdout, /ssh-ed25519 /);
    assert.ok(!r.stdout.includes('PRIVATE KEY'));
    assert.match(v.read('gitconfig'), /name = A Tenant\n\temail = 7\+tenant@users\.noreply\.github\.com/);
    const files = JSON.parse(fs.readFileSync(b.object, 'utf8')).files;
    assert.deepEqual(Object.keys(files).sort(), ['gh/hosts.yml', 'gitconfig', 'ssh/id_ed25519', 'ssh/id_ed25519.pub']);
});

test('empty GITHUB_TOKEN and GH_TOKEN do not mask the gh login', { skip: !has('gh') }, () => {
    // supervisord always sets both, empty without a token.
    const v = volume(bucket(), FULL);
    const env = { ...v.env, GH_CONFIG_DIR: v.file('gh') };
    const token = spawnSync('gh', ['auth', 'token'], { env, encoding: 'utf8' });
    assert.equal(token.stdout.trim(), TOKEN);
    const helper = spawnSync('gh', ['auth', 'git-credential', 'get'],
        { env, encoding: 'utf8', input: 'protocol=https\nhost=github.com\n\n' });
    assert.match(helper.stdout, new RegExp(`password=${TOKEN}`));
});

// ------------------------------------------------------------------ at boot

const WORKSPACE = path.join(__dirname, '..', '..', 'workspace');
const ENTRYPOINT = fs.readFileSync(path.join(WORKSPACE, 'entrypoint.sh'), 'utf8');

/** The entrypoint's text from `from` up to and including the next `to`. */
function slice(from, to) {
    const a = ENTRYPOINT.indexOf(from);
    const z = ENTRYPOINT.indexOf(to, a);
    assert.ok(a >= 0 && z > a, `${from} not found in entrypoint.sh`);
    return ENTRYPOINT.slice(a, z + to.length);
}

/** One container start on `volumeDir`, in a fresh home that looks like the image's. */
function boot(b, volumeDir, extra = {}) {
    const home = fs.mkdtempSync(path.join(b.root, 'home-'));
    const etc = path.join(home, 'etc');
    const secret = path.join(home, 'secret');
    fs.mkdirSync(etc);
    fs.mkdirSync(secret);
    fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = Image Owner\n\temail = owner@example.com\n');
    fs.writeFileSync(path.join(secret, 'id_rsa'), 'owner key');
    fs.writeFileSync(path.join(secret, 'github_token'), 'owner-token');
    // sudo, with /etc redirected; ssh-keyscan offline.
    fs.writeFileSync(path.join(b.bin, 'sudo'), `#!/bin/bash\nexec "\${@/#\\/etc\\/ssh\\//${etc}/}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(b.bin, 'ssh-keyscan'), '#!/bin/sh\n', { mode: 0o755 });
    const link = path.join(b.bin, 'berth-config-sync');
    if (!fs.existsSync(link)) fs.symlinkSync(CLI, link);

    const env = {
        PATH: `${b.bin}:${process.env.PATH}`, HOME: home, WORKSPACE_MODE: 'editor', GIT_SYNC_ENABLE: '1',
        GITHUB_TOKEN: 'pod-token', GIT_CONFIG_SYSTEM: path.join(etc, 'gitconfig'), GIT_SYNC_DIR: volumeDir,
        S3_ENDPOINT: 'http://s3.test', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's', ...extra,
    };
    const script = [
        slice('export GIT_SYNC=false', '\nfi\n'),
        slice('SSH_SECRET_DIR="/run/secrets/github-ssh"', 'export GH_TOKEN="${GITHUB_TOKEN:-}"\n'),
        slice('persist_home() {', '\n}\n'),
        slice('if [ "$GIT_SYNC" = "true" ]; then\n    persist_home', '\nfi\n'),
        slice('if [ "$GIT_SYNC" = "true" ]; then\n    /home/ubuntu/bootstrap/git-sync.sh', '\nfi\n'),
        'echo "GH_TOKEN=[$GH_TOKEN] SSH_STATE_DIR=[${SSH_STATE_DIR:-}]"',
    ].join('\n')
        .replaceAll('/run/secrets/github-ssh', secret)
        .replaceAll('/home/ubuntu/bootstrap', path.join(WORKSPACE, 'bootstrap'))
        .replaceAll('/home/ubuntu', home)
        .replaceAll('/workspace/_home/git', volumeDir);
    const r = spawnSync('/bin/bash', ['-uc', script], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return {
        home, etc, env, out: r.stdout + r.stderr,
        git: (...args) => spawnSync('git', args, { env: { ...env, GITHUB_TOKEN: '' }, cwd: home, encoding: 'utf8' }),
    };
}

test('at boot: no identity until one is set, and it lasts across restarts and volumes', () => {
    const b = bucket();
    const vol = path.join(b.root, 'boot-a');
    const one = boot(b, vol);
    assert.match(one.out, /GH_TOKEN=\[\]/, 'the Secret and the pod token are not used');
    assert.match(one.out, /ignoring the key and token/);
    assert.match(one.out, /run 'berth-git setup'/);
    assert.ok(!fs.existsSync(path.join(one.home, '.ssh', 'id_rsa')));
    assert.match(one.out, /SSH_STATE_DIR=\[[^\]]*\/\.ssh-server\]/);

    one.git('init', '-q', 'repo');
    const refused = one.git('-C', 'repo', 'commit', '--allow-empty', '-m', 'x');
    assert.notEqual(refused.status, 0);
    assert.equal(fs.statSync(path.join(one.etc, 'gitconfig')).mode & 0o044, 0o044, 'readable by the user');
    assert.match(fs.readFileSync(path.join(one.etc, 'gitconfig'), 'utf8'), /gh auth git-credential/);
    assert.match(fs.readFileSync(path.join(one.etc, 'ssh_known_hosts'), 'utf8'), /^github\.com ssh-ed25519 /m);

    // What the user does in a terminal lands on the volume, through the links.
    one.git('config', '--global', 'user.name', 'Tenant');
    one.git('config', '--global', 'user.email', 't@example.com');
    assert.equal(one.git('-C', 'repo', 'commit', '--allow-empty', '-m', 'x').status, 0);
    fs.writeFileSync(path.join(one.home, '.ssh', 'id_ed25519'), KEY);
    fs.chmodSync(path.join(vol, 'ssh', 'id_ed25519'), 0o660); // what fsGroup can do to it

    const two = boot(b, vol); // restart, nothing pushed yet
    assert.equal(two.git('config', 'user.name').stdout.trim(), 'Tenant');
    assert.equal(fs.statSync(path.join(two.home, '.ssh', 'id_ed25519')).mode & 0o777, 0o600);

    const push = spawnSync('berth-config-sync', ['git', 'push'], { env: two.env, encoding: 'utf8' });
    assert.equal(push.status, 0, push.stderr);
    const three = boot(b, path.join(b.root, 'boot-b')); // an empty volume
    assert.equal(three.git('config', 'user.email').stdout.trim(), 't@example.com');
    assert.equal(fs.readFileSync(path.join(three.home, '.ssh', 'id_ed25519'), 'utf8'), KEY);
});

test('at boot: unpushed changes are kept, and S3 being down does not stop it', () => {
    const b = bucket();
    const vol = path.join(b.root, 'boot-c');
    volume(b, FULL).ok('push');
    boot(b, vol);
    fs.writeFileSync(path.join(vol, 'ssh', 'config'), 'Host mine\n');
    assert.match(boot(b, vol).out, /not pushed/);
    assert.equal(fs.readFileSync(path.join(vol, 'ssh', 'config'), 'utf8'), 'Host mine\n');
    fs.writeFileSync(path.join(b.root, 'down'), '');
    assert.match(boot(b, vol).out, /git credentials not pulled/);
});

test('at boot: without the flag, or outside the editor, nothing changes', () => {
    const b = bucket();
    for (const extra of [{ GIT_SYNC_ENABLE: '' }, { WORKSPACE_MODE: 'workspace' }, { WORKSPACE_MODE: 'agent' }]) {
        const vol = path.join(b.root, `off-${n++}`);
        const r = boot(b, vol, extra);
        assert.ok(!fs.existsSync(vol));
        assert.equal(r.git('config', 'user.name').stdout.trim(), 'Image Owner');
        assert.equal(fs.readFileSync(path.join(r.home, '.ssh', 'id_rsa'), 'utf8'), 'owner key');
        assert.match(r.out, /GH_TOKEN=\[owner-token\] SSH_STATE_DIR=\[\]/);
    }
});
