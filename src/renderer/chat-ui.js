// Husk chat pane: the native thread a chat-mode tab shows in place of its xterm.
//
// The thread state lives in the reducer from src/lib/chat-events.js, loaded
// in-page as window.HuskChatEvents (the window.husk.chat bridge is the
// fallback). This file only paints that state. Painting
// is incremental and keyed by each item's stable key: an item's node is built
// once and patched when its signature changes, so a streaming reply re-renders
// one block per frame and never the whole thread.
//
// Every agent string reaches the DOM through textContent or the markdown
// renderer, which builds nodes the same way. Icons are built with
// createElementNS from the static tables below.
(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const NEAR_BOTTOM_PX = 40;
  const OUTPUT_CAP = 200000;
  const DIFF_CELL_CAP = 250000;

  // [tag, attrs] lists, drawn on a 24px stroke grid like the rest of the app.
  const ICONS = {
    execute: [['path', { d: 'M4 17l6-5-6-5' }], ['path', { d: 'M12 19h8' }]],
    read: [['path', { d: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z' }], ['path', { d: 'M14 3v5h5' }], ['path', { d: 'M9 13h6M9 17h4' }]],
    edit: [['path', { d: 'M12 20h9' }], ['path', { d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z' }]],
    fetch: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M3 12h18' }], ['path', { d: 'M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18' }]],
    think: [['path', { d: 'M9 18h6M10 21h4' }], ['path', { d: 'M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z' }]],
    other: [['path', { d: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z' }]],
    // The Brain page's own icon, as in the navigation rail.
    chevron: [['path', { d: 'M9 6l6 6-6 6' }]],
    send: [['path', { d: 'M12 19V5' }], ['path', { d: 'M5 12l7-7 7 7' }]],
    stop: [['rect', { x: '7', y: '7', width: '10', height: '10', rx: '1.5', fill: 'currentColor' }]],
    attach: [['path', { d: 'M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48' }]],
    shield: [['path', { d: 'M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z' }], ['path', { d: 'M12 8v5' }], ['path', { d: 'M12 16h.01' }]],
    plan: [['path', { d: 'M9 6h11M9 12h11M9 18h11' }], ['path', { d: 'M4 6h.01M4 12h.01M4 18h.01' }]],
    check: [['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]],
    cross: [['path', { d: 'M7 7l10 10M17 7L7 17' }]],
    copy: [['rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' }], ['path', { d: 'M5 15V6a2 2 0 0 1 2-2h8' }]],
    rerun: [['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }], ['path', { d: 'M3 3v5h5' }]],
    terminal: [['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], ['path', { d: 'M7 9l3 3-3 3' }], ['path', { d: 'M12 15h5' }]],
    down: [['path', { d: 'M6 9l6 6 6-6' }]],
    find: [['circle', { cx: '11', cy: '11', r: '7' }], ['path', { d: 'M20 20l-3.6-3.6' }]],
    open: [['path', { d: 'M14 4h6v6' }], ['path', { d: 'M20 4l-9 9' }], ['path', { d: 'M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4' }]],
    diff: [['path', { d: 'M12 4v9M7.5 8.5h9M7.5 19h9' }]],
    mark: [['path', { d: 'M9 4.5H6.5a2 2 0 0 0-2 2V9M15 4.5h2.5a2 2 0 0 1 2 2V9M9 19.5H6.5a2 2 0 0 1-2-2V15M11.5 11.5l8.5 3-3.7 1.8-1.8 3.7z' }]],
    alert: [['path', { d: 'M12 4.5l8.5 14.5h-17zM12 10v4M12 16.5h.01' }]],
    globe: [['path', { d: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM3.5 12h17M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5S9.7 5.9 12 3.5' }]],
    agent: [['circle', { cx: '12', cy: '8', r: '3.5' }], ['path', { d: 'M5 19.5c.8-3.4 3.6-5.5 7-5.5s6.2 2.1 7 5.5' }]],
    workflow: [['rect', { x: '3', y: '9', width: '6', height: '6', rx: '1.5' }], ['rect', { x: '15', y: '4', width: '6', height: '6', rx: '1.5' }], ['rect', { x: '15', y: '14', width: '6', height: '6', rx: '1.5' }], ['path', { d: 'M9 12h2.5M15 7h-1.5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2H15' }]],
    eye: [['path', { d: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z' }], ['circle', { cx: '12', cy: '12', r: '2.5' }]],
    pr: [['circle', { cx: '6', cy: '6', r: '2.5' }], ['circle', { cx: '6', cy: '18', r: '2.5' }], ['circle', { cx: '18', cy: '18', r: '2.5' }], ['path', { d: 'M6 8.5v7M18 15.5V10a4 4 0 0 0-4-4h-2' }]],
  };

  function icon(name, cls) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (cls) svg.setAttribute('class', cls);
    for (const [tag, attrs] of ICONS[name] || ICONS.other) {
      const n = document.createElementNS(SVG_NS, tag);
      for (const k of Object.keys(attrs)) n.setAttribute(k, attrs[k]);
      svg.appendChild(n);
    }
    return svg;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  // Click a chat image to see it full size. One reused overlay; Escape or a
  // click anywhere on it closes.
  let imageLightbox = null;
  function openImageLightbox(src) {
    if (!src) return;
    if (!imageLightbox) {
      imageLightbox = el('div', 'chat-lightbox');
      imageLightbox.addEventListener('click', closeImageLightbox);
      imageLightbox.appendChild(document.createElement('img'));
      document.body.appendChild(imageLightbox);
    }
    imageLightbox.firstChild.src = src;
    imageLightbox.classList.add('is-open');
  }
  function closeImageLightbox() { if (imageLightbox) imageLightbox.classList.remove('is-open'); }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeImageLightbox(); });
  function makeViewable(img) {
    img.classList.add('chat-img-view');
    img.addEventListener('click', () => openImageLightbox(img.src));
  }

  function str(v) { return v === null || v === undefined ? '' : String(v); }
  function basename(p) { return str(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || str(p); }

  function md(text) {
    if (window.HuskChatMd && typeof window.HuskChatMd.render === 'function') return window.HuskChatMd.render(text);
    return document.createTextNode(str(text));
  }

  function cap(s) {
    const t = str(s);
    return t.length > OUTPUT_CAP ? t.slice(0, OUTPUT_CAP) + '\n\n[output truncated]' : t;
  }

  function prettyInput(input) {
    if (input === undefined || input === null) return '';
    if (typeof input === 'string') return input;
    if (typeof input === 'object' && typeof input.command === 'string' && Object.keys(input).length <= 2) return input.command;
    try { return JSON.stringify(input, null, 2); } catch (_) { return str(input); }
  }

  function fmtDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return (ms / 1000).toFixed(1) + 's';
    const s = Math.round(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    return m + 'm ' + (s % 60) + 's';
  }

  function fmtCost(usd) {
    if (typeof usd !== 'number' || !isFinite(usd)) return '';
    if (usd > 0 && usd < 0.01) return '$' + usd.toFixed(4);
    return '$' + usd.toFixed(2);
  }

  // ─── diff ──────────────────────────────────────────────────────────────────

  // Line diff of old against new: the shared head and tail are trimmed first,
  // then the middle runs through an LCS table when it is small enough. A huge
  // middle shows as a straight replacement, which is still correct, only less
  // granular.
  function lineDiff(oldText, newText) {
    // A final newline ends the last line rather than opening an empty one.
    const lines = (t) => { const v = str(t); return v === '' ? [] : v.replace(/\n$/, '').split('\n'); };
    const a = oldText === null || oldText === undefined ? [] : lines(oldText);
    const b = lines(newText);
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let q = 0;
    while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
    const ops = [];
    for (let k = 0; k < p; k++) ops.push([' ', a[k]]);
    const am = a.slice(p, a.length - q);
    const bm = b.slice(p, b.length - q);
    if (am.length * bm.length > 0 && am.length * bm.length <= DIFF_CELL_CAP) {
      const n = am.length, m = bm.length;
      const t = new Array(n + 1);
      for (let x = 0; x <= n; x++) t[x] = new Uint32Array(m + 1);
      for (let x = n - 1; x >= 0; x--) for (let y = m - 1; y >= 0; y--) {
        t[x][y] = am[x] === bm[y] ? t[x + 1][y + 1] + 1 : Math.max(t[x + 1][y], t[x][y + 1]);
      }
      let x = 0, y = 0;
      while (x < n && y < m) {
        if (am[x] === bm[y]) { ops.push([' ', am[x]]); x++; y++; }
        else if (t[x + 1][y] >= t[x][y + 1]) { ops.push(['-', am[x]]); x++; }
        else { ops.push(['+', bm[y]]); y++; }
      }
      while (x < n) ops.push(['-', am[x++]]);
      while (y < m) ops.push(['+', bm[y++]]);
    } else {
      for (const l of am) ops.push(['-', l]);
      for (const l of bm) ops.push(['+', l]);
    }
    for (let k = a.length - q; k < a.length; k++) ops.push([' ', a[k]]);
    return ops;
  }

  // Unchanged runs longer than two context windows fold to a marker, the way a
  // unified diff only shows the lines around each change.
  function foldContext(ops, ctx) {
    const out = [];
    let k = 0;
    while (k < ops.length) {
      if (ops[k][0] !== ' ') { out.push(ops[k]); k++; continue; }
      let e = k; while (e < ops.length && ops[e][0] === ' ') e++;
      const run = e - k;
      const lead = k === 0 ? 0 : ctx;
      const trail = e === ops.length ? 0 : ctx;
      if (run > lead + trail + 1) {
        for (let z = k; z < k + lead; z++) out.push(ops[z]);
        out.push(['@', (run - lead - trail) + ' unchanged lines']);
        for (let z = e - trail; z < e; z++) out.push(ops[z]);
      } else {
        for (let z = k; z < e; z++) out.push(ops[z]);
      }
      k = e;
    }
    return out;
  }

  // Slash commands a CLI answers with an interface of its own (a picker, a
  // manager, a form) and ones that act on the running conversation. The first
  // kind opens in the CLI; the second always goes to the agent in this chat.
  const CLI_OWN = new Set(['mcp', 'config', 'settings', 'permissions', 'agents', 'hooks', 'plugin', 'plugins', 'status', 'doctor', 'memory', 'theme', 'statusline', 'terminal-setup', 'ide', 'vim', 'privacy-settings', 'install-github-app', 'tools', 'extensions', 'auth']);
  const CONVERSATION = new Set(['clear', 'compact', 'context', 'cost', 'usage', 'rewind', 'resume', 'export', 'model', 'effort', 'fast', 'plan', 'review', 'init', 'add-dir', 'help', 'login', 'logout']);

  // What an empty chat offers to start with: things worth asking of any project.
  const STARTERS = [
    ['Explain this project', 'Read through this project and explain what it does, how it is laid out, and where I should start.'],
    ['Review my changes', 'Review my uncommitted changes. Point out bugs, risks and anything unclear, most serious first.'],
    ['Find a bug', 'Look for a likely bug in this project. Show me where it is and why, and propose a fix. Do not change anything yet.'],
    ['Write tests', 'Find the part of this project with the least test coverage and write tests for it.'],
  ];

  function renderDiff(d) {
    const box = el('div', 'chat-diff');
    const ops = lineDiff(d.oldText, d.newText);
    let add = 0, del = 0;
    for (const o of ops) { if (o[0] === '+') add++; else if (o[0] === '-') del++; }
    const head = el('div', 'chat-diff-head');
    head.appendChild(el('span', 'chat-diff-path', d.path || 'file'));
    if (d.oldText === null || d.oldText === undefined) head.appendChild(el('span', 'chat-diff-tag', 'new'));
    const stats = el('span', 'chat-diff-stats');
    stats.appendChild(el('span', 'chat-diff-add', '+' + add));
    stats.appendChild(el('span', 'chat-diff-del', '-' + del));
    head.appendChild(stats);
    box.appendChild(head);
    const body = el('div', 'chat-diff-body');
    for (const [sign, text] of foldContext(ops, 3)) {
      const row = el('div', 'chat-diff-line' + (sign === '+' ? ' is-add' : sign === '-' ? ' is-del' : sign === '@' ? ' is-gap' : ''));
      row.appendChild(el('span', 'chat-diff-sign', sign === '@' ? '' : sign));
      row.appendChild(el('span', 'chat-diff-text', text));
      body.appendChild(row);
    }
    box.appendChild(body);
    return box;
  }

  // ─── item signatures ───────────────────────────────────────────────────────

  // Cheap fingerprint of what an item would paint. A node is patched only when
  // its fingerprint moves, so an idle thread costs one string per item a frame.
  function sigOf(it, pending, waiting) {
    switch (it.kind) {
      case 'user': return 'u:' + str(it.at);
      case 'text': return str(it.at) + '|' + (it.open ? 'o' : 'c') + (it.final ? 'f' : '') + str(it.text).length + ':' + str(it.text).slice(-24);
      case 'thought': return (it.open ? 'o' : 'c') + (it.final ? 'f' : '') + str(it.text).length + ':' + str(it.text).slice(-24);
      case 'tool': return [it.status, it.title, it.toolKind, it.detail, str(it.output).length,
        Array.isArray(it.diffs) ? it.diffs.length : 0, it.input === undefined ? 0 : 1,
        Array.isArray(it.locations) ? it.locations.length : 0, it.startedAt, it.endedAt, waiting && waiting.has(it.id) ? 'w' : ''].join('|');
      case 'permission': return str(it.decision) + '|' + (pending.indexOf(it.requestId) !== -1 ? 'p' : 'x');
      case 'plan': try { return JSON.stringify(it.entries || []); } catch (_) { return String(Date.now()); }
      case 'changes': return (Array.isArray(it.files) ? it.files.length : 0) + '|' + it.adds + '|' + it.dels;
      case 'pr': { const c = it.checks || {}; return [it.number, it.title, c.state, c.failed, c.pending, c.total].join('|'); }
      default: return it.job ? 'm' + str(it.text) : 'm';
    }
  }

  // "ctx 2%" for a { used, size } token count, or null when there is none.
  function usageLabel(usage) {
    const used = Number(usage && usage.used);
    const size = Number(usage && usage.size);
    if (!isFinite(used) || !isFinite(size) || size <= 0 || used < 0) return null;
    const pct = (used / size) * 100;
    const shown = used > 0 && pct < 1 ? '<1' : String(Math.min(100, Math.round(pct)));
    return { text: 'ctx ' + shown + '%', title: used.toLocaleString() + ' of ' + size.toLocaleString() + ' context tokens used' };
  }

  // "3.2K" for 3200 tokens: one decimal under a hundred units, none above,
  // and a trailing ".0" dropped so round numbers read as "10K".
  function fmtTokens(nArg) {
    const n = Number(nArg);
    if (!isFinite(n) || n < 0) return '';
    const unit = (v, suffix) => {
      const r = v >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
      return String(r).replace(/\.0$/, '') + suffix;
    };
    if (n < 1000) return String(Math.round(n));
    if (n < 1e6) return unit(n / 1000, 'K');
    return unit(n / 1e6, 'M');
  }

  // "3.2K / 128K" for the top bar's context counter, or null without usage.
  function contextLabel(usage) {
    const used = Number(usage && usage.used);
    const size = Number(usage && usage.size);
    if (!isFinite(used) || !isFinite(size) || size <= 0 || used < 0) return null;
    return { text: fmtTokens(used) + ' / ' + fmtTokens(size), title: used.toLocaleString() + ' of ' + size.toLocaleString() + ' context tokens used' };
  }

  function clock(d) {
    const p = (x) => (x < 10 ? '0' : '') + x;
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function timestampValue(value) {
    let ms = typeof value === 'number' ? value : Date.parse(str(value));
    if (!Number.isFinite(ms) || ms <= 0) return 0;
    if (ms < 1e11) ms *= 1000;
    return ms;
  }

  function messageTime(value) {
    const ms = timestampValue(value);
    if (!ms) return null;
    const date = new Date(ms);
    const today = new Date();
    const isToday = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
    const day = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    const label = isToday ? clock(date) : `${day}${date.getFullYear() === today.getFullYear() ? '' : ', ' + date.getFullYear()} · ${clock(date)}`;
    const time = el('time', 'chat-message-time', label);
    time.dateTime = date.toISOString();
    time.title = date.toLocaleString();
    return time;
  }

  // ─── composer autocomplete (pure) ──────────────────────────────────────────

  // Commands list everything that matches (the popover scrolls); files are
  // capped since a repo can hold thousands.
  const AC_MAX = 8;
  const AC_MAX_COMMANDS = 500;
  const AC_MAX_FILES = 40;

  function clampCaret(value, caret) {
    const n = typeof caret === 'number' && isFinite(caret) ? caret : value.length;
    return Math.max(0, Math.min(value.length, n));
  }

  function tokenEnd(value, from) {
    let end = from;
    while (end < value.length && !/\s/.test(value[end])) end++;
    return end;
  }

  // A slash command is the leading token of a line: the caret sits in a run
  // that starts with "/" at the start of the input or right after a newline.
  // Returns { start, end, query } over that token, or null.
  function slashContext(valueArg, caretArg) {
    const value = str(valueArg);
    const caret = clampCaret(value, caretArg);
    const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
    const head = value.slice(lineStart, caret);
    if (!/^\/\S*$/.test(head)) return null;
    return { start: lineStart, end: tokenEnd(value, caret), query: head.slice(1) };
  }

  // A file mention is the word under the caret when it starts with "@" after
  // whitespace or at the start of the input. Returns { start, end, query }.
  function mentionContext(valueArg, caretArg) {
    const value = str(valueArg);
    const caret = clampCaret(value, caretArg);
    const m = /(^|\s)@([^\s@]*)$/.exec(value.slice(0, caret));
    if (!m) return null;
    const start = caret - m[2].length - 1;
    return { start, end: tokenEnd(value, caret), query: m[2] };
  }

  function commandName(c) { return str(c && c.name).replace(/^\/+/, '').trim(); }

  // Commands whose name starts with the query, case-insensitive, in the order
  // the agent advertised them, one row per name.
  function matchCommands(commands, queryArg, limitArg) {
    const limit = limitArg || AC_MAX;
    const q = str(queryArg).toLowerCase();
    const seen = new Set();
    const out = [];
    for (const c of Array.isArray(commands) ? commands : []) {
      const name = commandName(c);
      if (!name || seen.has(name) || !name.toLowerCase().startsWith(q)) continue;
      seen.add(name);
      out.push({ name, description: str(c && c.description) });
      if (out.length >= limit) break;
    }
    return out;
  }

  // Subsequence score of query in target, higher is better, null when the
  // query is not a subsequence. Rewards runs, word starts and a basename hit.
  function scorePath(queryArg, targetArg) {
    const q = str(queryArg).toLowerCase();
    const t = str(targetArg);
    const lower = t.toLowerCase();
    if (!q) return 0;
    let score = 0;
    let ti = 0;
    let prev = -2;
    for (let qi = 0; qi < q.length; qi++) {
      const at = lower.indexOf(q[qi], ti);
      if (at === -1) return null;
      score += 10;
      if (at === prev + 1) score += 15;
      if (at === 0 || /[\/._\- ]/.test(t[at - 1])) score += 10;
      score -= Math.min(at - ti, 20);
      prev = at;
      ti = at + 1;
    }
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    if (base.includes(q)) score += 25;
    return score - t.length / 100;
  }

  // Files ranked by the fuzzy helper when one is given (window.husk.text's,
  // which returns matches best first), else by scorePath.
  function matchFiles(files, queryArg, limitArg, fuzzy) {
    const limit = limitArg || AC_MAX;
    const list = Array.isArray(files) ? files : [];
    const q = str(queryArg);
    if (!q) return list.slice(0, limit);
    if (typeof fuzzy === 'function') {
      try {
        const res = fuzzy(q, list);
        if (Array.isArray(res)) return res.slice(0, limit).map(str);
      } catch (_) { /* fall through to the local scorer */ }
    }
    const scored = [];
    for (const f of list) {
      const s = scorePath(q, f);
      if (s !== null) scored.push([s, f]);
    }
    scored.sort((a, b) => b[0] - a[0]);
    return scored.slice(0, limit).map((x) => x[1]);
  }

  // Replaces the token at range with text and one trailing space, keeping the
  // rest of the input. Returns { value, caret }.
  function completeToken(valueArg, range, text) {
    const value = str(valueArg);
    const before = value.slice(0, range.start);
    const after = value.slice(range.end).replace(/^ /, '');
    const ins = str(text) + ' ';
    return { value: before + ins + after, caret: before.length + ins.length };
  }

  // ─── controller ────────────────────────────────────────────────────────────

  function mount(tab, opts) {
    const o = opts || {};
    const api = (window.husk && window.husk.chat) || {};
    // The in-renderer reducer folds events without cloning the whole thread
    // across the bridge on every call; the bridge copy is the fallback.
    const ev = window.HuskChatEvents;
    const reduce = ev && typeof ev.reduceThread === 'function' ? ev.reduceThread
      : (typeof api.reduce === 'function' ? api.reduce : (s) => s);
    const emptyThread = () => (ev && typeof ev.emptyThread === 'function' ? ev.emptyThread()
      : typeof api.emptyThread === 'function' ? api.emptyThread() : { items: [], pending: [], turnOpen: false, commands: [] });
    const tabId = tab.id;
    const host = o.host || document.getElementById('terminal');
    let state = emptyThread();
    let queue = [];
    let frame = null;
    let destroyed = false;
    let running = false;
    let starting = false;
    let exited = false;
    // Set when a vendor switch leaves a model from the previous agent in the
    // thread. The chip reads it as a prompt to pick one, until this agent
    // reports its own model or the user chooses.
    let modelPrompt = false;
    // Set by a send or a new permission card: the next paint scrolls to the
    // bottom even when the reader had scrolled up.
    let forceScroll = false;
    let turnStartedAt = 0;
    let preparingPrompt = false;
    let promptSequence = 0;
    let agentName = str(o.agentName) || 'the agent';
    let cwd = str(o.cwd);
    const nodes = new Map();

    let infoTitle = str(o.title);
    const pane = el('div', 'chat-pane');
    pane.dataset.sessionId = tabId;
    const scroller = el('div', 'chat-thread');
    const list = el('div', 'chat-thread-inner');
    // Live row at the foot of the thread while the agent works and nothing is
    // streaming yet (claude's thinking deltas arrive empty, so without this
    // the pane sits silent between Enter and the first token).
    const typing = el('div', 'chat-typing');
    typing.setAttribute('role', 'status');
    typing.setAttribute('aria-live', 'polite');
    const typingMark = el('span', 'chat-typing-mark');
    typing.appendChild(typingMark);
    const typingLabel = el('span', 'chat-typing-label', 'Thinking');
    typing.appendChild(typingLabel);
    const empty = el('div', 'chat-empty-hint');
    scroller.appendChild(empty);
    scroller.appendChild(list);
    pane.appendChild(scroller);

    const dock = el('div', 'chat-composer-dock');
    const form = el('form', 'chat-composer');
    const input = el('textarea', 'chat-input');
    input.rows = 1;
    input.spellcheck = true;
    input.setAttribute('autocomplete', 'off');
    const foot = el('div', 'chat-composer-foot');
    const attach = el('button', 'ce-composer-btn chat-attach');
    attach.type = 'button';
    attach.title = 'Attach a file';
    attach.appendChild(icon('attach'));
    attach.appendChild(document.createTextNode('Attach'));
    const meta = el('span', 'chat-composer-meta');
    const move = el('button', 'ce-composer-btn chat-move-discussion', 'Move discussion');
    move.type = 'button';
    move.title = 'Continue this discussion with another vendor';
    move.setAttribute('aria-haspopup', 'menu');
    move.addEventListener('click', (event) => {
      event.stopPropagation();
      if (typeof window.huskMoveDiscussion === 'function') window.huskMoveDiscussion(tabId, move);
    });
    const send = el('button', 'btn-primary chat-send');
    send.type = 'submit';
    send.title = 'Send (Enter)';
    send.setAttribute('aria-label', 'Send');
    send.appendChild(icon('send'));
    const stop = el('button', 'chat-stop');
    stop.type = 'button';
    stop.title = 'Stop (Esc)';
    stop.setAttribute('aria-label', 'Stop');
    stop.appendChild(icon('stop'));
    stop.hidden = true;
    // Shown in place of Send once the agent has exited, so the way on is the
    // button under the cursor rather than one in the header.
    const restart = el('button', 'btn-primary chat-restart', 'Restart');
    restart.type = 'button';
    restart.title = 'Start a new session with this agent';
    restart.hidden = true;
    // Shown for as long as approvals are being answered for the user; the one
    // place to take that back.
    const allowAll = el('button', 'chat-allowall', 'Allow all is on · Turn off');
    allowAll.type = 'button';
    allowAll.title = 'This chat runs what it asks for without asking. Click to be asked again.';
    allowAll.hidden = true;
    allowAll.addEventListener('click', () => { if (api.allowAll) api.allowAll({ tabId, on: false }); });
    foot.appendChild(attach);
    foot.appendChild(meta);
    foot.appendChild(move);
    const actions = el('button', 'ce-composer-btn chat-actions', '⋯');
    actions.title = 'Chat actions'; actions.setAttribute('aria-label', 'Chat actions');
    actions.type = 'button'; actions.setAttribute('aria-haspopup', 'menu');
    actions.addEventListener('click', (event) => { event.stopPropagation(); window.huskChatActions?.(tabId, actions); });
    foot.appendChild(actions);
    foot.appendChild(allowAll);
    foot.appendChild(el('span', 'chat-composer-spacer'));
    foot.appendChild(stop);
    foot.appendChild(restart);
    foot.appendChild(send);
    const ac = el('div', 'chat-ac');
    ac.id = 'chat-ac-' + String(tabId).replace(/[^A-Za-z0-9_-]/g, '');
    ac.setAttribute('role', 'listbox');
    ac.hidden = true;
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', ac.id);
    input.setAttribute('aria-expanded', 'false');
    form.appendChild(ac);
    form.appendChild(input);
    form.appendChild(foot);
    // Messages typed while a reply is still streaming wait here, in order, and
    // go out one per turn once the agent is free again.
    // Queued prompts sit in the thread itself, after the last item, as faded
    // user bubbles with a small Queued tag; no separate strip.
    const queueBox = el('div', 'chat-queue');
    queueBox.hidden = true;
    dock.appendChild(form);
    const context = el('div', 'chat-context-window');
    context.hidden = true;
    context.setAttribute('aria-label', 'Context window');
    dock.appendChild(context);
    pane.appendChild(dock);
    if (host) host.appendChild(pane);

    // ── composer ──

    // Grows with its content up to about eight lines, then scrolls.
    const MAX_INPUT_PX = 8 * 21 + 16;
    function autogrow() {
      input.style.height = 'auto';
      const h = input.scrollHeight || 0;
      input.style.height = Math.min(h, MAX_INPUT_PX) + 'px';
      input.style.overflowY = h > MAX_INPUT_PX ? 'auto' : 'hidden';
    }

    // Edit and resend: the key of the prompt being replaced, while the field
    // holds its text. Sending cuts the thread from that prompt and sends anew.
    let editingKey = null;
    const editNote = el('div', 'chat-edit-note');
    editNote.hidden = true;
    const editNoteText = el('span', 'chat-edit-note-text', 'Editing an earlier message. Sending replaces it and everything after it.');
    const editCancel = el('button', 'chat-edit-cancel', 'Cancel');
    editCancel.type = 'button';
    editNote.appendChild(editNoteText);
    editNote.appendChild(editCancel);
    form.insertBefore(editNote, form.firstChild);
    function beginEdit(key, text) {
      if (!key) return;
      editingKey = key;
      editNote.hidden = false;
      // Its pictures and marks come along, as far as this window still has them.
      const was = (state.items || []).find((it) => it.key === key);
      pendingImages = ((was && was.images) || []).filter((im) => im.data || im.details).map((im) => ({ ...im, dataUrl: im.data, data: im.data && im.data.slice(im.data.indexOf(',') + 1) }));
      paintAttachments();
      setInputValue(str(text));
      try { input.focus(); } catch (_) {}
    }
    function cancelEdit(clear) {
      editingKey = null;
      editNote.hidden = true;
      if (clear) { setInputValue(''); pendingImages = []; paintAttachments(); syncComposer(); }
    }
    editCancel.addEventListener('click', () => cancelEdit(true));
    // Pasted images wait in a strip above the field until the message goes.
    // Each is { mimeType, data (base64), dataUrl } ; the wire gets data, the
    // bubble gets dataUrl.
    let pendingImages = [];
    let pendingText = '';
    const LARGE_TEXT = 16000;
    const attachStrip = el('div', 'chat-attach-strip');
    attachStrip.hidden = true;
    form.insertBefore(attachStrip, input);
    function paintAttachments() {
      attachStrip.replaceChildren();
      pendingImages.forEach((im, i) => {
        if (im.label) { attachStrip.appendChild(markChip(im, () => { pendingImages.splice(i, 1); paintAttachments(); syncComposer(); input.focus(); })); return; }
        const th = el('div', 'chat-attach-thumb');
        const img = document.createElement('img');
        img.src = im.dataUrl; img.alt = 'Pasted image ' + (i + 1);
        th.appendChild(img);
        const x = el('button', 'chat-attach-x', '\u00d7');
        x.type = 'button'; x.title = 'Remove image'; x.setAttribute('aria-label', 'Remove image');
        x.addEventListener('click', () => { pendingImages.splice(i, 1); paintAttachments(); syncComposer(); });
        th.appendChild(x);
        attachStrip.appendChild(th);
      });
      if (pendingText) {
        const chip = el('span', 'chat-text-attachment', `Pasted text · ${pendingText.length.toLocaleString()} characters`);
        const remove = el('button', 'chat-attach-x', '\u00d7');
        remove.type = 'button'; remove.setAttribute('aria-label', 'Remove pasted text');
        remove.addEventListener('click', () => { pendingText = ''; paintAttachments(); syncComposer(); });
        chip.appendChild(remove); attachStrip.appendChild(chip);
      }
      attachStrip.hidden = !pendingImages.length && !pendingText;
    }
    // Something the user pointed at in the browser: a close-up and its name.
    function markChip(im, remove) {
      const chip = el('span', 'chat-mark');
      const face = el('button', 'chat-mark-face');
      face.type = 'button';
      if (im.thumb) { const img = document.createElement('img'); img.src = im.thumb; img.alt = ''; face.appendChild(img); }
      else face.appendChild(icon(im.kind === 'alert' ? 'alert' : 'mark'));
      face.appendChild(el('span', 'chat-mark-name', im.label));
      const full = im.dataUrl || (str(im.data).startsWith('data:') ? im.data : '');
      if (full) { face.title = 'See the whole picture'; face.addEventListener('click', () => openImageLightbox(full)); }
      else if (im.id) { face.title = 'See the whole picture'; face.addEventListener('click', async () => openImageLightbox(await sentImage(im.id))); }
      else face.disabled = true;
      chip.appendChild(face);
      if (remove) {
        const x = el('button', 'chat-mark-x');
        x.type = 'button'; x.title = 'Remove'; x.setAttribute('aria-label', `Remove ${im.label}`);
        x.appendChild(icon('cross'));
        x.addEventListener('click', remove);
        chip.appendChild(x);
      }
      return chip;
    }
    function addImageFile(file) {
      if (!file || !/^image\//.test(file.type)) return false;
      if (file.size > 6 * 1024 * 1024) { apply({ type: 'error', text: 'That image is over 6 MB; paste a smaller one.' }); return true; }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        const comma = dataUrl.indexOf(',');
        if (comma < 0) return;
        pendingImages.push({ mimeType: file.type, data: dataUrl.slice(comma + 1), dataUrl });
        paintAttachments();
        syncComposer();
      };
      reader.readAsDataURL(file);
      return true;
    }
    function takeImagesFrom(dt) {
      if (!dt) return false;
      let took = false;
      const items = dt.items ? Array.from(dt.items) : [];
      for (const it of items) {
        if (it.kind === 'file' && /^image\//.test(it.type)) { const f = it.getAsFile(); if (f && addImageFile(f)) took = true; }
      }
      if (!took && dt.files) for (const f of Array.from(dt.files)) if (addImageFile(f)) took = true;
      return took;
    }
    input.addEventListener('paste', (e) => {
      if (takeImagesFrom(e.clipboardData)) { e.preventDefault(); return; }
      const text = e.clipboardData && e.clipboardData.getData('text/plain');
      if (text && text.length >= LARGE_TEXT) {
        e.preventDefault();
        pendingText += input.value.slice(0, input.selectionStart) + text + input.value.slice(input.selectionEnd);
        input.value = ''; autogrow(); paintAttachments(); syncComposer(); closeAc();
      }
    });
    form.addEventListener('dragover', (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) { e.preventDefault(); form.classList.add('is-dropping'); } });
    form.addEventListener('dragleave', () => form.classList.remove('is-dropping'));
    form.addEventListener('drop', (e) => { form.classList.remove('is-dropping'); if (takeImagesFrom(e.dataTransfer)) { e.preventDefault(); e.stopPropagation(); } });

    let queued = [];
    let queuePaused = false;
    let sendNowItem = null;

    // ── usage limit ──
    // A reply refused on a usage limit holds the queue until the limit resets.
    // { until: ms or 0 when the CLI gave no time, failed: the typed message that was refused }
    let hold = null;
    let holdTimer = null;
    let holdTries = 0;
    let limitHit = false;
    let limitResetsAt = 0;
    let lastSent = null;
    const HOLD_RETRY_MS = 60000;
    const holdBar = el('div', 'chat-hold');
    holdBar.setAttribute('role', 'status');
    holdBar.hidden = true;
    dock.insertBefore(holdBar, form);

    const jobs = window.HuskChatJobs.create({
      tabId, el, icon, fmtTokens,
      openAgent: (id) => { if (typeof o.onOpenAgent === 'function') o.onOpenAgent(id); },
      leave: () => input.focus(),
    });
    dock.insertBefore(jobs.el, form);

    function clockAt(ms) {
      const d = new Date(ms);
      const time = clock(d);
      return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
    }
    function startHold(until, failed) {
      const earliest = holdTries ? Date.now() + HOLD_RETRY_MS * holdTries : 0;
      hold = { until: until ? Math.max(until + 1000, earliest) : 0, failed: failed || null };
      watchHold();
    }
    function watchHold() {
      clearInterval(holdTimer);
      // Checked against the clock each second, so a machine that slept through
      // the reset sends on waking.
      holdTimer = hold && hold.until ? setInterval(() => { if (Date.now() >= hold.until) endHold(); }, 1000) : null;
      paintHold();
      paintQueue();
    }
    function endHold() {
      clearInterval(holdTimer);
      holdTimer = null;
      hold = null;
      paintHold();
      paintQueue();
      flushQueue();
    }
    function paintHold() {
      holdBar.replaceChildren();
      holdBar.hidden = !hold;
      if (!hold) return;
      const waits = queued.length || hold.failed;
      holdBar.appendChild(window.HuskMarks.make('limit'));
      holdBar.appendChild(el('span', 'chat-hold-text', hold.until
        ? `Usage limit reached. Resets ${clockAt(hold.until)}.${queued.length ? ' Queued messages send then.' : ''}`
        : `Usage limit reached. ${agentName} did not say when it resets.`));
      const add = (label, title, run) => {
        const b = el('button', 'chat-hold-btn', label);
        b.type = 'button'; b.title = title;
        b.addEventListener('click', run);
        holdBar.appendChild(b);
        return b;
      };
      if (!hold.until) {
        const time = el('input', 'chat-hold-time');
        time.type = 'time';
        time.setAttribute('aria-label', 'Time to send');
        holdBar.appendChild(time);
        add('Send at this time', 'Send the waiting messages at this time', () => {
          const m = /^(\d\d):(\d\d)$/.exec(time.value);
          if (!m) { time.focus(); return; }
          const at = new Date();
          at.setHours(Number(m[1]), Number(m[2]), 0, 0);
          if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);
          queueFailed();
          hold.until = at.getTime();
          watchHold();
        });
      } else if (hold.failed) {
        add('Send my message then', 'Queue the message that was refused and send it when the limit resets', () => { queueFailed(); watchHold(); });
      }
      if (waits) add('Try now', 'Send without waiting for the reset', () => { queueFailed(); endHold(); });
      else add('Dismiss', 'Stop waiting for the reset', endHold);
      if (typeof window.huskMoveDiscussion === 'function') {
        const other = add('Use another CLI', 'Continue this discussion with another CLI', (e) => { e.stopPropagation(); window.huskMoveDiscussion(tabId, other); });
      }
    }
    function queueFailed() {
      if (hold.failed) queued.unshift(hold.failed);
      hold.failed = null;
    }
    // Reads limits off the live stream. A message the queue sent goes back to
    // its front; one the user typed is offered instead.
    function watchLimit(event) {
      if (event.type === 'limit') {
        limitHit = !!event.rejected;
        const full = (event.windows || []).filter((w) => w.pct >= 100).map((w) => w.resetsAt || 0);
        limitResetsAt = event.resetsAt || Math.max(0, ...full);
        if (hold && !hold.until && limitResetsAt > Date.now()) { hold.until = limitResetsAt + 1000; watchHold(); }
        return;
      }
      if (event.type !== 'turn_end' && event.type !== 'error') return;
      const phrase = window.HuskUsage && window.HuskUsage.matchLimitPhrase(event.text);
      const failed = event.type === 'error' || event.isError;
      if (failed && (limitHit || event.limitKind === 'usage' || phrase)) {
        const sent = lastSent;
        if (sent && sent.fromQueue) { queued.unshift({ text: sent.text, images: sent.images, at: sent.at }); holdTries += 1; }
        startHold(limitResetsAt, sent && !sent.fromQueue ? { text: sent.text, images: sent.images, at: sent.at } : null);
      } else if (!failed) holdTries = 0;
      limitHit = false;
      limitResetsAt = 0;
    }
    function paintQueue() {
      queueBox.replaceChildren();
      queued.forEach((q, i) => {
        const row = el('div', 'chat-item chat-item-user is-queued');
        const bubble = userBubble(q.text);
        if (q.images && q.images.length) bubble.prepend(imageRow(q.images));
        row.appendChild(bubble);
        const time = messageTime(q.at);
        if (time) row.appendChild(time);
        const tag = el('span', 'chat-queued-tag');
        tag.appendChild(el('span', 'chat-queued-label', hold ? (hold.until ? `Sends ${clockAt(hold.until)}` : 'Waiting for the limit') : 'Queued'));
        const sendNow = el('button', 'chat-queue-send', q === sendNowItem ? 'Sending now…' : 'Send now');
        sendNow.type = 'button';
        sendNow.disabled = starting || exited || destroyed || gatePending || !!sendNowItem;
        sendNow.title = q === sendNowItem
          ? 'Interrupting the current reply to send this message'
          : 'Stop the current reply and send this message now';
        sendNow.addEventListener('click', () => sendQueuedNow(q));
        tag.appendChild(sendNow);
        const x = el('button', 'chat-queue-x', '\u00d7');
        x.type = 'button';
        x.title = 'Remove from queue';
        x.setAttribute('aria-label', 'Remove from queue');
        x.addEventListener('click', () => {
          if (q === sendNowItem) sendNowItem = null;
          queued.splice(i, 1);
          paintHold();
          paintQueue();
        });
        tag.appendChild(x);
        row.appendChild(tag);
        queueBox.appendChild(row);
      });
      queueBox.hidden = !queued.length;
      if (queued.length) { if (queueBox.parentNode !== list) list.appendChild(queueBox); updateTyping(); }
      else if (queueBox.parentNode) queueBox.remove();
      syncComposer();
      schedule();
    }
    // Stop the running reply and send one queued item now. Shared by the per-item
    // Send now button and the Enter-again shortcut on an empty composer.
    function sendQueuedNow(q) {
      if (starting || exited || destroyed || gatePending || sendNowItem) return;
      const index = queued.indexOf(q);
      if (index < 0) return;
      queued.splice(index, 1);
      if (running) {
        queued.unshift(q);
        sendNowItem = q;
        paintQueue();
        doStop().then((res) => {
          if (res && res.ok === false && sendNowItem === q) {
            sendNowItem = null;
            paintQueue();
            apply({ type: 'error', text: 'Could not interrupt the current reply. The message remains queued.' });
          }
        });
        return;
      }
      if (hold) { hold = null; clearInterval(holdTimer); paintHold(); }
      paintQueue();
      doSend(q.text, q.images, q.at, true);
    }
    function flushQueue() {
      if (queuePaused || hold || !queued.length || running || starting || exited || destroyed || gatePending) return;
      const next = queued.shift();
      if (next === sendNowItem) sendNowItem = null;
      paintQueue();
      doSend(next.text, next.images, next.at, true);
    }
    // Prompt history on the arrow keys, shell style: Up from the start of the
    // field walks back through what was sent, Down walks forward and the last
    // step restores whatever was being typed.
    let histIdx = -1;
    let histDraft = '';
    function historyList() {
      const out = [];
      for (const it of (state.items || [])) {
        if (it.kind !== 'user') continue;
        const t = str(it.text);
        if (t && out[out.length - 1] !== t) out.push(t);
      }
      return out;
    }
    function setInputValue(v) {
      pendingText = '';
      if (v.length >= LARGE_TEXT) { pendingText = v; v = ''; }
      paintAttachments();
      input.value = v;
      try { input.setSelectionRange(v.length, v.length); } catch (_) {}
      autogrow();
      syncComposer();
    }
    function historyStep(dir) {
      const list = historyList();
      if (!list.length) return false;
      if (dir < 0) {
        if (histIdx === -1) { histDraft = pendingText + input.value; histIdx = list.length; }
        if (histIdx === 0) return true;
        histIdx -= 1;
        setInputValue(list[histIdx]);
        return true;
      }
      if (histIdx === -1) return false;
      histIdx += 1;
      if (histIdx >= list.length) { histIdx = -1; setInputValue(histDraft); histDraft = ''; }
      else setInputValue(list[histIdx]);
      return true;
    }

    function syncComposer() {
      const busy = running || starting || exited;
      send.disabled = busy || (!input.value.trim() && !pendingImages.some((im) => !im.label) && !pendingText);
      send.hidden = running || exited;
      stop.hidden = !running;
      restart.hidden = !exited || typeof o.onRestart !== 'function';
      pane.classList.toggle('is-running', running);
      pane.classList.toggle('is-exited', exited);
      input.placeholder = exited ? `${agentName} has exited. Press Restart to start a new session.`
        : starting ? `Starting ${agentName}...`
          : hold ? `Message ${agentName}  (Enter queues it until the limit resets)`
          : running ? (queued.length ? 'Your message is in queue. Press Enter again to send it now' : `Message ${agentName}  (Enter queues it for after this reply)`)
            : pendingImages.some((im) => im.label) ? 'Say what should change'
              : `Message ${agentName}  (Enter to send, Shift+Enter for a new line)`;
    }

    // A command the agent does not offer over the wire, unless it is one that
    // acts on this conversation, is the CLI's own to show.
    function opensInCli(name) {
      if (CONVERSATION.has(name)) return false;
      if (CLI_OWN.has(name)) return true;
      const known = Array.isArray(state.commands) ? state.commands : [];
      return known.length > 0 && !known.some((k) => String(k.name).toLowerCase() === name);
    }

    function paintMeta() {
      meta.textContent = '';
      const parts = [agentName];
      if (cwd) parts.push(basename(cwd));
      const modes = state.modes;
      if (modes && modes.current) {
        const found = Array.isArray(modes.available) ? modes.available.find((m) => m && m.id === modes.current) : null;
        parts.push(str(found && found.name ? found.name : modes.current));
      }
      // Each chip says what it is on hover: three bare words side by side do not.
      parts.forEach((p, k) => {
        const action = k === 0 ? o.onAgentPick : k === 1 && cwd ? o.onFolderPick : null;
        const chip = el(typeof action === 'function' ? 'button' : 'span', 'chat-chip' + (action ? ' chat-context-btn' : '') + (k === 1 && cwd ? ' chat-composer-cwd' : ''), p);
        chip.title = k === 0 ? `Agent: ${agentName}` : (k === 1 && cwd ? `Folder: ${cwd}` : `Mode: ${p}`);
        if (typeof action === 'function') {
          chip.type = 'button';
          chip.setAttribute('aria-haspopup', 'menu');
          chip.addEventListener('click', (ev) => { ev.stopPropagation(); closeModelMenu(); action(chip); });
        }
        meta.appendChild(chip);
      });
      // The model chip opens the picker (ACP lists come from the agent, claude's
      // from Husk's catalog). Shown even before a model is known, as 'Model'.
      const mb = el('button', 'chat-chip chat-model-btn' + (modelPrompt ? ' chat-model-btn--pick' : ''), modelPrompt ? 'Select model' : (state.model ? modelName() : 'Model'));
      mb.type = 'button';
      mb.title = modelPrompt ? `Pick a model for ${agentName}` : state.model ? `Model: ${modelName()}. Click to switch` : 'Model. Click to pick one';
      mb.setAttribute('aria-haspopup', 'menu');
      mb.addEventListener('click', (ev) => { ev.stopPropagation(); toggleModelMenu(); });
      meta.appendChild(mb);
      const levels = effortLevels();
      if (levels.length && !modelPrompt) {
        const eb = el('button', 'chat-chip chat-model-btn chat-effort-btn', state.effort ? `Effort: ${effortName(state.effort)}` : 'Effort');
        eb.type = 'button';
        eb.title = 'How hard the model thinks. Click to change';
        eb.setAttribute('aria-haspopup', 'menu');
        eb.addEventListener('click', (ev) => { ev.stopPropagation(); if (menuFor === 'effort') closeModelMenu(); else openEffortMenu(); });
        meta.appendChild(eb);
      }
      const usage = state.usage;
      const used = Number(usage && usage.used);
      const size = Number(usage && usage.size);
      context.hidden = !Number.isFinite(used) || !(size > 0);
      context.replaceChildren();
      if (!context.hidden) {
        const pct = Math.max(0, used / size * 100);
        context.dataset.state = pct >= 90 ? 'critical' : pct >= 75 ? 'close' : 'ok';
        const labels = el('div', 'chat-context-labels');
        labels.append(el('span', '', 'Context window'));
        labels.append(el('span', 'chat-context-value', `${fmtTokens(used)} / ${fmtTokens(size)} tokens · ${Math.round(pct)}%`));
        const bar = el('div', 'chat-context-track');
        bar.setAttribute('role', 'meter');
        bar.setAttribute('aria-label', 'Context window used');
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', String(size));
        bar.setAttribute('aria-valuenow', String(Math.min(size, Math.max(0, used))));
        bar.setAttribute('aria-valuetext', `${Math.round(pct)} percent of context used`);
        const fill = el('div', 'chat-context-fill');
        fill.style.width = `${Math.min(100, pct)}%`;
        bar.append(fill);
        context.append(labels, bar);
      }
      if (cwd) meta.title = cwd;
      empty.textContent = '';
      empty.appendChild(el('div', 'chat-empty-title', `Talking to ${agentName}`));
      if (cwd) empty.appendChild(el('div', 'chat-empty-sub', `in ${basename(cwd)}`));
      // A first click that is obvious: each starter fills the composer, where
      // it can be changed before it is sent.
      if (cwd) {
        const row = el('div', 'chat-starters');
        for (const [label, text] of STARTERS) {
          const b = el('button', 'chat-starter', label);
          b.type = 'button';
          b.title = text;
          b.addEventListener('click', () => { input.value = text; autogrow(); input.focus(); });
          row.appendChild(b);
        }
        empty.appendChild(row);
      }
    }

    // ── model picker ──
    const modelMenu = el('div', 'chat-model-menu');
    modelMenu.setAttribute('role', 'menu');
    modelMenu.hidden = true;
    dock.appendChild(modelMenu);
    let modelMenuOpen = false;
    let menuFor = '';
    const listedModels = () => (state.models && Array.isArray(state.models.available) ? state.models.available : []);
    const modelName = () => window.HuskModels.label(state.model, listedModels());
    const effortName = (level) => (level === 'xhigh' ? 'Extra high' : level[0].toUpperCase() + level.slice(1));
    // Opens the shared menu right above the chip it belongs to.
    function showMenu(kind) {
      document.getElementById('chat-context-menu')?.closeMenu?.();
      const chip = meta.querySelector(kind === 'effort' ? '.chat-effort-btn' : '.chat-model-btn');
      const box = dock.getBoundingClientRect();
      const at = (chip || form).getBoundingClientRect();
      const width = Math.min(320, box.width - 16);
      modelMenu.style.width = `${width}px`;
      modelMenu.style.left = `${Math.max(8, Math.min(at.left - box.left, box.width - width - 8))}px`;
      modelMenu.style.bottom = `${box.bottom - at.top + 6}px`;
      modelMenu.style.maxHeight = `${Math.min(380, at.top - 16)}px`;
      modelMenu.hidden = false;
      modelMenuOpen = true;
      menuFor = kind;
    }
    function focusMenu() {
      const row = modelMenu.querySelector('.is-current') || modelMenu.querySelector('.chat-model-item');
      if (!row) return;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
    }
    modelMenu.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeModelMenu(); input.focus(); return; }
      if ((ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') || ev.target.tagName === 'INPUT') return;
      ev.preventDefault();
      const rows = [...modelMenu.querySelectorAll('.chat-model-item')];
      rows[(rows.indexOf(document.activeElement) + (ev.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
    });
    async function modelChoices() {
      return window.HuskModels.load({ command: o.agentCommand || agentName,
        available: state.models && state.models.available || [], current: state.models && state.models.current });
    }

    async function openModelMenu() {
      modelMenu.replaceChildren(el('div', 'chat-model-note', 'Loading models...'));
      showMenu('model');
      const { rows, current, sourceLabel } = await modelChoices();
      if (menuFor !== 'model') return;
      modelMenu.replaceChildren();
      const head = el('div', 'chat-model-head', 'Model');
      if (sourceLabel) head.appendChild(el('span', 'chat-model-source', sourceLabel));
      modelMenu.appendChild(head);
      if (!rows.length) modelMenu.appendChild(el('div', 'chat-model-note', `No model list for ${agentName} yet.`));
      for (const m of rows) {
        modelMenu.appendChild(window.HuskModels.item(m, current || (window.HuskModels.find(listedModels(), state.model) || window.HuskModels.find(rows, state.model))?.id, (id, name) => { closeModelMenu(); chooseModel(id, name); }));
      }
      // Any id the CLI accepts, for a model newer than every list here.
      const custom = el('form', 'chat-model-custom');
      const ci = el('input', 'chat-model-custom-input');
      ci.type = 'text'; ci.placeholder = 'Other model id...'; ci.spellcheck = false; ci.setAttribute('aria-label', 'Other model id');
      const cb = el('button', 'chat-model-custom-go', 'Use');
      cb.type = 'submit';
      custom.appendChild(ci); custom.appendChild(cb);
      custom.addEventListener('submit', (ev) => { ev.preventDefault(); const v = ci.value.trim(); if (!v) return; closeModelMenu(); chooseModel(v, v); });
      custom.addEventListener('click', (ev) => ev.stopPropagation());
      modelMenu.appendChild(custom);
      focusMenu();
    }
    // The levels the CLI lists for the model in use, or none.
    function effortLevels() {
      const row = window.HuskModels.find(listedModels(), state.model) || listedModels()[0];
      return row && Array.isArray(row.efforts) ? row.efforts : [];
    }
    function openEffortMenu() {
      modelMenu.replaceChildren(el('div', 'chat-model-head', 'Effort'));
      for (const level of effortLevels()) {
        modelMenu.appendChild(window.HuskModels.item({ id: level, name: effortName(level) }, state.effort, () => { closeModelMenu(); chooseEffort(level); }));
      }
      showMenu('effort');
      focusMenu();
    }
    async function chooseEffort(level) {
      let res = null;
      try { res = await api.setEffort({ tabId, effort: level }); } catch (err) { res = { ok: false, error: err && err.message }; }
      if (!res || !res.ok) { apply({ type: 'error', text: `Could not change effort: ${(res && res.error) || 'no reason given'}` }); return; }
      apply({ type: 'status', text: `Effort set to ${effortName(level)}` });
    }
    function closeModelMenu() { modelMenuOpen = false; menuFor = ''; modelMenu.hidden = true; }
    function toggleModelMenu() { if (menuFor === 'model') closeModelMenu(); else openModelMenu(); }
    // Held so destroy() can remove it: a document-level listener left behind
    // keeps this whole pane's closure alive after the pane is gone, so every
    // chat opened in a session would pile up until the next reload.
    const onDocClick = (ev) => { if (modelMenuOpen && !modelMenu.contains(ev.target)) closeModelMenu(); };
    document.addEventListener('click', onDocClick);
    window.addEventListener('resize', closeModelMenu);
    async function chooseModel(modelId, modelName) {
      if (!modelId) return;
      if (running) { apply({ type: 'status', text: 'Wait for the current reply to finish, then switch the model.' }); return; }
      let res = null;
      try { res = await api.setModel({ tabId, modelId, modelName }); } catch (err) { res = { ok: false, error: (err && err.message) || 'switch failed' }; }
      if (!res || !res.ok) { apply({ type: 'error', text: `Could not switch model: ${(res && res.error) || 'no reason given'}` }); return; }
      modelPrompt = false;
      apply({ type: 'status', text: `Model set to ${modelName || modelId}${res.restarted ? ' (session resumed under the new model)' : ''}` });
      if (typeof o.onModelChange === 'function') { try { o.onModelChange(modelId, modelName); } catch (_) {} }
    }

    let gateOpen = false;
    let gatePending = false;
    function doSend(textArg, imagesArg, atArg, fromQueue) {
      const text = str(textArg === undefined ? pendingText + input.value : textArg).replace(/\s+$/, '').replace(/^\s*\n/, '');
      const images = imagesArg !== undefined ? (imagesArg || []) : (textArg === undefined ? pendingImages.slice() : []);
      if ((!text.trim() && !images.some((im) => !im.label)) || exited || destroyed) return false;
      // /model is Husk's own: the CLI's TUI command does nothing over the wire.
      const mm = /^\/model(?:\s+(\S+))?\s*$/.exec(text);
      if (mm && textArg === undefined) {
        input.value = ''; autogrow(); closeAc(); syncComposer();
        if (mm[1]) chooseModel(mm[1], mm[1]); else openModelMenu();
        return true;
      }
      const em = /^\/effort(?:\s+(\S+))?\s*$/.exec(text);
      if (em && textArg === undefined && effortLevels().length) {
        input.value = ''; autogrow(); closeAc(); syncComposer();
        if (em[1]) chooseEffort(em[1].toLowerCase()); else openEffortMenu();
        return true;
      }
      // Host compaction only claims /compact when it can actually run here;
      // otherwise the command is the agent's own and goes through to it.
      if (/^\/compact\s*$/.test(text) && textArg === undefined && typeof o.onCompact === 'function' && o.onCompact()) {
        input.value = ''; autogrow(); syncComposer();
        return true;
      }
      // Signing in and out are the CLI's interactive commands; the host opens
      // the CLI's own, here.
      const auth = /^\/(login|logout)\s*$/.exec(text);
      if (auth && textArg === undefined) {
        input.value = ''; autogrow(); closeAc(); syncComposer();
        if (typeof o.onAuth === 'function') { try { o.onAuth(auth[1]); } catch (_) {} }
        return true;
      }
      // A command that lives in the CLI's own interface opens there, in this
      // chat, instead of being answered for it.
      const own = /^\/([a-z][\w-]*)(?:\s|$)/i.exec(text);
      if (own && textArg === undefined && typeof o.onNative === 'function' && opensInCli(own[1].toLowerCase())) {
        input.value = ''; autogrow(); closeAc(); syncComposer();
        try { o.onNative(text); } catch (_) {}
        return true;
      }
      const sentAt = timestampValue(atArg) || Date.now();
      if (running || starting || (hold && !fromQueue)) {
        queued.push({ text, images, at: sentAt });
        if (textArg === undefined) { input.value = ''; autogrow(); closeAc(); pendingImages = []; pendingText = ''; paintAttachments(); }
        forceScroll = true;
        paintHold();
        paintQueue();
        return true;
      }
      // The host may hold a typed message for a yes or no first. The draft
      // stays in the field until the answer.
      if (gatePending) return true;
      if (!gateOpen && typeof o.sendGate === 'function') {
        let ask = null;
        try { ask = o.sendGate(); } catch (_) {}
        if (ask && typeof ask.then === 'function') {
          gatePending = true;
          const restoreQueued = () => {
            if (!destroyed && textArg !== undefined) {
              queued.unshift({ text, images, at: sentAt });
              paintQueue();
            }
          };
          paintQueue();
          ask.then((ok) => {
            gatePending = false;
            if (destroyed) return;
            if (!ok) { restoreQueued(); return; }
            gateOpen = true;
            try { doSend(textArg, imagesArg, atArg, fromQueue); } finally { gateOpen = false; }
          }, () => { gatePending = false; restoreQueued(); });
          return true;
        }
      }
      histIdx = -1;
      if (editingKey && textArg === undefined) {
        // The edited prompt and its reply leave the thread before the new one lands.
        const key = editingKey;
        cancelEdit(false);
        drain();
        state = api.reduce(state, { type: 'truncate', key }) || state;
        nodes.forEach((n, k) => { if (!state.items.some((it) => it.key === k)) { try { n.el.remove(); } catch (_) {} nodes.delete(k); } });
        paint();
      }
      if (textArg === undefined) { input.value = ''; autogrow(); closeAc(); pendingImages = []; pendingText = ''; paintAttachments(); }
      lastSent = { text, images, at: sentAt, fromQueue: !!fromQueue };
      apply({ type: 'user', text, at: sentAt, images: images.map((im) => ({ mimeType: im.mimeType, data: im.dataUrl, label: im.label, thumb: im.thumb, details: im.details, kind: im.kind })) });
      forceScroll = true;
      // Running flips now rather than on the next frame, so a second Enter in
      // the same frame cannot send twice.
      setRunningInternal(true);
      if (typeof o.onSend === 'function') { try { o.onSend(text); } catch (_) {} }
      const sendingSequence = ++promptSequence;
      preparingPrompt = true;
      Promise.resolve()
        .then(() => typeof o.beforePrompt === 'function' ? o.beforePrompt() : undefined)
        .then(() => {
          if (sendingSequence !== promptSequence || destroyed || exited) return { ok: true };
          preparingPrompt = false;
          return api.prompt({ tabId, text, at: sentAt, images: images.map((im) => ({ mimeType: im.mimeType, data: im.data, label: im.label, details: im.details })) });
        })
        .then((res) => { if (res && res.ok === false) apply({ type: 'error', text: res.error || 'The agent did not take that message.' }); })
        .catch((err) => apply({ type: 'error', text: (err && err.message) || 'The agent did not take that message.' }));
      syncComposer();
      return true;
    }

    function doStop() {
      if (!running) return Promise.resolve({ ok: true });
      if (preparingPrompt) {
        promptSequence++; preparingPrompt = false;
        if (typeof o.onPromptAborted === 'function') o.onPromptAborted();
        apply({ type: 'status', text: 'Stopped before sending.' });
        apply({ type: 'turn_end', canceled: true });
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve().then(() => api.cancel({ tabId })).catch(() => ({ ok: false }));
    }

    // ── autocomplete ──
    // One popover above the field serves two triggers: "/" lists the agent's
    // advertised commands, "@" lists files under the chat's working folder.
    let acRows = [];       // [{ insert, name, desc }]
    let acIndex = 0;
    let acRange = null;
    let acKind = null;
    let acDismissed = false;
    let fileIndex = null;  // relative paths, or null until loaded
    let fileIndexStale = true;
    let fileIndexLoading = null;
    let fileIndexFor = '';

    function closeAc() {
      acRows = [];
      acRange = null;
      acKind = null;
      ac.hidden = true;
      ac.replaceChildren();
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }

    function loadFileIndex() {
      if (fileIndexLoading) return;
      const root = cwd;
      const fs = window.husk && window.husk.fs;
      if (!root || !fs || typeof fs.indexFiles !== 'function') return;
      fileIndexLoading = Promise.resolve()
        .then(() => fs.indexFiles(root, false))
        .then((res) => {
          if (destroyed || root !== cwd) return;
          fileIndex = res && res.ok && Array.isArray(res.files) ? res.files.map(str) : [];
          fileIndexFor = root;
          fileIndexStale = false;
        })
        .catch(() => { if (root === cwd) { fileIndex = []; fileIndexFor = root; fileIndexStale = false; } })
        .then(() => { fileIndexLoading = null; if (!destroyed && document.activeElement === input) updateAc(); });
    }

    function paintAc() {
      ac.replaceChildren();
      acRows.forEach((r, k) => {
        const row = el('div', 'chat-ac-row' + (k === acIndex ? ' is-active' : ''));
        row.id = ac.id + '-' + k;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', k === acIndex ? 'true' : 'false');
        row.dataset.value = r.insert;
        row.title = r.title || r.insert;
        row.appendChild(el('span', 'chat-ac-name', r.name));
        if (r.desc) row.appendChild(el('span', 'chat-ac-desc', r.desc));
        // mousedown, not click: the field keeps focus and the caret.
        row.addEventListener('mousedown', (e) => { e.preventDefault(); acIndex = k; acceptAc(); });
        row.addEventListener('mousemove', () => {
          if (acIndex === k) return;
          acIndex = k;
          for (const n of ac.children) n.classList.toggle('is-active', n === row);
          for (const n of ac.children) n.setAttribute('aria-selected', n === row ? 'true' : 'false');
          input.setAttribute('aria-activedescendant', row.id);
        });
        ac.appendChild(row);
      });
      ac.hidden = !acRows.length;
      input.setAttribute('aria-expanded', acRows.length ? 'true' : 'false');
      if (acRows.length) {
        input.setAttribute('aria-activedescendant', ac.id + '-' + acIndex);
        const active = ac.children[acIndex];
        if (active && typeof active.scrollIntoView === 'function') { try { active.scrollIntoView({ block: 'nearest' }); } catch (_) {} }
      } else input.removeAttribute('aria-activedescendant');
    }

    function updateAc() {
      if (destroyed || acDismissed) { closeAc(); return; }
      const value = input.value;
      const caret = input.selectionStart === input.selectionEnd ? input.selectionStart : null;
      if (caret === null) { closeAc(); return; }
      const slash = slashContext(value, caret);
      const mention = slash ? null : mentionContext(value, caret);
      let rows = [];
      let kind = null;
      let range = null;
      if (slash && Array.isArray(state.commands) && state.commands.length) {
        kind = 'slash';
        range = slash;
        rows = matchCommands(state.commands, slash.query, AC_MAX_COMMANDS).map((c) => ({ insert: '/' + c.name, name: '/' + c.name, desc: c.description }));
      } else if (mention && cwd) {
        if (fileIndex === null || fileIndexStale || fileIndexFor !== cwd) loadFileIndex();
        if (fileIndex && fileIndexFor === cwd) {
          kind = 'mention';
          range = mention;
          const text = window.husk && window.husk.text;
          const fuzzy = text && typeof text.fuzzyFilter === 'function' ? (q, items) => text.fuzzyFilter(q, items) : null;
          rows = matchFiles(fileIndex, mention.query, AC_MAX_FILES, fuzzy).map((p) => {
            const cut = p.lastIndexOf('/');
            return { insert: '@' + p, title: p, name: cut === -1 ? p : p.slice(cut + 1), desc: cut === -1 ? '' : p.slice(0, cut) };
          });
        }
      }
      if (!rows.length) { closeAc(); return; }
      if (kind !== acKind || !acRange || range.start !== acRange.start) acIndex = 0;
      acIndex = Math.min(acIndex, rows.length - 1);
      acKind = kind;
      acRange = range;
      acRows = rows;
      paintAc();
    }

    function acceptAc() {
      const r = acRows[acIndex];
      if (!r || !acRange) { closeAc(); return; }
      const next = completeToken(input.value, acRange, r.insert);
      input.value = next.value;
      try { input.setSelectionRange(next.caret, next.caret); } catch (_) {}
      closeAc();
      autogrow();
      syncComposer();
    }

    function moveAc(step) {
      if (!acRows.length) return;
      acIndex = (acIndex + step + acRows.length) % acRows.length;
      paintAc();
      // The list scrolls; the active row follows the keys.
      const active = ac.querySelector('.chat-ac-row.is-active');
      if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
    }

    form.addEventListener('submit', (e) => { e.preventDefault(); if (!acRows.length) doSend(); });
    input.addEventListener('input', () => { if (input.value.length >= LARGE_TEXT) { pendingText += input.value; input.value = ''; paintAttachments(); } acDismissed = false; histIdx = -1; autogrow(); syncComposer(); updateAc(); });
    // Alt+Backspace deletes the word before the caret and Alt+Delete the one
    // after, the readline chords; Chromium only binds Ctrl for these. Done as
    // a selection plus the native delete so undo still works.
    function deleteWord(back) {
      const v = input.value;
      let a = input.selectionStart;
      let b = input.selectionEnd;
      if (a !== b) { input.setSelectionRange(a, b); }
      else if (back) {
        let i = a;
        while (i > 0 && /\s/.test(v[i - 1])) i--;
        while (i > 0 && !/\s/.test(v[i - 1])) i--;
        if (i === a) return false;
        input.setSelectionRange(i, a);
      } else {
        let i = b;
        while (i < v.length && /\s/.test(v[i])) i++;
        while (i < v.length && !/\s/.test(v[i])) i++;
        if (i === b) return false;
        input.setSelectionRange(b, i);
      }
      let did = false;
      try { did = document.execCommand('delete'); } catch (_) { did = false; }
      if (!did) { const s = input.selectionStart, e2 = input.selectionEnd; input.setRangeText('', s, e2, 'end'); }
      autogrow(); syncComposer(); updateAc();
      return true;
    }
    input.addEventListener('keydown', (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'Backspace' || e.key === 'Delete')) {
        if (deleteWord(e.key === 'Backspace')) { e.preventDefault(); return; }
      }
      if (acRows.length && !e.isComposing) {
        if (e.key === 'ArrowDown') { e.preventDefault(); moveAc(1); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); moveAc(-1); return; }
        if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) { e.preventDefault(); acceptAc(); return; }
        if (e.key === 'Escape') { e.preventDefault(); acDismissed = true; closeAc(); return; }
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && running && !sendNowItem && !input.value && !pendingText && queued.length) {
        e.preventDefault(); sendQueuedNow(queued[queued.length - 1]); return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); doSend(); return; }
      if (e.key === 'Escape' && editingKey) { e.preventDefault(); cancelEdit(true); return; }
      if (e.key === 'Escape' && running) { e.preventDefault(); doStop(); return; }
      if (!e.isComposing && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const atStart = input.selectionStart === 0 && input.selectionEnd === 0;
        // Once a recall has started, the arrows keep walking the list wherever
        // the caret is, as a shell does; the first Up needs the caret at the start
        // so it never hijacks a multi-line draft.
        const walking = histIdx !== -1;
        // A queued message comes back first: Up on an empty field pulls the
        // most recent one into the field and out of the queue, so it can be
        // edited and re-sent, or deleted and never sent.
        if (e.key === 'ArrowUp' && !walking && !input.value && !pendingText && queued.length) {
          e.preventDefault();
          const q = queued.pop();
          if (q === sendNowItem) sendNowItem = null;
          paintQueue();
          pendingImages = (q.images || []).slice();
          paintAttachments();
          setInputValue(q.text || '');
          return;
        }
        if (e.key === 'ArrowUp' && (walking || atStart || !input.value) && historyStep(-1)) { e.preventDefault(); return; }
        if (e.key === 'ArrowDown' && walking && historyStep(1)) { e.preventDefault(); }
      }
    });
    input.addEventListener('keyup', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') updateAc();
    });
    input.addEventListener('click', updateAc);
    input.addEventListener('blur', closeAc);
    stop.addEventListener('click', doStop);
    restart.addEventListener('click', () => { if (typeof o.onRestart === 'function') o.onRestart(); });
    attach.addEventListener('click', () => { if (typeof o.onAttach === 'function') o.onAttach(); });

    // ── items ──

    async function sentImage(id) {
      try { return await api.sentImage(id); } catch (_) { return null; }
    }
    // Thumbnails inside a bubble: live sends carry a data URL, a replayed log an
    // id the picture is read by. One that is no longer held shows as a tile.
    function imageRow(images) {
      const tile = () => el('span', 'chat-bubble-image-tile', 'Image no longer available');
      const wrap = el('div', 'chat-bubble-images');
      for (const im of images) {
        if (im && im.label) { wrap.appendChild(markChip(im)); continue; }
        if (im && im.dataUrl) { const img = document.createElement('img'); img.src = im.dataUrl; img.alt = 'Attached image'; makeViewable(img); wrap.appendChild(img); }
        else if (im && typeof im.data === 'string' && im.data.startsWith('data:')) { const img = document.createElement('img'); img.src = im.data; img.alt = 'Attached image'; makeViewable(img); wrap.appendChild(img); }
        else if (im && im.id) {
          const img = document.createElement('img'); img.alt = 'Attached image'; makeViewable(img); wrap.appendChild(img);
          sentImage(im.id).then((src) => { if (src) img.src = src; else img.replaceWith(tile()); });
        } else wrap.appendChild(tile());
      }
      return wrap;
    }
    // Where a long message is cut: at PREVIEW_CHARS or PREVIEW_LINES, back to a word
    // end. A message with only a little more than that is shown whole.
    const PREVIEW_CHARS = 600, PREVIEW_LINES = 12;
    function previewEnd(value) {
      const lines = value.split('\n');
      const byLines = lines.length > PREVIEW_LINES + 3 ? lines.slice(0, PREVIEW_LINES).join('\n').length : value.length;
      if (byLines <= PREVIEW_CHARS) return byLines;
      if (value.length <= PREVIEW_CHARS * 1.25) return byLines;
      const space = value.slice(0, PREVIEW_CHARS).search(/\s\S*$/);
      if (space > PREVIEW_CHARS * 0.8) return space;
      return /[\uD800-\uDBFF]/.test(value[PREVIEW_CHARS - 1]) ? PREVIEW_CHARS - 1 : PREVIEW_CHARS;
    }
    function userBubble(text) {
      const value = str(text);
      const cut = previewEnd(value);
      const short = cut < value.length ? value.slice(0, cut).trimEnd() + '…' : value;
      const bubble = el('div', 'chat-bubble');
      const preview = el('div', 'chat-user-text', short);
      bubble.appendChild(preview);
      if (cut < value.length) {
        const more = el('button', 'ghost-link chat-user-more', 'Show more');
        more.type = 'button'; more.setAttribute('aria-expanded', 'false');
        more.addEventListener('click', () => {
          const expanded = more.getAttribute('aria-expanded') !== 'true';
          more.setAttribute('aria-expanded', String(expanded));
          preview.textContent = expanded ? value : short;
          more.textContent = expanded ? 'Show less' : 'Show more';
          // Opened at the end of the thread: stay on its first lines, not at the new end.
          if (expanded) pinned = nearBottom();
          // Folding a long message would otherwise leave the reader far below it.
          if (!expanded) bubble.scrollIntoView({ block: 'nearest' });
          syncJump();
        });
        bubble.appendChild(more);
      }
      return bubble;
    }
    function buildUser(it) {
      const row = el('div', 'chat-item chat-item-user');
      const bubble = userBubble(it.text);
      if (Array.isArray(it.images) && it.images.length) bubble.prepend(imageRow(it.images));
      row.appendChild(bubble);
      const time = messageTime(it.at);
      if (time) row.appendChild(time);
      return { el: row, reveal() { const more = row.querySelector('.chat-user-more[aria-expanded="false"]'); if (more) more.click(); }, update() {} };
    }

    function buildText() {
      const row = el('div', 'chat-item chat-item-text cmd');
      return {
        el: row,
        update(it) {
          const content = el('div', 'chat-text-content');
          content.appendChild(md(it.text));
          row.replaceChildren(content);
          const time = messageTime(it.at);
          if (time) row.appendChild(time);
          row.classList.toggle('is-streaming', !!it.open);
        },
      };
    }

    function buildThought() {
      const row = el('div', 'chat-item chat-item-thought');
      const head = el('button', 'chat-thought-head');
      head.type = 'button';
      head.setAttribute('aria-expanded', 'false');
      const label = el('span', 'chat-thought-label', 'Thinking');
      const mark = el('span', 'chat-thought-icon');
      head.append(mark, label);
      head.appendChild(icon('chevron', 'chat-chev'));
      const body = el('div', 'chat-thought-body cmd');
      body.hidden = true;
      row.appendChild(head);
      row.appendChild(body);
      let last = null;
      let dirty = true;
      const paintBody = () => { if (last && dirty) { body.replaceChildren(md(last.text)); dirty = false; } };
      head.addEventListener('click', () => {
        body.hidden = !body.hidden;
        head.setAttribute('aria-expanded', String(!body.hidden));
        row.classList.toggle('is-expanded', !body.hidden);
        if (!body.hidden) paintBody();
      });
      return {
        el: row,
        reveal() { if (body.hidden) head.click(); },
        update(it) {
          last = it;
          dirty = true;
          row.classList.toggle('is-live', !!it.open);
          label.textContent = it.open ? 'Thinking' : 'Thought';
          window.HuskMarks.put(mark, it.open ? 'think' : 'thought');
          if (!body.hidden) paintBody();
        },
      };
    }

    // The label a bare string input goes under, by what the tool does.
    function inputKey(kind) {
      if (kind === 'execute') return 'command';
      if (kind === 'edit') return 'patch';
      if (kind === 'read') return 'path';
      if (kind === 'fetch') return 'url';
      return 'input';
    }

    // Text shown up to a few lines, with a button for the rest, so nothing scrolls
    // inside its own box. An error is at the end of what was printed, so it keeps the
    // last lines.
    const CLIP_LINES = 10;
    function clipped(cls, value, { fromEnd = false, what = 'lines' } = {}) {
      const text = cap(value).replace(/\n+$/, '');
      const lines = text.split('\n');
      const long = lines.length > CLIP_LINES + 4 || text.length > 4000;
      const box = el('div', 'chat-clip');
      const pre = el('pre', cls, long ? (fromEnd ? lines.slice(-CLIP_LINES).join('\n').slice(-2000).replace(/^\s*\n/, '') : lines.slice(0, CLIP_LINES).join('\n').slice(0, 2000)) : text);
      box.appendChild(pre);
      if (long) {
        const more = el('button', 'ghost-link chat-clip-more', lines.length > CLIP_LINES ? `Show all ${lines.length} ${what}` : 'Show all of it');
        more.type = 'button';
        more.addEventListener('click', () => { pre.textContent = text; more.remove(); });
        box.appendChild(more);
      }
      return box;
    }

    function kvBlock(pairs) {
      const box = el('div', 'chat-kv');
      for (const [k, v] of pairs) {
        const row = el('div', 'chat-kv-row');
        row.appendChild(el('div', 'chat-kv-key', k));
        row.appendChild(clipped('chat-kv-val chat-tool-pre', v));
        box.appendChild(row);
      }
      return box;
    }

    function rawJson(v) {
      if (v === undefined) return '';
      try { return JSON.stringify(v, null, 2); } catch (_) { return str(v); }
    }

    const TOOL_STATE = { running: 'Running', waiting: 'Waiting for approval', done: 'Done', error: 'Failed', stopped: 'Stopped' };
    const steps = window.HuskToolSteps;

    // The file an edit call wrote, or '' when it names none.
    function writtenPath(it) {
      if (it.toolKind !== 'edit') return '';
      const inp = it.input && typeof it.input === 'object' ? it.input : {};
      return str((it.locations || [])[0] || inp.file_path || inp.path || ((it.diffs || [])[0] || {}).path);
    }
    function openFileButton(path, fromRepo) {
      const b = el('button', 'chat-file-open');
      b.type = 'button';
      b.title = 'Open ' + path;
      b.setAttribute('aria-label', b.title);
      b.appendChild(icon('open'));
      b.addEventListener('click', () => { if (typeof o.onOpenFile === 'function') o.onOpenFile(path, !!fromRepo); });
      return b;
    }

    // The picture a finished call read or made, or '' when it names none.
    function picturePath(it) {
      const inp = it.input && typeof it.input === 'object' ? it.input : {};
      const path = str(inp.file_path || inp.path || (it.locations || [])[0]);
      return it.status === 'done' && /\.(?:png|jpe?g|gif|webp)$/i.test(path) ? path : '';
    }
    const PICTURE_W = 520;
    // The picture as a data address, no wider than wide.
    async function readPicture(path, wide) {
      const res = await window.husk.fs.chatImage({ tabId, path }).catch(() => null);
      if (!res || !res.ok) return '';
      const { width, height, data } = res.pixels;
      const whole = document.createElement('canvas');
      whole.width = width; whole.height = height;
      whole.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width, height), 0, 0);
      if (width <= wide) return whole.toDataURL();
      const small = document.createElement('canvas');
      small.width = wide; small.height = Math.max(1, Math.round(height * wide / width));
      small.getContext('2d').drawImage(whole, 0, 0, small.width, small.height);
      return small.toDataURL();
    }
    // Read once it scrolls into view, so a long thread loads only what is looked at.
    function pictureOf(path) {
      const box = el('button', 'chat-tool-picture');
      box.type = 'button';
      box.title = 'See the whole picture';
      box.setAttribute('aria-label', `See ${path.split(/[\\/]/).pop()}`);
      box.addEventListener('click', async () => openImageLightbox(await readPicture(path, Infinity)));
      const seen = new IntersectionObserver(async (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        seen.disconnect();
        const src = await readPicture(path, PICTURE_W);
        if (!src) { box.remove(); return; }
        const img = document.createElement('img');
        img.alt = '';
        img.src = src;
        await img.decode().catch(() => {});
        box.replaceChildren(img);
        if (pinned) toBottom();
      }, { root: scroller });
      seen.observe(box);
      return box;
    }

    // A tool call is one light line: a mark for how it is going, what it does in plain
    // words, and how long it took. Pressing it opens the call itself in place: where it
    // ran, what it was given, and what came back.
    function buildTool() {
      const item = el('div', 'chat-item chat-tool');
      const row = el('div', 'chat-tool-row');
      const head = el('button', 'chat-tool-head');
      head.type = 'button';
      head.setAttribute('aria-expanded', 'false');
      const glyph = el('span', 'chat-tool-glyph');
      const text = el('span', 'chat-tool-text');
      const title = el('span', 'chat-tool-title');
      const detail = el('span', 'chat-tool-detail');
      const count = el('span', 'chat-tool-count');
      const time = el('span', 'chat-tool-time');
      text.append(title, detail);
      // All of it follows the name, so what is said of a call is read with it.
      head.append(glyph, text, count, time);
      const acts = el('span', 'chat-tool-acts');
      const halt = el('button', 'chat-tool-stop', 'Stop');
      halt.type = 'button';
      halt.title = 'Stop this command and the reply it belongs to';
      halt.addEventListener('click', () => { halt.disabled = true; doStop().then(() => { halt.disabled = false; }); });
      row.append(head, acts);
      // Under the name: the command itself while it runs, or why it failed.
      const now = el('div', 'chat-tool-now');
      now.hidden = true;
      const card = el('div', 'chat-tool-card');
      card.hidden = true;
      const diffs = el('div', 'chat-tool-diffs');
      diffs.hidden = true;
      item.append(row, now, card, diffs);

      let last = null;
      let dirty = true;
      let raw = false;
      let actsKey = '';
      let diffSig = '';
      let shownPicture = '';
      let counted = null;
      let changed = [];

      const commandOf = (it) => {
        const inp = it.input;
        if (typeof inp === 'string') return it.toolKind === 'execute' ? inp : '';
        return inp && typeof inp === 'object' && typeof inp.command === 'string' ? inp.command : '';
      };
      const button = (label, run) => {
        const b = el('button', 'chat-tool-btn', label);
        b.type = 'button';
        b.addEventListener('click', run);
        return b;
      };
      const inputPart = (it, command) => {
        const inp = it.input;
        if (raw) { const json = rawJson(inp); return json ? clipped('chat-tool-pre chat-tool-raw', json) : null; }
        if (command) return clipped('chat-tool-pre chat-tool-cmd', steps.commandParts(command).lines.join('\n'));
        const edits = steps.editsOf(it);
        if (edits.length) { const box = el('div', 'chat-tool-edits'); box.append(...edits.map(renderDiff)); return box; }
        const pairs = [];
        if (typeof inp === 'string') { if (inp) pairs.push([inputKey(it.toolKind), inp]); }
        else if (inp && typeof inp === 'object') { for (const k of Object.keys(inp)) pairs.push([k, typeof inp[k] === 'string' ? inp[k] : rawJson(inp[k])]); }
        else if (inp !== undefined && inp !== null) pairs.push([inputKey(it.toolKind), str(inp)]);
        if (Array.isArray(it.locations) && it.locations.length > 1) pairs.push(['files', it.locations.join('\n')]);
        return pairs.length ? kvBlock(pairs) : null;
      };
      const paintCard = () => {
        if (!last || !dirty) return;
        dirty = false;
        const command = commandOf(last);
        const failed = last.status === 'error';
        const bar = el('div', 'chat-tool-bar');
        const where = command ? steps.commandParts(command).where : '';
        bar.appendChild(el('span', 'chat-tool-label', 'Input'));
        bar.appendChild(el('span', 'chat-tool-where', where ? `In ${where}` : str(last.title) || 'Tool'));
        if (item.dataset.waiting) bar.appendChild(el('span', 'chat-tool-state', TOOL_STATE.waiting));
        bar.appendChild(el('span', 'chat-tool-bar-gap'));
        const rawBtn = button('Raw', () => { raw = !raw; dirty = true; paintCard(); card.querySelector('.chat-tool-btn').focus(); });
        rawBtn.setAttribute('aria-pressed', String(raw));
        rawBtn.title = 'Show the call exactly as the agent sent it';
        bar.appendChild(rawBtn);
        if (command) {
          const copy = button('Copy command', () => navigator.clipboard.writeText(command)
            .then(() => { copy.textContent = 'Copied'; }, () => { copy.textContent = 'Could not copy'; })
            .then(() => setTimeout(() => { copy.textContent = 'Copy command'; }, 1500)));
          bar.appendChild(copy);
        }
        const input = inputPart(last, command);
        const said = str(last.output);
        // A failure opens on the last lines, where the error usually is.
        const output = said ? clipped('chat-tool-pre chat-tool-out' + (failed ? ' is-error' : ''), said, { fromEnd: failed }) : el('div', 'chat-tool-none', last.status === 'running' ? 'Nothing printed yet' : 'Nothing printed');
        const outBar = el('div', 'chat-tool-bar chat-tool-bar-out');
        outBar.appendChild(el('span', 'chat-tool-label', 'Output'));
        if (failed) outBar.appendChild(el('span', 'chat-tool-failed', 'Failed'));
        card.replaceChildren(bar, input || el('div', 'chat-tool-none', 'No input'), outBar, output);
      };

      const paintDiffs = () => {
        const ds = Array.isArray(last && last.diffs) ? last.diffs : [];
        const nextSig = ds.map((d) => str(d.path) + ':' + str(d.newText).length + ':' + (d.oldText === null || d.oldText === undefined ? -1 : str(d.oldText).length)).join('|');
        if (nextSig === diffSig) return;
        diffSig = nextSig;
        diffs.replaceChildren(...ds.map(renderDiff));
        diffs.hidden = !ds.length;
      };

      const open = (on) => {
        card.hidden = !on;
        head.setAttribute('aria-expanded', String(on));
        item.classList.toggle('is-expanded', on);
        if (on) { dirty = true; paintCard(); }
      };
      head.addEventListener('click', () => { open(card.hidden); holdRun(item); });

      return {
        el: item,
        open: () => open(true),
        reveal(query) {
          if (card.hidden) open(true);
          if (!card.textContent.toLowerCase().includes(query)) card.querySelectorAll('.chat-clip-more').forEach((b) => b.click());
        },
        tick() {
          if (last && last.status === 'running' && last.startedAt && !item.dataset.waiting) time.textContent = steps.stepTime(Date.now() - last.startedAt);
        },
        update(it, pending, waiting) {
          last = it;
          dirty = true;
          const status = TOOL_STATE[it.status] ? it.status : 'running';
          const isWaiting = status === 'running' && !!(waiting && waiting.has(it.id));
          const shown = isWaiting ? 'waiting' : status;
          item.dataset.status = status;
          if (isWaiting) item.dataset.waiting = '1'; else delete item.dataset.waiting;
          if (glyph.dataset.state !== shown) {
            glyph.dataset.state = shown;
            glyph.setAttribute('role', 'img');
            glyph.setAttribute('aria-label', TOOL_STATE[shown]);
            if (status !== 'running') window.HuskMarks.put(glyph, '', () => glyph.replaceChildren(el('span', 'chat-tool-dot')));
          }
          if (status === 'running') window.HuskMarks.put(glyph, isWaiting ? 'approve' : ev && ev.callDoing ? ev.callDoing(it).mark : 'run');
          const file = status === 'done' && typeof o.onOpenFile === 'function' ? writtenPath(it) || picturePath(it) : '';
          const picture = picturePath(it);
          if (picture !== shownPicture) {
            shownPicture = picture;
            item.querySelector('.chat-tool-picture')?.remove();
            if (picture) item.appendChild(pictureOf(picture));
          }
          const wanted = status === 'running' && !isWaiting ? 'stop' : file;
          if (wanted !== actsKey) {
            actsKey = wanted;
            acts.replaceChildren(...(wanted === 'stop' ? [halt] : file ? [openFileButton(file)] : []));
          }
          const named = steps.stepName(it);
          title.textContent = named.name;
          detail.textContent = named.detail;
          detail.hidden = !named.detail;
          head.title = named.about;
          const command = commandOf(it);
          // All of it, cut only by the width: a part alone could read as something else.
          now.textContent = status === 'error' ? steps.faultLine(it.output) : status === 'running' && !named.detail && command ? steps.commandParts(command).rest.replace(/\s+/g, ' ').slice(0, 400) : '';
          now.hidden = !now.textContent;
          if (it.input !== counted) { counted = it.input; changed = steps.editsOf(it).map((d) => lineDiff(d.oldText, d.newText)).flat(); }
          const [added, removed] = ['+', '-'].map((sign) => changed.filter((op) => op[0] === sign).length);
          count.replaceChildren(...(status === 'done' && changed.length ? [added && el('span', 'chat-diff-add', `+${added}`), removed && el('span', 'chat-diff-del', `-${removed}`)].filter(Boolean) : []));
          // A moment is not worth a figure.
          const took = it.startedAt && it.endedAt - it.startedAt >= 1000 ? steps.stepTime(it.endedAt - it.startedAt) : '';
          time.textContent = isWaiting ? 'Needs approval' : status === 'error' ? (took ? `Failed after ${took}` : 'Failed') : status === 'stopped' ? 'Stopped' : took;
          this.tick();
          paintDiffs();
          if (!card.hidden) paintCard();
        },
      };
    }

    // ── runs ──
    // Calls made in a row stand as one block. While the agent works it shows the last
    // few and the one going on; once the reply moves on it folds to a line. The bar
    // beside that line has a piece per call, wider the longer it took.
    const RUN_KEEP = 3;
    const runs = new Map(); // key of a run's first call -> its block
    let runSig = '';
    function buildRun(key) {
      const box = el('div', 'chat-run');
      const top = el('div', 'chat-run-head');
      const sum = el('button', 'chat-run-sum');
      sum.type = 'button';
      const mark = el('span', 'chat-run-mark');
      const what = el('span', 'chat-run-what');
      const took = el('span', 'chat-run-time');
      const bad = el('span', 'chat-run-bad');
      sum.append(mark, what, took, bad, icon('down', 'chat-run-chev'));
      const strip = el('div', 'chat-run-strip');
      top.append(sum, strip);
      const earlier = el('button', 'chat-run-earlier');
      earlier.type = 'button';
      const body = el('div', 'chat-run-steps');
      box.append(top, earlier, body);
      const run = { key, el: box, body, group: null, held: null, all: false, sig: '' };
      const isOpen = () => (run.held === null ? run.group.live : run.held);
      const layout = () => {
        const { items: members, calls, live } = run.group;
        const on = isOpen();
        box.classList.toggle('is-open', on);
        // Folded, a run still shows the steps that failed.
        body.classList.toggle('is-folded', !on);
        body.hidden = !on && !calls.some((c) => c.status === 'error');
        sum.setAttribute('aria-expanded', String(on));
        const done = calls.filter((c) => c.status !== 'running');
        const from = live && !run.all && done.length > RUN_KEEP ? members.indexOf(done[done.length - RUN_KEEP]) : 0;
        members.forEach((it, i) => { const n = nodes.get(it.key); if (n) n.el.classList.toggle('is-earlier', i < from); });
        const hidden = members.slice(0, from).filter((it) => it.kind === 'tool').length;
        earlier.hidden = !on || !hidden;
        earlier.textContent = `${hidden} earlier ${hidden === 1 ? 'step' : 'steps'}`;
      };
      sum.addEventListener('click', () => { run.held = !isOpen(); run.all = true; layout(); });
      earlier.addEventListener('click', () => { run.all = true; layout(); });
      run.hold = () => { run.held = true; layout(); };
      run.tick = () => {
        const at = Date.now();
        const { calls, live } = run.group;
        const timed = calls.some((c) => c.startedAt);
        took.textContent = timed ? steps.stepTime(steps.busyMs(calls, at)) : '';
        strip.hidden = !timed;
        if (live) calls.forEach((c, i) => { if (c.status === 'running' && c.startedAt && strip.children[i]) strip.children[i].style.flexGrow = weight(c, at); });
      };
      // Long calls would leave no room for the short ones on a plain scale.
      const weight = (c, at) => Math.sqrt(Math.max(250, c.startedAt ? (c.endedAt || at) - c.startedAt : 250)).toFixed(1);
      run.update = (group, waiting) => {
        run.group = group;
        const { calls, live } = group;
        const sig = calls.map((c) => c.key + c.status + (c.endedAt || '') + (waiting.has(c.id) ? 'w' : '')).join() + live;
        if (sig !== run.sig) {
          run.sig = sig;
          const failed = calls.filter((c) => c.status === 'error').length;
          const asks = live && calls.some((c) => c.status === 'running' && waiting.has(c.id));
          window.HuskMarks.put(mark, live ? (asks ? 'approve' : 'work') : '');
          if (!live) mark.replaceChildren(icon('check'));
          what.textContent = live ? `${asks ? 'Waiting for you' : 'Working'}, step ${calls.length}` : `${calls.length} steps`;
          bad.textContent = failed ? `${failed} failed` : '';
          strip.replaceChildren(...calls.map((c) => {
            const b = el('button', 'chat-run-piece');
            b.type = 'button';
            b.tabIndex = -1; // each step can be reached in the list itself
            b.dataset.state = c.status;
            b.style.flexGrow = weight(c, Date.now());
            b.title = `${steps.stepName(c).name}${c.startedAt && c.endedAt ? `, ${steps.stepTime(c.endedAt - c.startedAt)}` : ''}`;
            b.setAttribute('aria-label', b.title);
            b.addEventListener('click', () => {
              run.all = true; run.hold();
              const n = nodes.get(c.key);
              if (n) { n.open(); n.el.scrollIntoView({ block: 'nearest' }); }
            });
            return b;
          }));
        }
        layout();
        run.tick();
      };
      return run;
    }
    // A step the reader opened keeps its run open.
    function holdRun(node) {
      for (const run of runs.values()) if (run.el.contains(node)) { run.hold(); return; }
    }
    // The child of the thread an item's node sits in: itself, or its run.
    function rowOf(node) {
      const box = node.parentNode === list ? null : node.closest('.chat-run');
      return box || node;
    }
    function layoutRuns(items, pending, waiting) {
      const shown = items.filter((it) => it && nodes.has(it.key));
      const groups = steps.groupRuns(shown, { turnOpen: !!state.turnOpen, pending });
      const sig = groups.map((g) => `${g.key}:${g.items[0].key}:${g.items.length}`).join();
      if (sig !== runSig) {
        runSig = sig;
        const inRun = new Map();
        for (const g of groups) {
          if (!runs.has(g.key)) runs.set(g.key, buildRun(g.key));
          for (const it of g.items) inRun.set(it.key, runs.get(g.key));
        }
        // Walk the thread in order, moving only what is out of place.
        let at = list.firstChild;
        const place = (node) => { if (node === at) at = at.nextSibling; else list.insertBefore(node, at); };
        let open = null;
        let inner = null;
        for (const it of shown) {
          const node = nodes.get(it.key).el;
          const run = inRun.get(it.key) || null;
          if (!run) { node.classList.remove('is-earlier'); place(node); open = null; continue; }
          if (run !== open) { place(run.el); open = run; inner = run.body.firstChild; }
          if (node === at) at = at.nextSibling;
          if (node === inner) inner = inner.nextSibling; else run.body.insertBefore(node, inner);
        }
        const kept = new Set(groups.map((g) => g.key));
        for (const [key, run] of runs) if (!kept.has(key)) { run.el.remove(); runs.delete(key); }
      }
      for (const g of groups) runs.get(g.key).update(g, waiting);
      const ticking = shown.some((it) => it.kind === 'tool' && it.status === 'running');
      if (ticking && !stepTimer) stepTimer = setInterval(tickSteps, 1000);
      else if (!ticking && stepTimer) { clearInterval(stepTimer); stepTimer = null; }
    }
    let stepTimer = null;
    function tickSteps() {
      for (const it of state.items || []) if (it && it.kind === 'tool' && it.status === 'running') nodes.get(it.key)?.tick?.();
      for (const run of runs.values()) if (run.group.live) run.tick();
    }

    function decisionLabel(it) {
      if (it.decision === 'expired') return 'Expired: agent restarted';
      const opt = (it.options || []).find((x) => x && x.optionId === it.decision);
      const kind = str(opt && opt.kind);
      if (kind === 'allow_all') return 'Allowed, with everything after it';
      if (kind === 'allow_always') return 'Always allowed';
      if (kind.startsWith('allow')) return 'Allowed';
      if (kind === 'reject_always') return 'Always denied';
      if (kind.startsWith('reject')) return 'Denied';
      return opt ? str(opt.name) : 'Dismissed';
    }

    function buildPermission() {
      const card = el('div', 'chat-item chat-perm');
      const created = clock(new Date());
      let wired = false;
      return {
        el: card,
        update(it, pending) {
          card.replaceChildren();
          const asking = str(it.title) === 'AskUserQuestion' && Array.isArray(it.input?.questions);
          const live = !it.decision && pending.indexOf(it.requestId) !== -1;
          card.classList.toggle('is-resolved', !live);
          card.classList.toggle('is-site', !!it.site && live);
          if (!live) {
            const line = el('div', 'chat-perm-line');
            line.appendChild(icon(it.site ? 'globe' : 'shield', 'chat-perm-icon'));
            line.appendChild(el('span', 'chat-perm-tool', asking ? 'Question' : str(it.title)));
            if (it.detail) line.appendChild(el('span', 'chat-perm-detail-inline', str(it.detail)));
            const verdict = it.decision ? (asking ? (it.decision === 'allow' ? 'Answered' : 'Dismissed') : decisionLabel(it)) : 'Expired: agent restarted';
            const v = el('span', 'chat-perm-verdict', verdict);
            v.dataset.verdict = /allow/i.test(verdict) || (asking && it.decision === 'allow') ? 'allow' : it.decision && it.decision !== 'expired' ? 'deny' : 'none';
            line.appendChild(v);
            card.appendChild(line);
            return;
          }
          if (it.site) { paintSite(card, it); if (!wired) { wired = true; forceScroll = true; } return; }
          const head = el('div', 'chat-perm-head');
          head.appendChild(el('span', 'chat-pill chat-pill-time', created));
          const pill = el('span', 'chat-pill chat-pill-status', asking ? 'Waiting for your answer' : 'Waiting for approval');
          pill.dataset.state = 'waiting';
          head.appendChild(pill);
          card.appendChild(head);
          card.appendChild(el('div', 'chat-perm-title', asking ? 'Question' : str(it.title)));
          // AskUserQuestion is answered by picking options, not Allow/Deny. The
          // picks go back as updatedInput.answers keyed by question and header,
          // which claude reads as the tool result (verified against stream-json).
          // Only this exact tool gets the picker; any other tool with a
          // questions-shaped input still shows its real detail below.
          if (str(it.title) === 'AskUserQuestion' && it.input && Array.isArray(it.input.questions)) {
            const qs = it.input.questions;
            const picks = qs.map(() => new Set());
            const wrap = el('div', 'chat-ask');
            const submit = el('button', 'btn-primary chat-perm-btn', 'Submit');
            submit.type = 'button';
            submit.disabled = true;
            submit.title = 'Select at least one option for each question to submit';
            qs.forEach((q, qi) => {
              const block = el('div', 'chat-ask-q');
              if (q && q.header) block.appendChild(el('span', 'chat-ask-tag', str(q.header)));
              if (q && q.question) block.appendChild(el('div', 'chat-ask-question', str(q.question)));
              const multi = !!(q && q.multiSelect);
              const list = el('div', 'chat-ask-options');
              let other;
              for (const o of (Array.isArray(q && q.options) ? q.options : [])) {
                if (!o || typeof o !== 'object') continue;
                const b = el('button', 'chat-ask-option chat-ask-choice');
                b.type = 'button';
                b.appendChild(el('span', 'chat-ask-label', str(o.label)));
                if (o.description) b.appendChild(el('span', 'chat-ask-desc', str(o.description)));
                b.addEventListener('click', () => {
                  const set = picks[qi];
                  if (other) other.value = '';
                  if (multi) { if (set.has(o.label)) set.delete(o.label); else set.add(o.label); }
                  else { set.clear(); set.add(o.label); }
                  for (const btn of list.querySelectorAll('.chat-ask-choice')) {
                    const lbl = btn.querySelector('.chat-ask-label');
                    btn.classList.toggle('is-sel', !!(lbl && set.has(lbl.textContent)));
                  }
                  submit.disabled = !picks.length || picks.some((picked) => picked.size === 0);
                });
                list.appendChild(b);
              }
              block.appendChild(list);
              if (q?.isOther || !q?.options?.length) {
                other = el('input', 'chat-ask-other');
                other.type = q?.isSecret ? 'password' : 'text';
                other.placeholder = q?.options?.length ? 'Other answer' : 'Your answer';
                other.setAttribute('aria-label', str(q?.header || q?.question || 'Your answer'));
                other.autocomplete = 'off';
                other.addEventListener('input', () => {
                  picks[qi].clear();
                  if (other.value.trim()) picks[qi].add(other.value.trim());
                  for (const btn of list.querySelectorAll('.chat-ask-choice')) btn.classList.remove('is-sel');
                  submit.disabled = !picks.length || picks.some((picked) => picked.size === 0);
                });
                block.appendChild(other);
              }
              wrap.appendChild(block);
            });
            card.appendChild(wrap);
            const resolve = (optionId, answers) => {
              for (const btn of card.querySelectorAll('button')) btn.disabled = true;
              const requestId = it.requestId;
              Promise.resolve()
                .then(() => api.permission({ tabId, requestId, optionId, answers }))
                .then((res) => { if (res && res.ok === false) apply({ type: 'error', text: res.error || 'The decision did not reach the agent.' }); })
                .catch((err) => apply({ type: 'error', text: (err && err.message) || 'The decision did not reach the agent.' }));
              apply({ type: 'permission_resolved', requestId, optionId });
            };
            const askActions = el('div', 'chat-perm-actions');
            submit.addEventListener('click', () => {
              if (!picks.length || picks.some((picked) => picked.size === 0)) return;
              const answers = {};
              qs.forEach((q, qi) => {
                const labels = [...picks[qi]];
                if (q && q.id) answers[str(q.id)] = labels;
                if (q && q.question) answers[str(q.question)] = labels;
                if (q && q.header) answers[str(q.header)] = labels;
              });
              resolve('allow', answers);
            });
            const dismiss = el('button', 'ghost-btn chat-perm-btn', 'Dismiss');
            dismiss.type = 'button';
            dismiss.addEventListener('click', () => resolve('deny', undefined));
            askActions.appendChild(submit);
            askActions.appendChild(dismiss);
            card.appendChild(askActions);
            if (!wired) { wired = true; forceScroll = true; }
            return;
          }
          const detail = str(it.detail) || prettyInput(it.input);
          if (detail) card.appendChild(el('pre', 'chat-perm-detail', cap(detail)));
          const actions = el('div', 'chat-perm-actions');
          const opts = Array.isArray(it.options) && it.options.length ? it.options
            : [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
          for (const opt of opts) {
            const kind = str(opt.kind);
            // Allow all is the wide answer, so it is not dressed as the default one.
            const b = el('button', kind.startsWith('allow') && kind !== 'allow_all' ? 'btn-primary chat-perm-btn' : 'ghost-btn chat-perm-btn', str(opt.name) || str(opt.optionId));
            b.type = 'button';
            if (kind === 'allow_all') b.title = 'Allow this and everything else this chat asks to do, without asking again, until you turn it off or the chat ends';
            b.addEventListener('click', () => {
              for (const other of actions.querySelectorAll('button')) other.disabled = true;
              const requestId = it.requestId;
              const optionId = opt.optionId;
              Promise.resolve()
                .then(() => api.permission({ tabId, requestId, optionId }))
                .then((res) => { if (res && res.ok === false) apply({ type: 'error', text: res.error || 'The decision did not reach the agent.' }); })
                .catch((err) => apply({ type: 'error', text: (err && err.message) || 'The decision did not reach the agent.' }));
              apply({ type: 'permission_resolved', requestId, optionId });
            });
            actions.appendChild(b);
          }
          card.appendChild(actions);
          if (!wired) { wired = true; forceScroll = true; }
        },
      };
    }

    // Husk's own question about a page: who asks, for what, and where. Words of the
    // page's own stand apart, under their own heading.
    function paintSite(card, it) {
      const s = it.site;
      const who = agentName.charAt(0).toUpperCase() + agentName.slice(1);
      const wants = {
        open: `${who} wants to open`, read: `The page moved on. ${who} wants to read`, use: `${who} wants to click and type on`,
        do: `${who} wants to ${str(it.title).charAt(0).toLowerCase()}${str(it.title).slice(1)} on`,
      };
      const words = el('div', 'chat-site-words');
      words.appendChild(el('div', 'chat-site-ask', wants[s.what] || wants.use));
      words.appendChild(el('div', 'chat-site-name', str(s.name)));
      card.appendChild(words);
      const plain = str(s.url).replace(/^https?:\/\//, '').replace(/\/$/, '');
      if (plain !== str(s.name) && (s.what === 'open' || s.what === 'read')) card.appendChild(el('div', 'chat-site-url', str(s.url)));
      if (s.says) { const said = el('div', 'chat-site-says'); said.appendChild(el('span', '', 'The page calls it')); said.appendChild(el('q', '', str(s.says))); card.appendChild(said); }
      if (s.what === 'open' && s.web) card.appendChild(el('div', 'chat-site-note', str(s.note) || 'It opens in an isolated browser, away from your files and network.'));
      const actions = el('div', 'chat-perm-actions');
      const all = [];
      const answer = (opt, cls) => {
        const b = el('button', cls, str(opt.name));
        b.type = 'button';
        // A click already on its way when the card appears does not answer it.
        b.disabled = true;
        b.addEventListener('click', () => {
          for (const other of all) other.disabled = true;
          api.permission({ tabId, requestId: it.requestId, optionId: opt.optionId }).catch(() => {});
          apply({ type: 'permission_resolved', requestId: it.requestId, optionId: opt.optionId });
        });
        all.push(b);
        return b;
      };
      const options = it.options || [];
      const wide = options.find((o) => o.kind === 'allow_always');
      for (const opt of options) if (opt !== wide) actions.appendChild(answer(opt, opt.kind === 'allow_once' ? 'btn-primary chat-perm-btn' : 'ghost-btn chat-perm-btn'));
      if (wide) actions.appendChild(answer(wide, 'chat-site-wide'));
      setTimeout(() => { for (const b of all) b.disabled = false; }, 400);
      card.appendChild(actions);
    }

    const PLAN_MARK = { completed: '✓', in_progress: '◐', pending: '○' };
    function buildPlan() {
      const card = el('div', 'chat-item chat-plan');
      return {
        el: card,
        update(it) {
          card.replaceChildren();
          const entries = Array.isArray(it.entries) ? it.entries : [];
          const done = entries.filter((e) => e && e.status === 'completed').length;
          const head = el('div', 'chat-plan-head');
          head.appendChild(icon('plan', 'chat-plan-icon'));
          head.appendChild(el('span', 'chat-plan-title', 'Plan'));
          head.appendChild(el('span', 'chat-plan-count', `${done} of ${entries.length} done`));
          card.appendChild(head);
          const ul = el('ul', 'chat-plan-list');
          for (const e of entries) {
            const status = str(e && e.status) || 'pending';
            const li = el('li', 'chat-plan-entry');
            li.dataset.status = status;
            li.appendChild(el('span', 'chat-plan-mark', PLAN_MARK[status] || PLAN_MARK.pending));
            li.appendChild(el('span', 'chat-plan-text', str(e && e.content)));
            ul.appendChild(li);
          }
          card.appendChild(ul);
        },
      };
    }

    // Files that moved in the working tree while the turn ran. The card lists
    // them; the diff itself opens beside the thread.
    const CHANGE_LETTER = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', copied: 'C', untracked: 'A', conflicted: 'U' };
    const CHANGES_SHOWN = 6;
    function openCanvas(req) {
      if (typeof o.onOpenCanvas === 'function') { try { o.onOpenCanvas(req); } catch (_) {} }
    }
    function statSpan(adds, dels) {
      const box = el('span', 'chat-changes-stat');
      if (adds > 0) box.appendChild(el('span', 'is-add', '+' + adds));
      if (dels > 0) box.appendChild(el('span', 'is-del', '-' + dels));
      return box;
    }
    function buildChanges() {
      const card = el('div', 'chat-item chat-changes');
      return {
        el: card,
        update(it) {
          card.replaceChildren();
          const files = Array.isArray(it.files) ? it.files : [];
          const head = el('button', 'chat-changes-head');
          head.type = 'button';
          head.title = 'Files in the working tree that changed while this turn ran';
          head.appendChild(icon('diff', 'chat-changes-icon'));
          head.appendChild(el('span', 'chat-changes-title', (it.partial ? 'At least ' : '') + (files.length === 1 ? '1 file changed during this turn' : files.length + ' files changed during this turn')));
          head.appendChild(statSpan(it.adds, it.dels));
          head.appendChild(el('span', 'chat-changes-open', 'View'));
          head.appendChild(icon('chevron', 'chat-changes-chev'));
          head.addEventListener('click', () => openCanvas({ tab: 'changes', path: files[0] ? files[0].path : '' }));
          card.appendChild(head);
          const ul = el('div', 'chat-changes-list');
          for (const f of files.slice(0, CHANGES_SHOWN)) {
            const row = el('button', 'chat-changes-row');
            row.type = 'button';
            row.title = str(f.path);
            const letter = el('span', 'chat-changes-letter', CHANGE_LETTER[f.status] || 'M');
            letter.dataset.status = str(f.status);
            row.appendChild(letter);
            row.appendChild(el('span', 'chat-changes-path', str(f.path)));
            row.appendChild(statSpan(f.adds, f.dels));
            row.addEventListener('click', () => openCanvas({ tab: 'changes', path: str(f.path) }));
            const line = el('div', 'chat-changes-line');
            line.appendChild(row);
            if (f.status !== 'deleted' && typeof o.onOpenFile === 'function') line.appendChild(openFileButton(str(f.path), true));
            ul.appendChild(line);
          }
          if (files.length > CHANGES_SHOWN) {
            const more = el('button', 'chat-changes-row chat-changes-more', 'and ' + (files.length - CHANGES_SHOWN) + ' more');
            more.type = 'button';
            more.addEventListener('click', () => openCanvas({ tab: 'changes', path: '' }));
            ul.appendChild(more);
          }
          card.appendChild(ul);
        },
      };
    }

    // The branch's pull request, with where its checks stand.
    function buildPr() {
      const chip = el('button', 'chat-item chat-pr');
      chip.type = 'button';
      return {
        el: chip,
        update(it) {
          chip.replaceChildren();
          const c = it.checks || {};
          const state = str(c.state) || 'none';
          chip.dataset.checks = state;
          chip.appendChild(icon('pr', 'chat-pr-icon'));
          chip.appendChild(el('span', 'chat-pr-num', 'PR #' + it.number));
          chip.appendChild(el('span', 'chat-pr-title', str(it.title)));
          if (state !== 'none') {
            chip.appendChild(el('span', 'chat-pr-dot'));
            const word = state === 'failing' ? (c.failed === 1 ? '1 check failing' : c.failed + ' checks failing')
              : state === 'pending' ? 'checks running' : 'checks passing';
            chip.appendChild(el('span', 'chat-pr-state', word));
          }
          chip.onclick = () => openCanvas({ tab: state === 'failing' || state === 'pending' ? 'checks' : 'pr' });
        },
      };
    }

    // The turn a footer closes: the user message that opened it and every
    // reply block since, read from the live state when an action is pressed.
    function turnOf(key) {
      const items = Array.isArray(state.items) ? state.items : [];
      const at = items.findIndex((x) => x && x.key === key);
      if (at === -1) return { prompt: '', reply: '' };
      let k = at - 1;
      const parts = [];
      while (k >= 0 && items[k] && items[k].kind !== 'user') {
        if (items[k].kind === 'text') parts.unshift(str(items[k].text));
        k--;
      }
      return { prompt: k >= 0 && items[k] ? str(items[k].text) : '', promptKey: k >= 0 && items[k] ? items[k].key : null, reply: parts.join('\n\n').trim() };
    }

    function actionBtn(name, label, cls, onClick) {
      const b = el('button', 'chat-act ' + cls);
      b.type = 'button';
      b.title = label;
      b.setAttribute('aria-label', label);
      b.appendChild(icon(name));
      b.addEventListener('click', onClick);
      return b;
    }

    function buildMeta(first) {
      const row = el('div', 'chat-item chat-meta');
      const key = first && first.key;
      return {
        el: row,
        update(it) {
          row.replaceChildren();
          row.classList.toggle('is-error', !!it.isError);
          if (it.stopReason !== undefined) {
            const parts = [];
            const reason = str(it.stopReason);
            const head = it.isError ? 'Failed' : (reason === 'cancelled' ? 'Stopped' : (reason === 'max_tokens' ? 'Cut off at the token limit' : 'Done'));
            const dur = fmtDuration(it.durationMs);
            parts.push(dur ? `${head} in ${dur}` : head);
            const cost = fmtCost(it.costUsd);
            if (cost) parts.push(cost);
            const acts = el('div', 'chat-turn-actions');
            acts.appendChild(actionBtn('copy', 'Copy response', 'chat-act-copy', (e) => {
              const b = e.currentTarget;
              const text = turnOf(key).reply;
              Promise.resolve()
                .then(() => navigator.clipboard.writeText(text))
                .then(() => { b.classList.add('is-done'); setTimeout(() => b.classList.remove('is-done'), 1200); })
                .catch(() => {});
            }));
            acts.appendChild(actionBtn('rerun', 'Edit and resend this prompt', 'chat-act-rerun', () => {
              const t = turnOf(key);
              if (!t.prompt || !t.promptKey) return;
              beginEdit(t.promptKey, t.prompt);
              try { input.setSelectionRange(t.prompt.length, t.prompt.length); } catch (_) {}
            }));
            if (typeof o.onOpenTerminal === 'function') {
            }
            acts.appendChild(el('span', 'chat-meta-line', parts.join(' · ')));
            row.appendChild(acts);
            if (it.isError && it.text) row.appendChild(el('div', 'chat-meta-error', str(it.text)));
            return;
          }
          if (it.job) row.appendChild(icon({ error: 'cross', stopped: 'stop' }[it.job] || 'check', `chat-job-mark is-${it.job}`));
          row.appendChild(el('span', it.isError ? 'chat-meta-error' : 'chat-meta-line', str(it.text)));
        },
      };
    }

    const BUILDERS = { user: buildUser, text: buildText, thought: buildThought, tool: buildTool, permission: buildPermission, plan: buildPlan, changes: buildChanges, pr: buildPr, meta: buildMeta };

    // ── paint ──

    const jump = el('button', 'chat-jump');
    jump.type = 'button';
    jump.hidden = true;
    jump.title = 'Go to the latest message';
    jump.appendChild(icon('down'));
    const jumpLabel = el('span', '', 'Latest');
    jump.appendChild(jumpLabel);
    jump.addEventListener('click', () => { pinned = true; toBottom(); syncJump(); });
    // Someone who scrolls up is often looking for something said before.
    // It sits in the corner the find bar opens in.
    const seek = el('button', 'chat-seek');
    seek.type = 'button';
    seek.hidden = true;
    seek.title = `Find in this chat (${/mac/i.test(navigator.platform) ? '\u2318F' : 'Ctrl F'})`;
    seek.setAttribute('aria-label', 'Find in this chat');
    seek.appendChild(icon('find'));
    seek.addEventListener('click', () => find.open());
    pane.appendChild(seek);
    const upThread = el('div', 'chat-up');
    upThread.append(jump);
    upThread.hidden = true;
    dock.appendChild(upThread);
    let seenItems = 0;
    // Offered while the reader is up the thread, counting what arrived below.
    function syncJump() {
      const n = Array.isArray(state.items) ? state.items.length : 0;
      if (pinned) seenItems = n;
      jump.hidden = upThread.hidden = seek.hidden = pinned || scroller.clientHeight <= 0;
      const fresh = n - seenItems;
      jumpLabel.textContent = fresh > 0 ? `${fresh} new` : 'Latest';
    }

    function nearBottom() {
      return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= NEAR_BOTTOM_PX;
    }
    // Pinned to the bottom until the reader scrolls up. A thread replayed into a
    // hidden pane has no height yet, so the pin is kept and honoured the moment
    // the pane (or a late image) gives it one.
    let pinned = true;
    let lastScrollTop = 0;
    let restoreScrollPending = false;
    let restoreScrollTop = 0;
    // Where the thread was last put by itself. Up from there, in a box of the same
    // size, is the reader's own scroll; anything else that moves it is layout.
    let put = { top: 0, box: '' };
    const boxOf = () => `${scroller.clientWidth}x${scroller.clientHeight}`;
    function toBottom() { scroller.scrollTop = scroller.scrollHeight; put = { top: scroller.scrollTop, box: boxOf() }; }
    function noticeReader() {
      if (nearBottom()) pinned = true;
      else if (boxOf() === put.box && scroller.scrollTop < put.top - 1) pinned = false;
    }
    scroller.addEventListener('scroll', () => { if (restoreScrollPending || scroller.clientHeight <= 0) return; lastScrollTop = scroller.scrollTop; noticeReader(); syncJump(); });
    let resizeObserver = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        if (scroller.clientHeight <= 0) return;
        if (restoreScrollPending && !pinned) { scroller.scrollTop = restoreScrollTop; lastScrollTop = restoreScrollTop; restoreScrollPending = false; }
        else if (pinned) toBottom();
      });
      resizeObserver.observe(scroller);
      resizeObserver.observe(list);
    }

    function paint() {
      allowAll.hidden = !state.allowAll;
      if (destroyed) return;
      // A scroll of this very moment has not been told yet.
      if (pinned && !restoreScrollPending && scroller.clientHeight > 0) noticeReader();
      const stick = forceScroll || pinned;
      if (forceScroll) pinned = true;
      forceScroll = false;
      const items = Array.isArray(state.items) ? state.items : [];
      const pending = Array.isArray(state.pending) ? state.pending : [];
      // Tool calls held on a live permission card read as waiting for approval.
      const waiting = new Set();
      for (const it of items) {
        if (it && it.kind === 'permission' && it.toolCallId && !it.decision && pending.indexOf(it.requestId) !== -1) waiting.add(it.toolCallId);
      }
      for (const [i, it] of items.entries()) {
        if (!it || !it.key || (it.kind === 'tool' && ev && ev.isBrowserTool(it))) continue;
        let n = nodes.get(it.key);
        const sig = sigOf(it, pending, waiting);
        if (!n) {
          const build = BUILDERS[it.kind] || BUILDERS.meta;
          n = build(it);
          n.sig = null;
          nodes.set(it.key, n);
          // A line can go in ahead of text that is still being written.
          const after = items[i + 1] && nodes.get(items[i + 1].key);
          if (after) list.insertBefore(n.el, rowOf(after.el)); else list.appendChild(n.el);
        }
        if (n.sig !== sig) {
          n.sig = sig;
          try { n.update(it, pending, waiting); } catch (err) { n.el.textContent = str(it.text) || ''; }
        }
      }
      layoutRuns(items, pending, waiting);
      empty.hidden = items.length > 0;
      paintMeta();
      jobs.update(state);
      setRunningInternal(!!state.turnOpen);
      updateTyping();
      if (stick) toBottom();
      syncJump();
      if (find.isOpen() && !findTimer) findTimer = setTimeout(() => { findTimer = null; find.refresh(() => found.indexOf(foundKey)); }, 250);
      if (typeof o.onState === 'function') { try { o.onState(state); } catch (_) {} }
      // Commands can land after the user already typed "/", so a fresh list
      // refreshes an open or pending popover.
      if (state.commands !== lastCommands) {
        lastCommands = state.commands;
        if (document.activeElement === input) updateAc();
      }
    }

    // ── find ──
    let found = [];
    let foundKey = '';
    let foundQuery = '';
    let findTimer = null;
    function itemText(it) {
      const inp = it.input;
      const files = (it.files || []).map((f) => f.path);
      const plan = (it.entries || []).map((e) => e.content);
      const diffs = (it.diffs || []).flatMap((d) => [d.path, d.oldText, d.newText]);
      const input = inp && typeof inp === 'object' ? Object.values(inp).map((v) => (typeof v === 'string' ? v : rawJson(v))) : [inp];
      return [it.text, it.title, it.detail, it.output, ...input, ...files, ...plan, ...diffs].filter(Boolean).join('\n').toLowerCase();
    }
    function markFound() {
      const all = [];
      let current = [];
      for (const key of found) {
        const n = nodes.get(key);
        const ranges = n ? window.HuskFind.rangesIn(n.el, foundQuery) : [];
        if (key === foundKey) current = ranges; else all.push(...ranges);
      }
      window.HuskFind.mark(tabId, all, current);
      return current[0];
    }
    const find = window.HuskFind.create({
      host: pane,
      label: 'Find in this chat',
      search(query) {
        foundQuery = query.toLowerCase();
        found = !foundQuery ? [] : (state.items || []).filter((it) => {
          const n = nodes.get(it.key);
          return itemText(it).includes(foundQuery) || (n && n.el.textContent.toLowerCase().includes(foundQuery));
        }).map((it) => it.key);
        if (!found.includes(foundKey)) foundKey = '';
        markFound();
        return found.length;
      },
      go(index) {
        foundKey = found[index];
        const n = nodes.get(foundKey);
        if (!n) return;
        holdRun(n.el);
        if (n.reveal && !window.HuskFind.rangesIn(n.el, foundQuery).length) n.reveal(foundQuery);
        const first = markFound();
        const box = (first || n.el).getBoundingClientRect();
        scroller.scrollTop += box.top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3;
      },
      onClose() { try { input.focus(); } catch (_) {} },
    });

    // Adjacent stream chunks of one kind fold into one event before reducing.
    // The reducer appends a chunk to the open block of its kind, so a+b in one
    // call lands exactly where a then b would, at a fraction of the bridge cost.
    function coalesce(events) {
      const out = [];
      for (const ev of events) {
        const prev = out[out.length - 1];
        if (prev && (ev.type === 'text' || ev.type === 'thought') && prev.type === ev.type && prev._merged !== undefined) {
          prev._merged += str(ev.text);
          continue;
        }
        if (ev.type === 'text' || ev.type === 'thought') out.push({ type: ev.type, _merged: str(ev.text), _at: ev.at });
        else out.push(ev);
      }
      return out.map((e) => (e._merged !== undefined
        ? Object.assign({ type: e.type, text: e._merged }, e._at === undefined ? {} : { at: e._at })
        : e));
    }

    function drain() {
      if (!queue.length) return;
      const batch = coalesce(queue);
      queue = [];
      for (const ev of batch) {
        try { state = reduce(state, ev) || state; } catch (_) {}
      }
    }

    function flush() {
      frame = null;
      if (destroyed) return;
      drain();
      paint();
    }

    function schedule() {
      if (frame !== null || destroyed) return;
      const raf = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : (fn) => setTimeout(fn, 16);
      frame = raf(flush);
    }

    function apply(eventArg) {
      if (destroyed || !eventArg || typeof eventArg !== 'object') return;
      let event = eventArg;
      watchLimit(event);
      // A live model from this agent resolves the post-switch prompt. Replayed
      // history never reaches here, so a carried-over model cannot clear it.
      if (modelPrompt && event.type === 'session' && ev && ev.modelValue(event.model)) modelPrompt = false;
      if (event.type === 'user') {
        turnStartedAt = Date.now();
        event = Object.assign({}, event, { at: timestampValue(event.at) || turnStartedAt });
      } else if (event.type === 'text' || event.type === 'text_final') {
        event = Object.assign({}, event, { at: timestampValue(event.at) || Date.now() });
      }
      // ACP reports no turn duration, so the footer falls back to the time
      // since the message was sent, measured here.
      if (event.type === 'turn_end' && typeof event.durationMs !== 'number' && turnStartedAt) {
        event = Object.assign({}, event, { durationMs: Date.now() - turnStartedAt });
      }
      if (event.type === 'turn_end' || event.type === 'error') turnStartedAt = 0;
      queue.push(event);
      schedule();
    }

    let lastCommands = null;

    // Shown while a turn runs, except when the agent is already streaming a
    // visible block or is waiting on the reader (a permission card is the state
    // then). Always last in the list so it reads as what comes next.
    function updateTyping() {
      const items = Array.isArray(state.items) ? state.items : [];
      const last = items.length ? items[items.length - 1] : null;
      const pendingPerm = Array.isArray(state.pending) && state.pending.length > 0;
      const streaming = !!(last && last.open && (last.kind === 'text' || last.kind === 'thought'));
      // A step going on in a run already says what is happening.
      const inRun = [...runs.values()].some((r) => r.group.live && r.group.calls.some((c) => c.status === 'running'));
      const show = running && !exited && !pendingPerm && !streaming && !inRun;
      const now = ev && ev.doing ? ev.doing(state) : { word: 'Thinking', mark: 'think' };
      window.HuskMarks.put(typingMark, now.mark, () => { typingLabel.textContent = now.word; });
      if (queueBox.parentNode === list && list.lastElementChild !== queueBox && (!typing.parentNode || list.lastElementChild !== typing)) list.appendChild(queueBox);
      if (show) { if (typing.parentNode !== list || list.lastElementChild !== typing) list.appendChild(typing); }
      else if (typing.parentNode) typing.remove();
    }

    function setRunningInternal(on) {
      const next = !!on;
      if (next === running) { syncComposer(); return; }
      running = next;
      // A finished turn may have written files, so the next "@" reindexes.
      if (!running) fileIndexStale = true;
      syncComposer();
      if (typeof o.onRunningChange === 'function') { try { o.onRunningChange(running); } catch (_) {} }
      if (!running) {
        let prepare;
        try { prepare = typeof o.beforeNextTurn === 'function' ? o.beforeNextTurn() : null; } catch (_) {}
        Promise.resolve(prepare).catch(() => {}).then(() => setTimeout(flushQueue, 0));
      }
      updateTyping();
    }

    function reset() {
      queue = [];
      queued = [];
      sendNowItem = null;
      clearInterval(holdTimer);
      hold = null;
      holdTries = 0;
      lastSent = null;
      paintHold();
      modelPrompt = false;
      state = emptyThread();
      nodes.clear();
      runs.clear();
      runSig = '';
      list.replaceChildren();
      exited = false;
      closeAc();
      fileIndexStale = true;
      paint();
    }

    // Rebuilds the thread from a recorded event log in one pass, the way a
    // reloaded window catches up with a chat whose agent kept running. No
    // turn timing is taken from replayed events; an open turn is timed from
    // now so its footer still reads a duration.
    function replay(events, replayOpts) {
      if (destroyed) return;
      const ro = replayOpts || {};
      for (const e of Array.isArray(events) ? events : []) {
        if (e && typeof e === 'object') queue.push(e);
      }
      drain();
      if (ro.turnOpen !== undefined && !!ro.turnOpen !== !!state.turnOpen) state = Object.assign({}, state, { turnOpen: !!ro.turnOpen });
      turnStartedAt = state.turnOpen ? Date.now() : 0;
      forceScroll = true;
      if (frame !== null) frame = null;
      paint();
    }

    paintMeta();
    syncComposer();
    paint();

    return {
      el: pane,
      apply,
      flush() { if (frame !== null) { frame = null; } drain(); paint(); },
      getState() { drain(); return state; },
      pauseQueue() { queuePaused = true; },
      rememberScroll() { if (!restoreScrollPending && scroller.clientHeight > 0) { lastScrollTop = scroller.scrollTop; pinned = nearBottom(); } },
      captureUi() {
        return { draft: input.value, pendingText, histIdx, histDraft, editingKey, images: pendingImages.slice(), queued: queued.slice(), hold: hold && { ...hold }, scrollTop: scroller.clientHeight > 0 ? scroller.scrollTop : lastScrollTop, pinned: scroller.clientHeight > 0 ? nearBottom() : pinned };
      },
      // live: the pane was in use throughout, so its own field is the newer one.
      restoreUi(saved, { live = false } = {}) {
        if (!saved) return;
        if (!live) {
          setInputValue(saved.draft || '');
          pendingText = str(saved.pendingText) + pendingText;
          pendingImages = Array.isArray(saved.images) ? saved.images.slice() : [];
          histIdx = Number.isInteger(saved.histIdx) ? saved.histIdx : -1;
          histDraft = str(saved.histDraft);
        }
        editingKey = state.items.some((it) => it.kind === 'user' && it.key === saved.editingKey) ? saved.editingKey : null;
        editNote.hidden = !editingKey;
        queued = (Array.isArray(saved.queued) ? saved.queued : []).concat(queued);
        hold = saved.hold && typeof saved.hold === 'object' ? { until: Number(saved.hold.until) || 0, failed: saved.hold.failed || null } : null;
        paintAttachments(); watchHold(); syncComposer();
        queuePaused = false;
        setTimeout(flushQueue, 0);
        pinned = saved.pinned !== false;
        forceScroll = false;
        restoreScrollTop = lastScrollTop = saved.scrollTop || 0;
        restoreScrollPending = !pinned;
        requestAnimationFrame(() => {
          if (pinned) toBottom();
          else if (scroller.clientHeight > 0) { scroller.scrollTop = restoreScrollTop; lastScrollTop = restoreScrollTop; restoreScrollPending = false; }
        });
      },
      setRunning(on) {
        // An external stop (the process went away) has to close the turn in the
        // state too, or the next paint would read turnOpen and flip it back.
        if (!on && state.turnOpen) state = Object.assign({}, state, { turnOpen: false });
        setRunningInternal(on);
      },
      setStarting(on) { starting = !!on; syncComposer(); paintQueue(); },
      setExited(on) {
        exited = !!on;
        if (exited && hold) { queueFailed(); clearInterval(holdTimer); hold = null; paintHold(); }
        if (exited && queued.length) {
          // Nobody will take them now; back into the field, in order.
          const back = queued.map((q) => q.text).filter(Boolean).join('\n');
          queued = [];
          sendNowItem = null;
          paintQueue();
          const draft = pendingText + input.value;
          setInputValue(draft ? back + '\n' + draft : back);
        }
        // Nobody is left to answer an open permission, so its card collapses.
        if (exited && Array.isArray(state.pending) && state.pending.length) {
          drain();
          state = Object.assign({}, state, { pending: [], turnOpen: false });
          paint();
        }
        if (exited) closeAc();
        syncComposer();
      },
      setInfo(info) {
        const i = info || {};
        if (i.agentName !== undefined) agentName = str(i.agentName) || 'the agent';
        if (i.title !== undefined) infoTitle = str(i.title);
        if (i.cwd !== undefined && str(i.cwd) !== cwd) { cwd = str(i.cwd); fileIndex = null; fileIndexStale = true; }
        paintMeta();
        syncComposer();
      },
      isRunning() { return running; },
      promptModel(on) { modelPrompt = !!on; paintMeta(); },
      needsModelPick() { return modelPrompt; },
      reset,
      replay,
      send(text) { return doSend(text); },
      // Something from the browser joins the message being written, or goes out with
      // words of its own. item: { label, details, mimeType?, data?, dataUrl?, thumb?, kind? }
      attach(item, text) {
        if (!item || !item.label) return;
        pendingImages.push(item);
        if (text) setInputValue([input.value.trimEnd(), text].filter(Boolean).join('\n'));
        paintAttachments(); syncComposer(); input.focus();
      },
      sendWith(text, item) { return doSend(text, [item]); },
      openFind() { if (!destroyed) find.open(); },
      openModelMenu() { if (!destroyed && !exited) openModelMenu(); },
      // Puts text at the caret, the way a file attach drops a path into a
      // terminal prompt without submitting it.
      insert(text) {
        const t = str(text);
        if (!t) return;
        const at = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
        const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : at;
        const before = input.value.slice(0, at);
        const pad = before && !/\s$/.test(before) ? ' ' : '';
        input.value = before + pad + t + ' ' + input.value.slice(end);
        const caret = (before + pad + t + ' ').length;
        try { input.setSelectionRange(caret, caret); } catch (_) {}
        autogrow();
        syncComposer();
        try { input.focus(); } catch (_) {}
      },
      show() { pane.classList.add('show'); },
      hide() { pane.classList.remove('show'); },
      focus() { try { input.focus(); } catch (_) {} },
      destroy() {
        destroyed = true;
        if (frame !== null && typeof window.cancelAnimationFrame === 'function') { try { window.cancelAnimationFrame(frame); } catch (_) {} }
        frame = null;
        queue = [];
        queued = [];
        sendNowItem = null;
        nodes.clear();
        runs.clear();
        clearInterval(stepTimer);
        jobs.destroy();
        clearInterval(holdTimer);
        clearTimeout(findTimer);
        window.HuskFind.mark(tabId, [], []);
        closeAc();
        try { document.removeEventListener('click', onDocClick); } catch (_) {}
        window.removeEventListener('resize', closeModelMenu);
        try { if (resizeObserver) resizeObserver.disconnect(); } catch (_) {}
        resizeObserver = null;
        try { pane.remove(); } catch (_) {}
      },
    };
  }

  window.HuskChat = {
    mount,
    _lineDiff: lineDiff,
    _foldContext: foldContext,
    _usageLabel: usageLabel,
    _contextLabel: contextLabel,
    _fmtTokens: fmtTokens,
    // Pure trigger and matching logic behind the composer popover.
    _autocomplete: { slashContext, mentionContext, matchCommands, matchFiles, scorePath, completeToken, AC_MAX },
  };
})();
