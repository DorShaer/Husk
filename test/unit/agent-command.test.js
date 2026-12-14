'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { validateAgentCommand } = require('../../src/lib/agent-command');

test('accepts a second claude install, a full path, and flags', () => {
  assert.deepEqual(validateAgentCommand('claude-bright'), { ok: true, command: 'claude-bright', program: 'claude-bright' });
  assert.deepEqual(validateAgentCommand('  claude   --model  opus '), { ok: true, command: 'claude --model opus', program: 'claude' });
  assert.equal(validateAgentCommand('/opt/work/bin/claude').program, '/opt/work/bin/claude');
  assert.equal(validateAgentCommand('C:\\tools\\claude.exe').ok, true);
  assert.equal(validateAgentCommand('claude --settings=/etc/x.json').ok, true);
});

test('refuses empty input and non-strings', () => {
  for (const v of ['', '   ', null, undefined, 42, {}]) assert.equal(validateAgentCommand(v).ok, false);
});

test('refuses shell syntax, since the command never reaches a shell', () => {
  for (const v of ['claude; rm -rf /', 'claude && x', 'claude | tee', 'claude > out', 'claude $(id)', 'claude `id`',
    'claude "quoted arg"', "claude 'x'", 'claude *', 'claude ${HOME}']) {
    const r = validateAgentCommand(v);
    assert.equal(r.ok, false, v);
    assert.match(r.error, /shell/);
  }
});

test('refuses control characters, a leading flag, ~ and overlong input', () => {
  assert.equal(validateAgentCommand('claude\nrm').ok, false);
  assert.equal(validateAgentCommand('claude\u0000').ok, false);
  assert.equal(validateAgentCommand('--model opus').ok, false);
  assert.match(validateAgentCommand('~/bin/claude-bright').error, /full path/);
  assert.equal(validateAgentCommand('c'.repeat(201)).ok, false);
});
