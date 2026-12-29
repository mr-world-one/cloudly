'use strict';

// Writing a file the user named (a Save dialog, a rebuilt distributed file) without ever
// leaving it half-written: the bytes go to a temp file next to it, and only a finished file
// replaces it. A failure or a cancel leaves the user's old file as it was (CL-002, CL-056).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// The temp file next to outPath: the same folder, so the final rename stays on one volume.
// The stem is shortened so the name stays within the 255-character filename limit.
function partialPathFor(outPath) {
    const base = Array.from(path.basename(outPath)).slice(0, 100).join('');
    return path.join(path.dirname(outPath), `${base}.${crypto.randomBytes(6).toString('hex')}.cloudly-partial`);
}

// On Windows a just-closed file is often briefly locked by antivirus or the indexer, which
// makes rename fail with EPERM/EACCES/EBUSY; retry for a few seconds before giving up.
async function renameWithRetry(from, to) {
    const retryable = new Set(['EPERM', 'EACCES', 'EBUSY']);
    let delay = 50;
    for (let attempt = 0; ; attempt++) {
        try {
            await fs.promises.rename(from, to);
            return;
        } catch (e) {
            if (!retryable.has(e && e.code) || attempt >= 8) throw e;
            await new Promise(r => setTimeout(r, delay));
            delay = Math.min(delay * 2, 1000);
        }
    }
}

// The file the user chose to overwrite cannot be replaced: another program holds it open and
// does not let it go, or it is read-only. It stays as it was.
const LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY']);
function targetBusy(outPath, cause) {
    const err = new Error(`SAVE_TARGET_BUSY: ${path.basename(outPath)} (${cause.code})`);
    err.code = 'SAVE_TARGET_BUSY';
    return err;
}

// Before a download starts: a file at outPath that cannot be replaced fails now, not after the
// whole download, as it did when it was written in place. Opening it for writing changes
// nothing in it. Not every lock shows here (a program can let others write but not rename):
// replaceWith still decides.
async function checkReplaceable(outPath) {
    let fh;
    try {
        fh = await fs.promises.open(outPath, 'r+');
    } catch (e) {
        if (e.code === 'ENOENT') return;
        throw LOCKED.has(e.code) ? targetBusy(outPath, e) : e;
    }
    await fh.close();
}

// Puts the finished temp file in place of outPath, in one step.
async function replaceWith(partPath, outPath) {
    try {
        await renameWithRetry(partPath, outPath);
    } catch (e) {
        throw LOCKED.has(e && e.code) ? targetBusy(outPath, e) : e;
    }
}

module.exports = { partialPathFor, checkReplaceable, replaceWith };
