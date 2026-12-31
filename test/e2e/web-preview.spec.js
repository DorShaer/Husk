'use strict';

// The browser beside a chat, with pages on this computer. The page is a native
// view, so these checks read it from the main process.

const { test, expect, _electron: electron } = require('@playwright/test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { browserAgent, numberOf } = require('./fixtures/browser-agent');
const { startFakeDocker } = require('./fixtures/fake-docker');
const { setWindowContentSize } = require('../helpers/electron-window');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'fake-claude-stream.js');

let app;
let win;
let homeDir;
let project;
let pane;
let canvas;
let server;
let docker;
let base;

test.beforeEach(async () => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-e2e-preview-'));
  project = path.join(homeDir, 'project');
  const bin = path.join(homeDir, 'bin');
  for (const d of [project, bin, path.join(homeDir, '.config', 'husk')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.config', 'husk', 'config.json'), JSON.stringify({ firstRunDone: true, skipWelcome: true, agentCommand: 'claude', agentCwd: project }));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  docker = await startFakeDocker({ bin });
  docker.set('need', 'image');
  server = http.createServer((req, res) => {
    const page = req.url !== '/api';
    res.setHeader('Content-Type', page ? 'text/html' : 'application/json');
    res.end(page ? '<title>Shop</title><h1>Shop</h1><script>console.error("cart is empty")</script>' : '{}');
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://localhost:${server.address().port}`;
  app = await electron.launch({
    args: [path.join(REPO_ROOT, 'src', 'main.js'), '--no-sandbox'],
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1', FAKE_PLAIN_ECHO: '1', CAPTURE: path.join(homeDir, 'capture.jsonl'), CAPTURE_PROMPTS: path.join(homeDir, 'prompts.jsonl') },
  });
  win = await app.firstWindow();
  await win.evaluate(() => { document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }); });
  pane = win.locator('.chat-pane.show');
  canvas = win.locator('#chat-canvas');
  await expect(pane.locator('.chat-input')).not.toHaveAttribute('placeholder', /Starting/, { timeout: 15000 });
});

test.afterEach(async () => {
  await app.close();
  docker.close();
  server.close();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

async function say(text) {
  await pane.locator('.chat-input').fill(text);
  await pane.locator('.chat-input').press('Enter');
}
const pages = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children
  .filter((v) => v.webContents).map((v) => ({ url: v.webContents.getURL(), title: v.webContents.getTitle(), shown: v.getVisible() })));
const item = (name) => win.locator('#chat-context-menu').getByRole('menuitem', { name });
async function menu(name) { await canvas.getByRole('button', { name: 'More', exact: true }).click(); await item(name).click(); }
const inPage = (code) => app.evaluate(({ BrowserWindow }, js) => BrowserWindow.getAllWindows()[0].contentView.children
  .find((v) => v.webContents && v.getVisible()).webContents.executeJavaScript(js), code);
const shown = () => pages().then((all) => all.filter((p) => p.shown).map((p) => p.url));

const agent = () => browserAgent(homeDir);

const APP = `<title>Tasks</title><style>.spacer{height:1500px}</style><h1>Tasks</h1><input placeholder="New task"><button onclick="add()">Add</button><ul></ul>
<button onclick="const t=performance.now();while(performance.now()-t<400);">Freeze</button><div class="spacer"></div><button id="last" onclick="document.title='Bottom'">Bottom</button>
<script>const i=document.querySelector('input');function add(){const l=document.createElement('li');l.textContent=i.value;document.querySelector('ul').append(l);i.value=''}i.onkeydown=e=>{if(e.key==='Enter')add()};console.error('no icon')</script>`;

test('the agent opens the app itself, sees it, uses it in front of the user, and is stopped when they take over', async () => {
  const page = path.join(homeDir, 'elsewhere', 'tasks.html');
  const a = await agent();
  try {
    expect((await a.use('look', {})).text).toContain('Nothing is open');
    // A page this chat did not write, outside its folder, is not the agent's to open.
    const other = path.join(homeDir, 'elsewhere', 'private.html');
    fs.mkdirSync(path.dirname(other));
    fs.writeFileSync(other, 'x');
    fs.utimesSync(other, 1, 1);
    await say(`have a look at ${other}`);
    fs.symlinkSync(other, path.join(project, 'link.html'));
    for (const p of [other, 'link.html', '../elsewhere/private.html']) expect((await a.use('open', { path: p })).text, p).toContain('Only pages in this chat');
    await say(`WRITE_FILE ${page}`);
    await expect.poll(() => fs.existsSync(page)).toBe(true);
    fs.writeFileSync(page, APP);
    // The Changes tab is up: a new app still comes to the front.
    await win.locator('#btn-canvas').click();
    const opened = await a.use('open', { path: page });
    expect(opened.error, opened.text).toBe(false);
    expect(opened.images).toHaveLength(1);
    await expect.poll(shown).toHaveLength(1);
    await expect(win.locator('#btn-preview')).toHaveAttribute('aria-pressed', 'true');

    const seen = await a.use('look', { frames: 2 });
    expect(seen.images).toHaveLength(2);
    expect(seen.text).toMatch(/^Address: http:\/\/127\.0\.0\.1:\d+\/tasks\.html$/m);
    expect(seen.text).toContain('error: no icon');
    // Everything the page wrote is inside one block with a mark of its own.
    const mark = /between the two lines marked (\w+)\./.exec(seen.text)[1];
    const [before, inside, after] = seen.text.split(`--- ${mark}`);
    expect(inside).toContain('Title: Tasks');
    expect(`${before}${after}`).not.toMatch(/Tasks|no icon|New task/);
    // Husk's own work on the page adds nothing to what the page reports.
    expect(seen.text.match(/^(error|warning): /gm)).toHaveLength(1);
    const where = await canvas.locator('.pv-place').boundingBox();
    const n = (label) => numberOf(seen.text, label);

    await a.use('act', { action: 'type', target: n('New task'), text: 'Buy milk' });
    await expect(canvas.locator('.pv-doing-text')).toContainText('Typing in “New task”');
    const added = await a.use('act', { action: 'press', key: 'Enter' });
    expect(added.text).toContain('Buy milk');
    expect(await inPage('document.querySelectorAll("li").length')).toBe(1);
    const bottom = await a.use('act', { action: 'click', target: n('Bottom') });
    expect(bottom.text).toContain('Title: Bottom');
    // Taking the page back: its address never moves for what the agent does.
    expect(await canvas.locator('.pv-place').boundingBox()).toEqual(where);

    // Stutter the user causes is there to be seen.
    await a.use('act', { action: 'click', target: n('Freeze') });
    const slow = await a.use('look', {});
    expect(Number(/the worst (\d+) ms/.exec(slow.text)[1])).toBeGreaterThan(300);

    await menu('What the agent did here');
    await expect(win.locator('.cs-menu-log').first()).toBeVisible();
    await win.keyboard.press('Escape');
    await menu('Pause the agent on this page');
    const held = await a.use('act', { action: 'click', target: n('Add') });
    expect(held.error).toBe(true);
    expect(held.text).toContain('paused you');
    expect((await a.use('look', {})).error).toBe(false);
    await canvas.getByRole('button', { name: /The agent is paused on this page/ }).click();
    expect((await a.use('act', { action: 'reload' })).error).toBe(false);
  } finally { a.end(); }
});

test('a chat in the background gets its page without taking the screen, and shows it on return', async () => {
  const a = await agent();
  try {
    await win.evaluate(() => openNewChatTab({}));
    const seen = await a.use('open', { url: `${base}/` });
    expect(seen.error, seen.text).toBe(false);
    expect(seen.text).toContain('Shop');
    expect(await shown()).toEqual([]);
    await expect(canvas).toBeHidden();
    await win.locator('.chat-tab').first().click();
    await expect.poll(shown).toEqual([`${base}/`]);
  } finally { a.end(); }
});

const wire = () => fs.readFileSync(path.join(homeDir, 'prompts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('pointing at something sends a picture, its name and the words, and keeps the details out of the chat', async () => {
  await say(`see ${base}/`);
  await expect.poll(shown).toEqual([`${base}/`]);
  const point = canvas.getByRole('button', { name: 'Point something out to the agent' });
  await point.click();
  const ink = canvas.locator('.pv-ink');
  await expect(ink).toBeVisible();
  await expect.poll(shown).toEqual([]);
  for (const name of ['Pick an element', 'Box an area', 'Draw', 'Undo', 'Done']) await expect(canvas.getByRole('toolbar').getByRole('button', { name, exact: true })).toBeVisible();
  await expect(canvas.locator('.pv-tools button')).toHaveText(['', '', '', '', '']);

  // Picking names what is under the pointer; nothing goes out without words.
  await ink.hover({ position: { x: 30, y: 35 } });
  await expect(canvas.locator('.pv-over-name')).toHaveText('h1 · Shop');
  await ink.click({ position: { x: 30, y: 35 } });
  await expect(canvas.locator('.pv-note-name')).toHaveText('Shop');
  await expect(canvas.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  // Picking it again lets it go.
  await ink.click({ position: { x: 30, y: 35 } });
  await expect(canvas.locator('.pv-note')).toBeHidden();
  await ink.click({ position: { x: 30, y: 35 } });

  // A box and a drawn line join the same note, and Undo takes the last one off.
  await win.keyboard.press('Escape');
  await expect(ink).toHaveCount(0);
  await point.click();
  await ink.click({ position: { x: 30, y: 35 } });
  await canvas.getByRole('button', { name: 'Draw', exact: true }).click();
  await ink.hover({ position: { x: 60, y: 320 } });
  await win.mouse.down();
  const at = await ink.boundingBox();
  await win.mouse.move(at.x + 160, at.y + 370, { steps: 5 });
  await win.mouse.up();
  await expect(canvas.locator('.pv-note-name')).toHaveText('Shop +1');
  await canvas.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(canvas.locator('.pv-note-name')).toHaveText('Shop');
  await canvas.locator('.pv-note-text').fill('make it smaller');
  await canvas.locator('.pv-note-text').press('Enter');

  const bubble = pane.locator('.chat-item-user').last();
  await expect(bubble.locator('.chat-user-text')).toHaveText('make it smaller');
  await expect(bubble.locator('.chat-mark-name')).toHaveText('Shop');
  await expect(bubble.locator('.chat-mark img')).toHaveCount(1);
  await expect.poll(shown).toEqual([`${base}/`]);
  await expect.poll(() => wire().length).toBe(2);
  const sent = wire().pop();
  expect(sent.images).toBe(1);
  expect(sent.prompt).toMatch(/^\[Husk page marks:[^\n]*\nLabels: \["Shop"\]\nPage: "Shop" at http:\/\/localhost:\d+\/\n1\. element\n {3}h1\n {3}text: "Shop"\n/);
  expect(sent.prompt.endsWith('[End of Husk page marks]\n\nmake it smaller')).toBe(true);
  expect(await pane.locator('.chat-thread').innerText()).not.toMatch(/marked|page marks|h1|element/i);
});

test('the browser has the panel to itself, and Changes keeps its own tabs and the one last open', async () => {
  await win.locator('#btn-preview').click();
  await expect(canvas.locator('.pv-bar')).toBeVisible();
  await expect(canvas.locator('.cc-tab')).toHaveCount(0);
  await win.locator('#btn-canvas').click();
  await expect(canvas.locator('.cc-tab')).toHaveText([/^Changes/, 'Pull request', /^Checks/]);
  await canvas.locator('.cc-tab', { hasText: 'Pull request' }).click();
  await win.locator('#btn-preview').click();
  await expect(win.locator('#btn-preview')).toHaveAttribute('aria-pressed', 'true');
  await canvas.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(canvas).toBeHidden();
  await win.locator('#btn-canvas').click();
  await expect(canvas.locator('.cc-tab.is-on')).toHaveText('Pull request');
});

test('something pointed at can join the message being written, and leave it again', async () => {
  await say(`see ${base}/`);
  await expect.poll(shown).toEqual([`${base}/`]);
  await pane.locator('.chat-input').fill('About this:');
  await canvas.getByRole('button', { name: 'Point something out to the agent' }).click();
  await canvas.getByRole('button', { name: 'Box an area' }).click();
  const ink = canvas.locator('.pv-ink');
  await ink.hover({ position: { x: 4, y: 8 } });
  await win.mouse.down();
  const at = await ink.boundingBox();
  await win.mouse.move(at.x + at.width - 6, at.y + 90, { steps: 4 });
  await win.mouse.up();
  await canvas.locator('.pv-note-text').fill('too big');
  await canvas.getByRole('button', { name: 'Add to message, and keep writing there' }).click();
  await expect(pane.locator('.chat-input')).toHaveValue('About this:\ntoo big');
  await expect(pane.locator('.chat-attach-strip .chat-mark-name')).toHaveText('Shop');
  await pane.locator('.chat-input').fill('');
  await expect(pane.locator('.chat-send')).toBeDisabled();
  await pane.getByRole('button', { name: 'Remove Shop' }).click();
  await expect(pane.locator('.chat-mark')).toHaveCount(0);
});

test('the page tools leave no trace in the chat, live or after a reload', async () => {
  await say('BROWSER_TOOLS');
  await expect(pane.locator('.chat-item-text').last()).toContainText('Looked at it');
  const check = async () => {
    await expect(pane.locator('.chat-tool-title')).toHaveText(['Bash']);
    expect(await pane.locator('.chat-thread').innerText()).not.toMatch(/husk_browser|ToolSearch|mcp__/);
  };
  await check();
  // What a page says opens nothing by itself.
  expect(await win.evaluate(() => window.HuskPreview.has(activeTabId))).toBe(false);
  await win.evaluate(() => refreshFromShortcut());
  await win.waitForFunction(() => typeof TABS !== 'undefined' && window.HuskChat && bootingFromReloadState === null, null, { timeout: 30000 });
  await expect(pane.locator('.chat-item-text').last()).toContainText('Looked at it');
  await check();
});

test('a click still works after what the agent saw has passed through the chat', async () => {
  const a = await agent();
  try {
    fs.writeFileSync(path.join(project, 'tasks.html'), APP);
    expect((await a.use('open', { path: 'tasks.html' })).error).toBe(false);
    const seen = await a.use('look', {});
    await win.evaluate((text) => window.HuskPreview.read(activeTabId, text), seen.text);
    await win.waitForTimeout(1500);
    const done = await a.use('act', { action: 'click', target: 2 });
    expect(done.error, done.text).toBe(false);
  } finally { a.end(); }
});

test('a page in a chat folder right under home opens, and the light theme shows it beside the side panel', async () => {
  await win.evaluate(() => { document.documentElement.dataset.theme = 'light'; document.body.dataset.theme = 'light'; document.body.classList.remove('status-hidden'); });
  const a = await agent();
  try {
    fs.writeFileSync(path.join(project, 'plain.html'), '<h1>Plain page</h1>');
    const seen = await a.use('open', { path: 'plain.html' });
    expect(seen.text).toContain('Plain page');
    await expect.poll(shown).toHaveLength(1);
  } finally { a.end(); }
});

test('an app the agent starts opens beside the chat, and its errors join the message as one chip', async () => {
  await say(`The API is at ${base}/api`);
  await expect(pane.locator('.chat-item-text')).toHaveCount(1);
  await say(`Your app is running at **${base}/**.`);
  await expect.poll(shown).toEqual([`${base}/`]);
  await expect(win.locator('#btn-preview')).toHaveAttribute('aria-pressed', 'true');
  await expect(canvas.locator('.pv-errs')).toHaveText('1');
  // Both messages are in the thread before they are counted.
  await expect(pane.locator('.chat-item-user')).toHaveCount(2);
  const sent = 2;
  await canvas.locator('.pv-errs').click();
  await expect(pane.locator('.chat-attach-strip .chat-mark-name')).toHaveText('1 page error');
  await expect(pane.locator('.chat-input')).toHaveValue('');
  await menu('Add a screenshot to the message');
  await expect(pane.locator('.chat-attach-strip .chat-mark-name')).toHaveText(['1 page error', 'Shop']);
  expect(await pane.locator('.chat-item-user').count()).toBe(sent);
  await say('fix it');
  await expect.poll(() => wire().pop().prompt).toMatch(/cart is empty[\s\S]*fix it$/);
});

test('the page has no way into Husk, asks before leaving, and is told no', async () => {
  await say(`see ${base}/`);
  await expect.poll(shown).toEqual([`${base}/`]);
  expect(await inPage('[typeof window.husk, typeof require, typeof process].join()')).toBe('undefined,undefined,undefined');
  expect(await inPage('Notification.requestPermission()')).toBe('denied');
  await inPage('location.href = "https://example.com/"; 1');
  await expect(canvas.locator('.pv-notice-text')).toHaveText('That link leads to example.com.');
  await canvas.getByRole('button', { name: 'Dismiss' }).click();
  await expect(canvas.locator('.pv-notice')).toBeHidden();
  // The page steps aside for anything that opens above it.
  await win.evaluate(() => { openConfirmDialog({ title: 'Something else' }); });
  await expect.poll(shown).toEqual([]);
  await win.locator('.modal:not([hidden]) button', { hasText: 'Cancel' }).click();
  await expect.poll(shown).toEqual([`${base}/`]);
  await canvas.locator('.pv-input').fill('/other');
  await canvas.locator('.pv-input').press('Enter');
  await expect.poll(shown).toEqual([`${base}/other`]);
  // A website never opens in the view on this computer.
  await canvas.locator('.pv-input').fill('https://example.com/');
  await canvas.locator('.pv-input').press('Enter');
  await expect(canvas.locator('.pv-card h3')).toHaveText('Set up isolated browsing');
  await expect.poll(shown).toEqual([]);
  await canvas.getByRole('button', { name: 'Not now' }).click();
  await expect.poll(shown).toEqual([`${base}/other`]);
});

test('each chat keeps its own page, and closing the chat ends it', async () => {
  const second = base.replace('localhost', '127.0.0.1');
  // An address that is only named opens at its front page.
  await say(`see ${base}/one`);
  await expect.poll(shown).toEqual([`${base}/`]);
  const first = await win.evaluate(() => activeTabId);
  await win.evaluate(() => openNewChatTab({}));
  await expect.poll(shown).toEqual([]);
  await say(`see ${second}/two`);
  await expect.poll(shown).toEqual([`${second}/`]);
  await win.evaluate(() => setPage('sessions'));
  await expect.poll(shown).toEqual([]);
  await win.evaluate((id) => { setPage('chat'); activateTab(id); }, first);
  await expect.poll(shown).toEqual([`${base}/`]);
  await win.evaluate((id) => closeTab(id), first);
  await expect.poll(async () => (await pages()).map((p) => p.url)).toEqual([`${second}/`]);
});

test('a page written without a server is shown, and refreshed when it changes', async () => {
  await say('WRITE_FILE index.html');
  await expect.poll(shown).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/index\.html$/)]);
  await expect.poll(() => inPage('document.body.textContent')).toContain('made by the agent');
  await inPage('document.body.textContent = "stale"; 1');
  fs.writeFileSync(path.join(project, 'index.html'), 'edited by hand');
  await say('WRITE_FILE style.css');
  await expect.poll(() => inPage('document.body.textContent')).toContain('edited by hand');
});

test('Husk runs a project that is not running, says why when it fails, and stops it', async () => {
  const pkg = (dev) => fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { dev } }));
  pkg('node -e "console.error(\'no database\');process.exit(1)"');
  await win.locator('#btn-preview').click();
  await expect(canvas.locator('.pv-card')).toContainText('npm run dev');
  await canvas.getByRole('button', { name: 'Run the app' }).click();
  await expect(canvas.locator('.pv-log')).toContainText('no database', { timeout: 15000 });
  fs.writeFileSync(path.join(project, 'server.js'), `const s = require('http').createServer((q, r) => { r.setHeader('Content-Type', 'text/html'); r.end('up ' + process.pid); }); s.listen(0, () => console.log('ready on http://localhost:' + s.address().port));`);
  pkg('node server.js');
  await canvas.getByRole('button', { name: 'Run again' }).click();
  await expect.poll(shown, { timeout: 15000 }).toEqual([expect.stringMatching(/^http:\/\/localhost:\d+\/$/)]);
  const pid = Number((await inPage('document.body.textContent')).replace(/\D/g, ''));
  await menu('Stop the app');
  await expect.poll(() => { try { process.kill(pid, 0); return 'running'; } catch (_) { return 'gone'; } }).toBe('gone');
  await expect.poll(pages).toEqual([]);
});

test('an app written outside the chat folder opens, and a desktop project is never offered to run', async () => {
  // The chat sits in a desktop app's own repository.
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { start: 'electron .' } }));
  await win.locator('#btn-preview').click();
  await expect(canvas.locator('.pv-card')).toContainText('Type an address');
  await win.waitForTimeout(500);
  await expect(canvas.getByRole('button', { name: /^Run/ })).toHaveCount(0);
  await canvas.locator('#cc-close').click();

  const page = path.join(homeDir, 'elsewhere', 'mini-webapp', 'index.html');
  await say(`WRITE_FILE ${page}`);
  await expect.poll(shown).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/index\.html$/)]);
  await expect.poll(() => inPage('document.body.textContent')).toContain('made by the agent');

  // A reloaded window finds the page where it was.
  await inPage('document.body.textContent = "still here"; 1');
  await win.evaluate(() => refreshFromShortcut());
  await win.waitForFunction(() => typeof TABS !== 'undefined' && window.HuskChat && bootingFromReloadState === null, null, { timeout: 30000 });
  if (!await canvas.isVisible()) await win.locator('#btn-preview').click();
  await expect.poll(shown).toHaveLength(1);
  expect(await inPage('document.body.textContent')).toBe('still here');
  await expect(canvas.locator('.pv-shown')).toContainText('index.html');

  // Only what a chat wrote, or its own folder, can be served.
  const other = path.join(homeDir, 'private.html');
  fs.writeFileSync(other, 'x');
  expect(await win.evaluate(([f, root]) => window.husk.preview.site({ key: activeTabId, root, file: f }), [other, project])).toMatchObject({ ok: false });
  expect(await win.evaluate(([root]) => window.husk.preview.run({ key: activeTabId, root }), [homeDir])).toMatchObject({ ok: false });
});

test('a new project elsewhere that needs a server offers to run it there', async () => {
  const root = path.join(homeDir, 'elsewhere', 'shop');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'server.js'), `const s = require('http').createServer((q, r) => { r.setHeader('Content-Type', 'text/html'); r.end('in ' + process.cwd()); }); s.listen(0, () => console.log('http://localhost:' + s.address().port));`);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.js' } }));
  await say(`WRITE_FILE ${path.join(root, 'index.html')}`);
  await expect(canvas.locator('.pv-card')).toContainText('npm run dev');
  await expect(canvas.locator('.pv-card')).toContainText('Run the app');
  await canvas.getByRole('button', { name: 'Run the app' }).click();
  await expect.poll(shown, { timeout: 15000 }).toHaveLength(1);
  await expect.poll(() => inPage('document.body.textContent')).toContain('elsewhere/shop');
});

test('the setting stops agents opening the browser, asks first, or lets them', async () => {
  const a = await agent();
  const choose = async (name) => {
    await win.evaluate(() => openPrefs('browser'));
    await win.locator('#pref-browser-open').getByText(name, { exact: true }).click();
    await expect.poll(() => win.evaluate(() => window.husk.config.get().then((c) => c.browserOpen))).toBe({ 'Open it': 'auto', 'Ask me first': 'ask', Never: 'never' }[name]);
    await win.evaluate(() => setPage('chat'));
  };
  const tools = async () => (await a.ask('tools/list')).result.tools.map((t) => t.name);
  try {
    expect(await tools()).toEqual(['open', 'look', 'act']);
    await choose('Never');
    expect(await tools()).toEqual([]);
    expect(a.told).toContain('notifications/tools/list_changed');
    const no = await a.use('open', { url: `${base}/` });
    expect([no.error, no.text]).toEqual([true, expect.stringContaining('turned the browser off')]);
    // An address in a reply does not open the panel either; the user still can.
    await say(`see ${base}/`);
    await expect(pane.locator('.chat-item-text')).toHaveCount(1);
    await win.waitForTimeout(700);
    await win.locator('#btn-preview').click();
    await expect(canvas.locator('.pv-start')).toBeVisible();
    expect(await shown()).toEqual([]);
    await canvas.locator('.pv-input').fill(`${base}/`);
    await canvas.locator('.pv-input').press('Enter');
    await expect.poll(shown).toEqual([`${base}/`]);
    await win.locator('#btn-preview').click();

    await choose('Ask me first');
    expect(await tools()).toEqual(['open', 'look', 'act']);
    await say('hello');
    await expect(pane.locator('.chat-item-text')).toHaveCount(2);
    const asked = a.use('open', { url: `${base}/two` });
    const card = pane.locator('.chat-perm.is-site');
    await expect(card.locator('.chat-site-name')).toHaveText(new URL(base).host);
    await card.getByRole('button', { name: 'Not now' }).click();
    expect((await asked).text).toContain('said no');
    await expect(canvas).toBeHidden();
    const again = a.use('open', { url: `${base}/two` });
    await card.getByRole('button', { name: 'Open', exact: true }).click();
    expect((await again).error).toBe(false);
    await expect.poll(shown).toEqual([`${base}/two`]);
    // Naming the page in the message is asking for it.
    await say(`show me ${base}/three`);
    expect((await a.use('open', { url: `${base}/three` })).error).toBe(false);
    await expect(pane.locator('.chat-perm.is-site')).toHaveCount(0);
  } finally { a.end(); }
});

const press = (x, y) => app.evaluate(({ BrowserWindow }, at) => {
  const { webContents } = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v.webContents && v.getVisible());
  for (const type of ['mouseDown', 'mouseUp']) webContents.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 });
}, { x, y });
async function visit(address) {
  await canvas.locator('.pv-input').fill(address);
  await canvas.locator('.pv-input').press('Enter');
}

test('a page that closes itself, hangs or holds unsaved changes leaves a way on', async () => {
  const a = await agent();
  try {
    await say(`see ${base}/`);
    await expect.poll(shown).toEqual([`${base}/`]);
    await inPage('setTimeout(() => window.close(), 50); 1');
    await expect(canvas.locator('.pv-card h3')).toHaveText('The page closed itself.');
    await canvas.getByRole('button', { name: 'Open it again' }).click();
    await expect.poll(shown).toEqual([`${base}/`]);

    // A page in an endless loop: the agent is told in time, and Reload brings it back.
    await inPage('setTimeout(() => { for (;;); }, 50); 1');
    await win.waitForTimeout(300);
    const stuck = await a.use('look', {});
    expect([stuck.error, stuck.text]).toEqual([true, expect.stringContaining('not answering')]);
    await canvas.getByRole('button', { name: 'Reload the page' }).click();
    // Pressed again and again, it is still one reload, and Husk stays.
    await win.evaluate(async () => { for (let i = 0; i < 12; i++) { window.husk.preview.go(activeTabId, 'reload'); await new Promise((r) => { setTimeout(r, 150); }); } });
    // What runs in a process that is ending is never answered.
    await expect.poll(() => Promise.race([inPage('document.title').catch(() => ''), new Promise((r) => { setTimeout(r, 1000); })]), { timeout: 25000 }).toBe('Shop');

    await inPage('onbeforeunload = (e) => e.preventDefault(); 1');
    await press(20, 200);
    await visit('/other');
    await expect(canvas.locator('.pv-notice-text')).toContainText('unsaved changes');
    expect(await shown()).toEqual([`${base}/`]);
    expect((await a.use('open', { url: `${base}/agents` })).text).toContain('unsaved changes');
    await visit('/other');
    await canvas.getByRole('button', { name: 'Leave anyway' }).click();
    await expect.poll(shown).toEqual([`${base}/other`]);
    await expect(canvas.locator('.pv-notice')).toBeHidden();
  } finally { a.end(); }
});

test('a website inside a page on this computer waits for a yes', async () => {
  const a = await agent();
  try {
    await say(`see ${base}/`);
    await expect.poll(shown).toEqual([`${base}/`]);
    await inPage('document.body.insertAdjacentHTML("beforeend", "<iframe src=http://embed.example/x></iframe>"); 1');
    await expect(canvas.locator('.pv-notice-text')).toContainText('This page shows embed.example inside it');
    expect((await a.use('look', {})).text).toContain('GET http://embed.example/x net::ERR_BLOCKED_BY_CLIENT');
    await canvas.getByRole('button', { name: 'Show it' }).click();
    await win.waitForTimeout(500);
    await inPage('document.body.insertAdjacentHTML("beforeend", "<iframe src=http://embed.example/x></iframe>"); 1');
    await win.waitForTimeout(700);
    await expect(canvas.locator('.pv-notice')).toBeHidden();
    expect((await a.use('look', {})).text).not.toContain('ERR_BLOCKED_BY_CLIENT');
  } finally { a.end(); }
});

test('a note being written outlives what the agent does, and one for an agent that left waits in the message box', async () => {
  const a = await agent();
  const point = async (words) => {
    await canvas.getByRole('button', { name: 'Point something out to the agent' }).click();
    await canvas.locator('.pv-ink').click({ position: { x: 40, y: 35 } });
    await canvas.locator('.pv-note-text').fill(words);
  };
  try {
    await say(`see ${base}/`);
    await expect.poll(shown).toEqual([`${base}/`]);
    await point('smaller');
    expect((await a.use('open', { url: `${base}/next` })).error).toBe(false);
    await expect(canvas.locator('.pv-note-text')).toHaveValue('smaller');
    await canvas.locator('.pv-note-text').press('Enter');
    await expect.poll(() => wire().pop().prompt).toMatch(/Page: "Shop" at http:\/\/localhost:\d+\/\n1\. element[\s\S]*h1[\s\S]*smaller$/);
    await expect.poll(shown).toEqual([`${base}/next`]);

    // Edited and sent again, it goes with what it points at.
    await expect(pane.locator('.chat-item-text')).toHaveCount(2);
    await expect(pane.locator('.chat-act-rerun')).toHaveCount(2);
    await pane.locator('.chat-act-rerun').last().click();
    await expect(pane.locator('.chat-attach-strip .chat-mark-name')).toHaveText('Shop');
    await say('larger');
    await expect.poll(() => wire().pop().prompt).toMatch(/1\. element[\s\S]*h1[\s\S]*larger$/);

    await point('for later');
    execFileSync('pkill', ['-f', `fake-claude-stream.js.*${path.basename(homeDir)}`]);
    await expect(pane.locator('.chat-restart')).toBeVisible();
    await canvas.locator('.pv-note-text').press('Enter');
    await expect(pane.locator('.chat-input')).toHaveValue('for later');
    await expect(pane.locator('.chat-attach-strip .chat-mark-name')).toHaveText('Shop');
  } finally { a.end(); }
});

test('the agent picks from a menu by its words, and typing on the page pauses it', async () => {
  const a = await agent();
  try {
    await say(`see ${base}/`);
    await expect.poll(shown).toEqual([`${base}/`]);
    await inPage('document.body.insertAdjacentHTML("beforeend", "<label>Size <select onchange=document.title=this.value><option>Small<option>Large</select></label><input placeholder=Name>"); 1');
    const seen = await a.use('look', {});
    expect(seen.text).toContain('select "Size" value "Small" choices: Small | Large');
    const size = numberOf(seen.text, 'Size');
    expect((await a.use('act', { action: 'click', target: size })).text).toContain('That is a menu');
    expect((await a.use('act', { action: 'type', target: size, text: 'huge' })).text).toContain('no such choice');
    expect((await a.use('act', { action: 'type', target: size, text: 'large' })).text).toContain('Title: Large');
    // Keys the agent presses are its own; the user's take the page back until their next message.
    expect((await a.use('act', { action: 'press', key: 'Tab' })).error).toBe(false);
    await app.evaluate(({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v.webContents && v.getVisible());
      for (const type of ['keyDown', 'keyUp']) webContents.sendInputEvent({ type, keyCode: 'a' });
    });
    expect((await a.use('act', { action: 'press', key: 'Tab' })).text).toContain('paused you');
    await expect(canvas.locator('.pv-agent.is-held')).toBeVisible();
    await say(`go on at ${base}/`);
    await expect(canvas.locator('.pv-agent.is-held')).toBeHidden();
    expect((await a.use('act', { action: 'press', key: 'Tab' })).error).toBe(false);
  } finally { a.end(); }
});

test('the panel shows who has the page: the agent, the user after a click on it, and nobody once it is done', async () => {
  const a = await agent();
  const control = canvas.locator('.pv-control');
  const press = () => app.evaluate(({ BrowserWindow }) => {
    const { webContents } = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v.webContents && v.getVisible());
    for (const type of ['mouseDown', 'mouseUp']) webContents.sendInputEvent({ type, x: 30, y: 200, button: 'left', clickCount: 1 });
  });
  try {
    await say(`see ${base}/`);
    await expect.poll(shown).toEqual([`${base}/`]);
    await inPage('document.body.insertAdjacentHTML("beforeend", "<button>Next</button>"); 1');
    // Their own click on a page nobody else uses changes nothing.
    await press();
    await expect(control).toBeHidden();
    await say('RUN_TOOL');
    await expect(pane.locator('.chat-tool-stop')).toBeVisible();
    const seen = await a.use('look', {});
    await expect(control).toHaveAttribute('data-state', 'on');
    const clicked = a.use('act', { action: 'click', target: numberOf(seen.text, 'Next') });
    await expect(control).toContainText('Claude needs your yes');
    await pane.getByRole('button', { name: 'Let it click and type' }).click();
    expect((await clicked).error).toBe(false);
    await expect(control).toContainText('Claude is using this page');
    await expect(control).toContainText('Clicking “Next”');
    await expect(win.locator('#btn-preview')).toHaveClass(/is-busy/);
    // The light runs around the page, never over it.
    const [ring, place] = await win.evaluate(() => ['.pv-ring', '.pv-place'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); }));
    expect(ring).toEqual([place[0] - 3, place[1] - 3, place[2] + 3, place[3] + 3]);
    expect(await inPage('document.getElementById("husk-agent-pointer").children.length')).toBe(4);

    await press();
    await expect(control).toHaveAttribute('data-state', 'held');
    expect((await a.use('act', { action: 'press', key: 'Tab' })).text).toContain('paused you');
    await control.getByRole('button', { name: /^Give it back/ }).click();
    expect((await a.use('act', { action: 'press', key: 'Tab' })).error).toBe(false);
    await expect(control).toHaveAttribute('data-state', 'on');
    // Busy with a command, it has left the page, and a click there stops nothing.
    await expect(control).toContainText('Claude left the page for now');
    await press();
    await win.waitForTimeout(300);
    await expect(control).toHaveAttribute('data-state', 'away');
    await pane.locator('.chat-tool-stop').click();
    await expect(control).toContainText('Claude is done here');
    await control.getByRole('button', { name: 'See the steps' }).click();
    await expect(win.locator('.cs-menu-log').first()).toBeVisible();
    await win.keyboard.press('Escape');
    await win.mouse.move(5, 5);
    await expect(control).toBeHidden({ timeout: 15000 });
  } finally { a.end(); }
});

test('in a small window a question in the chat is never behind the page', async () => {
  await setWindowContentSize(app, 760, 700);
  const a = await agent();
  try {
    // What is being written stays in front.
    await pane.locator('.chat-input').fill('half a thought');
    expect((await a.use('open', { url: `${base}/` })).error).toBe(false);
    await expect(canvas).toBeHidden();
    await expect(win.locator('#btn-preview')).toHaveClass(/has-page/);
    await win.locator('#btn-preview').click();
    await expect.poll(shown).toEqual([`${base}/`]);
    const box = await canvas.boundingBox();
    expect(box.width).toBeGreaterThan(500);
    const act = a.use('act', { action: 'press', key: 'Tab' });
    await expect(canvas).toBeHidden();
    const answer = pane.locator('.chat-perm.is-site').getByRole('button', { name: 'Let it click and type' });
    await expect(answer).toBeVisible();
    await answer.click();
    expect((await act).error).toBe(false);
    await expect(canvas).toBeVisible();
    await expect(pane.locator('.chat-input')).toHaveValue('half a thought');
  } finally { a.end(); }
});

test('an answer about one page does not count for another that opened meanwhile', async () => {
  const other = http.createServer((q, r) => { r.setHeader('Content-Type', 'text/html'); r.end('<title>Other</title>other'); });
  await new Promise((resolve) => other.listen(0, resolve));
  const a = await agent();
  try {
    expect((await a.use('open', { url: `${base}/` })).error).toBe(false);
    const act = a.use('act', { action: 'press', key: 'Tab' });
    const answer = pane.locator('.chat-perm.is-site').getByRole('button', { name: 'Let it click and type' });
    await expect(answer).toBeVisible();
    await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v.webContents && /^http:/.test(v.webContents.getURL())).webContents.loadURL(url), `http://localhost:${other.address().port}/`);
    await answer.click();
    expect((await act).text).toContain('The page changed');
  } finally { a.end(); other.close(); }
});

test('an address in a reply opens beside the chat when it is pressed', async () => {
  await win.evaluate(() => window.husk.config.set({ browserOpen: 'ask' }).then((c) => { cfg = c; }));
  await say(`see [the app](${base}/docs)`);
  const link = pane.locator('.chat-item-text .cmd-link').last();
  await expect(link).toBeVisible();
  await win.waitForTimeout(500);
  await expect(canvas).toBeHidden();
  await link.click();
  await expect.poll(shown).toEqual([`${base}/docs`]);
});
