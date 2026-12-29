'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createFramer, encodeLine } = require('../../src/lib/jsonrpc-stdio');

test('framer parses one line per message and tolerates split chunks', () => {
  const got = [];
  const f = createFramer((m) => got.push(m));
  f.push('{"a":1}\n{"b"');
  f.push(':2}\n');
  f.push(Buffer.from('{"c":3}\n{"d":4}\n'));
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }]);
});

test('framer skips blank lines and reports malformed lines without throwing', () => {
  const got = [];
  const bad = [];
  const f = createFramer((m) => got.push(m), (raw) => bad.push(raw));
  f.push('\n\n{"ok":true}\nnot json here\n   \n');
  assert.deepEqual(got, [{ ok: true }]);
  assert.deepEqual(bad, ['not json here']);
});

test('flush parses a trailing line without a newline', () => {
  const got = [];
  const f = createFramer((m) => got.push(m));
  f.push('{"tail":1}');
  assert.deepEqual(got, []);
  f.flush();
  assert.deepEqual(got, [{ tail: 1 }]);
  f.flush();
  assert.deepEqual(got, [{ tail: 1 }]);
});

test('encodeLine terminates with a newline', () => {
  assert.equal(encodeLine({ x: 1 }), '{"x":1}\n');
});

test('a character cut between two chunks arrives whole', () => {
  const line = Buffer.from(JSON.stringify({ t: 'שלום 🙂 é' }) + '\n');
  for (let i = 1; i < line.length; i++) {
    const got = [];
    const f = createFramer((m) => got.push(m.t));
    f.push(line.subarray(0, i));
    f.push(line.subarray(i));
    assert.deepEqual(got, ['שלום 🙂 é'], `cut at byte ${i}`);
  }
  const tail = [];
  const f = createFramer((m) => tail.push(m.t));
  const whole = Buffer.from('{"t":"🙂"}');
  f.push(whole.subarray(0, 8));
  f.push(whole.subarray(8));
  f.flush();
  assert.deepEqual(tail, ['🙂']);
});

test('a line that never ends is dropped, and the next one is read', () => {
  const got = [];
  const bad = [];
  const f = createFramer((m) => got.push(m), (raw) => bad.push(raw), { maxLine: 50 });
  f.push('{"a":1}\n');
  for (let i = 0; i < 10; i++) f.push('x'.repeat(20));
  f.push('still the long one\n{"b":2}\n');
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }]);
  assert.equal(bad.length, 1);
  assert.match(bad[0], /dropped/);
});

