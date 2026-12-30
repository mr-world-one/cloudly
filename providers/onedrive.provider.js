const { CloudProvider } = require('./cloud-provider.js');
const crypto = require('crypto');
const { resolveOAuthValue, getOAuthConfig, devEnv } = require('../services/config.js');
const { sendBuffer, uploadSizeMismatch, parseRetryAfter, abortableSleep, takeBytes, gaveUpAfter } = require('../services/upload-request.js');
const { DEFAULT_STALL_TIMEOUT_MS } = require('../services/stream-utils.js');

// The global fetch of Electron's Node, looked up at each call.
const fetchFn = (...args) => fetch(...args);

function parseScopes(raw, fallback = []) {
    const s = (raw || '').toString().trim();
    if (!s) return fallback;
    return s.split(/[\s,]+/g).map(x => x.trim()).filter(Boolean);
}

function looksLikeAccessDenied(text) {
    const t = (text || '').toString().toLowerCase();
    return t.includes('accessdenied') || t.includes('access denied') || t.includes('insufficient privileges');
}

function base64Url(buf) {
    return Buffer.from(buf)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

const { newSignIn, takePendingSignIn } = require('../services/oauth-signin.js');

function createCodeVerifier() {
    return base64Url(crypto.randomBytes(32));
}

function createCodeChallenge(verifier) {
    const hash = crypto.createHash('sha256').update(verifier).digest();
    return base64Url(hash);
}

async function readStreamToBuffer(stream, sizeLimitBytes) {
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (sizeLimitBytes && total > sizeLimitBytes) {
            throw new Error('STREAM_TOO_LARGE_FOR_BUFFER');
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
}

const CONFLICT_BEHAVIORS = new Set(['rename', 'fail', 'replace']);

// Upload session fragments. Graph docs: every range except the last MUST be a multiple of
// 320 KiB, each request must be under 60 MiB, 5-10 MiB is recommended.
const SESSION_FRAGMENT_BYTES = 32 * 320 * 1024; // 10 MiB
// Graph docs: retry connection interruptions and 5xx with exponential backoff; 429 is
// Graph's throttling answer and carries Retry-After.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const REQUEST_ATTEMPTS = 3; // a call that is not a transfer, see _graph

function uploadError(code, message) {
    const err = new Error(`${code}: ${message}`);
    err.code = code;
    return err;
}

async function graphUploadError(op, resp) {
    const text = await resp.text().catch(() => '');
    const err = new Error(`Graph ${op} failed: ${resp.status} ${text}`);
    err.status = resp.status;
    if (resp.status === 409 && /nameAlreadyExists/i.test(text)) err.code = 'NAME_CONFLICT';
    // Graph: 507 Insufficient Storage, error code quotaLimitReached (CL-021)
    if (resp.status === 507 || /quotaLimitReached|insufficientStorage/i.test(text)) err.code = 'NOT_ENOUGH_SPACE';
    // The request itself was refused (bad request, folder gone, too large): the same request
    // gets the same answer, so it is not tried again (CL-090). Only the request that makes the
    // file or its session: inside a session 404 means the session is gone, and a new one helps.
    if (!err.code && (op === 'upload' || op === 'createUploadSession') && [400, 404, 413].includes(resp.status)) err.permanent = true;
    return err;
}

function uploadedItem(json, size, providerId) {
    if (!json || !json.id) throw new Error('Graph upload response does not describe the uploaded item');
    return {
        id: json.id,
        name: json.name,
        type: 'file',
        provider: providerId,
        size: typeof json.size === 'number' ? json.size : size,
        modifiedTime: json.lastModifiedDateTime,
        webViewLink: json.webUrl
    };
}

// A page link (@odata.nextLink) is fetched with the access token, so it must point at Graph
// itself. It reaches listFiles from the page too (options.pageToken), and a made-up one
// would hand the token to any server (CL-014).
function graphPageLink(link) {
    let u = null;
    try { u = new URL(String(link)); } catch { /* not a URL */ }
    if (!u || u.protocol !== 'https:' || u.hostname !== 'graph.microsoft.com' || u.port || u.username || u.password) {
        throw Object.assign(new Error('Graph list: the page link does not point at https://graph.microsoft.com'), { code: 'BAD_PAGE_LINK' });
    }
    return u.href;
}

// Best effort, not awaited: an abandoned session is otherwise kept by the server until it
// expires. Runs with its own timeout because the upload's signal may already be aborted.
function cancelUploadSession(uploadUrl) {
    Promise.resolve()
        .then(() => fetchFn(uploadUrl, { method: 'DELETE', signal: AbortSignal.timeout(15000) }))
        .then(r => r.arrayBuffer())
        .catch(() => { /* ignore */ });
}

function signInSuperseded() {
    const err = new Error('OAUTH_SUPERSEDED: the drive was disconnected, removed or signed in again while this sign-in was finishing; nothing was saved.');
    err.code = 'OAUTH_SUPERSEDED';
    return err;
}

class OneDriveProvider extends CloudProvider {
    constructor(options = {}) {
        super('onedrive', 'OneDrive', options);
        // The TokenStore of the app, shared by all disks (CL-011).
        this.tokenStore = options.tokenStore || null;

        // Bumped by disconnect() and by a completed sign-in. A token request that started
        // before (refresh, code exchange) must not save its answer afterwards: that would
        // reconnect a disconnected or removed disk, or overwrite the newly connected account.
        this._authEpoch = 0;
        this.tokenTimeoutMs = 30000;
        this.requestTimeoutMs = 30000; // a call that is not a transfer, see _graph

        this.accountKey = (options && options.accountKey) ? String(options.accountKey) : '';

        this.clientId = resolveOAuthValue('onedrive', 'clientId', 'MS_CLIENT_ID');
        this.clientSecret = resolveOAuthValue('onedrive', 'clientSecret', 'MS_CLIENT_SECRET');
        this.redirectUri = resolveOAuthValue('onedrive', 'redirectUri', 'MS_REDIRECT_URI');

        const cfg = getOAuthConfig('onedrive') || {};
        this.tenant = (devEnv('MS_TENANT_ID') || cfg.tenant || 'common').toString().trim();

        // NOTE: rename requires a write scope.
        const cfgScopes = cfg.scopes;
        const rawScopes = devEnv('MS_SCOPES') || (Array.isArray(cfgScopes) ? cfgScopes.join(' ') : cfgScopes);
        this.scopes = parseScopes(rawScopes, ['offline_access', 'Files.ReadWrite']);

        // Pacing of upload fragment retries (instance fields so tests can shorten them).
        this.retryBaseDelayMs = 1000;
        this.retryMaxDelayMs = 60000;
        // A range of an upload session that does not go through is tried that many times, with
        // pauses of 1, 2, 4 ... up to 60 s: about 4 min in all, as a Wi-Fi or VPN reconnect takes.
        // No new try once uploadRetryBudgetMs have passed since its first failure (CL-080).
        this.uploadAttempts = 10;
        this.uploadRetryBudgetMs = 5 * 60 * 1000;
    }

    _ensureConfigured() {
        if (!this.clientId || !this.redirectUri) {
            throw new Error('Microsoft OAuth is not configured (MS_CLIENT_ID/MS_REDIRECT_URI)');
        }
    }

    _token() {
        return this.tokenStore.read(this.id, this.accountKey);
    }

    _setToken(token) {
        this.tokenStore.write(this.id, this.accountKey, token);
    }

    async _getAccessToken() {
        const token = this._token();
        if (!token) {
            // The code leads the message: only the message reaches the page (CL-070).
            const err = new Error('NOT_CONNECTED: OneDrive is not connected. Click Connect first.');
            err.code = 'NOT_CONNECTED';
            throw err;
        }

        if (token.access_token && token.expires_at && Date.now() < token.expires_at - 30_000) {
            return token.access_token;
        }

        if (token.access_token && !token.expires_at && !token.expires_in) {
            return token.access_token;
        }

        if (token.refresh_token) {
            const refreshed = await this._refreshOnce(token.refresh_token);
            return refreshed.access_token;
        }

        return token.access_token;
    }

    // Requests that find the token expired together share one refresh (CL-036): Microsoft
    // gives a new refresh token on each use, and parallel refreshes would race to save theirs.
    _refreshOnce(refreshToken) {
        if (!this._refreshing || this._refreshing.refreshToken !== refreshToken) {
            const promise = this._refreshToken(refreshToken).finally(() => {
                if (this._refreshing && this._refreshing.promise === promise) this._refreshing = null;
            });
            this._refreshing = { refreshToken, promise };
        }
        return this._refreshing.promise;
    }

    async _refreshToken(refreshToken) {
        this._ensureConfigured();
        const epoch = this._authEpoch;

        const tokenUrl = `https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/token`;

        const body = new URLSearchParams();
        body.set('client_id', this.clientId);
        body.set('grant_type', 'refresh_token');
        body.set('refresh_token', refreshToken);
        body.set('redirect_uri', this.redirectUri);
        body.set('scope', this.scopes.join(' '));
        if (this.clientSecret) body.set('client_secret', this.clientSecret);

        const resp = await fetchFn(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: AbortSignal.timeout(this.tokenTimeoutMs) // an unanswered refresh holds every request
        });
        const text = await resp.text();

        if (epoch !== this._authEpoch) {
            // The operation that needed this token belongs to the account it started with;
            // it must not go on with whatever account is connected now.
            const err = new Error('AUTH_CHANGED: OneDrive was disconnected or signed in again while its sign-in was being refreshed. Try again.');
            err.code = 'AUTH_CHANGED';
            throw err;
        }

        if (!resp.ok) {
            // The sign-in no longer holds (revoked, expired, password changed): the disk is not
            // connected any more, as with Google, instead of failing every call while it shows
            // as connected (CL-036).
            let code = null;
            try { code = JSON.parse(text).error; } catch { /* not JSON */ }
            if (code === 'invalid_grant') {
                this._authEpoch++;
                this.tokenStore.dropLost(this.id, this.accountKey); // the page hears of it (CL-117)
                const err = new Error('NOT_CONNECTED: SIGN_IN_EXPIRED: the sign-in of OneDrive no longer works. Connect it again.');
                err.code = 'NOT_CONNECTED';
                throw err;
            }
            throw new Error(`Microsoft refresh failed: ${resp.status} ${text}`);
        }

        const json = JSON.parse(text);
        const toStore = {
            ...json,
            refresh_token: json.refresh_token || refreshToken,
            expires_at: json.expires_in ? (Date.now() + (Number(json.expires_in) * 1000)) : undefined
        };
        this._setToken(toStore);
        return toStore;
    }

    // A Graph call that is not a transfer (list, quota, metadata, rename, delete, new folder),
    // CL-036. It fails when there is no answer in requestTimeoutMs instead of hanging on a dead
    // connection. A GET is tried again after a network error, 5xx or 429; any other request
    // only after 429 (Graph did nothing), since a change may have been made already. The wait
    // is Retry-After when Graph gives it. A transfer has its own watchdog and is not sent here.
    async _graph(url, { method = 'GET', body, signal } = {}) {
        for (let attempt = 1; ; attempt++) {
            const accessToken = await this._getAccessToken();
            const headers = { Authorization: `Bearer ${accessToken}` };
            if (body !== undefined) headers['Content-Type'] = 'application/json';
            const timeout = AbortSignal.timeout(this.requestTimeoutMs);
            let resp = null;
            let failure = null;
            try {
                resp = await fetchFn(url, {
                    method,
                    headers,
                    body: body === undefined ? undefined : JSON.stringify(body),
                    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
                });
            } catch (e) {
                failure = e;
            }
            // No answer in time: another try would most likely wait as long again.
            const final = (signal && signal.aborted) || timeout.aborted || attempt >= REQUEST_ATTEMPTS;
            const again = resp ? (resp.status === 429 || (method === 'GET' && RETRYABLE_STATUS.has(resp.status))) : method === 'GET';
            if (final || !again) {
                if (failure) throw failure;
                return resp;
            }
            const asked = resp ? parseRetryAfter(resp.headers.get('retry-after')) : NaN;
            if (resp) await resp.arrayBuffer().catch(() => { /* the answer is not used */ });
            await abortableSleep(Math.min(Number.isFinite(asked) ? asked : 1000 * 2 ** (attempt - 1), 30000), signal);
        }
    }

    async getQuota({ signal } = {}) {
        this._ensureConfigured();

        const resp = await this._graph('https://graph.microsoft.com/v1.0/me/drive', { signal });

        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Graph quota failed: ${resp.status} ${text}`);
        }

        const json = await resp.json();
        const q = json && json.quota ? json.quota : {};
        const total = typeof q.total === 'number' ? q.total : undefined;
        const used = typeof q.used === 'number' ? q.used : undefined;
        const remaining = typeof q.remaining === 'number' ? q.remaining : (typeof total === 'number' && typeof used === 'number' ? Math.max(0, total - used) : undefined);
        return { total, used, remaining };
    }

    async listFiles(folderId = 'root', options = {}) {
        this._ensureConfigured();

        const top = Number(options.pageSize || 50);
        const skipToken = options.pageToken || null;

        let url;
        if (skipToken) {
            url = graphPageLink(skipToken);
        } else {
            const base = folderId === 'root'
                ? 'https://graph.microsoft.com/v1.0/me/drive/root/children'
                : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(folderId)}/children`;
            url = `${base}?$top=${top}`;
        }

        const resp = await this._graph(url);

        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Graph list failed: ${resp.status} ${text}`);
        }

        const json = await resp.json();
        const items = (json.value || []).map(it => {
            const isFolder = !!it.folder;
            return {
                id: it.id,
                name: it.name,
                type: isFolder ? 'folder' : 'file',
                provider: this.id,
                size: typeof it.size === 'number' ? it.size : undefined,
                modifiedTime: it.lastModifiedDateTime,
                webViewLink: it.webUrl
            };
        });

        return {
            items,
            nextPageToken: json['@odata.nextLink'] || null
        };
    }

    // maxBytes: a caller that takes only so much (a manifest, CL-078) is refused a bigger file
    // (FILE_TOO_BIG) before its content comes.
    async download(fileId, { maxBytes } = {}) {
        this._ensureConfigured();

        const metaUrl = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}?$select=id,name,file,size`;
        const metaResp = await this._graph(metaUrl);
        if (!metaResp.ok) {
            const text = await metaResp.text();
            throw new Error(`Graph metadata failed: ${metaResp.status} ${text}`);
        }
        const meta = await metaResp.json();
        if (maxBytes && Number.isFinite(meta.size) && meta.size > maxBytes) {
            throw Object.assign(new Error(`FILE_TOO_BIG: ${meta.size} bytes, more than ${maxBytes}`), { code: 'FILE_TOO_BIG' });
        }
        const name = meta.name || 'download.bin';
        const mimeType = meta.file && meta.file.mimeType ? meta.file.mimeType : 'application/octet-stream';

        const contentUrl = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}/content`;
        const accessToken = await this._getAccessToken();
        const fileResp = await fetchFn(contentUrl, {
            headers: { Authorization: `Bearer ${accessToken}` }
        });

        if (!fileResp.ok) {
            const text = await fileResp.text();
            throw new Error(`Graph download failed: ${fileResp.status} ${text}`);
        }

        const arrayBuffer = await fileResp.arrayBuffer();
        const base64 = Buffer.from(arrayBuffer).toString('base64');

        return { name, mimeType, base64 };
    }

    // Name, type and size of what downloadStream gives, without the content (CL-057).
    async downloadInfo(fileId, { signal } = {}) {
        this._ensureConfigured();

        const metaUrl = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}?$select=id,name,file,size`;
        const metaResp = await this._graph(metaUrl, { signal });
        if (!metaResp.ok) {
            const text = await metaResp.text();
            throw new Error(`Graph metadata failed: ${metaResp.status} ${text}`);
        }
        const meta = await metaResp.json();
        return {
            name: meta.name || 'download.bin',
            mimeType: meta.file && meta.file.mimeType ? meta.file.mimeType : 'application/octet-stream',
            size: typeof meta.size === 'number' ? meta.size : undefined
        };
    }

    async downloadStream(fileId, { signal } = {}) {
        const { name, mimeType, size } = await this.downloadInfo(fileId, { signal });

        const contentUrl = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}/content`;
        const accessToken = await this._getAccessToken();
        const fileResp = await fetchFn(contentUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal
        });

        if (!fileResp.ok) {
            const text = await fileResp.text();
            throw new Error(`Graph download failed: ${fileResp.status} ${text}`);
        }

        return { name, mimeType, size, stream: fileResp.body };
    }

    // conflictBehavior: what to do when the folder already has an item with this name.
    // 'rename' (default) keeps the existing item and gives the new one a free name, 'fail'
    // rejects with code NAME_CONFLICT, 'replace' overwrites the existing item. Without it a
    // simple PUT silently replaces, which made one distributed file overwrite another (CL-005).
    // The returned item always comes from the upload response itself, never from a lookup by
    // name: a lookup can find an older item, or one in another folder.
    // Every request of an upload is watched: a connection that takes no data for stallTimeoutMs,
    // or gives no answer for twice that after the last byte, fails or retries (CL-060).
    // onRetry({ waitMs }): a request of the upload session is tried again (CL-080).
    // onProgress(bytes): bytes of the file sent so far, as they go out (CL-061).
    async uploadStream({ folderId = 'root', name, mimeType, stream, size, signal, conflictBehavior = 'rename', stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS, onRetry, onProgress }) {
        this._ensureConfigured();
        if (!CONFLICT_BEHAVIORS.has(conflictBehavior)) {
            throw new Error(`OneDrive uploadStream: unknown conflictBehavior "${conflictBehavior}"`);
        }
        if (!Number.isSafeInteger(size) || size < 0) {
            throw new Error('OneDrive uploadStream requires the size in bytes');
        }
        // Every way up reports the bytes sent, from the start: the caller counts nothing else (CL-109).
        if (typeof onProgress === 'function') onProgress(0);
        const accessToken = await this._getAccessToken();
        const net = { signal, stallTimeoutMs, answerTimeoutMs: 2 * stallTimeoutMs, onRetry, onProgress };

        const safeName = (name || 'upload.bin').toString();
        const itemPath = folderId === 'root'
            ? `https://graph.microsoft.com/v1.0/me/drive/root:/${encodeURIComponent(safeName)}:`
            : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(safeName)}:`;

        // Graph docs: simple upload supports up to 4 MB.
        const SIMPLE_LIMIT = 4 * 1024 * 1024;
        if (size <= SIMPLE_LIMIT) {
            const buf = await readStreamToBuffer(stream, SIMPLE_LIMIT + 1);
            if (buf.length !== size) throw uploadSizeMismatch(buf.length, size);

            const resp = await sendBuffer(fetchFn, `${itemPath}/content?@microsoft.graph.conflictBehavior=${conflictBehavior}`, {
                method: 'PUT',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': mimeType || 'application/octet-stream'
                },
                body: buf,
                makes: true,
                ...net,
                onSent: typeof onProgress === 'function' ? onProgress : undefined // as it goes out (CL-109)
            });
            if (!resp.ok) throw await graphUploadError('upload', resp);
            return uploadedItem(await resp.json(), size, this.id);
        }

        // Large upload session
        const session = await this._createUploadSession(`${itemPath}/createUploadSession`, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                item: { '@microsoft.graph.conflictBehavior': conflictBehavior, name: safeName }
            })
        }, net);
        const uploadUrl = session && session.uploadUrl;
        if (!uploadUrl) throw new Error('Graph upload session missing uploadUrl');

        try {
            // The stream is collected into fragments of SESSION_FRAGMENT_BYTES. The server
            // commits the file as soon as the last range arrives, so a full fragment is sent
            // only once more data follows it, and the last one only after the stream has ended
            // with exactly `size` bytes: extra bytes would otherwise leave a committed file behind.
            const queue = [];
            let queued = 0;
            let received = 0;
            let offset = 0; // bytes the server has accepted
            for await (const chunk of stream) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (buf.length === 0) continue;
                received += buf.length;
                if (received > size) throw uploadSizeMismatch(received, size);
                queue.push(buf);
                queued += buf.length;

                while (queued > SESSION_FRAGMENT_BYTES) {
                    const fragment = takeBytes(queue, SESSION_FRAGMENT_BYTES);
                    queued -= SESSION_FRAGMENT_BYTES;
                    await this._sendFragment(uploadUrl, fragment, offset, size, net);
                    offset += fragment.length;
                }
            }
            if (received !== size) throw uploadSizeMismatch(received, size);

            const last = takeBytes(queue, queued);
            const finalResp = await this._sendFragment(uploadUrl, last, offset, size, net);
            return uploadedItem(await finalResp.json(), size, this.id);
        } catch (e) {
            cancelUploadSession(uploadUrl);
            throw e;
        }
    }

    // Sends one range of an upload session, retrying interruptions, 5xx and 429.
    // Returns the response of the last range (200/201 with the driveItem). For any other
    // range returns once the server has it. The upload URL carries its own credentials:
    // Graph docs say not to send the Authorization header to it.
    // net: { signal, stallTimeoutMs, answerTimeoutMs } of the upload.
    async _sendFragment(uploadUrl, buf, start, size, net) {
        const { signal } = net;
        const end = start + buf.length; // exclusive
        const isLast = end === size;
        let lastError = null;
        let maybeDelivered = false; // an attempt failed in a way that may have reached the server
        let tries = 0;
        let firstFailAt = 0;

        for (let attempt = 1; attempt <= this.uploadAttempts; attempt++) {
            if (attempt > 1) {
                if (!firstFailAt) firstFailAt = Date.now();
                else if (Date.now() - firstFailAt > this.uploadRetryBudgetMs) break;
                await this._pauseBeforeRetry(attempt, lastError, net);

                // The failed attempt may still have reached the server (only the answer was
                // lost). Ask which byte it expects next instead of guessing.
                let next;
                try {
                    next = await this._nextExpectedOffset(uploadUrl, net);
                } catch (e) {
                    if (signal && signal.aborted) throw e;
                    if (e.code === 'UPLOAD_SESSION_GONE' && isLast && maybeDelivered) throw outcomeUnknown();
                    if (e.code === 'UPLOAD_SESSION_GONE') throw e;
                    lastError = e;
                    continue;
                }
                if (next >= end) {
                    if (isLast) throw outcomeUnknown(); // all bytes arrived, but the item was not returned
                    return null;
                }
                if (next !== start) {
                    throw uploadError('UPLOAD_SESSION_OUT_OF_SYNC', `the server expects byte ${next}, this range starts at byte ${start}`);
                }
            }

            let resp;
            tries = attempt;
            try {
                resp = await sendBuffer(fetchFn, uploadUrl, {
                    method: 'PUT',
                    headers: { 'Content-Range': `bytes ${start}-${end - 1}/${size}` },
                    body: buf,
                    makes: isLast, // the last range makes the file
                    // onProgress(bytes of the file sent so far), CL-061
                    onSent: typeof net.onProgress === 'function' ? (n) => net.onProgress(start + n) : undefined,
                    ...net
                });
            } catch (e) {
                if (signal && signal.aborted) throw e;
                // Connection interrupted or stalled (CL-060). Graph ignores the bytes of a request
                // cut mid-way, but a stalled answer may follow bytes that did arrive: the status
                // query before the next attempt tells which.
                lastError = e;
                maybeDelivered = true;
                continue;
            }

            if (resp.status === 202) {
                await resp.arrayBuffer(); // release the response
                if (isLast) throw new Error('Graph upload session still expects data after the last range');
                return resp;
            }
            if (resp.status === 200 || resp.status === 201) {
                if (!isLast) throw new Error(`Graph upload session committed early at byte ${end} of ${size}`);
                return resp;
            }

            const err = await graphUploadError('upload chunk', resp);
            if (resp.status === 404) {
                // Graph docs: the session no longer exists (expired or deleted).
                err.code = 'UPLOAD_SESSION_GONE';
                if (isLast && maybeDelivered) throw outcomeUnknown();
                throw err;
            }
            // 416: the server already has (part of) this range; the status query sorts it out.
            if (resp.status !== 416 && !RETRYABLE_STATUS.has(resp.status)) throw err;
            err.retryAfterMs = parseRetryAfter(resp.headers.get('retry-after'));
            lastError = err;
        }
        throw gaveUpAfter(`Graph upload of bytes ${start}-${end - 1}`, tries, lastError);

        function outcomeUnknown() {
            return uploadError('UPLOAD_OUTCOME_UNKNOWN', 'the last part was sent but the answer was lost, so it is not known whether OneDrive saved the file. Check the folder before uploading again.');
        }
    }

    // A session the server did not make, or whose answer did not come, is asked for again, as
    // often as a range is tried: a session makes no file, and an unused one expires (CL-080).
    // -> the session JSON ({ uploadUrl, ... })
    async _createUploadSession(url, { headers, body }, net) {
        const { signal } = net;
        let lastError = null;
        let firstFailAt = 0;
        let tries = 0;
        for (let attempt = 1; attempt <= this.uploadAttempts; attempt++) {
            if (attempt > 1) {
                if (!firstFailAt) firstFailAt = Date.now();
                else if (Date.now() - firstFailAt > this.uploadRetryBudgetMs) break;
                await this._pauseBeforeRetry(attempt, lastError, net);
            }
            tries = attempt;
            let resp;
            try {
                resp = await sendBuffer(fetchFn, url, { method: 'POST', headers, body, ...net });
            } catch (e) {
                if (signal && signal.aborted) throw e;
                lastError = e;
                continue;
            }
            if (resp.ok) return resp.json();
            const err = await graphUploadError('createUploadSession', resp);
            if (!RETRYABLE_STATUS.has(resp.status)) throw err;
            err.retryAfterMs = parseRetryAfter(resp.headers.get('retry-after'));
            lastError = err;
        }
        throw gaveUpAfter('Graph createUploadSession', tries, lastError);
    }

    // Graph docs: GET on the upload URL lists the ranges still missing, e.g. ["12345-"].
    async _nextExpectedOffset(uploadUrl, net) {
        const resp = await sendBuffer(fetchFn, uploadUrl, { method: 'GET', ...net });
        if (resp.status === 404) {
            await resp.arrayBuffer();
            throw uploadError('UPLOAD_SESSION_GONE', 'the upload session no longer exists on the server');
        }
        if (!resp.ok) throw await graphUploadError('upload status', resp);
        const json = await resp.json();
        const ranges = (json && Array.isArray(json.nextExpectedRanges)) ? json.nextExpectedRanges : [];
        if (ranges.length === 0) return Number.POSITIVE_INFINITY; // nothing missing
        const first = /^(\d+)-/.exec(String(ranges[0]));
        if (!first) throw new Error(`Graph upload status has an unreadable range: ${ranges[0]}`);
        return Number(first[1]);
    }

    // The pause before try `attempt` of an upload request; the page is told (onRetry).
    async _pauseBeforeRetry(attempt, lastError, net) {
        const waitMs = this._retryDelay(attempt - 1, lastError);
        if (typeof net.onRetry === 'function') net.onRetry({ waitMs });
        await abortableSleep(waitMs, net.signal);
        if (waitMs > 0 && typeof net.onRetry === 'function') net.onRetry({ waitMs: 0 });
    }

    _retryDelay(retryNo, err) {
        if (err && err.status === 416) return 0; // not an overload: just resync
        const backoff = this.retryBaseDelayMs * 2 ** (retryNo - 1);
        const asked = err && Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : 0;
        return Math.min(this.retryMaxDelayMs, Math.max(backoff, asked));
    }

    async rename(fileId, newName) {
        this._ensureConfigured();

        if (!newName || !String(newName).trim()) throw new Error('New name is required');

        const url = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}`;
        const resp = await this._graph(url, { method: 'PATCH', body: { name: String(newName).trim() } });

        if (!resp.ok) {
            const text = await resp.text();
            if (resp.status === 403 && looksLikeAccessDenied(text)) {
                const err = new Error('OneDrive rename failed: access denied. Ensure the Microsoft app has Files.ReadWrite permission and reconnect.');
                err.code = 'INSUFFICIENT_PERMISSIONS';
                throw err;
            }
            throw new Error(`Graph rename failed: ${resp.status} ${text}`);
        }

        const json = await resp.json();
        return {
            id: json.id,
            name: json.name,
            modifiedTime: json.lastModifiedDateTime
        };
    }

    async status() {
        return {
            connected: this.tokenStore.exists(this.id, this.accountKey),
            signInLost: this.tokenStore.wasLost(this.id, this.accountKey), // CL-117
            providerId: this.id,
            accountKey: this.accountKey
        };
    }

    async startAuth() {
        this._ensureConfigured();

        // A new sign-in replaces an unfinished one (CL-010): random state, and PKCE (S256)
        // always: Microsoft recommends it for public and confidential clients alike.
        const verifier = createCodeVerifier();
        this._signIn = newSignIn(this.accountKey, this.signInTtlMs, { verifier });

        const url = new URL(`https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/authorize`);
        url.searchParams.set('client_id', this.clientId);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('redirect_uri', this.redirectUri);
        url.searchParams.set('response_mode', 'query');
        url.searchParams.set('scope', this.scopes.join(' '));
        url.searchParams.set('state', this._signIn.state);
        url.searchParams.set('code_challenge', createCodeChallenge(verifier));
        url.searchParams.set('code_challenge_method', 'S256');

        return url.toString();
    }

    async completeAuth(params) {
        this._ensureConfigured();

        const epoch = this._authEpoch;
        // Only the answer to the sign-in started here, exactly once (CL-010).
        const signIn = takePendingSignIn(this, params);
        const code = String(params.code);

        const tokenUrl = `https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/token`;

        const body = new URLSearchParams();
        body.set('client_id', this.clientId);
        body.set('grant_type', 'authorization_code');
        body.set('code', code);
        body.set('redirect_uri', this.redirectUri);
        body.set('scope', this.scopes.join(' '));

        body.set('code_verifier', signIn.verifier);
        if (this.clientSecret) body.set('client_secret', this.clientSecret);

        const resp = await fetchFn(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: AbortSignal.timeout(this.tokenTimeoutMs)
        });

        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Microsoft token exchange failed: ${resp.status} ${text}`);
        }

        const token = await resp.json();
        if (epoch !== this._authEpoch) throw signInSuperseded();
        const toStore = {
            ...token,
            expires_at: token.expires_in ? (Date.now() + (Number(token.expires_in) * 1000)) : undefined
        };
        this._authEpoch++;
        this._setToken(toStore);
        return { ok: true };
    }

    async disconnect() {
        this._authEpoch++;
        this._signIn = null; // an unfinished sign-in must not connect the disk afterwards
        this.tokenStore.delete(this.id, this.accountKey);
        return true;
    }

    // Graph docs: DELETE moves the item to the OneDrive recycle bin, it is not erased (CL-008).
    // `permanent` is accepted for the same interface as Google but not acted on: the docs of
    // permanentDelete do not say that it works for personal accounts, so leftovers of a failed
    // upload also go to the recycle bin.
    async deleteFile(fileId, { permanent = false } = {}) { // eslint-disable-line no-unused-vars
        this._ensureConfigured();

        const url = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}`;
        const resp = await this._graph(url, { method: 'DELETE' });

        if (resp.status === 204) return true;
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Graph delete failed: ${resp.status} ${text}`);
        }
        return true;
    }

    async createFolder(parentFolderId = 'root', name) {
        this._ensureConfigured();

        const folderName = (name || '').toString().trim();
        if (!folderName) throw new Error('Folder name is required');

        const base = parentFolderId === 'root'
            ? 'https://graph.microsoft.com/v1.0/me/drive/root/children'
            : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(parentFolderId)}/children`;

        const resp = await this._graph(base, {
            method: 'POST',
            body: { name: folderName, folder: {}, '@microsoft.graph.conflictBehavior': 'rename' }
        });

        if (!resp.ok) {
            const text = await resp.text();
            if (resp.status === 403 && looksLikeAccessDenied(text)) {
                const err = new Error('OneDrive create folder failed: access denied. Ensure the Microsoft app has Files.ReadWrite permission and reconnect.');
                err.code = 'INSUFFICIENT_PERMISSIONS';
                throw err;
            }
            throw new Error(`Graph create folder failed: ${resp.status} ${text}`);
        }

        const json = await resp.json();
        return {
            id: json.id,
            name: json.name,
            type: 'folder',
            provider: this.id,
            modifiedTime: json.lastModifiedDateTime,
            webViewLink: json.webUrl
        };
    }
}

module.exports = { OneDriveProvider };
