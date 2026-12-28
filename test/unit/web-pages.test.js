'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createWebPages } = require('../../src/lib/web-pages');

function setup({ idleMs, beatMs, lateMs } = {}) {
  const events = [];
  const killed = [];
  const children = [];
  let made = 0;
  const pages = createWebPages({
    idleMs, beatMs, lateMs, emit: (key, ev) => events.push([key, ev]), 
    box: { make: () => ({ name: `box${++made}`, exe: 'x', args: [], env: {} }), kill: async (name) => { killed.push(name); } },
    start: () => {
      const child = Object.assign(new EventEmitter(), { connected: true, sent: [], gone: false, kill() { child.gone = true; } });
      child.send = (m) => {
        child.sent.push(m);
        if (m.op === 'start') setImmediate(() => child.emit('message', { type: 'live' }));
        if (m.op === 'call') setImmediate(() => child.emit('message', { type: 'reply', id: m.id, value: /^(?:run|secret)$/.test(m.name) ? child.answer : undefined }));
      };
      children.push(child);
      return child;
    },
  });
  return { pages, events, killed, children, of: (type) => events.filter(([, e]) => e.type === type) };
}
const soon = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test('a chat has one machine, and closing it ends exactly that one', async () => {
  const s = setup();
  await s.pages.open('a', 'https://example.com/');
  await s.pages.open('a', 'https://example.com/two');
  await s.pages.open('b', 'https://example.com/');
  assert.equal(s.children.length, 2);
  await s.pages.close('a');
  assert.deepEqual([s.killed, s.pages.has('a'), s.pages.has('b')], [['box1'], false, true]);
  await s.pages.closeAll();
  assert.deepEqual(s.killed, ['box1', 'box2']);
  await assert.rejects(s.pages.look('a'), { code: 'gone' });
  await assert.rejects(s.pages.open('a', 'http://localhost/'), { code: 'address' });
});

test('a chat closed while its browser starts leaves nothing behind', async () => {
  const s = setup({ lateMs: 20 });
  const opening = s.pages.open('a', 'https://example.com/');
  await s.pages.close('a');
  await assert.rejects(opening);
  assert.deepEqual([s.killed, s.pages.count()], [['box1'], 0]);
  // Once more later, for a container docker was still making.
  await soon(60);
  assert.deepEqual(s.killed, ['box1', 'box1']);
});

test('only use keeps a machine, and one nobody uses ends', async () => {
  const s = setup({ idleMs: 120, beatMs: 30 });
  await s.pages.open('a', 'https://example.com/');
  await soon(90);
  // The page's own noise is not use.
  for (let i = 0; i < 12; i++) { s.children[0].emit('message', { type: 'error', text: 'error: x' }); s.children[0].emit('message', { type: 'state', url: 'https://example.com/' }); await soon(12); }
  assert.deepEqual([s.killed, s.of('ended').map(([, e]) => e.code)], [['box1'], ['idle']]);
});

test('no more than three run at once, the least used making room', async () => {
  const s = setup();
  for (const key of ['a', 'b', 'c']) { await s.pages.open(key, 'https://example.com/'); await soon(3); }
  s.pages.input('a', { kind: 'move', x: 1, y: 1 });
  await soon(3);
  await s.pages.open('d', 'https://example.com/');
  assert.deepEqual([s.killed, s.pages.count()], [['box2'], 3]);
  assert.deepEqual(s.of('ended').map(([key, e]) => [key, e.code]), [['b', 'room']]);
  await s.pages.closeAll();
});

test('typing pauses the agent, a message hands back, and private typing waits for the button', async () => {
  const s = setup();
  await s.pages.open('a', 'https://example.com/');
  s.pages.input('a', { kind: 'move', x: 1, y: 1 });
  s.pages.input('a', { kind: 'key', down: true, key: 'ArrowDown' });
  s.pages.input('a', { kind: 'key', down: true, key: 'c', ctrl: true });
  assert.equal(s.pages.held('a'), '');
  s.children[0].answer = false;
  s.pages.input('a', { kind: 'key', down: true, key: 'x' });
  assert.equal(s.pages.held('a'), 'typing');
  await soon();
  // One written before the last of it says nothing of what was typed since.
  const written = Date.now();
  await soon();
  s.pages.input('a', { kind: 'key', down: true, key: 'y' });
  await soon();
  s.pages.handBack('a', written);
  assert.equal(s.pages.held('a'), 'typing');
  s.pages.handBack('a');
  assert.equal(s.pages.held('a'), '');
  // A message sent while the page is still being checked counts once that is done.
  s.pages.input('a', { kind: 'key', down: true, key: 'z' });
  s.pages.handBack('a');
  assert.equal(s.pages.held('a'), 'typing');
  await soon();
  assert.equal(s.pages.held('a'), '');
  // What is typed during a check is checked too, before the page goes back.
  s.pages.input('a', { kind: 'key', down: true, key: 'a' });
  s.pages.input('a', { kind: 'key', down: true, key: 'b' });
  s.pages.handBack('a');
  s.children[0].once('message', () => { s.children[0].answer = true; });
  await soon();
  assert.equal(s.pages.held('a'), 'typing');
  s.pages.hold('a', false);
  s.pages.input('a', { kind: 'text', text: 'pasted' });
  await soon();
  s.pages.handBack('a');
  assert.equal(s.pages.held('a'), 'typing');
  s.pages.hold('a', false);
  assert.equal(s.pages.held('a'), '');
  // Private typing right after the button is not lost with what the button clears.
  s.pages.input('a', { kind: 'key', down: true, key: 'c' });
  s.children[0].once('message', () => { s.children[0].answer = false; });
  s.pages.handBack('a');
  await soon();
  assert.equal(s.pages.held('a'), 'typing');
  await s.pages.closeAll();
});

test('a page the agent is kept from is not left for another, and keys meant for it do not follow', async () => {
  const s = setup();
  await s.pages.open('a', 'https://example.com/');
  const [child] = s.children;
  const keys = () => child.sent.filter((m) => m.op === 'input' && m.event.kind === 'key').map((m) => m.event.key).join('');
  const type = (text) => { for (const key of text) s.pages.input('a', { kind: 'key', down: true, key }); };
  type('se');
  await assert.rejects(s.pages.open('a', 'https://example.com/two', { agent: true }), { code: 'held' });
  s.pages.hold('a', false);
  // The agent leaves while the user starts to type.
  const { send } = child;
  child.send = (m) => { child.sent.push(m); if (m.op === 'call' && m.name !== 'open') setImmediate(() => child.emit('message', { type: 'reply', id: m.id })); };
  const opening = s.pages.open('a', 'https://example.com/two', { agent: true });
  await soon();
  type('cr');
  child.emit('message', { type: 'moved' });
  type('et');
  assert.equal(keys(), 'secr');
  child.emit('message', { type: 'reply', id: child.sent.filter((m) => m.name === 'open').pop().id, value: 'https://example.com/two' });
  await opening;
  s.pages.input('a', { kind: 'down', x: 1, y: 1 });
  type('!');
  assert.equal(keys(), 'secr!');
  child.send = send;
  // A page that moves on by itself, or by the agent's last click, counts the same; one the user sent on does not.
  type('a');
  s.pages.input('a', { kind: 'key', down: true, key: 'Enter' });
  child.emit('message', { type: 'moved' });
  type('b');
  assert.equal(keys(), 'secr!aEnterb');
  // The user's own way there does not wait for anyone.
  await s.pages.open('a', 'https://example.com/three');
  await s.pages.closeAll();
});

test('while a page asks the user something, the agent waits', async () => {
  const s = setup();
  await s.pages.open('a', 'https://example.com/');
  s.children[0].emit('message', { type: 'dialog', open: true, asks: false, text: 'Sure?', value: '' });
  await assert.rejects(s.pages.look('a'), { code: 'asked' });
  await assert.rejects(s.pages.act('a', { action: 'press', key: 'Tab' }), { code: 'asked' });
  s.pages.reply('a', { yes: true });
  assert.deepEqual(s.children[0].sent.pop(), { op: 'reply', yes: true, text: undefined });
  s.children[0].emit('message', { type: 'dialog', open: false });
  s.children[0].answer = { url: 'https://example.com/', text: '', start: 0, length: 0, elements: [] };
  await s.pages.look('a');
  await s.pages.closeAll('off');
  assert.deepEqual(s.of('ended').map(([, e]) => e.code), ['off']);
});

test('an agent\'s input stops the moment a person types, and what it saw meanwhile is dropped', async () => {
  const s = setup();
  await s.pages.open('a', 'https://example.com/');
  s.children[0].answer = { url: 'https://example.com/', text: '', start: 0, length: 0, elements: [] };
  const looking = s.pages.look('a');
  s.pages.input('a', { kind: 'key', down: true, key: 'x' });
  await assert.rejects(looking, { code: 'held' });
  const before = s.children[0].sent.length;
  await assert.rejects(s.pages.act('a', { action: 'press', key: 'Tab' }), { code: 'held' });
  assert.equal(s.children[0].sent.slice(before).some((m) => m.name === 'key'), false);
  await s.pages.closeAll();
});

test('where an address led is what the page process reports, not what was last shown', async () => {
  const s = setup();
  await s.pages.open('a', 'https://example.com/');
  const { send } = s.children[0];
  s.children[0].send = (m) => { if (m.name === 'open') setImmediate(() => s.children[0].emit('message', { type: 'reply', id: m.id, value: 'https://landed.example/x' })); else send(m); };
  s.children[0].emit('message', { type: 'state', url: 'https://shown.example/', at: 'https://shown.example/' });
  assert.equal(await s.pages.open('a', 'https://example.com/two'), 'https://landed.example/x');
  s.children[0].send = (m) => { if (m.name === 'open') setImmediate(() => s.children[0].emit('message', { type: 'reply', id: m.id, value: 'http://localhost:3000/' })); else send(m); };
  assert.equal(await s.pages.open('a', 'https://example.com/three'), 'https://example.com/three');
  s.children[0].emit('message', { type: 'state', url: '', at: 'https://real.example/long' });
  assert.deepEqual([s.pages.url('a'), s.pages.where('a')], ['', 'https://real.example/long']);
  await s.pages.closeAll();
});

test('what a page reported goes with that page only', async () => {
  const s = setup();
  await s.pages.open('a', 'https://example.com/');
  s.children[0].emit('message', { type: 'error', text: 'error: from before', from: 'before.example' });
  s.children[0].emit('message', { type: 'error', text: 'error: from here', from: 'here.example' });
  s.children[0].emit('message', { type: 'request', text: 'GET x 404', from: 'before.example' });
  s.children[0].answer = { url: 'https://here.example/', text: '', start: 0, length: 0, elements: [] };
  const seen = await s.pages.look('a');
  assert.match(seen.text, /from here/);
  assert.doesNotMatch(seen.text, /from before|404/);
  await s.pages.closeAll();
});

test('a page process that dies takes its machine with it, and calls in flight fail', async () => {
  const s = setup();
  await s.pages.open('a', 'https://example.com/');
  s.children[0].send = () => {};
  const looking = s.pages.look('a');
  await soon();
  s.children[0].emit('exit', 1);
  await assert.rejects(looking);
  assert.deepEqual([s.killed, s.of('ended').map(([, e]) => e.code)], [['box1'], ['lost']]);
  // Words from a process that has ended are not heard.
  s.children[0].emit('message', { type: 'state', url: 'https://example.com/' });
  assert.equal(s.of('state').length, 0);
});

test('pictures are passed on only while the panel shows them', async () => {
  const s = setup();
  await s.pages.open('a', 'https://example.com/');
  const frame = { type: 'frame', data: Buffer.from('x'), width: 1, height: 1 };
  s.children[0].emit('message', frame);
  s.pages.watch('a', true);
  s.children[0].emit('message', frame);
  s.pages.watch('a', false);
  s.children[0].emit('message', frame);
  assert.equal(s.of('frame').length, 1);
  await s.pages.closeAll();
});
