const { Readable } = require('stream');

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

module.exports = { toNodeReadable };
