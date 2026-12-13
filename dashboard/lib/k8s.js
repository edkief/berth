'use strict';

const k8s = require('@kubernetes/client-node');
const cfg = require('./config');

const kc = new k8s.KubeConfig();
try {
    kc.loadFromCluster();
} catch {
    kc.loadFromDefault();          // local development against a kubeconfig
}

const core = kc.makeApiClient(k8s.CoreV1Api);
const customObjects = kc.makeApiClient(k8s.CustomObjectsApi);

/**
 * Small TTL cache. Kubernetes is the source of truth, but the UI polls every
 * few seconds and we do not want to hammer the API server. Two escape hatches
 * matter: `invalidate()` after a write, and `skipIf()` so pods that are still
 * settling are always read live.
 */
class TtlCache {
    constructor(ttlMs, { dirtyMs = 10000 } = {}) {
        this.ttlMs = ttlMs;
        this.dirtyMs = dirtyMs;
        this.value = undefined;
        this.expiresAt = 0;
        this.dirtyUntil = 0;
        this.inflight = null;
    }

    invalidate() {
        this.value = undefined;
        this.expiresAt = 0;
        // A just-created pod may not appear in a list read immediately; bypass
        // the cache entirely for a short window after any write.
        this.dirtyUntil = Date.now() + this.dirtyMs;
    }

    /**
     * @param loader   async () => value
     * @param skipIf   (cachedValue) => boolean -- force a live read
     */
    async get(loader, skipIf) {
        const now = Date.now();
        const fresh = this.value !== undefined && this.expiresAt > now && now >= this.dirtyUntil;
        if (fresh && !(skipIf && skipIf(this.value))) return this.value;

        // Collapse concurrent misses into a single API call.
        if (this.inflight) return this.inflight;
        this.inflight = (async () => {
            try {
                const value = await loader();
                this.value = value;
                this.expiresAt = Date.now() + this.ttlMs;
                return value;
            } finally {
                this.inflight = null;
            }
        })();
        return this.inflight;
    }
}

/** The client throws typed errors; normalise the bits we branch on. */
function statusCode(err) {
    return err?.code ?? err?.statusCode ?? err?.response?.statusCode ?? err?.body?.code;
}

function isNotFound(err) { return statusCode(err) === 404; }
function isAlreadyExists(err) { return statusCode(err) === 409; }

/**
 * Pull the human-readable reason out of a client error. The generated client
 * puts the API's Status object in `body` as a JSON *string*, so without parsing
 * it you get the whole exception dump (headers, stack) instead of a sentence.
 */
function apiMessage(err) {
    const body = err?.body;
    if (body && typeof body === 'object' && body.message) return body.message;
    if (typeof body === 'string') {
        try {
            const parsed = JSON.parse(body);
            if (parsed?.message) return parsed.message;
        } catch { /* not JSON; fall through */ }
    }
    return err?.message || String(err);
}

const workspaceSelector = `app=${cfg.labels.app}`;

async function listWorkspacePods() {
    const res = await core.listNamespacedPod({
        namespace: cfg.namespace,
        labelSelector: workspaceSelector,
    });
    return res.items || [];
}

/** Pods kube access serves: every workspace, and the standalone editor. */
async function listKubeAccessPods() {
    const res = await core.listNamespacedPod({
        namespace: cfg.namespace,
        labelSelector: `app in (${cfg.labels.app},${cfg.labels.editor})`,
    });
    return res.items || [];
}

/** The list the exec admission policy enforces (k8s/kube-access.yaml). */
function getExecProtected() {
    return core.readNamespacedConfigMap({ name: 'berth-kube-exec-protected', namespace: cfg.namespace });
}

async function getPod(name) {
    try {
        return await core.readNamespacedPod({ name, namespace: cfg.namespace });
    } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
    }
}

async function createPod(manifest) {
    return core.createNamespacedPod({ namespace: cfg.namespace, body: manifest });
}

async function deletePod(name, gracePeriodSeconds = 30) {
    try {
        await core.deleteNamespacedPod({ name, namespace: cfg.namespace, gracePeriodSeconds });
        return true;
    } catch (err) {
        if (isNotFound(err)) return false;
        throw err;
    }
}

/** Poll until the pod name is free again -- Replace must not race the create. */
async function waitForPodGone(name, timeoutMs = 60000, pollMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!(await getPod(name))) return true;
        await new Promise((r) => setTimeout(r, pollMs));
    }
    return false;
}

async function readPodLogs(name, tailLines = 200) {
    return core.readNamespacedPodLog({
        name, namespace: cfg.namespace, tailLines, container: 'workspace',
    });
}

/**
 * Newest Warning event for a pod. This is how "FailedAttachVolume: Multi-Attach"
 * and "Unschedulable" reach the user instead of a mute spinner.
 */
async function latestWarning(podName) {
    try {
        const res = await core.listNamespacedEvent({
            namespace: cfg.namespace,
            fieldSelector: `involvedObject.name=${podName},type=Warning`,
        });
        const events = (res.items || []).slice().sort((a, b) => {
            const ta = new Date(a.lastTimestamp || a.eventTime || 0).getTime();
            const tb = new Date(b.lastTimestamp || b.eventTime || 0).getTime();
            return tb - ta;
        });
        if (!events.length) return null;
        return { reason: events[0].reason, message: events[0].message };
    } catch {
        return null;                // events are advisory; never fail a list on them
    }
}

/**
 * A short-lived token for one of the kube-access ServiceAccounts, bound to the
 * workspace Pod that asked: the apiserver rejects it once that pod (by uid) is
 * gone, so deleting a workspace revokes its grant early.
 */
/**
 * Pure: the Secret a grant's token is bound to. The apiserver refuses to bind
 * a token to a Pod that runs as another ServiceAccount, and a workspace runs
 * as none of the kube-access ones, so the token is bound to this instead: a
 * Secret owned by the requesting Pod. Deleting the Pod garbage-collects the
 * Secret, which invalidates the token -- the same "dies with the pod" as a
 * Pod binding -- and deleting the Secret by hand revokes it early.
 */
function grantSecretManifest({ pod, access, serviceAccount }) {
    return {
        apiVersion: 'v1',
        kind: 'Secret',
        type: 'Opaque',
        metadata: {
            generateName: 'berth-kube-grant-',
            namespace: cfg.namespace,
            labels: { app: 'berth-kube-grant', 'berth.kieffer.me/access': access },
            annotations: { 'berth.kieffer.me/pod': pod.name, 'berth.kieffer.me/service-account': serviceAccount },
            ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name: pod.name, uid: pod.uid }],
        },
    };
}

/** Pure: the TokenRequest, bound to the grant's Secret. */
function tokenRequestBody({ expirationSeconds, secret }) {
    return {
        apiVersion: 'authentication.k8s.io/v1',
        kind: 'TokenRequest',
        spec: {
            expirationSeconds,
            boundObjectRef: { apiVersion: 'v1', kind: 'Secret', name: secret.metadata.name, uid: secret.metadata.uid },
        },
    };
}

async function createServiceAccountToken(name, { expirationSeconds, pod, access }) {
    const secret = await core.createNamespacedSecret({
        namespace: cfg.namespace,
        body: grantSecretManifest({ pod, access, serviceAccount: name }),
    });
    const res = await core.createNamespacedServiceAccountToken({
        name,
        namespace: cfg.namespace,
        body: tokenRequestBody({ expirationSeconds, secret }),
    });
    return {
        token: res.status.token,
        expiresAt: new Date(res.status.expirationTimestamp).toISOString(),
    };
}

module.exports = {
    kc, core, customObjects, TtlCache,
    isNotFound, isAlreadyExists, statusCode, apiMessage,
    listWorkspacePods, listKubeAccessPods, getExecProtected, getPod, createPod, deletePod, waitForPodGone,
    readPodLogs, latestWarning, workspaceSelector, createServiceAccountToken, grantSecretManifest, tokenRequestBody,
};
