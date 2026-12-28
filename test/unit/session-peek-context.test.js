'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { activityFromEvents, peekFromEvents, peekFromTranscript } = require('../../src/lib/session-peek');
const { claudeTranscriptToEvents } = require('../../src/lib/transcript-replay');
const { CONTEXT_HEAD, CONTEXT_TAIL, RULES_HEAD, RULES_TAIL } = require('../../src/lib/brain');

const wire = (typed) => `${RULES_HEAD}\n- be brief\n${RULES_TAIL}\n${CONTEXT_HEAD}\n- deploy: runs on push\n${CONTEXT_TAIL}\n\n${typed}`;

test('a transcript user turn shows only what the user typed', () => {
  const lines = [
    { type: 'user', message: { role: 'user', content: wire('how does deploy work?') }, timestamp: '2026-11-17T10:00:00Z' },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: wire('and rollbacks?') }] }, timestamp: '2026-11-17T10:01:00Z' },
    { type: 'user', message: { role: 'user', content: wire('') }, timestamp: '2026-11-17T10:02:00Z' },
  ].map((o) => JSON.stringify(o)).join('\n');
  const users = peekFromTranscript(lines).entries.filter((e) => e.kind === 'user').map((e) => e.text);
  assert.deepEqual(users, ['how does deploy work?', 'and rollbacks?']);
});

test('an event feed user turn shows only what the user typed', () => {
  const { entries } = peekFromEvents([{ type: 'user', text: wire('plain question') }, { type: 'user', text: 'typed [Husk Brain: x] inline' }]);
  assert.deepEqual(entries.map((e) => e.text), ['plain question', 'typed [Husk Brain: x] inline']);
});
test('expanded activity reads a subagent transcript and preserves undivided text and tool output', () => {
  const text = 'A long reply with formatting.\n' + 'x'.repeat(300);
  const lines = [
    { type: 'user', content: wire('Review the notes.\nReport the result.') },
    { type: 'assistant', content: [{ type: 'tool_use', id: 'one', name: 'Read', input: { file_path: '/project/notes.md' } }] },
    { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'one', is_error: true, content: [{ type: 'text', text: 'Could not read.\nTry again.' }] }] },
    { type: 'assistant', content: [{ type: 'text', text }] },
  ].map(({ type, content }) => JSON.stringify({ type, isSidechain: true, message: { content } })).join('\n');
  const { entries } = activityFromEvents(claudeTranscriptToEvents(lines, { includeSidechains: true, unbounded: true }));
  assert.deepEqual(entries.map((entry) => entry.kind), ['user', 'tool', 'assistant']);
  assert.equal(entries[0].text, 'Review the notes.\nReport the result.');
  assert.equal(JSON.parse(entries[1].text).file_path, '/project/notes.md');
  assert.equal(entries[1].output, 'Could not read.\nTry again.');
  assert.equal(entries[1].status, 'error');
  assert.equal(entries[1].detail, '/project/notes.md');
  assert.equal(entries[1].toolKind, 'read');
  assert.equal(entries[2].text, text);
});
