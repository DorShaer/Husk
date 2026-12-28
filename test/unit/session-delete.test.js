'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sessionTargets } = require('../../src/lib/session-delete');
const { opensAsDocument } = require('../../src/lib/open-file');

function stores() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'husk-delete-')));
  const roots = { claude: path.join(base, 'claude'), copilot: path.join(base, 'copilot'), codex: path.join(base, 'codex') };
  for (const r of Object.values(roots)) fs.mkdirSync(path.join(r, 'p'), { recursive: true });
  return { base, roots };
}

test('a claude session takes its own folder with it and nothing beside it', () => {
  const { base, roots } = stores();
  const file = path.join(roots.claude, 'p', 'abc.jsonl');
  fs.writeFileSync(file, '');
  fs.mkdirSync(path.join(roots.claude, 'p', 'abc'));
  fs.mkdirSync(path.join(roots.claude, 'p', 'abcd'));
  assert.deepEqual(sessionTargets({ agent: 'claude', file, id: 'abc' }, roots), [file, path.join(roots.claude, 'p', 'abc')]);
  fs.rmSync(base, { recursive: true });
});

test('a path outside the store of the named CLI is refused', () => {
  const { base, roots } = stores();
  const outside = path.join(base, 'x.jsonl');
  const other = path.join(roots.codex, 'p', 'x.jsonl');
  fs.writeFileSync(outside, '');
  fs.writeFileSync(other, '');
  const link = path.join(roots.claude, 'p', 'link.jsonl');
  fs.symlinkSync(outside, link);
  for (const file of [outside, other, link, path.join(roots.claude, 'p'), path.join(roots.claude, '..', 'x.jsonl'), '']) {
    assert.equal(sessionTargets({ agent: 'claude', file, id: 'x' }, roots), null, file);
  }
  assert.equal(sessionTargets({ agent: 'constructor', file: other, id: 'x' }, roots), null);
  assert.deepEqual(sessionTargets({ agent: 'codex', file: other, id: 'x' }, roots), [other]);
  fs.rmSync(base, { recursive: true });
});

test('a copilot session is the one folder named after it', () => {
  const { base, roots } = stores();
  const dir = path.join(roots.copilot, 'p');
  assert.deepEqual(sessionTargets({ agent: 'copilot', file: dir, id: 'p' }, roots), [dir]);
  assert.equal(sessionTargets({ agent: 'copilot', file: dir, id: 'q' }, roots), null);
  assert.equal(sessionTargets({ agent: 'copilot', file: roots.copilot, id: 'copilot' }, roots), null);
  fs.rmSync(base, { recursive: true });
});

test('only files the desktop shows are opened', () => {
  const plain = { mode: 0o100644 };
  assert.equal(opensAsDocument('/p/notes.md', plain, 'linux'), true);
  assert.equal(opensAsDocument('/p/index.html', plain, 'darwin'), true);
  assert.equal(opensAsDocument('/p/app.js', plain, 'linux'), true);
  assert.equal(opensAsDocument('/p/app.js', plain, 'win32'), false);
  assert.equal(opensAsDocument('/p/Setup.EXE', plain, 'win32'), false);
  for (const name of ['x.desktop', 'x.msc', 'x.chm', 'x.unknown', 'noextension', 'notes.md.exe']) {
    for (const os of ['linux', 'darwin', 'win32']) assert.equal(opensAsDocument('/p/' + name, plain, os), false, name);
  }
  assert.equal(opensAsDocument('/p/tool.py', { mode: 0o100755 }, 'linux'), false);
});
