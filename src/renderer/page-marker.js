'use strict';

// Pointing at things on the page. Works on a still of the page, so nothing
// underneath reacts: pick an element, box an area or draw, say what should
// change, and send. The chat gets a small picture and the user's own words.
window.HuskPageMarker = (() => {
  const icon = window.HuskBrowserIcons;
  const T = window.HuskPageMarkText;
  const NOTE_W = 292;
  const DRAG = 6;
  const AIR = 3;
  const TOOLS = [['select', 'select', 'Pick an element', 'V'], ['box', 'box', 'Box an area', 'B'], ['pen', 'pen', 'Draw', 'P']];

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }
  function button(cls, name, label, run) {
    const b = el('button', cls);
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label.replace(/ \([^)]*\)$/, ''));
    b.append(icon(name, 18));
    b.addEventListener('click', run);
    return b;
  }

  const areaOf = (points) => {
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  };

  // A still at its own size covers the page to the pixel it was taken from.
  function fit(img) {
    const dpr = window.devicePixelRatio || 1;
    img.style.width = `${img.naturalWidth / dpr}px`;
    img.style.height = `${img.naturalHeight / dpr}px`;
  }

  // place: the element the page fills. o: { image, map, page: { title, url },
  // send(text, item), add(text, item), close() }. map is what the page held when
  // the picture was taken. Resolves the marker, or null.
  async function open(place, o) {
    const still = el('img', 'pv-still');
    still.alt = '';
    still.src = o.image;
    try { await still.decode(); } catch (_) { return null; }
    fit(still);
    if (!place.isConnected) return null;

    const root = el('div', 'pv-marker');
    root.tabIndex = -1;
    const ink = el('canvas', 'pv-ink');
    ink.setAttribute('aria-label', 'Point at something on the page');
    const over = el('div', 'pv-over');
    over.hidden = true;
    const overName = el('span', 'pv-over-name');
    over.append(overName);
    const hint = el('div', 'pv-hint', 'Click something on the page, or draw around it');
    const tint = el('i', 'pv-tint');
    const marks = []; // { tool, points, area, el }
    let tool = 'select';
    let live = null; // the mark being drawn
    let under = null; // the element under the pointer
    let busy = false;
    let closed = false;

    // The picture's own size on screen, which the marks are measured in.
    const full = { width: parseFloat(still.style.width), height: parseFloat(still.style.height) };
    const size = () => { const r = root.getBoundingClientRect(); return { width: r.width, height: r.height }; };
    // Between that measure and the page's own, which part when the panel changes size.
    const scale = () => { const { width, height } = size(); return [o.map.width / width, o.map.height / height]; };
    const inPanel = (b) => { const [kx, ky] = scale(); return { x: b.x / kx, y: b.y / ky, width: b.width / kx, height: b.height / ky }; };
    const inPage = (a) => { const [kx, ky] = scale(); return { x: a.x * kx, y: a.y * ky, width: a.width * kx, height: a.height * ky }; };
    const elementAt = ([x, y]) => { const [kx, ky] = scale(); return T.elementAt(o.map, x * kx, y * ky); };
    const at = (e) => { const r = ink.getBoundingClientRect(); return [Math.max(0, Math.min(r.width, e.clientX - r.left)), Math.max(0, Math.min(r.height, e.clientY - r.top))]; };

    // ── drawing ──

    // Everything is drawn in the panel's own measure; the caller scales the sheet.
    function draw(ctx, sx, sy = sx) {
      ctx.save();
      ctx.scale(sx, sy);
      const color = getComputedStyle(tint).color;
      const soft = getComputedStyle(tint).backgroundColor;
      [...marks, ...(live ? [live] : [])].forEach((m, i) => {
        const a = m.area;
        ctx.lineJoin = ctx.lineCap = 'round';
        ctx.beginPath();
        if (m.tool === 'pen') m.points.forEach(([x, y], k) => ctx[k ? 'lineTo' : 'moveTo'](x, y));
        else ctx.roundRect(a.x, a.y, a.width, a.height, 6);
        if (m.tool !== 'pen') { ctx.fillStyle = soft; ctx.fill(); }
        ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = m.tool === 'pen' ? 6 : 4; ctx.stroke();
        ctx.strokeStyle = color; ctx.lineWidth = m.tool === 'pen' ? 3.5 : 2; ctx.stroke();
        if (m === live) return;
        const { width, height } = size();
        const cx = Math.max(11, Math.min(width - 11, a.x + a.width));
        const cy = Math.max(11, Math.min(height - 11, a.y));
        ctx.beginPath(); ctx.arc(cx, cy, 9, 0, Math.PI * 2);
        ctx.fillStyle = color; ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
        ctx.fillStyle = getComputedStyle(tint).borderTopColor; ctx.font = '600 11px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(String(i + 1), cx, cy + 0.5);
      });
      ctx.restore();
    }
    function repaint() {
      const { width, height } = size();
      const dpr = window.devicePixelRatio || 1;
      ink.width = Math.round(width * dpr); ink.height = Math.round(height * dpr);
      draw(ink.getContext('2d'), dpr);
      undo.disabled = !marks.length;
      hint.hidden = !!marks.length || !!live;
      root.dataset.tool = tool;
      paintNote();
    }

    // ── what is under the pointer ──

    function paintOver() {
      over.hidden = !under || tool !== 'select' || !!live;
      if (over.hidden) return;
      const { width, height } = size();
      const a = clip(inPanel(under.box), width, height);
      Object.assign(over.style, { left: `${a.x}px`, top: `${a.y}px`, width: `${a.width}px`, height: `${a.height}px` });
      over.classList.toggle('is-low', a.y < 26);
      overName.textContent = under.name === under.tag ? under.tag : `${under.tag} · ${under.name}`;
    }
    // An element's box with a little air, inside the page.
    const clip = (a, width, height) => {
      const x = Math.max(1, Math.min(width - 2, a.x - AIR));
      const y = Math.max(1, Math.min(height - 2, a.y - AIR));
      return { x, y, width: Math.max(4, Math.min(width - 1, a.x + a.width + AIR) - x), height: Math.max(4, Math.min(height - 1, a.y + a.height + AIR) - y) };
    };

    // Picks the element at a point; picking it again lets it go.
    function pick(p) {
      const found = elementAt(p);
      if (!found) return;
      const { width, height } = size();
      const area = clip(inPanel(found.box), width, height);
      const had = marks.findIndex((m) => m.el === found);
      if (had !== -1) marks.splice(had, 1); else marks.push({ tool: 'select', points: [], area, el: found });
      repaint();
      if (had === -1) text.focus();
    }

    ink.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      ink.setPointerCapture(e.pointerId);
      const p = at(e);
      live = { tool: tool === 'select' ? 'box' : tool, points: [p], area: { x: p[0], y: p[1], width: 0, height: 0 }, from: p };
      over.hidden = true;
    });
    ink.addEventListener('pointermove', (e) => {
      const p = at(e);
      if (!live) { if (tool === 'select') { under = elementAt(p); paintOver(); } return; }
      if (live.tool === 'pen') live.points.push(p); else live.points[1] = p;
      live.area = areaOf(live.points);
      if (live.tool === 'pen' || Math.max(live.area.width, live.area.height) >= DRAG) repaint();
    });
    const drop = () => { live = null; repaint(); };
    ink.addEventListener('pointercancel', drop);
    ink.addEventListener('pointerleave', () => { under = null; if (!live) over.hidden = true; });
    ink.addEventListener('pointerup', (e) => {
      if (!live) return;
      const m = live;
      live = null;
      if (Math.max(m.area.width, m.area.height) < DRAG) { pick(at(e)); return; }
      if (m.tool === 'pen') m.area = { x: m.area.x - 3, y: m.area.y - 3, width: m.area.width + 6, height: m.area.height + 6 };
      marks.push(m);
      repaint();
      text.focus();
    });

    // ── the note beside the last mark ──

    const note = el('div', 'pv-note');
    note.setAttribute('role', 'group');
    note.setAttribute('aria-label', 'What should change here');
    const text = el('textarea', 'pv-note-text');
    text.rows = 1;
    text.placeholder = 'What should change here?';
    text.setAttribute('aria-label', 'What should change here');
    const row = el('div', 'pv-note-row');
    const name = el('span', 'pv-note-name');
    const add = button('pv-note-add', 'add', 'Add to message, and keep writing there', () => finish(o.add));
    const send = button('pv-note-send', 'send', 'Send (Enter)', () => finish(o.send));
    row.append(name, add, send);
    note.append(text, row);
    const grow = () => { text.style.height = 'auto'; text.style.height = `${Math.min(text.scrollHeight, 112)}px`; send.disabled = !text.value.trim() || busy; add.disabled = busy; };
    text.addEventListener('input', () => { grow(); paintNote(); });
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!send.disabled) finish(o.send); }
      e.stopPropagation();
      if (e.key === 'Escape') { if (text.value.trim()) root.focus(); else close(); }
    });
    const label = () => { const first = marks[0].el ? marks[0].el.name : 'Marked area'; return marks.length > 1 ? `${first} +${marks.length - 1}` : first; };
    function paintNote() {
      note.hidden = !marks.length || !!live;
      if (note.hidden) return;
      name.textContent = label();
      grow();
      const { width, height } = size();
      const a = marks[marks.length - 1].area;
      const w = Math.min(NOTE_W, width - 20);
      note.style.width = `${w}px`;
      const h = note.offsetHeight;
      const floor = height - 72;
      const below = a.y + a.height + 12;
      const top = below + h <= floor ? below : a.y - h - 14 >= 8 ? a.y - h - 14 : Math.max(8, floor - h);
      note.style.left = `${Math.max(10, Math.min(width - w - 10, a.x))}px`;
      note.style.top = `${top}px`;
    }

    // The marked page as one picture, a close-up for the chat, and the details.
    function item() {
      const { width, height } = size();
      const [sx, sy] = [still.naturalWidth / width, still.naturalHeight / height];
      const sheet = el('canvas');
      sheet.width = still.naturalWidth; sheet.height = still.naturalHeight;
      const ctx = sheet.getContext('2d');
      ctx.drawImage(still, 0, 0);
      draw(ctx, sx, sy);
      const all = areaOf(marks.flatMap((m) => [[m.area.x, m.area.y], [m.area.x + m.area.width, m.area.y + m.area.height]]));
      const w = Math.min(width, Math.max(180, all.width + 48));
      const h = Math.min(height, Math.max(112, all.height + 48));
      const x = Math.max(0, Math.min(width - w, all.x + all.width / 2 - w / 2));
      const y = Math.max(0, Math.min(height - h, all.y + all.height / 2 - h / 2));
      const close = el('canvas');
      const shrink = Math.min(1, 480 / (w * sx));
      close.width = Math.round(w * sx * shrink); close.height = Math.round(h * sy * shrink);
      close.getContext('2d').drawImage(sheet, x * sx, y * sy, w * sx, h * sy, 0, 0, close.width, close.height);
      const details = marks.map((m) => (m.el ? [m.el] : T.elementsIn(o.map, inPage(m.area))));
      const first = details[0][0];
      const dataUrl = sheet.toDataURL('image/jpeg', 0.88);
      return {
        mimeType: 'image/jpeg', data: dataUrl.slice(dataUrl.indexOf(',') + 1), dataUrl, thumb: close.toDataURL('image/jpeg', 0.85),
        label: T.markLabel(marks.length === 1 && !marks[0].el && first ? first.name : label()), details: T.marksDetails(o.page, details),
      };
    }
    function finish(deliver) {
      if (busy || closed || !marks.length) return;
      busy = true;
      const it = item();
      const words = text.value.trim();
      close();
      deliver(words, it);
    }

    // ── tools ──

    const tools = el('div', 'pv-tools');
    tools.setAttribute('role', 'toolbar');
    tools.setAttribute('aria-label', 'Point at the page');
    const use = (id) => {
      tool = id;
      for (const b of tools.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === id));
      under = null; over.hidden = true;
      root.dataset.tool = id;
    };
    for (const [id, shape, title, key] of TOOLS) {
      const b = button('pv-tool', shape, `${title} (${key})`, () => { use(id); root.focus(); });
      b.dataset.tool = id;
      tools.append(b);
    }
    const undo = button('pv-tool', 'undo', 'Undo (Ctrl+Z)', () => { marks.pop(); repaint(); root.focus(); });
    tools.append(el('span', 'pv-tools-line'), undo, button('pv-tool', 'close', 'Done (Esc)', () => close()));

    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.stopPropagation(); marks.pop(); repaint(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const hit = TOOLS.find((t) => t[3].toLowerCase() === e.key.toLowerCase());
      if (hit) { e.preventDefault(); e.stopPropagation(); use(hit[0]); }
    });

    function close() {
      if (closed) return;
      closed = true;
      watch.disconnect();
      root.remove();
      o.close();
    }
    // In a smaller panel the picture shrinks as a whole, its marks with it.
    let shrunk = 1;
    const watch = new ResizeObserver(() => {
      const { width, height } = place.getBoundingClientRect();
      const now = Math.min(1, width / full.width, height / full.height);
      if (closed || !root.isConnected || width < 2 || height < 2 || Math.abs(now - shrunk) < 0.005) return;
      const by = now / shrunk;
      shrunk = now;
      for (const n of [root, still]) Object.assign(n.style, { width: `${full.width * now}px`, height: `${full.height * now}px` });
      for (const m of marks) {
        m.area = { x: m.area.x * by, y: m.area.y * by, width: m.area.width * by, height: m.area.height * by };
        m.points = m.points.map(([x, y]) => [x * by, y * by]);
      }
      repaint();
    });

    root.append(still, ink, over, tint, note, hint, tools);
    use('select');
    const marker = { root, close, repaint };
    marker.mounted = () => { watch.observe(place); repaint(); root.focus(); };
    return marker;
  }

  return { open, fit };
})();
