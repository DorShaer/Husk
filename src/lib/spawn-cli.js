'use strict';

// Starts a CLI in a process group of its own, so ending it takes its helpers too.
// npm installs a CLI on Windows as a .cmd shim, which CreateProcess cannot run
// directly, so that one goes through the command interpreter with the whole line
// quoted once.
function spawnCli(spawn, exe, args, options, { isWin = process.platform === 'win32', comSpec } = {}) {
  const opts = { ...options, detached: !isWin, windowsHide: true };
  if (isWin && /\.(cmd|bat)$/i.test(String(exe))) {
    const quote = (a) => (/[\s"&|<>^()]/.test(a) ? '"' + String(a).replace(/"/g, '""') + '"' : String(a));
    const line = [exe].concat(args).map(quote).join(' ');
    const shell = comSpec || (opts.env && opts.env.ComSpec) || process.env.ComSpec || 'cmd.exe';
    return spawn(shell, ['/d', '/s', '/c', '"' + line + '"'], { ...opts, windowsVerbatimArguments: true });
  }
  return spawn(exe, args, opts);
}

module.exports = { spawnCli };
