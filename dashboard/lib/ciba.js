'use strict';

const crypto = require('crypto');

/**
 * Client for authz-proxy's backchannel approval (OpenID CIBA, poll mode).
 *
 * The dashboard asks authz-proxy to have the user approve one specific
 * operation (POST /api/auth/bc-authorize), then polls the token endpoint until
 * the user answers. An approval comes back as a short-lived RS256 JWT
 * addressed to this client; nothing is acted on until that token verifies:
 * signature against authz-proxy's JWKS, issuer, audience, `typ`, expiry, the
 * intent, and the SHA-256 of the binding message we sent. The last two are
 * what bind the approval to *this* request: an approval for a read-only intent
 * or for a different message can never mint a read-write token.
 *
 * Deliberately dependency-free (fetch + node:crypto). @authz-proxy/sdk wraps
 * the same calls, but it is ESM and the dashboard is CommonJS with two deps.
 */

const CIBA_GRANT = 'urn:openid:params:grant-type:ciba';
const APPROVAL_TYP = 'step-up-approval+jwt';
// authz-proxy rejects a binding message over this many characters.
const BINDING_MESSAGE_MAX = 140;

class CibaError extends Error {
    constructor(code, message) {
        super(message || code);
        this.code = code;
    }
}

function b64urlJson(part) {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

function hashBindingMessage(message) {
    return crypto.createHash('sha256').update(message, 'utf8').digest('base64url');
}

function audienceMatches(aud, expected) {
    return Array.isArray(aud) ? aud.includes(expected) : aud === expected;
}

/**
 * Verify an approval token. `getKey(kid)` resolves a KeyObject (or null).
 * Throws CibaError('invalid_approval') with the failed check as its message;
 * returns the payload when every check passes.
 */
async function verifyApprovalToken(token, {
    getKey, issuer, audience, intent, bindingMessage, now = Date.now(), leewaySec = 30,
}) {
    const fail = (why) => { throw new CibaError('invalid_approval', why); };
    if (typeof token !== 'string') fail('no token');
    const parts = token.split('.');
    if (parts.length !== 3) fail('malformed token');

    let header;
    let payload;
    try {
        header = b64urlJson(parts[0]);
        payload = b64urlJson(parts[1]);
    } catch {
        fail('malformed token');
    }
    if (header.alg !== 'RS256') fail(`unexpected alg ${header.alg}`);
    if (header.typ !== APPROVAL_TYP) fail(`unexpected typ ${header.typ}`);

    const key = await getKey(header.kid);
    if (!key) fail(`unknown signing key ${header.kid}`);
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`),
        key, Buffer.from(parts[2], 'base64url'));
    if (!ok) fail('bad signature');

    const nowSec = Math.floor(now / 1000);
    if (payload.iss !== issuer) fail(`issuer ${payload.iss} is not ${issuer}`);
    if (!audienceMatches(payload.aud, audience)) fail('audience is not this client');
    if (typeof payload.exp !== 'number' || payload.exp + leewaySec < nowSec) fail('expired');
    if (payload.intent !== intent) fail(`approval is for intent ${payload.intent}, not ${intent}`);
    if (payload.binding_message_hash !== hashBindingMessage(bindingMessage)) {
        fail('approval is for a different binding message');
    }
    return payload;
}

/**
 * @param {object} o
 * @param {string} o.baseUrl       authz-proxy, e.g. https://auth.example.com
 * @param {string} o.issuer        expected `iss` (authz-proxy's NEXTAUTH_URL)
 * @param {string} o.clientId
 * @param {string} o.clientSecret
 * @param {Function} [o.fetchImpl] for tests
 */
function createCibaClient({ baseUrl, issuer, clientId, clientSecret, fetchImpl = fetch }) {
    const base = baseUrl.replace(/\/+$/, '');
    // Not form-encoded first: authz-proxy splits the decoded pair at the first
    // ':' without URL-decoding either half.
    const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;

    async function form(path, fields) {
        const res = await fetchImpl(`${base}${path}`, {
            method: 'POST',
            headers: {
                authorization: basic,
                'content-type': 'application/x-www-form-urlencoded',
                accept: 'application/json',
            },
            body: new URLSearchParams(fields).toString(),
            signal: AbortSignal.timeout(10_000),
        });
        let body = null;
        try { body = await res.json(); } catch { /* not JSON */ }
        return { status: res.status, body: body || {} };
    }

    async function requestApproval({ loginHint, intent, bindingMessage, requestedExpiry }) {
        const fields = { login_hint: loginHint, intent, binding_message: bindingMessage };
        if (requestedExpiry) fields.requested_expiry = String(requestedExpiry);
        const { status, body } = await form('/api/auth/bc-authorize', fields);
        if (status !== 200 || !body.auth_req_id) {
            throw new CibaError(body.error || `http_${status}`,
                body.error_description || body.error || `bc-authorize answered ${status}`);
        }
        return {
            authReqId: body.auth_req_id,
            expiresIn: body.expires_in,
            interval: body.interval || 5,
            matchCode: body.match_code || null,
            approvalUri: body.approval_uri || null,
        };
    }

    /** One poll. Never throws for an OAuth error: it is a result. */
    async function pollOnce(authReqId) {
        const { status, body } = await form('/api/auth/token', {
            grant_type: CIBA_GRANT, auth_req_id: authReqId,
        });
        if (status === 200 && body.approval_token) {
            return { status: 'approved', approvalToken: body.approval_token };
        }
        switch (body.error) {
            case 'authorization_pending': return { status: 'pending' };
            case 'slow_down': return { status: 'slow_down' };
            case 'access_denied': return { status: 'denied', error: body.error_description || 'denied' };
            case 'expired_token': return { status: 'expired', error: 'expired unanswered' };
            default:
                return { status: 'error', error: body.error_description || body.error || `token endpoint answered ${status}` };
        }
    }

    /**
     * Poll until a final answer, honouring `interval` and `slow_down` (which
     * adds 5 s, per the CIBA spec). A transient network error is retried until
     * the request's own expiry.
     */
    async function waitForApproval(authReqId, {
        interval = 5, expiresIn = 300, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
        now = () => Date.now(),
    } = {}) {
        const deadline = now() + (expiresIn + 15) * 1000;
        let wait = interval;
        while (now() < deadline) {
            await sleep(wait * 1000);
            let r;
            try {
                r = await pollOnce(authReqId);
            } catch (err) {
                r = { status: 'pending', transient: err.message };
            }
            if (r.status === 'slow_down') { wait += 5; continue; }
            if (r.status !== 'pending') return r;
        }
        return { status: 'expired', error: 'expired unanswered' };
    }

    // JWKS, cached by kid. An unknown kid forces one refetch (key rotation),
    // at most once a minute so a forged kid cannot hammer authz-proxy.
    const keys = new Map();
    let fetchedAt = 0;
    async function loadJwks() {
        const res = await fetchImpl(`${base}/.well-known/jwks.json`, {
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new CibaError('jwks_unavailable', `jwks answered ${res.status}`);
        const { keys: list = [] } = await res.json();
        keys.clear();
        for (const jwk of list) {
            if (jwk.kty !== 'RSA' || !jwk.kid) continue;
            try { keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' })); } catch { /* skip */ }
        }
        fetchedAt = Date.now();
    }
    async function getKey(kid) {
        if (!keys.has(kid) && Date.now() - fetchedAt > 60_000) await loadJwks();
        return keys.get(kid) || null;
    }

    function verify(token, { intent, bindingMessage }) {
        return verifyApprovalToken(token, {
            getKey, issuer, audience: clientId, intent, bindingMessage,
        });
    }

    return { requestApproval, pollOnce, waitForApproval, verify };
}

module.exports = {
    createCibaClient, verifyApprovalToken, hashBindingMessage, CibaError,
    BINDING_MESSAGE_MAX, APPROVAL_TYP, CIBA_GRANT,
};
