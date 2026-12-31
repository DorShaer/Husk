'use strict';

// What a reader can do with a running chat: wait out a usage limit, stop a
// command, change model and effort, search, open a written file, delete it.

const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setWindowContentSize } = require('../helpers/electron-window');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'fake-claude-stream.js');
const MODELS = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', supportedEffortLevels: ['low', 'high'] },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
];

let app;
let win;
let homeDir;
let project;
let pane;

test.beforeEach(async () => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-e2e-controls-'));
  project = path.join(homeDir, 'project');
  const bin = path.join(homeDir, 'bin');
  for (const d of [project, bin, path.join(homeDir, '.config', 'husk')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.config', 'husk', 'config.json'), JSON.stringify({
    firstRunDone: true, skipWelcome: true, agentCommand: 'claude', agentCwd: project, usedModels: { claude: ['claude-opus-5-6'] },
  }));
  // A second CLI, for the menu that switches to another.
  fs.writeFileSync(path.join(bin, 'gemini'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  app = await electron.launch({
    args: [path.join(REPO_ROOT, 'src', 'main.js'), '--no-sandbox'],
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1', FAKE_MODELS: JSON.stringify(MODELS), CAPTURE: path.join(homeDir, 'capture.jsonl') },
  });
  win = await app.firstWindow();
  await win.evaluate(() => { document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }); });
  pane = win.locator('.chat-pane.show');
  await expect(pane.locator('.chat-effort-btn')).toBeVisible({ timeout: 15000 });
});

test.afterEach(async () => {
  await app.close();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

async function say(text) {
  await pane.locator('.chat-input').fill(text);
  await pane.locator('.chat-input').press('Enter');
}
const prompts = () => pane.locator('.chat-item-user:not(.is-queued) .chat-bubble').allInnerTexts();

test('messages queued behind a usage limit go out once each, in order, after it resets', async () => {
  await say('HIT_LIMIT 5');
  await expect(pane.locator('.chat-hold')).toContainText('Usage limit reached. Resets');
  await say('first');
  await say('second');
  await expect(pane.locator('.is-queued')).toHaveCount(2);
  expect(await prompts()).toEqual(['HIT_LIMIT 5']);
  await expect(pane.locator('.is-queued')).toHaveCount(0, { timeout: 20000 });
  await expect(pane.locator('.chat-hold')).toBeHidden();
  await expect.poll(prompts).toEqual(['HIT_LIMIT 5', 'first', 'second']);
});

test('trying before the reset keeps a refused message in the queue', async () => {
  await say('HIT_LIMIT 600');
  await say('later');
  await pane.locator('.chat-queue-send').click();
  await expect(pane.locator('.chat-hold')).toBeVisible();
  await expect(pane.locator('.is-queued .chat-bubble')).toHaveText('later');
});

test('what is typed while a chat restarts is neither lost nor sent twice', async () => {
  await say('before');
  await expect(pane.locator('.chat-item-text')).toHaveCount(1);
  // A restart during a reply asks first.
  await expect.poll(() => win.evaluate(() => TABS.get(activeTabId).chat.isRunning())).toBe(false);
  await win.evaluate(() => { window.restarted = restartPty({ silent: true }); });
  await say('during, early');
  await expect(pane.locator('.chat-input')).toHaveAttribute('placeholder', /Starting/);
  await say('during, late');
  await pane.locator('.chat-input').fill('half written');
  await win.evaluate(() => window.restarted);
  await expect.poll(prompts).toEqual(['before', 'during, early', 'during, late']);
  await expect(pane.locator('.chat-input')).toHaveValue('half written');
  await expect(pane.locator('.is-queued')).toHaveCount(0);
});

test('a running command reads the same in the chat and the column, and stops from its card', async () => {
  await say('RUN_TOOL');
  await expect(pane.locator('.chat-typing-label')).toHaveText('Running');
  // One sign for it everywhere: the thread, the step, the top bar and the column.
  for (const place of ['.chat-pane.show .chat-typing', '.chat-pane.show .chat-tool-glyph', '#topbar-chatstat', '.cs-card.is-active']) await expect(win.locator(`${place} .working-bars:visible i`)).toHaveCount(4);
  await expect(win.locator('#topbar-chatstat .tcs-dot')).toBeHidden();
  await expect(win.locator('.cs-card.is-active .cs-card-bars')).toHaveAttribute('title', 'Running...');
  await pane.locator('.chat-tool-stop').click();
  await expect(pane.locator('.chat-tool')).toHaveAttribute('data-status', 'stopped');
  await expect(pane.locator('.chat-tool-stop')).toHaveCount(0);
  await expect(pane.locator('.chat-meta-line').last()).toContainText('Stopped');
});

test('the picker keeps a model the CLI does not list, and effort reaches the CLI', async () => {
  await pane.locator('.chat-model-btn').first().click();
  await expect(pane.locator('.chat-model-item[data-model="claude-opus-5-6"] .chat-model-name')).toHaveText('Opus 5.6');
  await win.keyboard.press('Escape');
  await win.locator('#terminal').click({ position: { x: 5, y: 5 } });
  await pane.locator('.chat-effort-btn').click();
  await pane.locator('.chat-model-item[data-model="high"]').click();
  await expect(pane.locator('.chat-effort-btn')).toHaveText('Effort: High');
  const sent = fs.readFileSync(path.join(homeDir, 'capture.jsonl'), 'utf8').split('\n').filter((l) => l.includes('effortLevel'));
  expect(JSON.parse(sent[0]).control.settings).toEqual({ effortLevel: 'high' });
});

test('every composer menu opens above its own button, one at a time, on the choice in use', async () => {
  await setWindowContentSize(app, 1700, 1000);
  await win.evaluate(() => TABS.get(activeTabId).chat.apply({ type: 'session', model: 'claude-opus-5-6' }));
  await expect(pane.locator('.chat-model-btn').first()).toHaveText('Opus 5.6');
  const effort = pane.locator('.chat-effort-btn');
  const menus = win.locator('.chat-model-menu:visible, #chat-context-menu');
  for (const chip of [pane.locator('.chat-context-btn').nth(0), pane.locator('.chat-context-btn').nth(1), pane.locator('.chat-model-btn').first(), effort]) {
    await chip.click();
    await expect(menus).toHaveCount(1);
    await expect(menus.locator('[role^="menuitem"]').first()).toBeVisible();
    const [a, b] = [await chip.boundingBox(), await menus.boundingBox()];
    expect(Math.abs(a.x - b.x)).toBeLessThan(2);
    expect(Math.abs(a.y - (b.y + b.height))).toBeLessThan(12);
    expect(await menus.evaluate((n) => n.scrollWidth <= n.clientWidth)).toBe(true);
  }
  // With no room to its right, a menu shifts to stay inside the chat.
  await setWindowContentSize(app, 1000, 760);
  await effort.click();
  const [menu, box] = [await menus.boundingBox(), await pane.boundingBox()];
  expect(menu.x).toBeGreaterThanOrEqual(box.x);
  expect(menu.x + menu.width).toBeLessThanOrEqual(box.x + box.width);
  await pane.locator('.chat-model-btn').first().click();
  await expect(menus.locator('.is-current .chat-model-name')).toHaveText('Opus 5.6');
  await expect(menus.locator('.is-current')).toBeInViewport();
  await expect(menus.locator('.chat-model-source')).toHaveText('Listed by claude');
  await win.keyboard.press('Escape');
  await expect(menus).toHaveCount(0);
});

test('the project in the top bar is the open chat\'s, and new chats and Files go with it', async () => {
  const dirs = {};
  for (const d of ['alpha', 'beta', 'beta/inner', 'loose']) { dirs[d] = path.join(homeDir, d); fs.mkdirSync(dirs[d]); }
  fs.symlinkSync(dirs.alpha, path.join(homeDir, 'alpha-link'));
  await win.evaluate(async (d) => {
    await window.husk.config.set({ projects: [{ id: 'a', name: 'Alpha', path: d.link }, { id: 'b', name: 'Beta', path: d.beta }], activeProjectId: 'a' });
    await refreshProjectsState();
  }, { link: path.join(homeDir, 'alpha-link'), beta: dirs.beta });
  const chip = win.locator('#topbar-project-name');
  const active = () => win.evaluate(() => window.husk.projects.list().then((r) => r.activeProjectId));
  const here = () => win.evaluate(() => TABS.get(activeTabId).cwd);
  const chat = (cwd) => win.evaluate((dir) => openNewChatTab(dir ? { cwd: dir } : {}).then((t) => t.id), cwd);

  const beta = await chat(dirs['beta/inner']);
  await expect(chip).toHaveText('Beta');
  await expect.poll(active).toBe('b');
  await chat(dirs.alpha);
  await expect(chip).toHaveText('Alpha');
  await expect.poll(active).toBe('a');
  await win.evaluate((id) => activateTab(id), beta);
  await expect(chip).toHaveText('Beta');
  await expect.poll(active).toBe('b');
  expect(await win.evaluate(() => fxCurrentRoot())).toBe(dirs.beta);

  // A folder that is no project is named as itself, and "+" stays in it.
  await chat(dirs.loose);
  await expect(chip).toHaveText('loose');
  await chat();
  expect(await here()).toBe(dirs.loose);
  await expect(chip).toHaveText('loose');

  // Leaving a project moves the chat out of it, so it does not come back.
  await win.evaluate((id) => activateTab(id), beta);
  await expect.poll(active).toBe('b');
  await win.evaluate(() => clearActiveProject());
  await expect.poll(active).toBe(null);
  expect(await here()).not.toContain('beta');
});

test('find opens the call a match is inside, and each chat keeps its own search', async () => {
  await say('WRITE_FILE notes.md');
  await expect(pane.locator('.chat-tool')).toHaveAttribute('data-status', 'done');
  await win.keyboard.press('ControlOrMeta+f');
  await pane.locator('.find-input').fill('made by the agent');
  await expect(pane.locator('.find-count')).toHaveText('1 of 1');
  await expect(pane.locator('.chat-tool-card')).toBeVisible();
  await win.evaluate(() => openNewChatTab({}));
  await expect(pane.locator('.find-bar')).toBeHidden();
  await win.locator('.chat-tab').first().click();
  await expect(pane.locator('.find-input')).toHaveValue('made by the agent');
  await pane.locator('.find-input').press('Escape');
  await expect(pane.locator('.find-bar')).toBeHidden();
});

test('a written file opens in its app; one that can run or sits elsewhere is only shown', async () => {
  await app.evaluate(({ shell }) => {
    global.opened = [];
    shell.openPath = async (p) => { global.opened.push(['open', p]); return ''; };
    shell.showItemInFolder = (p) => { global.opened.push(['show', p]); };
  });
  await say('WRITE_FILE notes.md');
  await pane.locator('.chat-tool-acts .chat-file-open').click();
  fs.writeFileSync(path.join(project, 'run.sh'), '');
  fs.writeFileSync(path.join(homeDir, 'outside.txt'), '');
  fs.symlinkSync(path.join(homeDir, 'outside.txt'), path.join(project, 'link.txt'));
  const open = (p) => win.evaluate((name) => window.husk.fs.openFromChat({ tabId: activeTabId, path: name }), p);
  for (const p of ['run.sh', '../outside.txt', 'link.txt']) expect(await open(p)).toEqual({ ok: true, revealed: true });
  expect((await open('missing.txt')).ok).toBe(false);
  const opened = await app.evaluate(() => global.opened);
  expect(opened.map(([how, p]) => [how, path.basename(p)])).toEqual([['open', 'notes.md'], ['show', 'run.sh'], ['show', 'outside.txt'], ['show', 'link.txt']]);
});

test('deleting an open chat closes it and leaves nothing of it behind', async () => {
  await say('delete me');
  await expect(pane.locator('.chat-item-text')).toContainText('delete me');
  const id = await win.evaluate(() => tabSessionId(TABS.get(activeTabId)));
  const dir = path.join(homeDir, '.claude', 'projects', 'project');
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, 'other.jsonl'), '');
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), [
    { type: 'user', sessionId: id, cwd: project, message: { role: 'user', content: 'delete me' } },
    { type: 'assistant', sessionId: id, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  await win.evaluate(() => sessionsFetchInvalidate());
  await win.locator('.chat-tab.active').click({ button: 'right' });
  await win.locator('#chat-context-menu .is-danger').click();
  await win.locator('.modal:not([hidden]) button', { hasText: 'Delete chat' }).click();
  await expect.poll(() => fs.readdirSync(dir)).toEqual(['other.jsonl']);
  const kept = path.join(homeDir, '.config', 'husk', 'transcripts');
  await expect.poll(() => fs.readdirSync(kept).filter((f) => f.includes(id))).toEqual([]);
  await expect(win.locator('.chat-tab')).toHaveCount(1);
});

test('with many chats the new chat button and the open tab stay in reach', async () => {
  await setWindowContentSize(app, 1100, 760);
  for (let i = 0; i < 10; i++) await win.evaluate(() => openNewChatTab({}));
  const strip = win.locator('#tab-strip');
  expect(await strip.evaluate((n) => n.scrollWidth > n.clientWidth)).toBe(true);
  await strip.hover();
  await win.mouse.wheel(0, -5000);
  await expect.poll(() => strip.evaluate((n) => n.scrollLeft)).toBe(0);
  await expect(win.locator('.chat-tab-new')).toBeInViewport({ ratio: 1 });
  await expect(win.locator('.chat-tab.active .chat-tab-close')).toHaveCSS('opacity', '1');
});

test('scrolled up, the way back to the latest message is offered', async () => {
  for (let i = 0; i < 12; i++) { await say(`message ${i}`); await expect(pane.locator('.chat-item-text')).toHaveCount(i + 1); }
  await expect(pane.locator('.chat-jump')).toBeHidden();
  await expect(pane.locator('.chat-seek')).toBeHidden();
  await pane.locator('.chat-thread').evaluate((n) => { n.scrollTop = 0; });
  // So is finding something said before: an icon in the corner, away from the pill.
  const seek = pane.locator('.chat-seek');
  await expect(seek).toBeVisible();
  await expect(seek).toHaveText('');
  await expect(seek).toHaveAttribute('title', process.platform === 'darwin' ? /⌘F/ : /Ctrl F/);
  const [icon, pill] = [await seek.boundingBox(), await pane.locator('.chat-jump').boundingBox()];
  expect(icon.y + icon.height).toBeLessThan(pill.y);
  await pane.locator('.chat-seek').click();
  await expect(pane.locator('.find-bar input')).toBeFocused();
  await win.keyboard.press('Escape');
  await pane.getByRole('button', { name: 'Chat actions' }).click();
  await win.getByRole('menuitem', { name: 'Find in this chat' }).click();
  await expect(pane.locator('.find-bar input')).toBeFocused();
  await win.keyboard.press('Escape');
  await pane.locator('.chat-thread').evaluate((n) => { n.scrollTop = 0; });
  await pane.locator('.chat-jump').click();
  await expect(pane.locator('.chat-jump')).toBeHidden();
  expect(await pane.locator('.chat-thread').evaluate((n) => n.scrollHeight - n.scrollTop - n.clientHeight)).toBeLessThan(40);
});

test('a long message is cut with Show more and never scrolls inside its bubble', async () => {
  const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
  await say(words);
  await say(Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'));
  await say('short enough');
  await expect(pane.locator('.chat-item-user:not(.is-queued)')).toHaveCount(3);
  const inner = (n) => pane.locator('.chat-user-text').nth(n);
  const more = pane.locator('.chat-user-more');
  await expect(more).toHaveCount(2);
  for (const n of [0, 1]) {
    const cut = (await inner(n).textContent()).length;
    expect(cut).toBeLessThanOrEqual(601);
    await more.nth(n).click();
    await expect(more.nth(n)).toHaveText('Show less');
    expect(await inner(n).evaluate((e) => [e.scrollHeight - e.clientHeight, e.scrollWidth - e.clientWidth, getComputedStyle(e).overflowY])).toEqual([0, 0, 'visible']);
  }
  await expect(inner(0)).toHaveText(words);
  await more.nth(0).click();
  await expect(more.nth(0)).toHaveText('Show more');
  await expect(more.nth(0)).toBeInViewport();
});

test('a sent picture is still a picture after the window reloads', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await pane.locator('.chat-input').evaluate((input, data) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'shot.png', { type: 'image/png' }));
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, png);
  await expect(pane.locator('.chat-attach-thumb')).toHaveCount(1);
  await say('what is this');
  await expect(pane.locator('.chat-item-text')).toHaveCount(1);
  await win.reload();
  const picture = pane.locator('.chat-item-user .chat-bubble-images img');
  await expect(picture).toHaveAttribute('src', `data:image/png;base64,${png}`, { timeout: 20000 });
  expect(await picture.evaluate((i) => i.naturalWidth)).toBe(1);
  await expect(pane.locator('.chat-bubble-image-tile')).toHaveCount(0);
});

test('a step that is over at once still shows what it was, and history shows no movement', async () => {
  const seen = await win.evaluate(async () => {
    const c = TABS.get(activeTabId).chat;
    const say = (...events) => { events.forEach((e) => c.apply(e)); c.flush(); };
    const read = (id, status) => ({ type: 'tool', id, title: 'Read', kind: 'read', status, input: { file_path: `/tmp/${id}.js` }, at: Date.now() });
    const glyph = (n) => { const g = document.querySelectorAll('.chat-pane.show .chat-tool-glyph')[n]; return g.dataset.mark || (g.querySelector('.chat-tool-dot') ? 'dot' : 'empty'); };
    say({ type: 'user', text: 'go' }, { type: 'turn_start' }, read('old', 'running'), read('old', 'done'));
    const out = [glyph(0)];
    say(read('quick', 'running'));
    say(read('quick', 'done'));
    out.push(glyph(1));
    await new Promise((r) => setTimeout(r, 900));
    out.push(glyph(1));
    return out;
  });
  expect(seen).toEqual(['dot', 'read', 'dot']);
});

test('commands in a row read as named steps, fold when the reply moves on, and open from the time bar', async () => {
  const say = (...events) => win.evaluate((list) => { const c = TABS.get(activeTabId).chat; list.forEach((e) => c.apply(e)); c.flush(); }, events);
  const at = Date.now() - 60000;
  const start = (n) => ({ type: 'tool', id: `c${n}`, title: 'Bash', kind: 'execute', status: 'running', detail: `echo ${n}`, input: { command: `cd /tmp && echo ${n}; ls "a;b"`, description: `Look at part ${n}` }, at: at + n * 1000 });
  const end = (n, status = 'done', output = `out ${n}`) => ({ type: 'tool', id: `c${n}`, status, output, at: at + n * 1000 + 3000 });
  await say({ type: 'user', text: 'go', at }, { type: 'turn_start' });
  for (let n = 1; n <= 5; n++) await say(start(n), end(n, n === 2 ? 'error' : 'done', n === 2 ? Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') : undefined));
  await say(start(6));
  const run = pane.locator('.chat-run');
  await expect(run.locator('.chat-run-what')).toHaveText('Working, step 6');
  // The run as a whole and the command in it are told apart.
  await expect(run.locator('.chat-run-mark [data-act="work"]')).toHaveCount(1);
  await expect(run.locator('.chat-tool-glyph .working-bars')).toHaveCount(1);
  await expect(run.locator('.chat-tool:visible .chat-tool-title')).toHaveText(['Look at part 3', 'Look at part 4', 'Look at part 5', 'Look at part 6']);
  await expect(run.locator('.chat-tool-now:visible')).toHaveText('echo 6; ls "a;b"');
  await expect(run.locator('.chat-tool-stop')).toHaveCount(1);
  await run.locator('.chat-run-earlier').click();
  await expect(run.locator('.chat-tool:visible')).toHaveCount(6);

  // An edit is a step too, with what it added and took away beside its name.
  await say(end(6), { type: 'tool', id: 'c7', title: 'Edit', kind: 'edit', status: 'done', input: { file_path: '/p/b.js', old_string: 'one\ntwo', new_string: 'one\n2\n3' }, at: at + 9000 });
  await expect(run.locator('.chat-tool').last().locator('.chat-tool-count')).toHaveText('+2-1');
  await run.locator('.chat-tool-head').last().click();
  await expect(run.locator('.chat-tool-card:visible .chat-diff-line.is-add')).toHaveCount(2);
  await run.locator('.chat-tool-head').last().click();
  await run.locator('.chat-run-sum').click();
  // One that comes with its own diffs stands alone, always in view.
  await say({ type: 'tool', id: 'e', title: 'Edit', kind: 'edit', status: 'done', input: { file_path: '/p/a.js' }, diffs: [{ path: '/p/a.js', oldText: 'a', newText: 'b' }], at }, { type: 'text_final', text: 'Done with that.' });
  await expect(run.locator('.chat-run-what')).toHaveText('7 steps');
  await expect(run.locator('.chat-run-bad')).toHaveText('1 failed');
  // Folded, it still shows which one failed and why, all of it beside the name.
  const failed = run.locator('.chat-tool:visible');
  await expect(failed.locator('.chat-tool-title')).toHaveText('Look at part 2');
  await expect(failed.locator('.chat-tool-time')).toHaveText('Failed after 3s');
  await expect(failed.locator('.chat-tool-now')).toHaveText('line 29');
  const [name, verdict] = [await failed.locator('.chat-tool-text').boundingBox(), await failed.locator('.chat-tool-time').boundingBox()];
  expect(verdict.x - (name.x + name.width)).toBeLessThan(30);
  await expect(pane.locator('.chat-thread-inner > .chat-tool .chat-tool-title')).toHaveText('Edit a.js');
  await expect(pane.locator('.chat-tool-diffs .chat-diff')).toBeVisible();

  // The failed piece opens its step, on the last lines of what went wrong.
  await run.locator('.chat-run-piece[data-state="error"]').click();
  const card = run.locator('.chat-tool-card:visible');
  await expect(card.locator('.chat-tool-where')).toHaveText('In /tmp');
  await expect(card.locator('.chat-tool-label')).toHaveText(['Input', 'Output']);
  await expect(card.locator('.chat-tool-failed')).toHaveText('Failed');
  await expect(card.locator('.chat-tool-pre').first()).toHaveClass(/chat-tool-cmd/);
  await expect(card.locator('.chat-tool-out')).toContainText('line 29');
  await expect(card.locator('.chat-tool-out')).not.toContainText('line 3\n');
  await card.getByRole('button', { name: 'Show all 30 lines' }).click();
  await expect(card.locator('.chat-tool-out')).toContainText('line 0');
  await expect(card.locator('.chat-tool-cmd')).toHaveText('echo 2\nls "a;b"');
});
