'use strict';

// The kube-access broker: a request queued in a workspace's agent becomes an
// authz-proxy approval, and only a verified approval becomes a token.

const test = require('node:test');
const assert = require('node:assert');

process.env.NAMESPACE = 'berth';

const {
    createBroker, bindingMessage, clampTtl, renderKubeconfig, kubeAccessPod, podPlace,
    normalizeAccess, execDeniedNamespaces, LEVELS,
} = require('../lib/kubeAccess');
const { BINDING_MESSAGE_MAX, sanitizeBindingMessage } = require('../lib/ciba');

const TTL = { ttlMin: 600, ttlDefault: 900, ttlMax: 1800 };
const CONFIG = {
    ...TTL,
    loginHint: 'alice',
    intents: { view: 'berth-kube-read', exec: 'berth-kube-exec', ops: 'berth-kube-ops', admin: 'berth-kube-admin' },
    serviceAccounts: { view: 'berth-kube-view', exec: 'berth-kube-exec', ops: 'berth-kube-ops', admin: 'berth-kube-admin' },
    server: 'https://kubernetes.default.svc',
    pollMs: 3000,
};

test('clampTtl keeps a grant between 10 and 30 minutes', () => {
    assert.strictEqual(clampTtl(undefined, TTL), 900);
    assert.strictEqual(clampTtl('nope', TTL), 900);
    assert.strictEqual(clampTtl(0, TTL), 900);
    assert.strictEqual(clampTtl(60, TTL), 600);
    assert.strictEqual(clampTtl(1200, TTL), 1200);
    assert.strictEqual(clampTtl(86400, TTL), 1800);
});

test('the binding message leads with level, duration and workspace', () => {
    const m = bindingMessage({ access: 'admin', ttlSeconds: 900, repo: 'edkief/berth', branch: 'main', reason: 'roll back api' });
    assert.strictEqual(m, 'Berth kubectl ADMIN (cluster-admin) 15m · edkief/berth@main · roll back api');
    const view = bindingMessage({ access: 'view', ttlSeconds: 1800, repo: 'e/r', branch: 'b' });
    assert.strictEqual(view, 'Berth kubectl VIEW (read-only) 30m · e/r@b');
});

test('a long or hostile reason is cut, never the head', () => {
    const m = bindingMessage({
        access: 'admin', ttlSeconds: 600, repo: 'e/r', branch: 'main',
        reason: `just‮read\nonly ${'x'.repeat(300)}`,
    });
    assert.ok([...m].length <= BINDING_MESSAGE_MAX);
    assert.ok(m.startsWith('Berth kubectl ADMIN (cluster-admin) 10m · e/r@main · just read only '));
    // Already in authz-proxy's sanitised form: no control or bidi characters,
    // single spaces, trimmed -- so its hash is the one we verify.
    assert.doesNotMatch(m, /[\u0000-\u001f‪-‮]|\s{2,}|^\s|\s$/);
});

test('every binding message is one the SDK will send unchanged', () => {
    const reasons = ['', 'plain', ' padded  ', 'tab\there', 'bidi\u202eflip', 'zero\u200bwidth', '\u00e9'.repeat(200), '\ufeffbom'];
    for (const access of Object.keys(LEVELS)) {
        for (const reason of reasons) {
            const m = bindingMessage({ access, ttlSeconds: 900, repo: 'e/r', branch: 'feat/x\ty', reason });
            assert.strictEqual(sanitizeBindingMessage(m), m, JSON.stringify(m));
        }
    }
});

test('the kubeconfig carries the token, CA and a context named for the level', () => {
    const doc = JSON.parse(renderKubeconfig({ server: 'https://k', caData: 'Q0E=', token: 't0k', access: 'exec' }));
    assert.strictEqual(doc['current-context'], 'berth-exec');
    assert.strictEqual(doc.users[0].user.token, 't0k');
    assert.strictEqual(doc.clusters[0].cluster['certificate-authority-data'], 'Q0E=');
    assert.strictEqual(doc.contexts[0].context.namespace, 'default');
});

function pod(over = {}) {
    return {
        metadata: {
            name: 'berth-ws-r-0badf00d', uid: 'uid-1',
            annotations: { 'berth.kieffer.me/repo-full-name': 'e/r', 'berth.kieffer.me/branch': 'main' },
            ...over.metadata,
        },
        spec: over.spec || { containers: [{ name: 'workspace', env: [{ name: 'KUBE_ACCESS_ENABLE', value: '1' }] }] },
        status: { phase: 'Running', podIP: '10.0.0.5', ...over.status },
    };
}

const editorPod = (over = {}) => pod({ ...over, metadata: { name: 'berth-editor-7d9f-abcde', uid: 'uid-e', labels: { app: 'berth-editor' }, annotations: {}, ...over.metadata } });

function harness({ request = { id: 'req-12345678', state: 'queued', access: 'admin', ttlSeconds: 1200, reason: 'debug' },
    result = { status: 'approved', approvalToken: 'tok' }, verify = async () => ({ username: 'alice', authReqId: 'r1', amr: ['push'] }),
    pods = [pod()], current = pods[0], requestApproval, execList = null } = {}) {
    const updates = [];
    const minted = [];
    const cibaCalls = [];
    let req = request;
    const broker = createBroker({
        config: CONFIG,
        caData: 'Q0E=',
        log: { log() {}, warn() {} },
        ciba: {
            requestApproval: requestApproval || (async (a) => {
                cibaCalls.push(a);
                return { authReqId: 'r1', expiresIn: 120, interval: 5, matchCode: '42', approvalUri: 'https://a/x' };
            }),
            waitForApproval: async () => result,
            verify,
        },
        agent: {
            get: async () => ({ status: 200, body: req }),
            post: async (ip, path, body) => {
                updates.push({ ip, path, body });
                req = { ...req, state: body.state };
                return { status: 200, body: {} };
            },
        },
        cluster: {
            listPods: async () => pods,
            getPod: async () => current,
            execProtected: async () => { if (!execList) throw new Error('forbidden'); return execList; },
            mintToken: async (sa, o) => { minted.push({ sa, ...o }); return { token: 'kube-tok', expiresAt: '2030-01-01T00:20:00.000Z' }; },
        },
    });
    async function run() {
        await broker.tick();
        await Promise.all(broker.active.values());
    }
    return { broker, run, updates, minted, cibaCalls };
}

test('an approved request mints a pod-bound token and hands over a kubeconfig', async () => {
    const h = harness();
    await h.run();
    assert.strictEqual(h.cibaCalls[0].intent, 'berth-kube-admin');
    assert.strictEqual(h.cibaCalls[0].loginHint, 'alice');
    assert.deepStrictEqual(h.updates.map((u) => u.body.state), ['pending', 'approved']);
    assert.strictEqual(h.updates[0].body.matchCode, '42');
    assert.strictEqual(h.updates[0].path, '/kube/request/update');
    assert.deepStrictEqual(h.minted, [{
        sa: 'berth-kube-admin', expirationSeconds: 1200, access: 'admin', pod: { name: 'berth-ws-r-0badf00d', uid: 'uid-1' },
    }]);
    const done = h.updates[1].body;
    assert.strictEqual(done.id, 'req-12345678');
    assert.strictEqual(JSON.parse(done.kubeconfig).users[0].user.token, 'kube-tok');
    assert.strictEqual(done.expiresAt, '2030-01-01T00:20:00.000Z');
});

test('each level is approved under its own intent and minted for its own ServiceAccount', async () => {
    for (const access of Object.keys(LEVELS)) {
        const h = harness({ request: { id: 'req-12345678', state: 'queued', access } });
        await h.run();
        assert.strictEqual(h.cibaCalls[0].intent, CONFIG.intents[access]);
        assert.ok(h.cibaCalls[0].bindingMessage.startsWith(`Berth kubectl ${LEVELS[access].label} 15m · `));
        assert.strictEqual(h.minted[0].sa, CONFIG.serviceAccounts[access]);
        assert.strictEqual(h.minted[0].expirationSeconds, 900);
        assert.strictEqual(JSON.parse(h.updates.at(-1).body.kubeconfig)['current-context'], `berth-${access}`);
    }
    for (const map of [CONFIG.intents, CONFIG.serviceAccounts]) {
        assert.strictEqual(new Set(Object.values(map)).size, Object.keys(LEVELS).length, 'no two levels share one');
    }
});

test('a workspace on an older image still gets access under the old names', async () => {
    for (const [old, access] of [['ro', 'view'], ['rw', 'admin']]) {
        const h = harness({ request: { id: 'req-12345678', state: 'queued', access: old } });
        await h.run();
        assert.strictEqual(h.cibaCalls[0].intent, CONFIG.intents[access]);
        assert.strictEqual(h.minted[0].sa, CONFIG.serviceAccounts[access]);
    }
    for (const bad of ['root', '', null, undefined, 'constructor', '__proto__', ['admin']]) {
        assert.strictEqual(normalizeAccess(bad), null, String(bad));
    }
});

test('denied and expired requests mint nothing and say why', async () => {
    for (const status of ['denied', 'expired']) {
        const h = harness({ result: { status, error: `was ${status}` } });
        await h.run();
        assert.deepStrictEqual(h.updates.map((u) => u.body.state), ['pending', status]);
        assert.strictEqual(h.minted.length, 0);
    }
});

test('an approval that fails verification mints nothing', async () => {
    const h = harness({ verify: async () => { throw new Error('approval is for intent berth-kube-read'); } });
    await h.run();
    assert.strictEqual(h.minted.length, 0);
    assert.strictEqual(h.updates.at(-1).body.state, 'error');
    assert.match(h.updates.at(-1).body.message, /did not verify/);
});

test('a pod replaced while waiting gets nothing', async () => {
    const h = harness({ current: pod({ metadata: { uid: 'uid-2' } }) });
    await h.run();
    assert.strictEqual(h.minted.length, 0);
    assert.deepStrictEqual(h.updates.map((u) => u.body.state), ['pending']);
});

test('an authz-proxy refusal is reported to the pod', async () => {
    const h = harness({ requestApproval: async () => { throw new Error('unauthorized_client'); } });
    await h.run();
    assert.deepStrictEqual(h.updates.map((u) => u.body.state), ['error']);
    assert.match(h.updates[0].body.message, /unauthorized_client/);
});

test('an unknown access level never reaches authz-proxy', async () => {
    const h = harness({ request: { id: 'req-12345678', state: 'queued', access: 'root' } });
    await h.run();
    assert.strictEqual(h.cibaCalls.length, 0);
    assert.strictEqual(h.updates[0].body.state, 'error');
});

test('a request is handled once, even if the pod still reports it queued', async () => {
    const h = harness();
    // The agent never moves off `queued` (its updates are lost).
    const stuck = { status: 200, body: { id: 'req-12345678', state: 'queued', access: 'view' } };
    const broker = createBroker({
        config: CONFIG, log: { log() {}, warn() {} },
        ciba: { requestApproval: async (a) => { h.cibaCalls.push(a); return { authReqId: 'r', interval: 5, expiresIn: 60 }; },
            waitForApproval: async () => ({ status: 'expired' }), verify: async () => ({}) },
        agent: { get: async () => stuck, post: async () => null },
        cluster: { listPods: async () => [pod()], getPod: async () => pod(), mintToken: async () => ({}) },
    });
    await broker.tick();
    await broker.tick();                       // while the first is in flight
    await Promise.all(broker.active.values());
    await broker.tick();                       // after it finished
    assert.strictEqual(h.cibaCalls.length, 1);
});

test('pods not running, terminating, without an IP, or with nothing queued are skipped', async () => {
    const h = harness({
        pods: [
            pod({ status: { phase: 'Pending' } }),
            pod({ status: { podIP: undefined } }),
            pod({ metadata: { deletionTimestamp: '2030-01-01T00:00:00Z' } }),
        ],
    });
    await h.run();
    assert.strictEqual(h.cibaCalls.length, 0);
    const idle = harness({ request: { id: 'req-12345678', state: 'approved', access: 'view' } });
    await idle.run();
    assert.strictEqual(idle.cibaCalls.length, 0);
    const odd = harness({ request: { id: '../x', state: 'queued', access: 'view' } });
    await odd.run();
    assert.strictEqual(odd.cibaCalls.length, 0);
});

test('a pod started without KUBE_ACCESS_ENABLE is never polled', async () => {
    const h = harness({ pods: [pod({ spec: { containers: [{ name: 'workspace', env: [] }] } }), editorPod({ spec: { containers: [{ name: 'workspace' }] } })] });
    await h.run();
    assert.strictEqual(h.cibaCalls.length, 0);
    assert.ok(!kubeAccessPod(pod({ spec: { containers: [{ name: 'files', env: [{ name: 'KUBE_ACCESS_ENABLE', value: '1' }] }] } })),
        'only the workspace container\'s flag counts');
    assert.ok(kubeAccessPod(pod()));
});

test('the standalone editor is served too, named as itself and bound to its own pod', async () => {
    const e = editorPod();
    const h = harness({ pods: [e], current: e });
    await h.run();
    assert.match(h.cibaCalls[0].bindingMessage, /^Berth kubectl ADMIN \(cluster-admin\) 20m · editor · debug$/);
    assert.deepStrictEqual(h.minted[0].pod, { name: 'berth-editor-7d9f-abcde', uid: 'uid-e' });
    assert.strictEqual(podPlace(pod()), 'e/r@main');
    assert.strictEqual(podPlace(e), 'editor');
});

test('the workspace pod template carries only the enable flag', () => {
    const { buildWorkspacePodManifest } = require('../lib/podTemplate');
    const args = {
        id: 'berth-ws-x-0badf00d', key: 'k', repoUrl: 'git@github.com:e/r.git', repoFullName: 'e/r',
        branch: 'main', baseBranch: 'main', sessionName: 'r-main', pvcName: 'p',
    };
    const on = buildWorkspacePodManifest({ ...args, kubeAccess: { enabled: true } });
    const off = buildWorkspacePodManifest({ ...args, kubeAccess: { enabled: false } });
    const names = (m) => m.spec.containers[0].env.map((e) => e.name);
    assert.ok(names(on).includes('KUBE_ACCESS_ENABLE'));
    assert.ok(!names(off).includes('KUBE_ACCESS_ENABLE'));
    for (const m of [on, off]) {
        assert.strictEqual(m.spec.automountServiceAccountToken, false);
        assert.ok(!m.spec.serviceAccountName, 'a workspace must never run as a kube-access ServiceAccount');
        assert.ok(!JSON.stringify(m).includes('berth-kube-'), 'no kube-access ServiceAccount in the pod spec');
        assert.ok(!names(m).some((n) => /KUBE_ACCESS_(CLIENT|AUTHZ)/.test(n)), 'no authz-proxy client in the pod');
    }
});

test('the card shows a live grant only while it lasts', () => {
    const { kubeGrant } = require('../lib/sessions');
    const now = Date.parse('2030-01-01T00:00:00Z');
    assert.deepStrictEqual(kubeGrant({ kube: { access: 'exec', expiresAt: '2030-01-01T00:15:00Z' } }, now),
        { access: 'exec', grants: LEVELS.exec.grants, expiresAt: '2030-01-01T00:15:00.000Z' });
    // An agent from before the rename: its cluster-admin grant is still shown as one.
    assert.strictEqual(kubeGrant({ kube: { access: 'rw', expiresAt: '2030-01-01T00:15:00Z' } }, now).access, 'admin');
    assert.strictEqual(kubeGrant({ kube: { access: 'admin', expiresAt: '2029-12-31T23:59:00Z' } }, now), null);
    assert.strictEqual(kubeGrant({ kube: { access: '<b>', expiresAt: '2030-01-01T00:15:00Z' } }, now), null);
    assert.strictEqual(kubeGrant({ kube: { access: 'view', expiresAt: 'soon' } }, now), null);
    assert.strictEqual(kubeGrant(null, now), null);
});

test('the header asks the editor for a grant only when it was started with kube access', async () => {
    const { editorKube } = require('../lib/editor');
    const asked = [];
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const get = async (ip, path) => { asked.push(`${ip}${path}`); return { status: 200, body: { kube: { access: 'admin', expiresAt } } }; };
    assert.strictEqual(await editorKube([editorPod({ spec: { containers: [{ name: 'workspace' }] } })], get), null);
    assert.strictEqual(await editorKube([editorPod({ metadata: { deletionTimestamp: 'x' } })], get), null);
    assert.deepStrictEqual(asked, [], 'no probe of an editor without kube access');
    assert.deepStrictEqual(await editorKube([editorPod()], get), { access: 'admin', grants: 'cluster-admin', expiresAt });
    assert.deepStrictEqual(asked, ['10.0.0.5/healthz']);
    assert.strictEqual(await editorKube([editorPod()], async () => null), null);
});

const execList = (namespaces) => ({ metadata: { name: 'berth-kube-exec-protected', namespace: 'berth' }, data: { namespaces } });

test('the exec list is read as the admission policy reads it', () => {
    assert.deepStrictEqual(execDeniedNamespaces(execList('kube-system\n  argocd \n\n# why\nberth\n')), ['argocd', 'berth', 'kube-system']);
    assert.deepStrictEqual(execDeniedNamespaces(execList('')), ['berth'], 'its own namespace is always protected');
    assert.strictEqual(execDeniedNamespaces({ metadata: { namespace: 'berth' } }), null);
});

test('a workspace is told where exec is refused, once, and only if its agent can take it', async () => {
    const held = (execDenied) => ({ state: 'none', ...(execDenied === undefined ? {} : { execDeniedNamespaces: execDenied }) });
    const list = execList('argocd\n');
    const sent = async (request, l = list) => {
        const h = harness({ request, execList: l });
        await h.run();
        assert.strictEqual(h.cibaCalls.length, 0);
        return h.updates.map((u) => [u.path, u.body]);
    };
    const info = [['/kube/info', { execDeniedNamespaces: ['argocd', 'berth'] }]];
    assert.deepStrictEqual(await sent(held(null)), info);
    assert.deepStrictEqual(await sent(held(['argocd'])), info, 'a changed list is resent');
    assert.deepStrictEqual(await sent(held(['argocd', 'berth'])), []);
    assert.deepStrictEqual(await sent(held(undefined)), [], 'an older agent has no /kube/info');
    assert.deepStrictEqual(await sent(held(null), null), [], 'an unreadable list is not reported as empty');
});
