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
    createKubeAccess, validateRequest, applyUpdate, publicView, STALE_MS, ACCESS,
} = require('../../workspace/kube-access');
const { LEVELS } = require('../lib/kubeAccess');

const SCRIPT = path.join(__dirname, '..', '..', 'workspace', 'bin', 'berth-kube');

test('validateRequest accepts each level with an optional ttl and reason', () => {
    assert.deepStrictEqual(validateRequest({ access: 'view' }), { access: 'view', ttlSeconds: null, reason: '' });
    assert.deepStrictEqual(validateRequest({ access: 'admin', ttlSeconds: 900, reason: 'x' }),
        { access: 'admin', ttlSeconds: 900, reason: 'x' });
    assert.match(validateRequest({ access: 'root' }).error, /access/);
    assert.match(validateRequest({ access: 'view', ttlSeconds: -1 }).error, /ttlSeconds/);
    assert.match(validateRequest({ access: 'view', ttlSeconds: 1.5 }).error, /ttlSeconds/);
    assert.match(validateRequest({ access: 'view', reason: 'x'.repeat(501) }).error, /reason/);
    assert.match(validateRequest(null).error, /object/);
});

const queued = { id: 'abc', state: 'queued', access: 'admin', updatedAt: 0 };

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
        assert.strictEqual((await call('POST', '/kube/request', { access: 'view' })).status, 404);
        assert.strictEqual(ka.health(), null);
    } finally { server.close(); }
});

test('request, approve, and the kubeconfig lands 0600; expiry removes it', async () => {
    const home = tmpHome();
    const kubeconfigPath = path.join(home, '.kube', 'config');
    let now = Date.parse('2030-01-01T00:00:00Z');
    const { server, call, ka } = await serve({ enabled: true, kubeconfigPath, now: () => now });
    try {
        assert.deepStrictEqual((await call('GET', '/kube/request')).body, { state: 'none', execDeniedNamespaces: null });
        const created = await call('POST', '/kube/request', { access: 'admin', ttlSeconds: 900, reason: 'debug' });
        assert.strictEqual(created.status, 202);
        assert.match(created.body.id, /^[A-Za-z0-9_-]{16}$/);
        const { id } = created.body;

        assert.strictEqual((await call('POST', '/kube/request', { access: 'view' })).status, 409);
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
        assert.deepStrictEqual(ka.health(), { access: 'admin', expiresAt: '2030-01-01T00:15:00.000Z' });
        assert.strictEqual(ka.current.kubeconfig, undefined, 'the credential is not kept in memory');

        // A new request is allowed once the previous one is final.
        now += 16 * 60_000;
        assert.strictEqual(ka.health(), null);
        ka.sweep();
        assert.ok(!fs.existsSync(kubeconfigPath), 'expired credential removed');
        assert.strictEqual((await call('POST', '/kube/request', { access: 'view' })).status, 202);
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
        const { id } = (await call('POST', '/kube/request', { access: 'view' })).body;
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
        await call('POST', '/kube/request', { access: 'view' });
        now += STALE_MS + 1;
        const r = await call('GET', '/kube/request');
        assert.strictEqual(r.body.state, 'expired');
        assert.match(r.body.message, /never picked the request up/);
        assert.strictEqual((await call('POST', '/kube/request', { access: 'view' })).status, 202);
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
        const child = spawn('bash', [SCRIPT, 'exec', '--ttl', '15m', '--reason', 'debug pods'], {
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
        const code = await new Promise((r) => spawn('bash', [SCRIPT, 'view'], {
            env: { ...process.env, AGENT_PORT: String(off.port) }, stdio: 'ignore',
        }).on('exit', r));
        assert.strictEqual(code, 4);
    } finally { off.server.close(); }

    const on = await serve({ enabled: true, kubeconfigPath: path.join(tmpHome(), 'config') });
    try {
        const child = spawn('bash', [SCRIPT, 'view'], { env: { ...process.env, AGENT_PORT: String(on.port) }, stdio: 'ignore' });
        const exited = new Promise((r) => child.on('exit', r));
        while (!on.ka.current) await new Promise((r) => setTimeout(r, 50));
        await on.call('POST', '/kube/request/update', { id: on.ka.current.id, state: 'denied', message: 'user_reported' });
        assert.strictEqual(await exited, 2);
    } finally { on.server.close(); }
});

/** Runs berth-kube to its exit against the agent on `port`. */
function run(port, ...args) {
    return new Promise((resolve) => {
        const child = spawn('bash', [SCRIPT, ...args], { env: { ...process.env, AGENT_PORT: String(port) } });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('close', (code) => resolve({ code, out, err }));
    });
}

const PENDING = {
    state: 'pending', matchCode: '42', bindingMessage: 'Berth kubectl read-only', approvalUri: 'https://auth.example/x',
};

async function update(s, body) {
    while (!s.ka.current) await new Promise((r) => setTimeout(r, 20));
    const res = await s.call('POST', '/kube/request/update', { id: s.ka.current.id, ...body });
    assert.strictEqual(res.status, 200);
}

test('a grant past its expiry is neither approved nor unanswered', () => {
    const req = { id: 'a', state: 'approved', expiresAt: '2030-01-01T00:00:00.000Z' };
    const end = Date.parse(req.expiresAt);
    assert.strictEqual(publicView(req, end - 1).state, 'approved');
    assert.strictEqual(publicView(req, end).state, 'grant-expired');
});

test('berth-kube --print-code exits with the code; status, exit 5 and wait carry on from it', async () => {
    let now = Date.now();
    const s = await serve({ enabled: true, kubeconfigPath: path.join(tmpHome(), 'config'), now: () => now });
    try {
        const none = await run(s.port, 'wait');
        assert.strictEqual(none.code, 1);
        assert.match(none.err, /no request/);

        const asked = run(s.port, 'view', '--print-code');
        await update(s, PENDING);
        const code = await asked;
        assert.strictEqual(code.code, 0);
        assert.match(code.out, /Match code: +42/);

        const status = await run(s.port, 'status');
        assert.match(status.out, /code: +42/);
        assert.match(status.out, /Berth kubectl read-only/);
        assert.match(status.out, /https:\/\/auth\.example\/x/);

        const second = await run(s.port, 'admin');
        assert.strictEqual(second.code, 5);
        assert.match(second.err, /already waiting[^]*code: +42/);

        const waiting = run(s.port, 'wait');
        const expiresAt = new Date(now + 900_000).toISOString();
        await update(s, { state: 'approved', kubeconfig: '{}', approvedBy: 'me', expiresAt });
        const answered = await waiting;
        assert.strictEqual(answered.code, 0);
        assert.match(answered.out, /Approved by me: kubectl view access/);

        now += 900_000;
        assert.match((await run(s.port, 'status')).out, /state: +grant-expired/);
        const late = await run(s.port, 'wait');
        assert.strictEqual(late.code, 1);
        assert.match(late.err, /approved, but ended/);
    } finally { s.server.close(); }
});

test('berth-kube --json prints only JSON on stdout, one line per state change', async () => {
    const s = await serve({ enabled: true, kubeconfigPath: path.join(tmpHome(), 'config') });
    const lines = (out) => out.trim().split('\n').map((l) => JSON.parse(l));
    try {
        assert.deepStrictEqual(lines((await run(s.port, 'status', '--json')).out), [{ state: 'none', execDeniedNamespaces: null }]);
        const asked = run(s.port, 'view', '--json', '--print-code');
        await update(s, PENDING);
        const got = lines((await asked).out);
        assert.deepStrictEqual(got.map((l) => l.state), ['queued', 'pending']);
        assert.strictEqual(got[1].matchCode, '42');

        const second = await run(s.port, 'view', '--json');
        assert.strictEqual(second.code, 5);
        assert.strictEqual(lines(second.out)[0].matchCode, '42');

        await update(s, { state: 'denied', message: 'no' });
        const denied = await run(s.port, 'wait', '--json');
        assert.strictEqual(denied.code, 2);
        assert.deepStrictEqual(lines(denied.out).map((l) => l.state), ['denied']);
    } finally { s.server.close(); }
});

test('berth-kube asks for each level, and for the new one under an old name', async () => {
    assert.deepStrictEqual(ACCESS, Object.keys(LEVELS), 'the agent and the broker know the same levels');
    for (const [asked, access] of [...ACCESS.map((a) => [a, a]), ['ro', 'view'], ['rw', 'admin']]) {
        const s = await serve({ enabled: true, kubeconfigPath: path.join(tmpHome(), 'config') });
        try {
            const { code, out, err } = await run(s.port, asked, '--no-wait', '--json', '--ttl', '10m');
            assert.strictEqual(code, 0, err);
            assert.strictEqual(JSON.parse(out).access, access, 'stdout is JSON alone');
            assert.strictEqual(s.ka.current.ttlSeconds, 600);
            if (asked === access) assert.strictEqual(err, '');
            else assert.match(err, new RegExp(`'${asked}' is now called '${access}'`));
        } finally { s.server.close(); }
    }
    assert.strictEqual((await run(1, 'root')).code, 1);
    assert.match((await run(1, 'wait', '--ttl', '10m')).err, /unknown option --ttl/);
});

test('berth-kube names the namespaces where exec is refused before and while asking', async () => {
    const s = await serve({ enabled: true, kubeconfigPath: path.join(tmpHome(), 'config') });
    try {
        assert.match((await run(s.port, 'status')).out, /no exec: +unknown/);
        for (const bad of [{}, { execDeniedNamespaces: 'x' }, { execDeniedNamespaces: ['a b'] }]) {
            assert.strictEqual((await s.call('POST', '/kube/info', bad)).status, 400);
        }
        assert.strictEqual((await s.call('POST', '/kube/info', { execDeniedNamespaces: ['argocd', 'berth'] })).status, 200);

        assert.match((await run(s.port, 'status')).out, /no request\nno exec: +argocd, berth/);
        assert.match((await run(s.port, 'help')).out, /Protected namespaces[^]*argocd, berth/);
        assert.deepStrictEqual(JSON.parse((await run(s.port, 'status', '--json')).out).execDeniedNamespaces, ['argocd', 'berth']);
        assert.match((await run(s.port, 'exec', '--no-wait')).out, /Exec will be refused in: argocd, berth/);
    } finally { s.server.close(); }
    const help = await run(1, 'help');
    assert.strictEqual(help.code, 0, 'help works without an agent');
    assert.doesNotMatch(help.out, /Protected namespaces \(/);
});
