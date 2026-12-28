'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { testTmp } = require('../../scripts/lib/test-tmp');

test('a run cleans up after itself and after an old one, and touches nothing else', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-tmp-'));
  for (const name of ['husk-tests-old', 'husk-tests-new', 'husk-other']) fs.mkdirSync(path.join(base, name));
  for (const name of ['husk-tests-old', 'husk-other']) fs.utimesSync(path.join(base, name), 1, 1);
  const tmp = testTmp(base);
  fs.writeFileSync(path.join(tmp.env.TMPDIR, 'left.txt'), 'x');
  assert.deepEqual(fs.readdirSync(base).sort(), ['husk-other', 'husk-tests-new', path.basename(tmp.dir)].sort());
  tmp.end();
  assert.deepEqual(fs.readdirSync(base).sort(), ['husk-other', 'husk-tests-new']);
  fs.rmSync(base, { recursive: true });
});
