'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  normalizeAcpUpdate, normalizeAcpPermission, normalizeAcpSession,
  normalizeClaudeEvent, emptyThread, reduceThread,
} = require('../../src/lib/chat-events');

test('non-blocking questions remain answerable after a turn ends until explicitly resolved', () => {
  let s = reduceThread(emptyThread(), { type: 'permission', requestId: 'q1', title: 'AskUserQuestion', nonBlocking: true, input: { questions: [] } });
  s = reduceThread(s, { type: 'permission', requestId: 'approval', title: 'Shell' });
  s = reduceThread(s, { type: 'turn_end' });
  assert.deepEqual(s.pending, ['q1']);
  s = reduceThread(s, { type: 'permission_resolved', requestId: 'q1', optionId: 'allow' });
  assert.deepEqual(s.pending, []);
});

function fold(events, start) {
  return events.reduce((s, e) => reduceThread(s, e), start || emptyThread());
}

// ─── ACP normalizer (shapes captured from gemini --acp 0.60.0) ───────────────

test('acp message and thought chunks become text and thought events', () => {
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The output' } }), [{ type: 'text', text: 'The output' }]);
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } }), [{ type: 'thought', text: 'hmm' }]);
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'x' } }), []);
});

test('acp tool_call and tool_call_update map status, content and diffs', () => {
  const call = normalizeAcpUpdate({
    sessionUpdate: 'tool_call', toolCallId: 'run_shell_command__call_1', status: 'in_progress', title: 'echo hello-husk',
    content: [{ type: 'content', content: { type: 'text', text: '(Echoes hello-husk to stdout)' } }], locations: [], kind: 'execute',
  });
  assert.deepEqual(call, [{ type: 'tool', id: 'run_shell_command__call_1', title: 'echo hello-husk', kind: 'execute', status: 'running', output: '(Echoes hello-husk to stdout)' }]);

  const upd = normalizeAcpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'run_shell_command__call_1', status: 'completed', title: 'echo hello-husk', content: [], locations: [], kind: 'execute' });
  assert.equal(upd[0].status, 'done');
  assert.equal(upd[0].output, undefined);

  const diff = normalizeAcpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'w1', status: 'failed', content: [{ type: 'diff', path: '/p/a.js', oldText: 'a', newText: 'b' }], locations: [{ path: '/p/a.js' }] });
  assert.equal(diff[0].status, 'error');
  assert.deepEqual(diff[0].diffs, [{ path: '/p/a.js', oldText: 'a', newText: 'b' }]);
  assert.deepEqual(diff[0].locations, ['/p/a.js']);
  assert.equal(diff[0].detail, '/p/a.js');
});

test('acp plan, commands and mode updates', () => {
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'plan', entries: [{ content: 'step', status: 'pending', priority: 'high' }] }), [{ type: 'plan', entries: [{ content: 'step', status: 'pending', priority: 'high' }] }]);
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'memory', description: 'Manage memory.' }] }), [{ type: 'commands', commands: [{ name: 'memory', description: 'Manage memory.' }] }]);
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'yolo' }), [{ type: 'mode', modeId: 'yolo' }]);
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'something_new' }), []);
  assert.deepEqual(normalizeAcpUpdate(null), []);
});

test('acp permission request and session result normalize', () => {
  const p = normalizeAcpPermission(5, { toolCall: { toolCallId: 't1', title: 'rm build', rawInput: { command: 'rm -rf build' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] });
  assert.equal(p.type, 'permission');
  assert.equal(p.requestId, '5');
  assert.equal(p.title, 'rm build');
  assert.deepEqual(p.options, [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]);

  const s = normalizeAcpSession({ sessionId: 'abc', modes: { availableModes: [{ id: 'default', name: 'Default', description: 'Prompts' }], currentModeId: 'default' }, models: { availableModels: [{ modelId: 'auto', name: 'Auto' }], currentModelId: 'auto' } });
  assert.equal(s.sessionId, 'abc');
  assert.equal(s.model, 'Auto');
  assert.equal(s.modes.current, 'default');
});

// ─── claude normalizer (shapes captured from claude stream-json live) ────────

test('claude init, deltas, tool_use, tool_result, permission and result', () => {
  assert.deepEqual(normalizeClaudeEvent({ type: 'system', subtype: 'init', session_id: 'sid', model: 'claude-x', slash_commands: ['compact'] }), [{ type: 'session', sessionId: 'sid', model: 'claude-x', commands: [{ name: 'compact', description: '' }] }]);
  assert.deepEqual(normalizeClaudeEvent({ type: 'stream_event', event: { type: 'message_start' } }), [{ type: 'turn_start' }]);
  assert.deepEqual(normalizeClaudeEvent({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Writ' } } }), [{ type: 'text', text: 'Writ' }]);
  assert.deepEqual(normalizeClaudeEvent({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '' } } }), []);
  assert.deepEqual(normalizeClaudeEvent({ type: 'stream_event', event: { type: 'content_block_stop' } }), [{ type: 'block_end' }]);

  const tu = normalizeClaudeEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'Writing note.txt now.' }, { type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: '/p/note.txt', content: 'hello' } }] } });
  assert.deepEqual(tu[0], { type: 'text_final', text: 'Writing note.txt now.' });
  assert.equal(tu[1].type, 'tool');
  assert.equal(tu[1].id, 'toolu_1');
  assert.equal(tu[1].title, 'Write');
  assert.equal(tu[1].kind, 'edit');
  assert.equal(tu[1].detail, '/p/note.txt');

  const tr = normalizeClaudeEvent({ type: 'user', message: { content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'File created successfully' }] } });
  assert.deepEqual(tr, [{ type: 'tool', id: 'toolu_1', status: 'done', output: 'File created successfully' }]);
  const terr = normalizeClaudeEvent({ type: 'user', message: { content: [{ tool_use_id: 'toolu_2', type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'boom' }] }] } });
  assert.equal(terr[0].status, 'error');
  assert.equal(terr[0].output, 'boom');

  const perm = normalizeClaudeEvent({ type: 'control_request', request_id: 'r9', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'mkdir probe-dir' }, tool_use_id: 'toolu_3' } });
  assert.equal(perm[0].type, 'permission');
  assert.equal(perm[0].requestId, 'r9');
  assert.equal(perm[0].title, 'Bash');
  assert.equal(perm[0].detail, 'mkdir probe-dir');
  assert.deepEqual(perm[0].options.map((o) => o.optionId), ['allow', 'deny']);
  assert.deepEqual(normalizeClaudeEvent({ type: 'control_request', request_id: 'r1', request: { subtype: 'initialize' } }), []);

  const res = normalizeClaudeEvent({ type: 'result', subtype: 'success', stop_reason: 'end_turn', duration_ms: 1200, total_cost_usd: 0.01, is_error: false });
  assert.equal(res[0].type, 'turn_end');
  assert.equal(res[0].stopReason, 'end_turn');
  assert.equal(res[0].durationMs, 1200);
  assert.deepEqual(normalizeClaudeEvent({ type: 'rate_limit_event' }), []);
});

// ─── reducer ─────────────────────────────────────────────────────────────────

test('text chunks append to one open block and close on block_end', () => {
  const s = fold([
    { type: 'user', text: 'hi' },
    { type: 'text', text: 'Hel' }, { type: 'text', text: 'lo' },
    { type: 'block_end' },
    { type: 'text', text: 'again' },
  ]);
  assert.equal(s.items.length, 3);
  assert.deepEqual(s.items[0].kind, 'user');
  assert.equal(s.items[1].text, 'Hello');
  assert.equal(s.items[1].open, false);
  assert.equal(s.items[2].text, 'again');
  assert.equal(s.items[2].open, true);
  assert.equal(s.turnOpen, true);
});

test('text_final replaces the streamed block instead of duplicating it', () => {
  const s = fold([{ type: 'text', text: 'Writ' }, { type: 'text', text: 'ing' }, { type: 'block_end' }, { type: 'text_final', text: 'Writing note.txt now.' }]);
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].text, 'Writing note.txt now.');
  const t = fold([{ type: 'text_final', text: 'only final' }]);
  assert.equal(t.items.length, 1);
  assert.equal(t.items[0].text, 'only final');
  const u = fold([{ type: 'text_final', text: 'a' }, { type: 'text_final', text: 'b' }]);
  assert.equal(u.items.length, 2);
});

test('tool events upsert a card by id and never mutate prior state', () => {
  const s1 = fold([{ type: 'tool', id: 't1', title: 'Bash', kind: 'execute', status: 'running', detail: 'ls' }]);
  const s2 = reduceThread(s1, { type: 'tool', id: 't1', status: 'done', output: 'a b c' });
  assert.equal(s1.items[0].status, 'running');
  assert.equal(s2.items.length, 1);
  assert.equal(s2.items[0].status, 'done');
  assert.equal(s2.items[0].output, 'a b c');
  assert.equal(s2.items[0].toolKind, 'execute');
  assert.equal(s2.items[0].detail, 'ls');
  const s3 = reduceThread(s2, { type: 'tool', id: 't9', status: 'done' });
  assert.equal(s3.items.length, 2);
  assert.equal(s3.items[1].title, 'Tool');
});

test('a tool event closes the open text block so later text starts a new one', () => {
  const s = fold([{ type: 'text', text: 'before' }, { type: 'tool', id: 't1', status: 'running' }, { type: 'text', text: 'after' }]);
  assert.deepEqual(s.items.map((i) => i.kind), ['text', 'tool', 'text']);
  assert.equal(s.items[0].open, false);
});

test('permission cards track pending ids and record the decision', () => {
  const s1 = fold([{ type: 'permission', requestId: 'r1', title: 'Bash', options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] }]);
  assert.deepEqual(s1.pending, ['r1']);
  assert.equal(s1.items[0].decision, null);
  const s2 = reduceThread(s1, { type: 'permission_resolved', requestId: 'r1', optionId: 'allow' });
  assert.deepEqual(s2.pending, []);
  assert.equal(s2.items[0].decision, 'allow');
});

test('turn_end appends meta, closes the turn and clears pending', () => {
  const s = fold([
    { type: 'user', text: 'go' }, { type: 'text', text: 'ok' },
    { type: 'permission', requestId: 'r1', title: 'x', options: [] },
    { type: 'turn_end', stopReason: 'end_turn', durationMs: 10, costUsd: 0.5 },
  ]);
  assert.equal(s.turnOpen, false);
  assert.deepEqual(s.pending, []);
  const meta = s.items[s.items.length - 1];
  assert.equal(meta.kind, 'meta');
  assert.equal(meta.stopReason, 'end_turn');
  assert.equal(meta.costUsd, 0.5);
});

test('session, commands, mode and plan land on state', () => {
  const s = fold([
    { type: 'session', sessionId: 'sid', model: 'm1', modes: { current: 'default', available: [] } },
    { type: 'commands', commands: [{ name: 'memory', description: '' }] },
    { type: 'mode', modeId: 'yolo' },
    { type: 'user', text: 'plan it' },
    { type: 'plan', entries: [{ content: 'a', status: 'pending', priority: 'high' }] },
    { type: 'plan', entries: [{ content: 'a', status: 'completed', priority: 'high' }] },
  ]);
  assert.equal(s.sessionId, 'sid');
  assert.equal(s.model, 'm1');
  assert.equal(s.commands[0].name, 'memory');
  assert.equal(s.modes.current, 'yolo');
  const plans = s.items.filter((i) => i.kind === 'plan');
  assert.equal(plans.length, 1);
  assert.equal(plans[0].entries[0].status, 'completed');
});

test('error and unknown events', () => {
  const s = fold([{ type: 'user', text: 'x' }, { type: 'error', text: 'agent exited' }, { type: 'nonsense' }, null]);
  assert.equal(s.turnOpen, false);
  assert.equal(s.items[1].kind, 'meta');
  assert.equal(s.items[1].isError, true);
  assert.equal(s.items.length, 2);
});

test('claude permission offers allow-session only when the CLI sent suggestions', () => {
  const withS = normalizeClaudeEvent({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: {}, permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] } })[0];
  assert.deepEqual(withS.options.map((o) => o.optionId), ['allow', 'allow-session', 'deny']);
  assert.equal(withS.options[1].kind, 'allow_always');
  const without = normalizeClaudeEvent({ type: 'control_request', request_id: 'r2', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } })[0];
  assert.deepEqual(without.options.map((o) => o.optionId), ['allow', 'deny']);
});

test('acp session title and usage updates (copilot) land on state', () => {
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'session_info_update', title: 'Create a file', updatedAt: 'x' }), [{ type: 'title', title: 'Create a file' }]);
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'usage_update', used: 16295, size: 872000 }), [{ type: 'usage', used: 16295, size: 872000 }]);
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'usage_update', used: 'x' }), []);
  assert.deepEqual(normalizeAcpUpdate({ sessionUpdate: 'config_option_update', configOptions: [] }), []);
  const s = fold([{ type: 'title', title: 'T' }, { type: 'usage', used: 1, size: 10 }]);
  assert.equal(s.title, 'T');
  assert.deepEqual(s.usage, { used: 1, size: 10 });
  assert.equal(emptyThread().title, null);
});

test('copilot tool calls carry a string rawInput and an object rawOutput', () => {
  const call = normalizeAcpUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'apply_patch', kind: 'edit', status: 'pending', rawInput: '*** Begin Patch\n*** Add File: note.txt\n+hello\n*** End Patch\n' })[0];
  assert.equal(call.input, '*** Begin Patch\n*** Add File: note.txt\n+hello\n*** End Patch\n');
  const upd = normalizeAcpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed', rawOutput: { message: 'File already exists', code: 'failure' } })[0];
  assert.equal(upd.status, 'error');
  assert.match(upd.output, /File already exists/);
});

test('a text chunk after an open thought closes the thought (ACP sends no end marker)', () => {
  const s = fold([{ type: 'thought', text: 'hmm' }, { type: 'text', text: 'Sure' }]);
  assert.deepEqual(s.items.map((i) => [i.kind, i.open]), [['thought', false], ['text', true]]);
  const t = fold([{ type: 'text', text: 'a' }, { type: 'thought', text: 'b' }]);
  assert.deepEqual(t.items.map((i) => [i.kind, i.open]), [['text', false], ['thought', true]]);
});

test('a permission that arrives before its tool_call seeds a titled tool card', () => {
  const s = fold([
    { type: 'permission', requestId: 'p1', toolCallId: 'tc9', title: 'Writing to hi.txt', options: [] },
    { type: 'tool', id: 'tc9', status: 'error', output: 'denied' },
  ]);
  assert.deepEqual(s.items.map((i) => i.kind), ['tool', 'permission']);
  assert.equal(s.items[0].title, 'Writing to hi.txt');
  assert.equal(s.items[0].status, 'error');
  assert.equal(s.items[0].output, 'denied');
  // An existing card keeps its own title and is not duplicated.
  const u = fold([
    { type: 'tool', id: 'tc1', title: 'echo hi', status: 'running' },
    { type: 'permission', requestId: 'p2', toolCallId: 'tc1', title: 'echo hi (shell)', options: [] },
  ]);
  assert.equal(u.items.filter((i) => i.kind === 'tool').length, 1);
  assert.equal(u.items[0].title, 'echo hi');
});

test('a subscription account (rate_limit_event) hides the per-turn dollar figure', () => {
  const ev = normalizeClaudeEvent({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: { five_hour: {} } } });
  assert.deepEqual(ev, [{ type: 'billing', plan: 'subscription' }]);
  assert.deepEqual(normalizeClaudeEvent({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'other' } }), []);
  const sub = fold([{ type: 'user', text: 'yo' }, ev[0], { type: 'turn_end', stopReason: 'end_turn', durationMs: 8000, costUsd: 2.19 }]);
  const meta = sub.items[sub.items.length - 1];
  assert.equal(meta.costUsd, undefined);
  assert.equal(meta.durationMs, 8000);
  const api = fold([{ type: 'user', text: 'yo' }, { type: 'turn_end', stopReason: 'end_turn', costUsd: 0.02 }]);
  assert.equal(api.items[api.items.length - 1].costUsd, 0.02);
  assert.equal(emptyThread().billing, null);
});

test('truncate cuts the thread from the given key onward and closes the turn', () => {
  const s = fold([
    { type: 'user', text: 'first' }, { type: 'text_final', text: 'reply one' }, { type: 'turn_end', stopReason: 'end_turn' },
    { type: 'user', text: 'second' }, { type: 'text_final', text: 'reply two' },
    { type: 'permission', requestId: 'p1', title: 'x', options: [] },
  ]);
  const secondKey = s.items.find((i) => i.kind === 'user' && i.text === 'second').key;
  const t = reduceThread(s, { type: 'truncate', key: secondKey });
  assert.deepEqual(t.items.map((i) => i.kind), ['user', 'text', 'meta']);
  assert.equal(t.turnOpen, false);
  assert.deepEqual(t.pending, []);
  assert.equal(reduceThread(s, { type: 'truncate', key: 'nope' }), s);
  const firstKey = s.items[0].key;
  assert.deepEqual(reduceThread(s, { type: 'truncate', key: firstKey }).items, []);
});

test('acp session carries the model list, deduped, and the reducer keeps it', () => {
  const s = normalizeAcpSession({ sessionId: 'x', models: { availableModels: [{ modelId: 'auto', name: 'Auto' }, { modelId: 'auto', name: 'Auto' }, { modelId: 'gpt-6', name: 'GPT 6' }], currentModelId: 'auto' } });
  assert.deepEqual(s.models, { current: 'auto', available: [{ id: 'auto', name: 'Auto', description: undefined }, { id: 'gpt-6', name: 'GPT 6', description: undefined }] });
  const st = fold([s, { type: 'session', model: 'GPT 6' }]);
  assert.equal(st.models.available.length, 2);
  assert.equal(st.model, 'GPT 6');
  assert.equal(normalizeAcpSession({ sessionId: 'y' }).models, undefined);
});

test('expire settles open approvals and running tools, keeps answered ones', () => {
  const st = fold([
    { type: 'user', text: 'go' },
    { type: 'tool', id: 't1', title: 'Read', status: 'done' },
    { type: 'permission', requestId: 'r0', toolCallId: 't0', title: 'Edit' },
    { type: 'permission_resolved', requestId: 'r0', optionId: 'allow' },
    { type: 'permission', requestId: 'r1', toolCallId: 't2', title: 'Write' },
    { type: 'expire', text: 'Expired: the agent restarted' },
  ]);
  assert.deepEqual(st.pending, []);
  assert.equal(st.turnOpen, false);
  const perms = st.items.filter((it) => it.kind === 'permission');
  assert.equal(perms[0].expired, undefined);
  assert.equal(perms[1].expired, 'Expired: the agent restarted');
  const tools = Object.fromEntries(st.items.filter((it) => it.kind === 'tool').map((it) => [it.id, it.status]));
  assert.deepEqual(tools, { t1: 'done', t0: 'stopped', t2: 'stopped' });
});

test('internal model markers never replace a reported model in replayed state', () => {
  const { reduceThread, emptyThread } = require('../../src/lib/chat-events');
  let state = reduceThread(emptyThread(), { type: 'session', model: 'claude-opus-4-6' });
  state = reduceThread(state, { type: 'session', model: '<synthetic>' });
  assert.equal(state.model, 'claude-opus-4-6');
  assert.equal(reduceThread(emptyThread(), { type: 'session', model: '<synthetic>' }).model, null);
});

test('an open turn reads the same everywhere and a cut-off call settles when it ends', () => {
  const { emptyThread, reduceThread, threadActivity } = require('../../src/lib/chat-events');
  const run = (events) => events.reduce(reduceThread, emptyThread());
  const start = [{ type: 'user', text: 'go' }];
  assert.equal(threadActivity(run(start)), 'Thinking');
  assert.equal(threadActivity(run([...start, { type: 'text', text: 'a' }])), 'Writing');
  const parallel = [...start,
    { type: 'tool', id: 'a', title: 'Bash', kind: 'execute', status: 'running' },
    { type: 'tool', id: 'b', title: 'Read', kind: 'read', status: 'done' }];
  assert.equal(threadActivity(run(parallel)), 'Running');
  const ended = run([...parallel, { type: 'turn_end', stopReason: 'cancelled' }]);
  assert.deepEqual(ended.items.filter((i) => i.kind === 'tool').map((i) => i.status), ['stopped', 'done']);
  assert.equal(reduceThread(ended, { type: 'tool', id: 'a', status: 'done' }).items.find((i) => i.id === 'a').status, 'done');
});

// ─── work beside the reply ───────────────────────────────────────────────────

const Events = require('../../src/lib/chat-events');
const task = (subtype, task_id, extra) => ({ type: 'system', subtype, task_id, ...extra });
const started = (id, extra) => task('task_started', id, { description: `Job ${id}`, task_type: 'local_agent', is_backgrounded: true, ...extra });
// Plays CLI lines into a thread, each at the given second.
function play(steps, from) {
  return steps.reduce((state, [second, line]) => normalizeClaudeEvent(line).reduce((st, e) => reduceThread(st, Object.assign(e, e.type === 'job' || e.type === 'jobs' ? { at: second * 1000 } : {})), state), from || emptyThread());
}
const lines = (state) => state.items.map((it) => it.text);

test('a job is followed from its start to its end, and leaves one line', () => {
  let s = play([[0, started('a', { tool_use_id: 'call-a' })], [1, started('b', { task_type: 'local_bash', description: 'Run the suite' })]]);
  assert.equal(Events.jobsLabel(Events.runningJobs(s)), '1 agent and 1 command');
  s = play([[2, task('task_progress', 'a', { description: 'Reading app.js', last_tool_name: 'Read', usage: { tool_uses: 4, total_tokens: 1200, duration_ms: 9 } })]], s);
  assert.deepEqual([s.jobs[0].doing, s.jobs[0].steps, s.jobs[0].tokens, s.jobs[0].toolId], ['Reading app.js', 4, 1200, 'call-a']);
  s = play([
    [65, task('task_updated', 'a', { patch: { status: 'completed', end_time: 1 } })],
    [65, task('task_notification', 'a', { status: 'completed', output_file: '', summary: 'Agent "Job a" finished' })],
    [70, task('task_updated', 'b', { patch: { status: 'failed' } })],
    [70, task('task_notification', 'b', { status: 'failed', output_file: '', summary: 'Background command "Run the "big" suite" failed with exit code 144' })],
  ], s);
  assert.deepEqual(lines(s), ['Job a · finished in 1m 5s', 'Run the suite · failed after 1m 9s · exit code 144']);
  assert.equal(Events.runningJobs(s).length, 0);
});

test('only work that runs beside the reply is shown', () => {
  let s = play([
    [0, started('fg', { task_type: 'local_bash', is_backgrounded: false })],
    [0, started('old', { task_type: 'local_bash', is_backgrounded: undefined })],
    [0, started('wait', { is_backgrounded: false })],
    [0, started('own', { ambient: true })],
    [0, started('hidden', { skip_transcript: true })],
    [0, task('task_progress', 'never-announced', { description: 'x', usage: {} })],
  ]);
  assert.deepEqual(Events.runningJobs(s).map((j) => j.id), ['wait']);
  // A command sent to the background joins with the time it has already taken.
  s = play([[30, task('task_updated', 'fg', { patch: { is_backgrounded: true } })]], s);
  assert.deepEqual(Events.runningJobs(s).map((j) => [j.id, j.startedAt]), [['fg', 0], ['wait', 0]]);
  // What the reply was waiting for ends with the reply, without a line.
  s = reduceThread(s, { type: 'turn_end', stopReason: 'end_turn' });
  assert.deepEqual(s.jobs.map((j) => j.id), ['fg']);
  assert.deepEqual(lines(s), [undefined]);
});

test('the live list settles what a missed event left open', () => {
  const list = (...ids) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: `Job ${id}` })).concat({ task_id: 'own', task_type: 'dream', description: 'x', ambient: true }) });
  let s = play([[0, list('a')], [0, started('a', { task_type: 'local_bash' })], [5, list('a', 'b')]]);
  assert.deepEqual(Events.runningJobs(s).map((j) => [j.id, j.startedAt]), [['a', 0], ['b', 5000]]);
  s = play([[9, list('b')]], s);
  assert.deepEqual([Events.runningJobs(s).map((j) => j.id), lines(s)], [['b'], ['Job a · ended after 9s']]);
  // Its own word can still come later, and does not add a second line.
  s = play([[10, task('task_notification', 'a', { status: 'completed', output_file: '', summary: 'x' })]], s);
  assert.deepEqual([s.jobs[0].status, s.items.length], ['done', 1]);
  // An agent that leaves takes everything with it.
  s = reduceThread(s, { type: 'jobs', live: [], gone: true, at: 20000 });
  assert.deepEqual([Events.runningJobs(s).length, lines(s)[1]], [0, '1 command stopped with the chat\'s agent']);
  assert.equal(reduceThread(s, { type: 'jobs', live: [], gone: true, at: 30000 }).items.length, 2);
});

test('an agent that runs again starts over, and late word of its earlier run is dropped', () => {
  let s = play([[0, started('a', { run_id: 'r1' })], [10, task('task_notification', 'a', { run_id: 'r1', status: 'completed', output_file: '', summary: '' })], [20, started('a', { run_id: 'r2' })]]);
  assert.deepEqual([s.jobs.length, s.jobs[0].status, s.jobs[0].startedAt], [1, 'running', 20000]);
  s = play([[21, task('task_notification', 'a', { run_id: 'r1', status: 'failed', output_file: '', summary: '' })]], s);
  assert.equal(s.jobs[0].status, 'running');
});

test('a job that ends while text is being written goes in ahead of it', () => {
  let s = fold([{ type: 'text', text: 'Half a sen' }], play([[0, started('a')]]));
  s = play([[3, task('task_notification', 'a', { status: 'stopped', output_file: '', summary: '' })]], s);
  s = fold([{ type: 'text', text: 'tence.' }, { type: 'block_end' }, { type: 'text_final', text: 'Half a sentence.' }], s);
  assert.deepEqual(lines(s), ['Job a · stopped after 3s', 'Half a sentence.']);
  assert.equal(new Set(s.items.map((it) => it.key)).size, 2);
});

test('endings answered together close one turn', () => {
  const result = (extra) => normalizeClaudeEvent({ type: 'result', subtype: 'success', result: '', ...extra }).map((e) => e.type);
  assert.deepEqual(result({ num_turns: 0, origin: { kind: 'task-notification' } }), []);
  assert.deepEqual(result({ num_turns: 2, origin: { kind: 'task-notification' } }), ['turn_end']);
  assert.deepEqual(result({ num_turns: 0 }), ['turn_end']);
});

test('each kind of call has its own word and mark, and a command that only searches is a search', () => {
  const of = (title, toolKind, input) => { const { word, mark } = Events.callDoing({ kind: 'tool', title, toolKind, input }); return `${word} ${mark}`; };
  const run = (command) => Events.callDoing({ title: 'Bash', toolKind: 'execute', input: { command } }).word;
  assert.deepEqual([of('Read', 'read'), of('Grep', 'read'), of('Edit', 'edit'), of('Task', 'think'), of('mcp__drive__find', 'other'), of('x', 'constructor')],
    ['Reading read', 'Searching search', 'Editing edit', 'Delegating agent', 'Using tools tool', 'Using tools tool']);
  const named = ['Bash execute', 'Write edit', 'WebFetch fetch', 'WebSearch fetch', 'Skill other', 'TodoWrite other'].map((x) => Events.callDoing({ title: x.split(' ')[0], toolKind: x.split(' ')[1] }).mark);
  assert.deepEqual(named, ['run', 'save', 'web', 'websearch', 'skill', 'plan']);
  assert.deepEqual([['agent', 'agent'], ['agent', 'command'], ['command']].map((kinds) => Events.jobsMark(kinds.map((kind) => ({ kind })))), ['agent', 'run', 'run']);
  for (const c of ['grep -rn "a b" src', 'cd /tmp && rg foo | head -5', 'git grep x 2>/dev/null', 'find . -name "*.js"']) assert.equal(run(c), 'Searching', c);
  for (const c of ['npm start', 'find . -name a -delete', 'find . -exec rm {} +', 'grep a f; rm b', 'grep a f && rm b', 'grep -l a | xargs rm', 'grep a f > b', 'rg $(rm b)', 'fd a -x rm', 'grep a\nrm b']) assert.equal(run(c), 'Running', c);
});

test('a chat that makes room says so until it is done, or its reply ends', () => {
  const word = (s) => Events.doing(s).word;
  const status = (value) => normalizeClaudeEvent({ type: 'system', subtype: 'status', status: value });
  let s = fold([{ type: 'turn_start' }, ...status('compacting')]);
  assert.equal(word(s), 'Compacting');
  assert.equal(word(fold(status(null), s)), 'Thinking');
  assert.equal(word(fold([{ type: 'turn_end' }, { type: 'turn_start' }], s)), 'Thinking');
  s = fold([{ type: 'turn_start' }, { type: 'compaction', phase: 'started' }]);
  assert.equal(word(s), 'Compacting');
  assert.equal(word(fold([{ type: 'compaction', phase: 'completed' }], s)), 'Thinking');
});

test('a long list of ended jobs never pushes out one that runs', () => {
  const s = play([[0, started('first')], ...Array.from({ length: 90 }, (_, i) => [[i, started('n' + i)], [i, task('task_notification', 'n' + i, { status: 'completed', output_file: '', summary: '' })]]).flat()]);
  assert.equal(s.jobs.length, 60);
  assert.deepEqual(Events.runningJobs(s).map((j) => j.id), ['first']);
});

test('times and counts read the way a person says them', () => {
  assert.deepEqual([0, 59000, 61000, 3600000, 7384000].map(Events.jobTime), ['0s', '59s', '1m 1s', '1h 0m', '2h 3m']);
  const of = (...kinds) => Events.jobsLabel(kinds.map((kind) => ({ kind })));
  assert.deepEqual([of(), of('command'), of('agent', 'agent', 'command', 'monitor')], ['', '1 command', '2 agents, 1 command and 1 monitor']);
  assert.deepEqual([Events.jobFault('Agent "x" failed: API error 529'), Events.jobFault('Out of memory'), Events.jobFault('')], ['API error 529', 'Out of memory', '']);
});
