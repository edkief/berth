'use strict';

const fs = require('fs');

const { BINDING_MESSAGE_MAX } = require('./ciba');

/**
 * Approved, short-lived kubectl access for a workspace.
 *
 * A workspace holds no cluster credential (automountServiceAccountToken is
 * off). When an agent needs one, `berth-kube view|ops|exec|admin` in the pod
 * queues a request with the in-pod agent. This broker, in the dashboard, finds it by polling
 * each running workspace's agent -- the workspace never calls the dashboard,
 * so there is no new network path into it and no pod to authenticate: the
 * requester is the pod that was polled. Then:
 *
 *   1. authz-proxy is asked, over its backchannel (CIBA), to have the user
 *      approve a binding message this broker writes itself (access level and
 *      TTL first, the repo and branch from the pod's own annotations, the
 *      agent's reason last and truncated);
 *   2. the match code goes back to the pod, for the scriptlet to print;
 *   3. an approval is acted on only once its token verifies (signature,
 *      issuer, audience, typ, expiry, intent, binding-message hash);
 *   4. TokenRequest mints a token for that level's fixed ServiceAccount,
 *      bound to the requesting Pod, and the kubeconfig is handed to the
 *      agent, which writes ~/.kube/config.
 *
 * What the token may do is decided by k8s/kube-access.yaml, never here.
 */

// The access levels, each including the one before: `label` leads the approval message, `grants` describes a
// live grant in the UI. What each may really do is its ServiceAccount's
// bindings.
const LEVELS = {
    view: { label: 'VIEW (read-only)', grants: 'read-only, no Secrets' },
    ops: { label: 'OPS (restart/scale)', grants: 'read-only, plus restarting and scaling workloads, and deleting pods and Jobs' },
    exec: { label: 'EXEC (into pods, restart/scale)', grants: 'ops, plus exec and port-forward into pods' },
    admin: { label: 'ADMIN (cluster-admin)', grants: 'cluster-admin' },
};
// The levels' names before #39. A workspace keeps its image until it is
// replaced, so its agent may still ask for, and report, these.
const LEGACY_ACCESS = { ro: 'view', rw: 'admin' };
const SA_CA_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
const ANN_REPO = 'berth.kieffer.me/repo-full-name';
const ANN_BRANCH = 'berth.kieffer.me/branch';
const EDITOR_LABEL = 'berth-editor';
// A request id is ours to echo back, never to interpret: keep it boring.
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

// The same characters authz-proxy's sanitizeBindingMessage() blanks out. A
// message it would change would hash differently from the one we verify, and
// the SDK refuses to send one (a test holds bindingMessage() to its
// sanitizeBindingMessage()).
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g;

function clean(text) {
    return String(text || '').normalize('NFC').replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

function truncate(text, max) {
    const chars = [...text];
    return chars.length <= max ? text : chars.slice(0, max).join('').trimEnd();
}

/** A level's current name, or null for something that is not a level. */
function normalizeAccess(access) {
    if (typeof access !== 'string') return null;
    const name = Object.hasOwn(LEGACY_ACCESS, access) ? LEGACY_ACCESS[access] : access;
    return Object.hasOwn(LEVELS, name) ? name : null;
}

/**
 * Pure: the namespaces where the API server refuses exec, from the ConfigMap
 * its admission policy reads (k8s/kube-access.yaml), as that policy reads it:
 * one name per line, plus the ConfigMap's own namespace. Null without one.
 */
function execDeniedNamespaces(configMap) {
    const list = configMap?.data?.namespaces;
    if (typeof list !== 'string') return null;
    const names = list.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    return [...new Set([configMap.metadata.namespace, ...names])].sort();
}

/** Seconds, clamped to [ttlMin, ttlMax]; a missing or bad value is the default. */
function clampTtl(requested, { ttlMin, ttlDefault, ttlMax }) {
    const n = Number(requested);
    if (!Number.isFinite(n) || n <= 0) return ttlDefault;
    return Math.min(Math.max(Math.round(n), ttlMin), ttlMax);
}

/**
 * What the user is asked to approve. Written by the broker, not the pod: the
 * level, duration and workspace lead, so a misleading reason (which the agent
 * does write) can only ever trail them, and is cut first when space runs out.
 * The result is already in authz-proxy's sanitised form, so the hash we
 * verify matches the one it signs.
 */
function bindingMessage({ access, ttlSeconds, repo, branch, place, reason }) {
    const minutes = Math.round(ttlSeconds / 60);
    const where = clean(place || `${repo || '?'}@${branch || '?'}`);
    const head = truncate(clean(`Berth kubectl ${LEVELS[access].label} ${minutes}m · ${where}`), BINDING_MESSAGE_MAX);
    const why = clean(reason);
    return why ? truncate(`${head} · ${why}`, BINDING_MESSAGE_MAX) : head;
}

/**
 * Pure: was this pod started with kube access on? Read from its spec, like
 * editorTerminal(), so the broker polls only pods whose agent will answer:
 * a workspace that predates the feature, or an editor left without it (whose
 * agent port the NetworkPolicy may not even open), costs no request.
 */
function kubeAccessPod(pod) {
    const c = (pod?.spec?.containers || []).find((x) => x.name === 'workspace');
    return (c?.env || []).some((e) => e.name === 'KUBE_ACCESS_ENABLE' && e.value === '1');
}

/**
 * Pure: where the request comes from, as the approval names it. A workspace
 * is its repo@branch, from its annotations; the standalone editor has none,
 * so it is named as itself.
 */
function podPlace(pod, editorLabel = EDITOR_LABEL) {
    if (pod?.metadata?.labels?.app === editorLabel) return 'editor';
    const ann = pod?.metadata?.annotations || {};
    return `${ann[ANN_REPO] || '?'}@${ann[ANN_BRANCH] || '?'}`;
}

/** A kubeconfig, as JSON (which kubectl reads as YAML). */
function renderKubeconfig({ server, caData, token, access, namespace = 'default' }) {
    const name = `berth-${access}`;
    const cluster = { server };
    if (caData) cluster['certificate-authority-data'] = caData;
    return `${JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        clusters: [{ name: 'in-cluster', cluster }],
        users: [{ name, user: { token } }],
        contexts: [{ name, context: { cluster: 'in-cluster', user: name, namespace } }],
        'current-context': name,
        preferences: {},
    }, null, 2)}\n`;
}

/** The dashboard's own cluster CA, base64, for the kubeconfig it hands out. */
function readCaData(file = SA_CA_PATH) {
    try { return fs.readFileSync(file).toString('base64'); } catch { return null; }
}

/**
 * @param {object} deps
 * @param {object} deps.config     cfg.kubeAccess
 * @param {object} deps.ciba       createCibaClient() result
 * @param {object} deps.agent      { get(ip, path), post(ip, path, body) } -> {status, body} | null
 * @param {object} deps.cluster    { listPods(), getPod(name), mintToken(sa, {expirationSeconds, pod}), execProtected() }
 * @param {string|null} deps.caData
 */
function createBroker({ config, ciba, agent, cluster, caData = null, log = console }) {
    // Requests being handled, and ones already handled, by pod uid + request
    // id. A request whose final update could not be delivered stays `queued`
    // in its pod; remembering it stops a second approval prompt for it.
    const active = new Map();
    const handled = new Map();
    const HANDLED_TTL_MS = 15 * 60_000;
    // Where exec is refused, as last read; null until a read succeeds.
    let execDenied = null;
    let execDeniedAt = -Infinity;
    const EXEC_DENIED_TTL_MS = 60_000;

    async function refreshExecDenied(now = Date.now()) {
        if (now - execDeniedAt < EXEC_DENIED_TTL_MS) return;
        execDeniedAt = now;
        try {
            execDenied = execDeniedNamespaces(await cluster.execProtected());
        } catch (err) {
            log.warn?.(`[kube-access] reading the exec protected list failed: ${err.message}`);
        }
    }

    /**
     * Tell a workspace where exec will be refused, so `berth-kube` can say so
     * before it is asked for. The agent reports the list it holds with its
     * request, so a restarted agent or a changed list is resent. One that
     * reports none at all predates this and is left alone.
     */
    async function shareExecDenied(ip, held) {
        if (held === undefined || !execDenied) return;
        if (JSON.stringify(held) === JSON.stringify(execDenied)) return;
        await agent.post(ip, '/kube/info', { execDeniedNamespaces: execDenied });
    }

    function forget(now = Date.now()) {
        for (const [k, at] of handled) if (now - at > HANDLED_TTL_MS) handled.delete(k);
    }

    function update(ip, id, fields) {
        return agent.post(ip, '/kube/request/update', { id, ...fields });
    }

    async function handle(pod, req) {
        const ip = pod.status.podIP;
        const { id } = req;
        const fail = (state, message) => {
            log.warn?.(`[kube-access] ${pod.metadata.name} ${id}: ${state}: ${message}`);
            return update(ip, id, { state, message });
        };

        const access = normalizeAccess(req.access);
        if (!access) return fail('error', `unknown access level ${req.access}`);
        const ttlSeconds = clampTtl(req.ttlSeconds, config);
        const message = bindingMessage({ access, ttlSeconds, place: podPlace(pod), reason: req.reason });
        const intent = config.intents[access];

        let started;
        try {
            started = await ciba.requestApproval({
                loginHint: config.loginHint, intent, bindingMessage: message, requestedExpiry: 300,
            });
        } catch (err) {
            return fail('error', `authz-proxy refused the request: ${err.message}`);
        }
        await update(ip, id, {
            state: 'pending',
            access,
            ttlSeconds,
            bindingMessage: message,
            matchCode: started.matchCode,
            approvalUri: started.approvalUri,
            expiresIn: started.expiresIn,
        });

        const result = await ciba.waitForApproval(started.authReqId, {
            interval: started.interval, expiresIn: started.expiresIn,
        });
        if (result.status !== 'approved') return fail(result.status, result.error || result.status);

        let approval;
        try {
            approval = await ciba.verify(result.approvalToken, { intent, bindingMessage: message });
        } catch (err) {
            return fail('error', `approval did not verify: ${err.message}`);
        }

        // The approval took minutes. A pod replaced meanwhile has the same
        // name and a new uid: mint nothing for it.
        const current = await cluster.getPod(pod.metadata.name);
        if (!current || current.metadata.uid !== pod.metadata.uid) {
            log.warn?.(`[kube-access] ${pod.metadata.name} ${id}: pod went away before minting`);
            return null;
        }

        let minted;
        try {
            minted = await cluster.mintToken(config.serviceAccounts[access], {
                expirationSeconds: ttlSeconds,
                access,
                pod: { name: pod.metadata.name, uid: pod.metadata.uid },
            });
        } catch (err) {
            return fail('error', `TokenRequest failed: ${err.message}`);
        }

        log.log?.(`[kube-access] ${pod.metadata.name} ${id}: ${access} approved by ${approval.username} `
            + `(${(approval.amr || []).join(',')}, auth_req_id ${approval.authReqId}) until ${minted.expiresAt}`);
        return update(ip, id, {
            state: 'approved',
            access,
            expiresAt: minted.expiresAt,
            approvedBy: approval.username,
            kubeconfig: renderKubeconfig({
                server: config.server, caData, token: minted.token, access,
            }),
        });
    }

    async function tick() {
        forget();
        let pods;
        try {
            pods = await cluster.listPods();
        } catch (err) {
            log.warn?.(`[kube-access] listing pods failed: ${err.message}`);
            return;
        }
        await refreshExecDenied();
        await Promise.all(pods.map(async (pod) => {
            const ip = pod.status?.podIP;
            const uid = pod.metadata?.uid;
            if (!ip || !uid || pod.status?.phase !== 'Running' || pod.metadata.deletionTimestamp) return;
            if (!kubeAccessPod(pod)) return;
            const res = await agent.get(ip, '/kube/request');
            const req = res && res.status === 200 ? res.body : null;
            if (req) await shareExecDenied(ip, req.execDeniedNamespaces);
            if (!req || req.state !== 'queued' || !REQUEST_ID.test(String(req.id))) return;
            const key = `${uid}/${req.id}`;
            if (active.has(key) || handled.has(key)) return;
            const job = handle(pod, req)
                .catch((err) => log.warn?.(`[kube-access] ${pod.metadata.name}: ${err.message}`))
                .finally(() => { active.delete(key); handled.set(key, Date.now()); });
            active.set(key, job);
        }));
    }

    let timer = null;
    let ticking = false;
    function start() {
        if (timer) return;
        timer = setInterval(async () => {
            if (ticking) return;
            ticking = true;
            try { await tick(); } finally { ticking = false; }
        }, config.pollMs);
        timer.unref?.();
    }
    function stop() { clearInterval(timer); timer = null; }

    return { tick, start, stop, active };
}

module.exports = {
    createBroker, bindingMessage, clampTtl, renderKubeconfig, readCaData, kubeAccessPod, podPlace,
    normalizeAccess, execDeniedNamespaces, LEVELS,
};
