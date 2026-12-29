'use strict';

// How a plan limit is going: how much of its window has passed, and whether it runs
// out before it resets at the average rate so far. Pure, loaded by the renderer as a
// classic script and by the unit tests.
(() => {
const SPAN = { h5: 5 * 3600e3, week: 7 * 86400e3 };
// Too little of the window has passed to say anything about its rate.
const EARLY = 0.05;

function span(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}

// One limit: { pct, resetAt } -> { pct, passed (0..100 or null), left, out }. out is the
// time until it runs out, or null when that is not before the reset or cannot be told.
function pace(kind, { pct, resetAt } = {}, now) {
  const used = Math.max(0, Math.min(100, Number(pct) || 0));
  const left = Number(resetAt) - now;
  if (!Number.isFinite(left) || left <= 0 || left > SPAN[kind]) return { pct: used, passed: null, left: null, out: null };
  const gone = SPAN[kind] - left;
  const out = used > 0 && gone / SPAN[kind] >= EARLY ? (100 - used) / (used / gone) : null;
  return { pct: used, passed: gone / SPAN[kind] * 100, left, out: out !== null && out < left ? out : null };
}

// One sentence about both limits, the more urgent one first. clock turns an instant
// into words ("at 22:59").
function verdict(h5, week, now, clock) {
  const both = [['5-hour', h5], ['weekly', week]];
  for (const [name, l] of both) {
    if (l.pct >= 100) return { hot: true, text: `The ${name} limit is used up.${l.left ? ` It resets in ${span(l.left)}.` : ''}` };
  }
  const running = both.filter(([, l]) => l.out !== null).sort((a, b) => a[1].out - b[1].out);
  if (running.length) {
    const [name, l] = running[0];
    return { hot: true, text: `At this rate the ${name} limit runs out in ${span(l.out)}, ${span(l.left - l.out)} before it resets.` };
  }
  if (week.passed === null) return null;
  return { hot: false, text: `At this rate neither limit runs out. The week resets ${clock(now + week.left)} with ${100 - Math.round(week.pct)}% unused so far.` };
}

(function publish(exports) {
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
  if (typeof window !== 'undefined') window.HuskUsagePace = exports;
})({ pace, verdict, span });
})();
