'use strict';

// Keeps a window on the app's own page (CL-009). The preload gives every page loaded in the
// window `window.api` (upload local files, open downloaded files, ...). Without this guard a
// script that got into the renderer, a link, or a file dropped on the window could navigate
// it to another page, local or remote, which would then get `window.api` as well.

const { pathToFileURL } = require('url');

function withoutHash(url) {
    const u = new URL(url);
    u.hash = '';
    return u.href;
}

function lockToPage(webContents, pagePath) {
    const allowed = withoutHash(pathToFileURL(pagePath).href);
    const isAllowed = (url) => {
        try { return withoutHash(url) === allowed; } catch { return false; }
    };
    const block = (event, url) => {
        if (isAllowed(url)) return;
        event.preventDefault();
        console.warn('[window-guard] blocked navigation to', url);
    };

    webContents.on('will-navigate', block);
    webContents.on('will-redirect', block);
    // The app opens no windows of its own; OAuth uses the system browser (shell.openExternal).
    webContents.setWindowOpenHandler(({ url }) => {
        console.warn('[window-guard] blocked a new window for', url);
        return { action: 'deny' };
    });
    webContents.on('will-attach-webview', (event) => event.preventDefault());
}

module.exports = { lockToPage };
