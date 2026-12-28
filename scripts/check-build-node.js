'use strict';

// Preflight for the packaging scripts. npm only warns about "engines", and on an
// older Node the build fails deep inside its tools without naming the version.

const REQUIRED = require('../package.json').engines.node.replace(/^[^\d]*/, '');

function parse(v) {
  return String(v).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
}

function lower(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

const have = parse(process.versions.node);
const need = parse(REQUIRED);

if (lower(have, need)) {
  const msg = [
    '',
    `  Packaging needs Node >= ${need.join('.')}, this is ${have.join('.')}.`,
    '',
    '    nvm use 22        # or any Node at or above the floor above',
    '',
  ].join('\n');
  process.stderr.write(msg);
  process.exit(1);
}
