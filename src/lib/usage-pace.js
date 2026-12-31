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

// Both limits in a title and one line: the higher of the two, and what is coming.
function summary(h5, week) {
  const both = [['5-hour', h5], ['weekly', week]];
  const [name, top] = week.pct > h5.pct ? both[1] : both[0];
  const title = top.pct ? `You have used ${Math.round(top.pct)}%` : 'Nothing used yet';
  const spent = both.find(([, l]) => l.pct >= 100);
  if (spent) return { hot: true, title, text: `The ${spent[0]} limit is used up.${spent[1].left ? ` It resets in ${span(spent[1].left)}` : ''}` };
  const soon = both.filter(([, l]) => l.out !== null).sort((a, b) => a[1].out - b[1].out)[0];
  if (soon) return { hot: true, title, text: `At this pace the ${soon[0]} limit runs out in ${span(soon[1].out)}` };
  if (!top.pct) return { hot: false, title, text: h5.left ? 'You have the full allowance' : 'The 5-hour window starts with your next message' };
  return { hot: false, title, text: `of your ${name} limit${h5.left || week.left ? '. Both last until they reset' : ''}` };
}

(function publish(exports) {
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
  if (typeof window !== 'undefined') window.HuskUsagePace = exports;
})({ pace, summary, span });
})();
