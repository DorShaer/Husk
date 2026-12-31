'use strict';

// A small moving mark for each thing an agent does, by the name HuskChatEvents.doing
// gives it. A hammer is work in general; a command keeps the wave of HuskWorkingBars; amber
// ones wait for something. The movement is in styles.css, under .act-mark.
window.HuskMarks = (() => {
  const SHAPES = {
    work: '<path class="is-dim" d="M9.5 15h5.5"/><g class="act-hammer"><path d="M2.5 14.2l6.5-7.8"/><path style="stroke-width:4;stroke-linecap:butt" d="M6 4.1l6 4.8"/></g><path class="act-spark" d="M14.4 9.6l.7-1.2M15.4 11.6l1.3-.5"/>',
    test: '<path d="M6 1.8h4M6.8 1.8v4.4L2.8 12.7a1.2 1.2 0 0 0 1 1.8h8.4a1.2 1.2 0 0 0 1-1.8L9.2 6.2V1.8"/><path class="is-dim" d="M4.8 10.5h6.4"/><circle class="is-full act-bubble" cx="6.8" cy="12" r="1"/><circle class="is-full act-bubble" style="--w:.7s" cx="9.2" cy="12" r=".8"/>',
    install: '<path d="M2 8h12v6.5H2zM6 11h4"/><path class="act-drop" d="M8 1v4.5M5.8 3.5L8 5.7l2.2-2.2"/>',
    git: '<path class="is-dim" d="M4 4.5v7M12 6.5c0 3-3 3.5-8 4"/><path class="act-send" pathLength="14" d="M4 11.5c5-.8 8-1.5 8-5"/><circle cx="4" cy="2.8" r="1.7"/><circle cx="4" cy="13.2" r="1.7"/><circle class="is-full act-land" cx="12" cy="4.8" r="1.9"/>',
    save: '<path d="M3 2h6.5L13 5.5V14H3z"/><path class="act-type" d="M5.5 8h5M5.5 11h5"/>',
    websearch: '<path d="M8.2 13.9A6.2 6.2 0 1 1 14 7M1.8 8h5M8 1.8C5.2 4.8 5.2 9 6.6 12"/><g class="act-look"><circle cx="11.3" cy="11.3" r="2.5"/><path d="M13.2 13.2l1.6 1.6"/></g>',
    skill: '<path class="is-full act-core" d="M7 2l1.7 4.3L13 8l-4.3 1.7L7 14l-1.7-4.3L1 8l4.3-1.7z"/><path class="act-scan" d="M13 1.5v3M11.5 3h3"/><path class="act-scan" style="--w:.9s" d="M13.5 11.5v3M12 13h3"/>',
    plan: '<path class="act-tick" d="M1.5 4l1.5 1.5L5.5 2.5"/><path class="act-tick" style="--w:.6s" d="M1.5 11.5L3 13l2.5-3"/><path class="is-dim" d="M8.5 4H14M8.5 11.5H14"/>',
    think: '<circle class="is-full act-core" cx="8" cy="8" r="2.9"/><g class="act-orbit"><circle class="is-full" cx="8" cy="1.6" r="1.45"/></g><g class="act-orbit is-back"><circle class="is-full is-dim" cx="8" cy="13.6" r="1.2"/></g>',
    thought: '<svg viewBox="2 2.25 20 20" width="16" height="16" style="stroke-width:1.75"><path d="M12 6.5A2.5 2.5 0 0 0 9.5 4a3 3 0 0 0-3 3 3.2 3.2 0 0 0-2 5.4A3.2 3.2 0 0 0 6.2 17 3 3 0 0 0 12 17.5z"/><path d="M12 6.5A2.5 2.5 0 0 1 14.5 4a3 3 0 0 1 3 3 3.2 3.2 0 0 1 2 5.4 3.2 3.2 0 0 1-1.7 4.6A3 3 0 0 1 12 17.5z"/><path d="M12 10.5H9.5M12 14h2.5"/></svg>',
    write: '<path class="act-type" d="M2 3.8h12"/><path class="act-type" style="--w:.35s" d="M2 8h12"/><path class="act-type" style="--w:.7s" d="M2 12.2h7"/>',
    read: '<path class="act-scan" d="M2.5 3h11"/><path class="act-scan" style="--w:.3s" d="M2.5 6.4h11"/><path class="act-scan" style="--w:.6s" d="M2.5 9.8h11"/><path class="act-scan" style="--w:.9s" d="M2.5 13.2h6"/>',
    search: '<g class="act-look"><circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2l3 3"/></g>',
    edit: '<path class="act-line" d="M2 14h11"/><path class="act-pen" d="M6 11.6l.6-2.6 5.6-5.6a1.4 1.4 0 0 1 2 2L8.6 11z"/>',
    web: '<circle cx="8" cy="8" r="6.2"/><path d="M1.8 8h12.4"/><ellipse class="act-globe" vector-effect="non-scaling-stroke" cx="8" cy="8" rx="5.6" ry="6.2"/>',
    page: '<rect x="1.5" y="2.3" width="13" height="11.4" rx="2"/><path class="is-dim" d="M1.5 5.5h13"/><path class="is-full act-point" d="M7.3 7l4.6 1.9-1.9.8-.8 1.9z"/>',
    agent: '<circle class="is-full" cx="2.6" cy="8" r="2"/><g class="is-dim"><path d="M5 8h2.5L11.5 3M7.5 8h4M7.5 8l4 5"/></g><path class="act-send" d="M5 8h2.5L11.5 3"/><path class="act-send" d="M5 8h6.5"/><path class="act-send" d="M5 8h2.5l4 5"/><circle class="is-full act-land" cx="13.2" cy="2.6" r="1.6"/><circle class="is-full act-land" cx="13.6" cy="8" r="1.6"/><circle class="is-full act-land" cx="13.2" cy="13.4" r="1.6"/>',
    tool: '<g class="act-left"><path d="M1 8h2M6.6 4.8v6.4H5.4A2.4 2.4 0 0 1 3 8.8V7.2a2.4 2.4 0 0 1 2.4-2.4z"/></g><g class="act-right"><path d="M15 8h-2M9.4 4.8v6.4h1.2A2.4 2.4 0 0 0 13 8.8V7.2a2.4 2.4 0 0 0-2.4-2.4zM9.2 6.6H7.6M9.2 9.4H7.6"/></g>',
    move: '<rect class="is-dim" x="1.5" y="5" width="5" height="6" rx="1.3"/><rect class="is-dim" x="9.5" y="5" width="5" height="6" rx="1.3"/><rect class="is-full act-hop" x="1.5" y="5" width="5" height="6" rx="1.3"/>',
    del: '<path d="M3.2 8l.8 6h8l.8-6M1.8 8h12.4"/><rect class="is-full act-gone" x="6" y="1.5" width="4" height="4" rx="1"/>',
    pack: '<path class="act-down" d="M2.5 6h11M8 1.5V4"/><path class="act-up" d="M2.5 10h11M8 14.5V12"/>',
    start: '<circle class="is-dim" cx="8" cy="8" r="6"/><circle class="act-ring" cx="8" cy="8" r="6"/>',
    approve: '<circle class="act-ping" cx="8" cy="8" r="5.2"/><circle class="is-full" cx="8" cy="8" r="3.4"/>',
    limit: '<circle cx="8" cy="8" r="6.2"/><path class="act-hand" d="M8 8V4.2"/><circle class="is-full" cx="8" cy="8" r="1"/>',
  };

  function make(name, cls = '') {
    if (!SHAPES[name]) return window.HuskWorkingBars(cls);
    const holder = document.createElement('template');
    holder.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${SHAPES[name]}</svg>`;
    const svg = holder.content.firstChild;
    svg.setAttribute('class', `act-mark${cls ? ` ${cls}` : ''}`);
    svg.dataset.act = name;
    return svg;
  }

  // A step can be over in a moment, so its mark stays long enough to be seen. The ones
  // that say nothing of a step, or wait for a person, give way at once.
  const SEEN_MS = 700;
  const GIVES_WAY = new Set(['', 'work', 'think', 'thought', 'start', 'approve', 'limit']);
  const shown = new WeakMap(); // place -> { at, timer }

  // Shows a mark in a place of its own. The same one again is left alone, so its
  // movement never starts over; '' leaves the place empty. then() runs as the mark
  // comes up, for what has to change with it.
  function put(place, name, then = () => {}) {
    const was = place.dataset.mark || '';
    const last = shown.get(place) || { at: 0 };
    clearTimeout(last.timer);
    if (was === name) { then(); return; }
    const left = GIVES_WAY.has(was) ? 0 : last.at + SEEN_MS - Date.now();
    if (left > 0) { last.timer = setTimeout(put, left, place, name, then); return; }
    shown.set(place, { at: Date.now() });
    place.dataset.mark = name;
    place.replaceChildren(...(name ? [make(name)] : []));
    then();
  }

  return { make, put };
})();
