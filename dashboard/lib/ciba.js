'use strict';

const {
    createBackchannelClient, BackchannelError, BINDING_MESSAGE_MAX_LENGTH, sanitizeBindingMessage,
} = require('@authz-proxy/sdk/backchannel');

/**
 * authz-proxy's backchannel approval (OpenID CIBA, poll mode), through its own
 * SDK, `@authz-proxy/sdk/backchannel`. The approval token's format -- claims,
 * binding-message hash, signing keys -- is authz-proxy's to evolve, so its
 * verification lives in the package authz-proxy maintains, not in a copy here.
 *
 * This file only adapts the SDK to the broker (kubeAccess.js):
 *
 *   - waitForApproval() returns denial and expiry as results instead of
 *     throwing, since for the broker they are ordinary outcomes to report to
 *     the pod;
 *   - a network blip while polling is retried until the request's own expiry,
 *     where the SDK would end the wait on the first failed poll.
 *
 * verify() is the SDK's verifyApprovalToken(): RS256 against authz-proxy's
 * JWKS, `typ` step-up-approval+jwt, issuer, audience = this client, expiry,
 * and then the intent and the binding-message hash we sent. The last two are
 * what bind an approval to *this* request: one for the read-only intent, or
 * for another message, can never mint a read-write token.
 */

const BINDING_MESSAGE_MAX = BINDING_MESSAGE_MAX_LENGTH;

/**
 * @param {object} o
 * @param {string} o.baseUrl       authz-proxy, e.g. https://auth.example.com
 * @param {string} o.issuer        expected `iss` (authz-proxy's NEXTAUTH_URL)
 * @param {string} o.clientId
 * @param {string} o.clientSecret
 * @param {Function} [o.fetchImpl]  for tests: the backchannel endpoints
 * @param {Function} [o.jwksFetch]  for tests: the JWKS
 */
function createCibaClient({
    baseUrl, issuer, clientId, clientSecret, fetchImpl, jwksFetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(),
}) {
    const client = createBackchannelClient({
        proxyBaseUrl: baseUrl.replace(/\/+$/, ''),
        issuer,
        clientId,
        clientSecret,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
        ...(jwksFetch ? { customFetch: jwksFetch } : {}),
    });

    async function requestApproval({ loginHint, intent, bindingMessage, requestedExpiry }) {
        const pending = await client.requestApproval({
            username: loginHint, intent, bindingMessage, requestedExpiry,
        });
        return {
            authReqId: pending.authReqId,
            expiresIn: pending.expiresIn,
            interval: pending.interval,
            matchCode: pending.matchCode || null,
            approvalUri: pending.approvalUri || null,
        };
    }

    /** {status: approved|denied|expired|error, approvalToken?, error?}; never throws. */
    async function waitForApproval(authReqId, { interval = 5, expiresIn = 300 } = {}) {
        const deadline = now() + (expiresIn + 15) * 1000;
        for (;;) {
            const remaining = deadline - now();
            if (remaining <= 0) return { status: 'expired', error: 'expired unanswered' };
            try {
                const result = await client.waitForApproval(authReqId, { interval, timeout: remaining });
                return { status: 'approved', approvalToken: result.approvalToken };
            } catch (err) {
                if (!(err instanceof BackchannelError)) return { status: 'error', error: err.message };
                switch (err.error) {
                    case 'access_denied': return { status: 'denied', error: err.description || 'denied' };
                    case 'expired_token':
                    case 'timeout': return { status: 'expired', error: 'expired unanswered' };
                    case 'network_error': await sleep(interval * 1000); continue;
                    default: return { status: 'error', error: err.message };
                }
            }
        }
    }

    /** The SDK's verified claims ({username, intent, authReqId, amr, …}); throws if any check fails. */
    function verify(token, { intent, bindingMessage }) {
        return client.verifyApprovalToken(token, { intent, bindingMessage });
    }

    return { requestApproval, waitForApproval, verify };
}

module.exports = { createCibaClient, sanitizeBindingMessage, BINDING_MESSAGE_MAX };
