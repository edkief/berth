'use strict';

/**
 * The in-pod half of approved kubectl access (KUBE_ACCESS_ENABLE).
 *
 *   POST /kube/request         `berth-kube` queues one request: {access, ttlSeconds?, reason?}
 *   GET  /kube/request         its state (never the credential)
 *   POST /kube/request/update  the dashboard's broker reports progress, and on
 *                              approval hands over the kubeconfig
 *   POST /kube/info            the broker reports where exec will be refused,
 *                              which GET /kube/request then carries
 *
 * The workspace never calls out for access: the dashboard polls this agent,
 * runs the authz-proxy approval and mints the token. That keeps the pod with
 * no route to the dashboard and no secret to prove itself with. The update
 * endpoint is unauthenticated -- the NetworkPolicy admits only the dashboard
 * from outside the pod, and anything inside it that forges an update can only
 * hand itself a credential it already had to have.
 *
 * Zero dependencies, like agent.js.
 */

const fs = require('fs');
const crypto = require('crypto');
const { join, dirname } = require('path');

// Keep in step with LEVELS in dashboard/lib/kubeAccess.js (a test holds them equal).
const ACCESS = ['view', 'ops', 'exec', 'admin'];
const IN_FLIGHT = ['queued', 'pending'];
const FINAL = ['approved', 'denied', 'expired', 'error'];
const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const REASON_MAX = 500;
const BODY_MAX = 64 * 1024;
// A request nobody picked up (the dashboard is down, or not brokering) or
// that never resolved expires here, so `berth-kube` cannot wait forever and a
// new request is not refused as a duplicate.
const STALE_MS = 10 * 60_000;

/** {access, ttlSeconds, reason} from a request body, or {error}. */
function validateRequest(body) {
    if (!body || typeof body !== 'object') return { error: 'expected a JSON object' };
    if (!ACCESS.includes(body.access)) return { error: `access must be one of ${ACCESS.join(', ')}` };
    let ttlSeconds = null;
    if (body.ttlSeconds !== undefined && body.ttlSeconds !== null) {
        ttlSeconds = Number(body.ttlSeconds);
        if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) return { error: 'ttlSeconds must be a positive integer' };
    }
    const reason = body.reason === undefined || body.reason === null ? '' : body.reason;
    if (typeof reason !== 'string') return { error: 'reason must be a string' };
    if (reason.length > REASON_MAX) return { error: `reason is limited to ${REASON_MAX} characters` };
    return { access: body.access, ttlSeconds, reason };
}

/**
 * The next request state after a broker update, or {error}. Updates are for
 * the current request only, move forward only, and end at a final state.
 */
function applyUpdate(current, update, now = Date.now()) {
    if (!current) return { error: 'no request' };
    if (!update || update.id !== current.id) return { error: 'not the current request' };
    if (FINAL.includes(current.state)) return { error: `request already ${current.state}` };
    const { state } = update;
    if (state === 'pending') {
        if (current.state !== 'queued') return { error: 'already pending' };
        return {
            ...current, state, updatedAt: now,
            matchCode: str(update.matchCode, 16),
            bindingMessage: str(update.bindingMessage, 200),
            approvalUri: str(update.approvalUri, 2048),
            ttlSeconds: Number(update.ttlSeconds) || current.ttlSeconds,
        };
    }
    if (state === 'approved') {
        if (typeof update.kubeconfig !== 'string' || !update.kubeconfig) return { error: 'approved without a kubeconfig' };
        if (Number.isNaN(Date.parse(update.expiresAt))) return { error: 'approved without an expiry' };
        return {
            ...current, state, updatedAt: now,
            expiresAt: new Date(update.expiresAt).toISOString(),
            approvedBy: str(update.approvedBy, 200),
            kubeconfig: update.kubeconfig,
        };
    }
    if (['denied', 'expired', 'error'].includes(state)) {
        return { ...current, state, updatedAt: now, message: str(update.message, 500) };
    }
    return { error: `unknown state ${state}` };
}

function str(v, max) {
    return typeof v === 'string' ? v.slice(0, max) : null;
}

/**
 * What GET /kube/request answers: everything but the credential. A grant past
 * its expiry reads `grant-expired`, not `approved`, and not `expired` either,
 * which means nobody answered.
 */
function publicView(req, now = Date.now()) {
    if (!req) return { state: 'none' };
    const { kubeconfig, ...rest } = req;
    if (rest.state === 'approved' && Date.parse(rest.expiresAt) <= now) rest.state = 'grant-expired';
    return rest;
}

function readBody(req, cb) {
    // An oversized body is drained, not kept, so the caller still gets its 400.
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
        size += c.length;
        if (size <= BODY_MAX) chunks.push(c);
    });
    req.on('end', () => {
        if (size > BODY_MAX) return cb(new Error('body too large'));
        try { cb(null, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { cb(new Error('body is not JSON')); }
    });
}

/**
 * @param {object} o
 * @param {boolean} o.enabled
 * @param {string}  o.kubeconfigPath  normally ~/.kube/config
 */
function createKubeAccess({ enabled, kubeconfigPath, now = () => Date.now(), log = console }) {
    let current = null;
    // Namespaces where the API server refuses exec; null until the broker says.
    let execDeniedNamespaces = null;
    let written = null;   // the exact kubeconfig text we wrote, for cleanup

    /** The request as callers see it, with where exec will be refused. */
    const view = () => ({ ...publicView(current, now()), execDeniedNamespaces });

    function expireStale() {
        if (current && IN_FLIGHT.includes(current.state) && now() - current.updatedAt > STALE_MS) {
            current = {
                ...current, state: 'expired', updatedAt: now(),
                message: current.state === 'queued'
                    ? 'the dashboard never picked the request up (is kube access enabled there?)'
                    : 'no answer in time',
            };
        }
    }

    function writeKubeconfig(text) {
        const dir = dirname(kubeconfigPath);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        // A kubeconfig someone put here by hand is kept, not overwritten.
        try {
            const existing = fs.readFileSync(kubeconfigPath, 'utf8');
            if (existing !== written && !existing.includes('"current-context": "berth-')) {
                fs.copyFileSync(kubeconfigPath, `${kubeconfigPath}.bak-${now()}`);
            }
        } catch { /* none yet */ }
        const tmp = join(dir, `.config.${process.pid}.tmp`);
        fs.writeFileSync(tmp, text, { mode: 0o600 });
        fs.renameSync(tmp, kubeconfigPath);
        written = text;
    }

    /** Remove an expired credential we wrote, if nobody has changed it since. */
    function sweep() {
        expireStale();
        if (!current || current.state !== 'approved' || !written) return;
        if (Date.parse(current.expiresAt) > now()) return;
        try {
            if (fs.readFileSync(kubeconfigPath, 'utf8') === written) fs.unlinkSync(kubeconfigPath);
        } catch { /* already gone */ }
        written = null;
    }

    /** For /healthz: the live grant, or null. */
    function health() {
        if (!enabled || !current || current.state !== 'approved') return null;
        if (Date.parse(current.expiresAt) <= now()) return null;
        return { access: current.access, expiresAt: current.expiresAt };
    }

    /** Handles /kube/* and returns true, or returns false for other paths. */
    function route(req, res, path, send) {
        if (!path.startsWith('/kube/')) return false;
        if (!enabled) {
            send(res, 404, { error: 'kubectl access is not enabled for this workspace' });
            return true;
        }
        expireStale();

        if (path === '/kube/request' && req.method === 'GET') {
            send(res, 200, view());
            return true;
        }
        if (path === '/kube/request' && req.method === 'POST') {
            readBody(req, (err, body) => {
                if (err) return send(res, 400, { error: err.message });
                if (current && IN_FLIGHT.includes(current.state)) {
                    return send(res, 409, { error: 'a request is already waiting for approval', request: view() });
                }
                const v = validateRequest(body);
                if (v.error) return send(res, 400, { error: v.error });
                current = {
                    id: crypto.randomBytes(12).toString('base64url'),
                    state: 'queued', access: v.access, ttlSeconds: v.ttlSeconds, reason: v.reason,
                    createdAt: now(), updatedAt: now(),
                };
                return send(res, 202, view());
            });
            return true;
        }
        if (path === '/kube/info' && req.method === 'POST') {
            readBody(req, (err, body) => {
                if (err) return send(res, 400, { error: err.message });
                const list = body?.execDeniedNamespaces;
                if (!Array.isArray(list) || !list.every((n) => typeof n === 'string' && NAMESPACE.test(n))) {
                    return send(res, 400, { error: 'execDeniedNamespaces must be a list of namespaces' });
                }
                execDeniedNamespaces = list;
                return send(res, 200, { execDeniedNamespaces });
            });
            return true;
        }
        if (path === '/kube/request/update' && req.method === 'POST') {
            readBody(req, (err, body) => {
                if (err) return send(res, 400, { error: err.message });
                const next = applyUpdate(current, body, now());
                if (next.error) return send(res, 409, { error: next.error });
                if (next.state === 'approved') {
                    try {
                        writeKubeconfig(next.kubeconfig);
                    } catch (e) {
                        current = { ...next, kubeconfig: undefined, state: 'error', message: `could not write ${kubeconfigPath}: ${e.message}` };
                        return send(res, 500, { error: current.message });
                    }
                    log.log?.(`[agent] kubectl ${next.access} access approved until ${next.expiresAt}`);
                }
                // The credential lives in the file, not in memory.
                current = { ...next, kubeconfig: undefined };
                return send(res, 200, view());
            });
            return true;
        }
        send(res, 405, { error: 'method not allowed' });
        return true;
    }

    return { route, health, sweep, get current() { return current; } };
}

module.exports = { createKubeAccess, validateRequest, applyUpdate, publicView, STALE_MS, ACCESS };
