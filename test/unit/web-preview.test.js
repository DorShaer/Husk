'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { localUrl, findLocalUrls } = require('../../src/lib/preview-url');
const { serveFolder } = require('../../src/lib/static-site');
const { devScript } = require('../../src/lib/dev-script');
const { createAppWatch } = require('../../src/lib/app-watch');
const { createRunner } = require('../../src/lib/preview-runner');

const folder = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'husk-preview-')));

test('only addresses on this machine are read, whatever surrounds them', () => {
  assert.deepEqual(findLocalUrls('  Local:   http://localhost:5173/\n  Network: http://192.168.1.4:5173/'), ['http://localhost:5173/']);
  assert.deepEqual(findLocalUrls('Open **http://127.0.0.1:8000/app?x=1**. Or `http://0.0.0.0:3000`, http://[::1]:4000)'), ['http://127.0.0.1:8000/app?x=1', 'http://localhost:3000/', 'http://[::1]:4000/']);
  assert.deepEqual(findLocalUrls('[http://localhost:3000] [app](http://localhost:3001/a) http://[::1]/'), ['http://localhost:3000/', 'http://localhost:3001/a', 'http://[::1]/']);
  for (const bad of ['https://example.com/', 'http://localhost.example.com/', 'http://localhost@example.com/', 'http://a:b@localhost/', 'file:///etc/passwd', 'javascript:alert(1)', '']) assert.equal(localUrl(bad), '', bad);
  assert.equal(localUrl('http://shop.localhost:3000/'), 'http://shop.localhost:3000/');
});

test('a served folder gives out its pages and nothing private', async () => {
  const base = folder();
  const root = path.join(base, 'site');
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  for (const [name, text] of [['index.html', 'home'], ['sub/index.html', 'sub'], ['app.js', '1'], ['.env', 'KEY'], ['.git/config.txt', 'x'], ['notes.sqlite', 'x'], ['../secret.txt', 'x']]) fs.writeFileSync(path.join(root, name), text);
  fs.symlinkSync(path.join(base, 'secret.txt'), path.join(root, 'link.txt'));
  const site = await serveFolder(root);
  const get = (p, headers) => new Promise((resolve, reject) => {
    const u = new URL(site.url);
    http.get({ host: u.hostname, port: u.port, path: p, headers }, (res) => { let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => resolve([res.statusCode, body])); }).on('error', reject);
  });
  assert.deepEqual(await get('/'), [200, 'home']);
  assert.deepEqual(await get('/sub/'), [200, 'sub']);
  assert.deepEqual(await get('/app.js?v=2'), [200, '1']);
  for (const p of ['/.env', '/.git/config.txt', '/notes.sqlite', '/link.txt', '/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/missing.html', '/%']) assert.equal((await get(p))[0], 404, p);
  assert.equal((await get('/favicon.ico'))[0], 204);
  assert.equal((await get('/', { Host: 'elsewhere.example' }))[0], 404);
  site.close();
  fs.rmSync(base, { recursive: true });
});

test('a project is started with its own script and package manager', () => {
  const root = folder();
  const pkg = (o) => fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(o));
  assert.equal(devScript(root), null);
  pkg({ scripts: { test: 'x' } });
  assert.equal(devScript(root), null);
  pkg({ scripts: { start: 'electron .' } });
  assert.equal(devScript(root), null);
  pkg({ scripts: { start: 'x', dev: 'y' } });
  assert.deepEqual(devScript(root).steps, [['npm', 'run', 'dev']]);
  pkg({ scripts: { start: 'x' }, dependencies: { a: '1' } });
  fs.writeFileSync(path.join(root, 'bun.lock'), '');
  assert.equal(devScript(root).label, 'bun install, then bun run start');
  fs.mkdirSync(path.join(root, 'node_modules'));
  assert.equal(devScript(root).label, 'bun run start');
  fs.rmSync(root, { recursive: true });
});

test('a run reports its steps, its address and why it ended, and stops for good', async () => {
  const seen = [];
  let wake = () => {};
  const until = async (type) => { while (!seen.some((e) => e.type === type)) await new Promise((r) => { wake = r; }); return seen.find((e) => e.type === type); };
  const runner = createRunner({ spawn, env: () => process.env, emit: (_key, e) => { seen.push(e); wake(); } });
  const node = process.execPath;
  runner.start('k', os.tmpdir(), [[node, '-e', '0'], [node, '-e', 'process.stdout.write("on http://local");setTimeout(()=>console.log("host:4321/"),50);setInterval(()=>{},1e3)']]);
  assert.equal((await until('url')).url, 'http://localhost:4321/');
  assert.equal(seen.filter((e) => e.type === 'step').length, 2);
  runner.stop('k');
  assert.deepEqual(runner.status('k'), { running: false, url: '' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(seen.some((e) => e.type === 'exit'), false);
  runner.start('k', os.tmpdir(), [[node, '-e', 'console.error("port in use");process.exit(3)']]);
  const end = await until('exit');
  assert.deepEqual([end.code, end.log], [3, 'port in use']);
  seen.length = 0;
  runner.start('k', os.tmpdir(), [['husk-no-such-tool']]);
  assert.equal((await until('exit')).log, 'husk-no-such-tool is not installed.');
});

test('an app that prints several addresses reports each once, and one that prints none says so', async () => {
  const seen = [];
  let wake = () => {};
  const until = async (ready) => { while (!ready()) await new Promise((r) => { wake = r; }); };
  const runner = createRunner({ spawn, env: () => process.env, quietMs: 300, emit: (key, e) => { seen.push([key, e.type, e.url || e.log || '']); wake(); } });
  const run = (key, code) => runner.start(key, os.tmpdir(), [[process.execPath, '-e', `${code};setInterval(()=>{},1e3)`]]);
  run('two', 'console.log("api http://localhost:4000 web http://localhost:3000");setTimeout(()=>console.log("again http://localhost:3000"),50)');
  run('none', 'console.log("compiling")');
  await until(() => seen.some((e) => e[1] === 'quiet'));
  assert.deepEqual(seen.filter((e) => e[1] !== 'step'), [['two', 'url', 'http://localhost:4000/'], ['two', 'url', 'http://localhost:3000/'], ['none', 'quiet', 'compiling']]);
  assert.deepEqual(runner.status('two'), { running: true, url: 'http://localhost:4000/' });
  runner.stopAll();
});

test('the app a turn wrote is found wherever it is, and old or tool-made pages are not', async () => {
  const home = folder();
  const cwd = path.join(home, 'work', 'repo');
  const put = (name, text = 'x', old) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    if (old) fs.utimesSync(file, 1, 1);
    return file;
  };
  put('work/repo/old.html', 'x', true);
  const kept = put('work/repo/tracked.html');
  const watch = createAppWatch({ home, tracked: async (f) => f === kept });
  const turn = async (...events) => { watch.begin('t', cwd); for (const e of events) { if (typeof e === 'function') e(); else watch.note('t', e); } return watch.end('t'); };
  const bash = (command) => ({ type: 'tool', id: '1', input: { command } });

  assert.deepEqual(await turn({ type: 'text_final', text: 'see old.html and tracked.html' }), { touched: true, page: '', app: null });
  const made = path.join(home, 'Desktop/my app/index.html');
  assert.equal((await turn({ type: 'tool', id: '1', input: { file_path: made } }, () => put('Desktop/my app/index.html'))).page, made);
  assert.equal((await turn(bash('mkdir -p ~/x && cd ~/x && cat > page.html <<EOF'), () => put('x/page.html'))).page, path.join(home, 'x/page.html'));
  assert.equal((await turn({ type: 'text', text: 'Open `~/y/ind' }, { type: 'text', text: 'ex.html`.' }, () => put('y/index.html'))).page, path.join(home, 'y/index.html'));
  assert.equal((await turn(bash('open coverage/index.html'), () => put('work/repo/coverage/index.html'))).page, '');

  const app = await turn(bash('cat > ~/shop/src/index.html'), () => { put('shop/package.json', JSON.stringify({ scripts: { dev: 'vite' } })); put('shop/src/index.html'); });
  assert.deepEqual(app.app, { root: path.join(home, 'shop'), command: 'npm run dev' });
  assert.equal(watch.runs('t', path.join(home, 'shop')), true);
  assert.equal(watch.runs('t', cwd), false);

  const write = (id, file, status) => [{ type: 'tool', id, kind: 'edit', status: 'running', detail: file, input: { file_path: file } }, { type: 'tool', id, status }];
  watch.learn('again', cwd, [...write('1', made, 'done'), ...write('2', kept, 'error'), { type: 'tool', id: '3', kind: 'read', status: 'done', input: { file_path: kept } }, { type: 'text_final', text: `see ${kept}` }]);
  assert.equal(watch.latest('again').page, made);
  assert.equal(watch.wrote('again', kept), false);
  // An edit counts for the file it was made to, not for one its text names.
  watch.learn('again', cwd, [{ type: 'tool', id: '1', kind: 'edit', status: 'done', input: { file_path: made, content: `<a href="${kept}">`, new_string: kept } }]);
  assert.equal(watch.wrote('again', made), true);
  assert.equal(watch.wrote('again', kept), false);

  // While the turn runs, a file counts once it is written, not when it is named.
  const seen = put('elsewhere/seen.html', 'x', true);
  watch.begin('now', cwd);
  watch.note('now', { type: 'tool', id: '1', input: { path: seen } });
  assert.equal(watch.wrote('now', seen), false);
  const next = path.join(home, 'elsewhere/next.html');
  watch.note('now', { type: 'tool', id: '2', input: { file_path: next } });
  assert.equal(watch.wrote('now', next), false);
  put('elsewhere/next.html');
  assert.equal(watch.wrote('now', next), true);
  fs.rmSync(home, { recursive: true });
});
