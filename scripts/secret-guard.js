'use strict';

// Fails a build that contains a secret (CL-012). The secrets are the values of secret-looking
// keys in the local config.json and .env. Every file of the build is searched for them, each
// file inside app.asar included, as UTF-8 and as UTF-16. Outside node_modules a build must also
// hold no config.json or .env and no "clientSecret": "<value>" literal.
// Reports name the key and the file, never the value.
//
// CLI: node scripts/secret-guard.js <build dir>      e.g. dist/win-unpacked

const fs = require('fs');
const path = require('path');

const SECRET_KEY = /secret|password|passwd|token|private|api[_-]?key/i;
const MIN_SECRET_LENGTH = 8;
const SECRET_LITERAL = /["']?client_?secret["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i;
const FORBIDDEN_NAMES = new Set(['config.json', '.env']);

function collectSecrets(projectDir) {
    const found = new Map(); // value -> name
    const add = (name, value) => {
        const v = typeof value === 'string' ? value.trim() : '';
        if (v.length >= MIN_SECRET_LENGTH && !found.has(v)) found.set(v, name);
    };

    const cfgFile = path.join(projectDir, 'config.json');
    if (fs.existsSync(cfgFile)) {
        let cfg;
        try {
            cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^﻿/, ''));
        } catch (e) {
            throw new Error(`config.json could not be read to check the build for secrets (${e.message}).`);
        }
        const walk = (node, at) => {
            if (Array.isArray(node)) {
                node.forEach((v, i) => walk(v, `${at}[${i}]`));
            } else if (node && typeof node === 'object') {
                for (const [k, v] of Object.entries(node)) {
                    const name = at ? `${at}.${k}` : k;
                    if (SECRET_KEY.test(k) && typeof v === 'string') add(`config.json ${name}`, v);
                    else walk(v, name);
                }
            }
        };
        walk(cfg, '');
    }

    const envFile = path.join(projectDir, '.env');
    if (fs.existsSync(envFile)) {
        // eslint-disable-next-line global-require
        const env = require('dotenv').parse(fs.readFileSync(envFile));
        for (const [k, v] of Object.entries(env)) {
            if (SECRET_KEY.test(k)) add(`.env ${k}`, v);
        }
    }

    return [...found].map(([value, name]) => ({ name, value }));
}

// Every file of the build as { label, inNodeModules, read() }. An .asar archive is read as its
// header (the file names) plus each packed file on its own, so the rules for node_modules hold
// inside it too; its unpacked files are found in the .asar.unpacked folder.
function* buildFiles(dir) {
    // eslint-disable-next-line global-require
    const asar = require('@electron/asar');
    const stack = [dir];
    while (stack.length) {
        const cur = stack.pop();
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
            const full = path.join(cur, entry.name);
            const rel = path.relative(dir, full);
            if (entry.isDirectory()) { stack.push(full); continue; }
            if (!entry.isFile()) continue;
            const inNodeModules = /(^|[\\/])node_modules([\\/]|$)/.test(rel);
            if (!entry.name.endsWith('.asar')) {
                yield { label: rel, name: entry.name, inNodeModules, read: () => fs.readFileSync(full) };
            } else {
                yield { label: `${rel} (header)`, name: entry.name, inNodeModules, read: () => Buffer.from(asar.getRawHeader(full).headerString, 'utf8') };
                for (const inner of asar.listPackage(full, { isPack: false })) {
                    const key = inner.replace(/^[\\/]+/, '');
                    const st = asar.statFile(full, key, false);
                    if (!st || st.files || st.link || st.unpacked) continue;
                    yield {
                        label: `${rel}:${key}`,
                        name: path.basename(key),
                        inNodeModules: /(^|[\\/])node_modules([\\/]|$)/.test(key),
                        read: () => asar.extractFile(full, key)
                    };
                }
            }
        }
    }
}

function scanBuild(dir, secrets) {
    const needles = secrets.map(s => ({ name: s.name, bufs: [Buffer.from(s.value, 'utf8'), Buffer.from(s.value, 'utf16le')] }));
    const findings = [];
    let files = 0;
    for (const f of buildFiles(dir)) {
        files++;
        const buf = f.read();
        for (const n of needles) {
            if (n.bufs.some(b => buf.indexOf(b) !== -1)) findings.push(`${f.label}: contains ${n.name}`);
        }
        if (!f.inNodeModules) {
            if (FORBIDDEN_NAMES.has(f.name.toLowerCase())) findings.push(`${f.label}: a ${f.name} must not be part of the build`);
            if (buf.length < 50 * 1024 * 1024 && SECRET_LITERAL.test(buf.toString('utf8'))) findings.push(`${f.label}: has a client secret literal`);
        }
    }
    return { files, findings };
}

function assertNoSecrets(buildDir, projectDir) {
    const secrets = collectSecrets(projectDir);
    const { files, findings } = scanBuild(buildDir, secrets);
    if (findings.length) {
        throw new Error(`The build contains secrets (CL-012), so it was stopped:\n  ${findings.join('\n  ')}`);
    }
    return { files, secrets: secrets.length };
}

module.exports = { collectSecrets, scanBuild, assertNoSecrets };

if (require.main === module) {
    const dir = process.argv[2];
    if (!dir || !fs.existsSync(dir)) {
        console.error('usage: node scripts/secret-guard.js <build dir>');
        process.exit(2);
    }
    try {
        const r = assertNoSecrets(path.resolve(dir), path.join(__dirname, '..'));
        console.log(`no secrets: ${r.files} files checked against ${r.secrets} secret values`);
    } catch (e) {
        console.error(e.message);
        process.exit(1);
    }
}
