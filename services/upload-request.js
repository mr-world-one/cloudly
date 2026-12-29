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
// body: a Buffer, a string or null (no body). -> a Response whose body is already read, so
// resp.json() and resp.text() work as usual.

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

async function sendBuffer(fetchFn, url, { method = 'PUT', headers = {}, body = null, makes = false, signal, stallTimeoutMs, answerTimeoutMs }) {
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

module.exports = { sendBuffer, transferStalled, uploadSizeMismatch, SLICE_BYTES, CANCEL_GRACE_MS };
