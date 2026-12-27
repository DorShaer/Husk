'use strict';

// Find in a transcript: one bar per chat or terminal pane. The pane supplies
// the search; the bar owns the query, the position and the keys.
window.HuskFind = (() => {
  const SUPPORTED = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function';
  const owners = new Map(); // pane -> { all: [Range], current: [Range] }

  function paintHighlights() {
    if (!SUPPORTED) return;
    const sets = [...owners.values()];
    CSS.highlights.set('husk-find', new Highlight(...sets.flatMap((s) => s.all)));
    const current = new Highlight(...sets.flatMap((s) => s.current));
    current.priority = 1;
    CSS.highlights.set('husk-find-current', current);
  }
  function mark(owner, all, current) {
    if (all.length || current.length) owners.set(owner, { all, current }); else owners.delete(owner);
    paintHighlights();
  }

  // Every place the text appears under root, across inline markup.
  function rangesIn(root, query) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement && n.parentElement.getClientRects().length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    const parts = [];
    let text = '';
    for (let n = walker.nextNode(); n; n = walker.nextNode()) { parts.push([text.length, n]); text += n.data; }
    const hay = text.toLowerCase();
    // A few characters change length in lower case, which would shift offsets.
    if (hay.length !== text.length) return [];
    const needle = query.toLowerCase();
    const at = (pos, end) => {
      let i = parts.length - 1;
      while (i > 0 && (end ? parts[i][0] >= pos : parts[i][0] > pos)) i--;
      return [parts[i][1], pos - parts[i][0]];
    };
    const out = [];
    for (let i = hay.indexOf(needle); i !== -1 && out.length < 500; i = hay.indexOf(needle, i + needle.length)) {
      const r = new Range();
      r.setStart(...at(i, false));
      r.setEnd(...at(i + needle.length, true));
      out.push(r);
    }
    return out;
  }

  // search(query) returns the number of matches; go(index) shows one of them.
  function create({ host, label, search, go, onClose }) {
    const el = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; if (text) n.textContent = text; return n; };
    const bar = el('div', 'find-bar');
    bar.hidden = true;
    bar.setAttribute('role', 'search');
    const input = el('input', 'find-input');
    input.type = 'text'; input.placeholder = label; input.spellcheck = false;
    input.setAttribute('aria-label', label);
    const count = el('span', 'find-count');
    count.setAttribute('role', 'status');
    const button = (text, title, run) => {
      const b = el('button', 'find-btn', text);
      b.type = 'button'; b.title = title; b.setAttribute('aria-label', title);
      b.addEventListener('click', run);
      return b;
    };
    let total = 0;
    let index = -1;
    const paint = () => {
      count.textContent = !input.value ? '' : total ? `${index + 1} of ${total}` : 'No matches';
      prev.disabled = next.disabled = !total;
    };
    const step = (by) => { if (!total) return; index = (index + by + total) % total; go(index); paint(); };
    const prev = button('↑', 'Previous match (Shift+Enter)', () => step(-1));
    const next = button('↓', 'Next match (Enter)', () => step(1));
    const close = () => {
      if (bar.hidden) return;
      bar.hidden = true;
      search('');
      if (onClose) onClose();
    };
    bar.append(input, count, prev, next, button('×', 'Close (Esc)', close));
    host.appendChild(bar);
    const run = () => {
      total = search(input.value);
      index = total ? total - 1 : -1;
      if (total) go(index);
      paint();
    };
    input.addEventListener('input', run);
    bar.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Enter' && e.target === input && !e.isComposing) { e.preventDefault(); step(e.shiftKey ? 1 : -1); }
    });
    return {
      open() { bar.hidden = false; input.focus(); input.select(); if (input.value) run(); else paint(); },
      close,
      isOpen: () => !bar.hidden,
      // The transcript moved on: recount, holding the match the reader is on.
      refresh(keep) {
        if (bar.hidden || !input.value) return;
        total = search(input.value);
        const kept = typeof keep === 'function' ? keep() : index;
        index = total ? Math.min(Math.max(kept, 0), total - 1) : -1;
        paint();
      },
    };
  }

  return { create, rangesIn, mark };
})();
