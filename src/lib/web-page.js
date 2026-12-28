'use strict';

const { webUrl, pageHost } = require('./browser-policy');
const { openLine } = require('./browser-line');
const scripts = require('./page-scripts');

// One isolated browser, run as a process of its own by web-pages.js. It starts the
// container, speaks the DevTools protocol to the browser in it and passes on only
// what is named here, checked for size and shape.

const WORLD = 'husk';
const SHOT = 'Page.captureScreenshot';
const WHO = 'Browser.getVersion';
const CALL_MS = 15000;
const PICTURE_MS = 5000;
const FRAME_MAX = 6 * 1024 * 1024;
const SIDE_MAX = 4096;
const VALUE_MAX = 2 * 1024 * 1024;
const AT_MAX = 5000; // of an address: more than enough to tell its host
// Of each kind, since a page can report without end; what a person is shown, less.
const NOTES_A_SECOND = 20;
const SHOWN_A_SECOND = 1;
const ASK_MS = 2 * 60 * 1000;
const NO_DOWNLOADS = 'Downloads are off in this browser. Open the page in your own browser to save files.';
const CURSORS = ['default', 'pointer', 'text', 'grab', 'grabbing', 'crosshair', 'move', 'not-allowed', 'wait', 'progress', 'zoom-in', 'zoom-out', 'col-resize', 'row-resize', 'ew-resize', 'ns-resize'];
// Pages behind Back are not kept running: a few heavy ones would fill the container.
const CHROME_ARGS = [
  '--headless=new', '--remote-debugging-pipe', '--user-data-dir=/tmp/browser', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--disable-extensions', '--disable-sync', '--disable-back-forward-cache', '--disable-dev-shm-usage', '--disable-quic', '--disable-features=Translate,OptimizationHints,MediaRouter',
  '--proxy-server=http://127.0.0.1:PORT', '--proxy-bypass-list=<-loopback>', '--window-size=1280,800', 'about:blank',
];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (v, n) => String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const num = (v, low, high) => Math.min(high, Math.max(low, Number(v) || 0));

// Width and height of a plain JPEG as Chrome writes it: one frame, one scan and
// nothing after its end. Null for anything else.
function jpegSize(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let size = null;
  for (let i = 2; i + 4 < b.length;) {
    const mark = b[i + 1];
    const length = b.readUInt16BE(i + 2);
    if (b[i] !== 0xff || length < 2 || i + 2 + length > b.length) return null;
    if (mark === 0xc0) {
      if (size || length < 11) return null;
      size = { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    } else if (mark === 0xda) {
      for (let at = b.indexOf(0xff, i + 2 + length); at !== -1; at = b.indexOf(0xff, at + 2)) {
        const next = b[at + 1];
        if (next === 0xd9) return at + 2 === b.length ? size : null;
        if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) return null;
      }
      return null;
    } else if (!(mark >= 0xe0 && mark <= 0xef) && ![0xc4, 0xdb, 0xdd, 0xfe].includes(mark)) return null;
    i += 2 + length;
  }
  return null;
}
// Why a page did not open, in words of our own.
function why(code, missed) {
  if (missed === 'ENOTFOUND' || missed === 'EAI_AGAIN') return 'There is no site at that address. Check its spelling.';
  if (missed === 'ENOTPUBLIC') return 'That address leads to your own computer or network, so it was not opened.';
  if (missed) return 'The site did not answer.';
  const c = /^net::ERR_[A-Z\d_]{1,60}$/.test(String(code)) ? String(code).slice(5) : 'an error';
  if (c === 'ERR_ABORTED') return 'That address did not open as a page.';
  if (c === 'ERR_NAME_NOT_RESOLVED') return 'There is no site at that address. Check its spelling.';
  if (/^ERR_(?:CONNECTION|TIMED_OUT|ADDRESS|EMPTY_RESPONSE)/.test(c)) return `The site did not answer (${c}).`;
  if (c.startsWith('ERR_CERT')) return `The site's certificate is not valid, so it was not opened (${c}).`;
  return `The page did not open (${c}).`;
}
const goodPicture = (b) => { const s = b.length <= FRAME_MAX && jpegSize(b); return s && s.width > 0 && s.height > 0 && s.width <= SIDE_MAX && s.height <= SIDE_MAX ? s : null; };

function createWebPage({ tell, connect = openLine }) {
  let socket = null;
  let session = '';
  let target = '';
  let frame = '';
  let world = 0;
  let agentName = '';
  let nextId = 0;
  let ending = false;
  let loading = false;
  let now = { type: 'state', url: '', at: '', title: '', loading: true, back: false, forward: false };
  let size = { width: 1100, height: 750, scale: 1 };
  let shown = size; // what the page was last told to be
  let visit = 0; // which page this is, counted
  let watching = false;
  let drawing = false;
  let drawnAt = 0;
  let latest = null;
  let pictures = 0;
  let stills = null;
  let lastCast = Buffer.alloc(0);
  let casting = Promise.resolve();
  let cursor = 'default';
  let cursorAt = 0;
  const waiting = new Map();
  const requests = new Map();
  const contexts = new Map(); // script context -> the site it belongs to

  function send(method, params = {}, on = session) {
    return new Promise((resolve, reject) => {
      if (!socket) { reject(new Error('The isolated browser is not connected.')); return; }
      const id = ++nextId;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error('The page took too long to answer.'));
        // A page can hang and be left; a browser that says nothing either is started anew.
        if (method !== WHO) send(WHO, {}, '').catch(() => end('lost'));
      }, method === SHOT ? PICTURE_MS : CALL_MS);
      waiting.set(id, { resolve, reject, timer, method });
      socket.send(JSON.stringify({ id, method, params, ...(on ? { sessionId: on } : {}) }));
    });
  }

  async function run(code) {
    for (let i = 0; ; i++) {
      if (!world) world = (await send('Page.createIsolatedWorld', { frameId: frame, worldName: WORLD })).executionContextId;
      const at = world;
      try {
        const res = await send('Runtime.evaluate', { expression: code, contextId: at, returnByValue: true, timeout: 5000 });
        if (res.exceptionDetails) throw new Error('The page could not be read.');
        return res.result ? res.result.value : undefined;
      } catch (err) {
        if (i === 2 || !err.stale) throw err;
        if (world === at) world = 0;
      }
    }
  }

  // Several changes at once are told as one.
  let telling = null;
  function state() {
    if (!telling) telling = wait(30).then(() => { telling = null; return where(); });
    return telling;
  }
  async function where() {
    const h = await send('Page.getNavigationHistory').catch(() => null);
    if (!h || !Array.isArray(h.entries)) return;
    const entry = h.entries[h.currentIndex] || {};
    const first = h.entries[0] && h.entries[0].url === 'about:blank' ? 1 : 0;
    // url is what is shown and may be empty; at is where the page really is.
    now = { type: 'state', url: webUrl(entry.url), at: String(entry.url || '').slice(0, AT_MAX), title: line(entry.title, 200), loading, back: h.currentIndex > first, forward: h.currentIndex < h.entries.length - 1 };
    tell(now);
  }

  // Passes on a page's own doings, a few of each kind a second.
  const passed = new Map(); // kind -> { from, count }
  function pass(msg) {
    const now = Date.now();
    const seen = passed.get(msg.type);
    if (!seen || now - seen.from >= 1000) passed.set(msg.type, { from: now, count: 1 });
    else if (++seen.count > (['said', 'info'].includes(msg.type) ? SHOWN_A_SECOND : NOTES_A_SECOND)) return;
    tell(msg);
  }
  // from is the site whose page said it.
  const note = (kind, text, from) => pass({ type: kind, text: line(text, 500), ...(from === undefined ? {} : { from: from || '' }) });

  // Ends the wait for calls the browser will not answer: nothing came of them.
  function release(which) {
    let any = false;
    for (const [id, w] of waiting) if (which(w.method)) { waiting.delete(id); clearTimeout(w.timer); w.resolve({}); any = true; }
    return any;
  }

  // The page is another one now. Told at once and, in a run of them, once more at its end.
  let moving = null;
  let movedAgain = false;
  function moved() {
    if (moving) { movedAgain = true; return; }
    tell({ type: 'moved' });
    moving = setTimeout(() => { moving = null; if (movedAgain) { movedAgain = false; moved(); } }, 25);
  }

  // A question of the page's own, for the person to answer.
  let asking = null;
  function ask(type, message, value) {
    // What the page is stopped in the middle of cannot answer until then.
    release((method) => method.startsWith('Input.'));
    asking = setTimeout(() => reply({}), ASK_MS);
    tell({ type: 'dialog', open: true, asks: type === 'prompt', text: line(message, 1000), value: type === 'prompt' ? line(value, 500) : '' });
  }
  function answered() { if (!asking) return; clearTimeout(asking); asking = null; tell({ type: 'dialog', open: false }); }
  function reply({ yes, text }) {
    if (!asking) return;
    answered();
    send('Page.handleJavaScriptDialog', { accept: !!yes, ...(yes && text !== undefined ? { promptText: String(text).slice(0, 5000) } : {}) }).catch(() => {});
  }

  // A page opened in a new window takes the place of the one that opened it.
  async function adopt(info) {
    let url = webUrl(info.url);
    for (let i = 0; i < 20 && !url; i++) {
      await wait(100);
      const all = await send('Target.getTargets', {}, '').catch(() => ({ targetInfos: [] }));
      const now = all.targetInfos.find((t) => t.targetId === info.targetId);
      if (!now) return;
      url = webUrl(now.url);
    }
    send('Target.closeTarget', { targetId: info.targetId }, '').catch(() => {});
    if (url) send('Page.navigate', { url }).catch(() => {});
  }

  function draw(params) {
    send('Page.screencastFrameAck', { sessionId: num(params.sessionId, 0, 1e12) }).catch(() => {});
    if (typeof params.data !== 'string' || params.data.length > FRAME_MAX * 1.4) return;
    const data = Buffer.from(params.data, 'base64');
    // Taking a picture can bring the same frame again.
    if (data.equals(lastCast)) return;
    lastCast = data;
    if (!take(data)) return;
    // Once the page rests, one sharp picture takes the place of the quick ones.
    clearTimeout(stills);
    stills = setTimeout(sharp, 260);
  }
  async function sharp() {
    const from = pictures;
    const data = watching && await calls.picture({ quality: 94 }).catch(() => null);
    if (data && watching && pictures === from) take(data);
  }
  // A picture is told with the size of the page it shows. One from before the page
  // took that size has other proportions, and is left out.
  function take(data) {
    const s = goodPicture(data);
    if (!s || Math.abs((s.width * shown.height) / (s.height * shown.width) - 1) > 0.02) return false;
    pictures++;
    latest = { type: 'frame', data, width: shown.width, height: shown.height };
    if (!drawing || Date.now() - drawnAt > 2000) next();
    return true;
  }
  // One picture at a time is on its way to the panel; a newer one replaces any that waits.
  function next() {
    drawing = !!latest;
    if (latest) { drawnAt = Date.now(); tell(latest); latest = null; }
  }

  const events = {
    'Target.targetCreated': ({ targetInfo: t }) => { if (t && t.type === 'page' && t.openerId === target) adopt(t).catch(() => {}); },
    'Target.targetDestroyed': ({ targetId }) => { if (targetId === target) end('lost'); },
    'Target.targetCrashed': ({ targetId }) => { if (targetId === target) note('failed', 'The page crashed.'); },
    'Page.frameStartedLoading': ({ frameId }) => { if (frameId === frame) { loading = true; requests.clear(); pass({ type: 'reset' }); state(); } },
    'Page.frameStoppedLoading': ({ frameId }) => { if (frameId === frame) { loading = false; state(); } },
    'Page.navigatedWithinDocument': ({ frameId }) => { if (frameId === frame) state(); },
    'Page.frameNavigated': ({ frame: f }) => {
      if (!f || f.parentId) return;
      frame = String(f.id); world = 0; visit++;
      moved();
      // A picture of the page before is lost with it, and may have left its size behind.
      if (release((method) => method === SHOT)) { const mend = wait(400).then(cast).then(() => { if (mending === mend) mending = null; }); mending = mend; }
      if (f.url !== 'about:blank' && !f.unreachableUrl && !webUrl(f.url)) send('Page.navigate', { url: 'about:blank' }).catch(() => {});
      state();
    },
    'Page.screencastFrame': draw,
    'Page.javascriptDialogOpening': ({ type, message, defaultPrompt }) => {
      if (type === 'confirm' || type === 'prompt') { ask(type, message, defaultPrompt); return; }
      send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      if (type === 'alert') note('said', message);
    },
    'Page.javascriptDialogClosed': answered,
    'Browser.downloadWillBegin': () => pass({ type: 'info', text: NO_DOWNLOADS }),
    'Runtime.executionContextCreated': ({ context }) => { if (context && contexts.size < 1000) contexts.set(context.id, pageHost(context.origin)); },
    'Runtime.executionContextDestroyed': ({ executionContextId }) => { contexts.delete(executionContextId); },
    'Runtime.consoleAPICalled': ({ type, args, executionContextId }) => {
      if (type !== 'error' && type !== 'warning') return;
      note('error', `${type}: ${(Array.isArray(args) ? args : []).slice(0, 10).map((a) => (a && (a.value !== undefined ? a.value : a.description)) || '').join(' ')}`, contexts.get(executionContextId));
    },
    'Runtime.exceptionThrown': ({ exceptionDetails: d }) => { if (d) note('error', `error: ${(d.exception && d.exception.description) || d.text}`, contexts.get(d.executionContextId)); },
    'Network.requestWillBeSent': ({ requestId, request, documentURL }) => { if (requests.size < 500 && request) requests.set(requestId, { text: `${line(request.method, 10)} ${line(request.url, 200)}`, from: pageHost(documentURL) }); },
    'Network.responseReceived': ({ requestId, response }) => { const r = requests.get(requestId); if (r && response && response.status >= 400) note('request', `${r.text} ${num(response.status, 0, 999)}`, r.from); },
    'Network.loadingFailed': ({ requestId, errorText, canceled }) => { const r = requests.get(requestId); if (r && !canceled) note('request', `${r.text} ${line(errorText, 60)}`, r.from); requests.delete(requestId); },
    'Network.loadingFinished': ({ requestId }) => { requests.delete(requestId); },
  };

  function received(text) {
    if (typeof text !== 'string') return;
    let msg;
    try { msg = JSON.parse(text); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined) {
      const w = waiting.get(msg.id);
      if (!w) return;
      waiting.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.error) w.reject(Object.assign(new Error('The page refused that.'), { stale: /context|navigated|Cannot find/i.test(String(msg.error.message)) })); else w.resolve(msg.result || {});
      return;
    }
    if (msg.sessionId && msg.sessionId !== session) return;
    const handle = Object.prototype.hasOwnProperty.call(events, msg.method) ? events[msg.method] : null;
    if (handle) { try { handle(msg.params || {}); } catch (_) {} }
  }

  // The page's size, its stream and its screenshots all work on one setting, so they take turns.
  function inTurn(run) { const turn = casting.then(run); casting = turn.catch(() => {}); return turn; }
  // While a screenshot is taken the page reads the mouse at another scale, so input
  // waits for its end. Resolves to whether the page is still the same one then.
  let shooting = null;
  let mending = null; // a page getting its size back
  const still = async () => { const from = visit; while (shooting || mending) await (shooting || mending); return from === visit; };
  function shoot(quality) {
    const taken = send(SHOT, { format: 'jpeg', quality });
    shooting = taken.catch(() => {}).then(() => { shooting = null; });
    return taken;
  }
  // Sets the page's size and whether its pictures are sent.
  function cast() {
    return inTurn(async () => {
      await send('Page.stopScreencast');
      const to = size;
      await send('Emulation.setDeviceMetricsOverride', { width: to.width, height: to.height, deviceScaleFactor: to.scale, mobile: false });
      shown = to;
      if (!watching) return;
      drawing = false;
      lastCast = Buffer.alloc(0);
      await send('Page.startScreencast', { format: 'jpeg', quality: 72, maxWidth: Math.round(to.width * to.scale), maxHeight: Math.round(to.height * to.scale), maxFramesInFlight: 8, sendLastFrame: true });
      // A page that stands still sends nothing until it changes.
      clearTimeout(stills);
      stills = setTimeout(sharp, 350);
    }).catch(() => {});
  }

  // Takes hold of the browser's one page.
  async function join() {
    agentName = line((await send(WHO, {}, '')).userAgent, 300).replace('HeadlessChrome', 'Chrome');
    await send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true }, '');
    const { targetInfos } = await send('Target.getTargets', {}, '');
    const found = targetInfos.find((t) => t.type === 'page');
    if (!found) throw new Error('start');
    target = String(found.targetId);
    session = String((await send('Target.attachToTarget', { targetId: target, flatten: true }, '')).sessionId);
    await send('Target.setDiscoverTargets', { discover: true }, '');
    for (const domain of ['Page', 'Runtime', 'Network']) await send(`${domain}.enable`);
    await send('Page.setInterceptFileChooserDialog', { enabled: true });
    if (agentName) await send('Emulation.setUserAgentOverride', { userAgent: agentName });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `${scripts.watch()};${scripts.menus()}`, worldName: WORLD });
    frame = String((await send('Page.getFrameTree')).frameTree.frame.id);
    world = 0;
    await cast();
  }

  function end(why) {
    if (ending) return;
    ending = true;
    clearTimeout(stills);
    clearTimeout(asking);
    try { if (socket) socket.close(); } catch (_) {}
    tell({ type: 'ended', why });
  }

  const bits = (e) => (e.alt ? 1 : 0) + (e.ctrl ? 2 : 0) + (e.meta ? 4 : 0) + (e.shift ? 8 : 0);
  const mouse = (type, x, y, more) => send('Input.dispatchMouseEvent', { type, x: num(x, 0, SIDE_MAX), y: num(y, 0, SIDE_MAX), ...more });
  const NAMED = { Enter: ['Enter', 13, '\r'], Tab: ['Tab', 9, ''], Escape: ['Escape', 27, ''], Backspace: ['Backspace', 8, ''], Space: ['Space', 32, ' ', ' '], ArrowLeft: ['ArrowLeft', 37, ''], ArrowUp: ['ArrowUp', 38, ''], ArrowRight: ['ArrowRight', 39, ''], ArrowDown: ['ArrowDown', 40, ''] };

  // A person's mouse and keyboard, as the panel saw them.
  let entered = Promise.resolve(); // done once the page has all the input sent so far
  let typedOn = null; // the page last typed on, until that is asked about
  async function input(e) {
    if (!await still()) return;
    if (e.kind === 'move') {
      await mouse('mouseMoved', e.x, e.y, { buttons: num(e.buttons, 0, 7), modifiers: bits(e) });
      if (Date.now() - cursorAt < 120) return;
      cursorAt = Date.now();
      const now = await run(scripts.cursor(num(e.x, 0, SIDE_MAX), num(e.y, 0, SIDE_MAX))).catch(() => '');
      const name = CURSORS.includes(now) ? now : 'default';
      if (name !== cursor) { cursor = name; pass({ type: 'cursor', name }); }
    } else if (e.kind === 'down' || e.kind === 'up') {
      const button = ['left', 'middle', 'right'][num(e.button, 0, 2)];
      await mouse(e.kind === 'down' ? 'mousePressed' : 'mouseReleased', e.x, e.y, { button, buttons: num(e.buttons, 0, 7), clickCount: num(e.count, 1, 3), modifiers: bits(e) });
    } else if (e.kind === 'wheel') {
      await mouse('mouseWheel', e.x, e.y, { deltaX: num(e.dx, -5000, 5000), deltaY: num(e.dy, -5000, 5000), modifiers: bits(e) });
    } else if (e.kind === 'key') {
      const text = e.down && !e.ctrl && !e.meta && String(e.key).length === 1 ? String(e.key) : e.down && e.key === 'Enter' ? '\r' : '';
      if (text && text !== '\r') typedOn = visit;
      await send('Input.dispatchKeyEvent', { type: e.down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp', key: line(e.key, 30) || ' ', code: line(e.code, 30), windowsVirtualKeyCode: num(e.vk, 0, 255), modifiers: bits(e), ...(text ? { text } : {}) });
    } else if (e.kind === 'text') { typedOn = visit; await send('Input.insertText', { text: String(e.text || '').slice(0, 100000) }); }
  }

  const calls = {
    async open({ url }) {
      const to = webUrl(url);
      if (!to) throw new Error('That is not a web address.');
      loading = true;
      const res = await send('Page.navigate', { url: to });
      if (res.errorText) { loading = false; throw new Error(why(res.errorText, socket && socket.missed(new URL(to).hostname))); }
      await calls.settled();
      const h = await send('Page.getNavigationHistory');
      return String((h.entries[h.currentIndex] || {}).url || '').slice(0, AT_MAX);
    },
    async settled() { for (let i = 0; loading && i < 80; i++) await wait(100); },
    // Whether anything private was typed. A page that is gone cannot say, so yes.
    async secret() {
      await entered;
      const on = typedOn;
      typedOn = null;
      return (on !== null && on !== visit) || await run(scripts.secret()) !== false || (on !== null && on !== visit);
    },
    async run({ code }) {
      const value = await run(code);
      if (value !== undefined && JSON.stringify(value).length > VALUE_MAX) throw new Error('The page is too large to read.');
      return value;
    },
    async picture({ quality }) {
      const { data } = await inTurn(() => shoot(num(quality, 40, 95)));
      const bytes = Buffer.from(String(data || ''), 'base64');
      return goodPicture(bytes) ? bytes : null;
    },
    // An agent's click and scroll. False when a screenshot was in the way: nothing was
    // done then, since what was checked before the wait has to be checked again.
    async click({ x, y }) {
      if (shooting || mending) { await still(); return false; }
      const parts = [mouse('mouseMoved', x, y), mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 }), mouse('mouseReleased', x, y, { button: 'left', clickCount: 1 })];
      await Promise.all(parts);
      return true;
    },
    async wheel({ x, y, dy }) {
      if (shooting || mending) { await still(); return false; }
      await mouse('mouseWheel', x, y, { deltaX: 0, deltaY: num(dy, -20000, 20000) });
      return true;
    },
    async key({ name }) {
      const [code, vk, text, key = code] = NAMED[name];
      await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
    },
    async selectAll() { await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }); },
    insert: ({ text }) => send('Input.insertText', { text: String(text) }),
    clear: () => calls.key({ name: 'Backspace' }),
    async go({ action }) {
      if (action === 'reload') { await send('Page.reload', { ignoreCache: true }); return; }
      if (action === 'stop') { await send('Page.stopLoading'); return; }
      const h = await send('Page.getNavigationHistory');
      const to = h.entries[h.currentIndex + (action === 'back' ? -1 : 1)];
      if (to && to.url !== 'about:blank') await send('Page.navigateToHistoryEntry', { entryId: to.id });
    },
  };

  return {
    async start({ run, stub }) {
      socket = connect({ run, stub, onMessage: received, onClose: () => { socket = null; end('lost'); } });
      await join();
      tell({ type: 'live' });
    },
    end,
    async handle(msg) {
      if (msg.op === 'call') {
        try {
          if (!Object.prototype.hasOwnProperty.call(calls, msg.name)) throw new Error('Unknown call.');
          tell({ type: 'reply', id: msg.id, value: await calls[msg.name](msg.args || {}) });
        } catch (err) { tell({ type: 'reply', id: msg.id, error: line(err.message, 300) }); }
      } else if (msg.op === 'input') {
        const done = input(msg.event || {}).catch(() => {});
        entered = Promise.all([entered, done]).then(() => {});
        await done;
      }
      else if (msg.op === 'reply') reply(msg);
      else if (msg.op === 'drawn') next();
      else if (msg.op === 'watch') { watching = !!msg.on; await cast(); }
      else if (msg.op === 'size') {
        const width = Math.round(num(msg.width, 200, SIDE_MAX));
        const height = Math.round(num(msg.height, 200, SIDE_MAX));
        // As sharp as the screen, as far as a picture may go.
        size = { width, height, scale: Math.min(num(msg.scale, 1, 2), SIDE_MAX / width, SIDE_MAX / height) };
        await cast();
      }
    },
  };
}

if (require.main === module && process.send) {
  const page = createWebPage({ tell: (msg) => { try { process.send(msg); } catch (_) {} } });
  process.on('message', (msg) => {
    if (msg && msg.op === 'start') page.start(msg).catch(() => page.end('start'));
    else if (msg && msg.op === 'end') page.end('closed');
    else if (msg) page.handle(msg);
  });
  process.on('disconnect', () => process.exit(0));
}

module.exports = { createWebPage, jpegSize, CHROME_ARGS };
