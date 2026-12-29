'use strict';

// Keeps the list of disks between launches (CL-006) in <userData>/disks.json:
//
//   { "version": 1,
//     "counters": { "google": 3, "onedrive": 1 },
//     "disks": [{ "id": "google-1", "provider": "google" }, { "id": "onedrive-1", "provider": "onedrive" }] }
//
// `disks` is in display order. Counters only grow, so a disk id is never handed out twice:
// tokens are stored per disk id, and manifests of distributed files name disks by id.

const fs = require('fs');
const path = require('path');

const VERSION = 1;
const RETRY_DELAYS_MS = [20, 40, 80, 160, 320, 640];

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// "google-3" -> { provider: 'google', index: 3 }, or null if it is not a disk id we make.
function parseDiskId(id, providerIds) {
    const m = /^([a-z]+)-([1-9]\d{0,8})$/.exec(String(id || ''));
    if (!m || !providerIds.includes(m[1])) return null;
    return { provider: m[1], index: Number(m[2]) };
}

function validate(raw, providerIds) {
    if (!raw || typeof raw !== 'object') throw new Error('not a JSON object');
    if (raw.version !== VERSION) throw new Error(`unsupported version ${JSON.stringify(raw.version)}`);
    if (!Array.isArray(raw.disks)) throw new Error('"disks" is not a list');

    const seen = new Set();
    const disks = [];
    for (const d of raw.disks) {
        const parsed = parseDiskId(d && d.id, providerIds);
        if (!parsed || d.provider !== parsed.provider) throw new Error(`bad disk entry ${JSON.stringify(d)}`);
        if (seen.has(d.id)) throw new Error(`disk ${d.id} is listed twice`);
        seen.add(d.id);
        disks.push({ id: d.id, provider: parsed.provider });
    }

    const counters = {};
    const rawCounters = (raw.counters && typeof raw.counters === 'object') ? raw.counters : {};
    for (const pid of providerIds) {
        const v = rawCounters[pid] === undefined ? 0 : rawCounters[pid];
        if (!Number.isSafeInteger(v) || v < 0) throw new Error(`bad counter for ${pid}: ${JSON.stringify(v)}`);
        counters[pid] = v;
    }
    return { disks, counters };
}

// Windows: antivirus or the search indexer can hold the file for a moment.
function withRetry(fn) {
    for (let attempt = 0; ; attempt++) {
        try {
            return fn();
        } catch (e) {
            const transient = e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY');
            if (!transient || attempt >= RETRY_DELAYS_MS.length) throw e;
            sleepSync(RETRY_DELAYS_MS[attempt]);
        }
    }
}

// Writes a small file whole or not at all: temp file, fsync, rename over the old one.
function writeFileAtomicSync(filePath, body) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    try {
        const fd = fs.openSync(tmp, 'w');
        try {
            fs.writeFileSync(fd, body, 'utf8'); // loops until every byte is written
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        withRetry(() => fs.renameSync(tmp, filePath));
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* already gone */ }
        throw e;
    }
}

class DiskStore {
    constructor(filePath) {
        if (!filePath) throw new Error('DiskStore needs a file path');
        this.filePath = filePath;
        // Set when the file exists but could not be read: saving would then overwrite a list
        // we never saw (order, disconnected disks, id counters), so save() refuses.
        this.unreadable = null;
    }

    // Returns { state: { disks, counters } | null, problem: string | null }.
    // state is null when there is no usable file. A file that cannot be used is copied aside
    // first, so its content survives the next save.
    load(providerIds) {
        let text;
        try {
            text = withRetry(() => fs.readFileSync(this.filePath, 'utf8'));
        } catch (e) {
            if (e && e.code === 'ENOENT') return { state: null, problem: null };
            this.unreadable = `cannot read ${path.basename(this.filePath)}: ${e && e.message}`;
            return { state: null, problem: this.unreadable };
        }

        try {
            return { state: validate(JSON.parse(text.replace(/^\uFEFF/, '')), providerIds), problem: null };
        } catch (e) {
            const backup = `${this.filePath}.corrupt-${Date.now()}`;
            let kept = '';
            try {
                fs.copyFileSync(this.filePath, backup);
                kept = `, a copy was kept as ${path.basename(backup)}`;
            } catch { /* nothing more we can do */ }
            return { state: null, problem: `${path.basename(this.filePath)} is unusable (${e.message})${kept}` };
        }
    }

    // Writes the whole list atomically: temp file, fsync, rename over the old file.
    // Throws if save() would refuse; lets callers check before they change anything else.
    assertWritable() {
        if (this.unreadable) {
            const err = new Error(`DISK_LIST_UNREADABLE: the saved disk list could not be read at start-up (${this.unreadable}), so it is not overwritten. Restart Cloudly.`);
            err.code = 'DISK_LIST_UNREADABLE';
            throw err;
        }
    }

    save({ disks, counters }) {
        this.assertWritable();
        const body = JSON.stringify({
            version: VERSION,
            counters,
            disks: disks.map(d => ({ id: d.id, provider: d.provider }))
        }, null, 2);
        writeFileAtomicSync(this.filePath, body);
    }
}

module.exports = { DiskStore, parseDiskId, writeFileAtomicSync };
