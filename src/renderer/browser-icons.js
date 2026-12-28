'use strict';

// Line icons of the browser panel, drawn on one 24 px grid with one stroke.
window.HuskBrowserIcons = (() => {
  const NS = 'http://www.w3.org/2000/svg';
  const LINES = {
    back: 'M19 12H5.5M11.5 18l-6-6 6-6',
    forward: 'M5 12h13.5M12.5 6l6 6-6 6',
    reload: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3L19.5 9M19.5 4.5V9H15',
    close: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
    external: 'M14 5h5v5M19 5l-8 8M18 14.5V17a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2.5',
    laptop: 'M6 5h12a1.5 1.5 0 0 1 1.5 1.5V15h-15V6.5A1.5 1.5 0 0 1 6 5zM2.5 18.5h19',
    isolated: 'M12 3.5l7 2.6v5.4c0 4.2-2.9 7.4-7 9-4.1-1.6-7-4.8-7-9V6.1zM9 12l2.1 2.1L15 10.2',
    open: 'M7 10.5V8a5 5 0 0 1 9.6-2M6.5 10.5h11A1.5 1.5 0 0 1 19 12v6.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 18.5V12a1.5 1.5 0 0 1 1.5-1.5z',
    globe: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM3.5 12h17M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5S9.7 5.9 12 3.5',
    pen: 'M4.5 19.5l1-4L16.1 4.9a1.8 1.8 0 0 1 2.5 0l.5.5a1.8 1.8 0 0 1 0 2.5L8.5 18.5zM14.3 6.7l3 3',
    select: 'M9 4.5H6.5a2 2 0 0 0-2 2V9M15 4.5h2.5a2 2 0 0 1 2 2V9M9 19.5H6.5a2 2 0 0 1-2-2V15M11.5 11.5l8.5 3-3.7 1.8-1.8 3.7z',
    box: 'M6.5 4.5h11a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2z',
    undo: 'M8.5 5L4.5 9l4 4M4.5 9H14a5.5 5.5 0 0 1 0 11h-3',
    send: 'M12 18.5V6M6.5 11.5L12 6l5.5 5.5',
    add: 'M12 5.5v13M5.5 12h13',
    more: 'M5.5 12h.01M12 12h.01M18.5 12h.01',
    desktop: 'M5 4.5h14A1.5 1.5 0 0 1 20.5 6v9a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 15V6A1.5 1.5 0 0 1 5 4.5zM9 20h6M12 16.5V20',
    tablet: 'M7 3.5h10A1.5 1.5 0 0 1 18.5 5v14a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5zM11 17.5h2',
    phone: 'M9 3.5h6A1.5 1.5 0 0 1 16.5 5v14a1.5 1.5 0 0 1-1.5 1.5H9A1.5 1.5 0 0 1 7.5 19V5A1.5 1.5 0 0 1 9 3.5zM11 17.5h2',
    camera: 'M5 8h2.5L9 5.5h6L16.5 8H19a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 5 8zM12 10.2a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    alert: 'M12 4.5l8.5 14.5h-17zM12 10v4M12 16.5h.01',
    pause: 'M9 6v12M15 6v12',
    play: 'M8 5.5l10 6.5-10 6.5z',
    cursor: 'M5.5 4.5l13.5 5.2-5.7 2.2-2.2 5.7z',
    file: 'M7.5 3.5H14l4.5 4.5v11a1.5 1.5 0 0 1-1.5 1.5H7.5A1.5 1.5 0 0 1 6 19V5a1.5 1.5 0 0 1 1.5-1.5zM13.5 3.5V8.5h5',
    list: 'M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01',
    settings: 'M4.5 7.5h8M17 7.5h2.5M4.5 16.5H7M11.5 16.5h8M14.7 5.2a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6zM9.3 14.2a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6z',
    power: 'M12 4v7M7.2 7.2a7 7 0 1 0 9.6 0',
  };
  // Icons made of dots or two bars need a heavier pen.
  const HEAVY = new Set(['more', 'pause']);

  return function icon(name, size = 18) {
    const svg = document.createElementNS(NS, 'svg');
    const set = { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': HEAVY.has(name) ? 2.4 : 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'pv-i' };
    for (const [k, v] of Object.entries(set)) svg.setAttribute(k, v);
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', LINES[name] || LINES.globe);
    svg.append(path);
    return svg;
  };
})();
