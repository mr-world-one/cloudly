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

function loadConfig() {
    const cwd = process.cwd();

    // 1) CLOUDLY_CONFIG_PATH (explicit)
    const explicitPath = process.env.CLOUDLY_CONFIG_PATH;
    const explicit = readJsonIfExists(explicitPath);
    if (explicit) return explicit;

    // 2) config.json next to current working directory (portable/unpacked)
    const local = readJsonIfExists(path.join(cwd, 'config.json'));
    if (local) return local;

    // 3) the public OAuth settings of an installed app: client IDs, redirect URIs, tenant,
    //    scopes, port; no secrets (CL-012). The build writes them into resources.
    try {
        const fromResources = readJsonIfExists(process.resourcesPath ? path.join(process.resourcesPath, 'oauth-clients.json') : null);
        if (fromResources) return fromResources;
    } catch {
        // ignore
    }

    // 4) config.json next to the executable (portable workflows)
    try {
        // Lazy-require to avoid hard dependency during tooling/tests
        // eslint-disable-next-line global-require
        const electron = require('electron');
        const app = electron && (electron.app || (electron.remote && electron.remote.app));
        if (app && typeof app.getPath === 'function') {
            const exe = app.getPath('exe');
            const exeDir = exe ? path.dirname(exe) : null;
            const fromExeDir = readJsonIfExists(exeDir ? path.join(exeDir, 'config.json') : null);
            if (fromExeDir) return fromExeDir;
        }
    } catch {
        // ignore
    }

    // 5) config.json next to this file (dev/fallback)
    const adjacent = readJsonIfExists(path.join(__dirname, '..', 'config.json'));
    if (adjacent) return adjacent;

    return {};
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
    const fromEnv = process.env.OAUTH_CALLBACK_PORT;
    const n = Number(fromEnv || fromCfg);
    return Number.isFinite(n) && n > 0 ? n : 42813;
}

function resolveOAuthValue(providerId, key, envName) {
    const fromEnv = process.env[envName];
    const fromCfg = getOAuthConfig(providerId)[key];
    return pickFirst(fromEnv, fromCfg);
}

module.exports = {
    getConfig,
    getOAuthConfig,
    getOAuthCallbackPort,
    resolveOAuthValue
};
