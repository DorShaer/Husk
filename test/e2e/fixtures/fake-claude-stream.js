#!/usr/bin/env node
'use strict';

// A stand-in for claude in stream-json chat mode, close enough to the real one
// to exercise Husk's claude chat transport end to end: it prints an init line,
// answers the host's initialize handshake, replies to each user message with
// streamed text and a result, and STAYS ALIVE across turns (and so across a
// renderer reload, which is the whole point of the reload reproduction).

const fs = require('fs');
const args = process.argv.slice(2);
try { if (process.env.CAPTURE) fs.appendFileSync(process.env.CAPTURE, JSON.stringify({ argv: args }) + '\n'); } catch (_) {}

if (args[0] === 'auth' && args[1] === 'status') { process.stdout.write(JSON.stringify({ loggedIn: true, email: 'tester@example.com', subscriptionType: 'max' })); process.exit(0); }
if (args[0] === 'agents') { process.stdout.write('[]'); process.exit(0); }
if (!args.includes('--input-format')) { process.stdout.write('{}'); process.exit(0); }

const sidIdx = args.indexOf('--session-id') >= 0 ? args.indexOf('--session-id') : args.indexOf('--resume');
const sessionId = sidIdx >= 0 ? args[sidIdx + 1] : '00000000-0000-4000-8000-000000000000';
const say = (o) => { try { process.stdout.write(JSON.stringify(o) + '\n'); } catch (_) {} };

say({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-test', slash_commands: ['model', 'help'] });

// Lines a spec appends to this file are said as the CLI's own, as they come.
if (process.env.FAKE_FEED) {
  let said = 0;
  setInterval(() => {
    let text = '';
    try { text = fs.readFileSync(process.env.FAKE_FEED, 'utf8'); } catch (_) { return; }
    const end = text.lastIndexOf('\n') + 1;
    if (end > said) { process.stdout.write(text.slice(said, end)); said = end; }
  }, 40);
}

let buf = '';
let pendingPermission = null;
let model = 'claude-test';
let limitedUntil = 0;
process.stdin.on('data', (d) => {
  buf += d.toString();
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch (_) { continue; }
    if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'initialize') {
      let models;
      try { models = JSON.parse(process.env.FAKE_MODELS || 'null') || undefined; } catch (_) {}
      say({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success', response: { models } } });
      continue;
    }
    // Without a model list it plays an older CLI, which leaves these unanswered.
    if (process.env.FAKE_MODELS && msg.type === 'control_request' && msg.request && ['set_model', 'apply_flag_settings'].includes(msg.request.subtype)) {
      try { if (process.env.CAPTURE) fs.appendFileSync(process.env.CAPTURE, JSON.stringify({ control: msg.request }) + '\n'); } catch (_) {}
      if (msg.request.model) model = msg.request.model;
      say({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success', response: {} } });
      continue;
    }
    if (process.env.FAKE_FEED && msg.type === 'control_request' && msg.request && msg.request.subtype === 'stop_task') {
      const { task_id } = msg.request;
      if (task_id === 'gone') { say({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'error', error: 'No task found with ID: gone' } }); continue; }
      say({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success', response: {} } });
      say({ type: 'system', subtype: 'task_updated', task_id, patch: { status: 'killed', end_time: Date.now() } });
      say({ type: 'system', subtype: 'task_notification', task_id, status: 'stopped', output_file: '', summary: 'Stopped' });
      continue;
    }
    if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'interrupt') {
      say({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success', response: {} } });
      say({ type: 'result', subtype: 'error_during_execution', is_error: false, result: '' });
      continue;
    }
    if (msg.type === 'control_response' && pendingPermission && msg.response?.request_id === pendingPermission) {
      pendingPermission = null;
      say({ type: 'result', subtype: 'success', result: 'Permission answered' });
      continue;
    }
    if (msg.type === 'user') {
      const content = msg.message && msg.message.content;
      const text = typeof content === 'string' ? content : Array.isArray(content) ? (content.find((b) => b.type === 'text') || {}).text || '' : '';
      const pictures = Array.isArray(content) ? content.filter((b) => b.type === 'image').length : 0;
      try { if (process.env.CAPTURE_PROMPTS) fs.appendFileSync(process.env.CAPTURE_PROMPTS, JSON.stringify({ prompt: text, images: pictures }) + '\n'); } catch (_) {}
      // A turn that uses Husk's page tools beside one of its own.
      if (/(^|\n\n)BROWSER_TOOLS$/.test(text)) {
        const call = (id, name, input, output) => {
          say({ type: 'assistant', message: { model, content: [{ type: 'tool_use', id, name, input }] } });
          say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } });
        };
        call('b1', 'ToolSearch', { query: 'select:mcp__husk_browser__open,mcp__husk_browser__look' }, 'loaded');
        call('b2', 'mcp__husk_browser__look', {}, 'Address: http://localhost:9/ and http://localhost:9/two');
        call('b3', 'Bash', { command: 'ls' }, 'a file');
        call('b4', 'mcp__husk_browser__act', { action: 'click', target: 1 }, 'done');
        say({ type: 'assistant', message: { model, content: [{ type: 'text', text: 'Looked at it' }] } });
        say({ type: 'result', subtype: 'success', result: 'Looked at it' });
        continue;
      }
      if (text.startsWith('WAIT_PERMISSION')) {
        pendingPermission = 'request-test';
        say({ type: 'assistant', message: { model: 'claude-test', content: [{ type: 'tool_use', id: 'tool-test', name: 'Edit', input: { file_path: 'example.txt' } }] } });
        say({ type: 'control_request', request_id: pendingPermission, request: { subtype: 'can_use_tool', tool_name: 'Edit', tool_use_id: 'tool-test', input: { file_path: 'example.txt' } } });
        continue;
      }
      // A command that holds the turn open until it is interrupted.
      if (text.startsWith('RUN_TOOL')) {
        say({ type: 'assistant', message: { model, content: [{ type: 'tool_use', id: 'run-' + Date.now(), name: 'Bash', input: { command: 'sleep 600' } }] } });
        continue;
      }
      // A usage limit that resets the given number of seconds from now.
      if (text.startsWith('HIT_LIMIT') && Date.now() >= limitedUntil) limitedUntil = Date.now() + (Number(text.split(' ')[1]) || 5) * 1000;
      if (Date.now() < limitedUntil) {
        say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: Math.ceil(limitedUntil / 1000) } });
        say({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit" });
        continue;
      }
      if (/(^|\n\n)WRITE_FILE /.test(text)) {
        const file = require('path').resolve(text.split('\n\n').pop().split(' ')[1] || 'made.txt');
        fs.mkdirSync(require('path').dirname(file), { recursive: true });
        fs.writeFileSync(file, process.env.FAKE_WRITE || 'made by the agent\n');
        say({ type: 'assistant', message: { model, content: [{ type: 'tool_use', id: 'write-1', name: 'Write', input: { file_path: file, content: 'made by the agent\n' } }] } });
        say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'write-1', content: 'File created' }] } });
        say({ type: 'result', subtype: 'success', result: 'done' });
        continue;
      }
      const said = process.env.FAKE_PLAIN_ECHO ? text.split('\n\n').pop() : text;
      say({ type: 'assistant', message: { model, content: [{ type: 'text', text: `Echo: ${said}` }] } });
      say({ type: 'result', subtype: 'success', result: `Echo: ${text}`, usage: { input_tokens: 5, output_tokens: 5 } });
    }
  }
});
process.stdin.resume();
setInterval(() => {}, 1 << 30);
