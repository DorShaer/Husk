// Renderer-safe API surface.
const { contextBridge, ipcRenderer, webUtils, webFrame } = require('electron');
const { extractRecap } = require('./lib/recap-extract');
const { fuzzyFilter, fuzzyMatch } = require('./lib/fuzzy');
const sessionView = require('./lib/session-view');
const paletteSearch = require('./lib/palette-search');
const workflowRegistry = require('./lib/workflow-registry');
const ghCli = require('./lib/gh-cli');
const artifactLedger = require('./lib/artifact-ledger');
const schedule_ = require('./lib/schedule');
const { highlight, highlightLines } = require('./lib/highlight');
const { parsePorcelain, statusBadge } = require('./lib/git-porcelain');
const { parseUnifiedDiff } = require('./lib/unified-diff');
const { parseLogRecords } = require('./lib/git-refs');
const { attribute } = require('./lib/change-attribution');
const { stripControls, hasControls, chatFileRef } = require('./lib/terminal-safe');
const { agentState, isLive: agentIsLive, ACTIVE_MS: AGENT_ACTIVE_MS } = require('./lib/agent-state');
const { setCustomClis, transportFor: chatTransportFor, commandSessionId: chatCommandSessionId } = require('./lib/chat-transport');
const { emptyThread: chatEmptyThread, reduceThread: chatReduceThread } = require('./lib/chat-events');

// Husk's default zoom (see src/lib/ui-zoom.js). User-driven zoom (Ctrl/Cmd
// +/-/0, View menu) layers on top of this, is saved, and is restored at launch.
// The renderer labels this level as its baseline.
const uiZoom = require('./lib/ui-zoom');
const HUSK_BASE_ZOOM = uiZoom.BASE_ZOOM;
try { webFrame.setZoomLevel(HUSK_BASE_ZOOM); } catch (_) {}

// Saving the zoom is debounced so holding Ctrl/Cmd + writes the config once.
let zoomSaveTimer = null;
function applyZoom(level) {
  webFrame.setZoomLevel(level);
  clearTimeout(zoomSaveTimer);
  zoomSaveTimer = setTimeout(() => {
    ipcRenderer.invoke('config:set', { uiZoom: uiZoom.zoomToStore(level) }).catch(() => {});
  }, 400);
  return level;
}

// Stamp the saved theme onto <body> the moment it is parsed, before the first
// paint. index.html ships a dark theme on the body tag as its static value, and
// the renderer only corrects it once config arrives over IPC, which is a frame or
// more later: long enough to show the wrong theme. Reading the theme synchronously
// here and writing it as soon as the element exists closes that window.
try {
  const boot = ipcRenderer.sendSync('config:boot-theme');
  // Restore the zoom the user picked last time, before the first paint.
  if (boot) {
    try { webFrame.setZoomLevel(uiZoom.startZoom(boot.uiZoom)); } catch (_) {}
  }
  if (boot && boot.theme) {
    const stamp = () => {
      if (!document.body) return false;
      document.body.dataset.theme = boot.theme;
      document.body.dataset.mode = boot.mode;
      if (boot.accent) document.body.dataset.accent = boot.accent;
      for (const [name, value] of Object.entries(boot.accentVars || {})) document.body.style.setProperty(name, value);
      return true;
    };
    if (!stamp()) {
      // <body> does not exist yet at document start, so catch it on insertion
      // rather than waiting for DOMContentLoaded, which can land after a paint.
      // Observe `document`, not `document.documentElement`: at this point the
      // latter can still be null, and observing null throws.
      const obs = new MutationObserver(() => { if (stamp()) obs.disconnect(); });
      obs.observe(document, { childList: true, subtree: true });
      // Backstop, in case the body somehow lands without a delivered mutation.
      document.addEventListener('DOMContentLoaded', () => { stamp(); obs.disconnect(); }, { once: true });
    }
  }
} catch (_) { /* the renderer still applies the theme from config on load */ }

// The window asks which protocol a CLI speaks, so it keeps the added ones too.
const heard = (config) => { setCustomClis(config && config.customClis); return config; };

contextBridge.exposeInMainWorld('husk', {
  diag: { longtask: (info) => ipcRenderer.send('diag:longtask', info) },
  foundation: {
    chooseScanner: () => ipcRenderer.invoke('scanner:choose'),
    removeScanner: () => ipcRenderer.invoke('scanner:remove'),
    importBundle: () => ipcRenderer.invoke('bundles:import'),
    bundleItems: (kind) => ipcRenderer.invoke('bundles:items', { kind }),
    exportBundle: (item) => ipcRenderer.invoke('bundles:export', item),
    onReview: (fn) => ipcRenderer.on('installReview:request', (_event, details) => fn(details)),
    answerReview: (answer) => ipcRenderer.invoke('installReview:answer', answer),
    library: () => ipcRenderer.invoke('scanner:library'),
    onLibrary: (fn) => ipcRenderer.on('scanner:libraryUpdated', (_event, snap) => fn(snap)),
  },

  pty: {
    // sessionId threads through every channel so multiple PTYs run in
    // parallel; when omitted the main process targets the active session.
    start: (opts) => ipcRenderer.invoke('pty:start', opts || {}),
    list: () => ipcRenderer.invoke('pty:list'),
    reattach: (opts) => ipcRenderer.invoke('pty:reattach', opts || {}),
    write: (data, sessionId) => ipcRenderer.send('pty:write', { data, sessionId }),
    resize: (size, sessionId) => ipcRenderer.send('pty:resize', Object.assign({ sessionId }, size)),
    restart: (opts) => ipcRenderer.invoke('pty:restart', opts || {}),
    close: (sessionId) => ipcRenderer.invoke('pty:close', sessionId),
    setActive: (sessionId) => ipcRenderer.invoke('pty:setActive', sessionId),
    onData: (cb) => ipcRenderer.on('pty:data', (_e, p) => cb(p.sessionId, p.data)),
    onExit: (cb) => ipcRenderer.on('pty:exit', (_e, p) => cb(p.sessionId, p.code)),
    onMouseMode: (cb) => ipcRenderer.on('pty:mouse-mode', (_e, p) => cb(p.sessionId, p.on)),
    wheel: (payload, sessionId) => ipcRenderer.send('pty:wheel', Object.assign({ sessionId }, payload)),
  },
  // Chat mode: the agent CLI runs headlessly over its machine protocol (ACP or
  // claude stream-json) and the renderer paints the thread itself. tabId is the
  // same id the tab's PTY would use; the two modes never run at once per tab.
  chat: {
    // 'acp' | 'claude' | null (null: this CLI has no protocol, Terminal only).
    transportFor: (command) => { try { return chatTransportFor(command); } catch (_) { return null; } },
    // The claude session a command names (--resume/--session-id), or null.
    commandSessionId: (command) => { try { return chatCommandSessionId(command); } catch (_) { return null; } },
    // Pure thread state helpers (see src/lib/chat-events.js for the event model).
    emptyThread: () => chatEmptyThread(),
    reduce: (state, event) => chatReduceThread(state, event),
    // -> { ok, transport, sessionId, error? }
    start: (opts) => ipcRenderer.invoke('chat:start', opts || {}),
    // Live chat children with their replay logs, for rebuilding tabs after a
    // renderer reload. -> { ok, sessions: [{ tabId, transport, sessionId, command, cwd, turnOpen, events }] }
    list: () => ipcRenderer.invoke('chat:list'),
    // A picture sent earlier, by the id its event carries -> data URL | null
    sentImage: (id) => ipcRenderer.invoke('chat:sentImage', String(id || '')),
    // Past session log as chat events, for resuming into Chat view with the
    // conversation shown. { agent, sessionId, cwd } -> { ok, agent, events, error? }
    history: (opts) => ipcRenderer.invoke('chat:history', opts || {}),
    // A discussion as text for another CLI. { tabId } | { agent, sessionId, cwd }
    // -> { ok, mode, context, from, turns, error? }
    handoff: (src) => ipcRenderer.invoke('chat:handoff', src || {}),
    handoffTo: (opts) => ipcRenderer.invoke('chat:handoffTo', opts || {}),
    // { tabId, text, images? [{ mimeType, data (base64) }] } -> { ok, error? }
    prompt: (opts) => ipcRenderer.invoke('chat:prompt', opts || {}),
    // { tabId } -> { ok }
    compact: (opts) => ipcRenderer.invoke('chat:compact', opts || {}),
    cancel: (opts) => ipcRenderer.invoke('chat:cancel', opts || {}),
    // { tabId, requestId, optionId } -> { ok }
    permission: (opts) => ipcRenderer.invoke('chat:permission', opts || {}),
    allowAll: (opts) => ipcRenderer.invoke('chat:allowAll', opts || {}),
    // Work beside the reply. { tabId, id } -> { ok, error? } and { ok, text, cut, error? }
    stopJob: (opts) => ipcRenderer.invoke('chat:stopJob', opts || {}),
    jobOutput: (opts) => ipcRenderer.invoke('chat:jobOutput', opts || {}),
    // { tabId, modelId, modelName } -> { ok, transport, model, restarted?, error? }
    setModel: (opts) => ipcRenderer.invoke('chat:setModel', opts || {}),
    setEffort: (opts) => ipcRenderer.invoke('chat:setEffort', opts || {}),
    // { tabId } -> { ok }
    stop: (opts) => ipcRenderer.invoke('chat:stop', opts || {}),
    // cb(tabId, event) for every normalized chat event.
    onEvent: (cb) => ipcRenderer.on('chat:event', (_e, p) => cb(p.tabId, p.event)),
    // cb(tabId, code) when the agent process ends.
    onExit: (cb) => ipcRenderer.on('chat:exit', (_e, p) => cb(p.tabId, p.code)),
  },
  // BYOK: list an OpenAI-compatible endpoint's models for the picker.
  openai: {
    models: (opts) => ipcRenderer.invoke('openai:models', opts || {}),
  },
  // Bug reports and feature requests: prefilled GitHub issue links.
  feedback: {
    url: (kind) => ipcRenderer.invoke('feedback:url', { kind }),
    open: (kind) => ipcRenderer.invoke('feedback:open', { kind }),
  },
  // Extract the agent's recap line from rendered grid rows (pure, in-process).
  recap: {
    extract: (rows) => { try { return extractRecap(rows); } catch (_) { return null; } },
  },
  // Pure text helpers for the Files command-center, run in-process (no IPC):
  // fuzzy file search, syntax highlighting, and git porcelain parsing.
  text: {
    fuzzyFilter: (query, items, keyName) => {
      try { return fuzzyFilter(query, items, keyName ? (it) => it[keyName] : undefined); }
      catch (_) { return items || []; }
    },
    // Scores one candidate and reports which glyphs matched, so a list can mark
    // them. Null means the query is not a subsequence of the target.
    fuzzyMatch: (query, target) => { try { return fuzzyMatch(query, target); } catch (_) { return null; } },
    highlight: (code, lang) => { try { return highlight(code, lang); } catch (_) { return null; } },
    highlightLines: (code, lang) => { try { return highlightLines(code, lang); } catch (_) { return null; } },
    parseGitStatus: (porcelain) => { try { return parsePorcelain(porcelain); } catch (_) { return []; } },
    parseDiff: (text) => { try { return parseUnifiedDiff(text); } catch (_) { return { files: [] }; } },
    parseLog: (text) => { try { return parseLogRecords(text); } catch (_) { return []; } },
    // Keyed by relative path as a plain object, because a Map does not survive
    // the bridge.
    attributeChanges: (input) => { try { return Object.fromEntries(attribute(input)); } catch (_) { return {}; } },
    gitBadge: (status) => { try { return statusBadge(status); } catch (_) { return ''; } },
    // Guards for text on its way to a live agent's terminal. They fail closed:
    // an error strips everything rather than passing the original through,
    // because the original is the thing being guarded against.
    stripControls: (s) => { try { return stripControls(s); } catch (_) { return ''; } },
    hasControls: (s) => { try { return hasControls(s); } catch (_) { return true; } },
    chatFileRef: (p) => { try { return chatFileRef(p); } catch (_) { return ''; } },
  },
  // The universal search palette's ranking. Pure, run in-process. Takes plain
  // {section,label,sub} entries and hands back positions into that same array,
  // so the row's own click handler never has to cross this boundary.
  paletteSearch: {
    rank: (query, entries, opts) => {
      try { return paletteSearch.rank(query, entries, opts); } catch (_) { return []; }
    },
  },
  // The Sessions roster's view model: filtering, threading, grouping and the
  // label formats. Pure, run in-process, clock injected by the caller.
  sessionView: {
    buildView: (list, ctx) => {
      try { return sessionView.buildView(list, ctx); }
      catch (_) { return { groups: [], olderCount: 0, flat: false, hits: new Map(), total: 0, shown: 0 }; }
    },
    signal: (s, ctx) => { try { return sessionView.signal(s, ctx); } catch (_) { return null; } },
    scent: (s, sig, names) => { try { return sessionView.scent(s, sig, names); } catch (_) { return ''; } },
    titleOf: (s, names) => { try { return sessionView.titleOf(s, names); } catch (_) { return ''; } },
    disambiguateTitles: (items) => { try { return sessionView.disambiguateTitles(items); } catch (_) { return []; } },
    sessionCwd: (s) => { try { return sessionView.sessionCwd(s); } catch (_) { return ''; } },
    basename: (p) => { try { return sessionView.basename(p); } catch (_) { return ''; } },
    agentLabel: (v) => { try { return sessionView.agentLabel(v); } catch (_) { return 'Agent'; } },
    inCurrentProject: (s, cwd) => { try { return sessionView.inCurrentProject(s, cwd); } catch (_) { return false; } },
    threadKey: (s, names) => { try { return sessionView.threadKey(s, names); } catch (_) { return ''; } },
    formatWhen: (ms, now) => { try { return sessionView.formatWhen(ms, now); } catch (_) { return { label: '', title: '' }; } },
    formatDuration: (a, b) => { try { return sessionView.formatDuration(a, b); } catch (_) { return ''; } },
    formatSize: (n) => { try { return sessionView.formatSize(n); } catch (_) { return ''; } },
    isDeletable: (s) => { try { return sessionView.isDeletable(s); } catch (_) { return false; } },
  },
  config: {
    get: () => ipcRenderer.invoke('config:get').then(heard),
    recovery: () => ipcRenderer.invoke('config:recovery'),
    set: (partial) => ipcRenderer.invoke('config:set', partial).then(heard),
  },
  models: {
    list: (opts) => ipcRenderer.invoke('models:list', opts || {}),   // opts.command targets a specific vendor
  },
  stats: { get: () => ipcRenderer.invoke('stats:get') },
  // Plan windows and the user's daily count, for the usage bell.
  usage: {
    get: () => ipcRenderer.invoke('usage:get'),
    onDaily: (cb) => ipcRenderer.on('usage:daily', (_e, p) => cb(p)),
  },
  skills: {
    list: () => ipcRenderer.invoke('skills:list'),
    read: (mdPath) => ipcRenderer.invoke('skills:read', mdPath),
    toggle: (arg) => ipcRenderer.invoke('skills:toggle', typeof arg === 'string' ? { dirName: arg } : (arg || {})),
    create: (payload) => ipcRenderer.invoke('skills:create', payload),
  },
  sessions: {
    list: (opts) => ipcRenderer.invoke('sessions:list', opts || {}),
    resolveLiveTitle: (payload) => ipcRenderer.invoke('sessions:resolveLiveTitle', payload),
    rename: (payload) => ipcRenderer.invoke('sessions:rename', payload),
    resumeCommand: (payload) => ipcRenderer.invoke('sessions:resumeCommand', payload),
    delete: (items, opts) => ipcRenderer.invoke('sessions:delete', { items, confirm: !(opts && opts.confirmed) }),
  },
  // Agents a chat started that keep working on their own. Distinct from
  // `agents` below, which detects which agent CLIs are installed, and from the
  // Agents page, which edits reusable agent definitions.
  auth: {
    status: (opts) => ipcRenderer.invoke('auth:status', opts || {}),
  },
  bgAgents: {
    list: (payload) => ipcRenderer.invoke('bgAgents:list', payload || {}),
    peek: (payload) => ipcRenderer.invoke('bgAgents:peek', payload || {}),
    openCommand: (payload) => ipcRenderer.invoke('bgAgents:openCommand', payload || {}),
    stop: (id) => ipcRenderer.invoke('bgAgents:control', { action: 'stop', id }),
    remove: (id) => ipcRenderer.invoke('bgAgents:control', { action: 'remove', id }),
  },
  plugins: {
    list: () => ipcRenderer.invoke('plugins:list'),
    catalog: () => ipcRenderer.invoke('plugins:catalog'),
    run: (action, id) => ipcRenderer.invoke('plugins:run', { action, id }),
    files: (id) => ipcRenderer.invoke('plugins:files', { id }),
    readFile: (id, relPath) => ipcRenderer.invoke('plugins:readFile', { id, relPath }),
    writeFile: (id, relPath, content) => ipcRenderer.invoke('plugins:writeFile', { id, relPath, content }),
    openFolder: (id) => ipcRenderer.invoke('plugins:openFolder', { id }),
  },
  prompts: {
    list: () => ipcRenderer.invoke('prompts:list'),
    create: (payload) => ipcRenderer.invoke('prompts:create', payload),
    update: (payload) => ipcRenderer.invoke('prompts:update', payload),
    delete: (mdPath) => ipcRenderer.invoke('prompts:delete', mdPath),
  },
  // A shell in the same window. Only asks the main process what a new shell
  // should be and where it should open; everything after that is the pty
  // bridge above, unchanged.
  terminal: {
    defaults: () => ipcRenderer.invoke('terminal:defaults'),
  },
  projects: {
    list: () => ipcRenderer.invoke('projects:list'),
    state: () => ipcRenderer.invoke('projects:state'),
    inspect: (id) => ipcRenderer.invoke('projects:inspect', id),
    markViewed: (id) => ipcRenderer.invoke('projects:markViewed', id),
    create: (payload) => ipcRenderer.invoke('projects:create', payload),
    setActive: (id) => ipcRenderer.invoke('projects:setActive', id),
    clearActive: () => ipcRenderer.invoke('projects:clearActive'),
    delete: (id) => ipcRenderer.invoke('projects:delete', id),
  },
  fs: {
    open: (p) => ipcRenderer.invoke('fs:open', p),
    chatImage: (opts) => ipcRenderer.invoke('chat:image', opts || {}),
    openFromChat: (opts) => ipcRenderer.invoke('fs:openFromChat', opts || {}),
    dropFile: (payload) => ipcRenderer.invoke('fs:dropFile', payload),
    listDir: (dir, showHidden) => ipcRenderer.invoke('fs:listDir', { dir, showHidden }),
    home: () => ipcRenderer.invoke('fs:home'),
    checkFolder: (dir) => ipcRenderer.invoke('fs:checkFolder', dir),
    recreateFolder: (dir) => ipcRenderer.invoke('fs:recreateFolder', dir),
    indexFiles: (root, showHidden) => ipcRenderer.invoke('fs:indexFiles', { root, showHidden }),
    readFile: (root, rel) => ipcRenderer.invoke('fs:readFile', { root, rel }),
    writeFile: (opts) => ipcRenderer.invoke('fs:writeFile', opts || {}),
    gitStatus: (root) => ipcRenderer.invoke('fs:gitStatus', { root }),
    gitDiff: (root, rel) => ipcRenderer.invoke('fs:gitDiff', { root, rel }),
  },
  // Source control: one call per git: channel, each carrying an object payload
  // so main can check every field before it builds argv. Reads hand back raw
  // git text and the renderer parses it in-process through text.parseDiff and
  // text.parseGitStatus, so painting a diff costs no second round trip and the
  // renderer and main share the same parser.
  git: {
    repo: (root) => ipcRenderer.invoke('git:repo', { root }),
    // What the side panel tells of a branch, see src/lib/branch-story.js.
    story: (root) => ipcRenderer.invoke('git:story', { root }),
    push: (root, opts) => ipcRenderer.invoke('git:push', Object.assign({ root }, opts || {})),
    status: (root) => ipcRenderer.invoke('git:status', { root }),
    diff: (root, opts) => ipcRenderer.invoke('git:diff', Object.assign({ root }, opts || {})),
    image: (root, rel) => ipcRenderer.invoke('git:image', { root, rel }),
    stage: (root, paths) => ipcRenderer.invoke('git:stage', { root, paths }),
    unstage: (root, paths) => ipcRenderer.invoke('git:unstage', { root, paths }),
    hunk: (root, opts) => ipcRenderer.invoke('git:hunk', Object.assign({ root }, opts || {})),
    discard: (root, opts) => ipcRenderer.invoke('git:discard', Object.assign({ root }, opts || {})),
    stashPop: (root, ref) => ipcRenderer.invoke('git:stashPop', { root, ref }),
    commit: (root, opts) => ipcRenderer.invoke('git:commit', Object.assign({ root }, opts || {})),
    branches: (root) => ipcRenderer.invoke('git:branches', { root }),
    switch: (root, branch) => ipcRenderer.invoke('git:switch', { root, branch }),
    createBranch: (root, name, from, checkout) => ipcRenderer.invoke('git:createBranch', { root, name, from, checkout }),
    deleteBranch: (root, opts) => ipcRenderer.invoke('git:deleteBranch', Object.assign({ root }, opts || {})),
    log: (root, opts) => ipcRenderer.invoke('git:log', Object.assign({ root }, opts || {})),
    show: (root, sha) => ipcRenderer.invoke('git:show', { root, sha }),
    fetch: (root, remote) => ipcRenderer.invoke('git:fetch', { root, remote }),
    openRemote: (root, opts) => ipcRenderer.invoke('git:openRemote', Object.assign({ root }, opts || {})),
    available: (refresh = false) => ipcRenderer.invoke('git:available', { refresh }),
    init: (root, confirm) => ipcRenderer.invoke('git:init', { root, confirm }),
    watch: (root) => ipcRenderer.invoke('git:watch', { root }),
    unwatch: (root) => ipcRenderer.invoke('git:unwatch', { root }),
    onChanged: (cb) => ipcRenderer.on('git:changed', (_e, p) => cb(p)),
  },
  // The page beside a chat. Keys are tab ids; rects and points are in CSS pixels.
  preview: {
    probe: (opts) => ipcRenderer.invoke('preview:probe', opts || {}),
    options: (opts) => ipcRenderer.invoke('preview:options', opts || {}),
    run: (opts) => ipcRenderer.invoke('preview:run', opts || {}),
    site: (opts) => ipcRenderer.invoke('preview:site', opts || {}),
    address: (opts) => ipcRenderer.invoke('preview:address', opts || {}),
    web: (opts) => ipcRenderer.invoke('preview:web', opts || {}),
    current: (key) => ipcRenderer.invoke('preview:current', key),
    show: (opts) => ipcRenderer.invoke('preview:show', opts || {}),
    shot: (key) => ipcRenderer.invoke('preview:shot', key),
    copy: (key) => ipcRenderer.invoke('preview:copy', key),
    stop: (key) => ipcRenderer.invoke('preview:stop', key),
    survey: (key) => ipcRenderer.invoke('preview:survey', key),
    place: (opts) => ipcRenderer.send('preview:place', opts || {}),
    hide: () => ipcRenderer.send('preview:hide'),
    drop: (key) => ipcRenderer.send('preview:drop', key),
    hold: (key, on, touched) => ipcRenderer.send('preview:hold', { key, on, touched }),
    go: (key, action) => ipcRenderer.send('preview:go', { key, action }),
    input: (key, event) => ipcRenderer.send('preview:input', { key, event }),
    size: (key, size) => ipcRenderer.send('preview:size', { ...size, key }),
    watch: (key, on) => ipcRenderer.send('preview:watch', { key, on }),
    drawn: (key) => ipcRenderer.send('preview:drawn', key),
    reply: (key, answer) => ipcRenderer.send('preview:reply', { ...answer, key }),
    leaveAnyway: (key) => ipcRenderer.send('preview:leaveAnyway', key),
    embed: (key, host) => ipcRenderer.send('preview:embed', { key, host }),
    focus: (key) => ipcRenderer.send('preview:focus', key),
    onEvent: (cb) => ipcRenderer.on('preview:event', (_e, p) => cb(p.key, p.event)),
  },
  // The isolated browser websites open in: what it still needs, getting it, removing it.
  browser: {
    status: () => ipcRenderer.invoke('browser:status'),
    prepare: () => ipcRenderer.invoke('browser:prepare'),
    remove: () => ipcRenderer.invoke('browser:remove'),
  },
  folderChanges: {
    begin: (root) => ipcRenderer.invoke('folderChanges:begin', { root }),
    finish: (root, id) => ipcRenderer.invoke('folderChanges:finish', { root, id }),
    status: (root) => ipcRenderer.invoke('folderChanges:status', { root }),
    diff: (root, rel) => ipcRenderer.invoke('folderChanges:diff', { root, rel }),
  },
  context: {
    list: () => ipcRenderer.invoke('context:list'),
    remove: (filePath) => ipcRenderer.invoke('context:remove', filePath),
  },
  agents: {
    state: (state, opts) => { try { return agentState(state, opts || {}); } catch (_) { return 'done'; } },
    isLive: (state) => { try { return agentIsLive(state); } catch (_) { return false; } },
    // How long work may go without writing before it no longer reads as working.
    activeMs: AGENT_ACTIVE_MS,
    detect: () => ipcRenderer.invoke('agents:detect'),
    // A CLI Husk does not know: { command, label, anyway }. Both answer with the config as it is then.
    add: (cli) => ipcRenderer.invoke('clis:add', cli || {}).then((r) => { if (r && r.config) heard(r.config); return r; }),
    remove: (command) => ipcRenderer.invoke('clis:remove', { command }).then((r) => { if (r && r.config) heard(r.config); return r; }),
    install: (id) => ipcRenderer.invoke('agents:install', { id }),
    authCommand: (command, verb) => ipcRenderer.invoke('agents:authCommand', { command, verb }),
    onInstallProgress: (cb) => ipcRenderer.on('agents:install:progress', (_e, p) => cb(p)),
  },
  // The artifact ledger: what runs left behind, from the two stores that
  // already hold it. Pure and in-process; the rows come from workflows:runs and
  // autopilot:history, so this adds no new way to reach the disk.
  artifacts: {
    build: (workflowRuns, autopilotRuns) => {
      try { return artifactLedger.buildLedger({ workflowRuns, autopilotRuns }); } catch (_) { return []; }
    },
    filter: (rows, opts) => { try { return artifactLedger.filterLedger(rows, opts); } catch (_) { return []; } },
    summarise: (rows) => { try { return artifactLedger.summarise(rows); } catch (_) { return { runs: 0 }; } },
  },
  // The Brain: what Husk remembers and recalls into a prompt (src/lib/brain.js).
  // graph -> { ok, scope, scopeName, enabled, nodes, edges }. onActivity fires
  // with { kind: 'recall'|'capture'|'learn'|'idle', ids, busy } as it works.
  // The background image. choose opens the system picker in main; every call
  // resolves to { ok, background: { hash, ext, dim, blur } | null, error? }.
  background: {
    choose: () => ipcRenderer.invoke('background:choose'),
    remove: () => ipcRenderer.invoke('background:remove'),
    setDisplay: (display) => ipcRenderer.invoke('background:setDisplay', display || {}),
  },
  brain: {
    graph: (opts) => ipcRenderer.invoke('brain:graph', opts || {}),
    addNote: (opts) => ipcRenderer.invoke('brain:addNote', opts || {}),
    addRule: (opts) => ipcRenderer.invoke('brain:addRule', opts || {}),
    rule: (id, patch) => ipcRenderer.invoke('brain:rule', Object.assign({}, patch, { id })),
    addFiles: (opts) => ipcRenderer.invoke('brain:addFiles', opts || {}),
    addImage: (opts) => ipcRenderer.invoke('brain:addImage', opts || {}),
    remove: (id) => ipcRenderer.invoke('brain:remove', { id }),
    pin: (id, pinned) => ipcRenderer.invoke('brain:pin', { id, pinned }),
    setEnabled: (on) => ipcRenderer.invoke('brain:setEnabled', { on }),
    onActivity: (cb) => ipcRenderer.on('brain:activity', (_e, payload) => cb(payload)),
  },
  // Recurring runs. The rules about when one fires live in schedule.js and run
  // in the main process; `describe` is the same wording, computed in-process so
  // a row and a form never disagree about what a recurrence says.
  schedules: {
    list: () => ipcRenderer.invoke('schedules:list'),
    save: (schedule) => ipcRenderer.invoke('schedules:save', { schedule }),
    remove: (id) => ipcRenderer.invoke('schedules:remove', { id }),
    runNow: (id) => ipcRenderer.invoke('schedules:runNow', { id }),
    describe: (schedule) => { try { return schedule_.describe(schedule); } catch (_) { return ''; } },
    nextRunAt: (schedule, now) => { try { return schedule_.nextRunAt(schedule, now); } catch (_) { return null; } },
  },
  // GitHub, read through the gh CLI. Husk stores no credential: gh is already
  // logged in, and every call borrows that for one command. `filter` and
  // `labels` are pure and run in-process, so typing in the search box is not a
  // round trip and never a request to GitHub.
  github: {
    available: () => ipcRenderer.invoke('github:available'),
    repo: (cwd) => ipcRenderer.invoke('github:repo', { cwd }),
    pulls: (opts) => ipcRenderer.invoke('github:pulls', opts || {}),
    issues: (opts) => ipcRenderer.invoke('github:issues', opts || {}),
    filter: (rows, query) => { try { return ghCli.filterRows(rows, query); } catch (_) { return []; } },
    labels: (rows) => { try { return ghCli.labelCounts(rows); } catch (_) { return []; } },
  },
  // The marketplace: catalogs of workflows other people publish. `fetch` hands
  // back a validated index or a refusal, never the bytes it read, and
  // `artifact` hands back exactly what picking a file off disk would have, so
  // the install sheet behind it is the one that already exists.
  registry: {
    list: () => ipcRenderer.invoke('registry:list'),
    add: (url) => ipcRenderer.invoke('registry:add', { url }),
    remove: (url) => ipcRenderer.invoke('registry:remove', { url }),
    fetch: (url) => ipcRenderer.invoke('registry:fetch', { url }),
    // Filtering and tallying a catalog already in hand. Pure, run in-process:
    // a keystroke in the search box must not be an IPC round trip.
    search: (entries, query, tag) => {
      try { return workflowRegistry.searchEntries(entries, query, tag); } catch (_) { return []; }
    },
    tags: (entries) => {
      try { return workflowRegistry.tagCounts(entries); } catch (_) { return []; }
    },
  },
  workflows: {
    list: () => ipcRenderer.invoke('workflows:list'),
    create: (payload) => ipcRenderer.invoke('workflows:create', payload),
    // Duplicating has its own channel rather than going through create with a
    // copied record, so an imported workflow's origin travels with the copy
    // while its consent does not.
    duplicate: (workflowId) => ipcRenderer.invoke('workflows:duplicate', { workflowId }),
    update: (payload) => ipcRenderer.invoke('workflows:update', payload),
    delete: (id) => ipcRenderer.invoke('workflows:delete', id),
    // Tidy coordinates for a graph, computed from its own shape. Read-only:
    // nothing is saved until the user saves the workflow that asked.
    layout: (graph) => ipcRenderer.invoke('workflows:layout', { graph }),
    // opts.cwd binds this run to a directory. An imported workflow is refused
    // without one; a workflow authored here ignores it and keeps the fallback
    // chain it always had, so the existing single-argument call sites are
    // unchanged.
    run: (id, opts) => ipcRenderer.invoke('workflows:run', id, opts || {}),
    stop: (runId) => ipcRenderer.invoke('workflows:stop', runId),
    generateStepPrompt: (desc) => ipcRenderer.invoke('workflows:generateStepPrompt', desc),
    getSessionContext: () => ipcRenderer.invoke('workflows:getSessionContext'),
    // Scrollback for one node, and the run in flight. Together these let the run
    // survive a reload and let a node's terminal be opened at any time.
    nodeLog: (runId, nodeId) => ipcRenderer.invoke('workflows:nodeLog', { runId, nodeId }),
    activeRun: () => ipcRenderer.invoke('workflows:activeRun'),
    runs: () => ipcRenderer.invoke('workflows:runs'),
    onNodeStart: (cb) => ipcRenderer.on('wf:node:start', (_e, d) => cb(d)),
    onNodeActivity: (cb) => ipcRenderer.on('wf:node:activity', (_e, d) => cb(d)),
    onNodeDone: (cb) => ipcRenderer.on('wf:node:done', (_e, d) => cb(d)),
    onEdgeTaken: (cb) => ipcRenderer.on('wf:edge:taken', (_e, d) => cb(d)),
    onRunDone: (cb) => ipcRenderer.on('wf:run:done', (_e, d) => cb(d)),

    // Portable workflows: one file you can commit, and someone else's file
    // read on this machine before it runs anything.
    //
    // Every one of these resolves rather than rejects. A refusal comes back as
    // { ok: false, stage, code, message, detail } with a code the install
    // sheet keys its title and its recovery advice off, and the codes from
    // stage "validate" are the artifact validator's own closed enum passed
    // through untouched. A surface that catches instead of branching on ok
    // will render nothing at all on the paths that matter most.
    export: (payload) => ipcRenderer.invoke('workflows:export', payload || {}),
    artifactRead: (payload) => ipcRenderer.invoke('workflows:artifactRead', payload || {}),
    pickArtifactFile: () => ipcRenderer.invoke('workflows:pickArtifactFile'),
    preflight: (payload) => ipcRenderer.invoke('workflows:preflight', payload || {}),
    install: (payload) => ipcRenderer.invoke('workflows:install', payload || {}),
    // Every sidecar row in one call, because the grid paints every card in one
    // pass and a per-card round trip would be one IPC hop per workflow on
    // every repaint.
    sidecars: () => ipcRenderer.invoke('workflows:sidecars'),
    // The local run figures for every workflow, in one call for the same
    // reason. A workflow with no finished run of its current graph is absent
    // from the map rather than present and empty.
    receipts: () => ipcRenderer.invoke('workflows:receipts'),
    consent: (workflowId) => ipcRenderer.invoke('workflows:consent', { workflowId }),
  },
  profiles: {
    list: () => ipcRenderer.invoke('profiles:list'),
    create: (payload) => ipcRenderer.invoke('profiles:create', payload),
    update: (payload) => ipcRenderer.invoke('profiles:update', payload),
    delete: (id) => ipcRenderer.invoke('profiles:delete', id),
    activate: (id) => ipcRenderer.invoke('profiles:activate', id),
    setActive: (ids) => ipcRenderer.invoke('profiles:setActive', ids),
    deactivate: (id) => ipcRenderer.invoke('profiles:deactivate', id),
    generate: (description) => ipcRenderer.invoke('profiles:generate', description),
    listImportableAgents: () => ipcRenderer.invoke('profiles:listImportableAgents'),
    importAgents: (picks, activate) => ipcRenderer.invoke('profiles:importAgents', { picks, activate: !!activate }),
  },
  repoAgents: {
    pickDir: () => ipcRenderer.invoke('repoAgents:pickDir'),
    scan: (root) => ipcRenderer.invoke('repoAgents:scan', { root }),
    install: (opts) => ipcRenderer.invoke('repoAgents:install', opts || {}),
  },
  repoMcp: {
    pickDir: () => ipcRenderer.invoke('repoMcp:pickDir'),
    scan: (root) => ipcRenderer.invoke('repoMcp:scan', { root }),
    build: (dir) => ipcRenderer.invoke('repoMcp:build', { dir }),
    install: (opts) => ipcRenderer.invoke('repoMcp:install', opts || {}),
  },
  autopilot: {
    start: (opts) => ipcRenderer.invoke('autopilot:start', opts || {}),
    startCollab: (opts) => ipcRenderer.invoke('autopilot:startCollab', opts || {}),
    billingMode: () => ipcRenderer.invoke('autopilot:billingMode'),
    event: (event) => ipcRenderer.invoke('autopilot:event', event || {}),
    nudge: (payload) => ipcRenderer.invoke('autopilot:nudge', payload || {}),
    cancel: (detail) => ipcRenderer.invoke('autopilot:cancel', detail || {}),
    end: (detail) => ipcRenderer.invoke('autopilot:end', detail || {}),
    status: (payload) => ipcRenderer.invoke('autopilot:status', payload || {}),
    list: () => ipcRenderer.invoke('autopilot:list'),
    revert: (opts) => ipcRenderer.invoke('autopilot:revert', opts || {}),
    summary: (opts) => ipcRenderer.invoke('autopilot:summary', opts || {}),
    liveDiff: (opts) => ipcRenderer.invoke('autopilot:liveDiff', opts || {}),
    history: (opts) => ipcRenderer.invoke('autopilot:history', opts || {}),
    deleteRun: (opts) => ipcRenderer.invoke('autopilot:deleteRun', opts || {}),
    applyCheck: (opts) => ipcRenderer.invoke('autopilot:applyCheck', opts || {}),
    applyRun: (opts) => ipcRenderer.invoke('autopilot:applyRun', opts || {}),
    discardRun: (opts) => ipcRenderer.invoke('autopilot:discardRun', opts || {}),
    retained: () => ipcRenderer.invoke('autopilot:retained'),
    receipt: (opts) => ipcRenderer.invoke('autopilot:receipt', opts || {}),
    transcript: (opts) => ipcRenderer.invoke('autopilot:transcript', opts || {}),
    fileDiff: (opts) => ipcRenderer.invoke('autopilot:fileDiff', opts || {}),
    onStarted: (cb) => ipcRenderer.on('autopilot:started', (_e, payload) => cb(payload)),
    onEnded: (cb) => ipcRenderer.on('autopilot:ended', (_e, payload) => cb(payload)),
    onHalt: (cb) => ipcRenderer.on('autopilot:halt', (_e, payload) => cb(payload)),
    onSnapshotProgress: (cb) => ipcRenderer.on('autopilot:snapshot-progress', (_e, payload) => cb(payload)),
    onActivity: (cb) => ipcRenderer.on('autopilot:activity', (_e, payload) => cb(payload)),
    onCollabPlan: (cb) => ipcRenderer.on('autopilot:collab-plan', (_e, payload) => cb(payload)),
    onOrchestrator: (cb) => ipcRenderer.on('autopilot:orchestrator', (_e, payload) => cb(payload)),
    onBudget: (cb) => ipcRenderer.on('autopilot:budget', (_e, payload) => cb(payload)),
  },
  mcp: {
    catalog: () => ipcRenderer.invoke('mcp:catalog'),
    list: () => ipcRenderer.invoke('mcp:list'),
    add: (payload) => ipcRenderer.invoke('mcp:add', payload),
    addMany: (items) => ipcRenderer.invoke('mcp:addMany', { items }),
    update: (payload) => ipcRenderer.invoke('mcp:update', payload),
    remove: (id) => ipcRenderer.invoke('mcp:remove', id),
    // Copies a server as clone-<id> with the same transport, command, env or url.
    clone: (id) => ipcRenderer.invoke('mcp:clone', id),
    toggle: (id) => ipcRenderer.invoke('mcp:toggle', id),
    health: () => ipcRenderer.invoke('mcp:health'),
    parseSnippet: (text) => ipcRenderer.invoke('mcp:parseSnippet', { text }),
    // Per-project selection: which of the servers above a given folder runs.
    projectGet: (path) => ipcRenderer.invoke('projectMcp:get', path),
    projectSet: (payload) => ipcRenderer.invoke('projectMcp:set', payload),
    projectClear: (path) => ipcRenderer.invoke('projectMcp:clear', path),
  },
  dialog2: {
    pickDir: () => ipcRenderer.invoke('dialog:pickDir'),
  },
  dialog: { pickFile: () => ipcRenderer.invoke('dialog:pickFile') },
  claudeTrust: {
    status: (cwd) => ipcRenderer.invoke('claude:trust:status', cwd),
    accept: (cwd) => ipcRenderer.invoke('claude:trust:accept', cwd),
  },
  voice: {
    status: () => ipcRenderer.invoke('voice:status'),
    install: (opts) => ipcRenderer.invoke('voice:install', opts || {}),
    speak: (payload) => ipcRenderer.invoke('voice:speak', payload),
    stop: () => ipcRenderer.invoke('voice:stop'),
    uninstall: () => ipcRenderer.invoke('voice:uninstall'),
    onProgress: (cb) => ipcRenderer.on('voice:progress', (_e, p) => cb(p)),
  },
  getPathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch (_) { return null; } },
  urls: {
    openExternal: (url) => ipcRenderer.invoke('urls:openExternal', url),
  },
  updates: {
    get: () => ipcRenderer.invoke('update:get'),
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.invoke('update:download'),
    install: () => ipcRenderer.invoke('update:install'),
    openRelease: (url) => ipcRenderer.invoke('update:open-release', url),
    onStatus: (cb) => ipcRenderer.on('update:status', (_e, s) => cb(s)),
  },
  ui: {
    zoomIn: () => applyZoom(uiZoom.stepZoom(webFrame.getZoomLevel(), 1)),
    zoomOut: () => applyZoom(uiZoom.stepZoom(webFrame.getZoomLevel(), -1)),
    // Reset returns to Husk's default UI scale, not the browser default.
    zoomReset: () => applyZoom(HUSK_BASE_ZOOM),
    // A level picked by name in Preferences; out-of-range input lands on the default.
    zoomSet: (level) => applyZoom(uiZoom.startZoom(level)),
    zoomStep: uiZoom.ZOOM_STEP,
    // The View menu's zoom items arrive here, so they take the same path as
    // the keyboard: one readout, one terminal refit, and the level is saved.
    onZoomCommand: (cb) => ipcRenderer.on('ui:zoom-command', (_e, dir) => cb(dir)),
    onMenuCommand: (cb) => ipcRenderer.on('menu:command', (_e, cmd, arg) => cb(cmd, arg)),
    zoomGet: () => webFrame.getZoomLevel(),
    // Husk's base zoom level, so the renderer can label it as 100%.
    zoomBase: HUSK_BASE_ZOOM,
    setRouteState: (state) => ipcRenderer.invoke('ui:setRouteState', state || {}),
    takeReloadState: () => ipcRenderer.invoke('ui:takeReloadState'),
    saveReloadStateSync: (state) => ipcRenderer.sendSync('ui:saveReloadStateSync', state),
    takeReloadStateSync: () => ipcRenderer.sendSync('ui:takeReloadStateSync'),
  },
  shortcuts: {
    // Main-process shortcuts are forwarded into the renderer, which owns the
    // terminal lifecycle and can restart the active chat without reloading UI.
    onRestartAgent: (cb) => ipcRenderer.on('app:restart-agent-shortcut', () => cb()),
    onReload: (cb) => ipcRenderer.on('app:reload-shortcut', () => cb()),
    onReloadInPlace: (cb) => ipcRenderer.on('app:reload-in-place', () => cb()),
  },
});
