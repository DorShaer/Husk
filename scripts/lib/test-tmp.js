'use strict';

// A temporary folder for one test run. Everything the run leaves in it goes with
// it, and so does what a run that was cut short left behind a day ago.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PREFIX = 'husk-tests-';
const OLD_MS = 24 * 60 * 60 * 1000;
const drop = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (_) {} };

// { env, end }: the environment to run the tests in, and what to call after.
function testTmp(base = os.tmpdir(), now = Date.now()) {
  for (const name of fs.readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = path.join(base, name);
    try { if (now - fs.lstatSync(dir).mtimeMs > OLD_MS) drop(dir); } catch (_) {}
  }
  const dir = fs.mkdtempSync(path.join(base, PREFIX));
  return { dir, env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir }, end: () => drop(dir) };
}

module.exports = { testTmp };
