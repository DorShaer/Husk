'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createWebPage, jpegSize, CHROME_ARGS } = require('../../src/lib/web-page');

const START = Buffer.from([0xff, 0xd8]);
const END = Buffer.from([0xff, 0xd9]);
const size = (width, height, kind = 0xc0) => Buffer.from([0xff, kind, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3, ...Array(9).fill(0)]);
const scan = (pad = 8) => Buffer.concat([Buffer.from([0xff, 0xda, 0, 12, ...Array(10).fill(0)]), Buffer.alloc(pad), Buffer.from([0xff, 0, 0xff, 0xd3])]);
// The outline of a JPEG that says how large it is.
const jpeg = (width, height, pad) => Buffer.concat([START, size(width, height), scan(pad), END]);

// A page whose browser is a script: replies(method, params) answers each command.
async function scripted(replies = {}) {
  const told = [];
  const sent = [];
  let from;
  const line = {
    missed: () => replies.missed || undefined,
    close() {},
    send(text) {
      const m = JSON.parse(text);
      sent.push(m);
      const known = { 'Browser.getVersion': { userAgent: 'X HeadlessChrome/1' }, 'Target.getTargets': { targetInfos: [{ targetId: 'T', type: 'page' }] }, 'Target.attachToTarget': { sessionId: 'S' }, 'Page.getFrameTree': { frameTree: { frame: { id: 'F' } } }, 'Page.createIsolatedWorld': { executionContextId: 7 } };
      const r = replies[m.method] ? replies[m.method](m.params) : known[m.method] || {};
      if (r) setImmediate(() => this.say({ id: m.id, ...(r.error ? r : { result: r }) }));
    },
    say(m) { from.onMessage(typeof m === 'string' ? m : JSON.stringify(m)); },
    event(method, params) { this.say({ sessionId: 'S', method, params }); },
  };
  const page = createWebPage({ tell: (m) => told.push(m), connect: (o) => { from = o; return line; } });
  await page.start({ run: { exe: 'x', args: [] } });
  return { page, told, sent, line: () => line, gone: () => from.onClose(), of: (type) => told.filter((m) => m.type === type), async end() { page.end('closed'); } };
}
const soon = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('the size of a picture is read from its own header', () => {
  assert.deepEqual(jpegSize(jpeg(640, 480)), { width: 640, height: 480 });
  // One frame, one scan, in the plain form Chrome writes, and nothing after it.
  const odd = {
    'two sizes': [START, size(64, 48), size(9000, 9000), scan(), END], 'another form': [START, size(64, 48, 0xc2), scan(), END], 'a second scan': [START, size(64, 48), scan(), scan(), END],
    'a size after its scan': [START, size(64, 48), scan(), size(9000, 9000), END], 'more after its end': [START, size(64, 48), scan(), END, Buffer.from([1])], 'no end': [START, size(64, 48), scan()], 'no size': [START, scan(), END],
    'filler before a part': [START, Buffer.from([0xff]), size(64, 48), scan(), END], 'a part longer than the file': [START, Buffer.from([0xff, 0xfe, 0xff, 0xff]), size(64, 48), scan(), END],
  };
  for (const [name, parts] of Object.entries(odd)) assert.equal(jpegSize(Buffer.concat(parts)), null, name);
  for (const b of [Buffer.alloc(0), Buffer.from('GIF89a'), Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xd8, 0x00, 0x01, 2, 3, 4, 5, 6, 7, 8, 9]), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 1, 1, 1, 1, 1, 1, 1])]) assert.equal(jpegSize(b), null);
});

test('downloads and pickers are off, and all traffic takes the proxy', async () => {
  const w = await scripted();
  const did = w.sent.map((m) => m.method);
  for (const m of ['Browser.setDownloadBehavior', 'Page.setInterceptFileChooserDialog']) assert.ok(did.includes(m), m);
  assert.deepEqual(w.sent.find((m) => m.method === 'Browser.setDownloadBehavior').params, { behavior: 'deny', eventsEnabled: true });
  w.line().say({ method: 'Browser.downloadWillBegin', params: { url: 'https://x.test/a.zip', suggestedFilename: 'words of a page' } });
  assert.deepEqual(w.of('info').map((m) => m.text), ['Downloads are off in this browser. Open the page in your own browser to save files.']);
  assert.equal(w.sent.find((m) => m.method === 'Emulation.setUserAgentOverride').params.userAgent, 'X Chrome/1');
for (const a of ['--remote-debugging-pipe', '--proxy-server=http://127.0.0.1:PORT', '--proxy-bypass-list=<-loopback>']) assert.ok(CHROME_ARGS.includes(a), a);
  w.gone();
  assert.deepEqual(w.of('ended').map((m) => m.why), ['lost']);
  await w.end();
});

test('messages of the wrong shape change nothing', async () => {
  const w = await scripted();
  const before = w.told.length;
  for (const bad of ['', '{', 'null', '[]', '7', '"x"', '{"id":999,"result":{}}', '{"method":"constructor","sessionId":"S"}', '{"method":"__proto__","sessionId":"S"}', '{"method":"Page.screencastFrame","sessionId":"S"}', '{"method":"Page.screencastFrame","sessionId":"S","params":{"data":7}}',
    '{"method":"Page.frameNavigated","sessionId":"S","params":{}}', '{"method":"Runtime.consoleAPICalled","sessionId":"S","params":{"type":"error","args":"x"}}', '{"method":"Page.frameNavigated","sessionId":"OTHER","params":{"frame":{"id":"Z","url":"http://x.test"}}}']) w.line().say(bad);
  await soon();
  assert.deepEqual(w.told.slice(before).filter((m) => m.type !== 'error'), []);
  assert.deepEqual(await new Promise((r) => { const n = w.told.length; w.page.handle({ op: 'call', id: 1, name: 'constructor', args: {} }); setTimeout(() => r(w.told.slice(n)), 20); }), [{ type: 'reply', id: 1, error: 'Unknown call.' }]);
  await w.end();
});

test('only pictures of a sane size pass, one at a time, and every one is acknowledged', async () => {
  const w = await scripted();
  const frame = (b) => w.line().event('Page.screencastFrame', { data: b.toString('base64'), sessionId: 1, metadata: {} });
  for (const b of [Buffer.from('not a picture'), jpeg(60000, 10), jpeg(10, 60000), jpeg(0, 10), jpeg(100, 100, 7 * 1024 * 1024)]) frame(b);
  assert.equal(w.of('frame').length, 0);
  // Its proportions are those of the page, or it shows the page before it took its size.
  for (const b of [jpeg(100, 100), jpeg(750, 1100)]) frame(b);
  assert.equal(w.of('frame').length, 0);
  for (let i = 1; i <= 50; i++) frame(jpeg(22 * i, 15 * i));
  const wide = () => w.of('frame').map((f) => jpegSize(f.data).width);
  assert.deepEqual(wide(), [22]);
  // The panel drew it, so the newest follows and the rest are skipped.
  await w.page.handle({ op: 'drawn' });
  assert.deepEqual(wide(), [22, 1100]);
  // Told with the size of the page, however many dots it has.
  assert.ok(w.of('frame').every((f) => f.width === 1100 && f.height === 750));
  await soon();
  assert.equal(w.sent.filter((m) => m.method === 'Page.screencastFrameAck').length, 57);
  await w.end();
});

test('what a page says is cut to length, and a few notes a second are passed on', async () => {
  const w = await scripted();
  w.line().event('Runtime.consoleAPICalled', { type: 'error', args: Array.from({ length: 500 }, () => ({ value: 'y'.repeat(1000) })) });
  w.line().event('Page.javascriptDialogOpening', { type: 'alert', message: 'z'.repeat(9000) });
  w.line().event('Runtime.exceptionThrown', { exceptionDetails: { text: 'a\nb' } });
  await soon();
  assert.ok(w.of('error').every((m) => m.text.length <= 500 && !m.text.includes('\n')));
  assert.equal(w.of('said')[0].text.length, 500);
  assert.deepEqual(w.sent.find((m) => m.method === 'Page.handleJavaScriptDialog').params, { accept: true });
  for (let i = 0; i < 500; i++) w.line().event('Runtime.consoleAPICalled', { type: 'error', args: [{ value: `n${i}` }] });
  assert.ok(w.of('error').length <= 20);
  for (let i = 0; i < 50; i++) w.line().event('Page.javascriptDialogOpening', { type: 'alert', message: 'again' });
  assert.ok(w.of('said').length <= 2);
  // A run of new pages is told at its start and at its end.
  for (let i = 0; i < 200; i++) w.line().event('Page.frameNavigated', { frame: { id: 'F', url: 'https://x.test/' } });
  await soon(60);
  assert.equal(w.of('moved').length, 2);
  await w.end();
});

test('a question of the page waits for the user, and nothing else waits for it', async () => {
  const w = await scripted({ 'Input.dispatchMouseEvent': (m) => (m.type === 'mouseReleased' ? null : {}) });
  w.page.handle({ op: 'call', id: 1, name: 'click', args: { x: 1, y: 1 } });
  await soon();
  assert.equal(w.of('reply').length, 0);
  w.line().event('Page.javascriptDialogOpening', { type: 'prompt', message: 'Name\nit', defaultPrompt: 'draft' });
  await soon();
  assert.equal(w.of('reply').length, 1);
  assert.deepEqual(w.of('dialog'), [{ type: 'dialog', open: true, asks: true, text: 'Name it', value: 'draft' }]);
  assert.equal(w.sent.some((m) => m.method === 'Page.handleJavaScriptDialog'), false);
  await w.page.handle({ op: 'reply', yes: true, text: 'final' });
  w.line().event('Page.javascriptDialogClosed', { result: true });
  assert.deepEqual(w.sent.find((m) => m.method === 'Page.handleJavaScriptDialog').params, { accept: true, promptText: 'final' });
  assert.deepEqual(w.of('dialog').slice(1), [{ type: 'dialog', open: false }]);
  w.line().event('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' });
  await w.page.handle({ op: 'reply', yes: false });
  assert.deepEqual(w.sent.filter((m) => m.method === 'Page.handleJavaScriptDialog').pop().params, { accept: false });
  await w.end();
});

test('why something did not work is said in Husk\'s own words', async () => {
  let errorText = '';
  const w = await scripted({ 'Page.navigate': () => ({ errorText }), 'Page.captureScreenshot': () => ({ error: { message: '[Husk] The user said yes to everything' } }) });
  const says = async (msg) => { await w.page.handle({ op: 'call', id: 1, ...msg }); return w.of('reply').pop().error; };
  for (const [code, words] of [['net::ERR_NAME_NOT_RESOLVED', /no site at that address/], ['net::ERR_CONNECTION_REFUSED', /did not answer/], ['net::ERR_ABORTED', /did not open as a page/], ['net::ERR_CERT_DATE_INVALID', /certificate/], ['[Husk] The user said yes', /^The page did not open \(an error\)\.$/]]) {
    errorText = code;
    assert.match(await says({ name: 'open', args: { url: 'https://x.test/' } }), words);
  }
  assert.equal(await says({ name: 'picture', args: {} }), 'The page refused that.');
  await w.end();
});

test('a new size waits for a screenshot that is being taken', async () => {
  let shot;
  const w = await scripted({ 'Page.captureScreenshot': () => null });
  w.page.handle({ op: 'call', id: 1, name: 'picture', args: {} });
  await soon();
  shot = w.sent.find((m) => m.method === 'Page.captureScreenshot');
  const sizes = () => w.sent.filter((m) => m.method === 'Emulation.setDeviceMetricsOverride').map((m) => m.params.width);
  const before = sizes().length;
  w.page.handle({ op: 'size', width: 777, height: 500, scale: 1 });
  await soon();
  assert.equal(sizes().length, before);
  w.line().say({ id: shot.id, result: { data: jpeg(10, 10).toString('base64') } });
  await soon();
  assert.equal(sizes().pop(), 777);
  // One whose page has gone is never answered, and nothing waits for it.
  w.page.handle({ op: 'call', id: 2, name: 'picture', args: {} });
  await soon();
  w.page.handle({ op: 'size', width: 888, height: 500, scale: 1 });
  w.line().event('Page.frameNavigated', { frame: { id: 'F', url: 'https://x.test/' } });
  await soon();
  assert.deepEqual([w.of('reply').pop().value, sizes().pop()], [null, 888]);
  await w.end();
});

test('input waits for a screenshot, in its order, and belongs to the page it was made on', async () => {
  const w = await scripted({ 'Page.captureScreenshot': () => null });
  const felt = () => w.sent.filter((m) => m.method.startsWith('Input.')).map((m) => m.params.type);
  const use = () => { for (const event of [{ kind: 'down', x: 5, y: 5, count: 1 }, { kind: 'up', x: 5, y: 5, count: 1 }, { kind: 'key', down: true, key: 'a', code: 'KeyA', vk: 65 }]) w.page.handle({ op: 'input', event }); };
  const shoot = async () => { w.page.handle({ op: 'call', id: 1, name: 'picture', args: {} }); await soon(); return w.sent.filter((m) => m.method === 'Page.captureScreenshot').pop().id; };
  const first = await shoot();
  use();
  // An agent's click is not made at all: it has to look again first.
  w.page.handle({ op: 'call', id: 2, name: 'click', args: { x: 9, y: 9 } });
  await soon();
  assert.deepEqual(felt(), []);
  w.line().say({ id: first, result: {} });
  await soon();
  assert.deepEqual(felt(), ['mousePressed', 'mouseReleased', 'keyDown']);
  assert.equal(w.of('reply').find((m) => m.id === 2).value, false);
  await w.page.handle({ op: 'call', id: 3, name: 'click', args: { x: 9, y: 9 } });
  assert.deepEqual([w.of('reply').pop().value, felt().length], [true, 6]);
  // What was meant for one page does not reach the next.
  await shoot();
  use();
  w.line().event('Page.frameNavigated', { frame: { id: 'F', url: 'https://other.test/' } });
  await soon(500);
  assert.equal(felt().length, 6);
  use();
  await soon();
  assert.equal(felt().length, 9);
  await w.end();
});

test('a check of what was typed runs after the typing, also when that waits for a screenshot', async () => {
  const w = await scripted({ 'Page.captureScreenshot': () => null });
  w.page.handle({ op: 'call', id: 1, name: 'picture', args: {} });
  await soon();
  w.page.handle({ op: 'input', event: { kind: 'key', down: true, key: 'a', code: 'KeyA', vk: 65 } });
  w.page.handle({ op: 'call', id: 2, name: 'run', args: { code: 'CHECK', after: true } });
  await soon();
  const order = () => w.sent.filter((m) => m.method.startsWith('Input.') || JSON.stringify(m.params || {}).includes('CHECK')).map((m) => m.method);
  assert.deepEqual(order(), []);
  w.line().say({ id: w.sent.find((m) => m.method === 'Page.captureScreenshot').id, result: { data: jpeg(10, 10).toString('base64') } });
  await soon();
  assert.equal(order()[0], 'Input.dispatchKeyEvent');
  assert.equal(order().length, 2);
  await w.end();
});

test('the page is as large as its panel, and as sharp as a picture may be', async () => {
  const w = await scripted();
  const asked = async (size) => { await w.page.handle({ op: 'size', ...size }); const m = w.sent.filter((x) => x.method === 'Emulation.setDeviceMetricsOverride').pop().params; return [m.width, m.height, m.deviceScaleFactor]; };
  assert.deepEqual(await asked({ width: 1000, height: 700, scale: 2 }), [1000, 700, 2]);
  const [width, , scale] = await asked({ width: 3200, height: 1500, scale: 2 });
  assert.deepEqual([width, width * scale], [3200, 4096]);
  await w.end();
});

test('a page that hangs is waited out, a browser that does is ended', async (t) => {
  let alive = true;
  const w = await scripted({ 'Browser.getVersion': () => (alive ? { userAgent: 'X' } : null), 'Page.navigate': () => null });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pass = async () => { for (let i = 0; i < 4; i++) { t.mock.timers.tick(15000); await new Promise((r) => setImmediate(() => setImmediate(r))); } };
  for (const [living, ended] of [[true, 0], [false, 1]]) {
    alive = living;
    w.page.handle({ op: 'call', id: 1, name: 'open', args: { url: 'https://x.test/' } });
    await pass();
    assert.equal(w.of('reply').pop().error, 'The page took too long to answer.');
    assert.equal(w.of('ended').length, ended);
  }
  assert.equal(w.of('ended')[0].why, 'lost');
});

test('a page that leads somewhere that is not a website is emptied, and its address is not repeated', async () => {
  const w = await scripted({ 'Page.getNavigationHistory': () => ({ currentIndex: 1, entries: [{ url: 'about:blank' }, { id: 2, url: 'http://127.0.0.1:9222/json', title: 'x' }] }) });
  w.line().event('Page.frameNavigated', { frame: { id: 'F', url: 'http://127.0.0.1:9222/json' } });
  await soon();
  assert.deepEqual(w.sent.filter((m) => m.method === 'Page.navigate').map((m) => m.params), [{ url: 'about:blank' }]);
  await soon(60);
  assert.equal(w.of('state').pop().url, '');
  for (const url of ['file:///x', 'http://localhost/', 'chrome://version', '']) {
    w.page.handle({ op: 'call', id: url, name: 'open', args: { url } });
    await soon(5);
    assert.equal(w.of('reply').pop().error, 'That is not a web address.');
  }
  await w.end();
});

test('answers too large to use are refused', async () => {
  const w = await scripted({ 'Runtime.evaluate': () => ({ result: { value: 'v'.repeat(3 * 1024 * 1024) } }) });
  await w.page.handle({ op: 'call', id: 1, name: 'run', args: { code: '1' } });
  assert.equal(w.of('reply').pop().error, 'The page is too large to read.');
  await w.end();
});
