'use strict';

// CLIs the user added by hand: what one may be called, and which protocol it
// speaks, found by asking the program itself.

const path = require('path');
const { createFramer, encodeLine } = require('./jsonrpc-stdio');
const { spawnCli } = require('./spawn-cli');

const MAX = 20;
const NAME_MAX = 40;
const COMMAND_MAX = 200;
const PROBE_MS = 8000;
const PROBE_BYTES = 256 * 1024;
const STAYS_MS = 1500;
// How agents are started as an Agent Client Protocol server, most common first.
const ACP_STARTS = [['--acp'], ['acp'], ['--experimental-acp']];

// A program name or path. Husk starts it directly, so nothing a shell would read has a place in it.
function checkCommand(raw, platform = process.platform) {
  const command = typeof raw === 'string' ? raw.trim() : '';
  if (!command) return { ok: false, error: 'Enter the command that starts it, such as claude-work.' };
  if (command.length > COMMAND_MAX) return { ok: false, error: `Keep the command under ${COMMAND_MAX} characters.` };
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(command)) return { ok: false, error: 'Enter only the program, without spaces or options.' };
  if (command.startsWith('~')) return { ok: false, error: 'Write the full path instead of ~.' };
  if (command.startsWith('-') || !/^[\w./\\:@+-]+$/.test(command)) return { ok: false, error: 'Enter a program name or its full path. Shell aliases and shell syntax do not work here.' };
  const { isAbsolute } = platform === 'win32' ? path.win32 : path.posix;
  if (/[\\/]/.test(command) && !isAbsolute(command)) return { ok: false, error: 'Write the full path, or just the program name if it is on your PATH.' };
  return { ok: true, command };
}

function checkName(raw, command) {
  const name = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  return name || command.split(/[\\/]/).pop();
}

// The saved list as it may be used: anything of another shape is left out.
function cleanClis(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).filter((c) => {
    if (!c || !checkCommand(c.command).ok || seen.has(c.command)) return false;
    seen.add(c.command);
    return true;
  }).slice(0, MAX).map((c) => ({
    command: c.command, label: checkName(c.label, c.command),
    transport: c.transport === 'claude' || c.transport === 'acp' ? c.transport : null,
    args: c.transport === 'acp' && ACP_STARTS.some((a) => a.join(' ') === (Array.isArray(c.args) ? c.args : []).join(' ')) ? c.args.slice() : [],
  })).map((c) => (c.transport === 'acp' && !c.args.length ? { ...c, transport: null } : c));
}

// Starts exe as an ACP server and says whether it answers the first request.
function answersAcp({ spawn, exe, args, env, cwd, ms = PROBE_MS }) {
  return new Promise((resolve) => {
    let child;
    let bytes = 0;
    let over = false;
    const done = (yes) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      try { if (process.platform !== 'win32' && child.pid > 1) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch (_) {}
      resolve(yes);
    };
    const timer = setTimeout(() => done(false), ms);
    try { child = spawnCli(spawn, exe, args, { env, cwd, stdio: ['pipe', 'pipe', 'ignore'] }); } catch (_) { done(false); return; }
    const framer = createFramer((m) => { if (m && m.id === 1) done(!!(m.result && m.result.protocolVersion !== undefined)); }, () => {});
    child.on('error', () => done(false));
    child.on('close', () => done(false));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (d) => { bytes += d.length; if (bytes > PROBE_BYTES) done(false); else framer.push(d); });
    child.stdin.write(encodeLine({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'husk', version: '0' } } }));
  });
}

// { transport, args }: how Husk can talk to a program, transport null when only its own screen works.
async function findTransport({ spawn, exe, env, cwd, version = '', ms }) {
  if (/\bclaude code\b/i.test(version)) return { transport: 'claude', args: [] };
  for (const args of ACP_STARTS) if (await answersAcp({ spawn, exe, args, env, cwd, ms })) return { transport: 'acp', args: args.slice() };
  return { transport: null, args: [] };
}

// Whether a program ends by itself soon after it starts in a terminal. An agent
// CLI stays and waits for its user. open() starts it and gives { onExit, kill };
// when it cannot be started here, nothing is said against it.
function endsAtOnce({ open, ms = STAYS_MS }) {
  return new Promise((resolve) => {
    let term = null;
    let over = false;
    const done = (yes) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      try { if (term) term.kill(); } catch (_) {}
      resolve(yes);
    };
    const timer = setTimeout(() => done(false), ms);
    try { term = open(); term.onExit(() => done(true)); } catch (_) { done(false); }
  });
}

module.exports = { MAX, checkCommand, checkName, cleanClis, findTransport, endsAtOnce };
