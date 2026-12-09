'use strict';

// k8s/kube-access.yaml is where a workspace's kubectl reach is decided, and
// where the dashboard's new right is granted. Keep both exactly as narrow as
// documented.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { loadAllYaml } = require('@kubernetes/client-node');

process.env.NAMESPACE = 'dev';
const cfg = require('../lib/config');

const K8S = path.join(__dirname, '..', '..', 'k8s');
const load = (f) => loadAllYaml(fs.readFileSync(path.join(K8S, f), 'utf8'));

test('the dashboard may mint tokens for the two kube-access ServiceAccounts, create their grant Secrets, and nothing else', () => {
    const docs = load('kube-access.yaml');
    const roles = docs.filter((d) => d.kind === 'Role');
    assert.strictEqual(roles.length, 1);
    // deepEqual, not strict: loadAllYaml returns typed client classes.
    assert.deepEqual(roles[0].rules, [{
        apiGroups: [''], resources: ['serviceaccounts/token'],
        resourceNames: [cfg.kubeAccess.serviceAccounts.ro, cfg.kubeAccess.serviceAccounts.rw],
        verbs: ['create'],
    }, {
        apiGroups: [''], resources: ['secrets'], verbs: ['create'],
    }]);
    const binding = docs.find((d) => d.kind === 'RoleBinding');
    assert.strictEqual(binding.roleRef.kind, 'Role');
    assert.deepEqual(binding.subjects, [{ kind: 'ServiceAccount', name: 'berth-dashboard', namespace: 'dev' }]);
    assert.ok(!docs.some((d) => d.kind === 'ClusterRole'), 'no new ClusterRole');
});

test('ro is view and rw is cluster-admin, bound to ServiceAccounts in the dashboard namespace', () => {
    const docs = load('kube-access.yaml');
    const sas = docs.filter((d) => d.kind === 'ServiceAccount');
    assert.deepStrictEqual(sas.map((s) => [s.metadata.name, s.metadata.namespace, s.automountServiceAccountToken]),
        [['berth-kube-ro', 'dev', false], ['berth-kube-rw', 'dev', false]]);
    const crb = Object.fromEntries(docs.filter((d) => d.kind === 'ClusterRoleBinding')
        .map((b) => [b.subjects[0].name, b.roleRef.name]));
    assert.deepStrictEqual(crb, { 'berth-kube-ro': 'view', 'berth-kube-rw': 'cluster-admin' });
});

test('the dashboard reads its kube-access settings from an optional Secret', () => {
    const deployment = load('dashboard.yaml').find((d) => d.kind === 'Deployment');
    const refs = deployment.spec.template.spec.containers[0].envFrom.map((e) => e.secretRef);
    assert.deepEqual(refs.find((r) => r.name === 'berth-kube-access'), { name: 'berth-kube-access', optional: true });
});

test('the example intents match the dashboard defaults and allow CIBA approval', () => {
    const intents = load('kube-access-intents.example.yaml');
    assert.deepStrictEqual(intents.map((i) => i.metadata.name), [cfg.kubeAccess.intents.ro, cfg.kubeAccess.intents.rw]);
    for (const i of intents) {
        assert.strictEqual(i.kind, 'PrivilegedIntent');
        assert.ok(i.spec.allowedRequesters.length > 0);
        assert.ok(i.spec.allowedMethods.includes('push'));
        assert.ok(i.spec.idleTtlSeconds >= 60 && i.spec.idleTtlSeconds <= i.spec.absoluteTtlSeconds);
    }
});

test('a grant token is bound to a Secret the requesting Pod owns, never to the Pod itself', () => {
    const { grantSecretManifest, tokenRequestBody } = require('../lib/k8s');
    const pod = { name: 'berth-editor-7d9f-abcde', uid: 'uid-e' };
    const secret = grantSecretManifest({ pod, access: 'rw', serviceAccount: 'berth-kube-rw' });
    assert.strictEqual(secret.kind, 'Secret');
    assert.strictEqual(secret.metadata.namespace, 'dev');
    assert.strictEqual(secret.metadata.generateName, 'berth-kube-grant-');
    assert.deepStrictEqual(secret.metadata.ownerReferences, [{ apiVersion: 'v1', kind: 'Pod', name: pod.name, uid: pod.uid }]);
    assert.ok(!('data' in secret) && !('stringData' in secret), 'the Secret holds nothing; the token is never stored');
    // The apiserver refuses a Pod binding for a Pod running as another SA.
    const body = tokenRequestBody({ expirationSeconds: 900, secret: { metadata: { name: 'berth-kube-grant-x1', uid: 'uid-s' } } });
    assert.deepStrictEqual(body.spec, {
        expirationSeconds: 900,
        boundObjectRef: { apiVersion: 'v1', kind: 'Secret', name: 'berth-kube-grant-x1', uid: 'uid-s' },
    });
});
