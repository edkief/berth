'use strict';

const fs = require('fs');

function env(name, fallback) {
    const v = process.env[name];
    return v === undefined || v === '' ? fallback : v;
}

function intEnv(name, fallback) {
    const n = parseInt(env(name, ''), 10);
    return Number.isFinite(n) ? n : fallback;
}

function boolEnv(name, fallback) {
    const v = env(name, '');
    if (v === '') return fallback;
    return !['0', 'false', 'no', 'off'].includes(v.toLowerCase());
}

// In-cluster, the namespace is on disk; fall back to env for local dev.
function detectNamespace() {
    try {
        return fs.readFileSync(
            '/var/run/secrets/kubernetes.io/serviceaccount/namespace', 'utf8').trim();
    } catch {
        return env('NAMESPACE', 'berth');
    }
}

// The trigger has to fire at least twice inside the window it is watching, or
// a token can slide from "not yet due" to expired between two ticks. Clamped
// rather than rejected: a too-short lead is a tuning mistake, not a typo worth
// refusing to boot over.
const tokenTriggerMs = intEnv('TOKEN_TRIGGER_MS', 600_000);
const configuredLeadMs = intEnv('TOKEN_REFRESH_LEAD_MS', 3_600_000);
const tokenRefreshLeadMs = Math.max(configuredLeadMs, tokenTriggerMs * 2);
if (tokenRefreshLeadMs !== configuredLeadMs) {
    console.warn(`[dashboard] TOKEN_REFRESH_LEAD_MS raised to ${tokenRefreshLeadMs}ms `
        + `(twice TOKEN_TRIGGER_MS), or the refresh window could be missed entirely`);
}

// kubectl access for workspaces, approved per request through authz-proxy's
// backchannel (CIBA) and minted as a ServiceAccount token that dies with the pod. A token
// lives 10 to 30 minutes: 600 s is TokenRequest's own minimum, and 30 min is a
// hard cap that KUBE_ACCESS_TTL_MAX may lower but never raise.
const KUBE_TTL_MIN = 600;
const KUBE_TTL_CAP = 1800;
const kubeTtlMax = Math.min(Math.max(intEnv('KUBE_ACCESS_TTL_MAX', KUBE_TTL_CAP), KUBE_TTL_MIN), KUBE_TTL_CAP);
const kubeTtlDefault = Math.min(Math.max(intEnv('KUBE_ACCESS_TTL_DEFAULT', 900), KUBE_TTL_MIN), kubeTtlMax);
const kubeAuthzUrl = env('KUBE_ACCESS_AUTHZ_URL', '');
const kubeAccess = {
    authzUrl: kubeAuthzUrl,
    // The approval token's `iss`: authz-proxy's NEXTAUTH_URL, which is
    // normally the same URL it is reached at.
    issuer: env('KUBE_ACCESS_ISSUER', kubeAuthzUrl),
    clientId: env('KUBE_ACCESS_CLIENT_ID', ''),
    clientSecret: env('KUBE_ACCESS_CLIENT_SECRET', ''),
    // The authz-proxy username asked to approve every request.
    loginHint: env('KUBE_ACCESS_LOGIN_HINT', ''),
    intents: {
        view: env('KUBE_ACCESS_INTENT_VIEW', 'berth-kube-read'),
        ops: env('KUBE_ACCESS_INTENT_OPS', 'berth-kube-ops'),
        exec: env('KUBE_ACCESS_INTENT_EXEC', 'berth-kube-exec'),
        admin: env('KUBE_ACCESS_INTENT_ADMIN', 'berth-kube-admin'),
    },
    // In the dashboard's namespace (k8s/kube-access.yaml): a token
    // is bound to a pod-owned Secret, which must be in its ServiceAccount's namespace.
    serviceAccounts: {
        view: env('KUBE_ACCESS_SA_VIEW', 'berth-kube-view'),
        ops: env('KUBE_ACCESS_SA_OPS', 'berth-kube-ops'),
        exec: env('KUBE_ACCESS_SA_EXEC', 'berth-kube-exec'),
        admin: env('KUBE_ACCESS_SA_ADMIN', 'berth-kube-admin'),
    },
    ttlMin: KUBE_TTL_MIN,
    ttlDefault: kubeTtlDefault,
    ttlMax: kubeTtlMax,
    pollMs: intEnv('KUBE_ACCESS_POLL_MS', 3000),
    // What a workspace's kubeconfig points at.
    server: env('KUBE_ACCESS_SERVER', 'https://kubernetes.default.svc'),
};
kubeAccess.enabled = Boolean(kubeAccess.authzUrl && kubeAccess.clientId
    && kubeAccess.clientSecret && kubeAccess.loginHint);

const PUSH_POLICIES = ['any', 'dashboard', 'additive'];
const configPushPolicy = env('CONFIG_PUSH_POLICY', 'any');
if (!PUSH_POLICIES.includes(configPushPolicy)) {
    throw new Error(
        `CONFIG_PUSH_POLICY must be one of ${PUSH_POLICIES.join('|')}, got "${configPushPolicy}"`);
}

module.exports = {
    port: intEnv('PORT', 3000),
    namespace: detectNamespace(),
    podName: env('POD_NAME', 'unknown'),

    githubUser: env('GITHUB_USER', 'edkief'),
    githubToken: env('GITHUB_TOKEN', ''),

    workspaceImage: env('WORKSPACE_IMAGE', 'registry.kieffer.me/berth/workspace:latest'),
    imagePullPolicy: env('WORKSPACE_IMAGE_PULL_POLICY', 'Always'),
    claudeCodeVersion: env('CLAUDE_CODE_VERSION', 'latest'),
    // Codex CLI, updated at boot like Claude. An exact version is the
    // rollback if a release breaks the pinned Codex UI (codexapp).
    codexVersion: env('CODEX_VERSION', 'latest'),
    // pi, Ralph's harness. A range by default: Ralph accepts pi 1.x only.
    piVersion: env('PI_VERSION', '1'),
    // IANA zone for new workspaces' TZ; empty leaves the image's UTC.
    timezone: env('WORKSPACE_TIMEZONE', ''),

    storageClass: env('WORKSPACE_STORAGE_CLASS', 'truenas-iscsi-ssd'),
    storageSize: env('WORKSPACE_STORAGE_SIZE', '20Gi'),

    workspaceResources: {
        requests: {
            cpu: env('WORKSPACE_CPU_REQUEST', '250m'),
            memory: env('WORKSPACE_MEM_REQUEST', '1Gi'),
            'ephemeral-storage': env('WORKSPACE_EPHEMERAL_REQUEST', '2Gi'),
        },
        limits: {
            cpu: env('WORKSPACE_CPU_LIMIT', '2'),
            memory: env('WORKSPACE_MEM_LIMIT', '4Gi'),
            'ephemeral-storage': env('WORKSPACE_EPHEMERAL_LIMIT', '12Gi'),
        },
    },

    maxWorkspaces: intEnv('MAX_WORKSPACES', 4),

    // Ralph, the agent loop, is opt-in. Its web UI is proxied at /ralph/<id>/
    // and is up only while someone has started ralph from the terminal. The
    // port defaults to Ralph's own default and must match the NetworkPolicy.
    ralph: {
        enabled: boolEnv('RALPH_ENABLE', false),
        uiPort: intEnv('RALPH_UI_PORT', 4280),
    },

    // code-server (browser VS Code) in the workspace container, proxied at
    // /code/<id>/. Opt-in; takes effect for workspaces started after a change.
    // Its port is fixed (CODE_PORT in podTemplate.js) and in the NetworkPolicy.
    code: {
        enabled: boolEnv('CODE_ENABLE', false),
    },

    kubeAccess,

    // The standalone editor (k8s/editor.yaml), linked from the header with a
    // status dot. Empty hides the link; the dashboard never manages it.
    editorUrl: env('EDITOR_URL', ''),

    // filebrowser, as a sidecar on the repo PVC, proxied at /files/<id>/. On
    // by default; takes effect for workspaces started after a change. Pinned:
    // upstream is archived and v2.63.23 is its last release, so a floating tag
    // buys nothing but surprise.
    files: {
        enabled: boolEnv('FILES_ENABLE', true),
        image: env('FILES_IMAGE', 'filebrowser/filebrowser:v2.63.23'),
    },

    // Resource profiles share the dashboard's existing config PVC. The store
    // is a separate file because berth-config-sync owns the rest of this tree.
    resourceProfilesPath: env('RESOURCE_PROFILES_PATH',
        `${process.env.HOME || '/home/node'}/.claude/.dashboard/resource-profiles.json`),

    githubSecretName: env('GITHUB_SECRET_NAME', 'github-ssh-key'),
    // Two S3 users are provisioned up front so CONFIG_PUSH_POLICY can be
    // flipped without creating new cluster objects.
    s3SecretRw: env('CONFIG_S3_SECRET_RW', 'claude-config-s3-rw'),
    // Empty means "the config bucket". Held here only to hand on to pods.
    authS3Bucket: env('AUTH_S3_BUCKET', ''),
    authS3Key: env('AUTH_S3_KEY', 'auth/token.json'),
    s3SecretRo: env('CONFIG_S3_SECRET_RO', 'claude-config-s3-ro'),
    configPushPolicy,

    // Which S3 credentials a workspace pod gets. Only `any` grants write.
    workspaceS3Secret() {
        return configPushPolicy === 'any' ? this.s3SecretRw : this.s3SecretRo;
    },

    // Shared-login watchdog. Offline expiry check of the credentials the
    // config shell holds and every new workspace pulls; 0 disables it.
    tokenCheckMs: intEnv('TOKEN_CHECK_MS', 1800000),
    tokenWarnMs: intEnv('TOKEN_WARN_MS', 86400000),

    // Auto-refresh. The watchdog above only reports; this renews the shared
    // login by running claude itself, and publishes the result so every other
    // holder can adopt it. Off leaves exactly the previous report-only
    // behaviour, which is the fallback whenever a trigger stops working.
    tokenAutoRefresh: boolEnv('TOKEN_AUTO_REFRESH', true),
    tokenTriggerMs,
    // How much life left before a renewal is attempted at all.
    tokenRefreshLeadMs,
    // ...and below which the token-spending fallback rung is allowed to fire.
    tokenRefreshDeadlineMs: intEnv('TOKEN_REFRESH_DEADLINE_MS', 1800000),
    tokenTriggerTimeoutMs: intEnv('TOKEN_TRIGGER_TIMEOUT_MS', 120000),
    // A directory claude is run from, pre-trusted so `-p` cannot block on the
    // trust dialog. Never a repo: this runs unattended.
    tokenRefreshDir: env('TOKEN_REFRESH_DIR',
        `${process.env.HOME || '/home/node'}/.token-refresh`),

    sessionsCacheMs: intEnv('SESSIONS_CACHE_MS', 30000),
    pvcCacheMs: intEnv('PVC_CACHE_MS', 60000),
    targetCacheMs: intEnv('TARGET_CACHE_MS', 60000),
    pvcTouchMs: intEnv('PVC_TOUCH_MS', 600000),

    labels: {
        app: 'berth-workspace',
        managedBy: 'berth-dashboard',
        editor: 'berth-editor',
    },
};
