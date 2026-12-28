#!/usr/bin/env node
'use strict';

// Screenshot harness for the 2.16.0 What's New slides and the browser image in
// docs/images.
//
//   xvfb-run -s "-screen 0 3840x2400x24" node test/tools/wn-2160-shots.js [outDir]
//
// Uses the synthetic profile from docs-shots.js and the fixture that stands in
// for the CLI. A page in the browser panel is a view of its own that no window
// capture includes, so frames are taken from the virtual display.

const path = require('path');
const fs = require('fs');
const http = require('http');
const { execFileSync } = require('child_process');
const { _electron: electron } = require('playwright');
const { makeHome } = require('./docs-shots');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'src', 'renderer', 'assets'));
const DOCS = process.argv[2] ? OUT : path.join(ROOT, 'docs', 'images');
const FIXTURE = path.join(ROOT, 'test', 'e2e', 'fixtures', 'fake-claude-agents.js');
const SCALE = 2;
const WIDTH = 1600;
const HEIGHT = 980;

const GOODS = [['Stoneware mug', '$24', '#d6bfa3'], ['Pour over set', '$58', '#9fb4a5'], ['House blend 250g', '$16', '#c98f6b'], ['Linen towel', '$18', '#a9a6c4']];
const SHOP = `<!doctype html><meta charset="utf-8"><title>Northwind</title><style>
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,sans-serif;color:#1c1917;background:#faf9f7}
header{display:flex;align-items:center;gap:20px;padding:16px 28px;background:#fff;border-bottom:1px solid #e7e5e4}header b{font-size:17px}
nav{display:flex;gap:16px;color:#57534e;font-size:14px}button{font:inherit;padding:8px 14px;border:0;border-radius:8px;background:#1c1917;color:#fff}header button{margin-left:auto}
main{padding:36px 28px;max-width:960px;margin:auto}h1{font-size:34px;line-height:1.15;margin:0 0 8px}p{margin:0 0 24px;color:#57534e}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:16px}.card{background:#fff;border:1px solid #e7e5e4;border-radius:12px;overflow:hidden}
.pic{height:150px}.card div+div{padding:12px 14px}small{color:#78716c}
</style><header><b>Northwind</b><nav><span>Shop</span><span>Journal</span><span>About</span></nav><button>Cart (2)</button></header>
<main><h1>Goods for slow mornings</h1><p>Small batch ceramics and coffee, shipped weekly.</p><p><button>Shop the collection</button></p><div class="grid">
${GOODS.map(([name, price, ink]) => `<div class="card"><div class="pic" style="background:${ink}"></div><div>${name}<br><small>${price}</small></div></div>`).join('')}</div></main>`;

function configure(env) {
  const file = path.join(env.homeDir, '.config', 'husk', 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), agentCommand: 'claude', theme: 'light', accent: 'indigo', railExpanded: false, statusCollapsed: true }, null, 2));
  fs.mkdirSync(path.join(env.homeDir, 'tasks'));
  fs.writeFileSync(path.join(env.homeDir, 'feed.jsonl'), '');
  fs.writeFileSync(path.join(env.bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
}

function launch(env) {
  return electron.launch({
    args: [ROOT, '--no-sandbox', `--force-device-scale-factor=${SCALE}`],
    cwd: ROOT,
    env: {
      ...process.env, HOME: env.homeDir, USERPROFILE: env.homeDir, TZ: 'UTC', PATH: `${env.bin}:${process.env.PATH}`, ELECTRON_DISABLE_SANDBOX: '1', HUSK_E2E: '1', FAKE_PLAIN_ECHO: '1',
      FAKE_FEED: path.join(env.homeDir, 'feed.jsonl'), FAKE_AGENTS_FILE: path.join(env.homeDir, 'agents.json'), CAPTURE: path.join(env.homeDir, 'capture.jsonl'),
    },
    timeout: 40_000,
  });
}

// The window renders at its own baseline zoom, so it is sized in units of that zoom.
async function fit(app, win, width = WIDTH, height = HEIGHT) {
  for (let i = 0; i < 2; i++) {
    await app.evaluate(({ BrowserWindow }, s) => {
      const w = BrowserWindow.getAllWindows()[0];
      const z = w.webContents.getZoomFactor() || 1;
      w.unmaximize();
      w.setMenuBarVisibility(false);
      w.setBounds({ x: 0, y: 0, width: Math.round(s.w * z), height: Math.round(s.h * z) });
    }, { w: width, h: height });
    await win.waitForTimeout(700);
  }
  const size = await win.evaluate(() => innerWidth);
  if (Math.abs(size - width) > 40) throw new Error(`the window is ${size} px wide, expected about ${width}; use a 3840x2400 virtual display`);
}

// selector: what to crop to, or the whole window.
async function capture(win, file, selector = 'body', pad = 0) {
  await win.waitForTimeout(700);
  const r = await win.evaluate(({ sel, p }) => {
    const b = document.querySelector(sel).getBoundingClientRect();
    const k = devicePixelRatio;
    const [x, y] = [Math.max(0, b.left - p), Math.max(0, b.top - p)];
    return [Math.min(innerWidth, b.right + p) - x, Math.min(innerHeight, b.bottom + p) - y, x, y].map((v) => Math.round(v * k));
  }, { sel: selector, p: pad });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('import', ['-window', 'root', '-crop', `${r[0]}x${r[1]}+${r[2]}+${r[3]}`, '+repage', file]);
  console.log(`  ${path.relative(ROOT, file)}`);
}
const slide = (name) => path.join(OUT, `wn-2160-${name}.webp`);

const tell = (win, events) => win.evaluate((list) => { const { chat } = TABS.get(activeTabId); for (const e of list) chat.apply(e); chat.flush(); }, events);
const turn = (text, tools, reply) => [
  { type: 'user', text }, { type: 'turn_start' },
  ...tools.map(([title, detail], i) => ({ type: 'tool', id: `${title}-${i}`, title, detail, kind: 'edit', status: 'done', output: 'ok' })),
  { type: 'text_final', text: reply }, { type: 'turn_end', stopReason: 'end_turn', durationMs: 48000 },
];

// Three agents at work, the way the CLI announces them, with what one of them did on disk.
async function work(env, win) {
  const argv = fs.readFileSync(path.join(env.homeDir, 'capture.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv).filter((a) => a && a.includes('--session-id')).pop();
  const sessionId = argv[argv.indexOf('--session-id') + 1];
  const folder = path.join(env.homeDir, '.claude', 'projects', env.demo.replace(/[^a-zA-Z0-9]/g, '-'));
  const own = path.join(folder, sessionId, 'subagents');
  fs.mkdirSync(own, { recursive: true });
  const at = (s) => new Date(Date.now() - 95_000 + s * 1000).toISOString();
  fs.writeFileSync(path.join(folder, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', uuid: 'u1', timestamp: at(0), message: { role: 'user', content: 'Get the shop page ready to ship' } }) + '\n');
  const steps = [
    ['Read', { file_path: 'src/shop.js' }], ['Grep', { pattern: 'alt=', path: 'src' }], ['Edit', { file_path: 'src/shop.js', old_string: '<img src={item.src}>', new_string: '<img src={item.src} alt={item.name}>' }],
    ['Bash', { command: 'npm run lint -- src/shop.js' }], ['Read', { file_path: 'src/checkout.js' }],
  ];
  const lines = [{ type: 'user', isSidechain: true, uuid: 's0', timestamp: at(1), message: { role: 'user', content: 'Check the shop page for accessibility problems and fix what is safe to fix.' } }];
  steps.forEach(([name, input], i) => {
    lines.push({ type: 'assistant', isSidechain: true, uuid: `a${i}`, timestamp: at(8 + i * 14), message: { role: 'assistant', model: 'sonnet', content: [...(i === 2 ? [{ type: 'text', text: 'Product pictures have no description. Adding the product name to each.' }] : []), { type: 'tool_use', id: `t${i}`, name, input }] } });
    if (i < steps.length - 1) lines.push({ type: 'user', isSidechain: true, uuid: `r${i}`, timestamp: at(14 + i * 14), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }] } });
  });
  fs.writeFileSync(path.join(own, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'QA Tester', description: 'Check the page for accessibility', toolUseId: 'call-a1' }));
  fs.writeFileSync(path.join(own, 'agent-a1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(env.homeDir, 'agents.json'), JSON.stringify([{ kind: 'interactive', sessionId, cwd: env.demo, pid: process.pid, name: 'Get the shop page ready to ship', status: 'busy', startedAt: Date.now() }]));

  const output = path.join(env.homeDir, 'tasks', 'b1.output');
  const say = (...events) => fs.appendFileSync(path.join(env.homeDir, 'feed.jsonl'), events.map((e) => JSON.stringify(e) + '\n').join(''));
  const task = (subtype, id, extra) => ({ type: 'system', subtype, task_id: id, ...extra });
  const job = (id, description, type) => task('task_started', id, { description, task_type: type, is_backgrounded: true, tool_use_id: `call-${id}` });
  fs.writeFileSync(output, 'ok 1 cart keeps its items after a reload\nok 2 checkout retries once on a timeout\nok 3 prices show the currency of the shop\n');
  say(job('a1', 'Check the page for accessibility', 'local_agent'), job('a2', 'Write the product descriptions', 'local_agent'),
    { type: 'assistant', message: { model: 'claude-test', content: [{ type: 'tool_use', id: 'call-b1', name: 'Bash', input: { command: 'npm test -- --watch', run_in_background: true } }] } },
    job('b1', 'Run the tests on every change', 'local_bash'),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-b1', content: `Command running in background with ID: b1. Output is being written to: ${output}. You will be notified when it completes.` }] } },
    task('task_progress', 'a1', { description: 'Reading src/checkout.js', last_tool_name: 'Read', usage: { tool_uses: 5, total_tokens: 18400, duration_ms: 1 } }),
    task('task_progress', 'a2', { description: 'Writing content/mugs.md', last_tool_name: 'Write', usage: { tool_uses: 9, total_tokens: 31200, duration_ms: 1 } }));
  await win.locator('.chat-pane.show .chat-jobs-head').waitFor({ timeout: 10_000 });
}

async function main() {
  const env = makeHome();
  configure(env);
  const site = http.createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(SHOP); });
  await new Promise((r) => { site.listen(5173, '127.0.0.1', r); });
  let app;
  try {
    app = await launch(env);
    const win = await app.firstWindow({ timeout: 30_000 });
    await win.waitForLoadState('domcontentloaded');
    await win.evaluate(() => window.husk.ui.zoomSet(0));
    await win.evaluate(() => document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; }));
    await win.waitForFunction(() => { const i = document.querySelector('.chat-pane.show .chat-input'); return i && !/Starting/.test(i.placeholder); }, null, { timeout: 30_000 });
    await fit(app, win);
    await win.evaluate(() => { document.getElementById('trust-banner').hidden = true; });
    const pane = win.locator('.chat-pane.show');
    const canvas = win.locator('#chat-canvas');
    await tell(win, [{ type: 'session', model: 'sonnet' }]);
    await fit(app, win, 1440, 900);

    await tell(win, turn('Build a landing page for a small ceramics shop and show it to me', [['Write', 'src/shop.js'], ['Write', 'src/shop.css']],
      'The page is up beside this chat. It has a short introduction, four products and a cart in the header.\n\nPoint at anything you want changed.'));
    await win.locator('#btn-preview').click();
    await canvas.locator('.pv-input').fill('localhost:5173');
    await canvas.locator('.pv-input').press('Enter');
    await win.waitForTimeout(1500);
    await capture(win, slide('browser'));
    execFileSync('convert', [slide('browser'), '-resize', '1760x', path.join(DOCS, 'husk-browser.png')]);
    console.log('  husk-browser.png');

    await canvas.getByRole('button', { name: 'Point something out to the agent' }).click();
    const ink = canvas.locator('.pv-ink');
    await ink.waitFor();
    const box = await ink.boundingBox();
    const [, button] = await win.evaluate(async () => { const m = await window.husk.preview.survey(activeTabId); return m.elements.filter((e) => e.tag === 'button').map((e) => e.box || e.rect || e); });
    const [bx, by] = [button.x ?? button.left, button.y ?? button.top];
    await win.mouse.move(box.x + bx + 40, box.y + by + 15);
    await win.mouse.click(box.x + bx + 40, box.y + by + 15);
    await canvas.locator('.pv-note-text').fill('Make this one stand out more');
    await capture(win, slide('mark'), '#chat-canvas');
    await win.keyboard.press('Escape');
    await win.locator('#btn-preview').click();
    await fit(app, win);

    await win.evaluate(() => { TABS.get(activeTabId).chat.focus(); });
    await pane.locator('.chat-input').fill('Get the shop page ready to ship');
    await pane.locator('.chat-input').press('Enter');
    await win.waitForTimeout(800);
    await work(env, win);
    await tell(win, [{ type: 'session', model: 'sonnet' }]);
    await tell(win, turn('Get the shop page ready to ship', [], 'Two agents and the tests are running. I will put it together when they are done.'));
    await pane.locator('.chat-jobs-head').click();
    await pane.locator('.chat-job', { hasText: 'Run the tests' }).getByRole('button', { name: /^Output/ }).click();
    await fit(app, win, WIDTH, 760);
    await capture(win, slide('jobs'), '.chat-main');
    await fit(app, win);

    await pane.locator('.chat-job', { hasText: 'accessibility' }).getByRole('button', { name: /^Open/ }).click();
    await win.locator('#am-run').waitFor({ timeout: 10_000 });
    await win.waitForTimeout(1500);
    await capture(win, slide('agent'), '#am-run');
  } finally {
    if (app) await Promise.race([app.close(), new Promise((resolve) => { setTimeout(resolve, 8000); })]);
    site.close();
    fs.rmSync(env.homeDir, { recursive: true, force: true });
    fs.rmSync(env.bin, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
