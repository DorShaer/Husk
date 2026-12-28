'use strict';

const { test, expect, _electron: electron } = require('@playwright/test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CODEX_ID = '01a1d208-8467-7c32-8e5a-27d5e8d10b11';

function launch() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-e2e-hidecli-'));
  const cfgDir = path.join(homeDir, '.config', 'husk');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  const binDir = path.join(homeDir, 'bin');
  fs.mkdirSync(binDir);
  for (const name of ['codex', 'gemini']) fs.writeFileSync(path.join(binDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const dir = path.join(homeDir, '.codex', 'sessions', '2026', '11', '20');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-2026-11-20T09-00-00-${CODEX_ID}.jsonl`), [
    { type: 'session_meta', payload: { id: CODEX_ID, cwd: REPO_ROOT, timestamp: '2026-11-20T09:00:00Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Personal side project' }] } },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n');
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({
    firstRunDone: true, skipWelcome: true, lastSeenVersion: require('../../package.json').version,
    welcomeVersion: 99, tourVersion: 99, agentCommand: 'gemini', theme: 'light', accent: 'indigo',
  }, null, 2));
  return electron.launch({
    args: [path.join(REPO_ROOT, 'src', 'main.js'), '--no-sandbox'],
    cwd: REPO_ROOT,
    env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, HOME: homeDir, USERPROFILE: homeDir, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1' },
    timeout: 30_000,
  });
}

const listsCodex = (win) => win.evaluate(async (id) => (await window.husk.sessions.list({})).sessions.some((s) => s.id === id), CODEX_ID);

test('a CLI hidden in Preferences leaves the session list and every CLI menu', async () => {
  const app = await launch();
  const home = await app.evaluate(() => process.env.HOME);
  try {
    const win = await app.firstWindow();
    await win.waitForFunction(() => typeof cfg !== 'undefined' && cfg && document.querySelector('#pref-cli-visibility'));
    await expect.poll(() => listsCodex(win)).toBe(true);
    await win.evaluate(() => { document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }); openPrefs(); });

    const codex = win.locator('#pref-cli-visibility input[data-cli="codex"]');
    await expect(codex).toBeChecked();
    // The default chat CLI stays visible.
    await expect(win.locator('#pref-cli-visibility input[data-cli="gemini"]')).toBeDisabled();

    await codex.uncheck();
    await expect.poll(() => win.evaluate(async () => (await window.husk.config.get()).hiddenClis)).toEqual(['codex']);
    expect(await listsCodex(win)).toBe(false);
    expect(await win.evaluate(() => detectedAgents().map((a) => a.command))).not.toContain('codex'); // eslint-disable-line no-undef
    await expect(win.locator('#pref-default-cli option[value="codex"]')).toHaveCount(0);

    await codex.check();
    await expect.poll(() => win.evaluate(async () => (await window.husk.config.get()).hiddenClis)).toEqual([]);
    expect(await listsCodex(win)).toBe(true);
    expect(await win.evaluate(() => detectedAgents().map((a) => a.command))).toContain('codex'); // eslint-disable-line no-undef
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
