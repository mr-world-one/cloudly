'use strict';

// Every IPC call is checked here before its handler runs (CL-014).
//
// 1. Who calls. Only the top frame of the main window, showing the app's own page. A call
//    from another window, a subframe, another page or a frame that is already gone is
//    refused with IPC_FORBIDDEN, and the handler does not run.
// 2. What it sends. Each channel declares its fields. A value of the wrong type or shape is
//    refused with IPC_BAD_INPUT, and the handler gets only the declared fields, checked.
//
// The page is trusted only this far: a script that got into it can call window.api with
// any arguments. So the page never hands main a local path or a URL; paths come from a
// dialog or from webUtils in the preload, and main gives the page one-time tokens instead.

const path = require('path');
const { fileURLToPath } = require('url');
const { isDiskId, isItemId, MAX_ITEM_ID } = require('./ids.js');

function ipcError(code, detail) {
    return Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code });
}

function samePath(a, b) {
    const na = path.resolve(a);
    const nb = path.resolve(b);
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

// Returns why the call is refused, or null. The frame's URL is compared as a file path
// (fileURLToPath decodes it), so a space or Cyrillic letters in the install path match
// however Chromium happens to percent-encode them.
function senderProblem(event, webContents, pagePath) {
    // Read senderFrame first and only once: since Electron 33 it is null once the frame
    // has navigated away or been destroyed.
    const frame = event ? event.senderFrame : null;
    if (!webContents || !event || event.sender !== webContents) return 'not the main window';
    if (!frame) return 'the frame is gone';
    const main = webContents.mainFrame;
    if (frame.parent || !main || frame.processId !== main.processId || frame.routingId !== main.routingId) {
        return 'not the top frame';
    }
    let url;
    try { url = new URL(frame.url); } catch { return 'no page URL'; }
    if (url.protocol !== 'file:') return `page ${url.protocol}//${url.host}`;
    let file;
    try { file = fileURLToPath(url); } catch { return 'a bad file URL'; }
    if (!samePath(file, pagePath)) return 'another page';
    return null;
}

// --- field validators: (value, name) => checked value, or throw IPC_BAD_INPUT ----------

const CONTROL = /[\u0000-\u001f\u007f]/;

function bad(name, why) {
    return ipcError('IPC_BAD_INPUT', `${name} ${why}`);
}

const f = {
    diskId: (v, name) => {
        if (!isDiskId(v)) throw bad(name, 'is not a disk id');
        return v;
    },
    itemId: (v, name) => {
        if (!isItemId(v)) throw bad(name, 'is not an item id');
        return v;
    },
    hex: (length) => (v, name) => {
        if (typeof v !== 'string' || v.length !== length || !/^[0-9a-f]+$/.test(v)) throw bad(name, 'is not a token');
        return v;
    },
    // A line of text: no control characters, at most `max` characters; `nonEmpty` also
    // refuses one that is only spaces.
    text: (max, { nonEmpty = false } = {}) => (v, name) => {
        if (typeof v !== 'string') throw bad(name, 'is not text');
        if (v.length > max) throw bad(name, `is longer than ${max}`);
        if (CONTROL.test(v)) throw bad(name, 'has control characters');
        if (nonEmpty && !v.trim()) throw bad(name, 'is empty');
        return v;
    },
    pattern: (re) => (v, name) => {
        if (typeof v !== 'string' || !re.test(v)) throw bad(name, 'has a wrong format');
        return v;
    },
    int: (min, max) => (v, name) => {
        if (!Number.isSafeInteger(v) || v < min || v > max) throw bad(name, `is not a whole number ${min}..${max}`);
        return v;
    },
    bool: (v, name) => {
        if (typeof v !== 'boolean') throw bad(name, 'is not true/false');
        return v;
    },
    oneOf: (values) => (v, name) => {
        if (!values.includes(v)) throw bad(name, `is not one of ${values.join(', ')}`);
        return v;
    },
    // undefined or null means "not given": the field gets `fallback` (or stays out). An
    // object fallback is copied for each call, so a handler that changes it changes only
    // its own copy.
    optional: (check, fallback) => (v, name) => {
        if (v === undefined || v === null) return (fallback && typeof fallback === 'object') ? { ...fallback } : fallback;
        return check(v, name);
    },
    // A nested object with its own fields; fields it does not declare are dropped.
    object: (schema) => (v, name) => checkObject(schema, v, name),
    // An array of at most `max` values, each one checked.
    list: (check, max) => (v, name) => {
        if (!Array.isArray(v)) throw bad(name, 'is not a list');
        if (v.length > max) throw bad(name, `has more than ${max} items`);
        return v.map((x, i) => check(x, `${name}[${i}]`));
    }
};

function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

function checkObject(schema, value, name) {
    if (!isPlainObject(value)) throw bad(name, 'is not an object');
    const out = {};
    for (const key of Object.keys(schema)) {
        const checked = schema[key](value[key], `${name}.${key}`);
        if (checked !== undefined) out[key] = checked;
    }
    return out;
}

// --- the guard ------------------------------------------------------------------------

function createIpcGuard({ ipcMain, pagePath, getWebContents }) {
    const channels = new Map();

    // schema: null for a channel without arguments (the handler gets nothing), else an
    // object of field validators.
    function handle(channel, schema, fn) {
        if (channels.has(channel)) throw new Error(`IPC channel ${channel} registered twice`);
        channels.set(channel, schema);
        ipcMain.handle(channel, (event, payload) => {
            const problem = senderProblem(event, getWebContents(), pagePath);
            if (problem) {
                console.warn(`[ipc-guard] refused ${channel}: ${problem}`);
                throw ipcError('IPC_FORBIDDEN', channel);
            }
            let args;
            try {
                args = schema ? checkObject(schema, payload, channel) : undefined;
            } catch (e) {
                console.warn(`[ipc-guard] refused ${channel}: ${e.message}`);
                throw e;
            }
            return fn(event, args);
        });
    }

    return { handle, channels: () => [...channels.keys()] };
}

module.exports = { createIpcGuard, f, senderProblem, MAX_ITEM_ID };
