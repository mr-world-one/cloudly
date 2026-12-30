const { CloudProvider } = require('./cloud-provider.js');
const { OAuth2Client } = require('google-auth-library');
const { google } = require('googleapis');
const { resolveOAuthValue, getOAuthConfig, devEnv } = require('../services/config.js');
const { newSignIn, takePendingSignIn } = require('../services/oauth-signin.js');
const { Readable } = require('stream');
const { createTransferWatchdog, DEFAULT_STALL_TIMEOUT_MS } = require('../services/stream-utils.js');
const { sendBuffer, transferStalled, uploadSizeMismatch, parseRetryAfter, abortableSleep, takeBytes, gaveUpAfter, SLICE_BYTES, CANCEL_GRACE_MS } = require('../services/upload-request.js');

// A file larger than this goes up in a resumable session; a smaller one in one multipart request
// (Drive docs: multipart for small files, resumable for large ones and unreliable connections).
// A dropped connection costs a session only the chunk under way: Drive says which bytes it has,
// and the upload goes on from there (CL-080).
const RESUMABLE_FROM_BYTES = 5 * 1024 * 1024;
// Drive docs: every chunk but the last is a multiple of 256 KiB.
const RESUMABLE_CHUNK_BYTES = 40 * 256 * 1024; // 10 MiB
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const UPLOAD_FIELDS = 'id,name,mimeType,size,modifiedTime,webViewLink';
// Drive docs: try again on 5xx and 429 with exponential backoff; 403 rate limits as well.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
// The global fetch of Electron's Node, looked up at each call.
const fetchFn = (...args) => fetch(...args);

// "Range: bytes=0-N" of a 308 answer: the next byte Drive expects. No header: none arrived yet.
function nextExpectedByte(resp) {
    const m = /^bytes=0-(\d+)$/.exec(String(resp.headers.get('range') || '').trim());
    return m ? Number(m[1]) + 1 : 0;
}

function uploadedFile(json, size, providerId) {
    if (!json || !json.id) throw new Error('Drive upload response does not describe the uploaded file');
    return {
        id: json.id,
        name: json.name,
        type: 'file',
        provider: providerId,
        mimeType: json.mimeType,
        size: json.size ? Number(json.size) : size,
        modifiedTime: json.modifiedTime,
        webViewLink: json.webViewLink
    };
}

// The error of a refused request of a resumable upload, with what the caller needs to know:
// code NOT_ENOUGH_SPACE or INSUFFICIENT_PERMISSIONS, retryable (and retryAfterMs) for a
// passing trouble, permanent for a request Drive will refuse again (CL-090).
async function driveUploadError(op, resp) {
    const text = await resp.text().catch(() => '');
    let apiError = null;
    try { apiError = JSON.parse(text).error || null; } catch { /* not JSON */ }
    const reasons = (apiError && Array.isArray(apiError.errors) ? apiError.errors : []).map(e => e && e.reason);
    const message = (apiError && apiError.message) || text.slice(0, 300) || resp.statusText;
    const err = new Error(`Drive ${op} failed: ${resp.status} ${message}`);
    err.status = resp.status;
    if (reasons.includes('storageQuotaExceeded')) {
        err.message = 'NOT_ENOUGH_SPACE: the Google Drive storage of this account is full';
        err.code = 'NOT_ENOUGH_SPACE';
    } else if (reasons.includes('insufficientPermissions') || reasons.includes('insufficientFilePermissions')) {
        err.code = 'INSUFFICIENT_PERMISSIONS';
    } else if (RETRYABLE_STATUS.has(resp.status) || (resp.status === 403 && reasons.some(r => /rateLimitExceeded/i.test(String(r))))) {
        err.retryable = true;
        err.retryAfterMs = parseRetryAfter(resp.headers.get('retry-after'));
    } else if (UPLOAD_REJECTED_STATUS.has(resp.status)) {
        err.permanent = true;
    }
    return err;
}

// The upload body in slices, each taken only when the request asks for the next: their pace
// follows the socket even for a source that comes as one big chunk (a distributed part is one
// 32 MiB Buffer), so the watchdog sees a connection that stops taking data (CL-060). A local
// read error becomes the error of the upload. onEnd: the last slice has been taken.
// size: a source that gives more or fewer bytes (the local file changed while it was read)
// fails the upload with UPLOAD_SIZE_MISMATCH before the body ends, so Drive makes no file; it
// would otherwise store whatever came, and a distributed part too short to restore (CL-082).
// onTaken(bytes): the bytes the request has taken so far, as it asks for the next slice (CL-109).
async function* watchedSlices(stream, watchdog, size, onEnd, onTaken) {
    let got = 0;
    let taken = 0;
    try {
        for await (const chunk of stream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            got += buf.length;
            if (got > size) throw uploadSizeMismatch(got, size);
            for (let i = 0; i < buf.length; i += SLICE_BYTES) {
                watchdog.touch();
                const slice = buf.subarray(i, i + SLICE_BYTES);
                yield slice;
                taken += slice.length;
                if (onTaken) onTaken(taken);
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
        // A request of a resumable upload that does not go through is tried that many times,
        // with pauses of 1, 2, 4 ... up to 60 s: about 4 min in all, as a Wi-Fi or VPN reconnect
        // takes; no new try once uploadRetryBudgetMs have passed since its first failure (CL-080).
        this.uploadAttempts = 10;
        this.retryBaseDelayMs = 1000;
        this.retryMaxDelayMs = 60000;
        this.uploadRetryBudgetMs = 5 * 60 * 1000;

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
            // The code leads the message: only the message reaches the page (CL-070).
            const err = new Error('NOT_CONNECTED: Google Drive is not connected. Click Connect first.');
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
        // The sign-in expired or was revoked: the disk is not connected any more, and the page
        // hears of it through the token store (CL-117).
        if (isInvalidGrant(err)) {
            console.warn('[GoogleProvider] Token expired or revoked, clearing stored token');
            this._api = null;
            this.tokenStore.dropLost(this.id, this.accountKey);
            const newErr = new Error('NOT_CONNECTED: SIGN_IN_EXPIRED: the sign-in of Google Drive no longer works. Connect it again.');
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

    // maxBytes: a caller that takes only so much (a manifest, CL-078) is refused a bigger file
    // (FILE_TOO_BIG) before its content comes.
    async download(fileId, { maxBytes } = {}) {
        this._ensureConfigured();
        this._ensureConnected();

        try {
            const drive = this._drive();

            // Get metadata first to decide between download vs export
            const metaRes = await drive.files.get({
                fileId,
                fields: 'id,name,mimeType,size'
            }, this._meta());

            const name = metaRes.data.name;
            const mimeType = metaRes.data.mimeType || 'application/octet-stream';
            const size = Number(metaRes.data.size);
            if (maxBytes && Number.isFinite(size) && size > maxBytes) {
                throw Object.assign(new Error(`FILE_TOO_BIG: ${size} bytes, more than ${maxBytes}`), { code: 'FILE_TOO_BIG' });
            }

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
                        const err = new Error('EXPORT_NOT_SUPPORTED: this Google file type cannot be exported for download or drag');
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
                        const err = new Error('EXPORT_NOT_SUPPORTED: this Google file type cannot be exported for download or drag');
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
    // sendBuffer does. A file over RESUMABLE_FROM_BYTES goes through a resumable session
    // (CL-080): onRetry({ waitMs }) tells of a pause before a try, onProgress(bytes) of the bytes
    // sent so far (CL-061).
    async uploadStream({ folderId = 'root', name, mimeType, stream, size, signal, stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS, onRetry, onProgress }) {
        this._ensureConfigured();
        if (!Number.isSafeInteger(size) || size < 0) {
            throw new Error('Google uploadStream requires the size in bytes');
        }
        this._ensureConnected();
        if (signal && signal.aborted) throw signal.reason;
        // Every way up reports the bytes sent, from the start: the caller counts nothing else (CL-109).
        if (typeof onProgress === 'function') onProgress(0);
        if (size > RESUMABLE_FROM_BYTES) return this._uploadResumable({ folderId, name, mimeType, stream, size, signal, stallTimeoutMs, onRetry, onProgress });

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
        }, typeof onProgress === 'function' ? onProgress : null), { objectMode: false, highWaterMark: 0 }));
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

    // A resumable upload (CL-080): a session, then the file in chunks of RESUMABLE_CHUNK_BYTES.
    // A chunk is sent only once more data follows it, and the last one only after the stream
    // has ended with exactly `size` bytes: Drive makes the file when the last byte arrives, so
    // a file that changed while it was read makes none (CL-082). An abandoned session makes no
    // file either and expires on its own. onRetry({ waitMs }): a request is tried again.
    async _uploadResumable({ folderId, name, mimeType, stream, size, signal, stallTimeoutMs, onRetry, onProgress }) {
        const net = { signal, stallTimeoutMs, answerTimeoutMs: 2 * stallTimeoutMs, api: this._api, onRetry, onProgress };
        const sessionUrl = await this._startUploadSession({ folderId, name, mimeType: mimeType || 'application/octet-stream', size }, net);
        const queue = [];
        let queued = 0;
        let received = 0;
        let offset = 0; // bytes Drive has
        for await (const chunk of stream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (buf.length === 0) continue;
            received += buf.length;
            if (received > size) throw uploadSizeMismatch(received, size);
            queue.push(buf);
            queued += buf.length;
            while (queued > RESUMABLE_CHUNK_BYTES) {
                const piece = takeBytes(queue, RESUMABLE_CHUNK_BYTES);
                queued -= piece.length;
                await this._sendChunk(sessionUrl, piece, offset, size, net);
                offset += piece.length;
            }
        }
        if (received !== size) throw uploadSizeMismatch(received, size);
        return this._sendChunk(sessionUrl, takeBytes(queue, queued), offset, size, net);
    }

    // The access token for a request of an upload, from the client it began with: a disconnect
    // or another sign-in on this disk ends the upload (AUTH_CHANGED), it must not go on with
    // another account. renew: the token was refused (401), get a new one. A refresh that does
    // not reach Google is tried again like any request of the upload.
    async _uploadToken(net, renew = false) {
        if (!net.api || this._api !== net.api) {
            throw Object.assign(new Error('AUTH_CHANGED: Google Drive was disconnected or signed in again while this upload was under way. Try again.'), { code: 'AUTH_CHANGED' });
        }
        try {
            if (renew) await net.api.client.refreshAccessToken();
            const { token } = await net.api.client.getAccessToken();
            if (!token) throw new Error('Google Drive gave no access token');
            return token;
        } catch (e) {
            if (e && typeof e === 'object' && !e.response && !isInvalidGrant(e)) e.retryable = true;
            this._handleAuthError(e);
        }
    }

    // One request of an upload. A failure of the connection itself (dropped, stalled) is marked
    // retryable; the user's Cancel is not.
    async _send(url, opts, net) {
        try {
            return await sendBuffer(fetchFn, url, { ...opts, redirect: 'manual', signal: net.signal, stallTimeoutMs: net.stallTimeoutMs, answerTimeoutMs: net.answerTimeoutMs });
        } catch (e) {
            if (!(net.signal && net.signal.aborted) && e && typeof e === 'object') e.retryable = true;
            throw e;
        }
    }

    // Tries of one request of an upload. send({ renew }) makes one try and returns its result or
    // throws. An error marked retryable is tried again after a pause; a refused token (401) is
    // renewed once, at once; anything else ends the upload.
    async _retryUpload(what, net, send) {
        let lastError = null;
        let firstFailAt = 0;
        let renewed = false;
        let tries = 0;
        for (let attempt = 1; attempt <= this.uploadAttempts; attempt++) {
            const renew = !!(lastError && lastError.status === 401);
            if (attempt > 1 && !renew) {
                if (!firstFailAt) firstFailAt = Date.now();
                else if (Date.now() - firstFailAt > this.uploadRetryBudgetMs) break;
                const waitMs = this._uploadRetryDelay(attempt - 1, lastError);
                console.warn(`[GoogleProvider] ${what} did not go through (${lastError && lastError.message}); trying again in ${waitMs} ms`);
                if (typeof net.onRetry === 'function') net.onRetry({ waitMs });
                await abortableSleep(waitMs, net.signal);
                if (waitMs > 0 && typeof net.onRetry === 'function') net.onRetry({ waitMs: 0 });
            }
            tries = attempt;
            try {
                return await send({ renew });
            } catch (e) {
                if (net.signal && net.signal.aborted) throw e;
                if (e && e.status === 401 && !renewed) { renewed = true; lastError = e; continue; }
                if (!(e && e.retryable)) throw e;
                lastError = e;
            }
        }
        throw gaveUpAfter(`Drive ${what}`, tries, lastError);
    }

    _uploadRetryDelay(retryNo, err) {
        const backoff = this.retryBaseDelayMs * 2 ** (retryNo - 1);
        const asked = err && Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : 0;
        return Math.min(this.retryMaxDelayMs, Math.max(backoff, asked));
    }

    // -> the session URL. Drive docs: POST the metadata with uploadType=resumable; the session
    // URL comes in Location. A session makes no file, so asking again is safe.
    async _startUploadSession({ folderId, name, mimeType, size }, net) {
        const meta = { name: name || 'upload.bin', ...(folderId && folderId !== 'root' ? { parents: [folderId] } : {}) };
        return this._retryUpload('upload session', net, async ({ renew }) => {
            const resp = await this._send(`${UPLOAD_URL}?uploadType=resumable&fields=${UPLOAD_FIELDS}`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${await this._uploadToken(net, renew)}`,
                    'Content-Type': 'application/json; charset=UTF-8',
                    'X-Upload-Content-Type': mimeType,
                    'X-Upload-Content-Length': String(size)
                },
                body: JSON.stringify(meta)
            }, net);
            if (!resp.ok) throw await driveUploadError('upload session', resp);
            // The session URL gets the access token: only Drive's own upload address.
            let u = null;
            try { u = new URL(resp.headers.get('location')); } catch { /* not a URL */ }
            const want = new URL(UPLOAD_URL);
            if (!u || u.origin !== want.origin || u.pathname !== want.pathname || u.username || u.password) {
                throw Object.assign(new Error('Drive did not return an upload session address'), { code: 'UPLOAD_BAD_SESSION' });
            }
            return u.href;
        });
    }

    // Sends bytes [start, start + buf.length) of the file. -> the uploaded file after the last
    // chunk, else null. A try that fails may still have reached Drive (only its answer lost):
    // the next one first asks which bytes Drive has, and goes on from there. Drive keeps whole
    // 256 KiB blocks, so after an interrupted chunk it may have only part of it.
    async _sendChunk(sessionUrl, buf, start, size, net) {
        const end = start + buf.length; // exclusive
        const isLast = end === size;
        const tooEarly = () => Object.assign(new Error(`UPLOAD_SESSION_OUT_OF_SYNC: Drive finished the upload at byte ${end} of ${size}, before its last chunk`), { code: 'UPLOAD_SESSION_OUT_OF_SYNC' });
        let pos = start; // the first byte of this chunk Drive does not have
        let ask = false;
        return this._retryUpload(`upload of bytes ${start}-${end - 1}`, net, async ({ renew }) => {
            let renewNow = renew;
            const token = async () => { const t = await this._uploadToken(net, renewNow); renewNow = false; return t; };
            for (;;) {
                if (ask) {
                    const at = await this._uploadStatus(sessionUrl, size, net, token);
                    if (at.file) {
                        if (!isLast) throw tooEarly();
                        return at.file;
                    }
                    if (at.next < start || at.next > end) {
                        throw Object.assign(new Error(`UPLOAD_SESSION_OUT_OF_SYNC: Drive expects byte ${at.next}, this chunk is bytes ${start}-${end - 1}`), { code: 'UPLOAD_SESSION_OUT_OF_SYNC' });
                    }
                    pos = at.next;
                    ask = false;
                    if (pos === end && !isLast) return null;
                }
                ask = true; // until this try's answer says otherwise
                const from = pos;
                const resp = await this._send(sessionUrl, {
                    method: 'PUT',
                    headers: { Authorization: `Bearer ${await token()}`, 'Content-Range': `bytes ${pos}-${end - 1}/${size}` },
                    body: buf.subarray(pos - start),
                    makes: isLast, // the last byte makes the file
                    // onProgress(bytes of the file sent so far)
                    onSent: typeof net.onProgress === 'function' ? (n) => net.onProgress(from + n) : undefined
                }, net);
                if (resp.status === 200 || resp.status === 201) {
                    if (!isLast) throw tooEarly();
                    return uploadedFile(await resp.json(), size, this.id);
                }
                if (resp.status === 308) {
                    const next = nextExpectedByte(resp);
                    if (next === end && !isLast) return null;
                    if (next > pos && next < end) { pos = next; ask = false; continue; } // Drive kept part of it: send the rest
                    throw Object.assign(new Error(`Drive has bytes up to ${next} after a chunk to byte ${end}`), { retryable: true });
                }
                const err = await driveUploadError('upload', resp);
                if (resp.status === 404 || resp.status === 410) {
                    // Drive docs: the session expired; only a new one helps
                    err.code = 'UPLOAD_SESSION_GONE';
                    delete err.permanent;
                }
                throw err;
            }
        });
    }

    // Drive docs: an empty PUT with "Content-Range: bytes */size" -> 308 and the bytes Drive
    // has, or 200/201 and the file once it has them all. -> { next } or { file }
    async _uploadStatus(sessionUrl, size, net, token) {
        const resp = await this._send(sessionUrl, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${await token()}`, 'Content-Range': `bytes */${size}` },
            body: Buffer.alloc(0)
        }, net);
        if (resp.status === 308) return { next: nextExpectedByte(resp) };
        if (resp.status === 200 || resp.status === 201) return { file: uploadedFile(await resp.json(), size, this.id) };
        const err = await driveUploadError('upload status', resp);
        if (resp.status === 404 || resp.status === 410) {
            err.code = 'UPLOAD_SESSION_GONE';
            delete err.permanent;
        }
        throw err;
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
            // the cloud dropped its sign-in since the start (CL-117)
            signInLost: this.tokenStore.wasLost(this.id, this.accountKey),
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
            const err = new Error('OAUTH_SUPERSEDED: the drive was disconnected, removed or signed in again while this sign-in was finishing; nothing was saved.');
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
