'use strict';

// What a chat runs beside its replies: the line above the message box, the list
// behind it, following, opening and stopping a job, and what is left when it ends.

const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'fake-claude-agents.js');

let app;
let win;
let homeDir;
let project;
let pane;
let strip;
let feed;

test.beforeEach(async () => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-e2e-jobs-'));
  project = path.join(homeDir, 'project');
  feed = path.join(homeDir, 'feed.jsonl');
  const bin = path.join(homeDir, 'bin');
  for (const d of [project, bin, path.join(homeDir, 'tasks'), path.join(homeDir, '.config', 'husk')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(feed, '');
  fs.writeFileSync(path.join(homeDir, '.config', 'husk', 'config.json'), JSON.stringify({ firstRunDone: true, skipWelcome: true, agentCommand: 'claude', agentCwd: project }));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  app = await electron.launch({
    args: [path.join(REPO_ROOT, 'src', 'main.js'), '--no-sandbox'],
    cwd: REPO_ROOT,
    env: {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1',
      FAKE_PLAIN_ECHO: '1', FAKE_FEED: feed, FAKE_AGENTS_FILE: path.join(homeDir, 'agents.json'), CAPTURE: path.join(homeDir, 'capture.jsonl'),
    },
  });
  win = await app.firstWindow();
  await win.evaluate(() => { document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }); });
  pane = win.locator('.chat-pane.show');
  strip = pane.locator('.chat-jobs');
  await expect(pane.locator('.chat-input')).not.toHaveAttribute('placeholder', /Starting/, { timeout: 15000 });
  await pane.locator('.chat-input').fill('run it all');
  await pane.locator('.chat-input').press('Enter');
  await expect(pane.locator('.chat-meta-line').last()).toContainText('Done');
});

test.afterEach(async () => {
  await app.close();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

const say = (...events) => fs.appendFileSync(feed, events.map((e) => JSON.stringify(e) + '\n').join(''));
const task = (subtype, task_id, extra) => ({ type: 'system', subtype, task_id, ...extra });
const agent = (id, description) => task('task_started', id, { description, task_type: 'local_agent', is_backgrounded: true, tool_use_id: `call-${id}` });
const output = (id) => path.join(homeDir, 'tasks', `${id}.output`);
// A command in the background, the way the CLI announces one.
function command(id, description, line) {
  fs.writeFileSync(output(id), '');
  say(
    { type: 'assistant', message: { model: 'claude-test', content: [{ type: 'tool_use', id: `call-${id}`, name: 'Bash', input: { command: line, run_in_background: true } }] } },
    task('task_started', id, { description, task_type: 'local_bash', is_backgrounded: true, tool_use_id: `call-${id}` }),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `call-${id}`, content: `Command running in background with ID: ${id}. Output is being written to: ${output(id)}. You will be notified when it completes.` }] } },
  );
}
const row = (name) => strip.locator('.chat-job', { hasText: name });
const open = () => strip.locator('.chat-jobs-head').click();

test('a line stands over the message box for as long as something runs', async () => {
  await expect(strip).toBeHidden();
  say(agent('a1', 'Review the code'), agent('a2', 'Read the docs'));
  command('b1', 'Run the suite', 'npm test');
  await expect(strip.locator('.chat-jobs-head')).toContainText('2 agents and 1 command running');
  await expect(strip.locator('.chat-jobs-time')).toHaveText(/^\d+s$/);
  // The rest of the window knows the chat is not idle.
  await expect(win.locator('#tcs-state')).toHaveText('2 agents and 1 command running');
  await expect(win.locator('.cs-card[data-state="running"] .cs-card-bars')).toHaveAttribute('title', '3 jobs running');

  await open();
  await expect(strip.locator('.chat-job')).toHaveCount(3);
  await expect(row('Run the suite').locator('.chat-job-sub')).toHaveText('npm test');
  say(task('task_progress', 'a1', { description: 'Reading app.js', last_tool_name: 'Read', usage: { tool_uses: 4, total_tokens: 12400, duration_ms: 1 } }));
  await expect(row('Review the code').locator('.chat-job-sub')).toHaveText('Reading app.js · 4 steps · 12.4K tokens');

  // Each ending leaves one line in the thread, and the ended ones move below.
  say(task('task_updated', 'a1', { patch: { status: 'completed' } }), task('task_notification', 'a1', { status: 'completed', output_file: '', summary: 'Agent "Review the code" finished' }));
  say(task('task_updated', 'b1', { patch: { status: 'failed' } }), task('task_notification', 'b1', { status: 'failed', output_file: output('b1'), summary: 'Background command "Run the suite" failed with exit code 3' }));
  await expect(pane.locator('.chat-meta-line', { hasText: 'Review the code · finished in' })).toHaveCount(1);
  await expect(pane.locator('.chat-meta-line', { hasText: /Run the suite · failed after \d+s · exit code 3$/ })).toHaveCount(1);
  await expect(strip.locator('.chat-job-title')).toHaveText(['Read the docs', 'Review the code', 'Run the suite']);
  await expect(row('Run the suite').locator('.chat-job-sub')).toHaveText('Failed · exit code 3');
  await expect(row('Run the suite').getByRole('button', { name: /^Stop/ })).toHaveCount(0);

  // The list stays while it is being read, and goes when it is closed.
  say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  await expect(strip.locator('.chat-jobs-words')).toHaveText('Nothing running now');
  await expect(win.locator('#tcs-state')).toHaveText('Idle');
  await open();
  await expect(strip).toBeHidden();
});

test('what a command prints can be followed, and stays where the reader left it', async () => {
  command('b1', 'Run the suite', 'npm test');
  await open();
  await row('Run the suite').getByRole('button', { name: 'Output: Run the suite' }).click();
  const out = row('Run the suite').locator('.chat-job-out');
  await expect(out).toHaveText('Nothing printed yet.');
  const print = (from, to) => fs.appendFileSync(output('b1'), Array.from({ length: to - from }, (_, i) => `\u001b[32mok\u001b[0m ${from + i}\n`).join(''));
  print(0, 60);
  await expect(out).toContainText('ok 59');
  const offEnd = () => out.evaluate((n) => Math.round(n.scrollHeight - n.scrollTop - n.clientHeight));
  expect(await offEnd()).toBeLessThan(3);
  print(60, 90);
  await expect(out).toContainText('ok 89');
  expect(await offEnd()).toBeLessThan(3);
  await out.evaluate((n) => { n.scrollTop = 0; });
  print(90, 120);
  await expect(out).toContainText('ok 119');
  expect(await out.evaluate((n) => n.scrollTop)).toBe(0);
  // Only what the CLI named for this job is ever read.
  expect(await win.evaluate(() => window.husk.chat.jobOutput({ tabId: activeTabId, id: '../project/x' }))).toMatchObject({ ok: false });
});

test('stopping asks once more, and says why when it could not', async () => {
  say(agent('a1', 'Review the code'), agent('gone', 'Read the docs'));
  await open();
  const stop = (name) => row(name).getByRole('button', { name: /top/ });
  await stop('Review the code').click();
  await expect(stop('Review the code')).toHaveText('Stop it?');
  await expect(row('Review the code')).toHaveAttribute('data-state', 'running');
  await expect(stop('Review the code')).toHaveText('', { timeout: 6000 });
  await stop('Review the code').click();
  await stop('Review the code').click();
  await expect(row('Review the code')).toHaveAttribute('data-state', 'stopped');
  await expect(pane.locator('.chat-meta-line', { hasText: 'Review the code · stopped after' })).toHaveCount(1);

  await stop('Read the docs').click();
  await stop('Read the docs').click();
  await expect(row('Read the docs').locator('.chat-job-sub')).toHaveText('Could not stop it. No task found with ID: gone');
  await expect(row('Read the docs')).toHaveAttribute('data-state', 'running');
});

test('a reload keeps the list, its clocks and its output', async () => {
  command('b1', 'Run the suite', 'npm test');
  say(agent('a1', 'Review the code'), task('task_progress', 'a1', { description: 'Reading app.js', usage: { tool_uses: 2, total_tokens: 100, duration_ms: 1 } }));
  await expect(strip).toContainText('1 agent and 1 command running');
  await win.waitForTimeout(3000);
  fs.writeFileSync(output('b1'), 'still here\n');
  await win.reload();
  await expect(strip).toContainText('1 agent and 1 command running', { timeout: 15000 });
  await open();
  await expect(row('Review the code').locator('.chat-job-sub')).toContainText('Reading app.js · 2 steps');
  expect(Number((await strip.locator('.chat-jobs-time').innerText()).replace('s', ''))).toBeGreaterThanOrEqual(3);
  await row('Run the suite').getByRole('button', { name: /^Output/ }).click();
  await expect(row('Run the suite').locator('.chat-job-out')).toHaveText('still here');
});

test('everything ends with the agent that ran it, and no one is surprised by it', async () => {
  say(agent('a1', 'Review the code'));
  await expect(strip).toContainText('1 agent running');
  // Closing or restarting says what would go with it.
  await win.locator('.chat-tab.active .chat-tab-close, .chat-tab.is-active .chat-tab-close').first().click();
  await expect(win.locator('#confirm-body')).toContainText('with the 1 agent it is still running');
  await win.locator('#confirm-cancel').click();
  await win.evaluate(() => { restartChat(TABS.get(activeTabId), { silent: true, skipWelcome: true }); });
  await expect(win.locator('#confirm-body')).toContainText('The 1 agent still running will be stopped.');
  await win.locator('#confirm-cancel').click();
  await expect(strip).toContainText('1 agent running');
  await win.evaluate(() => { restartChat(TABS.get(activeTabId), { silent: true, skipWelcome: true }); });
  await win.locator('#confirm-ok').click();
  await expect(strip).toBeHidden({ timeout: 15000 });
  await expect(pane.locator('.chat-meta-line', { hasText: '1 agent stopped with the chat\'s agent' })).toHaveCount(1);
});

test('an agent opens on everything it did', async () => {
  const started = fs.readFileSync(path.join(homeDir, 'capture.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv).find((a) => a && a.includes('--session-id'));
  const sessionId = started[started.indexOf('--session-id') + 1];
  const folder = path.join(homeDir, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  const own = path.join(folder, sessionId, 'subagents');
  fs.mkdirSync(own, { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(folder, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', uuid: 'u1', timestamp: at, message: { role: 'user', content: 'run it all' } }) + '\n');
  for (const [id, name, file] of [['a1', 'Review the code', 'app.js'], ['a2', 'Read the docs', 'guide.md']]) {
    fs.writeFileSync(path.join(own, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: name, toolUseId: `call-${id}` }));
    fs.writeFileSync(path.join(own, `agent-${id}.jsonl`), [
      { type: 'user', isSidechain: true, uuid: 's1', timestamp: at, message: { role: 'user', content: name } },
      { type: 'assistant', isSidechain: true, uuid: 's2', timestamp: at, message: { role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `/w/${file}` } }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  fs.writeFileSync(path.join(homeDir, 'agents.json'), JSON.stringify([{ kind: 'interactive', sessionId, cwd: project, pid: process.pid, name: 'run it all', status: 'busy', startedAt: Date.now() }]));
  say(agent('a1', 'Review the code'), agent('a2', 'Read the docs'));
  await open();
  await row('Read the docs').getByRole('button', { name: 'Open: Read the docs' }).click();
  await expect(win.locator('#am-run')).toBeVisible();
  await expect(win.locator('#am-run-name')).toHaveText('Read the docs');
  await expect(win.locator('#am-run-main')).toContainText('guide.md');
});

test('a reader at the end of the thread stays there while the list or a panel takes room', async () => {
  for (let i = 0; i < 6; i++) {
    await pane.locator('.chat-input').fill(`${i} ${'words that wrap once the column gets narrow '.repeat(6)}`);
    await pane.locator('.chat-input').press('Enter');
    await expect(pane.locator('.chat-item-text')).toHaveCount(i + 2);
  }
  const offEnd = () => pane.locator('.chat-thread').evaluate((n) => Math.round(n.scrollHeight - n.scrollTop - n.clientHeight));
  say(...Array.from({ length: 5 }, (_, i) => agent(`a${i}`, `Review part ${i}`)));
  await expect(strip).toContainText('5 agents running');
  await open();
  await win.locator('#btn-canvas').click();
  await expect(win.locator('#chat-canvas')).toBeVisible();
  await expect.poll(offEnd).toBeLessThan(3);
  await win.waitForTimeout(400);
  expect(await offEnd()).toBeLessThan(3);
  await expect(pane.locator('.chat-jump')).toBeHidden();
  // The message box stays whole however low the window is.
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(1100, 560); });
  await win.locator('#btn-canvas').click();
  await expect.poll(() => pane.evaluate((n) => Math.round(n.getBoundingClientRect().bottom - n.querySelector('.chat-composer').getBoundingClientRect().bottom))).toBeGreaterThanOrEqual(0);
  await expect(pane.locator('.chat-send')).toBeInViewport({ ratio: 1 });
});

test('the keyboard reaches all of it, and Escape puts it away', async () => {
  say(agent('a1', 'Review the code'));
  const head = strip.locator('.chat-jobs-head');
  await expect(head).toBeVisible();
  await expect(head).toHaveAttribute('aria-expanded', 'false');
  await head.focus();
  await win.keyboard.press('Enter');
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await win.keyboard.press('Tab');
  await expect(row('Review the code').getByRole('button', { name: 'Open: Review the code' })).toBeFocused();
  await win.keyboard.press('Tab');
  await expect(row('Review the code').getByRole('button', { name: 'Stop: Review the code' })).toBeFocused();
  // The button that had the keyboard is gone with the job; the line takes it.
  say(task('task_notification', 'a1', { status: 'completed', output_file: '', summary: '' }));
  await expect(head).toBeFocused();
  await win.keyboard.press('Escape');
  await expect(strip).toBeHidden();
  await expect(pane.locator('.chat-input')).toBeFocused();
});

test('a picture the agent looks at shows in the thread, large on a click, and can be opened', async () => {
  const picture = path.join(homeDir, 'elsewhere.png');
  fs.copyFileSync(path.join(REPO_ROOT, 'docs', 'images', 'husk-projects.png'), picture);
  const read = (id, file) => say(
    { type: 'assistant', message: { model: 'claude-test', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }] }] } },
  );
  read('r1', picture);
  const shown = pane.locator('.chat-tool-picture img');
  await expect(shown).toBeVisible();
  expect(await shown.evaluate((n) => n.naturalWidth)).toBe(520);
  await expect(pane.locator('.chat-tool', { hasText: 'elsewhere.png' }).locator('.chat-file-open')).toHaveAttribute('title', `Open ${picture}`);
  await shown.click();
  const large = win.locator('.chat-lightbox.is-open img');
  await expect(large).toBeVisible();
  await expect.poll(() => large.evaluate((n) => n.naturalWidth)).toBe(1600);
  await win.keyboard.press('Escape');
  await expect(large).toBeHidden();
  // One that is gone, or is no picture, leaves the line as it is.
  fs.writeFileSync(path.join(homeDir, 'not.png'), 'words');
  read('r2', path.join(homeDir, 'not.png'));
  // Two calls in a row fold into one line once nothing is running; pressing it shows them.
  await expect(pane.locator('.chat-run-what')).toHaveText('2 steps');
  await expect(pane.locator('.chat-tool').first()).toBeHidden();
  await pane.locator('.chat-run-sum').click();
  await expect(pane.locator('.chat-tool', { hasText: 'not.png' })).toBeVisible();
  await expect(pane.locator('.chat-tool-picture')).toHaveCount(1);
});
