'use strict';

// What someone meets first: a setup that says what Install will run, no
// changelog for a person with nothing to compare it to, a trust notice in
// plain words, an empty chat that offers a first move, a size control with a
// name, and a rail that does not open as a wall.

const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setWindowContentSize } = require('../helpers/electron-window');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'fake-claude-stream.js');

function makeHome(config) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-e2e-first-'));
  fs.mkdirSync(path.join(homeDir, '.config', 'husk'), { recursive: true });
  if (config) fs.writeFileSync(path.join(homeDir, '.config', 'husk', 'config.json'), JSON.stringify(config));
  const bin = path.join(homeDir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  // An npm that only records being called: nothing here may install anything.
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho "$@" >> "${path.join(homeDir, 'npm-calls.log')}"\n`);
  fs.chmodSync(path.join(bin, 'npm'), 0o755);
  return { homeDir, bin };
}

async function launch({ homeDir, bin }) {
  const app = await electron.launch({
    args: [path.join(REPO_ROOT, 'src', 'main.js'), '--no-sandbox'],
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1' },
    timeout: 30_000,
  });
  const win = await app.firstWindow({ timeout: 30_000 });
  await win.waitForLoadState('domcontentloaded');
  return { app, win };
}

const config = (homeDir) => JSON.parse(fs.readFileSync(path.join(homeDir, '.config', 'husk', 'config.json'), 'utf8'));

test('a first install: Install shows its command before running it, no changelog follows setup, and the tools start folded', async () => {
  const home = makeHome(null);
  const { app, win } = await launch(home);
  try {
    await expect(win.locator('#onboarding')).toBeVisible();
    // A new install opens light, with the indigo accent.
    await expect(win.locator('body')).toHaveAttribute('data-theme', 'light');
    await expect(win.locator('body')).toHaveAttribute('data-accent', 'indigo');
    await win.click('#ob-next');
    // An agent that is not installed offers Install. One click only says what
    // would run; nothing has been run.
    const first = win.locator('#ob-clis .cine-cli[data-state="missing"]', { has: win.locator('.cine-cli-btn', { hasText: /^Install$/ }) }).first();
    await expect(first).toBeVisible();
    const install = win.locator(`#ob-clis .cine-cli[data-cmd="${await first.getAttribute('data-cmd')}"] .cine-cli-btn`);
    await install.click();
    await expect(win.locator('#ob-log')).toContainText('npm install -g');
    await expect(install).toHaveText('Run it');
    expect(fs.existsSync(path.join(home.homeDir, 'npm-calls.log'))).toBe(false);

    await win.click('#ob-skip');
    await expect(win.locator('#onboarding')).toBeHidden();

    // No What's new for someone who has never seen what was old, and the
    // version counts as seen so it does not turn up on the next launch either.
    await expect(win.locator('#whatsnew')).toBeHidden();
    await expect(win.locator('body')).toHaveAttribute('data-theme', 'light');
    await expect(win.locator('body')).toHaveAttribute('data-accent', 'indigo');
    expect(config(home.homeDir).theme).toBe('light');
    expect(config(home.homeDir).accent).toBe('indigo');
    await win.screenshot({ path: path.join(REPO_ROOT, 'test-results', 'first-install-light.png') });
    await expect.poll(() => config(home.homeDir).lastSeenVersion).toBeTruthy();
    expect(fs.existsSync(path.join(home.homeDir, 'npm-calls.log'))).toBe(false);

    // The rail opens on the everyday pages; Tools is one heading until asked for.
    expect(config(home.homeDir).railToolsFolded).toBe(true);
    await expect(win.locator('#rail-tools')).toHaveClass(/is-folded/);
    // The chat page's sessions column keeps the rail as an icon strip, which ignores the fold.
    await win.evaluate(() => setPage('projects')); // eslint-disable-line no-undef
    await expect(win.locator('.rail-item[data-page="skills"]')).toBeHidden();
    await expect(win.locator('.rail-item[data-page="chat"]')).toBeVisible();
    await win.click('#rail-tools-fold');
    await expect(win.locator('.rail-item[data-page="skills"]')).toBeVisible();
    await expect(win.locator('#rail-tools-fold')).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => config(home.homeDir).railToolsFolded).toBe(false);
    // Folded again, the page you are on stays in sight.
    await win.evaluate(() => setPage('skills')); // eslint-disable-line no-undef
    await win.click('#rail-tools-fold');
    await expect(win.locator('.rail-item[data-page="skills"]')).toBeVisible();
    await expect(win.locator('.rail-item[data-page="mcp"]')).toBeHidden();
  } finally { await app.close(); }
});

test('an existing install keeps its rail, and the chat page explains itself', async () => {
  const home = makeHome({ firstRunDone: true, skipWelcome: true, agentCommand: 'claude', resumeLastOnLaunch: false, railExpanded: true });
  const { app, win } = await launch(home);
  try {
    await win.evaluate(() => { document.querySelectorAll('.modal, #whatsnew').forEach((m) => { m.hidden = true; }); });
    const pane = win.locator('.chat-pane.show');
    await expect(pane).toBeVisible();
    await win.waitForFunction(() => {
      const i = document.querySelector('.chat-pane.show .chat-input');
      return i && !/Starting/.test(i.placeholder);
    });

    // Nothing folded for someone who already knows where things are.
    await expect(win.locator('#rail-tools')).not.toHaveClass(/is-folded/);
    await expect(win.locator('.rail-item[data-page="skills"]')).toBeVisible();

    // The trust notice says what trusting does, and has more for whoever asks.
    await expect(win.locator('#trust-banner')).toBeVisible();
    await expect(win.locator('#trust-banner .trust-banner-text')).toContainText('Trust this folder to let the agent use the permissions you saved for it.');
    await expect(win.locator('#trust-banner-more')).toBeHidden();
    await win.click('#btn-trust-why');
    await expect(win.locator('#trust-banner-more')).toBeVisible();
    await expect(win.locator('#trust-banner-more')).toContainText('Only trust a folder whose contents you know');
    await expect(win.locator('#btn-trust-why')).toHaveAttribute('aria-expanded', 'true');

    // An empty chat offers four first moves; one click fills the composer and sends nothing.
    await expect(pane.locator('.chat-starter')).toHaveCount(4);
    await win.screenshot({ path: path.join(REPO_ROOT, 'test-results', 'first-impressions-chat.png') });
    await pane.locator('.chat-starter', { hasText: 'Explain this project' }).click();
    await expect(pane.locator('.chat-input')).toHaveValue(/^Read through this project/);
    await expect(pane.locator('.chat-item-user')).toHaveCount(0);
    await pane.locator('.chat-input').fill('');

    // The chips under the composer say what they are.
    await expect(pane.locator('.chat-composer-meta .chat-chip').first()).toHaveAttribute('title', 'Agent: claude');
    await expect(pane.locator('.chat-composer-meta .chat-composer-cwd')).toHaveAttribute('title', /^Folder: /);
    await expect(pane.locator('.chat-composer-meta .chat-model-btn')).toHaveAttribute('title', /^Model/);

    // Interface size has a name in Preferences, moves the real zoom, and is saved.
    const base = await win.evaluate(() => window.husk.ui.zoomBase);
    await win.evaluate(() => setPage('prefs')); // eslint-disable-line no-undef
    await win.click('.prefs-nav-item[data-prefs-section="appearance"]');
    await expect(win.locator('#pref-ui-size')).toHaveValue('0');
    await win.locator('#pref-ui-size').selectOption('2');
    expect(await win.evaluate(() => window.husk.ui.zoomGet())).toBe(base + 1);
    await expect(win.locator('#toast-stack')).toContainText('Interface size: 120% of default');
    await expect.poll(() => config(home.homeDir).uiZoom).toBe(base + 1);
    // The keys and the control are one setting.
    await win.evaluate(() => { reportZoom(window.husk.ui.zoomOut()); }); // eslint-disable-line no-undef
    await expect(win.locator('#pref-ui-size')).toHaveValue('1');
    await win.locator('#pref-ui-size').selectOption('0');
    await expect(win.locator('#toast-stack')).toContainText('Interface size: default');
    await expect.poll(() => config(home.homeDir).uiZoom).toBe(null);
    // The save button describes saving defaults.
    await win.click('.prefs-nav-item[data-prefs-section="connections"]');
    await expect(win.locator('#pref-save')).toHaveText('Save connection');

    // Workflows with no run yet: calls to action, no row of zeros and blanks.
    await win.evaluate(() => setPage('workflows')); // eslint-disable-line no-undef
    await expect(win.locator('#wfx-cta-build')).toBeVisible();
    await expect(win.locator('.wfx-hero-stats')).toBeHidden();
  } finally { await app.close(); }
});

test('a fix release brings no notes of its own, and shows those of the release it fixes', async () => {
  const home = makeHome({ firstRunDone: true, skipWelcome: true, welcomeVersion: 99, tourVersion: 99, lastSeenVersion: '9.9.9' });
  const { app, win } = await launch(home);
  try {
    await win.waitForFunction(() => typeof whatsNewSince === 'function');
    // eslint-disable-next-line no-undef
    const got = await win.evaluate(() => [['2.16.0', '2.16.1'], ['2.15.0', '2.16.1'], ['2.15.0', '2.16.0'], ['2.12.0', '2.13.1'], ['2.16.1', '42.11.18']].map(([seen, now]) => whatsNewSince(seen, now)));
    expect(got).toEqual(['', '2.16.0', '2.16.0', '2.13.0', '']);
    // Spelling is checked where a message is written and nowhere else.
    expect(await win.evaluate(() => [...document.querySelectorAll('textarea')].filter((el) => el.spellcheck).map((el) => el.id || el.className))).toEqual(expect.arrayContaining(['ce-prompt']));
    expect(await win.evaluate(() => [...document.querySelectorAll('textarea, input')].filter((el) => el.spellcheck && !['ce-prompt', 'chat-input'].includes(el.id || el.className)).length)).toBe(0);
  } finally { await app.close(); fs.rmSync(home.homeDir, { recursive: true, force: true }); }
});

test('a misspelled word is marked on every launch and after a reload', async () => {
  test.setTimeout(120_000);
  const home = makeHome({ firstRunDone: true, skipWelcome: true, welcomeVersion: 99, tourVersion: 99, lastSeenVersion: '9.9.9', agentCommand: 'claude' });
  const marked = async (app, win) => {
    const input = win.locator('.chat-pane.show .chat-input');
    await expect(input).not.toHaveAttribute('placeholder', /Starting/, { timeout: 15000 });
    await input.fill('');
    await input.click();
    await win.keyboard.type('helo wrld ', { delay: 30 });
    await app.evaluate(({ BrowserWindow, Menu }) => { Menu.prototype.popup = () => {}; BrowserWindow.getAllWindows()[0].webContents.on('context-menu', (_e, p) => { global.word = p.misspelledWord; }); });
    const box = await input.boundingBox();
    await expect.poll(async () => { await win.mouse.click(box.x + 30, box.y + 14, { button: 'right' }); await win.waitForTimeout(300); return app.evaluate(() => global.word); }, { timeout: 8000 }).toBe('helo');
  };
  try {
    for (let i = 0; i < 2; i++) {
      const { app, win } = await launch(home);
      try {
        await setWindowContentSize(app, 1300, 860);
        // The dictionary comes from the network the first time.
        const words = path.join(await app.evaluate(({ app: a }) => a.getPath('userData')), 'Dictionaries');
        for (let n = 0; n < 40 && !(fs.existsSync(words) && fs.readdirSync(words).some((f) => f.endsWith('.bdic'))); n++) await win.waitForTimeout(500);
        test.skip(!fs.existsSync(words) || !fs.readdirSync(words).length, 'needs the dictionary');
        await marked(app, win);
        if (i) { await win.reload(); await marked(app, win); }
      } finally { await app.close(); }
    }
  } finally { fs.rmSync(home.homeDir, { recursive: true, force: true }); }
});
