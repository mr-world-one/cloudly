const { app, BrowserWindow, ipcMain, shell, Tray, Menu, dialog, nativeImage, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const dotenv = require('dotenv');
const archiver = require('archiver');
const { pipeline, finished } = require('stream/promises');
const { once } = require('events');
const { Readable, Transform, PassThrough } = require('stream');
const sanitizeFilename = require('sanitize-filename');
const mime = require('mime-types');

const { VirtualFS, roomFor } = require('./services/vfs.service.js');
const { TokenStore } = require('./services/token-store.js');
const { lockToPage } = require('./services/window-guard.js');
const { startOAuthCallbackServer } = require('./services/oauth-callback-server.js');
const { getOAuthCallbackPort } = require('./services/config.js');
const { toNodeReadable, chainStreams, createTransferWatchdog } = require('./services/stream-utils.js');
const cloudlyNames = require('./services/cloudly-names.js');
const { createIpcGuard, f } = require('./services/ipc-guard.js');
const { partialPathFor, checkReplaceable, replaceWith } = require('./services/safe-save.js');

// .env only in development: next to an installed app it could swap its OAuth clients (CL-016).
if (!app.isPackaged) dotenv.config();

// The disk list survives restarts (CL-006); disk adapters share one token store, encrypted
// by the OS (CL-011).
const tokenStore = new TokenStore(path.join(app.getPath('userData'), 'tokens'), safeStorage);
// Here, not with the other alias code below: the disk list reads it at start (CL-118).
const diskAliasesPath = path.join(app.getPath('userData'), 'disk-aliases.json');
// A cloud dropped a sign-in (expired, revoked): the page redraws that disk as not connected
// right away, as after a disconnect (CL-117). The account key of a token is its disk id.
tokenStore.onLost = (providerId, diskId) => {
    if (diskId && win && !win.isDestroyed()) win.webContents.send('auth-updated', { providerId: diskId });
};
const vfs = new VirtualFS({
    diskStorePath: path.join(app.getPath('userData'), 'disks.json'),
    leftoverStorePath: path.join(app.getPath('userData'), 'leftovers.json'),
    tokenStore,
    namedDiskIds: Object.keys(readDiskAliases())
});

let win;
let tray;
// true once the app quits (the window may close), 'exiting' once exitApp runs.
let quitting = false;
let oauthServer;

// IPC is accepted only from the main window showing this page, with checked arguments (CL-014).
const PAGE_PATH = path.join(__dirname, 'renderer', 'index.html');
const ipc = createIpcGuard({
    ipcMain,
    pagePath: PAGE_PATH,
    getWebContents: () => (win && !win.isDestroyed() ? win.webContents : null)
});
const MAX_NAME = 1024; // file, folder and suggested names from the page

const dragCache = new Map();

const jobs = new Map(); // jobId -> { canceled: boolean }

// progress throttling per job
const lastProgressAt = new Map(); // jobId -> { at: ms, label }
const PROGRESS_MIN_INTERVAL_MS = 80;

function newJob() {
    const id = crypto.randomBytes(8).toString('hex');
    jobs.set(id, { canceled: false });
    lastProgressAt.set(id, { at: 0, label: null });
    return id;
}

function isJobCanceled(jobId) {
    const j = jobs.get(jobId);
    return !!(j && j.canceled);
}

// Opens a provider download supervised by a watchdog: cancel aborts it promptly and a dead
// connection (no data for vfs.stallTimeoutMs) fails it instead of hanging forever.
// Returns { meta, stream, watchdog }; the caller must call closeDownload() when done.
async function openDownload(disk, fileId, jobId, label) {
    const watchdog = createTransferWatchdog({
        isCanceled: () => isJobCanceled(jobId),
        stallTimeoutMs: vfs.stallTimeoutMs,
        label
    });
    watchdog.arm();
    try {
        const meta = await vfs.downloadStream(disk, fileId, { signal: watchdog.signal });
        const stream = watchdog.attach(toNodeReadable(meta && meta.stream));
        if (watchdog.reason) throw watchdog.reason;
        return { meta, stream, watchdog };
    } catch (e) {
        const reason = watchdog.reason;
        watchdog.dispose();
        throw reason || e;
    }
}

function closeDownload(dl) {
    if (!dl) return;
    dl.watchdog.dispose(); // releases the HTTP request if it is still in flight
    if (dl.stream && !dl.stream.destroyed) dl.stream.destroy();
}

// Passes a read of the local file through, and fails it at its end when the file changed since
// `before` (its fs.Stats): size or time of the last change. A file rewritten in place while it
// was read would otherwise be stored as a mix of its old and new content (CL-089). The check
// comes before the end of the stream, so the cloud makes no file of it.
function unchangedSince(filePath, before) {
    return new Transform({
        transform(chunk, _enc, cb) { cb(null, chunk); },
        flush(cb) {
            fs.stat(filePath, (err, now) => {
                if (err) return cb(err);
                if (now.size === before.size && now.mtimeMs === before.mtimeMs) return cb();
                cb(Object.assign(new Error('UPLOAD_FILE_CHANGED: the local file changed while it was read'), { code: 'UPLOAD_FILE_CHANGED' }));
            });
        }
    });
}

// Uploads a local file stream. Cancel or a local read error must abort the HTTP request
// itself: googleapis forwards the body with .pipe(), so a failed body alone leaves the
// request (and this handler) waiting forever. stat: the file as it was chosen (CL-089).
async function uploadLocalStream(disk, { filePath, stat, folderId, name, mimeType, size, jobId, label }) {
    const source = fs.createReadStream(filePath);
    const prog = createProgressStream({ jobId, label, totalBytes: size });
    const watchdog = createTransferWatchdog({ isCanceled: () => isJobCanceled(jobId) });
    // A premature close means the provider stopped reading on its own; it reports its own error.
    const body = watchdog.attach(chainStreams(source, unchangedSince(filePath, stat), prog, (err) => {
        if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') watchdog.abort(err);
    }));
    // A request the cloud did not take is tried again (CL-080): the page says when.
    const onRetry = ({ waitMs }) => sendProgress({
        jobId,
        label: waitMs > 0 ? `I18N:transfer.retrying/${Math.ceil(waitMs / 1000)}/${name}` : `I18N:transfer.retryingNow/${name}`,
        transferred: prog.transferred(),
        total: size,
        done: false
    });
    try {
        return await vfs.uploadStream(disk, { folderId, name, mimeType, size, stream: body, signal: watchdog.signal, onRetry, onProgress: (sent) => prog.report(sent) });
    } catch (e) {
        throw watchdog.reason || e;
    } finally {
        watchdog.dispose();
        source.destroy(); // release the file handle even if the provider stopped reading early
    }
}

function cancelJob(id) {
    const j = jobs.get(id);
    if (j) j.canceled = true;
}

// when finishing a job, remove throttle entry too
// NOTE: call this instead of jobs.delete(jobId)
function finishJob(jobId) {
    jobs.delete(jobId);
    lastProgressAt.delete(jobId);
    dropHeldProgress(jobId);
}

// The last byte progress of a job held back by the throttle, sent once the interval is over:
// the bar would otherwise show the first value of a burst until the next event (CL-102).
const heldProgress = new Map(); // jobId -> { payload, timer }

function dropHeldProgress(jobId) {
    const held = heldProgress.get(jobId);
    if (!held) return;
    clearTimeout(held.timer);
    heldProgress.delete(jobId);
}

function sendProgress(payload) {
    if (!win || win.isDestroyed()) return;

    // throttle high-frequency byte progress; a new label (a part tried again, CL-081) always goes
    const jobId = payload && payload.jobId;
    if (jobId && payload && payload.done === false && typeof payload.transferred === 'number') {
        const now = Date.now();
        const last = lastProgressAt.get(jobId);
        if (last && now - last.at < PROGRESS_MIN_INTERVAL_MS && last.label === payload.label) {
            const held = heldProgress.get(jobId);
            if (held) held.payload = payload;
            else {
                const timer = setTimeout(() => {
                    const h = heldProgress.get(jobId);
                    heldProgress.delete(jobId);
                    if (h && jobs.has(jobId)) sendProgress(h.payload);
                }, PROGRESS_MIN_INTERVAL_MS - (now - last.at));
                heldProgress.set(jobId, { payload, timer });
            }
            return;
        }
        lastProgressAt.set(jobId, { at: now, label: payload.label });
    }
    // anything that goes replaces what was held back: it is newer
    if (jobId) dropHeldProgress(jobId);

    win.webContents.send('transfer-progress', payload);
}

function safeFilename(name) {
    const fallback = `file-${Date.now()}`;
    const raw = (name || '').toString().trim() || fallback;

    const cleaned = raw
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/[\u0000-\u001f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim();

    const base = cleaned || fallback;
    const reserved = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
    const finalName = reserved.test(base) ? `${base}_` : base;

    if (finalName.length > 120) {
        const ext = path.extname(finalName);
        const stem = path.basename(finalName, ext);
        return stem.slice(0, 120 - ext.length) + ext;
    }

    return finalName;
}

function safeZipPath(relPath) {
    // Keep folder structure but sanitize each segment so Windows extract won't break.
    const norm = String(relPath || '').replace(/\\/g, '/');
    const parts = norm.split('/').filter(Boolean);
    const safeParts = parts.map((p) => {
        const cleaned = sanitizeFilename(p, { replacement: '_' });
        return cleaned || 'item';
    });
    return safeParts.join('/');
}

function tryUnlink(filePath) {
    try {
        if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
        // ignore
    }
}

// Files opened or dragged out of Cloudly are downloaded here, each into a folder of its own so
// that it keeps its name (CL-015). What is older than OPEN_TEMP_MAX_AGE_MS goes at the next
// start: by then the program that opened it is done with it.
const OPEN_TEMP_DIR = path.join(os.tmpdir(), 'cloudly-open');
const OPEN_TEMP_MAX_AGE_MS = 12 * 60 * 60 * 1000;

function uniqueTempPath(originalName) {
    const dir = path.join(OPEN_TEMP_DIR, crypto.randomBytes(6).toString('hex'));
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, safeFilename(originalName));
}

// A temp file of uniqueTempPath, with its folder.
function discardTemp(filePath) {
    if (!filePath || path.dirname(path.dirname(filePath)) !== OPEN_TEMP_DIR) return;
    try { fs.rmSync(path.dirname(filePath), { recursive: true, force: true }); } catch { /* in use: the next start */ }
}

function cleanOpenTemp() {
    let names = [];
    try { names = fs.readdirSync(OPEN_TEMP_DIR); } catch { return; }
    for (const name of names) {
        const p = path.join(OPEN_TEMP_DIR, name);
        try {
            if (Date.now() - fs.statSync(p).mtimeMs > OPEN_TEMP_MAX_AGE_MS) fs.rmSync(p, { recursive: true, force: true });
        } catch { /* still open in a program: the next start */ }
    }
}

// Windows treats the file as one from the internet (Mark of the Web), as a browser download:
// SmartScreen asks before a program in it runs, Office opens it in Protected View (CL-015).
function markFromInternet(filePath) {
    if (process.platform !== 'win32') return;
    try {
        fs.writeFileSync(`${filePath}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    } catch (e) {
        console.warn('[open] no Mark of the Web on', path.basename(filePath), e.code || e.message); // not NTFS
    }
}

// The bar follows the bytes read from the file, or, once the provider says how much it has sent
// (report), those: a provider that sends the file in pieces reads a piece before it sends it.
function createProgressStream({ jobId, label, totalBytes }) {
    let transferred = 0;
    let sentBytes = null; // null: the provider does not report
    const startedAt = Date.now();
    const send = (bytes) => {
        const elapsedMs = Math.max(1, Date.now() - startedAt);
        sendProgress({
            jobId,
            label,
            transferred: bytes,
            total: totalBytes,
            bytesPerSec: Math.round((bytes / elapsedMs) * 1000),
            done: false
        });
    };

    const stream = new Transform({
        transform(chunk, _enc, cb) {
            const j = jobs.get(jobId);
            if (j && j.canceled) {
                cb(new Error('CANCELED'));
                return;
            }

            transferred += chunk.length;
            if (sentBytes === null) send(transferred);

            cb(null, chunk);
        }
    });
    // bytes so far, for a notice of a retry
    stream.transferred = () => (sentBytes === null ? transferred : sentBytes);
    stream.report = (bytes) => {
        sentBytes = bytes;
        send(bytes);
    };
    return stream;
}

// The OAuth callback server listens only while a sign-in is pending (CL-010): start-auth
// starts it, and it closes once no disk waits for an answer any more (a few seconds later,
// so the browser still gets the result page and its logo).
const OAUTH_SERVER_LINGER_MS = 5000;
let oauthServerStarting = null;

function anySignInPending() {
    return Object.values(vfs.adapters || {}).some(a => a && typeof a.hasPendingSignIn === 'function' && a.hasPendingSignIn());
}

function closeOAuthServerIfIdle() {
    if (!oauthServer || oauthServerStarting || anySignInPending()) return;
    const server = oauthServer;
    oauthServer = null;
    try {
        server.close();
        // Node 18 (Electron 25) keeps idle keep-alive connections of a closed server open.
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    } catch { /* ignore */ }
    console.log('OAuth callback server closed: no sign-in is pending');
}

function scheduleOAuthServerCheck(delayMs = OAUTH_SERVER_LINGER_MS) {
    const timer = setTimeout(closeOAuthServerIfIdle, Math.max(0, delayMs));
    if (timer && typeof timer.unref === 'function') timer.unref();
}

async function ensureOAuthServer() {
    if (oauthServer) return oauthServer;
    if (!oauthServerStarting) {
        oauthServerStarting = startOAuthServer().finally(() => { oauthServerStarting = null; });
    }
    return await oauthServerStarting;
}

async function startOAuthServer() {
    const preferredPort = getOAuthCallbackPort();

    const tryStart = async (port) => {
        return await startOAuthCallbackServer({
            port,
            getLang: () => uiLang, // the browser page speaks the language of the app (CL-119)
            onCallback: async ({ providerId, params }) => {
                try {
                    // The disk travels in state, "cloudly:<diskId>:<random>" (CL-010); the adapter
                    // checks the whole value. Without such a state nothing can be routed or connected.
                    const m = /^cloudly:([a-z]+-[1-9]\d*):[0-9a-f]{32}$/.exec(String((params && params.state) || ''));
                    if (!m) {
                        throw new Error('OAUTH_STATE_INVALID: this answer does not belong to a sign-in Cloudly started, so it was ignored.');
                    }
                    const diskId = m[1];
                    const adapter = vfs.adapters && vfs.adapters[diskId];
                    if (!adapter || typeof adapter.completeAuth !== 'function') {
                        console.warn('[oauth] No adapter to complete auth for', diskId);
                        // Usually the disk was removed while its sign-in page was open. Say so in
                        // the browser instead of showing a success page for a sign-in that went nowhere.
                        throw new Error('OAUTH_NO_DISK: this drive is no longer in Cloudly (it was probably removed), so nothing was connected. Add a drive in Cloudly and connect it.');
                    }
                    if (adapter.id !== providerId) {
                        throw new Error('OAUTH_STATE_INVALID: this answer came back for a different cloud than the sign-in Cloudly started, so it was ignored.');
                    }
                    await adapter.completeAuth(params);
                    if (win && !win.isDestroyed()) {
                        win.webContents.send('auth-updated', { providerId: diskId });
                    }
                } catch (e) {
                    console.error('OAuth callback error', e);
                    throw e; // let callback server show error page
                } finally {
                    scheduleOAuthServerCheck();
                }
            }
        });
    };

    // If port is in use (e.g. multiple app instances), try a few next ports.
    let lastErr = null;
    for (let i = 0; i < 10; i++) {
        const port = preferredPort + i;
        try {
            oauthServer = await tryStart(port);
            console.log(`OAuth callback server listening on http://localhost:${port}`);
            return oauthServer;
        } catch (e) {
            lastErr = e;
            const code = e && e.code ? String(e.code) : '';
            const msg = e && e.message ? String(e.message) : '';
            if (code === 'EADDRINUSE' || msg.includes('EADDRINUSE') || msg.includes('address already in use')) {
                continue;
            }
            break;
        }
    }

    console.error('Failed to start OAuth callback server', lastErr);
    throw lastErr;
}

function createWindow() {
    console.log('createWindow called');
    win = new BrowserWindow({
        width: 1200,
        height: 800,
        show: false,
        webPreferences: {
            preload: path.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true // the default since Electron 20; stated so an upgrade cannot drop it
        }
    });

    // Hide default menu bar for end-users (Windows/Linux). Keep menus in dev if desired.
    // Also remove the application menu so Electron doesn't render File/Edit/View.
    if (app.isPackaged) {
        try {
            Menu.setApplicationMenu(null);
            win.setMenuBarVisibility(false);
            win.setAutoHideMenuBar(true);
            win.setMenu(null);
        } catch {
            // ignore
        }
    }

    // The window never leaves our page: other pages would get window.api from the preload (CL-009).
    const pagePath = PAGE_PATH;
    lockToPage(win.webContents, pagePath);
    win.loadFile(pagePath);

    win.once('ready-to-show', () => {
        console.log('window ready-to-show');
        win.show();
    });

    // Closing the window keeps Cloudly in the tray. Not when the app quits (Exit, shutdown or
    // sign-out of Windows, Cmd+Q), and not without a tray icon: then it is the only way out
    // (CL-029, CL-073).
    win.on('close', (e) => {
        if (quitting) return;
        e.preventDefault();
        if (tray) win.hide();
        else exitApp();
    });
    win.on('session-end', () => { quitting = true; }); // Windows is shutting down: let the window close
}

// A tray icon of tray size, not the big logo: the .ico on Windows holds every size and Windows
// picks one; macOS gets 16 px, Linux 32 px.
function trayImage() {
    const file = { win32: 'icon.ico', darwin: 'icon_16.png' }[process.platform] || 'icon_32.png';
    const image = nativeImage.createFromPath(path.join(__dirname, 'assets', file));
    return image.isEmpty() ? null : image;
}

function createTray() {
    const image = trayImage();
    if (!image) {
        console.warn('Tray icon not found - skipping tray creation; closing the window quits');
        return;
    }
    tray = new Tray(image);
    tray.setToolTip('Cloudly');
    updateTrayMenu();

    tray.on("click", () => {
        win.isVisible() ? win.hide() : win.show();
    });
}

// How long Exit waits for the transfers it stopped to remove their partial files (CL-107).
const EXIT_CANCEL_WAIT_MS = 3000;
let exitAsking = false;

// Exit while transfers run asks first: one click must not throw away an upload of hours
// (CL-107). Not at the end of a Windows session: there is no time to ask. The transfers it
// stops get a moment to remove their partial files; a failed distributed upload is cleaned up
// at the next start (CL-085). Token saves run in the background (CL-011): they get to finish,
// but Exit does not wait for ever.
async function exitApp() {
    // the end of a Windows session goes on also while the question is shown
    if (quitting === 'exiting' || (exitAsking && quitting !== true)) return;
    const running = [...jobs.values()].filter(j => !j.quiet).length; // not a drag's quiet fetch (CL-025)
    if (running > 0 && quitting !== true) {
        exitAsking = true;
        let stop = false;
        try {
            const opts = {
                type: 'warning',
                title: 'Cloudly',
                message: uiText('exitTransfersMessage'),
                detail: uiText('exitTransfersDetail').replace('{0}', String(running)),
                buttons: [uiText('exitStop'), uiText('exitKeep')],
                defaultId: 1,
                cancelId: 1,
                noLink: true
            };
            // over the window when it is shown; with the window hidden or minimized, on its own
            const parent = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() ? win : null;
            const { response } = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts);
            stop = response === 0;
        } catch (e) {
            console.error('[exit] the question could not be shown', e);
        } finally {
            exitAsking = false;
        }
        if (!stop) return;
    }
    quitting = 'exiting';
    for (const j of jobs.values()) j.canceled = true;
    const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const transfersEnded = (async () => {
        const until = Date.now() + EXIT_CANCEL_WAIT_MS;
        while (jobs.size > 0 && Date.now() < until) await wait(50);
    })();
    await Promise.all([Promise.race([tokenStore.flush(), wait(5000)]), transfersEnded]);
    app.exit();
}

// app.quit() from outside the tray menu (Cmd+Q, the end of a Windows session) goes the same way.
app.on('before-quit', (e) => {
    if (quitting === 'exiting') return;
    e.preventDefault();
    exitApp();
});
app.on('activate', () => { if (win && !win.isDestroyed()) win.show(); }); // macOS: click on the Dock icon

const LEFTOVER_CLEANUP_DELAY_MS = 5000;

// Ensure single instance to avoid OAuth callback port conflicts and duplicated background services.
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        try {
            if (win && !win.isDestroyed()) {
                if (!win.isVisible()) win.show();
                if (win.isMinimized()) win.restore();
                win.focus();
            }
        } catch {
            // ignore
        }
    });
}

app.whenReady().then(async () => {
    if (!gotTheLock) return; // this instance is quitting (CL-028): no window, no user data touched
    try {
        console.log('[paths] userData =', app.getPath('userData'));
    } catch { /* ignore */ }

    // The only instance: a disk list rebuilt without disks.json is written now (CL-118).
    vfs.saveRestoredList();
    // The page asks for disk states as soon as it loads: decrypt the tokens first (CL-011).
    await tokenStore.load();
    // No OAuth server here: it runs only while a sign-in is pending (CL-010).
    createWindow();
    createTray();
    // What distributed uploads that failed, or were cut off by a quit, left in the clouds
    // (CL-085): removed in the background once the window has had its first lists.
    setTimeout(() => {
        vfs.cleanUpLeftovers().catch(() => { /* logged inside */ });
        cleanOpenTemp();
    }, LEFTOVER_CLEANUP_DELAY_MS);
});

ipc.handle('cancel-transfer', { jobId: f.hex(16) }, (_, { jobId }) => {
    cancelJob(jobId);
    return { ok: true };
});

ipc.handle('list-disks', null, () => vfs.listDisks());

ipc.handle('list-files', {
    disk: f.diskId,
    folderId: f.optional(f.itemId, 'root'),
    options: f.optional(f.object({ pageSize: f.optional(f.int(1, 1000)), pageToken: f.optional(f.text(8192)) }), {})
}, async (_, { disk, folderId, options }) => {
    const res = await vfs.listFiles(disk, folderId, options || {});
    const items = (res && res.items) ? res.items : [];

    // Hide internal part files; show manifests as virtual files.
    const virtuals = [];
    const filtered = [];

    for (const it of items) {
        const n = it.name || '';
        if (cloudlyNames.isPartName(n)) {
            // hide internal chunks
            continue;
        }

        if (cloudlyNames.isManifestName(n)) {
            // represent as a single virtual file (downloadable)
            const displayName = cloudlyNames.displayNameFromManifestName(n);
            virtuals.push({
                ...it,
                type: 'file',
                isDistributed: true,
                manifestFileId: it.id,
                displayName,
                name: displayName,
                mimeType: 'cloudly/distributed',
                // show total size (renderer may augment with local usage)
                size: undefined
            });
            continue;
        }

        filtered.push(it);
    }

    return { ...res, items: [...virtuals, ...filtered] };
});

ipc.handle('list-all-items', { options: f.optional(f.object({ pageSize: f.optional(f.int(1, 1000)) }), {}) }, async (_, { options }) => {
    const res = await vfs.listAllItems(options || {});
    const items = (res && res.items) ? res.items : [];

    const out = [];
    // A distributed file has a manifest copy on each disk with its parts: one entry for all of
    // them (CL-087). Delete and rename find every copy by the tag anyway (CL-004, CL-058).
    const shownTags = new Set();

    for (const it of items) {
        const n = it.name || '';

        // hide internal chunks
        if (cloudlyNames.isPartName(n)) continue;

        // convert manifest into virtual file
        if (cloudlyNames.isManifestName(n)) {
            const tag = cloudlyNames.manifestTagOf(n);
            if (tag && shownTags.has(tag)) continue;
            if (tag) shownTags.add(tag);
            out.push({
                ...it,
                type: 'file',
                isDistributed: true,
                name: cloudlyNames.displayNameFromManifestName(n),
                mimeType: 'cloudly/distributed',
                size: undefined
            });
            continue;
        }

        out.push(it);
    }

    return { ...res, items: out, nextPageToken: null };
});

ipc.handle('download-distributed-saveas', { disk: f.diskId, manifestFileId: f.itemId, suggestedName: f.optional(f.text(MAX_NAME)) }, async (_, { disk, manifestFileId, suggestedName }) => {
    const jobId = newJob();
    let outPath = null;

    try {
        const manifest = await vfs.loadManifestByFileId(disk, manifestFileId, { isCanceled: () => isJobCanceled(jobId) });
        const defaultName = safeFilename(suggestedName || manifest.displayName || 'file');
        const defaultPath = path.join(app.getPath('downloads'), defaultName);

        const res = await dialog.showSaveDialog(win, {
            title: uiText('saveDistributedTitle'),
            defaultPath,
            buttonLabel: uiText('save')
        });

        if (res.canceled || !res.filePath) {
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        outPath = res.filePath;
        await checkReplaceable(outPath);

        const total = typeof manifest.size === 'number' ? manifest.size : undefined;
        sendProgress({ jobId, label: `I18N:transfer.reconstructing/${defaultName}`, transferred: 0, total, done: false });

        // The bar follows the bytes as they come, the label names the part (CL-110).
        let transferred = 0;
        let label = `I18N:transfer.reconstructing/${defaultName}`;
        const tell = () => sendProgress({ jobId, label, transferred, total, done: false });
        await vfs.reconstructDistributedToFile(manifest, outPath, {
            isCanceled: () => { const j = jobs.get(jobId); return !!(j && j.canceled); },
            onChunk: (ch) => {
                label = `I18N:transfer.reconstructingChunk/${defaultName}/${ch.idx + 1}`;
                tell();
            },
            onProgress: (bytes) => {
                transferred = bytes;
                tell();
            }
        });

        sendProgress({ jobId, label: `I18N:transfer.saved/${path.basename(outPath)}`, transferred: total || transferred, total, done: true });
        finishJob(jobId);
        return { ok: true, path: outPath, jobId };
    } catch (e) {
        // No unlink of outPath here: reconstruction writes to a temp file and only renames it
        // over outPath on success, so on failure outPath is either absent or the user's
        // pre-existing file, which must stay intact.
        if (String(e.message || e).includes('CANCELED')) {
            sendProgress({ jobId, label: 'I18N:transfer.canceled', done: true });
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        sendProgress({ jobId, label: 'I18N:transfer.error', error: String(e.message || e), done: true });
        finishJob(jobId);
        throw e;
    }
});

ipc.handle('download-file-saveas', { disk: f.diskId, fileId: f.itemId }, async (_, { disk, fileId }) => {
    const jobId = newJob();
    let outPath = null;
    let partPath = null;
    let dl = null;

    try {
        // The dialog gets the name from the metadata; the download opens only once a path is
        // chosen, so no connection waits while the dialog is open (CL-057).
        const info = await vfs.downloadInfo(disk, fileId);
        const defaultPath = path.join(app.getPath('downloads'), safeFilename(info.name));

        const res = await dialog.showSaveDialog(win, {
            title: uiText('saveFileTitle'),
            defaultPath,
            buttonLabel: uiText('save')
        });

        if (res.canceled || !res.filePath) {
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        outPath = res.filePath;
        // Into a temp file next to it: a file already there is replaced only by a finished one,
        // and a failure or a cancel leaves it as it was (CL-056).
        await checkReplaceable(outPath);
        partPath = partialPathFor(outPath);

        dl = await openDownload(disk, fileId, jobId, 'save as');
        const streamRes = { ...dl.meta, stream: dl.stream };
        sendProgress({ jobId, label: `I18N:transfer.downloading/${streamRes.name}`, transferred: 0, total: streamRes.size, done: false });

        const out = fs.createWriteStream(partPath, { flags: 'wx' });
        const prog = createProgressStream({ jobId, label: `I18N:transfer.downloading/${streamRes.name}`, totalBytes: streamRes.size });

        await pipeline(streamRes.stream, dl.watchdog.activityTap(), prog, out);
        await replaceWith(partPath, outPath);
        partPath = null;

        sendProgress({ jobId, label: `I18N:transfer.downloaded/${streamRes.name}`, transferred: streamRes.size, total: streamRes.size, done: true });
        finishJob(jobId);
        return { ok: true, path: outPath, mimeType: streamRes.mimeType, name: path.basename(outPath), jobId };
    } catch (err) {
        const e = (dl && dl.watchdog.reason) || err;
        if (String(e.message || e).includes('CANCELED')) {
            tryUnlink(partPath);
            sendProgress({ jobId, label: 'I18N:transfer.canceled', done: true });
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        tryUnlink(partPath);
        sendProgress({ jobId, label: 'I18N:transfer.error', error: String(e.message || e), done: true });
        finishJob(jobId);
        throw e;
    } finally {
        closeDownload(dl);
    }
});

ipc.handle('download-folder-zip-saveas', { disk: f.diskId, folderId: f.itemId, folderName: f.optional(f.text(MAX_NAME)) }, async (_, { disk, folderId, folderName }) => {
    const jobId = newJob();
    let outPath = null;
    let partPath = null;
    let output = null;
    let archive = null;

    try {
        const rootName = safeFilename(folderName || 'folder');
        const defaultPath = path.join(app.getPath('downloads'), `${rootName}.zip`);

        const res = await dialog.showSaveDialog(win, {
            title: uiText('saveFolderZipTitle'),
            defaultPath,
            buttonLabel: uiText('save')
        });

        if (res.canceled || !res.filePath) {
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        outPath = res.filePath;
        // The ZIP is written next to it and replaces a file already there only once finished (CL-056).
        await checkReplaceable(outPath);
        partPath = partialPathFor(outPath);

        output = fs.createWriteStream(partPath, { flags: 'wx' });
        archive = archiver('zip', { zlib: { level: 9 } });

        // Settles on the first failure of the output file, the archiver or any entry stream.
        // Entry errors must be reported here explicitly: archiver does not watch its input
        // streams for errors and would wait for a failed entry forever.
        let zipError = null;
        let rejectDone;
        const done = new Promise((resolve, reject) => {
            rejectDone = reject;
            output.on('close', resolve);
            output.on('error', reject);
            archive.on('warning', (err) => console.warn('archiver warning', err));
            archive.on('error', reject);
        });
        done.catch(() => { /* awaited below; avoid an unhandled rejection before that */ });
        const failZip = (err) => {
            if (zipError) return;
            zipError = err;
            rejectDone(err);
        };

        archive.pipe(output);

        const files = await vfs.listFolderTree(disk, folderId, { rootName, maxItems: 5000 });
        const totalFiles = files.length;

        sendProgress({ jobId, label: `I18N:transfer.zipping/${rootName}`, fileIndex: 0, totalFiles, done: false });

        // One download at a time: open the next file only after archiver has consumed the
        // current one (CL-024), so a stalled connection can be told from a queued entry.
        let idx = 0;
        for (const f of files) {
            if (isJobCanceled(jobId)) throw new Error('CANCELED');
            if (zipError) throw zipError;

            idx++;
            const display = f.relPath || f.name || 'file';
            sendProgress({ jobId, label: `I18N:transfer.adding/${display}`, fileIndex: idx, totalFiles, done: false });

            if (f.isDistributed) {
                // The file itself, rebuilt from its parts as archiver reads it, not its manifest
                // (CL-083). Each part's download stops on cancel or once the ZIP has failed.
                const manifest = await vfs.loadManifestByFileId(disk, f.id, { isCanceled: () => isJobCanceled(jobId) || !!zipError });
                const prog = createProgressStream({ jobId, label: `I18N:transfer.downloading/${display}`, totalBytes: manifest.size });
                // the bar follows the download, not a whole part handed over at once (CL-110)
                const parts = Readable.from(vfs.distributedChunks(manifest, { isCanceled: () => isJobCanceled(jobId) || !!zipError, onProgress: (bytes) => prog.report(bytes) }));
                const entryDone = once(archive, 'entry');
                archive.append(chainStreams(parts, prog, failZip), { name: safeZipPath(f.relPath) });
                await Promise.race([entryDone, done]);
                continue;
            }

            const dl = await openDownload(disk, f.id, jobId, display);
            try {
                const zipPath = safeZipPath(f.relPath || dl.meta.name || f.name || 'file');
                const prog = createProgressStream({ jobId, label: `I18N:transfer.downloading/${display}`, totalBytes: dl.meta.size });

                const entryDone = once(archive, 'entry');
                archive.append(chainStreams(dl.stream, dl.watchdog.activityTap(), prog, failZip), { name: zipPath });
                await Promise.race([entryDone, done]);
            } finally {
                closeDownload(dl); // the watchdog's abort reason reaches us through failZip
            }
        }
        if (zipError) throw zipError;

        await Promise.all([archive.finalize(), done]);
        await replaceWith(partPath, outPath);
        partPath = null;

        sendProgress({ jobId, label: `I18N:transfer.saved/${path.basename(outPath)}`, done: true });
        finishJob(jobId);
        return { ok: true, path: outPath, name: path.basename(outPath), jobId };
    } catch (e) {
        // Stop everything still running and close the output file before deleting it.
        if (archive) {
            try { archive.abort(); } catch { /* ignore */ }
        }
        if (output) {
            output.destroy();
            await finished(output).catch(() => { /* destroyed on purpose */ });
        }

        if (String(e.message || e).includes('CANCELED')) {
            tryUnlink(partPath);
            sendProgress({ jobId, label: 'I18N:transfer.canceled', done: true });
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        tryUnlink(partPath);
        sendProgress({ jobId, label: 'I18N:transfer.error', error: String(e.message || e), done: true });
        finishJob(jobId);
        throw e;
    }
});

// Drag-out (CL-025): the OS drag has to start while the mouse button is held, so the page has
// the file fetched beforehand: a small one once it is selected (quiet: no transfer shown, and
// only up to DRAG_PREFETCH_MAX_BYTES), any other on its first drag. version (its modified time
// and size) keeps a copy of an older version of the file from being dragged. The same file
// asked for twice at once is fetched once.
const DRAG_PREFETCH_MAX_BYTES = 20 * 1024 * 1024;
const dragPreparing = new Map(); // key -> { promise, quiet } of the fetch under way

ipc.handle('prepare-drag-file', {
    disk: f.diskId,
    fileId: f.itemId,
    version: f.optional(f.text(200), ''),
    quiet: f.optional(f.bool, false)
}, async (_, { disk, fileId, version, quiet }) => {
    const key = `${disk}:${fileId}:${version}`;
    const existing = dragCache.get(key);
    if (existing && existing.path && fs.existsSync(existing.path)) {
        return { ok: true, token: existing.token, name: existing.name };
    }
    // The same file asked for again while it is fetched shares that fetch. A drag that finds a
    // quiet one waits for it, and fetches the file itself if that one gave up on its size: the
    // file grew since the list was read (CL-106).
    for (let shared = dragPreparing.get(key); shared; ) {
        const prep = await shared.promise;
        if (quiet || !shared.quiet || !(prep && prep.tooBig)) return prep;
        const now = dragPreparing.get(key);
        shared = now !== shared ? now : null;
    }
    const preparing = prepareDragFile({ disk, fileId, key, quiet });
    const entry = { promise: preparing, quiet };
    dragPreparing.set(key, entry);
    try {
        return await preparing;
    } finally {
        if (dragPreparing.get(key) === entry) dragPreparing.delete(key);
    }
});

async function prepareDragFile({ disk, fileId, key, quiet }) {
    const jobId = newJob();
    if (quiet) jobs.get(jobId).quiet = true;
    let tmpPath = null;
    let dl = null;
    // a quiet fetch shows no transfer: the user did not ask for one
    const progress = (payload) => { if (!quiet) sendProgress(payload); };
    const tooBig = (size) => quiet && !(Number.isFinite(size) && size <= DRAG_PREFETCH_MAX_BYTES);

    try {
        dl = await openDownload(disk, fileId, jobId, 'drag');
        let shownName = dl.meta.name;

        if (cloudlyNames.isManifestName(shownName)) {
            // A distributed file: the user drags the file itself, rebuilt from its parts, not its
            // manifest (CL-084). Decided here by the name, as list-files does.
            closeDownload(dl);
            dl = null;
            const manifest = await vfs.loadManifestByFileId(disk, fileId, { isCanceled: () => isJobCanceled(jobId) });
            shownName = manifest.displayName || 'file';
            if (tooBig(manifest.size)) { finishJob(jobId); return { ok: false, tooBig: true }; }
            tmpPath = uniqueTempPath(shownName);
            const total = manifest.size;
            let transferred = 0;
            const label = `I18N:transfer.preparingDrag/${shownName}`;
            progress({ jobId, label, transferred, total, done: false });
            await vfs.reconstructDistributedToFile(manifest, tmpPath, {
                isCanceled: () => isJobCanceled(jobId),
                onProgress: (bytes) => { // as the bytes come (CL-110)
                    transferred = bytes;
                    progress({ jobId, label, transferred, total, done: false });
                }
            });
        } else {
            if (tooBig(dl.meta.size)) { finishJob(jobId); return { ok: false, tooBig: true }; }
            tmpPath = uniqueTempPath(shownName);
            const label = `I18N:transfer.preparingDrag/${shownName}`;
            progress({ jobId, label, transferred: 0, total: dl.meta.size, done: false });
            const out = fs.createWriteStream(tmpPath);
            const prog = quiet ? new PassThrough() : createProgressStream({ jobId, label, totalBytes: dl.meta.size });
            await pipeline(dl.stream, dl.watchdog.activityTap(), prog, out);
        }

        markFromInternet(tmpPath);
        progress({ jobId, label: `I18N:transfer.readyToDrag/${shownName}`, done: true });
        finishJob(jobId);

        // The page names this file to start-file-drag by the token, never by its path (CL-014).
        const entry = { path: tmpPath, name: path.basename(tmpPath), ts: Date.now(), token: crypto.randomBytes(16).toString('hex') };
        dragCache.set(key, entry);

        if (dragCache.size > 50) {
            const entries = [...dragCache.entries()].sort((a, b) => a[1].ts - b[1].ts);
            for (let i = 0; i < entries.length - 40; i++) {
                const p = entries[i][1].path;
                dragCache.delete(entries[i][0]);
                discardTemp(p);
            }
        }

        return { ok: true, token: entry.token, name: entry.name, jobId };
    } catch (err) {
        const e = (dl && dl.watchdog.reason) || err;
        const msg = String((e && e.message) ? e.message : e);

        if (msg.includes('CANCELED')) {
            discardTemp(tmpPath);
            progress({ jobId, label: 'I18N:transfer.canceled', done: true });
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        // Friendly error for Google export limitations
        if ((e && e.code === 'EXPORT_NOT_SUPPORTED') || msg.includes('conversion is not supported')) {
            discardTemp(tmpPath);
            progress({ jobId, label: 'I18N:transfer.error', error: 'EXPORT_NOT_SUPPORTED', done: true });
            finishJob(jobId);
            return { ok: false, error: 'EXPORT_NOT_SUPPORTED', jobId };
        }

        discardTemp(tmpPath);
        progress({ jobId, label: 'I18N:transfer.error', error: msg, done: true });
        finishJob(jobId);
        throw e;
    } finally {
        closeDownload(dl);
    }
}

ipc.handle('start-file-drag', { token: f.hex(32) }, async (event, { token }) => {
    // Only a file that prepare-drag-file downloaded: startDrag hands the OS whatever file
    // it is given, so a path from the page is never used (CL-014).
    const entry = [...dragCache.values()].find(e => e.token === token);
    const filePath = entry ? entry.path : null;
    if (!filePath || !fs.existsSync(filePath)) return { ok: false };
    const wc = event.sender;

    // Drag icon must be an image. Never pass the dragged file itself.
    let icon = null;
    try {
        const preferred = path.join(__dirname, 'assets', 'tray.png');
        const fallback = path.join(__dirname, 'assets', 'cloudly_logo.png');
        const iconPath = fs.existsSync(preferred) ? preferred : (fs.existsSync(fallback) ? fallback : null);
        icon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
        if (icon && !icon.isEmpty()) {
            // keep cursor icon modest
            icon = icon.resize({ width: 64, height: 64 });
        }
    } catch {
        icon = nativeImage.createEmpty();
    }

    wc.startDrag({
        file: filePath,
        icon
    });

    return { ok: true };
});

ipc.handle('rename-item', { disk: f.diskId, itemId: f.itemId, newName: f.text(MAX_NAME, { nonEmpty: true }) }, async (_, { disk, itemId, newName }) => {
    return await vfs.rename(disk, itemId, newName);
});

ipc.handle('rename-distributed', { disk: f.diskId, manifestFileId: f.itemId, newName: f.text(MAX_NAME, { nonEmpty: true }) }, async (_, { disk, manifestFileId, newName }) => {
    return await vfs.renameDistributed(disk, manifestFileId, newName);
});

ipc.handle('get-providers', null, () => vfs.getProviders());

ipc.handle('add-disk', { providerId: f.pattern(/^[a-z]{1,32}$/), position: f.optional(f.int(0, 100000)) }, (_, { providerId, position }) => {
    const disk = vfs.addDisk(providerId, position);
    return { disk, disks: vfs.listDisks() };
});

ipc.handle('remove-disk', { diskId: f.diskId }, async (_, { diskId }) => {
    // Not while a transfer runs (CL-064): it would go on with the old adapter or fail with a
    // misleading error, and a failed distributed upload could not remove its parts there.
    // Every job counts: a distributed file, a ZIP or the duplicate search may use any disk.
    // Not a quiet fetch for a drag the user does not see (CL-025): it is canceled instead.
    if ([...jobs.values()].some(j => !j.quiet)) {
        throw Object.assign(new Error(`DISK_BUSY: ${diskId} cannot be removed while a transfer runs`), { code: 'DISK_BUSY' });
    }
    for (const j of jobs.values()) j.canceled = true;
    // Disconnects the account too (see VirtualFS.removeDisk); throws if that fails.
    const idx = await vfs.removeDisk(diskId);
    if (idx !== -1) {
        // Disk ids are never reused, so the alias of a removed disk is just clutter.
        try {
            const aliases = readDiskAliases();
            if (Object.prototype.hasOwnProperty.call(aliases, diskId)) {
                delete aliases[diskId];
                writeDiskAliases(aliases);
            }
        } catch (e) {
            console.warn('[disks] could not drop the alias of', diskId, e && e.message);
        }
        scheduleOAuthServerCheck(); // its sign-in, if one was pending, is gone with it
    }
    return { index: idx, disks: vfs.listDisks() };
});

ipc.handle('provider-status', { providerId: f.diskId }, async (_, { providerId }) => {
    try {
        // providerId may be a diskId (e.g. google-2) in multi-account mode.
        const adapter = (vfs.adapters && vfs.adapters[providerId]) ? vfs.adapters[providerId] : null;
        if (adapter && typeof adapter.status === 'function') {
            return await adapter.status();
        }

        // fallback to old API: providerId is 'google' / 'onedrive'
        return await vfs.providerStatus(providerId);
    } catch (e) {
        console.error('[ipc] provider-status failed', providerId, e);
        throw e;
    }
});

ipc.handle('start-auth', { providerId: f.diskId }, async (_, { providerId }) => {
    try {
        // providerId is a disk id (e.g. google-2).
        const adapter = (vfs.adapters && vfs.adapters[providerId]) ? vfs.adapters[providerId] : null;
        if (!adapter || typeof adapter.startAuth !== 'function') {
            console.warn('[ipc] start-auth: no adapter for', providerId);
            return null;
        }

        // The sign-in exists before the server listens, so an idle check cannot close the
        // server in between. The server closes again when the sign-in expires unanswered.
        const url = await adapter.startAuth();
        await ensureOAuthServer();
        const expiresAt = typeof adapter.pendingSignInExpiresAt === 'function' ? adapter.pendingSignInExpiresAt() : null;
        if (expiresAt) scheduleOAuthServerCheck(expiresAt - Date.now() + 1000);
        if (url) await shell.openExternal(url);
        return url;
    } catch (e) {
        console.error('[ipc] start-auth failed', providerId, e);
        throw e;
    }
});

ipc.handle('disconnect', { providerId: f.diskId }, async (_, { providerId }) => {
    try {
        const adapter = (vfs.adapters && vfs.adapters[providerId]) ? vfs.adapters[providerId] : null;
        if (adapter && typeof adapter.disconnect === 'function') {
            const ok = await adapter.disconnect();
            scheduleOAuthServerCheck(); // disconnect also cancels an unfinished sign-in
            if (win && !win.isDestroyed()) {
                win.webContents.send('auth-updated', { providerId });
            }
            return ok;
        }

        // fallback: old provider-level disconnect
        const adapter2 = vfs.adapters && vfs.adapters[providerId];
        if (adapter2 && typeof adapter2.disconnect === 'function') {
            const ok = await adapter2.disconnect();
            if (win && !win.isDestroyed()) {
                win.webContents.send('auth-updated', { providerId });
            }
            return ok;
        }

        console.warn('[ipc] disconnect: no adapter for', providerId);
        return false;
    } catch (e) {
        console.error('[ipc] disconnect failed', providerId, e);
        throw e;
    }
});

// A file picked in the upload dialog that waits for the user to confirm a distributed
// upload: the page gets a token for it, never its path, and the second step names the file
// by that token (CL-014). token -> { filePath, disk, folderId, refused, expiresAt }; each
// token works once, for the same disk and folder. refused: the cloud of `disk` has just
// refused this file for lack of space (CL-021). A day: after a drop the offers are confirmed
// one by one, each after the distributed upload before it, which can take hours (CL-019).
const UPLOAD_PICK_TTL_MS = 24 * 60 * 60 * 1000;
const uploadPicks = new Map();

function rememberUploadPick(filePath, disk, folderId, refused) {
    const now = Date.now();
    for (const [t, p] of uploadPicks) if (p.expiresAt <= now) uploadPicks.delete(t);
    const token = crypto.randomBytes(16).toString('hex');
    uploadPicks.set(token, { filePath, disk, folderId, refused: !!refused, expiresAt: now + UPLOAD_PICK_TTL_MS });
    return token;
}

// -> { filePath, refused }
function takeUploadPick(token, disk, folderId) {
    const pick = uploadPicks.get(token);
    uploadPicks.delete(token);
    if (!pick || pick.expiresAt <= Date.now() || pick.disk !== disk || pick.folderId !== folderId) {
        throw Object.assign(new Error('UPLOAD_PICK_GONE: pick the file again'), { code: 'UPLOAD_PICK_GONE' });
    }
    return { filePath: pick.filePath, refused: pick.refused };
}

// Free bytes on a disk for a normal upload. Unknown (a plan without a limit, a quota that
// cannot be read) counts as enough: the upload itself tells if it is not (CL-021).
// jobId: Cancel of that job ends the wait for the answer (CL-091); the upload then ends too.
async function freeSpace(disk, jobId) {
    const watch = createTransferWatchdog({ isCanceled: () => isJobCanceled(jobId) });
    try {
        const q = await vfs.getDiskQuota(disk, { signal: watch.signal });
        return q && typeof q.remaining === 'number' ? q.remaining : Infinity;
    } catch {
        return Infinity;
    } finally {
        watch.dispose();
    }
}

// The answer that makes the page offer a distributed upload of a file that does not fit on
// its disk: whether it fits across the disks without a replica (R=1) and with one (R=2), and
// which disks did not answer, so the page can say why (CL-074). folderId: where the file
// goes (CL-020). refused: the cloud has just refused the file, so that disk counts as full.
async function distributedOffer(disk, folderId, filePath, name, size, refused) {
    const space = await vfs.spaceForParts(vfs.listDisks().map(d => d.id), refused ? [disk] : []);
    const free = space.map(s => s.remaining);
    return {
        ok: true,
        mode: 'distributed',
        needsConfirm: true,
        reason: 'NOT_ENOUGH_SPACE',
        uploadToken: rememberUploadPick(filePath, disk, folderId, refused),
        folderId,
        name,
        size,
        canR1: roomFor(free, size, 1),
        canR2: roomFor(free, size, 2),
        unavailable: space.filter(s => s.error).map(s => s.diskId),
        jobId: null
    };
}

// Since Electron 43 a dialog without defaultPath opens in Downloads, not in the folder used
// last (CL-013), so the app remembers the folder a file to upload was last picked from.
function dialogStateFile() {
    return path.join(app.getPath('userData'), 'dialog-state.json');
}

function lastUploadDir() {
    try {
        const state = JSON.parse(fs.readFileSync(dialogStateFile(), 'utf8'));
        const dir = state && typeof state.lastUploadDir === 'string' ? state.lastUploadDir : '';
        return dir && fs.statSync(dir).isDirectory() ? dir : undefined;
    } catch {
        return undefined;
    }
}

function rememberUploadDir(filePath) {
    try {
        fs.writeFileSync(dialogStateFile(), JSON.stringify({ lastUploadDir: path.dirname(filePath) }), 'utf8');
    } catch (e) {
        console.warn('[dialog] could not remember the upload folder', e && e.message);
    }
}

// Uploads into folderId of the disk: the folder the user is in (CL-020).
ipc.handle('upload-file-dialog', {
    disk: f.diskId,
    folderId: f.optional(f.itemId, 'root'),
    options: f.optional(f.object({
        forceDistributed: f.optional(f.bool),
        replicationFactor: f.optional(f.oneOf([1, 2])),
        uploadToken: f.optional(f.hex(32))
    }), {})
}, async (_, { disk, folderId, options = {} }) => {
    const jobId = newJob();

    try {
        const forceDistributed = !!options.forceDistributed;
        const pick = options.uploadToken ? takeUploadPick(options.uploadToken, disk, folderId) : null;
        let filePath = pick ? pick.filePath : null;

        if (!filePath) {
            const startDir = lastUploadDir();
            const pick = await dialog.showOpenDialog(win, {
                title: uiText('selectFileToUpload'),
                properties: ['openFile'],
                ...(startDir ? { defaultPath: startDir } : {})
            });

            if (pick.canceled || !pick.filePaths || !pick.filePaths[0]) {
                finishJob(jobId);
                return { ok: false, canceled: true, jobId };
            }

            filePath = pick.filePaths[0];
            rememberUploadDir(filePath);
        }

        const name = path.basename(filePath);
        if (cloudlyNames.isInternalName(name)) throw reservedName(name);
        const stat = fs.statSync(filePath);
        const size = stat.size;
        const mimeType = mime.lookup(name) || 'application/octet-stream';

        if (!forceDistributed) {
            // First, so the page knows the job and Cancel works while the disk is asked for its
            // free space (CL-091).
            const label = `I18N:transfer.uploading/${name}`;
            sendProgress({ jobId, label, transferred: 0, total: size, done: false });
            // Unknown free space (a plan without a limit, a quota that cannot be read) counts as
            // enough: if the cloud is full after all, it refuses the upload (CL-021).
            if (await freeSpace(disk, jobId) < size && !isJobCanceled(jobId)) {
                sendProgress({ jobId, label, transferred: 0, total: size, done: true });
                finishJob(jobId);
                return await distributedOffer(disk, folderId, filePath, name, size, false);
            }
            try {
                const up = await uploadLocalStream(disk, { filePath, stat, folderId, name, mimeType, size, jobId, label });
                sendProgress({ jobId, label: `I18N:transfer.uploaded/${name}`, transferred: size, total: size, done: true });
                finishJob(jobId);
                return { ok: true, mode: 'single', file: up, jobId };
            } catch (e) {
                if (!e || e.code !== 'NOT_ENOUGH_SPACE') throw e;
                sendProgress({ jobId, label, transferred: 0, total: size, done: true });
                finishJob(jobId);
                return await distributedOffer(disk, folderId, filePath, name, size, true);
            }
        }

        const replicationFactor = (options && typeof options.replicationFactor === 'number') ? options.replicationFactor : 2;
        const label = `I18N:transfer.uploadingDistributed/${name}`;
        sendProgress({ jobId, label, transferred: 0, total: size, done: false });

        // Across all disks. A disk that has just refused this file is full, whatever its quota
        // says (CL-021); whether the file fits is decided by vfs.uploadDistributed (CL-074).
        const allDisks = vfs.listDisks().map(d => d.id);
        const fullDisks = pick && pick.refused ? [disk] : [];

        // The bar: the share of the parts' copies sent so far, in bytes of the file (CL-102).
        let shownBytes = 0;
        const totalChunks = Math.ceil(size / (32 * 1024 * 1024)); // parts are 32 MiB unless a disk is nearly full

        const createChunkStream = (start, end) => fs.createReadStream(filePath, { start, end });

        // Cancel also stops a part that is on its way, not only the reading of the next (CL-060).
        const cancelWatch = createTransferWatchdog({ isCanceled: () => isJobCanceled(jobId) });
        const res = await vfs.uploadDistributed({
            signal: cancelWatch.signal,
            disks: allDisks,
            name,
            mimeType,
            size,
            targetDiskId: disk,
            targetFolderId: folderId,
            fullDisks,
            replicationFactor,
            // A part that did not go through is tried again (CL-081): the page says when.
            onRetry: ({ waitMs }) => sendProgress({
                jobId,
                label: waitMs > 0 ? `I18N:transfer.retrying/${Math.ceil(waitMs / 1000)}/${name}` : `I18N:transfer.retryingNow/${name}`,
                transferred: shownBytes,
                total: size,
                done: false
            }),
            onProgress: ({ sent, total, part }) => {
                shownBytes = Math.round(size * (sent / total));
                sendProgress({
                    jobId,
                    label: `I18N:transfer.uploadingPart/${part}/${Math.max(totalChunks, part)}/${name}`,
                    transferred: shownBytes,
                    total: size,
                    done: false
                });
            },
            // Every part checks that the file is still as it was chosen (CL-089).
            createChunkStream: (start, end) => chainStreams(createChunkStream(start, end), unchangedSince(filePath, stat))
        }).finally(() => cancelWatch.dispose());

        // Verify distributed result: must have chunks and at least one manifest replica
        const okChunks = res && Array.isArray(res.chunks) && res.chunks.length > 0;
        const okManifest = res && res.manifest && Array.isArray(res.manifest.replicas) && res.manifest.replicas.length > 0;
        if (!okChunks || !okManifest) {
            throw new Error('Distributed upload finished without manifest/chunks');
        }

        // Return a virtual file record so renderer can surface it immediately.
        // Prefer the manifest copy on the disk the user uploaded to: the record's id must
        // be valid on that disk, and the renderer navigates to _manifestReplicas[0].diskId.
        const targetReplica = res.manifest.replicas.find(r => r.diskId === disk) || res.manifest.replicas[0];
        const orderedReplicas = [targetReplica, ...res.manifest.replicas.filter(r => r !== targetReplica)];
        const virtualFile = {
            id: targetReplica.manifestFileId,
            manifestFileId: targetReplica.manifestFileId,
            name,
            displayName: name,
            type: 'file',
            isDistributed: true,
            mimeType: 'cloudly/distributed',
            size,
            _manifestReplicas: orderedReplicas
        };

        sendProgress({ jobId, label: `I18N:transfer.uploadedDistributed/${name}`, transferred: size, total: size, done: true });
        finishJob(jobId);
        return { ok: true, mode: 'distributed', result: res, file: virtualFile, jobId };
    } catch (e) {
        if (String(e.message || e).includes('CANCELED')) {
            sendProgress({ jobId, label: 'I18N:transfer.canceled', done: true });
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        sendProgress({ jobId, label: 'I18N:transfer.error', error: String(e.message || e), done: true });
        finishJob(jobId);
        throw e;
    }
});

ipc.handle('download-file', { disk: f.diskId, fileId: f.itemId }, async (_, { disk, fileId }) => {
    const jobId = newJob();
    let tmpPath = null;
    let dl = null;

    try {
        dl = await openDownload(disk, fileId, jobId, 'download');
        const streamRes = { ...dl.meta, stream: dl.stream };

        tmpPath = uniqueTempPath(streamRes.name);

        const label = `I18N:transfer.opening/${streamRes.name}`;
        sendProgress({ jobId, label, transferred: 0, total: streamRes.size, done: false });

        const out = fs.createWriteStream(tmpPath);
        const prog = createProgressStream({ jobId, label, totalBytes: streamRes.size });

        await pipeline(streamRes.stream, dl.watchdog.activityTap(), prog, out);
        closeDownload(dl);

        sendProgress({ jobId, label: `I18N:transfer.opened/${streamRes.name}`, transferred: streamRes.size, total: streamRes.size, done: true });
        finishJob(jobId);

        markFromInternet(tmpPath);
        await shell.openPath(tmpPath); // with the default app

        return { ok: true, path: tmpPath, name: streamRes.name, jobId };
    } catch (err) {
        const e = (dl && dl.watchdog.reason) || err;
        if (String(e.message || e).includes('CANCELED')) {
            discardTemp(tmpPath);
            sendProgress({ jobId, label: 'I18N:transfer.canceled', done: true });
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        discardTemp(tmpPath);
        sendProgress({ jobId, label: 'I18N:transfer.error', error: String(e.message || e), done: true });
        finishJob(jobId);
        throw e;
    } finally {
        closeDownload(dl);
    }
});

ipc.handle('delete-item', { disk: f.diskId, itemId: f.itemId }, async (_, { disk, itemId }) => {
    return await vfs.deleteItem(disk, itemId);
});

ipc.handle('delete-distributed', { disk: f.diskId, manifestFileId: f.itemId }, async (_, { disk, manifestFileId }) => {
    return await vfs.deleteDistributedByManifestFileId(disk, manifestFileId);
});

ipc.handle('open-distributed', { disk: f.diskId, manifestFileId: f.itemId }, async (_, { disk, manifestFileId }) => {
    const jobId = newJob();
    let tmpPath = null;

    try {
        const manifest = await vfs.loadManifestByFileId(disk, manifestFileId, { isCanceled: () => isJobCanceled(jobId) });
        const name = safeFilename(manifest.displayName || 'file');
        tmpPath = uniqueTempPath(name);

        const total = typeof manifest.size === 'number' ? manifest.size : undefined;
        sendProgress({ jobId, label: `I18N:transfer.opening/${name}`, transferred: 0, total, done: false });

        let transferred = 0;
        await vfs.reconstructDistributedToFile(manifest, tmpPath, {
            isCanceled: () => { const j = jobs.get(jobId); return !!(j && j.canceled); },
            onProgress: (bytes) => { // as the bytes come (CL-110)
                transferred = bytes;
                sendProgress({ jobId, label: `I18N:transfer.opening/${name}`, transferred, total, done: false });
            }
        });

        sendProgress({ jobId, label: `I18N:transfer.opened/${name}`, transferred: total || transferred, total, done: true });
        finishJob(jobId);

        markFromInternet(tmpPath);
        await shell.openPath(tmpPath);

        return { ok: true, path: tmpPath, name, jobId };
    } catch (e) {
        if (String(e.message || e).includes('CANCELED')) {
            discardTemp(tmpPath);
            sendProgress({ jobId, label: 'I18N:transfer.canceled', done: true });
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        discardTemp(tmpPath);
        sendProgress({ jobId, label: 'I18N:transfer.error', error: String(e.message || e), done: true });
        finishJob(jobId);
        throw e;
    }
});

ipc.handle('find-duplicates', { options: f.optional(f.object({ mode: f.optional(f.oneOf(['quick', 'deep'])), maxItemsPerDisk: f.optional(f.int(1, 100000)) }), {}) }, async (_, { options }) => {
    // Run as a cancelable job with progress updates.
    const jobId = newJob();

    try {
        sendProgress({ jobId, label: 'I18N:transfer.scanningDuplicates', done: false });

        const res = await vfs.findDuplicatesAllDisks(options || {}, {
            jobId,
            onProgress: (p) => {
                // expects: { label?, fileIndex?, totalFiles?, transferred?, total? }
                sendProgress({ jobId, done: false, ...(p || {}) });
            },
            isCanceled: () => {
                const j = jobs.get(jobId);
                return !!(j && j.canceled);
            }
        });

        sendProgress({ jobId, label: 'I18N:transfer.scanDone', done: true });
        finishJob(jobId);
        return { ...res, jobId };
    } catch (e) {
        if (String(e.message || e).includes('CANCELED')) {
            sendProgress({ jobId, label: 'I18N:transfer.canceled', done: true });
            finishJob(jobId);
            return { ok: false, canceled: true, jobId };
        }

        sendProgress({ jobId, label: 'I18N:transfer.error', error: String(e.message || e), done: true });
        finishJob(jobId);
        throw e;
    }
});

// The texts of the native dialogs and the tray menu, in the language of the page, which tells
// main when it starts and when the user switches (CL-026).
const UI_TEXT = {
    en: {
        saveFileTitle: 'Save file',
        saveDistributedTitle: 'Save file',
        saveFolderZipTitle: 'Save folder as ZIP',
        selectFileToUpload: 'Choose a file to upload to the cloud',
        save: 'Save',
        trayOpen: 'Open Cloudly',
        trayExit: 'Exit',
        exitTransfersMessage: 'Exit Cloudly and stop the transfers?',
        exitTransfersDetail: 'Transfers under way: {0}. What is not finished stops: an upload to the cloud has to be started again, and a file being saved to the computer is not saved.',
        exitStop: 'Exit',
        exitKeep: 'Don\u2019t exit'
    },
    uk: {
        saveFileTitle: 'Зберегти файл',
        saveDistributedTitle: 'Зберегти файл',
        saveFolderZipTitle: 'Зберегти папку як ZIP',
        selectFileToUpload: 'Оберіть файл, щоб вивантажити його в хмару',
        save: 'Зберегти',
        trayOpen: 'Відкрити Cloudly',
        trayExit: 'Вийти',
        exitTransfersMessage: 'Вийти з Cloudly й перервати передачі?',
        exitTransfersDetail: 'Передач триває: {0}. Незавершене зупиниться: вивантаження в хмару доведеться почати знову, а файл, що зберігається на комп’ютер, не збережеться.',
        exitStop: 'Вийти',
        exitKeep: 'Не виходити'
    }
};
let uiLang = 'en';

function uiText(key) {
    return UI_TEXT[uiLang][key] || UI_TEXT.en[key] || String(key || '');
}

function updateTrayMenu() {
    if (!tray) return;
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: uiText('trayOpen'), click: () => win.show() },
        { label: uiText('trayExit'), click: () => exitApp() }
    ]));
}

ipc.handle('set-language', { lang: f.oneOf(['en', 'uk']) }, (_, { lang }) => {
    uiLang = lang;
    updateTrayMenu();
    return { ok: true };
});

// === Files and folders dropped onto the window (CL-019) ===
// The paths come from webUtils in the preload, so they are only what the user really dropped
// (CL-013). Files go into folderId one by one; a folder becomes a new folder there, with its
// contents (links inside it are skipped: they can loop). A file that does not fit on the disk
// is not uploaded here: it comes back as an offer to distribute it, which the page confirms
// as one from the upload dialog (CL-021). A file that fails does not stop the others.
const MAX_DROPPED = 1000;

// A system error names the local path in its message; the page gets only its code.
function dropErrorText(e) {
    return e && e.syscall && e.code ? e.code : String((e && e.message) || e);
}

// A local file or folder named like a part or manifest of a distributed file is not uploaded
// (CL-078): in the cloud it would be hidden, or shown as a distributed file that does not open.
// Renaming an item to such a name is refused the same way (CL-058).
function reservedName(name) {
    return Object.assign(new Error(`NAME_RESERVED: "${name}" is named like a part or manifest of a distributed file`), { code: 'NAME_RESERVED' });
}

// batch: { disk, jobId, free, refused, uploaded, failed: [{ name, error }], offers }
async function uploadDroppedEntry(batch, folderId, localPath, shownParent) {
    const name = path.basename(localPath);
    const shown = shownParent ? `${shownParent}/${name}` : name;
    if (cloudlyNames.isInternalName(name)) {
        batch.failed.push({ name: shown, error: 'NAME_RESERVED' });
        return;
    }
    let stat;
    try {
        stat = shownParent ? fs.lstatSync(localPath) : fs.statSync(localPath);
    } catch (e) {
        batch.failed.push({ name: shown, error: dropErrorText(e) });
        return;
    }
    if (stat.isSymbolicLink()) {
        batch.failed.push({ name: shown, error: 'LINK_SKIPPED' });
        return;
    }
    if (stat.isDirectory()) {
        let children, remoteId;
        try {
            children = fs.readdirSync(localPath); // an unreadable folder creates nothing
            remoteId = (await vfs.createFolder(batch.disk, folderId, name)).id;
        } catch (e) {
            if (!isJobCanceled(batch.jobId)) batch.failed.push({ name: shown, error: dropErrorText(e) });
            return;
        }
        for (const child of children) {
            if (isJobCanceled(batch.jobId)) return;
            await uploadDroppedEntry(batch, remoteId, path.join(localPath, child), shown);
        }
        return;
    }
    if (!stat.isFile()) {
        batch.failed.push({ name: shown, error: 'NOT_A_FILE' });
        return;
    }

    const size = stat.size;
    if (size > batch.free) {
        batch.offers.push(await distributedOffer(batch.disk, folderId, localPath, name, size, batch.refused));
        return;
    }
    try {
        await uploadLocalStream(batch.disk, {
            filePath: localPath, stat, folderId, name, mimeType: mime.lookup(name) || 'application/octet-stream',
            size, jobId: batch.jobId, label: `I18N:transfer.uploading/${shown}`
        });
        batch.uploaded++;
        batch.free -= size;
    } catch (e) {
        if (isJobCanceled(batch.jobId)) return;
        if (e && e.code === 'NOT_ENOUGH_SPACE') {
            // the cloud has less room than this file, whatever its quota says (CL-021)
            batch.free = Math.min(batch.free, size - 1);
            batch.refused = true;
            batch.offers.push(await distributedOffer(batch.disk, folderId, localPath, name, size, true));
            return;
        }
        batch.failed.push({ name: shown, error: dropErrorText(e) });
    }
}

// -> { ok, uploaded, failed, offers, jobId }; { ok: false, canceled, uploaded, jobId };
//    { ok, noPaths } when nothing dropped came from this computer (e.g. an image from a browser)
ipc.handle('upload-local-paths', {
    disk: f.diskId,
    folderId: f.optional(f.itemId, 'root'),
    filePaths: f.list(f.text(32767, { nonEmpty: true }), MAX_DROPPED)
}, async (_, { disk, folderId, filePaths }) => {
    if (!filePaths.every(p => path.isAbsolute(p))) {
        throw Object.assign(new Error('IPC_BAD_INPUT: upload-local-paths.filePaths must be full paths'), { code: 'IPC_BAD_INPUT' });
    }
    if (filePaths.length === 0) return { ok: true, noPaths: true, uploaded: 0, failed: [], offers: [], jobId: null };

    const jobId = newJob();
    try {
        sendProgress({ jobId, label: `I18N:transfer.uploading/${path.basename(filePaths[0])}`, done: false });
        const batch = { disk, jobId, free: await freeSpace(disk, jobId), refused: false, uploaded: 0, failed: [], offers: [] };
        for (const p of new Set(filePaths)) {
            if (isJobCanceled(jobId)) break;
            await uploadDroppedEntry(batch, folderId, p, '');
        }
        const { uploaded, failed, offers } = batch;
        if (isJobCanceled(jobId)) {
            sendProgress({ jobId, label: 'I18N:transfer.canceled', done: true });
            return { ok: false, canceled: true, uploaded, jobId };
        }
        sendProgress({ jobId, label: `I18N:transfer.uploadedFiles/${uploaded}`, transferred: 1, total: 1, done: true });
        return { ok: true, uploaded, failed, offers, jobId };
    } catch (e) {
        sendProgress({ jobId, label: 'I18N:transfer.error', error: String(e.message || e), done: true });
        throw e;
    } finally {
        finishJob(jobId);
    }
});

// === Disk aliases (persisted in userData, diskAliasesPath at the top) ===

function readDiskAliases() {
    try {
        if (!fs.existsSync(diskAliasesPath)) return {};
        const raw = fs.readFileSync(diskAliasesPath, 'utf8');
        const json = JSON.parse(raw);
        return (json && typeof json === 'object') ? json : {};
    } catch {
        return {};
    }
}

function writeDiskAliases(aliases) {
    try {
        fs.mkdirSync(path.dirname(diskAliasesPath), { recursive: true });
        fs.writeFileSync(diskAliasesPath, JSON.stringify(aliases || {}, null, 2), 'utf8');
    } catch {
        // ignore
    }
}

ipc.handle('get-disk-aliases', null, () => {
    return { aliases: readDiskAliases() };
});

ipc.handle('set-disk-alias', { diskId: f.diskId, alias: f.optional(f.text(256), '') }, (_, { diskId, alias }) => {
    const id = diskId;
    if (!vfs.listDisks().some(d => d.id === id)) return { ok: false };

    const a = (alias === null || alias === undefined) ? '' : String(alias);
    const trimmed = a.trim();

    const aliases = readDiskAliases();
    if (!trimmed) delete aliases[id];
    else aliases[id] = trimmed;

    writeDiskAliases(aliases);
    return { ok: true, aliases };
});

ipc.handle('get-disk-quota', { disk: f.diskId }, async (_, { disk }) => {
    return await vfs.getDiskQuota(disk);
});

ipc.handle('read-distributed-manifest', { disk: f.diskId, manifestFileId: f.optional(f.itemId), name: f.optional(f.text(MAX_NAME)) }, async (_, { disk, manifestFileId, name }) => {
    // disk: which disk to read from
    // manifestFileId: id of the manifest file on that disk (see services/cloudly-names.js)
    // name is optional and only used as fallback for finding the manifest by filename
    if (disk && manifestFileId) {
        return await vfs.loadManifestByFileId(disk, manifestFileId);
    }

    // fallback: try locate manifest by filename in root
    const base = String(name || '').trim();
    if (!disk || !base) return null;

    const manifests = await vfs.findDistributedManifestsInRoot(disk);
    const wanted = cloudlyNames.isManifestName(base) ? cloudlyNames.displayNameFromManifestName(base) : base;
    const found = (manifests || []).filter(m => cloudlyNames.displayNameFromManifestName(m.name) === wanted);
    // Several distributed files can share a name; without an id we cannot tell which one is meant.
    if (found.length !== 1) return null;

    return await vfs.loadManifestByFileId(disk, found[0].id);
});
