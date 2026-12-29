'use strict';

// How the calls an agent makes read in a thread: a plain name for each, the ones
// made in a row gathered into one run, and a command laid out one part per line.
// Pure: no DOM. Loaded by the renderer as a classic script and by the unit tests.
(() => {
const str = (v) => (v === null || v === undefined ? '' : String(v));
const fileName = (p) => str(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
const FILE_TOOLS = /^(?:Read|Edit|Write|MultiEdit|NotebookEdit)$/;

// What a call is called. Claude describes every command it runs in plain words; a
// file tool is named with its file; anything else keeps its title and detail.
function stepName(it) {
  const input = it && it.input && typeof it.input === 'object' ? it.input : {};
  const title = str(it && it.title) || 'Tool';
  const detail = str(it && it.detail);
  const said = str(input.description).replace(/\s+/g, ' ').trim();
  if (said) return { name: said, detail: '', about: [title, detail].filter(Boolean).join('  ') };
  const file = FILE_TOOLS.test(title) ? fileName(input.file_path || input.notebook_path || input.path) : '';
  if (file) return { name: `${title} ${file}`, detail: '', about: [title, detail].filter(Boolean).join('  ') };
  return { name: title, detail, about: [title, detail].filter(Boolean).join('  ') };
}

// A command as { where, rest, lines }: the folder a leading cd moves to, what follows it as written, and that one part per
// line, split at ; and && outside quotes and brackets. A script passed inline (<<) or
// a loop is left as it was written, since a line break could change how it reads.
function commandParts(command) {
  let cmd = str(command).trim();
  let where = '';
  const cd = /^cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;|\n)\s*/.exec(cmd);
  if (cd) { where = cd[1].replace(/^["']|["']$/g, ''); cmd = cmd.slice(cd[0].length); }
  if (/<<|(?:^|[\s;])(?:for|while|until|if|case|function)\s/.test(cmd)) return { where, rest: cmd, lines: cmd.split('\n') };
  let out = '';
  let quote = '';
  let depth = 0;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === '\\' && quote !== "'") { out += c + str(cmd[i + 1]); i++; continue; }
    if (quote) { if (c === quote) quote = ''; out += c; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; out += c; continue; }
    if (c === '(' || c === '{') depth++;
    if (c === ')' || c === '}') depth = Math.max(0, depth - 1);
    const two = c === '&' && cmd[i + 1] === '&';
    if (!depth && (two || c === ';')) {
      if (two) i++;
      while (/\s/.test(str(cmd[i + 1]))) i++;
      out = out.trimEnd() + '\n';
      continue;
    }
    out += c;
  }
  return { where, rest: cmd, lines: out.trim().split('\n') };
}

// What a call changed, from its own words: Claude sends the text it replaced and the
// text it wrote. -> [{ path, oldText, newText }], oldText null for a whole new text.
function editsOf(it) {
  const input = it && it.input && typeof it.input === 'object' ? it.input : {};
  const path = str(input.file_path);
  if (!path) return [];
  const list = Array.isArray(input.edits) ? input.edits : [input];
  const edits = list.filter((e) => e && typeof e.old_string === 'string' && typeof e.new_string === 'string').map((e) => ({ path, oldText: e.old_string, newText: e.new_string }));
  return edits.length || typeof input.content !== 'string' ? edits : [{ path, oldText: null, newText: input.content }];
}

// The one line that says what went wrong: the last that reads like an error, else the
// last there is.
function faultLine(output) {
  const lines = str(output).replace(/<\/?tool_use_error>/g, '').split('\n').map((l) => l.trim()).filter((l) => l && !/^Exit code \d+$/.test(l));
  const said = lines.filter((l) => /\b(?:error|errors|failed|failure|cannot|could not|not found|no such|denied|refused|timed? ?out|unexpected|invalid|fatal)\b|\w(?:Error|Exception)\b/i.test(l));
  return (said.pop() || lines.pop() || '').slice(0, 300);
}

// A call that came with its own diffs stands alone, with those diffs in view.
function isCall(it) { return !!it && it.kind === 'tool' && !(Array.isArray(it.diffs) && it.diffs.length); }
// An approval that was given is part of the work. One that waits, was refused, or was
// a question to the user stays in the open.
function wasAllowed(it, pending) {
  if (!it || it.kind !== 'permission' || it.site || it.expired || !it.decision || pending.includes(it.requestId) || str(it.title) === 'AskUserQuestion') return false;
  const option = (it.options || []).find((o) => o && o.optionId === it.decision);
  return str(option && option.kind).startsWith('allow');
}

// The runs in a thread: two or more calls with nothing but thoughts and given
// approvals between them. -> [{ key, items, calls, live }]. A run is live while the
// reply is still open and nothing but a waiting approval has come after it, or while
// one of its calls is running.
function groupRuns(items, { turnOpen = false, pending = [] } = {}) {
  const runs = [];
  let open = [];
  const close = () => {
    const calls = open.filter((it) => it.kind === 'tool');
    if (calls.length > 1) runs.push({ key: calls[0].key, items: open, calls, live: false });
    open = [];
  };
  let tail = true;
  for (const it of items) {
    if (isCall(it) || (it && (it.kind === 'thought' || wasAllowed(it, pending)))) open.push(it);
    else if (it) close();
  }
  const last = open;
  close();
  for (const run of runs) run.live = run.calls.some((c) => c.status === 'running');
  if (!turnOpen || !runs.length) return runs;
  const newest = runs[runs.length - 1];
  if (newest.items !== last) {
    // A waiting approval is the only thing that may stand after a live run.
    const at = items.indexOf(newest.items[newest.items.length - 1]);
    tail = items.slice(at + 1).every((it) => it.kind === 'permission' && pending.includes(it.requestId));
  }
  newest.live = newest.live || tail;
  return runs;
}

// Time a run was busy. Calls made side by side count once.
function busyMs(calls, now) {
  const spans = calls.filter((c) => c.startedAt).map((c) => [c.startedAt, c.endedAt || (c.status === 'running' ? now : c.startedAt)]).sort((a, b) => a[0] - b[0]);
  let total = 0;
  let end = 0;
  for (const [from, to] of spans) { if (to > end) { total += to - Math.max(from, end); end = to; } }
  return total;
}

function stepTime(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 950) return '<1s';
  const s = Math.round(n / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

(function publish(exports) {
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
  if (typeof window !== 'undefined') window.HuskToolSteps = exports;
})({ stepName, commandParts, editsOf, faultLine, groupRuns, busyMs, stepTime });
})();
