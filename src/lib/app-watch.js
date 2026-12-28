'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { devScript } = require('./dev-script');

// Finds the web app a chat wrote, wherever on this machine it put it, by
// reading the paths its tools and replies name and checking them on disk.

const NAMED = /(?:~|\$HOME|\/|[\w.@+-])[\w.@+\-/$~]*\.(?:html?|css|m?js|json|svg|png|jpe?g|gif|webp|woff2?)\b/gi;
const WHOLE = /\.(?:html?|css|m?js|json|svg|png|jpe?g|gif|webp|woff2?)$/i;
const PAGE = /\.html?$/i;
// Output of tools that write pages nobody asked to see.
const REPORTS = /[\\/](?:node_modules|coverage|playwright-report|test-results|\.[^\\/]+)[\\/]/;
const TEXT_KEEP = 20000;

function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out);
  return out;
}

function statFile(file) {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- reads only whether a named file exists and when it changed
  try { const st = fs.statSync(file); return st.isFile() ? st : null; } catch (_) { return null; }
}

function createAppWatch({ home = os.homedir(), tracked = async () => false, now = Date.now } = {}) {
  const chats = new Map(); // key -> { start, bases, turn: Map(file -> old), files: Set, text }

  function chat(key) {
    if (!chats.has(key)) chats.set(key, { start: 0, bases: [], turn: new Map(), files: new Set(), text: '' });
    return chats.get(key);
  }

  function add(s, name) {
    const full = name.replace(/^(?:~|\$HOME)(?=\/)/, home);
    for (const base of path.isAbsolute(full) ? [''] : s.bases) {
      const file = path.resolve(base, full);
      if (REPORTS.test(file) || s.turn.has(file)) continue;
      const st = statFile(file);
      s.turn.set(file, !!st && st.mtimeMs < s.start);
    }
  }

  function scan(s, text) {
    for (const m of text.matchAll(/\bcd\s+["']?([^\s"';&|]+)/g)) {
      const dir = m[1].replace(/^(?:~|\$HOME)(?=\/|$)/, home);
      if (path.isAbsolute(dir) && !s.bases.includes(dir)) s.bases.push(dir);
    }
    // A path given as a whole value may hold spaces.
    if (text.length < 1000 && !text.includes('\n') && WHOLE.test(text)) add(s, text.trim());
    for (const [name] of text.slice(0, TEXT_KEEP).matchAll(NAMED)) add(s, name);
  }

  function begin(key, cwd) {
    const s = chat(key);
    Object.assign(s, { start: now() - 1000, bases: cwd ? [cwd] : [], turn: new Map(), text: '' });
  }

  function note(key, ev) {
    const s = chats.get(key);
    if (!s || !ev) return;
    if (ev.type === 'tool') { for (const t of strings([ev.input, ev.detail, ev.locations, (ev.diffs || []).map((d) => d && d.path)])) scan(s, t); }
    else if (ev.type === 'text') s.text = (s.text + ev.text).slice(-TEXT_KEEP);
    else if (ev.type === 'text_final') { s.text = ''; scan(s, String(ev.text || '')); }
  }

  // The folder that runs a page's project: its own or one just above it.
  function appOf(file) {
    let dir = path.dirname(file);
    for (let i = 0; i < 3 && dir !== home && dir !== path.dirname(dir); i++) {
      const script = devScript(dir);
      if (script) return { root: dir, command: script.label };
      dir = path.dirname(dir);
    }
    return null;
  }

  // Whether this chat wrote a file, counting the turn still running. Naming one is not writing it.
  function wrote(key, file) {
    const s = chats.get(key);
    if (!s) return false;
    return s.files.has(file) || (s.turn.has(file) && (statFile(file)?.mtimeMs || 0) >= s.start);
  }

  // What the turn wrote: { touched, page, app }, page and app only when new.
  async function end(key) {
    const s = chats.get(key);
    if (!s) return { touched: false };
    if (s.text) { scan(s, s.text); s.text = ''; }
    const fresh = [...s.turn].map(([file, old]) => ({ file, old, st: statFile(file) })).filter((f) => f.st && f.st.mtimeMs >= s.start);
    for (const { file } of fresh) { s.files.delete(file); s.files.add(file); }
    const made = [];
    for (const f of fresh) {
      if (f.old || (f.st.birthtimeMs && f.st.birthtimeMs < s.start)) continue;
      if ((PAGE.test(f.file) || path.basename(f.file) === 'package.json') && !await tracked(f.file)) made.push(f.file);
    }
    const app = made.map(appOf).find(Boolean) || null;
    const pages = made.filter((f) => PAGE.test(f)).sort((a, b) => /index\.html?$/i.test(b) - /index\.html?$/i.test(a) || a.length - b.length);
    return { touched: fresh.length > 0, page: pages[0] || '', app };
  }

  // The files an edit was made to, not the ones its text names.
  function targets(ev) {
    const { file_path: file, path: at, notebook_path: book } = (ev.input && typeof ev.input === 'object' && ev.input) || {};
    return strings([file, at, book, ev.locations, (ev.diffs || []).map((d) => d && d.path)]).filter((name) => WHOLE.test(name));
  }

  // Files a resumed chat's history shows it wrote, so its app can be opened again.
  function learn(key, cwd, events) {
    begin(key, cwd);
    const s = chats.get(key);
    s.start = 0;
    const list = events || [];
    const done = new Set(list.filter((e) => e && e.type === 'tool' && e.status === 'done').map((e) => e.id));
    for (const ev of list) if (ev && ev.type === 'tool' && ev.kind === 'edit' && done.has(ev.id)) for (const name of targets(ev)) add(s, name);
    for (const file of s.turn.keys()) if (statFile(file)) s.files.add(file);
    s.turn = new Map();
    s.text = '';
  }

  // The newest app or page this chat wrote that is still there.
  function latest(key) {
    const files = [...(chats.get(key)?.files || [])].reverse().filter(statFile);
    const app = files.filter((f) => PAGE.test(f) || path.basename(f) === 'package.json').map(appOf).find(Boolean) || null;
    return { app, page: files.find((f) => PAGE.test(f)) || '' };
  }

  return {
    begin, note, end, learn, latest,
    wrote,
    runs: (key, root) => [...(chats.get(key)?.files || [])].some((f) => appOf(f)?.root === root),
    drop: (key) => chats.delete(key),
  };
}

module.exports = { createAppWatch };
