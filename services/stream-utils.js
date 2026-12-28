const { Readable, pipeline } = require('stream');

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

module.exports = { toNodeReadable, chainStreams };
