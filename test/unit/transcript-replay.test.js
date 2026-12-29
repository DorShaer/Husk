'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { claudeTranscriptToEvents, copilotEventsToEvents, transcriptToEvents, isSyntheticPrompt } = require('../../src/lib/transcript-replay');
const { emptyThread, reduceThread } = require('../../src/lib/chat-events');

function lines(objs) { return objs.map((o) => JSON.stringify(o)).join('\n') + '\n'; }
function fold(events) { return events.reduce((s, e) => reduceThread(s, e), emptyThread()); }

test('claude transcript: prompts, text, tool use and results become a thread', () => {
  const raw = lines([
    { type: 'last-prompt', leafUuid: 'x', sessionId: 's' },
    { type: 'attachment', attachment: { type: 'hook_success' } },
    { type: 'user', isSidechain: false, message: { role: 'user', content: '<local-command-caveat>ran /model</local-command-caveat>' } },
    { type: 'user', message: { role: 'user', content: 'Create note.txt' } },
    { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'thinking', thinking: 'plan it', signature: 'z' }] } },
    { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'text', text: 'Writing note.txt now.' }] } },
    { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: '/p/note.txt', content: 'hi' } }] } },
    { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'File created' }] } },
    { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'text', text: 'Done.' }] } },
    { type: 'cost-state', totalCostUSD: 1 },
    { type: 'user', isSidechain: true, message: { role: 'user', content: 'subagent prompt' } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'and now read it' }] } },
    { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'text', text: 'It says hi.' }] } },
  ]);
  const ev = claudeTranscriptToEvents(raw);
  assert.deepEqual(ev.map((e) => e.type), ['user', 'session', 'thought', 'block_end', 'text_final', 'tool', 'tool', 'text_final', 'turn_end', 'user', 'text_final', 'turn_end']);
  const s = fold(ev);
  assert.equal(s.model, 'claude-x');
  assert.equal(s.turnOpen, false);
  const kinds = s.items.map((i) => i.kind);
  assert.deepEqual(kinds, ['user', 'thought', 'text', 'tool', 'text', 'meta', 'user', 'text', 'meta']);
  assert.equal(s.items[0].text, 'Create note.txt');
  assert.equal(s.items[3].title, 'Write');
  assert.equal(s.items[3].status, 'done');
  assert.equal(s.items[3].output, 'File created');
  assert.equal(s.items[6].text, 'and now read it');
});

test('claude transcript keeps CLI-authored user turns out of the thread', () => {
  // Sampled from a real log on 2026-10-27: a background task notification, the
  // summary written after compaction, a slash command echo and an attachment
  // companion all land as `user` lines, and none of them is the user's words.
  const raw = lines([
    { type: 'user', promptSource: 'typed', origin: { kind: 'human' }, message: { role: 'user', content: 'watch the build' } },
    { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'text', text: 'Watching.' }] } },
    { type: 'user', promptSource: 'system', turnOrigin: 'task_notification', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>\n<task-id>b1</task-id>\n<summary>Monitor "Wait for the build" stream ended</summary>\n</task-notification>' } },
    { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'text', text: 'Build is green.' }] } },
    { type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued from a previous conversation...' } },
    { type: 'user', isMeta: true, turnCompanion: true, message: { role: 'user', content: '[Image: source: /tmp/x.png]' } },
    { type: 'user', message: { role: 'user', content: '<command-name>/model</command-name>' } },
    { type: 'user', message: { role: 'user', content: '<local-command-stdout>Set model</local-command-stdout>' } },
    { type: 'user', promptSource: 'typed', message: { role: 'user', content: [{ type: 'text', text: '<task-notification><summary>Old-format notice</summary></task-notification>' }] } },
    { type: 'user', promptSource: 'typed', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>context</system-reminder>' }, { type: 'text', text: 'now ship it' }] } },
    { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'text', text: 'Shipping.' }] } },
  ]);
  const ev = claudeTranscriptToEvents(raw);
  const users = ev.filter((e) => e.type === 'user').map((e) => e.text);
  assert.deepEqual(users, ['watch the build', 'now ship it']);
  const notes = ev.filter((e) => e.type === 'status').map((e) => e.text);
  assert.deepEqual(notes, [
    'Background task: Monitor "Wait for the build" stream ended',
    'The agent summarized the conversation so far to free up context.',
    'Background task: Old-format notice',
  ]);
  const s = fold(ev);
  assert.equal(s.turnOpen, false);
  assert.ok(!s.items.some((i) => i.kind === 'user' && /^</.test(i.text)));
});

test('claude transcript tolerates torn lines and an unfinished last turn', () => {
  const raw = lines([{ type: 'user', message: { role: 'user', content: 'go' } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } }]) + '{"type":"assistant","message":{"con';
  const ev = claudeTranscriptToEvents(raw);
  assert.equal(ev[ev.length - 1].type, 'turn_end');
  assert.equal(fold(ev).turnOpen, false);
});

test('copilot events: message, tool, permission and turn end', () => {
  const raw = lines([
    { type: 'session.start', data: {} },
    { type: 'session.model_change', data: { newModel: 'gpt-6-luna' } },
    { type: 'user.message', data: { content: 'Create hi.txt' } },
    { type: 'assistant.turn_start', data: { turnId: '0' } },
    { type: 'assistant.message', data: { content: '', toolRequests: [{ toolCallId: 'c1', name: 'apply_patch', arguments: '*** Begin Patch\n*** Add File: hi.txt\n+hi\n*** End Patch\n' }] } },
    { type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'apply_patch', toolTitle: 'Applying patch' } },
    { type: 'permission.requested', data: { requestId: 'r1', permissionRequest: { kind: 'write', toolCallId: 'c1', intention: 'Create file', fileName: '/w/hi.txt' } } },
    { type: 'permission.completed', data: { requestId: 'r1', result: { kind: 'approved' } } },
    { type: 'tool.execution_complete', data: { toolCallId: 'c1', success: true, result: { content: 'Added 1 file(s)' } } },
    { type: 'assistant.message', data: { content: 'Created hi.txt.' } },
    { type: 'assistant.turn_end', data: { turnId: '0' } },
  ]);
  const ev = copilotEventsToEvents(raw);
  const s = fold(ev);
  assert.equal(s.model, 'gpt-6-luna');
  assert.deepEqual(s.items.map((i) => i.kind), ['user', 'tool', 'permission', 'text', 'meta']);
  assert.equal(s.items[1].title, 'Applying patch');
  assert.equal(s.items[1].status, 'done');
  assert.equal(s.items[1].output, 'Added 1 file(s)');
  assert.equal(s.items[2].decision, 'approved');
  assert.equal(s.items[2].title, 'Create file');
  assert.equal(s.items[3].text, 'Created hi.txt.');
  assert.equal(s.turnOpen, false);
});

test('transcriptToEvents routes by agent and isSyntheticPrompt spots CLI echoes', () => {
  assert.deepEqual(transcriptToEvents('aider', 'x'), []);
  assert.equal(transcriptToEvents('claude', lines([{ type: 'user', message: { content: 'hi' } }]))[0].type, 'user');
  assert.equal(transcriptToEvents('copilot', lines([{ type: 'user.message', data: { content: 'hi' } }]))[0].type, 'user');
  assert.equal(isSyntheticPrompt('<local-command-caveat>x'), true);
  assert.equal(isSyntheticPrompt('  <command-name>/model</command-name>'), true);
  assert.equal(isSyntheticPrompt('hello'), false);
});

test('a replayed prompt is what was typed, without notes Husk sent ahead of it', () => {
  const framed = '[Husk Brain: notes kept for this workspace that may bear on the message below.]\n- deploy: goes through the blue pipeline\n[End of Husk Brain notes]\n\nhow does the deploy work?';
  const claude = claudeTranscriptToEvents(lines([
    { type: 'user', message: { role: 'user', content: framed } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: framed }] } },
  ]));
  assert.deepEqual(claude.filter((e) => e.type === 'user').map((e) => e.text), ['how does the deploy work?', 'how does the deploy work?']);
  const copilot = copilotEventsToEvents(lines([{ type: 'user.message', data: { content: framed } }]));
  assert.deepEqual(copilot.filter((e) => e.type === 'user').map((e) => e.text), ['how does the deploy work?']);
});


test('codex rollout replays messages once, skips instructions, and restores tool output', () => {
  const raw = lines([
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'private instructions' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'check release' } },
    { type: 'response_item', timestamp: '2026-11-13T02:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'check release' }] } },
    { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'npm test' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: '292 passed' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'All tests pass.' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All tests pass.' }] } },
    { type: 'event_msg', payload: { type: 'turn_aborted' } },
  ]);
  const events = transcriptToEvents('codex', raw + '{torn');
  const thread = fold(events);
  assert.deepEqual(thread.items.filter((i) => i.kind === 'user' || i.kind === 'text').map((i) => i.text), ['check release', 'All tests pass.']);
  assert.equal(events.find((e) => e.type === 'user').at, Date.parse('2026-11-13T02:00:00Z'));
  assert.equal(thread.items.find((i) => i.kind === 'tool').output, '292 passed');
  assert.equal(thread.turnOpen, false);
});

test('codex event-only rollout tails retain the conversation', () => {
  const events = transcriptToEvents('codex', lines([
    { type: 'event_msg', payload: { type: 'user_message', message: 'continue' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Done.' } },
  ]));
  assert.equal(events.filter((e) => e.type === 'user').length, 1);
  assert.equal(events.find((e) => e.type === 'text_final').text, 'Done.');
});

test('replaying an API error keeps the last real model instead of a CLI marker', () => {
  const { transcriptToEvents } = require('../../src/lib/transcript-replay');
  const lines = [
    { type: 'assistant', message: { model: 'claude-opus-4-6', content: [{ type: 'text', text: 'Working.' }] } },
    { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Usage limit reached.' }] } },
  ].map(JSON.stringify).join('\n');
  const events = transcriptToEvents('claude', lines);
  assert.deepEqual(events.filter((e) => e.type === 'session').map((e) => e.model), ['claude-opus-4-6']);
});

test('codex script tool calls replay as the command they ran', () => {
  const call = (id, input) => ({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: id, name: 'exec', input } });
  const out = (id, output) => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output } });
  const header = { type: 'input_text', text: 'Script completed\nWall time 0.9 seconds\nOutput:\n' };
  const events = transcriptToEvents('codex', lines([
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] } },
    call('a', 'text(await tools.exec_command({sandbox_permissions:"require_escalated",cmd:`ls "a b" \\`x\\`\ncat f`}))\n'),
    out('a', [header, { type: 'input_text', text: JSON.stringify({ exit_code: 2, output: 'no such file\n' }) }]),
    call('b', "image((await tools.view_image({path:'/tmp/a.png'})).image_url)"),
    out('b', [header, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }]),
    call('c', 'text(await tools.write_stdin({session_id:7,chars:""}))'),
    out('c', [header, { type: 'input_text', text: 'plain' }]),
    call('d', 'await eval(load("sheet"))("post")'),
  ]));
  const tools = fold(events).items.filter((i) => i.kind === 'tool');
  assert.deepStrictEqual(tools.map((t) => [t.title, t.detail, t.status]), [
    ['Shell', 'ls "a b" `x` cat f', 'error'],
    ['View image', '/tmp/a.png', 'done'],
    ['Shell', 'wait for output', 'done'],
    ['Script', 'await eval(load("sheet"))("post")', 'stopped'],
  ]);
  assert.deepStrictEqual(tools[0].input, { command: 'ls "a b" `x`\ncat f' });
  assert.deepStrictEqual(tools.slice(0, 3).map((t) => t.output), ['no such file', '[image]', 'plain']);
});

test('pictures the user sent come back by id, from claude and codex logs', () => {
  const kept = [];
  const keepImage = (p) => { kept.push(p); return `id${kept.length}`; };
  const claude = lines([
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'REVG' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'WFla' } }] }] } },
  ]);
  const said = transcriptToEvents('claude', claude, { keepImage }).filter((e) => e.type === 'user');
  assert.deepEqual(said.map((e) => [e.text, e.images]), [['look', [{ mimeType: 'image/png', id: 'id1' }]], ['', [{ mimeType: 'image/jpeg', id: 'id2' }]]]);
  assert.deepEqual(kept, [{ mimeType: 'image/png', data: 'QUJD' }, { mimeType: 'image/jpeg', data: 'REVG' }]);
  assert.equal(fold(transcriptToEvents('claude', claude, { keepImage })).items[0].images[0].id, 'id3');
  assert.equal(transcriptToEvents('claude', claude).filter((e) => e.type === 'user').length, 1);

  const codex = lines([{ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'see' }, { type: 'input_image', image_url: 'data:image/png;base64,QUJD' }] } }]);
  assert.deepEqual(transcriptToEvents('codex', codex, { keepImage: () => 'c1' })[0].images, [{ mimeType: 'image/png', id: 'c1' }]);
});
