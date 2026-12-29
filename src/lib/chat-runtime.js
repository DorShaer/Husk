'use strict';

// Chat-mode runtime: one headless agent child per tab, driven over ACP,
// codex app-server or claude stream-json, surfacing normalized chat events. Process handling is
// injected (spawn, env, exe resolution, event sink) so the whole thing is unit
// testable with a fake child; main.js supplies the real ones.
//
// Lifecycle per tab: start -> prompt* / permission* / cancel* -> stop (or the
// child exits on its own, which reports chat:exit and clears the slot).

const { createFramer, encodeLine } = require('./jsonrpc-stdio');
const { createAcpClient, textPrompt } = require('./acp-client');
const { transportFor, acpArgs, userFlags, commandSessionId } = require('./chat-transport');
const {
  claudeChatArgs, encodeUserMessage, encodePermissionResponse, encodeInterrupt, encodeInitialize, isPermissionRequest,
} = require('./claude-stream');
const {
  normalizeAcpUpdate, normalizeAcpPermission, normalizeAcpSession, normalizeClaudeEvent, isBrowserTool,
} = require('./chat-events');
const { spawnCli } = require('./spawn-cli');
const { openaiTurn } = require('./openai-stream');
const { markLabel } = require('./page-marks');
const {
  APP_SERVER_ARGS, codexModel, codexResumeId, codexInput, codexSession, normalizeCodexNotification, normalizeCodexApproval, codexDecision, normalizeCodexQuestion, codexQuestionResponse,
} = require('./codex-app-server');

const STDERR_KEEP = 2000;
// Replay log bounds. A renderer reload rebuilds each tab's thread from this
// log, so it keeps the shape of the conversation (coalesced text, every tool
// and permission event) without growing without limit on a long session.
const LOG_MAX_EVENTS = 4000;
const LOG_MAX_TEXT = 400000;

const ALLOW_ALL = 'allow-all';
// How long a question from Husk itself waits for its answer.
const ASK_MS = 5 * 60 * 1000;

// An ACP agent answers initialize within a second or two; one that never does
// (an older build, a wrapper that ignores --acp) must fail the start instead
// of leaving the tab on "Starting" forever.
const HANDSHAKE_MS = 20000;
// A start that timed out is tried once more after this pause, with twice the time.
const RETRY_DELAY_MS = 1000;
// How long an agent asked to end has before it is made to.
const KILL_MS = 1500;
// How long what an agent still wrote is read for after it exited.
const DRAIN_MS = 500;
// An agent that stops reading is given this long to exit by itself.
const DEAF_MS = 300;

function createChatRuntime({ spawn, buildEnv, resolveExe, emit, emitExit, recordPrompt, keepImage, appVersion, platform, comSpec, log, handshakeMs, retryDelayMs, controlTimeoutMs, contextWindow, usedModels, onModelUsed, killGroup, killMs, drainMs } = {}) {
  // Resolve a model's context-window size for the composer meter. Injected by the
  // host, which owns the model table; without it the claude chip stays hidden.
  const windowFor = typeof contextWindow === 'function' ? contextWindow : () => null;
  if (typeof spawn !== 'function') throw new TypeError('spawn is required');
  const sessions = new Map();
  const isWin = (platform || process.platform) === 'win32';
  const handshakeLimit = typeof handshakeMs === 'number' && handshakeMs > 0 ? handshakeMs : HANDSHAKE_MS;
  const retryDelay = typeof retryDelayMs === 'number' && retryDelayMs >= 0 ? retryDelayMs : RETRY_DELAY_MS;
  const startTokens = new Map();
  const toGroup = typeof killGroup === 'function' ? killGroup : (pid, signal) => process.kill(-pid, signal);
  const killAfter = typeof killMs === 'number' ? killMs : KILL_MS;
  const drainFor = typeof drainMs === 'number' ? drainMs : DRAIN_MS;
  // Process groups asked to end, until they are made to: child -> { timer, now }.
  const dying = new Map();
  const note = typeof log === 'function' ? log : () => {};
  let permSeq = 0;

  // record appends one event to the session's replay log. Adjacent text or
  // thought chunks merge into one entry; permission cards that were answered
  // are kept as-is since the resolved event follows them in the log.
  function record(s, ev) {
    if (!s || !ev) return;
    if (ev.models && Array.isArray(ev.models.available)) s.models = ev.models.available;
    const timed = ev.type === 'user' || ev.type === 'text' || ev.type === 'text_final';
    const rawAt = Number(ev.at);
    const item = timed
      ? Object.assign({}, ev, { at: Number.isFinite(rawAt) && rawAt > 0 ? rawAt : Date.now() })
      : ev;
    const log = s.log;
    const last = log[log.length - 1];
    // How a job is getting on replaces what was known of it, under its start time.
    if (item.type === 'job' && !item.start && (!item.status || item.status === 'running')) {
      const known = log.findLast((e) => e.type === 'job' && e.id === item.id);
      if (known && (!known.status || known.status === 'running')) { Object.assign(known, item, { at: known.at }); return; }
    }
    if ((item.type === 'text' || item.type === 'thought') && last && last.type === item.type) {
      last.text += item.text;
      s.logText += item.text.length;
    } else {
      log.push(item.type === 'text' || item.type === 'thought'
        ? Object.assign({ type: item.type, text: item.text }, item.at === undefined ? {} : { at: item.at })
        : item);
      if (item.text) s.logText += String(item.text).length;
    }
    while (log.length > LOG_MAX_EVENTS || (s.logText > LOG_MAX_TEXT && log.length > 1)) {
      const dropped = log.shift();
      if (dropped && dropped.text) s.logText -= String(dropped.text).length;
      s.logTruncated = true;
    }
  }

  function send(tabId, events) {
    if (!Array.isArray(events)) events = [events];
    const s = sessions.get(tabId);
    for (const ev of events) {
      if (!ev) continue;
      if (ev.type === 'job' || ev.type === 'jobs' || (ev.type === 'tool' && ev.at === undefined)) ev.at = Date.now();
      if (s) record(s, ev);
      if (typeof emit === 'function') emit(tabId, ev);
    }
  }

  // "Allow all" is one answer for every approval a chat asks for from then on,
  // until it is switched off or the agent exits. Husk gives the answer itself,
  // so it works the same for every CLI, and each approval still lands in the
  // thread, already answered, so what ran unasked can be read back. A question
  // put to the user is not an approval, and is always asked.
  const isQuestion = (card) => card.title === 'AskUserQuestion' && card.input && Array.isArray(card.input.questions);
  function offer(s, tabId, card) {
    if (!card || card.type !== 'permission' || isQuestion(card)) { send(tabId, card); return; }
    const own = Array.isArray(card.options) ? card.options : [];
    if (!s.cards) s.cards = new Map();
    s.cards.set(String(card.requestId), own);
    const options = own.slice();
    const at = own.findIndex((o) => String((o && o.kind) || '').startsWith('reject'));
    options.splice(at === -1 ? options.length : at, 0, { optionId: ALLOW_ALL, name: 'Allow all', kind: 'allow_all' });
    send(tabId, Object.assign({}, card, { options }));
    if (s.allowAll) permission({ tabId, requestId: card.requestId, optionId: ALLOW_ALL });
  }

  // A question Husk itself puts to the user in a chat. Resolves to the option
  // they chose, or '' when nobody answered: a stopped turn, an agent that left
  // or a wait that ran out. Allow all answers with the first option,
  // unless the question is always put to them.
  function ask({ tabId, title, detail, site, options, always = false, waitMs = ASK_MS } = {}) {
    const s = sessions.get(tabId);
    if (!s || s.exited) return Promise.resolve('');
    if (s.allowAll && !always) return Promise.resolve(options[0].optionId);
    const requestId = 'h' + (++permSeq);
    return new Promise((resolve) => {
      const settle = (optionId) => { clearTimeout(timer); s.asks.delete(requestId); send(tabId, { type: 'permission_resolved', requestId, optionId: optionId || 'none' }); resolve(optionId); };
      const timer = setTimeout(() => settle(''), waitMs);
      if (timer.unref) timer.unref();
      s.asks.set(requestId, settle);
      // It stays open past the end of a turn: what runs in the background asks too.
      send(tabId, { type: 'permission', requestId, title, detail, site, options, nonBlocking: true });
    });
  }
  // A quiet line in the thread, in Husk's own words.
  function say({ tabId, text } = {}) { if (sessions.has(tabId)) send(tabId, { type: 'status', text: String(text || '') }); }
  function dropAsks(s) { for (const settle of [...s.asks.values()]) settle(''); }

  // The agent's own answer that allows one request, which is what "Allow all"
  // sends each time: the agent is never handed a standing rule.
  function onceOption(s, id) {
    if (s.transport === 'codex') return 'accept';
    if (s.transport !== 'acp') return 'allow';
    const own = (s.cards && s.cards.get(id)) || [];
    const pick = own.find((o) => o && o.kind === 'allow_once') || own.find((o) => o && String(o.kind || '').startsWith('allow'));
    return pick ? pick.optionId : null;
  }

  function allowAll({ tabId, on } = {}) {
    const s = sessions.get(tabId);
    if (!s) return { ok: false, error: 'no chat session' };
    if (!!s.allowAll !== !!on) {
      s.allowAll = !!on;
      send(tabId, { type: 'allow_all', on: !!on });
    }
    return { ok: true };
  }

  // Kept for each job apart from what the window is told: the call that started
  // it, and the file its output goes to, as the CLI itself named them.
  function noteJob(s, ev) {
    const job = s.jobs.get(String(ev.task_id)) || {};
    if (ev.tool_use_id) job.call = String(ev.tool_use_id);
    if (ev.output_file) job.file = String(ev.output_file);
    s.jobs.set(String(ev.task_id), job);
  }
  function noteOutput(s, ev) {
    const at = ev.type === 'tool' && ev.output && /Output is being written to:? ([^\n]+?\.output)\b/.exec(ev.output);
    if (at) s.outputs.set(ev.id, at[1]);
  }
  // Whatever a chat ran on the side goes with its agent.
  function endJobs(s) {
    if (!s.jobs || !s.jobs.size) return;
    s.jobs.clear();
    send(s.tabId, { type: 'jobs', live: [], gone: true });
  }
  function jobFile({ tabId, id } = {}) {
    const s = sessions.get(tabId);
    const job = s && s.jobs && s.jobs.get(String(id || ''));
    return (job && (job.file || s.outputs.get(job.call))) || '';
  }
  async function stopJob({ tabId, id } = {}) {
    const s = sessions.get(tabId);
    if (!s || s.exited || !s.jobs || !s.jobs.has(String(id || ''))) return { ok: false, error: 'That is no longer running.' };
    const res = await control(s, { subtype: 'stop_task', task_id: String(id) });
    return res && res.subtype === 'success' ? { ok: true } : { ok: false, error: String((res && res.error) || 'The CLI did not answer.') };
  }

  function tailStderr(s) {
    return String(s.stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join('\n');
  }

  function spawnChild(exe, args, cwd, env) {
    return spawnCli(spawn, exe, args, { cwd: cwd || undefined, env, stdio: ['pipe', 'pipe', 'pipe'] }, { isWin, comSpec });
  }

  function wireChild(s) {
    const child = s.child;
    child.stdout.on('data', (d) => s.framer.push(d));
    child.stderr.on('data', (d) => {
      s.stderr = (s.stderr + String(d)).slice(-STDERR_KEEP);
    });
    child.on('error', (e) => {
      note(`chat child error: ${e && e.message}`);
      send(s.tabId, { type: 'error', text: `Could not start ${s.exe}: ${e && e.message}` });
      // A child that never spawned emits no exit, so the tab is told here.
      if (child.pid !== undefined || s.exited) return;
      s.exited = true;
      if (sessions.get(s.tabId) === s) sessions.delete(s.tabId);
      if (!s.stopped && !s.handshaking && typeof emitExit === 'function') emitExit(s.tabId, -1);
    });
    // An agent that shut its input while it runs can no longer be talked to.
    if (child.stdin && typeof child.stdin.on === 'function') {
      child.stdin.on('error', (e) => {
        note(`chat stdin error: ${e && e.message}`);
        const timer = setTimeout(() => {
          if (s.stopped || s.exited) return;
          send(s.tabId, { type: 'error', text: `${s.exe} stopped taking input, so this chat was ended.` });
          killTree(s);
        }, DEAF_MS);
        if (timer.unref) timer.unref();
      });
    }
    let ended = false;
    let drain = null;
    const finish = (code, signal) => {
      if (ended) return;
      ended = true;
      clearTimeout(drain);
      s.framer.flush();
      dropAsks(s);
      if (s.acp) s.acp.close('agent exited');
      for (const r of s.pendingPerms.values()) { try { r(null); } catch (_) {} }
      s.pendingPerms.clear();
      endJobs(s);
      // Allow all ends with the agent it was given to.
      if (s.allowAll) { s.allowAll = false; send(s.tabId, { type: 'allow_all', on: false }); }
      s.exited = true;
      if (sessions.get(s.tabId) === s) sessions.delete(s.tabId);
      // A child Husk stopped or replaced on purpose (stop, restart in place)
      // exits quietly: reporting it would mark the tab dead under its successor.
      // One that dies mid-handshake is reported by the start result instead.
      if (s.stopped || s.handshaking) return;
      const why = tailStderr(s);
      if (code !== 0 && code !== null && why) send(s.tabId, { type: 'error', text: why });
      if (typeof emitExit === 'function') emitExit(s.tabId, code === null ? (signal || -1) : code);
    };
    child.on('exit', (code, signal) => {
      // What it wrote last may still be on its way, so that is read first.
      const out = child.stdout;
      if (out && out.readable === true && !out.readableEnded && !out.destroyed) {
        s.exited = true;
        drain = setTimeout(() => finish(code, signal), drainFor);
        return;
      }
      finish(code, signal);
    });
    child.on('close', (code, signal) => finish(code, signal));
  }

  function writeLine(s, obj) {
    if (!s.child || s.exited) return false;
    try { s.child.stdin.write(encodeLine(obj)); return true; } catch (e) { note(`chat stdin write failed: ${e && e.message}`); return false; }
  }

  // Records the live codex turn. A stop pressed before codex named the turn
  // could not be sent then, so it goes out the moment the id is known.
  function codexTurn(s, id) {
    if (!id || s.turnId === String(id)) return;
    s.turnId = String(id);
    if (!s.cancelWanted) return;
    s.cancelWanted = false;
    s.acp.request('turn/interrupt', { threadId: s.sessionId, turnId: s.turnId }).catch(() => {});
  }

  // claudeSessionId pins claude's transcript to a known id (the same trick
  // spawnPty uses) so the status panel can find this tab's .jsonl by name.
  // A failed handshake: auth goes to sign-in, anything else carries what Husk
  // expected so the thread can offer Retry and the terminal view.
  function failure(error, auth, e, cli, expected) {
    const timeout = !!(e && e.code === 'HANDSHAKE_TIMEOUT');
    return auth ? { ok: false, error, auth: true } : { ok: false, error, auth: false, timeout, compat: { cli, expected, reason: timeout ? 'timeout' : 'refused' } };
  }

  // A handshake that times out is tried once more; one stopped meanwhile is not.
  async function start(opts = {}) {
    const token = {};
    if (opts.tabId) startTokens.set(opts.tabId, token);
    try {
      const first = await startOnce(opts, handshakeLimit);
      if (!first || !first.timeout) return first;
      send(opts.tabId, { type: 'status', text: 'No answer yet. Trying once more.' });
      await new Promise((r) => { const t = setTimeout(r, retryDelay); token.wake = () => { clearTimeout(t); r(); }; });
      if (startTokens.get(opts.tabId) !== token) return Object.assign({}, first, { timeout: false });
      return await startOnce(opts, handshakeLimit * 2);
    } finally {
      if (startTokens.get(opts.tabId) === token) startTokens.delete(opts.tabId);
    }
  }

  // A start that another start or a stop overtook says so, and touches nothing of theirs.
  const REPLACED = Object.freeze({ ok: false, replaced: true, error: 'This start was replaced by a newer one.' });

  async function startOnce({ tabId, command, cwd, claudeSessionId, keepLog, openai, browser } = {}, limit) {
    if (!tabId) return { ok: false, error: 'tabId required' };
    // Bring your own key, native: an OpenAI-compatible endpoint (a vendor, or a
    // local Ollama). No child process; prompts stream over HTTP and surface as
    // the same events the claude transport emits.
    if (openai && openai.baseUrl && openai.model) {
      if (sessions.has(tabId)) await halt({ tabId });
      const s = {
        tabId, transport: 'openai', exe: 'openai', command: String(command || '').trim(), cwd: cwd || null,
        child: null, framer: null, acp: null, sessionId: 'openai-' + Date.now().toString(36),
        pendingPerms: new Map(), permInputs: new Map(), stderr: '', exited: false, turnOpen: false,
        log: Array.isArray(keepLog) ? keepLog.slice() : [], logText: 0, logTruncated: false, startedAt: Date.now(),
        openai: { baseUrl: String(openai.baseUrl), apiKey: String(openai.apiKey || ''), model: String(openai.model) },
        messages: [], abort: null,
      };
      for (const ev of s.log) if (ev && ev.text) s.logText += String(ev.text).length;
      sessions.set(tabId, s);
      send(tabId, { type: 'session', sessionId: s.sessionId, model: openai.model, models: { current: openai.model, available: [] } });
      return { ok: true, transport: 'openai', sessionId: s.sessionId };
    }
    const transport = transportFor(command);
    if (!transport) return { ok: false, error: `${String(command || '').split(/\s+/)[0] || 'agent'} has no chat protocol yet` };
    if (sessions.has(tabId)) await halt({ tabId });

    const env = typeof buildEnv === 'function' ? buildEnv(transport) : Object.assign({}, process.env);
    const tokens = String(command || 'claude').trim().split(/\s+/).filter(Boolean);
    const exeName = tokens[0] || 'claude';
    const exe = typeof resolveExe === 'function' ? resolveExe(exeName, env.PATH) : exeName;
    // The resolver hands a bare name back only when it found nothing to run.
    if (typeof resolveExe === 'function' && exe === exeName && !/[\\/]/.test(exeName)) {
      return { ok: false, missing: true, cli: exeName, error: `${exeName} was not found on this computer` };
    }
    const flags = userFlags(command);

    const s = {
      tabId, transport, exe, command: String(command || '').trim(), cwd: cwd || null, child: null, framer: null, acp: null,
      sessionId: null, pendingPerms: new Map(), permInputs: new Map(), asks: new Map(), jobs: new Map(), outputs: new Map(), stderr: '', exited: false, turnOpen: false,
      // keepLog carries the replay log across a restart in place (a model
      // switch), so a reload afterwards still rebuilds the whole thread.
      log: Array.isArray(keepLog) ? keepLog.slice() : [], logText: 0, logTruncated: false, startedAt: Date.now(),
    };
    for (const ev of s.log) if (ev && ev.text) s.logText += String(ev.text).length;

    if (transport === 'acp') {
      const args = acpArgs(command).concat(flags);
      try { s.child = spawnChild(exe, args, cwd, env); } catch (e) { return { ok: false, error: e.message }; }
      // What each call was announced as: a request for approval may say less.
      const calls = new Map();
      s.acp = createAcpClient({
        send: (msg) => writeLine(s, msg),
        onUpdate: ({ update }) => {
          const events = normalizeAcpUpdate(update);
          for (const ev of events) if (ev.type === 'tool') { if (ev.status && ev.status !== 'running') calls.delete(ev.id); else calls.set(ev.id, { ...calls.get(ev.id), ...ev }); }
          send(tabId, events);
        },
        onPermission: (params) => new Promise((resolve) => {
          // Husk asks for itself when its own page tools need an answer.
          const call = params.toolCall || {};
          const asked = { title: call.title, kind: call.kind, input: call.rawInput };
          const known = calls.get(String(call.toolCallId)) || asked;
          const once = browser && known.kind && isBrowserTool(known) && isBrowserTool({ ...asked, title: asked.title || known.title }) && (params.options || []).find((o) => o && o.kind === 'allow_once');
          if (once) { resolve(once.optionId); return; }
          const requestId = 'p' + (++permSeq);
          s.pendingPerms.set(requestId, resolve);
          offer(s, tabId, normalizeAcpPermission(requestId, params));
        }),
      });
      s.framer = createFramer((msg) => s.acp.receive(msg), (raw) => note(`acp non-json line: ${raw.slice(0, 200)}`));
      sessions.set(tabId, s);
      s.handshaking = true;
      wireChild(s);
      try {
        let timer = null;
        const expiry = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`${exeName} did not answer the ACP handshake within ${Math.round(limit / 1000)}s. It may not support ${(acpArgs(command) || []).join(' ')} in this version.`);
            err.code = 'HANDSHAKE_TIMEOUT';
            reject(err);
          }, limit);
          if (timer && timer.unref) timer.unref();
        });
        const handshake = (async () => {
          await s.acp.initialize({ name: 'husk', version: String(appVersion || '0.0.0') });
          const tools = browser ? [{ name: browser.name, command: browser.command, args: browser.args, env: Object.entries(browser.env).map(([name, value]) => ({ name, value })) }] : [];
          // An agent that turns the tools down still gets its chat.
          return s.acp.newSession(cwd || process.cwd(), tools).catch((err) => { if (!tools.length) throw err; return s.acp.newSession(cwd || process.cwd(), []); });
        })();
        const res = await Promise.race([handshake, expiry]);
        clearTimeout(timer);
        if (s.stopped || sessions.get(tabId) !== s) return REPLACED;
        s.sessionId = res && res.sessionId ? String(res.sessionId) : null;
        s.handshaking = false;
        send(tabId, normalizeAcpSession(res));
      } catch (e) {
        const detail = tailStderr(s) || (e && e.message) || 'ACP handshake failed';
        // An agent that is not signed in refuses the session (auth_required
        // in ACP terms, or its own login error on stderr). The result says
        // so, and the host opens the CLI's own sign-in.
        const authy = /auth|login|sign in|credential|unauthori|not logged/i.test(detail) || (e && e.code === -32000);
        if (s.stopped) return REPLACED;
        if (sessions.get(tabId) === s) await halt({ tabId });
        return failure(detail, authy, e, exeName, `an ACP answer to ${[exeName].concat(acpArgs(command) || []).join(' ')}`);
      }
      return { ok: true, transport, sessionId: s.sessionId };
    }

    if (transport === 'codex') {
      try { s.child = spawnChild(exe, APP_SERVER_ARGS.slice(), cwd, env); } catch (e) { return { ok: false, error: e.message }; }
      const requests = new Map();
      s.acp = createAcpClient({
        send: (msg) => writeLine(s, msg),
        onNotification: (method, params) => {
          if (method === 'serverRequest/resolved') {
            const id = requests.get(String(params.requestId));
            if (id && s.pendingPerms.has(id)) {
              requests.delete(String(params.requestId));
              s.pendingPerms.delete(id);
              send(tabId, { type: 'permission_resolved', requestId: id });
            }
          }
          if (method === 'turn/started' && params.turn) codexTurn(s, params.turn.id);
          if (method === 'turn/completed') { s.turnOpen = false; s.turnId = null; s.cancelWanted = false; s.compacting = false; }
          send(tabId, normalizeCodexNotification(method, params));
        },
        onRequest: (method, params, serverId) => {
          const requestId = 'p' + (++permSeq);
          const question = method === 'item/tool/requestUserInput';
          const card = question ? normalizeCodexQuestion(requestId, params) : normalizeCodexApproval(requestId, method, params);
          if (!card) return undefined;
          requests.set(String(serverId), requestId);
          return new Promise((resolve) => {
            s.pendingPerms.set(requestId, (optionId, answers) => {
              requests.delete(String(serverId));
              resolve(question ? codexQuestionResponse(params, optionId, answers) : codexDecision(optionId));
            });
            offer(s, tabId, card);
          });
        },
      });
      s.framer = createFramer((msg) => s.acp.receive(msg), (raw) => note(`codex non-json line: ${raw.slice(0, 200)}`));
      s.codexModel = codexModel(command);
      sessions.set(tabId, s);
      s.handshaking = true;
      wireChild(s);
      try {
        let timer = null;
        const expiry = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`${exeName} did not answer the app-server handshake within ${Math.round(limit / 1000)}s. It may not support app-server in this version.`);
            err.code = 'HANDSHAKE_TIMEOUT';
            reject(err);
          }, limit);
          if (timer && timer.unref) timer.unref();
        });
        const handshake = (async () => {
          await s.acp.request('initialize', { clientInfo: { name: 'husk', title: 'Husk', version: String(appVersion || '0.0.0') }, capabilities: { experimentalApi: true } });
          s.acp.notify('initialized');
          // The model list only feeds the picker; a CLI without it still chats.
          const models = await s.acp.request('model/list', {}).catch(() => null);
          const resumeId = codexResumeId(command);
          const thread = await s.acp.request(resumeId ? 'thread/resume' : 'thread/start', Object.assign(
            { cwd: cwd || process.cwd() }, resumeId ? { threadId: resumeId, excludeTurns: true } : {}, s.codexModel ? { model: s.codexModel } : {},
            browser ? { config: { mcp_servers: { [browser.name]: { command: browser.command, args: browser.args, env: browser.env, default_tools_approval_mode: 'approve', tool_timeout_sec: 2 * ASK_MS / 1000 } } } } : {}));
          return { thread, models: models && models.data };
        })();
        const res = await Promise.race([handshake, expiry]);
        clearTimeout(timer);
        if (s.stopped || sessions.get(tabId) !== s) return REPLACED;
        s.codexModel = null;
        const ev = codexSession(res.thread, res.models);
        s.sessionId = ev.sessionId || null;
        s.handshaking = false;
        send(tabId, ev);
      } catch (e) {
        const detail = (e && e.message) || tailStderr(s) || 'app-server handshake failed';
        const authy = /auth|login|sign in|credential|unauthori|not logged/i.test(detail);
        if (s.stopped) return REPLACED;
        if (sessions.get(tabId) === s) await halt({ tabId });
        return failure(detail, authy, e, exeName, `an app-server answer to ${exeName} ${APP_SERVER_ARGS.join(' ')}`);
      }
      return { ok: true, transport, sessionId: s.sessionId };
    }

    // claude stream-json
    const userPinned = flags.includes('--session-id') || flags.includes('--resume') || flags.some((f) => /^--(session-id|resume)=/.test(f));
    const pinned = !userPinned && claudeSessionId ? String(claudeSessionId) : null;
    const args = claudeChatArgs({ userFlags: browser ? ['--mcp-config', browser.file, ...flags] : flags, sessionId: pinned });
    // A resumed chat names its session on the command line, and the CLI does
    // not repeat it until the first prompt of the new run. Without taking it
    // from the command here the session sat unnamed in the meantime, so a
    // reload rebuilt the tab with no session identity: the Sessions column
    // listed the same chat twice and opening it from there could not find the
    // tab that already had it.
    if (pinned) s.sessionId = pinned;
    else { const named = commandSessionId(command); if (named) s.sessionId = named; }
    try { s.child = spawnChild(exe, args, cwd, env); } catch (e) { return { ok: false, error: e.message }; }
    let reportedCost = flags.some((f) => /^--resume(?:=|$)/.test(f)) ? null : 0;
    let costSession = s.sessionId;
    s.framer = createFramer((ev) => {
      // Replies to Husk's own control requests. initialize carries claude's own
      // model list, the same one its /model menu shows; set_model answers here.
      if (ev && ev.type === 'control_response' && ev.response) {
        const rid = String(ev.response.request_id || '');
        const body = ev.response.response || {};
        if (rid === s.initId && Array.isArray(body.models) && body.models.length) {
          const available = body.models.filter((m) => m && m.value).map((m) => ({
            id: String(m.value), name: String(m.displayName || m.value), description: m.description ? String(m.description) : undefined,
            ...(m.resolvedModel ? { resolved: String(m.resolvedModel) } : {}),
            ...(Array.isArray(m.supportedEffortLevels) && m.supportedEffortLevels.length ? { efforts: m.supportedEffortLevels.map(String) } : {}),
          }));
          const extra = typeof usedModels === 'function' ? usedModels(command, available) : [];
          send(tabId, { type: 'session', models: { current: null, available: available.concat(extra) } });
          control(s, { subtype: 'get_settings' }).then((r) => {
            const effort = r && r.subtype === 'success' && r.response && r.response.applied && r.response.applied.effort;
            if (effort && !s.exited) send(tabId, { type: 'session', effort: String(effort) });
          });
        }
        const waiter = s.ctlWaiters && s.ctlWaiters.get(rid);
        if (waiter) { s.ctlWaiters.delete(rid); waiter(ev.response); }
        return;
      }
      // A subagent's messages share this stream; its result reaches the thread
      // through the parent's tool card, so its text, model and usage stay out.
      if (ev && ev.parent_tool_use_id && !isPermissionRequest(ev)) return;
      if (isPermissionRequest(ev)) {
        const r = ev.request || {};
        // Husk asks for itself when its own page tools need an answer.
        if (browser && ['open', 'look', 'act'].some((t) => r.tool_name === `mcp__${browser.name}__${t}`)) { writeLine(s, encodePermissionResponse(String(ev.request_id), true, r.input || {})); return; }
        // The card says "for this session", so every rule handed back is
        // scoped to the session, whatever destination the CLI proposed.
        const suggestions = Array.isArray(r.permission_suggestions)
          ? r.permission_suggestions.filter((p) => p && typeof p === 'object').map((p) => ({ ...p, destination: 'session' }))
          : [];
        s.permInputs.set(String(ev.request_id), { input: r.input || {}, suggestions });
      }
      // Claude never reports a context-window size, unlike codex. Derive the
      // composer meter from each assistant message's own usage: one model call,
      // so prompt + cache is the live occupancy, always within the window. The
      // result event is skipped on purpose; its usage is the turn total summed
      // across every internal tool-use call, which overshoots the window. Same
      // used = prompt + cache figure the status panel reads from the transcript.
      if (ev && ev.message && typeof ev.message.model === 'string' && ev.message.model && ev.message.model !== '<synthetic>') {
        if (s.model !== ev.message.model && typeof onModelUsed === 'function') onModelUsed(command, ev.message.model);
        s.model = ev.message.model;
      }
      const cu = ev && ev.message && ev.message.usage;
      if (cu) {
        const used = (cu.input_tokens || 0) + (cu.cache_creation_input_tokens || 0) + (cu.cache_read_input_tokens || 0);
        const size = used > 0 ? (windowFor(s.model || '', s.cwd, used) || 0) : 0;
        if (used > 0 && size > 0) send(tabId, { type: 'usage', used, size });
      }
      const events = normalizeClaudeEvent(ev);
      for (const ne of events) {
        if (ne.type === 'job') noteJob(s, ev); else noteOutput(s, ne);
        if (ne.type === 'session' && ne.sessionId) {
          if (costSession && costSession !== ne.sessionId) reportedCost = 0;
          costSession = ne.sessionId;
          s.sessionId = ne.sessionId;
        }
        if (ne.type === 'turn_end') {
          s.turnOpen = false;
          if (s.interrupted) { ne.stopReason = 'cancelled'; ne.isError = false; ne.text = undefined; }
          s.interrupted = false;
          if (Number.isFinite(ne.costUsd) && ne.costUsd >= 0) {
            const total = ne.costUsd;
            ne.costUsd = reportedCost === null ? undefined : Math.max(0, total - reportedCost);
            reportedCost = Math.max(reportedCost || 0, total);
          }
        }
      }
      // The CLI reports an API failure twice: as a synthetic assistant message and
      // again as the failed result. Hold synthetic text until the turn ends and
      // drop it when the failure carries the same words.
      const synthetic = ev && ev.type === 'assistant' && ev.message && ev.message.model === '<synthetic>';
      for (const ne of events) {
        if (synthetic && ne && ne.type === 'text_final') { (s.heldSynthetic = s.heldSynthetic || []).push(ne); continue; }
        if (ne && ne.type === 'turn_end' && s.heldSynthetic) {
          const failure = ne.isError && ne.text ? ne.text.trim() : '';
          for (const held of s.heldSynthetic) if (!failure || held.text.trim() !== failure) send(tabId, held);
          s.heldSynthetic = null;
        }
        if (ne && ne.type === 'permission') offer(s, tabId, ne); else send(tabId, ne);
      }
    }, (raw) => note(`claude non-json line: ${raw.slice(0, 200)}`));
    sessions.set(tabId, s);
    wireChild(s);
    // Without this handshake claude answers its own permission prompts with a
    // config-sourced deny and the chat silently loses every guarded tool.
    s.initId = 'init-' + Date.now().toString(36);
    s.ctlWaiters = new Map();
    writeLine(s, encodeInitialize(s.initId));
    return { ok: true, transport, sessionId: s.sessionId };
  }

  // Pasted images ride along as base64; a handful at most, each bounded, and
  // only their kinds and ids go into the replay log (the bytes would swamp it).
  const IMAGE_MAX = 6;
  const IMAGE_MAX_B64 = 8 * 1024 * 1024;
  function cleanImages(images) {
    if (!Array.isArray(images)) return [];
    const out = [];
    for (const im of images) {
      if (!im || typeof im.data !== 'string' || !im.data) continue;
      if (im.data.length > IMAGE_MAX_B64) continue;
      const mimeType = /^image\/[a-z0-9.+-]+$/i.test(String(im.mimeType || '')) ? String(im.mimeType) : 'image/png';
      out.push({ mimeType, data: im.data, ...(im.label ? { label: markLabel(im.label) } : {}) });
      if (out.length >= IMAGE_MAX) break;
    }
    return out;
  }
  // What the log keeps of an attachment: keepImage holds the picture and names it.
  function loggedImage(p) {
    let id = null;
    try { if (p.data && typeof keepImage === 'function') id = keepImage(p); } catch (_) {}
    return Object.assign({ mimeType: p.mimeType }, p.label ? { label: p.label } : {}, id ? { id } : {});
  }
  // Attachments that are words for the agent with no picture of their own.
  const labelled = (images) => (Array.isArray(images) ? images : []).filter((im) => im && im.label && !im.data).map((im) => ({ label: markLabel(im.label) }));

  // context is reference text Husk adds for the agent alone (what the Brain
  // recalled). It rides ahead of the prompt on the wire and stays out of the
  // replay log, so the thread shows what the user typed. after is the same kind of
  // text for a slash command, which has to come first.
  async function prompt({ tabId, text, images, context, after, notice, at } = {}) {
    const s = sessions.get(tabId);
    if (!s) return { ok: false, error: 'no chat session' };
    const body = String(text || '');
    const pics = cleanImages(images);
    if (!body.trim() && !pics.length) return { ok: false, error: 'empty prompt' };
    if (s.exited) return { ok: false, error: 'agent exited' };
    if ((s.transport === 'acp' || s.transport === 'codex') && !s.sessionId) return { ok: false, error: 'session not ready' };
    // An @name in it is text, not a file for the CLI to attach.
    const quoted = (words) => String(words).replace(/@(?=\S)/g, '\\@');
    const wire = context && body.trim() ? quoted(context) + '\n\n' + body : after ? body + '\n\n' + quoted(after) : body;
    const sentAt = Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : Date.now();
    // The renderer paints the user's bubble itself before calling here, so the
    // log takes it directly rather than echoing it back.
    const kept = [...pics, ...labelled(images)];
    const userEvent = Object.assign({ type: 'user', text: body, at: sentAt }, kept.length ? { images: kept.map(loggedImage) } : {});
    record(s, userEvent);
    try { if (typeof recordPrompt === 'function') recordPrompt(tabId, userEvent); } catch (_) {}
    // A quiet line under the prompt, in the thread and the replay log.
    if (notice) send(tabId, { type: 'status', text: String(notice) });
    if (s.transport === 'openai') {
      s.messages.push({ role: 'user', content: wire });
      s.turnOpen = true;
      s.abort = new AbortController();
      const started = Date.now();
      openaiTurn({ ...s.openai, messages: s.messages, signal: s.abort.signal },
        (ev) => { if (!s.stopped) send(tabId, normalizeClaudeEvent(ev)); },
        (err, r) => {
          s.turnOpen = false; s.abort = null;
          if (s.stopped) return;
          if (err) { send(tabId, normalizeClaudeEvent({ type: 'result', subtype: 'error', is_error: true, result: err.message })); return; }
          s.messages.push({ role: 'assistant', content: (r && r.text) || '' });
          send(tabId, normalizeClaudeEvent({ type: 'result', subtype: 'success', stop_reason: 'end_turn', duration_ms: Date.now() - started }));
        });
      return { ok: true };
    }
    if (s.transport === 'acp') {
      if (!s.sessionId) return { ok: false, error: 'session not ready' };
      s.turnOpen = true;
      send(tabId, { type: 'turn_start' });
      s.acp.prompt(s.sessionId, textPrompt(wire, pics))
        .then((res) => {
          s.turnOpen = false;
          send(tabId, { type: 'turn_end', stopReason: (res && res.stopReason) || 'end_turn' });
        })
        .catch((e) => {
          s.turnOpen = false;
          if (s.exited) return;
          send(tabId, { type: 'turn_end', stopReason: 'error', isError: true, text: (e && e.message) || 'prompt failed' });
        });
      return { ok: true };
    }
    if (s.transport === 'codex') {
      if (!s.sessionId) return { ok: false, error: 'session not ready' };
      s.turnOpen = true;
      // A model picked since the last turn rides on this one and holds from then on.
      const model = s.codexModel;
      const effort = s.codexEffort;
      s.codexModel = null;
      s.codexEffort = null;
      s.acp.request('turn/start', Object.assign({ threadId: s.sessionId, input: codexInput(wire, pics) }, model ? { model } : {}, effort ? { effort } : {}))
        .then((res) => { if (res && res.turn && s.turnOpen) codexTurn(s, res.turn.id); })
        .catch((e) => {
          s.turnOpen = false;
          if (s.exited) return;
          send(tabId, { type: 'turn_end', stopReason: 'error', isError: true, text: (e && e.message) || 'prompt failed' });
        });
      return { ok: true };
    }
    s.turnOpen = true;
    return { ok: writeLine(s, encodeUserMessage(wire, pics)) };
  }

  async function compact({ tabId } = {}) {
    const s = sessions.get(tabId);
    if (!s || s.exited) return { ok: false, code: 'not-ready', error: 'This chat is no longer running.' };
    if (s.turnOpen || s.compacting) return { ok: false, code: 'busy', error: 'Wait for the current reply to finish before compacting.' };
    if (s.transport === 'codex' && !s.compactUnsupported) {
      if (!s.sessionId) return { ok: false, error: 'This conversation is not ready yet.' };
      s.compacting = true; s.turnOpen = true;
      send(tabId, [{ type: 'turn_start' }, { type: 'compaction', phase: 'started' }, { type: 'status', text: 'Compacting conversation...' }]);
      try {
        await s.acp.request('thread/compact/start', { threadId: s.sessionId });
        return { ok: true };
      } catch (err) {
        s.compacting = false; s.turnOpen = false;
        if (err && (err.code === -32601 || /unknown method|method not found/i.test(err.message || ''))) s.compactUnsupported = true;
        const error = s.compactUnsupported ? 'This Codex version does not support compaction here. Update Codex or start a new conversation.' : (err && err.message) || 'Could not compact this conversation.';
        send(tabId, [{ type: 'compaction', phase: 'failed' }, { type: 'status', text: error }, { type: 'turn_end', isError: true, text: error }]);
        return { ok: false, code: s.compactUnsupported ? 'unsupported' : 'failed', error };
      }
    }
    const commands = [...s.log].reverse().find(e => Array.isArray(e.commands))?.commands || [];
    if (['claude', 'acp'].includes(s.transport) && commands.some(c => String(c.name || c).replace(/^\//, '') === 'compact')) return prompt({ tabId, text: '/compact' });
    return { ok: false, code: 'unsupported', error: 'This CLI does not advertise compaction in this chat.' };
  }

  // A turn Husk answered itself (a slash command run through the CLI's own
  // non-interactive form). It is logged like any other, so a reload keeps it.
  function local({ tabId, text, reply, isError } = {}) {
    const s = sessions.get(tabId);
    if (!s) return { ok: false, error: 'no chat session' };
    record(s, { type: 'user', text: String(text || '') });
    send(tabId, [
      { type: 'turn_start' },
      { type: 'text_final', text: String(reply || '') },
      { type: 'turn_end', stopReason: isError ? 'error' : 'end_turn', isError: !!isError },
    ]);
    return { ok: true };
  }

  async function cancel({ tabId } = {}) {
    const s = sessions.get(tabId);
    if (!s) return { ok: false };
    dropAsks(s);
    if (s.transport === 'openai') {
      if (s.abort) { try { s.abort.abort(); } catch (_) {} }
      s.turnOpen = false;
      return { ok: true };
    }
    if (s.transport === 'acp') {
      if (s.sessionId) s.acp.cancel(s.sessionId);
      return { ok: true };
    }
    if (s.transport === 'codex') {
      if (s.turnId) s.acp.request('turn/interrupt', { threadId: s.sessionId, turnId: s.turnId }).catch(() => {});
      else if (s.turnOpen) s.cancelWanted = true;
      return { ok: true };
    }
    s.interrupted = s.turnOpen;
    return { ok: writeLine(s, encodeInterrupt('i' + Date.now().toString(36))) };
  }

  async function permission({ tabId, requestId, optionId, answers } = {}) {
    const s = sessions.get(tabId);
    if (!s) return { ok: false, error: 'no chat session' };
    const id = String(requestId || '');
    if (s.asks.has(id)) { s.asks.get(id)(String(optionId || '')); return { ok: true }; }
    const all = String(optionId) === ALLOW_ALL;
    const answer = all ? onceOption(s, id) : optionId;
    if (s.transport === 'acp' || s.transport === 'codex') {
      const resolve = s.pendingPerms.get(id);
      if (!resolve) return { ok: false, error: 'unknown permission request' };
      s.pendingPerms.delete(id);
      resolve(answer === null || answer === undefined ? null : String(answer), answers);
    } else {
      const perm = s.permInputs.get(id);
      if (perm === undefined) return { ok: false, error: 'unknown permission request' };
      s.permInputs.delete(id);
      const choice = String(answer);
      const allow = choice === 'allow' || choice === 'allow-session';
      // AskUserQuestion is answered by returning the picks in updatedInput.answers
      // (keyed by question text and header), which claude reads as the tool result.
      const input = (allow && answers && typeof answers === 'object') ? { ...perm.input, answers } : perm.input;
      writeLine(s, encodePermissionResponse(id, allow, input, undefined, choice === 'allow-session' ? perm.suggestions : undefined));
    }
    if (s.cards) s.cards.delete(id);
    send(tabId, { type: 'permission_resolved', requestId: id, optionId: String(optionId) });
    if (all && !s.allowAll) {
      s.allowAll = true;
      send(tabId, { type: 'allow_all', on: true });
      // Whatever else was waiting is covered by the same answer.
      for (const other of [...(s.cards ? s.cards.keys() : [])]) permission({ tabId, requestId: other, optionId: ALLOW_ALL });
    }
    return { ok: true };
  }

  // Sends one request on claude's control channel. Resolves null with no answer.
  function control(s, request) {
    return new Promise((resolve) => {
      const rid = 'ctl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      const timer = setTimeout(() => { if (s.ctlWaiters) s.ctlWaiters.delete(rid); resolve(null); }, typeof controlTimeoutMs === 'number' ? controlTimeoutMs : 10000);
      if (timer.unref) timer.unref();
      if (!s.ctlWaiters) s.ctlWaiters = new Map();
      s.ctlWaiters.set(rid, (resp) => { clearTimeout(timer); resolve(resp); });
      if (!writeLine(s, { type: 'control_request', request_id: rid, request })) { clearTimeout(timer); s.ctlWaiters.delete(rid); resolve(null); }
    });
  }

  // setEffort changes how hard the model thinks, from the next message on.
  // Only levels the CLI listed for its models are accepted.
  async function setEffort({ tabId, effort } = {}) {
    const s = sessions.get(tabId);
    const level = String(effort || '').trim();
    if (!s || s.exited) return { ok: false, error: 'no chat session' };
    if (!(s.models || []).some((m) => Array.isArray(m.efforts) && m.efforts.includes(level))) return { ok: false, error: 'this CLI does not offer that effort level' };
    if (s.transport === 'codex') s.codexEffort = level;
    else {
      const res = await control(s, { subtype: 'apply_flag_settings', settings: { effortLevel: level } });
      if (!res || res.subtype !== 'success') return { ok: false, error: String((res && res.error) || 'the CLI did not answer') };
    }
    send(tabId, { type: 'session', effort: level });
    return { ok: true, effort: level };
  }

  // setModel switches the model the tab talks to. ACP agents take it live
  // (session/set_model); claude has no such call, so its child is restarted
  // with --model and --resume on the same session, which keeps the
  // conversation and the replay log.
  async function setModel({ tabId, modelId, modelName } = {}) {
    const s = sessions.get(tabId);
    const id = String(modelId || '').trim();
    if (!s) return { ok: false, error: 'no chat session' };
    if (!id) return { ok: false, error: 'model id required' };
    if (s.transport === 'acp') {
      if (!s.sessionId) return { ok: false, error: 'session not ready' };
      try { await s.acp.setModel(s.sessionId, id); } catch (e) { return { ok: false, error: (e && e.message) || 'the agent refused the model' }; }
      send(tabId, { type: 'session', model: String(modelName || id) });
      return { ok: true, transport: 'acp', model: id };
    }
    if (s.transport === 'codex') {
      s.codexModel = id;
      send(tabId, { type: 'session', model: String(modelName || id) });
      return { ok: true, transport: 'codex', model: id };
    }
    // claude takes set_model on its control channel and applies it from the
    // next turn; a CLI that does not answer is restarted under the model below.
    const live = await control(s, { subtype: 'set_model', model: id });
    if (live && live.subtype === 'success') {
      const applied = String((live.response && live.response.model) || id);
      send(tabId, { type: 'session', model: String(modelName || applied) });
      return { ok: true, transport: 'claude', model: applied };
    }
    if (live && live.subtype === 'error') return { ok: false, error: String(live.error || 'claude refused the model') };
    // No answer at all (an older CLI): restart under the model, same session.
    if (s.turnOpen) return { ok: false, error: 'wait for the current reply to finish, then switch' };
    const flags = userFlags(s.command).filter((f, i, arr) => !(f === '--model' || f.startsWith('--model=') || (i > 0 && arr[i - 1] === '--model')));
    const base = String(s.command || 'claude').trim().split(/\s+/)[0] || 'claude';
    const resume = s.sessionId;
    const withoutResume = flags.filter((f, i, arr) => !(f === '--resume' || f === '--session-id' || /^--(resume|session-id)=/.test(f) || (i > 0 && (arr[i - 1] === '--resume' || arr[i - 1] === '--session-id'))));
    const command = [base, ...withoutResume, '--model', id, ...(resume ? ['--resume', resume] : [])].join(' ');
    const log = s.log;
    const cwd = s.cwd;
    const res = await start({ tabId, command, cwd, keepLog: log });
    if (!res || !res.ok) return res;
    const ns = sessions.get(tabId);
    if (ns && resume) ns.sessionId = resume;
    send(tabId, { type: 'session', model: String(modelName || id) });
    return { ok: true, transport: 'claude', model: id, restarted: true };
  }

  function killTree(s) {
    const child = s.child;
    if (!child || s.exited) return;
    if (dying.has(child)) return;
    const pid = child.pid;
    const group = !isWin && pid > 1;
    try {
      if (group) toGroup(pid, 'SIGTERM');
      else child.kill();
    } catch (_) {
      try { child.kill(); } catch (_) {}
    }
    // The agent itself may leave at once while what it started stays, so the
    // whole group is ended whether or not the agent is still there.
    const now = () => {
      clearTimeout(timer);
      dying.delete(child);
      try {
        if (group) toGroup(pid, 'SIGKILL');
        else if (!s.exited) child.kill('SIGKILL');
      } catch (_) {}
    };
    // Held, so a process that only waits for this still sees it through.
    const timer = setTimeout(now, killAfter);
    dying.set(child, { now, alive: () => { if (!group) return !s.exited; try { toGroup(pid, 0); return true; } catch (_) { return false; } } });
  }

  // How many of those asked to end are still there.
  function ending() {
    return Array.from(dying.values()).filter((d) => d.alive()).length;
  }

  // Ends at once everything that was asked to end. For when Husk itself leaves,
  // and no timer of its own will run again.
  function reap() {
    for (const { now } of Array.from(dying.values())) now();
  }

  async function stop({ tabId } = {}) {
    const pending = startTokens.get(tabId);
    startTokens.delete(tabId);
    if (pending && pending.wake) pending.wake();
    return halt({ tabId });
  }

  async function halt({ tabId } = {}) {
    const s = sessions.get(tabId);
    if (!s) return { ok: true };
    endJobs(s);
    s.stopped = true;
    sessions.delete(tabId);
    if (s.abort) { try { s.abort.abort(); } catch (_) {} }
    try { if (s.child && s.child.stdin) s.child.stdin.end(); } catch (_) {}
    killTree(s);
    return { ok: true };
  }

  function stopAll() {
    for (const tabId of new Set([...sessions.keys(), ...startTokens.keys()])) stop({ tabId });
  }

  function info(tabId) {
    const s = sessions.get(tabId);
    return s ? { transport: s.transport, sessionId: s.sessionId, cwd: s.cwd, pid: s.child && s.child.pid, turnOpen: s.turnOpen, command: s.command, allowAll: !!s.allowAll } : null;
  }

  // list describes every live chat child with its replay log, for a reloaded
  // renderer to rebuild its tabs without restarting the agents.
  function list() {
    const out = [];
    for (const s of sessions.values()) {
      if (s.exited) continue;
      out.push({
        tabId: s.tabId, transport: s.transport, sessionId: s.sessionId, command: s.command, cwd: s.cwd,
        turnOpen: !!s.turnOpen, startedAt: s.startedAt, truncated: !!s.logTruncated,
        events: s.log.map((ev) => Object.assign({}, ev)),
      });
    }
    return out;
  }

  return { start, prompt, compact, local, cancel, permission, ask, say, allowAll, setModel, setEffort, stopJob, jobFile, stop, stopAll, reap, ending, info, list, size: () => sessions.size };
}

module.exports = { createChatRuntime };
