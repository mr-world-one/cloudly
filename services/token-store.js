const fs = require('fs');
const path = require('path');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function defaultBaseDir() {
  // Prefer Electron userData if available to avoid writing into Program Files / portable dir.
  try {
    // eslint-disable-next-line global-require
    const electron = require('electron');
    const app = electron && electron.app;
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'tokens');
    }
  } catch {
    // ignore
  }

  // Fallback to cwd for non-electron contexts
  return path.join(process.cwd(), 'tokens');
}

class TokenStore {
  constructor(baseDir = defaultBaseDir()) {
    this.baseDir = baseDir;
    ensureDir(this.baseDir);

    try {
      if (!global.__cloudlyTokenStoreLogged) {
        global.__cloudlyTokenStoreLogged = true;
        console.log('[TokenStore] baseDir =', this.baseDir);
      }
    } catch { /* ignore */ }
  }

  file(key) {
    // key already includes provider/account info
    return path.join(this.baseDir, `${key}.json`);
  }

  _key(providerId, accountKey) {
    const a = (accountKey || '').toString().trim();
    return a ? `${providerId}__${a}` : String(providerId);
  }

  read(providerId, accountKey = '') {
    const key = this._key(providerId, accountKey);
    const f = this.file(key);
    if (fs.existsSync(f)) {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    }

    // Legacy migration (single-account only): if no accountKey, try providerId.json.
    // Do NOT fall back across accounts, otherwise every account can appear connected.
    if (!accountKey) {
      const legacy = this.file(String(providerId));
      if (fs.existsSync(legacy)) {
        return JSON.parse(fs.readFileSync(legacy, 'utf8'));
      }
    }

    return null;
  }

  write(providerId, accountKey = '', token) {
    const key = this._key(providerId, accountKey);
    const f = this.file(key);
    ensureDir(this.baseDir);
    fs.writeFileSync(f, JSON.stringify(token, null, 2), 'utf8');
  }

  delete(providerId, accountKey = '') {
    const key = this._key(providerId, accountKey);
    const f = this.file(key);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }

  exists(providerId, accountKey = '') {
    const key = this._key(providerId, accountKey);
    return fs.existsSync(this.file(key));
  }

  // Account keys that have a token file for this provider ("<providerId>__<accountKey>.json").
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

module.exports = { TokenStore };
