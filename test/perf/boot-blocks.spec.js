'use strict';

// Launch on a heavy session history must not freeze the main process. The
// window setup Electron does before first paint is the same on an empty home
// and is not counted; everything after it is.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const { makeHome, run } = require('../../scripts/measure-boot');

// A busy machine adds pauses of its own, so the best of a few launches counts:
// a stall Husk makes is there in every one.
const TRIES = 3;

test('2500 transcripts: no main loop stall over 100ms in the first 15s, cold or warm', async () => {
  test.setTimeout(420_000);
  const best = { cold: Infinity, warm: Infinity };
  for (let i = 0; i < TRIES && Math.max(best.cold, best.warm) >= 100; i++) {
    const home = makeHome(2500);
    try {
      for (const label of ['cold', 'warm']) {
        const r = await run(home, 15, label);
        best[label] = Math.min(best[label], r.maxAfterWindowMs);
        expect(r.claudeAll, `${label} listing`).toBe(2500);
        expect(r.sessions).toBe(500);
      }
      expect(fs.statSync(`${home}/.config/husk/session-cache.json`).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
  expect(best.cold, 'cold stall').toBeLessThan(100);
  expect(best.warm, 'warm stall').toBeLessThan(100);
});
