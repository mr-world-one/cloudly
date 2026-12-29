'use strict';

// The OAuth settings that ship inside the app (CL-012): client IDs, redirect URIs, the
// Microsoft tenant, scopes and the callback port, and nothing else. Client secrets, and
// anything personal kept in the local config.json (disk aliases), never reach a build.
// The installed app signs in as a public client with PKCE (CL-010), so it needs no secret.

const fs = require('fs');
const path = require('path');

const PUBLIC_KEYS = {
    google: ['clientId', 'redirectUri', 'scopes'],
    microsoft: ['clientId', 'redirectUri', 'tenant', 'scopes']
};
const REQUIRED_KEYS = ['clientId', 'redirectUri'];
const OUT_FILE = path.join('build-gen', 'oauth-clients.json');

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

function pickPublic(section, keys) {
    const out = {};
    for (const key of keys) {
        const value = section ? section[key] : undefined;
        if (typeof value === 'string' && value.trim()) out[key] = value.trim();
        else if (Array.isArray(value) && value.every(v => typeof v === 'string')) out[key] = value.slice();
    }
    return out;
}

// Allow-list copy of cfg.oauth. Throws if a cloud has no client ID or redirect URI, because a
// build without them cannot sign in at all.
function publicOAuthConfig(cfg) {
    const oauth = (cfg && typeof cfg.oauth === 'object' && cfg.oauth) || {};
    const out = { oauth: {} };
    const port = Number(oauth.callbackPort);
    if (Number.isInteger(port) && port > 0 && port < 65536) out.oauth.callbackPort = port;
    const missing = [];
    for (const [cloud, keys] of Object.entries(PUBLIC_KEYS)) {
        out.oauth[cloud] = pickPublic(oauth[cloud], keys);
        for (const key of REQUIRED_KEYS) {
            if (!out.oauth[cloud][key]) missing.push(`oauth.${cloud}.${key}`);
        }
    }
    if (missing.length) {
        throw new Error(`config.json has no ${missing.join(', ')}: the build could not sign in to the cloud. Fill them in and build again.`);
    }
    return out;
}

function writePublicOAuthConfig(projectDir) {
    const source = path.join(projectDir, 'config.json');
    if (!fs.existsSync(source)) {
        throw new Error('config.json is missing: the OAuth client IDs for the build are read from it.');
    }
    const out = path.join(projectDir, OUT_FILE);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(publicOAuthConfig(readJson(source)), null, 2)}\n`, 'utf8');
    return out;
}

module.exports = { PUBLIC_KEYS, OUT_FILE, publicOAuthConfig, writePublicOAuthConfig };
