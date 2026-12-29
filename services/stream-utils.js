const { Readable, Transform, pipeline } = require('stream');

// Default for downloads: no bytes for this long means the connection is dead.
const DEFAULT_STALL_TIMEOUT_MS = 60 * 1000;
const WATCHDOG_INTERVAL_MS = 250;

// Convert whatever a provider returns as a body into a Node.js Readable.
// OneDrive (global fetch / undici) returns a WHATWG ReadableStream, googleapis a Node stream.
function toNodeReadable(stream) {
    if (!stream) return Readable.from([]);

    // Node stream already
    if (typeof stream.pipe === 'function') return stream;

    // Web ReadableStream (WHATWG)
    if (typeof Readable.fromWeb === 'function' && typeof stream.getReader === 'function') {
        return Readable.fromWeb(stream);
    }

    // Iterable/async-iterable fallback
    if (typeof stream[Symbol.asyncIterator] === 'function' || typeof stream[Symbol.iterator] === 'function') {
        return Readable.from(stream);
    }

    throw new Error('Unsupported stream type');
}

// Use instead of a.pipe(b): .pipe() does not forward errors, so a failing source leaves the
// consumer of b waiting forever (and its 'error' crashes the process), while a failing b
// leaves the source open (file handle leak). With stream.pipeline any failure destroys
// every stream and the returned last stream errors, so its consumer rejects.
// Usage: chainStreams(src, ...transforms[, onError]) -> last stream.
// onError (optional) gets the first error; pass it when the consumer of the returned stream
// does not watch it for errors (e.g. archiver entries).
function chainStreams(...args) {
    const onError = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    if (args.length < 2) throw new Error('chainStreams needs at least two streams');
    return pipeline(...args, (err) => {
        if (err && onError) onError(err);
    });
}

// Supervises one network transfer (a download or an upload request).
// - Cancel: polls isCanceled() and aborts promptly, also while no data is flowing.
// - Stall: once armed, aborts when no data was seen for stallTimeoutMs (0 = off). Needed
//   because gaxios uses node-fetch v2, which never ends or errors a response body whose
//   connection dropped mid-way when the response has a Content-Length (Google Drive media):
//   without this a dropped Google download hangs forever.
// - Abort: aborts the AbortController (pass watchdog.signal to the provider so the HTTP
//   request and its socket are released; destroying the body stream alone does not do that
//   with node-fetch v2) and destroys attached streams with the reason.
// Always call dispose() when the transfer is over (success or not).
function createTransferWatchdog({ isCanceled, stallTimeoutMs = 0, label = '' } = {}) {
    const controller = new AbortController();
    const attached = new Set();
    let lastActivity = null; // null = stall detection not armed yet
    let reason = null;
    let disposed = false;

    const abort = (err) => {
        if (reason || disposed) return;
        reason = err || new Error('ABORTED');
        for (const s of attached) {
            try { s.destroy(reason); } catch { /* ignore */ }
        }
        try { controller.abort(reason); } catch { /* ignore */ }
    };

    const timer = setInterval(() => {
        if (typeof isCanceled === 'function' && isCanceled()) {
            abort(new Error('CANCELED'));
        } else if (stallTimeoutMs > 0 && lastActivity !== null && Date.now() - lastActivity > stallTimeoutMs) {
            abort(Object.assign(new Error(`TRANSFER_STALLED: no data for ${Math.round(stallTimeoutMs / 1000)} s${label ? ` (${label})` : ''}`), { code: 'TRANSFER_STALLED' }));
        }
    }, WATCHDOG_INTERVAL_MS);

    return {
        signal: controller.signal,
        get reason() { return reason; },
        // Start (or restart) the stall clock, e.g. right before the request or the read begins.
        arm() { lastActivity = Date.now(); },
        // Pause stall detection, e.g. while a Save dialog is open and nothing is read on purpose.
        disarm() { lastActivity = null; },
        touch() { if (lastActivity !== null) lastActivity = Date.now(); },
        // Track a stream so it is destroyed on abort. Also adds a no-op 'error' listener:
        // node-fetch v2 emits 'error' on the body when aborted, which would otherwise be an
        // uncaught exception once the consumer has stopped listening.
        attach(stream) {
            if (!stream) return stream;
            if (typeof stream.on === 'function') stream.on('error', () => { /* reported via the consumer */ });
            attached.add(stream);
            if (reason) {
                try { stream.destroy(reason); } catch { /* ignore */ }
            }
            return stream;
        },
        // Pass-through that records activity for stall detection.
        activityTap() {
            const self = this;
            return new Transform({
                transform(chunk, _enc, cb) { self.touch(); cb(null, chunk); }
            });
        },
        abort,
        dispose() {
            if (disposed) return;
            clearInterval(timer);
            // Release the request if it is still in flight; a no-op for finished requests.
            if (!reason) {
                try { controller.abort(new Error('TRANSFER_DISPOSED')); } catch { /* ignore */ }
            }
            disposed = true;
        }
    };
}

module.exports = { toNodeReadable, chainStreams, createTransferWatchdog, DEFAULT_STALL_TIMEOUT_MS };
