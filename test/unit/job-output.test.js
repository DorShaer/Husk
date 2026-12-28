'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJobOutput, TAIL_BYTES } = require('../../src/lib/job-output');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-job-output-'));
const tasks = path.join(root, 'tasks');
fs.mkdirSync(tasks);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const write = (name, text) => { const file = path.join(tasks, name); fs.writeFileSync(file, text); return file; };

test('the output reads as a terminal would leave it', () => {
  const file = write('b1.output', '\u001b[32mok\u001b[0m one\r\n10%\r55%\r100% done\nbell\u0007 שלום\n\n');
  assert.deepEqual(readJobOutput(file, 'b1'), { ok: true, cut: false, text: 'ok one\n100% done\nbell שלום' });
  assert.deepEqual(readJobOutput(write('b2.output', ''), 'b2'), { ok: true, cut: false, text: '' });
});

test('a long output gives its end, from the start of a line', () => {
  const file = write('b3.output', Array.from({ length: 9000 }, (_, i) => `line ${i} é`).join('\n'));
  const res = readJobOutput(file, 'b3');
  assert.equal(res.cut, true);
  assert.ok(Buffer.byteLength(res.text) <= TAIL_BYTES);
  assert.match(res.text.split('\n')[0], /^line \d+ é$/);
  assert.match(res.text, /line 8999 é$/);
});

test('only the job\'s own plain file is read', () => {
  const file = write('b4.output', 'x');
  const elsewhere = path.join(root, 'b4.output');
  fs.writeFileSync(elsewhere, 'x');
  fs.symlinkSync(elsewhere, path.join(tasks, 'b5.output'));
  fs.mkdirSync(path.join(tasks, 'b6.output'));
  for (const [at, id] of [[file, 'other'], [elsewhere, 'b4'], [path.join(tasks, 'b5.output'), 'b5'], [path.join(tasks, 'b6.output'), 'b6'], [path.join(tasks, 'none.output'), 'none'], ['tasks/b4.output', 'b4'], ['', 'b4'], [undefined, undefined]]) {
    assert.equal(readJobOutput(at, id).ok, false, String(at));
  }
});
