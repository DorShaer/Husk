'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { pace, summary } = require('../../src/lib/usage-pace');

const NOW = 1e12, MIN = 60000;
const at = (min) => NOW + min * MIN;
const say = (h5, week) => summary(pace('h5', h5, NOW), pace('week', week, NOW));

test('a limit under its pace is said to last', () => {
  const p = pace('h5', { pct: 34, resetAt: at(78) }, NOW);
  assert.equal(Math.round(p.passed), 74);
  assert.equal(p.out, null);
  assert.deepEqual(say({ pct: 34, resetAt: at(78) }, { pct: 37, resetAt: at(568) }), { hot: false, title: 'You have used 37%', text: 'of your weekly limit. Both last until they reset' });
});

test('one that runs out first says when, and the sooner of two is named', () => {
  assert.deepEqual(say({ pct: 92, resetAt: at(78) }, { pct: 78, resetAt: at(568) }), { hot: true, title: 'You have used 92%', text: 'At this pace the 5-hour limit runs out in 19m' });
  assert.match(say({ pct: 10, resetAt: at(78) }, { pct: 90, resetAt: at(5000) }).text, /weekly limit runs out in/);
});

test('a used up limit, a window just opened, and one with no reset time', () => {
  assert.equal(say({ pct: 100, resetAt: at(78) }, { pct: 5, resetAt: at(568) }).text, 'The 5-hour limit is used up. It resets in 1h 18m');
  assert.equal(pace('h5', { pct: 3, resetAt: at(298) }, NOW).out, null);
  assert.deepEqual(pace('h5', { pct: 3 }, NOW), { pct: 3, passed: null, left: null, out: null });
  assert.deepEqual(say({ pct: 0 }, { pct: 0, resetAt: at(9337) }), { hot: false, title: 'Nothing used yet', text: 'The 5-hour window starts with your next message' });
  assert.equal(say({ pct: 3 }, { pct: 1 }).text, 'of your 5-hour limit');
});
