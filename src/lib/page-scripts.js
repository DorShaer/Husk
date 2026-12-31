'use strict';

/* eslint-env browser */

// Code Husk runs inside a previewed page, in a world of its own that the page
// cannot reach. Each function is sent as text, so none may use this module.

// Whether a field takes a password, a code or a card.
function guarded(el) { return el.type === 'password' || /one-time-code|password|cc-/.test(el.autocomplete || ''); }

// Whether an element holds fields of its own that cannot be looked into.
function opaque(el) { return /^(?:i?frame|fencedframe|object|embed)$|-/i.test(el.tagName); }
// What has the keyboard, as deep as can be seen.
function active() {
  let el = Object.getOwnPropertyDescriptor(Document.prototype, 'activeElement').get.call(document);
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

// Keeps the recent frame times, long tasks and layout shifts, and whether anything
// was typed in a guarded field, or where it cannot be told.
function watch() {
  if (window.huskWatch) return;
  const w = window.huskWatch = { frames: [], long: [], shifts: [], refs: [] };
  let last = 0;
  const tick = (t) => {
    if (last && !document.hidden) w.frames.push([t, t - last]);
    if (w.frames.length > 8000) w.frames.splice(0, 4000);
    last = document.hidden ? 0 : t;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const observe = (type, take) => { try { new PerformanceObserver((l) => l.getEntries().forEach(take)).observe({ type, buffered: true }); } catch (_) {} };
  const keep = (list, entry) => { list.push(entry); if (list.length > 2000) list.splice(0, 1000); };
  observe('longtask', (e) => keep(w.long, [e.startTime, e.duration]));
  observe('layout-shift', (e) => { if (!e.hadRecentInput) keep(w.shifts, [e.startTime, e.value]); });
  addEventListener('beforeinput', (e) => { const el = e.composedPath()[0]; if (e.isTrusted && (guarded(el) || opaque(el) || !(el.isContentEditable || /^(?:INPUT|TEXTAREA)$/.test(el.tagName)))) w.typed = true; }, true);
  addEventListener('blur', (e) => { const el = e.target === window && active(); if (el && opaque(el)) w.typed = true; }, true);
}

// What a control is called, by everything that can name it on screen.
function called(el) {
  const words = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const by = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map((id) => { const n = document.getElementById(id); return n ? words(n.innerText) : ''; }).join(' ');
  const face = /^(?:submit|button|reset)$/.test(el.type || '') && el.tagName === 'INPUT' ? el.value : '';
  const seen = el.tagName === 'SELECT' ? '' : words(el.innerText) || words(face) || words(el.alt);
  const beside = el.labels && el.labels[0] ? words([...el.labels[0].childNodes].filter((n) => n !== el).map((n) => n.textContent).join(' ')) : '';
  const said = words(el.getAttribute('aria-label')) || words(by);
  const name = said && seen && said !== seen && !said.includes(seen) ? `${seen} (${said})` : said || seen || beside || words(el.placeholder) || words(el.title);
  const all = name || el.tagName.toLowerCase();
  return all.length > 80 ? `${all.slice(0, 79)}…` : all;
}

// What the page holds now, numbering what can be used. from is where in the
// page's text to start.
function read(from) {
  const w = window.huskWatch || { frames: [], long: [], shifts: [], refs: [] };
  const box = (el) => el.getBoundingClientRect();
  const visible = (el) => { const r = box(el); const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.opacity !== '0'; };
  const words = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
  w.refs = [...document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=menuitem],[onclick],[contenteditable=true]')].filter(visible).slice(0, 80);
  const elements = w.refs.map((el, i) => {
    const r = box(el);
    const label = called(el);
    const menu = el.tagName === 'SELECT';
    const value = guarded(el) ? '' : menu ? [...el.selectedOptions].map((c) => words(c.text, 40)).join(', ') : 'value' in el && !/^(button|submit)$/.test(el.type || '') ? words(el.value, 60) : '';
    const choices = menu ? ` choices: ${[...el.options].slice(0, 30).map((c) => words(c.text, 40)).join(' | ')}` : '';
    const off = r.bottom < 0 || r.top > innerHeight;
    return `${i + 1}. ${el.tagName.toLowerCase()}${el.type && !menu ? `[${el.type}]` : ''} "${label}"${value ? ` value "${value}"` : ''}${el.checked ? ' checked' : ''}${el.disabled ? ' disabled' : ''}${off ? ' (off screen)' : ''}${choices}`;
  });
  w.names = w.refs.map(called);
  // Text a person can see: drawn, opaque, of a readable size, not left or above the page.
  const seen = new Map();
  const shows = (el) => {
    if (!seen.has(el)) {
      const r = box(el);
      seen.set(el, !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) && r.width > 1 && r.height > 1 && r.right + scrollX > 0 && r.bottom + scrollY > 0
        && parseFloat(getComputedStyle(el).fontSize) >= 5 && (!el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })));
    }
    return seen.get(el);
  };
  const parts = [];
  let length = 0;
  if (document.body) {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n && length < 200000; n = walk.nextNode()) {
      const t = n.data.trim();
      if (t && n.parentElement && shows(n.parentElement)) { parts.push(t); length += t.length + 1; }
    }
  }
  const text = words(parts.join(' '), 200000);
  const start = Math.min(Math.max(0, from || 0), text.length);
  const since = performance.now() - 30000;
  const recent = (list) => list.filter((e) => e[0] > since);
  const frames = recent(w.frames).map((f) => f[1]);
  const total = frames.reduce((a, b) => a + b, 0);
  return {
    title: words(document.title, 200), url: location.href, width: innerWidth, height: innerHeight, scroll: Math.round(scrollY), full: document.documentElement.scrollHeight,
    text: text.slice(start, start + 6000), start, length: text.length, elements,
    seconds: Math.round(total / 1000), fps: total ? Math.round(frames.length * 1000 / total) : 0,
    slow: frames.filter((f) => f > 50).length, worst: Math.round(Math.max(0, ...frames)),
    long: recent(w.long).length, longest: Math.round(Math.max(0, ...recent(w.long).map((l) => l[1]))),
    shift: Math.round(recent(w.shifts).reduce((a, s) => a + s[1], 0) * 1000) / 1000,
  };
}

// Brings a numbered element into view and says where its middle is, and whether
// it still says what it said when it was numbered.
function locate(n) {
  const w = window.huskWatch || {};
  const el = (w.refs || [])[n - 1];
  if (!el || !el.isConnected) return null;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const label = called(el);
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  let top = document.elementFromPoint(x, y);
  while (top && top.shadowRoot && top.shadowRoot.elementFromPoint(x, y) && top.shadowRoot.elementFromPoint(x, y) !== top) top = top.shadowRoot.elementFromPoint(x, y);
  const wrap = top && top.closest('label');
  return {
    x: Math.round(x), y: Math.round(y), width: Math.round(r.width), height: Math.round(r.height), label, covered: !!top && !el.contains(top) && !top.contains(el) && !(wrap && wrap.control === el), changed: !!w.names && w.names[n - 1] !== label,
    secret: guarded(el),
    // Whether it takes text, and whether using it sends a form.
    field: el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(?:submit|button|reset|image|checkbox|radio|file|range|color|hidden)$/.test(el.type)),
    submits: !!el.form && /^(?:submit|image)$/.test(el.type || ''),
    menu: el.tagName === 'SELECT',
    button: el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' || (el.tagName === 'INPUT' && /^(?:submit|button|image)$/.test(el.type)),
    lang: ((el.closest('[lang]') || {}).lang || '').slice(0, 20),
  };
}

// The choice of a numbered menu that reads like a text: { index, text }, or null.
function option(n, text) {
  const el = ((window.huskWatch || {}).refs || [])[n - 1];
  if (!el || el.tagName !== 'SELECT') return null;
  const words = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const want = words(text);
  const open = [...el.options].filter((c) => !c.disabled);
  const pick = open.find((c) => words(c.text) === want) || open.find((c) => words(c.value) === want) || (want && open.find((c) => words(c.text).includes(want)));
  return pick ? { index: pick.index, text: pick.text } : null;
}

// Picks that choice, while it still reads the same. Whether it was there.
function choose(n, index, text) {
  const el = ((window.huskWatch || {}).refs || [])[n - 1];
  const pick = el && el.tagName === 'SELECT' && el.options[index];
  if (!pick || pick.disabled || pick.text !== text) return false;
  if (el.selectedIndex !== index) {
    el.selectedIndex = index;
    for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
  }
  return true;
}

// Whether anything private was typed since this was last asked, or what has the
// keyboard is private: a guarded field, or one that cannot be looked into.
function secret() {
  const w = window.huskWatch || {};
  const { typed } = w;
  w.typed = false;
  if (typed) return true;
  const el = active();
  return !!el && el !== document.body && (opaque(el) || guarded(el));
}

// Draws the list of a menu field in the page itself, where a picture of the page
// shows it. The browser's own list is a window apart.
function menus() {
  if (window.huskMenus) return;
  window.huskMenus = true;
  let open = null; // { host, root, field, rows, at }
  const plain = (el) => !!el && el.tagName === 'SELECT' && !el.multiple && el.size < 2 && !el.disabled;
  const close = () => { if (open) { open.host.remove(); open = null; } };
  const light = (at) => { open.at = at; open.rows.forEach((row, i) => { row.style.background = i === at ? 'SelectedItem' : 'transparent'; row.style.color = i === at ? 'SelectedItemText' : row.dataset.off ? 'GrayText' : 'inherit'; }); if (open.rows[at]) open.rows[at].scrollIntoView({ block: 'nearest' }); };
  function pick(i) {
    const { field } = open;
    if (field.options[i].disabled) return;
    close();
    if (field.selectedIndex === i) return;
    field.selectedIndex = i;
    for (const type of ['input', 'change']) field.dispatchEvent(new Event(type, { bubbles: true }));
  }
  function show(field) {
    close();
    const face = getComputedStyle(field);
    const r = field.getBoundingClientRect();
    const host = document.createElement('div');
    const below = innerHeight - r.bottom - 8;
    const up = below < 160 && r.top > below;
    host.style.cssText = `all:initial;position:fixed;z-index:2147483646;left:${Math.max(4, r.left)}px;${up ? `bottom:${innerHeight - r.top + 3}px` : `top:${r.bottom + 3}px`};color-scheme:${face.colorScheme}`;
    const root = host.attachShadow({ mode: 'closed' });
    const list = document.createElement('div');
    list.style.cssText = `box-sizing:border-box;min-width:${r.width}px;max-width:${innerWidth - Math.max(4, r.left) - 8}px;max-height:${Math.max(96, Math.min(320, up ? r.top - 11 : below))}px;overflow:auto;padding:4px;border:1px solid color-mix(in srgb, CanvasText 18%, transparent);border-radius:8px;background:Canvas;color:CanvasText;box-shadow:0 8px 28px rgba(0,0,0,.22);font:${face.fontWeight} ${face.fontSize}/1.35 ${face.fontFamily};cursor:default`;
    const rows = [];
    let group = null;
    [...field.options].slice(0, 1000).forEach((c, i) => {
      const held = c.parentElement !== field && c.parentElement;
      if (held && held !== group) { const head = document.createElement('div'); head.textContent = held.label; head.style.cssText = 'padding:6px 10px 3px;font-size:.86em;opacity:.65'; list.append(head); }
      group = held;
      const row = document.createElement('div');
      row.textContent = c.text;
      row.dataset.at = i;
      if (c.disabled) row.dataset.off = 1;
      row.style.cssText = 'padding:5px 10px;border-radius:5px;overflow:hidden;text-overflow:ellipsis;white-space:pre';
      rows.push(row);
      list.append(row);
    });
    root.append(list);
    document.documentElement.append(host);
    open = { host, root, field, rows, at: -1 };
    light(field.selectedIndex);
  }
  const active = () => { let el = document.activeElement; while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement; return el; };
  const mine = (e) => !!open && e.composedPath()[0] === open.host;
  const row = (e) => { const n = open.root.elementFromPoint(e.clientX, e.clientY); return n && n.dataset.at ? Number(n.dataset.at) : -1; };
  addEventListener('mousedown', (e) => {
    if (!e.isTrusted || e.button) return;
    if (mine(e)) { e.preventDefault(); e.stopImmediatePropagation(); const i = row(e); if (i !== -1) pick(i); return; }
    const was = open && open.field;
    close();
    const field = e.composedPath().find((n) => n.tagName === 'SELECT');
    if (!plain(field)) return;
    e.preventDefault();
    field.focus();
    if (field !== was) show(field);
  }, true);
  for (const type of ['pointerdown', 'pointerup', 'mouseup', 'click']) addEventListener(type, (e) => { if (mine(e)) e.stopImmediatePropagation(); }, true);
  addEventListener('mousemove', (e) => { if (mine(e)) { const i = row(e); if (i !== -1 && i !== open.at) light(i); } }, true);
  addEventListener('keydown', (e) => {
    if (!e.isTrusted) return;
    if (!open) {
      if ((e.key === ' ' || (e.altKey && /^Arrow(?:Up|Down)$/.test(e.key))) && plain(active())) { e.preventDefault(); show(active()); }
      return;
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (e.key === 'Tab') { close(); return; }
    if (!step && !['Enter', ' ', 'Escape'].includes(e.key)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.key === 'Escape') close();
    else if (step) { let at = open.at + step; while (open.rows[at] && open.rows[at].dataset.off) at += step; if (open.rows[at]) light(at); } else if (open.at !== -1) pick(open.at);
  }, true);
  for (const type of ['scroll', 'resize', 'blur']) addEventListener(type, close, true);
}

// The control that has the keyboard, and whether it takes text.
function focused() {
  let el = Object.getOwnPropertyDescriptor(Document.prototype, 'activeElement').get.call(document);
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body) return { label: '', field: false };
  return { label: called(el), field: el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(?:submit|button|reset|image|checkbox|radio|file|range|color)$/.test(el.type)) };
}

// The agent's cursor, drawn over the page: a name beside it, a ring when it presses
// and a frame around what it uses. at: { x, y, width?, height?, label?, press?, color? } moves it, 'hide' and 'show' keep
// it out of a picture, null takes it away.
function pointer(at) {
  const id = 'husk-agent-pointer';
  let host = document.getElementById(id);
  if (at === null) { if (host) host.remove(); return; }
  if (typeof at === 'string') { if (host) host.style.visibility = at === 'hide' ? 'hidden' : 'visible'; return; }
  const NS = 'http://www.w3.org/2000/svg';
  if (!host) {
    host = document.createElement('div');
    host.id = id;
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all:initial;position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;transition:transform .42s cubic-bezier(.22,.9,.3,1)';
    host.style.transform = `translate(${innerWidth * 0.6}px,${innerHeight * 0.7}px)`;
    const ring = document.createElement('div');
    ring.style.cssText = 'position:absolute;left:-15px;top:-15px;width:30px;height:30px;border-radius:50%;opacity:0';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.style.cssText = 'position:absolute;left:-3px;top:-2px;width:24px;height:24px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))';
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M3 2l16.5 6.4-7 2.7-2.7 7z');
    path.setAttribute('stroke', '#fff'); path.setAttribute('stroke-width', '1.6'); path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    const name = document.createElement('div');
    name.style.cssText = 'position:absolute;left:16px;top:17px;padding:2px 8px;border-radius:999px;color:#fff;font:500 11px/16px system-ui,sans-serif;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,.3)';
    const frame = document.createElement('div');
    frame.style.cssText = 'position:absolute;box-sizing:border-box;border-radius:9px;opacity:0;transition:opacity .2s .3s';
    host.append(ring, svg, name, frame);
    document.documentElement.append(host);
    host.getBoundingClientRect();
  }
  const [ring, svg, name, frame] = host.children;
  const color = /^#[0-9a-f]{6}$/i.test(at.color || '') ? at.color : '#4f46e5';
  svg.firstChild.setAttribute('fill', color);
  name.style.background = color;
  ring.style.background = color;
  // It shows once the cursor is there, and never slides along with it.
  if (!at.press) frame.style.opacity = '0';
  if (at.width) {
    Object.assign(frame.style, { left: `${-at.width / 2 - 4}px`, top: `${-at.height / 2 - 4}px`, width: `${at.width + 8}px`, height: `${at.height + 8}px`, border: `2px solid ${color}`, boxShadow: `0 0 0 5px ${color}2e` });
    if (at.press) frame.style.opacity = '1';
  }
  name.textContent = at.label || '';
  name.style.display = at.label ? 'block' : 'none';
  const wide = name.offsetWidth + 24;
  name.style.left = at.x + wide > innerWidth ? `${-name.offsetWidth - 4}px` : '16px';
  host.style.visibility = 'visible';
  host.style.transform = `translate(${at.x}px,${at.y}px)`;
  if (at.press) ring.animate([{ opacity: 0.45, transform: 'scale(.35)' }, { opacity: 0, transform: 'scale(1.5)' }], { duration: 420, easing: 'ease-out' });
}

// What an element is called, what it says and how it looks.
function describe(el) {
  const words = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
  const tag = el.tagName.toLowerCase();
  const text = words(tag === 'select' ? (el.selectedOptions[0] || {}).text : el.innerText, 200);
  const kinds = { img: 'Image', svg: 'Icon', video: 'Video', canvas: 'Drawing', input: 'Field', textarea: 'Field', select: 'Menu', button: 'Button', a: 'Link', nav: 'Navigation', header: 'Header', footer: 'Footer', form: 'Form', table: 'Table', ul: 'List', ol: 'List', iframe: 'Frame' };
  const name = words(el.getAttribute('aria-label') || text || el.getAttribute('alt') || el.getAttribute('placeholder') || el.getAttribute('title'), 60) || kinds[tag] || 'Section';
  const step = (n) => {
    if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) return `#${n.id}`;
    const classes = [...n.classList].filter((c) => /^[A-Za-z][\w-]*$/.test(c)).slice(0, 2).map((c) => `.${c}`).join('');
    const twins = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [];
    return n.tagName.toLowerCase() + classes + (twins.length > 1 ? `:nth-of-type(${twins.indexOf(n) + 1})` : '');
  };
  const path = [];
  for (let n = el; n && n !== document.body && n !== document.documentElement && path.length < 5; n = n.parentElement) { path.unshift(step(n)); if (path[0][0] === '#') break; }
  const r = el.getBoundingClientRect();
  const c = getComputedStyle(el);
  const clear = /^(?:rgba\(0, 0, 0, 0\)|transparent)$/;
  const style = [`color ${c.color}`, clear.test(c.backgroundColor) ? '' : `background ${c.backgroundColor}`, `font ${c.fontWeight} ${c.fontSize}/${c.lineHeight} ${words(c.fontFamily.split(',')[0], 40)}`, `padding ${c.padding}`, `margin ${c.margin}`, c.borderRadius === '0px' ? '' : `radius ${c.borderRadius}`, `display ${c.display}`].filter(Boolean).join('; ');
  return { name, tag, text, selector: path.join(' > ') || tag, box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }, style };
}

// What the page shows, for pointing at a still of it: every element that is on top
// somewhere, with what holds it, and which one is on top in each cell of a grid.
function survey(cell) {
  const elements = [];
  const known = new Map(); // element -> its place in the list
  const put = (el) => { const node = !el || el === document.documentElement ? document.body : el; if (!known.has(node)) { known.set(node, elements.length); elements.push(node); } return known.get(node); };
  const above = (el) => el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null);
  const top = (x, y) => { let el = document.elementFromPoint(x, y); while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; } return el; };
  const columns = Math.ceil(innerWidth / cell);
  const grid = [];
  for (let y = 0; y < innerHeight; y += cell) for (let x = 0; x < innerWidth; x += cell) grid.push(put(top(Math.min(x + cell / 2, innerWidth - 1), Math.min(y + cell / 2, innerHeight - 1))));
  for (let i = 0; i < elements.length && elements.length < 3000; i++) if (elements[i] !== document.body && above(elements[i])) put(above(elements[i]));
  return { width: innerWidth, height: innerHeight, cell, columns, grid, elements: elements.map((el) => { const held = el === document.body ? null : above(el); return { ...describe(el), parent: held && known.has(held) ? known.get(held) : -1 }; }) };
}

// The pointer shape the page asks for at a point.
function cursor(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el) return 'default';
  const c = getComputedStyle(el).cursor;
  if (c !== 'auto') return c.split(',').pop().trim();
  return el.closest('a[href]') ? 'pointer' : /^(INPUT|TEXTAREA)$/.test(el.tagName) || [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) ? 'text' : 'default';
}

const literal = (value) => JSON.stringify(value === undefined ? null : value).replace(/[<>\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const call = (fn, args) => `(${fn})(${args.map(literal).join(',')})`;
const script = (fn, ...args) => call(fn, args);
const using = (helper, fn, ...args) => `(() => { ${helper}\nreturn ${call(fn, args)}; })()`;

const CELL = 8;
const PRIVATE = [guarded, opaque, active].join('\n');
module.exports = {
  watch: () => using(PRIVATE, watch), menus: () => script(menus), read: (from) => using(`${called}\n${guarded}`, read, from), locate: (n) => using(`${called}\n${guarded}`, locate, n), focused: () => using(called, focused),
  option: (n, text) => script(option, n, text), choose: (n, index, text) => script(choose, n, index, text), secret: () => using(PRIVATE, secret), pointer: (at) => script(pointer, at), cursor: (x, y) => script(cursor, x, y), survey: () => using(describe, survey, CELL),
};
