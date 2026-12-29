'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { pace, verdict } = require('../../src/lib/usage-pace');

const NOW = 1e12, MIN = 60000;
const at = (min) => NOW + min * MIN;
const clock = () => 'at 22:59';
const say = (h5, week) => verdict(pace('h5', h5, NOW), pace('week', week, NOW), NOW, clock);

test('a limit under its pace is said to last', () => {
  const p = pace('h5', { pct: 34, resetAt: at(78) }, NOW);
  assert.equal(Math.round(p.passed), 74);
  assert.equal(p.out, null);
  assert.deepEqual(say({ pct: 34, resetAt: at(78) }, { pct: 37, resetAt: at(568) }), { hot: false, text: 'At this rate neither limit runs out. The week resets at 22:59 with 63% unused so far.' });
});

test('one that runs out first says when, and the sooner of two is named', () => {
  assert.deepEqual(say({ pct: 92, resetAt: at(78) }, { pct: 78, resetAt: at(568) }), { hot: true, text: 'At this rate the 5-hour limit runs out in 19m, 59m before it resets.' });
  assert.match(say({ pct: 10, resetAt: at(78) }, { pct: 90, resetAt: at(5000) }).text, /weekly limit runs out in/);
});

test('a used up limit, a window just opened, and one with no reset time', () => {
  assert.equal(say({ pct: 100, resetAt: at(78) }, { pct: 5, resetAt: at(568) }).text, 'The 5-hour limit is used up. It resets in 1h 18m.');
  assert.equal(pace('h5', { pct: 3, resetAt: at(298) }, NOW).out, null);
  assert.deepEqual(pace('h5', { pct: 3 }, NOW), { pct: 3, passed: null, left: null, out: null });
  assert.equal(say({ pct: 3 }, { pct: 3 }), null);
});
