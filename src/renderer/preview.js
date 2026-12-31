'use strict';

// The browser beside a chat: the app it is building, or a web page. A page on this
// computer is a native view the main process owns; this module keeps it over its
// place on screen. A website runs in an isolated browser and arrives as
// pictures, and the mouse and keyboard over them are sent back.
window.HuskPreview = (() => {
  const U = window.HuskPreviewUrl;
  const icon = window.HuskBrowserIcons;
  const TRIES = 15;
  const ERRORS_KEEP = 20;
  const STEPS_KEEP = 60;
  const DONE_MS = 8000; // how long the panel says that the agent is done
  const IDLE_MS = 10000; // without a reply to go by, the agent is done after this long
  const NARROW = 480; // below this the page is no wider than a phone
  const EDGE = 10; // the panel's resize handles reach this far over the page
  const WIDTHS = [['full', 'Full width', 'desktop'], ['tablet', 'Tablet', 'tablet'], ['phone', 'Phone', 'phone']];
  const MAC = /mac/i.test(navigator.platform);
  const hooks = {
    tab: () => null, cwd: () => '', short: (p) => p, mode: () => 'auto', takesPictures: () => false, attach: () => {}, send: () => {}, menu: () => {}, settings: () => {},
    reveal: () => {}, repaint: () => {}, mark: () => {}, toast: () => {}, working: () => false, agent: () => 'The agent', doing: () => ({ word: '', mark: '', asks: false }),
  };
  const chats = new Map(); // tab id -> state

  function stateOf(id) {
    if (!chats.has(id)) {
      chats.set(id, {
        web: false, url: '', at: '', real: '', phase: 'none', shown: '', load: false, errors: [], log: '', step: '', code: '', running: false, site: '', width: 'full',
        back: false, forward: false, loading: false, seen: new Set(), trying: 0, options: null, asked: false, waiting: false, adopted: false, marking: null, doing: '', using: null, held: '', wanted: false, steps: [], picture: null, notice: null, before: null, prior: null, retriedAt: 0,
      });
    }
    return chats.get(id);
  }
  const current = () => { const id = hooks.tab(); return id ? [id, stateOf(id)] : [null, null]; };

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }
  function iconButton(cls, name, title, run) {
    const b = el('button', cls);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.append(icon(name));
    if (run) b.addEventListener('click', run);
    return b;
  }
  function button(cls, text, run, title) {
    const b = el('button', cls, text);
    b.type = 'button';
    if (title) b.title = title;
    b.addEventListener('click', run);
    return b;
  }
  const mounted = () => !!ui && ui.root.isConnected;
  function changed(id) { if (id !== hooks.tab()) return; if (mounted()) render(); else hooks.repaint(); }
  const base = (p) => String(p).split(/[\\/]/).pop();

  // ── finding the app ──

  // Text an agent or its commands printed. Where pages open by themselves, a new
  // local address is offered once it answers with a page.
  function read(id, text) {
    if (!id || !text || hooks.mode() !== 'auto' || !/localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]/i.test(text)) return;
    const st = stateOf(id);
    for (const url of U.findLocalUrls(text)) {
      if (st.seen.has(url) || showing(st, url)) continue;
      st.seen.add(url);
      offer(id, url, 5).finally(() => st.seen.delete(url));
    }
  }

  // Whether this server's page is already up, by whichever name it is called;
  // where in it the reader is stays theirs.
  const server = (url) => { const u = new URL(url); return u.port || u.protocol; };
  const showing = (st, url) => st.phase === 'live' && !st.web && server(st.url) === server(url);

  // The address once it answers with a page: null when it answers with something
  // else, '' when it does not answer.
  async function answers(id, url, tries) {
    for (let i = 0; i < tries; i++) {
      if (i) await new Promise((r) => setTimeout(r, 1000));
      const res = await window.husk.preview.probe({ key: id, url }).catch(() => null);
      if (!res || !res.url) return '';
      if (res.page) return res.url;
      if (res.up) return null;
    }
    return '';
  }

  async function offer(id, url, tries) {
    const at = await answers(id, url, tries);
    if (!at || !chats.has(id)) return;
    const st = stateOf(id);
    // A page that is up is kept over an address the chat only mentions.
    const kept = () => showing(st, at) || (st.running && st.phase === 'live') || (st.web && ['live', 'starting'].includes(st.phase));
    if (kept() || (st.phase === 'live' && !st.site && await answers(id, st.url, 1)) || kept()) return;
    st.site = '';
    open(id, at);
  }

  // Shows an address. An app the chat has not shown yet opens the panel by
  // itself; one the user has closed is not pushed back at them. Marks being made
  // are on a picture of their own, so they stay.
  function open(id, url, { loaded = false, asked = false, web = false, agent = false } = {}) {
    const st = stateOf(id);
    leftFor(st, web);
    const app = st.site || new URL(url).origin;
    const fresh = st.shown !== app;
    Object.assign(st, { shown: app, web, url, at: url, real: url, phase: 'live', load: !loaded, log: '', notice: null, before: null });
    if (web) st.site = '';
    if (!loaded) st.errors = [];
    if (asked || (fresh && hooks.mode() === 'auto')) reveal(id, agent || !asked);
    changed(id);
  }

  // The app and a website have a history each; Back leads from one's first page to the other.
  function leftFor(st, web) { if (st.phase === 'live' && st.web !== web) st.prior = pageOf(st); }
  const pageOf = (st) => ({ web: st.web, phase: 'live', url: st.url, at: st.at, real: st.real, site: st.site });
  function goBack(id, st) {
    if (st.back || !st.prior) { window.husk.preview.go(id, 'back'); return; }
    const { prior } = st;
    st.prior = null;
    if (prior.web) window.husk.preview.web({ key: id, url: prior.at }); else { endMark(st); Object.assign(st, prior, { loading: false, back: false, forward: false, errors: [], notice: null }); changed(id); }
  }

  // A chat that is not on screen opens its panel when the user comes to it.
  function reveal(id, agent = false) { stateOf(id).waiting = !hooks.reveal(id, agent); }
  function arrive(id) { const st = chats.get(id); if (st && st.waiting) reveal(id); mark(); }
  // What the user went to by themselves is in front of them.
  function shows(id, url, opts) { endMark(stateOf(id)); open(id, url, opts); }

  // A page the main process kept while this window was reloaded.
  async function adopt(id, st) {
    if (st.adopted) return;
    st.adopted = true;
    const now = await window.husk.preview.current(id).catch(() => null);
    if (!now || st.phase !== 'none') return;
    Object.assign(st, { web: now.web, url: now.url, at: now.url, real: now.url, site: now.site, held: now.held, running: now.running, phase: 'live', shown: now.site || new URL(now.url).origin });
    changed(id);
  }

  // What a finished turn wrote. A page that needs no server is shown as it is,
  // and refreshed as it changes; a project that needs one offers to run.
  async function built(id, ev) {
    const st = stateOf(id);
    st.options = null;
    if (st.site && !(ev.page && ev.page !== st.site)) { if (st.phase === 'live') window.husk.preview.go(id, 'reload'); return; }
    // Where pages do not open by themselves it is offered on the start page.
    if ((!ev.page && !ev.app) || hooks.mode() !== 'auto') { changed(id); return; }
    // An address the agent gave for it comes first.
    if (ev.app || st.seen.size) await new Promise((r) => setTimeout(r, 1500));
    if (st.running || (st.phase === 'live' && !st.site)) return;
    if (!ev.app) { await openSite(id, ev.page); return; }
    st.phase = 'none';
    reveal(id, true);
    changed(id);
  }

  async function openSite(id, file) {
    const res = await window.husk.preview.site({ key: id, root: hooks.cwd(id), file });
    if (!res || !res.ok) { hooks.toast((res && res.error) || 'Could not open that page.'); return; }
    stateOf(id).site = file;
    open(id, res.url);
  }

  async function run(id) {
    const st = stateOf(id);
    Object.assign(st, { phase: 'starting', web: false, log: '', step: '', url: '', at: '', real: '', notice: null });
    changed(id);
    const res = await window.husk.preview.run({ key: id, root: (st.options && st.options.root) || hooks.cwd(id) });
    if (!res || !res.ok) { st.phase = 'failed'; st.log = (res && res.error) || 'Could not start it.'; } else st.running = true;
    changed(id);
  }

  async function stop(id) {
    const st = stateOf(id);
    endMark(st);
    Object.assign(st, { running: false, web: false, phase: 'none', url: '', at: '', real: '', site: '', errors: [], options: null, held: '', picture: freed(st), doing: '', using: null, notice: null, prior: null });
    changed(id);
    await window.husk.preview.stop(id);
  }

  // Where the user asked to go: an address, or words to search for.
  async function visit(id, typed) {
    const st = stateOf(id);
    // A path, or the name of a page beside the one that is open.
    const near = st.at && (typed.startsWith('/') || (!st.web && /^[^/\s]+\.html?$/i.test(typed)));
    const { url, web } = await window.husk.preview.address({ key: id, typed: near ? new URL(typed, st.at).href : typed });
    if (!url) { hooks.toast('Husk opens websites and pages on this computer, such as localhost:3000. It cannot open files or addresses on your network here.'); return; }
    if (!web) { if (!st.site || !url.startsWith(new URL(st.url).origin)) st.site = ''; shows(id, url); return; }
    endMark(st);
    window.husk.preview.web({ key: id, url, chosen: true });
  }
  // A link the user pressed in the chat.
  function follow(id, url) { reveal(id); visit(id, url); }
  // The isolated browser is there, so the pages that waited for it open.
  function ready() { for (const [id, st] of chats) if (st.phase === 'setup') window.husk.preview.web({ key: id, url: st.url }); }

  // Things only the page in front may report.
  const OF_PAGE = new Set(['state', 'error', 'reset', 'failed', 'cursor', 'said', 'held', 'dialog', 'agent', 'unsaved', 'embed', 'leave', 'touched']);

  window.husk.preview.onEvent(async (id, ev) => {
    if (ev.type === 'frame') { drew(id, ev); return; }
    if (!chats.has(id) && !['built', 'opened', 'starting', 'setup', 'blank'].includes(ev.type)) return;
    const st = stateOf(id);
    const here = id === hooks.tab();
    if (OF_PAGE.has(ev.type) && ev.web !== undefined && ev.web !== st.web) return;
    switch (ev.type) {
      case 'built': built(id, ev).catch(() => {}); break;
      case 'opened': if (ev.agent) agentDid(id, st, 'Opening the page'); st.site = ev.site || ''; open(id, ev.url, { loaded: true, asked: true, web: !!ev.web, agent: !!ev.agent }); break;
      case 'starting':
        // A page that is up stays, under its own address, until the next one takes its place.
        leftFor(st, true);
        anew = true;
        if (st.web && st.phase === 'live') { st.loading = true; if (!ev.agent) st.at = ev.url; } else Object.assign(st, { web: true, phase: 'starting', url: ev.url, at: ev.url, site: '', errors: [], log: '', notice: null, picture: freed(st) });
        reveal(id, !!ev.agent); changed(id); break;
      case 'setup':
        if (st.phase !== 'setup') st.before = st.phase === 'live' ? pageOf(st) : { web: false, phase: 'none', url: '', at: '', real: '', site: '' };
        Object.assign(st, { web: true, phase: 'setup', code: ev.need, url: ev.url, at: ev.url }); reveal(id); changed(id); break;
      case 'blank': reveal(id); changed(id); break;
      case 'agent': agentDid(id, st, ev.text); break;
      case 'held':
        st.held = ev.on ? (ev.typing ? 'typing' : 'user') : '';
        st.wanted = false;
        if (here) sync();
        break;
      case 'touched': touched(id, st); break;
      // The agent was turned away, so the way to let it back shows.
      case 'waiting': st.wanted = true; if (here) sync(); break;
      case 'cursor': if (here && ui) ui.screen.style.cursor = ev.name; break;
      case 'said': if (here) hooks.toast(`The page says: ${ev.text}`); break;
      case 'info': if (here) hooks.toast(ev.text); break;
      case 'dialog': tell(id, st, ev.open ? { kind: 'dialog', text: ev.text || 'The page is waiting for an answer.', said: true, value: ev.asks ? ev.value || '' : undefined, acts: [['OK', (text) => window.husk.preview.reply(id, { yes: true, text }), true], ['Cancel', () => window.husk.preview.reply(id, {})]] } : null); break;
      case 'unsaved': tell(id, st, { kind: 'unsaved', text: 'This page has unsaved changes, so it stayed open.', acts: [['Leave anyway', () => window.husk.preview.leaveAnyway(id)], ['Stay', () => {}, true]] }); break;
      case 'embed':
        if (st.notice && st.notice.kind === 'embed' && st.notice.host === ev.host) break;
        tell(id, st, { kind: 'embed', host: ev.host, text: `This page shows ${ev.host} inside it. Husk left that part out, since it would run on this computer.`, acts: [['Show it', () => window.husk.preview.embed(id, ev.host)]] });
        break;
      case 'leave': if (here && ui) ui.input.focus(); break;
      case 'state':
        if (ev.url && ev.url !== 'about:blank') { st.at = ev.url; st.real = ev.url; }
        Object.assign(st, { title: ev.title, back: ev.back, forward: ev.forward, loading: ev.loading });
        if (here) sync();
        break;
      case 'reset': st.errors = []; if (st.notice && st.notice.kind !== 'dialog') st.notice = null; if (here) sync(); break;
      case 'error':
        if (st.errors.some((e) => e.text === ev.text)) break;
        st.errors = st.errors.concat(ev).slice(-ERRORS_KEEP);
        if (here) sync();
        break;
      case 'link': {
        if (!/^https?:/i.test(ev.url)) break;
        const site = new URL(ev.url).host;
        tell(id, st, { kind: 'link', text: `That link leads to ${site}.`, acts: [['Open it here', () => visit(id, ev.url), true], ['Open in your own browser', () => window.husk.urls.openExternal(ev.url)]] });
        break;
      }
      case 'failed':
        if (st.web && st.phase === 'starting') { Object.assign(st, { phase: 'ended', code: 'page', log: ev.text }); changed(id); break; }
        if (st.web) { Object.assign(st, { loading: false, at: st.real || st.at }); if (here) { hooks.toast(ev.text); sync(); } break; }
        if (here && Date.now() - st.retriedAt < 10000) hooks.toast('Still not responding.');
        Object.assign(st, { phase: 'down', code: ev.page ? 'page' : '', log: ev.text, retriedAt: 0 }); changed(id); break;
      case 'ended': if (!st.web) break; Object.assign(st, { phase: 'ended', log: ev.text, code: ev.code, held: '', doing: '', using: null, notice: null }); changed(id); break;
      case 'step': st.step = ev.label; changed(id); break;
      case 'url': tryRun(id, st, ev.url); break;
      case 'quiet': if (st.phase === 'starting' && !st.web) { st.phase = 'quiet'; st.log = ev.log; changed(id); } break;
      case 'exit': st.running = false; if (!st.web) { st.phase = 'failed'; st.log = ev.log || 'It stopped without saying why.'; changed(id); } break;
      default:
    }
    mark();
  });

  // Each address the running app prints is tried; the first that answers with a page is shown.
  async function tryRun(id, st, url) {
    st.trying++;
    const at = await answers(id, url, TRIES);
    st.trying--;
    if (!st.running || st.web || (st.phase === 'live' && !st.site)) return;
    if (at) { st.site = ''; open(id, at); } else if (!st.trying) { Object.assign(st, { phase: 'down', code: at === null ? 'plain' : '', url, at: url }); changed(id); }
  }

  // One line over the page: something it did or asks, and what can be done about it.
  function tell(id, st, notice) { st.notice = notice; if (id === hooks.tab()) sync(); }

  // What the agent is doing on the page, shown for as long as it is news.
  function agentDid(id, st, text) {
    st.doing = text;
    st.steps = st.steps.concat({ at: Date.now(), text }).slice(-STEPS_KEEP);
    clearTimeout(st.doneTimer);
    st.doneTimer = setTimeout(() => { st.doing = ''; if (id === hooks.tab()) sync(); mark(); }, 2600);
    if (!st.using || st.using.endedAt) st.using = { at: Date.now(), last: 0, steps: 0, turn: false, endedAt: 0 };
    st.using.last = Date.now();
    st.using.steps++;
    follows(id, st);
    if (id === hooks.tab()) sync();
  }

  // From its first move on the page to the end of its reply, the page is the agent's.
  // The bar under it stays all that time, so the page keeps its size.
  function follows(id, st) {
    clearTimeout(st.usingTimer);
    st.usingTimer = setTimeout(() => {
      const u = st.using;
      if (!u || chats.get(id) !== st) return;
      const now = Date.now();
      const working = hooks.working(id);
      u.turn = u.turn || working;
      const over = u.turn ? !working : now - u.last > IDLE_MS;
      if (!u.endedAt && over && !st.doing) u.endedAt = now;
      if (u.endedAt && (st.held || (now - u.endedAt > DONE_MS && !(id === hooks.tab() && mounted() && ui.control.matches(':hover'))))) st.using = null;
      if (id === hooks.tab()) sync();
      mark();
      follows(id, st);
    }, 500);
  }
  // Who has the page: 'on' the agent, 'ask' it waits for a yes, 'away' it is busy with
  // something else, 'held' the user took it, 'done' it has just finished, or ''.
  function whose(id, st) {
    if (st.phase !== 'live') return '';
    if (st.held) return st.held === 'user' || st.wanted || hooks.working(id) ? 'held' : '';
    if (!st.using) return '';
    if (st.using.endedAt) return 'done';
    const { mark: now, asks } = hooks.doing(id);
    if (asks) return 'ask';
    return st.doing || !hooks.working(id) || ['page', 'think', 'write'].includes(now) ? 'on' : 'away';
  }
  // A click on a page the agent is using takes it back, until the next message. With no
  // reply running there is nothing to stop.
  function touched(id, st) { if (hooks.working(id) && whose(id, st) === 'on') window.husk.preview.hold(id, true, true); }
  // The header button carries a dot while a page is open that is not on screen.
  function mark() { const st = chats.get(hooks.tab()); hooks.mark({ open: !!st && ['live', 'starting'].includes(st.phase), busy: !!st && whose(hooks.tab(), st) === 'on' }); }

  // ── the panel ──

  let ui = null;

  function build() {
    const root = el('div', 'pv');
    const bar = el('div', 'pv-bar');
    const on = (run) => () => { const [id, st] = current(); if (id) run(id, st); };
    const go = (action) => on((id) => window.husk.preview.go(id, action));
    const back = iconButton('pv-ib', 'back', 'Back', on(goBack));
    const forward = iconButton('pv-ib pv-forward', 'forward', 'Forward', go('forward'));
    const reload = iconButton('pv-ib', 'reload', 'Reload the page', on((id, st) => window.husk.preview.go(id, st.loading ? 'stop' : 'reload')));

    const address = el('form', 'pv-address');
    const kind = el('span', 'pv-kind');
    const shown = el('span', 'pv-shown');
    const input = el('input', 'pv-input');
    Object.assign(input, { type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'Address or search' });
    input.setAttribute('aria-label', 'Page address');
    const out = iconButton('pv-out', 'external', 'Open in your own browser', on((_id, st) => window.husk.urls.openExternal(st.at || st.url)));
    address.append(kind, shown, input, out);
    address.addEventListener('mousedown', (e) => { if (e.target !== input && !e.target.closest('button')) { e.preventDefault(); input.focus(); } });
    input.addEventListener('focus', () => { const [, st] = current(); address.classList.add('is-editing'); input.value = st ? typedForm(st) : ''; input.select(); });
    input.addEventListener('blur', () => address.classList.remove('is-editing'));
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); input.blur(); } });
    address.addEventListener('submit', (e) => { e.preventDefault(); const [id] = current(); const typed = input.value.trim(); if (!id || !typed) return; input.blur(); visit(id, typed); });

    const errs = button('pv-errs', '', on((id, st) => {
      const one = st.errors.length === 1;
      hooks.attach(id, { label: one ? '1 page error' : `${st.errors.length} page errors`, kind: 'alert', details: [`The page at ${st.at} reported ${one ? 'this error' : 'these errors'}:`, ...st.errors.map((e) => `- ${e.text}${e.at ? ` (${e.at})` : ''}`)].join('\n') });
    }));
    const point = iconButton('pv-ib', 'select', 'Point something out to the agent', on((id, st) => (st.marking ? st.marking.close() : startMark(id, st))));
    const device = iconButton('pv-ib pv-device', 'phone', 'Phone width', on((_id, st) => { st.width = st.width === 'full' ? 'phone' : 'full'; sync(); }));
    const more = iconButton('pv-ib', 'more', 'More', on((id, st) => moreMenu(id, st)));
    more.setAttribute('aria-haspopup', 'menu');
    const close = iconButton('pv-ib', 'close', 'Close', () => hooks.close());
    close.id = 'cc-close';
    bar.append(back, forward, reload, address, errs, point, device, more, close);

    const notice = el('div', 'pv-notice');
    notice.setAttribute('role', 'alert');
    const stage = el('div', 'pv-stage');
    const progress = el('div', 'pv-progress');
    const page = el('div', 'pv-page');
    const place = el('div', 'pv-place');
    // A native page has a keyboard of its own: Enter goes in, Shift and Escape come out.
    place.addEventListener('keydown', (e) => { if (e.target === place && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); const [id] = current(); window.husk.preview.focus(id); } });
    const screen = el('canvas', 'pv-screen');
    const keys = el('textarea', 'pv-keys');
    keys.setAttribute('aria-label', 'Web page. Press Shift and Escape to leave it.');
    Object.assign(keys, { spellcheck: false, autocomplete: 'off' });
    stage.append(progress, page, place, el('div', 'pv-ring'));
    const control = el('div', 'pv-control');
    const sign = el('span', 'pv-control-mark');
    const moving = el('span', 'pv-control-mark');
    const says = el('span', 'pv-control-says');
    says.setAttribute('role', 'status');
    const who = el('b', 'pv-who');
    const doing = el('span', 'pv-doing-text');
    says.append(who, doing);
    const agent = button('pv-agent', '', on((id, st) => window.husk.preview.hold(id, !st.held)));
    const steps = button('pv-steps', 'See the steps', on((_id, st) => stepsMenu(steps, st)));
    control.append(sign, says, agent, steps);
    root.append(bar, notice, stage, control);
    ui = { root, back, forward, reload, address, kind, shown, input, control, sign, mark: moving, who, doing, agent, steps, out, errs, point, device, more, notice, stage, progress, page, place, screen, keys, key: '' };
    wireScreen();
    return ui;
  }

  // The address as a person would type it.
  const typedForm = (st) => (['none'].includes(st.phase) ? '' : st.site && !st.web ? st.at || st.url : (st.at || st.url).replace(/^https?:\/\//, '').replace(/^([^/]+)\/$/, '$1'));

  function paint(body) {
    if (!ui) build();
    body.classList.add('is-preview');
    body.replaceChildren(ui.root);
    render();
  }

  function render() {
    const [id, st] = current();
    if (!id || !ui) return;
    adopt(id, st);
    const live = st.phase === 'live' || !!st.marking;
    const key = [id, st.phase, st.web, st.url, st.step, st.log, st.code, JSON.stringify(st.options)].join('|');
    ui.page.hidden = live;
    ui.place.hidden = !live;
    if (!live && key !== ui.key) ui.page.replaceChildren(pageFor(id, st));
    if (live) {
      const inside = st.marking ? [st.marking.root] : st.web ? [ui.screen, ui.keys] : [...ui.place.children].filter((n) => n.classList.contains('pv-still'));
      if (inside.length !== ui.place.children.length || inside.some((n, i) => ui.place.children[i] !== n)) ui.place.replaceChildren(...inside);
      if (st.web && key !== ui.key) redraw(st);
    }
    ui.key = key;
    sync();
    if (live) keepUp();
  }

  // Everything that changes while a page stays up.
  function sync() {
    const [id, st] = current();
    if (!id || !mounted()) return;
    const live = st.phase === 'live';
    ui.back.disabled = !(live && st.back) && !(st.prior && ['live', 'starting', 'ended'].includes(st.phase));
    ui.forward.disabled = !live || !st.forward;
    ui.reload.disabled = !live;
    swap(ui.reload, live && st.loading ? 'close' : 'reload', live && st.loading ? 'Stop loading' : 'Reload the page');
    ui.progress.hidden = !(live && st.loading) && st.phase !== 'starting';
    ui.place.dataset.width = st.width;

    const url = st.at || st.url;
    const has = !!url && st.phase !== 'none';
    ui.shown.replaceChildren();
    if (has && st.site && !st.web) ui.shown.append(el('b', '', fileOf(st)), el('span', '', ` ${hooks.short(st.site.slice(0, -base(st.site).length - 1))}`));
    else if (has) { const u = new URL(url); ui.shown.append(el('b', '', hostOf(u.host)), el('span', '', (u.pathname + u.search).replace(/^\/$/, ''))); }
    else ui.shown.append(el('span', '', 'Address or search'));
    ui.shown.title = has ? (st.site && !st.web ? st.site : url) : '';
    const plain = has && st.web && url.startsWith('http:');
    const look = !has ? ['globe', ''] : st.web ? (plain ? ['open', 'In the isolated browser. This site is not encrypted.'] : ['isolated', 'In the isolated browser: the page cannot reach this computer\'s files or network.']) : ['laptop', 'On this computer'];
    swap(ui.kind, look[0], look[1], 16);
    ui.kind.dataset.kind = !has ? '' : plain ? 'plain' : st.web ? 'web' : 'local';
    paintControl(id, st);
    ui.out.hidden = !live || (!!st.site && !st.web);

    ui.errs.hidden = !live || !st.errors.length;
    ui.errs.replaceChildren(icon('alert', 16), document.createTextNode(String(st.errors.length)));
    ui.errs.title = 'Add the page\'s errors to your message';
    ui.errs.setAttribute('aria-label', `${st.errors.length} page ${st.errors.length === 1 ? 'error' : 'errors'}. ${ui.errs.title}`);
    ui.device.disabled = !live || !!st.marking;
    ui.point.disabled = !live || !hooks.takesPictures(id);
    ui.point.title = live && ui.point.disabled ? 'Open this chat in Chat view to point things out' : 'Point something out to the agent';
    ui.point.setAttribute('aria-pressed', String(!!st.marking));
    const inside = live && !st.web && !st.marking;
    ui.place.tabIndex = inside ? 0 : -1;
    if (inside) ui.place.setAttribute('aria-label', 'Page. Press Enter to use it, Shift and Escape to leave it.'); else ui.place.removeAttribute('aria-label');
    paintNotice(st);
    const width = WIDTHS.find((w) => w[0] === st.width);
    swap(ui.device, st.width === 'full' ? 'phone' : width[2], st.width === 'full' ? 'Phone width' : `${width[1]} width. Click for full width`);
    ui.device.setAttribute('aria-pressed', String(st.width !== 'full'));
  }
  // The bar under the page and the light around it: who has the page, and the way to
  // take it or give it back.
  function paintControl(id, st) {
    const now = whose(id, st);
    ui.stage.dataset.agent = now;
    ui.control.hidden = !now;
    ui.control.dataset.state = now;
    ui.agent.hidden = now !== 'on' && now !== 'held';
    ui.steps.hidden = now !== 'done';
    if (!now) { ui.doing.textContent = ''; return; }
    const name = hooks.agent(id);
    const { word, mark: busy } = hooks.doing(id);
    const u = st.using;
    const [mark, who, what] = {
      on: () => ['page', `${name} is using this page`, st.doing || 'Thinking'],
      ask: () => ['approve', `${name} needs your yes`, 'Answer in the chat'],
      away: () => [busy, `${name} left the page for now`, word],
      held: () => ['pause', 'You have the page', `${name} is waiting`],
      done: () => ['check', `${name} is done here`, `${u.steps} ${u.steps === 1 ? 'step' : 'steps'} in ${window.HuskToolSteps.stepTime(u.last - u.at)}`],
    }[now]();
    const still = mark === 'pause' || mark === 'check';
    const sign = still ? mark : 'moving';
    // Put in only when it is another one, or its movement would start over each time.
    if (ui.sign.dataset.sign !== sign) { ui.sign.dataset.sign = sign; ui.sign.replaceChildren(still ? icon(mark, 18) : ui.mark); }
    if (!still) window.HuskMarks.put(ui.mark, mark);
    // Said again only when it changed, for a screen reader.
    if (ui.who.textContent !== who) ui.who.textContent = who;
    if (ui.doing.textContent !== what) ui.doing.textContent = what;
    ui.doing.title = what;
    const label = st.held ? 'Give it back' : 'Take over';
    if (ui.agent.textContent !== label) ui.agent.textContent = label;
    ui.agent.title = st.held ? 'The agent is paused on this page. Let it go on' : 'Pause the agent and use the page yourself. A click on the page does the same';
    ui.agent.setAttribute('aria-label', `${label}. ${ui.agent.title}`);
    ui.agent.classList.toggle('is-held', !!st.held);
  }
  // A long host keeps its end, which says whose it is.
  const hostOf = (host) => { const h = host.replace(/^www\./, ''); return h.length > 34 ? `…${h.slice(-33)}` : h; };
  // The file of a folder's site that is open now.
  const fileOf = (st) => { try { return base(decodeURIComponent(new URL(st.at || st.url).pathname)) || base(st.site); } catch (_) { return base(st.site); } };
  function paintNotice(st) {
    const n = st.phase === 'live' ? st.notice : null;
    ui.notice.hidden = !n;
    if (ui.notice.shown === n) return;
    ui.notice.shown = n;
    ui.notice.replaceChildren();
    if (!n) return;
    const words = el('span', 'pv-notice-text');
    if (n.said) words.append(el('b', '', 'The page asks'), document.createTextNode(` ${n.text}`)); else words.textContent = n.text;
    const field = n.value === undefined ? null : el('input', 'pv-notice-field');
    if (field) { field.value = n.value; field.setAttribute('aria-label', 'Your answer'); }
    const row = el('span', 'pv-notice-acts');
    const done = (run) => { const text = field ? field.value : undefined; st.notice = null; sync(); run(text); };
    for (const [label, run, main] of n.acts) row.append(button(`pv-btn is-small${main ? ' is-primary' : ''}`, label, () => done(run)));
    if (field) field.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); done(n.acts[0][1]); } });
    const x = n.kind === 'embed' || n.kind === 'link' ? iconButton('pv-ib is-small', 'close', 'Dismiss', () => done(() => {})) : null;
    ui.notice.append(words, ...[field, row, x].filter(Boolean));
    // The keyboard follows only someone who is on the page, not someone writing in the chat.
    if (!ui.root.contains(document.activeElement)) return;
    if (field) { field.focus(); field.select(); } else if (n.kind === 'dialog') row.querySelector('button').focus();
  }
  function swap(node, name, title, size) {
    if (node.dataset.icon !== name) { node.dataset.icon = name; node.replaceChildren(icon(name, size)); }
    node.title = title;
    if (node.tagName === 'BUTTON') node.setAttribute('aria-label', title);
  }

  function stepsMenu(anchor, st) {
    hooks.menu(anchor, [{ title: 'What the agent did here' }, ...st.steps.slice(-20).map((s) => ({ note: s.text, sub: new Date(s.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }))], { width: 300, below: true });
  }

  function moreMenu(id, st) {
    const live = st.phase === 'live';
    const items = [];
    if (live) {
      items.push({ label: 'Add a screenshot to the message', icon: icon('camera', 16), run: () => screenshot(id, st) });
      if (st.web || !st.site) items.push({ label: 'Open in your own browser', icon: icon('external', 16), run: () => window.husk.urls.openExternal(st.at || st.url) });
      items.push({ label: st.held ? 'Let the agent use this page' : 'Pause the agent on this page', icon: icon(st.held ? 'play' : 'pause', 16), run: () => window.husk.preview.hold(id, !st.held) });
    }
    if (st.steps.length) items.push({ label: 'What the agent did here', icon: icon('list', 16), run: () => stepsMenu(ui.more, st) });
    if (live && ui.root.clientWidth > NARROW) { items.push({ heading: 'Page width' }); for (const [value, label, shape] of WIDTHS) items.push({ label, icon: icon(shape, 16), current: st.width === value, run: () => { st.width = value; sync(); } }); }
    if (items.length) items.push({ line: true });
    items.push({ label: 'Browser settings', icon: icon('settings', 16), run: () => hooks.settings() });
    if (st.web && ['live', 'starting'].includes(st.phase)) items.push({ label: 'End the isolated browser', icon: icon('power', 16), danger: true, run: () => stop(id) });
    else if (st.running) items.push({ label: 'Stop the app', icon: icon('power', 16), danger: true, run: () => stop(id) });
    else if (live) items.push({ label: 'Close this page', icon: icon('close', 16), run: () => stop(id) });
    hooks.menu(ui.more, items, { width: 256, below: true });
  }

  async function screenshot(id, st) {
    const data = await window.husk.preview.shot(id);
    const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(data || '');
    if (!m) { hooks.toast('Could not capture the page.'); return; }
    hooks.attach(id, { mimeType: m[1], data: m[2], dataUrl: data, thumb: data, label: st.title || 'Screenshot', details: `Screenshot of ${st.at}` });
  }

  // ── what stands in the page's place when none is up ──

  function pageFor(id, st) {
    if (st.phase === 'setup') return setupPage(id, st);
    const box = el('div', 'pv-card');
    const say = (title, text, wait) => { if (wait) box.append(el('span', 'pv-spin')); box.append(el('h3', '', title)); if (text) box.append(el('p', '', text)); };
    const acts = (...list) => { const row = el('div', 'pv-acts'); row.append(...list.filter(Boolean)); box.append(row); };
    if (!st.options) loadOptions(id, st);
    const command = st.options && st.options.command;
    if (st.phase === 'starting' && st.web) { say('Starting an isolated browser', 'This takes a few seconds.', true); acts(button('pv-btn', 'Cancel', () => stop(id))); }
    else if (st.phase === 'starting') { say('Starting the app', st.step ? `Running ${st.step}` : 'One moment', true); acts(button('pv-btn', 'Stop', () => stop(id))); }
    else if (st.phase === 'ended') {
      say(st.code === 'page' ? 'That page did not open' : ['idle', 'room', 'off'].includes(st.code) ? 'The isolated browser has ended' : 'The isolated browser is not open', st.log);
      acts(button('pv-btn is-primary', st.code === 'page' ? 'Try again' : 'Open the page again', () => window.husk.preview.web({ key: id, url: st.at || st.url })));
    } else if (st.phase === 'quiet') {
      say('The app is running', 'It has not printed an address yet. If you know it, type it above.');
      if (st.log) box.append(el('pre', 'pv-log', st.log));
      acts(button('pv-btn', 'Stop', () => stop(id)));
    } else if (st.phase === 'failed') {
      say('The app stopped');
      if (st.log) box.append(el('pre', 'pv-log', st.log));
      acts(command ? button('pv-btn is-primary', 'Run again', () => run(id)) : null, st.log ? button('pv-btn', 'Add to message', () => hooks.attach(id, { label: 'Why the app stopped', kind: 'alert', details: `The app did not start. Its last output:\n${st.log}` })) : null);
    } else if (st.phase === 'down' && st.code === 'page') {
      say(st.log, 'Open it again to go on.');
      acts(button('pv-btn is-primary', 'Open it again', () => shows(id, st.real || st.url)));
    } else if (st.phase === 'down' && st.code === 'plain') {
      say('The app is running, without a page to show', `${st.url} answers, but not with a web page. If the page is at another address, type it above.`);
      acts(button('pv-btn is-primary', 'Open it anyway', () => shows(id, st.url)), button('pv-btn', 'Stop', () => stop(id)));
    } else if (st.phase === 'down') {
      const at = st.at || st.url;
      say('Nothing answers there', `${at} is not responding. The server may have stopped.`);
      acts(button('pv-btn is-primary', 'Try again', () => { st.retriedAt = Date.now(); shows(id, at); }), command && !st.running ? button('pv-btn', 'Run it here', () => run(id)) : null);
    } else {
      box.classList.add('pv-start');
      const row = (name, title, text, go) => { const b = button('pv-row', '', go); b.append(icon(name, 18), el('b', '', title), el('span', '', text)); box.append(b); };
      if (command) row('play', 'Run the app', st.options.command, () => run(id));
      if (st.options && !command && st.options.page) row('file', `Open ${base(st.options.page)}`, hooks.short(st.options.page.slice(0, -base(st.options.page).length - 1)), () => openSite(id, st.options.page));
      box.append(el('p', '', 'Type an address, or ask the agent to open one. Websites open in an isolated browser of their own.'));
    }
    return box;
  }

  // What is still missing for websites, at the moment one is first opened.
  const NEEDS = {
    missing: ['Websites need Docker', 'Husk opens them in a Docker container, away from your files and network. Docker is free and not installed on this computer yet.', 'Get Docker', 'https://docs.docker.com/get-started/get-docker/'],
    stopped: ['Docker is not running', 'Websites open in a Docker container, away from your files and network. Start Docker, then check again.'],
    denied: ['Docker is not open to you yet', 'It is installed, but your account may not use it. After you change that, log out and in once.', 'How to change it', 'https://docs.docker.com/engine/install/linux-postinstall/'],
    windows: ['Docker runs Windows containers', 'Switch it to Linux containers from its icon in the taskbar, then check again.'],
    image: ['Set up isolated browsing', 'Websites open in a browser of their own, in a Docker container away from your files and network. Husk downloads it once, about 450 MB. It takes 1 GB on disk.'],
  };
  function setupPage(id, st) {
    const box = el('div', 'pv-card pv-setup');
    const [title, text, help, page] = NEEDS[st.code] || NEEDS.stopped;
    const again = () => window.husk.preview.web({ key: id, url: st.url });
    const error = el('p', 'pv-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const row = el('div', 'pv-acts');
    const words = el('p', '', text);
    if (st.code === 'image') {
      const go = button('pv-btn is-primary', 'Set it up', async () => {
        go.disabled = true; go.textContent = 'Downloading'; error.hidden = true;
        words.textContent = 'This takes a minute or two. The page opens by itself when it is done.';
        const res = await window.husk.browser.prepare().catch(() => null);
        if (res && res.ok) { ready(); return; }
        words.textContent = text; go.disabled = false; go.textContent = 'Try again';
        error.textContent = (res && res.error) || 'It could not be set up.'; error.hidden = false;
      });
      row.append(go);
    } else {
      if (help) row.append(button('pv-btn is-primary', help, () => window.husk.urls.openExternal(page)));
      row.append(button(`pv-btn${help ? '' : ' is-primary'}`, 'Check again', again));
    }
    const links = el('p', 'pv-links');
    const back = () => { const { before } = st; Object.assign(st, before || { web: false, phase: 'none', url: '', at: '', real: '', site: '' }, { before: null, code: '' }); changed(id); };
    links.append(button('pv-link', 'Open in your own browser', () => window.husk.urls.openExternal(st.url)), button('pv-link', 'Not now', back));
    box.append(el('h3', '', title), words, row, error, links);
    return box;
  }

  async function loadOptions(id, st) {
    if (st.asked) return;
    st.asked = true;
    const res = await window.husk.preview.options({ key: id, root: hooks.cwd(id) }).catch(() => null);
    st.asked = false;
    st.options = res && res.ok ? res : { ok: false };
    if (st.options.command || st.options.page) changed(id);
  }

  // ── pointing ──

  function endMark(st) { if (st.marking) st.marking.close(); }

  // Works on a picture of the page and a survey of what it held then, so it goes
  // on whatever the page does meanwhile.
  async function startMark(id, st) {
    if (st.marking || st.starting || st.phase !== 'live') return;
    st.starting = true;
    const [map, image] = await Promise.all([window.husk.preview.survey(id), window.husk.preview.shot(id)].map((p) => p.catch(() => null)));
    const marker = image && map && st.phase === 'live' && mounted() && await window.HuskPageMarker.open(ui.place, {
      image, map, page: { title: st.title, url: st.at },
      send: (text, item) => hooks.send(id, text, item),
      add: (text, item) => hooks.attach(id, item, text),
      close: () => { st.marking = null; if (id === hooks.tab()) render(); },
    });
    st.starting = false;
    if (!marker) { hooks.toast('Could not capture the page.'); return; }
    st.marking = marker;
    if (id !== hooks.tab()) return;
    render();
    if (!st.web) away();
    marker.mounted();
  }

  // ── a web page's pictures, and the mouse and keyboard over them ──

  async function drew(id, ev) {
    const st = chats.get(id);
    try {
      if (st) {
        const picture = await createImageBitmap(new Blob([ev.data], { type: 'image/jpeg' }));
        freed(st);
        st.picture = picture;
        st.view = { width: ev.width, height: ev.height };
        if (id === hooks.tab()) redraw(st);
      }
    } catch (_) {}
    window.husk.preview.drawn(id);
  }
  function freed(st) { if (st.picture) st.picture.close(); return null; }
  function redraw(st) {
    if (!ui) return;
    const p = st.picture;
    ui.screen.width = p ? p.width : 1;
    ui.screen.height = p ? p.height : 1;
    if (p) ui.screen.getContext('2d').drawImage(p, 0, 0);
    fit(st, ui.place.getBoundingClientRect());
  }
  // The picture fills its place. While one of a new size is on its way, the last
  // one keeps its own, so the page is never squashed and clicks land where they look.
  function fit(st, rect) {
    const { width, height } = st.picture ? st.view : rect;
    const fits = Math.abs(width - rect.width) < 2 && Math.abs(height - rect.height) < 2;
    ui.screen.style.width = fits ? '' : `${width}px`;
    ui.screen.style.height = fits ? '' : `${height}px`;
  }

  function wireScreen() {
    const { screen, keys } = ui;
    const send = (event) => { const [id, st] = current(); if (id && st.web && st.phase === 'live') window.husk.preview.input(id, event); };
    const mods = (e) => ({ alt: e.altKey, shift: e.shiftKey, ctrl: e.ctrlKey || (MAC && e.metaKey), meta: !MAC && e.metaKey });
    const at = (e) => { const r = screen.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    // Moves and scrolls go out once a frame: the last place, and all the distance.
    const pending = {};
    let frame = 0;
    const later = (event) => {
      const had = pending[event.kind];
      pending[event.kind] = event.kind === 'wheel' && had ? { ...event, dx: had.dx + event.dx, dy: had.dy + event.dy } : event;
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; for (const kind of ['move', 'wheel']) if (pending[kind]) { const now = pending[kind]; delete pending[kind]; send(now); } });
    };
    const move = (e) => later({ kind: 'move', ...at(e), buttons: e.buttons, ...mods(e) });
    screen.addEventListener('mousemove', (e) => { if (!screen.dataset.down) move(e); });
    screen.addEventListener('mousedown', (e) => {
      e.preventDefault();
      keys.focus({ preventScroll: true });
      const count = e.detail;
      const [id, st] = current();
      if (id) touched(id, st);
      screen.dataset.down = '1';
      send({ kind: 'down', ...at(e), button: e.button, buttons: e.buttons, count, ...mods(e) });
      const up = (u) => {
        window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
        delete screen.dataset.down;
        send({ kind: 'up', ...at(u), button: u.button, buttons: u.buttons, count, ...mods(u) });
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
    screen.addEventListener('contextmenu', (e) => e.preventDefault());
    screen.addEventListener('wheel', (e) => { e.preventDefault(); const unit = e.deltaMode === 1 ? 32 : 1; later({ kind: 'wheel', ...at(e), dx: e.deltaX * unit, dy: e.deltaY * unit, ...mods(e) }); }, { passive: false });
    const key = (e, down) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && e.shiftKey) { if (down) { e.preventDefault(); ui.input.focus(); } return; }
      const mod = e.ctrlKey || e.metaKey;
      const [id] = current();
      if (down && (e.key === 'F5' || (mod && !e.shiftKey && e.key.toLowerCase() === 'r'))) { e.preventDefault(); e.stopPropagation(); window.husk.preview.go(id, 'reload'); return; }
      // Only editing keys go through with Ctrl; the rest stay Husk's own.
      if (/^F\d+$/.test(e.key) || (mod && (e.shiftKey || !/^(?:[acxyz]|Arrow\w+|Home|End|Backspace|Delete|Enter)$/i.test(e.key)) && !['Control', 'Meta', 'Shift'].includes(e.key))) return;
      e.preventDefault();
      e.stopPropagation();
      const stroke = { kind: 'key', down, key: e.key, code: e.code, vk: e.keyCode, ...mods(e) };
      // What is selected is read before a cut takes it away.
      if (down && mod && /^[cx]$/i.test(e.key)) window.husk.preview.copy(id).then((text) => { if (text) navigator.clipboard.writeText(text); }).catch(() => {}).then(() => send(stroke));
      else send(stroke);
    };
    keys.addEventListener('keydown', (e) => key(e, true));
    keys.addEventListener('keyup', (e) => key(e, false));
    // Text that comes without key presses: an input method, an emoji picker, dictation.
    const typed = () => { const text = keys.value; keys.value = ''; if (text) send({ kind: 'text', text }); };
    keys.addEventListener('input', (e) => { if (!e.isComposing) typed(); });
    keys.addEventListener('compositionend', typed);
    keys.addEventListener('paste', (e) => { e.preventDefault(); const text = e.clipboardData.getData('text/plain'); if (text) send({ kind: 'text', text }); });
  }

  // ── keeping the page in its place ──

  // A native view draws over the whole window, so it steps aside for anything
  // that opens above it and leaves a still picture in its place.
  function covered(rect) {
    for (let i = 0; i <= 6; i++) {
      for (let j = 0; j <= 8; j++) {
        const hit = document.elementFromPoint(rect.left + EDGE + (rect.width - 2 * EDGE) * i / 6, rect.top + EDGE + (rect.height - 2 * EDGE) * j / 8);
        if (hit && !ui.place.contains(hit)) return true;
      }
    }
    return false;
  }

  let looping = false;
  let native = ''; // the chat and address whose native view is up, with its place
  let anew = false; // a website started, maybe on a new machine that sends nothing yet
  function away() { if (native) { native = ''; window.husk.preview.hide(); } }
  function keepUp() {
    if (looping) return;
    looping = true;
    let still = false;
    let busy = false;
    let checked = 0;
    let web = ''; // the chat whose pictures are coming in
    let sized = '';
    let sizedAt = 0;
    const quiet = () => { if (web) { window.husk.preview.watch(web, false); web = ''; sized = ''; } };
    const clear = () => { if (still) { still = false; for (const n of ui.place.querySelectorAll('.pv-still')) if (n.parentElement === ui.place) n.remove(); } };
    const tick = async (now) => {
      const [id, st] = current();
      if (!id || !mounted() || (st.phase !== 'live' && !st.marking)) { looping = false; native = ' '; away(); quiet(); clear(); return; }
      requestAnimationFrame(tick);
      if (busy) return;
      const rect = ui.place.getBoundingClientRect();
      const there = rect.width > 2 && rect.height > 2;
      if (web && (web !== id || !there || !st.web)) quiet();
      if (!there || st.marking || st.web) { away(); if (still) clear(); }
      if (!there || (st.marking && !st.web)) return;
      if (st.web) {
        if (web !== id || anew) { web = id; anew = false; sized = ''; window.husk.preview.watch(id, true); }
        const size = { width: Math.round(rect.width), height: Math.round(rect.height), scale: window.devicePixelRatio || 1 };
        const key = Object.values(size).join();
        if (key !== sized && now - sizedAt > 150) { sized = key; sizedAt = now; window.husk.preview.size(id, size); }
        fit(st, rect);
        return;
      }
      if (now - checked > 90) {
        checked = now;
        const over = covered(rect);
        if (over && !still) {
          busy = true;
          const data = native ? await window.husk.preview.shot(id).catch(() => '') : '';
          if (data) { const img = el('img', 'pv-still'); img.alt = ''; img.src = data; await img.decode().catch(() => {}); window.HuskPageMarker.fit(img); ui.place.replaceChildren(img); }
          still = true; busy = false;
          away();
          return;
        }
        if (!over && still) { still = false; native = ''; }
      }
      if (still) return;
      const at = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
      const key = [id, st.url, ...Object.values(at)].join();
      if (key === native && !st.load) return;
      const same = native && native.startsWith(`${id},${st.url},`) && !st.load;
      native = key;
      if (same) { window.husk.preview.place({ key: id, rect: at }); return; }
      busy = true;
      const { load } = st;
      st.load = false;
      await window.husk.preview.show({ key: id, url: st.url, rect: at, load }).catch(() => {});
      for (const n of [...ui.place.children]) if (n.classList.contains('pv-still')) n.remove();
      busy = false;
    };
    requestAnimationFrame(tick);
  }

  return {
    configure(o) { Object.assign(hooks, o); },
    read, paint, arrive, visit, follow, ready,
    sync() { if (mounted()) sync(); },
    has: (id) => chats.has(id) && chats.get(id).phase === 'live',
    drop(id) { if (chats.has(id)) freed(chats.get(id)); chats.delete(id); window.husk.preview.drop(id); },
  };
})();
