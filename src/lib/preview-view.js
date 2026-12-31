'use strict';

const { localUrl } = require('./preview-url');
const { createDriver } = require('./page-driver');
const page = require('./page-scripts');

const KEEP = 4;
const WORLD = 1200;
const NOTES = 30;
const RADIUS = 9;
const CHARS = { Enter: '\r', Tab: '\t', Space: ' ' };
const HIDDEN_SIZE = { x: 0, y: 0, width: 1100, height: 750 };
const ANSWER_MS = 8000;
const STUCK = 'The page is not answering. It may be stuck in a loop or showing a message of its own. Reload it, or ask the user to look at it.';
const NO_DOWNLOADS = 'Downloads are off in this panel. Open the page in your own browser to save files.';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const timed = (work, ms) => { let timer; return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(STUCK)), ms); })]).finally(() => clearTimeout(timer)); };

// Pages served from this machine, shown beside a chat. Each is a native view with
// its own throwaway session, no bridge into Husk, and no way off this machine's
// addresses. emit(key, { type: 'state' | 'error' | 'failed' | 'link', ... });
// paused(key) says whether the user has stopped the agent there, typed(key) that
// they are typing on the page.
function createPreviewViews({ WebContentsView, getWindow, emit, paused = () => false, typed = () => {}, color, name = () => '' }) {
  const views = new Map(); // key -> { view, asked, errors, failed, driver }
  const embeds = new Map(); // key -> the outside sites its pages may show inside them

  function state(key) {
    const entry = views.get(key);
    if (!entry) return;
    const wc = entry.view.webContents;
    emit(key, { type: 'state', url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), back: wc.navigationHistory.canGoBack(), forward: wc.navigationHistory.canGoForward() });
  }

  const run = (entry, code, ms = ANSWER_MS) => timed(entry.view.webContents.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]), ms);

  // Whether the page answers at all, also while it is still loading.
  const alive = async (entry, ms) => { const wc = entry.view.webContents; return !wc.getURL() || wc.isCrashed() || timed((async () => wc.mainFrame.executeJavaScript('1'))(), ms).then(() => true, (err) => err.message !== STUCK); };
  // Ends the process of a page that is stuck, and waits until it is gone. Asked
  // again meanwhile, it is the same end.
  function unstick(entry) {
    if (!entry.unsticking) entry.unsticking = endStuck(entry).finally(() => { entry.unsticking = null; });
    return entry.unsticking;
  }
  async function endStuck(entry) {
    const wc = entry.view.webContents;
    if (await alive(entry, 1200) || wc.isDestroyed()) return false;
    // 0 when it has no process any more.
    const pid = wc.getOSProcessId();
    if (wc.isCrashed() || !(pid > 1) || pid === process.pid) return true;
    entry.ending = true;
    const gone = new Promise((resolve) => { wc.once('render-process-gone', resolve); });
    // Killed, since a crash can take long to write its dump.
    try { process.kill(pid, 'SIGKILL'); } catch (_) { wc.forcefullyCrashRenderer(); }
    await Promise.race([gone, wait(15000)]);
    return true;
  }
  // Goes somewhere else. A page that is stuck would never let go by itself.
  async function leave(entry, go) {
    Object.assign(entry, { wanted: go, wantedAt: Date.now(), stayed: false });
    await unstick(entry);
    return entry.view.webContents.isDestroyed() ? undefined : go();
  }

  // The view as the driver uses it.
  function hands(key, entry) {
    const wc = entry.view.webContents;
    const mouse = (type, x, y, more) => wc.sendInputEvent({ type, x, y, ...more });
    // An agent's own input stops the moment the user pauses it.
    const mine = (run) => async (...args) => { if (paused(key)) throw new Error('The user has paused you on this page. You can still look. Ask them before trying again.'); return run(...args); };
    return {
      moves: () => entry.moves,
      run: (code) => run(entry, code),
      async settled() {
        for (let i = 0; wc.isLoading() && i < 50; i++) await wait(100);
        if (!await alive(entry, ANSWER_MS)) throw new Error(STUCK);
      },
      async picture() {
        const image = await timed(wc.capturePage(undefined, { stayHidden: true }), ANSWER_MS).catch((err) => { if (err.message === STUCK) throw err; return null; });
        if (!image || image.isEmpty()) return '';
        return (image.getSize().width > 1200 ? image.resize({ width: 1200 }) : image).toJPEG(80).toString('base64');
      },
      size: () => entry.view.getBounds(),
      click: mine((x, y) => { entry.clickedAt = Date.now(); mouse('mouseMove', x, y); for (const type of ['mouseDown', 'mouseUp']) mouse(type, x, y, { button: 'left', clickCount: 1 }); }),
      wheel: mine((x, y, dy) => mouse('mouseWheel', x, y, { deltaX: 0, deltaY: -dy, canScroll: true })),
      key: mine((name) => {
        const keyCode = name.replace(/^Arrow/, '');
        entry.pressing = true;
        wc.sendInputEvent({ type: 'keyDown', keyCode });
        if (CHARS[name]) wc.sendInputEvent({ type: 'char', keyCode: CHARS[name] });
        wc.sendInputEvent({ type: 'keyUp', keyCode });
        entry.pressing = false;
      }),
      selectAll: mine(() => wc.selectAll()),
      insert: mine((text) => wc.insertText(text)),
      clear: mine(() => wc.delete()),
      choose: mine((code) => run(entry, code)),
      async go(action) {
        await mine(() => go(key, action))();
        if (entry.stayed) throw new Error('The page has unsaved changes, so it stayed open. The user can leave it from the panel.');
      },
    };
  }

  function create(key) {
    const view = new WebContentsView({ webPreferences: { partition: `preview-${key}-${Date.now()}`, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const entry = { view, asked: '', errors: [], failed: [], moves: 0, wanted: null, wantedAt: 0, stayed: false, leaving: false, ending: false, pressing: false, clickedAt: 0 };
    const wc = view.webContents;
    entry.driver = createDriver(hands(key, entry), { tell: (text) => emit(key, { type: 'agent', text }), color, name: () => name(key) });
    view.setBackgroundColor('#ffffff');
    wc.session.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
    wc.session.setPermissionCheckHandler(() => false);
    wc.session.on('will-download', (event) => { event.preventDefault(); emit(key, { type: 'info', text: NO_DOWNLOADS }); });
    // A server on this machine may sign for itself.
    wc.session.setCertificateVerifyProc((request, answer) => answer(localUrl(`https://${request.hostname}/`) ? 0 : -3));
    // A website shown inside a page runs here like the page does, so it waits for a yes.
    wc.session.webRequest.onBeforeRequest((d, answer) => {
      const outside = d.resourceType === 'subFrame' && /^https?:/i.test(d.url) && !localUrl(d.url) ? new URL(d.url).host : '';
      const cancel = !!outside && !(embeds.get(key) || new Set()).has(outside);
      if (cancel) emit(key, { type: 'embed', host: outside });
      answer({ cancel });
    });
    const guard = (event) => {
      if (localUrl(event.url)) return;
      event.preventDefault();
      if (event.isMainFrame !== false) emit(key, { type: 'link', url: event.url });
    };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', (event) => { if (event.isMainFrame) guard(event); });
    wc.setWindowOpenHandler(({ url }) => {
      if (localUrl(url)) wc.loadURL(url).catch(() => {});
      else emit(key, { type: 'link', url });
      return { action: 'deny' };
    });
    wc.on('did-start-navigation', (event) => { if (event.isMainFrame && !event.isSameDocument) { entry.errors = []; entry.failed = []; emit(key, { type: 'reset' }); } });
    wc.on('did-navigate', () => { Object.assign(entry, { moves: entry.moves + 1, leaving: false, stayed: false, wanted: null }); });
    // A page with unsaved changes is left only on the user's word.
    wc.on('will-prevent-unload', (event) => {
      if (entry.leaving) { event.preventDefault(); return; }
      if (Date.now() - entry.wantedAt > 3000) entry.wanted = null;
      entry.stayed = true;
      emit(key, { type: 'unsaved' });
    });
    wc.on('dom-ready', () => { run(entry, page.watch()).catch(() => {}); });
    const failed = (d, why) => { if (d.webContentsId === wc.id) entry.failed = entry.failed.concat(`${d.method} ${d.url.slice(0, 200)} ${why}`).slice(-NOTES); };
    wc.session.webRequest.onCompleted((d) => { if (d.statusCode >= 400) failed(d, d.statusCode); });
    wc.session.webRequest.onErrorOccurred((d) => { if (d.error !== 'net::ERR_ABORTED') failed(d, d.error); });
    for (const name of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(name, () => state(key));
    wc.on('console-message', (event) => {
      if ((event.level !== 'error' && event.level !== 'warning') || /Electron Security Warning/.test(event.message)) return;
      entry.errors = entry.errors.concat(`${event.level}: ${String(event.message).slice(0, 500)}`).slice(-NOTES);
      // A page can report without end; the panel hears a few a second.
      const second = Math.floor(Date.now() / 1000);
      if (entry.second !== second) { entry.second = second; entry.told = 0; }
      if (event.level === 'error' && ++entry.told <= 20) emit(key, { type: 'error', text: String(event.message).slice(0, 2000), at: event.sourceId ? `${event.sourceId}:${event.lineNumber}` : '' });
    });
    wc.on('did-fail-load', (_event, code, text, _url, isMain) => { if (isMain && code !== -3) emit(key, { type: 'failed', text }); });
    wc.on('render-process-gone', (_event, details) => { if (entry.ending) { entry.ending = false; return; } emit(key, { type: 'failed', text: details.reason === 'oom' ? 'The page ran out of memory.' : 'The page crashed.', page: true }); });
    // Its own window.close() ends the page.
    wc.once('destroyed', () => {
      if (views.get(key) !== entry) return;
      views.delete(key);
      const win = getWindow();
      try { if (win) win.contentView.removeChildView(view); } catch (_) {}
      emit(key, { type: 'failed', text: 'The page closed itself.', page: true });
    });
    // The agent's own click comes by here too, a moment after it was sent.
    wc.on('before-mouse-event', (_event, input) => { if (input.type === 'mouseDown' && Date.now() - entry.clickedAt > 400) emit(key, { type: 'touched' }); });
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || entry.pressing) return;
      const mod = input.control || input.meta;
      // Reload belongs to the page while it has the keyboard, and Shift with Escape leaves it.
      if (input.key === 'F5' || (mod && input.key.toLowerCase() === 'r')) { event.preventDefault(); go(key, 'reload'); }
      else if (input.key === 'Escape' && input.shift) { event.preventDefault(); const win = getWindow(); if (win) win.webContents.focus(); emit(key, { type: 'leave' }); }
      else if (!mod && [...input.key].length === 1) typed(key);
    });
    views.set(key, entry);
    for (const old of views.keys()) { if (views.size <= KEEP) break; if (old !== key) close(old); }
    return entry;
  }

  function hide(except) {
    for (const [key, { view }] of views) if (key !== except) view.setVisible(false);
  }
  function hideOne(key) { if (views.has(key)) views.get(key).view.setVisible(false); }

  function place(key, rect) {
    const entry = views.get(key);
    const win = getWindow();
    if (!entry || !win) return;
    const zoom = win.webContents.getZoomFactor();
    const px = (n) => Math.max(0, Math.round(Number(n) * zoom) || 0);
    entry.view.setBounds({ x: px(rect.x), y: px(rect.y), width: px(rect.width), height: px(rect.height) });
    entry.view.setBorderRadius(px(RADIUS));
  }

  // Loads an address for a chat that may not be on screen, and waits for it.
  // Resolves '' or why it is not there: 'gone' or 'unsaved'.
  async function ready(key, url) {
    const win = getWindow();
    const target = localUrl(url);
    if (!win || !target) return 'gone';
    let entry = views.get(key);
    if (!entry) {
      entry = create(key);
      win.contentView.addChildView(entry.view);
      entry.view.setBounds(HIDDEN_SIZE);
      entry.view.setVisible(false);
    }
    entry.asked = target;
    try { await leave(entry, () => entry.view.webContents.loadURL(target)); return ''; } catch (err) { return entry.stayed ? 'unsaved' : err.code === 'ERR_ABORTED' ? '' : 'gone'; }
  }

  // What an agent is told about the page: { text, images }.
  async function look(key, opts) {
    const entry = views.get(key);
    return entry ? entry.driver.look(opts, () => ({ errors: entry.errors, failed: entry.failed })) : null;
  }

  // Uses the page the way a person does. Resolves when done, or throws.
  async function act(key, args) {
    const entry = views.get(key);
    if (!entry) throw new Error('Nothing is open in the browser panel. Call open first.');
    await entry.driver.act(args);
  }

  // What the page shows, for pointing at a still of it.
  async function survey(key) { return views.has(key) ? views.get(key).driver.survey() : null; }

  // load is set to open the address anew; otherwise the page stays as it was.
  function show(key, url, rect, load) {
    const win = getWindow();
    const target = localUrl(url);
    if (!win || !target || !rect) return { ok: false };
    const fresh = !views.has(key);
    const entry = views.get(key) || create(key);
    // The most recently shown stay when the oldest is let go.
    views.delete(key); views.set(key, entry);
    if (fresh) win.contentView.addChildView(entry.view);
    place(key, rect);
    hide(key);
    entry.view.setVisible(true);
    const { webContents } = entry.view;
    if (fresh || load || (entry.asked !== target && webContents.getURL() !== target)) { entry.asked = target; leave(entry, () => webContents.loadURL(target)).catch(() => {}); }
    return { ok: true };
  }

  async function shot(key) {
    const entry = views.get(key);
    if (!entry) return '';
    try { await run(entry, page.pointer(null), 1500).catch(() => {}); const image = await timed(entry.view.webContents.capturePage(), 3000); return image.isEmpty() ? '' : image.toDataURL(); } catch (_) { return ''; }
  }

  async function go(key, action) {
    const entry = views.get(key);
    if (!entry) return;
    const wc = entry.view.webContents;
    if (action === 'stop') {
      wc.stop();
      if (await unstick(entry)) emit(key, { type: 'failed', text: 'The page was not answering, so it was stopped.', page: true });
      return;
    }
    await leave(entry, () => { if (action === 'back') wc.navigationHistory.goBack(); else if (action === 'forward') wc.navigationHistory.goForward(); else if (action === 'reload') wc.reloadIgnoringCache(); });
  }
  // The user's word that unsaved changes may go: does again what they stopped.
  function leaveAnyway(key) {
    const entry = views.get(key);
    if (!entry) return;
    entry.leaving = true;
    if (entry.wanted) Promise.resolve(entry.wanted()).catch(() => {});
  }
  // Lets an outside site show inside this chat's pages.
  function embed(key, host) {
    if (!embeds.has(key)) embeds.set(key, new Set());
    embeds.get(key).add(String(host));
    go(key, 'reload');
  }
  // Whether what this chat's pages show can come from an outside site.
  const outside = (key) => embeds.has(key);
  function focus(key) { const entry = views.get(key); if (entry) entry.view.webContents.focus(); }

  function close(key) {
    const entry = views.get(key);
    if (!entry) return;
    views.delete(key);
    const win = getWindow();
    try { if (win) win.contentView.removeChildView(entry.view); } catch (_) {}
    try { entry.view.webContents.close(); } catch (_) {}
  }

  return {
    show, place, hide, hideOne, shot, go, close, ready, look, act, survey, leaveAnyway, embed, outside, focus,
    drop(key) { close(key); embeds.delete(key); },
    where: (key) => (views.has(key) ? views.get(key).view.webContents.getURL() : ''),
    // Every address shown in a page, its frames' included.
    frames: (key) => (views.has(key) ? views.get(key).view.webContents.mainFrame.framesInSubtree.map((f) => f.url) : []),
    url: (key) => (views.has(key) ? views.get(key).view.webContents.getURL() : ''),
    has: (key) => views.has(key),
    closeAll() { for (const key of [...views.keys()]) close(key); },
  };
}

module.exports = { createPreviewViews };
