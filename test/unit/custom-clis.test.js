'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { checkCommand, checkName, cleanClis, findTransport, endsAtOnce } = require('../../src/lib/custom-clis');
const { setCustomClis, transportFor, acpArgs } = require('../../src/lib/chat-transport');

test('only a program can be added, by name or full path', () => {
  for (const ok of ['neon', 'claude-work', '/opt/work/bin/claude', ' neon ']) assert.equal(checkCommand(ok, 'linux').ok, true, ok);
  assert.equal(checkCommand('C:\\tools\\neon.exe', 'win32').ok, true);
  for (const bad of ['', '  ', null, 7, 'neon --acp', 'neon; ls', 'neon|x', '$(id)', '`id`', '~/bin/neon', '--acp', './neon', 'bin/neon', '../neon', 'C:\\neon', 'a\nb', 'x'.repeat(201)]) assert.equal(checkCommand(bad, 'linux').ok, false, String(bad));
  assert.equal(checkName('  My   CLI ', '/opt/neon'), 'My CLI');
  assert.equal(checkName('', '/opt/bin/neon'), 'neon');
});

test('a saved list of another shape is not used', () => {
  assert.deepEqual(cleanClis('x'), []);
  assert.deepEqual(cleanClis([null, { command: 'a b' }, { command: 'neon', transport: 'acp', args: ['--acp'] }, { command: 'neon' }, { command: 'odd', transport: 'acp', args: ['--run', 'x'] }, { command: 'w', transport: 'shell' }]), [
    { command: 'neon', label: 'neon', transport: 'acp', args: ['--acp'] }, { command: 'odd', label: 'odd', transport: null, args: [] }, { command: 'w', label: 'w', transport: null, args: [] },
  ]);
});

test('an added CLI speaks what it was found to, and never changes one Husk knows', () => {
  setCustomClis([{ command: '/opt/neon', transport: 'acp', args: ['acp'] }, { command: 'wrap', transport: 'claude' }, { command: '/x/codex', transport: 'acp', args: ['acp'] }]);
  assert.deepEqual([transportFor('/opt/neon'), acpArgs('/opt/neon'), transportFor('wrap'), transportFor('codex'), acpArgs('gemini')], ['acp', ['acp'], 'claude', 'codex', ['--acp']]);
  setCustomClis([]);
  assert.equal(transportFor('/opt/neon'), null);
});

test('a program is asked how it can be talked to', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-clis-'));
  const make = (name, body) => { const file = path.join(dir, name); fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o755 }); return file; };
  const answer = "process.stdin.once('data', () => console.log(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } })));";
  const find = (exe, version) => findTransport({ spawn, exe, env: process.env, cwd: dir, version, ms: 1500 });
  assert.deepEqual(await find(make('sub', `if (process.argv[2] === 'acp') { ${answer} } else process.exit(1);`)), { transport: 'acp', args: ['acp'] });
  assert.deepEqual(await find(make('plain', "console.log('hello'); setInterval(() => {}, 1000);")), { transport: null, args: [] });
  assert.deepEqual(await find(make('odd', "process.stdin.once('data', () => console.log(JSON.stringify({ id: 1, error: {} })));")), { transport: null, args: [] });
  assert.deepEqual(await find('/none', '2.1.0 (Claude Code)'), { transport: 'claude', args: [] });
  fs.rmSync(dir, { recursive: true });
});

test('a program that ends at once is told from one that stays', async () => {
  const term = (after) => ({ killed: 0, onExit(fn) { if (after !== null) setTimeout(fn, after); }, kill() { this.killed++; } });
  const gone = term(5);
  assert.equal(await endsAtOnce({ open: () => gone, ms: 60 }), true);
  const stays = term(null);
  assert.equal(await endsAtOnce({ open: () => stays, ms: 30 }), false);
  assert.equal(stays.killed, 1);
  assert.equal(await endsAtOnce({ open: () => { throw new Error('no terminal here'); }, ms: 30 }), false);
});
