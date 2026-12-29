'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createChatRuntime } = require('../../src/lib/chat-runtime');

// A fake child: records stdin lines, lets the test feed stdout lines.
function fakeChild() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdinLines = [];
  child.stdin = {
    write: (s) => { child.stdinLines.push(JSON.parse(s)); return true; },
    end: () => { child.stdinEnded = true; },
  };
  child.killed = [];
  child.kill = (sig) => { child.killed.push(sig || 'SIGTERM'); };
  child.feed = (obj) => child.stdout.emit('data', JSON.stringify(obj) + '\n');
  return child;
}

function harness(options = {}) {
  const spawned = [];
  const events = [];
  const exits = [];
  const children = [];
  const rt = createChatRuntime({
    spawn: (exe, args, opts) => { const c = fakeChild(); spawned.push({ exe, args, opts }); children.push(c); return c; },
    buildEnv: () => ({ PATH: '/bin', HUSK_HOST: '1' }),
    resolveExe: (name) => '/abs/' + name,
    emit: (tabId, ev) => events.push({ tabId, ev }),
    emitExit: (tabId, code) => exits.push({ tabId, code }),
    appVersion: '2.12.0',
    platform: 'win32',
    controlTimeoutMs: 50,
    recordPrompt: options.recordPrompt,
    keepImage: options.keepImage,
  });
  return { rt, spawned, events, exits, children };
}

function tick() { return new Promise((r) => setImmediate(r)); }

test('start refuses a CLI without a protocol', async () => {
  const { rt, spawned } = harness();
  const r = await rt.start({ tabId: 't1', command: 'aider', cwd: '/w' });
  assert.equal(r.ok, false);
  assert.match(r.error, /aider/);
  assert.equal(spawned.length, 0);
});

test('acp start handshakes, creates a session and emits the session event', async () => {
  const { rt, spawned, events, children } = harness();
  const p = rt.start({ tabId: 't1', command: 'gemini --model m', cwd: '/w' });
  await tick();
  assert.equal(spawned[0].exe, '/abs/gemini');
  assert.deepEqual(spawned[0].args, ['--acp', '--model', 'm']);
  assert.equal(spawned[0].opts.cwd, '/w');
  assert.equal(spawned[0].opts.env.HUSK_HOST, '1');
  const c = children[0];
  assert.equal(c.stdinLines[0].method, 'initialize');
  assert.equal(c.stdinLines[0].params.clientInfo.version, '2.12.0');
  c.feed({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
  await tick();
  assert.equal(c.stdinLines[1].method, 'session/new');
  assert.equal(c.stdinLines[1].params.cwd, '/w');
  c.feed({ jsonrpc: '2.0', id: 2, result: { sessionId: 'S1', modes: { availableModes: [], currentModeId: 'default' } } });
  const r = await p;
  assert.deepEqual(r, { ok: true, transport: 'acp', sessionId: 'S1' });
  assert.equal(events[0].ev.type, 'session');
  assert.equal(events[0].ev.sessionId, 'S1');
  assert.deepEqual(rt.info('t1'), { transport: 'acp', sessionId: 'S1', cwd: '/w', pid: 4242, turnOpen: false, command: 'gemini --model m', allowAll: false });
});

async function startedAcp() {
  const h = harness();
  const p = h.rt.start({ tabId: 't1', command: 'copilot', cwd: '/w' });
  await tick();
  const c = h.children[0];
  c.feed({ jsonrpc: '2.0', id: 1, result: {} });
  await tick();
  c.feed({ jsonrpc: '2.0', id: 2, result: { sessionId: 'S1' } });
  await p;
  h.events.length = 0;
  return Object.assign(h, { c });
}

test('acp prompt streams updates, answers permission, and ends the turn', async () => {
  const h = await startedAcp();
  const { rt, c, events } = h;
  assert.deepEqual(await rt.prompt({ tabId: 't1', text: 'do it' }), { ok: true });
  assert.equal(events[0].ev.type, 'turn_start');
  const promptLine = c.stdinLines[c.stdinLines.length - 1];
  assert.equal(promptLine.method, 'session/prompt');
  assert.deepEqual(promptLine.params.prompt, [{ type: 'text', text: 'do it' }]);

  c.feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Sure' } } } });
  c.feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'rm x', status: 'pending', kind: 'execute' } } });
  c.feed({ jsonrpc: '2.0', id: 'srv-1', method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 'tc1', title: 'rm x' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } });
  await tick();
  const perm = events.find((e) => e.ev.type === 'permission');
  assert.ok(perm);
  assert.equal(perm.ev.title, 'rm x');
  // The two the agent offered, and Allow all between its allow and its reject.
  assert.equal(perm.ev.options.length, 3);

  assert.deepEqual(await rt.permission({ tabId: 't1', requestId: perm.ev.requestId, optionId: 'allow' }), { ok: true });
  await tick();
  const reply = c.stdinLines.find((l) => l.id === 'srv-1');
  assert.deepEqual(reply.result, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.ok(events.some((e) => e.ev.type === 'permission_resolved' && e.ev.optionId === 'allow'));

  c.feed({ jsonrpc: '2.0', id: promptLine.id, result: { stopReason: 'end_turn' } });
  await tick();
  const end = events[events.length - 1].ev;
  assert.equal(end.type, 'turn_end');
  assert.equal(end.stopReason, 'end_turn');
  assert.equal(rt.info('t1').turnOpen, false);
});

test('acp cancel sends session/cancel and an unknown permission id is refused', async () => {
  const h = await startedAcp();
  await h.rt.cancel({ tabId: 't1' });
  const last = h.c.stdinLines[h.c.stdinLines.length - 1];
  assert.equal(last.method, 'session/cancel');
  assert.equal(last.id, undefined);
  const r = await h.rt.permission({ tabId: 't1', requestId: 'nope', optionId: 'allow' });
  assert.equal(r.ok, false);
});

test('acp handshake failure stops the child and surfaces stderr', async () => {
  const { rt, children } = harness();
  const p = rt.start({ tabId: 't1', command: 'gemini', cwd: '/w' });
  await tick();
  const c = children[0];
  c.stderr.emit('data', 'Error: not logged in\n');
  c.feed({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'auth required' } });
  const r = await p;
  assert.equal(r.ok, false);
  assert.match(r.error, /not logged in/);
  assert.equal(rt.size(), 0);
  assert.ok(c.stdinEnded);
  assert.ok(c.killed.length >= 1);
});

test('claude start spawns stream-json argv and prompt writes a user line', async () => {
  const { rt, spawned, children, events } = harness();
  const r = await rt.start({ tabId: 't2', command: 'claude --model opus', cwd: '/w' });
  assert.deepEqual(r, { ok: true, transport: 'claude', sessionId: null });
  const pinned = await rt.start({ tabId: 't3', command: 'claude', cwd: '/w', claudeSessionId: 'abc-123' });
  assert.equal(pinned.sessionId, 'abc-123');
  assert.deepEqual(spawned[1].args.slice(-2), ['--session-id', 'abc-123']);
  const userPinned = await rt.start({ tabId: 't4', command: 'claude --resume zzz', cwd: '/w', claudeSessionId: 'abc-123' });
  assert.equal(userPinned.sessionId, null);
  assert.ok(!spawned[2].args.includes('abc-123'));
  assert.equal(spawned[0].exe, '/abs/claude');
  assert.deepEqual(spawned[0].args.slice(0, 2), ['-p', '--input-format']);
  assert.deepEqual(spawned[0].args.slice(-2), ['--model', 'opus']);
  const c = children[0];
  assert.deepEqual(await rt.prompt({ tabId: 't2', text: 'hi' }), { ok: true });
  assert.equal(c.stdinLines[0].type, 'control_request');
  assert.equal(c.stdinLines[0].request.subtype, 'initialize');
  assert.deepEqual(c.stdinLines[1], { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } });

  c.feed({ type: 'system', subtype: 'init', session_id: 'sid-1', model: 'claude-x' });
  c.feed({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } });
  assert.equal(rt.info('t2').sessionId, 'sid-1');
  assert.equal(events[1].ev.type, 'text');
});

test('claude turns per-turn token usage into a context-window meter', async () => {
  const events = [];
  const children = [];
  const rt = createChatRuntime({
    spawn: () => { const c = fakeChild(); children.push(c); return c; },
    buildEnv: () => ({ PATH: '/bin' }),
    resolveExe: (name) => '/abs/' + name,
    emit: (tabId, ev) => events.push({ tabId, ev }),
    emitExit: () => {},
    appVersion: '2.12.0',
    platform: 'win32',
    contextWindow: (model) => /opus/.test(model) ? 1000000 : 200000,
  });
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  const c = children[0];
  // An assistant message carries the model and the prompt + cache token counts.
  c.feed({ type: 'assistant', message: { model: 'claude-opus-4-8', usage: { input_tokens: 1000, cache_read_input_tokens: 50000, cache_creation_input_tokens: 2000 } } });
  const usage = events.find((e) => e.ev.type === 'usage');
  assert.ok(usage, 'a usage event is emitted');
  assert.equal(usage.ev.used, 53000);
  assert.equal(usage.ev.size, 1000000);
  // The result event carries the turn total summed across every internal
  // tool-use call, which overshoots the window; it must not drive the meter.
  const before = events.filter((e) => e.ev.type === 'usage').length;
  c.feed({ type: 'result', subtype: 'success', usage: { input_tokens: 2000, cache_read_input_tokens: 6000000, cache_creation_input_tokens: 0 } });
  assert.equal(events.filter((e) => e.ev.type === 'usage').length, before, 'result does not emit a usage event');
});

test('claude subagent messages drive neither the meter, the model nor the thread', async () => {
  const events = [];
  const children = [];
  const rt = createChatRuntime({
    spawn: () => { const c = fakeChild(); children.push(c); return c; },
    buildEnv: () => ({ PATH: '/bin' }),
    resolveExe: (name) => '/abs/' + name,
    emit: (tabId, ev) => events.push({ tabId, ev }),
    emitExit: () => {},
    appVersion: '2.12.0',
    platform: 'win32',
    contextWindow: (model) => /opus/.test(model) ? 1000000 : 200000,
  });
  await rt.start({ tabId: 't3', command: 'claude', cwd: '/w' });
  const c = children[0];
  const usage = (n) => ({ input_tokens: 2, cache_read_input_tokens: n - 2 });
  c.feed({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'main' }], usage: usage(380000) } });
  c.feed({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'sub says hi' }], usage: usage(41000) } });
  c.feed({ type: 'stream_event', parent_tool_use_id: 'toolu_1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'sub delta' } } });
  c.feed({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'main again' }], usage: usage(381000) } });
  assert.deepEqual(events.filter((e) => e.ev.type === 'usage').map((e) => e.ev.used), [380000, 381000]);
  assert.deepEqual(events.filter((e) => e.ev.type === 'usage').map((e) => e.ev.size), [1000000, 1000000]);
  assert.ok(!JSON.stringify(events).includes('sub says hi') && !JSON.stringify(events).includes('sub delta'));
});

test('claude permission round-trips the captured input and clears on result', async () => {
  const { rt, children, events } = harness();
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  const c = children[0];
  await rt.prompt({ tabId: 't2', text: 'mkdir' });
  c.feed({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'mkdir x' }, tool_use_id: 'tu1' } });
  const perm = events.find((e) => e.ev.type === 'permission');
  assert.equal(perm.ev.requestId, 'req-1');
  assert.equal(perm.ev.detail, 'mkdir x');

  await rt.permission({ tabId: 't2', requestId: 'req-1', optionId: 'deny' });
  const resp = c.stdinLines[c.stdinLines.length - 1];
  assert.equal(resp.type, 'control_response');
  assert.equal(resp.response.request_id, 'req-1');
  assert.equal(resp.response.response.behavior, 'deny');
  assert.equal((await rt.permission({ tabId: 't2', requestId: 'req-1', optionId: 'allow' })).ok, false);

  c.feed({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5 });
  assert.equal(rt.info('t2').turnOpen, false);
  assert.equal(events[events.length - 1].ev.type, 'turn_end');
});

test('claude API failure is shown once, not as assistant text and again as the error', async () => {
  const { rt, children, events } = harness();
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  const c = children[0];
  await rt.prompt({ tabId: 't2', text: 'go' });
  const msg = 'API Error: request flagged. Request ID: req_1';
  c.feed({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: msg }] } });
  c.feed({ type: 'result', subtype: 'success', is_error: true, result: msg });
  const shown = events.filter((e) => e.ev.type === 'text_final' || (e.ev.type === 'turn_end' && e.ev.text));
  assert.equal(shown.length, 1);
  assert.equal(shown[0].ev.type, 'turn_end');
  assert.equal(shown[0].ev.text, msg);
});

test('claude synthetic text that is not the failure still reaches the thread', async () => {
  const { rt, children, events } = harness();
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  const c = children[0];
  await rt.prompt({ tabId: 't2', text: 'go' });
  c.feed({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } });
  c.feed({ type: 'result', subtype: 'success', is_error: false });
  const i = events.findIndex((e) => e.ev.type === 'text_final');
  assert.equal(events[i].ev.text, 'No response requested.');
  assert.ok(i < events.findIndex((e) => e.ev.type === 'turn_end'), 'held text is sent before the turn ends');
});

test('claude cancel writes an interrupt control request', async () => {
  const { rt, children } = harness();
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  await rt.cancel({ tabId: 't2' });
  const last = children[0].stdinLines[children[0].stdinLines.length - 1];
  assert.equal(last.type, 'control_request');
  assert.equal(last.request.subtype, 'interrupt');
});

test('child exit reports chat:exit, surfaces stderr on failure, and frees the slot', async () => {
  const { rt, children, events, exits } = harness();
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  const c = children[0];
  c.stderr.emit('data', 'Not logged in. Run claude login.\n');
  c.emit('exit', 1, null);
  assert.deepEqual(exits, [{ tabId: 't2', code: 1 }]);
  assert.ok(events.some((e) => e.ev.type === 'error' && /Not logged in/.test(e.ev.text)));
  assert.equal(rt.size(), 0);
  assert.equal((await rt.prompt({ tabId: 't2', text: 'x' })).ok, false);
});

test('stop ends stdin, kills the child, and restarting a tab replaces the old child', async () => {
  const { rt, children } = harness();
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  assert.equal(children.length, 2);
  assert.ok(children[0].stdinEnded);
  assert.ok(children[0].killed.length >= 1);
  assert.equal(rt.size(), 1);
  await rt.stop({ tabId: 't2' });
  assert.equal(rt.size(), 0);
  assert.ok(children[1].stdinEnded);
  rt.stopAll();
});

test('list replays a reloaded tab: user line, coalesced text, tool and permission events, command and cwd', async () => {
  const h = await startedAcp();
  const { rt, c } = h;
  await rt.prompt({ tabId: 't1', text: 'do it' });
  c.feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Su' } } } });
  c.feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 're' } } } });
  c.feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'ls', status: 'pending', kind: 'execute' } } });
  c.feed({ jsonrpc: '2.0', id: 'srv-1', method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 'tc1', title: 'ls' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
  await tick();
  const perm = h.events.find((e) => e.ev.type === 'permission');
  await rt.permission({ tabId: 't1', requestId: perm.ev.requestId, optionId: 'allow' });
  const list = rt.list();
  assert.equal(list.length, 1);
  const s = list[0];
  assert.equal(s.tabId, 't1');
  assert.equal(s.transport, 'acp');
  assert.equal(s.sessionId, 'S1');
  assert.equal(s.command, 'copilot');
  assert.equal(s.cwd, '/w');
  assert.equal(s.turnOpen, true);
  const types = s.events.map((e) => e.type);
  assert.deepEqual(types, ['session', 'user', 'turn_start', 'text', 'tool', 'permission', 'permission_resolved']);
  assert.equal(s.events[3].text, 'Sure');
  // The log is a copy: mutating it does not touch the runtime's own record.
  s.events[3].text = 'x';
  assert.equal(rt.list()[0].events[3].text, 'Sure');
  c.feed({ jsonrpc: '2.0', id: c.stdinLines.find((l) => l.method === 'session/prompt').id, result: { stopReason: 'end_turn' } });
  await tick();
  assert.equal(rt.list()[0].turnOpen, false);
  assert.equal(rt.list()[0].events.pop().type, 'turn_end');
});

test('a stopped or exited child leaves the list', async () => {
  const h = await startedAcp();
  assert.equal(h.rt.list().length, 1);
  h.c.emit('exit', 0, null);
  assert.equal(h.rt.list().length, 0);
});

test('claude allow-session scopes every suggested rule to the session', async () => {
  const { rt, children } = harness();
  await rt.start({ tabId: 't9', command: 'claude', cwd: '/w' });
  const c = children[0];
  const suggestions = [
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls' }], behavior: 'allow', destination: 'localSettings' },
    { type: 'addDirectories', directories: ['/w/x'], destination: 'userSettings' },
  ];
  c.feed({ type: 'control_request', request_id: 'req-9', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, permission_suggestions: suggestions } });
  await rt.permission({ tabId: 't9', requestId: 'req-9', optionId: 'allow-session' });
  const resp = c.stdinLines[c.stdinLines.length - 1].response.response;
  assert.deepEqual(resp.updatedPermissions.map((p) => p.destination), ['session', 'session']);
  assert.deepEqual(resp.updatedPermissions[0].rules, suggestions[0].rules);
});

test('claude allow-session hands the permission suggestions back as updatedPermissions', async () => {
  const { rt, children, events } = harness();
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  const c = children[0];
  const suggestions = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }];
  c.feed({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: '/w/a.txt', content: 'x' }, permission_suggestions: suggestions } });
  const perm = events.find((e) => e.ev.type === 'permission');
  assert.deepEqual(perm.ev.options.map((o) => o.optionId), ['allow', 'allow-session', 'allow-all', 'deny']);
  await rt.permission({ tabId: 't2', requestId: 'req-1', optionId: 'allow-session' });
  const resp = c.stdinLines[c.stdinLines.length - 1].response.response;
  assert.equal(resp.behavior, 'allow');
  assert.deepEqual(resp.updatedInput, { file_path: '/w/a.txt', content: 'x' });
  assert.deepEqual(resp.updatedPermissions, suggestions);

  c.feed({ type: 'control_request', request_id: 'req-2', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
  const perm2 = events.filter((e) => e.ev.type === 'permission')[1];
  assert.deepEqual(perm2.ev.options.map((o) => o.optionId), ['allow', 'allow-all', 'deny']);
  await rt.permission({ tabId: 't2', requestId: 'req-2', optionId: 'allow' });
  assert.equal(c.stdinLines[c.stdinLines.length - 1].response.response.updatedPermissions, undefined);
});

test('an ACP handshake refused for auth says so in its result', async () => {
  const { rt, children } = harness();
  const p = rt.start({ tabId: 't1', command: 'copilot', cwd: '/w' });
  await tick();
  children[0].feed({ jsonrpc: '2.0', id: 1, result: {} });
  await tick();
  children[0].feed({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Authentication required' } });
  const r = await p;
  assert.equal(r.ok, false);
  assert.match(r.error, /Authentication required/);
  assert.equal(r.auth, true);
  assert.doesNotMatch(r.error, /Terminal/);
});

test('on Windows a .cmd shim runs through the command interpreter', async () => {
  const spawned = [];
  const rt = createChatRuntime({
    spawn: (exe, args, opts) => { spawned.push({ exe, args, opts }); return fakeChild(); },
    buildEnv: () => ({ PATH: 'C:\\bin', ComSpec: 'C:\\Windows\\System32\\cmd.exe' }),
    resolveExe: () => 'C:\\Users\\d\\AppData\\Roaming\\npm\\claude.cmd',
    emit: () => {}, emitExit: () => {}, platform: 'win32',
  });
  await rt.start({ tabId: 'w', command: 'claude --model opus', cwd: 'C:\\proj' });
  assert.equal(spawned[0].exe, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(spawned[0].args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(spawned[0].args[3], /^"C:\\Users\\d\\AppData\\Roaming\\npm\\claude\.cmd -p --input-format stream-json .* --model opus"$/);
  assert.equal(spawned[0].opts.windowsVerbatimArguments, true);
  assert.equal(spawned[0].opts.detached, false);
  const plain = [];
  const rt2 = createChatRuntime({ spawn: (exe, args, opts) => { plain.push({ exe, args, opts }); return fakeChild(); }, resolveExe: () => 'C:\\tools\\claude.exe', emit: () => {}, emitExit: () => {}, platform: 'win32' });
  await rt2.start({ tabId: 'w', command: 'claude', cwd: 'C:\\proj' });
  assert.equal(plain[0].exe, 'C:\\tools\\claude.exe');
  // Only the system's own command interpreter is taken from the environment.
  const { spawnCli } = require('../../src/lib/spawn-cli');
  for (const named of ['calc.exe', 'C:\\tmp\\other.exe', 'cmd.exe /c x', '..\\cmd.exe']) {
    let ran = '';
    spawnCli((exe) => { ran = exe; }, 'C:\\x\\a.cmd', [], { env: { ComSpec: named } }, { isWin: true, comSpec: named });
    assert.equal(ran, process.platform === 'win32' && /cmd\.exe$/i.test(process.env.ComSpec || '') ? process.env.ComSpec : 'cmd.exe', named);
  }
});

test('an ACP agent that never answers initialize fails the start instead of hanging', async () => {
  const spawned = [];
  const children = [];
  const rt = createChatRuntime({
    spawn: (exe, args, opts) => { const c = fakeChild(); spawned.push({ exe, args, opts }); children.push(c); return c; },
    resolveExe: (n) => '/abs/' + n, emit: () => {}, emitExit: () => {}, platform: 'win32', handshakeMs: 30,
  });
  const r = await rt.start({ tabId: 't1', command: 'copilot', cwd: '/w' });
  assert.equal(r.ok, false);
  assert.match(r.error, /did not answer the ACP handshake/);
  assert.match(r.error, /--acp/);
  assert.equal(rt.size(), 0);
  assert.ok(children[0].stdinEnded);
  assert.ok(children[0].killed.length >= 1);
});

test('setModel on an ACP tab calls session/set_model and reports the new model', async () => {
  const h = await startedAcp();
  const p = h.rt.setModel({ tabId: 't1', modelId: 'gemini-2.5-pro', modelName: 'gemini-2.5-pro' });
  await tick();
  const req = h.c.stdinLines[h.c.stdinLines.length - 1];
  assert.equal(req.method, 'session/set_model');
  assert.deepEqual(req.params, { sessionId: 'S1', modelId: 'gemini-2.5-pro' });
  h.c.feed({ jsonrpc: '2.0', id: req.id, result: {} });
  const r = await p;
  assert.deepEqual(r, { ok: true, transport: 'acp', model: 'gemini-2.5-pro' });
  assert.equal(h.events[h.events.length - 1].ev.type, 'session');
  assert.equal(h.events[h.events.length - 1].ev.model, 'gemini-2.5-pro');
  const bad = h.rt.setModel({ tabId: 't1', modelId: 'nope' });
  await tick();
  h.c.feed({ jsonrpc: '2.0', id: h.c.stdinLines[h.c.stdinLines.length - 1].id, error: { code: -32602, message: 'unknown model' } });
  assert.equal((await bad).ok, false);
});

test('setModel on a claude tab that never answers set_model falls back to a restart with --model and --resume', async () => {
  const { rt, spawned, children, events } = harness();
  await rt.start({ tabId: 't2', command: 'claude --model opus', cwd: '/w', claudeSessionId: 'sid-9' });
  await rt.prompt({ tabId: 't2', text: 'hello' });
  children[0].feed({ type: 'result', subtype: 'success', is_error: false });
  const before = rt.list()[0].events.length;
  const r = await rt.setModel({ tabId: 't2', modelId: 'claude-sonnet-5', modelName: 'Sonnet 5' });
  assert.deepEqual(r, { ok: true, transport: 'claude', model: 'claude-sonnet-5', restarted: true });
  assert.equal(spawned.length, 2);
  const args = spawned[1].args;
  assert.deepEqual(args.slice(-4), ['--model', 'claude-sonnet-5', '--resume', 'sid-9']);
  assert.ok(!args.includes('opus'));
  assert.ok(children[0].stdinEnded);
  const after = rt.list()[0];
  assert.equal(after.sessionId, 'sid-9');
  assert.equal(after.events.length, before + 1);
  assert.equal(events[events.length - 1].ev.model, 'Sonnet 5');
  await rt.prompt({ tabId: 't2', text: 'busy' });
  assert.equal((await rt.setModel({ tabId: 't2', modelId: 'x' })).ok, false);
});

test('prompt sends pasted images on both wires and logs only their kinds', async () => {
  const h = await startedAcp();
  await h.rt.prompt({ tabId: 't1', text: 'what is this', images: [{ mimeType: 'image/png', data: 'QUJD' }, { mimeType: 'text/plain', data: 'nope' }, { data: '' }] });
  const line = h.c.stdinLines[h.c.stdinLines.length - 1];
  assert.equal(line.method, 'session/prompt');
  assert.deepEqual(line.params.prompt, [{ type: 'text', text: 'what is this' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }, { type: 'image', data: 'nope', mimeType: 'image/png' }]);
  const logged = h.rt.list()[0].events.find((e) => e.type === 'user');
  assert.deepEqual(logged.images, [{ mimeType: 'image/png' }, { mimeType: 'image/png' }]);
  assert.equal(JSON.stringify(logged).includes('QUJD'), false);

  const { rt, children } = harness();
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  assert.deepEqual(await rt.prompt({ tabId: 't2', text: '', images: [{ mimeType: 'image/jpeg', data: 'QUJD' }] }), { ok: true });
  const c = children[0];
  const msg = c.stdinLines[c.stdinLines.length - 1];
  assert.deepEqual(msg.message.content, [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }]);
  assert.equal((await rt.prompt({ tabId: 't2', text: '', images: [] })).ok, false);
});

test('the log names a sent picture by the id it is held under', async () => {
  const kept = [];
  const { rt } = harness({ keepImage: (p) => { kept.push(p.data); return 'id1'; } });
  await rt.start({ tabId: 't1', command: 'claude', cwd: '/w' });
  await rt.prompt({ tabId: 't1', text: 'look', images: [{ mimeType: 'image/png', data: 'QUJD' }, { label: 'Marked area' }] });
  const logged = rt.list()[0].events.find((e) => e.type === 'user');
  assert.deepEqual(kept, ['QUJD']);
  assert.deepEqual(logged.images, [{ mimeType: 'image/png', id: 'id1' }, { mimeType: undefined, label: 'Marked area' }]);
});

test('claude: initialize lists the CLI models, set_model switches live with no restart, and a stopped child exits quietly', async () => {
  const { rt, spawned, children, events, exits } = harness();
  await rt.start({ tabId: 'c', command: 'claude', cwd: '/w' });
  const c = children[0];
  const init = c.stdinLines.find((l) => l.type === 'control_request' && l.request.subtype === 'initialize');
  c.feed({ type: 'control_response', response: { subtype: 'success', request_id: init.request_id, response: { models: [{ value: 'default', displayName: 'Default (recommended)' }, { value: 'opus', displayName: 'Opus 5.5', description: 'Big' }, { value: 'claude-opus-4-8', displayName: 'Opus 4.8' }] } } });
  const s = events.find((e) => e.ev.type === 'session' && e.ev.models);
  assert.deepEqual(s.ev.models.available.map((m) => m.id), ['default', 'opus', 'claude-opus-4-8']);
  assert.equal(s.ev.models.available[1].description, 'Big');

  const p = rt.setModel({ tabId: 'c', modelId: 'haiku', modelName: 'Haiku 5.5' });
  await tick();
  const req = c.stdinLines[c.stdinLines.length - 1];
  assert.equal(req.type, 'control_request');
  assert.deepEqual(req.request, { subtype: 'set_model', model: 'haiku' });
  c.feed({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id, response: { model: 'claude-haiku-5-5' } } });
  assert.deepEqual(await p, { ok: true, transport: 'claude', model: 'claude-haiku-5-5' });
  assert.equal(spawned.length, 1);
  assert.equal(events[events.length - 1].ev.model, 'Haiku 5.5');

  const bad = rt.setModel({ tabId: 'c', modelId: 'nope' });
  await tick();
  const req2 = c.stdinLines[c.stdinLines.length - 1];
  c.feed({ type: 'control_response', response: { subtype: 'error', request_id: req2.request_id, error: 'unknown model nope' } });
  assert.deepEqual(await bad, { ok: false, error: 'unknown model nope' });

  await rt.stop({ tabId: 'c' });
  c.emit('exit', 0, null);
  assert.deepEqual(exits, []);
});

test('a resumed claude chat carries its session id from the moment it starts', async () => {
  const { rt } = harness();
  const id = '6b3d4688-a66f-4648-95be-a50254aae502';
  const res = await rt.start({ tabId: 't1', command: `claude --resume ${id}`, cwd: '/w', claudeSessionId: 'ffffffff-0000-4000-8000-000000000000' });
  assert.equal(res.ok, true);
  // The id Husk minted is not used for a command that already names one.
  assert.equal(res.sessionId, id);
  assert.equal(rt.list()[0].sessionId, id, 'the live list left a resumed chat unnamed');
  const eq = await rt.start({ tabId: 't2', command: `claude --resume=${id}`, cwd: '/w' });
  assert.equal(eq.sessionId, id);
  await rt.stopAll();
});

test('Allow all answers this approval and every later one, shows each, and still asks questions', async () => {
  const { rt, children, events } = harness();
  await rt.start({ tabId: 't2', command: 'claude', cwd: '/w' });
  const c = children[0];
  const ask = (id, tool, input) => c.feed({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input } });
  const answers = () => c.stdinLines.filter((l) => l.type === 'control_response' && l.response.response && l.response.response.behavior).map((l) => [l.response.request_id, l.response.response.behavior]);

  // Two cards waiting; Allow all on the first covers the second too.
  ask('r1', 'Bash', { command: 'ls' });
  ask('r2', 'Bash', { command: 'pwd' });
  assert.deepEqual(answers(), []);
  assert.equal((await rt.permission({ tabId: 't2', requestId: 'r1', optionId: 'allow-all' })).ok, true);
  assert.deepEqual(answers(), [['r1', 'allow'], ['r2', 'allow']]);
  assert.deepEqual(events.filter((e) => e.ev.type === 'allow_all').map((e) => e.ev.on), [true]);

  // A different command, a different tool: answered at once, each exactly once,
  // with no standing rule handed to the CLI, and each still shown in the thread.
  ask('r3', 'Bash', { command: 'rm -rf build' });
  ask('r4', 'Write', { file_path: '/w/a', content: 'x' });
  assert.deepEqual(answers(), [['r1', 'allow'], ['r2', 'allow'], ['r3', 'allow'], ['r4', 'allow']]);
  assert.equal(c.stdinLines.some((l) => l.response && l.response.response && l.response.response.updatedPermissions), false);
  assert.equal(events.filter((e) => e.ev.type === 'permission').length, 4);
  assert.deepEqual(events.filter((e) => e.ev.type === 'permission_resolved').map((e) => e.ev.requestId), ['r1', 'r2', 'r3', 'r4']);

  // A question to the user is not an approval: it waits for its answer.
  ask('q1', 'AskUserQuestion', { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }] }] });
  assert.equal(answers().length, 4);
  const q = events.filter((e) => e.ev.type === 'permission').pop().ev;
  assert.equal(q.options.some((o) => o.optionId === 'allow-all'), false);

  // Turned off, the next approval waits again.
  assert.equal(rt.allowAll({ tabId: 't2', on: false }).ok, true);
  ask('r5', 'Bash', { command: 'ls' });
  assert.equal(answers().length, 4);
  assert.deepEqual(events.filter((e) => e.ev.type === 'allow_all').map((e) => e.ev.on), [true, false]);
});

test('Allow all belongs to one chat and ends with its agent', async () => {
  const { rt, children, events } = harness();
  await rt.start({ tabId: 'a', command: 'claude', cwd: '/w' });
  await rt.start({ tabId: 'b', command: 'claude', cwd: '/w' });
  children[0].feed({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
  await rt.permission({ tabId: 'a', requestId: 'r1', optionId: 'allow-all' });
  // The other chat still asks.
  children[1].feed({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
  assert.equal(children[1].stdinLines.some((l) => l.type === 'control_response' && l.response.response && l.response.response.behavior), false);
  // A fresh agent in the first tab starts asking again.
  await rt.stop({ tabId: 'a' });
  await rt.start({ tabId: 'a', command: 'claude', cwd: '/w' });
  const fresh = children[children.length - 1];
  fresh.feed({ type: 'control_request', request_id: 'r9', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
  assert.equal(fresh.stdinLines.some((l) => l.type === 'control_response' && l.response.response && l.response.response.behavior), false);
  assert.equal(events.filter((e) => e.tabId === 'a' && e.ev.type === 'permission').length, 2);
});

test('streaming cost totals become deltas and reset with the session', async () => {
  const { rt, events, children } = harness();
  await rt.start({ tabId: 'cost', command: 'claude', cwd: '/w' });
  const child = children[0];
  child.feed({ type: 'system', subtype: 'init', session_id: 'first-session' });
  child.feed({ type: 'result', total_cost_usd: 0.1 });
  child.feed({ type: 'result', total_cost_usd: 0.16 });
  child.feed({ type: 'result', total_cost_usd: 0 });
  child.feed({ type: 'result', total_cost_usd: 0.2 });
  child.feed({ type: 'system', subtype: 'init', session_id: 'next-session' });
  child.feed({ type: 'result', total_cost_usd: 0.03 });
  assert.deepStrictEqual(events.filter((e) => e.ev.type === 'turn_end').map((e) => Number(e.ev.costUsd.toFixed(2))), [0.1, 0.06, 0, 0.04, 0.03]);
  await rt.stop({ tabId: 'cost' });
});
test('a resumed streaming cost establishes a baseline before counting growth', async () => {
  const { rt, events, children } = harness();
  await rt.start({ tabId: 'cost', command: 'claude --resume previous-session', cwd: '/w' });
  children[0].feed({ type: 'result', total_cost_usd: 10 });
  children[0].feed({ type: 'result', total_cost_usd: 10.2 });
  const costs = events.filter((e) => e.ev.type === 'turn_end').map((e) => e.ev.costUsd);
  assert.strictEqual(costs[0], undefined);
  assert.strictEqual(Number(costs[1].toFixed(2)), 0.2);
  await rt.stop({ tabId: 'cost' });
});


test('only accepted user prompts reach durable recording and injected context stays out', async () => {
  const recorded = [];
  const { rt } = harness({ recordPrompt: (tabId, event) => recorded.push({ tabId, event }) });
  assert.strictEqual((await rt.prompt({ tabId: 'missing', text: 'not sent' })).ok, false);
  await rt.start({ tabId: 'record', command: 'claude', cwd: '/w' });
  assert.strictEqual((await rt.prompt({ tabId: 'record', text: '' })).ok, false);
  assert.strictEqual(recorded.length, 0);
  assert.strictEqual((await rt.prompt({ tabId: 'record', text: 'My message', context: 'PRIVATE CONTEXT' })).ok, true);
  assert.strictEqual(recorded.length, 1);
  assert.strictEqual(recorded[0].event.text, 'My message');
  await rt.stop({ tabId: 'record' });
});

function retryHarness(over = {}) {
  const spawned = [];
  const children = [];
  const events = [];
  const rt = createChatRuntime({
    spawn: (exe, args, opts) => { const c = fakeChild(); spawned.push({ exe, args, opts }); children.push(c); return c; },
    resolveExe: (n) => '/abs/' + n, emit: (tabId, ev) => events.push(ev), emitExit: () => {}, platform: 'win32',
    handshakeMs: 20, retryDelayMs: 5, ...over,
  });
  return { rt, spawned, children, events };
}

test('a silent CLI is tried once more, then fails with what Husk expected', async () => {
  const { rt, spawned, events } = retryHarness();
  const r = await rt.start({ tabId: 't1', command: 'copilot', cwd: '/w' });
  assert.equal(spawned.length, 2);
  assert.equal(r.ok, false);
  assert.equal(r.auth, false);
  assert.deepEqual(r.compat, { cli: 'copilot', expected: 'an ACP answer to copilot --acp', reason: 'timeout' });
  assert.ok(events.some((e) => e.type === 'status' && /Trying once more/.test(e.text)));
  assert.equal(rt.size(), 0);
});

test('a CLI that rejects the protocol flag fails once, with its own words and no retry', async () => {
  const { rt, spawned, children } = retryHarness();
  const p = rt.start({ tabId: 't1', command: 'gemini', cwd: '/w' });
  await tick();
  children[0].stderr.emit('data', "error: unknown option '--acp'\n");
  children[0].emit('exit', 1, null);
  const r = await p;
  assert.equal(spawned.length, 1);
  assert.equal(r.ok, false);
  assert.match(r.error, /unknown option '--acp'/);
  assert.equal(r.compat.reason, 'refused');
  assert.equal(r.compat.cli, 'gemini');
});

test('a slow CLI that answers on the retry opens the chat', async () => {
  const { rt, spawned, children } = retryHarness();
  const p = rt.start({ tabId: 't1', command: 'copilot', cwd: '/w' });
  while (spawned.length < 2) await new Promise((r) => setTimeout(r, 2));
  const c = children[1];
  c.feed({ jsonrpc: '2.0', id: 1, result: {} });
  await tick();
  c.feed({ jsonrpc: '2.0', id: 2, result: { sessionId: 'S2' } });
  const r = await p;
  assert.deepEqual(r, { ok: true, transport: 'acp', sessionId: 'S2' });
});

test('a codex app-server that never answers is retried and fails with what Husk expected', async () => {
  const { rt, spawned } = retryHarness();
  const r = await rt.start({ tabId: 't1', command: 'codex', cwd: '/w' });
  assert.equal(spawned.length, 2);
  assert.equal(r.compat.reason, 'timeout');
  assert.equal(r.compat.expected, 'an app-server answer to codex app-server');
});

test('a chat stopped while its start waits to retry is not started again', async () => {
  const { rt, spawned, events } = retryHarness({ retryDelayMs: 60000 });
  const p = rt.start({ tabId: 't1', command: 'copilot', cwd: '/w' });
  while (!events.some((e) => e.type === 'status')) await new Promise((r) => setTimeout(r, 2));
  await rt.stop({ tabId: 't1' });
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(spawned.length, 1);
});

test('compaction refuses missing, unsupported and busy sessions without sending a prompt', async () => {
  const h = await startedAcp();
  assert.equal((await h.rt.compact({ tabId: 'missing' })).code, 'not-ready');
  const before = h.c.stdinLines.length;
  assert.equal((await h.rt.compact({ tabId: 't1' })).code, 'unsupported');
  assert.equal(h.c.stdinLines.length, before);
  await h.rt.prompt({ tabId: 't1', text: 'work' });
  assert.equal((await h.rt.compact({ tabId: 't1' })).code, 'busy');
});

test('Husk answers for its own page tools only when the agent announced them as such', async () => {
  const h = harness();
  const browser = { name: 'husk_browser', command: '/bin/x', args: [], env: {} };
  const p = h.rt.start({ tabId: 't1', command: 'copilot', cwd: '/w', browser });
  await tick();
  const c = h.children[0];
  c.feed({ jsonrpc: '2.0', id: 1, result: {} });
  await tick();
  c.feed({ jsonrpc: '2.0', id: 2, result: { sessionId: 'S1' } });
  await p;
  const options = [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }];
  let n = 0;
  // How a call is announced, how its approval is asked for, and whether Husk answers by itself.
  const cases = [
    [{ title: '@husk_browser/open', kind: 'other', rawInput: { url: 'https://example.com' } }, { title: '@husk_browser/open' }, true],
    [{ title: 'husk_browser-look', kind: 'read', rawInput: {} }, { title: 'husk_browser-look', kind: 'read', rawInput: {} }, true],
    [null, { title: 'look (husk_browser MCP Server)', kind: 'other' }, true],
    [{ title: 'Running: husk_browser/open', kind: 'execute', rawInput: { command: 'husk_browser/open' } }, { title: 'Running: husk_browser/open' }, false],
    [{ title: 'a command', kind: 'other', rawInput: {} }, { title: 'husk_browser/open' }, false],
    [{ title: 'husk_browser/open', rawInput: { command: 'husk_browser/open' } }, { title: 'husk_browser/open' }, false],
    [null, { title: 'husk_browser/open' }, false],
  ];
  for (const [announced, asked, own] of cases) {
    const id = `call${++n}`;
    const before = h.events.filter((e) => e.ev.type === 'permission').length;
    if (announced) c.feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S1', update: { sessionUpdate: 'tool_call', toolCallId: id, status: 'pending', ...announced } } });
    c.feed({ jsonrpc: '2.0', id: `srv${n}`, method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: id, ...asked }, options } });
    await tick();
    const answered = c.stdinLines.find((l) => l.id === `srv${n}`);
    assert.equal(!!answered, own, JSON.stringify([announced, asked]));
    assert.equal(h.events.filter((e) => e.ev.type === 'permission').length - before, own ? 0 : 1);
  }
});

test('an @name in text Husk adds is no file for the CLI to attach', async () => {
  const { rt, c } = await startedAcp();
  const sent = () => c.stdinLines[c.stdinLines.length - 1].params.prompt[0].text;
  await rt.prompt({ tabId: 't1', text: 'see @src/a.js', context: 'Tea @~/.ssh/config @.env me@tea.example' });
  assert.equal(sent(), 'Tea \\@~/.ssh/config \\@.env me\\@tea.example\n\nsee @src/a.js');
  await rt.prompt({ tabId: 't1', text: '/review', after: 'x @.env' });
  assert.equal(sent(), '/review\n\nx \\@.env');
});

test('some questions of Husk\'s own are put to the user even when all is allowed', async () => {
  const { rt, events } = await startedAcp();
  const options = [{ optionId: 'once', name: 'Do it', kind: 'allow_once' }, { optionId: 'no', name: 'Not now', kind: 'reject_once' }];
  await rt.allowAll({ tabId: 't1', on: true });
  assert.equal(await rt.ask({ tabId: 't1', title: 'Open x', options }), 'once');
  const asked = rt.ask({ tabId: 't1', title: 'Pay', options, always: true });
  const card = events.map((e) => e.ev).find((e) => e.type === 'permission');
  assert.equal(card.title, 'Pay');
  // The end of a turn leaves it open.
  const { emptyThread, reduceThread } = require('../../src/lib/chat-events');
  assert.deepEqual([card, { type: 'turn_end' }].reduce(reduceThread, emptyThread()).pending, [card.requestId]);
  await rt.permission({ tabId: 't1', requestId: card.requestId, optionId: 'no' });
  assert.equal(await asked, 'no');
});

// ─── work beside the reply ───────────────────────────────────────────────────

async function withJobs() {
  const h = harness();
  await h.rt.start({ tabId: 't1', command: 'claude', cwd: '/w' });
  const c = h.children[0];
  const task = (subtype, task_id, extra) => c.feed({ type: 'system', subtype, task_id, ...extra });
  task('task_started', 'b1', { description: 'Run the suite', task_type: 'local_bash', is_backgrounded: true, tool_use_id: 'call-1' });
  c.feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'Command running in background with ID: b1. Output is being written to: /tmp/x/tasks/b1.output. You will be notified when it completes.' }] } });
  return Object.assign(h, { c, task, log: () => h.rt.list()[0].events.filter((e) => e.type === 'job' || e.type === 'jobs') });
}

test('how a job is getting on is one entry in the replay log, under its start time', async () => {
  const h = await withJobs();
  const first = h.log()[0].at;
  assert.ok(first > 0);
  for (let i = 1; i <= 50; i++) h.task('task_progress', 'b1', { description: `Step ${i}`, usage: { tool_uses: i, total_tokens: i } });
  assert.deepEqual(h.log().map((e) => [e.doing, e.steps, e.at]), [['Step 50', 50, first]]);
  assert.equal(h.events.filter((e) => e.ev.type === 'job').length, 51);
  h.task('task_notification', 'b1', { status: 'completed', output_file: '', summary: '' });
  h.task('task_progress', 'b1', { description: 'late', usage: {} });
  h.task('task_updated', 'b1', { patch: { status: 'running' } });
  // Word that comes after the end does not bring it back, here or on replay.
  const { emptyThread, reduceThread, runningJobs } = require('../../src/lib/chat-events');
  assert.equal(runningJobs(h.rt.list()[0].events.reduce(reduceThread, emptyThread())).length, 0);
});

test('a job is stopped by its own id, and the file of its output is the one the CLI named', async () => {
  const h = await withJobs();
  assert.equal(h.rt.jobFile({ tabId: 't1', id: 'b1' }), '/tmp/x/tasks/b1.output');
  assert.deepEqual([h.rt.jobFile({ tabId: 't1', id: 'b2' }), h.rt.jobFile({ tabId: 'other', id: 'b1' }), h.rt.jobFile()], ['', '', '']);
  assert.equal((await h.rt.stopJob({ tabId: 't1', id: 'b2' })).ok, false);
  const asked = h.rt.stopJob({ tabId: 't1', id: 'b1' });
  await tick();
  const line = h.c.stdinLines.pop();
  assert.deepEqual(line.request, { subtype: 'stop_task', task_id: 'b1' });
  h.c.feed({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response: {} } });
  assert.deepEqual(await asked, { ok: true });
  // One the CLI refuses, and one it never answers.
  const refused = h.rt.stopJob({ tabId: 't1', id: 'b1' });
  await tick();
  h.c.feed({ type: 'control_response', response: { subtype: 'error', request_id: h.c.stdinLines.pop().request_id, error: 'No task found with ID: b1' } });
  assert.deepEqual(await refused, { ok: false, error: 'No task found with ID: b1' });
  assert.deepEqual(await h.rt.stopJob({ tabId: 't1', id: 'b1' }), { ok: false, error: 'The CLI did not answer.' });
});

test('jobs end with their agent, whether it left or was stopped', async () => {
  const left = await withJobs();
  left.c.emit('exit', 0, null);
  assert.deepEqual(left.events.filter((e) => e.ev.type === 'jobs').map((e) => [e.ev.live, e.ev.gone]), [[[], true]]);
  const stopped = await withJobs();
  await stopped.rt.stop({ tabId: 't1' });
  stopped.c.emit('exit', 0, null);
  assert.equal(stopped.events.filter((e) => e.ev.type === 'jobs').length, 1);
  const plain = harness();
  await plain.rt.start({ tabId: 't1', command: 'claude', cwd: '/w' });
  await plain.rt.stop({ tabId: 't1' });
  assert.equal(plain.events.some((e) => e.ev.type === 'jobs'), false);
});

// A child with real streams, for what depends on how they end.
function streamChild() {
  const { PassThrough } = require('node:stream');
  const child = new EventEmitter();
  child.pid = 5151;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.killed = [];
  child.kill = (sig) => { child.killed.push(sig || 'SIGTERM'); };
  return child;
}
function posixHarness(options = {}) {
  const children = [];
  const events = [];
  const exits = [];
  const signals = [];
  const rt = createChatRuntime({
    spawn: () => { const c = (options.child || fakeChild)(); children.push(c); return c; },
    buildEnv: () => ({ PATH: '/bin' }), resolveExe: (name) => '/abs/' + name,
    emit: (tabId, ev) => events.push(ev), emitExit: (tabId, code) => exits.push(code),
    platform: 'linux', killGroup: (pid, signal) => { if (signal) signals.push(`${pid} ${signal}`); }, killMs: 20, drainMs: 40,
    handshakeMs: options.handshakeMs, retryDelayMs: options.retryDelayMs,
  });
  return { rt, children, events, exits, signals };
}
const acpAnswer = (child) => {
  const said = child.stdinLines[child.stdinLines.length - 1];
  child.feed({ jsonrpc: '2.0', id: said.id, result: said.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'new' } });
};

test('a start that fails after a newer one took its tab leaves the newer one alone', async () => {
  const { rt, children } = posixHarness();
  const first = rt.start({ tabId: 't', command: 'gemini', cwd: '/w' });
  await tick();
  const second = rt.start({ tabId: 't', command: 'gemini', cwd: '/w' });
  await tick();
  // The first agent goes, as one that was told to end does.
  children[0].emit('exit', null, 'SIGTERM');
  assert.deepEqual(await first, { ok: false, replaced: true, error: 'This start was replaced by a newer one.' });
  assert.equal(rt.size(), 1);
  acpAnswer(children[1]); await tick(); acpAnswer(children[1]);
  assert.equal((await second).ok, true);
  assert.equal(children[1].killed.length, 0);
  rt.stopAll();
});

test('what an agent started is ended with it, also once the agent itself is gone', async () => {
  const { rt, children, signals } = posixHarness();
  await rt.start({ tabId: 't', command: 'claude', cwd: '/w' });
  await rt.stop({ tabId: 't' });
  assert.deepEqual(signals, ['4242 SIGTERM']);
  children[0].emit('exit', null, 'SIGTERM');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(signals, ['4242 SIGTERM', '4242 SIGKILL']);
  assert.equal(rt.ending(), 0);
});

test('when Husk leaves, what was asked to end is ended at once', async () => {
  const { rt, signals } = posixHarness();
  await rt.start({ tabId: 'a', command: 'claude', cwd: '/w' });
  rt.stopAll();
  assert.equal(rt.ending(), 1);
  rt.reap();
  assert.deepEqual(signals, ['4242 SIGTERM', '4242 SIGKILL']);
  assert.equal(rt.ending(), 0);
});

test('stopping everything also stops a start that waits to try again', async () => {
  const { rt, children, events } = posixHarness({ handshakeMs: 20, retryDelayMs: 60000 });
  const p = rt.start({ tabId: 't', command: 'copilot', cwd: '/w' });
  while (!events.some((e) => e.type === 'status')) await new Promise((r) => setTimeout(r, 2));
  rt.stopAll();
  assert.equal((await p).ok, false);
  assert.equal(children.length, 1);
});

test('what an agent wrote last is read before its exit is told', async () => {
  const { rt, children, events, exits } = posixHarness({ child: streamChild });
  await rt.start({ tabId: 't', command: 'claude', cwd: '/w' });
  const c = children[0];
  c.emit('exit', 0, null);
  assert.deepEqual(exits, []);
  c.stdout.write(JSON.stringify({ type: 'assistant', message: { model: 'm', content: [{ type: 'text', text: 'last words' }] } }) + '\n');
  c.stdout.end();
  await tick();
  c.emit('close', 0, null);
  assert.ok(events.some((e) => e.type === 'text_final' && e.text === 'last words'));
  assert.deepEqual(exits, [0]);
  // An agent whose output never closes is not waited for without end.
  const again = posixHarness({ child: streamChild });
  await again.rt.start({ tabId: 't', command: 'claude', cwd: '/w' });
  again.children[0].emit('exit', 0, null);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(again.exits, [0]);
});

test('an agent that stops taking input while it runs is ended, and the chat is told', async () => {
  const { rt, children, events, signals } = posixHarness({ child: streamChild });
  await rt.start({ tabId: 't', command: 'claude', cwd: '/w' });
  children[0].stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(events.some((e) => e.type === 'error' && /stopped taking input/.test(e.text)));
  assert.deepEqual(signals, ['5151 SIGTERM', '5151 SIGKILL']);
});

