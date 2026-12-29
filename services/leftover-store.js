'use strict';

// Distributed uploads that did not finish (CL-085), kept in <userData>/leftovers.json so that
// what they left in the clouds is found and removed later, also after Cloudly was closed or
// crashed in the middle of an upload:
//
//   { "version": 1,
//     "uploads": [{ "objectId": "…", "name": "movie.mkv", "failedAt": 1767000000000, "doneAt": null,
//                   "places": [{ "diskId": "google-1", "folderId": "root" }, …],
//                   "manifests": [{ "diskId": "google-1", "fileId": "…" }] }] }
//
// An upload is added before its first part goes up and taken out once it has succeeded or
// everything it made is gone. failedAt is set when it fails; doneAt (with its manifest copies)
// when it succeeded after failed tries, whose lost answers may have left copies (CL-081). Both
// stay null in the file of an upload that never ended (Cloudly was closed). Losing this file
// costs only the clean-up, never a user's file: a write that fails is logged, and the list goes
// on in memory.

const fs = require('fs');
const path = require('path');
const { writeFileAtomicSync } = require('./disk-store.js');

const VERSION = 1;

function validEntry(u) {
    return !!u && typeof u === 'object'
        && typeof u.objectId === 'string' && u.objectId.length > 0 && u.objectId.length <= 200
        && typeof u.name === 'string'
        && (u.failedAt === null || Number.isFinite(u.failedAt))
        && (u.doneAt === undefined || u.doneAt === null || Number.isFinite(u.doneAt))
        && (u.manifests === undefined || (Array.isArray(u.manifests) && u.manifests.length > 0
            && u.manifests.every(m => m && typeof m.diskId === 'string' && typeof m.fileId === 'string' && m.diskId && m.fileId)))
        && Array.isArray(u.places) && u.places.length > 0
        && u.places.every(p => p && typeof p.diskId === 'string' && typeof p.folderId === 'string' && p.diskId && p.folderId);
}

const copy = (u) => ({
    objectId: u.objectId,
    name: u.name,
    failedAt: u.failedAt,
    doneAt: u.doneAt === undefined ? null : u.doneAt,
    places: u.places.map(p => ({ diskId: p.diskId, folderId: p.folderId })),
    ...(u.manifests ? { manifests: u.manifests.map(m => ({ diskId: m.diskId, fileId: m.fileId })) } : {})
});

class LeftoverStore {
    // Without a file path the list lives in memory only.
    constructor(filePath = null) {
        this.filePath = filePath;
        this.uploads = this._load();
    }

    list() {
        return this.uploads.map(copy);
    }

    add(entry) {
        this.uploads = this.uploads.filter(u => u.objectId !== entry.objectId).concat([copy(entry)]);
        this._save();
    }

    update(objectId, patch) {
        const u = this.uploads.find(x => x.objectId === objectId);
        if (!u) return;
        Object.assign(u, copy({ ...u, ...patch }));
        if (u.places.length === 0) return this.remove(objectId);
        this._save();
    }

    remove(objectId) {
        const before = this.uploads.length;
        this.uploads = this.uploads.filter(u => u.objectId !== objectId);
        if (this.uploads.length !== before) this._save();
    }

    // A disk removed from Cloudly: what is left on it can no longer be reached. Returns the
    // names of the uploads that had something there.
    dropDisk(diskId) {
        const hit = this.uploads.filter(u => u.places.some(p => p.diskId === diskId));
        if (hit.length === 0) return [];
        for (const u of hit) u.places = u.places.filter(p => p.diskId !== diskId);
        this.uploads = this.uploads.filter(u => u.places.length > 0);
        this._save();
        return hit.map(u => u.name);
    }

    _load() {
        if (!this.filePath) return [];
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8').replace(/^﻿/, ''));
        } catch (e) {
            if (e && e.code === 'ENOENT') return [];
            const backup = `${this.filePath}.corrupt-${Date.now()}`;
            try { fs.copyFileSync(this.filePath, backup); } catch { /* nothing more we can do */ }
            console.warn('[leftovers]', `${path.basename(this.filePath)} is unusable (${e && e.message}); started over, a copy was kept as ${path.basename(backup)}`);
            return [];
        }
        if (!raw || raw.version !== VERSION || !Array.isArray(raw.uploads)) {
            console.warn('[leftovers]', `${path.basename(this.filePath)}: not a version ${VERSION} list, ignored`);
            return [];
        }
        const ok = raw.uploads.filter(validEntry);
        if (ok.length !== raw.uploads.length) console.warn('[leftovers]', `${raw.uploads.length - ok.length} bad entries ignored`);
        return ok.map(copy);
    }

    _save() {
        if (!this.filePath) return;
        try {
            writeFileAtomicSync(this.filePath, JSON.stringify({ version: VERSION, uploads: this.uploads }, null, 2));
        } catch (e) {
            console.warn('[leftovers]', `could not save ${path.basename(this.filePath)}: ${e && e.message}`);
        }
    }
}

module.exports = { LeftoverStore };
