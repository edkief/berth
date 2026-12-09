'use strict';

// The CIBA adapter over @authz-proxy/sdk/backchannel. The approval token is
// the only thing standing between a request typed by an agent and a
// cluster-admin token, so the checks the SDK makes *as this client configures
// it* (issuer, audience, intent, binding message) are exercised here against
// locally signed tokens and a fake JWKS -- real SDK, no network.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { createCibaClient } = require('../lib/ciba');
const { hashBindingMessage } = require('@authz-proxy/sdk/backchannel');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'authz-proxy-key', alg: 'RS256', use: 'sig' };

const BASE = 'https://auth.example.com';
const CLIENT = 'berth';
const INTENT = 'berth-kube-admin';
const MESSAGE = 'Berth kubectl READ-WRITE (cluster-admin) 15m · edkief/berth@main';

let HASH;
test.before(async () => { HASH = await hashBindingMessage(MESSAGE); });

function sign(claims = {}, header = {}, key = privateKey) {
    const nowSec = Math.floor(Date.now() / 1000);
    const h = { alg: 'RS256', typ: 'step-up-approval+jwt', kid: 'authz-proxy-key', ...header };
    const p = {
        iss: BASE, aud: CLIENT, sub: 'alice', intent: INTENT, jti: 'r1', auth_req_id: 'r1',
        binding_message_hash: HASH, amr: ['push'],
        iat: nowSec, approved_at: nowSec, exp: nowSec + 300, ...claims,
    };
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const data = `${enc(h)}.${enc(p)}`;
    return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')}`;
}

const json = (status, body) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
});

/** A fetch double: records form posts and answers from per-path queues. */
function fakeFetch(routes) {
    const calls = [];
    const impl = async (url, init = {}) => {
        const path = new URL(url).pathname;
        calls.push({ path, init, form: init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null });
        const handler = routes[path];
        if (!handler) throw new TypeError('fetch failed');
        const answer = typeof handler === 'function' ? handler(calls) : handler.shift();
        if (answer instanceof Error) throw answer;
        return json(answer.status, answer.body);
    };
    impl.calls = calls;
    return impl;
}

// The SDK caches a JWKS per URI for the process, so each test that verifies
// gets its own authz-proxy host.
let hostN = 0;
function client(over = {}) {
    const base = `https://auth${hostN++}.example.com`;
    return createCibaClient({
        baseUrl: `${base}/`, issuer: BASE, clientId: CLIENT, clientSecret: 's:ec',
        jwksFetch: async () => json(200, { keys: [JWK] }),
        sleep: async () => {},
        ...over,
    });
}

async function rejects(token, expected, pattern) {
    await assert.rejects(client().verify(token, { intent: INTENT, bindingMessage: MESSAGE, ...expected }),
        (err) => {
            assert.strictEqual(err.code, 'verification_failed');
            if (pattern) assert.match(`${err.message} ${err.cause?.message || ''}`, pattern);
            return true;
        });
}

test('a well-formed approval verifies, with the approver and method', async () => {
    const claims = await client().verify(sign(), { intent: INTENT, bindingMessage: MESSAGE });
    assert.strictEqual(claims.username, 'alice');
    assert.strictEqual(claims.authReqId, 'r1');
    assert.deepStrictEqual(claims.amr, ['push']);
});

test('a token signed by another key is refused', async () => {
    await rejects(sign({}, {}, other.privateKey), {}, /signature/);
});

test('a tampered payload is refused', async () => {
    const [h, , s] = sign().split('.');
    const forged = Buffer.from(JSON.stringify({ intent: INTENT, aud: CLIENT, iss: BASE, sub: 'mallory', exp: 9e9 })).toString('base64url');
    await rejects(`${h}.${forged}.${s}`, {}, /signature/);
});

test('a token of another typ (an ID token, say) is refused', async () => {
    await rejects(sign({}, { typ: 'JWT' }), {}, /typ/);
});

test('wrong issuer, audience or an expired token is refused', async () => {
    await rejects(sign({ iss: 'https://evil.example.com' }), {}, /iss/);
    await rejects(sign({ aud: 'someone-else' }), {}, /aud/);
    await rejects(sign({ exp: Math.floor(Date.now() / 1000) - 120 }), {}, /exp/);
});

test('an approval for the read-only intent cannot mint read-write', async () => {
    await rejects(sign({ intent: 'berth-kube-read' }), {}, /intent/);
});

test('an approval for a different binding message is refused', async () => {
    await rejects(sign(), { bindingMessage: `${MESSAGE} (edited)` }, /binding message/);
});

test('requestApproval sends client_secret_basic, as-is, and the request fields', async () => {
    const fetchImpl = fakeFetch({
        '/api/auth/bc-authorize': [{ status: 200, body: {
            auth_req_id: 'r1', expires_in: 120, interval: 5, match_code: '42', approval_uri: 'https://a/x',
        } }],
    });
    const r = await client({ fetchImpl }).requestApproval({
        loginHint: 'alice', intent: INTENT, bindingMessage: MESSAGE, requestedExpiry: 120,
    });
    assert.deepStrictEqual(r, { authReqId: 'r1', expiresIn: 120, interval: 5, matchCode: '42', approvalUri: 'https://a/x' });
    const call = fetchImpl.calls[0];
    assert.strictEqual(call.init.headers.authorization, `Basic ${Buffer.from('berth:s:ec').toString('base64')}`);
    assert.deepStrictEqual(call.form, {
        login_hint: 'alice', intent: INTENT, binding_message: MESSAGE, requested_expiry: '120',
    });
});

test('requestApproval surfaces the OAuth error code', async () => {
    const fetchImpl = fakeFetch({ '/api/auth/bc-authorize': [{ status: 400, body: { error: 'unauthorized_client' } }] });
    await assert.rejects(client({ fetchImpl }).requestApproval({ loginHint: 'a', intent: 'i', bindingMessage: 'm' }),
        /unauthorized_client/);
});

test('waitForApproval polls through pending and slow_down to an approval', async () => {
    const fetchImpl = fakeFetch({
        '/api/auth/token': [
            { status: 400, body: { error: 'authorization_pending' } },
            { status: 400, body: { error: 'slow_down' } },
            { status: 200, body: { approval_token: 'tok' } },
        ],
    });
    // interval 0: the SDK sleeps for real between polls.
    const r = await client({ fetchImpl }).waitForApproval('r1', { interval: 0, expiresIn: 120 });
    assert.deepStrictEqual(r, { status: 'approved', approvalToken: 'tok' });
    assert.strictEqual(fetchImpl.calls.length, 3);
    assert.strictEqual(fetchImpl.calls[0].form.grant_type, 'urn:openid:params:grant-type:ciba');
});

test('waitForApproval returns denial and expiry as results, not throws', async () => {
    for (const [error, status] of [['access_denied', 'denied'], ['expired_token', 'expired'], ['invalid_grant', 'error']]) {
        const fetchImpl = fakeFetch({ '/api/auth/token': [{ status: 400, body: { error } }] });
        const r = await client({ fetchImpl }).waitForApproval('r1', { interval: 0 });
        assert.strictEqual(r.status, status, error);
    }
});

test('a network blip while polling is retried, not reported', async () => {
    const fetchImpl = fakeFetch({
        '/api/auth/token': [new TypeError('fetch failed'), { status: 200, body: { approval_token: 'tok' } }],
    });
    const r = await client({ fetchImpl }).waitForApproval('r1', { interval: 0, expiresIn: 60 });
    assert.deepStrictEqual(r, { status: 'approved', approvalToken: 'tok' });
});

test('waitForApproval gives up as expired at the request deadline', async () => {
    const fetchImpl = fakeFetch({ '/api/auth/token': () => ({ status: 400, body: { error: 'authorization_pending' } }) });
    let t = 0;
    const r = await client({ fetchImpl, now: () => (t += 100_000) }).waitForApproval('r1', { interval: 0, expiresIn: 60 });
    assert.strictEqual(r.status, 'expired');
});
