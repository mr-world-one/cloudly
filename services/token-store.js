const fs = require('fs');
const path = require('path');

// OAuth tokens, one file per account: <providerId>__<diskId>.json (CL-011).
// A file holds only what the OS encryption of Electron's safeStorage made of the token (DPAPI
// on Windows, Keychain on macOS, the secret service on Linux): { cloudly: 'token', v: 1,
// safeStorage: <base64> }. Files from before CL-011 hold the token as plain JSON; load()
// encrypts them. Without OS encryption nothing is written: a sign-in lasts until the app quits.
//
// load() reads every file once, before the page can ask for a token. After that reads come
// from memory, and each change is saved in the background: encrypted, written to a temporary
// file and renamed over the old one, so a crash leaves the old file or the new one.
class TokenStore {
    constructor(baseDir, safeStorage) {
        this.baseDir = baseDir;
        this.safeStorage = safeStorage;
        this.tokens = null;            // Map: key -> token, set by load()
        this.versions = new Map();     // key -> change count: a save overtaken by a change is dropped
        this.canEncrypt = false;
        this.saving = Promise.resolve();
        this.pendingSaves = 0;
        // Called with (providerId, accountKey) when a cloud no longer takes a sign-in, see dropLost.
        this.onLost = null;
        this.lost = new Set();         // keys dropped that way since the start, until a new sign-in
    }

    load() {
        if (!this._loading) this._loading = this._load();
        return this._loading;
    }

    async _load() {
        this.canEncrypt = await this._encryptionAvailable();
        if (!this.canEncrypt) console.warn('[tokens] OS encryption is not available: sign-ins are not saved');

        let names = [];
        try {
            fs.mkdirSync(this.baseDir, { recursive: true });
            names = fs.readdirSync(this.baseDir);
        } catch (err) {
            console.warn(`[tokens] the token folder cannot be read (${err.code || 'ERROR'})`);
        }

        const tokens = new Map();
        const resave = [];
        for (const name of names) {
            const file = path.join(this.baseDir, name);
            try {
                if (name.endsWith('.tmp')) fs.rmSync(file, { force: true }); // left by an interrupted save
                if (!name.endsWith('.json')) continue;
                const { token, outdated } = await this._decode(fs.readFileSync(file, 'utf8'));
                const key = name.slice(0, -'.json'.length);
                tokens.set(key, token);
                if (outdated) resave.push(key);
            } catch (err) {
                // Only a code: the messages of JSON.parse quote the text they could not parse.
                console.warn(`[tokens] ${name} cannot be read (${err.code || 'ERROR'}); its disk shows as not connected`);
            }
        }
        this.tokens = tokens;
        for (const key of resave) this._save(key);
        await this.saving;
    }

    async _encryptionAvailable() {
        try {
            // Linux without a keyring: Chromium falls back to a fixed key that anyone can look up.
            if (process.platform === 'linux' && this.safeStorage.getSelectedStorageBackend() === 'basic_text') return false;
            return (await this.safeStorage.isAsyncEncryptionAvailable()) === true;
        } catch {
            return false;
        }
    }

    // -> { token, outdated }: outdated means the file must be saved again (plain JSON from
    // before CL-011, or the OS asks for encryption with a newer key).
    async _decode(text) {
        const data = parseObject(text);
        if (data.cloudly !== 'token') return { token: data, outdated: true };
        if (data.v !== 1 || typeof data.safeStorage !== 'string') throw problem('UNKNOWN_FORMAT');
        if (!this.canEncrypt) throw problem('NO_OS_ENCRYPTION');
        let plain;
        try {
            plain = await this.safeStorage.decryptStringAsync(Buffer.from(data.safeStorage, 'base64'));
        } catch {
            throw problem('DECRYPT_FAILED');
        }
        return { token: parseObject(plain.result), outdated: plain.shouldReEncrypt === true };
    }

    _key(providerId, accountKey) {
        if (!this.tokens) throw problem('TOKENS_NOT_LOADED');
        const a = String(accountKey || '').trim();
        return a ? `${providerId}__${a}` : String(providerId);
    }

    _file(key) {
        return path.join(this.baseDir, `${key}.json`);
    }

    _changed(key) {
        const version = (this.versions.get(key) || 0) + 1;
        this.versions.set(key, version);
        return version;
    }

    // A copy, so callers cannot change the stored token; the same JSON form the file gets.
    read(providerId, accountKey = '') {
        const key = this._key(providerId, accountKey);
        return this.tokens.has(key) ? JSON.parse(JSON.stringify(this.tokens.get(key))) : null;
    }

    write(providerId, accountKey = '', token) {
        const key = this._key(providerId, accountKey);
        this.tokens.set(key, parseObject(JSON.stringify(token)));
        this.lost.delete(key);
        this._save(key);
    }

    delete(providerId, accountKey = '') {
        const key = this._key(providerId, accountKey);
        fs.rmSync(this._file(key), { force: true }); // first: if this fails, nothing has changed
        this._changed(key); // a save still running for this key must not bring the file back
        this.tokens.delete(key);
        this.lost.delete(key);
    }

    // The cloud no longer takes this sign-in (revoked, expired, password changed): the token is
    // forgotten as with a disconnect, and onLost hears of it, so that the page shows the disk as
    // not connected at once instead of when it next asks (CL-117).
    dropLost(providerId, accountKey = '') {
        const had = this.exists(providerId, accountKey);
        this.delete(providerId, accountKey);
        if (!had) return;
        this.lost.add(this._key(providerId, accountKey));
        if (typeof this.onLost !== 'function') return;
        try {
            this.onLost(providerId, String(accountKey || ''));
        } catch (err) {
            console.warn('[tokens] onLost failed:', err && err.message);
        }
    }

    // Whether the last token of this account was dropped by dropLost (not by a disconnect).
    wasLost(providerId, accountKey = '') {
        return this.lost.has(this._key(providerId, accountKey));
    }

    exists(providerId, accountKey = '') {
        const key = this._key(providerId, accountKey);
        return this.tokens.has(key);
    }

    // Resolves when the saves started so far have finished (they never reject).
    flush() {
        return this.saving;
    }

    _save(key) {
        const version = this._changed(key);
        if (!this.canEncrypt) return;
        this.pendingSaves++;
        this.saving = this.saving
            .then(() => this._persist(key, version))
            .catch(err => console.warn(`[tokens] ${key}.json was not saved (${err.code || 'ERROR'}); the token stays in memory`))
            .finally(() => { this.pendingSaves--; });
    }

    async _persist(key, version) {
        if (this.versions.get(key) !== version) return; // a newer change has its own save
        const sealed = await this.safeStorage.encryptStringAsync(JSON.stringify(this.tokens.get(key)));
        if (this.versions.get(key) !== version) return; // changed or deleted while encrypting

        const file = this._file(key);
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ cloudly: 'token', v: 1, safeStorage: Buffer.from(sealed).toString('base64') }));
        try {
            fs.renameSync(tmp, file);
        } finally {
            fs.rmSync(tmp, { force: true });
        }
    }

    // Account keys that have a token file for this provider ("<providerId>__<accountKey>.json").
    // Works before load(): the disk list is restored from it while main.js starts.
    listAccountKeys(providerId) {
        const prefix = `${providerId}__`;
        let names;
        try {
            names = fs.readdirSync(this.baseDir);
        } catch {
            return [];
        }
        return names
            .filter(n => n.startsWith(prefix) && n.endsWith('.json'))
            .map(n => n.slice(prefix.length, -'.json'.length))
            .filter(Boolean);
    }
}

function problem(code) {
    return Object.assign(new Error(code), { code });
}

function parseObject(text) {
    let value;
    try {
        value = JSON.parse(text);
    } catch {
        throw problem('NOT_JSON');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw problem('NOT_A_TOKEN');
    return value;
}

module.exports = { TokenStore };
