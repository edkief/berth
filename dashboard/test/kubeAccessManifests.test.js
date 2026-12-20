'use strict';

// k8s/kube-access.yaml is where a workspace's kubectl reach is decided, and
// where the dashboard's new right is granted. Keep both exactly as narrow as
// documented.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { loadAllYaml } = require('@kubernetes/client-node');

process.env.NAMESPACE = 'berth';
const cfg = require('../lib/config');
const { execDeniedNamespaces } = require('../lib/kubeAccess');

const K8S = path.join(__dirname, '..', '..', 'k8s');
const load = (f) => loadAllYaml(fs.readFileSync(path.join(K8S, f), 'utf8'));

test('the dashboard may mint tokens for the kube-access ServiceAccounts, create their grant Secrets, read the exec list, and nothing else', () => {
    const docs = load('kube-access.yaml');
    const roles = docs.filter((d) => d.kind === 'Role');
    assert.strictEqual(roles.length, 1);
    // deepEqual, not strict: loadAllYaml returns typed client classes.
    assert.deepEqual(roles[0].rules, [{
        apiGroups: [''], resources: ['serviceaccounts/token'],
        resourceNames: Object.values(cfg.kubeAccess.serviceAccounts),
        verbs: ['create'],
    }, {
        apiGroups: [''], resources: ['secrets'], verbs: ['create'],
    }, {
        apiGroups: [''], resources: ['configmaps'], resourceNames: ['berth-kube-exec-protected'], verbs: ['get'],
    }]);
    const binding = docs.find((d) => d.kind === 'RoleBinding');
    assert.strictEqual(binding.roleRef.kind, 'Role');
    assert.deepEqual(binding.subjects, [{ kind: 'ServiceAccount', name: 'berth-dashboard', namespace: 'berth' }]);
    assert.ok(!docs.some((d) => d.kind === 'ClusterRoleBinding'
        && d.subjects.some((s) => s.name === 'berth-dashboard')), 'nothing cluster-wide for the dashboard');
});

test('each level is one ServiceAccount in the dashboard namespace, with exactly its roles', () => {
    const docs = load('kube-access.yaml');
    const sas = docs.filter((d) => d.kind === 'ServiceAccount');
    assert.deepStrictEqual(sas.map((s) => [s.metadata.name, s.metadata.namespace, s.automountServiceAccountToken]),
        Object.values(cfg.kubeAccess.serviceAccounts).map((name) => [name, 'berth', false]));
    const roles = {};
    for (const b of docs.filter((d) => d.kind === 'ClusterRoleBinding')) {
        assert.strictEqual(b.subjects.length, 1);
        assert.strictEqual(b.subjects[0].namespace, 'berth');
        (roles[b.subjects[0].name] ||= []).push(b.roleRef.name);
    }
    assert.deepStrictEqual(roles, {
        'berth-kube-view': ['view', 'berth-kube-view-crds'],
        'berth-kube-exec': ['berth-kube-view-crds', 'view', 'berth-kube-ops', 'berth-kube-exec'],
        'berth-kube-ops': ['berth-kube-view-crds', 'view', 'berth-kube-ops'],
        'berth-kube-admin': ['cluster-admin'],
    });
});

test('exec and ops add only what they are named for', () => {
    const rules = Object.fromEntries(load('kube-access.yaml').filter((d) => d.kind === 'ClusterRole')
        .map((r) => [r.metadata.name, r.rules]));
    // The read-only one has its own test, below.
    delete rules['berth-kube-view-crds'];
    // Exact lists: anything that creates a workload, or touches Secrets, RBAC
    // or ServiceAccount tokens, is a way to cluster-admin. So is patching one,
    // which the berth-kube-restart-only policy narrows (next test).
    assert.deepEqual(rules, {
        'berth-kube-exec': [
            { apiGroups: [''], resources: ['pods/exec', 'pods/attach', 'pods/portforward'], verbs: ['get', 'create'] },
        ],
        'berth-kube-ops': [
            { apiGroups: [''], resources: ['pods'], verbs: ['delete'] },
            { apiGroups: [''], resources: ['pods/eviction'], verbs: ['create'] },
            { apiGroups: ['batch'], resources: ['jobs'], verbs: ['delete'] },
            { apiGroups: ['apps'], resources: ['deployments/scale', 'statefulsets/scale', 'replicasets/scale'], verbs: ['patch', 'update'] },
            { apiGroups: ['apps'], resources: ['deployments', 'statefulsets', 'daemonsets'], verbs: ['patch'] },
        ],
    });
});

test('view reads custom resources by name, and none made to hold a credential', () => {
    const role = load('kube-access.yaml')
        .find((d) => d.kind === 'ClusterRole' && d.metadata.name === 'berth-kube-view-crds');
    assert.ok(!role.metadata.labels, 'not aggregated into the built-in view role');
    const granted = new Set();
    for (const r of role.rules) {
        assert.deepEqual(r.verbs, ['get', 'list', 'watch']);
        for (const g of r.apiGroups) {
            // Custom resource groups only: '' has Secrets, '*' has everything.
            assert.match(g, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
            assert.notStrictEqual(g, 'rbac.authorization.k8s.io');
            for (const res of r.resources) {
                assert.match(res, /^[a-z0-9]+$/, 'no wildcard, no subresource');
                granted.add(`${res}.${g}`);
            }
        }
    }
    for (const kind of [
        'middlewares.traefik.io', 'middlewaretcps.traefik.io', 'bgppeers.metallb.io',
        'exposedsecretreports.aquasecurity.github.io', 'backingimages.longhorn.io',
        'backingimagedatasources.longhorn.io', 'backupbackingimages.longhorn.io',
        'tektonchains.operator.tekton.dev', 'tektoninstallersets.operator.tekton.dev',
    ]) assert.ok(!granted.has(kind), kind);
    for (const group of ['helm.cattle.io', 'authz.io']) {
        assert.ok(![...granted].some((k) => k.endsWith(`.${group}`)), group);
    }
});

test('whoever may patch a workload is held to rollout restart', () => {
    const docs = load('kube-access.yaml');
    const named = (kind, name) => docs.find((d) => d.kind === kind && d.metadata.name === name);
    const policy = named('ValidatingAdmissionPolicy', 'berth-kube-restart-only');
    const binding = named('ValidatingAdmissionPolicyBinding', 'berth-kube-restart-only');
    assert.strictEqual(binding.spec.policyName, policy.metadata.name);
    assert.deepEqual(binding.spec.validationActions, ['Deny']);
    assert.ok(!binding.spec.matchResources, 'every namespace');
    assert.strictEqual(policy.spec.failurePolicy, 'Fail');

    const patch = named('ClusterRole', 'berth-kube-ops').rules
        .find((r) => r.resources.includes('deployments'));
    const [match] = policy.spec.matchConstraints.resourceRules;
    assert.deepEqual(match.apiGroups, patch.apiGroups);
    assert.deepEqual(match.resources, patch.resources, 'the policy covers what the role grants');
    assert.ok(match.operations.includes('UPDATE'), 'a patch is admitted as UPDATE');

    // Every ServiceAccount bound to the ops role, or its patch right is unbounded.
    const holders = docs.filter((d) => d.kind === 'ClusterRoleBinding' && d.roleRef.name === 'berth-kube-ops')
        .flatMap((b) => b.subjects.map((s) => s.name));
    assert.deepStrictEqual(holders.sort(), ['berth-kube-exec', 'berth-kube-ops']);
    for (const sa of holders) {
        assert.ok(policy.spec.matchConditions[0].expression.includes(`.endsWith(':${sa}')`), sa);
    }
    // The only keys a comparison leaves out that nothing else compares.
    const parts = policy.spec.variables.find((v) => v.name === 'parts').expression;
    const skipped = [...parts.matchAll(/'skip': dyn\(\[([^\]]*)\]\)/g)].flatMap((m) => m[1].split(/,\s*/));
    assert.deepStrictEqual(skipped, [
        "'annotations'", "'generation'", "'managedFields'", "'resourceVersion'",
        "'deprecated.daemonset.template.generation'",
        "'template'", "'metadata'", "'annotations'", "'kubectl.kubernetes.io/restartedAt'",
    ]);
});

test('the API server refuses everything exec adds in the protected namespaces', () => {
    const docs = load('kube-access.yaml');
    const policy = docs.find((d) => d.kind === 'ValidatingAdmissionPolicy' && d.metadata.name === 'berth-kube-exec-protected');
    const binding = docs.find((d) => d.kind === 'ValidatingAdmissionPolicyBinding' && d.metadata.name === 'berth-kube-exec-protected');
    assert.strictEqual(binding.spec.policyName, policy.metadata.name);
    assert.deepEqual(binding.spec.validationActions, ['Deny']);
    assert.strictEqual(policy.spec.failurePolicy, 'Fail');

    const [match] = policy.spec.matchConstraints.resourceRules;
    const role = docs.find((d) => d.kind === 'ClusterRole' && d.metadata.name === 'berth-kube-exec');
    assert.deepEqual(match.operations, ['CONNECT']);
    assert.deepEqual(match.resources, role.rules[0].resources, 'the policy covers what the role grants');

    assert.ok(policy.spec.matchConditions[0].expression.includes(`.endsWith(':${cfg.kubeAccess.serviceAccounts.exec}')`));
    // The list is a ConfigMap beside the dashboard, which reads the same one.
    const list = docs.find((d) => d.kind === 'ConfigMap');
    assert.deepEqual(policy.spec.paramKind, { apiVersion: 'v1', kind: 'ConfigMap' });
    assert.deepEqual(binding.spec.paramRef, {
        name: list.metadata.name, namespace: cfg.namespace, parameterNotFoundAction: 'Deny',
    });
    assert.strictEqual(list.metadata.namespace, cfg.namespace);
    const denied = execDeniedNamespaces(list);
    for (const ns of [cfg.namespace, 'kube-system']) assert.ok(denied.includes(ns), ns);
});

test('the dashboard reads its kube-access settings from an optional Secret', () => {
    const deployment = load('dashboard.yaml').find((d) => d.kind === 'Deployment');
    const refs = deployment.spec.template.spec.containers[0].envFrom.map((e) => e.secretRef);
    assert.deepEqual(refs.find((r) => r.name === 'berth-kube-access'), { name: 'berth-kube-access', optional: true });
});

test('the example intents match the dashboard defaults and allow CIBA approval', () => {
    const intents = load('kube-access-intents.example.yaml');
    assert.deepStrictEqual(intents.map((i) => i.metadata.name), Object.values(cfg.kubeAccess.intents));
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
    const secret = grantSecretManifest({ pod, access: 'admin', serviceAccount: 'berth-kube-admin' });
    assert.strictEqual(secret.kind, 'Secret');
    assert.strictEqual(secret.metadata.namespace, 'berth');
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
