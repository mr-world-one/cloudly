const { GoogleProvider } = require('../providers/google.provider.js');
const { OneDriveProvider } = require('../providers/onedrive.provider.js');
const { Readable } = require('stream');
const crypto = require('crypto');
const fs = require('fs');
const { toNodeReadable, createTransferWatchdog, DEFAULT_STALL_TIMEOUT_MS } = require('./stream-utils.js');
const names = require('./cloudly-names.js');

// The largest manifest that is read (CL-078). A part takes up to ~650 bytes of it (two copies,
// a long name), so 128 MiB holds a file of 5 TB (the most Drive takes) in parts of 32 MiB; a
// bigger file named like a manifest is not one, and is not downloaded to find that out.
const MANIFEST_MAX_BYTES = 128 * 1024 * 1024;
const { DiskStore, parseDiskId } = require('./disk-store.js');
const { assertItemId } = require('./ids.js');
const { uploadSizeMismatch } = require('./upload-request.js');
const { partialPathFor, replaceWith } = require('./safe-save.js');
const { LeftoverStore } = require('./leftover-store.js');

// The largest part of a distributed file; parts have never been larger.
const MAX_PART_BYTES = 32 * 1024 * 1024;

class VirtualFS {
    // diskStorePath: where the disk list is kept between launches (CL-006); without it the
    //   list lives in memory only. tokenStore: the TokenStore the disk adapters share; it is
    //   also used to find disks whose account has a saved token. leftoverStorePath: where
    //   unfinished distributed uploads are kept (CL-085); without it, in memory only.
    //   namedDiskIds: the ids of disks the user gave a name to; without a saved list they come
    //   back too (CL-118).
    constructor({ diskStorePath = null, tokenStore = null, leftoverStorePath = null, namedDiskIds = [] } = {}) {
        this.providers = [
            { id: 'google', name: 'Google Drive' },
            { id: 'onedrive', name: 'OneDrive' }
        ];

        this._counters = {};
        this.disks = [];

        // A download that delivers no data for this long is treated as a dead connection.
        this.stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS;

        // adapters are per-disk now: key is diskId (e.g. google-1), plus a fallback per provider
        // No prototype: a disk id such as '__proto__' or 'constructor' finds no adapter (CL-014).
        this.adapters = Object.create(null);

        // What failed or abandoned distributed uploads left in the clouds (CL-085).
        this.leftovers = new LeftoverStore(leftoverStorePath);
        this._activeUploads = new Set(); // objectIds of the uploads running now
        this._cleanupRun = null;
        this._cleanupAgain = false;
        this._cleanupTimer = null;
        this.cleanupCallTimeoutMs = 15 * 1000; // one delete
        this.cleanupListTimeoutMs = 2 * 60 * 1000; // one folder, all its pages
        this.rollbackBudgetMs = 20 * 1000; // a failed upload reports its error after this at most (+ one delete)
        this.leftoverSettleMs = 2 * 60 * 1000; // a request whose answer was lost may still make a file this long
        this.leftoverRetryMs = 10 * 60 * 1000;
        // Pauses between the tries of a part or manifest copy that failed (CL-081): 5 tries.
        this.partRetryDelaysMs = [2000, 10000, 30000, 60000];

        this.tokenStore = tokenStore;
        this.diskStore = diskStorePath ? new DiskStore(diskStorePath) : null;
        this.diskStoreProblem = null;
        this._namedDiskIds = Array.isArray(namedDiskIds) ? namedDiskIds : [];
        this._listRestored = false; // built without disks.json: saveRestoredList writes it (CL-118)
        this._restoreDisks();
    }

    // Nothing is written here: a second app instance builds a VirtualFS before it learns that it
    // has to quit. A list rebuilt without disks.json is written by saveRestoredList.
    _restoreDisks() {
        const providerIds = this.providers.map(p => p.id);

        let saved = null;
        if (this.diskStore) {
            const { state, problem } = this.diskStore.load(providerIds);
            saved = state;
            if (problem) {
                this.diskStoreProblem = problem;
                console.warn('[disks]', problem);
            }
        }

        // A disk whose account has a saved token comes back with the same id even if the list
        // does not have it: installs from before CL-006 never saved a list, and a failed save
        // must not cost a connected account. Distributed files refer to disks by this id.
        // (Removing a disk deletes its token first, so removed disks do not come back.)
        const disks = saved ? [...saved.disks] : [];
        const known = new Set(disks.map(d => d.id));
        const add = (d) => {
            if (known.has(d.id)) return;
            disks.push(d);
            known.add(d.id);
        };
        for (const d of this._diskIdsWithTokens(providerIds)) add(d);
        if (!saved) {
            // No list (an install from before CL-006): a disk the user named was a disk even if
            // its sign-in is gone; with tokens alone it would vanish once a cloud drops one
            // (CL-118). With a list, the list decides: a name may outlive a removed disk.
            for (const id of this._namedDiskIds) {
                const p = parseDiskId(id, providerIds);
                if (p) add({ id: `${p.provider}-${p.index}`, provider: p.provider });
            }
            const order = (d) => [providerIds.indexOf(d.provider), parseDiskId(d.id, providerIds).index];
            disks.sort((a, b) => order(a)[0] - order(b)[0] || order(a)[1] - order(b)[1]);
        }

        const counters = {};
        for (const pid of providerIds) {
            const used = disks.filter(d => d.provider === pid).map(d => parseDiskId(d.id, providerIds).index);
            counters[pid] = Math.max(saved ? saved.counters[pid] : 0, 0, ...used);
        }
        this._counters = counters;

        for (const d of disks) this._attachDisk(d.provider, d.id);

        // Very first launch: start with one Google disk.
        if (!saved && disks.length === 0) {
            this._counters.google = 1;
            this._attachDisk('google', 'google-1');
        }
        // A list file that is there but unusable is not overwritten here (CL-065).
        this._listRestored = !!this.diskStore && !saved && !this.diskStoreProblem;
    }

    // Writes the list rebuilt at start without disks.json, once this instance knows it is the
    // only one (CL-118). Until then the list existed only as token files: a disk whose sign-in a
    // cloud dropped was gone on the next start, and its id could be handed out again.
    saveRestoredList() {
        if (!this._listRestored) return false;
        this._listRestored = false;
        try {
            this._saveDisks(this.disks, this._counters);
            return true;
        } catch (e) {
            console.warn('[disks] the disk list was not saved:', e && e.message);
            return false;
        }
    }

    _diskIdsWithTokens(providerIds) {
        if (!this.tokenStore || typeof this.tokenStore.listAccountKeys !== 'function') return [];
        const out = [];
        for (const pid of providerIds) {
            const found = this.tokenStore.listAccountKeys(pid)
                .map(key => parseDiskId(key, providerIds))
                .filter(p => p && p.provider === pid)
                .sort((a, b) => a.index - b.index);
            for (const p of found) out.push({ id: `${pid}-${p.index}`, provider: pid });
        }
        return out;
    }

    _makeDisk(providerId, id) {
        const prov = this.providers.find(p => p.id === providerId);
        const { index } = parseDiskId(id, this.providers.map(p => p.id));
        return { id, name: `${prov.name} #${index}`, type: 'disk', provider: providerId };
    }

    // Create adapter instance bound to this diskId so tokens are per-account.
    _createAdapter(providerId, id) {
        let adapter = null;
        const options = { accountKey: id, tokenStore: this.tokenStore };
        if (providerId === 'google') adapter = new GoogleProvider(options);
        else if (providerId === 'onedrive') adapter = new OneDriveProvider(options);
        return adapter;
    }

    _attachDisk(providerId, id, position) {
        const disk = this._makeDisk(providerId, id);
        this.adapters[id] = this._createAdapter(providerId, id);
        if (typeof position === 'number' && position >= 0 && position <= this.disks.length) {
            this.disks.splice(position, 0, disk);
        } else {
            this.disks.push(disk);
        }
        return disk;
    }

    _saveDisks(disks, counters) {
        if (this.diskStore) this.diskStore.save({ disks, counters });
    }

    listDisks() {
        return this.disks.map(d => ({ ...d }));
    }

    getProviders() {
        return this.providers;
    }

    // The new list is saved before anything changes in memory: if saving fails, addDisk
    // throws and the disk does not exist.
    addDisk(providerId, position = undefined) {
        const prov = this.providers.find(p => p.id === providerId);
        if (!prov) return null;

        const index = (this._counters[providerId] || 0) + 1;
        const id = `${providerId}-${index}`;
        const counters = { ...this._counters, [providerId]: index };
        const disks = [...this.disks];
        const entry = this._makeDisk(providerId, id);
        if (typeof position === 'number' && position >= 0 && position <= disks.length) disks.splice(position, 0, entry);
        else disks.push(entry);

        this._saveDisks(disks, counters);
        this._counters = counters;
        this.adapters[id] = this._createAdapter(providerId, id);
        this.disks = disks;
        return { ...entry };
    }

    // Removing a disk disconnects its account (deletes the saved token). Otherwise the token
    // would bring the disk back on the next launch (CL-006). The token goes first: if that
    // fails, the disk stays as it was. (If only the save fails afterwards, the disk stays
    // listed but disconnected, and removing it again finishes the job.)
    async removeDisk(diskId) {
        const index = this.disks.findIndex(d => d.id === diskId);
        if (index === -1) return -1;
        if (this.diskStore) this.diskStore.assertWritable(); // do not disconnect for a removal that cannot be saved

        const adapter = this.adapters[diskId];
        if (adapter && typeof adapter.disconnect === 'function') await adapter.disconnect();

        const disks = this.disks.filter(d => d.id !== diskId);
        this._saveDisks(disks, this._counters);
        this.disks = disks;
        delete this.adapters[diskId];
        const lost = this.leftovers.dropDisk(diskId);
        if (lost.length) console.warn(`[vfs] ${diskId} was removed: what failed uploads left there (${lost.join(', ')}) can no longer be removed by Cloudly`);
        return index;
    }

    // The adapter of a disk for one operation. A disk no longer in Cloudly is DISK_NOT_FOUND,
    // not "not supported" (CL-064).
    _adapterFor(disk, method, what) {
        const adapter = this.adapters[disk];
        if (!adapter) throw Object.assign(new Error(`DISK_NOT_FOUND: the disk ${disk} is no longer in Cloudly`), { code: 'DISK_NOT_FOUND' });
        if (typeof adapter[method] !== 'function') throw new Error(`${what} is not supported for this provider`);
        return adapter;
    }

    // Item ids are checked here too, whatever their source (the page, a manifest): they go
    // into API URLs (CL-014, services/ids.js).
    async listFiles(disk, folderId = 'root', options = {}) {
        if (!disk) return { items: [], nextPageToken: null };
        assertItemId(folderId, 'folder id');
        const adapter = this.adapters[disk];

        if (adapter && typeof adapter.listFiles === 'function') {
            const res = await adapter.listFiles(folderId, options);
            // normalize
            if (Array.isArray(res)) {
                return { items: res, nextPageToken: null };
            }
            if (res && typeof res === 'object' && Array.isArray(res.items)) {
                return { items: res.items, nextPageToken: res.nextPageToken || null };
            }
            return { items: [], nextPageToken: null };
        }

        return { items: [], nextPageToken: null };
    }

    async listAllItems() {
        // The whole root of each disk, every page (CL-018), for the "All drives" view.
        const disks = this.listDisks();
        const results = await Promise.allSettled(
            disks.map(async (d) => {
                const items = await this._listAllChildren(d.id, 'root', Infinity);
                // Tag each item with its disk so actions (rename/download) can route correctly.
                return items.map(it => ({
                    ...it,
                    _diskId: d.id,
                    _diskName: d.name
                }));
            })
        );

        const merged = [];
        for (const r of results) {
            if (r.status === 'fulfilled' && Array.isArray(r.value)) merged.push(...r.value);
        }

        return { items: merged, nextPageToken: null };
    }

    async listFolderTree(disk, folderId, options = {}) {
        // Returns a flat list of files under folderId with relative path.
        // [{ id, name, relPath, mimeType, size, modifiedTime, isDistributed? }]
        // A distributed file is one entry under the name the user sees, its id that of its
        // manifest (isDistributed: true); its parts are not files of their own (CL-083).
        const maxItems = Number(options.maxItems || 5000);

        const rootName = (options.rootName || 'folder').toString();
        const out = [];

        const listAllChildren = async (currentFolderId) => {
            const all = [];
            let pageToken = null;

            while (true) {
                const res = await this.listFiles(disk, currentFolderId, { pageSize: 200, pageToken });
                const items = (res && res.items) ? res.items : [];
                all.push(...items);
                pageToken = res && res.nextPageToken ? res.nextPageToken : null;
                if (!pageToken) break;
                if (all.length >= maxItems) break;
            }

            return all;
        };

        const walk = async (currentFolderId, prefix) => {
            if (out.length >= maxItems) return;

            const items = await listAllChildren(currentFolderId);

            for (const it of items) {
                if (out.length >= maxItems) break;
                if (it.type === 'folder') {
                    await walk(it.id, pathJoin(prefix, it.name || 'folder'));
                } else if (it.type === 'file') {
                    if (names.isPartName(it.name)) continue;
                    const distributed = names.isManifestName(it.name);
                    const name = distributed ? names.displayNameFromManifestName(it.name) : it.name;
                    out.push({
                        id: it.id,
                        name,
                        mimeType: it.mimeType,
                        size: it.size,
                        modifiedTime: it.modifiedTime,
                        relPath: pathJoin(prefix, name || 'file'),
                        ...(distributed ? { isDistributed: true } : {})
                    });
                }
            }
        };

        await walk(folderId, rootName);
        return out;
    }

    // opts: { maxBytes } (see the providers' download)
    async download(disk, fileId, opts) {
        if (!disk) throw new Error('Missing disk');
        assertItemId(fileId, 'file id');
        const adapter = this._adapterFor(disk, 'download', 'Download');
        return opts ? await adapter.download(fileId, opts) : await adapter.download(fileId);
    }

    // { name, mimeType, size } of what downloadStream gives for the file, without its content.
    async downloadInfo(disk, fileId, { signal } = {}) {
        if (!disk) throw new Error('Missing disk');
        assertItemId(fileId, 'file id');
        const adapter = this.adapters[disk];
        if (adapter && typeof adapter.downloadInfo === 'function') return await adapter.downloadInfo(fileId, { signal });
        // An adapter without it: open the download and close it at once.
        const res = await this.downloadStream(disk, fileId, { signal });
        if (res && res.stream && typeof res.stream.destroy === 'function') res.stream.destroy();
        else if (res && res.stream && typeof res.stream.cancel === 'function') res.stream.cancel().catch(() => {});
        return { name: res.name, mimeType: res.mimeType, size: res.size };
    }

    async downloadStream(disk, fileId, { signal } = {}) {
        if (!disk) throw new Error('Missing disk');
        assertItemId(fileId, 'file id');
        const adapter = this.adapters[disk];

        if (adapter && typeof adapter.downloadStream === 'function') {
            return await adapter.downloadStream(fileId, { signal });
        }

        const dl = await this.download(disk, fileId);
        const buf = Buffer.from(dl.base64, 'base64');
        return {
            name: dl.name,
            mimeType: dl.mimeType,
            size: buf.length,
            stream: Readable.from(buf)
        };
    }

    async rename(disk, itemId, newName) {
        return this._rename(disk, itemId, checkNewName(newName));
    }

    async _rename(disk, itemId, name) {
        if (!disk) throw new Error('Missing disk');
        assertItemId(itemId);
        const adapter = this._adapterFor(disk, 'rename', 'Rename');
        return await adapter.rename(itemId, name);
    }

    // A distributed file is renamed by giving every copy of its manifest the new name; the tag
    // stays and nothing is uploaded (the name the user sees is the manifest's file name, CL-058).
    // The clicked copy goes first: if it fails, nothing was renamed. A copy that cannot be
    // renamed is reported in warnings and keeps working under its old name; renaming again
    // brings it in line, and delete finds copies by their tag whatever their name.
    async renameDistributed(disk, manifestFileId, newName) {
        const name = checkNewName(newName);
        const manifest = await this.loadManifestByFileId(disk, manifestFileId);
        if (!manifest.objectId) {
            throw Object.assign(new Error('MANIFEST_WITHOUT_ID: this distributed file has no objectId, so its copies on other disks cannot be found; it was not renamed.'), { code: 'MANIFEST_WITHOUT_ID' });
        }
        const target = names.manifestName(name, manifest.objectId);
        const { copies, warnings } = await this._manifestCopies(disk, manifestFileId, manifest);

        await this._rename(disk, manifestFileId, target);
        let renamed = 1;
        for (const c of copies) {
            try {
                if (c.name !== target) await this._rename(c.diskId, c.fileId, target);
                renamed++;
            } catch (e) {
                warnings.push(`${c.diskId}/${c.fileId}: this copy keeps its old name: ${errMessage(e)}`);
            }
        }
        if (warnings.length) console.warn('[vfs] renameDistributed warnings:', warnings);
        return { ok: true, name, renamed, warnings };
    }

    async providerStatus(providerId) {
        // providerId here is diskId in this app (e.g., google-1)
        const adapter = this.adapters[providerId];
        if (adapter && typeof adapter.status === 'function') {
            return await adapter.status();
        }
        return { connected: false, providerId };
    }

    // signal: Cancel of the upload that asks (CL-091).
    async getDiskQuota(disk, { signal } = {}) {
        if (!disk) throw new Error('Missing disk');
        const adapter = this.adapters[disk];
        if (!adapter || typeof adapter.getQuota !== 'function') {
            return { total: undefined, used: undefined, remaining: undefined };
        }
        return await adapter.getQuota({ signal });
    }

    // Free bytes on each disk for the parts of a distributed file. A plan without a limit has
    // no number: room for any part. A disk whose quota cannot be read (not connected, an
    // error) gets no part, and `error` says why (CL-074). fullDisks: their cloud has just
    // refused this file for lack of space (CL-021). -> [{ diskId, remaining, error? }]
    async spaceForParts(disks, fullDisks = [], signal) {
        return Promise.all(disks.map(async (diskId) => {
            if (fullDisks.includes(diskId)) return { diskId, remaining: 0 };
            try {
                const q = await this.getDiskQuota(diskId, { signal });
                return { diskId, remaining: q && typeof q.remaining === 'number' ? Math.max(0, q.remaining) : Number.MAX_SAFE_INTEGER };
            } catch (e) {
                return { diskId, remaining: 0, error: errMessage(e) };
            }
        }));
    }

    // conflictBehavior: what to do when the folder already has an item with this name.
    // 'rename' (default) keeps both, 'fail' rejects with code NAME_CONFLICT, 'replace'
    // overwrites. Google Drive allows duplicate names, so there a new file never touches
    // an existing one whatever the value.
    // onRetry({ waitMs }): the provider tries a request of the upload again (CL-080).
    // onProgress(bytes): bytes of the file sent so far, from a provider that sends it in pieces.
    async uploadStream(disk, { folderId = 'root', name, mimeType, size, stream, signal, conflictBehavior, onRetry, onProgress }) {
        if (!disk) throw new Error('Missing disk');
        assertItemId(folderId, 'folder id');
        const adapter = this._adapterFor(disk, 'uploadStream', 'Upload');
        // stallTimeoutMs: a connection that takes no data that long fails the request (CL-060)
        return await adapter.uploadStream({ folderId, name, mimeType, size, stream, signal, conflictBehavior, stallTimeoutMs: this.stallTimeoutMs, onRetry, onProgress });
    }

    // A new folder in parentId. If the name is taken, OneDrive picks a free one and Google
    // keeps both. -> { id, name, ... }
    async createFolder(disk, parentId, name) {
        if (!disk) throw new Error('Missing disk');
        assertItemId(parentId, 'folder id');
        const adapter = this._adapterFor(disk, 'createFolder', 'Creating folders');
        const res = await adapter.createFolder(parentId, name);
        assertItemId(res && res.id, 'new folder id');
        return res;
    }

    // Moves the item to the trash of its cloud, where the user can restore it (CL-008).
    // permanent: true erases it for good where the provider can (Google); use it only for
    // Cloudly's own leftovers that the user never saw, e.g. the parts of a failed upload.
    async deleteFile(disk, fileId, { permanent = false } = {}) {
        if (!disk) throw new Error('Missing disk');
        assertItemId(fileId, 'file id');
        const adapter = this._adapterFor(disk, 'deleteFile', 'Delete');
        return await adapter.deleteFile(fileId, { permanent });
    }

    async findDistributedManifestsInRoot(disk) {
        // manifest items in root, every page (CL-018)
        const items = await this._listAllChildren(disk, 'root');
        return items.filter(it => (it.type === 'file') && names.isManifestName(it.name));
    }

    // fullDisks: disks whose cloud has just refused this file for lack of space; they get no
    // part whatever their quota says (CL-021). targetFolderId: the folder of targetDiskId the
    // user uploaded into; its manifest copy goes there, everything else into the roots (CL-020).
    // signal: cancels the upload, also of a part that is on its way (CL-060).
    // onRetry({ part, waitMs, diskId }): a part (or, with part null, a manifest copy) failed and is
    // tried again on diskId in waitMs; once more with waitMs 0 when that try starts after a pause
    // (CL-081).
    // onProgress({ sent, total, part }): bytes of the parts' copies sent so far, as they go out, of
    // total (size x copies); part: the part on its way, from 1 (CL-102). A copy tried again
    // counts from its start again.
    async uploadDistributed({ disks, name, mimeType, size, createChunkStream, placementPlan, targetDiskId, targetFolderId = 'root', replicationFactor, fullDisks = [], signal, onRetry, onProgress }) {
        assertItemId(targetFolderId, 'folder id');

        const R = (typeof replicationFactor === 'number' && replicationFactor >= 1) ? Math.min(replicationFactor, 2) : 2;

        if (!Array.isArray(disks) || disks.length < (R === 1 ? 1 : 2)) {
            throw new Error(R === 1 ? 'DISTRIBUTED_UPLOAD_REQUIRES_1_DISK' : 'DISTRIBUTED_UPLOAD_REQUIRES_2_DISKS');
        }
        if (typeof size !== 'number' || size <= 0) {
            throw new Error('DISTRIBUTED_UPLOAD_REQUIRES_SIZE');
        }

        const objectId = crypto.randomUUID();

        const MAX_CHUNK = MAX_PART_BYTES;
        const MIN_CHUNK = 256 * 1024; 

        // Parts go only to disks whose free space could be read (CL-074). If those cannot hold
        // R copies, nothing is uploaded, and the disks that did not answer are named.
        const quotaEntries = await this.spaceForParts(disks, fullDisks, signal);
        if (signal && signal.aborted) throw signal.reason; // canceled while the disks were asked
        if (!roomFor(quotaEntries.map(q => q.remaining), size, R)) {
            const off = quotaEntries.filter(q => q.error);
            if (off.length) console.warn('[vfs] disks not available for a distributed upload:', off.map(q => `${q.diskId}: ${q.error}`).join('; '));
            throw Object.assign(new Error(`DISTRIBUTED_NO_ROOM: Not enough combined free space across disks for a ${R === 2 ? 'replicated' : 'distributed'} upload`
                + (off.length ? `; not available: ${off.map(q => q.diskId).join(', ')}` : '')), { code: 'DISTRIBUTED_NO_ROOM' });
        }

        const getQuota = (diskId) => quotaEntries.find(x => x.diskId === diskId);

        const chunks = [];
        const createdFiles = []; 

        const planMode = (placementPlan && placementPlan.mode === 'manual') ? 'manual' : 'auto';
        const primaryBudgets = (planMode === 'manual' && placementPlan && placementPlan.primaryBudgets && typeof placementPlan.primaryBudgets === 'object')
            ? { ...placementPlan.primaryBudgets }
            : null;

        const remainingPrimaryBudget = (diskId) => {
            if (planMode !== 'manual') return Number.MAX_SAFE_INTEGER;
            const v = primaryBudgets && Object.prototype.hasOwnProperty.call(primaryBudgets, diskId) ? Number(primaryBudgets[diskId]) : 0;
            return Number.isFinite(v) ? Math.max(0, v) : 0;
        };

        const consumePrimaryBudget = (diskId, bytes) => {
            if (planMode !== 'manual') return;
            if (!primaryBudgets) return;
            const cur = remainingPrimaryBudget(diskId);
            primaryBudgets[diskId] = Math.max(0, cur - bytes);
        };

        // === R=2 disk pickers (existing logic) ===
        const pickTwoDisksAuto = (needBytes) => {
            const sorted = [...quotaEntries].sort((a, b) => (b.remaining || 0) - (a.remaining || 0));
            const a = sorted[0];
            const b = sorted[1];
            if (!a || !b) throw new Error('DISTRIBUTED_UPLOAD_REQUIRES_2_DISKS');
            if ((a.remaining || 0) < needBytes || (b.remaining || 0) < needBytes) {
                throw new Error('Not enough space to place chunk replicas');
            }
            getQuota(a.diskId).remaining -= needBytes;
            getQuota(b.diskId).remaining -= needBytes;
            return [a.diskId, b.diskId];
        };

        const pickTwoDisksManual = (needBytes) => {
            const candidatesA = quotaEntries
                .map(q => ({ diskId: q.diskId, remaining: q.remaining || 0, budget: remainingPrimaryBudget(q.diskId) }))
                .filter(x => x.remaining >= needBytes && x.budget >= needBytes)
                .sort((x, y) => (y.budget - x.budget) || (y.remaining - x.remaining));

            const a = candidatesA[0];
            if (!a) {
                return pickTwoDisksAuto(needBytes);
            }

            const candidatesB = quotaEntries
                .filter(q => q.diskId !== a.diskId)
                .map(q => ({ diskId: q.diskId, remaining: q.remaining || 0 }))
                .filter(x => x.remaining >= needBytes)
                .sort((x, y) => (y.remaining - x.remaining));

            const b = candidatesB[0];
            if (!b) throw new Error('Not enough space to place chunk replicas');

            getQuota(a.diskId).remaining -= needBytes;
            getQuota(b.diskId).remaining -= needBytes;
            consumePrimaryBudget(a.diskId, needBytes);

            return [a.diskId, b.diskId];
        };

        const maxReplicatedChunkThatCanFitNow = () => {
            const sorted = [...quotaEntries].sort((a, b) => (b.remaining || 0) - (a.remaining || 0));
            const a = sorted[0];
            const b = sorted[1];
            if (!a || !b) return 0;
            return Math.max(0, Math.min(a.remaining || 0, b.remaining || 0));
        };

        // === R=1 disk pickers (new: single disk, no replica) ===
        const pickOneDiskAuto = (needBytes) => {
            const sorted = [...quotaEntries].sort((a, b) => (b.remaining || 0) - (a.remaining || 0));
            const a = sorted[0];
            if (!a) throw new Error('DISTRIBUTED_UPLOAD_REQUIRES_1_DISK');
            if ((a.remaining || 0) < needBytes) {
                throw new Error('Not enough space to place chunk');
            }
            getQuota(a.diskId).remaining -= needBytes;
            return [a.diskId];
        };

        const maxSingleChunkThatCanFitNow = () => {
            const sorted = [...quotaEntries].sort((a, b) => (b.remaining || 0) - (a.remaining || 0));
            const a = sorted[0];
            if (!a) return 0;
            return Math.max(0, a.remaining || 0);
        };

        // Uploads body as itemName and, when that fails, tries again after a pause (CL-081): the
        // part is in memory, so one lost connection no longer costs the whole file. nextDisk(e,
        // disk, failsHere) names the disk for the next try, or null to give up. A try after a
        // failed one replaces what that one may have made although its answer was lost: the name
        // is this upload's own. (Google keeps both; the clean-up removes the one not used.)
        let retried = false;
        let sentDone = 0; // bytes of the part copies that are up
        const tellSent = (part, inFlight) => {
            if (typeof onProgress === 'function') onProgress({ sent: sentDone + inFlight, total: size * R, part });
        };
        const putRetrying = async ({ diskId, folderId, itemName, body, mimeType, part, nextDisk }) => {
            let disk = diskId;
            let failsHere = 0;
            for (let attempt = 0; ; attempt++) {
                try {
                    const up = await this.uploadStream(disk, {
                        folderId, name: itemName, mimeType, size: body.length, stream: Readable.from(body), signal,
                        conflictBehavior: attempt === 0 ? 'fail' : 'replace',
                        // the provider's own tries within this one (CL-080)
                        onRetry: typeof onRetry === 'function' ? ({ waitMs }) => onRetry({ part, waitMs, diskId: disk }) : undefined,
                        // a part's bytes as they go out; a manifest copy is not counted (CL-102)
                        onProgress: part !== null ? (n) => tellSent(part, n) : undefined
                    });
                    return { diskId: disk, up };
                } catch (e) {
                    // Not after Cancel, not once the account behind the disk changed (the upload
                    // must not go on with another account), and not when the cloud refused the
                    // request itself: it would refuse it again (CL-090).
                    if ((signal && signal.aborted) || (e && (e.code === 'AUTH_CHANGED' || e.permanent)) || attempt >= this.partRetryDelaysMs.length) throw e;
                    // The provider spent its own tries on it for minutes already (CL-080): not
                    // once more on this disk, only on another one.
                    const spent = !!(e && e.exhausted);
                    failsHere = spent ? Math.max(failsHere + 1, 2) : failsHere + 1;
                    const next = nextDisk(e, disk, failsHere);
                    if (!next || (spent && next === disk)) throw e;
                    retried = true;
                    // A disk that can take no more (isDiskOut) is left at once; any other failure waits.
                    const waitMs = next !== disk && isDiskOut(e) ? 0 : this.partRetryDelaysMs[attempt];
                    console.warn(`[vfs] ${itemName} could not be uploaded to ${disk} (${errMessage(e)}); trying again${next !== disk ? ` on ${next}` : ''} in ${waitMs} ms`);
                    if (next !== disk) failsHere = 0;
                    disk = next;
                    if (typeof onRetry === 'function') onRetry({ part, waitMs, diskId: disk });
                    await pause(waitMs, signal);
                    if (waitMs > 0 && typeof onRetry === 'function') onRetry({ part, waitMs: 0, diskId: disk });
                }
            }
        };
        // Where a part goes after a failed try: the same disk again; another disk with room that
        // does not hold its other copy once this one is full, not connected, or failed twice in a
        // row; null when a full or unconnected disk has no stand-in.
        const movePart = (e, disk, failsHere, bytes, others) => {
            const out = isDiskOut(e);
            if (out) getQuota(disk).remaining = 0;
            if (!out && failsHere < 2) return disk;
            const other = quotaEntries
                .filter(q => q.diskId !== disk && !others.includes(q.diskId) && (q.remaining || 0) >= bytes)
                .sort((a, b) => (b.remaining || 0) - (a.remaining || 0))[0];
            if (!other) return out ? null : disk;
            if (!out) getQuota(disk).remaining += bytes;
            other.remaining -= bytes;
            return other.diskId;
        };

        // Recorded before the first part goes up, so that what this upload leaves behind if it
        // fails, or if Cloudly is closed in the middle, is found and removed later (CL-085).
        this.leftovers.add({ objectId, name, failedAt: null, places: uploadPlaces(disks, targetDiskId, targetFolderId) });
        this._activeUploads.add(objectId);
        try {
            let offset = 0;
            let idx = 0;

            while (offset < size) {
                const remainingBytes = size - offset;

                const fit = (R === 2) ? maxReplicatedChunkThatCanFitNow() : maxSingleChunkThatCanFitNow();
                if (fit <= 0) throw new Error('Not enough combined free space to continue distributed upload');

                let partSize = Math.min(MAX_CHUNK, remainingBytes, fit);

                if (partSize < MIN_CHUNK && remainingBytes > MIN_CHUNK) {
                    throw new Error('Not enough space to place minimum chunk' + (R === 2 ? ' replicas' : ''));
                }

                const tail = remainingBytes - partSize;
                if (tail > 0 && tail < MIN_CHUNK) {
                    const tryBigger = partSize + tail;
                    if (tryBigger <= fit && tryBigger <= MAX_CHUNK) {
                        partSize = tryBigger;
                    }
                }

                const start = offset;
                const end = Math.min(size - 1, start + partSize - 1);
                partSize = end - start + 1;

                if (signal && signal.aborted) throw signal.reason;
                const buf = await streamToBuffer(createChunkStream(start, end), partSize);
                const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

                // R=2: two copies on two disks; R=1: one copy.
                const picked = (R === 2)
                    ? (planMode === 'manual' ? pickTwoDisksManual(partSize) : pickTwoDisksAuto(partSize))
                    : pickOneDiskAuto(partSize);
                const replicas = [];
                for (let copy = 0; copy < picked.length; copy++) {
                    // Names are unique per object (CL-005); the two copies are never on one disk.
                    const others = [...replicas.map(r => r.diskId), ...picked.slice(copy + 1)];
                    const placed = await putRetrying({
                        diskId: picked[copy],
                        folderId: 'root',
                        itemName: copy === 0 ? names.partName(name, objectId, idx) : names.replicaName(name, objectId, idx),
                        body: buf,
                        mimeType: 'application/octet-stream',
                        part: idx + 1,
                        nextDisk: (e, disk, failsHere) => movePart(e, disk, failsHere, partSize, others)
                    });
                    createdFiles.push({ diskId: placed.diskId, fileId: placed.up.id, size: partSize });
                    sentDone += partSize;
                    tellSent(idx + 1, 0);
                    replicas.push({ diskId: placed.diskId, providerFileId: placed.up.id, name: placed.up.name });
                }
                chunks.push({ idx, start, end, size: partSize, sha256, replicas });

                offset = end + 1;
                idx++;
            }

            const manifest = {
                schema: 'cloudly.distributed.v1',
                objectId,
                filename: name,
                mimeType: mimeType || 'application/octet-stream',
                size,
                chunkSize: MAX_CHUNK,
                replicationFactor: R,
                // where the copy outside the roots is, so rename and delete find it (CL-020)
                ...(targetFolderId !== 'root' && disks.includes(targetDiskId) ? { homeFolder: { diskId: targetDiskId, folderId: targetFolderId } } : {}),
                chunks
            };

            const manifestName = names.manifestName(name, objectId);
            const manifestBody = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');

            // Only place manifest on disks that actually contain at least one chunk replica.
            // Variant A: also place manifest on targetDiskId (if provided) so the file is visible there.
            const usedDiskIds = new Set();
            for (const ch of chunks) {
                for (const r of (ch.replicas || [])) {
                    if (r && r.diskId) usedDiskIds.add(r.diskId);
                }
            }
            // A target disk without parts only shows the file. If it is full (CL-021) or not
            // connected (CL-074) the file is whole without that copy: it is then shown on its
            // other disks.
            const optionalDisk = targetDiskId && disks.includes(targetDiskId) && !usedDiskIds.has(targetDiskId) ? targetDiskId : null;
            if (optionalDisk) usedDiskIds.add(optionalDisk);

            const replicas = [];
            for (const d of [...usedDiskIds]) {
                let up;
                try {
                    // A manifest copy is what shows the file on its disk: it is tried there only.
                    ({ up } = await putRetrying({
                        diskId: d,
                        folderId: d === targetDiskId ? targetFolderId : 'root',
                        itemName: manifestName,
                        body: manifestBody,
                        mimeType: 'application/json',
                        part: null,
                        nextDisk: (e, disk) => (isDiskOut(e) ? null : disk)
                    }));
                } catch (e) {
                    if (d === optionalDisk && isDiskOut(e)) continue;
                    throw e;
                }
                createdFiles.push({ diskId: d, fileId: up.id, size: manifestBody.length, manifest: true });
                replicas.push({ diskId: d, manifestFileId: up.id });
            }
            // A cancel that came while the last manifest was being answered came too late: the
            // file is whole in the clouds and reported so, as for an upload to one disk (CL-060).
            if (retried) {
                // A try whose answer was lost may have left a copy that the manifest does not use
                // (CL-081): looked for, and removed, by the clean-up.
                this.leftovers.update(objectId, { doneAt: Date.now(), manifests: replicas.map(r => ({ diskId: r.diskId, fileId: r.manifestFileId })) });
                setTimeout(() => { this.cleanUpLeftovers().catch(() => { /* logged inside */ }); }, 0);
            } else {
                this.leftovers.remove(objectId);
            }

            return {
                ok: true,
                type: 'distributed',
                replicationFactor: R,
                manifest: { name: manifestName, objectId, replicas },
                chunks
            };
        } catch (e) {
            await this._rollBackUpload(objectId, createdFiles);
            throw e;
        } finally {
            this._activeUploads.delete(objectId);
        }
    }

    // Erases what a failed upload made, not into the user's trash (CL-085): manifests first, so
    // the clouds never show a file whose parts are gone, then the parts. Bounded, so the
    // failure is reported soon also with no network: a few deletes at a time, the whole at most
    // rollbackBudgetMs, and it stops once deletes keep failing. What is left is found by its
    // name and removed later by cleanUpLeftovers, which this starts.
    async _rollBackUpload(objectId, createdFiles) {
        // Before anything is deleted: an upload that failed is removed whole later, also if
        // Cloudly is closed during this.
        this.leftovers.update(objectId, { failedAt: Date.now() });
        const erase = this._eraser({ budgetMs: this.rollbackBudgetMs });
        const parts = createdFiles.filter(f => !f.manifest);
        let left = await erase(createdFiles.filter(f => f.manifest));
        // A manifest still there shows the file: its parts stay, so the file it shows stays whole.
        left = left.length ? left.concat(parts) : await erase(parts);
        if (left.length) {
            const bytes = left.reduce((sum, f) => sum + (f.size || 0), 0);
            const first = left.find(f => f.error);
            console.warn(`[vfs] a failed upload left ${left.length} of ${createdFiles.length} files (${bytes} bytes) in the clouds; they are removed later${first ? `. First error: ${errMessage(first.error)}` : ''}`);
        }
        // After the upload has ended (its finally), so the clean-up does not take it for a running one.
        setTimeout(() => { this.cleanUpLeftovers().catch(() => { /* logged inside */ }); }, 0);
    }

    // Deletes cloud items a few at a time, each given cleanupCallTimeoutMs; an item already gone
    // counts as deleted. Starts no new delete after budgetMs, or once ERASE_GIVE_UP deletes in a
    // row have failed (no network). -> erase(items): the items not deleted, with their errors.
    _eraser({ budgetMs = Infinity } = {}) {
        const started = Date.now();
        let failedInARow = 0;
        return async (items) => {
            const left = [];
            await mapWithConcurrency(items, ERASE_CONCURRENCY, async (f) => {
                if (failedInARow >= ERASE_GIVE_UP || Date.now() - started > budgetMs) {
                    left.push(f);
                    return;
                }
                try {
                    await withDeadline(this.deleteFile(f.diskId, f.fileId, { permanent: true }), this.cleanupCallTimeoutMs, `deleting ${f.diskId}/${f.fileId}`);
                    failedInARow = 0;
                } catch (e) {
                    if (isNotFoundError(e)) {
                        failedInARow = 0;
                        return;
                    }
                    failedInARow++;
                    left.push({ ...f, error: e });
                }
            });
            return left;
        };
    }

    // Finds and removes what failed or abandoned distributed uploads left in the clouds
    // (CL-085): the items whose name carries the upload's tag, in the places it wrote to. Runs at
    // start-up, after each failed upload, and every leftoverRetryMs while something is left.
    // One run at a time; a call during a run makes it go round once more.
    cleanUpLeftovers() {
        if (this._cleanupRun) {
            this._cleanupAgain = true;
            return this._cleanupRun;
        }
        this._cleanupRun = (async () => {
            do {
                this._cleanupAgain = false;
                for (const u of this.leftovers.list()) {
                    if (this._activeUploads.has(u.objectId)) continue;
                    try {
                        await this._cleanUpUpload(u);
                    } catch (e) {
                        console.warn(`[vfs] leftovers of ${u.name}: ${errMessage(e)}`);
                    }
                }
            } while (this._cleanupAgain);
        })().finally(() => {
            this._cleanupRun = null;
            this._scheduleCleanup();
        });
        return this._cleanupRun;
    }

    // The parts a finished file uses, read from a copy of its manifest: a Set of 'diskId|fileId'.
    // GONE: there is no such file (never finished, or deleted since); null: cannot tell now. An
    // upload that succeeded knows its manifest copies; for one that never ended they are the ones
    // found, and none found means it never got that far, if every place could be listed.
    async _partsInUse(u, found, allListed) {
        const copies = u.manifests || found.filter(f => f.manifest);
        if (copies.length === 0) return allListed ? GONE : null;
        let gone = 0;
        for (const c of copies) {
            try {
                const m = await withDeadline(this.loadManifestByFileId(c.diskId, c.fileId), this.cleanupListTimeoutMs, `reading ${c.diskId}/${c.fileId}`);
                if (m.objectId !== u.objectId || !Array.isArray(m.chunks)) continue;
                return new Set(m.chunks.flatMap(ch => (ch && Array.isArray(ch.replicas) ? ch.replicas : []).map(r => `${r.diskId}|${r.providerFileId}`)));
            } catch (e) {
                if (isNotFoundError(e)) gone++;
            }
        }
        return u.manifests && gone === copies.length ? GONE : null;
    }

    _scheduleCleanup() {
        if (this._cleanupTimer || !this.leftovers.list().some(u => !this._activeUploads.has(u.objectId))) return;
        this._cleanupTimer = setTimeout(() => {
            this._cleanupTimer = null;
            this.cleanUpLeftovers().catch(() => { /* logged inside */ });
        }, this.leftoverRetryMs);
        if (typeof this._cleanupTimer.unref === 'function') this._cleanupTimer.unref();
    }

    async _cleanUpUpload(u) {
        // What is there now, per disk. A disk counts only if every place on it could be listed.
        const diskIds = [...new Set(u.places.map(p => p.diskId))];
        const found = new Map();
        for (const diskId of diskIds) {
            if (!this.adapters[diskId]) continue;
            try {
                const items = [];
                for (const p of u.places.filter(x => x.diskId === diskId)) {
                    const listed = await withDeadline(this._listAllChildren(diskId, p.folderId), this.cleanupListTimeoutMs, `listing ${diskId}/${p.folderId}`);
                    for (const it of listed) {
                        if (!it || it.type !== 'file' || !names.isNameOfObject(it.name, u.objectId)) continue;
                        items.push({ diskId, folderId: p.folderId, fileId: it.id, size: it.size, manifest: names.isManifestName(it.name) });
                    }
                }
                found.set(diskId, items);
            } catch (e) {
                console.warn(`[vfs] leftovers of ${u.name}: ${diskId} could not be listed, it is tried again later: ${errMessage(e)}`);
            }
        }
        const all = [...found.values()].flat();

        // A failed upload goes whole. One that succeeded, or never ended (Cloudly was closed),
        // keeps what its manifest uses: what goes is copies left by tries whose answer was lost
        // (CL-081). With no manifest the file was never finished, or was deleted since: all goes.
        let doomed = all;
        if (u.failedAt === null) {
            const used = await this._partsInUse(u, all, found.size === diskIds.length);
            if (used === null) return; // decided later: its manifest could not be read now
            if (used !== GONE) {
                const shown = new Set();
                doomed = all.filter(f => {
                    if (!f.manifest) return !used.has(`${f.diskId}|${f.fileId}`);
                    if (u.manifests) return !u.manifests.some(m => m.diskId === f.diskId && m.fileId === f.fileId);
                    // never ended: one copy per place shows the file, others are copies of lost tries
                    const where = `${f.diskId}|${f.folderId}`;
                    if (!shown.has(where)) {
                        shown.add(where);
                        return false;
                    }
                    return true;
                });
            }
        }

        const erase = this._eraser();
        const parts = doomed.filter(f => !f.manifest);
        let left = await erase(doomed.filter(f => f.manifest));
        left = left.length ? left.concat(parts) : await erase(parts);
        if (doomed.length) console.log(`[vfs] leftovers of ${u.name}: ${doomed.length - left.length} of ${doomed.length} removed`);

        // A disk is done once it was listed and nothing found there is left. That counts only
        // leftoverSettleMs after the upload ended: a request whose answer was lost may still make
        // a file. (One that never ended did so in an earlier run.)
        const endedAt = u.failedAt !== null ? u.failedAt : u.doneAt;
        if (endedAt !== null && Date.now() - endedAt < this.leftoverSettleMs) return;
        const places = u.places.filter(p => !found.has(p.diskId) || left.some(f => f.diskId === p.diskId));
        if (places.length === 0) this.leftovers.remove(u.objectId);
        else if (places.length !== u.places.length) this.leftovers.update(u.objectId, { places });
    }

    // displayName: the name the user sees, from the manifest's file name. `filename` inside is
    // the name at upload; a rename does not touch the contents (CL-058).
    // A file bigger than MANIFEST_MAX_BYTES is not read: a file named like a manifest is not
    // necessarily one (CL-078). isCanceled: Cancel of the job that reads it.
    async loadManifestByFileId(disk, fileId, { isCanceled } = {}) {
        const notOne = (why) => Object.assign(new Error(`NOT_A_CLOUDLY_MANIFEST: ${why}`), { code: 'NOT_A_CLOUDLY_MANIFEST' });
        let dl;
        try {
            dl = await this._readSmallFile(disk, fileId, MANIFEST_MAX_BYTES, isCanceled);
        } catch (e) {
            if (e && e.code === 'FILE_TOO_BIG') throw notOne(e.message);
            throw e;
        }
        const { body } = dl;
        let json;
        try {
            json = JSON.parse(body.toString('utf8'));
        } catch {
            throw notOne('not JSON');
        }
        if (!json || json.schema !== 'cloudly.distributed.v1') {
            throw notOne('another schema');
        }
        json.displayName = names.isManifestName(dl.name) ? names.displayNameFromManifestName(dl.name) : json.filename;
        return json;
    }

    // The whole content of a small file such as a manifest. -> { name, body }. Read as a stream
    // under a watchdog (CL-105): a connection that gives no data for stallTimeoutMs fails it,
    // as a part does, instead of holding an open, a save or a delete for ever. A file over
    // maxBytes is FILE_TOO_BIG: from the size its cloud states, before the content is asked for.
    async _readSmallFile(disk, fileId, maxBytes, isCanceled) {
        const tooBig = (what) => Object.assign(new Error(`FILE_TOO_BIG: ${what} bytes, more than ${maxBytes}`), { code: 'FILE_TOO_BIG' });
        const wd = createTransferWatchdog({ isCanceled, stallTimeoutMs: this.stallTimeoutMs, label: 'reading a manifest' });
        wd.arm();
        let stream = null;
        try {
            const info = await this.downloadInfo(disk, fileId, { signal: wd.signal });
            if (info && Number.isFinite(info.size) && info.size > maxBytes) throw tooBig(info.size);
            wd.touch();
            const res = await this.downloadStream(disk, fileId, { signal: wd.signal });
            if (!res || !res.stream) throw new Error('Missing stream');
            stream = wd.attach(toNodeReadable(res.stream));
            const chunks = [];
            let total = 0;
            for await (const chunk of stream) {
                wd.touch();
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                total += buf.length;
                if (total > maxBytes) throw tooBig(`over ${total}`);
                chunks.push(buf);
            }
            if (wd.reason) throw wd.reason;
            return { name: res.name, body: Buffer.concat(chunks, total) };
        } catch (e) {
            throw wd.reason || e;
        } finally {
            if (stream && !stream.destroyed) stream.destroy();
            wd.dispose();
        }
    }

    // The other copies of a distributed file's manifest, in the root of every disk and in the
    // folder it was uploaded into (homeFolder, CL-020): manifests with the same objectId whose
    // name carries the file's tag (any name: a rename may have reached only some copies) or,
    // in the scheme from before CL-005, the same name.
    // -> { copies: [{ diskId, fileId, name }], warnings }
    async _manifestCopies(disk, manifestFileId, manifest) {
        const tag = names.objectTag(manifest.objectId);
        const legacyNames = new Set([manifest.filename, manifest.displayName].filter(Boolean).map(names.legacyManifestName));
        const copies = [];
        const warnings = [];
        const disks = this.listDisks().map(x => x.id);
        const places = disks.map(d => ({ diskId: d, folderId: 'root' }));
        const home = manifest.homeFolder; // from the cloud: used only if its disk is added here
        if (home && disks.includes(home.diskId) && typeof home.folderId === 'string' && home.folderId !== 'root') {
            places.push({ diskId: home.diskId, folderId: home.folderId });
        }
        for (const { diskId: d, folderId } of places) {
            let items;
            try {
                items = await this._listAllChildren(d, folderId);
            } catch (e) {
                warnings.push(`${d}/${folderId}: could not list it to find manifest copies: ${errMessage(e)}`);
                continue;
            }
            for (const it of items) {
                if (!it || it.type !== 'file' || (d === disk && it.id === manifestFileId)) continue;
                if (names.manifestTagOf(it.name) !== tag && !legacyNames.has(it.name)) continue;
                try {
                    const other = await this.loadManifestByFileId(d, it.id);
                    if (other.objectId === manifest.objectId) copies.push({ diskId: d, fileId: it.id, name: it.name });
                } catch (e) {
                    warnings.push(`${d}/${it.id}: kept, could not verify it: ${errMessage(e)}`);
                }
            }
        }
        return { copies, warnings };
    }

    // onChunk(ch): chunk ch is fetched next. onProgress(bytes): bytes of the file in place so far,
    // as they come; it never goes back, also when a bad replica is fetched again (CL-110).
    async reconstructDistributedToFile(manifest, outPath, { onChunk, onProgress, isCanceled } = {}) {
        // Guarantees: outPath is only created/replaced after every chunk was verified
        // (exact size + sha256); on any failure or cancel nothing is left behind and an
        // existing file at outPath stays untouched.
        // Each chunk is written at its absolute offset of a temp file, so bytes written by a
        // replica that later turns out bad (hash mismatch, dropped connection) are fully
        // overwritten by the next replica.
        const chunks = validateManifestLayout(manifest);
        const shouldCancel = typeof isCanceled === 'function' ? isCanceled : () => false;
        const tmpPath = partialPathFor(outPath);

        const fh = await fs.promises.open(tmpPath, 'wx');
        let fhClosed = false;
        const tell = progressTeller(onProgress);
        try {
            let finished = 0; // bytes of the chunks in place
            for (const ch of chunks) {
                if (shouldCancel()) throw new Error('CANCELED');
                if (onChunk) onChunk(ch);
                await this._fetchChunk(ch, shouldCancel, async (buf, at) => {
                    await writeAt(fh, buf, ch.start + at);
                    tell(finished + at + buf.length);
                });
                finished += ch.size;
                tell(finished);
            }

            const st = await fh.stat();
            if (st.size !== manifest.size) {
                throw new Error(`RECONSTRUCT_SIZE_MISMATCH: expected ${manifest.size} bytes, got ${st.size}`);
            }

            await fh.close();
            fhClosed = true;
            await replaceWith(tmpPath, outPath);
            return true;
        } catch (e) {
            if (!fhClosed) {
                try { await fh.close(); } catch { /* ignore */ }
            }
            try { await fs.promises.rm(tmpPath, { force: true }); } catch { /* ignore */ }
            throw e;
        }
    }

    // The bytes of a distributed file in order, one verified chunk at a time, for a consumer that
    // takes a stream, such as a ZIP entry (CL-083). A chunk is held in memory until its size and
    // hash are checked, so no bad byte is ever given out; a part is at most MAX_PART_BYTES.
    // onProgress(bytes): bytes of the file downloaded so far, as they come (CL-110), as in
    // reconstructDistributedToFile.
    async *distributedChunks(manifest, { isCanceled, onProgress } = {}) {
        const chunks = validateManifestLayout(manifest);
        const big = chunks.find(ch => ch.size > MAX_PART_BYTES);
        if (big) throw new Error(`MANIFEST_INVALID: chunk ${big.idx} is larger than ${MAX_PART_BYTES} bytes`);
        const shouldCancel = typeof isCanceled === 'function' ? isCanceled : () => false;
        const tell = progressTeller(onProgress);
        let finished = 0;
        for (const ch of chunks) {
            if (shouldCancel()) throw new Error('CANCELED');
            const out = Buffer.allocUnsafe(ch.size);
            await this._fetchChunk(ch, shouldCancel, (buf, at) => {
                buf.copy(out, at);
                tell(finished + at + buf.length);
            });
            finished += ch.size;
            tell(finished);
            yield out;
        }
    }

    // Gets chunk `ch` from the first of its replicas that gives it whole: write(buf, at) puts
    // bytes at offset `at` of the chunk, and a replica that turns out bad midway is overwritten
    // by the next one in full. Throws CHUNK_MISSING if none does.
    async _fetchChunk(ch, shouldCancel, write) {
        const failures = [];
        for (const r of ch.replicas) {
            if (!r || !r.diskId || !r.providerFileId) continue;
            try {
                await this._fetchChunkReplica(ch, r, shouldCancel, write);
                return;
            } catch (e) {
                // Cancel and local disk errors (e.g. ENOSPC) are not the replica's fault:
                // trying the next replica would only download the same bytes again.
                if (e && (e.message === 'CANCELED' || e.code === 'LOCAL_WRITE_FAILED')) throw e;
                failures.push(`${r.diskId}: ${e && e.message ? e.message : e}`);
            }
        }
        throw new Error(`CHUNK_MISSING: Chunk ${ch.idx + 1} could not be downloaded. It may have been deleted from the cloud. Details: ${failures.join('; ')}`);
    }

    async _fetchChunkReplica(ch, replica, shouldCancel, write) {
        // Downloads one replica of a chunk and hands its bytes to write(); throws unless the
        // replica has exactly ch.size bytes and (when recorded) the expected sha256.
        // The watchdog makes cancel prompt and turns a dead connection (no data for
        // stallTimeoutMs, including while waiting for response headers) into an error, so
        // the next replica is tried instead of waiting forever.
        const wd = createTransferWatchdog({
            isCanceled: shouldCancel,
            stallTimeoutMs: this.stallTimeoutMs,
            label: `chunk ${ch.idx + 1}`
        });
        wd.arm();

        const hasher = crypto.createHash('sha256');
        let received = 0;
        let stream = null;
        try {
            const res = await this.downloadStream(replica.diskId, replica.providerFileId, { signal: wd.signal });
            stream = wd.attach(toNodeReadable(res && res.stream));
            if (wd.reason) throw wd.reason;

            if (res && typeof res.size === 'number' && res.size !== ch.size) {
                throw new Error(`CHUNK_SIZE_MISMATCH idx=${ch.idx}: replica has ${res.size} bytes, expected ${ch.size}`);
            }

            for await (const piece of stream) {
                wd.touch();
                if (shouldCancel()) throw new Error('CANCELED');

                const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength);
                if (received + buf.length > ch.size) {
                    throw new Error(`CHUNK_SIZE_MISMATCH idx=${ch.idx}: replica is larger than ${ch.size} bytes`);
                }

                hasher.update(buf);
                await write(buf, received);
                wd.touch();
                received += buf.length;
            }
        } catch (e) {
            // An abort surfaces as a provider-specific AbortError; report the real reason.
            throw (wd.reason && e && e.code !== 'LOCAL_WRITE_FAILED') ? wd.reason : e;
        } finally {
            wd.dispose(); // also releases the HTTP request if we stopped early
            if (stream && typeof stream.destroy === 'function' && !stream.destroyed) stream.destroy();
        }

        if (received !== ch.size) {
            throw new Error(`CHUNK_SIZE_MISMATCH idx=${ch.idx}: got ${received} of ${ch.size} bytes`);
        }
        if (ch.sha256 && hasher.digest('hex') !== String(ch.sha256).toLowerCase()) {
            throw new Error(`CHUNK_HASH_MISMATCH idx=${ch.idx}`);
        }
    }

    async deleteItem(disk, itemId) {
        // A regular file or folder, deleted by the user: it goes to the trash of its cloud.
        return await this.deleteFile(disk, itemId);
    }

    async deleteDistributedByManifestFileId(disk, manifestFileId) {
        // Deletes exactly one distributed object: the parts listed in the clicked manifest and
        // the copies of that manifest. A same-name manifest on another disk is treated as a
        // copy only if it has the same objectId (two different files can share a name).
        // Parts are deleted first; if any part cannot be deleted, all manifests are kept so
        // the file stays visible and the user can retry (otherwise the remaining parts would
        // become invisible orphans). A part or manifest that is already gone counts as deleted.
        // Everything goes to the trash of its cloud (CL-008): restoring the parts and the
        // manifests from the trash brings the file back.
        const manifest = await this.loadManifestByFileId(disk, manifestFileId);
        const objectId = manifest.objectId || null;

        const partTargets = uniqueTargets(
            (manifest.chunks || []).flatMap(ch => (ch && Array.isArray(ch.replicas) ? ch.replicas : []))
                .filter(r => r && r.diskId && r.providerFileId)
                .map(r => ({ diskId: r.diskId, fileId: r.providerFileId }))
        );

        // Fail before deleting anything if some parts live on disks that are not added.
        const missingDisks = [...new Set(partTargets.map(t => t.diskId))].filter(d => !this.adapters[d]);
        if (missingDisks.length > 0) {
            const err = new Error(`DISTRIBUTED_DELETE_DISK_MISSING: parts of this file are stored on disks that are not added in Cloudly: ${missingDisks.join(', ')}. Nothing was deleted.`);
            err.code = 'DISTRIBUTED_DELETE_DISK_MISSING';
            throw err;
        }

        const warnings = [];
        const manifestTargets = [{ diskId: disk, fileId: manifestFileId }];
        if (objectId) {
            const found = await this._manifestCopies(disk, manifestFileId, manifest);
            manifestTargets.push(...found.copies.map(c => ({ diskId: c.diskId, fileId: c.fileId })));
            warnings.push(...found.warnings);
        } else {
            warnings.push(`${disk}/${manifestFileId}: the manifest has no objectId, so copies on other disks cannot be told apart from other files; they were kept`);
        }

        const partResults = await mapWithConcurrency(partTargets, 4, t => this.deleteFile(t.diskId, t.fileId));
        const failedParts = partTargets
            .map((t, i) => ({ ...t, reason: partResults[i] }))
            .filter(x => x.reason && !isNotFoundError(x.reason));

        if (failedParts.length > 0) {
            const err = new Error(`DISTRIBUTED_DELETE_INCOMPLETE: ${failedParts.length} of ${partTargets.length} parts could not be deleted, the file was kept so the delete can be retried. First error: ${errMessage(failedParts[0].reason)}`);
            err.code = 'DISTRIBUTED_DELETE_INCOMPLETE';
            throw err;
        }

        const uniqManifests = uniqueTargets(manifestTargets);
        const manifestResults = await mapWithConcurrency(uniqManifests, 4, t => this.deleteFile(t.diskId, t.fileId));
        const failedManifests = uniqManifests
            .map((t, i) => ({ ...t, reason: manifestResults[i] }))
            .filter(x => x.reason && !isNotFoundError(x.reason));

        if (failedManifests.some(x => x.diskId === disk && x.fileId === manifestFileId)) {
            const err = new Error(`DISTRIBUTED_DELETE_INCOMPLETE: the parts were deleted but the manifest could not be: ${errMessage(failedManifests[0].reason)}`);
            err.code = 'DISTRIBUTED_DELETE_INCOMPLETE';
            throw err;
        }
        for (const x of failedManifests) {
            warnings.push(`${x.diskId}/${x.fileId}: manifest copy could not be deleted: ${errMessage(x.reason)}`);
        }
        if (warnings.length) console.warn('[vfs] deleteDistributed warnings:', warnings);

        return {
            ok: true,
            deletedParts: partTargets.length,
            deletedManifests: uniqManifests.length - failedManifests.length,
            warnings
        };
    }

    async _listAllChildren(disk, folderId, maxItems = 100000) {
        const all = [];
        let pageToken = null;
        do {
            const res = await this.listFiles(disk, folderId, { pageSize: 200, pageToken });
            all.push(...((res && res.items) || []));
            pageToken = res && res.nextPageToken ? res.nextPageToken : null;
        } while (pageToken && all.length < maxItems);
        return all;
    }

    async listAllFilesRecursive(disk, options = {}) {
        // Returns flat list of files across all folders starting from root.
        // NOTE: bounded by maxItems to avoid runaway API usage.
        const maxItems = Number(options.maxItems || 5000);
        const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : (() => false);
        const onCount = typeof options.onCount === 'function' ? options.onCount : (() => {});

        const out = [];

        const throwIfCanceled = () => {
            if (shouldCancel()) throw new Error('CANCELED');
        };

        const listAllChildren = async (folderId) => {
            const all = [];
            let pageToken = null;
            while (true) {
                throwIfCanceled();
                const res = await this.listFiles(disk, folderId, { pageSize: 200, pageToken });
                const items = (res && res.items) ? res.items : [];
                all.push(...items);
                pageToken = res && res.nextPageToken ? res.nextPageToken : null;
                if (!pageToken) break;
                if (all.length >= maxItems) break;
            }
            return all;
        };

        const walk = async (folderId, prefix) => {
            throwIfCanceled();
            if (out.length >= maxItems) return;
            const items = await listAllChildren(folderId);

            for (const it of items) {
                throwIfCanceled();
                if (out.length >= maxItems) break;
                if (it.type === 'folder') {
                    await walk(it.id, pathJoin(prefix, it.name || 'folder'));
                } else if (it.type === 'file') {
                    out.push({
                        ...it,
                        _diskId: disk,
                        _path: pathJoin(prefix, it.name || 'file')
                    });
                    if (out.length % 50 === 0) {
                        try { onCount(out.length); } catch { /* ignore */ }
                    }
                }
            }
        };

        await walk('root', 'Root');
        try { onCount(out.length); } catch { /* ignore */ }
        return out;
    }

    _isInternalCloudlyName(name) {
        return names.isInternalName(name);
    }

    // The watchdog makes Cancel prompt, also in the middle of a big file, and fails a dead
    // connection (no data for stallTimeoutMs) instead of hanging the search (CL-086).
    async _sha256OfRemoteFile(disk, fileId, isCanceled) {
        const wd = createTransferWatchdog({ isCanceled, stallTimeoutMs: this.stallTimeoutMs, label: 'hash' });
        wd.arm();
        try {
            const res = await this.downloadStream(disk, fileId, { signal: wd.signal });
            if (!res || !res.stream) throw new Error('Missing stream');
            const stream = wd.attach(toNodeReadable(res.stream));
            const hasher = crypto.createHash('sha256');
            for await (const chunk of stream) {
                wd.touch();
                hasher.update(chunk);
            }
            if (wd.reason) throw wd.reason;
            return hasher.digest('hex');
        } catch (e) {
            throw wd.reason || e;
        } finally {
            wd.dispose();
        }
    }

    async findDuplicatesAllDisks(options = {}, runtime = {}) {
        // options:
        // - mode: 'quick' | 'deep'
        // - maxItemsPerDisk: number (default 5000)
        // runtime:
        // - isCanceled(): boolean
        // - onProgress(payload)

        const mode = (options.mode || 'quick').toString();
        const maxItemsPerDisk = Number(options.maxItemsPerDisk || 5000);

        const isCanceled = typeof runtime.isCanceled === 'function' ? runtime.isCanceled : (() => false);
        const onProgress = typeof runtime.onProgress === 'function' ? runtime.onProgress : (() => {});

        const throwIfCanceled = () => {
            if (isCanceled()) throw new Error('CANCELED');
        };

        throwIfCanceled();

        const diskIds = this.listDisks().map(d => d.id);

        let totalFilesSeen = 0;
        onProgress({ label: 'I18N:scan.scanningFiles', fileIndex: 0, totalFiles: 1 });

        const allFiles = [];

        // List per disk sequentially so we can honor cancellation.
        for (let i = 0; i < diskIds.length; i++) {
            throwIfCanceled();
            const d = diskIds[i];

            // Show coarse progress by disk, but keep progress bar meaningful by using growing counts.
            onProgress({
                label: `I18N:scan.scanningFilesN/${i + 1}/${diskIds.length}`,
                fileIndex: Math.max(1, totalFilesSeen),
                totalFiles: Math.max(1, totalFilesSeen + 1)
            });

            try {
                const list = await this.listAllFilesRecursive(d, {
                    maxItems: maxItemsPerDisk,
                    shouldCancel: isCanceled,
                    onCount: (count) => {
                        // Update UI with number of files discovered so far.
                        // Use fileIndex/totalFiles as a moving target to avoid 100% jumps.
                        totalFilesSeen = allFiles.length + count;
                        onProgress({
                            label: `I18N:scan.scanningFilesN/${i + 1}/${diskIds.length}`,
                            fileIndex: totalFilesSeen,
                            totalFiles: Math.max(totalFilesSeen + 1, 2)
                        });
                    }
                });

                for (const f of (list || [])) {
                    if (!f || f.type !== 'file') continue;
                    if (this._isInternalCloudlyName(f.name)) continue;
                    allFiles.push(f);
                }
                totalFilesSeen = allFiles.length;
                onProgress({
                    label: `I18N:scan.scanningFilesN/${i + 1}/${diskIds.length}`,
                    fileIndex: totalFilesSeen,
                    totalFiles: Math.max(totalFilesSeen + 1, 2)
                });
            } catch (e) {
                if (String(e.message || e).includes('CANCELED')) throw e;
                // ignore disk errors during scan
            }
        }

        throwIfCanceled();

        onProgress({ label: 'I18N:scan.findingCandidates', fileIndex: 0, totalFiles: 1 });

        const groupByNameSize = new Map();
        for (const f of allFiles) {
            throwIfCanceled();
            const sizeKey = (typeof f.size === 'number' ? String(f.size) : 'na');
            const key = `${(f.name || '').toString().toLowerCase()}|${sizeKey}`;
            if (!groupByNameSize.has(key)) groupByNameSize.set(key, []);
            groupByNameSize.get(key).push(f);
        }

        const candidates = [...groupByNameSize.entries()]
            .filter(([, arr]) => Array.isArray(arr) && arr.length > 1)
            .map(([key, arr]) => ({ key, items: arr }));

        if (mode !== 'deep') {
            return {
                mode: 'quick',
                groups: candidates.map(g => ({
                    key: g.key,
                    name: g.items[0] ? g.items[0].name : '',
                    size: g.items[0] ? g.items[0].size : undefined,
                    items: g.items.map(it => ({
                        diskId: it._diskId,
                        fileId: it.id,
                        name: it.name,
                        size: it.size,
                        modifiedTime: it.modifiedTime,
                        webViewLink: it.webViewLink,
                        path: it._path
                    }))
                }))
            };
        }

        // Deep mode: compute sha256 for each candidate file and regroup by hash.
        const totalToHash = candidates.reduce((a, g) => a + (g.items ? g.items.length : 0), 0);
        let hashed = 0;

        const hashGroups = new Map();
        for (const g of candidates) {
            for (const it of (g.items || [])) {
                throwIfCanceled();
                const diskId = it._diskId;
                const fileId = it.id;

                hashed++;
                onProgress({
                    label: `I18N:scan.hashing/${it.name || 'file'}`,
                    fileIndex: hashed,
                    totalFiles: Math.max(1, totalToHash)
                });

                try {
                    const sha256 = await this._sha256OfRemoteFile(diskId, fileId, isCanceled);
                    const hk = `${sha256}|${g.key}`;
                    if (!hashGroups.has(hk)) hashGroups.set(hk, { sha256, name: it.name, size: it.size, items: [] });
                    hashGroups.get(hk).items.push({
                        diskId,
                        fileId,
                        name: it.name,
                        size: it.size,
                        modifiedTime: it.modifiedTime,
                        webViewLink: it.webViewLink,
                        path: it._path
                    });
                } catch {
                    // A file that cannot be read is left out of the deep results; Cancel ends the search.
                    throwIfCanceled();
                }
            }
        }

        const groups = [...hashGroups.values()].filter(g => g.items.length > 1);
        return { mode: 'deep', groups };
    }
}

// Exactly `expectedBytes`, or UPLOAD_SIZE_MISMATCH: a part read short (the local file got shorter
// while it was uploaded) would otherwise be stored short, and the file could not be restored
// although it was reported uploaded (CL-082).
async function streamToBuffer(stream, expectedBytes) {
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(buf);
        total += buf.length;
        if (total > expectedBytes) throw uploadSizeMismatch(total, expectedBytes);
    }
    if (total !== expectedBytes) throw uploadSizeMismatch(total, expectedBytes);
    return Buffer.concat(chunks, total);
}

function errMessage(e) {
    return e && e.message ? e.message : String(e);
}

// onProgress(bytes) of a restore, told only when the count grows: a replica that fails midway is
// fetched again from its start, and the bar waits until it is past where the bad one got.
function progressTeller(onProgress) {
    let told = 0;
    return (bytes) => {
        if (typeof onProgress !== 'function' || bytes <= told) return;
        told = bytes;
        onProgress(bytes);
    };
}

// Writes all of buf at `position` of an open file. A failure is the local disk's (e.g. ENOSPC),
// not the replica's: LOCAL_WRITE_FAILED.
async function writeAt(fh, buf, position) {
    let off = 0;
    while (off < buf.length) {
        let bytesWritten;
        try {
            ({ bytesWritten } = await fh.write(buf, off, buf.length - off, position + off));
        } catch (e) {
            const err = new Error(`LOCAL_WRITE_FAILED: ${e && e.message ? e.message : e}`);
            err.code = 'LOCAL_WRITE_FAILED';
            err.cause = e;
            throw err;
        }
        off += bytesWritten;
    }
}

// Whether `copies` copies of a file fit on disks with these free bytes. The copies of a part
// are on different disks, so a disk holds at most one copy of each byte: min(free, size).
function roomFor(free, size, copies) {
    return free.reduce((sum, bytes) => sum + Math.min(bytes, size), 0) >= copies * size;
}

// "Already gone", decided by HTTP status only: gaxios (Google) sets status 404, the OneDrive
// provider formats errors as "Graph <operation> failed: <status> <body>". Free-text matching
// is deliberately avoided: e.g. "AADSTS700016: Application ... was not found" is an auth
// error, and treating it as "deleted" would drop manifests while the parts still exist.
function isNotFoundError(e) {
    if (!e) return false;
    const status = e.status ?? (e.response && e.response.status) ?? e.code;
    if (Number(status) === 404) return true;
    return /^Graph [A-Za-z ]+ failed: 404\b/.test(errMessage(e));
}

function uniqueTargets(targets) {
    const seen = new Map();
    for (const t of targets) {
        const k = `${t.diskId}:${t.fileId}`;
        if (!seen.has(k)) seen.set(k, t);
    }
    return [...seen.values()];
}

// Where a distributed upload writes (CL-085): parts and manifests in the root of its disks, and
// the manifest of the target disk in the folder it was uploaded into.
function uploadPlaces(disks, targetDiskId, targetFolderId) {
    const places = [...new Set(disks)].map(diskId => ({ diskId, folderId: 'root' }));
    if (targetFolderId !== 'root' && disks.includes(targetDiskId)) places.push({ diskId: targetDiskId, folderId: targetFolderId });
    return places;
}

const ERASE_CONCURRENCY = 4;
const ERASE_GIVE_UP = 4;
const GONE = Symbol('gone');

// A disk an upload can no longer use for its parts: full, not connected, refusing writes, or
// no longer added.
function isDiskOut(e) {
    return !!e && (['NOT_ENOUGH_SPACE', 'NOT_CONNECTED', 'INSUFFICIENT_PERMISSIONS', 'DISK_NOT_FOUND'].includes(e.code) || /^Upload is not supported for this provider/.test(errMessage(e)));
}

// Waits ms, or until the signal aborts: then throws its reason.
function pause(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) return reject(signal.reason);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

// Waits for a request at most ms. The request itself goes on (deletes and lists take no
// signal): it is only no longer waited for. Until CL-036 they have no timeout of their own.
function withDeadline(promise, ms, what) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`TIMEOUT: ${what} got no answer in ${Math.round(ms / 1000)} s`), { code: 'TIMEOUT' })), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Runs fn over items with at most `limit` calls in flight (avoids provider rate limits).
// Resolves to an array aligned with items: null on success, the error on failure.
async function mapWithConcurrency(items, limit, fn) {
    const results = new Array(items.length).fill(null);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            try {
                await fn(items[i]);
            } catch (e) {
                results[i] = e || new Error('Unknown error');
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

// Returns manifest chunks ordered by idx after checking that they tile [0, size) exactly,
// so a damaged or tampered manifest cannot produce a file with gaps or overlaps.
function validateManifestLayout(manifest) {
    const size = manifest ? manifest.size : undefined;
    if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error('MANIFEST_INVALID: missing or invalid size');
    }
    if (!Array.isArray(manifest.chunks)) {
        throw new Error('MANIFEST_INVALID: missing chunks');
    }

    // Order by byte offset: that is what must be contiguous (idx is only used in messages).
    const chunks = [...manifest.chunks].sort((a, b) => ((a && a.start) || 0) - ((b && b.start) || 0));
    let expectedStart = 0;
    for (const ch of chunks) {
        const ok = ch
            && Number.isSafeInteger(ch.start) && Number.isSafeInteger(ch.end)
            && ch.start === expectedStart && ch.end >= ch.start
            && ch.size === ch.end - ch.start + 1
            && Array.isArray(ch.replicas) && ch.replicas.length > 0;
        if (!ok) {
            throw new Error(`MANIFEST_INVALID: chunk ${ch && ch.idx} has an invalid range or no replicas`);
        }
        expectedStart = ch.end + 1;
    }
    if (expectedStart !== size) {
        throw new Error(`MANIFEST_INVALID: chunks cover ${expectedStart} of ${size} bytes`);
    }
    return chunks;
}

function pathJoin(a, b) {
    const left = (a || '').replace(/[\\/]+$/g, '');
    const right = (b || '').replace(/^[\\/]+/g, '');
    return left ? `${left}/${right}` : right;
}

// A new name must not look like one of Cloudly's own objects: a file named like a manifest or
// a part would be hidden, or shown as a broken distributed file (CL-058).
function checkNewName(newName) {
    const name = String(newName || '').trim();
    if (!name) throw new Error('New name is required');
    if (names.isInternalName(name)) {
        throw Object.assign(new Error(`NAME_RESERVED: names like "${name}" are used for the parts and manifests of distributed files`), { code: 'NAME_RESERVED' });
    }
    return name;
}

module.exports = { VirtualFS, roomFor };
