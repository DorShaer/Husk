'use strict';

// Checks a command the user typed for the agent CLI, such as `claude-bright`
// or `claude --model opus`. Husk never hands the command to a shell: main.js
// splits it on whitespace and spawns the first word with the rest as argv.
// So shell syntax would not run, but it would not work either, and a quote or
// a pipe in this field is almost always a mistake. Refuse it here with a
// message the user can act on, before it is saved.

const MAX_LENGTH = 200;
// Shell operators, quotes, globs and expansions: none of them mean anything to
// an argv spawn. Backslash stays allowed for Windows paths.
const SHELL_CHARS = /[;&|<>`$(){}[\]'"*?!#]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function validateAgentCommand(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Enter the command that starts your CLI, like claude.' };
  if (CONTROL_CHARS.test(raw)) return { ok: false, error: 'Keep the command on one line.' };
  const command = raw.trim().split(/\s+/).filter(Boolean).join(' ');
  if (!command) return { ok: false, error: 'Enter the command that starts your CLI, like claude.' };
  if (command.length > MAX_LENGTH) return { ok: false, error: `Keep the command under ${MAX_LENGTH} characters.` };
  const m = command.match(SHELL_CHARS);
  if (m) return { ok: false, error: `Husk runs the command directly, not through a shell, so "${m[0]}" can't be used. Use the program name and its flags only.` };
  if (command.includes('~')) return { ok: false, error: 'Write the full path instead of ~, or just the program name if it is on your PATH.' };
  const program = command.split(' ')[0];
  if (program.startsWith('-')) return { ok: false, error: 'Start with the program name, then any flags.' };
  return { ok: true, command, program };
}

module.exports = { validateAgentCommand, MAX_LENGTH };
