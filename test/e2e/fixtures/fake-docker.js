'use strict';

// Stands in for Docker with a real Chrome on this computer, and for the whole web
// with one server: every address a browser opens leads to it.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p)) || '';

// site(req, res) answers for every name. bin is a folder first on the app's PATH.
async function startFakeDocker({ bin, site = (req, res) => res.end('') }) {
  const dir = path.join(bin, 'docker-state');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, 'fake-docker-cli.js')}" "${dir}" "${CHROME}" "$@"\n`, { mode: 0o755 });
  const pages = http.createServer(site);
  await new Promise((r) => { pages.listen(0, '127.0.0.1', r); });
  const running = () => fs.readdirSync(dir).filter((f) => f.endsWith('.pid'));
  return {
    port: pages.address().port,
    set(name, value) { if (value) fs.writeFileSync(path.join(dir, name), String(value)); else fs.rmSync(path.join(dir, name), { force: true }); },
    calls: (what) => { try { return fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => !what || a[0] === what); } catch (_) { return []; } },
    browsers() { return this.calls('run').filter((a) => a.includes('chromium')); },
    count: () => running().length,
    crash() { for (const f of running()) process.kill(-Number(fs.readFileSync(path.join(dir, f), 'utf8')), 'SIGKILL'); },
    close() { try { this.crash(); } catch (_) {} pages.close(); pages.closeAllConnections(); },
  };
}

module.exports = { startFakeDocker, CHROME };
