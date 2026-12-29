'use strict';

// Everything the window is offered is used by the window or by a test, and
// every request it can make has someone to answer it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
function files(dir, keep) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'vendor' || e.name === 'node_modules' ? [] : files(file, keep);
    return keep.test(e.name) ? [file] : [];
  });
}

const preload = read('src/preload.js');
const offered = [...preload.matchAll(/^\s+(\w+): (?:async )?\(?[^=\n]*\)? => ipcRenderer\.(?:invoke|send)\('([\w:.-]+)'/gm)].map((m) => ({ name: m[1], channel: m[2] }));

test('every method the window is offered is used somewhere', () => {
  assert.ok(offered.length > 150, 'the bridge was read');
  const users = [...files('src/renderer', /\.(js|html)$/), ...files('test', /\.js$/), ...files('scripts', /\.js$/)].map(read).join('\n');
  const unused = offered.filter(({ name }) => !new RegExp(`\\b${name}\\b`).test(users)).map((o) => `${o.name} (${o.channel})`);
  assert.deepEqual(unused, [], 'remove these from src/preload.js and their handlers, or use them');
});

test('every request the window can make is answered', () => {
  const main = files('src', /\.js$/).filter((f) => !f.startsWith(path.join('src', 'renderer')) && f !== path.join('src', 'preload.js')).map(read).join('\n');
  const answered = new Set([...main.matchAll(/(?:ipcMain\.(?:handle|on)|registerInstallHandler)\(\s*'([\w:.-]+)'/g)].map((m) => m[1]));
  // Channels registered by a name put together at run time: 'area:' + action.
  const built = [...main.matchAll(/ipcMain\.(?:handle|on)\(\s*'([\w.-]+:)' \+/g)].map((m) => m[1]);
  const silent = [...new Set(offered.map((o) => o.channel))].filter((channel) => !answered.has(channel) && !built.some((area) => channel.startsWith(area)));
  assert.deepEqual(silent, []);
});
