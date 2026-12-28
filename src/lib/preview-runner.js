'use strict';

const { findLocalUrls } = require('./preview-url');
const { stripAnsi } = require('./strip-ansi');

const LOG_KEEP = 8000;
const QUIET_MS = 12000;
const URLS_MAX = 10;

// Runs a project's own start script, one per key, and reports each address it
// prints, or that it runs without one. emit(key, { type: 'step' | 'url' | 'quiet' | 'exit', ... }).
function createRunner({ spawn, env, emit, platform = process.platform, comSpec = process.env.ComSpec, quietMs = QUIET_MS }) {
  const runs = new Map();
  const isWin = platform === 'win32';

  function kill(child) {
    const signal = (name) => { try { if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']); else process.kill(-child.pid, name); } catch (_) {} };
    signal('SIGTERM');
    if (!isWin) setTimeout(() => signal('SIGKILL'), 1500).unref();
  }

  function step(run, i) {
    const argv = run.steps[i];
    emit(run.key, { type: 'step', label: argv.join(' ') });
    const opts = { cwd: run.cwd, env: { ...env(), BROWSER: 'none', FORCE_COLOR: '0' }, stdio: ['ignore', 'pipe', 'pipe'], detached: !isWin, windowsHide: true };
    const child = isWin ? spawn(comSpec || 'cmd.exe', ['/d', '/s', '/c', argv.join(' ')], opts) : spawn(argv[0], argv.slice(1), opts);
    run.child = child;
    const last = i === run.steps.length - 1;
    if (last) {
      run.quiet = setTimeout(() => { if (runs.get(run.key) === run && !run.urls.size) emit(run.key, { type: 'quiet', log: run.log.trim().slice(-2000) }); }, quietMs);
      if (run.quiet.unref) run.quiet.unref();
    }
    const read = (chunk) => {
      run.log = (run.log + stripAnsi(chunk.toString('utf8'))).slice(-LOG_KEEP);
      if (!last) return;
      // The line may still be arriving, so only whole lines are read.
      for (const url of findLocalUrls(run.log.slice(0, run.log.lastIndexOf('\n') + 1))) {
        if (run.urls.size >= URLS_MAX || run.urls.has(url)) continue;
        run.urls.add(url);
        emit(run.key, { type: 'url', url });
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    let over = false;
    const end = (code, message) => {
      if (over) return;
      over = true;
      clearTimeout(run.quiet);
      if (runs.get(run.key) !== run) return;
      if (code === 0 && !last) { step(run, i + 1); return; }
      runs.delete(run.key);
      emit(run.key, { type: 'exit', code, log: (message || run.log).trim().slice(-2000) });
    };
    child.on('error', (err) => end(-1, err.code === 'ENOENT' ? `${argv[0]} is not installed.` : err.message));
    child.on('close', (code) => end(code));
  }

  function stop(key) {
    const run = runs.get(key);
    if (!run) return;
    runs.delete(key);
    clearTimeout(run.quiet);
    kill(run.child);
  }

  return {
    start(key, cwd, steps) { stop(key); const run = { key, cwd, steps, log: '', urls: new Set(), quiet: null, child: null }; runs.set(key, run); step(run, 0); },
    stop,
    stopAll() { for (const key of [...runs.keys()]) stop(key); },
    status(key) { const run = runs.get(key); return { running: !!run, url: (run && [...run.urls][0]) || '' }; },
  };
}

module.exports = { createRunner };
