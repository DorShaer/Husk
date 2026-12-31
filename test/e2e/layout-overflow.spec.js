'use strict';

// On a narrow chat the rail stays reachable and the status panel folds.
// The rail's middle section scrolls; the status body scales its content to fit,
// so every section stays on screen and nothing is clipped.
//
// The fit tracks window height only, so the status panel's painted content
// grows with every zoom step.

const { test, expect, _electron: electron } = require('@playwright/test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { setWindowContentSize } = require('../helpers/electron-window');
const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('short window keeps the rail bottom visible and folds the status panel', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-e2e-'));
  fs.mkdirSync(path.join(homeDir, '.config', 'husk'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  // firstRunDone carries boot() past the welcome wizard, which needs an agent
  // CLI that CI runners do not have.
  fs.writeFileSync(path.join(homeDir, '.config', 'husk', 'config.json'), JSON.stringify({ firstRunDone: true, statusCollapsed: false }));
  const app = await electron.launch({
    args: [path.join(REPO_ROOT, 'src', 'main.js'), '--no-sandbox'],
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1' },
    timeout: 30_000,
  });
  const win = await app.firstWindow({ timeout: 30_000 });
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => { document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }); });
  await setWindowContentSize(app, 2200, 900);

  // The status panel fills in over IPC after boot, so wait for its sections to
  // exist before shrinking the window around them.
  await win.waitForFunction(() => {
    const box = document.getElementById('sp-content');
    return !!box && box.children.length > 0 && box.scrollHeight > 0;
  }, null, { timeout: 15_000 });

  await setWindowContentSize(app, 1100, 620);

  await expect(win.locator('#status-panel')).toBeHidden();
  const info = await win.evaluate(() => ({
    bottom: document.querySelector('#btn-open-prefs').getBoundingClientRect().bottom,
    height: window.innerHeight,
    preference: document.body.dataset.status,
  }));
  expect(info.bottom).toBeLessThanOrEqual(info.height + 1);
  expect(info.preference).toBe('expanded');
  await setWindowContentSize(app, 1920, 900);
  await expect(win.locator('#status-panel')).toBeVisible();

  await app.close();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

test('zooming in enlarges the status panel content', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-e2e-'));
  fs.mkdirSync(path.join(homeDir, '.config', 'husk'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.config', 'husk', 'config.json'), JSON.stringify({ firstRunDone: true, statusCollapsed: false }));
  const app = await electron.launch({
    args: [path.join(REPO_ROOT, 'src', 'main.js'), '--no-sandbox'],
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1' },
    timeout: 30_000,
  });
  const win = await app.firstWindow({ timeout: 30_000 });
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => { document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }); });
  await setWindowContentSize(app, 2200, 900);
  await win.waitForFunction(() => {
    const box = document.getElementById('sp-content');
    return !!box && box.children.length > 0 && box.scrollHeight > 0;
  }, null, { timeout: 15_000 });

  // devicePixelRatio carries the zoom, so multiplying the CSS height by it
  // gives the size on screen.
  const paintedHeight = () => win.evaluate(() => {
    return document.querySelector('#sp-content .sp-top').getBoundingClientRect().height * window.devicePixelRatio;
  });

  const painted = [await paintedHeight()];
  for (let step = 0; step < 4; step++) {
    await win.evaluate(() => window.husk.ui.zoomIn());
    await win.waitForTimeout(400);
    painted.push(await paintedHeight());
  }

  // Every step paints strictly larger than the one before it.
  for (let i = 1; i < painted.length; i++) {
    expect(painted[i], `zoom step ${i} must paint larger than step ${i - 1}: ${JSON.stringify(painted)}`)
      .toBeGreaterThan(painted[i - 1]);
  }

  await app.close();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

test('the status cards keep both edges at any height', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-e2e-'));
  fs.mkdirSync(path.join(homeDir, '.config', 'husk'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.config', 'husk', 'config.json'), JSON.stringify({ firstRunDone: true, statusCollapsed: false }));
  const app = await electron.launch({
    args: [path.join(REPO_ROOT, 'src', 'main.js'), '--no-sandbox'],
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1' },
    timeout: 30_000,
  });
  const win = await app.firstWindow({ timeout: 30_000 });
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => { document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }); });
  await setWindowContentSize(app, 2200, 900);
  await win.waitForFunction(() => {
    const box = document.getElementById('sp-content');
    return !!box && box.children.length > 0 && box.scrollHeight > 0;
  }, null, { timeout: 15_000 });

  // The gutter either side of a row, measured against the scrolling box.
  const gaps = () => win.evaluate(() => {
    const box = document.getElementById('sp-content');
    const row = box.querySelector('section');
    if (!row) return null;
    const b = box.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    return { left: Math.round(r.left - b.left), right: Math.round(b.left + box.clientWidth - r.right) };
  });

  // Two window heights, both inside the smallest screen this runs on. The rows
  // reach the same two edges at either height.
  await setWindowContentSize(app, 1920, 760);
  await win.waitForTimeout(700);
  const tall = await gaps();
  expect(Math.abs(tall.left - tall.right), JSON.stringify(tall)).toBeLessThanOrEqual(1);

  // Short enough to scroll.
  await setWindowContentSize(app, 1920, 520);
  await win.waitForTimeout(900);
  const short = await gaps();
  expect(Math.abs(short.left - short.right), JSON.stringify(short)).toBeLessThanOrEqual(1);
  expect(Math.abs(short.left - tall.left), JSON.stringify({ tall, short })).toBeLessThanOrEqual(1);

  await app.close();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

test('a long branch name stays inside its card', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-branch-layout-'));
  fs.mkdirSync(path.join(home, '.config/husk'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config/husk/config.json'), JSON.stringify({ firstRunDone: true, skipWelcome: true, welcomeVersion: 99, tourVersion: 99, lastSeenVersion: require('../../package.json').version, statusCollapsed: false, theme: 'light', agentCommand: 'true' }));
  const app = await electron.launch({ args: [path.join(REPO_ROOT, 'src/main.js'), '--no-sandbox'], cwd: REPO_ROOT, env: { ...process.env, HOME: home, USERPROFILE: home, HUSK_E2E: '1', ELECTRON_DISABLE_SANDBOX: '1', TZ: 'UTC' } });
  try {
    const win = await app.firstWindow();
    await win.waitForFunction(() => typeof cfg !== 'undefined' && cfg);
    await setWindowContentSize(app, 1440, 900);
    const branch = 'integration/product-complete-with-a-very-long-descriptive-branch-name';
    await win.waitForFunction(() => !!document.querySelector('#sp-content .sp-top'));
    const stats = { agent: 'codex', agentVersion: '1.0.0', huskVer: require('../../package.json').version, location: { city: 'Demo workspace' }, workspace: { name: 'demo-app', cwd: '/tmp/demo-app', git: { isRepo: true, branch, ahead: 3, behind: 2, dirty: 4 } } };
    await app.evaluate(({ ipcMain }, stats) => {
      ipcMain.removeHandler('stats:get');
      ipcMain.handle('stats:get', () => stats);
    }, stats);
    const row = win.locator('#sp-content button.sp-name');
    const name = row;
    // A read of the real figures that began before the swap may land after it.
    await expect(async () => {
      await win.evaluate(async () => {
        document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; });
        lastStats = await window.husk.stats.get();
        await refreshStatusline();
      });
      await expect(name).toHaveAttribute('title', `Copy ${branch}`, { timeout: 500 });
    }).toPass({ timeout: 15000 });
    await expect(win.locator('#status-panel')).toBeVisible();
    // Two lines of it at most, inside its card, and the whole of it on hover.
    await expect(row).toHaveAttribute('title', `Copy ${branch}`);
    const bounds = await name.evaluate((el) => {
      const [text, card] = [el, el.closest('section')].map((n) => n.getBoundingClientRect());
      return { contained: text.right <= card.right && text.left >= card.left, sideways: document.querySelector('#sp-content').scrollWidth > document.querySelector('#sp-content').clientWidth };
    });
    expect(bounds).toEqual({ contained: true, sideways: false });
    await name.hover();
    await win.waitForTimeout(200);
    const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].capturePage()).toPNG().toString('base64'));
    fs.mkdirSync('/tmp/husk-node-branch-fixes', { recursive: true });
    fs.writeFileSync('/tmp/husk-node-branch-fixes/long-branch.png', Buffer.from(png, 'base64'));
  } finally { await app.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('the side panel tells the limits, the branch, what needs a hand and what there is to work with', async () => {
  const { execFileSync } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-panel-'));
  const [work, far] = [path.join(home, 'work'), path.join(home, 'far.git')];
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@b' };
  const git = (args, date) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: { ...env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } }).trim();
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(home, '.config/husk'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude/skills/alpha'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/skills/alpha/SKILL.md'), '---\nname: alpha\ndescription: a\n---\n');
  git(['init', '-q', '--bare', '-b', 'main', far]);
  git(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(work, 'a.txt'), '1\n');
  git(['add', '-A']); git(['commit', '-qm', 'first']); git(['remote', 'add', 'origin', far]); git(['push', '-qu', 'origin', 'main']);
  git(['switch', '-qc', 'fix/a<b>']);
  const old = new Date(Date.now() - 3 * 864e5 - 6e4).toISOString();
  for (const n of ['two', 'three']) { fs.writeFileSync(path.join(work, 'a.txt'), `${n}\n`); git(['commit', '-qam', `<i>${n}</i>`], old); }
  fs.writeFileSync(path.join(work, 'a.txt'), 'four\nfive\n');
  fs.writeFileSync(path.join(home, '.config/husk/config.json'), JSON.stringify({ firstRunDone: true, skipWelcome: true, statusCollapsed: false, agentCwd: work }));
  const app = await electron.launch({ args: [path.join(REPO_ROOT, 'src/main.js'), '--no-sandbox'], cwd: REPO_ROOT, env: { ...process.env, HOME: home, USERPROFILE: home, HUSK_E2E: '1', ELECTRON_DISABLE_SANDBOX: '1' } });
  try {
    const win = await app.firstWindow();
    await win.waitForFunction(() => typeof cfg !== 'undefined' && cfg && typeof refreshStatusline === 'function');
    await setWindowContentSize(app, 1920, 1000);
    await win.evaluate(() => document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }));
    const show = (pct) => app.evaluate(({ ipcMain }, [pct, cwd]) => {
      const at = (min) => new Date(Date.now() + min * 60000).toISOString();
      ipcMain.removeHandler('stats:get');
      ipcMain.handle('stats:get', () => ({ agent: 'claude', agentIsClaude: true, agentVersion: '2.1.0', huskVer: '1', skills: 1, workflows: 0, hooks: 1, hookNames: ['Guard'], hooksApplicable: true, mcp: { supported: true, enabled: 1, count: 10 },
        workspace: { name: 'demo', cwd, git: { isRepo: true, branch: 'fix/a<b>', upstream: '', ahead: 0, behind: 0, dirty: 1 } },
        usage: { cache_present: true, h5_pct: pct, h5_reset: at(78), week_pct: 37, week_reset: at(568) } }));
    }, [pct, work]);
    const panel = win.locator('#sp-content');
    const settle = (text) => expect(async () => {
      await win.evaluate(async () => { lastStats = await window.husk.stats.get(); await refreshStatusline(); });
      await expect(panel.locator('.sp-hero')).toContainText(text, { timeout: 500 });
    }).toPass({ timeout: 15000 });

    await show(34);
    await settle('You have used 37%');
    await expect(panel.locator('.sp-hero p')).toHaveText('of your weekly limit. Both last until they reset');
    await panel.locator('.sp-duo').click();
    await expect(panel.locator('.sp-leg small').first()).toContainText(/Resets (at|on) /);
    await expect(panel.locator('.sp-duo')).toBeFocused();
    await show(92);
    await settle('5-hour limit runs out in');
    await expect(panel.locator('.sp-hero')).toHaveClass(/is-hot/);

    // The branch: a dot a commit, its words as words, and its SHA to copy.
    await expect(panel.locator('.sp-name b')).toHaveText('a<b>');
    await expect(panel.locator('.sp-commit > span')).toHaveText('2 commits ahead of main');
    await expect(panel.locator('.sp-dot')).toHaveCount(2);
    await panel.locator('.sp-hit').first().hover();
    await expect(panel.locator('.sp-commit > span')).toHaveText('<i>two</i>');
    await expect(panel.locator('.sp-commit .sp-sha')).toHaveAttribute('data-sha', git(['rev-parse', 'HEAD~1']));
    await panel.locator('.sp-more').click();
    await expect(panel.locator('.sp-files button')).toHaveText('a.txt+2-1');
    await panel.locator('.sp-files button').click();
    await expect(win.locator('#chat-canvas .cc-tab.is-on')).toHaveText(/Changes/);
    await win.evaluate(() => window.ChatCanvas.shut());

    // Pushing asks first, and the ask goes once it is done.
    const ask = panel.locator('.sp-ask', { hasText: '2 commits not pushed for 3 days' });
    await ask.click();
    await win.locator('#confirm-cancel').click();
    expect(git(['ls-remote', '--heads', far])).not.toContain('fix/');
    // Like every change to a repository, only from a folder that is a project.
    await ask.click();
    await win.locator('#confirm-ok').click();
    await expect(win.getByText('Add this folder under Projects to push from here.')).toBeVisible();
    expect(git(['ls-remote', '--heads', far])).not.toContain('fix/');
    expect((await win.evaluate((dir) => window.husk.projects.create({ name: 'demo', path: dir }), work)).ok).toBe(true);
    await ask.click();
    await win.locator('#confirm-ok').click();
    await expect(ask).toHaveCount(0);
    expect(git(['ls-remote', '--heads', far])).toContain('fix/a<b>');

    // Each tile opens its own list in place.
    await panel.locator('[data-act="tile-skills"]').click();
    await expect(panel.locator('.sp-tags button', { hasText: 'alpha' })).toBeVisible();
    await panel.locator('.sp-find').fill('zzz');
    await expect(panel.locator('.sp-pick')).toHaveText('No skill by that name');
    await expect(panel.locator('.sp-find')).toBeFocused();
    await panel.locator('[data-act="tile-hooks"]').click();
    await expect(panel.locator('.sp-tags button')).toHaveText('Guard');
    await panel.locator('[data-act="tile-hooks"]').click();
    await expect(panel.locator('.sp-kit')).toHaveCount(0);
  } finally { await app.close(); fs.rmSync(home, { recursive: true, force: true }); }
});
