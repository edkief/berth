'use strict';

// A .env.example that has drifted from the code is worse than none: it
// documents settings that silently do nothing. These tests keep it honest.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

process.env.NAMESPACE = 'berth';

const ROOT = path.join(__dirname, '..', '..');

function parseEnvFile(file) {
    const out = new Map();
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
        if (m) out.set(m[1], m[2]);
    }
    return out;
}

// Variables the dashboard reads outside config.js, or indirectly via
// berth-config-sync, which it shells out to.
const EXTRA_READS = [
    'CONFIG_TTY_PORT',
    'S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_BUCKET',
    'S3_REGION', 'S3_PROVIDER', 'S3_FORCE_PATH_STYLE', 'S3_PREFIX',
    'AUTH_S3_BUCKET', 'AUTH_S3_KEY', 'S3_ENCRYPTION_KEY', 'S3_ENCRYPTION_REQUIRED',
];

test('dashboard/.env.example documents exactly what the code reads', () => {
    const documented = parseEnvFile(path.join(ROOT, 'dashboard', '.env.example'));
    const source = fs.readFileSync(path.join(ROOT, 'dashboard', 'lib', 'config.js'), 'utf8');

    const read = new Set(EXTRA_READS);
    for (const m of source.matchAll(/(?:intEnv|boolEnv|env)\('([A-Z0-9_]+)'/g)) read.add(m[1]);

    const undocumented = [...read].filter((v) => !documented.has(v));
    const unused = [...documented.keys()].filter((v) => !read.has(v));

    assert.deepEqual(undocumented, [], 'read by config.js but missing from .env.example');
    assert.deepEqual(unused, [], 'in .env.example but never read');
});

test('dashboard/.env.example defaults match the code defaults', () => {
    const documented = parseEnvFile(path.join(ROOT, 'dashboard', '.env.example'));
    const cfg = require('../lib/config.js');

    const expected = {
        PORT: cfg.port,
        NAMESPACE: cfg.namespace,
        GITHUB_USER: cfg.githubUser,
        GITHUB_SECRET_NAME: cfg.githubSecretName,
        WORKSPACE_IMAGE: cfg.workspaceImage,
        WORKSPACE_IMAGE_PULL_POLICY: cfg.imagePullPolicy,
        CLAUDE_CODE_VERSION: cfg.claudeCodeVersion,
        CODEX_VERSION: cfg.codexVersion,
        PI_VERSION: cfg.piVersion,
        WORKSPACE_STORAGE_CLASS: cfg.storageClass,
        WORKSPACE_STORAGE_SIZE: cfg.storageSize,
        WORKSPACE_CPU_REQUEST: cfg.workspaceResources.requests.cpu,
        WORKSPACE_MEM_REQUEST: cfg.workspaceResources.requests.memory,
        WORKSPACE_EPHEMERAL_REQUEST: cfg.workspaceResources.requests['ephemeral-storage'],
        WORKSPACE_CPU_LIMIT: cfg.workspaceResources.limits.cpu,
        WORKSPACE_MEM_LIMIT: cfg.workspaceResources.limits.memory,
        WORKSPACE_EPHEMERAL_LIMIT: cfg.workspaceResources.limits['ephemeral-storage'],
        MAX_WORKSPACES: cfg.maxWorkspaces,
        RALPH_UI_PORT: cfg.ralph.uiPort,
        CODE_ENABLE: cfg.code.enabled ? 1 : 0,
        KUBE_ACCESS_AUTHZ_URL: cfg.kubeAccess.authzUrl,
        KUBE_ACCESS_LOGIN_HINT: cfg.kubeAccess.loginHint,
        KUBE_ACCESS_INTENT_VIEW: cfg.kubeAccess.intents.view,
        KUBE_ACCESS_INTENT_OPS: cfg.kubeAccess.intents.ops,
        KUBE_ACCESS_INTENT_EXEC: cfg.kubeAccess.intents.exec,
        KUBE_ACCESS_INTENT_ADMIN: cfg.kubeAccess.intents.admin,
        KUBE_ACCESS_SA_VIEW: cfg.kubeAccess.serviceAccounts.view,
        KUBE_ACCESS_SA_OPS: cfg.kubeAccess.serviceAccounts.ops,
        KUBE_ACCESS_SA_EXEC: cfg.kubeAccess.serviceAccounts.exec,
        KUBE_ACCESS_SA_ADMIN: cfg.kubeAccess.serviceAccounts.admin,
        KUBE_ACCESS_TTL_DEFAULT: cfg.kubeAccess.ttlDefault,
        KUBE_ACCESS_TTL_MAX: cfg.kubeAccess.ttlMax,
        KUBE_ACCESS_POLL_MS: cfg.kubeAccess.pollMs,
        KUBE_ACCESS_SERVER: cfg.kubeAccess.server,
        EDITOR_URL: cfg.editorUrl,
        SESSIONS_CACHE_MS: cfg.sessionsCacheMs,
        PVC_CACHE_MS: cfg.pvcCacheMs,
        TARGET_CACHE_MS: cfg.targetCacheMs,
        PVC_TOUCH_MS: cfg.pvcTouchMs,
        TOKEN_CHECK_MS: cfg.tokenCheckMs,
        TOKEN_WARN_MS: cfg.tokenWarnMs,
        TOKEN_TRIGGER_MS: cfg.tokenTriggerMs,
        TOKEN_REFRESH_LEAD_MS: cfg.tokenRefreshLeadMs,
        TOKEN_REFRESH_DEADLINE_MS: cfg.tokenRefreshDeadlineMs,
        TOKEN_TRIGGER_TIMEOUT_MS: cfg.tokenTriggerTimeoutMs,
        CONFIG_PUSH_POLICY: cfg.configPushPolicy,
        AUTH_S3_BUCKET: cfg.authS3Bucket,
        AUTH_S3_KEY: cfg.authS3Key,
        CONFIG_S3_SECRET_RW: cfg.s3SecretRw,
        CONFIG_S3_SECRET_RO: cfg.s3SecretRo,
    };

    for (const [key, value] of Object.entries(expected)) {
        assert.equal(documented.get(key), String(value), `${key} default drifted`);
    }
});

test('workspace/.env.example documents every var the pod template injects', () => {
    const documented = parseEnvFile(path.join(ROOT, 'workspace', '.env.example'));
    const { buildWorkspacePodManifest } = require('../lib/podTemplate');

    const manifest = buildWorkspacePodManifest({
        id: 'berth-ws-x-0badf00d', key: 'github.com/e/r',
        repoUrl: 'git@github.com:e/r.git', repoFullName: 'e/r',
        branch: 'main', baseBranch: 'main', sessionName: 'r-main',
        pvcName: 'berth-ws-x-0badf00d',
        // Opt-in, so enable it here: its variables are part of the contract too.
        ralph: { enabled: true, uiPort: 4280 },
        code: { enabled: true },
        kubeAccess: { enabled: true },
    });

    const injected = manifest.spec.containers[0].env.map((e) => e.name);
    const undocumented = injected.filter((v) => !documented.has(v));
    assert.deepEqual(undocumented, [], 'injected into workspace pods but undocumented');
});

test('workspace/.env.example documents every var k8s/editor.yaml sets', () => {
    const documented = parseEnvFile(path.join(ROOT, 'workspace', '.env.example'));
    const { loadAllYaml } = require('@kubernetes/client-node');
    const docs = loadAllYaml(fs.readFileSync(path.join(ROOT, 'k8s', 'editor.yaml'), 'utf8'));
    const deployment = docs.find((d) => d.kind === 'Deployment');

    const set = deployment.spec.template.spec.containers.flatMap((c) => (c.env || []).map((e) => e.name));
    assert.ok(set.includes('WORKSPACE_MODE'));
    const undocumented = set.filter((v) => !documented.has(v));
    assert.deepEqual(undocumented, [], 'set by k8s/editor.yaml but undocumented');
});

test('workspace/.env.example documents the git sync and encryption settings with their defaults', () => {
    const documented = parseEnvFile(path.join(ROOT, 'workspace', '.env.example'));
    const cli = fs.readFileSync(path.join(ROOT, 'shared', 'berth-config-sync', 'berth-config-sync'), 'utf8');
    const read = [...cli.matchAll(/process\.env\.((?:GIT|S3_ENCRYPTION)_[A-Z0-9_]+)(?: \|\| '([^']*)')?/g)];
    assert.ok(read.length >= 3);
    for (const [, name, fallback] of read) {
        assert.ok(documented.has(name), `${name} undocumented`);
        if (fallback) assert.equal(documented.get(name), fallback, `${name} default drifted`);
    }
});

test('.env.example files carry no real secrets', () => {
    for (const f of ['dashboard/.env.example', 'workspace/.env.example']) {
        const documented = parseEnvFile(path.join(ROOT, f));
        for (const key of ['S3_SECRET_ACCESS_KEY', 'S3_ACCESS_KEY_ID', 'S3_ENCRYPTION_KEY', 'GITHUB_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'KUBE_ACCESS_CLIENT_SECRET']) {
            const value = documented.get(key);
            if (value === undefined) continue;
            assert.equal(value, '', `${f}: ${key} must be left empty`);
        }
    }
});
