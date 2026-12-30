'use strict';

// The pending sign-in of one disk adapter (CL-010). startAuth() creates it; the redirect to our
// localhost callback must carry exactly its `state`, within its lifetime, and only once. Any
// other redirect is ignored without touching the pending sign-in: a web page can make the
// browser open our callback URL with an attacker's authorization code (login CSRF), and that
// must neither connect the attacker's account nor cancel the user's real sign-in.

const crypto = require('crypto');

const SIGN_IN_TTL_MS = 10 * 60 * 1000;

function signInError(code, message) {
    const err = new Error(`${code}: ${message}`);
    err.code = code;
    return err;
}

// state = "cloudly:<diskId>:<128 random bits>". The disk id only routes the redirect to its
// adapter; the random part is what is checked.
function newSignIn(accountKey, ttlMs = SIGN_IN_TTL_MS, extra = {}) {
    return {
        state: `cloudly:${accountKey}:${crypto.randomBytes(16).toString('hex')}`,
        expiresAt: Date.now() + ttlMs,
        ...extra
    };
}

function sameString(a, b) {
    const x = Buffer.from(String(a), 'utf8');
    const y = Buffer.from(String(b), 'utf8');
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Checks the redirect parameters against adapter._signIn and consumes it. Returns the pending
// sign-in (with the PKCE verifier) when the redirect carries an authorization code for it.
function takePendingSignIn(adapter, params) {
    const pending = adapter._signIn;
    const state = params && typeof params.state === 'string' ? params.state : '';
    if (!pending) {
        throw signInError('OAUTH_UNEXPECTED', 'Cloudly did not start a sign-in for this drive, so this answer was ignored. Start the sign-in in Cloudly.');
    }
    if (!state || !sameString(state, pending.state)) {
        throw signInError('OAUTH_STATE_INVALID', 'this answer does not belong to the sign-in Cloudly started (an old or a forged link), so it was ignored. Finish the sign-in from the newest browser tab, or start it again in Cloudly.');
    }
    adapter._signIn = null; // single use, whatever happens next
    if (Date.now() > pending.expiresAt) {
        throw signInError('OAUTH_STATE_EXPIRED', 'this sign-in took too long and expired. Start it again in Cloudly.');
    }
    if (params.error) {
        throw signInError('OAUTH_DENIED', 'the sign-in was cancelled or access was not granted. Start it again in Cloudly if you want to connect the drive.');
    }
    if (!params.code) {
        throw signInError('OAUTH_NO_CODE', 'the answer has no authorization code. Start the sign-in again in Cloudly.');
    }
    return pending;
}

module.exports = { SIGN_IN_TTL_MS, newSignIn, takePendingSignIn };
