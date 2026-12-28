'use strict';

// Plays the docker command for a test. Its state is files in FAKE_DOCKER: need holds
// what is missing, alone keeps the browser from making its own sandbox, wait delays a
// start, *.pid are the containers that run.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const [dir, chrome, ...args] = process.argv.slice(2);
const file = (name) => path.join(dir, name);
const has = (name) => { try { return fs.readFileSync(file(name), 'utf8'); } catch (_) { return ''; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const quit = (code, out = '', err = '') => { process.stdout.write(out); process.stderr.write(err); process.exitCode = code; };

(async () => {
  fs.appendFileSync(file('calls.jsonl'), `${JSON.stringify(args)}\n`);
  const need = has('need');
  if (args[0] === 'version') quit(...(need === 'stopped' ? [1, '', 'Cannot connect to the Docker daemon'] : need === 'denied' ? [1, '', 'permission denied while trying to connect'] : [0, 'linux\n']));
  else if (args[0] === 'image' && args[1] === 'inspect') quit(need === 'image' ? 1 : 0, new Date().toISOString());
  else if (args[0] === 'build') { await wait(300); if (has('broken')) quit(1); else fs.rmSync(file('need'), { force: true }); }
  else if (args[0] === 'rm') {
    for (const name of args.slice(2)) { const pid = Number(has(`${name}.pid`)); if (pid) { try { process.kill(-pid, 'SIGKILL'); } catch (_) {} fs.rmSync(file(`${name}.pid`), { force: true }); } }
  } else if (args[0] === 'run') {
    const name = args[args.indexOf('--name') + 1];
    // Docker reads this file itself, before anything starts.
    const calls = args.find((a) => a.startsWith('seccomp='));
    if (calls) { try { JSON.parse(fs.readFileSync(calls.slice(8), 'utf8')); } catch (err) { quit(125, '', `opening seccomp profile failed: ${err.message}`); return; } }
    if (args.includes('unshare')) { quit(calls && !has('alone') ? 0 : 1); return; }
    if (Number(has('wait'))) await wait(Number(has('wait')));
    const data = fs.mkdtempSync(file('chrome-'));
    const browser = [...(process.env.CI ? ['--no-sandbox'] : []), ...args.slice(args.indexOf('chromium') + 1).filter((a) => a !== '--no-sandbox').map((a) => (a.startsWith('--user-data-dir=') ? `--user-data-dir=${data}` : a))];
    const child = spawn('perl', [path.join(__dirname, '..', '..', '..', 'src', 'lib', 'browser-relay.pl'), chrome, ...browser], { stdio: ['inherit', 'inherit', 'ignore'], detached: true });
    fs.writeFileSync(file(`${name}.pid`), String(child.pid));
    child.on('exit', () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {} fs.rmSync(file(`${name}.pid`), { force: true }); process.exit(0); });
  } else quit(0);
})();
