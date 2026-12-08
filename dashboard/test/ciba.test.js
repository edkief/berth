'use strict';

// authz-proxy backchannel (CIBA) client: the approval token is the only thing
// standing between a request typed by an agent and a cluster-admin token, so
// every check it makes is exercised here against a locally signed JWT.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const {
    createCibaClient, verifyApprovalToken, hashBindingMessage, CibaError,
} = require('../lib/ciba');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

const ISSUER = 'https://auth.example.com';
const CLIENT = 'berth';
const INTENT = 'berth-kube-admin';
const MESSAGE = 'Berth kubectl READ-WRITE (cluster-admin) 15m · edkief/berth@main';
const NOW = 1_800_000_000_000;

function sign(claims = {}, header = {}, key = privateKey) {
    const h = { alg: 'RS256', typ: 'step-up-approval+jwt', kid: 'authz-proxy-key', ...header };
    const p = {
        iss: ISSUER, aud: CLIENT, sub: 'alice', intent: INTENT,
        binding_message_hash: hashBindingMessage(MESSAGE),
        iat: NOW / 1000, exp: NOW / 1000 + 300, ...claims,
    };
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const data = `${enc(h)}.${enc(p)}`;
    return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')}`;
}

const opts = (over = {}) => ({
    getKey: async (kid) => (kid === 'authz-proxy-key' ? publicKey : null),
    issuer: ISSUER, audience: CLIENT, intent: INTENT, bindingMessage: MESSAGE, now: NOW, ...over,
});

async function rejects(token, over, pattern) {
    await assert.rejects(verifyApprovalToken(token, opts(over)), (err) => {
        assert.ok(err instanceof CibaError);
        assert.strictEqual(err.code, 'invalid_approval');
        assert.match(err.message, pattern);
        return true;
    });
}

test('a well-formed approval verifies and returns its claims', async () => {
    const payload = await verifyApprovalToken(sign(), opts());
    assert.strictEqual(payload.sub, 'alice');
    assert.strictEqual(payload.intent, INTENT);
});

test('aud may be an array that contains this client', async () => {
    await verifyApprovalToken(sign({ aud: ['x', CLIENT] }), opts());
});

test('a token signed by another key is refused', async () => {
    await rejects(sign({}, {}, other.privateKey), {}, /bad signature/);
});

test('a tampered payload is refused', async () => {
    const [h, , s] = sign().split('.');
    const forged = Buffer.from(JSON.stringify({ intent: INTENT })).toString('base64url');
    await rejects(`${h}.${forged}.${s}`, {}, /bad signature/);
});

test('an unknown kid is refused', async () => {
    await rejects(sign({}, { kid: 'nope' }), {}, /unknown signing key/);
});

test('alg other than RS256 is refused before any key lookup', async () => {
    await rejects(sign({}, { alg: 'none' }), {}, /unexpected alg/);
});

test('a token of another typ (e.g. an ID token) is refused', async () => {
    await rejects(sign({}, { typ: 'JWT' }), {}, /unexpected typ/);
});

test('wrong issuer, audience or expiry is refused', async () => {
    await rejects(sign({ iss: 'https://evil.example.com' }), {}, /issuer/);
    await rejects(sign({ aud: 'someone-else' }), {}, /audience/);
    await rejects(sign({ exp: NOW / 1000 - 120 }), {}, /expired/);
});

test('an approval for the read-only intent cannot mint read-write', async () => {
    await rejects(sign({ intent: 'berth-kube-read' }), {}, /intent/);
});

test('an approval for a different binding message is refused', async () => {
    await rejects(sign(), { bindingMessage: `${MESSAGE} (edited)` }, /binding message/);
});

test('garbage is refused as malformed', async () => {
    await rejects('a.b', {}, /malformed/);
    await rejects('!!.!!.!!', {}, /malformed/);
});

/** A fetch double that records calls and answers from a queue of handlers. */
function fakeFetch(routes) {
    const calls = [];
    const impl = async (url, init = {}) => {
        const path = new URL(url).pathname;
        calls.push({ path, init, form: init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null });
        const handler = routes[path];
        const answer = typeof handler === 'function' ? handler(calls) : handler.shift();
        return {
            status: answer.status, ok: answer.status < 300,
            json: async () => answer.body,
        };
    };
    impl.calls = calls;
    return impl;
}

test('requestApproval sends client_secret_basic and the request fields', async () => {
    const fetchImpl = fakeFetch({
        '/api/auth/bc-authorize': [{ status: 200, body: {
            auth_req_id: 'r1', expires_in: 120, interval: 5, match_code: '42', approval_uri: 'https://a/x',
        } }],
    });
    const c = createCibaClient({ baseUrl: 'https://auth.example.com/', issuer: ISSUER, clientId: CLIENT, clientSecret: 's:ec', fetchImpl });
    const r = await c.requestApproval({ loginHint: 'alice', intent: INTENT, bindingMessage: MESSAGE, requestedExpiry: 120 });
    assert.deepStrictEqual(r, { authReqId: 'r1', expiresIn: 120, interval: 5, matchCode: '42', approvalUri: 'https://a/x' });
    const call = fetchImpl.calls[0];
    assert.strictEqual(call.init.headers.authorization,
        `Basic ${Buffer.from('berth:s:ec').toString('base64')}`);
    assert.deepStrictEqual(call.form, {
        login_hint: 'alice', intent: INTENT, binding_message: MESSAGE, requested_expiry: '120',
    });
});

test('requestApproval surfaces the OAuth error code', async () => {
    const fetchImpl = fakeFetch({
        '/api/auth/bc-authorize': [{ status: 400, body: { error: 'unauthorized_client' } }],
    });
    const c = createCibaClient({ baseUrl: 'https://a', issuer: ISSUER, clientId: CLIENT, clientSecret: 's', fetchImpl });
    await assert.rejects(c.requestApproval({ loginHint: 'a', intent: 'i', bindingMessage: 'm' }),
        (err) => err.code === 'unauthorized_client');
});

test('waitForApproval polls through pending and slow_down to an approval', async () => {
    const fetchImpl = fakeFetch({
        '/api/auth/token': [
            { status: 400, body: { error: 'authorization_pending' } },
            { status: 400, body: { error: 'slow_down' } },
            { status: 200, body: { approval_token: 'tok' } },
        ],
    });
    const c = createCibaClient({ baseUrl: 'https://a', issuer: ISSUER, clientId: CLIENT, clientSecret: 's', fetchImpl });
    const sleeps = [];
    let t = 0;
    const r = await c.waitForApproval('r1', {
        interval: 5, expiresIn: 120,
        sleep: async (ms) => { sleeps.push(ms); t += ms; }, now: () => t,
    });
    assert.deepStrictEqual(r, { status: 'approved', approvalToken: 'tok' });
    assert.deepStrictEqual(sleeps, [5000, 5000, 10000]);
    assert.strictEqual(fetchImpl.calls[0].form.grant_type, 'urn:openid:params:grant-type:ciba');
});

test('waitForApproval returns denial and expiry as results', async () => {
    for (const [error, status] of [['access_denied', 'denied'], ['expired_token', 'expired']]) {
        const fetchImpl = fakeFetch({ '/api/auth/token': [{ status: 400, body: { error } }] });
        const c = createCibaClient({ baseUrl: 'https://a', issuer: ISSUER, clientId: CLIENT, clientSecret: 's', fetchImpl });
        const r = await c.waitForApproval('r1', { sleep: async () => {} });
        assert.strictEqual(r.status, status);
    }
});

test('waitForApproval gives up as expired at the request deadline', async () => {
    const fetchImpl = fakeFetch({ '/api/auth/token': () => ({ status: 400, body: { error: 'authorization_pending' } }) });
    const c = createCibaClient({ baseUrl: 'https://a', issuer: ISSUER, clientId: CLIENT, clientSecret: 's', fetchImpl });
    let t = 0;
    const r = await c.waitForApproval('r1', {
        interval: 5, expiresIn: 60, sleep: async (ms) => { t += ms; }, now: () => t,
    });
    assert.strictEqual(r.status, 'expired');
});

test('verify() fetches the JWKS and checks the token against it', async () => {
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'authz-proxy-key', alg: 'RS256', use: 'sig' };
    const fetchImpl = fakeFetch({ '/.well-known/jwks.json': () => ({ status: 200, body: { keys: [jwk] } }) });
    const c = createCibaClient({ baseUrl: 'https://a', issuer: ISSUER, clientId: CLIENT, clientSecret: 's', fetchImpl });
    const token = sign({ exp: Math.floor(Date.now() / 1000) + 300 });
    const payload = await c.verify(token, { intent: INTENT, bindingMessage: MESSAGE });
    assert.strictEqual(payload.sub, 'alice');
    // Cached: a second verify does not refetch.
    await c.verify(token, { intent: INTENT, bindingMessage: MESSAGE });
    assert.strictEqual(fetchImpl.calls.length, 1);
});
