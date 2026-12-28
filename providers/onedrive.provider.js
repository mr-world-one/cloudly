const { CloudProvider } = require('./cloud-provider.js');
const crypto = require('crypto');
const { TokenStore } = require('../services/token-store.js');
const { resolveOAuthValue, getOAuthConfig } = require('../services/config.js');

// node-fetch v3 is ESM-only. In Electron/Node 18+ we can use global fetch.
// Fallback to dynamic import for environments without global fetch.
const fetchFn = (...args) => {
    if (typeof fetch === 'function') return fetch(...args);
    return import('node-fetch').then(m => m.default(...args));
};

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

class OneDriveProvider extends CloudProvider {
    constructor(options = {}) {
        super('onedrive', 'OneDrive', options);
        this.tokenStore = new TokenStore();

        this.accountKey = (options && options.accountKey) ? String(options.accountKey) : '';

        // bind OAuth flow to this disk via state
        this._oauthState = this.accountKey ? `cloudly:${this.accountKey}:${Math.random().toString(16).slice(2)}` : null;

        this.clientId = resolveOAuthValue('onedrive', 'clientId', 'MS_CLIENT_ID');
        this.clientSecret = resolveOAuthValue('onedrive', 'clientSecret', 'MS_CLIENT_SECRET');
        this.redirectUri = resolveOAuthValue('onedrive', 'redirectUri', 'MS_REDIRECT_URI');

        const cfg = getOAuthConfig('onedrive') || {};
        this.tenant = (process.env.MS_TENANT_ID || cfg.tenant || 'common').toString().trim();

        // NOTE: rename requires a write scope.
        const cfgScopes = cfg.scopes;
        const rawScopes = process.env.MS_SCOPES || (Array.isArray(cfgScopes) ? cfgScopes.join(' ') : cfgScopes);
        this.scopes = parseScopes(rawScopes, ['offline_access', 'Files.ReadWrite']);

        // PKCE (for public clients without secret)
        this._pkce = null;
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
            const err = new Error('OneDrive is not connected. Click Connect first.');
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
            const refreshed = await this._refreshToken(token.refresh_token);
            return refreshed.access_token;
        }

        return token.access_token;
    }

    async _refreshToken(refreshToken) {
        this._ensureConfigured();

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
            body
        });

        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Microsoft refresh failed: ${resp.status} ${text}`);
        }

        const json = await resp.json();
        const toStore = {
            ...json,
            refresh_token: json.refresh_token || refreshToken,
            expires_at: json.expires_in ? (Date.now() + (Number(json.expires_in) * 1000)) : undefined
        };
        this._setToken(toStore);
        return toStore;
    }

    async getQuota() {
        this._ensureConfigured();
        const accessToken = await this._getAccessToken();

        const url = 'https://graph.microsoft.com/v1.0/me/drive';
        const resp = await fetchFn(url, {
            headers: { Authorization: `Bearer ${accessToken}` }
        });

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
        const accessToken = await this._getAccessToken();

        const top = Number(options.pageSize || 50);
        const skipToken = options.pageToken || null;

        let url;
        if (skipToken) {
            url = skipToken;
        } else {
            const base = folderId === 'root'
                ? 'https://graph.microsoft.com/v1.0/me/drive/root/children'
                : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(folderId)}/children`;
            url = `${base}?$top=${top}`;
        }

        const resp = await fetchFn(url, {
            headers: { Authorization: `Bearer ${accessToken}` }
        });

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

    async download(fileId) {
        this._ensureConfigured();
        const accessToken = await this._getAccessToken();

        const metaUrl = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}?$select=id,name,file`;
        const metaResp = await fetchFn(metaUrl, {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (!metaResp.ok) {
            const text = await metaResp.text();
            throw new Error(`Graph metadata failed: ${metaResp.status} ${text}`);
        }
        const meta = await metaResp.json();
        const name = meta.name || 'download.bin';
        const mimeType = meta.file && meta.file.mimeType ? meta.file.mimeType : 'application/octet-stream';

        const contentUrl = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}/content`;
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

    async downloadStream(fileId, { signal } = {}) {
        this._ensureConfigured();
        const accessToken = await this._getAccessToken();

        const metaUrl = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}?$select=id,name,file,size`;
        const metaResp = await fetchFn(metaUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal
        });
        if (!metaResp.ok) {
            const text = await metaResp.text();
            throw new Error(`Graph metadata failed: ${metaResp.status} ${text}`);
        }
        const meta = await metaResp.json();
        const name = meta.name || 'download.bin';
        const mimeType = meta.file && meta.file.mimeType ? meta.file.mimeType : 'application/octet-stream';
        const size = typeof meta.size === 'number' ? meta.size : undefined;

        const contentUrl = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}/content`;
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

    async uploadStream({ folderId = 'root', name, mimeType, stream, size, signal }) {
        this._ensureConfigured();
        const accessToken = await this._getAccessToken();

        const safeName = (name || 'upload.bin').toString();

        // If size is small enough, use simple PUT /content.
        // Graph docs: simple upload supports up to 4MB, but in practice can be higher; we'll keep 4MB.
        const SIMPLE_LIMIT = 4 * 1024 * 1024;
        if (typeof size === 'number' && size <= SIMPLE_LIMIT) {
            const buf = await readStreamToBuffer(stream, SIMPLE_LIMIT + 1);
            const url = folderId === 'root'
                ? `https://graph.microsoft.com/v1.0/me/drive/root:/${encodeURIComponent(safeName)}:/content`
                : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(safeName)}:/content`;

            const resp = await fetchFn(url, {
                method: 'PUT',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': mimeType || 'application/octet-stream'
                },
                body: buf,
                signal
            });

            if (!resp.ok) {
                const text = await resp.text();
                throw new Error(`Graph upload failed: ${resp.status} ${text}`);
            }

            const json = await resp.json();
            return {
                id: json.id,
                name: json.name,
                type: 'file',
                provider: this.id,
                size: typeof json.size === 'number' ? json.size : size,
                modifiedTime: json.lastModifiedDateTime,
                webViewLink: json.webUrl
            };
        }

        // Large upload session
        const createUrl = folderId === 'root'
            ? 'https://graph.microsoft.com/v1.0/me/drive/root:/upload.bin:/createUploadSession'
            : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(folderId)}:/upload.bin:/createUploadSession`;

        // Replace placeholder name by putting it in the path segment (Graph requires it)
        const sessionUrl = createUrl.replace('upload.bin', encodeURIComponent(safeName));

        const sessionResp = await fetchFn(sessionUrl, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                item: { '@microsoft.graph.conflictBehavior': 'rename', name: safeName }
            }),
            signal
        });

        if (!sessionResp.ok) {
            const text = await sessionResp.text();
            throw new Error(`Graph createUploadSession failed: ${sessionResp.status} ${text}`);
        }

        const session = await sessionResp.json();
        const uploadUrl = session && session.uploadUrl;
        if (!uploadUrl) throw new Error('Graph upload session missing uploadUrl');

        // Read in chunks and PUT with Content-Range.
        // OneDrive commonly uses 5-10MB chunk sizes.
        const CHUNK = 10 * 1024 * 1024;
        if (typeof size !== 'number') throw new Error('OneDrive uploadStream requires size for large uploads');

        let offset = 0;
        let partIndex = 0;
        for await (const chunk of stream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

            // If stream doesn't align to our chunk size, we still upload whatever we got.
            const start = offset;
            const end = offset + buf.length - 1;

            const putResp = await fetchFn(uploadUrl, {
                method: 'PUT',
                headers: {
                    'Content-Length': String(buf.length),
                    'Content-Range': `bytes ${start}-${end}/${size}`
                },
                body: buf,
                signal
            });

            if (!putResp.ok && putResp.status !== 202) {
                const text = await putResp.text();
                throw new Error(`Graph upload chunk failed: ${putResp.status} ${text}`);
            }

            offset += buf.length;
            partIndex++;

            // Best-effort: if we're buffering huge chunks from upstream, prevent runaway (not strict)
            if (buf.length > CHUNK * 4) {
                // no-op, just a guard comment
            }
        }

        // Final response may have item metadata, otherwise query root by name (simpler: call drive/root:/{name})
        const finalResp = await fetchFn(`https://graph.microsoft.com/v1.0/me/drive/root:/${encodeURIComponent(safeName)}`,
            { headers: { Authorization: `Bearer ${accessToken}` }, signal }
        );
        if (!finalResp.ok) {
            const text = await finalResp.text();
            throw new Error(`Graph upload finalize lookup failed: ${finalResp.status} ${text}`);
        }

        const finalJson = await finalResp.json();
        return {
            id: finalJson.id,
            name: finalJson.name,
            type: 'file',
            provider: this.id,
            size: typeof finalJson.size === 'number' ? finalJson.size : size,
            modifiedTime: finalJson.lastModifiedDateTime,
            webViewLink: finalJson.webUrl
        };
    }

    async rename(fileId, newName) {
        this._ensureConfigured();
        const accessToken = await this._getAccessToken();

        if (!newName || !String(newName).trim()) throw new Error('New name is required');

        const url = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}`;
        const resp = await fetchFn(url, {
            method: 'PATCH',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ name: String(newName).trim() })
        });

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
        return { connected: this.tokenStore.exists(this.id, this.accountKey), providerId: this.id, accountKey: this.accountKey };
    }

    async startAuth() {
        this._ensureConfigured();

        // regenerate state each time
        this._oauthState = this.accountKey ? `cloudly:${this.accountKey}:${Math.random().toString(16).slice(2)}` : null;

        const url = new URL(`https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/authorize`);
        url.searchParams.set('client_id', this.clientId);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('redirect_uri', this.redirectUri);
        url.searchParams.set('response_mode', 'query');
        url.searchParams.set('scope', this.scopes.join(' '));
        if (this._oauthState) url.searchParams.set('state', this._oauthState);

        // Public client (no secret) must use PKCE
        if (!this.clientSecret) {
            const verifier = createCodeVerifier();
            const challenge = createCodeChallenge(verifier);
            this._pkce = { verifier, challenge };

            url.searchParams.set('code_challenge', challenge);
            url.searchParams.set('code_challenge_method', 'S256');
        }

        return url.toString();
    }

    async completeAuth(params) {
        this._ensureConfigured();

        const code = params && params.code;
        if (!code) throw new Error('Missing "code"');

        const incomingState = params && params.state ? String(params.state) : '';
        if (this.accountKey && incomingState) {
            const expectedPrefix = `cloudly:${this.accountKey}:`;
            if (!incomingState.startsWith(expectedPrefix)) {
                const err = new Error('OAUTH_STATE_MISMATCH');
                err.code = 'OAUTH_STATE_MISMATCH';
                throw err;
            }
        }

        const tokenUrl = `https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/token`;

        const body = new URLSearchParams();
        body.set('client_id', this.clientId);
        body.set('grant_type', 'authorization_code');
        body.set('code', code);
        body.set('redirect_uri', this.redirectUri);
        body.set('scope', this.scopes.join(' '));

        if (this.clientSecret) {
            body.set('client_secret', this.clientSecret);
        } else {
            const verifier = this._pkce && this._pkce.verifier;
            if (!verifier) {
                throw new Error('PKCE verifier missing. Start auth again.');
            }
            body.set('code_verifier', verifier);
        }

        const resp = await fetchFn(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body
        });

        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Microsoft token exchange failed: ${resp.status} ${text}`);
        }

        const token = await resp.json();
        const toStore = {
            ...token,
            expires_at: token.expires_in ? (Date.now() + (Number(token.expires_in) * 1000)) : undefined
        };
        this._setToken(toStore);
        this._pkce = null;
        return { ok: true };
    }

    async disconnect() {
        this.tokenStore.delete(this.id, this.accountKey);
        this._pkce = null;
        return true;
    }

    async deleteFile(fileId) {
        this._ensureConfigured();
        const accessToken = await this._getAccessToken();

        const url = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}`;
        const resp = await fetchFn(url, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${accessToken}` }
        });

        if (resp.status === 204) return true;
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Graph delete failed: ${resp.status} ${text}`);
        }
        return true;
    }

    async createFolder(parentFolderId = 'root', name) {
        this._ensureConfigured();
        const accessToken = await this._getAccessToken();

        const folderName = (name || '').toString().trim();
        if (!folderName) throw new Error('Folder name is required');

        const base = parentFolderId === 'root'
            ? 'https://graph.microsoft.com/v1.0/me/drive/root/children'
            : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(parentFolderId)}/children`;

        const resp = await fetchFn(base, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                name: folderName,
                folder: {},
                '@microsoft.graph.conflictBehavior': 'rename'
            })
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
