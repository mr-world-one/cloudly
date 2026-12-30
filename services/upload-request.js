'use strict';

// One upload request with a watched connection (CL-060). fetch takes the body slice by slice,
// only as fast as the socket accepts it, so a connection that stops taking data shows up as no
// new pull. After the last slice has been taken the answer has to come in time too; that wait
// also covers the bytes still in the socket buffers then, so give it more than the stall limit.
// Either way the request is aborted with TRANSFER_STALLED instead of waiting minutes until the
// OS drops the socket.
// Cancel (signal; its reason is what is thrown) aborts at once, except for a request that makes
// something (makes: true) whose whole body is out: the server may have made it already and only
// the answer tells, so it is awaited for up to CANCEL_GRACE_MS more. If it comes, the request
// returns as usual: what was made is known, and the caller decides what to do with it.
// body: a Buffer, a string or null (no body). redirect: as for fetch; 'manual' for Drive, whose
// 308 means "send the rest" and is no redirect. onSent(n): the body is going out, n bytes of it
// taken by the connection so far (for a progress bar that follows the network, CL-061).
// -> a Response whose body is already read, so resp.json() and resp.text() work as usual.

const SLICE_BYTES = 256 * 1024;
const CANCEL_GRACE_MS = 10 * 1000;
const CHECK_MS = 250;
const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

function transferStalled(what, ms) {
    const err = new Error(`TRANSFER_STALLED: ${what} for ${Math.round(ms / 1000)} s`);
    err.code = 'TRANSFER_STALLED';
    return err;
}

// The body of an upload gave other than its declared size: the local file changed while it was
// read (CL-082). Every provider refuses such an upload before the cloud makes the file.
function uploadSizeMismatch(got, expected) {
    const err = new Error(`UPLOAD_SIZE_MISMATCH: the stream gave ${got} bytes, expected ${expected}`);
    err.code = 'UPLOAD_SIZE_MISMATCH';
    return err;
}

async function sendBuffer(fetchFn, url, { method = 'PUT', headers = {}, body = null, makes = false, redirect, signal, stallTimeoutMs, answerTimeoutMs, onSent }) {
    if (signal && signal.aborted) throw signal.reason;
    const bytes = body === null || body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    const controller = new AbortController();
    let bodyOut = bytes !== null && bytes.length === 0;
    let canceledAt = 0;
    const onCancel = () => {
        if (makes && bodyOut) canceledAt = Date.now();
        else controller.abort(signal.reason);
    };
    if (signal) signal.addEventListener('abort', onCancel, { once: true });

    let sent = 0;
    let waitingFor = bytes && bytes.length > 0 ? 'body' : 'answer';
    let since = Date.now();
    let stalled = null;
    const timer = setInterval(() => {
        if (canceledAt && Date.now() - canceledAt > CANCEL_GRACE_MS) {
            controller.abort(signal.reason);
            return;
        }
        const limit = waitingFor === 'body' ? stallTimeoutMs : answerTimeoutMs;
        if (limit > 0 && Date.now() - since > limit) {
            stalled = transferStalled(waitingFor === 'body' ? 'the connection took no data' : 'no answer', limit);
            controller.abort(stalled);
        }
    }, CHECK_MS);

    try {
        const init = { method, headers: { ...headers }, signal: controller.signal };
        if (redirect) init.redirect = redirect;
        if (bytes) {
            init.headers['Content-Length'] = String(bytes.length);
            init.body = bytes.length === 0 ? bytes : new ReadableStream({
                pull(ctrl) {
                    since = Date.now();
                    if (sent >= bytes.length) {
                        waitingFor = 'answer';
                        bodyOut = true;
                        ctrl.close();
                        return;
                    }
                    const n = Math.min(SLICE_BYTES, bytes.length - sent);
                    ctrl.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset + sent, n));
                    sent += n;
                    if (typeof onSent === 'function') onSent(sent);
                }
            }, { highWaterMark: 0 });
            if (bytes.length > 0) init.duplex = 'half';
        }
        const resp = await fetchFn(url, init);
        waitingFor = 'answer'; // its body as well
        since = Date.now();
        const answer = Buffer.from(await resp.arrayBuffer());
        return new Response(NULL_BODY_STATUS.has(resp.status) ? null : answer, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
    } catch (e) {
        if (signal && signal.aborted) throw signal.reason; // the user's cancel comes first
        if (stalled) throw stalled;
        throw e;
    } finally {
        clearInterval(timer);
        if (signal) signal.removeEventListener('abort', onCancel);
    }
}

// Retry-After is either seconds or an HTTP date. Returns ms, or NaN if absent or invalid.
function parseRetryAfter(value) {
    if (value === null || value === undefined || value === '') return NaN;
    const s = String(value).trim();
    if (/^\d+$/.test(s)) return Number(s) * 1000;
    const at = Date.parse(s);
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : NaN;
}

// Waits ms, or until the signal aborts: then rejects with its reason.
function abortableSleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const abortReason = () => signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (signal && signal.aborted) return reject(abortReason());
        const onAbort = () => { clearTimeout(timer); reject(abortReason()); };
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

// Removes exactly n bytes from the front of a queue of buffers (n <= queued bytes).
function takeBytes(queue, n) {
    const parts = [];
    let need = n;
    while (need > 0) {
        const head = queue[0];
        if (head.length <= need) {
            parts.push(head);
            queue.shift();
            need -= head.length;
        } else {
            parts.push(head.subarray(0, need));
            queue[0] = head.subarray(need);
            need = 0;
        }
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, n);
}

// The error once a provider stops trying a request of an upload (CL-080). It keeps the code
// of the last failure first in the message (TRANSFER_STALLED: ...), so the page words it, and
// is marked exhausted: the tries are spent, a new try of the same thing on the same disk at
// once would only repeat them.
function gaveUpAfter(what, tries, lastError) {
    const netCode = lastError && lastError.cause && lastError.cause.code;
    const after = `${what}, gave up after ${tries} attempt${tries === 1 ? '' : 's'}`;
    const err = new Error(lastError && lastError.code
        ? `${lastError.message} (${after})`
        : `${after}: ${lastError ? lastError.message : 'no answer'}${netCode ? ` (${netCode})` : ''}`);
    err.cause = lastError;
    err.exhausted = true;
    if (lastError && lastError.code) err.code = lastError.code;
    if (lastError && lastError.status) err.status = lastError.status;
    return err;
}

module.exports = { sendBuffer, transferStalled, uploadSizeMismatch, parseRetryAfter, abortableSleep, takeBytes, gaveUpAfter, SLICE_BYTES, CANCEL_GRACE_MS };
