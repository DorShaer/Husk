'use strict';

// A CLI Husk does not know: added in Preferences, asked how it can chat, then
// offered wherever a chat starts or a discussion moves.

const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setWindowContentSize } = require('../helpers/electron-window');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const SHOTS = path.join(REPO_ROOT, 'test-results');

let app;
let win;
let home;
let bin;

test.beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-e2e-clis-'));
  bin = path.join(home, 'bin');
  const project = path.join(home, 'project');
  for (const d of [bin, project, path.join(home, '.config', 'husk')]) fs.mkdirSync(d, { recursive: true });
  const make = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  make('claude', `exec "${process.execPath}" "${FIXTURES}/fake-claude-stream.js" "$@"`);
  make('neon', `[ "$1" = "--version" ] && echo "neon 1.4.0" && exit 0\n[ "$1" = "acp" ] || exit 2\nexec "${process.execPath}" "${FIXTURES}/fake-acp-agent.js" "$@"`);
  make('plainly', 'echo "plainly 0.1"');
  make('steady', '[ $# -gt 0 ] && exit 2\nexec sleep 30');
  fs.writeFileSync(path.join(home, '.config', 'husk', 'config.json'), JSON.stringify({
    firstRunDone: true, skipWelcome: true, welcomeVersion: 99, tourVersion: 99, lastSeenVersion: '9.9.9', agentCommand: 'claude', agentCwd: project, connectedClis: ['claude'],
  }));
  app = await electron.launch({
    args: [path.join(REPO_ROOT, 'src', 'main.js'), '--no-sandbox'], cwd: REPO_ROOT,
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1' },
  });
  win = await app.firstWindow();
  await setWindowContentSize(app, 1400, 900);
  await expect(win.locator('.chat-pane.show .chat-model-btn').first()).toBeVisible({ timeout: 15000 });
});
test.afterEach(async () => { await app.close(); fs.rmSync(home, { recursive: true, force: true }); });

const pane = () => win.locator('.chat-pane.show');
const status = () => win.locator('#pref-cli-add-status');
async function add(command, name = '') {
  await win.evaluate(() => openPrefs()); // eslint-disable-line no-undef
  await win.fill('#pref-cli-add-command', command);
  await win.fill('#pref-cli-add-name', name);
  await win.click('#pref-cli-add-go');
}

test('an added CLI chats, takes over a discussion, and leaves every menu when removed', async () => {
  await add('neon', 'Neon');
  await expect(status()).toContainText('Neon works in chat', { timeout: 30000 });
  await expect(win.locator('#pref-cli-visibility')).toContainText('neon. Works in chat.');
  await win.locator('#pref-cli-add').scrollIntoViewIfNeeded();
  await win.screenshot({ path: path.join(SHOTS, 'custom-cli-prefs.png') });
  await expect(win.locator('#pref-default-cli option[value="neon"]')).toHaveText('Neon');

  // It leads the New chat menu beside the ones the user connected.
  await win.evaluate(() => setPage('chat')); // eslint-disable-line no-undef
  // eslint-disable-next-line no-undef
  const labels = await win.evaluate(() => { const menu = document.createElement('div'); paintNewChatMenu(menu, () => {}); const all = [...menu.children].map((e) => e.querySelector('.cs-menu-label')?.textContent || e.textContent); return all.slice(0, all.indexOf('Terminal')); });
  expect(labels).toEqual(expect.arrayContaining(['New chat with Neon', 'New chat with Claude Code']));

  // A discussion moves to it, and it answers.
  await pane().locator('.chat-input').fill('remember the blue door');
  await pane().locator('.chat-input').press('Enter');
  await expect(pane().locator('.chat-item-text')).toHaveCount(1);
  await expect.poll(() => win.evaluate(() => TABS.get(activeTabId).chat.isRunning())).toBe(false); // eslint-disable-line no-undef
  await pane().locator('.chat-move-discussion').click();
  await expect(win.locator('#chat-context-menu')).toContainText('Continue with Neon');
  await win.screenshot({ path: path.join(SHOTS, 'custom-cli-move.png') });
  await win.locator('#chat-context-menu').getByRole('menuitem', { name: 'Continue with Neon' }).click();
  await expect(pane().locator('.chat-context-btn').first()).toHaveText('neon', { timeout: 15000 });
  await expect(pane().locator('.chat-input')).not.toHaveAttribute('placeholder', /Starting/);
  await pane().locator('.chat-input').fill('and now?');
  await pane().locator('.chat-input').press('Enter');
  await expect(pane().locator('.chat-perm')).toBeVisible({ timeout: 15000 });
  await win.screenshot({ path: path.join(SHOTS, 'custom-cli-chat.png') });

  // It is still there after the window loads again.
  await win.reload();
  await expect.poll(() => win.evaluate(() => typeof detectedAgents === 'function' && detectedAgents().some((a) => a.label === 'Neon')), { timeout: 15000 }).toBe(true); // eslint-disable-line no-undef
  await win.evaluate(() => openPrefs()); // eslint-disable-line no-undef
  await win.getByRole('button', { name: 'Remove Neon' }).click();
  await expect(win.locator('#pref-cli-visibility')).not.toContainText('Neon');
  expect(await win.evaluate(() => detectedAgents().map((a) => a.command))).not.toContain('neon'); // eslint-disable-line no-undef
});

test('what cannot be added says why, and one that cannot chat says how it opens', async () => {
  await add('neon; ls');
  await expect(status()).toContainText('without spaces');
  await add('not-there');
  await expect(status()).toContainText('cannot find not-there');
  await add('claude');
  await expect(status()).toContainText('already knows Claude Code');
  expect(await win.evaluate(async () => (await window.husk.config.set({ customClis: [{ command: 'evil' }] })).customClis)).toEqual([]);
  // One that stays open like an agent is added, for its own terminal screen.
  await add('steady');
  await expect(status()).toContainText('opens in its own terminal screen', { timeout: 40000 });
  // One that ends at once is asked about, and kept on a second Add.
  await add(path.join(bin, 'plainly'));
  await expect(status()).toContainText('ended as soon as it started', { timeout: 40000 });
  await expect(win.locator('#pref-cli-visibility')).not.toContainText('plainly');
  await win.click('#pref-cli-add-go');
  await expect(status()).toContainText('opens in its own terminal screen', { timeout: 40000 });
  await add(path.join(bin, 'plainly'));
  await expect(status()).toContainText('already added');
  expect(fs.readdirSync(path.join(home, '.config', 'husk')).filter((f) => f.startsWith('probe-'))).toEqual([]);
});
