'use strict';

// Names of the cloud objects that make up a distributed file (schema cloudly.distributed.v1).
//
// Since CL-005 every name carries a tag derived from the file's objectId, so two distributed
// files with the same name never share a cloud object. Before that, OneDrive's simple PUT
// replaced a same-name item in place, so a second upload overwrote the first file's parts
// and manifest, and deleting either file (or rolling back a failed upload) destroyed both.
//
//   <name>.cloudly.part-<NNNNN>-<tag>            part, first copy
//   <name>.cloudly.part-<NNNNN>-<tag>.replica    part, second copy
//   <name>.cloudly-<tag>.manifest.json           manifest
//
// Files uploaded before CL-005 use the same names without the tag; they are still recognised.

const crypto = require('crypto');

const TAG_LENGTH = 12; // 48 bits: only same-name files on the same disk need to differ
const PART_MARKER = '.cloudly.part-';
const MANIFEST_RE = /\.cloudly(?:-[0-9a-f]{12})?\.manifest\.json$/i;
// The whole end of a part name, as partName and replicaName make it and as they made it
// before CL-005 (no tag): a user file that only has the marker somewhere in its name, like
// "notes.cloudly.part-1.txt", is not ours (CL-040).
const PART_RE = /\.cloudly\.part-\d{5,}(?:-[0-9a-f]{12})?(?:\.replica)?$/;

// Hashing makes the tag independent of the objectId format (old manifests may hold
// a timestamp-based id whose first characters are the same for files uploaded together).
function objectTag(objectId) {
    const id = String(objectId || '');
    if (!id) throw new Error('objectTag: objectId is required');
    return crypto.createHash('sha256').update(id, 'utf8').digest('hex').slice(0, TAG_LENGTH);
}

function partName(name, objectId, idx) {
    if (!Number.isSafeInteger(idx) || idx < 0) throw new Error(`partName: bad index ${idx}`);
    return `${name}${PART_MARKER}${String(idx).padStart(5, '0')}-${objectTag(objectId)}`;
}

function replicaName(name, objectId, idx) {
    return `${partName(name, objectId, idx)}.replica`;
}

function manifestName(name, objectId) {
    return `${name}.cloudly-${objectTag(objectId)}.manifest.json`;
}

function legacyManifestName(name) {
    return `${name}.cloudly.manifest.json`;
}

function isManifestName(fileName) {
    return MANIFEST_RE.test(String(fileName || ''));
}

// Every part and replica name, old and new, ends like PART_RE. A user file that merely ends
// with ".replica", or has the marker elsewhere in its name, is not ours and stays visible.
function isPartName(fileName) {
    return PART_RE.test(String(fileName || ''));
}

function isInternalName(fileName) {
    return isPartName(fileName) || isManifestName(fileName);
}

// "<name>.cloudly-<tag>.manifest.json" or "<name>.cloudly.manifest.json" -> "<name>"
function displayNameFromManifestName(fileName) {
    return String(fileName || '').replace(MANIFEST_RE, '');
}

// "<name>.cloudly-<tag>.manifest.json" -> "<tag>"; null for other names (legacy scheme too).
// A rename changes the name but never the tag, so copies of a manifest are found by it (CL-058).
function manifestTagOf(fileName) {
    const m = /\.cloudly-([0-9a-f]{12})\.manifest\.json$/i.exec(String(fileName || ''));
    return m ? m[1].toLowerCase() : null;
}

// A part, replica or manifest of the distributed file with this objectId, under any display
// name: a rename keeps the tag. Legacy names carry no tag and never match.
function isNameOfObject(fileName, objectId) {
    const tag = objectTag(objectId);
    const n = String(fileName || '');
    return new RegExp(`\\.cloudly\\.part-\\d{5,}-${tag}(?:\\.replica)?$`).test(n) || manifestTagOf(n) === tag;
}

module.exports = {
    objectTag,
    isNameOfObject,
    partName,
    replicaName,
    manifestName,
    legacyManifestName,
    isManifestName,
    isPartName,
    isInternalName,
    displayNameFromManifestName,
    manifestTagOf
};
