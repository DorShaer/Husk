'use strict';

// Turns an agent's on-disk session log into Husk chat events, so resuming a
// past session in Chat view shows the conversation so far instead of an empty
// thread. Agent formats sampled from real session logs:
//   claude   ~/.claude/projects/<cwd-encoded>/<sessionId>.jsonl
//            one JSON object per line; `user` / `assistant` lines carry a
//            message with string or block-array content; many other line
//            types (attachment, api-request*, cost-state, queue-operation,
//            file-history-snapshot, last-prompt) are bookkeeping and skipped
//   copilot  ~/.copilot/session-state/<id>/events.jsonl
//            user.message, assistant.message (content + toolRequests),
//            tool.execution_start / tool.execution_complete,
//            permission.requested / permission.completed, assistant.turn_end,
//            session.model_change
//   codex    ~/.codex/sessions/**/rollout-*.jsonl (also archived_sessions)
//            response_item messages/tool calls plus event_msg turn boundaries
// Output uses the vocabulary in chat-events.js and replays through its
// reducer. Pure: no fs here, the caller reads the file.

const { toolDetail, kindForTool, modelValue } = require('./chat-events');

const MAX_EVENTS = 4000;
const MAX_TEXT = 400000;

const { withoutContext } = require('./brain');
const { labelsIn } = require('./page-marks');

function str(v) { return v === null || v === undefined ? '' : String(v); }

function timestampField(...records) {
  for (const record of records) {
    const raw = record && (record.timestamp || (record.message && record.message.timestamp));
    if (raw === undefined || raw === null || raw === '') continue;
    const value = typeof raw === 'number' ? (raw < 1e11 ? raw * 1000 : raw) : Date.parse(str(raw));
    if (Number.isFinite(value) && value > 0) return { at: value };
  }
  return {};
}

// Synthetic prompts the CLI writes for itself (local command echoes, hook
// output, system reminders, background task notifications) start with a tag
// and are not the user's words.
function isSyntheticPrompt(text) {
  const t = str(text).trimStart();
  return t.startsWith('<local-command') || t.startsWith('<command-') || t.startsWith('<system-reminder') || t.startsWith('<bash-input') || t.startsWith('<bash-stdout') || t.startsWith('<bash-stderr') || t.startsWith('<task-notification');
}

// A `user` line the CLI authored on the user's behalf: a background task
// notification, the summary it writes after compacting the conversation, a
// companion line for an attachment. The fields are the ones claude writes as
// of 2.1.x; the tag check covers logs that predate them.
function isSystemTurn(o, text) {
  if (!o) return false;
  if (o.promptSource === 'system' || o.turnOrigin === 'task_notification' || o.turnCompanion) return true;
  if (o.origin && o.origin.kind === 'task-notification') return true;
  if (o.isCompactSummary || o.isVisibleInTranscriptOnly) return true;
  return isSyntheticPrompt(text);
}

// What the thread shows in place of a system turn: a one-line status for the
// kinds a reader would want to know about, nothing for the rest.
function systemTurnStatus(o, text) {
  const t = str(text).trimStart();
  if (o.isCompactSummary || o.isVisibleInTranscriptOnly) return 'The agent summarized the conversation so far to free up context.';
  if (o.turnOrigin === 'task_notification' || (o.origin && o.origin.kind === 'task-notification') || t.startsWith('<task-notification')) {
    const m = /<summary>([\s\S]*?)<\/summary>/.exec(t);
    const summary = m ? m[1].replace(/\s+/g, ' ').trim() : '';
    return summary ? 'Background task: ' + summary : 'A background task finished.';
  }
  return '';
}

// The user's words, with a label for each thing they pointed at on a page and
// the pictures they sent.
function userEvent(raw, pictures = []) {
  const images = [...labelsIn(raw).map((label) => ({ label })), ...pictures];
  return Object.assign({ type: 'user', text: withoutContext(raw) }, images.length ? { images } : {});
}

// The pictures in a user message's blocks, as claude and codex log them. keepImage
// holds the bytes and returns the id the event carries; without it they are left out.
function picturesIn(content, keepImage) {
  if (typeof keepImage !== 'function' || !Array.isArray(content)) return [];
  const out = [];
  for (const c of content) {
    if (!c) continue;
    let pic = null;
    if (c.type === 'image' && c.source && c.source.type === 'base64') pic = { mimeType: str(c.source.media_type), data: str(c.source.data) };
    else if (c.type === 'input_image') {
      const m = /^data:([^;,]+);base64,/.exec(str(c.image_url));
      if (m) pic = { mimeType: m[1], data: c.image_url.slice(m[0].length) };
    }
    const id = pic && keepImage(pic);
    if (id) out.push({ mimeType: pic.mimeType, id });
  }
  return out;
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c && c.type === 'text' ? str(c.text) : '')).filter(Boolean).join('\n');
}

// Keeps the tail of the conversation within the same bounds the live replay
// log uses, dropping whole events from the front.
function bound(events) {
  let text = 0;
  for (const ev of events) if (ev && ev.text) text += ev.text.length;
  let out = events;
  while (out.length > MAX_EVENTS || (text > MAX_TEXT && out.length > 1)) {
    const dropped = out[0];
    out = out.slice(1);
    if (dropped && dropped.text) text -= dropped.text.length;
  }
  return out;
}

function parseLines(raw) {
  const out = [];
  for (const line of str(raw).split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch (_) { /* a torn last line */ }
  }
  return out;
}

// ─── claude ──────────────────────────────────────────────────────────────────

function claudeTranscriptToEvents(raw, { includeSidechains = false, unbounded = false, keepImage } = {}) {
  const events = [];
  let turnOpen = false;
  let model = null;
  const endTurn = () => { if (turnOpen) { events.push({ type: 'turn_end', stopReason: 'end_turn' }); turnOpen = false; } };
  for (const o of parseLines(raw)) {
    if (!o || typeof o !== 'object') continue;
    if ((!includeSidechains && o.isSidechain) || o.isMeta) continue;
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    const msg = o.message || {};
    const content = msg.content;
    if (o.type === 'user') {
      // The tag check runs on the whole string here and per block below: the
      // CLI attaches a system reminder as its own block beside the user's words.
      if (isSystemTurn(o, typeof content === 'string' ? content : '')) {
        const note = systemTurnStatus(o, typeof content === 'string' ? content : blockText(content));
        if (note) events.push({ type: 'status', text: note });
        continue;
      }
      if (typeof content === 'string') {
        if (!content.trim()) continue;
        endTurn();
        events.push(Object.assign(userEvent(content), timestampField(o)));
        turnOpen = true;
        continue;
      }
      if (!Array.isArray(content)) continue;
      const texts = [];
      for (const c of content) {
        if (!c || c.type !== 'text' || !str(c.text).trim()) continue;
        if (isSyntheticPrompt(c.text)) {
          const note = systemTurnStatus(o, c.text);
          if (note) events.push({ type: 'status', text: note });
          continue;
        }
        texts.push(c);
      }
      const results = content.filter((c) => c && c.type === 'tool_result');
      for (const r of results) {
        events.push(Object.assign({ type: 'tool', id: str(r.tool_use_id), status: r.is_error ? 'error' : 'done', output: blockText(r.content) }, timestampField(o)));
      }
      const pictures = picturesIn(content, keepImage);
      if (texts.length || pictures.length) {
        endTurn();
        events.push(Object.assign(userEvent(texts.map((c) => str(c.text)).join('\n'), pictures), timestampField(o)));
        turnOpen = true;
      }
      continue;
    }
    // assistant
    if (modelValue(msg.model) && msg.model !== model) { model = modelValue(msg.model); events.push({ type: 'session', model }); }
    if (!Array.isArray(content)) continue;
    if (!turnOpen) { events.push({ type: 'turn_start' }); turnOpen = true; }
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && str(b.text).trim()) events.push(Object.assign({ type: 'text_final', text: str(b.text) }, timestampField(o)));
      else if (b.type === 'thinking' && str(b.thinking).trim()) { events.push({ type: 'thought', text: str(b.thinking) }); events.push({ type: 'block_end' }); }
      else if (b.type === 'tool_use') events.push(Object.assign({ type: 'tool', id: str(b.id), title: str(b.name), kind: kindForTool(b.name), status: 'running', detail: toolDetail(b.name, b.input), input: b.input }, timestampField(o)));
    }
  }
  endTurn();
  return unbounded ? events : bound(events);
}

// ─── copilot ─────────────────────────────────────────────────────────────────

function copilotEventsToEvents(raw) {
  const events = [];
  let turnOpen = false;
  const endTurn = () => { if (turnOpen) { events.push({ type: 'turn_end', stopReason: 'end_turn' }); turnOpen = false; } };
  for (const o of parseLines(raw)) {
    if (!o || typeof o !== 'object') continue;
    const d = o.data || {};
    switch (o.type) {
      case 'session.model_change':
        if (d.newModel) events.push({ type: 'session', model: str(d.newModel) });
        break;
      case 'user.message':
        if (!str(d.content).trim()) break;
        endTurn();
        events.push(Object.assign(userEvent(d.content), timestampField(o, d)));
        turnOpen = true;
        break;
      case 'assistant.turn_start':
        if (!turnOpen) { events.push({ type: 'turn_start' }); turnOpen = true; }
        break;
      case 'assistant.message': {
        if (!turnOpen) { events.push({ type: 'turn_start' }); turnOpen = true; }
        if (str(d.content).trim()) events.push(Object.assign({ type: 'text_final', text: str(d.content) }, timestampField(o, d)));
        for (const r of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
          if (!r) continue;
          events.push({ type: 'tool', id: str(r.toolCallId), title: str(r.name), kind: kindForTool(r.name), status: 'running', input: r.arguments, detail: typeof r.arguments === 'string' ? r.arguments.split('\n')[0].slice(0, 160) : toolDetail(r.name, r.arguments) });
        }
        break;
      }
      case 'tool.execution_start':
        events.push({ type: 'tool', id: str(d.toolCallId), title: str(d.toolTitle || d.toolName), kind: kindForTool(d.toolName), status: 'running' });
        break;
      case 'tool.execution_complete': {
        const res = d.result || {};
        events.push({ type: 'tool', id: str(d.toolCallId), status: d.success === false ? 'error' : 'done', output: str(res.content || res.detailedContent || '') });
        break;
      }
      case 'permission.requested': {
        const p = d.permissionRequest || {};
        events.push({
          type: 'permission', requestId: str(d.requestId), toolCallId: p.toolCallId !== undefined ? str(p.toolCallId) : undefined,
          title: str(p.intention || p.kind || 'Permission'), detail: p.fileName ? str(p.fileName) : undefined,
          options: [{ optionId: 'approved', name: 'Approve', kind: 'allow_once' }, { optionId: 'denied', name: 'Deny', kind: 'reject_once' }],
        });
        break;
      }
      case 'permission.completed': {
        const kind = str(d.result && d.result.kind);
        events.push({ type: 'permission_resolved', requestId: str(d.requestId), optionId: kind === 'approved' ? 'approved' : 'denied' });
        break;
      }
      // copilot's turn is one model round trip, several per prompt, so its
      // turn_end is not the end of the reply; the next user message is.
      case 'assistant.turn_end':
      default:
        break;
    }
  }
  endTurn();
  return bound(events);
}

// Codex runs its tools from a script (`text(await tools.exec_command({cmd:...}))`)
// under one call named `exec`. These name the tool the script reaches for and
// the argument a reader recognises it by.
const CODEX_TOOLS = {
  exec_command: { title: 'Shell', kind: 'execute', keys: [/\bcmd\s*:\s*/], field: 'command' },
  write_stdin: { title: 'Shell', kind: 'execute', keys: [/\bchars\s*:\s*/], empty: 'wait for output' },
  view_image: { title: 'View image', kind: 'read', keys: [/\bpath\s*:\s*/], field: 'path' },
  web__run: { title: 'Web search', kind: 'fetch', keys: [/\bq\s*:\s*/, /\bref_id\s*:\s*/] },
};

// The JS string literal that opens at s[i], unescaped; '' when there is none.
function jsStringAt(s, i) {
  const q = s[i];
  if (q !== '`' && q !== '"' && q !== "'") return '';
  let out = '';
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (c === q) break;
    if (c !== '\\') { out += c; continue; }
    const n = str(s[++j]);
    out += n === 'n' ? '\n' : n === 't' ? '\t' : n;
  }
  return out;
}

function oneLine(v) {
  const s = str(v).replace(/\s+/g, ' ').trim();
  return s.length > 160 ? s.slice(0, 157) + '...' : s;
}

function codexScriptTool(script) {
  const call = /\btools\.([A-Za-z_]\w*)\s*\(/.exec(script);
  const spec = call && CODEX_TOOLS[call[1]];
  if (!call) return { title: 'Script', kind: 'execute', detail: oneLine(script), input: script };
  if (!spec) return { title: call[1], kind: 'other', detail: oneLine(script.slice(call.index + call[0].length)), input: script };
  let value = '';
  for (const key of spec.keys) {
    const m = key.exec(script.slice(call.index));
    if (m) { value = jsStringAt(script, call.index + m.index + m[0].length); break; }
  }
  return { title: spec.title, kind: spec.kind, detail: oneLine(value) || spec.empty || '', input: spec.field && value ? { [spec.field]: value } : script };
}

// A script's result is a list of parts: a wall-time header, then what each
// tool printed, either bare or wrapped in a JSON envelope with the exit code.
function codexOutput(output) {
  if (typeof output === 'string') return { output };
  if (!Array.isArray(output)) return { output: JSON.stringify(output || '') };
  const parts = [];
  let failed = false;
  for (const c of output) {
    if (!c) continue;
    if (c.type === 'input_image') { parts.push('[image]'); continue; }
    const text = str(c.text);
    if (/^Script completed\nWall time [\d.]+ seconds\n(?:Output:\n)?$/.test(text)) continue;
    let o = null;
    if (text.startsWith('{')) { try { o = JSON.parse(text); } catch (_) {} }
    if (o && typeof o.output === 'string') {
      if (typeof o.exit_code === 'number' && o.exit_code !== 0) failed = true;
      parts.push(o.output);
    } else parts.push(text);
  }
  return { output: parts.join('\n').trimEnd(), failed };
}

// Codex rollouts include response items and UI events for the same messages.
// Read response items when present so the conversation is not shown twice.
function codexTranscriptToEvents(raw, { keepImage } = {}) {
  const rows = parseLines(raw);
  const hasMessages = rows.some((o) => o.type === 'response_item' && o.payload && o.payload.type === 'message' && ['user', 'assistant'].includes(o.payload.role));
  const events = [];
  let turnOpen = false;
  const endTurn = () => { if (turnOpen) { events.push({ type: 'turn_end', stopReason: 'end_turn' }); turnOpen = false; } };
  const message = (role, text, row, pictures = []) => {
    if ((!text.trim() && !pictures.length) || isSyntheticPrompt(text)) return;
    if (role === 'user') {
      // Codex records its instruction/environment preamble as user messages.
      if (/^\s*<(?:environment_context|permissions instructions|turn_aborted|user_instructions)(?:\s|>)/.test(text) || text.startsWith('# AGENTS.md instructions')) return;
      const said = userEvent(text, pictures);
      if (!said.text.trim() && !pictures.length) return;
      endTurn();
      events.push(Object.assign(said, timestampField(row)));
    } else {
      if (!turnOpen) events.push({ type: 'turn_start' });
      events.push(Object.assign({ type: 'text_final', text }, timestampField(row)));
      events.push({ type: 'block_end' });
    }
    turnOpen = true;
  };
  for (const row of rows) {
    const p = row.payload || {};
    if (row.type === 'response_item') {
      if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
        const text = (Array.isArray(p.content) ? p.content : [])
          .filter((c) => c && ['text', 'input_text', 'output_text'].includes(c.type))
          .map((c) => str(c.text)).join('\n');
        message(p.role, text, row, p.role === 'user' ? picturesIn(p.content, keepImage) : []);
      } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        let input = p.arguments || p.input;
        if (p.name === 'exec' && typeof input === 'string') {
          events.push(Object.assign({ type: 'tool', id: str(p.call_id), status: 'running' }, codexScriptTool(input)));
          continue;
        }
        if (typeof input === 'string') { try { input = JSON.parse(input); } catch (_) {} }
        events.push({ type: 'tool', id: str(p.call_id), title: str(p.name), kind: kindForTool(p.name), status: 'running', input, detail: toolDetail(p.name, input) });
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const { output, failed } = codexOutput(p.output);
        events.push({ type: 'tool', id: str(p.call_id), status: failed ? 'error' : 'done', output });
      }
    } else if (row.type === 'event_msg') {
      if (!hasMessages && p.type === 'user_message') message('user', str(p.message), row);
      if (!hasMessages && p.type === 'agent_message') message('assistant', str(p.message), row);
      if (p.type === 'task_complete' || p.type === 'turn_aborted') endTurn();
    }
  }
  endTurn();
  return bound(events);
}

// transcriptToEvents picks the parser by agent name.
function transcriptToEvents(agent, raw, opts) {
  const a = str(agent).toLowerCase();
  if (a === 'copilot') return copilotEventsToEvents(raw);
  if (a === 'claude') return claudeTranscriptToEvents(raw, opts);
  if (a === 'codex') return codexTranscriptToEvents(raw, opts);
  return [];
}

module.exports = { codexTranscriptToEvents, claudeTranscriptToEvents, copilotEventsToEvents, transcriptToEvents, isSyntheticPrompt, isSystemTurn };
