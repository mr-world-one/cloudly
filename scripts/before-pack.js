'use strict';

// electron-builder beforePack hook (CL-012): writes build-gen/oauth-clients.json, the only
// OAuth settings that ship with the app (see oauth-public-config.js).
const path = require('path');
const { writePublicOAuthConfig } = require('./oauth-public-config.js');

module.exports = async function beforePack() {
    const out = writePublicOAuthConfig(path.join(__dirname, '..'));
    console.log(`  • public OAuth settings written  file=${path.relative(path.join(__dirname, '..'), out)}`);
};
