'use strict';

// electron-builder afterPack hook (CL-012): stops the build before any installer is made if a
// secret got into the packed app (see secret-guard.js).
const path = require('path');
const { assertNoSecrets } = require('./secret-guard.js');

module.exports = async function afterPack(context) {
    const r = assertNoSecrets(context.appOutDir, path.join(__dirname, '..'));
    console.log(`  • no secrets in the build  files=${r.files} secretValuesChecked=${r.secrets}`);
};
