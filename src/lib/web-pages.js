'use strict';

const { fork } = require('child_process');
const path = require('path');
const { createDriver } = require('./page-driver');
const { webUrl, pageHost } = require('./browser-policy');
const { CHROME_ARGS } = require('./web-page');

// Web pages shown beside chats. Each chat's page runs in a browser in a container of
// its own and reaches Husk as pictures. A container is kept only while a person or an
// agent uses it.

const KEEP = 3;
const IDLE_MS = 30 * 60 * 1000;
const BEAT_MS = 30 * 1000;
const START_MS = 90 * 1000;
const NOTES = 30;
const CALL_MS = 30000;
const WHY = {
  idle: 'It was not used for a while, so it was closed.',
  lost: 'The connection to it was lost.',
  room: 'It was closed to make room for another one.',
  start: 'The isolated browser did not start.',
  off: 'The isolated browser was removed, so it was closed.',
};

const HELD = 'The user is clicking or typing on this page and has not handed it back. Wait, or ask them to press “Give it back” under the page.';
const ASKED = 'The page is asking the user something. Wait for their answer, then look again.';

// The page's process gets no part of Husk's environment; docker's own part goes with the command it runs.
function forkPage() {
  const env = { ELECTRON_RUN_AS_NODE: '1' };
  for (const k of ['SystemRoot', 'windir']) if (process.env[k]) env[k] = process.env[k];
  return fork(path.join(__dirname, 'web-page.js'), [], { env, execArgv: ['--max-old-space-size=300'], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
}

// emit(key, event) reaches the panel; confirm(key, { label, action, url }) asks a person;
// free(key, url) says whether they already agreed to everything on that site.
function createWebPages({ box, emit, confirm = async () => false, free = () => false, color, name = () => '', stub = 0, start = forkPage, idleMs = IDLE_MS, beatMs = BEAT_MS, lateMs = 30000, now = Date.now }) {
  const pages = new Map(); // key -> page

  function failure(code, message) { return Object.assign(new Error(message || WHY[code] || 'The isolated browser is not open.'), { code }); }

  function call(p, name, args = {}) {
    return new Promise((resolve, reject) => {
      if (p.phase === 'ended' || !p.child) { reject(failure('lost')); return; }
      const id = ++p.lastCall;
      const timer = setTimeout(() => { p.calls.delete(id); reject(new Error('The page took too long to answer.')); }, CALL_MS);
      p.calls.set(id, { resolve, reject, timer });
      tellChild(p, { op: 'call', id, name, args });
    });
  }
  function tellChild(p, msg) { try { if (p.child && p.child.connected) p.child.send(msg); } catch (_) {} }

  function hands(p) {
    // An agent's own input stops the moment a person types.
    const mine = (name, args) => (p.held ? Promise.reject(failure('held', HELD)) : call(p, name, args));
    return {
      moves: () => p.moves,
      run: (code) => call(p, 'run', { code }),
      settled: () => call(p, 'settled'),
      async picture() { const b = await call(p, 'picture', { quality: 80 }); return b ? Buffer.from(b).toString('base64') : ''; },
      size: () => p.size,
      click: (x, y) => mine('click', { x, y }),
      async wheel(x, y, dy) { while (await mine('wheel', { x, y, dy }) === false); },
      key: (name) => mine('key', { name }),
      selectAll: () => mine('selectAll'),
      insert: (text) => mine('insert', { text }),
      clear: () => mine('clear'),
      choose: (code) => mine('run', { code }),
      go: (action) => mine('go', { action }),
    };
  }

  const keep = (list, { text, from }) => list.concat({ text, from }).slice(-NOTES);
  // What the page at an address reported, and nothing a page before it did.
  const said = (list, url) => { const host = pageHost(url); return host ? list.filter((n) => n.from === host).map((n) => n.text) : []; };
  function heard(p, msg) {
    if (!msg || p.phase === 'ended') return;
    const { key } = p;
    switch (msg.type) {
      case 'live': p.up(); break;
      case 'ended': finish(p, msg.why); break;
      case 'reply': {
        const w = p.calls.get(msg.id);
        if (!w) break;
        p.calls.delete(msg.id);
        clearTimeout(w.timer);
        if (msg.error) w.reject(new Error(String(msg.error))); else w.resolve(msg.value);
        break;
      }
      case 'state':
        p.url = webUrl(msg.url) || ''; p.at = String(msg.at || ''); p.title = String(msg.title || '');
        emit(key, { type: 'state', url: p.url, title: p.title, loading: !!msg.loading, back: !!msg.back, forward: !!msg.forward });
        break;
      case 'frame': if (p.watched) emit(key, { type: 'frame', data: msg.data, width: msg.width, height: msg.height }); break;
      case 'moved':
        p.moves++;
        // Keys meant for a page the user did not leave by themselves do not go to the next one.
        if (p.held && (p.opening || now() - p.went > 5000)) p.deaf = true;
        break;
      case 'dialog': p.asked = !!msg.open; emit(key, { type: 'dialog', open: !!msg.open, asks: !!msg.asks, text: msg.text, value: msg.value }); break;
      case 'reset': p.errors = []; p.failed = []; emit(key, { type: 'reset' }); break;
      case 'error':
        p.errors = keep(p.errors, msg);
        if (/^error:/.test(msg.text)) emit(key, { type: 'error', text: msg.text.replace(/^error: ?/, ''), at: '' });
        break;
      case 'request': p.failed = keep(p.failed, msg); break;
      case 'said': case 'failed': case 'info': emit(key, { type: msg.type, text: msg.text }); break;
      case 'cursor': emit(key, { type: 'cursor', name: msg.name }); break;
      default:
    }
  }

  // Ends a page, its process and its container. Resolves once the container is gone.
  function finish(p, code) {
    if (p.phase === 'ended') return p.killed;
    const early = p.phase === 'starting';
    p.phase = 'ended';
    clearInterval(p.beat);
    clearTimeout(p.limit);
    if (pages.get(p.key) === p) pages.delete(p.key);
    for (const w of p.calls.values()) { clearTimeout(w.timer); w.reject(failure(code)); }
    p.calls.clear();
    if (p.child) { tellChild(p, { op: 'end' }); const { child } = p; setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 300).unref(); }
    p.down(failure(code));
    if (code !== 'closed') emit(p.key, { type: 'ended', code, text: WHY[code] || WHY.lost });
    p.killed = box.kill(p.run.name).catch(() => {});
    // Docker may still have been making it, and finishes that after it was told to stop.
    if (early) setTimeout(() => { box.kill(p.run.name).catch(() => {}); }, lateMs).unref();
    return p.killed;
  }

  function create(key) {
    const p = {
      key, phase: 'starting', child: null, calls: new Map(), lastCall: 0, url: '', at: '', title: '', errors: [], failed: [], moves: 0, turn: Promise.resolve(),
      held: '', typedAt: 0, typed: 0, backAt: 0, careful: false, secret: false, checking: false, asked: false, opening: false, went: 0, deaf: false, watched: false, usedAt: now(), size: { width: 1100, height: 750, scale: 1 }, killed: Promise.resolve(),
    };
    p.run = box.make(CHROME_ARGS);
    p.live = new Promise((resolve, reject) => { p.up = () => { p.phase = 'live'; clearTimeout(p.limit); resolve(); }; p.down = reject; });
    p.live.catch(() => {});
    p.driver = createDriver(hands(p), { local: false, color, name: () => name(key), tell: (text) => emit(key, { type: 'agent', text }), confirm: (what) => confirm(key, { ...what, url: p.at }) });
    pages.set(key, p);
    for (const old of [...pages.values()].sort((a, b) => a.usedAt - b.usedAt)) { if (pages.size <= KEEP) break; if (old !== p) finish(old, 'room'); }
    p.limit = setTimeout(() => finish(p, 'start'), START_MS);
    p.limit.unref();
    p.child = start();
    p.child.on('message', (msg) => heard(p, msg));
    p.child.on('error', () => finish(p, 'lost'));
    p.child.on('exit', () => finish(p, p.phase === 'starting' ? 'start' : 'lost'));
    tellChild(p, { op: 'start', run: p.run, stub });
    tellChild(p, { op: 'size', ...p.size });
    p.beat = setInterval(() => { if (now() - p.usedAt > idleMs) finish(p, 'idle'); }, beatMs);
    p.beat.unref();
    return p;
  }

  const use = (key) => {
    const p = pages.get(key);
    if (!p || p.phase !== 'live') throw failure('gone', 'Nothing is open in the browser panel. Call open first.');
    p.usedAt = now();
    return p;
  };

  return {
    // Opens an address in the chat's own isolated browser, starting it when needed,
    // one after another. Resolves to where that address led. agent says whose wish it is.
    async open(key, value, { agent = false } = {}) {
      const url = webUrl(value);
      if (!url) throw failure('address', 'That is not a public web address.');
      const p = pages.get(key) || create(key);
      p.usedAt = now();
      await p.live;
      const turn = p.turn.then(() => {
        if (agent && p.held) throw failure('held', HELD);
        p.opening = agent;
        return call(p, 'open', { url });
      }).then((at) => { p.usedAt = now(); return pageHost(at) ? String(at) : url; }).finally(() => { p.opening = false; });
      p.turn = turn.catch(() => {});
      return turn;
    },
    // What was seen is dropped when a person started typing meanwhile.
    async look(key, opts) {
      const p = use(key);
      if (p.asked) throw failure('asked', ASKED);
      const seen = p.held ? null : await p.driver.look(opts, (url) => ({ errors: said(p.errors, url), failed: said(p.failed, url) }));
      if (p.held) throw failure('held', HELD);
      return seen;
    },
    async act(key, args) {
      const p = use(key);
      if (p.asked) throw failure('asked', ASKED);
      await p.driver.act(args, { careful: p.careful, free: free(key, p.at) });
      // What the agent typed is not the user's secret, so it never keeps the page with them.
      if (args.action === 'type' && !p.held) await call(p, 'secret').catch(() => {});
    },
    survey: (key) => use(key).driver.survey(),
    // The person's answer to a question of the page's own.
    reply(key, { yes, text } = {}) { const p = pages.get(key); if (p) { p.usedAt = now(); tellChild(p, { op: 'reply', yes: !!yes, text }); } },
    async shot(key) { const b = await call(use(key), 'picture', { quality: 90 }).catch(() => null); return b ? `data:image/jpeg;base64,${Buffer.from(b).toString('base64')}` : ''; },
    async copy(key) { return String(await call(use(key), 'run', { code: "(() => { const a = document.activeElement; return a && typeof a.selectionStart === 'number' && a.type !== 'password' ? a.value.slice(a.selectionStart, a.selectionEnd) : String(getSelection()); })()" }) || '').slice(0, 100000); },
    go(key, action) { const p = pages.get(key); if (p && p.phase === 'live') { p.usedAt = now(); call(p, 'go', { action }).catch(() => {}); } },
    // A person's own mouse and keyboard. Typing pauses the agent.
    input(key, event) {
      const p = pages.get(key);
      if (!p || p.phase !== 'live' || !event) return;
      p.usedAt = now();
      if (event.kind === 'down') p.deaf = false;
      if (event.kind === 'down' || (event.kind === 'key' && event.key === 'Enter')) p.went = now();
      if (p.deaf && (event.kind === 'text' || event.kind === 'key')) return;
      const typing = event.kind === 'text' || (event.kind === 'key' && event.down && !event.ctrl && !event.meta && String(event.key).length === 1);
      if (typing) {
        p.careful = true;
        p.typedAt = now();
        if (!p.held) { p.held = 'typing'; emit(key, { type: 'held', on: true, typing: true }); }
        p.typed++;
      }
      tellChild(p, { op: 'input', event });
      if (typing && !p.secret && !p.checking) this.check(p);
    },
    // Looks whether what was typed went into a password field, again for anything
    // typed meanwhile, and then hands the page back if a message asked for it.
    async check(p) {
      p.checking = true;
      for (let seen = -1; seen !== p.typed && !p.secret;) {
        seen = p.typed;
        if (await call(p, 'secret').catch(() => true)) p.secret = true;
      }
      p.checking = false;
      const { backAt } = p;
      p.backAt = 0;
      if (backAt) this.handBack(p.key, backAt);
    },
    // touched: by a click on the page, which the next message undoes like typing.
    hold(key, on, touched) {
      const p = pages.get(key);
      if (!p) return;
      if (on && touched) p.typedAt = now();
      p.held = on ? (touched ? 'typing' : 'user') : '';
      if (!on && p.secret) {
        p.secret = false;
        // Clears what the page noted so far. Typing that came meanwhile may be in it.
        const seen = p.typed;
        call(p, 'secret').catch(() => true).then((yes) => { if (yes && p.typed !== seen) p.secret = true; });
      }
      emit(key, { type: 'held', on: !!on, typing: !!(on && touched) });
    },
    // A message to the agent hands back a page that was only typed on, never one
    // the user paused or typed something private on. at is when it was written:
    // one that waited in line says nothing of what was typed since. One that comes
    // while the page is still being checked for a password counts after that.
    handBack(key, at = now()) {
      const p = pages.get(key);
      if (!p || p.held !== 'typing' || at < p.typedAt || p.secret) return;
      if (p.checking) p.backAt = at; else this.hold(key, false);
    },
    held: (key) => (pages.get(key) || {}).held || '',
    size(key, { width, height, scale }) {
      const p = pages.get(key);
      if (!p) return;
      p.size = { width: Math.round(Number(width) || 1100), height: Math.round(Number(height) || 750), scale: Math.min(2, Math.max(1, Number(scale) || 1)) };
      tellChild(p, { op: 'size', ...p.size });
    },
    watch(key, on) { const p = pages.get(key); if (p && p.watched !== !!on) { p.watched = !!on; tellChild(p, { op: 'watch', on: !!on }); } },
    drawn(key) { const p = pages.get(key); if (p) tellChild(p, { op: 'drawn' }); },
    url: (key) => (pages.get(key) || {}).url || '',
    // Where the page really is, for deciding what is allowed there.
    where: (key) => (pages.get(key) || {}).at || '',
    has: (key) => pages.has(key),
    close: (key) => { const p = pages.get(key); return p ? finish(p, 'closed') : Promise.resolve(); },
    closeAll: (code = 'closed') => Promise.all([...pages.values()].map((p) => finish(p, code))),
    count: () => pages.size,
  };
}

module.exports = { createWebPages, HELD };
