'use strict';

// The in-pod half of kube access: the agent queues `berth-kube`'s request,
// accepts the broker's updates in order only, and writes -- then cleans up --
// the kubeconfig it is handed.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const {
    createKubeAccess, validateRequest, applyUpdate, publicView, STALE_MS,
} = require('../../workspace/kube-access');

const SCRIPT = path.join(__dirname, '..', '..', 'workspace', 'bin', 'berth-kube');

test('validateRequest accepts ro/rw with an optional ttl and reason', () => {
    assert.deepStrictEqual(validateRequest({ access: 'ro' }), { access: 'ro', ttlSeconds: null, reason: '' });
    assert.deepStrictEqual(validateRequest({ access: 'rw', ttlSeconds: 900, reason: 'x' }),
        { access: 'rw', ttlSeconds: 900, reason: 'x' });
    assert.match(validateRequest({ access: 'admin' }).error, /access/);
    assert.match(validateRequest({ access: 'ro', ttlSeconds: -1 }).error, /ttlSeconds/);
    assert.match(validateRequest({ access: 'ro', ttlSeconds: 1.5 }).error, /ttlSeconds/);
    assert.match(validateRequest({ access: 'ro', reason: 'x'.repeat(501) }).error, /reason/);
    assert.match(validateRequest(null).error, /object/);
});

const queued = { id: 'abc', state: 'queued', access: 'rw', updatedAt: 0 };

test('applyUpdate moves forward only, for the current request only', () => {
    assert.match(applyUpdate(null, { id: 'abc', state: 'pending' }).error, /no request/);
    assert.match(applyUpdate(queued, { id: 'zzz', state: 'pending' }).error, /current request/);
    const pending = applyUpdate(queued, { id: 'abc', state: 'pending', matchCode: '42' }, 5);
    assert.strictEqual(pending.state, 'pending');
    assert.strictEqual(pending.matchCode, '42');
    assert.match(applyUpdate(pending, { id: 'abc', state: 'pending' }).error, /already pending/);
    assert.match(applyUpdate(pending, { id: 'abc', state: 'approved', expiresAt: '2030-01-01T00:00:00Z' }).error, /kubeconfig/);
    assert.match(applyUpdate(pending, { id: 'abc', state: 'approved', kubeconfig: 'k' }).error, /expiry/);
    const done = applyUpdate(pending, { id: 'abc', state: 'approved', kubeconfig: 'k', expiresAt: '2030-01-01T00:00:00Z' });
    assert.strictEqual(done.state, 'approved');
    assert.match(applyUpdate(done, { id: 'abc', state: 'denied' }).error, /already approved/);
    assert.match(applyUpdate(queued, { id: 'abc', state: 'bogus' }).error, /unknown state/);
    assert.strictEqual(applyUpdate(queued, { id: 'abc', state: 'denied', message: 'no' }).state, 'denied');
});

test('publicView never carries the credential', () => {
    assert.deepStrictEqual(publicView(null), { state: 'none' });
    assert.ok(!('kubeconfig' in publicView({ id: 'a', kubeconfig: 'secret' })));
});

function send(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(payload);
}

async function serve(opts) {
    const ka = createKubeAccess({ log: { log() {} }, ...opts });
    const server = http.createServer((req, res) => {
        if (!ka.route(req, res, req.url.split('?')[0], send)) send(res, 404, { error: 'not found' });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const call = async (method, p, body) => {
        const res = await fetch(`http://127.0.0.1:${port}${p}`, {
            method, headers: { 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
    };
    return { ka, server, port, call };
}

function tmpHome() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'kube-access-'));
}

test('disabled, every /kube path is a 404 and other paths fall through', async () => {
    const { server, call, ka } = await serve({ enabled: false, kubeconfigPath: '/nonexistent' });
    try {
        assert.strictEqual((await call('GET', '/kube/request')).status, 404);
        assert.strictEqual((await call('POST', '/kube/request', { access: 'ro' })).status, 404);
        assert.strictEqual(ka.health(), null);
    } finally { server.close(); }
});

test('request, approve, and the kubeconfig lands 0600; expiry removes it', async () => {
    const home = tmpHome();
    const kubeconfigPath = path.join(home, '.kube', 'config');
    let now = Date.parse('2030-01-01T00:00:00Z');
    const { server, call, ka } = await serve({ enabled: true, kubeconfigPath, now: () => now });
    try {
        assert.deepStrictEqual((await call('GET', '/kube/request')).body, { state: 'none' });
        const created = await call('POST', '/kube/request', { access: 'rw', ttlSeconds: 900, reason: 'debug' });
        assert.strictEqual(created.status, 202);
        assert.match(created.body.id, /^[A-Za-z0-9_-]{16}$/);
        const { id } = created.body;

        assert.strictEqual((await call('POST', '/kube/request', { access: 'ro' })).status, 409);
        assert.strictEqual((await call('POST', '/kube/request', 'x'.repeat(70 * 1024))).status, 400);

        assert.strictEqual((await call('POST', '/kube/request/update', { id, state: 'pending', matchCode: '42' })).status, 200);
        assert.strictEqual((await call('GET', '/kube/request')).body.matchCode, '42');

        const kubeconfig = '{\n  "current-context": "berth-rw"\n}\n';
        const ok = await call('POST', '/kube/request/update', {
            id, state: 'approved', kubeconfig, expiresAt: '2030-01-01T00:15:00Z', approvedBy: 'alice',
        });
        assert.strictEqual(ok.status, 200);
        assert.ok(!('kubeconfig' in ok.body));
        assert.strictEqual(fs.readFileSync(kubeconfigPath, 'utf8'), kubeconfig);
        assert.strictEqual(fs.statSync(kubeconfigPath).mode & 0o777, 0o600);
        assert.strictEqual(fs.statSync(path.dirname(kubeconfigPath)).mode & 0o777, 0o700);
        assert.deepStrictEqual(ka.health(), { access: 'rw', expiresAt: '2030-01-01T00:15:00.000Z' });
        assert.strictEqual(ka.current.kubeconfig, undefined, 'the credential is not kept in memory');

        // A new request is allowed once the previous one is final.
        now += 16 * 60_000;
        assert.strictEqual(ka.health(), null);
        ka.sweep();
        assert.ok(!fs.existsSync(kubeconfigPath), 'expired credential removed');
        assert.strictEqual((await call('POST', '/kube/request', { access: 'ro' })).status, 202);
    } finally { server.close(); }
});

test('a kubeconfig written by hand is backed up, and an edited one is not deleted', async () => {
    const home = tmpHome();
    const kubeconfigPath = path.join(home, '.kube', 'config');
    fs.mkdirSync(path.dirname(kubeconfigPath));
    fs.writeFileSync(kubeconfigPath, 'mine');
    let now = Date.parse('2030-01-01T00:00:00Z');
    const { server, call, ka } = await serve({ enabled: true, kubeconfigPath, now: () => now });
    try {
        const { id } = (await call('POST', '/kube/request', { access: 'ro' })).body;
        await call('POST', '/kube/request/update', { id, state: 'pending' });
        await call('POST', '/kube/request/update', {
            id, state: 'approved', kubeconfig: '{"current-context": "berth-ro"}', expiresAt: '2030-01-01T00:10:00Z',
        });
        const backups = fs.readdirSync(path.dirname(kubeconfigPath)).filter((f) => f.startsWith('config.bak-'));
        assert.strictEqual(backups.length, 1);
        assert.strictEqual(fs.readFileSync(path.join(path.dirname(kubeconfigPath), backups[0]), 'utf8'), 'mine');

        fs.writeFileSync(kubeconfigPath, 'edited since');
        now += 11 * 60_000;
        ka.sweep();
        assert.strictEqual(fs.readFileSync(kubeconfigPath, 'utf8'), 'edited since');
    } finally { server.close(); }
});

test('a request nobody picks up expires on its own', async () => {
    let now = 0;
    const { server, call } = await serve({ enabled: true, kubeconfigPath: path.join(tmpHome(), 'c'), now: () => now });
    try {
        await call('POST', '/kube/request', { access: 'ro' });
        now += STALE_MS + 1;
        const r = await call('GET', '/kube/request');
        assert.strictEqual(r.body.state, 'expired');
        assert.match(r.body.message, /never picked the request up/);
        assert.strictEqual((await call('POST', '/kube/request', { access: 'ro' })).status, 202);
    } finally { server.close(); }
});

test('the agent wires /kube/* and the health field', () => {
    const agent = fs.readFileSync(path.join(__dirname, '..', '..', 'workspace', 'agent.js'), 'utf8');
    assert.match(agent, /require\('\.\/kube-access'\)/);
    assert.match(agent, /kubeAccess\.route\(req, res, path, send\)/);
    assert.match(agent, /withKube\(health\(\)\)/);
    const dockerfile = fs.readFileSync(path.join(__dirname, '..', '..', 'workspace', 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /workspace\/kube-access\.js \/home\/ubuntu\/agent\//, 'kube-access.js ships beside agent.js');
    assert.match(dockerfile, /COPY workspace\/bin\/berth-kube \/usr\/local\/bin\/berth-kube/);
});

function hasJq() {
    try { execFileSync('jq', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

test('berth-kube waits through approval, prints the match code and exits 0', { skip: !hasJq() && 'jq not installed' }, async () => {
    const kubeconfigPath = path.join(tmpHome(), 'config');
    const { server, port, call, ka } = await serve({ enabled: true, kubeconfigPath });
    try {
        const child = spawn('bash', [SCRIPT, 'rw', '--ttl', '15m', '--reason', 'debug pods'], {
            env: { ...process.env, AGENT_PORT: String(port) },
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        const exited = new Promise((r) => child.on('exit', r));

        // Play the broker.
        while (!ka.current) await new Promise((r) => setTimeout(r, 50));
        const { id } = ka.current;
        assert.strictEqual(ka.current.ttlSeconds, 900);
        assert.strictEqual(ka.current.reason, 'debug pods');
        await call('POST', '/kube/request/update', { id, state: 'pending', matchCode: '42', bindingMessage: 'Berth kubectl …' });
        await new Promise((r) => setTimeout(r, 2500));
        await call('POST', '/kube/request/update', {
            id, state: 'approved', kubeconfig: '{}', expiresAt: '2030-01-01T00:15:00Z', approvedBy: 'alice',
        });
        assert.strictEqual(await exited, 0, out);
        assert.match(out, /Match code:\s+42/);
        assert.match(out, /Approved by alice/);
    } finally { server.close(); }
});

test('berth-kube exits 4 when not enabled and 2 when denied', { skip: !hasJq() && 'jq not installed' }, async () => {
    const off = await serve({ enabled: false, kubeconfigPath: '/nonexistent' });
    try {
        const code = await new Promise((r) => spawn('bash', [SCRIPT, 'ro'], {
            env: { ...process.env, AGENT_PORT: String(off.port) }, stdio: 'ignore',
        }).on('exit', r));
        assert.strictEqual(code, 4);
    } finally { off.server.close(); }

    const on = await serve({ enabled: true, kubeconfigPath: path.join(tmpHome(), 'config') });
    try {
        const child = spawn('bash', [SCRIPT, 'ro'], { env: { ...process.env, AGENT_PORT: String(on.port) }, stdio: 'ignore' });
        const exited = new Promise((r) => child.on('exit', r));
        while (!on.ka.current) await new Promise((r) => setTimeout(r, 50));
        await on.call('POST', '/kube/request/update', { id: on.ka.current.id, state: 'denied', message: 'user_reported' });
        assert.strictEqual(await exited, 2);
    } finally { on.server.close(); }
});
