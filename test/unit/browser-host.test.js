'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const net = require('node:net');
const { createBrowserHost, answer, TOOLS } = require('../../src/lib/browser-host');
const page = require('../../src/lib/page-scripts');

test('each chat reaches only its own page, and only with its key', async () => {
  const asked = [];
  const host = createBrowserHost({ call: async (chat, name) => { asked.push([chat, name]); return { text: chat }; } });
  const talk = (cfg, lines) => new Promise((resolve) => {
    const child = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (out.split('\n').length > lines.length) child.kill(); });
    child.on('close', () => resolve(out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))));
    for (const l of lines) child.stdin.write(JSON.stringify(l) + '\n');
  });
  const look = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'look' } };
  const a = await host.serverFor('a');
  const b = await host.serverFor('b');
  assert.equal((await talk(a, [look]))[0].result.content[0].text, 'a');
  assert.equal((await talk(b, [look]))[0].result.content[0].text, 'b');
  // A restarted chat gets a new key and the old one stops working.
  await host.serverFor('a');
  assert.deepEqual(await talk(a, [look]), []);
  assert.deepEqual(await talk({ ...a, env: { ...a.env, HUSK_BROWSER_KEY: 'guess' } }, [look]), []);
  assert.deepEqual(asked, [['a', 'look'], ['b', 'look']]);
  // A closed chat's line ends, also one that is in use.
  const open = net.connect(b.env.HUSK_BROWSER_SOCKET, () => open.write(`${b.env.HUSK_BROWSER_KEY}\n${JSON.stringify(look)}\n`));
  await new Promise((resolve) => { open.once('data', resolve); });
  const closed = new Promise((resolve) => { open.on('close', resolve); });
  host.drop('b');
  await closed;
  assert.deepEqual(await talk(b, [look]), []);
  await new Promise((resolve) => { const s = net.connect(a.env.HUSK_BROWSER_SOCKET, () => s.write('x'.repeat(500))); s.on('close', resolve); s.on('error', () => {}); });
  host.close();
});

test('tool calls answer with pictures and text, and failures as text the agent can read', async () => {
  const say = (method, params, call) => answer({ method, params }, call, '1');
  assert.deepEqual((await say('tools/list')).tools.map((t) => t.name), TOOLS.map((t) => t.name));
  const ok = await say('tools/call', { name: 'look' }, async () => ({ text: 't', images: ['AA'] }));
  assert.deepEqual(ok.content.map((c) => c.type), ['image', 'text']);
  const bad = await say('tools/call', { name: 'act', arguments: { action: 'click' } }, async () => { throw new Error('Look again.'); });
  assert.deepEqual([bad.isError, bad.content[0].text], [true, 'Look again.']);
  await assert.rejects(say('tools/call', { name: 'rm' }), /Unknown tool/);
  await assert.rejects(say('resources/list'), /Method not found/);
});

test('every script sent to a page is complete code', () => {
  const { Script } = require('node:vm');
  for (const [name, make] of Object.entries(page)) assert.doesNotThrow(() => new Script(make(1, 'x')), name);
});
