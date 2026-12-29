const { CloudProvider } = require('./cloud-provider.js');
const { OAuth2Client } = require('google-auth-library');
const { google } = require('googleapis');
const { resolveOAuthValue, getOAuthConfig, devEnv } = require('../services/config.js');
const { newSignIn, takePendingSignIn } = require('../services/oauth-signin.js');
const { Readable } = require('stream');
const { createTransferWatchdog, DEFAULT_STALL_TIMEOUT_MS } = require('../services/stream-utils.js');
const { transferStalled, uploadSizeMismatch, SLICE_BYTES, CANCEL_GRACE_MS } = require('../services/upload-request.js');

// The upload body in slices, each taken only when the request asks for the next: their pace
// follows the socket even for a source that comes as one big chunk (a distributed part is one
// 32 MiB Buffer), so the watchdog sees a connection that stops taking data (CL-060). A local
// read error becomes the error of the upload. onEnd: the last slice has been taken.
// size: a source that gives more or fewer bytes (the local file changed while it was read)
// fails the upload with UPLOAD_SIZE_MISMATCH before the body ends, so Drive makes no file; it
// would otherwise store whatever came, and a distributed part too short to restore (CL-082).
async function* watchedSlices(stream, watchdog, size, onEnd) {
    let got = 0;
    try {
        for await (const chunk of stream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            got += buf.length;
            if (got > size) throw uploadSizeMismatch(got, size);
            for (let i = 0; i < buf.length; i += SLICE_BYTES) {
                watchdog.touch();
                yield buf.subarray(i, i + SLICE_BYTES);
            }
        }
        if (got !== size) throw uploadSizeMismatch(got, size);
    } catch (e) {
        watchdog.abort(e);
        throw e;
    }
    onEnd();
}

// The token requests of a client (code exchange, refresh). They get a timeout of their own,
// timeoutMs(), so one that gets no answer does not hold every request of the disk (CL-036);
// a timeout on the transporter would cut uploads too. A Google client of type "Desktop app"
// is a public client and needs no secret (CL-012), but google-auth-library still sends an
// empty client_secret= with every token request; omitSecret leaves it out, as RFC 6749 3.2
// says it means nothing.
function tuneTokenRequests(client, omitSecret, timeoutMs) {
    const transporter = client.transporter;
    const tokenUrl = client.endpoints.oauth2TokenUrl.toString();
    const request = transporter.request.bind(transporter);
    transporter.request = function (opts, ...rest) {
        if (opts && String(opts.url) === tokenUrl) {
            opts = { timeout: timeoutMs(), ...opts };
            if (omitSecret && typeof opts.data === 'string') {
                const form = new URLSearchParams(opts.data);
                if (form.has('client_secret') && !form.get('client_secret')) {
                    form.delete('client_secret');
                    opts.data = form.toString();
                }
            }
        }
        return request(opts, ...rest);
    };
}

const GOOGLE_EXPORT_MAP = {
    'application/vnd.google-apps.document': [
        { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: '.docx' },
        { mimeType: 'application/pdf', ext: '.pdf' }
    ],
    'application/vnd.google-apps.spreadsheet': [
        { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: '.xlsx' },
        { mimeType: 'application/pdf', ext: '.pdf' }
    ],
    'application/vnd.google-apps.presentation': [
        { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: '.pptx' },
        { mimeType: 'application/pdf', ext: '.pdf' }
    ],
    'application/vnd.google-apps.drawing': [
        { mimeType: 'image/png', ext: '.png' },
        { mimeType: 'application/pdf', ext: '.pdf' }
    ]
};

function pickExport(mimeType) {
    const list = GOOGLE_EXPORT_MAP[mimeType];
    if (!Array.isArray(list) || list.length === 0) return null;
    return list[0];
}

function ensureExt(name, ext) {
    if (!ext) return name;
    if (!name) return `export${ext}`;
    return name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`;
}

function isInsufficientPermissions(err) {
    const msg = err && err.message ? String(err.message) : '';
    const reason = err && err.errors && err.errors[0] && err.errors[0].reason;
    return msg.includes('Insufficient Permission') || reason === 'insufficientPermissions';
}

function isInsufficientFilePermissions(err) {
    const apiError = err && err.response && err.response.data && err.response.data.error;
    const lists = [err && err.errors, apiError && apiError.errors].filter(Array.isArray);
    return lists.some(list => list.some(x => x && x.reason === 'insufficientFilePermissions'));
}

function isInvalidGrant(err) {
    const msg = err && err.message ? String(err.message).toLowerCase() : '';
    const respData = err && err.response && err.response.data;
    const errorCode = respData && respData.error;
    return msg.includes('invalid_grant') || errorCode === 'invalid_grant';
}

// Drive refuses an upload into a full account with 403, reason storageQuotaExceeded (CL-021).
// Answers to an upload that the same request will get again: a bad request, a folder that is
// gone, a body too large. A retry cannot help, so the error says so (CL-090).
const UPLOAD_REJECTED_STATUS = new Set([400, 404, 413]);

function isStorageFull(err) {
    const data = err && err.response && err.response.data;
    const errors = [...((err && err.errors) || []), ...((data && data.error && data.error.errors) || [])];
    return errors.some(e => e && e.reason === 'storageQuotaExceeded');
}

// A value inside '...' in a Drive query: \ and ' must be escaped, or the value could
// rewrite the query (CL-014).
function driveQueryString(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

class GoogleProvider extends CloudProvider {
    constructor(options = {}) {
        super('google', 'Google Drive', options);

        // The TokenStore of the app, shared by all disks (CL-011).
        this.tokenStore = options.tokenStore || null;

        // Bumped by disconnect() and by a completed sign-in: a code exchange that started
        // before must not save its token afterwards (it would reconnect a disconnected or
        // removed disk, or overwrite the newly connected account).
        this._authEpoch = 0;
        this.tokenTimeoutMs = 20000; // per try: google-auth-library tries a token request a few times
        this.requestTimeoutMs = 20000; // per try of a call that is not a transfer, see _meta

        // accountKey identifies a specific connected account instance (e.g., google-1, google-2)
        this.accountKey = (options && options.accountKey) ? String(options.accountKey) : '';

        this.clientId = resolveOAuthValue('google', 'clientId', 'GOOGLE_CLIENT_ID');
        this.clientSecret = resolveOAuthValue('google', 'clientSecret', 'GOOGLE_CLIENT_SECRET');
        this.redirectUri = resolveOAuthValue('google', 'redirectUri', 'GOOGLE_REDIRECT_URI');

        const cfgScopes = (getOAuthConfig('google') || {}).scopes;
        const rawScopes = devEnv('GOOGLE_SCOPES') || (Array.isArray(cfgScopes) ? cfgScopes.join(',') : cfgScopes);

        this.scopes = (rawScopes || 'https://www.googleapis.com/auth/drive.metadata.readonly')
            .toString()
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);

        // Sign-in only: its getToken emits 'tokens' as well, before completeAuth checks that
        // the sign-in still counts.
        this.oauth2 = this._newClient();
        // { client, grant }: the client of the connected account, see _ensureConnected.
        this._api = null;
    }

    _newClient() {
        const client = new OAuth2Client({
            clientId: this.clientId,
            clientSecret: this.clientSecret || undefined,
            redirectUri: this.redirectUri
        });
        tuneTokenRequests(client, !this.clientSecret, () => this.tokenTimeoutMs);
        return client;
    }

    _ensureConfigured() {
        // No secret is needed: the installed app is a public client with PKCE (CL-012).
        if (!this.clientId || !this.redirectUri) {
            throw new Error('Google OAuth is not configured (GOOGLE_CLIENT_ID/GOOGLE_REDIRECT_URI)');
        }
    }

    _ensureConnected() {
        const token = this.tokenStore.read(this.id, this.accountKey);
        if (!token) {
            const err = new Error('Google Drive is not connected. Click Connect first.');
            err.code = 'NOT_CONNECTED';
            throw err;
        }

        // One client per sign-in (CL-035). It keeps the access token it refreshed, and the
        // refreshed token is saved, so the next request and the next start need no refresh.
        const grant = token.refresh_token || token.access_token;
        if (!this._api || this._api.grant !== grant) {
            const client = this._newClient();
            client.setCredentials(token);
            client.on('tokens', tokens => this._saveRefreshed(client, grant, tokens));
            this._api = { client, grant };
        }
        return token;
    }

    // Not after a disconnect or another sign-in: a refresh still under way then belongs to a
    // client no longer in use, and must not bring its token back.
    _saveRefreshed(client, grant, tokens) {
        if (!this._api || this._api.client !== client) return;
        const stored = this.tokenStore.read(this.id, this.accountKey);
        if (!stored || (stored.refresh_token || stored.access_token) !== grant) return;
        this.tokenStore.write(this.id, this.accountKey, { ...stored, ...tokens, refresh_token: tokens.refresh_token || stored.refresh_token });
    }

    _handleAuthError(err) {
        // Якщо токен застарів/відкликано — видаляємо і кидаємо зрозумілу помилку
        if (isInvalidGrant(err)) {
            console.warn('[GoogleProvider] Token expired or revoked, clearing stored token');
            this.tokenStore.delete(this.id, this.accountKey);
            this._api = null;
            const newErr = new Error('Session expired. Please reconnect Google Drive.');
            newErr.code = 'NOT_CONNECTED';
            throw newErr;
        }
        throw err;
    }

    // The options of a Drive call that is not a transfer (list, quota, metadata, rename, trash,
    // new folder): it fails when there is no answer in time instead of hanging on a dead
    // connection (CL-036). googleapis tries GET, PUT and DELETE again on 429, 5xx and network
    // errors by itself; a timeout on a transfer would cut it, so transfers have watchdogs.
    _meta(extra) {
        return { timeout: this.requestTimeoutMs, ...extra };
    }

    _drive() {
        return google.drive({ version: 'v3', auth: this._api.client });
    }

    async getQuota({ signal } = {}) {
        this._ensureConfigured();
        this._ensureConnected();

        try {
            const drive = this._drive();
            const res = await drive.about.get({ fields: 'storageQuota' }, this._meta({ signal }));
            const q = res.data.storageQuota || {};
            const total = q.limit ? Number(q.limit) : undefined;
            const used = q.usage ? Number(q.usage) : undefined;
            const remaining = (typeof total === 'number' && typeof used === 'number') ? Math.max(0, total - used) : undefined;
            return { total, used, remaining };
        } catch (err) {
            this._handleAuthError(err);
        }
    }

    async listFiles(folderId = 'root', options = {}) {
        this._ensureConfigured();
        this._ensureConnected();

        try {
            const drive = this._drive();

            const pageSize = Number(options.pageSize || 50);
            const pageToken = options.pageToken || undefined;
            const q = `'${driveQueryString(folderId)}' in parents and trashed = false`;

            const res = await drive.files.list({
                q,
                pageSize,
                pageToken,
                fields: 'nextPageToken, files(id,name,mimeType,modifiedTime,size,webViewLink)'
            }, this._meta());

            const files = (res.data.files || []).map(f => {
                const isFolder = f.mimeType === 'application/vnd.google-apps.folder';
                return {
                    id: f.id,
                    name: f.name,
                    type: isFolder ? 'folder' : 'file',
                    provider: this.id,
                    mimeType: f.mimeType,
                    modifiedTime: f.modifiedTime,
                    size: f.size ? Number(f.size) : undefined,
                    webViewLink: f.webViewLink
                };
            });

            return {
                items: files,
                nextPageToken: res.data.nextPageToken || null
            };
        } catch (err) {
            this._handleAuthError(err);
        }
    }

    async download(fileId) {
        this._ensureConfigured();
        this._ensureConnected();

        try {
            const drive = this._drive();

            // Get metadata first to decide between download vs export
            const metaRes = await drive.files.get({
                fileId,
                fields: 'id,name,mimeType'
            }, this._meta());

            const name = metaRes.data.name;
            const mimeType = metaRes.data.mimeType || 'application/octet-stream';

            // Google Docs Editors files are not downloadable with alt=media; must export
            if (mimeType && mimeType.startsWith('application/vnd.google-apps.')) {
                const exp = pickExport(mimeType) || { mimeType: 'application/pdf', ext: '.pdf' };

                try {
                    const exportRes = await drive.files.export(
                        { fileId, mimeType: exp.mimeType },
                        { responseType: 'arraybuffer' }
                    );

                    const buffer = Buffer.from(exportRes.data);
                    const base64 = buffer.toString('base64');
                    return {
                        name: ensureExt(name, exp.ext),
                        mimeType: exp.mimeType,
                        base64
                    };
                } catch (e) {
                    // Some types (shortcuts, forms, etc.) can't be exported.
                    const msg = e && e.message ? String(e.message) : '';
                    const isBadRequest = msg.includes('The requested conversion is not supported') || (e && e.code === 400);
                    if (isBadRequest) {
                        const err = new Error('This Google file type cannot be exported for download/drag.');
                        err.code = 'EXPORT_NOT_SUPPORTED';
                        throw err;
                    }
                    throw e;
                }
            }

            // Binary content
            const res = await drive.files.get(
                { fileId, alt: 'media' },
                { responseType: 'arraybuffer' }
            );

            const buffer = Buffer.from(res.data);
            const base64 = buffer.toString('base64');

            return { name, mimeType, base64 };
        } catch (err) {
            this._handleAuthError(err);
        }
    }

    // Name, type and size of what downloadStream gives, without the content: a Google Docs
    // file is exported, under its name with the extension of the export (CL-057).
    async downloadInfo(fileId, { signal } = {}) {
        this._ensureConfigured();
        this._ensureConnected();
        try {
            return await this._downloadInfo(this._drive(), fileId, signal);
        } catch (err) {
            this._handleAuthError(err);
        }
    }

    async _downloadInfo(drive, fileId, signal) {
        const meta = await drive.files.get({ fileId, fields: 'id,name,mimeType,size' }, this._meta({ signal }));
        const name = meta.data.name || 'download';
        const mimeType = meta.data.mimeType || 'application/octet-stream';
        if (mimeType.startsWith('application/vnd.google-apps')) {
            const exp = pickExport(mimeType) || { mimeType: 'application/pdf', ext: '.pdf' };
            return { name: ensureExt(name, exp.ext), mimeType: exp.mimeType, size: undefined, exportFrom: mimeType };
        }
        return { name, mimeType, size: meta.data.size ? Number(meta.data.size) : undefined };
    }

    async downloadStream(fileId, { signal } = {}) {
        this._ensureConfigured();
        this._ensureConnected();

        try {
            const drive = this._drive();
            const info = await this._downloadInfo(drive, fileId, signal);

            // For Google Docs types, stream export.
            if (info.exportFrom) {
                try {
                    const exportRes = await drive.files.export(
                        { fileId, mimeType: info.mimeType },
                        { responseType: 'stream', signal }
                    );

                    return { name: info.name, mimeType: info.mimeType, size: undefined, stream: exportRes.data };
                } catch (e) {
                    const msg = e && e.message ? String(e.message) : '';
                    const isBadRequest = msg.includes('The requested conversion is not supported') || (e && e.code === 400);
                    if (isBadRequest) {
                        const err = new Error('This Google file type cannot be exported for download/drag.');
                        err.code = 'EXPORT_NOT_SUPPORTED';
                        throw err;
                    }
                    throw e;
                }
            }

            // Binary content
            const res = await drive.files.get(
                { fileId, alt: 'media' },
                { responseType: 'stream', signal }
            );

            return { name: info.name, mimeType: info.mimeType, size: info.size, stream: res.data };
        } catch (err) {
            this._handleAuthError(err);
        }
    }

    // The request is watched (CL-060): a connection that takes no data for stallTimeoutMs, or
    // gives no answer for twice that after the last byte (as with OneDrive), is aborted with
    // TRANSFER_STALLED. Cancel aborts it at once while the body is going out; after that the
    // file may be made already and only the answer tells, so it is awaited a little longer, as
    // sendBuffer does.
    async uploadStream({ folderId = 'root', name, mimeType, stream, size, signal, stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS }) {
        this._ensureConfigured();
        if (!Number.isSafeInteger(size) || size < 0) {
            throw new Error('Google uploadStream requires the size in bytes');
        }
        this._ensureConnected();
        if (signal && signal.aborted) throw signal.reason;

        const watchdog = createTransferWatchdog({ stallTimeoutMs, label: 'upload' });
        let bodyOut = false;
        let answerTimer = null;
        let cancelTimer = null;
        const onCancel = () => {
            if (!bodyOut) watchdog.abort(signal.reason);
            else cancelTimer = setTimeout(() => watchdog.abort(signal.reason), CANCEL_GRACE_MS);
        };
        if (signal) signal.addEventListener('abort', onCancel, { once: true });
        const body = watchdog.attach(Readable.from(watchedSlices(stream, watchdog, size, () => {
            bodyOut = true;
            if (!(stallTimeoutMs > 0)) return;
            watchdog.disarm();
            answerTimer = setTimeout(() => watchdog.abort(transferStalled('no answer', 2 * stallTimeoutMs)), 2 * stallTimeoutMs);
        }), { objectMode: false, highWaterMark: 0 }));
        watchdog.arm();

        try {
            const drive = this._drive();

            const fileMetadata = {
                name: name || 'upload.bin',
                parents: folderId && folderId !== 'root' ? [folderId] : undefined
            };

            const res = await drive.files.create({
                requestBody: fileMetadata,
                media: {
                    mimeType: mimeType || 'application/octet-stream',
                    body
                },
                fields: 'id,name,mimeType,size,modifiedTime,webViewLink'
            }, { signal: watchdog.signal });

            return {
                id: res.data.id,
                name: res.data.name,
                type: 'file',
                provider: this.id,
                mimeType: res.data.mimeType,
                size: res.data.size ? Number(res.data.size) : undefined,
                modifiedTime: res.data.modifiedTime,
                webViewLink: res.data.webViewLink
            };
        } catch (err) {
            if (watchdog.reason) throw watchdog.reason; // stalled, canceled or the local file failed
            if (isStorageFull(err)) throw Object.assign(new Error('NOT_ENOUGH_SPACE: the Google Drive storage of this account is full'), { code: 'NOT_ENOUGH_SPACE' });
            if (err && UPLOAD_REJECTED_STATUS.has(err.status)) err.permanent = true;
            this._handleAuthError(err);
        } finally {
            clearTimeout(answerTimer);
            clearTimeout(cancelTimer);
            watchdog.dispose();
            if (signal) signal.removeEventListener('abort', onCancel);
        }
    }

    async rename(fileId, newName) {
        this._ensureConfigured();
        this._ensureConnected();

        if (!newName || !String(newName).trim()) throw new Error('New name is required');

        try {
            const drive = this._drive();
            const res = await drive.files.update({
                fileId,
                requestBody: { name: String(newName).trim() },
                fields: 'id,name,modifiedTime'
            }, this._meta());

            return {
                id: res.data.id,
                name: res.data.name,
                modifiedTime: res.data.modifiedTime
            };
        } catch (e) {
            if (isInsufficientPermissions(e)) {
                const err = new Error('Google rename failed: insufficient permissions. Reconnect Google with a write scope (https://www.googleapis.com/auth/drive).');
                err.code = 'INSUFFICIENT_PERMISSIONS';
                throw err;
            }
            this._handleAuthError(e);
        }
    }

    // Moves the item (a folder with everything in it) to the Google Drive trash, where the
    // user can restore it; Drive empties the trash after 30 days (CL-008). files.delete would
    // erase it for good without the trash, so it is used only with permanent: true, for
    // Cloudly's own leftovers such as the parts of a failed upload.
    async deleteFile(fileId, { permanent = false } = {}) {
        this._ensureConfigured();
        this._ensureConnected();

        try {
            const drive = this._drive();
            if (permanent) {
                await drive.files.delete({ fileId }, this._meta());
                return true;
            }
            const res = await drive.files.update({
                fileId,
                requestBody: { trashed: true },
                fields: 'id,trashed'
            }, this._meta());
            if (!res || !res.data || res.data.trashed !== true) {
                throw new Error(`Google Drive did not move ${fileId} to the trash`);
            }
            return true;
        } catch (err) {
            if (!permanent && isInsufficientFilePermissions(err)) {
                // Drive docs: only the owner can trash a file.
                const e = new Error('GOOGLE_TRASH_NOT_ALLOWED: only the owner of this file can move it to the trash (it is shared with this account by someone else).');
                e.code = 'GOOGLE_TRASH_NOT_ALLOWED';
                e.status = 403;
                e.cause = err;
                throw e;
            }
            this._handleAuthError(err);
        }
    }

    async status() {
        return {
            connected: this.tokenStore.exists(this.id, this.accountKey),
            providerId: this.id,
            accountKey: this.accountKey
        };
    }

    async startAuth() {
        this._ensureConfigured();
        // A new sign-in replaces an unfinished one (CL-010): random state, PKCE (S256).
        const { codeVerifier, codeChallenge } = await this.oauth2.generateCodeVerifierAsync();
        this._signIn = newSignIn(this.accountKey, this.signInTtlMs, { verifier: codeVerifier });

        return this.oauth2.generateAuthUrl({
            access_type: 'offline',
            prompt: 'consent',
            scope: this.scopes,
            state: this._signIn.state,
            code_challenge_method: 'S256',
            code_challenge: codeChallenge
        });
    }

    async completeAuth(params) {
        this._ensureConfigured();
        const epoch = this._authEpoch;
        // Only the answer to the sign-in started here, exactly once (CL-010).
        const signIn = takePendingSignIn(this, params);

        const { tokens } = await this.oauth2.getToken({ code: String(params.code), codeVerifier: signIn.verifier });
        if (epoch !== this._authEpoch) {
            const err = new Error('OAUTH_SUPERSEDED: the disk was disconnected, removed or signed in again while this sign-in was finishing; nothing was saved.');
            err.code = 'OAUTH_SUPERSEDED';
            throw err;
        }
        this._authEpoch++;
        this._api = null;
        this.tokenStore.write(this.id, this.accountKey, tokens);
        return { ok: true };
    }

    async disconnect() {
        this._authEpoch++;
        this._signIn = null; // an unfinished sign-in must not connect the disk afterwards
        this._api = null;
        this.tokenStore.delete(this.id, this.accountKey);
        return true;
    }

    async createFolder(parentFolderId = 'root', name) {
        this._ensureConfigured();
        this._ensureConnected();

        const folderName = (name || '').toString().trim();
        if (!folderName) throw new Error('Folder name is required');

        try {
            const drive = this._drive();
            const res = await drive.files.create({
                requestBody: {
                    name: folderName,
                    mimeType: 'application/vnd.google-apps.folder',
                    parents: parentFolderId && parentFolderId !== 'root' ? [parentFolderId] : undefined
                },
                fields: 'id,name,mimeType,modifiedTime,webViewLink'
            }, this._meta());

            return {
                id: res.data.id,
                name: res.data.name,
                type: 'folder',
                provider: this.id,
                mimeType: res.data.mimeType,
                modifiedTime: res.data.modifiedTime,
                webViewLink: res.data.webViewLink
            };
        } catch (e) {
            if (isInsufficientPermissions(e)) {
                const err = new Error('Google create folder failed: insufficient permissions. Reconnect Google with a write scope (https://www.googleapis.com/auth/drive).');
                err.code = 'INSUFFICIENT_PERMISSIONS';
                throw err;
            }
            this._handleAuthError(e);
        }
    }
}

module.exports = { GoogleProvider };
