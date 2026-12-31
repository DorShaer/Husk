'use strict';

// Wrapped: this file is also loaded as a classic renderer script, where every
// top-level name would land in the page's shared scope.
(function () {

// Husk's chat event model. Agent protocols (ACP, claude stream-json and Codex
// app-server) are normalized into one small vocabulary so the renderer never knows which CLI
// it is talking to. Everything here is pure: normalizers take one wire
// message and return an array of chat events; reduceThread folds events into
// an immutable thread state the renderer paints.
//
// Chat events:
//   { type: 'session', sessionId, model?, effort?, modes?, commands?, models? { current, available: [{ id, name, resolved?, efforts? }] } }
//   { type: 'turn_start' }
//   { type: 'user', text, images? [{ mimeType?, data?, id?, label?, thumb? }], at? }  the user's prompt (renderer-side)
//   { type: 'text', text, at? }                  append to the open assistant text
//   { type: 'text_final', text, at? }            replace the open text (claude full message)
//   { type: 'block_end' }                        close the open text/thought block
//   { type: 'thought', text }                    append to the open thought block
//   { type: 'tool', id, title?, kind?, status?, detail?, input?, output?, diffs?, locations? }
//   { type: 'permission', requestId, toolCallId?, title, detail?, input?, options: [{ optionId, name, kind }], site? { name, url } }   site: Husk's own question about a page
//   { type: 'permission_resolved', requestId, optionId }
//   { type: 'allow_all', on }                    every approval is being answered for the user
//   { type: 'plan', entries: [{ content, status, priority }] }
//   { type: 'commands', commands: [{ name, description }] }
//   { type: 'title', title }                     agent-chosen session title
//   { type: 'usage', used, size, total? }        context window tokens used / size; total is the session's running token count
//   { type: 'billing', plan }                    'subscription' when the CLI reports plan windows
//   { type: 'limit', rejected, window?, resetsAt?, windows: [{ window, pct, resetsAt, warning }] }   plan windows the CLI reports
//   { type: 'mode', modeId }
//   { type: 'turn_end', stopReason, isError?, durationMs?, costUsd?, usage? }
//   { type: 'status', text }
//   { type: 'truncate', key }                   drop the item with this key and everything after it
//   { type: 'expire', text? }                   open approvals expire and running tools stop (the agent is gone)
//   { type: 'error', text }
//   { type: 'changes', files: [{ path, status, adds, dels }], adds, dels }   working-tree files that moved during the turn
//   { type: 'pr', number, title, url, checks: { total, failed, pending, state } }   the branch's pull request
//   { type: 'job', id, run?, start?, status?, title?, kind?, background?, doing?, steps?, tokens?, note?, at? }
//       work that runs beside the reply. start opens a run of it; every later event carries only what changed.
//       kind: agent | command | workflow | monitor | tool | task; status: running | done | error | stopped
//   { type: 'jobs', live: [{ id, run?, title, kind }], gone?, at? }   all that runs in the background now; gone: the agent has left
//
// Thread state:
//   { items: [], turnOpen: bool, sessionId, model, commands, modes, pending: [requestId], jobs: [] }
// Item kinds: user | text | thought | tool | permission | plan | meta

const TOOL_STATUS = { pending: 'running', in_progress: 'running', completed: 'done', failed: 'error' };

function str(v) { return v === null || v === undefined ? '' : String(v); }
function modelValue(value) {
  const model = typeof value === 'string' ? value.trim() : '';
  return model && !/^<.*>$/.test(model) ? model : '';
}

// ─── ACP ─────────────────────────────────────────────────────────────────────

// acpContentText flattens an ACP tool content list into display text and a
// list of diffs. Content entries are { type: 'content', content: {type,text} }
// | { type: 'diff', path, oldText, newText } | { type: 'terminal', terminalId }.
function acpContentText(list) {
  const out = { text: '', diffs: [] };
  if (!Array.isArray(list)) return out;
  const parts = [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'content' && c.content && c.content.type === 'text') parts.push(str(c.content.text));
    else if (c.type === 'diff') out.diffs.push({ path: str(c.path), oldText: c.oldText === null || c.oldText === undefined ? null : str(c.oldText), newText: str(c.newText) });
    else if (c.type === 'terminal') parts.push(`[terminal ${str(c.terminalId)}]`);
  }
  out.text = parts.join('\n');
  return out;
}

// normalizeAcpUpdate maps one session/update payload (the `update` object)
// to chat events. Verified against gemini --acp 0.60.0 output.
function normalizeAcpUpdate(update) {
  if (!update || typeof update !== 'object') return [];
  const kind = update.sessionUpdate;
  switch (kind) {
    case 'agent_message_chunk': {
      const c = update.content;
      if (c && c.type === 'text') return [{ type: 'text', text: str(c.text) }];
      if (c && c.type === 'image') return [{ type: 'text', text: '[image]' }];
      return [];
    }
    case 'agent_thought_chunk': {
      const c = update.content;
      if (c && c.type === 'text') return [{ type: 'thought', text: str(c.text) }];
      return [];
    }
    case 'tool_call':
    case 'tool_call_update': {
      const ev = { type: 'tool', id: str(update.toolCallId) };
      if (update.title !== undefined) ev.title = str(update.title);
      if (update.kind !== undefined) ev.kind = str(update.kind);
      if (update.status !== undefined) ev.status = TOOL_STATUS[update.status] || 'running';
      else if (kind === 'tool_call') ev.status = 'running';
      if (update.rawInput !== undefined) ev.input = update.rawInput;
      if (update.rawOutput !== undefined) ev.output = typeof update.rawOutput === 'string' ? update.rawOutput : JSON.stringify(update.rawOutput, null, 2);
      if (Array.isArray(update.content) && update.content.length) {
        const flat = acpContentText(update.content);
        if (flat.text) ev.output = flat.text;
        if (flat.diffs.length) ev.diffs = flat.diffs;
      }
      if (Array.isArray(update.locations) && update.locations.length) {
        ev.locations = update.locations.map((l) => str(l && l.path)).filter(Boolean);
        if (!ev.detail) ev.detail = ev.locations[0];
      }
      return [ev];
    }
    case 'plan':
      return [{ type: 'plan', entries: (Array.isArray(update.entries) ? update.entries : []).map((e) => ({ content: str(e && e.content), status: str(e && e.status), priority: str(e && e.priority) })) }];
    case 'available_commands_update':
      return [{ type: 'commands', commands: (Array.isArray(update.availableCommands) ? update.availableCommands : []).map((c) => ({ name: str(c && c.name), description: str(c && c.description) })) }];
    case 'current_mode_update':
      return [{ type: 'mode', modeId: str(update.currentModeId) }];
    // copilot names the session after the first prompt and reports context use.
    case 'session_info_update':
      return update.title ? [{ type: 'title', title: str(update.title) }] : [];
    case 'usage_update': {
      const used = Number(update.used);
      const size = Number(update.size);
      return isFinite(used) && isFinite(size) && size > 0 ? [{ type: 'usage', used, size }] : [];
    }
    case 'user_message_chunk':
    case 'config_option_update':
      return [];
    default:
      return [];
  }
}

// normalizeAcpPermission maps a session/request_permission params object to
// a permission event. The caller supplies requestId (the JSON-RPC id).
function normalizeAcpPermission(requestId, params) {
  const p = params || {};
  const tc = p.toolCall || {};
  const flat = acpContentText(tc.content);
  return {
    type: 'permission',
    requestId: str(requestId),
    toolCallId: tc.toolCallId !== undefined ? str(tc.toolCallId) : undefined,
    title: str(tc.title) || 'Tool call',
    detail: flat.text || undefined,
    input: tc.rawInput,
    options: (Array.isArray(p.options) ? p.options : []).map((o) => ({ optionId: str(o && o.optionId), name: str(o && o.name), kind: str(o && o.kind) })),
  };
}

// normalizeAcpSession maps a session/new result to the session event.
function normalizeAcpSession(result) {
  const r = result || {};
  const modes = r.modes || {};
  const models = r.models || {};
  const current = Array.isArray(models.availableModels) ? models.availableModels.find((m) => m && m.modelId === models.currentModelId) : null;
  return {
    type: 'session',
    sessionId: str(r.sessionId),
    model: current ? str(current.name || current.modelId) : (models.currentModelId ? str(models.currentModelId) : undefined),
    models: Array.isArray(models.availableModels) && models.availableModels.length
      ? { current: str(models.currentModelId), available: dedupeModels(models.availableModels) }
      : undefined,
    modes: Array.isArray(modes.availableModes) ? { current: str(modes.currentModeId), available: modes.availableModes.map((m) => ({ id: str(m.id), name: str(m.name), description: str(m.description) })) } : undefined,
  };
}

// copilot lists 'auto' twice; one row per id, first name wins.
function dedupeModels(list) {
  const seen = new Set();
  const out = [];
  for (const m of list) {
    if (!m || !m.modelId || seen.has(String(m.modelId))) continue;
    seen.add(String(m.modelId));
    out.push({ id: str(m.modelId), name: str(m.name || m.modelId), description: m.description ? str(m.description) : undefined });
  }
  return out;
}

// ─── claude stream-json ──────────────────────────────────────────────────────

// toolDetail picks the one-line summary Husk shows on a collapsed tool card.
function toolDetail(name, input) {
  const inp = input && typeof input === 'object' ? input : {};
  const v = inp.command || inp.file_path || inp.path || inp.pattern || inp.url || inp.query || inp.description || inp.prompt || '';
  const s = str(v).replace(/\s+/g, ' ').trim();
  return s.length > 160 ? s.slice(0, 157) + '...' : s;
}

function blockContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c && c.type === 'text' ? str(c.text) : '')).filter(Boolean).join('\n');
}

// normalizeClaudeEvent maps one stream-json line to chat events.
function normalizeClaudeEvent(ev) {
  if (!ev || typeof ev !== 'object') return [];
  switch (ev.type) {
    case 'system': {
      if (ev.subtype === 'init') {
        return [{
          type: 'session',
          sessionId: str(ev.session_id),
          model: ev.model ? str(ev.model) : undefined,
          commands: Array.isArray(ev.slash_commands) ? ev.slash_commands.map((n) => ({ name: str(n), description: '' })) : undefined,
        }];
      }
      if (ev.subtype === 'status') return [{ type: 'compacting', on: ev.status === 'compacting' }];
      if (ev.subtype === 'informational' && ev.content) return [{ type: 'status', text: str(ev.content) }];
      return normalizeClaudeJob(ev);
    }
    case 'stream_event': {
      const e = ev.event || {};
      if (e.type === 'message_start') return [{ type: 'turn_start' }];
      if (e.type === 'content_block_start') return [{ type: 'block_end' }];
      if (e.type === 'content_block_delta') {
        const d = e.delta || {};
        if (d.type === 'text_delta' && d.text) return [{ type: 'text', text: str(d.text) }];
        if (d.type === 'thinking_delta' && d.thinking) return [{ type: 'thought', text: str(d.thinking) }];
        return [];
      }
      if (e.type === 'content_block_stop') return [{ type: 'block_end' }];
      return [];
    }
    case 'assistant': {
      const content = ev.message && Array.isArray(ev.message.content) ? ev.message.content : [];
      const out = [];
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && str(b.text).trim()) out.push({ type: 'text_final', text: str(b.text) });
        else if (b.type === 'tool_use') {
          out.push({ type: 'tool', id: str(b.id), title: str(b.name), kind: kindForTool(b.name), status: 'running', detail: toolDetail(b.name, b.input), input: b.input });
        }
      }
      return out;
    }
    case 'user': {
      const content = ev.message && Array.isArray(ev.message.content) ? ev.message.content : [];
      const out = [];
      for (const b of content) {
        if (b && b.type === 'tool_result') {
          out.push({ type: 'tool', id: str(b.tool_use_id), status: b.is_error ? 'error' : 'done', output: blockContentText(b.content) });
        }
      }
      return out;
    }
    case 'control_request': {
      const r = ev.request || {};
      if (r.subtype !== 'can_use_tool') return [];
      const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }];
      // claude attaches the permission rules it would offer in its own TUI
      // ("always allow this command", "accept edits for the session"). The
      // allow-session answer hands those back as updatedPermissions.
      if (Array.isArray(r.permission_suggestions) && r.permission_suggestions.length) {
        options.push({ optionId: 'allow-session', name: 'Allow for session', kind: 'allow_always' });
      }
      options.push({ optionId: 'deny', name: 'Deny', kind: 'reject_once' });
      return [{
        type: 'permission',
        requestId: str(ev.request_id),
        toolCallId: r.tool_use_id !== undefined ? str(r.tool_use_id) : undefined,
        title: str(r.display_name || r.tool_name) || 'Tool call',
        detail: toolDetail(r.tool_name, r.input) || (r.description ? str(r.description) : undefined),
        input: r.input,
        options,
      }];
    }
    // Only subscription accounts get plan windows; an API-key account never
    // sees this event. It is the one reliable billing signal the CLI gives.
    case 'rate_limit_event': {
      const info = ev.rate_limit_info || {};
      const kind = str(info.rateLimitType);
      const out = kind === 'five_hour' || kind === 'seven_day' || info.unifiedWindows ? [{ type: 'billing', plan: 'subscription' }] : [];
      const limit = parseRateLimitInfo(info);
      if (limit) out.push(limit);
      return out;
    }
    case 'result':
      // Several endings answered in one reply still give a result each; only the
      // last one closes a turn.
      if (ev.num_turns === 0 && !ev.is_error && ev.origin && ev.origin.kind === 'task-notification') return [];
      return [{
        type: 'turn_end',
        stopReason: ev.is_error ? 'error' : str(ev.stop_reason || ev.subtype || 'end_turn'),
        isError: !!ev.is_error,
        durationMs: typeof ev.duration_ms === 'number' ? ev.duration_ms : undefined,
        costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
        usage: ev.usage || undefined,
        text: ev.is_error && ev.result ? str(ev.result) : undefined,
      }];
    default:
      return [];
  }
}

// What claude runs beside its replies, by its own names for it.
const JOB_KIND = { local_agent: 'agent', in_process_teammate: 'agent', remote_agent: 'agent', local_bash: 'command', local_workflow: 'workflow', monitor_mcp: 'monitor', monitor_ws: 'monitor', mcp_task: 'tool' };
const JOB_STATUS = { pending: 'running', running: 'running', paused: 'running', completed: 'done', failed: 'error', killed: 'stopped', stopped: 'stopped' };
const oneLine = (v, max) => { const s = str(v).replace(/\s+/g, ' ').trim(); return s.length > max ? s.slice(0, max - 1) + '…' : s; };

function normalizeClaudeJob(ev) {
  if (ev.subtype === 'background_tasks_changed') {
    const live = (Array.isArray(ev.tasks) ? ev.tasks : []).filter((t) => t && t.task_id && !t.ambient);
    return [{ type: 'jobs', live: live.map((t) => ({ id: str(t.task_id), run: str(t.run_id), title: oneLine(t.description, 200), kind: JOB_KIND[t.task_type] || 'task' })) }];
  }
  // The CLI's own housekeeping is nobody's work.
  if (!ev.task_id || ev.ambient || ev.skip_transcript) return [];
  const job = { type: 'job', id: str(ev.task_id) };
  if (ev.run_id) job.run = str(ev.run_id);
  const used = ev.usage && typeof ev.usage === 'object' ? ev.usage : {};
  if (used.tool_uses > 0) job.steps = Number(used.tool_uses);
  if (used.total_tokens > 0) job.tokens = Number(used.total_tokens);
  switch (ev.subtype) {
    case 'task_started':
      return [Object.assign(job, {
        start: true, status: 'running', title: oneLine(ev.description, 200), kind: JOB_KIND[ev.task_type] || 'task',
        // An older CLI says nothing of where a command runs; the live list tells then.
        background: ev.is_backgrounded === undefined ? ev.task_type !== 'local_bash' : !!ev.is_backgrounded,
        ...(ev.tool_use_id ? { toolId: str(ev.tool_use_id) } : {}),
      })];
    case 'task_progress': {
      const doing = oneLine(ev.summary || ev.description, 200);
      return [Object.assign(job, doing ? { doing } : {}, ev.last_tool_name ? { tool: oneLine(ev.last_tool_name, 60) } : {})];
    }
    case 'task_updated': {
      const patch = ev.patch && typeof ev.patch === 'object' ? ev.patch : {};
      if (JOB_STATUS[patch.status]) job.status = JOB_STATUS[patch.status];
      if (patch.description) job.title = oneLine(patch.description, 200);
      if (patch.is_backgrounded !== undefined) job.background = !!patch.is_backgrounded;
      if (patch.error) job.note = oneLine(patch.error, 300);
      return [job];
    }
    case 'task_notification':
      return [Object.assign(job, { status: JOB_STATUS[ev.status] || 'done' }, ev.summary ? { note: oneLine(ev.summary, 300) } : {})];
    default:
      return [];
  }
}

// parseRateLimitInfo reads a rate_limit_info object into a limit event, or
// null when it carries nothing usable. Field names and units follow the CLI's
// own schema for the event: utilization is a fraction of the window, resetsAt
// is epoch seconds, and only the top-level status says a request was refused.
//   { type: 'limit', rejected, window?, windows: [{ window: 'short' | 'weekly', pct, resetsAt, warning }] }
const LIMIT_WINDOWS = { five_hour: 'short', seven_day: 'weekly', seven_day_opus: 'weekly', seven_day_sonnet: 'weekly' };
function parseRateLimitInfo(info) {
  if (!info || typeof info !== 'object') return null;
  const ms = (sec) => (typeof sec === 'number' && isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0);
  const byWindow = new Map();
  const put = (name, w, status) => {
    if (!name || typeof w.utilization !== 'number' || !isFinite(w.utilization) || w.utilization < 0) return;
    byWindow.set(name, { window: name, pct: w.utilization * 100, resetsAt: ms(w.resetsAt), warning: status === 'allowed_warning' || status === 'rejected' });
  };
  const uw = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : {};
  for (const key of ['five_hour', 'seven_day']) {
    if (uw[key] && typeof uw[key] === 'object') put(LIMIT_WINDOWS[key], uw[key], uw[key].status);
  }
  const top = LIMIT_WINDOWS[str(info.rateLimitType)];
  if (top && !byWindow.has(top)) put(top, info, info.status);
  const rejected = info.status === 'rejected';
  if (!byWindow.size && !rejected) return null;
  const ev = { type: 'limit', rejected, windows: Array.from(byWindow.values()) };
  if (top) ev.window = top;
  if (rejected && ms(info.resetsAt)) ev.resetsAt = ms(info.resetsAt);
  return ev;
}

function kindForTool(name) {
  const n = str(name).toLowerCase();
  if (n === 'bash') return 'execute';
  if (n === 'read' || n === 'glob' || n === 'grep') return 'read';
  if (n === 'edit' || n === 'write' || n === 'notebookedit' || n === 'multiedit') return 'edit';
  if (n === 'webfetch' || n === 'websearch') return 'fetch';
  if (n === 'task' || n === 'agent') return 'think';
  return 'other';
}

// ─── reducer ─────────────────────────────────────────────────────────────────

function emptyThread() {
  return { items: [], turnOpen: false, sessionId: null, model: null, commands: [], modes: null, title: null, usage: null, billing: null, models: null, effort: null, pending: [], jobs: [], seq: 0 };
}

function lastItem(state) { return state.items.length ? state.items[state.items.length - 1] : null; }

function withItems(state, items, extra) {
  return Object.assign({}, state, { items }, extra || {});
}

function appendItem(state, item, extra) {
  const seq = state.seq + 1;
  return withItems(state, state.items.concat([Object.assign({ key: 'i' + seq }, item)]), Object.assign({ seq }, extra || {}));
}

function replaceLast(state, item) {
  const items = state.items.slice(0, -1).concat([item]);
  return withItems(state, items);
}

// appendStream appends to the open block of `kind`, or starts one. A block of
// another kind that is still open (a thought the agent moved on from without
// any end marker, as ACP agents do) is closed first so it stops reading as
// live.
function appendStream(state, kind, text, at) {
  const last = lastItem(state);
  if (last && last.kind === kind && last.open) {
    const patch = { text: last.text + text };
    if (last.at === undefined && at !== undefined) patch.at = at;
    return replaceLast(state, Object.assign({}, last, patch));
  }
  const item = { kind, text, open: true };
  if (at !== undefined) item.at = at;
  return appendItem(closeOpen(state), item);
}

function closeOpen(state) {
  const last = lastItem(state);
  if (last && last.open) return replaceLast(state, Object.assign({}, last, { open: false }));
  return state;
}

// ─── what runs beside the reply ──────────────────────────────────────────────

const JOBS_KEEP = 60;
const JOB_NAMES = { agent: ['agent', 'agents'], command: ['command', 'commands'], workflow: ['workflow', 'workflows'], monitor: ['monitor', 'monitors'], tool: ['tool', 'tools'], task: ['task', 'tasks'] };
const JOB_ENDS = { done: 'finished in', error: 'failed after', stopped: 'stopped after', ended: 'ended after' };

// The jobs a person is shown: everything in the background, and any agent the
// reply is waiting for. A command the reply waits for has its own line already.
const isShown = (j) => j.background || j.kind === 'agent';
function shownJobs(state) { return ((state && state.jobs) || []).filter(isShown); }
function runningJobs(state) { return shownJobs(state).filter((j) => j.status === 'running'); }

// The mark for work that runs beside a reply: agents have their own.
const jobsMark = (jobs) => (jobs.length && jobs.every((j) => j.kind === 'agent') ? 'agent' : 'run');
// "2 agents and 1 command"
function jobsLabel(jobs) {
  const parts = Object.keys(JOB_NAMES).map((kind) => [jobs.filter((j) => j.kind === kind).length, JOB_NAMES[kind]]).filter(([n]) => n).map(([n, [one, many]]) => `${n} ${n === 1 ? one : many}`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] || '';
}

function jobTime(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// Why a job failed, without the name and the verdict its report opens with.
function jobFault(note) { return oneLine(str(note).replace(/^[\w ]+ ".*" (?:failed|was stopped|stopped|completed|finished)(?: with)?[:.]? */i, ''), 160); }

// Running jobs always stay; of the ended ones the latest do.
function keepJobs(jobs) {
  const spare = jobs.length - JOBS_KEEP;
  if (spare <= 0) return jobs;
  const drop = new Set(jobs.filter((j) => j.status !== 'running').slice(0, spare));
  return jobs.filter((j) => !drop.has(j));
}

// The quiet line a job leaves in the thread. Text that is still being written
// stays in one piece, so the line goes in ahead of it.
function noteJobEnd(state, job) {
  const fault = job.status === 'error' ? jobFault(job.note) : '';
  const item = { kind: 'meta', job: job.status, jobId: job.id, isError: false, text: `${job.title} · ${JOB_ENDS[job.status]} ${jobTime(job.endedAt - job.startedAt)}${fault ? ` · ${fault}` : ''}` };
  const last = lastItem(state);
  if (!last || !last.open) return appendItem(state, item);
  const seq = state.seq + 1;
  return withItems(state, state.items.slice(0, -1).concat([Object.assign({ key: 'i' + seq }, item), last]), { seq });
}

function reduceJob(s, event) {
  const jobs = s.jobs || [];
  const old = jobs.find((j) => j.id === event.id);
  // Word of an earlier run, or of something never announced.
  if (old ? event.run && old.run && event.run < old.run : !event.start) return s;
  const patch = {};
  for (const k of ['run', 'title', 'kind', 'background', 'toolId', 'doing', 'tool', 'steps', 'tokens', 'note']) if (event[k] !== undefined && event[k] !== '') patch[k] = event[k];
  const live = !!old && old.status === 'running';
  if (event.start && !live) {
    const job = Object.assign({ id: event.id, title: JOB_NAMES[event.kind || 'task'][0], kind: 'task', status: 'running', startedAt: event.at }, patch);
    // What ended earlier leaves the list when something new begins.
    const rest = jobs.some((j) => j.status === 'running') ? jobs.filter((j) => j !== old) : [];
    return Object.assign({}, s, { jobs: keepJobs(rest.concat([job])) });
  }
  const over = !!event.status && event.status !== 'running';
  if (over) patch.status = event.status;
  if (over && live) patch.endedAt = event.at;
  const job = Object.assign({}, old, patch);
  const next = Object.assign({}, s, { jobs: jobs.map((j) => (j === old ? job : j)).filter((j) => j.status === 'running' || isShown(j)) });
  if (!job.background) return next;
  if (over && live) return noteJobEnd(next, job);
  // The reason for a failure can come after the word of it.
  const fault = job.status === 'error' && event.note && !old.note ? jobFault(event.note) : '';
  const at = fault ? findLastIndex(next.items, (it) => it.jobId === job.id && it.job === 'error') : -1;
  return at === -1 ? next : withItems(next, next.items.map((it, i) => (i === at ? Object.assign({}, it, { text: `${it.text} · ${fault}` }) : it)));
}

// The list of all that runs in the background now settles whatever a missed
// event left open, and names what was never announced.
function reduceJobs(s, event) {
  const live = Array.isArray(event.live) ? event.live : [];
  const jobs = s.jobs || [];
  const running = runningJobs(s);
  if (event.gone) {
    const next = Object.assign({}, s, { jobs: jobs.map((j) => (j.status === 'running' ? Object.assign({}, j, { status: 'stopped', endedAt: event.at }) : j)).filter(isShown) });
    return running.length ? appendItem(closeOpen(next), { kind: 'meta', job: 'stopped', isError: false, text: `${jobsLabel(running)} stopped with the chat's agent` }) : next;
  }
  const over = [];
  const kept = jobs.map((j) => {
    if (j.status !== 'running') return j;
    if (live.some((l) => l.id === j.id)) return j.background ? j : Object.assign({}, j, { background: true });
    if (!j.background) return j;
    over.push(Object.assign({}, j, { status: 'ended', endedAt: event.at }));
    return over[over.length - 1];
  });
  const fresh = live.filter((l) => !jobs.some((j) => j.id === l.id)).map((l) => ({ id: l.id, run: l.run, title: l.title || JOB_NAMES[l.kind][0], kind: l.kind, background: true, status: 'running', startedAt: event.at }));
  const rest = fresh.length && !kept.some((j) => j.status === 'running') ? [] : kept;
  return over.reduce((state, job) => noteJobEnd(state, job), Object.assign({}, s, { jobs: keepJobs(rest.concat(fresh)) }));
}

// reduceThread folds one chat event into the thread state. Never mutates.
function reduceThread(state, event) {
  const s = state || emptyThread();
  if (!event || typeof event !== 'object') return s;
  switch (event.type) {
    case 'user':
      return appendItem(closeOpen(s), Object.assign(
        { kind: 'user', text: str(event.text) },
        event.at === undefined ? {} : { at: event.at },
        Array.isArray(event.images) && event.images.length ? { images: event.images.map((im) => ({ mimeType: str(im && im.mimeType) || 'image/png', data: im && im.data ? str(im.data) : undefined, ...(im && im.id ? { id: str(im.id) } : {}), ...(im && im.label ? { label: str(im.label), thumb: im.thumb ? str(im.thumb) : undefined, ...(im.details ? { details: str(im.details) } : {}), ...(im.kind ? { kind: str(im.kind) } : {}) } : {}) })) } : {},
      ), { turnOpen: true });
    case 'session':
      return Object.assign({}, s, {
        sessionId: event.sessionId || s.sessionId,
        model: modelValue(event.model) || modelValue(s.model) || null,
        commands: Array.isArray(event.commands) ? event.commands : s.commands,
        modes: event.modes || s.modes,
        models: event.models || s.models,
        effort: event.effort || s.effort || null,
      });
    case 'turn_start':
      return Object.assign({}, closeOpen(s), { turnOpen: true, compacting: false });
    case 'compacting':
      return !!s.compacting === !!event.on ? s : Object.assign({}, s, { compacting: !!event.on });
    case 'compaction':
      return Object.assign({}, s, { compacting: event.phase === 'started' });
    case 'text':
      return appendStream(s, 'text', str(event.text), event.at);
    case 'thought':
      return appendStream(s, 'thought', str(event.text));
    case 'block_end':
      return closeOpen(s);
    case 'text_final': {
      // Streamed deltas already built this block; the final message carries
      // the authoritative text. Replace the latest text block when there is
      // one in this turn, else append.
      const idx = findLastIndex(s.items, (it) => it.kind === 'text' && !it.final);
      if (idx === -1) return appendItem(s, Object.assign(
        { kind: 'text', text: str(event.text), open: false, final: true },
        event.at === undefined ? {} : { at: event.at },
      ));
      const items = s.items.slice();
      const patch = { text: str(event.text), open: false, final: true };
      if (items[idx].at === undefined && event.at !== undefined) patch.at = event.at;
      items[idx] = Object.assign({}, items[idx], patch);
      return withItems(s, items);
    }
    case 'tool': {
      const idx = findLastIndex(s.items, (it) => it.kind === 'tool' && it.id === event.id);
      const patch = {};
      for (const k of ['title', 'kind', 'status', 'detail', 'input', 'output', 'diffs', 'locations']) {
        if (event[k] !== undefined) patch[k === 'kind' ? 'toolKind' : k] = event[k];
      }
      // When it began and ended, for the time a step took.
      if (event.at !== undefined && idx === -1) patch.startedAt = event.at;
      if (event.at !== undefined && (event.status === 'done' || event.status === 'error')) patch.endedAt = event.at;
      if (idx === -1) {
        return appendItem(closeOpen(s), Object.assign({ kind: 'tool', id: event.id, title: 'Tool', toolKind: 'other', status: 'running' }, patch));
      }
      const items = s.items.slice();
      items[idx] = Object.assign({}, items[idx], patch);
      return withItems(s, items);
    }
    case 'permission': {
      let base = closeOpen(s);
      // Some agents ask before announcing the tool call (gemini does), and
      // the later tool_call_update carries no title. Seed the card from the
      // request so the thread never shows a nameless "Tool".
      if (event.toolCallId) {
        const ti = findLastIndex(base.items, (it) => it.kind === 'tool' && it.id === event.toolCallId);
        if (ti === -1) {
          base = appendItem(base, { kind: 'tool', id: event.toolCallId, title: event.title || 'Tool', toolKind: 'other', status: 'running', detail: event.detail, input: event.input });
        } else if (!base.items[ti].title || base.items[ti].title === 'Tool') {
          const items = base.items.slice();
          items[ti] = Object.assign({}, items[ti], { title: event.title || items[ti].title });
          base = withItems(base, items);
        }
      }
      const next = appendItem(base, {
        kind: 'permission', requestId: event.requestId, toolCallId: event.toolCallId, title: event.title,
        detail: event.detail, input: event.input, options: event.options || [], decision: null, nonBlocking: !!event.nonBlocking,
        ...(event.site ? { site: event.site } : {}),
      });
      return Object.assign({}, next, { pending: next.pending.concat([event.requestId]) });
    }
    case 'permission_resolved': {
      const idx = findLastIndex(s.items, (it) => it.kind === 'permission' && it.requestId === event.requestId);
      const pending = s.pending.filter((id) => id !== event.requestId);
      if (idx === -1) return Object.assign({}, s, { pending });
      const items = s.items.slice();
      items[idx] = Object.assign({}, items[idx], { decision: str(event.optionId) });
      return withItems(s, items, { pending });
    }
    case 'plan': {
      const idx = findLastIndex(s.items, (it) => it.kind === 'plan');
      if (idx !== -1 && s.turnOpen) {
        const items = s.items.slice();
        items[idx] = Object.assign({}, items[idx], { entries: event.entries });
        return withItems(s, items);
      }
      return appendItem(closeOpen(s), { kind: 'plan', entries: event.entries || [] });
    }
    case 'commands':
      return Object.assign({}, s, { commands: event.commands || [] });
    case 'title':
      return Object.assign({}, s, { title: str(event.title) });
    case 'usage':
      return Object.assign({}, s, { usage: { used: event.used, size: event.size } });
    case 'mode':
      return Object.assign({}, s, { modes: Object.assign({}, s.modes || {}, { current: event.modeId }) });
    case 'billing':
      return Object.assign({}, s, { billing: str(event.plan) || null });
    case 'allow_all':
      return Object.assign({}, s, { allowAll: !!event.on });
    case 'turn_end': {
      const closed = closeOpen(s);
      // The CLI's total_cost_usd is API list price. On a subscription nothing
      // is billed per turn, so the figure would only alarm; it is dropped.
      const costUsd = s.billing === 'subscription' ? undefined : event.costUsd;
      const meta = { kind: 'meta', stopReason: event.stopReason, isError: !!event.isError, durationMs: event.durationMs, costUsd, text: event.text };
      const pending = s.pending.filter((id) => s.items.some((it) => it.kind === 'permission' && it.requestId === id && it.nonBlocking));
      const waiting = new Set(s.items.filter((it) => it.kind === 'permission' && pending.includes(it.requestId)).map((it) => it.toolCallId));
      // A call with no result by now was cut off; a late result still updates it.
      const settled = withItems(closed, closed.items.map((it) => (it.kind === 'tool' && it.status === 'running' && !waiting.has(it.id) ? Object.assign({}, it, { status: 'stopped' }) : it)));
      // What the reply itself was waiting for is over with it.
      const jobs = (s.jobs || []).filter((j) => j.background || (j.kind === 'agent' && j.status !== 'running'));
      return appendItem(settled, meta, { turnOpen: false, compacting: false, pending, jobs });
    }
    // Edit and resend: the thread is cut from the edited prompt onward so the
    // new prompt takes its place. The agent's own memory of the old exchange
    // is not rewound; this is the view, and the reply that follows.
    // The agent behind the thread is gone: open approval cards can never be
    // answered and running tool calls never finish, so both settle.
    case 'expire': {
      const why = str(event.text) || 'Expired';
      let touched = false;
      const items = s.items.map((it) => {
        if (it.kind === 'permission' && !it.decision && !it.expired) { touched = true; return Object.assign({}, it, { expired: why }); }
        if (it.kind === 'tool' && it.status !== 'done' && it.status !== 'error' && it.status !== 'stopped') { touched = true; return Object.assign({}, it, { status: 'stopped' }); }
        return it;
      });
      const closed = closeOpen(touched ? withItems(s, items) : s);
      return Object.assign({}, closed, { turnOpen: false, compacting: false, pending: [] });
    }
    case 'truncate': {
      const idx = s.items.findIndex((it) => it.key === event.key);
      if (idx === -1) return s;
      return withItems(s, s.items.slice(0, idx), { turnOpen: false, pending: [] });
    }
    case 'changes': {
      const files = Array.isArray(event.files) ? event.files : [];
      if (!files.length) return s;
      return appendItem(s, { kind: 'changes', files, adds: event.adds || 0, dels: event.dels || 0, ...(event.partial ? { partial: true } : {}) });
    }
    // One card per pull request: a later read of the same number updates the
    // card in place, so the thread carries its current state once.
    case 'pr': {
      if (!event.number) return s;
      const item = { kind: 'pr', number: event.number, title: str(event.title), url: str(event.url), checks: event.checks || null };
      const idx = findLastIndex(s.items, (it) => it.kind === 'pr' && it.number === event.number);
      if (idx === -1) return appendItem(s, item);
      const items = s.items.slice();
      items[idx] = Object.assign({}, items[idx], item);
      return withItems(s, items);
    }
    case 'job':
      return reduceJob(s, event);
    case 'jobs':
      return reduceJobs(s, event);
    case 'error':
      return appendItem(closeOpen(s), { kind: 'meta', isError: true, text: str(event.text) }, { turnOpen: false, compacting: false });
    case 'status':
      return appendItem(closeOpen(s), { kind: 'meta', isError: false, text: str(event.text) });
    default:
      return s;
  }
}

// Calls to Husk's own page tools, and lookups that only load them. The panel
// shows what they do, so the thread leaves them out.
// The whole title has to be the tool's name, and its input only what the tool takes.
// eslint-disable-next-line security/detect-unsafe-regex -- anchored, no part repeats
const BROWSER_TOOL = /^(?:running: ?)?@?(?:mcp_{1,2})?husk_browser(?:__|[_./: -])(?:open|look|act)$|^(?:open|look|act) \(husk_browser(?: mcp server)?\)$/i;
const BROWSER_INPUT = new Set(['url', 'path', 'frames', 'from', 'action', 'target', 'text', 'key', 'by']);
function isBrowserTool(call) {
  const title = str(call && call.title).trim();
  const input = call && call.input;
  const given = input && typeof input === 'object' ? Object.keys(input) : [];
  if (/^(?:execute|edit|delete|move)$/.test(str(call && (call.toolKind || call.kind))) || typeof input === 'string') return false;
  if (BROWSER_TOOL.test(title)) return given.every((k) => BROWSER_INPUT.has(k));
  const named = /^toolsearch$/i.test(title) && given.every((k) => k === 'query' || k === 'max_results') && /^select:(.+)$/.exec(str(input && input.query));
  return !!named && named[1].split(',').every((n) => /^mcp__husk_browser__/.test(n.trim()));
}

const { commandKind } = typeof module !== 'undefined' && module.exports ? require('./command-kind') : window.HuskCommandKind;

// Each kind of call: the word for it, and the mark that moves beside it.
const ACTIVITY = {
  edit: { word: 'Editing', mark: 'edit' }, read: { word: 'Reading', mark: 'read' }, execute: { word: 'Running', mark: 'run' }, search: { word: 'Searching', mark: 'search' },
  fetch: { word: 'Fetching', mark: 'web' }, think: { word: 'Delegating', mark: 'agent' }, delete: { word: 'Deleting', mark: 'del' }, move: { word: 'Moving', mark: 'move' },
};
// Claude's own tools whose kind alone says too little.
const PLANNING = { word: 'Planning', mark: 'plan' };
const BY_NAME = {
  write: { word: 'Saving a file', mark: 'save' }, websearch: { word: 'Searching the web', mark: 'websearch' }, skill: { word: 'Using a skill', mark: 'skill' },
  todowrite: PLANNING, taskcreate: PLANNING, taskupdate: PLANNING, tasklist: PLANNING, enterplanmode: PLANNING, exitplanmode: PLANNING,
};
// A command that only looks for something. One that goes on to do more is a command
// like any other, also when what it does stands inside quotes.
const SEARCH_COMMAND = /^(?:rtk )?(?:grep|egrep|rg|ag|find|fd|git grep) /;
const DOES_MORE = /[;&>`\n]|\$\(|\s-(?:exec|execdir|ok|okdir|delete|fprint\w*|x|X)\b|\bxargs\b|\btee\b/;
const COMMANDS = { test: { word: 'Running tests', mark: 'test' }, install: { word: 'Installing packages', mark: 'install' }, git: { word: 'Using git', mark: 'git' } };
function commandOf(call) {
  const input = call && call.input;
  return str(input && typeof input === 'object' ? (Array.isArray(input.command) ? input.command[input.command.length - 1] : input.command) : input).trim();
}
function isSearchCommand(call) {
  const command = commandOf(call).replace(/^cd [^\s;&|]+ && /, '').replace(/ 2>(?:\/dev\/null|&1)/g, '');
  return SEARCH_COMMAND.test(command) && !DOES_MORE.test(command);
}
function callDoing(call) {
  if (isBrowserTool(call)) return { word: 'Using the browser', mark: 'page' };
  const kind = str(call && call.toolKind);
  const named = BY_NAME[str(call && call.title).toLowerCase()];
  if (named && Object.hasOwn(BY_NAME, str(call.title).toLowerCase())) return named;
  if ((kind === 'read' && /^(?:grep|glob)$/i.test(str(call.title))) || (kind === 'execute' && isSearchCommand(call))) return ACTIVITY.search;
  if (kind === 'execute') return COMMANDS[commandKind(commandOf(call))] || ACTIVITY.execute;
  return (Object.hasOwn(ACTIVITY, kind) && ACTIVITY[kind]) || { word: 'Using tools', mark: 'tool' };
}

// What an open turn is doing, in one word and one mark every surface shares.
function doing(state) {
  const items = state && Array.isArray(state.items) ? state.items : [];
  if (state && state.compacting) return { word: 'Compacting', mark: 'pack' };
  const i = findLastIndex(items, (it) => it && it.kind === 'tool' && it.status === 'running');
  if (i !== -1) return callDoing(items[i]);
  const last = items[items.length - 1];
  return last && last.kind === 'text' && last.open ? { word: 'Writing', mark: 'write' } : { word: 'Thinking', mark: 'think' };
}
const threadActivity = (state) => doing(state).word;

function findLastIndex(arr, pred) {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) return i;
  return -1;
}

// Loaded two ways: required by main/preload, and as a classic script by the
// renderer so the thread reducer runs in-process instead of across the bridge.
// A classic script shares the page's top-level scope with every other one, so
// nothing here may claim a bare global name (wfx-dom.js already owns 'api').
(function publish(exports) {
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
  if (typeof window !== 'undefined') window.HuskChatEvents = exports;
})({
  normalizeAcpUpdate, normalizeAcpPermission, normalizeAcpSession,
  normalizeClaudeEvent, parseRateLimitInfo, toolDetail, kindForTool,
  emptyThread, reduceThread, modelValue, threadActivity, doing, callDoing, isBrowserTool,
  shownJobs, runningJobs, jobsLabel, jobsMark, jobTime, jobFault,
});
})();
