'use strict';

// Ids of disks and of cloud items, checked wherever they come from (CL-014): the page (IPC),
// a manifest of a distributed file, a saved list.

// google-1, onedrive-12: the only shape a disk id has (see parseDiskId in disk-store.js).
const DISK_ID = /^[a-z]+-[1-9]\d{0,8}$/;

function isDiskId(value) {
    return typeof value === 'string' && DISK_ID.test(value);
}

// Cloud item ids are opaque strings (Google: letters, digits, - and _; OneDrive e.g.
// D4648F06C91D9D3D!54927; both also take 'root'). They go into API URLs, so anything that
// could change the URL's path is refused: / and \, control characters, and the dot segments
// '.' and '..' (encodeURIComponent keeps them, and a URL parser turns .../items/.. into the
// parent path: /me/drive/items/.. becomes /me/drive).
const MAX_ITEM_ID = 1024;

function isItemId(value) {
    return typeof value === 'string'
        && value.length > 0
        && value.length <= MAX_ITEM_ID
        && !/[\u0000-\u001f\u007f/\\]/.test(value)
        && value !== '.'
        && value !== '..';
}

function assertItemId(value, what = 'item id') {
    if (!isItemId(value)) {
        const shown = typeof value === 'string' ? JSON.stringify(value.slice(0, 64)) : typeof value;
        throw Object.assign(new Error(`Invalid ${what}: ${shown}`), { code: 'BAD_ID' });
    }
    return value;
}

module.exports = { isDiskId, isItemId, assertItemId, MAX_ITEM_ID };
