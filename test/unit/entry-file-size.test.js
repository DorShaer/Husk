'use strict';

// The two entry files hold many unrelated parts already. New work goes in a
// module of its own under src/lib or src/renderer, and a part that moves out
// lowers the limit here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const LIMITS = { 'src/main.js': 14000, 'src/renderer/app.js': 24500 };
const SLACK = 500;

test('the entry files do not grow', () => {
  for (const [file, limit] of Object.entries(LIMITS)) {
    const lines = fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8').split('\n').length;
    assert.ok(lines <= limit, `${file} is ${lines} lines, over its limit of ${limit}. Put the new code in a module of its own.`);
    assert.ok(lines > limit - SLACK, `${file} is down to ${lines} lines. Lower its limit in this test to keep it there.`);
  }
});
