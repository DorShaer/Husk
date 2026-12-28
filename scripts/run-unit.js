#!/usr/bin/env node
'use strict';

// Runs the unit tests in a temporary folder of their own.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { testTmp } = require('./lib/test-tmp');

const root = path.join(__dirname, '..');
const given = process.argv.slice(2);
const files = given.length ? given : fs.readdirSync(path.join(root, 'test', 'unit')).filter((f) => f.endsWith('.test.js')).map((f) => path.join('test', 'unit', f));
const tmp = testTmp();
const run = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit', env: tmp.env });
tmp.end();
process.exit(run.status === null ? 1 : run.status);
