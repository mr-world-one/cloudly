document.addEventListener('DOMContentLoaded', () => {
    // i18n helper
    const t = (window.i18n && typeof window.i18n.t === 'function') ? window.i18n.t : (k => k);
    const tAny = (window.i18n && typeof window.i18n.tAny === 'function') ? window.i18n.tAny : (s => String(s));
    const iAlert = (window.i18n && typeof window.i18n.alert === 'function') ? window.i18n.alert : ((m) => alert(m));
    const iConfirm = (window.i18n && typeof window.i18n.confirm === 'function') ? window.i18n.confirm : ((m) => confirm(m));

    const translateProgressLabel = (raw) => {
        const s = String(raw || '');
        if (!s.startsWith('I18N:')) return tAny(s);

        const payload = s.slice('I18N:'.length);
        const parts = payload.split('/');
        const key = parts[0] || '';

        // scan (from vfs)
        if (key === 'scan.scanningFiles') return t('scan_scanningFiles');
        if (key === 'scan.findingCandidates') return t('scan_findingCandidates');
        if (key === 'scan.scanningFilesN') return t('scan_scanningFilesN', parts[1] || '', parts[2] || '');
        if (key === 'scan.hashing') return t('scan_hashing', parts.slice(1).join('/') || '');

        // transfer (from main). The name sits inside the sentence of each language (CL-119); a
        // label without one gets the general text.
        const rest = parts.slice(1).join('/');
        const named = (bare, withName) => (rest ? t(withName, rest) : t(bare));
        if (key === 'transfer.downloading') return named('downloading', 'downloadingName');
        if (key === 'transfer.downloaded') return named('ready', 'downloaded');
        if (key === 'transfer.uploading') return named('uploading', 'uploadingName');
        if (key === 'transfer.uploadingDistributed') return named('uploadingDistributed', 'uploadingDistributedName');
        if (key === 'transfer.uploaded') return named('ready', 'uploaded');
        if (key === 'transfer.uploadedDistributed') return named('ready', 'uploadedDistributed');
        if (key === 'transfer.uploadedFiles') return t('uploadedFiles', parts[1] || '0');
        if (key === 'transfer.zipping') return named('preparingZip', 'zipping');
        if (key === 'transfer.adding') return named('preparingZip', 'adding');
        if (key === 'transfer.saved') return named('ready', 'saved');
        if (key === 'transfer.reconstructing') return named('working', 'reconstructing');
        if (key === 'transfer.reconstructingChunk') {
            // the name may hold a slash; the part number is the last piece
            const name = parts.slice(1, -1).join('/');
            return t('reconstructingChunk', name, parts.length > 2 ? parts[parts.length - 1] : '');
        }
        if (key === 'transfer.retrying') return t('retryingIn', parts[1] || '', parts.slice(2).join('/') || '');
        if (key === 'transfer.retryingNow') return t('retryingNow', parts.slice(1).join('/') || '');
        if (key === 'transfer.preparingDrag') return t('preparingDragOf', parts.slice(1).join('/') || '');
        if (key === 'transfer.readyToDrag') return t('readyToDragOf', parts.slice(1).join('/') || '');
        if (key === 'transfer.uploadingPart') return t('uploadingPart', parts[1] || '', parts[2] || '', parts.slice(3).join('/') || '');
        if (key === 'transfer.opening') return named('opening', 'openingName');
        if (key === 'transfer.opened') return named('ready', 'opened');
        if (key === 'transfer.scanningDuplicates') return t('scanningDuplicates');
        if (key === 'transfer.scanDone') return t('scanDone');
        if (key === 'transfer.canceled') return t('canceled');
        if (key === 'transfer.error') return t('error');

        return tAny(parts.join('/'));
    };

    // Diagnostics: confirm renderer JS is running
    try {
        console.log('[ui] app.js loaded');
        document.documentElement.dataset.appJs = 'ok';
    } catch { /* ignore */ }

    // apply i18n early
    if (window.i18n && typeof window.i18n.applyI18nToDom === 'function') {
        window.i18n.applyI18nToDom();
    }

    const tree = document.getElementById('tree');
    const details = document.getElementById('details');
    const providerSelect = document.getElementById('provider-select');
    const btnAdd = document.getElementById('btn-add-disk');
    const btnRemoveLast = document.getElementById('btn-remove-last');
    const providersStatus = document.getElementById('providers-status');
    const statusText = document.getElementById('status-text');

    const itemsTbody = document.getElementById('items-tbody');
    const itemsPath = document.getElementById('items-path');
    const btnBack = document.getElementById('btn-back');
    const btnForward = document.getElementById('btn-forward');
    const searchInput = document.getElementById('search');

    const btnLang = document.getElementById('btn-lang');

    function getUiLang() {
        try {
            const fromI18n = (window.i18n && typeof window.i18n.getLang === 'function') ? window.i18n.getLang() : null;
            const stored = localStorage.getItem('lang');
            return (fromI18n || stored || 'en');
        } catch {
            return (window.i18n && typeof window.i18n.getLang === 'function') ? window.i18n.getLang() : 'en';
        }
    }

    function setUiLang(lang) {
        try { localStorage.setItem('lang', lang); } catch { /* ignore */ }
        if (window.i18n && typeof window.i18n.setLang === 'function') window.i18n.setLang(lang);
        if (window.i18n && typeof window.i18n.applyI18nToDom === 'function') window.i18n.applyI18nToDom();
        if (btnLang) btnLang.textContent = (lang === 'uk') ? 'ENG' : 'UKR';

        tellMainLanguage(lang);

        // Everything else drawn from the dictionary is drawn again in the new language (CL-119):
        // the path, the column headers, the table (its empty row, types, sizes and dates, or the
        // not-connected hint), the selection on it, the sidebar button and the status line.
        try { if (itemsPath) itemsPath.textContent = currentPathLabel(); } catch { /* ignore */ }
        try { buildHeaderMenus(); } catch { /* ignore */ }
        try { applySearchAndSort(); updateSelectionUI(); } catch { /* ignore */ }
        try { setSidebarCollapsed(isSidebarCollapsed()); } catch { /* ignore */ }
        try { retranslateStatus(); } catch { /* ignore */ }
    }

    // The native dialogs and the tray menu of main speak the language of the page (CL-026).
    function tellMainLanguage(lang) {
        if (window.api && typeof window.api.setLanguage === 'function') {
            window.api.setLanguage(lang === 'uk' ? 'uk' : 'en').catch(() => { /* English stays */ });
        }
    }

    // initialize lang button label
    if (btnLang) {
        const lang = getUiLang();
        btnLang.textContent = (lang === 'uk') ? 'ENG' : 'UKR';
    }
    tellMainLanguage(getUiLang());

    // === Перемикач мови ===
    if (btnLang) {
        btnLang.addEventListener('click', async () => {
            const nextLang = getUiLang() === 'uk' ? 'en' : 'uk';
            setUiLang(nextLang);

            try { await loadDrives({ keepStatus: true }); } catch { /* ignore */ }
            try { await refreshProvidersUI(); } catch { /* ignore */ }
        });
    }

    const transferOverlay = document.getElementById('transfer-overlay');
    const transferTitle = document.getElementById('transfer-title');
    const transferSubtitle = document.getElementById('transfer-subtitle');
    const transferPercent = document.getElementById('transfer-percent');
    const transferBarFill = document.getElementById('transfer-bar-fill');
    const transferCancel = document.getElementById('transfer-cancel');

    let activeTransferJobId = null;
    let uiCancelRequested = false;
    let activeOperation = null;

    // The status line keeps how its text is made: given a function, it calls it now and again
    // after a language switch, so the line follows the language (CL-119). A plain text is put
    // back as it was: the switch must not leave the line on the "Loading" of the markup.
    let statusSource = null;
    function setStatus(text) {
        statusSource = typeof text === 'function' ? text : String(text ?? '');
        retranslateStatus();
    }

    function retranslateStatus() {
        if (statusSource === null || !statusText) return;
        statusText.textContent = typeof statusSource === 'function' ? statusSource() : statusSource;
    }

    function friendlyError(err) {
        // Electron puts the channel in front of an error from main (CL-079): only the error itself.
        const msg = String((err && err.message) ? err.message : err)
            .replace(/^Error invoking remote method '[^']*': /, '')
            .replace(/^(?:[A-Z][A-Za-z]*)?Error: /, '');
        // vfs names the disks that did not answer; the user sees the names given to them (CL-074)
        const noRoom = /DISTRIBUTED_NO_ROOM:.*?(?:; not available: (.+))?$/.exec(msg);
        if (noRoom) return t('notEnoughSpaceAnywhere') + unavailableNote(noRoom[1] ? noRoom[1].split(', ') : []);
        // a part none of whose copies could be read; its details may name a drive that is not
        // connected, so it goes before NOT_CONNECTED (CL-119)
        const missing = /CHUNK_MISSING: Chunk (\d+)/.exec(msg);
        if (missing) return t('chunkMissing', missing[1]);
        if (msg.includes('NOT_CONNECTED')) return t(msg.includes('SIGN_IN_EXPIRED') ? 'signInLost' : 'providerNotConnected');
        // a disk cannot be removed while a transfer runs; a removed one is gone (CL-064)
        if (msg.includes('DISK_BUSY')) return t('diskBusy');
        if (msg.includes('DISK_NOT_FOUND')) return t('diskNotFound');
        // a dead connection (CL-060); a missing part names its own cause
        if (msg.includes('TRANSFER_STALLED') && !msg.includes('CHUNK_MISSING')) return t('connectionLost');
        // the account behind the disk changed during a transfer; the last part went but its answer did not
        if (msg.includes('AUTH_CHANGED')) return t('authChanged');
        if (msg.includes('UPLOAD_OUTCOME_UNKNOWN')) return t('uploadOutcomeUnknown');
        // a request the provider tried again and again (CL-080), not for a dead connection (above)
        const gaveUp = /gave up after (\d+) attempts?/.exec(msg);
        if (gaveUp && !msg.includes('CHUNK_MISSING')) return t('cloudGaveUp', gaveUp[1]);
        // a Google form, shortcut or site has no file to download (CL-104)
        if (msg.includes('EXPORT_NOT_SUPPORTED')) return t('exportNotSupported');
        // the local file changed while it was being uploaded (CL-082)
        if (msg.includes('UPLOAD_SIZE_MISMATCH') || msg.includes('UPLOAD_FILE_CHANGED')) return t('fileChangedDuringUpload');
        // a name Cloudly gives the parts and manifests of distributed files (CL-058, CL-078)
        if (msg.includes('NAME_RESERVED')) return t('nameReserved');
        // a file named like a manifest that is not one (CL-078)
        if (msg.includes('NOT_A_CLOUDLY_MANIFEST')) return t('notAManifest');
        // the file chosen to be overwritten is held by another program or read-only (CL-056)
        const busy = /SAVE_TARGET_BUSY: (.+) \([A-Z]+\)$/.exec(msg);
        if (busy) return t('cannotReplaceFile', busy[1]);
        // the computer's own disk when saving (CL-079): full, or no right to write there
        if (/\bENOSPC\b/.test(msg)) return t('localDiskFull');
        if (/\b(EACCES|EPERM|EROFS)\b/.test(msg)) return t('localNoAccess');
        // the other codes a user can meet, each in words of the language (CL-119)
        if (msg.includes('LOCAL_WRITE_FAILED')) return t('localWriteFailed');
        if (msg.includes('MANIFEST_WITHOUT_ID')) return t('manifestWithoutId');
        if (msg.includes('MANIFEST_INVALID')) return t('manifestInvalid');
        if (msg.includes('RECONSTRUCT_SIZE_MISMATCH')) return t('reconstructSizeMismatch');
        const diskMissing = /DISTRIBUTED_DELETE_DISK_MISSING: .*?: (.+)\. Nothing was deleted/.exec(msg);
        if (diskMissing) return t('deleteDiskMissing', diskMissing[1]);
        if (msg.includes('DISTRIBUTED_DELETE_INCOMPLETE')) {
            return t(msg.includes('the manifest could not be') ? 'deleteManifestIncomplete' : 'deletePartsIncomplete');
        }
        if (msg.includes('GOOGLE_TRASH_NOT_ALLOWED')) return t('trashNotAllowed');
        if (msg.includes('UPLOAD_SESSION_OUT_OF_SYNC')) return t('uploadOutOfSync');
        if (msg.includes('UPLOAD_PICK_GONE')) return t('uploadPickGone');
        if (msg.includes('NOT_ENOUGH_SPACE')) return t('cloudFull');
        if (msg.includes('DISK_LIST_UNREADABLE')) return t('diskListUnreadable');
        if (/^TIMEOUT: /.test(msg)) return t('cloudNoAnswer');
        // a cloud that refuses a change (the providers say it without a code in front)
        if (/INSUFFICIENT_PERMISSIONS|insufficient permissions|sufficient permissions|access denied/i.test(msg)) return t('noPermission');
        // no network at all, or a connection that broke before any answer
        if (/\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b|fetch failed|socket hang up/i.test(msg)) return t('noConnection');
        return msg;
    }

    // A line naming the disks whose free space could not be read (CL-074).
    function unavailableNote(diskIds) {
        if (!Array.isArray(diskIds) || diskIds.length === 0) return '';
        return '\n\n' + t('disksUnavailable', diskIds.map(id => state.diskNames[id] || id).join(', '));
    }

    function showOverlay({ title, subtitle, percent }) {
        if (!transferOverlay) return;
        transferOverlay.classList.remove('hidden');
        transferOverlay.setAttribute('aria-hidden', 'false');
        if (transferTitle) transferTitle.textContent = title || t('working');
        if (transferSubtitle) transferSubtitle.textContent = subtitle || '';

        const hasPct = typeof percent === 'number' && Number.isFinite(percent);
        if (transferPercent) transferPercent.textContent = hasPct ? `${percent}%` : '';

        if (transferBarFill) {
            if (hasPct) {
                transferBarFill.classList.remove('indeterminate');
                transferBarFill.style.width = `${percent}%`;
            } else {
                transferBarFill.classList.add('indeterminate');
                transferBarFill.style.width = '40%';
            }
        }
    }

    function hideOverlay() {
        if (!transferOverlay) return;
        transferOverlay.classList.add('hidden');
        transferOverlay.setAttribute('aria-hidden', 'true');
        if (transferPercent) transferPercent.textContent = '';
        if (transferBarFill) {
            transferBarFill.classList.remove('indeterminate');
            transferBarFill.style.width = '0%';
        }
    }

    if (transferCancel) {
        transferCancel.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();

            uiCancelRequested = true;

            setStatus(() => t('cancelRequested'));
            hideOverlay();

            const jobId = activeTransferJobId;
            activeTransferJobId = null;

            try { transferCancel.disabled = true; } catch { /* ignore */ }

            if (!jobId) return;

            try {
                await window.api.cancelTransfer(jobId);
            } catch {
                // ignore
            }
        });
    }

    if (window.api && typeof window.api.onTransferProgress === 'function') {
        window.api.onTransferProgress((p) => {
            if (!p) return;

            if (p.jobId && !p.done) {
                activeTransferJobId = p.jobId;
            }
            if (p.jobId && p.done && activeTransferJobId === p.jobId) {
                activeTransferJobId = null;
            }

            if (p.error) {
                const text = friendlyError({ message: p.error });
                setStatus(() => `${t('error')}: ${friendlyError({ message: p.error })}`);
                showOverlay({ title: t('error'), subtitle: text, percent: undefined });
                if (p.done) setTimeout(() => {
                    hideOverlay();
                    try { if (transferCancel) transferCancel.disabled = false; } catch { /* ignore */ }
                }, 900);
                return;
            }

            if (typeof p.transferred === 'number' && typeof p.total === 'number' && p.total > 0) {
                const pct = Math.min(100, Math.round((p.transferred / p.total) * 100));
                const label = p.label ? translateProgressLabel(p.label) : t('transfer');
                setStatus(() => `${p.label ? translateProgressLabel(p.label) : t('transfer')}: ${pct}% (${t('escToCancel')})`);
                showOverlay({ title: label, subtitle: ' ', percent: pct });
                if (p.done) setTimeout(() => {
                    hideOverlay();
                    try { if (transferCancel) transferCancel.disabled = false; } catch { /* ignore */ }
                }, 600);
                return;
            }

            if (typeof p.fileIndex === 'number' && typeof p.totalFiles === 'number' && p.totalFiles > 0) {
                const pct = Math.min(100, Math.round((p.fileIndex / p.totalFiles) * 100));
                const label = p.label ? translateProgressLabel(p.label) : t('working');
                setStatus(() => `${p.label ? translateProgressLabel(p.label) : t('working')}: ${p.fileIndex}/${p.totalFiles} (${t('escToCancel')})`);
                showOverlay({ title: label, subtitle: `${p.fileIndex}/${p.totalFiles}`, percent: pct });
                if (p.done) setTimeout(() => {
                    hideOverlay();
                    try { if (transferCancel) transferCancel.disabled = false; } catch { /* ignore */ }
                }, 600);
                return;
            }

            if (p.label) {
                const label = translateProgressLabel(p.label);
                setStatus(() => (p.done ? translateProgressLabel(p.label) : `${translateProgressLabel(p.label)} (${t('escToCancel')})`));
                showOverlay({ title: label, subtitle: '', percent: undefined });
                if (p.done) setTimeout(() => {
                    hideOverlay();
                    try { if (transferCancel) transferCancel.disabled = false; } catch { /* ignore */ }
                }, 600);
            }
        });
    }

    window.addEventListener('keydown', async (e) => {
        if (e.key === 'Escape' && activeTransferJobId && window.api && typeof window.api.cancelTransfer === 'function') {
            try {
                await window.api.cancelTransfer(activeTransferJobId);
                setStatus(() => t('cancelRequested'));
            } catch {
                // ignore
            }
        }
    });

    function formatModified(item) {
        const raw = item.modifiedTime;
        if (!raw) return '';
        const d = new Date(raw);
        if (Number.isNaN(d.getTime())) return '';
        // date and time to the minute, as the language writes them (CL-119)
        return d.toLocaleString(uiLocale(), { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    }

    function uiLocale() {
        return getUiLang() === 'uk' ? 'uk-UA' : 'en-US';
    }

    // Units and the decimal mark of the language (CL-119): 1.5 GB, 1,5 ГБ.
    const SIZE_UNITS = { en: ['B', 'KB', 'MB', 'GB', 'TB'], uk: ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'] };
    function formatSize(bytes) {
        if (typeof bytes !== 'number' || Number.isNaN(bytes)) return '';
        const units = SIZE_UNITS[getUiLang() === 'uk' ? 'uk' : 'en'];
        let n = bytes;
        let u = 0;
        while (n >= 1024 && u < units.length - 1) {
            n /= 1024;
            u++;
        }
        const digits = u === 0 ? 0 : (n >= 10 ? 1 : 2);
        if (u === 0) n = Math.round(n);
        const val = n.toLocaleString(uiLocale(), { minimumFractionDigits: digits, maximumFractionDigits: digits });
        return `${val}\u00a0${units[u]}`;
    }

    // Builds an element with plain-text content. Names of files and disks come from the cloud
    // or from the user: they must only ever reach the page as text, never as markup (CL-009).
    function makeEl(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function iconHtmlFor(item) {
        const kind = item.type === 'folder' ? 'folder' : (item.type === 'disk' ? 'disk' : 'file');
        const common = 'width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"';

        if (kind === 'folder') {
            return `<svg ${common} aria-hidden="true" focusable="false"><path d="M1.5 4.5A2 2 0 0 1 3.5 2.5H6.1c.4 0 .7.1 1 .3l1 .7h4.4A2 2 0 0 1 15.5 5.5v6A2 2 0 0 1 13.5 13.5h-10a2 2 0 0 1-2-2v-7Z" stroke="currentColor" stroke-width="1.2" /><path d="M1.5 6.0h14" stroke="currentColor" stroke-width="1.2" /></svg>`;
        }

        if (kind === 'disk') {
            return `<svg ${common} aria-hidden="true" focusable="false"><rect x="2.2" y="1.8" width="11.6" height="12.4" rx="1.8" stroke="currentColor" stroke-width="1.2" /><circle cx="8" cy="10.3" r="1.3" stroke="currentColor" stroke-width="1.2" /><path d="M4 4.2h8" stroke="currentColor" stroke-width="1.2" /></svg>`;
        }

        return `<svg ${common} aria-hidden="true" focusable="false"><path d="M4 1.7h5.3l2.7 2.7V14.3H4V1.7Z" stroke="currentColor" stroke-width="1.2" /><path d="M9.3 1.7v2.7H12" stroke="currentColor" stroke-width="1.2" /><path d="M5.3 7h5.4M5.3 9.5h5.4M5.3 12h4" stroke="currentColor" stroke-width="1.1" /></svg>`;
    }

    function confirmDelete(item) {
        const name = item && item.name ? item.name : 'item';
        if (item && item.isDistributed) {
            return iConfirm(t('confirmDeleteDistributed', name));
        }
        return iConfirm(t('confirmDelete', name));
    }

    async function doDelete(item) {
        const name = item && item.name ? item.name : 'item';
        const disk = diskForItem(item);
        if (!disk) {
            iAlert(t('noDriveSelected'));
            return;
        }

        if (!confirmDelete(item)) return;

        setStatus(() => t('deleting'));
        if (item.isDistributed) {
            await window.api.deleteDistributed(disk, item.id);
        } else {
            await window.api.deleteItem(disk, item.id);
        }

        await loadFolder();
        setStatus(() => t('movedToTrash', name));
    }

    const ALL_DRIVES_ID = '__all__';

    const state = {
        diskId: null,
        folderStack: [],
        allCtx: {
            activeDiskId: null,
            diskName: null,
            folderStack: []
        },
        items: [],
        filteredItems: [],
        search: '',
        sortKey: 'name',
        sortDir: 'asc',
        foldersFirst: true,
        selectedIds: new Set(),
        anchorId: null,
        focusedId: null,
        history: [],
        historyIndex: -1,
        diskNames: {}, // disk id -> the name shown in the tree
        diskStats: {}, // disk id -> its last status ({ connected, signInLost })
        notConnected: null // the disk shown without a working sign-in, in place of its list (CL-070)
    };

    function resetSelection() {
        state.selectedIds = new Set();
        state.anchorId = null;
        state.focusedId = null;
    }

    function snapshot() {
        return {
            diskId: state.diskId,
            folderStack: state.folderStack.map(x => ({ id: x.id, name: x.name })),
            allCtx: {
                activeDiskId: state.allCtx.activeDiskId,
                diskName: state.allCtx.diskName,
                folderStack: state.allCtx.folderStack.map(x => ({ id: x.id, name: x.name }))
            }
        };
    }

    function restore(snap) {
        state.diskId = snap.diskId;
        state.folderStack = (snap.folderStack || []).map(x => ({ id: x.id, name: x.name }));
        state.allCtx = {
            activeDiskId: snap.allCtx ? snap.allCtx.activeDiskId : null,
            diskName: snap.allCtx ? snap.allCtx.diskName : null,
            folderStack: (snap.allCtx && snap.allCtx.folderStack) ? snap.allCtx.folderStack.map(x => ({ id: x.id, name: x.name })) : []
        };
        resetSelection();
    }

    function pushHistory() {
        state.history = state.history.slice(0, state.historyIndex + 1);
        state.history.push(snapshot());
        state.historyIndex = state.history.length - 1;
        updateNavButtons();
    }

    function updateNavButtons() {
        if (!btnBack || !btnForward) return;
        btnBack.disabled = state.historyIndex <= 0;
        btnForward.disabled = state.historyIndex < 0 || state.historyIndex >= state.history.length - 1;
    }

    function diskForItem(item) {
        if (state.diskId === ALL_DRIVES_ID) return item._diskId || state.allCtx.activeDiskId;
        return state.diskId;
    }

    // Drag-out (CL-025). The OS drag (startDrag) has to start in dragstart, while the mouse
    // button is held, so the file has to be on the disk by then: a small one is fetched once it
    // is selected, any other on its first drag, and the page asks to drag it again once it is
    // ready. The page's own drag is always canceled: it would carry nothing.
    const DRAG_PREFETCH_MAX_BYTES = 20 * 1024 * 1024; // as in main
    const DRAG_PREFETCH_DELAY_MS = 400;
    const dragFiles = new Map(); // key -> { token } once fetched, { pending } while it is fetched
    let dragPrefetchTimer = null;
    let dragPrefetching = false;
    let dragPrefetchWanted = null;

    // version: its modified time and size, so that a copy of an older version is not dragged
    function dragTarget(it) {
        const disk = it && it.type === 'file' ? diskForItem(it) : null;
        if (!disk) return null;
        const size = it.isDistributed ? it._distributedTotalSize : it.size;
        const version = `${it.modifiedTime || ''}/${typeof size === 'number' ? size : ''}`;
        return { disk, size, version, key: `${disk}:${it.id}:${version}` };
    }

    // -> main's answer ({ ok, token } or why not), or null for an item that cannot be dragged
    function prepareDrag(it, { quiet }) {
        const target = dragTarget(it);
        if (!target) return Promise.resolve(null);
        const known = dragFiles.get(target.key);
        if (known && known.token) return Promise.resolve({ ok: true, token: known.token });
        if (known) {
            // A drag that finds a quiet fetch under way waits for it, and fetches the file itself
            // if that one gave up on its size: the file grew since the list was read (CL-106).
            if (quiet || !known.quiet) return known.pending;
            return known.pending.then(prep => (prep && prep.tooBig ? prepareDrag(it, { quiet: false }) : prep));
        }
        const pending = window.api.prepareDragFile(target.disk, it.id, { version: target.version, quiet })
            .then((prep) => {
                if (prep && prep.ok && prep.token) dragFiles.set(target.key, { token: prep.token });
                else dragFiles.delete(target.key);
                return prep;
            }, (err) => {
                dragFiles.delete(target.key);
                throw err;
            });
        dragFiles.set(target.key, { pending, quiet });
        return pending;
    }

    function prepareDragAndTell(it) {
        setStatus(() => t('dragPreparing', it.name));
        prepareDrag(it, { quiet: false }).then((prep) => {
            if (prep && prep.ok && prep.token) setStatus(() => t('dragReady', it.name));
            else if (prep && prep.error === 'EXPORT_NOT_SUPPORTED') setStatus(() => t('dragExportNotSupported'));
            else setStatus(() => t('ready'));
        }).catch((err) => {
            console.error(err);
            setStatus(() => friendlyError(err));
        });
    }

    function onRowDragStart(e, it) {
        e.preventDefault();
        const target = dragTarget(it);
        if (!target) return;
        const known = dragFiles.get(target.key);
        if (!(known && known.token)) { prepareDragAndTell(it); return; }
        window.api.startFileDrag(known.token).then((r) => {
            if (r && r.ok) return;
            // main no longer has the copy (an old one is cleared away): fetched again
            dragFiles.delete(target.key);
            prepareDragAndTell(it);
        }).catch((err) => {
            console.error(err);
            setStatus(() => friendlyError(err));
        });
    }

    // A small file that alone is selected is fetched for a drag, one at a time.
    function scheduleDragPrefetch() {
        clearTimeout(dragPrefetchTimer);
        if (state.selectedIds.size !== 1) return;
        const id = [...state.selectedIds][0];
        dragPrefetchTimer = setTimeout(() => prefetchForDrag(id), DRAG_PREFETCH_DELAY_MS);
    }

    function prefetchForDrag(id) {
        if (state.selectedIds.size !== 1 || !state.selectedIds.has(id)) return;
        if (dragPrefetching) { dragPrefetchWanted = id; return; }
        const it = state.filteredItems.find(x => x.id === id);
        const target = dragTarget(it);
        if (!target || typeof target.size !== 'number' || target.size > DRAG_PREFETCH_MAX_BYTES || dragFiles.has(target.key)) return;
        dragPrefetching = true;
        prepareDrag(it, { quiet: true })
            .catch(() => { /* a drag fetches it again, and says why it cannot */ })
            .finally(() => {
                dragPrefetching = false;
                const next = dragPrefetchWanted;
                dragPrefetchWanted = null;
                if (next) prefetchForDrag(next);
            });
    }

    function currentFolderId() {
        if (!state.diskId) return null;
        if (state.diskId === ALL_DRIVES_ID) {
            const stack = state.allCtx.folderStack;
            if (!state.allCtx.activeDiskId) return null;
            if (stack.length === 0) return 'root';
            return stack[stack.length - 1].id;
        }
        if (state.folderStack.length === 0) return 'root';
        return state.folderStack[state.folderStack.length - 1].id;
    }

    function currentPathLabel() {
        if (!state.diskId) return '-';
        const rootLabel = t('root');
        if (state.diskId === ALL_DRIVES_ID) {
            const disk = state.allCtx.diskName || t('allDrives');
            if (!state.allCtx.activeDiskId) return t('allDrives');
            if (state.allCtx.folderStack.length === 0) return `${disk} / ${rootLabel}`;
            return `${disk} / ${rootLabel} / ` + state.allCtx.folderStack.map(x => x.name).join(' / ');
        }
        if (state.folderStack.length === 0) return rootLabel;
        return `${rootLabel} / ` + state.folderStack.map(x => x.name).join(' / ');
    }

    function renderDetails() {
        if (!details) return;
        details.innerHTML = '';
    }

    function removeContextMenu() {
        const existing = document.querySelector('.ctx-menu');
        if (existing) existing.remove();
    }

    function removeColMenu() {
        const existing = document.querySelector('.colmenu');
        if (existing) existing.remove();
    }

    async function copyToClipboard(text) {
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
        }
    }

    function promptRename({ title, initialValue }) {
        try {
            const v = window.prompt(title, initialValue);
            if (v !== null) return v;
        } catch { /* ignore */ }

        return new Promise((resolve) => {
            const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.35);z-index:10000;display:flex;align-items:center;justify-content:center;';

            const box = document.createElement('div');
            box.style.cssText = 'width:420px;max-width:90vw;background:#fff;border:1px solid #94a3b8;border-radius:14px;box-shadow:0 16px 50px rgba(15,23,42,0.25);padding:14px;';

            const h = document.createElement('div');
            h.textContent = title;
            h.style.cssText = 'font-weight:700;margin-bottom:10px;';

            const input = document.createElement('input');
            input.type = 'text';
            input.value = initialValue || '';
            input.style.cssText = 'width:100%;height:36px;border:1px solid #94a3b8;border-radius:10px;padding:0 10px;outline:none;';

            const row = document.createElement('div');
            row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:12px;';

            const btnCancel = document.createElement('button');
            btnCancel.textContent = t('cancel');

            const btnOk = document.createElement('button');
            btnOk.textContent = t('ok');
            btnOk.className = 'primary';

            const cleanup = (val) => { overlay.remove(); resolve(val); };

            btnCancel.addEventListener('click', () => cleanup(null));
            btnOk.addEventListener('click', () => cleanup(input.value));
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') cleanup(input.value);
                if (e.key === 'Escape') cleanup(null);
            });

            row.appendChild(btnCancel);
            row.appendChild(btnOk);
            box.appendChild(h);
            box.appendChild(input);
            box.appendChild(row);
            overlay.appendChild(box);
            document.body.appendChild(overlay);

            setTimeout(() => { input.focus(); input.select(); }, 0);
        });
    }

    function promptChoice({ title, message, choices, defaultValue }) {
        return new Promise((resolve) => {
            const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.35);z-index:10000;display:flex;align-items:center;justify-content:center;';

            const box = document.createElement('div');
            box.style.cssText = 'width:460px;max-width:92vw;background:#fff;border:1px solid #94a3b8;border-radius:14px;box-shadow:0 16px 50px rgba(15,23,42,0.25);padding:14px;';

            const h = document.createElement('div');
            h.textContent = title || t('select');
            h.style.cssText = 'font-weight:700;margin-bottom:10px;';

            const p = document.createElement('div');
            p.textContent = message || '';
            p.style.cssText = 'white-space:pre-wrap;color:#334155;margin-bottom:10px;';

            const sel = document.createElement('select');
            sel.style.cssText = 'width:100%;height:36px;border:1px solid #94a3b8;border-radius:10px;padding:0 10px;outline:none;';

            for (const c of (choices || [])) {
                const opt = document.createElement('option');
                opt.value = c.value;
                opt.textContent = c.label;
                sel.appendChild(opt);
            }
            if (defaultValue) sel.value = defaultValue;

            const row = document.createElement('div');
            row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:12px;';

            const btnCancel = document.createElement('button');
            btnCancel.textContent = t('cancel');

            const btnOk = document.createElement('button');
            btnOk.textContent = t('ok');
            btnOk.className = 'primary';

            const cleanup = (val) => { overlay.remove(); resolve(val); };

            btnCancel.addEventListener('click', () => cleanup(null));
            btnOk.addEventListener('click', () => cleanup(sel.value));
            overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) cleanup(null); });
            window.addEventListener('keydown', (e) => { if (e.key === 'Escape') cleanup(null); }, { once: true });

            row.appendChild(btnCancel);
            row.appendChild(btnOk);
            box.appendChild(h);
            box.appendChild(p);
            box.appendChild(sel);
            box.appendChild(row);
            overlay.appendChild(box);
            document.body.appendChild(overlay);

            setTimeout(() => sel.focus(), 0);
        });
    }

    function selectSingle(id) {
        state.selectedIds = new Set([id]);
        state.anchorId = id;
        state.focusedId = id;
    }

    function toggleSelection(id) {
        const next = new Set(state.selectedIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        state.selectedIds = next;
        state.anchorId = id;
        state.focusedId = id;
    }

    function selectRange(toId, visibleItems) {
        const items = visibleItems || state.filteredItems;
        const anchor = state.anchorId || toId;
        const fromIdx = items.findIndex(x => x.id === anchor);
        const toIdx = items.findIndex(x => x.id === toId);
        if (fromIdx === -1 || toIdx === -1) { selectSingle(toId); return; }
        const [a, b] = fromIdx < toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
        const next = new Set();
        for (let i = a; i <= b; i++) next.add(items[i].id);
        state.selectedIds = next;
        state.focusedId = toId;
    }

    function updateSelectionUI() {
        if (!itemsTbody) return;
        for (const row of itemsTbody.querySelectorAll('tr[data-id]')) {
            const id = row.dataset.id;
            if (state.selectedIds.has(id)) row.classList.add('selected');
            else row.classList.remove('selected');
        }
    }

    function showContextMenu({ x, y, item }) {
        removeContextMenu();
        removeColMenu();

        const menu = document.createElement('div');
        menu.className = 'ctx-menu';

        function addItem(label, onClick) {
            const el = document.createElement('div');
            el.className = 'ctx-item';
            el.textContent = label;
            el.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
            el.addEventListener('click', async (e) => { e.preventDefault(); e.stopPropagation(); removeContextMenu(); await onClick(); });
            menu.appendChild(el);
        }

        function addSep() {
            const sep = document.createElement('div');
            sep.className = 'ctx-sep';
            menu.appendChild(sep);
        }

        if (state.selectedIds.size > 1) {
            addItem(t('copyNames'), async () => {
                const names = state.filteredItems.filter(it => state.selectedIds.has(it.id)).map(it => it.name).join('\n');
                await copyToClipboard(names);
            });
            addSep();
        }

        addItem(t('copyName'), async () => copyToClipboard(item.name));

        if (item.webViewLink) {
            addItem(t('copyLink'), async () => copyToClipboard(item.webViewLink));
        }

        addSep();
        if (item.type === 'file') {
            addItem(t('download'), async () => {
                const disk = diskForItem(item);
                try {
                    setStatus(() => t('downloading'));
                    if (item.isDistributed) {
                        await window.api.downloadDistributedSaveAs(disk, item.id, item.name);
                    } else {
                        await window.api.downloadFileSaveAs(disk, item.id);
                    }
                    setStatus(() => t('ready'));
                } catch (e) {
                    console.error(e);
                    setStatus(() => t('error'));
                    iAlert(`${t('downloadFailed')}: ${friendlyError(e)}`);
                }
            });
        } else if (item.type === 'folder') {
            addItem(t('downloadFolder'), async () => {
                const disk = diskForItem(item);
                const ok = iConfirm(t('folderZipInfo', item.name));
                if (!ok) return;

                try {
                    setStatus(() => t('preparingZip'));
                    await window.api.downloadFolderZipSaveAs(disk, item.id, item.name);
                    setStatus(() => t('ready'));
                } catch (e) {
                    console.error(e);
                    setStatus(() => t('error'));
                    iAlert(`${t('downloadFailed')}: ${friendlyError(e)}`);
                }
            });
        }

        addSep();

        addItem(t('rename'), async () => {
            const disk = diskForItem(item);
            if (!disk) { iAlert(t('noDriveSelected')); return; }
            if (item.type !== 'file' && item.type !== 'folder') { iAlert(t('unsupportedItem')); return; }
            if (state.selectedIds.size > 1) { iAlert(t('renameSingleOnly')); return; }

            const next = await promptRename({ title: t('newNameTitle'), initialValue: item.name });
            const trimmed = next ? String(next).trim() : '';
            if (!trimmed || trimmed === item.name) return;

            try {
                setStatus(() => t('renaming'));
                // a distributed file is all its manifest copies (CL-058)
                const res = item.isDistributed
                    ? await window.api.renameDistributed(disk, item.id, trimmed)
                    : await window.api.renameItem(disk, item.id, trimmed);
                await loadFolder();
                setStatus(() => t('ready'));
                if (item.isDistributed && res && res.warnings && res.warnings.length) iAlert(t('renamePartly'));
            } catch (e) {
                console.error(e);
                setStatus(() => t('error'));
                iAlert(`${t('renameFailed')}: ${friendlyError(e)}`);
            }
        });

        addSep();

        addItem(t('delete'), async () => {
            try { await doDelete(item); }
            catch (e) {
                console.error(e);
                setStatus(() => t('error'));
                iAlert(`${t('deleteFailed')}: ${friendlyError(e)}`);
            }
        });

        const pad = 8;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        menu.style.left = Math.min(x, vw - 240 - pad) + 'px';
        menu.style.top = Math.min(y, vh - 240 - pad) + 'px';

        document.body.appendChild(menu);

        setTimeout(() => {
            const close = () => removeContextMenu();
            window.addEventListener('click', close, { once: true, capture: true });
            window.addEventListener('blur', close, { once: true });
            window.addEventListener('resize', close, { once: true });
        }, 0);
    }

    function applySort(items) {
        const key = state.sortKey;
        const dir = state.sortDir;
        const foldersFirst = state.foldersFirst;

        const getVal = (it) => {
            if (key === 'name') return (it.name || '').toLowerCase();
            if (key === 'modified') return it.modifiedTime ? new Date(it.modifiedTime).getTime() : 0;
            if (key === 'size') {
                if (it.isDistributed && typeof it._distributedTotalSize === 'number') return it._distributedTotalSize;
                return typeof it.size === 'number' ? it.size : -1;
            }
            return (it.name || '').toLowerCase();
        };

        const sgn = dir === 'asc' ? 1 : -1;

        return [...items].sort((a, b) => {
            if (foldersFirst && a.type !== b.type) return a.type === 'folder' ? -1 : 1;
            const av = getVal(a);
            const bv = getVal(b);
            if (av < bv) return -1 * sgn;
            if (av > bv) return 1 * sgn;
            return (a.name || '').localeCompare(b.name || '') * sgn;
        });
    }

    function applySearchAndSort() {
        if (state.notConnected) {
            renderNotConnected();
            return;
        }
        const q = (state.search || '').trim().toLowerCase();
        const base = !q ? state.items : state.items.filter(it => (it.name || '').toLowerCase().includes(q));
        state.filteredItems = applySort(base);
        renderTable(state.filteredItems);
    }

    function updateSortIndicators() {
        const table = document.querySelector('.items-table');
        if (!table) return;
        const ths = table.querySelectorAll('thead th');
        for (const th of ths) {
            const ind = th.querySelector('.sort-ind');
            if (ind) ind.textContent = '';
        }
        const mapping = { name: 0, modified: 2, size: 3 };
        const idx = mapping[state.sortKey];
        const th = ths[idx];
        if (!th) return;
        const ind = th.querySelector('.sort-ind');
        if (!ind) return;
        ind.textContent = state.sortDir === 'asc' ? '▲' : '▼';
    }

    function showColMenu({ key, label, x, y }) {
        removeColMenu();
        removeContextMenu();

        const menu = document.createElement('div');
        menu.className = 'colmenu';

        // Stop pointer down from bubbling so outside-close/header handlers don't interfere.
        const stop = (e) => { try { e.stopPropagation(); } catch { /* ignore */ } };
        menu.addEventListener('pointerdown', stop, true);

        {
            const row = makeEl('div', 'colmenu-row');
            const order = document.createElement('select');
            order.id = 'colmenu-order';
            for (const [value, text] of [['asc', t('ascending')], ['desc', t('descending')]]) {
                const opt = makeEl('option', null, text);
                opt.value = value;
                order.appendChild(opt);
            }
            row.append(makeEl('label', null, t('order')), order);

            const actions = makeEl('div', 'colmenu-actions');
            const cancel = makeEl('button', null, t('cancel'));
            cancel.id = 'colmenu-cancel';
            cancel.type = 'button';
            const apply = makeEl('button', 'primary', t('apply'));
            apply.id = 'colmenu-apply';
            apply.type = 'button';
            actions.append(cancel, apply);

            menu.append(makeEl('div', 'colmenu-title', label), row, actions);
        }

        const pad = 8;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        menu.style.left = Math.min(x, vw - 260 - pad) + 'px';
        menu.style.top = Math.min(y, vh - 220 - pad) + 'px';

        document.body.appendChild(menu);

        const sel = menu.querySelector('#colmenu-order');
        if (sel) sel.value = (state.sortKey === key ? state.sortDir : (key === 'name' ? 'asc' : 'desc'));

        const btnCancel = menu.querySelector('#colmenu-cancel');
        const btnApply = menu.querySelector('#colmenu-apply');

        if (btnCancel) btnCancel.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            removeColMenu();
        });

        if (btnApply) btnApply.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            state.sortKey = key;
            state.sortDir = sel ? sel.value : 'asc';
            updateSortIndicators();
            applySearchAndSort();
            removeColMenu();
        });

        // Close when clicking outside (capture-phase).
        const onOutsideDown = (e) => {
            const target = e && e.target ? e.target : null;
            if (target && (target === menu || menu.contains(target))) return;
            removeColMenu();
            window.removeEventListener('pointerdown', onOutsideDown, true);
        };
        window.addEventListener('pointerdown', onOutsideDown, true);

        window.addEventListener('blur', () => removeColMenu(), { once: true });
        window.addEventListener('resize', () => removeColMenu(), { once: true });
    }

    function buildHeaderMenus() {
        const table = document.querySelector('.items-table');
        if (!table) return;
        const ths = table.querySelectorAll('thead th');
        if (!ths || ths.length < 4) return;

        const spec = [
            { idx: 0, key: 'name', label: t('nameColumn') },
            { idx: 2, key: 'modified', label: t('modifiedColumn') },
            { idx: 3, key: 'size', label: t('sizeColumn') }
        ];

        for (const s of spec) {
            const th = ths[s.idx];
            if (!th) continue;
            th.classList.add('sortable');

            const label = th.textContent;
            const wrap = makeEl('span', 'th-wrap');
            wrap.append(makeEl('span', 'th-label', label), makeEl('span', 'sort-ind'));
            th.replaceChildren(wrap);

            th.addEventListener('click', (e) => {
                // If click originated from an open menu, ignore.
                if (e && e.target && e.target.closest && e.target.closest('.colmenu')) return;

                // Don't let the click bubble into other handlers.
                if (e) e.stopPropagation();

                const rect = th.getBoundingClientRect();
                showColMenu({ key: s.key, label: s.label, x: rect.left, y: rect.bottom + 6 });
            });
        }

        updateSortIndicators();
    }

    // A disk without a working sign-in, in place of its list: what is wrong and its Connect
    // button, instead of an alert on every open and refresh (CL-070, CL-117).
    function renderNotConnected() {
        if (!itemsTbody) return;
        const diskId = state.notConnected;
        itemsTbody.innerHTML = '';
        if (itemsPath) itemsPath.textContent = currentPathLabel();
        const stat = state.diskStats[diskId];
        const text = makeEl('span', 'not-connected-text');
        text.textContent = t(stat && stat.signInLost ? 'diskSignInLost' : 'diskNotConnected', state.diskNames[diskId] || diskId);
        const btn = makeEl('button', 'small primary');
        btn.type = 'button';
        btn.textContent = t('connect');
        btn.addEventListener('click', () => connectDisk(diskId));
        const box = makeEl('div', 'not-connected');
        box.append(text, btn);
        const td = document.createElement('td');
        td.colSpan = 4;
        td.appendChild(box);
        const tr = document.createElement('tr');
        tr.appendChild(td);
        itemsTbody.appendChild(tr);
    }

    // Opens the sign-in of a disk in the browser; auth-updated redraws the page once it is done.
    async function connectDisk(diskId) {
        try {
            setStatus(() => t('openingBrowser'));
            await window.api.startAuth(diskId);
            setStatus(() => t('ready'));
        } catch (err) {
            console.error(err);
            setStatus(() => t('error'));
            iAlert(friendlyError(err));
        }
    }

    function renderTable(items) {
        if (!itemsTbody) return;

        itemsTbody.innerHTML = '';
        if (itemsPath) itemsPath.textContent = currentPathLabel();

        if (!items || items.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.className = 'muted';
            td.textContent = state.search ? t('noMatches') : t('empty');
            tr.appendChild(td);
            itemsTbody.appendChild(tr);
            return;
        }

        const typeLabel = (type) => {
            if (type === 'folder') return t('type_folder');
            if (type === 'file') return t('type_file');
            if (type === 'disk') return t('type_disk');
            return String(type || '');
        };

        for (const it of items) {
            const tr = document.createElement('tr');
            tr.dataset.id = it.id;

            // drag-out of files (CL-025)
            if (it.type === 'file') {
                tr.draggable = true;
                tr.addEventListener('dragstart', (e) => onRowDragStart(e, it));
            }

            const tdName = document.createElement('td');

            // no per-row delete button; delete is available via right-click context menu
            // The name and the disk alias are text (CL-009); only the icon is markup, and it is
            // a fixed SVG without any item data in it.
            const ico = makeEl('span', `item-ico ${it.type === 'folder' ? 'folder' : 'file'}`);
            ico.innerHTML = iconHtmlFor(it);
            tdName.append(ico, ' ', makeEl('span', 'item-name', it.name));
            if (it._diskName) {
                const diskTag = makeEl('span', 'muted', `(${it._diskName})`);
                diskTag.style.marginLeft = '8px';
                diskTag.style.fontSize = '12px';
                tdName.append(' ', diskTag);
            }

            const tdType = document.createElement('td');
            tdType.textContent = typeLabel(it.type);

            const tdMod = document.createElement('td');
            tdMod.textContent = formatModified(it);

            const tdSize = document.createElement('td');
            tdSize.className = 'col-size';
            if (it.type === 'file') {
                if (it.isDistributed) {
                    const total = (typeof it._distributedTotalSize === 'number') ? it._distributedTotalSize : (typeof it.size === 'number' ? it.size : undefined);
                    const local = (typeof it._distributedLocalSize === 'number') ? it._distributedLocalSize : undefined;
                    if (typeof total === 'number' && typeof local === 'number') {
                        tdSize.textContent = t('sizeHere', formatSize(total), formatSize(local));
                    } else if (typeof total === 'number') {
                        tdSize.textContent = formatSize(total);
                    } else {
                        tdSize.textContent = '';
                    }
                } else {
                    tdSize.textContent = formatSize(it.size);
                }
            } else {
                tdSize.textContent = '';
            }

            tr.appendChild(tdName);
            tr.appendChild(tdType);
            tr.appendChild(tdMod);
            tr.appendChild(tdSize);

            tr.addEventListener('click', (e) => {
                const visible = state.filteredItems;
                const id = it.id;

                if (e.shiftKey) { if (!state.anchorId) state.anchorId = id; selectRange(id, visible); }
                else if (e.ctrlKey || e.metaKey) toggleSelection(id);
                else selectSingle(id);

                updateSelectionUI();
                scheduleDragPrefetch();
            });

            tr.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                const id = it.id;
                if (!state.selectedIds.has(id)) { selectSingle(id); updateSelectionUI(); }
                showContextMenu({ x: e.clientX, y: e.clientY, item: it });
            });

            tr.addEventListener('dblclick', async () => {
                if (state.diskId === ALL_DRIVES_ID) {
                    if (it.type === 'folder') {
                        state.allCtx.activeDiskId = it._diskId;
                        state.allCtx.diskName = it._diskName || state.allCtx.diskName;
                        state.allCtx.folderStack.push({ id: it.id, name: it.name });
                        pushHistory();
                        state.search = '';
                        if (searchInput) searchInput.value = '';
                        await loadFolder();
                        return;
                    }

                    if (it.type === 'file') {
                        try {
                            setStatus(() => t('opening'));
                            const disk = diskForItem(it);
                            if (it.isDistributed) await window.api.openDistributed(disk, it.id);
                            else await window.api.downloadFile(disk, it.id);
                            setStatus(() => t('ready'));
                        } catch (e) { console.error(e); setStatus(() => t('error')); iAlert(friendlyError(e)); }
                    }
                    return;
                }

                if (it.type === 'folder') {
                    state.folderStack.push({ id: it.id, name: it.name });
                    pushHistory();
                    state.search = '';
                    if (searchInput) searchInput.value = '';
                    await loadFolder();
                    return;
                }

                if (it.type === 'file') {
                    try {
                        setStatus(() => t('opening'));
                        if (it.isDistributed) await window.api.openDistributed(state.diskId, it.id);
                        else await window.api.downloadFile(state.diskId, it.id);
                        setStatus(() => t('ready'));
                    } catch (e) { console.error(e); setStatus(() => t('error')); iAlert(friendlyError(e)); }
                }
            });

            itemsTbody.appendChild(tr);
        }

        updateSelectionUI();
    }

    const globalManifestCache = new Map();
    let loadFolderCounter = 0;

    const readManifestGlobal = async (diskId, manifestFileId, baseName) => {
        const k = `${diskId}:${manifestFileId || baseName}`;
        if (globalManifestCache.has(k)) return globalManifestCache.get(k);
        if (!window.api || typeof window.api.readDistributedManifest !== 'function') return null;
        const m = await window.api.readDistributedManifest(diskId, manifestFileId, baseName);
        globalManifestCache.set(k, m);
        return m;
    };

    const computeLocalUsageGlobal = (manifest, diskId) => {
        if (!manifest || !diskId) return undefined;
        const chunks = Array.isArray(manifest.chunks) ? manifest.chunks : [];
        let sum = 0;
        let any = false;
        for (const ch of chunks) {
            const reps = Array.isArray(ch.replicas) ? ch.replicas : [];
            const here = reps.some(r => r && r.diskId === diskId && r.providerFileId);
            if (here && typeof ch.size === 'number') {
                sum += ch.size;
                any = true;
            }
        }
        return any ? sum : 0;
    };

    async function loadFolder() {
        removeContextMenu();
        removeColMenu();

        loadFolderCounter++;
        const currentCounter = loadFolderCounter;
        state.notConnected = null;

        if (!state.diskId) {
            state.items = [];
            state.filteredItems = [];
            resetSelection();
            renderTable([]);
            renderDetails(null);
            if (itemsPath) itemsPath.textContent = '-';
            updateNavButtons();
            return;
        }

        try {
            setStatus(() => t('loading'));

            // A folder is read to its last page (CL-018): the first page is shown at once, the
            // whole folder when every page is there. A newer loadFolder stops this one.
            let shown = false;
            const show = (items) => {
                state.items = items;
                if (!shown) {
                    shown = true;
                    resetSelection();
                    renderDetails(null);
                }
                applySearchAndSort();
                updateSelectionUI(); // keeps what the user selected while more pages came in
                updateNavButtons();
            };

            let items;
            if (state.diskId === ALL_DRIVES_ID && !state.allCtx.activeDiskId) {
                const res = await window.api.listAllItems({ pageSize: 200 });
                items = (res && res.items) ? res.items : [];
            } else {
                const all = state.diskId === ALL_DRIVES_ID;
                const diskId = all ? state.allCtx.activeDiskId : state.diskId;
                const diskName = state.allCtx.diskName;
                const folderId = currentFolderId() || 'root';
                items = [];
                let pageToken = null;
                do {
                    const res = await window.api.listFiles(diskId, folderId, pageToken ? { pageSize: 200, pageToken } : { pageSize: 200 });
                    if (loadFolderCounter !== currentCounter) return;
                    const page = (res && res.items) ? res.items : [];
                    items.push(...(all ? page.map(it => ({ ...it, _diskId: diskId, _diskName: diskName })) : page));
                    pageToken = (res && res.nextPageToken) || null;
                    if (pageToken) {
                        if (!shown) show(items.slice());
                        const count = items.length;
                        setStatus(() => t('loadingN', count));
                    }
                } while (pageToken);
            }
            if (loadFolderCounter !== currentCounter) return;
            show(items);
            setStatus(() => t('ready'));

            const distributedItems = state.items.filter(it => it && it.isDistributed && (it.manifestFileId || it.id));
            if (distributedItems.length > 0) {
                for (const it of distributedItems) {
                    if (loadFolderCounter !== currentCounter) break;

                    const diskId = (state.diskId === ALL_DRIVES_ID)
                        ? (it._diskId || state.allCtx.activeDiskId)
                        : state.diskId;

                    const manifestId = it.manifestFileId || it.id;
                    try {
                        const m = await readManifestGlobal(diskId, manifestId, it.name || it.displayName || '');
                        if (loadFolderCounter !== currentCounter) break;

                        const total = (m && typeof m.size === 'number') ? m.size : undefined;
                        const local = computeLocalUsageGlobal(m, diskId);
                        
                        it._distributedTotalSize = total;
                        it._distributedLocalSize = local;

                        if (itemsTbody) {
                            const tr = itemsTbody.querySelector(`tr[data-id="${it.id}"]`);
                            if (tr) {
                                const tdSize = tr.querySelector('.col-size');
                                if (tdSize) {
                                    if (typeof total === 'number' && typeof local === 'number') {
                                        tdSize.textContent = t('sizeHere', formatSize(total), formatSize(local));
                                    } else if (typeof total === 'number') {
                                        tdSize.textContent = formatSize(total);
                                    }
                                }
                            }
                        }
                    } catch {
                        // ignore error
                    }
                }
            }
        } catch (e) {
            if (loadFolderCounter !== currentCounter) return; // the view shows another folder now
            state.items = [];
            state.filteredItems = [];
            // a disk that is not connected, or whose sign-in the cloud dropped: no alert, the
            // list says so and offers to connect it (CL-070)
            if (String((e && e.message) || e).includes('NOT_CONNECTED')) {
                state.notConnected = state.diskId === ALL_DRIVES_ID ? state.allCtx.activeDiskId : state.diskId;
            }
            if (state.notConnected) {
                resetSelection();
                renderDetails(null);
                renderNotConnected();
                setStatus(() => t('notConnected'));
                updateNavButtons();
                return;
            }
            console.error(e);
            setStatus(() => t('error'));
            iAlert(friendlyError(e));
            renderTable([]);
            updateNavButtons();
        }
    }

    async function refreshProvidersUI() {
        if (providersStatus) {
            providersStatus.innerHTML = '';
        }

        const providers = await window.api.getProviders();
        providerSelect.innerHTML = '';
        providers.forEach(p => {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = p.name;
            providerSelect.appendChild(opt);
        });
    }

    // After a disk was removed: leave it if it is open (also inside All Drives) and drop
    // history entries that point at it, so Back/Forward cannot open a removed disk.
    async function forgetRemovedDisk(diskId) {
        const usesDisk = (snap) => !!snap && (snap.diskId === diskId
            || (snap.diskId === ALL_DRIVES_ID && !!snap.allCtx && snap.allCtx.activeDiskId === diskId));

        if (usesDisk(snapshot())) {
            if (state.diskId === ALL_DRIVES_ID) {
                state.allCtx = { activeDiskId: null, diskName: null, folderStack: [] }; // back to the overview
            } else {
                state.diskId = null;
                state.folderStack = [];
            }
            state.search = '';
            if (searchInput) searchInput.value = '';
            resetSelection();
            state.history = [];
            state.historyIndex = -1;
            if (state.diskId) pushHistory();
        } else {
            const current = state.history[state.historyIndex];
            state.history = state.history.filter(s => !usesDisk(s));
            state.historyIndex = current ? state.history.indexOf(current) : -1;
            if (state.historyIndex === -1) state.history = [];
        }
        updateNavButtons();
        // The All Drives overview lists files of every disk: refresh it without the removed one.
        if (!state.diskId || state.diskId === ALL_DRIVES_ID) await loadFolder();
    }

    // Redraws the disk tree. Everything is asked first, the tree is built after the last await
    // and only by the newest call: two redraws at once (a disconnect and its auth-updated, two
    // quick clicks on Add) duplicated the disks, and one that answers late must not win (CL-023).
    let drivesGeneration = 0;
    async function loadDrives(opts = {}) {
        const generation = ++drivesGeneration;
        const disks = await window.api.listDisks();
        const aliasRes = (window.api && typeof window.api.getDiskAliases === 'function') ? await window.api.getDiskAliases() : null;
        const aliases = aliasRes && aliasRes.aliases ? aliasRes.aliases : {};
        const stats = await Promise.all(disks.map(d => window.api.providerStatus(d.id).catch(() => ({ connected: false }))));
        if (generation !== drivesGeneration) return;
        state.diskStats = Object.fromEntries(disks.map((d, i) => [d.id, stats[i] || { connected: false }]));

        const displayNameForDisk = (d) => {
            const a = aliases && d && d.id ? aliases[d.id] : null;
            return (a && String(a).trim()) ? String(a).trim() : d.name;
        };
        state.diskNames = Object.fromEntries((disks || []).map(d => [d.id, displayNameForDisk(d)]));

        tree.innerHTML = '';

        const allNode = document.createElement('div');
        allNode.className = 'node disk';

        const allTitle = document.createElement('div');
        allTitle.className = 'title';
        allTitle.textContent = t('allDrives');

        const allActions = document.createElement('div');
        allActions.className = 'actions';
        allNode.appendChild(allTitle);
        allNode.appendChild(allActions);
        if (state.diskId === ALL_DRIVES_ID) allNode.classList.add('selected');

        allNode.addEventListener('click', async () => {
            for (const n of tree.querySelectorAll('.node')) n.classList.remove('selected');
            allNode.classList.add('selected');
            state.diskId = ALL_DRIVES_ID;
            state.folderStack = [];
            state.allCtx.activeDiskId = null;
            state.allCtx.diskName = null;
            state.allCtx.folderStack = [];
            state.history = [];
            state.historyIndex = -1;
            state.search = '';
            if (searchInput) searchInput.value = '';
            pushHistory();
            await loadFolder();
        });

        tree.appendChild(allNode);

        for (const [i, disk] of disks.entries()) {
            const node = document.createElement('div');
            node.className = 'node disk';

            const title = document.createElement('div');
            title.className = 'title';
            title.textContent = displayNameForDisk(disk);

            const actions = document.createElement('div');
            actions.className = 'actions';

            const getStatus = async () => {
                try { return await window.api.providerStatus(disk.id); } catch { return { connected: false }; }
            };

            const stat = stats[i];

            const badge = document.createElement('span');
            badge.className = 'status-badge ' + (stat && stat.connected ? 'ok' : 'warn');
            badge.textContent = stat && stat.connected ? t('connected') : t('notConnected');
            if (stat && stat.signInLost) badge.title = t('signInLost'); // why it is no longer connected (CL-117)
            badge.style.pointerEvents = 'none';
            actions.appendChild(badge);

            const quotaWrap = document.createElement('div');
            quotaWrap.className = 'disk-quota';

            const quotaLabel = document.createElement('div');
            quotaLabel.className = 'disk-quota-label';
            quotaLabel.textContent = '';

            const quotaBar = document.createElement('div');
            quotaBar.className = 'disk-quota-bar';

            const quotaFill = document.createElement('div');
            quotaFill.className = 'disk-quota-fill';
            quotaFill.style.width = '0%';

            quotaBar.appendChild(quotaFill);
            quotaWrap.appendChild(quotaLabel);
            quotaWrap.appendChild(quotaBar);

            actions.appendChild(quotaWrap);

            (async () => {
                try {
                    if (!window.api || typeof window.api.getDiskQuota !== 'function') return;
                    const q = await window.api.getDiskQuota(disk.id);
                    const total = q && typeof q.total === 'number' ? q.total : undefined;
                    const remaining = q && typeof q.remaining === 'number' ? q.remaining : undefined;
                    const used = (typeof total === 'number' && typeof remaining === 'number') ? Math.max(0, total - remaining) : (q && typeof q.used === 'number' ? q.used : undefined);

                    if (typeof total === 'number' && total > 0 && typeof used === 'number') {
                        const pctUsed = Math.min(100, Math.max(0, Math.round((used / total) * 100)));
                        quotaFill.style.width = `${pctUsed}%`;
                        const free = (typeof remaining === 'number') ? remaining : Math.max(0, total - used);
                        quotaLabel.textContent = t('quotaFree', formatSize(free), formatSize(total));
                    } else {
                        quotaLabel.textContent = '';
                        quotaBar.style.display = 'none';
                    }
                } catch {
                    quotaLabel.textContent = '';
                    quotaBar.style.display = 'none';
                }
            })();

            const btnConn = document.createElement('button');
            btnConn.className = 'small';
            btnConn.textContent = stat && stat.connected ? t('disconnect') : t('connect');
            btnConn.addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                try {
                    const cur = await getStatus();
                    setStatus(() => ((cur && cur.connected) ? t('disconnecting') : t('openingBrowser')));

                    if (cur && cur.connected) {
                        await window.api.disconnect(disk.id);
                    } else {
                        await window.api.startAuth(disk.id);
                    }

                    await loadDrives();
                    setStatus(() => t('ready'));
                } catch (err) {
                    console.error(err);
                    setStatus(() => t('error'));
                    iAlert(friendlyError(err));
                }
            });
            actions.appendChild(btnConn);

            const btnRemove = document.createElement('button');
            btnRemove.className = 'small danger';
            btnRemove.textContent = t('remove');
            btnRemove.addEventListener('click', async (e) => {
                e.stopPropagation();
                // Removing a disk also disconnects its account (CL-006).
                if (!iConfirm(t('confirmRemoveDisk', displayNameForDisk(disk)))) return;
                try {
                    await window.api.removeDisk(disk.id);
                } catch (err) {
                    console.error(err);
                    setStatus(() => t('error'));
                    iAlert(friendlyError(err));
                    await loadDrives();
                    return;
                }
                await forgetRemovedDisk(disk.id);
                await loadDrives();
            });
            actions.appendChild(btnRemove);

            node.appendChild(title);
            node.appendChild(actions);
            if (state.diskId === disk.id) node.classList.add('selected');

            node.addEventListener('click', async () => {
                for (const n of tree.querySelectorAll('.node')) n.classList.remove('selected');
                node.classList.add('selected');
                state.diskId = disk.id;
                state.folderStack = [];
                state.allCtx.activeDiskId = null;
                state.allCtx.diskName = null;
                state.allCtx.folderStack = [];
                state.history = [];
                state.historyIndex = -1;
                state.search = '';
                if (searchInput) searchInput.value = '';
                pushHistory();
                await loadFolder();
            });

            node.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();

                promptRename({ title: t('driveAliasTitle') || 'Drive alias', initialValue: displayNameForDisk(disk) })
                    .then(async (val) => {
                        if (val === null || val === undefined) return;
                        const trimmed = String(val).trim();
                        const toSet = (trimmed && trimmed !== disk.name) ? trimmed : '';
                        try {
                            if (window.api && typeof window.api.setDiskAlias === 'function') {
                                await window.api.setDiskAlias(disk.id, toSet);
                                await loadDrives();
                            }
                        } catch (err) {
                            console.error(err);
                            iAlert(friendlyError(err));
                        }
                    });
            });

            tree.appendChild(node);

            node.dataset.connected = (stat && stat.connected) ? '1' : '0';
        }

        if (!opts.keepStatus) setStatus(() => t('drivesLoaded', disks.length));
    }

    btnBack.addEventListener('click', async () => {
        if (state.historyIndex <= 0) return;
        state.historyIndex -= 1;
        restore(state.history[state.historyIndex]);
        state.search = '';
        if (searchInput) searchInput.value = '';
        await loadFolder();
    });

    btnForward.addEventListener('click', async () => {
        if (state.historyIndex < 0 || state.historyIndex >= state.history.length - 1) return;
        state.historyIndex += 1;
        restore(state.history[state.historyIndex]);
        state.search = '';
        if (searchInput) searchInput.value = '';
        await loadFolder();
    });

    btnAdd.addEventListener('click', async () => {
        const providerId = providerSelect.value;
        if (!providerId) return;
        await window.api.addDisk(providerId);
        await loadDrives();
    });

    if (btnRemoveLast) {
        btnRemoveLast.addEventListener('click', async () => {
            const disks = await window.api.listDisks();
            if (!disks || disks.length === 0) return;
            const last = disks[disks.length - 1];
            let label = last.name;
            try {
                const aliasRes = (typeof window.api.getDiskAliases === 'function') ? await window.api.getDiskAliases() : null;
                const alias = aliasRes && aliasRes.aliases ? aliasRes.aliases[last.id] : null;
                if (alias && String(alias).trim()) label = String(alias).trim();
            } catch { /* fall back to the default name */ }
            // Removing a disk also disconnects its account (CL-006).
            if (!iConfirm(t('confirmRemoveDisk', label))) return;
            let removed = false;
            try {
                await window.api.removeDisk(last.id);
                removed = true;
            } catch (err) {
                console.error(err);
                setStatus(() => t('error'));
                iAlert(friendlyError(err));
            }
            if (removed) await forgetRemovedDisk(last.id);
            await loadDrives();
        });
    }

    // A disk was signed in or disconnected: its badge, button and free space change. Once it is
    // connected, the folder shown is read again if it is on that disk or in All drives (CL-023).
    window.api.onAuthUpdated(async ({ providerId }) => {
        try {
            await loadDrives();
            if (state.notConnected === providerId) renderNotConnected(); // its sign-in was dropped meanwhile
            const st = await window.api.providerStatus(providerId);
            // A disconnect, or a sign-in the cloud dropped (CL-117): the tree shows it now; the
            // button that disconnected reports it, the next open of the disk explains it.
            if (!st || !st.connected) return;
            const shown = state.diskId === ALL_DRIVES_ID ? (state.allCtx.activeDiskId || ALL_DRIVES_ID) : state.diskId;
            if (shown === providerId || shown === ALL_DRIVES_ID) await loadFolder();
            setStatus(() => t('authCompleted', state.diskNames[providerId] || providerId));
        } catch (e) {
            console.error(e);
        }
    });

    let searchTimer = null;
    if (searchInput) {
        searchInput.addEventListener('input', () => {
            state.search = searchInput.value || '';
            if (searchTimer) clearTimeout(searchTimer);
            searchTimer = setTimeout(() => applySearchAndSort(), 120);
        });
        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { searchInput.value = ''; state.search = ''; applySearchAndSort(); }
        });
    }

    const tableWrap = document.querySelector('.table-wrap');
    if (tableWrap) {
        tableWrap.addEventListener('click', (e) => {
            const tr = e.target && e.target.closest ? e.target.closest('tr[data-id]') : null;
            if (tr) return;
            resetSelection();
            updateSelectionUI();
            renderDetails(null);
        });
    }

    async function init() {
        if (!window.api || typeof window.api.listDisks !== 'function') {
            tree.textContent = t('apiUnavailable');
            return;
        }
        await refreshProvidersUI();
        await loadDrives();
        buildHeaderMenus();
        renderTable([]);
        renderDetails(null);
        updateNavButtons();
        setStatus(() => t('ready'));
    }

    init();

    const btnUpload = document.getElementById('btn-upload');

    // Asks how to upload a file that does not fit on its disk, and uploads it so (CL-021).
    // offer: an answer with needsConfirm, from the Upload button or from a drop (CL-019).
    // -> the answer of the upload, or null if nothing was uploaded.
    async function uploadDistributedOffer(diskId, offer) {
        const canR1 = !!offer.canR1;
        const canR2 = !!offer.canR2;
        const note = unavailableNote(offer.unavailable); // why an option may be missing (CL-074)
        const about = offer.name ? `${offer.name}\n\n` : ''; // after a drop, several files may ask in turn

        if (!canR1 && !canR2) {
            iAlert(about + t('notEnoughSpaceAnywhere') + note);
            setStatus(() => t('canceled'));
            return null;
        }

        let chosenR = null;
        if (canR1 && canR2) {
            const choice = await promptChoice({
                title: t('distributedUploadTitle'),
                message: about + t('distributedUploadChoice') + note,
                choices: [
                    { value: '2', label: t('withReplica') },
                    { value: '1', label: t('withoutReplica') }
                ],
                defaultValue: '2'
            });
            const parsed = choice ? parseInt(String(choice).trim(), 10) : NaN;
            if (parsed === 1 || parsed === 2) chosenR = parsed;
        } else if (canR2) {
            if (iConfirm(about + t('notEnoughSpaceWithReplica') + note)) chosenR = 2;
        } else if (iConfirm(about + t('notEnoughSpaceNoReplica') + note)) {
            chosenR = 1;
        }
        if (!chosenR) {
            setStatus(() => t('canceled'));
            return null;
        }

        setStatus(() => t('uploadingDistributed'));
        return await window.api.uploadFileDialog(diskId, offer.folderId, {
            forceDistributed: true,
            uploadToken: offer.uploadToken, // the file picked or dropped (CL-014)
            replicationFactor: chosenR
        });
    }

    // Uploads a file the user picks into folderId of the disk (CL-020).
    async function doUploadToDisk(targetDiskId, folderId) {
        if (!targetDiskId || targetDiskId === ALL_DRIVES_ID) {
            iAlert(t('selectSpecificDrive'));
            return;
        }

        try {
            setStatus(() => t('uploading'));
            const res = await window.api.uploadFileDialog(targetDiskId, folderId);

            if (res && res.ok && res.mode === 'distributed' && res.needsConfirm) {
                hideOverlay(); // the cloud may have refused the file mid-upload (CL-021)
                const up2 = await uploadDistributedOffer(targetDiskId, res);
                if (!up2) return;

                try {
                    const reps = up2 && up2.file && Array.isArray(up2.file._manifestReplicas) ? up2.file._manifestReplicas : null;
                    const firstDisk = reps && reps[0] && reps[0].diskId ? reps[0].diskId : null;
                    if (firstDisk && state.diskId !== firstDisk) {
                        state.diskId = firstDisk;
                        state.folderStack = [];
                        state.allCtx.activeDiskId = null;
                        state.allCtx.diskName = null;
                        state.allCtx.folderStack = [];
                        state.history = [];
                        state.historyIndex = -1;
                        state.search = '';
                        if (searchInput) searchInput.value = '';
                        pushHistory();
                        try { await loadDrives(); } catch { /* ignore */ }
                    }
                } catch { /* ignore */ }

                try { if (searchInput) searchInput.focus(); } catch { /* ignore */ }
            }

            await loadFolder();
            setStatus(() => t('ready'));
        } catch (e) {
            console.error(e);
            setStatus(() => t('error'));
            iAlert(`${t('uploadFailed')}: ${friendlyError(e)}`);
        }
    }

    if (btnUpload) {
        btnUpload.addEventListener('click', async () => {
            if (!state.diskId) { iAlert(t('selectDriveFirst')); return; }
            await doUploadToDisk(state.diskId, currentFolderId() || 'root');
        });
    }

    const btnDuplicates = document.getElementById('btn-duplicates');

    function showDuplicatesManager({ mode, groups }) {
        return new Promise((resolve) => {
            const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.35);z-index:10000;display:flex;align-items:center;justify-content:center;';

            const box = document.createElement('div');
            box.style.cssText = 'width:860px;max-width:96vw;max-height:86vh;background:#fff;border:1px solid #94a3b8;border-radius:14px;box-shadow:0 16px 50px rgba(15,23,42,0.25);padding:14px;display:flex;flex-direction:column;gap:10px;';

            const h = document.createElement('div');
            h.style.cssText = 'display:flex;align-items:baseline;justify-content:space-between;';
            const hTitle = makeEl('div', null, t('duplicatesTitle'));
            hTitle.style.fontWeight = '800';
            const hMode = makeEl('div', 'muted', t('modeLabel', mode === 'deep' ? t('scanDeep') : t('scanQuick')));
            hMode.style.fontSize = '12px';
            h.append(hTitle, hMode);

            const hint = document.createElement('div');
            hint.className = 'muted';
            hint.style.fontSize = '12px';
            hint.textContent = t('duplicatesHint');

            const list = document.createElement('div');
            list.style.cssText = 'overflow:auto;border:1px solid #e2e8f0;border-radius:12px;padding:10px;flex:1 1 auto;';

            const footer = document.createElement('div');
            footer.style.cssText = 'display:flex;justify-content:flex-end;gap:8px';

            const btnClose = document.createElement('button');
            btnClose.textContent = t('close');

            const close = () => { overlay.remove(); resolve(); };
            btnClose.addEventListener('click', close);
            overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });

            const render = () => {
                list.innerHTML = '';
                if (!groups || groups.length === 0) {
                    const empty = document.createElement('div');
                    empty.className = 'muted';
                    empty.textContent = t('noDuplicates');
                    list.appendChild(empty);
                    return;
                }

                for (const g of groups) {
                    const gWrap = document.createElement('div');
                    gWrap.style.cssText = 'border-bottom:1px solid #e2e8f0;padding:10px 4px;';

                    const title = document.createElement('div');
                    title.style.fontWeight = '700';
                    title.textContent = t('duplicateGroup', g.name || '', typeof g.size === 'number' ? formatSize(g.size) : '', (g.items || []).length);

                    const ul = document.createElement('div');
                    ul.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-top:8px;';

                    const items = Array.isArray(g.items) ? g.items : [];
                    for (const it of items) {
                        const row = document.createElement('div');
                        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 8px;border:1px solid #e2e8f0;border-radius:10px;';

                        const left = document.createElement('div');
                        left.style.cssText = 'flex:1 1 auto;min-width:0;';

                        const line1 = document.createElement('div');
                        line1.style.cssText = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
                        line1.textContent = `${state.diskNames[it.diskId] || it.diskId} \u2014 ${it.path || it.name}`;

                        const line2 = document.createElement('div');
                        line2.className = 'muted';
                        line2.style.fontSize = '12px';
                        line2.textContent = it.modifiedTime ? `${t('modifiedColumn')}: ${formatModified(it)}` : '';

                        left.appendChild(line1);
                        left.appendChild(line2);

                        const actions = document.createElement('div');
                        actions.style.cssText = 'display:flex;align-items:center;gap:6px;';

                        const btnDel = document.createElement('button');
                        btnDel.className = 'small danger';
                        btnDel.title = t('deleteThisCopy');
                        btnDel.textContent = '-';

                        const canDelete = () => (g.items || []).filter(x => !x._deleted).length > 1;
                        const refreshEnabled = () => { btnDel.disabled = !canDelete(); };
                        refreshEnabled();

                        btnDel.addEventListener('click', async (e) => {
                            e.preventDefault(); e.stopPropagation();
                            if (!canDelete()) { iAlert(t('keepOneCopy')); return; }
                            const ok = iConfirm(t('deleteConfirm', state.diskNames[it.diskId] || it.diskId, it.path || it.name));
                            if (!ok) return;

                            try {
                                setStatus(() => t('deleting'));
                                showOverlay({ title: t('deleting'), subtitle: it.name || 'file', percent: undefined });
                                await window.api.deleteItem(it.diskId, it.fileId);
                                it._deleted = true;
                                g.items = (g.items || []).filter(x => x !== it);
                                setStatus(() => t('movedToTrash', it.name || it.path || ''));
                                hideOverlay();
                                render();
                            } catch (err) {
                                console.error(err);
                                setStatus(() => t('error'));
                                hideOverlay();
                                iAlert(`${t('deleteFailed')}: ${friendlyError(err)}`);
                            }
                        });

                        actions.appendChild(btnDel);
                        row.appendChild(left);
                        row.appendChild(actions);
                        ul.appendChild(row);
                    }

                    gWrap.appendChild(title);
                    gWrap.appendChild(ul);
                    list.appendChild(gWrap);
                }
            };

            render();

            footer.appendChild(btnClose);
            box.appendChild(h);
            box.appendChild(hint);
            box.appendChild(list);
            box.appendChild(footer);
            overlay.appendChild(box);
            document.body.appendChild(overlay);
        });
    }

    async function runDuplicateScan() {
        try {
            if (!window.api) { iAlert(t('apiUnavailable')); return; }
            if (typeof window.api.findDuplicates !== 'function') { iAlert(t('apiUnavailable')); return; }

            const m = await promptChoice({
                title: t('duplicatesScanTitle'),
                message: t('duplicatesScanMsg'),
                choices: [
                    { value: 'quick', label: t('scanQuick') },
                    { value: 'deep', label: t('scanDeep') }
                ],
                defaultValue: 'quick'
            });

            if (m !== 'quick' && m !== 'deep') return;

            activeOperation = 'duplicates';
            uiCancelRequested = false;
            try { if (transferCancel) transferCancel.disabled = false; } catch { /* ignore */ }

            setStatus(() => (m === 'deep' ? t('scanningDeep') : t('scanningDuplicates')));
            showOverlay({ title: t('scanningDuplicates'), subtitle: m === 'deep' ? t('scanDeep') : t('scanQuick'), percent: undefined });

            const res = await window.api.findDuplicates({ mode: m, maxItemsPerDisk: 5000 });

            if (res && res.canceled) {
                hideOverlay();
                setStatus(() => t('canceled'));
                return;
            }

            if (uiCancelRequested) {
                hideOverlay();
                setStatus(() => t('canceled'));
                return;
            }

            hideOverlay();

            const groups = res && Array.isArray(res.groups) ? res.groups : [];
            setStatus(() => t('ready'));

            if (groups.length === 0) { iAlert(t('noDuplicates')); return; }

            await showDuplicatesManager({ mode: res.mode || m, groups });
            await loadFolder();
        } catch (e) {
            console.error('[ui] runDuplicateScan failed', e);
            setStatus(() => t('error'));
            hideOverlay();
            iAlert(`${t('duplicatesFailed')}: ${friendlyError(e)}`);
        } finally {
            activeOperation = null;
            uiCancelRequested = false;
            try { if (transferCancel) transferCancel.disabled = false; } catch { /* ignore */ }
        }
    }

    if (btnDuplicates) {
        btnDuplicates.addEventListener('click', runDuplicateScan);
    }

    const appMain = document.querySelector('.app-main');
    const btnSidebarToggle = document.getElementById('btn-sidebar-toggle');

    function isSidebarCollapsed() {
        try { return localStorage.getItem('sidebarCollapsed') === '1'; } catch { return false; }
    }

    function setSidebarCollapsed(collapsed) {
        if (!appMain) return;
        if (collapsed) appMain.classList.add('sidebar-collapsed');
        else appMain.classList.remove('sidebar-collapsed');

        try { localStorage.setItem('sidebarCollapsed', collapsed ? '1' : '0'); } catch { /* ignore */ }

        if (btnSidebarToggle) {
            btnSidebarToggle.textContent = collapsed ? '>' : '<';
            btnSidebarToggle.title = collapsed ? t('expandDrives') : t('collapseDrives');
        }
    }

    // init collapsed state
    setSidebarCollapsed(isSidebarCollapsed());

    if (btnSidebarToggle && appMain) {
        btnSidebarToggle.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            setSidebarCollapsed(!appMain.classList.contains('sidebar-collapsed'));
        });
    }

    // Make toolbar buttons neutral (white) like 'Duplicates'
    try {
        const btnAddNeutral = document.getElementById('btn-add-disk');
        if (btnAddNeutral) btnAddNeutral.classList.remove('primary');
        if (btnUpload) btnUpload.classList.remove('primary');
    } catch { /* ignore */ }

    const itemsPanel = document.getElementById('items-panel');

    function currentUploadTarget() {
        // Upload into currently viewed location.
        if (!state.diskId || state.diskId === ALL_DRIVES_ID) return null;
        return { diskId: state.diskId, folderId: currentFolderId() || 'root' };
    }

    // Why a dropped file was not uploaded, from the code main sends (CL-019).
    function dropErrorText(code) {
        const known = { EBUSY: 'dropBusy', EACCES: 'dropNoAccess', EPERM: 'dropNoAccess', ENOENT: 'dropGone', LINK_SKIPPED: 'dropLink', NOT_A_FILE: 'dropNotAFile', NAME_RESERVED: 'dropNameReserved' };
        return known[code] ? t(known[code]) : friendlyError({ message: String(code) });
    }

    async function handleLocalDrop(files) {
        const target = currentUploadTarget();
        if (!target) {
            iAlert(t('selectSpecificDrive'));
            return;
        }

        try {
            setStatus(() => t('uploading'));
            const res = await window.api.uploadDroppedFiles(target.diskId, target.folderId, files);
            if (res.noPaths) {
                setStatus(() => t('ready'));
                iAlert(t('dropOnlyLocalFiles'));
                return;
            }
            if (res.canceled) {
                await loadFolder();
                setStatus(() => t('canceled'));
                return;
            }
            hideOverlay(); // the questions below must not stand under the progress
            const failed = res.failed.map(x => `${x.name}: ${dropErrorText(x.error)}`);
            // the files that do not fit on the disk: one question each, as from the Upload button
            for (const offer of res.offers) {
                try {
                    const up = await uploadDistributedOffer(target.diskId, offer);
                    if (up && up.canceled) { // Cancel stops the whole drop, as during the upload above
                        await loadFolder();
                        setStatus(() => t('canceled'));
                        return;
                    }
                } catch (e) {
                    failed.push(`${offer.name}: ${friendlyError(e)}`);
                }
            }
            await loadFolder();
            setStatus(() => (failed.length ? t('error') : t('ready')));
            if (failed.length) {
                iAlert(`${t('uploadSomeFailed', failed.length)}\n\n${failed.slice(0, 10).join('\n')}${failed.length > 10 ? '\n...' : ''}`);
            }
        } catch (e) {
            console.error(e);
            setStatus(() => t('error'));
            iAlert(`${t('uploadFailed')}: ${friendlyError(e)}`);
        }
    }

    // Enable OS drag&drop upload onto the items panel
    if (itemsPanel) {
        const isExternalFileDrag = (e) => {
            try {
                const dt = e.dataTransfer;
                const types = dt && dt.types ? Array.from(dt.types) : [];
                return types.includes('Files');
            } catch {
                return false;
            }
        };

        itemsPanel.addEventListener('dragover', (e) => {
            if (!isExternalFileDrag(e)) return;
            e.preventDefault();
            try { e.dataTransfer.dropEffect = 'copy'; } catch { /* ignore */ }
        });

        itemsPanel.addEventListener('drop', async (e) => {
            if (!isExternalFileDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();

            const dt = e.dataTransfer;
            const files = dt && dt.files ? Array.from(dt.files) : [];
            if (files.length === 0) return;

            await handleLocalDrop(files);
        });
    }

    // Prevent browser navigation when dropping files outside our drop target
    document.addEventListener('dragover', (e) => {
        try {
            const types = e.dataTransfer && e.dataTransfer.types ? Array.from(e.dataTransfer.types) : [];
            if (!types.includes('Files')) return;
        } catch { /* ignore */ }
        e.preventDefault();
    });

    document.addEventListener('drop', (e) => {
        try {
            const types = e.dataTransfer && e.dataTransfer.types ? Array.from(e.dataTransfer.types) : [];
            if (!types.includes('Files')) return;
        } catch { /* ignore */ }
        e.preventDefault();
    });
});
