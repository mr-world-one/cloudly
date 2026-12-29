const fs = require('fs');
const path = require('path');

function readJsonIfExists(p) {
    try {
        if (!p) return null;
        if (!fs.existsSync(p)) return null;
        const raw = fs.readFileSync(p, 'utf8');
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function normalizeStr(v) {
    if (v === undefined || v === null) return '';
    return String(v).trim();
}

function pickFirst(...vals) {
    for (const v of vals) {
        const s = normalizeStr(v);
        if (s) return s;
    }
    return '';
}

// The installed app takes its OAuth settings only from resources/oauth-clients.json, which the
// build writes: client IDs, redirect URIs, tenant, scopes, port, no secrets (CL-012). A
// config.json or .env in the working folder or next to the exe, CLOUDLY_CONFIG_PATH or an
// OAuth environment variable would otherwise swap its OAuth clients for someone else's
// (CL-016). Development keeps the local config.json and .env.
const PACKAGED = (() => {
    try {
        const { app } = require('electron'); // under plain Node this is the path of electron.exe
        return !!(app && app.isPackaged);
    } catch {
        return false;
    }
})();

// An environment variable that may change the settings: in development only.
function devEnv(name) {
    return PACKAGED ? undefined : process.env[name];
}

function loadConfig() {
    if (PACKAGED) {
        return readJsonIfExists(process.resourcesPath ? path.join(process.resourcesPath, 'oauth-clients.json') : null) || {};
    }
    return readJsonIfExists(process.env.CLOUDLY_CONFIG_PATH)
        || readJsonIfExists(path.join(process.cwd(), 'config.json'))
        || readJsonIfExists(path.join(__dirname, '..', 'config.json'))
        || {};
}

const _cfg = loadConfig();

function getConfig() {
    return _cfg || {};
}

function getOAuthConfig(providerId) {
    const cfg = getConfig();
    const oauth = (cfg && cfg.oauth) ? cfg.oauth : {};
    if (providerId === 'google') return oauth.google || {};
    if (providerId === 'onedrive' || providerId === 'microsoft') return oauth.microsoft || {};
    return {};
}

function getOAuthCallbackPort() {
    const cfg = getConfig();
    const oauth = (cfg && cfg.oauth) ? cfg.oauth : {};
    const fromCfg = oauth.callbackPort;
    const fromEnv = devEnv('OAUTH_CALLBACK_PORT');
    const n = Number(fromEnv || fromCfg);
    return Number.isFinite(n) && n > 0 ? n : 42813;
}

function resolveOAuthValue(providerId, key, envName) {
    const fromEnv = devEnv(envName);
    const fromCfg = getOAuthConfig(providerId)[key];
    return pickFirst(fromEnv, fromCfg);
}

module.exports = {
    PACKAGED,
    devEnv,
    getConfig,
    getOAuthConfig,
    getOAuthCallbackPort,
    resolveOAuthValue
};
