// preload.js
const { contextBridge, ipcRenderer, webUtils } = require('electron');

console.log('preload loaded');

contextBridge.exposeInMainWorld('api', {
    listDisks: () => ipcRenderer.invoke('list-disks'),
    listFiles: (disk, folderId, options) => ipcRenderer.invoke('list-files', { disk, folderId, options }),
    listAllItems: (options) => ipcRenderer.invoke('list-all-items', { options }),

    downloadFile: (disk, fileId) => ipcRenderer.invoke('download-file', { disk, fileId }),
    downloadFileSaveAs: (disk, fileId) => ipcRenderer.invoke('download-file-saveas', { disk, fileId }),
    downloadFolderZipSaveAs: (disk, folderId, folderName) => ipcRenderer.invoke('download-folder-zip-saveas', { disk, folderId, folderName }),
    downloadDistributedSaveAs: (disk, manifestFileId, suggestedName) => ipcRenderer.invoke('download-distributed-saveas', { disk, manifestFileId, suggestedName }),
    openDistributed: (disk, manifestFileId) => ipcRenderer.invoke('open-distributed', { disk, manifestFileId }),

    uploadFileDialog: (disk, folderId, options = {}) => ipcRenderer.invoke('upload-file-dialog', { disk, folderId, options }),

    deleteItem: (disk, itemId) => ipcRenderer.invoke('delete-item', { disk, itemId }),
    deleteDistributed: (disk, manifestFileId) => ipcRenderer.invoke('delete-distributed', { disk, manifestFileId }),

    // opts: { version: the file's modified time and size, quiet: a fetch the user did not ask for } (CL-025)
    prepareDragFile: (disk, fileId, opts = {}) => ipcRenderer.invoke('prepare-drag-file', { disk, fileId, version: typeof opts.version === 'string' ? opts.version : undefined, quiet: opts.quiet === true }),
    // token: from prepareDragFile; main never takes a path from the page (CL-014)
    startFileDrag: (token) => ipcRenderer.invoke('start-file-drag', { token }),

    cancelTransfer: (jobId) => ipcRenderer.invoke('cancel-transfer', { jobId }),
    onTransferProgress: (handler) => {
        ipcRenderer.on('transfer-progress', (_, payload) => handler(payload));
    },

    renameItem: (disk, itemId, newName) => ipcRenderer.invoke('rename-item', { disk, itemId, newName }),
    renameDistributed: (disk, manifestFileId, newName) => ipcRenderer.invoke('rename-distributed', { disk, manifestFileId, newName }),
    getProviders: () => ipcRenderer.invoke('get-providers'),
    setLanguage: (lang) => ipcRenderer.invoke('set-language', { lang }),
    addDisk: (providerId, position) => ipcRenderer.invoke('add-disk', { providerId, position }),
    removeDisk: (diskId) => ipcRenderer.invoke('remove-disk', { diskId }),

    // NOTE: These methods now accept diskId (e.g. google-2) to support multiple accounts.
    providerStatus: (providerIdOrDiskId) => ipcRenderer.invoke('provider-status', { providerId: providerIdOrDiskId }),
    startAuth: (providerIdOrDiskId) => ipcRenderer.invoke('start-auth', { providerId: providerIdOrDiskId }),
    disconnect: (providerIdOrDiskId) => ipcRenderer.invoke('disconnect', { providerId: providerIdOrDiskId }),

    onAuthUpdated: (handler) => {
        ipcRenderer.on('auth-updated', (_, payload) => handler(payload));
    },

    findDuplicates: (options) => ipcRenderer.invoke('find-duplicates', { options }),
    // Files dropped onto the window (CL-013). Electron 32 removed File.path; the path now comes
    // from webUtils here, so the page hands over File objects and never a path of its own:
    // only a file the user really dropped has one (a File made by script gives '').
    uploadDroppedFiles: (disk, folderId, files) => {
        const filePaths = Array.from(files || [], f => webUtils.getPathForFile(f)).filter(Boolean);
        return ipcRenderer.invoke('upload-local-paths', { disk, folderId, filePaths });
    },

    setDiskAlias: (diskId, alias) => ipcRenderer.invoke('set-disk-alias', { diskId, alias }),
    getDiskAliases: () => ipcRenderer.invoke('get-disk-aliases'),

    getDiskQuota: (disk) => ipcRenderer.invoke('get-disk-quota', { disk }),
    readDistributedManifest: (disk, manifestFileId, name) => ipcRenderer.invoke('read-distributed-manifest', { disk, manifestFileId, name }),
});
