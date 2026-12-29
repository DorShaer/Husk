'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { stepName, commandParts, editsOf, faultLine, groupRuns, busyMs, stepTime } = require('../../src/lib/tool-steps');

const call = (key, more) => ({ key, kind: 'tool', toolKind: 'execute', status: 'done', ...more });
const allow = [{ optionId: 'y', kind: 'allow_once' }, { optionId: 'n', kind: 'reject_once' }];

test('a step is named by what the agent said of it, then by its file, then by the tool', () => {
  assert.equal(stepName({ title: 'Bash', detail: 'grep x', input: { command: 'grep x', description: 'Find  the tests' } }).name, 'Find the tests');
  assert.equal(stepName({ title: 'Read', detail: '/a/b/k1.png', input: { file_path: '/a/b/k1.png' } }).name, 'Read k1.png');
  assert.deepEqual(stepName({ title: 'Shell', detail: 'ls', input: 'ls' }), { name: 'Shell', detail: 'ls', about: 'Shell  ls' });
  assert.equal(stepName({}).name, 'Tool');
});

test('a command is laid out one part per line, outside quotes only', () => {
  assert.deepEqual(commandParts('cd ~/a && ls; grep "x;y && z" f && pwd'), { where: '~/a', rest: 'ls; grep "x;y && z" f && pwd', lines: ['ls', 'grep "x;y && z" f', 'pwd'] });
  assert.deepEqual(commandParts("cd 'my dir'; echo $(a; b) | c").lines, ['echo $(a; b) | c']);
  assert.deepEqual(commandParts('find . -exec rm {} \\; && ls').lines, ['find . -exec rm {} \\;', 'ls']);
  assert.deepEqual(commandParts('for f in a b; do echo $f; done').lines, ['for f in a b; do echo $f; done']);
  assert.deepEqual(commandParts("cat > x <<'EOF'\na; b\nEOF").lines, ["cat > x <<'EOF'", 'a; b', 'EOF']);
  assert.deepEqual(commandParts('cd x'), { where: '', rest: 'cd x', lines: ['cd x'] });
});

test('calls in a row make a run; words, calls with their own diffs and one call alone do not', () => {
  const items = [call('a'), { key: 't', kind: 'thought' }, call('b'), { key: 's', kind: 'text' }, call('c'), { key: 's2', kind: 'text' }, call('d'), call('e', { toolKind: 'edit', diffs: [{}] }), call('f'), call('g')];
  const runs = groupRuns(items, { turnOpen: false });
  assert.deepEqual(runs.map((r) => [r.key, r.items.map((i) => i.key).join(''), r.live]), [['a', 'atb', false], ['f', 'fg', false]]);
  assert.equal(groupRuns(items, { turnOpen: true })[1].live, true);
  assert.equal(groupRuns([...items, { key: 's3', kind: 'text' }], { turnOpen: true })[1].live, false);
  // An edit is a step like any other, and a run with a call still going is live whatever else is known.
  assert.deepEqual(groupRuns([call('x', { toolKind: 'edit' }), call('y', { status: 'running' })], { turnOpen: false }).map((r) => [r.items.length, r.live]), [[2, true]]);
});

test('an approval folds in only once it was given', () => {
  const perm = (more) => ({ key: 'p', kind: 'permission', requestId: 'r', title: 'Bash', options: allow, ...more });
  const keys = (p, pending = []) => groupRuns([call('a'), p, call('b')], { turnOpen: true, pending }).map((r) => r.items.length);
  assert.deepEqual(keys(perm({ decision: 'y' })), [3]);
  assert.deepEqual(keys(perm({ decision: 'n' })), []);
  assert.deepEqual(keys(perm({ decision: null }), ['r']), []);
  assert.deepEqual(keys(perm({ decision: 'y', title: 'AskUserQuestion' })), []);
  // The run stays live while the approval after it waits.
  const waiting = groupRuns([call('a'), call('b'), perm({ decision: null })], { turnOpen: true, pending: ['r'] });
  assert.deepEqual(waiting.map((r) => r.live), [true]);
});

test('time counts calls made side by side once', () => {
  assert.equal(busyMs([{ startedAt: 1000, endedAt: 4000 }, { startedAt: 2000, endedAt: 5000 }, { startedAt: 9000, status: 'running' }], 10000), 5000);
  assert.equal(busyMs([{}], 5), 0);
  assert.deepEqual([200, 3000, 238261, 7500000].map(stepTime), ['<1s', '3s', '3m 58s', '2h 5m']);
});

test('what an edit changed is read from the call', () => {
  assert.deepEqual(editsOf({ input: { file_path: '/a.js', old_string: 'x', new_string: 'y' } }), [{ path: '/a.js', oldText: 'x', newText: 'y' }]);
  assert.equal(editsOf({ input: { file_path: '/a.js', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: '' }] } }).length, 2);
  assert.deepEqual(editsOf({ input: { file_path: '/a.js', content: 'new' } }), [{ path: '/a.js', oldText: null, newText: 'new' }]);
  assert.deepEqual([editsOf({ input: { file_path: '/a.js' } }), editsOf({ input: 'patch' }), editsOf({})], [[], [], []]);
});

test('a failure is told by the line that says it', () => {
  assert.equal(faultLine('<tool_use_error>String to replace not found in file.\nString: abc</tool_use_error>'), 'String to replace not found in file.');
  assert.equal(faultLine("Exit code 1\n  name: 'TimeoutError'\n}\n\nNode.js v24"), "name: 'TimeoutError'");
  assert.equal(faultLine('Exit code 2\nplain words'), 'plain words');
  assert.equal(faultLine('Exit code 1'), '');
});
