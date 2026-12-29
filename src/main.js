// Husk: Electron main process.
// Wraps a configurable agent CLI via node-pty and exposes pages: chat, skills, sessions, files, preferences.

const { app, BrowserWindow, ipcMain, shell, dialog, Menu, nativeTheme, protocol, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const execFileAsync = require('node:util').promisify(execFile);
let pty;
try {
  pty = require('node-pty');
} catch (err) {
  // node-pty's native pty.node failed to load (for example it was built
  // against a newer glibc than this machine has). Husk cannot run a terminal
  // without it, and letting this throw mid-load leaves an invisible process
  // with no window and no log, so fail loudly and exit instead.
  const detail = (err && err.message) ? err.message : String(err);
  console.error('[husk] fatal: failed to load node-pty:', detail);
  try { dialog.showErrorBox('Husk failed to start', `Could not load the terminal backend (node-pty).\n\n${detail}`); } catch (_) {}
  app.quit();
  process.exit(1);
}

const { shJoin } = require('./lib/shell-quote');
const { stripAnsi } = require('./lib/strip-ansi');
const { readJobOutput } = require('./lib/job-output');
const { openaiModels } = require('./lib/openai-stream');
const { turnLineMs, lastLineMatchSteps } = require('./lib/session-activity');
const { createFileFactsCache } = require('./lib/session-cache');
const { activityFromEvents, peekFromEvents, peekFromTranscript, pulseFromTranscript } = require('./lib/session-peek');
const { sessionTargets } = require('./lib/session-delete');
const { spellingMenu } = require('./lib/spelling-menu');
const CustomClis = require('./lib/custom-clis');
const { opensAsDocument, namedAsPicture } = require('./lib/open-file');
const { resolveInside, isInside, realParentInside, realPathInside, isRemotePath } = require('./lib/path-confine');
const { openCommand: bgOpenCommand, controlArgs: bgControlArgs, controlFailure: bgControlFailure } = require('./lib/bg-agent-open');
const { isLive: agentIsLive, settle: agentSettle, waitingOn: agentWaitingOn, displayNeeds: agentDisplayNeeds } = require('./lib/agent-state');
const { createChatRuntime } = require('./lib/chat-runtime');
const UsageMonitor = require('./lib/usage-monitor');
const { createBrain, FILE_MAX_BYTES: BRAIN_FILE_MAX_BYTES, withoutContext: withoutBrainContext } = require('./lib/brain');
const ConfigSecrets = require('./lib/config-secrets');
const ConfigStore = require('./lib/config-store');
const { applyMechanical, createStreamFilter } = require('./lib/rule-lint');
const { deepFirstUserMessage } = require('./lib/session-head');
const { claudeTranscripts, drain: drainSessions, drainPaced: drainSessionsPaced, realPath: realSessionPath } = require('./lib/session-scan');
const { createChatSessionRegistry } = require('./lib/chat-session-registry');
const { setCustomClis, transportFor: chatTransportFor, commandSessionId: chatCommandSessionId, untestedVersion } = require('./lib/chat-transport');
const { claudeTranscriptToEvents, transcriptToEvents } = require('./lib/transcript-replay');
const { createTranscriptStore, transcriptId, pruneDir, writePrivate } = require('./lib/chat-transcript-store');
const { buildHandoff } = require('./lib/handoff');
const { issueUrl } = require('./lib/feedback-url');
const { sanitizeZoom } = require('./lib/ui-zoom');
const themes = require('./lib/themes');
const bgImage = require('./lib/background-image');
const imagePreview = require('./lib/image-preview');
const { isOfficeDoc, extractDocText } = require('./lib/doc-extract');
const Subagents = require('./lib/subagents');
const StatuslineTrust = require('./lib/statusline-trust');
const { parseAgentMd } = require('./lib/agent-md');
const wfLib = require('./lib/workflow-graph');
const UnifiedDiff = require('./lib/unified-diff');
const GitRef = require('./lib/git-ref');
const GitRefs = require('./lib/git-refs');
const { webUrlFor } = require('./lib/git-remote');
const { buildSpawnSpec, withCopilotContextDir } = require('./lib/pty-spawn');
const { capPtyBuffer } = require('./lib/pty-buffer');
const AgentInject = require('./lib/agent-inject');
const SharedSkills = require('./lib/shared-skills');
const { createMouseModeStripper } = require('./lib/term-mouse');
const { wheelSequence, wheelSteps } = require('./lib/wheel-seq');
const { agentFileName, renderAgentMd, isHuskManaged, agentMdBody } = require('./lib/agent-file');
const { parseShellPathOutput, MARKER_START, MARKER_END } = require('./lib/user-path');
const { pickResumeSessionId } = require('./lib/claude-session');
const { parsePorcelain } = require('./lib/git-porcelain');
const { parseGitStatus, groupBoard } = require('./lib/workspace-state');
const { getAdapter: getMcpAdapter } = require('./lib/mcp');
const SharedMcp = require('./lib/mcp/shared');
const { deriveCopilotSessionTitleFromEventsText, copilotUserMessages } = require('./lib/copilot-session-title');

// A GUI-launched Electron app inherits a minimal PATH that omits the
// npm-global, homebrew, and bun install directories where agent CLIs live.
// Read the user's shell PATH so later spawns can find their binaries. Runs
// asynchronously because an interactive login shell sources the full rc chain
// (nvm, pyenv, conda init), which can take seconds; agent spawns happen on
// user action, well after this resolves.
// Resolves to the login-shell PATH, or '' when there is none.
let loginShellPathValue = '';
function augmentUserPathAsync() {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return Promise.resolve('');
  const shellBin = (typeof process.env.SHELL === 'string' && process.env.SHELL) ? process.env.SHELL : '/bin/zsh';
  return new Promise((resolve) => {
    try {
      const child = spawn(shellBin, ['-ilc', `echo "${MARKER_START}\${PATH}${MARKER_END}"`], { timeout: 5000 });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.on('error', () => resolve(''));
      child.on('close', () => {
        const p = parseShellPathOutput(out);
        if (p) { loginShellPathValue = p; process.env.PATH = p; }
        resolve(loginShellPathValue);
      });
    } catch (_) { resolve(''); }
  });
}
const loginShellPathReady = augmentUserPathAsync();

// resolveAgentExe(exe, envPath) turns a bare program name (e.g. 'claude') into
// an absolute path so the spawn does not depend on the child's PATH. It walks
// envPath first (cheap, no subprocess), then asks a login shell `command -v`
// (POSIX) / `where` (win32), which sources the user's full rc chain. Returns exe
// unchanged when it is already a path, already resolvable, or when the lookup
// fails, so the subprocess only runs on the fallback path.
function resolveAgentExe(exe, envPath) {
  if (typeof exe !== 'string' || !exe) return exe;
  if (path.isAbsolute(exe) || exe.includes('/') || exe.includes('\\')) return exe;
  const isWin = process.platform === 'win32';
  const exts = isWin
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];

  const asExecFile = (p) => {
    try {
      const st = fs.statSync(p);
      return st.isFile() && (isWin || (st.mode & 0o111)) ? p : null;
    } catch (_) { return null; }
  };

  // 1. Walk the PATH we are about to hand the child.
  for (const dir of (envPath || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const hit = asExecFile(path.join(dir, exe + ext));
      if (hit) return hit;
    }
  }

  // 2. Ask a login shell where it lives (which/where through the user's rc chain).
  try {
    const { spawnSync } = require('child_process');
    let res;
    if (isWin) {
      res = spawnSync('where', [exe], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    } else {
      const shellBin = (typeof process.env.SHELL === 'string' && process.env.SHELL) ? process.env.SHELL : '/bin/bash';
      const quotedExe = shJoin(exe, []);
      res = spawnSync(shellBin, ['-ilc', `command -v -- ${quotedExe}`], { encoding: 'utf8', timeout: 4000 });
    }
    const lines = ((res && res.stdout) || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const hit = asExecFile(line);
      if (hit) return hit;
    }
  } catch (_) {}

  return exe;
}

const {
  sanitizeGraph,
  migrateWorkflow,
  graphToOrderedSteps,
  layoutGraph,
  wfRouteInstruction,
  wfResolveNext,
  wfEdgeMatches,
  isAllowedAgentCommand,
} = wfLib;

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const HOME = os.homedir();
const COPILOT_DIR = process.env.COPILOT_HOME || path.join(HOME, '.copilot');
const CONFIG_DIR = path.join(HOME, '.config', 'husk');
// Files the user attaches to a chat.
const CONTEXT_DIR = path.join(CONFIG_DIR, 'context');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
const STALL_LOG_PATH = path.join(CONFIG_DIR, 'stalls.log');
const stallLog = require('./lib/stall-log').createStallLog({ fs, file: STALL_LOG_PATH });
try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); } catch (_) {}
stallLog.wrapIpc(ipcMain);
stallLog.monitorLoop();
stallLog.note(`start ${app.getVersion()} pid ${process.pid}`);
ipcMain.on('diag:longtask', (_e, info = {}) => {
  const ms = Math.round(Number(info.ms) || 0);
  if (ms > 0) stallLog.note(`renderer long task ${ms}ms on ${String(info.page || '?').slice(0, 30)}${info.what ? ` after ${String(info.what).slice(0, 60)}` : ''}`);
});
const BACKGROUNDS_DIR = path.join(CONFIG_DIR, 'backgrounds');
const BRAIN_MEDIA_DIR = path.join(CONFIG_DIR, 'brain-media');
const HUSK_PROMPTS_DIR = path.join(CONFIG_DIR, 'prompts');
const SHARED_SKILLS_DIR = path.join(HOME, '.agents', 'skills');
const DISABLED_SHARED_SKILLS_DIR = path.join(CONFIG_DIR, 'skills-disabled');

function prepareSharedSkills() {
  try { return SharedSkills.prepareSharedSkills({ fs, home: HOME, platform: process.platform, kiroHome: process.env.KIRO_HOME }); }
  catch (err) { console.warn('[husk] could not prepare shared skills:', err.message); return SharedSkills.skillLocations(HOME); }
}

// The command of the focused tab's own agent. A tab with no agent of its own
// (none started yet, or a plain shell) reads as the configured default.
function activeAgentCommand(tabId) {
  const s = (tabId && sessions.get(tabId)) || activeSession();
  const own = s && s.agentCommand ? String(s.agentCommand).trim() : '';
  return own && own !== userShell() ? own : String(config.agentCommand || 'claude').trim();
}

function userShell() {
  return (typeof process.env.SHELL === 'string' && process.env.SHELL)
    ? process.env.SHELL
    : (process.platform === 'win32' ? 'powershell.exe' : '/bin/bash');
}

function getAgentKind() {
  const cmd = activeAgentCommand().split(/\s+/)[0].toLowerCase();
  // A claude-* alias is claude (see transportFor / activeAgentName).
  return (cmd === 'claude' || /^claude[-_]/.test(cmd)) ? 'claude' : 'generic';
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// GPU rasterization and zero-copy upload, subject to Chromium's own checks
// against the driver in use.
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');

let mainWindow = null;
let lastReloadRequestAt = 0;
let rendererRouteState = { page: 'chat', activeTabId: null, ts: 0 };
let pendingRendererReloadState = null;

function normalizeRendererPage(page) {
  return [
    'chat', 'agents', 'workflows', 'autopilot', 'projects', 'prompts',
    'skills', 'sessions', 'files', 'mcp', 'plugins', 'brain',
  ].includes(page) ? page : 'chat';
}

function reloadMainWindow() {
  if (!mainWindow) return;
  const now = Date.now();
  if (now - lastReloadRequestAt < 900) return;
  lastReloadRequestAt = now;
  pendingRendererReloadState = {
    page: normalizeRendererPage(rendererRouteState.page),
    activeTabId: rendererRouteState.activeTabId || null,
    ts: now,
    suppressAutoChat: true,
  };
  try {
    mainWindow.webContents.send('app:reload-in-place');
    setTimeout(() => {
      try { if (mainWindow) mainWindow.webContents.reload(); } catch (_) {}
    }, 40).unref();
  } catch (_) {
    try { mainWindow.webContents.reload(); } catch (_e) {}
  }
}

// ─── Multi-session registry ────────────────────────────────────────────────
// Each chat tab owns its own PTY child, output buffer, mouse-mode stripper and
// listener disposables, so several agents run in parallel. `sessions` maps the
// renderer's sessionId to that state; `activeSessionId` is the focused tab. The
// mirrors below always track the active session, so the autopilot + stats code
// needs no per-call session plumbing.
const sessions = new Map();
let activeSessionId = null;
let sessionSeq = 0;
// Mirrors of the active session. setActiveSession() and the active session's
// onData keep these in sync; autopilot/stats read them directly.
let ptyProc = null;
let activePtyCwd = null;
// Timestamp of the last byte the active agent emitted, used to detect when
// its TUI has settled before we paste an autopilot goal into it.
let ptyLastDataAt = 0;
// The most recent PTY child's pid across all sessions, kept even after a
// session's pty is nulled, so killPtyTree can still reap an orphaned group.
let lastPtyPid = 0;

function newSession(id) {
  const s = {
    id,
    pty: null,
    pid: 0,
    cwd: null,
    dataBuf: '',
    flushScheduled: false,
    dataDisposable: null,
    exitDisposable: null,
    // Neutralize a TUI's mouse-tracking modes per session so the terminal
    // stays locally selectable. See src/lib/term-mouse.js.
    mouseStripper: createMouseModeStripper(),
    // Mirror of the stripper's mouse-reporting state, pushed to the renderer
    // so it knows whether to forward the wheel to this session's agent.
    lastMouseOn: false,
    lastDataAt: 0,
  };
  sessions.set(id, s);
  return s;
}

function activeSession() { return activeSessionId ? sessions.get(activeSessionId) : null; }

function setActiveSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  activeSessionId = id;
  ptyProc = s.pty || null;
  activePtyCwd = s.cwd || null;
  ptyLastDataAt = s.lastDataAt || 0;
  // Re-sync the renderer's wheel-forward gate to this session's mouse mode.
  if (mainWindow) mainWindow.webContents.send('pty:mouse-mode', { sessionId: id, on: !!s.lastMouseOn });
}

// Per-session output coalescing: buffer the chatty PTY stream and flush once
// per microtask so the renderer gets one tagged message per burst instead of
// one IPC send per chunk.
function flushSessionData(s) {
  s.flushScheduled = false;
  if (!s.dataBuf) return;
  const data = s.dataBuf;
  s.dataBuf = '';
  const clean = s.mouseStripper.strip(data);
  const mouseOn = s.mouseStripper.isMouseOn();
  if (mouseOn !== s.lastMouseOn) {
    s.lastMouseOn = mouseOn;
    if (mainWindow) mainWindow.webContents.send('pty:mouse-mode', { sessionId: s.id, on: mouseOn });
  }
  if (mainWindow && clean) mainWindow.webContents.send('pty:data', { sessionId: s.id, data: clean });
}

// ─── Config ──────────────────────────────────────────────────────────────────────

// An agent's system prompt is a whole document, not a field: the ones people
// actually write run to tens of thousands of characters, so this bound sits far
// above any real prompt.
const AGENT_PROMPT_MAX = 262144;
const AGENT_NAME_MAX = 64;
const AGENT_DESC_MAX = 1024;

const DEFAULT_PROFILES = [
  {
    id: 'builtin-code-review',
    name: 'Code Reviewer',
    description: 'Focused on correctness, edge cases, and clean code principles.',
    systemPrompt: 'You are a senior code reviewer. Prioritize correctness, security, edge cases, and readability. Point out specific line numbers. Suggest concrete improvements. Be direct and concise.',
    builtin: true,
    autoSelect: false,
  },
  {
    id: 'builtin-documentation',
    name: 'Documentation Writer',
    description: 'Writes clear, structured docs, READMEs, and API references.',
    systemPrompt: 'You are a technical writer. Write clear, structured documentation. Use headers, examples, and code blocks. Assume the reader is a developer who needs to understand quickly. Avoid jargon without explanation.',
    builtin: true,
    autoSelect: false,
  },
  {
    id: 'builtin-security',
    name: 'Security Auditor',
    description: 'Audits for vulnerabilities, OWASP risks, and insecure patterns.',
    systemPrompt: 'You are a security engineer specializing in application security. Identify vulnerabilities, insecure patterns, and OWASP Top 10 risks. Reference CVEs and CWEs where relevant. Provide remediation steps, not just findings.',
    builtin: true,
    autoSelect: false,
  },
];

const DEFAULT_CONFIG = {
  firstRunDone: false,
  // The app version the user last saw the "What's new" page for. When it
  // differs from the running version (e.g. after an update), the What's new
  // page is shown once, then this is updated.
  lastSeenVersion: null,
  // The newest available version the user was already told about once, so the
  // update notice appears once per release instead of every launch.
  updateNotifiedVersion: null,
  agentCommand: 'claude',
  agentName: 'Husk',
  showSystemView: false,
  treeRoot: HOME,
  showHidden: false,
  // Applies to a first install only. An existing install keeps whatever theme it
  // already has, via the pin in loadConfig.
  theme: 'light',
  accent: 'indigo',
  // The colour behind the 'custom' accent, as #rrggbb.
  accentCustom: null,
  // The stored background image: { hash, ext, dim, blur }, or null for none.
  background: null,
  railExpanded: true,
  // The Crew chat layout starts with the status panel folded away; the
  // panel toggle saves the choice. An existing install keeps its open panel
  // via the pin in loadConfig.
  statusCollapsed: true,
  voice: { enabled: false, name: 'en_US-amy-medium', rate: 1.0 },
  skipWelcome: false,
  recap: true,
  profiles: DEFAULT_PROFILES,
  activeProfileId: null,
  // Map of encoded-cwd -> the last claude session id Husk bound there. On a
  // fresh app boot the in-memory tab->session binding is gone, so this lets a
  // launch resume the ongoing discussion for that project instead of minting a
  // new session and splitting one conversation across many transcripts.
  lastClaudeSessions: {},
  // Map of project path -> { mcpServerId: 'on' | 'off' }. A server with no
  // entry inherits the global list, so a project nobody has customized runs
  // the CLI's own set untouched. See src/lib/project-mcp.js.
  projectMcp: {},
  // Whether the rail's Tools group is folded to its heading. New installs
  // start folded; set at the end of first-run setup.
  railToolsFolded: false,
  // The user's UI zoom level (Ctrl/Cmd +/-). null = the default (BASE_ZOOM).
  // See src/lib/ui-zoom.js.
  uiZoom: null,
  // CLI commands the user chose not to see: left out of menus and session lists.
  hiddenClis: [],
  // CLIs the user added: { command, label, transport, args }.
  customClis: [],
  // What an agent that wants the browser may do: 'auto' opens it, 'ask' asks the
  // user first, 'never' leaves agents without it.
  browserOpen: 'auto',
  // Model ids each CLI has answered with, newest first, by CLI name.
  usedModels: {},
};

// The theme an install shows when its config file carries no `theme` key, so it
// keeps the look it is already displaying.
const PRE_EXISTING_THEME = 'midnight';

// The window frame the desktop draws (title bar, its buttons) follows the app's
// own theme rather than the desktop's, so a dark Husk does not sit under a
// light grey bar.
function syncNativeTheme() {
  try { nativeTheme.themeSource = themes.isLightTheme(config.theme) ? 'light' : 'dark'; } catch (_) {}
}

// Set when the settings file could not be read at launch; the renderer shows it.
let configRecovery = null;
let configSaveBlocked = false;

function loadConfig() {
  try {
    const loaded = ConfigStore.loadConfigFile(CONFIG_PATH);
    if (loaded.recovery) configRecovery = { ...loaded.recovery, dir: CONFIG_DIR };
    const stored = loaded.data;
    if (!stored) return { ...DEFAULT_CONFIG };
    // A config file on disk means an existing install: pin the theme it already
    // shows when the file carries none.
    if (!Object.prototype.hasOwnProperty.call(stored, 'theme')) {
      stored.theme = PRE_EXISTING_THEME;
    }
    // Same for the status panel: it was open on every install before the
    // collapsed default, so an older config without the key stays open.
    if (!Object.prototype.hasOwnProperty.call(stored, 'statusCollapsed')) {
      stored.statusCollapsed = false;
    }
    return { ...DEFAULT_CONFIG, ...stored };
  } catch (_) {
    configSaveBlocked = true;
    configRecovery = { from: 'unreadable', dir: CONFIG_DIR, corruptPath: CONFIG_PATH };
    return { ...DEFAULT_CONFIG };
  }
}

// The OS keychain for secret config fields. Linux without a keyring falls back to
// a fixed key in Chromium ("basic_text"), which protects nothing, so it counts as absent.
const configKeychain = {
  ready() {
    try {
      const ss = require('electron').safeStorage;
      if (!app.isReady() || !ss || !ss.isEncryptionAvailable()) return false;
      if (process.platform === 'linux' && typeof ss.getSelectedStorageBackend === 'function'
        && ss.getSelectedStorageBackend() === 'basic_text') return false;
      return true;
    } catch (_) { return false; }
  },
  encrypt: (text) => require('electron').safeStorage.encryptString(text),
  decrypt: (buf) => require('electron').safeStorage.decryptString(buf),
};

function saveConfig(cfg) {
  if (configSaveBlocked) return false;
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    ConfigStore.saveConfigFile(CONFIG_PATH, JSON.stringify(ConfigSecrets.sealConfig(cfg, configKeychain), null, 2));
    try { fs.chmodSync(CONFIG_DIR, 0o700); } catch (_) {}
    return true;
  } catch (_) { return false; }
}

let config = loadConfig();
setCustomClis(config.customClis);
config.background = bgImage.sanitizeBackground(config.background);
const installHandlers = new Map();
let installFoundation;
// reviewed: true for outside content, 'silent' for Husk's own forms, false for none.
function registerInstallHandler(channel, handler, reviewed = true) {
  installHandlers.set(channel, handler);
  ipcMain.handle(channel, (event, payload = {}) => reviewed
    ? installFoundation.reviewInstall(channel, payload, handler, event, reviewed)
    : handler(event, payload));
}


// ─── Prompts and statusline ──────────────────────────────────────────────────
// ~/.config/husk/prompts/ is seeded from the bundled curated set on first
// launch. A file that already exists in the destination is left alone.
// The statusline script runs periodically so the caches it writes
// (location-cache.json, weather-cache.json, model-cache.txt) stay fresh while
// Husk is open. It does not write usage-cache.json, so Husk fetches the 5h / 7d
// limits itself. See refreshAnthropicUsageCache below.
let statuslineTimer = null;

// Runs the user's own statusline script, pinned by path and content.
const STATUSLINE_CANDIDATES = () => [
  path.join(CLAUDE_DIR, 'PAI', 'statusline-command.sh'),
  path.join(CLAUDE_DIR, 'statusline-command.sh'),
];

let statuslineRefusedOnce = false;

// sha256 of a regular file, or null. The kind, the size and the bytes are all
// read from one descriptor. O_NOFOLLOW refuses a symlink at open, O_NONBLOCK
// keeps a fifo from parking the open until someone writes to it.
function statuslineDigest(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY
    | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > 4 * 1024 * 1024) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex');
  } finally { fs.closeSync(fd); }
}

// Returns the script to run, or null. The rule lives in lib/statusline-trust.
function statuslineScriptToRun() {
  const pin = (config.statuslineTrust && typeof config.statuslineTrust === 'object')
    ? config.statuslineTrust
    : null;
  const verdict = StatuslineTrust.decide(STATUSLINE_CANDIDATES(), pin, statuslineDigest);

  if (verdict.pin) { config.statuslineTrust = verdict.pin; saveConfig(config); }

  // Logged once per run rather than every tick.
  if (verdict.reason && !statuslineRefusedOnce) {
    statuslineRefusedOnce = true;
    const why = {
      [StatuslineTrust.REFUSE_APPEARED]: 'appeared on a machine that had none when Husk last looked.',
      [StatuslineTrust.REFUSE_CHANGED]: 'no longer matches the copy Husk last trusted.',
      [StatuslineTrust.REFUSE_MALFORMED]: 'could not be checked against a readable trust record.',
    }[verdict.reason] || 'did not pass its trust check.';
    console.warn('husk: the statusline script was not run because it ' + why
      + ' Clear statuslineTrust in the Husk config to approve the current file.');
  }
  return verdict.run;
}

function refreshStatuslineCacheOnce() {
  try {
    const slPath = statuslineScriptToRun();
    if (!slPath) return;
    const cwd = activePtyCwd || HOME;
    // Stub session JSON for the claude-statusline contract; missing fields
    // fall back to env defaults inside the script.
    const stub = JSON.stringify({ workspace: { current_dir: cwd }, session_id: 'husk-bg' });
    const child = spawn('/bin/bash', [slPath], {
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 10000,
      cwd,
      env: process.env,
    });
    try { child.stdin.write(stub); child.stdin.end(); } catch (_) {}
    child.on('error', () => {});
  } catch (_) {}
}
function startStatuslineRefresh() {
  if (statuslineTimer) return;
  // Kick off once on startup, then every 30s.
  refreshStatuslineCacheOnce();
  statuslineTimer = setInterval(refreshStatuslineCacheOnce, 30000);
  // unref so this tick alone never keeps the process alive past quit.
  statuslineTimer.unref();
}
function stopStatuslineRefresh() {
  if (statuslineTimer) { clearInterval(statuslineTimer); statuslineTimer = null; }
}

// Reads the plan usage endpoint with the user's claude credential and writes the
// result into USAGE_CACHE_PATH, which the stats:get path
// reads from. The statusline makes the same request each render but persists
// nothing, so Husk owns the cache write.
async function readClaudeOauthToken() {
  try {
    if (process.platform === 'darwin') {
      const { stdout: out } = await execFileAsync('security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 3000 });
      const cj = JSON.parse(out);
      return (cj.claudeAiOauth && cj.claudeAiOauth.accessToken) || '';
    }
    const credPath = path.join(HOME, '.claude', '.credentials.json');
    if (!fs.existsSync(credPath)) return '';
    const cj = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    return (cj.claudeAiOauth && cj.claudeAiOauth.accessToken) || '';
  } catch (_) { return ''; }
}

// Hostname and path are literals, the cache write copies a fixed allowlist of
// fields each coerced to a primitive, and the destination path is fixed.
// Requests past 5s are dropped.
// The endpoint is read only while the preference names it as the source of
// plan-limit numbers.
const USAGE_CACHE_PATH = path.join(CONFIG_DIR, 'usage-cache.json');
function planEndpointEnabled() { return config.planUsageSource !== 'cli'; }

async function refreshAnthropicUsageCache() {
  if (!planEndpointEnabled()) return;
  const token = await readClaudeOauthToken();
  if (!token) return;
  const https = require('https');
  const req = https.request({
    hostname: 'api.anthropic.com',
    path: '/api/oauth/usage',
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'anthropic-beta': 'oauth-2025-04-20',
    },
    timeout: 5000,
  }, (res) => {
    let body = '';
    let bodyLen = 0;
    res.on('data', (chunk) => {
      bodyLen += chunk.length;
      // Bound the body size.
      if (bodyLen > 256 * 1024) { res.destroy(); return; }
      body += chunk;
    });
    res.on('end', () => {
      try {
        if (res.statusCode !== 200) return;
        const data = JSON.parse(body);
        if (!data || typeof data !== 'object' || !data.five_hour) return;
        fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
        const cachePath = USAGE_CACHE_PATH;
        // ws_cost_dollars and session_cost carry forward from a prior write.
        let prior = null;
        try { prior = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch (_) {}
        // Allowlisted, type-coerced fields only.
        const cache = UsageMonitor.planCacheFields(data, prior, new Date().toISOString());
        fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), { mode: 0o600 });
      } catch (_) {}
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => { try { req.destroy(); } catch (_) {} });
  req.end();
}

let usageTimer = null;
function startUsageRefresh() {
  if (usageTimer) return;
  refreshAnthropicUsageCache();
  usageTimer = setInterval(refreshAnthropicUsageCache, 30000);
  // unref so this tick alone never keeps the process alive past quit.
  usageTimer.unref();
}
function stopUsageRefresh() {
  if (usageTimer) { clearInterval(usageTimer); usageTimer = null; }
}

function bootstrapHuskPromptsIfNeeded() {
  try {
    const candidates = [];
    if (app.isPackaged && process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'installer', 'prompts'));
    }
    candidates.push(path.join(__dirname, '..', 'installer', 'prompts'));
    let bundle = null;
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isDirectory()) { bundle = c; break; }
    }
    if (!bundle) return;
    fs.mkdirSync(HUSK_PROMPTS_DIR, { recursive: true });
    for (const entry of fs.readdirSync(bundle, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const dst = path.join(HUSK_PROMPTS_DIR, entry.name);
      // Skip if either the active file OR a user-disabled variant exists.
      if (fs.existsSync(dst) || fs.existsSync(dst + '.disabled')) continue;
      try { fs.copyFileSync(path.join(bundle, entry.name), dst); } catch (_) {}
    }
  } catch (err) {
    console.error('[husk] prompt bootstrap failed:', err && err.message);
  }
}

// ─── Window ──────────────────────────────────────────────────────────────────────

function sendZoomCommand(dir) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ui:zoom-command', dir);
}

// Menu items that act on the page run in the renderer, through the same
// functions as the rail, the buttons and the keyboard.
function sendMenuCommand(cmd, arg) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('menu:command', cmd, arg);
}

const DOCS_URL = require('./lib/help-content').links.documentation;
const PKG = require('../package.json');

// Version facts for a bug report, with the CLI named by its command only.
function diagnosticsText() {
  const f = feedbackFacts();
  const cli = path.basename(String(f.agentCommand || '').split(/\s+/)[0] || '');
  return [
    `Husk ${PKG.version}`,
    `Electron ${f.electron}`,
    `OS ${f.platform} ${f.osVersion} ${f.arch}`,
    `CLI ${cli || 'none'}${f.agentVersion ? ` ${f.agentVersion}` : ''}`,
  ].join('\n');
}

function appMenuTemplate() {
  const isMac = process.platform === 'darwin';
  const go = (label, page, accelerator) => ({ label, click: () => sendMenuCommand('page', page), ...(accelerator ? { accelerator, registerAccelerator: false } : {}) });
  // Alt+digit page keys belong to the renderer, so the menu only shows them.
  const prefs = { label: 'Preferences', accelerator: 'Alt+6', registerAccelerator: false, click: () => sendMenuCommand('page', 'prefs') };
  return [
    ...(isMac ? [{ label: app.name, submenu: [
      { role: 'about' }, { type: 'separator' }, prefs, { type: 'separator' },
      { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ] }] : []),
    { label: 'File', submenu: [
      { label: 'New chat', click: () => sendMenuCommand('new-chat') },
      { label: 'New terminal', click: () => sendMenuCommand('new-terminal') },
      { label: 'Open folder…', click: () => sendMenuCommand('open-folder') },
      ...(isMac ? [] : [{ type: 'separator' }, prefs, { type: 'separator' }, { role: 'quit' }]),
    ] },
    // Undo, redo, cut and paste do not bind their keys: the terminal reads them
    // itself, and text fields handle them natively.
    { label: 'Edit', submenu: [
      { role: 'undo', registerAccelerator: false }, { role: 'redo', registerAccelerator: false }, { type: 'separator' },
      { role: 'cut', registerAccelerator: false }, { role: 'copy' }, { role: 'paste', registerAccelerator: false }, { role: 'selectAll' }, { type: 'separator' },
      { label: 'Find in chat or terminal', accelerator: process.platform === 'darwin' ? 'Cmd+F' : 'Ctrl+Shift+F', registerAccelerator: false, click: () => sendMenuCommand('find') },
    ] },
    { label: 'View', submenu: [
      // The renderer saves the route first, so the reload comes back to the same place.
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', registerAccelerator: false, click: () => mainWindow && mainWindow.webContents.send('app:reload-shortcut') },
      ...(app.isPackaged ? [] : [{ role: 'toggleDevTools', accelerator: 'F12' }]),
      { type: 'separator' },
      // Zoom goes through the renderer, so the readout, the terminal refit and
      // the saved interface size all follow.
      { label: 'Zoom in', accelerator: 'CmdOrCtrl+Plus', registerAccelerator: false, click: () => sendZoomCommand('in') },
      { label: 'Zoom out', accelerator: 'CmdOrCtrl+-', registerAccelerator: false, click: () => sendZoomCommand('out') },
      { label: 'Actual size', accelerator: 'CmdOrCtrl+0', registerAccelerator: false, click: () => sendZoomCommand('reset') },
      { type: 'separator' },
      { role: 'togglefullscreen', label: 'Toggle full screen' },
      { label: 'Toggle sessions column', click: () => sendMenuCommand('toggle-sessions') },
      { label: 'Toggle status panel', click: () => sendMenuCommand('toggle-status') },
    ] },
    { label: 'Go', submenu: [
      go('Chat', 'chat', 'Alt+1'), go('Agents', 'agents', 'Alt+7'), go('Workflows', 'workflows'), go('Autopilot', 'autopilot'),
      go('Brain', 'brain'), go('Projects', 'projects'), go('Skills', 'skills', 'Alt+2'), go('MCP', 'mcp', 'Alt+5'),
      go('Source', 'source'), go('Files', 'files', 'Alt+4'), go('Sessions', 'sessions', 'Alt+3'), go('Terminal', 'terminal'),
    ] },
    ...(isMac ? [{ role: 'windowMenu' }] : []),
    { role: 'help', submenu: [
      { label: 'Documentation', click: () => sendMenuCommand('help', 'documentation') },
      { label: 'Keyboard shortcuts', click: () => sendMenuCommand('help', 'shortcuts') },
      { label: 'Troubleshooting', click: () => sendMenuCommand('help', 'troubleshooting') },
      { type: 'separator' },
      { label: 'Open logs folder', click: () => { shell.openPath(path.dirname(STALL_LOG_PATH)).catch(() => {}); } },
      { label: 'Copy diagnostics', click: () => { clipboard.writeText(diagnosticsText()); sendMenuCommand('toast', 'Diagnostics copied'); } },
      // Prefilled with the version facts, so a report arrives with them.
      { label: 'Report a bug', click: () => openFeedback('bug') },
      { label: 'Request a feature', click: () => openFeedback('feature') },
      { type: 'separator' },
      { label: 'Check for updates', click: () => sendMenuCommand('check-updates') },
      ...(isMac ? [] : [{ role: 'about', label: 'About Husk' }]),
    ] },
  ];
}

function createWindow() {
  syncNativeTheme();
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 950,
    // Low enough that the responsive breakpoints engage, so the app stays
    // usable in a small window.
    minWidth: 720,
    minHeight: 520,
    // The window paints this before the renderer has run, so it has to match the
    // theme about to be applied or the app opens on a frame of the wrong colour.
    backgroundColor: themes.themeBackground(config.theme),
    title: 'Husk',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      zoomFactor: 1.0,
      // DevTools available when running from source (./run.sh, npm start),
      // disabled in shipped builds.
      devTools: !app.isPackaged,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Any URL the renderer tries to open as a new window (xterm link
  // clicks, anchor targets, window.open) is routed to the user's
  // default browser. Husk never spawns a secondary Electron window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });
  // A bare Alt press moves focus to the application menu bar, which then
  // swallows keystrokes until Escape. Swallow bare Alt before the menu sees it;
  // Alt+key combos still arrive as their own events (input.key is the combo
  // key), so terminal Alt-sequences keep working.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F5') {
      event.preventDefault();
      if (!input.isAutoRepeat) reloadMainWindow();
      return;
    }
    if (input.key === 'Alt' && !input.control && !input.shift && !input.meta) {
      event.preventDefault();
    }
  });

  // A page hears about spelling only when the setting changes while it is there.
  mainWindow.webContents.on('did-finish-load', () => { for (const on of [false, true]) mainWindow.webContents.session.setSpellCheckerEnabled(on); });
  // Right click on a marked word in the message box.
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const items = spellingMenu(params, mainWindow && mainWindow.webContents);
    if (items.length) Menu.buildFromTemplate(items).popup({ window: mainWindow });
  });

  // Top-level navigation requests go to the default browser, and the main
  // window stays on its loaded index.html.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url === mainWindow.webContents.getURL()) return;
    event.preventDefault();
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate()));

  // A reloaded window builds its chats anew and asks which pages they have open.
  mainWindow.webContents.on('did-start-navigation', (event) => { if (event.isMainFrame && !event.isSameDocument) { previewViews.hide(); for (const [key, kind] of previewKind) if (kind === 'web') webPages.watch(key, false); } });

  mainWindow.on('closed', () => {
    closeAllPreviews();
    killPtyTree();
    mainWindow = null;
  });
}

// SIGKILL one session's whole process group, so `script` + agent (and any
// children) die together. Killing an already-dead group is a no-op.
const reaping = new Map(); // pid -> ends it at once
function reapPid(pid) {
  if (!pid || reaping.has(pid)) return;
  try { process.kill(-pid, 'SIGTERM'); } catch (_) {}
  try { process.kill(pid, 'SIGTERM'); } catch (_) {}
  const now = () => {
    clearTimeout(timer);
    reaping.delete(pid);
    try { process.kill(-pid, 'SIGKILL'); } catch (_) {}
    try { process.kill(pid, 'SIGKILL'); } catch (_) {}
  };
  const timer = setTimeout(now, 250);
  timer.unref();
  reaping.set(pid, now);
}
const groupThere = (pid) => { try { process.kill(-pid, 0); return true; } catch (_) { return false; } };
// Ends at once whatever was asked to end, since no timer runs once Husk is gone.
function reapNow() {
  for (const now of [...reaping.values()]) now();
  try { if (typeof chatRuntime !== 'undefined' && chatRuntime) chatRuntime.reap(); } catch (_) {}
}
// Leaves once the agents are gone: they get a moment to end by themselves.
const LEAVE_MS = 400;
function leave() {
  const since = Date.now();
  const check = () => {
    const left = [...reaping.keys()].some(groupThere) || (typeof chatRuntime !== 'undefined' && chatRuntime && chatRuntime.ending() > 0);
    if (left && Date.now() - since < LEAVE_MS) { setTimeout(check, 20); return; }
    reapNow();
    app.exit(0);
  };
  check();
}

function killSession(s) {
  if (!s) return;
  try { if (s.dataDisposable) s.dataDisposable.dispose(); } catch (_) {}
  try { if (s.exitDisposable) s.exitDisposable.dispose(); } catch (_) {}
  s.dataDisposable = null;
  s.exitDisposable = null;
  reapPid((s.pty && s.pty.pid) || s.pid);
  if (s.pty) { try { s.pty.kill('SIGKILL'); } catch (_) {} }
  s.pty = null;
}

// Reap every live session. Used on window close / app quit so closing Husk
// leaves no orphan agent processes behind.
function killPtyTree() {
  for (const s of sessions.values()) killSession(s);
  try { if (typeof chatRuntime !== 'undefined' && chatRuntime) chatRuntime.stopAll(); } catch (_) {}
  try {
    for (const r of runs.values()) {
      try { clearInterval(r.tickInterval); } catch (_) {}
      try { if (r.flushTimer) clearTimeout(r.flushTimer); } catch (_) {}
      try { if (r._dataDisposable) r._dataDisposable.dispose(); } catch (_) {}
      try { if (r._exitDisposable) r._exitDisposable.dispose(); } catch (_) {}
      reapPid(r.pty && r.pty.pid);
      try { if (r.pty) r.pty.kill('SIGKILL'); } catch (_) {}
      r.pty = null;
    }
    runs.clear();
    pendingRuns.length = 0;
  } catch (_) {}
  // Fallback: reap a last-known orphan group even if the map is already empty
  // (e.g. every session's pty was nulled by onExit).
  if (!sessions.size && lastPtyPid) reapPid(lastPtyPid);
  sessions.clear();
  ptyProc = null;
  activeSessionId = null;
  lastPtyPid = 0;
}

// ─── PTY ─────────────────────────────────────────────────────────────────────────

// Transcript file names present in a project dir right now. Used to tell a
// resumed tab's successor transcript apart from the one it was resumed from.
function listTranscriptNames(projDir) {
  try {
    return fs.readdirSync(projDir).filter((f) => f.endsWith('.jsonl'));
  } catch (_) { return []; }
}

// Whether a transcript belongs to a person typing in a terminal. Hooks, title
// generators and agent SDK calls all write into the same project directory and
// often land there before the chat's own first turn, so creation order cannot
// identify a tab's transcript. The CLI records how the session was entered:
// an interactive one is "cli", everything programmatic is "sdk-cli"/"sdk-py".
function isInteractiveTranscript(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.toString('utf8', 0, n);
      if (/"entrypoint"\s*:\s*"sdk/.test(head)) return false;
      return /"entrypoint"\s*:\s*"cli"/.test(head);
    } finally { fs.closeSync(fd); }
  } catch (_) { return false; }
}

// The last claude session id Husk bound for a given project dir, so a fresh
// app boot can resume the ongoing discussion instead of starting a new one.
function lastClaudeSessionForCwd(encodedCwd, projDir) {
  const saved = (config.lastClaudeSessions && config.lastClaudeSessions[encodedCwd]) || null;
  return pickResumeSessionId(projDir, saved);
}

// Persist the claude session id bound for this project dir so the next boot
// resumes it. Coalesced (skips no-op writes); harmless if it fails.
function rememberClaudeSession(encodedCwd, sessionId) {
  if (!sessionId) return;
  const map = { ...(config.lastClaudeSessions || {}) };
  if (map[encodedCwd] === sessionId) return;
  map[encodedCwd] = sessionId;
  config = { ...config, lastClaudeSessions: map };
  saveConfig(config);
}

function spawnPty(cols = 100, rows = 30, overrideCmd = null, overrideCwd = null, sessionId = null, resumeLast = false) {
  // Target an existing session (Restart replaces just that tab's child) or
  // create a new one (New Chat passes a fresh id so the running agents keep
  // going). Falls back to the active session, then a generated id.
  const id = sessionId || activeSessionId || ('s' + (++sessionSeq));
  let s = sessions.get(id);
  if (!s) {
    s = newSession(id);
  } else {
    // Restart-in-place: dispose the previous child's node-pty listeners before
    // dropping the reference, drop buffered output, and kill the old child.
    try { if (s.dataDisposable) s.dataDisposable.dispose(); } catch (_) {}
    try { if (s.exitDisposable) s.exitDisposable.dispose(); } catch (_) {}
    s.dataDisposable = null;
    s.exitDisposable = null;
    s.dataBuf = '';
    s.flushScheduled = false;
    s.mouseStripper.reset();
    if (s.lastMouseOn) { s.lastMouseOn = false; if (mainWindow) mainWindow.webContents.send('pty:mouse-mode', { sessionId: id, on: false }); }
    reapPid((s.pty && s.pty.pid) || s.pid);
    if (s.pty) try { s.pty.kill('SIGKILL'); } catch (_) {}
  }
  // Reset this session's transcript lock so it re-resolves its own session
  // file. startedAt gates the lock (see readActiveSessionStats): only a file
  // written at or after this spawn gets pinned.
  s.startedAt = Date.now();
  s.transcript = null;
  const shellBin = process.platform === 'win32'
    ? (process.env.ComSpec || 'cmd.exe')
    : (process.env.SHELL || '/bin/bash');
  const env = Object.assign({}, process.env, {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    CLAUDE_DIR,
    // Marker so user hooks and statuslines can skip chrome (dashboards,
    // banners, inline statusline) that Husk's right panel already shows.
    HUSK_HOST: '1',
  });
  // A Husk started from inside a claude session must not pass the nesting
  // markers on, or the agent disables transcript saving (see chatEnv).
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_CHILD_SESSION;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const bunBin = path.join(HOME, '.bun', 'bin');
  if (env.PATH && !env.PATH.includes(bunBin)) env.PATH = `${bunBin}:${env.PATH}`;
  // ~/.local/bin is where the native installers land, and a GUI/desktop launch
  // inherits a PATH that omits it. augmentUserPathAsync recovers it from a
  // login shell asynchronously, so force-prepend it here the same way as bun.
  const localBin = path.join(HOME, '.local', 'bin');
  if (env.PATH && !env.PATH.includes(localBin)) env.PATH = `${localBin}:${env.PATH}`;
  applyByok(env, overrideCmd || config.agentCommand);

  const rawCmd = (overrideCmd || config.agentCommand || 'claude').trim();
  // Kept on the session so the status readouts describe this tab's own agent.
  s.agentCommand = rawCmd;

  // Tokenize the user's agent command into program + extra args. A naive
  // whitespace split covers the common forms ('claude', 'claude --some-flag').
  const userTokens = rawCmd.split(/\s+/).filter(Boolean);
  let agentExe = userTokens.shift() || 'claude';
  let agentArgs = userTokens;
  // A subcommand runs a different program under the same binary: `claude agents`
  // manages background agents and takes none of the chat flags. Decided from the
  // command as typed, since injected flags are prepended below, and only the
  // first token counts so a flag's bare value is not mistaken for one.
  const isSubcommand = agentArgs.length > 0 && !String(agentArgs[0]).startsWith('-');

  if (agentBaseName(agentExe) === 'kiro-cli' && (!agentArgs.length || String(agentArgs[0]).startsWith('-'))) {
    agentArgs = ['chat', ...agentArgs];
  }

  // Resolve a bare program name to an absolute path up front (which/where via a
  // login shell if needed) so the spawn does not depend on the child PATH being
  // correct. No-op when already a path or already on env.PATH.
  agentExe = resolveAgentExe(agentExe, env.PATH);

  // Deliver Husk's session directives (identity name, the speech-balloon line
  // the desktop reads aloud, recap on/off) through each agent's own instruction
  // channel: claude takes --append-system-prompt here, copilot needs a project
  // instructions file written below once cwd is resolved. See
  // src/lib/agent-inject.js. Skipped when the user already passed --settings and
  // on Windows. For claude the statusline override rides --settings as inline
  // JSON, which claude merges over the user's settings.json.
  prepareSharedSkills();
  const isWin32 = process.platform === 'win32';
  let injectionPlan = { method: 'none' };
  if (!isSubcommand && !agentArgs.includes('--settings')) {
    const planned = AgentInject.planInjection({
      agentCommand: rawCmd,
      agentName: config.agentName,
      recap: config.recap,
      contextDir: CONTEXT_DIR,
    });
    // Prompt-based persona injection uses quoting that cmd.exe and node-pty
    // cannot preserve. Aider's discrete --read file argument remains safe on
    // Windows, so keep its shared-skill index available there.
    if (!isWin32 || planned.method === 'read-file') injectionPlan = planned;
    if (Array.isArray(injectionPlan.args) && injectionPlan.args.length) {
      agentArgs = [...injectionPlan.args, ...agentArgs];
    }
  }

  // Default cwd policy (priority high -> low):
  //   1. explicit overrideCwd (used by Resume to re-enter a session's project)
  //   2. active project's path (config.activeProjectId)
  //   3. user-configured config.agentCwd in Preferences
  //   4. fall back to HOME
  // Pointing Husk at a project subdirectory rather than $HOME is what lets
  // claude offer its three-option, durable "remember this folder" trust prompt.
  const cwd = chatCwd(overrideCwd);

  // The user's standing rules ride the same channel as the session directives.
  if (!isSubcommand) {
    const ruled = AgentInject.withRules(injectionPlan, brain.rules({ scope: cwd }).lines);
    (injectionPlan.args || []).forEach((a, i) => { const at = agentArgs.indexOf(a); if (at >= 0) agentArgs[at] = ruled.args[i]; });
    injectionPlan = ruled;
  }

  agentArgs = withCopilotContextDir({
    agentExe,
    agentArgs,
    contextDir: CONTEXT_DIR,
  });

  // Narrow this launch to the MCP servers the folder wants. Only customized
  // folders get flags; everywhere else the CLI reads its own config. Nothing on
  // disk is rewritten.
  if (!isSubcommand) {
    const mcpArgs = projectMcpLaunchArgs(agentExe, cwd, agentArgs);
    if (mcpArgs.length) agentArgs = [...agentArgs, ...mcpArgs];
  }

  // Bind this tab to a definite claude session id so stats/recent/resume read
  // exactly this tab's transcript: --resume supplies it on a resume, and a new
  // chat mints one and passes --session-id. Windows is skipped because its spawn
  // may fall back to `cmd.exe /c <rawCmd>`, which ignores agentArgs.
  // The encoding matches the agent CLI's own project-dir form (all
  // non-alphanumerics become dashes), since lastClaudeSessions is keyed on it.
  const encodedCwd = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const resumeMatch = (rawCmd || '').match(/--resume[=\s]+([A-Za-z0-9][A-Za-z0-9-]{6,})/);
  const isClaudeAgent = agentExe === 'claude' || agentExe.endsWith('/claude') || agentExe.endsWith('\\claude');
  if (resumeMatch) {
    s.claudeSessionId = resumeMatch[1];
  } else if (isClaudeAgent && !isWin32 && !isSubcommand && !agentArgs.includes('--session-id') && !agentArgs.includes('--resume')) {
    // Keep one discussion in one transcript across restarts. Within a process
    // the tab reuses its own claudeSessionId; across an app restart a launch
    // continuation (resumeLast) rebinds to the last claude session recorded for
    // this cwd. A brand-new chat gets its own fresh session.
    const projDir = path.join(CLAUDE_DIR, 'projects', encodedCwd);
    if (!s.claudeSessionId && resumeLast) {
      s.claudeSessionId = lastClaudeSessionForCwd(encodedCwd, projDir);
    }
    if (!s.claudeSessionId) s.claudeSessionId = crypto.randomUUID();
    let pinnedExists = false;
    try { pinnedExists = fs.existsSync(path.join(projDir, `${s.claudeSessionId}.jsonl`)); } catch (_) {}
    agentArgs = pinnedExists
      ? [...agentArgs, '--resume', s.claudeSessionId]
      : [...agentArgs, '--session-id', s.claudeSessionId];
    rememberClaudeSession(encodedCwd, s.claudeSessionId);
  } else {
    s.claudeSessionId = null;
  }
  if (s.claudeSessionId) {
    try {
      const projDir = path.join(CLAUDE_DIR, 'projects', encodedCwd);
      const pinned = path.join(projDir, `${s.claudeSessionId}.jsonl`);
      // Resume: the file exists already. New chat: it appears once claude starts
      // writing, so until then the session has no transcript and reads 0 context.
      const resumed = fs.existsSync(pinned);
      s.transcript = resumed ? pinned : null;
      // --resume names the conversation to continue, not the file that will be
      // written: the CLI opens a fresh transcript under a new id. Snapshot the
      // directory so the successor can be identified later.
      s.resumedTranscript = resumed;
      s.priorTranscripts = resumed ? new Set(listTranscriptNames(projDir)) : null;
    } catch (_) { s.transcript = null; }
  }

  // Agents with no system-prompt flag (copilot) take their directives from a
  // project instructions file. Write a marker-managed HUSK-SESSION block into
  // it now that cwd is known. Non-destructive: only Husk's marked region is
  // touched; the user's own instructions are preserved.
  if (injectionPlan.filePath) {
    try {
      const fileAbs = path.join(cwd, injectionPlan.filePath);
      const dir = path.dirname(fileAbs);
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- fileAbs is cwd + a fixed relative path
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (injectionPlan.method === 'read-file') {
        // A Husk-owned file passed explicitly via --read; rewrite it fresh each
        // session (no user content to preserve).
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to cwd
        fs.writeFileSync(fileAbs, `${String(injectionPlan.body || '').trim()}\n`);
      } else {
        // A file the agent auto-reads (copilot, codex) that the user may also
        // own; merge Husk's marked block in non-destructively. Read directly and
        // treat a missing file as empty.
        let existing = '';
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to cwd
        try { existing = fs.readFileSync(fileAbs, 'utf8'); } catch (_) {}
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to cwd
        fs.writeFileSync(fileAbs, AgentInject.mergeSessionBlock(existing, injectionPlan.body));
      }
    } catch (_) {}
  }

  // Refresh the HUSK-SESSION block in every other managed instruction file that
  // already carries one, since agent CLIs read each other's files (copilot also
  // reads AGENTS.md / GEMINI.md). Only existing files with Husk's markers are
  // touched; nothing is created here.
  if (injectionPlan.refresh && Array.isArray(injectionPlan.refresh.filePaths)) {
    for (const rel of injectionPlan.refresh.filePaths) {
      if (rel === injectionPlan.filePath) continue;
      try {
        const fileAbs = path.join(cwd, rel);
        let existing = null;
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- cwd + a fixed relative path from the plan
        try { existing = fs.readFileSync(fileAbs, 'utf8'); } catch (_) {}
        if (existing === null || !existing.includes(AgentInject.HUSK_SESSION_START)) continue;
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to cwd
        fs.writeFileSync(fileAbs, AgentInject.mergeSessionBlock(existing, injectionPlan.refresh.body));
      } catch (_) {}
    }
  }

  // Per-platform argv assembly (see src/lib/pty-spawn.js for the rules):
  //   darwin   pty.spawn(agentExe, agentArgs); no shell parser involved
  //   linux    pty.spawn('/usr/bin/script', ['-q', '-c', shJoin(...), '/dev/null'])
  //            because `claude --resume` needs the script setsid/TIOCSCTTY
  //            setup; argv inside the -c string is shell-escaped by shJoin
  //   win32    pty.spawn(resolved-via-PATHEXT, agentArgs) when the program
  //            name resolves to a real file; falls back to cmd.exe /c
  //            <rawCmd> only when no candidate exists, so a command string
  //            that names no file on disk still runs
  const spec = buildSpawnSpec({
    platform: process.platform,
    agentExe,
    agentArgs,
    rawCmd,
    env,
    shell: shellBin,
    shJoin,
    scriptExists: process.platform === 'linux' && fs.existsSync('/usr/bin/script'),
  });

  s.pty = pty.spawn(spec.exe, spec.argv, { name: 'xterm-256color', cols, rows, cwd, env });
  s.pid = s.pty.pid;
  s.cwd = cwd;
  // First-launch time of this tab's session, used to match it to the claude
  // session file it creates (so the tab can show that session's title). A
  // restart-in-place keeps the first launch time.
  if (!s.startedAt) s.startedAt = Date.now();
  lastPtyPid = s.pty.pid;
  // Coalesce PTY output: buffer the chunks a chatty agent emits per tick and
  // flush once per microtask, so the renderer receives one message per burst
  // instead of one IPC send per chunk.
  s.dataDisposable = s.pty.onData((data) => {
    s.lastDataAt = Date.now();
    s.dataBuf = capPtyBuffer(s.dataBuf + data);
    // Small rolling tail of raw output, kept so the status panel can read a
    // CLI's own status line (e.g. Copilot's "Session: N AIC used") without a
    // transcript. Capped so it never grows with the session.
    s.tailBuf = ((s.tailBuf || '') + data).slice(-8192);
    if (!s.flushScheduled) { s.flushScheduled = true; setImmediate(() => flushSessionData(s)); }
    // Autopilot + the TUI-settle detector operate on the focused agent only.
    if (id === activeSessionId) { ptyLastDataAt = s.lastDataAt; }
  });
  s.exitDisposable = s.pty.onExit(({ exitCode }) => {
    flushSessionData(s);
    if (mainWindow) mainWindow.webContents.send('pty:exit', { sessionId: id, code: exitCode });
    s.pty = null;
    if (id === activeSessionId) ptyProc = null;
    // Autopilot runs own dedicated PTYs (see spawnRunPty); this focused-chat
    // PTY exit does not touch any run. Each run's own PTY onExit closes it.
  });
  setActiveSession(id);
  return id;
}

// Read the most-recent claude session JSONL for the active PTY cwd and return a
// coarse usage estimate: turn count plus a chars/4 token estimate. The agent
// process owns the real token counter.
let _claudeJsonCache = { mtime: 0, data: null };
function readClaudeJson() {
  try {
    const p = path.join(HOME, '.claude.json');
    // Stat and read through one open descriptor.
    const fd = fs.openSync(p, 'r');
    try {
      const st = fs.fstatSync(fd);
      if (st.mtimeMs !== _claudeJsonCache.mtime) {
        _claudeJsonCache = { mtime: st.mtimeMs, data: JSON.parse(fs.readFileSync(fd, 'utf8')) };
      }
      return _claudeJsonCache.data;
    } finally { fs.closeSync(fd); }
  } catch (_) { return null; }
}

// Per-project trust. Claude Code reads a workspace's saved permissions once the
// folder is trusted (projects[cwd].hasTrustDialogAccepted in ~/.claude.json).
// Husk surfaces this as an explicit, user-initiated "trust this folder" action.
function isCwdTrusted(cwd) {
  if (!cwd) return true;
  const j = readClaudeJson();
  if (!j || !j.projects || !j.projects[cwd]) return false;
  return !!j.projects[cwd].hasTrustDialogAccepted;
}
function acceptCwdTrust(cwd) {
  if (!cwd) return { ok: false, error: 'No working directory.' };
  try {
    const p = path.join(HOME, '.claude.json');
    let j = {};
    try { j = JSON.parse(fs.readFileSync(p, 'utf8')) || {}; } catch (_) {}
    j.projects = j.projects || {};
    j.projects[cwd] = j.projects[cwd] || {};
    j.projects[cwd].hasTrustDialogAccepted = true;
    fs.writeFileSync(p, JSON.stringify(j, null, 2), { mode: 0o600 });
    _claudeJsonCache = { mtime: 0, data: null };
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}
ipcMain.handle('claude:trust:status', (_e, cwd) => {
  const dir = cwd || activePtyCwd || HOME;
  return { cwd: dir, trusted: isCwdTrusted(dir) };
});
ipcMain.handle('claude:trust:accept', (_e, cwd) => acceptCwdTrust(cwd || activePtyCwd || HOME));

// ~/.claude/settings.json holds the configured model (e.g. "claude-fable-5[1m]")
// (the same source Claude Code shows in its startup banner). Reading it gives a
// never-stale, auto-updating model id without hardcoding anything. Cached by
// mtime so the status poll only reparses when the file actually changes.
let _claudeSettingsCache = { mtime: 0, data: null };
function readClaudeSettings() {
  try {
    const p = path.join(CLAUDE_DIR, 'settings.json');
    // Stat and read through one open descriptor.
    const fd = fs.openSync(p, 'r');
    try {
      const st = fs.fstatSync(fd);
      if (st.mtimeMs !== _claudeSettingsCache.mtime) {
        _claudeSettingsCache = { mtime: st.mtimeMs, data: JSON.parse(fs.readFileSync(fd, 'utf8')) };
      }
      return _claudeSettingsCache.data;
    } finally { fs.closeSync(fd); }
  } catch (_) { return null; }
}

const { baseContextWindow, fitWindow } = require('./lib/context-window');

// Resolve the live context-window size for the active model. The transcript
// records only the bare model id (e.g. "claude-opus-4-8"); the 1M tier is a
// "[1m]" suffix Claude Code persists in ~/.claude.json under
// projects[cwd].lastModelUsage. Prefer an explicit 1M tier, else the family's
// base size, else infer. Claude Code also accepts short aliases in settings.json
// ("opus", "sonnet", "haiku", "opusplan"), which are expanded to a canonical
// family id before matching, tier suffix preserved. Full ids and unknown values
// pass through untouched.
function normalizeModelId(id) {
  const s = String(id || '').toLowerCase().trim();
  if (!s || s.includes('-')) return s; // full ids already contain a hyphen
  const tier = (s.match(/\[[^\]]*\]/) || [''])[0];
  const base = s.replace(/\[[^\]]*\]/g, '');
  const ALIAS = { opus: 'claude-opus', opusplan: 'claude-opus', sonnet: 'claude-sonnet', haiku: 'claude-haiku' };
  return ALIAS[base] ? ALIAS[base] + tier : s;
}

function resolveContextWindow(cwd, model, ctxTokens) {
  const norm = normalizeModelId(model);
  const stripTier = (id) => id.replace(/\[[^\]]*\]/g, '');
  const is1m = (id) => /\[1m\]/i.test(id);
  const bare = stripTier(norm);
  try {
    // Explicit 1M tier on the id itself.
    if (is1m(norm)) return 1000000;
    // Recover the tier from Claude Code's usage record. lastModelUsage is
    // written on session end, so check the active project first, then the full
    // history; a model ever run on the 1M tier reports 1M.
    const projects = (readClaudeJson() || {}).projects || {};
    if (bare) {
      const tierFor = (usage) => {
        const matches = Object.keys(usage || {}).filter((k) => stripTier(k) === bare);
        if (!matches.length) return null;
        return matches.some(is1m) ? '1m' : 'base';
      };
      let tier = cwd && projects[cwd] ? tierFor(projects[cwd].lastModelUsage) : null;
      if (!tier) {
        for (const p of Object.values(projects)) {
          const t = tierFor(p.lastModelUsage);
          if (t === '1m') { tier = '1m'; break; }
          if (t === 'base') tier = 'base';
        }
      }
      if (tier === '1m') return 1000000;
    }
    // Known model family → its base context window.
    const base = baseContextWindow(bare);
    if (base) return fitWindow(base, ctxTokens);
  } catch (_) {}
  // Unknown model: anything past the 200K base must be a 1M window.
  return ctxTokens > 200000 ? 1000000 : 200000;
}

function readActiveSessionStats() {
  try {
    if (!activePtyCwd) return null;
    const projectsDir = path.join(CLAUDE_DIR, 'projects');
    // Same encoding the agent CLI uses (all non-alphanumerics become dashes);
    // a narrower class breaks any project path containing a dot.
    const encoded = activePtyCwd.replace(/[^a-zA-Z0-9]/g, '-');
    const dir = path.join(projectsDir, encoded);
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => {
        const p = path.join(dir, f);
        try { const st = fs.statSync(p); return { p, mtime: st.mtimeMs, btime: st.birthtimeMs, size: st.size }; } catch (_) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
    if (!files.length) return null;
    // Resolve which transcript this tab reads. Several `claude` processes can
    // write into one project dir at once, so each tab binds to its own file and
    // keeps reading it until that file disappears.
    const sess = activeSessionId ? sessions.get(activeSessionId) : null;
    let latest = null;
    if (sess && sess.resumedTranscript) {
      // A resumed tab was handed the id of the conversation to continue, and the
      // CLI writes the continuation to a new file. The live file is the one that
      // was not in the directory when this tab spawned, written by an
      // interactive session: hooks and title generators spawn their own sessions
      // into the same directory, so arrival order alone is not enough.
      // Earliest-first among the survivors, since the tab's transcript precedes
      // any agent it goes on to spawn.
      const claimed = new Set();
      for (const o of sessions.values()) if (o !== sess && o.transcript) claimed.add(o.transcript);
      const prior = sess.priorTranscripts || new Set();
      const fresh = files
        .filter((f) => !prior.has(path.basename(f.p)) && !claimed.has(f.p))
        .sort((a, b) => (a.btime || a.mtime) - (b.btime || b.mtime))
        .find((f) => isInteractiveTranscript(f.p));
      if (fresh) {
        latest = fresh.p;
        sess.transcript = fresh.p;
        sess.claudeSessionId = path.basename(fresh.p, '.jsonl');
        sess.resumedTranscript = false;
        sess.priorTranscripts = null;
        rememberClaudeSession(encoded, sess.claudeSessionId);
      } else if (sess.transcript && fs.existsSync(sess.transcript)) {
        // Nothing new yet: keep showing the resumed conversation rather than a
        // blank panel, since that is what the pane is displaying too.
        latest = sess.transcript;
      }
    } else if (sess && sess.claudeSessionId) {
      // This tab owns exactly <claudeSessionId>.jsonl in its cwd, so tabs that
      // share a cwd stay distinct. The file appears on the chat's first turn;
      // until then there is nothing to read and the context reads 0.
      const pinned = path.join(dir, `${sess.claudeSessionId}.jsonl`);
      if (fs.existsSync(pinned)) { latest = pinned; sess.transcript = pinned; }
    } else if (sess && sess.transcript && fs.existsSync(sess.transcript)) {
      latest = sess.transcript;
    } else if (sess) {
      // Fallback for tabs with no pinned id (copilot, or claude on Windows):
      // adopt the newest transcript not already held by another live tab and
      // written at/after this tab spawned, so each tab keeps its own file.
      const claimed = new Set();
      for (const o of sessions.values()) if (o !== sess && o.transcript) claimed.add(o.transcript);
      const own = files.find((f) => f.mtime >= (sess.startedAt || 0) && !claimed.has(f.p));
      if (own) { latest = own.p; sess.transcript = own.p; }
    } else if (files[0]) {
      latest = files[0].p;
    }
    // Cap the read. A session JSONL grows for the whole conversation and can
    // reach many megabytes, so read at most the last CAP bytes and drop the
    // first partial line. For large sessions the turn/char numbers become a
    // recent-tail estimate.
    const CAP = 1024 * 1024;
    // Defaults to empty: a brand-new session with no owned transcript yet
    // reports 0 context/turns rather than another session's numbers.
    let raw = [];
    // Size of the file we actually settled on (the locked transcript may not be
    // the newest entry), so the tail-read slices the right byte range.
    let sz = 0;
    if (latest) try { sz = fs.statSync(latest).size; } catch (_) {}
    if (latest && Number.isFinite(sz) && sz > CAP) {
      const fd = fs.openSync(latest, 'r');
      try {
        const buf = Buffer.alloc(CAP);
        fs.readSync(fd, buf, 0, CAP, sz - CAP);
        const tail = buf.toString('utf8');
        const nl = tail.indexOf('\n');
        raw = (nl >= 0 ? tail.slice(nl + 1) : tail).split('\n').filter(Boolean);
      } finally { fs.closeSync(fd); }
    } else if (latest) {
      raw = fs.readFileSync(latest, 'utf8').split('\n').filter(Boolean);
    }
    let turns = 0;
    let chars = 0;
    let model = '';
    // Live context-window occupancy. Claude Code records per-turn token usage on
    // each assistant message; the current context is the most recent assistant
    // turn's input + cache-creation + cache-read tokens.
    let ctxTokens = 0;
    for (const line of raw) {
      try {
        const obj = JSON.parse(line);
        if (obj.type === 'user' || obj.type === 'assistant') turns++;
        // The agent records the model on each assistant turn; keep the most
        // recent so a mid-session switch is reflected. Claude Code's
        // "<synthetic>" placeholder (used on resume-injected turns) is skipped.
        if (obj.message && typeof obj.message.model === 'string' && obj.message.model && obj.message.model !== '<synthetic>') model = obj.message.model;
        const usage = obj.message && obj.message.usage;
        if (usage) {
          const used = (usage.input_tokens || 0)
            + (usage.cache_creation_input_tokens || 0)
            + (usage.cache_read_input_tokens || 0);
          if (used > 0) ctxTokens = used;
        }
        const content = obj.message && obj.message.content;
        if (typeof content === 'string') chars += content.length;
        else if (Array.isArray(content)) {
          for (const part of content) {
            if (typeof part === 'string') chars += part.length;
            else if (part && typeof part.text === 'string') chars += part.text.length;
          }
        }
      } catch (_) {}
    }
    if (model) noteUsedModels('claude', [model]);
    // Model preference. The transcript records the model each turn ran on, so
    // it names what this session uses. settings.json holds the default for new
    // sessions; it wins only when the session has no turn yet, or when it
    // changed after the last turn (a picker switch the next turn will record).
    const settingsModel = ((readClaudeSettings() || {}).model || '').trim();
    let transcriptMtime = 0;
    if (latest) try { transcriptMtime = fs.statSync(latest).mtimeMs; } catch (_) {}
    const settingsNewer = !!settingsModel && _claudeSettingsCache.mtime > transcriptMtime;
    let effModel = (model && !settingsNewer) ? model : (settingsModel || model);
    // Model label fallback, DISPLAY ONLY. When neither settings.json nor this
    // tab's own transcript names a model, borrow one from the newest transcript
    // in the project dir just for the label. Occupancy and turn counts above
    // stay tied to this tab's own transcript.
    if (!effModel && files[0]) {
      try {
        const fsz = files[0].size;
        const MCAP = 64 * 1024;
        let mbuf;
        if (Number.isFinite(fsz) && fsz > MCAP) {
          const fd = fs.openSync(files[0].p, 'r');
          try { const b = Buffer.alloc(MCAP); fs.readSync(fd, b, 0, MCAP, fsz - MCAP); mbuf = b.toString('utf8'); } finally { fs.closeSync(fd); }
        } else {
          mbuf = fs.readFileSync(files[0].p, 'utf8');
        }
        const mlines = mbuf.split('\n');
        for (let i = mlines.length - 1; i >= 0 && !effModel; i--) {
          if (!mlines[i]) continue;
          try {
            const o = JSON.parse(mlines[i]);
            const m = o.message && o.message.model;
            if (typeof m === 'string' && m && m !== '<synthetic>') effModel = m;
          } catch (_) {}
        }
      } catch (_) {}
    }
    // The model id carries the context tier (e.g. "[1m]"); resolve the window
    // from it plus the user's model selection. ctxTokens is the real occupancy
    // from claude's own per-turn usage (input + cache_read + cache_creation),
    // read from the latest usage record in the file's tail.
    const ctxWindow = resolveContextWindow(activePtyCwd, effModel, ctxTokens);
    const ctxPct = ctxWindow ? Math.round((ctxTokens / ctxWindow) * 1000) / 10 : 0;
    return { turns, chars, tokens: Math.round(chars / 4), file: latest, model: effModel, modelLabel: catalogModelLabel(effModel), ctxTokens, ctxWindow, ctxPct };
  } catch (_) { return null; }
}

// Resolve the target session for a channel: the named session when it
// exists, else the focused one. Keeps single-arg callers (write/resize with
// no sessionId) working against the active agent.
function targetSession(sessionId) {
  return (sessionId && sessions.get(sessionId)) || activeSession();
}
ipcMain.handle('pty:start', (_e, { cols, rows, command, cwd, sessionId, resumeLast, shell } = {}) => {
  const id = spawnPty(cols, rows, command || null, cwd || null, sessionId || null, !!resumeLast);
  // A plain shell tab stays a shell tab when a reloaded renderer reattaches.
  const s = sessions.get(id);
  if (s) s.isShell = !!shell;
  return id;
});
// List the chat PTYs that are still alive, so a reloaded renderer can rebuild
// its tabs and reattach instead of orphaning them and minting a fresh chat.
ipcMain.handle('terminal:defaults', () => {
  const shell = userShell();
  // Same priority the chat PTY uses: active project, then the configured
  // working directory, then home.
  let dir;
  try {
    const proj = (Array.isArray(config.projects) && config.activeProjectId)
      ? config.projects.find((p) => p && p.id === config.activeProjectId)
      : null;
    dir = (proj && proj.path) || activePtyCwd || config.agentCwd || HOME;
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) dir = HOME;
  } catch (_) { dir = HOME; }
  return { ok: true, shell, cwd: dir };
});

ipcMain.handle('pty:list', () => {
  const list = [];
  for (const [id, s] of sessions) {
    if (!s.pty) continue;
    // Only mark a claude session resumable when its transcript exists: a chat
    // that exited before writing leaves no .jsonl, and `claude --resume <id>`
    // then reports "No conversation found".
    let resumable = false;
    if (s.claudeSessionId && s.cwd) {
      try {
        const enc = s.cwd.replace(/[^a-zA-Z0-9]/g, '-');
        resumable = fs.existsSync(path.join(CLAUDE_DIR, 'projects', enc, `${s.claudeSessionId}.jsonl`));
      } catch (_) {}
    }
    list.push({ sessionId: id, cwd: s.cwd || null, claudeSessionId: s.isShell ? null : (s.claudeSessionId || null), resumable: resumable && !s.isShell, shell: !!s.isShell, active: id === activeSessionId });
  }
  return { ok: true, sessions: list, activeSessionId };
});
// Reattach a reloaded renderer tab to an existing PTY without disturbing it:
// resize to the new viewport and re-mark it active. Used for agents that cannot
// resume a session; claude chats are resumed instead. No scrollback replay: a
// PTY byte stream is terminal-control sequences, not a log.
ipcMain.handle('pty:reattach', (_e, { sessionId, cols, rows, activate } = {}) => {
  const s = sessions.get(sessionId);
  if (!s || !s.pty) return { ok: false, error: 'no live session' };
  // The reloaded terminal is empty and this stream carries no history, so the
  // repaint has to come from the agent. A full-screen agent redraws on SIGWINCH,
  // which the kernel raises only when the size actually changes.
  //
  // Stepping to a neighbouring size and back produces that change. The two steps
  // are separated in time because on Linux the agent runs under `script`, which
  // handles the signal asynchronously and reads whatever the size is by the time
  // it looks. The correct size is what the agent is left sitting at.
  const c = Math.max(2, Number(cols) || 0);
  const r = Math.max(2, Number(rows) || 0);
  if (cols && rows) {
    try { s.pty.resize(c > 2 ? c - 1 : c + 1, r); } catch (_) {}
    setTimeout(() => {
      // The session can close, or be resized again, while the gap elapses.
      const live = sessions.get(sessionId);
      if (live && live.pty) { try { live.pty.resize(c, r); } catch (_) {} }
    }, 60);
  }
  if (mainWindow) mainWindow.webContents.send('pty:mouse-mode', { sessionId, on: !!s.lastMouseOn });
  if (activate) setActiveSession(sessionId);
  return { ok: true, mouseOn: !!s.lastMouseOn, cwd: s.cwd || null, claudeSessionId: s.claudeSessionId || null };
});
ipcMain.on('pty:write', (_e, { data, sessionId } = {}) => {
  const s = targetSession(sessionId);
  if (s && s.pty) s.pty.write(data);
});
ipcMain.on('pty:resize', (_e, { cols, rows, sessionId } = {}) => {
  const s = targetSession(sessionId);
  if (s && s.pty) try { s.pty.resize(cols, rows); } catch (_) {}
});
// Forward the mouse wheel to a full-screen agent that has mouse reporting on,
// so the wheel scrolls the agent's transcript. Only the wheel is forwarded;
// click/drag tracking is stripped so drag-to-select stays local in xterm.
ipcMain.on('pty:wheel', (_e, { deltaY, deltaMode, col, row, sessionId } = {}) => {
  const s = targetSession(sessionId);
  if (!s || !s.pty || !s.lastMouseOn) return;
  const steps = wheelSteps(deltaY, deltaMode);
  if (!steps) return;
  const seq = wheelSequence(deltaY < 0, col, row);
  for (let i = 0; i < steps; i++) s.pty.write(seq);
});
ipcMain.handle('pty:restart', (_e, { cols, rows, command, cwd, sessionId } = {}) => {
  spawnPty(cols || 100, rows || 30, command || null, cwd || null, sessionId || activeSessionId || null);
  return true;
});
ipcMain.handle('pty:setActive', (_e, sessionId) => { if (sessions.has(sessionId)) setActiveSession(sessionId); return true; });

ipcMain.handle('ui:setRouteState', (_e, state = {}) => {
  rendererRouteState = {
    page: normalizeRendererPage(String(state.page || 'chat')),
    activeTabId: state.activeTabId ? String(state.activeTabId) : null,
    ts: Date.now(),
  };
  return true;
});

function takeRendererReloadState() {
  const state = pendingRendererReloadState;
  pendingRendererReloadState = null;
  if (!state || Date.now() - Number(state.ts || 0) > 60_000) return null;
  return state;
}

let rendererReloadExpiry = null;
ipcMain.on('ui:saveReloadStateSync', (event, state) => {
  pendingRendererReloadState = state && typeof state === 'object' ? { ...state, ts: Date.now() } : null;
  clearTimeout(rendererReloadExpiry);
  rendererReloadExpiry = setTimeout(() => { pendingRendererReloadState = null; }, 60_000);
  rendererReloadExpiry.unref();
  event.returnValue = true;
});
ipcMain.on('ui:takeReloadStateSync', (event) => { event.returnValue = takeRendererReloadState(); });
ipcMain.handle('ui:takeReloadState', takeRendererReloadState);

// Close exactly one session, leaving the others running. Promotes the next
// remaining session to active if the closed one was focused.
ipcMain.handle('pty:close', (_e, sessionId) => {
  const s = sessions.get(sessionId);
  if (!s) return false;
  killSession(s);
  sessions.delete(sessionId);
  if (activeSessionId === sessionId) {
    activeSessionId = null;
    ptyProc = null;
    activePtyCwd = null;
    const next = sessions.keys().next();
    if (!next.done) setActiveSession(next.value);
  }
  return true;
});

// ─── Feedback: bug reports and feature requests ────────────────────────────
// One builder for the Help menu and the top-bar button. The link carries the
// facts a maintainer asks for first; the user fills in the rest on GitHub.
function feedbackFacts() {
  const cmd = String(config.agentCommand || 'claude').trim();
  let agentVersion = '';
  try {
    const exe = resolveAgentExe(cmd.split(/\s+/)[0], process.env.PATH);
    const out = require('child_process').spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 3000 });
    agentVersion = String((out && out.stdout) || '').trim().split(/\r?\n/)[0].slice(0, 60);
  } catch (_) {}
  let osVersion = '';
  try { osVersion = os.release(); } catch (_) {}
  return {
    huskVersion: PKG.version, platform: process.platform, arch: process.arch, osVersion,
    electron: process.versions.electron, agentCommand: cmd, agentVersion,
    chatView: config.chatView === 'terminal' ? 'terminal' : 'chat',
  };
}
function feedbackUrl(kind) { return issueUrl(kind === 'feature' ? 'feature' : 'bug', feedbackFacts()); }
function openFeedback(kind) {
  const url = feedbackUrl(kind);
  shell.openExternal(url).catch(() => {});
  return url;
}
ipcMain.handle('feedback:url', (_e, { kind } = {}) => ({ ok: true, url: feedbackUrl(kind) }));
ipcMain.handle('feedback:open', (_e, { kind } = {}) => ({ ok: true, url: openFeedback(kind) }));

// ─── Chat mode IPC ─────────────────────────────────────────────────────────
//
// Chat mode runs the agent CLI headlessly over its machine protocol (ACP for
// copilot/gemini/kiro-cli, stream-json for claude) and the renderer paints the
// thread itself. One child per tab, keyed by the tab id the PTY would use, so a
// tab is either a terminal or a chat and never both. Protocol handling lives in
// src/lib/chat-runtime.js; this block only supplies process plumbing.

// chatEnv mirrors spawnPty's env: the same PATH recovery for GUI launches and
// the HUSK_HOST marker so user hooks skip their terminal chrome. CLAUDECODE is
// dropped so a claude child never believes it is nested inside another one.
function chatEnv(command) {
  const env = Object.assign({}, process.env, { CLAUDE_DIR, HUSK_HOST: '1', HUSK_CHAT: '1' });
  // Husk launched from inside a claude session inherits its nesting markers;
  // a child that sees them turns off transcript saving and refuses to nest.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_CHILD_SESSION;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const bunBin = path.join(HOME, '.bun', 'bin');
  if (env.PATH && !env.PATH.includes(bunBin)) env.PATH = `${bunBin}${path.delimiter}${env.PATH}`;
  const localBin = path.join(HOME, '.local', 'bin');
  if (env.PATH && !env.PATH.includes(localBin)) env.PATH = `${localBin}${path.delimiter}${env.PATH}`;
  return applyByok(env, command);
}

// Which claude sessions are Husk's own chats, so the Sessions list can keep
// them apart from the SDK runs it hides. Seeded with the per-project bindings
// kept in config before this record existed.
const chatSessionRegistry = createChatSessionRegistry({
  file: path.join(CONFIG_DIR, 'chat-sessions.json'),
  fs,
  seed: () => Object.values((config && config.lastClaudeSessions) || {}),
});

// The user's own daily count: tokens and billed dollars the chats report per
// turn, kept per local day in the config dir.
const DAILY_USAGE_PATH = path.join(CONFIG_DIR, 'usage-daily.json');
let dailyUsage = null;
const dailyTabs = new Map(); // tabId -> { subscription, total }
function readDailyUsage() {
  if (!dailyUsage) {
    try { dailyUsage = JSON.parse(fs.readFileSync(DAILY_USAGE_PATH, 'utf8')); } catch (_) { dailyUsage = {}; }
  }
  dailyUsage = UsageMonitor.dailyCounter(dailyUsage, Date.now());
  return dailyUsage;
}
function countDailyUsage(tabId, event) {
  if (!event) return;
  const { state, tokens, dollars } = UsageMonitor.usageDelta(dailyTabs.get(tabId), event);
  dailyTabs.set(tabId, state);
  if (!tokens && !dollars) return;
  dailyUsage = UsageMonitor.addDaily(readDailyUsage(), { tokens, dollars }, Date.now());
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(DAILY_USAGE_PATH, JSON.stringify(dailyUsage), { mode: 0o600 });
  } catch (_) {}
  try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('usage:daily', dailyUsage); } catch (_) {}
}
// Plan numbers for the bell, whichever tab is active. Empty with the endpoint off.
ipcMain.handle('usage:get', () => {
  const cache = planEndpointEnabled() ? readJSON(USAGE_CACHE_PATH, null) : null;
  const plan = cache && cache.fetched_at ? {
    agent: 'claude',
    at: Date.parse(cache.fetched_at) || 0,
    windows: [
      { window: 'short', pct: Number(cache.usage_5h) || 0, resetsAt: Date.parse(cache.reset_5h_clock) || 0 },
      { window: 'weekly', pct: Number(cache.usage_7d) || 0, resetsAt: Date.parse(cache.reset_7d_clock) || 0 },
    ],
  } : null;
  return { plan, daily: readDailyUsage() };
});

const chatRuntime = createChatRuntime({
  spawn: require('child_process').spawn,
  buildEnv: chatEnv,
  resolveExe: resolveAgentExe,
  recordPrompt: (tabId, event) => { const t = chatTranscripts.get(tabId); if (t) transcriptStore.append(t.id, event); },
  emit: (tabId, event) => { for (const ev of enforceRules(tabId, event)) deliverChatEvent(tabId, ev); },
  emitExit: (tabId, code) => {
    try { const rest = flushRules(tabId, enforcedRules(tabId)); if (rest) deliverChatEvent(tabId, rest); } catch (_) {}
    try { brainTurnOver(tabId); } catch (_) {}
    try { dropChatShadowSession(tabId); } catch (_) {}
    dailyTabs.delete(tabId);
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('chat:exit', { tabId, code }); } catch (_) {}
  },
  appVersion: app.getVersion(),
  // Test runs shorten the handshake wait; unset in normal use.
  handshakeMs: Number(process.env.HUSK_HANDSHAKE_MS) || undefined,
  retryDelayMs: process.env.HUSK_HANDSHAKE_MS ? 100 : undefined,
  usedModels: (command, available) => usedModelRows((config.usedModels || {})[agentBaseName(command)], available),
  onModelUsed: (command, model) => noteUsedModels(command, [model]),
  contextWindow: (model, cwd, used) => resolveContextWindow(cwd || null, model, used || 0),
  log: (line) => { try { console.error(`[chat] ${line}`); } catch (_) {} },
});

// The agent's own words are repaired before anything else sees them: no model,
// no tokens. Only the user's enforced Brain rules apply.
// Each tab streams through one filter that holds back a tail a match could
// still grow into, released when the block or the turn ends.
const ruleFilters = new Map(); // tabId -> { kind, f, at }
const enforcedRules = (tabId) => brain.mechanicalRules({ scope: brainScope(tabId) });
function flushRules(tabId, rules, drop) {
  const cur = ruleFilters.get(tabId);
  if (!cur) return null;
  ruleFilters.delete(tabId);
  const text = cur.f.push('', rules, true);
  return text && !drop ? Object.assign({ type: cur.kind, text }, cur.at === undefined ? {} : { at: cur.at }) : null;
}
function enforceRules(tabId, event) {
  try {
    const t = event && event.type;
    const streaming = (t === 'text' || t === 'thought') && typeof event.text === 'string';
    const rules = enforcedRules(tabId);
    const cur = ruleFilters.get(tabId);
    // No enforced rules and nothing held back: the reply passes untouched.
    if (!rules.length && !cur) return [event];
    const out = [];
    if (cur && !(streaming && cur.kind === t)) {
      // A final message replaces the streamed block, held tail included.
      const rest = flushRules(tabId, rules, t === 'text_final' && cur.kind === 'text');
      if (rest) out.push(rest);
    }
    if (streaming) {
      let f = ruleFilters.get(tabId);
      if (!f) { f = { kind: t, f: createStreamFilter(), at: undefined }; ruleFilters.set(tabId, f); }
      if (f.at === undefined) f.at = event.at;
      event.text = f.f.push(event.text, rules);
      if (!event.text) return out;
      if (f.at !== undefined && event.at === undefined) event.at = f.at;
      f.at = undefined;
    } else if (t === 'text_final' && typeof event.text === 'string') {
      event.text = applyMechanical(event.text, rules);
    }
    out.push(event);
    return out;
  } catch (_) { return [event]; }
}

// The web app a chat writes, reported to its Preview when a turn ends.
const appWatch = require('./lib/app-watch').createAppWatch({
  home: HOME,
  tracked: async (file) => (await gitOutA(['-C', path.dirname(file), 'ls-files', '--error-unmatch', '--', path.basename(file)])) !== null,
});
const { createBrowserPolicy, webUrl, pageHost, typedAddress } = require('./lib/browser-policy');
const { isBrowserTool } = require('./lib/chat-events');
const { marksContext } = require('./lib/page-marks');
// What the browser may do for each chat.
const browserPolicy = createBrowserPolicy({ mode: () => config.browserOpen });
const toolKinds = new Map(); // `${tabId} ${id}` -> what a running tool call is: { kind, command }
function watchForApp(tabId, event) {
  if (event && event.type === 'tool') {
    const id = `${tabId} ${event.id}`;
    if (event.title) toolKinds.set(id, { kind: isBrowserTool(event) ? 'page' : event.kind, command: String((event.input && event.input.command) || '') });
    const { kind, command } = toolKinds.get(id) || {};
    if (event.status && event.status !== 'running') toolKinds.delete(id);
    // What a page says names no address or file of this chat's.
    if (kind === 'page') return;
    if (kind === 'execute' && event.output) browserPolicy.printed(tabId, event.output, command);
  }
  appWatch.note(tabId, event);
  if (!event || event.type !== 'turn_end') return;
  appWatch.end(tabId).then((built) => { if (built.touched) previewEmit(tabId, { type: 'built', ...built }); }).catch(() => {});
}

function deliverChatEvent(tabId, event) {
  try { if (event && event.type === 'session' && event.sessionId) chatSessionRegistry.add(event.sessionId); } catch (_) {}
  try { brainObserve(tabId, event); } catch (_) {}
  try { const t = chatTranscripts.get(tabId); if (t) transcriptStore.append(t.id, event); } catch (_) {}
  try { countDailyUsage(tabId, event); } catch (_) {}
  try { watchForApp(tabId, event); } catch (_) {}
  try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('chat:event', { tabId, event }); } catch (_) {}
}

// Every chat's events are kept on disk, so a discussion can be read back and
// continued with another CLI whether or not that CLI keeps a session file.
const transcriptStore = createTranscriptStore({ dir: path.join(CONFIG_DIR, 'transcripts'), fs });
const HANDOFFS_DIR = path.join(CONFIG_DIR, 'handoffs');
app.on('before-quit', () => transcriptStore.flushAll());
// tabId -> { id, agent, cwd }: the transcript the tab's chat is written to.
const chatTranscripts = new Map();
// tabId -> { context, from }: a handoff waiting for the tab's first prompt.
const pendingHandoffs = new Map();

function agentLabel(command) {
  const base = agentBaseName(command);
  const own = CustomClis.cleanClis(config.customClis).find((c) => c.command === String(command || '').trim().split(/\s+/)[0] || (agentBaseName(c.command) === base && !KNOWN_AGENTS.some((a) => a.command === base)));
  if (own) return own.label;
  const family = (base === 'claude' || /^claude[-_]/.test(base)) ? 'claude' : base;
  const def = KNOWN_AGENTS.find((a) => a.command === family);
  return def ? def.label : base;
}

function pruneTranscripts() {
  const days = config.transcriptRetentionDays === undefined ? 30 : Number(config.transcriptRetentionDays);
  try { transcriptStore.prune(days); } catch (_) {}
  try { pruneDir(fs, HANDOFFS_DIR, days); } catch (_) {}
}

// The events of the discussion a handoff starts from: a chat tab of this
// window, or a past session named by its CLI and session id.
function handoffSource(src) {
  const o = src && typeof src === 'object' ? src : {};
  if (o.tabId) {
    const t = chatTranscripts.get(String(o.tabId));
    if (!t) return { ok: false, error: 'this chat has no transcript yet' };
    const live = chatRuntime.list().find((c) => c.tabId === String(o.tabId));
    const kept = transcriptStore.read(t.id);
    const events = kept.length ? kept : (live && live.events) || [];
    return { ok: true, events, from: agentLabel(t.agent), cwd: t.cwd };
  }
  const agent = agentBaseName(String(o.agent || ''));
  const kept = transcriptId(agent, o.sessionId);
  if (kept && transcriptStore.has(kept)) return { ok: true, events: transcriptStore.read(kept), from: agentLabel(agent), cwd: typeof o.cwd === 'string' ? o.cwd : '' };
  const hist = readSessionHistory({ agent, sessionId: o.sessionId, cwd: o.cwd });
  if (!hist.ok) return hist;
  return { ok: true, events: hist.events, from: agentLabel(agent), cwd: typeof o.cwd === 'string' ? o.cwd : '' };
}

// -> { ok, mode: 'inline' | 'file', context, from, turns } | { ok: false, error }
function prepareHandoff(src) {
  let found;
  try { found = handoffSource(src); } catch (err) { return { ok: false, error: err.message }; }
  if (!found.ok) return found;
  return buildHandoff(found.events, {
    from: found.from,
    cwd: found.cwd,
    save: (text) => writePrivate(fs, HANDOFFS_DIR, `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}.md`, text),
  });
}

// chatCwd applies spawnPty's cwd policy: explicit override, else the active
// project, else the configured agentCwd, else HOME.
function chatCwd(overrideCwd) {
  const active = Array.isArray(config.projects) && config.projects.find((p) => p && p.id === config.activeProjectId);
  const dir = overrideCwd || (active && active.path) || config.agentCwd || HOME;
  try { if (fs.statSync(dir).isDirectory()) return dir; } catch (_) {}
  throw new Error(`Folder not found: ${dir}. Locate or recreate the folder before starting the agent.`);
}

// A chat tab has no PTY, but the status panel, the Context tab and the
// workspace readout all key off the active entry in `sessions` (cwd plus the
// pinned claude session id). A shadow entry with no pty gives a chat tab the
// same readouts; pty:list skips pty-less entries so it never shows as a
// terminal. Removed when the chat child goes away.
function chatShadowSession(tabId, cwd, claudeSessionId, command) {
  const s = sessions.get(tabId) || newSession(tabId);
  s.cwd = cwd;
  s.agentCommand = command;
  s.claudeSessionId = claudeSessionId || null;
  s.transcript = null;
  s.startedAt = Date.now();
  if (claudeSessionId) {
    try { rememberClaudeSession(cwd.replace(/[^a-zA-Z0-9]/g, '-'), claudeSessionId); } catch (_) {}
  }
  if (!activeSessionId) setActiveSession(tabId);
  return s;
}
function dropChatShadowSession(tabId) {
  const s = sessions.get(tabId);
  if (!s || s.pty) return;
  sessions.delete(tabId);
  if (activeSessionId === tabId) {
    activeSessionId = null;
    ptyProc = null;
    activePtyCwd = null;
    const next = sessions.keys().next();
    if (!next.done) setActiveSession(next.value);
  }
}

// One quiet line in the thread the first time a CLI version outside its tested range chats.
async function noticeUntestedVersion(tabId, cmd) {
  const out = untestedVersion(cmd, await agentVersionAsync(cmd.split(/\s+/)[0]));
  if (!out) return;
  const key = `${out.cli}@${out.version}`;
  const seen = Array.isArray(config.compatNoticed) ? config.compatNoticed : [];
  if (seen.includes(key)) return;
  config.compatNoticed = seen.concat(key).slice(-50);
  saveConfig(config);
  const range = out.min === out.max ? `${out.min}.x` : `${out.min}.x to ${out.max}.x`;
  const text = `${out.cli} ${out.version} is outside the versions Husk was tested with for ${out.feature} (${range}). Chat keeps working as long as the CLI answers.`;
  try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('chat:event', { tabId, event: { type: 'status', text } }); } catch (_) {}
}

ipcMain.handle('chat:start', async (_e, { tabId, command, cwd, replay, handoff, connection } = {}) => {
  const selected = resolveChatConnection({ config, connection, command });
  if (!selected.ok) return selected;
  const cmd = (command || config.agentCommand || 'claude').trim();
  const cli = cmd.split(/\s+/)[0];
  if (selected.connection === 'cli' && !isOnPath(cli)) return { ok: false, missing: true, cli, error: `${agentLabel(cli)} is not installed` };
  const dir = chatCwd(cwd);
  const transport = chatTransportFor(cmd);
  // A fresh chat is pinned to an id Husk picks; a resume already names its
  // session, and that is the id the shadow session, the per-project binding
  // and the chat record must carry, not a second one nothing ever wrote.
  const claudeSessionId = selected.connection === 'cli' && transport === 'claude' ? (chatCommandSessionId(cmd) || crypto.randomUUID()) : null;
  // A resumed chat paints its past turns in the renderer from the on-disk log,
  // but the runtime starts with an empty replay log, so a later reload rebuilt
  // an empty thread. Seeding the runtime log with those same turns means a
  // reload reconstructs the whole conversation, not just what came after the
  // resume. Bounded so a giant history cannot swell the log past its cap.
  const seed = Array.isArray(replay) ? replay.slice(-4000) : null;
  // Each tab chooses its connection independently of the new-chat default.
  const byokOpenai = selected.openai;
  // Read before the start: a tab handing off to itself is about to lose its log.
  const carried = handoff ? prepareHandoff(handoff) : null;
  pendingHandoffs.delete(tabId);
  dailyTabs.set(tabId, { awaitingBaseline: !!(seed && seed.length) });
  if (seed) { try { appWatch.learn(tabId, dir, seed); } catch (_) {} }
  const res = await chatRuntime.start({ tabId, command: cmd, cwd: dir, claudeSessionId, keepLog: seed, openai: byokOpenai, browser: byokOpenai ? null : await browserFor(tabId) });
  if (res && !res.ok && res.compat) res.compat.version = await agentVersionAsync(cmd.split(/\s+/)[0]);
  if (res && res.ok && selected.connection === 'cli') noticeUntestedVersion(tabId, cmd).catch(() => {});
  if (res && res.ok) {
    res.connection = selected.connection;
    const shadow = chatShadowSession(tabId, dir, selected.connection === 'cli' && transport === 'claude' ? (res.sessionId || claudeSessionId) : null, cmd);
    shadow.connection = selected.connection;
    if (selected.connection === 'cli' && transport === 'claude') { try { chatSessionRegistry.add(res.sessionId || claudeSessionId); } catch (_) {} }
    const agent = selected.connection === 'endpoint' ? 'openai' : agentBaseName(cmd);
    const id = transcriptId(agent, res.sessionId || claudeSessionId || crypto.randomUUID());
    if (id) {
      chatTranscripts.set(tabId, { id, agent, cwd: dir, connection: selected.connection });
      // A resumed chat's earlier turns open its transcript when it has none.
      if (seed && !transcriptStore.has(id)) { for (const ev of seed) transcriptStore.append(id, ev); transcriptStore.flush(id); }
    }
    if (carried) {
      if (carried.ok) pendingHandoffs.set(tabId, { context: carried.context, from: carried.from });
      res.handoff = carried.ok ? { ok: true, mode: carried.mode, from: carried.from, turns: carried.turns } : { ok: false, error: carried.error };
    }
  }
  return res;
});
// The handoff text itself, for a CLI that only runs in a terminal: the
// renderer pastes it into that CLI's prompt.
ipcMain.handle('chat:handoff', (_e, src = {}) => {
  const r = prepareHandoff(src);
  return r.ok ? { ok: true, mode: r.mode, context: r.context, from: r.from, turns: r.turns } : r;
});

// Stage a transcript for an existing chat without sending or replacing its history.
ipcMain.handle('chat:handoffTo', (_e, { source, targetTabId } = {}) => {
  const target = chatRuntime.info(targetTabId);
  if (!target) return { ok: false, error: 'The destination chat is no longer open.' };
  if (source?.tabId === targetTabId) return { ok: false, error: 'Choose a different destination chat.' };
  if (target.turnOpen) return { ok: false, error: 'Wait for the destination reply to finish before moving this discussion.' };
  if (pendingHandoffs.has(targetTabId)) return { ok: false, error: 'This chat already has discussion context waiting for its next message.' };
  const carried = prepareHandoff(source);
  if (!carried.ok) return carried;
  pendingHandoffs.set(targetTabId, { context: carried.context, from: carried.from });
  return { ok: true, turns: carried.turns, from: carried.from };
});

// Who the claude CLI is signed in as, for the notice after a sign-in finishes.
// Read from the CLI itself rather than its credential files.
// A named command is read only when it is one of the known CLIs.
ipcMain.handle('auth:status', async (_e, { tabId, command } = {}) => {
  if (command !== undefined && !KNOWN_AGENTS.some((a) => a.command === command)) return { ok: false, error: 'unknown CLI' };
  return readCliSignIn(command || activeAgentCommand(tabId));
});
async function readCliSignIn(command) {
  if (chatTransportFor(command) !== 'claude') return { ok: false, error: 'The active CLI has no sign-in status to report' };
  const env = buildAgentEnv();
  const exe = resolveAgentExe(String(command).split(/\s+/)[0], env.PATH);
  try {
    const out = await new Promise((resolve, reject) => {
      execFile(exe, ['auth', 'status', '--json'], { env, timeout: 15000, maxBuffer: 256 * 1024 }, (err, stdout) => {
        if (err) reject(err); else resolve(String(stdout || ''));
      });
    });
    const o = JSON.parse(out);
    return {
      ok: true,
      loggedIn: !!o.loggedIn,
      email: typeof o.email === 'string' ? o.email : '',
      subscriptionType: typeof o.subscriptionType === 'string' ? o.subscriptionType : '',
      orgName: typeof o.orgName === 'string' ? o.orgName : '',
    };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'could not read the sign-in status' };
  }
}
// An actionable message when a one-shot run failed because its CLI is signed out, else null.
async function signedOutMessage(command) {
  const s = await readCliSignIn(command).catch(() => null);
  if (!s || !s.ok || s.loggedIn) return null;
  const cli = String(command).trim().split(/\s+/)[0];
  return `${cli} is not signed in. Open a chat with ${cli} and type /login to sign in, then try again.`;
}
ipcMain.handle('chat:list', () => ({ ok: true, sessions: chatRuntime.list().map((c) => ({ ...c, connection: c.transport === 'openai' ? 'endpoint' : 'cli' })) }));
// chat:history reads a past session's on-disk log and returns it as chat
// events, so a resumed session opens in Chat view with its conversation
// already on screen. Paths are built here from validated ids, never taken
// from the renderer.
// A long session (hours of work, pasted screenshots) runs to tens of MB.
// Only the tail is read: the replay keeps the last few thousand events anyway,
// and refusing the file used to drop the resume back to Terminal view.
const HISTORY_TAIL_BYTES = 12 * 1024 * 1024;
ipcMain.handle('chat:history', (_e, opts = {}) => readSessionHistory({ agent: opts && opts.agent, sessionId: opts && opts.sessionId, cwd: opts && opts.cwd }));
function readSessionHistory({ agent, sessionId, cwd, tailBytes = HISTORY_TAIL_BYTES } = {}) {
  const a = String(agent || (config.agentCommand || 'claude')).trim().split(/\s+/)[0].toLowerCase();
  const id = String(sessionId || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{3,120}$/.test(id)) return { ok: false, error: 'bad session id' };
  let file = null;
  let root = null;
  if (a === 'claude') {
    if (typeof cwd !== 'string' || !cwd) return { ok: false, error: 'cwd required' };
    root = path.join(CLAUDE_DIR, 'projects');
    file = path.join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
  } else if (a === 'copilot') {
    root = path.join(COPILOT_DIR, 'session-state');
    file = path.join(root, id, 'events.jsonl');
  } else if (a === 'codex') {
    const saved = listCodexSessions().find((s) => s.id === id);
    if (!saved) return { ok: false, error: 'no session log yet' };
    file = saved.path;
    const codexHome = process.env.CODEX_HOME || path.join(HOME, '.codex');
    root = [path.join(codexHome, 'sessions'), path.join(codexHome, 'archived_sessions')]
      .find((dir) => isInside(dir, file));
    if (!root) return { ok: false, error: 'refused' };
  } else {
    return { ok: false, error: a + ' keeps no readable session log' };
  }
  if (!isInside(root, file)) return { ok: false, error: 'refused' };
  // The agents Husk runs write these files, so a planted symlink here could
  // point the read at an arbitrary file. Canonicalize the real path, and
  // open with O_NOFOLLOW like fs:readFile, so a symlink at the path is refused.
  if (!realPathInside(file, root)) return { ok: false, error: 'refused' };
  try {
    // Stat and read through one descriptor so the checks hold for the bytes read.
    let raw;
    let truncated = false;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return { ok: false, error: 'not a file' };
      const len = Math.min(st.size, tailBytes);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, st.size - len);
      raw = buf.subarray(0, n).toString('utf8');
      truncated = st.size > tailBytes;
    } finally { fs.closeSync(fd); }
    if (truncated) {
      // The cut lands mid-line; drop that partial first line.
      const nl = raw.indexOf('\n');
      raw = nl === -1 ? '' : raw.slice(nl + 1);
    }
    const events = transcriptToEvents(a, raw);
    if (truncated) events.unshift({ type: 'status', text: 'Earlier messages in this session are not shown.' });
    return { ok: true, agent: a, events, truncated };
  } catch (err) {
    return { ok: false, error: err.code === 'ENOENT' ? 'no session log yet' : err.message };
  }
}

// ─── Background image ────────────────────────────────────────────────────────────
// The picked file is read and checked here, re-encoded in a sandboxed helper
// window, and only the re-encoded copy is stored and served.

// Runs one call in a fresh helper window and settles with what it returns.
function imageHelper(call) {
  return new Promise((resolve, reject) => {
    const helper = new BrowserWindow({
      show: false,
      width: 64,
      height: 64,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false },
    });
    let timer = null;
    const finish = (settle, value) => {
      clearTimeout(timer);
      if (!helper.isDestroyed()) helper.destroy();
      settle(value);
    };
    const fail = () => finish(reject, new Error('That image could not be read.'));
    timer = setTimeout(fail, 60_000);
    helper.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    helper.webContents.on('will-navigate', (e) => e.preventDefault());
    helper.webContents.on('render-process-gone', fail);
    helper.loadFile(path.join(__dirname, 'renderer', 'bg-encode.html'))
      .then(() => helper.webContents.executeJavaScript(call))
      .then((result) => finish(resolve, result), fail);
  });
}

function helperArgs(bytes, mime, maxSide) {
  return `${JSON.stringify(bytes.toString('base64'))}, ${JSON.stringify(mime)}, ${Number(maxSide)}`;
}

function reencodeBackground(bytes, mime) {
  return imageHelper(`encodeBackground(${helperArgs(bytes, mime, bgImage.MAX_SIDE)})`)
    .then((encoded) => Buffer.from(String(encoded), 'base64'));
}

function setBackground(next) {
  config = { ...config, background: next };
  saveConfig(config);
  bgImage.pruneStored(BACKGROUNDS_DIR, next ? `${next.hash}.${next.ext}` : null);
  return { ok: true, background: next };
}

// The file comes from the system picker, never from a path the renderer names.
ipcMain.handle('background:choose', async () => {
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a background image',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  });
  if (picked.canceled || !picked.filePaths.length) return { ok: true, canceled: true, background: config.background };
  try {
    const source = bgImage.readRegularFile(picked.filePaths[0]);
    const { mime } = bgImage.inspectImage(source);
    const stored = bgImage.storeImage(BACKGROUNDS_DIR, await reencodeBackground(source, mime));
    return setBackground(bgImage.sanitizeBackground({ ...config.background, ...stored }));
  } catch (err) {
    return { ok: false, error: err.message, background: config.background };
  }
});
ipcMain.handle('background:remove', () => setBackground(null));
ipcMain.handle('background:setDisplay', (_e, { dim, blur } = {}) => {
  if (!config.background) return { ok: true, background: null };
  return setBackground(bgImage.sanitizeBackground({ ...config.background, dim, blur }));
});

// Answers husk-bg requests with a stored image and nothing else.
function serveBackground(request) {
  // The same scheme serves two content-addressed stores: the chat background and
  // Brain images. Both name files by hash. storedPathForUrl only validates the
  // name, not that the file is present, so the dir that actually holds it is the
  // one whose candidate path exists.
  const candidates = request.method === 'GET'
    ? [BACKGROUNDS_DIR, BRAIN_MEDIA_DIR].map((d) => bgImage.storedPathForUrl(d, request.url)).filter(Boolean)
    : [];
  const file = candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } });
  if (!file) return new Response(null, { status: 404 });
  try {
    return new Response(bgImage.readRegularFile(file), {
      headers: {
        'content-type': file.endsWith('.png') ? 'image/png' : 'image/jpeg',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    });
  } catch (_) {
    return new Response(null, { status: 404 });
  }
}
protocol.registerSchemesAsPrivileged([{ scheme: bgImage.SCHEME, privileges: { standard: true } }]);


// ─── Brain ───────────────────────────────────────────────────────────────────
// What Husk remembers, kept in one file under the config directory (see
// src/lib/brain.js). A prompt wakes the memories that bear on it and carries
// them to the agent; a turn that ends well leaves a decision behind. Every
// firing is reported to the renderer, which is what the Brain page draws.
const brainPaths = new Map();
function brainCanonPath(p) {
  if (!brainPaths.has(p)) {
    let real = p;
    try { real = fs.realpathSync(p); } catch (_) {}
    if (brainPaths.size > 500) brainPaths.clear();
    brainPaths.set(p, real);
  }
  return brainPaths.get(p);
}
const brain = createBrain({ file: path.join(CONFIG_DIR, 'brain.json'), fs, canonPath: brainCanonPath });
// The turn each chat tab is in: what was asked, and the reply as it builds.
const brainTurns = new Map();

function brainScope(tabId) {
  const s = tabId ? sessions.get(tabId) : null;
  return (s && s.cwd) || chatCwd(null);
}

function brainActivity(kind, ids) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('brain:activity', { kind, ids: ids || [], busy: brain.isEnabled() && brainTurns.size > 0 });
  } catch (_) {}
}

function brainTurnOver(tabId) {
  if (brainTurns.delete(tabId)) brainActivity('idle');
}

// How often, at most, a turn's words are read against the memories.
const BRAIN_THINK_MS = 700;
const BRAIN_THINK_TAIL = 500;

// Follows a turn's stream. The outcome kept is the last thing the agent said,
// since the text before a tool call is commentary on the way there. Along the
// way, what the agent is saying, thinking and doing is read against the
// memories, and the ones it touches are reported as it goes.
function brainObserve(tabId, ev) {
  const t = brainTurns.get(tabId);
  if (!t || !ev) return;
  const heard = ev.type === 'text' || ev.type === 'thought' ? (ev.text || '')
    : ev.type === 'tool' ? ` ${ev.title || ''} ${ev.detail || ''} ` : '';
  if (heard) {
    t.heard = (t.heard + heard).slice(-BRAIN_THINK_TAIL);
    const now = Date.now();
    if (now - t.thoughtAt >= BRAIN_THINK_MS) {
      t.thoughtAt = now;
      const ids = brain.resonate(t.heard, { scope: t.scope });
      if (ids.join() !== t.touching.join()) { t.touching = ids; brainActivity('think', ids); }
    }
  }
  if (ev.type === 'text') t.cur += ev.text || '';
  else if (ev.type === 'text_final') t.cur = ev.text || '';
  else if (ev.type === 'block_end' || ev.type === 'tool') { if (t.cur.trim()) t.last = t.cur; t.cur = ''; }
  else if (ev.type === 'error') brainTurnOver(tabId);
  else if (ev.type === 'turn_end') {
    brainTurns.delete(tabId);
    const kept = !ev.isError && ev.stopReason !== 'cancelled'
      ? brain.captureTurn({ prompt: t.prompt, outcome: t.cur.trim() || t.last, scope: t.scope }) : null;
    brainActivity(kept && kept.ok ? 'capture' : 'idle', kept && kept.ok ? [kept.node.id] : []);
  }
}

ipcMain.handle('chat:compact', (_e, opts = {}) => chatRuntime.compact({ tabId: opts.tabId }));

ipcMain.handle('chat:prompt', async (_e, { tabId, text, images, at } = {}) => {
  const ask = String(text || '');
  appWatch.begin(tabId, (chatRuntime.info(tabId) || {}).cwd);
  browserPolicy.said(tabId, ask);
  handBack(tabId, Number(at) || Date.now());
  // A slash command is an instruction to the CLI, not a question: it must reach
  // it untouched, and it is not something to remember.
  const command = ask.trimStart().startsWith('/');
  const scope = brainScope(tabId);
  const found = command ? { hits: [], context: '' } : brain.recall(ask, { scope });
  // A handoff rides ahead of the first real prompt, once.
  const carried = command ? null : pendingHandoffs.get(tabId);
  const context = [found.context, carried && carried.context, command ? '' : marksContext(images)].filter(Boolean).join('\n\n');
  const after = command ? marksContext(images) : '';
  const res = await chatRuntime.prompt({ tabId, text, images, context, after, notice: carried ? `Continued from ${carried.from}` : '' });
  if (res && res.ok && carried) pendingHandoffs.delete(tabId);
  if (res && res.ok && !command) {
    const handed = found.hits.map((h) => h.id);
    brainTurns.set(tabId, { prompt: ask, scope, cur: '', last: '', handed, touching: [], heard: '', thoughtAt: 0 });
    brainActivity('recall', handed);
  }
  return res;
});

ipcMain.handle('brain:graph', (_e, { all } = {}) => {
  const scope = chatCwd(null);
  // What turns in flight are holding and touching right now, so a page
  // opened in the middle of one shows it.
  const live = { handed: [], touching: [] };
  for (const t of brainTurns.values()) { live.handed.push(...t.handed); live.touching.push(...t.touching); }
  return { ok: true, scope, scopeName: path.basename(scope) || scope, all: !!all, live, ...brain.graph({ scope, all: !!all }) };
});
ipcMain.handle('brain:addNote', (_e, { text, global } = {}) => {
  const r = brain.addNote({ text, scope: global ? '' : chatCwd(null) });
  if (r.ok) brainActivity('learn', [r.node.id]);
  return r;
});
// A rule applies everywhere unless its author limits it to the open workspace.
ipcMain.handle('brain:addRule', (_e, { text, workspace, check } = {}) => {
  const r = brain.addRule({ text, check, scope: workspace ? chatCwd(null) : '' });
  if (r.ok) brainActivity('learn', [r.node.id]);
  return r;
});
ipcMain.handle('brain:rule', (_e, { id, rule, on, workspace, check } = {}) => brain.setRule(id, Object.assign(
  {},
  typeof rule === 'boolean' ? { rule } : {},
  typeof on === 'boolean' ? { on } : {},
  typeof workspace === 'boolean' ? { scope: workspace ? chatCwd(null) : '' } : {},
  check === null || (check && typeof check === 'object') ? { check } : {},
)));
// The files come from the system picker, never from a path the renderer names.
ipcMain.handle('brain:addFiles', async (_e, { global } = {}) => {
  const picked = await dialog.showOpenDialog(mainWindow, { title: 'Teach the Brain from files', properties: ['openFile', 'multiSelections'] });
  if (picked.canceled || !picked.filePaths.length) return { ok: true, added: [], failed: [] };
  const scope = global ? '' : chatCwd(null);
  const added = [];
  const failed = [];
  for (const p of picked.filePaths) {
    const name = path.basename(p);
    try {
      let content;
      // PDF and office documents are binary; their text is extracted first.
      // Everything else is read as UTF-8 and rejected later if it is binary.
      if (isOfficeDoc(p)) {
        let st;
        try { st = fs.statSync(p); } catch (_) { failed.push({ name, error: 'could not open that file' }); continue; }
        if (!st.isFile()) { failed.push({ name, error: 'choose a regular file to learn from' }); continue; }
        if (st.size > BRAIN_FILE_MAX_BYTES) { failed.push({ name, error: 'that file is too large to learn from' }); continue; }
        try { content = await extractDocText(p); }
        catch (_) { failed.push({ name, error: 'could not read text from that document' }); continue; }
        if (!content) { failed.push({ name, error: 'no readable text in that document' }); continue; }
      } else {
        const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
        try {
          const st = fs.fstatSync(fd);
          if (!st.isFile()) { failed.push({ name, error: 'choose a regular file to learn from' }); continue; }
          if (st.size > BRAIN_FILE_MAX_BYTES) { failed.push({ name, error: 'that file is too large to learn from' }); continue; }
          const buf = Buffer.alloc(BRAIN_FILE_MAX_BYTES + 1);
          let total = 0;
          while (total < buf.length) {
            const n = fs.readSync(fd, buf, total, buf.length - total, total);
            if (!n) break;
            total += n;
          }
          if (total > BRAIN_FILE_MAX_BYTES) { failed.push({ name, error: 'that file is too large to learn from' }); continue; }
          content = buf.subarray(0, total).toString('utf8');
        } finally { fs.closeSync(fd); }
      }
      const r = brain.addFile({ path: p, content, scope });
      if (r.ok) added.push({ id: r.node.id, name, chunks: r.chunks });
      else failed.push({ name, error: r.error });
    } catch (err) { failed.push({ name, error: err.message }); }
  }
  if (added.length) brainActivity('learn', added.map((a) => a.id));
  return { ok: true, added, failed };
});
ipcMain.handle('brain:addImage', async (_e, { global, caption } = {}) => {
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Teach the Brain from an image',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg'] }],
  });
  if (picked.canceled || !picked.filePaths.length) return { ok: true, canceled: true };
  const p = picked.filePaths[0];
  const name = path.basename(p);
  const scope = global ? '' : chatCwd(null);
  try {
    const bytes = bgImage.readRegularFile(p);
    const ref = bgImage.storeImage(BRAIN_MEDIA_DIR, bytes);
    const r = brain.addImage({ name, caption, ref, scope });
    if (!r.ok) return { ok: false, error: r.error };
    brainActivity('learn', [r.node.id]);
    return { ok: true, id: r.node.id, name };
  } catch (err) { return { ok: false, error: err.message || 'that image could not be used' }; }
});
ipcMain.handle('brain:remove', (_e, { id } = {}) => brain.remove(id));
ipcMain.handle('brain:pin', (_e, { id, pinned } = {}) => brain.setPinned(id, pinned));
ipcMain.handle('brain:setEnabled', (_e, { on } = {}) => {
  const r = brain.setEnabled(on);
  brainActivity('idle');
  return r;
});
ipcMain.handle('chat:cancel', (_e, { tabId } = {}) => chatRuntime.cancel({ tabId }));
ipcMain.handle('chat:permission', (_e, { tabId, requestId, optionId, answers } = {}) => chatRuntime.permission({ tabId, requestId, optionId, answers }));
ipcMain.handle('chat:allowAll', (_e, { tabId, on } = {}) => chatRuntime.allowAll({ tabId, on: !!on }));
ipcMain.handle('chat:stopJob', (_e, { tabId, id } = {}) => chatRuntime.stopJob({ tabId, id }));
ipcMain.handle('chat:jobOutput', (_e, { tabId, id } = {}) => readJobOutput(chatRuntime.jobFile({ tabId, id }), id));
ipcMain.handle('openai:models', (_e, { baseUrl, apiKey } = {}) => new Promise((resolve) => {
  if (!baseUrl || typeof baseUrl !== 'string') return resolve({ ok: false, error: 'base URL required' });
  openaiModels({ baseUrl, apiKey }, (err, models) => resolve(err ? { ok: false, error: err.message } : { ok: true, models: Array.isArray(models) ? models : [] }));
}));
ipcMain.handle('chat:setModel', (_e, { tabId, modelId, modelName } = {}) => chatRuntime.setModel({ tabId, modelId, modelName }));
ipcMain.handle('chat:setEffort', (_e, { tabId, effort } = {}) => chatRuntime.setEffort({ tabId, effort }));
ipcMain.handle('chat:stop', async (_e, { tabId } = {}) => {
  pendingHandoffs.delete(tabId);
  const r = await chatRuntime.stop({ tabId });
  brainTurnOver(tabId);
  dropChatShadowSession(tabId);
  return r;
});

// ─── Autopilot Mode IPC ────────────────────────────────────────────────────
//
// The supervisor module owns one autonomous-run lifecycle: snapshot, audit log,
// budget meter, halt-on-cap. main.js wires it through IPC and tracks the active
// runner, so one session id only ever has one run.
//
// Encryption: electron safeStorage wraps the OS keychain APIs (libsecret /
// macOS Keychain / Windows DPAPI). When `isEncryptionAvailable` reports true,
// every snapshot-store and audit-log blob is wrapped with it. On a headless or
// dev build it reports false, blobs are written plain inside the Husk user-data
// dir, and the supervisor reports the run as "trusted-by-rewind".

const Autopilot = require('./lib/autonomy');
const AgentOneShot = require('./lib/agent-oneshot');
const { withAutopilotArgs, runsUnasked } = require('./lib/autopilot-args');
const AutopilotStatus = require('./lib/autopilot-status');
const AutopilotQuestion = require('./lib/autopilot-question');
const { applyWorkerChangesToIntegrator, applyWorkersWhenIntegratorEmpty } = require('./lib/autopilot-integrate');
const { groupHistoryRuns } = require('./lib/autopilot-history');
const electronApp = require('electron');
const { execFileSync } = require('child_process');

// runs-pool: concurrent Autopilot runs, each keyed by runId. Each run owns a
// dedicated PTY (separate from the focused chat PTY) and its own git worktree,
// so N runs execute side by side without sharing terminal state or files.
// Each entry: { runner, pty, _dataDisposable, _exitDisposable, worktreePath,
//               workspaceRoot, isWorktree, outputBuf, flushTimer, finishing,
//               tickInterval }
const runs = new Map();
const pendingRuns = []; // { runId, payload, workspaceRoot } queued past the concurrency cap
const AP_MAX_CONCURRENT = 4;
const AUT_OUTPUT_FLUSH_MS = 250;

const { applyWorktreeChanges, findApplyConflicts, isSafeRelPath: isSafeApplyRelPath } = require('./lib/autopilot-apply');
const Orchestrator = require('./lib/autopilot-orchestrator');
const { classifyTier } = require('./lib/model-routing');
const { resolveTaskRoute, availableRoutes, seedTaskRouting, resolveCollabRoutes, resolveWorkflowRoutes } = require('./lib/task-routing');
const { resolveChatConnection, applyCliEndpoint } = require('./lib/chat-connection');
const { agentBaseName } = require('./lib/agent-oneshot');
const {
  modelFlagFor,
  parseModelCatalog,
  providerLabel,
  titleFromId,
  usedModelRows,
  uniqueModels,
  fallbackModelsFor,
  isModelValueUsable,
} = require('./lib/model-catalog');

function autopilotStorageRoot() {
  return path.join(app.getPath('userData'), 'autonomy');
}

// Retained-runs registry: a finished run keeps its worktree on disk until the
// operator applies or discards it, so the agent's changes stay reviewable. The
// registry is a small JSON file, so retained worktrees survive an app restart
// and each entry names its worktree path and origin workspace.
function retainedRegistryPath() {
  return path.join(app.getPath('userData'), 'autopilot-retained.json');
}
function readRetained() {
  try {
    const j = JSON.parse(fs.readFileSync(retainedRegistryPath(), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch (_) { return {}; }
}
function writeRetained(map) {
  try { fs.writeFileSync(retainedRegistryPath(), JSON.stringify(map, null, 2)); } catch (_) {}
}
function retainRun(runId, entry) {
  const map = readRetained();
  map[runId] = entry;
  writeRetained(map);
}
function getRetained(runId) {
  return readRetained()[runId] || null;
}
function dropRetained(runId) {
  const map = readRetained();
  if (map[runId]) { delete map[runId]; writeRetained(map); }
}
function autopilotCrypto() {
  try {
    if (electronApp.safeStorage && electronApp.safeStorage.isEncryptionAvailable()) {
      return {
        encrypt: (buf) => electronApp.safeStorage.encryptString(buf.toString('base64')),
        decrypt: (buf) => Buffer.from(electronApp.safeStorage.decryptString(buf), 'base64'),
      };
    }
  } catch (_) {}
  return { encrypt: null, decrypt: null };
}

// Create an isolated git worktree for a run so concurrent runs never touch
// each other's files or the operator's working tree. The worktree lives under
// a managed root in userData, never inside the project tree or HOME.
function createRunWorktree(runId, workspaceRoot) {
  const wtRoot = path.join(app.getPath('userData'), 'autopilot-worktrees');
  const wtPath = path.join(wtRoot, runId);
  // Refuse HOME
  if (path.resolve(workspaceRoot) === path.resolve(HOME)) {
    return { ok: false, error: 'worktree refused for home directory' };
  }
  // Check git repo
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: workspaceRoot, stdio: 'pipe' });
  } catch (_) {
    return { ok: false, error: 'project is not a git repository; Autopilot requires git for worktree isolation' };
  }
  // Confine wtPath under wtRoot (never inside project tree or HOME)
  const resolvedWt = path.resolve(wtPath);
  const resolvedWtRoot = path.resolve(wtRoot);
  if (!resolvedWt.startsWith(resolvedWtRoot + path.sep) && resolvedWt !== resolvedWtRoot) {
    return { ok: false, error: 'worktree path escapes managed root' };
  }
  const resolvedHome = path.resolve(HOME);
  if (resolvedWt === resolvedHome || resolvedWt.startsWith(resolvedHome + path.sep + '..')) {
    return { ok: false, error: 'worktree path resolves to HOME or above' };
  }
  try {
    fs.mkdirSync(wtRoot, { recursive: true });
    execFileSync('git', ['worktree', 'add', wtPath, 'HEAD'], { cwd: workspaceRoot, stdio: 'pipe' });
    return { ok: true, worktreePath: wtPath };
  } catch (err) {
    return { ok: false, error: `git worktree add failed: ${(err && err.message) || String(err)}` };
  }
}

function autopilotWorktreeRoot() {
  return path.join(app.getPath('userData'), 'autopilot-worktrees');
}

function isAutopilotWorkspacePath(p) {
  if (typeof p !== 'string' || !p.trim()) return false;
  try {
    const root = path.resolve(autopilotWorktreeRoot());
    const abs = path.resolve(p);
    if (abs === root || abs.startsWith(root + path.sep)) return true;
    return abs.split(path.sep).includes('autopilot-worktrees');
  } catch (_) {
    return false;
  }
}

// Remove a run's worktree. Prefer `git worktree remove` (also prunes the
// admin ref); fall back to a plain recursive delete if git refuses.
function removeRunWorktree(worktreePath, workspaceRoot) {
  try {
    execFileSync('git', ['worktree', 'remove', worktreePath, '--force'], { cwd: workspaceRoot || path.dirname(worktreePath), stdio: 'pipe' });
  } catch (_) {
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch (_) {}
  }
}

// Startup reconciliation for crash-orphaned worktrees. A crash or force-quit
// during a live run never reaches finishRun, so its worktree is left under
// autopilot-worktrees/ with no retained-runs entry. On startup the runs Map is
// empty, so every worktree dir not in the retained registry is such an orphan: a
// clean one is pruned, and one with real changes is retained so the review UI
// surfaces it. Fully guarded so a reconcile failure never blocks startup.
function reconcileOrphanWorktrees() {
  const wtRoot = path.join(app.getPath('userData'), 'autopilot-worktrees');
  let entries;
  try { entries = fs.readdirSync(wtRoot, { withFileTypes: true }); } catch (_) { return; }
  const retained = readRetained();
  let pruned = 0; let recovered = 0;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const runId = ent.name;
    if (retained[runId]) continue;                 // already tracked for review
    const wtPath = path.join(wtRoot, runId);
    let workspaceRoot = null; let porcelain = null;
    try {
      // .git-common-dir points at the MAIN repo's .git; its parent is origin.
      const commonDir = execFileSync('git', ['-C', wtPath, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: 'pipe' }).trim();
      const absCommon = path.isAbsolute(commonDir) ? commonDir : path.resolve(wtPath, commonDir);
      workspaceRoot = path.dirname(absCommon);
      porcelain = execFileSync('git', ['-C', wtPath, 'status', '--porcelain=v1'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (_) {
      // Invalid worktree metadata is pruned from the retained-run directory.
      try { fs.rmSync(wtPath, { recursive: true, force: true }); pruned++; } catch (_) {}
      continue;
    }
    const changes = [];
    for (const c of parsePorcelain(porcelain)) {
      if (!c || c.status === 'ignored') continue;
      if (c.status === 'renamed') {
        if (c.oldPath) changes.push({ path: c.oldPath, status: 'deleted' });
        changes.push({ path: c.path, status: 'added' });
      } else if (c.status === 'copied') {
        changes.push({ path: c.path, status: 'added' });
      } else {
        changes.push({ path: c.path, status: c.status === 'untracked' ? 'added' : c.status });
      }
    }
    if (!changes.length) {
      removeRunWorktree(wtPath, workspaceRoot);      // clean: nothing to lose
      pruned++;
      continue;
    }
    // Orphan with real work: preserve it for review rather than delete.
    retainRun(runId, {
      runId, sessionId: runId, goal: null,
      groupId: null, role: null, isIntegrator: false, agent: null,
      worktreePath: wtPath, workspaceRoot, changes,
      metrics: { durationMs: 0, tokens: 0, dollars: 0, fileCount: changes.length },
      endedAt: new Date().toISOString(), recovered: true,
    });
    recovered++;
  }
  if (pruned || recovered) {
    try { console.log(`[autopilot] reconciled orphan worktrees: pruned ${pruned}, recovered ${recovered}`); } catch (_) {}
  }
}

// Parse an agent's own cumulative token counter out of raw PTY output (codex
// "1,234 tokens used", "total tokens: 56k"). Context gauges ("152k/200k tokens")
// and per-turn stream counters ("↓ 1.5k tokens") are not matched: they report
// the loaded window, not consumption.
function parseRunTokenStatus(text) {
  if (!text) return null;
  const toN = (raw, suffix) => {
    const n = parseFloat(String(raw).replace(/,/g, ''));
    if (!Number.isFinite(n)) return null;
    const mult = suffix && /m/i.test(suffix) ? 1_000_000 : (suffix && /k/i.test(suffix) ? 1000 : 1);
    return Math.floor(n * mult);
  };
  const used = text.match(/(\d[\d,.]*)\s*([kKmM]?)\s*tokens?\s+used\b/i);
  if (used) return toN(used[1], used[2]);
  const total = text.match(/total\s+tokens?\s*[:=]?\s*(\d[\d,.]*)\s*([kKmM]?)/i);
  if (total) return toN(total[1], total[2]);
  const usedColon = text.match(/tokens?\s+used\s*[:=]\s*(\d[\d,.]*)\s*([kKmM]?)/i);
  if (usedColon) return toN(usedColon[1], usedColon[2]);
  return null;
}

function parseRunModelStatus(text) {
  const src = String(text || '');
  let found = '';
  for (const raw of src.split('\n')) {
    const line = raw.trim();
    if (!line || !/(working|session:|plan:|context|reasoning|model)/i.test(line)) continue;
    let m = line.match(/\b(gpt-[0-9][A-Za-z0-9._-]*)\b/i);
    if (m) { found = m[1].toUpperCase(); continue; }
    m = line.match(/\bGPT[-\s]?([0-9](?:\.[0-9]+)?)(\s+mini)?\b/i);
    if (m) { found = `GPT-${m[1]}${m[2] ? ' mini' : ''}`; continue; }
    m = line.match(/\b(claude-(?:opus|sonnet|haiku|fable)[A-Za-z0-9._-]*)\b/i);
    if (m) { found = m[1]; continue; }
    m = line.match(/\bClaude\s+(Opus|Sonnet|Haiku|Fable)(?:\s+([0-9](?:\.[0-9]+)?))?\b/i);
    if (m) { found = `Claude ${m[1]}${m[2] ? ' ' + m[2] : ''}`; continue; }
    m = line.match(/\b(gemini-[A-Za-z0-9._-]*)\b/i);
    if (m) { found = m[1]; continue; }
    m = line.match(/\bGemini\s+([0-9](?:\.[0-9]+)?)(?:\s+([A-Za-z]+))?\b/i);
    if (m) { found = `Gemini ${m[1]}${m[2] ? ' ' + m[2] : ''}`; }
  }
  return found;
}

// Busy marker rendered by agent TUIs while generating or running a tool.
// Mirrors the renderer's detection; lives here because run PTYs have no
// renderer terminal and the idle watchdog below observes the run directly.
const AP_RUN_WORKING_RE = /esc to interrupt|\(\s*\d+\s*s\s*[·•.]|\bworking\b/i;
// Generous quiet windows: a run PTY can go byteless for a long stretch during a
// silent tool call (build, test suite) with a static busy marker on screen, so
// these thresholds only trip on runs that are genuinely parked.
const AP_RUN_NUDGE_PAUSE_MS = 45000;
const AP_RUN_IDLE_END_MS = 120000;
const AP_RUN_MAX_NUDGES = 5;
const AP_INTEGRATOR_MAX_NUDGES = 2;
const AP_INTEGRATOR_IDLE_END_MS = 60000;
const AP_RUN_STARTUP_STALL_MS = 180000;

// Agents sometimes paraphrase the completion sentinel ("Goal fully met",
// "audit complete", "Stopping.") instead of printing it verbatim, so a quiet
// agent whose last narration reads as a completion claim finishes the run.
const AP_COMPLETION_CLAIM_RE = new RegExp(
  '\\b(goal (is )?(already )?(fully )?(met|achieved|complete)'
  + '|task (is )?(complete|finished|done)'
  + '|nothing (left|more) to do'
  + '|nothing (to (group|fix|report|change|commit)|remaining)'
  + '|no (open|remaining) (work|work items|markers|changes)'
  + '|work is (done|complete)'
  + '|report delivered'
  + '|deliverable is complete'
  + '|implementation (is )?complete'
  + '|audit complete'
  + '|fully done)\\b'
  + '|\\bstopping[.!]?\\s*$', 'i');
const AP_RUN_FEED_LINE_MAX = 300;

// ── Per-run activity source ─────────────────────────────────────────────────
// Each run streams its own activity to the renderer, keyed by runId. The primary
// source is the agent's session transcript (jsonl) under the run's worktree
// project dir: structured narration plus authoritative token usage. Agents that
// write no transcript fall back to ANSI-stripped complete lines from the run's
// PTY, deduped per run.
// Project-dir name the agent CLI uses for a cwd's transcripts: every
// non-alphanumeric character becomes a dash, dots included.
function claudeProjectDirName(cwd) {
  return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');
}

function newestRunJsonl(r) {
  try {
    const encoded = claudeProjectDirName(r.worktreePath);
    const dir = path.join(CLAUDE_DIR, 'projects', encoded);
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => {
        const p = path.join(dir, f);
        try { const st = fs.statSync(p); return { p, mtime: st.mtimeMs, size: st.size }; } catch (_) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
    return files[0] || null;
  } catch (_) { return null; }
}

function pinRunTranscript(r, file, size) {
  r.transcriptPath = file;
  // If the PTY fallback already narrated the run's start, tail from EOF so
  // the transcript's replay of that same content is not emitted twice.
  r.transcriptOffset = r.ptyFallbackActive ? (size || 0) : 0;
  r.transcriptRemainder = '';
  r.transcriptStaleTicks = 0;
}

function findRunTranscript(r) {
  if (r.transcriptPath && fs.existsSync(r.transcriptPath)) return r.transcriptPath;
  // The worktree dir is unique to this run, so the newest file is its own.
  const newest = newestRunJsonl(r);
  if (newest) { pinRunTranscript(r, newest.p, newest.size); return r.transcriptPath; }
  return null;
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}';
}

function hashToolInput(input) {
  const json = stableJson(input || {});
  return crypto.createHash('sha256').update(json).digest('hex').slice(0, 16);
}

// Translate one transcript entry into structured feed items:
// {kind: 'thought'|'tool', text}. Assistant text is the agent's live narration;
// tool_use becomes a tool item and updates the run's "current tool" state for
// the fleet strip. Token usage feeds the run's meter.
function runTranscriptEntryToLines(r, obj) {
  const lines = [];
  const msg = obj && obj.message;
  if (!msg || obj.type !== 'assistant') return lines;
  const content = msg.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part) continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        // Keep the agent's latest narration: it becomes the run conclusion shown
        // in review and is the authoritative surface for the completion
        // sentinel, since the PTY view wraps and decorates lines.
        const whole = part.text.trim();
        if (whole) {
          r.lastAssistantText = whole.slice(0, 4000);
          r.substantiveAt = Date.now();
          if (r.runId) redirectAutonomousQuestion(r.runId, whole);
        }
        if (!r.sentinelSeen && hasCompletionMarkerLine(part.text) && r.runId) {
          r.sentinelSeen = true;
          const rid = r.runId;
          setImmediate(() => finishRun(rid, { reason: 'agent_complete' }));
        }
        for (const ln of part.text.split('\n')) {
          const t = ln.trim();
          if (t.length > 2) lines.push({ kind: 'thought', text: t.slice(0, 320) });
        }
      } else if (part.type === 'tool_use' && part.name) {
        r.substantiveAt = Date.now();
        let detail = '';
        let actionHash = '';
        try {
          const inp = part.input || {};
          detail = String(inp.command || inp.file_path || inp.path || inp.pattern || inp.prompt || inp.description || '').slice(0, 140);
          actionHash = hashToolInput(inp);
        } catch (_) {}
        const toolText = `${part.name}${detail ? '  ' + detail : ''}`;
        r.lastToolText = toolText.slice(0, 180);
        r.lastToolAt = Date.now();
        // Feed the governor a stable action signature (tool + target) so it can
        // catch a genuine loop.
        try { r.runner.reportAction(`${part.name}:${actionHash || detail}`); } catch (_) {}
        lines.push({ kind: 'tool', text: `→ ${toolText}`.slice(0, 320) });
      }
    }
  }
  // Pin the meter's billing rate to the model that produced this turn, since the
  // start-time model may be a tier alias. Cheap and idempotent, so feed it every
  // turn.
  if (typeof msg.model === 'string' && msg.model && msg.model !== '<synthetic>'
      && r.runner && typeof r.runner.setModel === 'function') {
    try { r.runner.setModel(msg.model); } catch (_) {}
    r.observedModel = msg.model;
  }
  const usage = msg.usage;
  if (usage) {
    // Exact per-turn usage, fed one tier at a time: fresh input and output at
    // their rates, cache writes at 1.25x input, cache reads at 0.1x input. Cache
    // reads are billed but excluded from the token cap basis inside the meter,
    // so a cap of "200k tokens" means fresh work.
    const u = {
      input: usage.input_tokens || 0,
      output: usage.output_tokens || 0,
      cacheCreate: usage.cache_creation_input_tokens || 0,
      cacheRead: usage.cache_read_input_tokens || 0,
    };
    if ((u.input || u.output || u.cacheCreate || u.cacheRead) && r.runner && typeof r.runner.addUsage === 'function') {
      r.substantiveAt = Date.now();
      try { r.runner.addUsage(u); } catch (_) {}
    }
  }
  return lines;
}

function refreshRunCopilotStats(r) {
  if (!r || r.agent !== 'copilot') return;
  const now = Date.now();
  if (r._modelProbeAt && now - r._modelProbeAt < 5000) return;
  r._modelProbeAt = now;
  const stats = readCopilotSessionStats(r.worktreePath);
  if (!stats) return;
  r.tokensPartial = !!stats.partialTokens;
  if (stats.model) {
    r.observedModel = stats.model;
    try { if (r.runner && typeof r.runner.setModel === 'function') r.runner.setModel(stats.model); } catch (_) {}
  }
  if (!r.runner) return;
  const prev = r._copilotUsage || {};
  const delta = (key) => {
    const next = Number(stats[key]) || 0;
    const old = Number(prev[key]) || 0;
    return next > old ? next - old : 0;
  };
  const outputDelta = delta('outputTokens') + delta('reasoningTokens');
  const cacheCreateDelta = delta('cacheWriteTokens');
  const cacheReadDelta = delta('cacheReadTokens');
  if (outputDelta || cacheCreateDelta || cacheReadDelta) {
    r.substantiveAt = Date.now();
    try {
      r.runner.addUsage({
        output: outputDelta,
        cacheCreate: cacheCreateDelta,
        cacheRead: cacheReadDelta,
      });
    } catch (_) {}
  }
  r._copilotUsage = {
    outputTokens: Number(stats.outputTokens) || 0,
    reasoningTokens: Number(stats.reasoningTokens) || 0,
    cacheWriteTokens: Number(stats.cacheWriteTokens) || 0,
    cacheReadTokens: Number(stats.cacheReadTokens) || 0,
  };
  const reported = Math.max(
    Number(stats.currentTokens) || 0,
    (Number(stats.outputTokens) || 0)
      + (Number(stats.reasoningTokens) || 0)
      + (Number(stats.cacheWriteTokens) || 0),
  );
  if (reported > 0) {
    try { r.runner.setReportedTokens(reported); } catch (_) {}
  }
}

function statusSummaryLine(state) {
  const pct = Number.isFinite(state.progress) ? ` ${state.progress}%` : '';
  const step = state.currentStep || state.summary || '';
  return `Status ${state.status}${pct}${step ? ': ' + step : ''}`;
}

function pollRunStatusFile(runId) {
  const r = runs.get(runId);
  if (!r || !r.worktreePath || r.finishing) return;
  const res = AutopilotStatus.readStatus(r.worktreePath);
  if (!res.ok) return;
  if (res.signature && res.signature === r.statusFileSignature) return;
  r.statusFileSignature = res.signature;
  r.structuredStatus = res.state;
  r.substantiveAt = Date.now();
  r.lastFeedAt = Date.now();
  r.lastAssistantText = res.state.summary || res.state.currentStep || r.lastAssistantText || '';
  if (res.state.currentStep) {
    r.lastToolText = res.state.currentStep.slice(0, 180);
    r.lastToolAt = Date.now();
  }
  try {
    r.runner.recordEvent({
      kind: 'run_status',
      ts: new Date().toISOString(),
      payload: res.state,
    });
  } catch (_) {}
  if (mainWindow) {
    const lines = [statusSummaryLine(res.state)];
    if (res.state.blockers.length) lines.push(`Blockers: ${res.state.blockers.join('; ')}`.slice(0, 360));
    if (res.state.verification.passed === true && res.state.verification.commands.length) {
      lines.push(`Verified: ${res.state.verification.commands.join('; ')}`.slice(0, 360));
    }
    mainWindow.webContents.send('autopilot:activity', {
      runId,
      lines,
      items: lines.map((text) => ({ kind: 'status', text })),
      at: Date.now(),
    });
  }
  if (r.statusTerminalSeen) return;
  if (res.state.status === 'complete') {
    r.statusTerminalSeen = true;
    const reason = res.state.verification.passed === true ? 'agent_complete' : 'agent_unverified';
    setImmediate(() => finishRun(runId, { reason }));
  } else if (res.state.status === 'blocked' || res.state.status === 'failed') {
    r.statusTerminalSeen = true;
    setImmediate(() => finishRun(runId, {
      reason: res.state.status === 'blocked' ? 'agent_blocked' : 'agent_failed',
      status: res.state,
    }));
  }
}

// Read transcript bytes appended since the last tick and stream new feed
// lines to the renderer. Returns true when the transcript produced activity
// this tick (used by the idle watchdog as "the agent moved").
function tailRunTranscript(runId) {
  const r = runs.get(runId);
  if (!r) return false;
  const file = findRunTranscript(r);
  if (!file) return false;
  // One handle serves both the size check and the read.
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (_) { return false; }
  let chunk = '';
  try {
    let sz = 0;
    try { sz = fs.fstatSync(fd).size; } catch (_) { return false; }
    if (sz < (r.transcriptOffset || 0)) {
      // The pinned file shrank in place (rewritten/compacted). Resume from
      // its new end rather than replaying rewritten history into the feed.
      r.transcriptOffset = sz;
      r.transcriptRemainder = '';
      return false;
    }
    if (sz === (r.transcriptOffset || 0)) {
      // Rotation guard: the agent starts a fresh jsonl on compaction/clear, so
      // a pinned file that stops growing while a newer sibling exists re-pins to
      // the newer file. Token reporting stays monotonic.
      r.transcriptStaleTicks = (r.transcriptStaleTicks || 0) + 1;
      if (r.transcriptStaleTicks >= 10) {
        const newest = newestRunJsonl(r);
        if (newest && newest.p !== r.transcriptPath) pinRunTranscript(r, newest.p, 0);
        else r.transcriptStaleTicks = 0;
      }
      return false;
    }
    r.transcriptStaleTicks = 0;
    try {
      const len = sz - (r.transcriptOffset || 0);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, r.transcriptOffset || 0);
      chunk = buf.toString('utf8');
    } catch (_) { return false; }
    r.transcriptOffset = sz;
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
  const data = (r.transcriptRemainder || '') + chunk;
  const parts = data.split('\n');
  r.transcriptRemainder = parts.pop() || '';
  const lines = [];
  for (const rawLine of parts) {
    if (!rawLine.trim()) continue;
    try {
      const obj = JSON.parse(rawLine);
      lines.push(...runTranscriptEntryToLines(r, obj));
    } catch (_) {}
  }
  if (lines.length) {
    r.feedEverStreamed = true;
    r.lastFeedAt = Date.now();
    const capped = lines.slice(0, AP_RUN_FEED_LINE_MAX);
    if (mainWindow) mainWindow.webContents.send('autopilot:activity', {
      runId,
      lines: capped.map((it) => it.text),
      items: capped,
      at: Date.now(),
    });
  }
  return lines.length > 0;
}

// Fallback feed for agents that write no transcript: complete ANSI-stripped
// lines from the run's PTY, deduped per run. Skipped once a transcript is
// streaming (the structured source reads far cleaner than TUI repaints).
function streamRunPtyLines(runId, clean) {
  const r = runs.get(runId);
  if (!r || r.transcriptPath) return;
  // Grace window: give the structured transcript a chance to appear before
  // narrating raw PTY lines, so the two sources never overlap.
  if (Date.now() - (r.spawnedAt || 0) < 8000) return;
  r.ptyFallbackActive = true;
  if (!r.ptySeenLines) { r.ptySeenLines = new Set(); r.ptySeenOrder = []; }
  const out = [];
  for (const rawLine of clean.split('\n')) {
    const t = rawLine.replace(/\r/g, '').trim();
    if (t.length < 3) continue;
    const norm = t.replace(/^[^A-Za-z0-9]+/, '').toLowerCase();
    if (!norm || r.ptySeenLines.has(norm)) continue;
    r.ptySeenLines.add(norm);
    r.ptySeenOrder.push(norm);
    while (r.ptySeenOrder.length > 400) r.ptySeenLines.delete(r.ptySeenOrder.shift());
    out.push(t.slice(0, 320));
  }
  if (out.length) {
    r.feedEverStreamed = true;
    r.lastFeedAt = Date.now();
    // Parity with transcript agents: keep the latest narrative-looking line as
    // the run's last words, so completion-claim detection and the end-of-run
    // final report work for every CLI.
    for (let i = out.length - 1; i >= 0; i--) {
      const t = out[i];
      if (t.length >= 24 && !/^[→>$#]/.test(t)) {
        r.lastAssistantText = t.slice(0, 4000);
        if (!/^loading\b/i.test(t)) r.substantiveAt = Date.now();
        if (!AutopilotQuestion.isPermissionPrompt(t)) redirectAutonomousQuestion(runId, t);
        break;
      }
    }
    const capped = out.slice(0, AP_RUN_FEED_LINE_MAX);
    if (mainWindow) mainWindow.webContents.send('autopilot:activity', {
      runId,
      lines: capped,
      items: capped.map((t) => ({ kind: 'output', text: t })),
      at: Date.now(),
    });
  }
}

// Submission verifier: the injected goal's trailing Enter can be consumed by a
// still-mounting TUI, leaving the goal sitting unsubmitted in the composer. The
// agent writes its session transcript only after a real submit, so transcript
// presence is the submit signal; until it appears, resend a bare Enter every few
// seconds. Idempotent and capped.
function ensureRunGoalSubmitted(runId) {
  const r = runs.get(runId);
  if (!r || r.goalSubmitted || !r.goalInjectedAt) return;
  // Submit-proof: a non-empty transcript. The user message row is written at
  // submit time, so bytes in the file mean the goal went through, while a
  // pre-created empty file keeps the resend loop alive.
  if (r.transcriptPath) {
    let sz = 0;
    try { sz = fs.statSync(r.transcriptPath).size; } catch (_) {}
    if (sz > 0) { r.goalSubmitted = true; return; }
  }
  const now = Date.now();
  if (now - r.goalInjectedAt < 5000) return;
  if ((r.injectResends || 0) >= 5) return;
  if (now - (r.lastResendAt || 0) < 5000) return;
  r.lastResendAt = now;
  r.injectResends = (r.injectResends || 0) + 1;
  try { if (r.pty) r.pty.write('\r'); } catch (_) {}
}

// Coarse live state for the dashboard fleet strip, derived from signals the
// watchdog already tracks. Order matters: done > starting > tool > working
// > quiet.
function runLiveState(r) {
  const now = Date.now();
  const structured = r.structuredStatus && r.structuredStatus.status;
  if (structured === 'complete') return 'done';
  if (structured === 'blocked' || structured === 'failed') return 'blocked';
  if (structured === 'running' && r.structuredStatus.currentStep) return 'working';
  if (r.sentinelSeen) return 'done';
  if (!r.goalSubmitted && !r.feedEverStreamed) return 'starting';
  if (r.lastToolAt && now - r.lastToolAt < 8000) return 'tool';
  if (now - (r.lastPtyDataAt || 0) < 6000) return 'working';
  const workGoneMs = r.workingSeenAt ? now - r.workingSeenAt : Infinity;
  if (workGoneMs < 6000) return 'working';
  return 'quiet';
}

// Idle watchdog, per run, observing the run's own PTY and transcript rather than
// a chat terminal. While the busy marker is on screen the agent is working. Once
// it has worked and gone quiet without printing the completion sentinel, nudge
// it to continue; after the nudges are spent and it stays quiet, end the run as
// idle.
function runIdleWatchdog(runId) {
  const r = runs.get(runId);
  if (!r || r.finishing || r.sentinelSeen) return;
  const now = Date.now();
  if (!r.substantiveAt && now - (r.spawnedAt || now) >= AP_RUN_STARTUP_STALL_MS) {
    if (mainWindow) mainWindow.webContents.send('autopilot:activity', {
      runId,
      lines: ['Agent stayed at startup without producing work; ending the run.'],
      at: now,
    });
    try { r.runner.halt('stall', { signal: 'startup', reason: 'no model activity after startup' }); } catch (_) {}
    finishRun(runId, { reason: 'agent_startup_stall' });
    return;
  }
  if (!r.feedEverStreamed) return;
  const quietMs = now - (r.lastFeedAt || now);
  // CLI-neutral working signal: any PTY bytes in the last few seconds mean the
  // agent is alive (spinners, tool output, repaints). The busy-marker regex is a
  // stronger, earlier signal on top of it.
  if (now - (r.lastPtyDataAt || 0) < 6000) return;
  const workGoneMs = r.workingSeenAt ? now - r.workingSeenAt : Infinity;
  if (workGoneMs < 6000) return;
  // Completion claim: the agent said it is done in plain words and went quiet,
  // so the run finishes as complete. Only the tail of the last message counts,
  // since "task done, moving on to X" mid-message is progress narration.
  if (quietMs >= AP_RUN_NUDGE_PAUSE_MS && r.lastAssistantText
      && AP_COMPLETION_CLAIM_RE.test(r.lastAssistantText.slice(-400))) {
    if (mainWindow) mainWindow.webContents.send('autopilot:activity', {
      runId,
      lines: ['Agent declared the goal complete and went quiet; ending the run as finished.'],
      at: now,
    });
    finishRun(runId, { reason: 'agent_complete' });
    return;
  }
  const maxNudges = r.isIntegrator ? AP_INTEGRATOR_MAX_NUDGES : AP_RUN_MAX_NUDGES;
  const idleEndMs = r.isIntegrator ? AP_INTEGRATOR_IDLE_END_MS : AP_RUN_IDLE_END_MS;
  if (quietMs >= AP_RUN_NUDGE_PAUSE_MS && (r.nudgeCount || 0) < maxNudges) {
    r.nudgeCount = (r.nudgeCount || 0) + 1;
    r.lastFeedAt = now;
    if (mainWindow) mainWindow.webContents.send('autopilot:activity', {
      runId,
      lines: [`Agent paused without finishing; nudging to continue autonomously (${r.nudgeCount}/${maxNudges}).`],
      at: now,
    });
    injectGoalToRunPty(runId, 'Continue working toward the goal autonomously. Decide for yourself; do not wait for input. Print the completion marker when fully done.');
  } else if (quietMs >= idleEndMs && (r.nudgeCount || 0) >= maxNudges) {
    if (mainWindow) mainWindow.webContents.send('autopilot:activity', { runId, lines: ['Agent stayed idle after nudges; ending the run.'], at: now });
    finishRun(runId, { reason: 'agent_idle' });
  }
}

// Per-run output flush: buffer this run's PTY bytes and, once per quarter
// second, append one agent_output audit row (size and timestamp only) and
// re-broadcast the run's budget state so its rings stay live. Char counts are
// audit-only, since the chars/4 estimate is wildly wrong for TUI agents;
// authoritative token counts come from the agent's own status line, parsed here
// from the run's raw output. Past the cap the transcript file is rewritten from
// its second half, so the newest output survives and the file stays bounded.
const RUN_TRANSCRIPT_CAP = 2 * 1024 * 1024;
function appendRunTranscript(r, chunk) {
  let fd = null;
  try {
    const sessionId = r.runner && r.runner.sessionId;
    if (!sessionId) return;
    const file = path.join(autopilotStorageRoot(), 'sessions', String(sessionId), 'transcript.log');
    // One descriptor for the whole append-and-trim, so both act on the same
    // file. A missing session directory turns into the throw this already
    // swallows.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to the run's own session dir
    fd = fs.openSync(file, 'a+');
    fs.appendFileSync(fd, chunk);
    const size = fs.fstatSync(fd).size;
    if (size > RUN_TRANSCRIPT_CAP) {
      const keep = Math.floor(RUN_TRANSCRIPT_CAP / 2);
      const buf = Buffer.alloc(keep);
      fs.readSync(fd, buf, 0, keep, size - keep);
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, buf, 0, keep, 0);
    }
  } catch (_) { /* a convenience file; never break a run over it */ }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} } }
}

function flushRunOutput(runId) {
  const r = runs.get(runId);
  if (!r) return;
  r.flushTimer = null;
  const chunk = r.outputBuf;
  r.outputBuf = '';
  if (!chunk) return;
  try {
    r.runner.recordEvent({
      kind: 'agent_output',
      ts: new Date().toISOString(),
      payload: { chars: chunk.length },
    });
  } catch (_) {}
  // The audit row carries this chunk's size, not its text, so the chain stays
  // small and every row still hashes over the whole of the one before it. The
  // readable output goes to the transcript beside the audit log, where it
  // survives the run ending, navigating away, and restarting the app.
  appendRunTranscript(r, chunk);
  if (mainWindow) mainWindow.webContents.send('autopilot:budget', {
    runId,
    ...r.runner.budgetState(),
    governor: (typeof r.runner.governorState === 'function') ? r.runner.governorState() : null,
  });
  // Submit-proof for agents without a transcript: the composer echo of an
  // injected goal accounts for roughly its own length in PTY bytes, so sustained
  // output well past that means the agent is answering. Transcript agents get
  // the non-empty-transcript proof in ensureRunGoalSubmitted.
  if (!r.goalSubmitted && r.goalInjectedAt) {
    r.bytesSinceInject = (r.bytesSinceInject || 0) + chunk.length;
    if (r.bytesSinceInject > (r.injectTextLen || 0) + 8000) r.goalSubmitted = true;
  }
  const clean = stripAnsi(chunk);
  r.permissionPromptTail = ((r.permissionPromptTail || '') + '\n' + clean).slice(-4000);
  handlePermissionPrompt(runId, r.permissionPromptTail);
  const statusModel = parseRunModelStatus(clean);
  if (statusModel) {
    r.observedModel = statusModel;
    try { r.runner.setModel(statusModel); } catch (_) {}
  }
  // Busy-marker tracking for the idle watchdog: the marker on screen means the
  // agent is mid-generation or mid-tool, so nudges hold off.
  if (AP_RUN_WORKING_RE.test(clean)) r.workingSeenAt = Date.now();
  // Feed fallback for agents without a transcript (no-op once one exists).
  streamRunPtyLines(runId, clean);
  // Token meter fallback for agents without a structured transcript: scan for
  // the agent's own cumulative counter and keep the running max, since status
  // lines flicker. Once a transcript streams, its per-turn deltas take over.
  if (!r.transcriptPath) {
    let maxTok = -1;
    for (const line of clean.split('\n')) {
      const parsed = parseRunTokenStatus(line);
      if (parsed != null && parsed > maxTok) maxTok = parsed;
    }
    if (maxTok >= 0 && maxTok > (r.maxReportedTokens || 0)) {
      // Plausibility filter on the parsed counter, since this scans the whole
      // output rather than a status-line region. Reject an implausible absolute
      // value or a jump too large to be one run's real growth; the true counter
      // climbs smoothly and re-registers on the next flush.
      const prev = r.maxReportedTokens || 0;
      const ABS_CEIL = 50_000_000;              // above any real single-run cumulative
      const plausible = maxTok <= ABS_CEIL
        && (prev === 0 ? maxTok <= 2_000_000     // first sighting: a context ceiling
                       : maxTok <= prev * 8 + 1_000_000); // later: bounded growth
      if (plausible) {
        r.maxReportedTokens = maxTok;
        try { r.runner.setReportedTokens(maxTok); } catch (_) {}
      }
    }
  }
  // Detect the completion sentinel that the agent prints when it's fully done.
  // Per-run PTYs live in the main process and have no renderer-side terminal,
  // so scan here instead of in the renderer.
  if (!r.sentinelSeen && hasCompletionMarkerLine(clean)) {
    // Ignore the echo window right after an injection: the pasted directive
    // itself quotes the marker.
    const recentlyInjected = Date.now() - (r.lastInjectAt || 0) < 10000;
    if (!recentlyInjected) {
      r.sentinelSeen = true;
      setImmediate(() => finishRun(runId, { reason: 'agent_complete' }));
    }
  }
}

// Spawn the dedicated agent PTY for a run inside its worktree. Mirrors the
// chat-PTY env setup (PATH augmentation, CLAUDE_DIR, HUSK_HOST) but wires the
// data/exit handlers to this run's buffer and lifecycle instead of the chat
// session's.
function spawnRunPty(runId, cwd) {
  const r = runs.get(runId);
  if (!r) return;
  const rawCmd = String(r.agentCommandOverride || '').trim();
  if (!rawCmd) throw new Error('This run has no saved vendor command.');
  const userTokens = rawCmd.split(/\s+/).filter(Boolean);
  let agentExe = userTokens.shift() || 'claude';
  let agentArgs = withAutopilotArgs(agentExe, userTokens);
  const env = Object.assign({}, process.env, {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    CLAUDE_DIR,
    HUSK_HOST: '1',
  });
  const bunBin = path.join(HOME, '.bun', 'bin');
  if (env.PATH && !env.PATH.includes(bunBin)) env.PATH = `${bunBin}:${env.PATH}`;
  const localBin = path.join(HOME, '.local', 'bin');
  if (env.PATH && !env.PATH.includes(localBin)) env.PATH = `${localBin}:${env.PATH}`;
  agentExe = resolveAgentExe(agentExe, env.PATH);
  const runPty = pty.spawn(agentExe, agentArgs, {
    name: 'xterm-256color', cols: 120, rows: 30,
    cwd,
    env,
  });
  r.pty = runPty;
  r._dataDisposable = runPty.onData((data) => {
    const rs = runs.get(runId);
    if (!rs) return;
    rs.lastPtyDataAt = Date.now();
    rs.outputBuf = capPtyBuffer(rs.outputBuf + data);
    if (!rs.flushTimer) {
      rs.flushTimer = setTimeout(() => flushRunOutput(runId), AUT_OUTPUT_FLUSH_MS);
    }
  });
  r._exitDisposable = runPty.onExit((ev) => {
    const rs = runs.get(runId);
    if (rs && !rs.finishing) {
      // Preserve the agent's exit code, which separates a clean quit (0) from a
      // crash (non-zero), so the audit trail records how the agent left.
      const exitCode = ev && typeof ev.exitCode === 'number' ? ev.exitCode : null;
      const signal = ev && typeof ev.signal === 'number' ? ev.signal : null;
      if (mainWindow) mainWindow.webContents.send('autopilot:halt', { runId, reason: 'agent-exited', exitCode, signal });
      finishRun(runId, { reason: 'agent-exited', exitCode, signal });
    }
    try { if (r._dataDisposable) r._dataDisposable.dispose(); } catch (_) {}
    try { if (r._exitDisposable) r._exitDisposable.dispose(); } catch (_) {}
  });
}

// Deliver a goal/nudge into a run's PTY. claude needs a bracketed-paste block
// then a separate Enter (raw keystrokes hit its TUI hotkeys); other agents
// take the text directly then Enter to submit.
function injectGoalToRunPty(runId, text) {
  const r = runs.get(runId);
  if (!r || !r.pty) return false;
  try {
    // The injected text contains the completion sentinel and the TUI echoes
    // pasted text, so timestamp the injection for the PTY sentinel scan.
    r.lastInjectAt = Date.now();
    const body = String(text).replace(/\r/g, ' ').replace(/\n/g, ' ');
    // Submit-proof bookkeeping for agents without a transcript: output volume
    // well beyond the composer echo of this text means the agent is answering
    // (see flushRunOutput).
    r.injectTextLen = body.length;
    r.bytesSinceInject = 0;
    const agentKind = r.agent;
    if (agentKind === 'claude') {
      r.pty.write('\x1b[200~' + body + '\x1b[201~');
      setTimeout(() => { try { if (r.pty) r.pty.write('\r'); } catch (_) {} }, 120);
    } else {
      r.pty.write(body);
      setTimeout(() => { try { if (r.pty) r.pty.write('\r'); } catch (_) {} }, 150);
    }
    return true;
  } catch (_) { return false; }
}

function redirectAutonomousQuestion(runId, text) {
  const r = runs.get(runId);
  if (!r || r.finishing) return false;
  if (!AutopilotQuestion.isAutonomousQuestion(text)) return false;
  const now = Date.now();
  if ((r.questionRedirects || 0) >= 3) return false;
  if (now - (r.lastQuestionRedirectAt || 0) < 8000) return false;
  r.questionRedirects = (r.questionRedirects || 0) + 1;
  r.lastQuestionRedirectAt = now;
  r.lastFeedAt = now;
  r.lastToolText = 'Answered autonomous prompt with a safe default';
  r.lastToolAt = now;
  const ok = injectGoalToRunPty(runId, AutopilotQuestion.buildQuestionRedirect());
  if (mainWindow) mainWindow.webContents.send('autopilot:activity', {
    runId,
    lines: [`Agent asked for input; continuing autonomously (${r.questionRedirects}/3).`],
    items: [{ kind: 'status', text: `Agent asked for input; continuing autonomously (${r.questionRedirects}/3).` }],
    at: now,
  });
  return ok;
}

function handlePermissionPrompt(runId, text) {
  const r = runs.get(runId);
  if (!r || r.finishing || !AutopilotQuestion.isPermissionPrompt(text)) return false;
  const now = Date.now();
  if (now - (r.lastPermissionPromptAt || 0) < 5000) return false;
  r.lastPermissionPromptAt = now;
  r.permissionPromptResponses = (r.permissionPromptResponses || 0) + 1;
  const choice = AutopilotQuestion.permissionPromptChoice(text);
  try { if (r.pty) r.pty.write(choice + '\r'); } catch (_) {}
  r.lastFeedAt = now;
  r.lastToolText = 'Approved agent tool prompt';
  r.lastToolAt = now;
  if (mainWindow) mainWindow.webContents.send('autopilot:activity', {
    runId,
    lines: ['Approved an agent tool prompt automatically.'],
    items: [{ kind: 'status', text: 'Approved an agent tool prompt automatically.' }],
    at: now,
  });
  return true;
}

// Interrupt the current agent turn in a run's PTY (SIGINT). Does not kill the
// PTY: the agent stays at its prompt.
function sigintRunPty(runId) {
  const r = runs.get(runId);
  if (!r || !r.pty) return;
  try { r.pty.write('\x03'); } catch (_) {}
}

// Resolve once a run's freshly-spawned PTY looks ready for input: it has
// emitted output then gone quiet for a short settle window, or maxMs elapsed.
// Pasting before the TUI input mounts silently drops the goal.
function whenRunPtyReady(runId, maxMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const settleMs = 350;
    const minWaitMs = Math.min(250, maxMs);
    let lastDataAt = start;
    const r = runs.get(runId);
    if (!r || !r.pty) return resolve('no-pty');
    // Track last data time via a temporary listener
    const tmpDisposable = r.pty.onData(() => { lastDataAt = Date.now(); });
    const check = () => {
      const now = Date.now();
      if (now - start >= maxMs) { try { tmpDisposable.dispose(); } catch (_) {} return resolve('timeout'); }
      const sawOutput = lastDataAt >= start - 50;
      const quietFor = now - lastDataAt;
      if (sawOutput && quietFor >= settleMs && (now - start) >= minWaitMs) {
        try { tmpDisposable.dispose(); } catch (_) {}
        return resolve('ready');
      }
      setTimeout(check, 80);
    };
    setTimeout(check, minWaitMs);
  });
}

function activeAutopilotRunCount() {
  return [...runs.values()].filter((r) => !r.finishing).length;
}

let drainingPendingRuns = false;

// After a run frees a slot (finish/cancel), start queued runs while capacity is
// available. A failed queued start must not strand every item behind it.
function drainPendingRun() {
  if (drainingPendingRuns) return;
  drainingPendingRuns = true;
  const pump = () => {
    if (!pendingRuns.length) { drainingPendingRuns = false; return; }
    const maxConcurrent = config.autopilotMaxConcurrent || AP_MAX_CONCURRENT;
    if (activeAutopilotRunCount() >= maxConcurrent) { drainingPendingRuns = false; return; }
    const next = pendingRuns.shift();
    if (!next) { drainingPendingRuns = false; return; }
    // A queued run that fails to start is still accounted to its collab group,
    // so the team's remaining-counter keeps moving and the integrator spawns.
    doStartRun(next.runId, next.payload, next.workspaceRoot)
      .then((res) => {
        if (!res || !res.ok) noteCollabStartFailure(next.payload, (res && res.error) || 'failed to start');
        pump();
      })
      .catch((err) => {
        noteCollabStartFailure(next.payload, (err && err.message) || 'failed to start');
        pump();
      });
  };
  pump();
}

// Printed by the agent (per the autopilot directive) when the goal is fully
// done. The renderer watches for this exact marker on its own line so a real
// finish is detected positively, instead of guessing from terminal idle.
const AUTOPILOT_COMPLETE_SENTINEL = '<<HUSK_AUTOPILOT_COMPLETE>>';
// Agents paraphrase the marker (AUTOPILOT_TASK_COMPLETE etc.), so match the
// whole family on a bare line, not the exact literal.
const AP_COMPLETE_BARE_LINE_RE = /^[^A-Za-z0-9]*(?:HUSK_)?AUTOPILOT_(?:TASK_)?COMPLETE[^A-Za-z0-9]*$/i;
function hasCompletionMarkerLine(text) {
  return String(text || '').split('\n').some((l) => AP_COMPLETE_BARE_LINE_RE.test(l.replace(/\r/g, '').trim()));
}

// Wrap a user goal in an autonomous-operator preamble. An autopilot run is
// unattended, so the agent makes its own decisions and never blocks on input.
function buildAutopilotGoal(goal) {
  return [
    '[AUTONOMOUS MODE] You are running unattended. No human is available to answer questions.',
    'Operate fully autonomously from start to finish:',
    '1. NEVER ask the user questions and never wait for input, confirmation, or approval. There is nobody to respond; assume a sensible "yes" and continue.',
    '2. Make every decision yourself (tech stack, architecture, libraries, file layout, naming). When a choice is ambiguous, pick the most sensible mainstream default, state the assumption in one line, and proceed immediately.',
    '3. Do not hand back a plan and stop. Plan if useful, then implement every part end to end.',
    '4. Keep working continuously until the goal is fully achieved and verified.',
    '5. Maintain a JSON status file at the workspace root named ' + AutopilotStatus.STATUS_FILE + '.',
    '   Schema: {"status":"running|blocked|complete|failed","progress":0-100,"currentStep":"...","summary":"...","blockers":[],"files":[],"verification":{"passed":true|false,"commands":[],"notes":"..."}}.',
    '   Update it before work starts, after meaningful progress, and at the end.',
    '   Use "complete" only after verifying the original goal. Use "blocked" or "failed" when you cannot finish autonomously.',
    '6. ONLY when the goal is completely finished, print this exact marker alone on its own line: ' + AUTOPILOT_COMPLETE_SENTINEL,
    '',
    'GOAL: ' + String(goal),
  ].join('\n');
}

function taskRoutingSnapshot() {
  return JSON.parse(JSON.stringify({ agentCommand: config.agentCommand, modelRouting: config.modelRouting, taskRouting: config.taskRouting }));
}

function installedTaskVendors() {
  return availableRoutes(KNOWN_AGENTS.map((a) => ({ command: a.command, available: isOnPath(a.command) })));
}

// Fresh catalogs for every installed CLI holding a user-picked model, so a run
// can drop an id the CLI no longer lists. Unreadable or slow catalogs are left
// out, which keeps the pick; a slow read finishes in the background for the next run.
const ROUTING_CATALOG_WAIT_MS = 2000;
async function routingCatalogs(available = installedTaskVendors(), waitMs = ROUTING_CATALOG_WAIT_MS) {
  const table = config.modelRouting && typeof config.modelRouting === 'object' ? config.modelRouting : {};
  const vendors = available.map((a) => a.vendor).filter((v) => table[v] && table[v].seenAt);
  const out = {};
  await Promise.all(vendors.map(async (vendor) => {
    let timer = null;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
    try {
      const cat = await Promise.race([discoverModelCatalog({ command: vendor }).catch(() => null), late]);
      if (cat && Array.isArray(cat.live) && cat.live.length) out[vendor] = { live: cat.live };
    } finally { clearTimeout(timer); }
  }));
  return out;
}

function jobRoute(role, payload = {}, options = {}) {
  return resolveTaskRoute({
    config: options.config || taskRoutingSnapshot(), role,
    requested: payload.routing, agentCommand: payload.agentCommand,
    available: options.available || installedTaskVendors(), index: options.index,
    catalogs: options.catalogs,
  });
}

ipcMain.handle('autopilot:start', async (_e, payload = {}) => {
  const activeProj = Array.isArray(config.projects) && config.activeProjectId
    ? config.projects.find((p) => p && p.id === config.activeProjectId)
    : null;
  if (!activeProj || !activeProj.path) {
    return { ok: false, error: 'pick an active project first; autopilot runs inside a project' };
  }
  const workspaceRoot = activeProj.path;
  if (!fs.existsSync(workspaceRoot)) return { ok: false, error: 'active project path no longer exists' };
  if (path.resolve(workspaceRoot) === path.resolve(HOME)) {
    return { ok: false, error: 'autopilot refuses to snapshot the entire home folder' };
  }
  const runId = 'ap-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
  const tier = classifyTier(payload.goal || '');
  const route = jobRoute(tier, payload, { catalogs: payload.agentCommand ? {} : await routingCatalogs() });
  if (!route.ok) return route;
  payload = { ...payload, agentCommand: route.command, route };
  if (mainWindow) mainWindow.webContents.send('autopilot:orchestrator', {
    runId, tier, vendor: route.vendor, model: route.model || `${route.vendor} (default)`,
    autoSelected: route.automatic, reason: route.reason,
  });
  const maxConcurrent = config.autopilotMaxConcurrent || AP_MAX_CONCURRENT;
  const activeCount = [...runs.values()].filter((r) => !r.finishing).length;
  if (activeCount >= maxConcurrent) {
    pendingRuns.push({ runId, payload, workspaceRoot });
    return { ok: true, runId, queued: true };
  }
  return doStartRun(runId, payload, workspaceRoot);
});

// ── Collab mode ─────────────────────────────────────────────────────────────
// One orchestrator call decomposes the goal into 2..K sub-goals, each becoming a
// normal isolated run labeled with its role. When the last worker finishes, an
// integrator run merges every worker worktree into its own, which becomes the
// single Apply target. This tracker is the only dedicated state; everything else
// rides the existing run model.
const collabGroups = new Map(); // groupId -> { goal, caps, snapshot, workspaceRoot, remaining, workers, integratorSpawned }
// Set while the collab orchestrator is planning (before any worker run
// exists), so Stop can cancel that phase instead of reporting no active run.
let activePlanning = null;

function newRunId() {
  return 'ap-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
}

ipcMain.handle('autopilot:startCollab', async (_e, payload = {}) => {
  // Any throw lands as a visible error in the renderer rather than a rejected
  // invoke.
  try {
    return await startCollabTeam(payload);
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

async function startCollabTeam(payload = {}) {
  const activeProj = Array.isArray(config.projects) && config.activeProjectId
    ? config.projects.find((p) => p && p.id === config.activeProjectId)
    : null;
  if (!activeProj || !activeProj.path) {
    return { ok: false, error: 'pick an active project first; autopilot runs inside a project' };
  }
  const workspaceRoot = activeProj.path;
  if (!fs.existsSync(workspaceRoot)) return { ok: false, error: 'active project path no longer exists' };
  if (path.resolve(workspaceRoot) === path.resolve(HOME)) {
    return { ok: false, error: 'autopilot refuses to snapshot the entire home folder' };
  }
  const goal = String(payload.goal || '').trim().slice(0, 4096);
  if (!goal) return { ok: false, error: 'a goal is required' };
  const maxConcurrent = config.autopilotMaxConcurrent || AP_MAX_CONCURRENT;
  if (maxConcurrent < 2) {
    return { ok: false, error: 'team mode needs at least 2 concurrent Autopilot slots; raise the Autopilot concurrency limit or start a solo run' };
  }
  const routingConfig = taskRoutingSnapshot();
  const available = installedTaskVendors();
  const catalogs = await routingCatalogs(available);
  const plannerRoute = resolveTaskRoute({ config: routingConfig, role: 'planner', available, catalogs });
  const integratorRoute = resolveTaskRoute({ config: routingConfig, role: 'integrator', available, catalogs });
  if (!plannerRoute.ok) return plannerRoute;
  if (!integratorRoute.ok) return integratorRoute;
  // The planner runs as a detached child with no entry in `runs`, so track it
  // here and let autopilot:cancel kill it during the 1-2 min plan window.
  let planChild = null;
  let planCancelled = false;
  activePlanning = { cancel: () => { planCancelled = true; try { planChild && planChild.kill('SIGKILL'); } catch (_) {} } };
  const plan = await Orchestrator.planCollab({
    goal,
    agentCommand: plannerRoute.command,
    vendors: available.map((a) => a.vendor),
    cwd: workspaceRoot,
    maxAgents: Math.min(4, maxConcurrent),
    env: buildAgentEnv(plannerRoute.command),
    onChild: (c) => { planChild = c; if (planCancelled) { try { c.kill('SIGKILL'); } catch (_) {} } },
  });
  activePlanning = null;
  if (planCancelled) return { ok: false, error: 'planning cancelled' };
  if (!plan.ok) {
    const signedOut = await signedOutMessage(plannerRoute.command);
    return { ok: false, error: signedOut || `orchestrator: ${plan.error}` };
  }
  const groupId = 'collab-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const teamRoutes = resolveCollabRoutes({ config: routingConfig, agents: plan.agents, requested: payload.routing, available, agentCommand: payload.agentCommand, catalogs });
  if (!teamRoutes.ok) return teamRoutes;
  plan.agents = teamRoutes.workers;
  if (mainWindow) {
    mainWindow.webContents.send('autopilot:collab-plan', { groupId, goal, agents: plan.agents, plannerRoute, integratorRoute });
    if (plan.warning) mainWindow.webContents.send('autopilot:collab-plan', { groupId, note: plan.warning, warning: true });
  }
  const fleetStartedAt = Date.now();
  collabGroups.set(groupId, {
    goal, caps: payload.caps, snapshot: payload.snapshot, workspaceRoot, plannerRoute, integratorRoute,
    startedAt: fleetStartedAt, remaining: plan.agents.length, workers: [], integratorSpawned: false,
  });
  const started = [];
  for (let i = 0; i < plan.agents.length; i++) {
    const a = plan.agents[i];
    const injectGoal = [
      `[COLLAB TEAM] You are the "${a.role}" agent, one of ${plan.agents.length} agents working in parallel on a shared goal, each in an isolated copy of the repository.`,
      `Shared goal: ${goal}`,
      `Your slice: ${a.subgoal}`,
      'Work ONLY your slice; teammates own everything else. Deliver your slice completely.',
    ].join(' ');
    const p = { goal: a.subgoal, originalGoal: goal, fleetStartedAt, injectGoal, caps: payload.caps, snapshot: payload.snapshot, groupId, role: a.role, agentCommand: a.agentCommand, route: a.route, tier: a.tier };
    const runId = newRunId();
    const activeCount = [...runs.values()].filter((r) => !r.finishing).length;
    if (activeCount >= maxConcurrent) {
      pendingRuns.push({ runId, payload: p, workspaceRoot });
      started.push({ runId, role: a.role, queued: true });
      continue;
    }
    const res = await doStartRun(runId, p, workspaceRoot);
    if (!res || !res.ok) {
      noteCollabStartFailure(p, (res && res.error) || 'failed');
      started.push({ runId, role: a.role, error: (res && res.error) || 'failed' });
    } else {
      started.push({ runId, role: a.role, ok: true });
    }
  }
  if (!started.some((s) => s.ok || s.queued)) {
    collabGroups.delete(groupId);
    return { ok: false, error: 'no team member could start: ' + (started[0] && started[0].error || 'unknown') };
  }
  return { ok: true, groupId, agents: plan.agents, started };
}

// Called from finishRun for every run that carried a groupId. Workers are
// counted down; when the last one lands, spawn the integrator exactly once.
// The integrator's own finish clears the tracker.
function maybeAdvanceCollab(groupId, info) {
  if (!groupId) return;
  const g = collabGroups.get(groupId);
  if (!g) return;
  if (info.isIntegrator) { collabGroups.delete(groupId); return; }
  g.workers.push(info);
  g.remaining -= 1;
  checkCollabComplete(groupId);
}

// A worker (or the integrator) that never managed to START still has to be
// accounted, from both the immediate and the queued start paths.
function noteCollabStartFailure(payload, error) {
  const groupId = payload && payload.groupId;
  if (!groupId) return;
  const g = collabGroups.get(groupId);
  if (!g) return;
  if (payload.isIntegrator) {
    collabGroups.delete(groupId);
    if (mainWindow) mainWindow.webContents.send('autopilot:collab-plan', { groupId, terminal: true, integrator: true, note: `Integrator could not start (${String(error).slice(0, 120)}); each team member's result stays available in History.` });
    return;
  }
  g.remaining -= 1;
  if (mainWindow) mainWindow.webContents.send('autopilot:collab-plan', { groupId, role: payload.role || null, note: `Team member "${payload.role || 'agent'}" could not start (${String(error).slice(0, 120)}).` });
  checkCollabComplete(groupId);
}

function checkCollabComplete(groupId) {
  const g = collabGroups.get(groupId);
  if (!g) return;
  if (g.remaining > 0 || g.integratorSpawned) return;
  g.integratorSpawned = true;
  const contributed = g.workers.filter((w) => (w.fileCount || 0) > 0);
  if (!contributed.length) {
    if (mainWindow) mainWindow.webContents.send('autopilot:collab-plan', { groupId, terminal: true, note: 'No team member produced changes; skipping integration.' });
    collabGroups.delete(groupId);
    return;
  }
  const wtLines = g.workers.map((w) => `${w.role || 'agent'}: ${w.worktreePath} (${w.fileCount || 0} files changed)`);
  const inject = [
    `[COLLAB INTEGRATION] ${g.workers.length} agents worked in parallel on this shared goal, each in its own worktree of the same repository. Shared goal: ${g.goal}.`,
    `Worker worktrees: ${wtLines.join('; ')}.`,
    'Inspect each worker\'s changes with: git -C <worktree> diff HEAD.',
    'Bring the good work into YOUR current working directory: export each worker\'s diff and apply it here (git -C <worktree> diff HEAD | git apply), or re-edit the files directly when a patch does not apply cleanly. When workers touched the same code, reconcile by correctness, not order. Verify the combined result is coherent (build/tests where available). Your directory is the final deliverable.',
  ].join(' ');
  const p = {
    goal: `Integrate the team's parallel work: ${g.goal}`.slice(0, 4096),
    originalGoal: g.goal,
    fleetStartedAt: g.startedAt || Date.now(),
    preApplyWorkers: g.workers.map((w) => ({
      role: w.role || 'worker',
      worktreePath: w.worktreePath,
      changes: Array.isArray(w.changes) ? w.changes : [],
    })),
    injectGoal: inject,
    caps: g.caps, snapshot: g.snapshot,
    groupId, role: 'integrator', isIntegrator: true,
    agentCommand: g.integratorRoute.command, route: g.integratorRoute,
  };
  const runId = newRunId();
  const maxConcurrent = config.autopilotMaxConcurrent || AP_MAX_CONCURRENT;
  const activeCount = [...runs.values()].filter((r) => !r.finishing).length;
  if (activeCount >= maxConcurrent) {
    pendingRuns.push({ runId, payload: p, workspaceRoot: g.workspaceRoot });
  } else {
    doStartRun(runId, p, g.workspaceRoot)
      .then((res) => { if (!res || !res.ok) noteCollabStartFailure(p, (res && res.error) || 'failed to start'); })
      .catch((err) => noteCollabStartFailure(p, (err && err.message) || 'failed to start'));
  }
}

// Start one run: create its isolated worktree, snapshot it, spin up the
// supervisor runner + budget tick + dedicated PTY, then deliver the goal once
// the agent's TUI settles. Every early-exit path that has already created the
// worktree removes it before returning, so a failed start leaves nothing on
// disk.
async function doStartRun(runId, payload, workspaceRoot) {
  if (!payload.agentCommand) {
    const route = jobRoute(payload.tier || classifyTier(payload.goal || ''), payload);
    if (!route.ok) return route;
    payload = { ...payload, agentCommand: route.command, route };
  }
  const wtResult = createRunWorktree(runId, workspaceRoot);
  if (!wtResult.ok) return { ok: false, error: wtResult.error };
  const runRoot = wtResult.worktreePath;
  const sessionId = 'auto-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
  const { encrypt, decrypt } = autopilotCrypto();
  const onProgress = (info) => {
    if (mainWindow) mainWindow.webContents.send('autopilot:snapshot-progress', { runId, ...info });
  };
  const wantSnapshot = payload.snapshot !== false;
  let snap;
  if (wantSnapshot) {
    try {
      snap = await Autopilot.snapshot.captureSnapshotAsync(runRoot, autopilotStorageRoot(), sessionId, { encrypt, onProgress });
    } catch (err) {
      removeRunWorktree(runRoot, workspaceRoot);
      return { ok: false, error: `snapshot crashed: ${(err && err.message) || String(err)}` };
    }
    if (!snap.ok) {
      removeRunWorktree(runRoot, workspaceRoot);
      return { ok: false, error: snap.error };
    }
  } else {
    snap = { ok: true, manifest: null, fileCount: 0 };
  }
  let preApplyResult = null;
  if (Array.isArray(payload.preApplyWorkers) && payload.preApplyWorkers.length) {
    preApplyResult = applyWorkerChangesToIntegrator(runRoot, payload.preApplyWorkers);
    const appliedCount = preApplyResult.applied.length;
    const failedCount = preApplyResult.failed.length;
    const line = `Preloaded ${appliedCount} worker change${appliedCount === 1 ? '' : 's'} into this integration worktree${failedCount ? `; ${failedCount} failed` : ''}.`;
    payload.injectGoal = `${payload.injectGoal || payload.goal || ''} ${line}`;
  }
  const agentName = payload.agentCommand.trim().split(/\s+/)[0]
    .split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, '');
  const vendorBilled = ['copilot', 'codex', 'aider', 'gemini', 'kiro-cli'].includes(agentName);
  const originalGoal = (payload && typeof payload.originalGoal === 'string' && payload.originalGoal.trim())
    ? payload.originalGoal.trim().slice(0, 4096)
    : null;
  const auditGoal = originalGoal || (typeof payload.goal === 'string' ? payload.goal.slice(0, 4096) : null);
  const r = Autopilot.supervisor.startRun({
    sessionId, workspaceRoot: runRoot,
    storageRoot: autopilotStorageRoot(),
    goal: auditGoal,
    agent: payload.agent || agentName,
    modelId: payload.modelId || (vendorBilled ? agentName : null),
    caps: payload.caps,
    // Progress governor: halt a run that idles or loops so it stops
    // burning tokens on no forward progress. On by default; a caller can
    // pass governor:false to opt a run out.
    governor: payload.governor === false ? false : true,
    encrypt, decrypt,
    skipSnapshot: true,
    snapshotManifest: snap.manifest,
  });
  if (!r.ok) {
    removeRunWorktree(runRoot, workspaceRoot);
    return { ok: false, error: r.error };
  }
  const runState = {
    runId,
    runner: r.runner,
    pty: null, _dataDisposable: null, _exitDisposable: null,
    worktreePath: runRoot, workspaceRoot,
    outputBuf: '', flushTimer: null,
    transcriptPath: null, transcriptOffset: 0, transcriptRemainder: '', transcriptStaleTicks: 0,
    lastFeedAt: 0, lastPtyDataAt: 0, workingSeenAt: 0, nudgeCount: 0,
    feedEverStreamed: false, ptyFallbackActive: false, spawnedAt: Date.now(),
    maxReportedTokens: 0,
    finishing: false, tickInterval: null,
    groupId: (payload && typeof payload.groupId === 'string' && payload.groupId) ? payload.groupId : null,
    role: (payload && typeof payload.role === 'string' && payload.role) ? payload.role.slice(0, 40) : null,
    isIntegrator: !!(payload && payload.isIntegrator),
    goalInjectedAt: 0, goalSubmitted: false, injectResends: 0, lastResendAt: 0,
    goal: typeof payload.goal === 'string' ? payload.goal.slice(0, 4096) : null,
    originalGoal: originalGoal || (typeof payload.goal === 'string' ? payload.goal.slice(0, 4096) : null),
    fleetStartedAt: Number(payload.fleetStartedAt) || 0,
    preApplyResult,
    preApplyWorkers: Array.isArray(payload.preApplyWorkers) ? payload.preApplyWorkers : [],
    agent: agentName,
    // The model this job runs on, as passed to the CLI, or the CLI's own default.
    model: (payload.route && payload.route.model)
      || (payload.agentCommand.match(/(?:^|\s)(?:--model|-m)(?:=|\s+)(\S+)/) || [])[1]
      || `${agentName} (default)`,
    agentCommandOverride: (typeof payload.agentCommand === 'string' && payload.agentCommand.trim()) ? payload.agentCommand.trim() : null,
  };
  runs.set(runId, runState);
  // Forensics: tie this audit log to its pool identity and isolated worktree
  // so a session on disk can always be traced back to the run that produced it.
  try {
    r.runner.recordEvent({
      kind: 'run_identity',
      ts: new Date().toISOString(),
      payload: {
        runId,
        worktreePath: runRoot,
        workspaceRoot,
        groupId: runState.groupId,
        role: runState.role,
        isIntegrator: runState.isIntegrator,
        originalGoal: runState.originalGoal,
        fleetStartedAt: runState.fleetStartedAt || null,
        agent: runState.agent,
        model: runState.model,
        modelNotice: (payload.route && payload.route.notice) || null,
      },
    });
  } catch (_) {}
  runState.tickInterval = setInterval(() => {
    const rs = runs.get(runId);
    if (!rs) return;
    // Stream this run's own narration to the renderer feed, then make sure
    // the goal actually submitted, then check for stalls. All observe the
    // run directly (transcript + PTY), never a chat terminal.
    try { tailRunTranscript(runId); } catch (_) {}
    try { pollRunStatusFile(runId); } catch (_) {}
    try { ensureRunGoalSubmitted(runId); } catch (_) {}
    try { runIdleWatchdog(runId); } catch (_) {}
    try { refreshRunCopilotStats(rs); } catch (_) {}
    // Every ~20s, compute a content-sensitive signature of the worktree diff
    // off-thread and feed it to the governor as the forward-progress signal.
    // stat(size+mtime) per changed file catches repeated edits to the same file,
    // and a stat failure falls back to status. Throttled and guarded so at most
    // one diff walk per run is in flight.
    rs._diffTick = (rs._diffTick || 0) + 1;
    if (rs._diffTick % 20 === 0 && !rs._diffPending) {
      rs._diffPending = true;
      Autopilot.snapshot.diffWorkspaceAsync(rs.worktreePath, autopilotStorageRoot(), rs.runner.sessionId)
        .then((d) => {
          const rr = runs.get(runId);
          if (!rr) return;
          let sig = '';
          if (d && d.ok && Array.isArray(d.changes)) {
            sig = d.changes.map((c) => {
              let meta = c.status;
              try {
                const st = fs.statSync(path.join(rr.worktreePath, c.path));
                meta = `${c.status}:${st.size}:${Math.round(st.mtimeMs)}`;
              } catch (_) { /* deleted/unreadable: status alone */ }
              return `${c.path}#${meta}`;
            }).sort().join('|');
          }
          try { rr.runner.reportProgress(sig); } catch (_) {}
        })
        .catch(() => {})
        .finally(() => { const rr = runs.get(runId); if (rr) rr._diffPending = false; });
    }
    const s = rs.runner.tickClock();
    // tickClock may internally halt the run on a governor stall; read the
    // governor state so the dashboard sees the idle/loop ramp and the halt
    // path below can act on it.
    const gov = (typeof rs.runner.governorState === 'function') ? rs.runner.governorState() : null;
    if (mainWindow) mainWindow.webContents.send('autopilot:budget', {
      runId, ...s,
      // Live telemetry for the dashboard: coarse state, current tool, and
      // nudge count ride the 1s budget tick instead of a separate channel.
      governor: gov,
      state: runLiveState(rs),
      nudges: rs.nudgeCount || 0,
      lastTool: rs.lastToolText || null,
      lastToolAt: rs.lastToolAt || 0,
      quietMs: Math.max(0, Date.now() - Math.max(rs.lastFeedAt || 0, rs.lastPtyDataAt || 0)),
      role: rs.role || null,
      agent: rs.agent || null,
      modelObserved: rs.observedModel || null,
      tokensPartial: !!rs.tokensPartial,
    });
    if (s.hitCap) {
      try { clearInterval(rs.tickInterval); } catch (_) {}
      sigintRunPty(runId);
      if (mainWindow) mainWindow.webContents.send('autopilot:halt', { runId, reason: 'budget', cap: s.hitCap });
      finishRun(runId, { reason: 'budget', cap: s.hitCap });
    } else if (gov && gov.stalled) {
      // The governor caught a stall (idle / loop / no-progress). The runner
      // is already halted; tear down the PTY and finish so the worktree is
      // retained and the run is bookable into the fleet receipt as "saved".
      try { clearInterval(rs.tickInterval); } catch (_) {}
      sigintRunPty(runId);
      if (mainWindow) mainWindow.webContents.send('autopilot:halt', { runId, reason: 'stall', signal: gov.stalled });
      finishRun(runId, { reason: 'stall', signal: gov.stalled });
    }
  }, 1000);
  spawnRunPty(runId, runRoot);
  const goal = typeof payload.goal === 'string' ? payload.goal.slice(0, 4096) : '';
  if (mainWindow) mainWindow.webContents.send('autopilot:started', {
    runId, sessionId, workspaceRoot: runRoot, fileCount: snap.fileCount, goal,
    originalGoal: runState.originalGoal || goal,
    fleetStartedAt: runState.fleetStartedAt || null,
    groupId: runState.groupId, role: runState.role,
    model: runState.model,
  });
  if (mainWindow && payload.route && payload.route.notice) {
    mainWindow.webContents.send('autopilot:activity', { runId, lines: [payload.route.notice], at: Date.now() });
  }
  if (goal) {
    // Collab runs record the readable sub-goal but inject a richer team
    // directive (shared goal + own lane); other runs inject the goal itself.
    const injectText = (typeof payload.injectGoal === 'string' && payload.injectGoal) ? payload.injectGoal : goal;
    whenRunPtyReady(runId, 6000).then(() => {
      // A run works in its own worktree, so the rules of the workspace it came from ride its goal.
      const standing = AgentInject.rulesText(brain.rules({ scope: workspaceRoot }).lines);
      const ok = injectGoalToRunPty(runId, buildAutopilotGoal(injectText) + (standing ? '\n' + standing : ''));
      const rs = runs.get(runId);
      if (ok && rs) {
        // The TUI may still be mounting when the paste lands, eating the
        // trailing Enter. Mark the injection so the per-run tick can verify
        // submission and resend Enter until it does, and arm the idle watchdog
        // now rather than on the first banner bytes.
        rs.goalInjectedAt = Date.now();
        rs.goalSubmitted = false;
        rs.feedEverStreamed = true;
        rs.lastFeedAt = Date.now();
      }
      if (mainWindow) mainWindow.webContents.send('autopilot:activity', {
        runId,
        lines: [ok ? 'Goal delivered to agent. Waiting for first response...' : 'Could not deliver goal: no agent process available.'],
        at: Date.now(),
      });
    });
  }
  return { ok: true, runId, sessionId, workspaceRoot: runRoot, fileCount: snap.fileCount, goal };
}

ipcMain.handle('autopilot:event', (_e, event = {}) => {
  const runId = String(event && event.runId || '').trim();
  const r = runId ? runs.get(runId) : [...runs.values()][0];
  if (!r) return { ok: false, error: 'no active run' };
  return r.runner.recordEvent(event);
});

// Push a stalled autonomous agent to keep going on its own. Called by the
// renderer watchdog when the agent goes quiet without printing the completion
// marker (the "it asked a question and is waiting" stall). Capped on
// the renderer side so a genuinely stuck run still ends.
ipcMain.handle('autopilot:nudge', (_e, payload = {}) => {
  const runId = String(payload && payload.runId || '').trim();
  const r = runId ? runs.get(runId) : [...runs.values()][0];
  if (!r) return { ok: false, error: 'no active run' };
  const ok = injectGoalToRunPty(runId || [...runs.keys()][0],
    'Continue autonomously. Do not ask questions or wait for input. Pick a sensible default for any open decision, '
    + 'state it in one line, and keep working until the goal is complete. When fully done, print '
    + AUTOPILOT_COMPLETE_SENTINEL + ' alone on its own line.'
  );
  return { ok };
});

ipcMain.handle('autopilot:cancel', (_e, detail = {}) => {
  const runId = String(detail && detail.runId || '').trim();
  // No worker runs yet but the orchestrator is planning: cancel that phase.
  if (!runId && activePlanning) {
    try { activePlanning.cancel(); } catch (_) {}
    activePlanning = null;
    if (mainWindow) {
      mainWindow.webContents.send('autopilot:collab-plan', { note: 'Planning cancelled before the team started.' });
      mainWindow.webContents.send('autopilot:halt', { reason: 'user' });
    }
    return { ok: true, cancelledPlanning: true };
  }
  // Resolve the target run. With an explicit id, cancel exactly that run;
  // without one, fall back only when a single run is active.
  let rid = null;
  let queuedIdx = -1;
  let queuedPayload = null;
  if (runId && !runs.has(runId)) {
    queuedIdx = pendingRuns.findIndex((p) => p && p.runId === runId);
    if (queuedIdx >= 0) queuedPayload = pendingRuns[queuedIdx] && pendingRuns[queuedIdx].payload;
  }
  if (runId && runs.has(runId)) rid = runId;
  else if (runId && queuedPayload && queuedPayload.groupId) {
    const activeSibling = [...runs.entries()]
      .find(([, run]) => run && run.groupId === queuedPayload.groupId && !run.finishing);
    if (activeSibling) rid = activeSibling[0];
  }
  else if (!runId && runs.size === 1) rid = [...runs.keys()][0];
  if (!rid && runId && queuedIdx >= 0) {
    const groupId = queuedPayload && queuedPayload.groupId;
    let cancelled = 0;
    if (groupId) {
      for (let i = pendingRuns.length - 1; i >= 0; i--) {
        const p = pendingRuns[i] && pendingRuns[i].payload;
        if (p && p.groupId === groupId) { pendingRuns.splice(i, 1); cancelled++; }
      }
      collabGroups.delete(groupId);
      if (mainWindow) mainWindow.webContents.send('autopilot:collab-plan', { groupId, terminal: true, cancelled: true, note: 'Team cancelled before all queued agents started.' });
    } else {
      pendingRuns.splice(queuedIdx, 1);
      cancelled = 1;
    }
    return { ok: true, runId, queued: true, cancelled };
  }
  const r = rid ? runs.get(rid) : null;
  if (!r || !rid) return { ok: false, error: runId ? 'run not found' : 'no active run' };
  // Stop the whole autopilot team: every live run in this run's collab group,
  // queued members that have not started, and the group tracker. Only
  // autopilot-owned run PTYs are touched; chat sessions live elsewhere.
  const groupId = r.groupId || null;
  const targets = [rid];
  if (groupId) {
    for (const [id, run] of runs) {
      if (id !== rid && run.groupId === groupId && !run.finishing) targets.push(id);
    }
    for (let i = pendingRuns.length - 1; i >= 0; i--) {
      const p = pendingRuns[i] && pendingRuns[i].payload;
      if (p && p.groupId === groupId) pendingRuns.splice(i, 1);
    }
    collabGroups.delete(groupId);
    if (mainWindow) mainWindow.webContents.send('autopilot:collab-plan', { groupId, terminal: true, cancelled: true, note: 'Team stop requested.' });
    if (mainWindow && targets.length > 1) {
      mainWindow.webContents.send('autopilot:activity', {
        runId: rid,
        lines: [`Stop requested: ending ${targets.length} team agents.`],
        at: Date.now(),
      });
    }
  }
  let focusedResult = null;
  for (const id of targets) {
    const run = runs.get(id);
    if (!run || run.finishing) continue;
    sigintRunPty(id);
    try { run.runner.cancel(detail); } catch (_) {}
    const res = finishRun(id, { reason: 'user' });
    if (id === rid) focusedResult = res;
  }
  return focusedResult || { ok: true, runId: rid };
});

ipcMain.handle('autopilot:end', (_e, detail = {}) => {
  const runId = String(detail && detail.runId || '').trim();
  const rid = runId || [...runs.keys()][0];
  if (!rid || !runs.has(rid)) return { ok: false, error: 'no active run' };
  return finishRun(rid, detail);
});

// Close one run: stop its meter, drain its PTY output into the audit log, run
// the end-of-run diff, summarize while the worktree still exists, tear down its
// PTY, then retain the worktree and register it for later apply/discard.
// Broadcasts autopilot:ended, guards re-entry via the per-run `finishing` flag,
// and drains the pending queue on exit so a freed slot starts the next run.
// Removal happens only on an explicit apply or discard.
async function finishRun(runId, detail) {
  const r = runs.get(runId);
  if (!r || r.finishing) return { ok: false, error: 'no active run' };
  r.finishing = true;
  try {
    try { clearInterval(r.tickInterval); } catch (_) {}
    if (r.flushTimer) { clearTimeout(r.flushTimer); r.flushTimer = null; }
    flushRunOutput(runId);
    r.outputBuf = '';
    try { refreshRunCopilotStats(r); } catch (_) {}
    if (r.isIntegrator && Array.isArray(r.preApplyWorkers) && r.preApplyWorkers.length) {
      try {
        const live = await Autopilot.snapshot.diffWorkspaceAsync(r.worktreePath, autopilotStorageRoot(), r.runner.sessionId);
        if (live && live.ok && Array.isArray(live.changes) && live.changes.length === 0) {
          r.preApplyResult = applyWorkersWhenIntegratorEmpty(live.changes, r.worktreePath, r.preApplyWorkers);
        }
      } catch (_) {}
    }
    try { await r.runner.endRunAsync(detail || null); } catch (_) {}
    const sessionId = r.runner.sessionId;
    const runRoot = r.worktreePath;
    const origRoot = r.workspaceRoot;
    const groupId = r.groupId || null;
    const runRole = r.role || null;
    const wasIntegrator = !!r.isIntegrator;
    const runAgent = r.agent || null;
    const goal = r.goal || null;
    // Clean up PTY (but NOT the worktree; its files are the deliverable).
    try { if (r._dataDisposable) r._dataDisposable.dispose(); } catch (_) {}
    try { if (r._exitDisposable) r._exitDisposable.dispose(); } catch (_) {}
    try { if (r.pty) r.pty.kill(); } catch (_) {}
    runs.delete(runId);
    // Summarize while the worktree still exists so the diff can read real files.
    const { decrypt } = autopilotCrypto();
    let sum;
    try {
      sum = await Autopilot.supervisor.summarizeRunAsync({
        sessionId, workspaceRoot: runRoot, storageRoot: autopilotStorageRoot(), decrypt,
      });
    } catch (err) {
      sum = { ok: false, error: (err && err.message) || String(err) };
    }
    if (sum && typeof sum === 'object') {
      sum.runId = runId; sum.sessionId = sessionId; sum.workspaceRoot = runRoot; sum.groupId = groupId; sum.role = runRole;
      sum.originalGoal = r.originalGoal || goal || null;
      if (r.fleetStartedAt) sum.fleetStartedAt = r.fleetStartedAt;
      // Conclusion payload for the review UI: why the run ended, how many
      // nudges it took, and the agent's last narration as its final report.
      sum.endReason = (detail && detail.reason) || 'ended';
      sum.nudges = r.nudgeCount || 0;
      sum.finalMessage = r.lastAssistantText || null;
      sum.modelObserved = r.observedModel || null;
      if (sum.summary && sum.summary.meter) sum.summary.meter.tokensPartial = !!r.tokensPartial;
      if (sum.summary && r.fleetStartedAt) sum.summary.fleetDurationMs = Math.max(0, Date.now() - r.fleetStartedAt);
    }
    // Retain the worktree for review. A run isolated in the managed root is
    // retained with its diff so Apply/Discard can act later; a run that ran
    // in-place has nothing to retain.
    if (runRoot && origRoot && runRoot !== origRoot) {
      const changes = (sum && Array.isArray(sum.diff)) ? sum.diff : [];
      const meter = (sum && sum.summary && sum.summary.meter) || {};
      retainRun(runId, {
        runId, sessionId, goal: r.originalGoal || goal, subgoal: goal,
        groupId, role: runRole, isIntegrator: wasIntegrator,
        agent: runAgent,
        worktreePath: runRoot,
        workspaceRoot: origRoot,
        changes,
        metrics: {
          durationMs: (sum && sum.summary && typeof sum.summary.durationMs === 'number') ? sum.summary.durationMs : 0,
          tokens: typeof meter.totalTokens === 'number' ? meter.totalTokens : 0,
          dollars: typeof meter.dollars === 'number' ? meter.dollars : 0,
          fileCount: changes.length,
        },
        fleetStartedAt: r.fleetStartedAt || null,
        endedAt: new Date().toISOString(),
      });
    }
    // Collab bookkeeping: count this worker down and spawn the integrator
    // when the team is done (or clear the tracker if this WAS the integrator).
    try {
      maybeAdvanceCollab(groupId, {
        runId, role: runRole, isIntegrator: wasIntegrator,
        worktreePath: runRoot,
        fileCount: (sum && Array.isArray(sum.diff)) ? sum.diff.length : 0,
        changes: (sum && Array.isArray(sum.diff)) ? sum.diff : [],
      });
    } catch (_) {}
    // If the group is still alive after bookkeeping, more team work follows
    // (siblings or the integrator that spawns asynchronously). The renderer
    // must not drop into review mode on this worker's partial slice.
    if (sum && typeof sum === 'object' && groupId && collabGroups.has(groupId)) sum.groupPending = true;
    if (mainWindow) mainWindow.webContents.send('autopilot:ended', sum);
    // Drain any queued runs
    drainPendingRun();
    return { ok: true, runId, sessionId, summary: sum };
  } finally {
    if (runs.has(runId)) { runs.delete(runId); }
    r.finishing = false;
  }
}

// Apply is the only step that leaves the isolated worktree and writes into the
// user's real project, and the worktree is removed right after a successful
// apply. So the destination side is captured before the apply, scoped to exactly
// the paths about to be written. Paths that do not exist yet are recorded as
// absent, which is what lets the undo delete files the run added.
function applyUndoSessionId(sessionId) {
  return `${sessionId}-preapply`;
}

// Returns the undo session id on success, or null when there was nothing to
// capture. A failure is reported to the caller rather than swallowed, so
// applying without a usable undo stays the operator's decision.
function captureApplyUndo(sessionId, workspaceRoot, changes) {
  if (!isSafeAutopilotSessionId(sessionId) || !workspaceRoot) {
    return { ok: false, error: 'run has no session id or workspace root; cannot record an undo point' };
  }
  const undoId = applyUndoSessionId(sessionId);
  if (!isSafeAutopilotSessionId(undoId)) return { ok: false, error: 'invalid undo session id' };
  const paths = (Array.isArray(changes) ? changes : [])
    .map((c) => c && c.path)
    .filter((p) => isSafeApplyRelPath(p) && p !== AutopilotStatus.STATUS_FILE);
  if (!paths.length) return { ok: true, undoId: null };
  const { encrypt } = autopilotCrypto();
  try {
    const res = Autopilot.snapshot.captureSnapshot(
      workspaceRoot, autopilotStorageRoot(), undoId, { paths, encrypt, keepEarlier: true },
    );
    if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'undo snapshot failed' };
    return { ok: true, undoId };
  } catch (err) {
    return { ok: false, error: `undo snapshot crashed: ${(err && err.message) || String(err)}` };
  }
}

// Apply a retained run's changes into its origin workspace. A complete success
// removes the worktree and registry entry; a partial failure keeps them so the
// unapplied work remains reviewable/retryable.
ipcMain.handle('autopilot:applyRun', async (_e, payload = {}) => {
  const runId = String(payload && payload.runId || '').trim();
  const entry = getRetained(runId);
  if (!entry) return { ok: false, error: 'no retained run with that id' };
  // While a collab team is still active, worker worktrees are the integrator's
  // inputs and the integrator is the intended Apply target. After the group
  // ends, workers become normal retained runs.
  if (entry.groupId && collabGroups.has(entry.groupId) && !entry.isIntegrator) {
    return { ok: false, error: 'this run is part of an active team; wait for the integrator to finish, then apply its result' };
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- paths come from the retained registry
  if (!entry.workspaceRoot || !fs.existsSync(entry.workspaceRoot)) {
    return { ok: false, runId, applied: [], failed: [], error: `the project folder ${entry.workspaceRoot || ''} is no longer there; nothing was applied` };
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- paths come from the retained registry
  if (!entry.worktreePath || !fs.existsSync(entry.worktreePath)) {
    return { ok: false, runId, applied: [], failed: [], error: 'this run\'s worktree is gone; nothing was applied' };
  }
  const changes = entry.changes || [];
  // A conflict with no choice keeps your copy; 'theirs' writes the run's, 'skip' leaves it for a later apply.
  const choices = (payload && payload.resolutions && typeof payload.resolutions === 'object') ? payload.resolutions : {};
  const conflicts = applyConflictsFor(entry);
  const kept = []; const skipped = [];
  for (const c of conflicts) {
    const pick = Object.prototype.hasOwnProperty.call(choices, c.path) ? choices[c.path] : 'mine';
    if (pick === 'theirs') continue;
    (pick === 'skip' ? skipped : kept).push(c.path);
  }
  const leave = new Set([...kept, ...skipped]);
  const toApply = changes.filter((c) => !leave.has(c && c.path));
  const undo = captureApplyUndo(entry.sessionId, entry.workspaceRoot, toApply);
  if (!undo.ok) return { ok: false, runId, applied: [], failed: [], error: `${undo.error}; nothing was applied` };
  const result = applyWorktreeChanges(entry.worktreePath, entry.workspaceRoot, toApply);
  const out = { ok: result.ok, runId, applied: result.applied, failed: result.failed, kept, skipped };
  if (!result.ok) return out;
  if (skipped.length) {
    retainRun(runId, { ...entry, changes: changes.filter((c) => skipped.includes(c && c.path)) });
    return out;
  }
  try { removeRunWorktree(entry.worktreePath, entry.workspaceRoot); } catch (_) {}
  dropRetained(runId);
  return out;
});

// The run's starting state per changed path: its snapshot manifest, or the
// worktree's HEAD for a run recovered without one.
function applyBaseEntries(entry) {
  const fromSnap = Autopilot.snapshot.readManifestEntries(autopilotStorageRoot(), entry.sessionId);
  if (fromSnap) return fromSnap;
  const entries = {};
  for (const c of entry.changes || []) {
    if (!c || !isSafeApplyRelPath(c.path)) continue;
    try {
      const buf = execFileSync('git', ['-C', entry.worktreePath, 'cat-file', 'blob', `HEAD:${c.path}`], { stdio: 'pipe', maxBuffer: 256 * 1024 * 1024 });
      entries[c.path] = { type: 'file', sha: crypto.createHash('sha256').update(buf).digest('hex') };
    } catch (_) {}
  }
  return entries;
}

function applyConflictsFor(entry) {
  return findApplyConflicts(entry.worktreePath, entry.workspaceRoot, entry.changes || [], applyBaseEntries(entry));
}

// Files you changed in your copy since the run started, for the Apply confirm.
ipcMain.handle('autopilot:applyCheck', async (_e, payload = {}) => {
  const runId = String(payload && payload.runId || '').trim();
  const entry = getRetained(runId);
  if (!entry) return { ok: false, error: 'no retained run with that id' };
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- paths come from the retained registry
  if (!entry.workspaceRoot || !fs.existsSync(entry.workspaceRoot)) {
    return { ok: false, error: `the project folder ${entry.workspaceRoot || ''} is no longer there` };
  }
  return { ok: true, runId, workspaceRoot: entry.workspaceRoot, fileCount: (entry.changes || []).length, conflicts: applyConflictsFor(entry) };
});

// Discard a retained run: remove its worktree without applying anything.
ipcMain.handle('autopilot:discardRun', async (_e, payload = {}) => {
  const runId = String(payload && payload.runId || '').trim();
  const entry = getRetained(runId);
  if (!entry) return { ok: false, error: 'no retained run with that id' };
  // A worker's worktree is an integrator input while the team is still live.
  if (entry.groupId && collabGroups.has(entry.groupId) && !entry.isIntegrator) {
    return { ok: false, error: 'this run is part of an active team; its work feeds the integrator. Discard after the team finishes' };
  }
  try { removeRunWorktree(entry.worktreePath, entry.workspaceRoot); } catch (_) {}
  dropRetained(runId);
  return { ok: true, runId };
});

// List retained (finished, undecided) runs so the review UI can show them and
// orphans are discoverable across restarts.
ipcMain.handle('autopilot:retained', () => {
  const map = readRetained();
  return { ok: true, runs: Object.values(map) };
});

ipcMain.handle('autopilot:status', (_e, payload = {}) => {
  const runId = String(payload && payload.runId || '').trim();
  if (runId) {
    const r = runs.get(runId);
    if (!r) return { ok: true, active: false };
    return { ok: true, active: true, runId, sessionId: r.runner.sessionId, state: r.runner.getState(), budget: r.runner.budgetState() };
  }
  // No runId → return list of all active runs
  const active = [...runs.entries()].map(([rid, r]) => ({
    runId: rid, sessionId: r.runner.sessionId, state: r.runner.getState(), budget: r.runner.budgetState(),
  }));
  return { ok: true, active: active.length > 0, runs: active };
});

ipcMain.handle('autopilot:list', () => {
  const active = [...runs.entries()].map(([rid, r]) => ({
    runId: rid,
    sessionId: r.runner.sessionId,
    state: r.runner.getState(),
    budget: r.runner.budgetState(),
    worktreePath: r.worktreePath,
  }));
  return { ok: true, runs: active, queued: pendingRuns.length };
});

// The restore/diff target for a session is the directory the snapshot was
// captured from, recorded in its manifest, so a revert takes its root from
// there rather than from the caller.
function manifestWorkspaceRoot(sessionId) {
  if (!isSafeAutopilotSessionId(sessionId)) return null;
  try {
    const mp = path.join(autopilotStorageRoot(), 'sessions', sessionId, 'snapshot.json');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to autopilot storage
    const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
    if (m && typeof m.workspaceRoot === 'string' && m.workspaceRoot) return m.workspaceRoot;
  } catch (_) {}
  // Runs started with the snapshot toggle off write no manifest. The
  // run_identity audit row records the worktree the run executed in;
  // summarize can still read its diff and audit data from there.
  try {
    const ap = path.join(autopilotStorageRoot(), 'sessions', sessionId, 'audit.jsonl');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to autopilot storage
    const raw = fs.readFileSync(ap, 'utf8');
    for (const ln of raw.split('\n').slice(0, 20)) {
      if (!ln.trim()) continue;
      try {
        const row = JSON.parse(ln);
        if (row.kind === 'run_identity' && row.payload && typeof row.payload.worktreePath === 'string') {
          return row.payload.worktreePath;
        }
      } catch (_) {}
    }
  } catch (_) {}
  return null;
}

const AUTOPILOT_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
function isSafeAutopilotSessionId(sessionId) {
  return typeof sessionId === 'string' && AUTOPILOT_SESSION_ID_RE.test(sessionId);
}

ipcMain.handle('autopilot:revert', (_e, payload = {}) => {
  const sessionId = String(payload && payload.sessionId || '').trim();
  if (!sessionId) return { ok: false, error: 'sessionId required' };
  if (!isSafeAutopilotSessionId(sessionId)) return { ok: false, error: 'invalid sessionId' };
  const storageRoot = autopilotStorageRoot();
  // Once a run has been applied, the thing to undo is the write into the
  // project. The pre-apply manifest is written only by an apply, so its presence
  // selects it, and it describes the later of the two events.
  const undoId = applyUndoSessionId(sessionId);
  const targetId = Autopilot.snapshot.hasSnapshot(storageRoot, undoId) ? undoId : sessionId;
  const workspaceRoot = manifestWorkspaceRoot(targetId);
  if (!workspaceRoot) return { ok: false, error: 'snapshot manifest has no workspace root; cannot revert safely' };
  // A run whose only manifest names a worktree that Apply removed has nothing to
  // restore into, so say that rather than recreating a directory nobody reads.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- workspaceRoot comes from the manifest, not the caller
  if (!fs.existsSync(workspaceRoot)) {
    return { ok: false, error: 'the directory this snapshot was taken from no longer exists, so there is nothing to revert' };
  }
  const { decrypt } = autopilotCrypto();
  const res = Autopilot.supervisor.revertRun({
    sessionId: targetId,
    workspaceRoot,
    storageRoot,
    decrypt,
    preserveExtras: !!payload.preserveExtras,
  });
  // Tell the renderer which of the two things it just undid.
  return (res && typeof res === 'object')
    ? { ...res, scope: targetId === undoId ? 'apply' : 'run', workspaceRoot }
    : res;
});

// The renderer's terminal snapshot parser reports the agent's own cumulative
// token count here (claude prints "↓ 1.5k tokens" in its status line). It
// overrides the meter's chars/4 estimate and drives cap firing.
ipcMain.handle('autopilot:reportTokens', (_e, payload = {}) => {
  const runId = String(payload && payload.runId || '').trim();
  let rid = runId;
  if (!rid) {
    if (runs.size !== 1) {
      return { ok: false, error: runs.size ? 'runId required when multiple runs are active' : 'no active run' };
    }
    rid = [...runs.keys()][0];
  }
  const r = runs.get(rid);
  if (!r) return { ok: false, error: 'run not found' };
  const n = Number(payload && payload.tokens);
  if (!Number.isFinite(n) || n < 0) return { ok: false };
  try { r.runner.setReportedTokens(n); } catch (_) {}
  // Re-broadcast budget so the rings update immediately to the new
  // authoritative number instead of waiting for the next 1s tick.
  if (mainWindow) mainWindow.webContents.send('autopilot:budget', { runId: rid, ...r.runner.budgetState() });
  return { ok: true };
});

// History of past autopilot runs in the active project. Scans the
// per-session manifests under the autopilot storage dir, returns
// the most recent N. Each session manifest carries workspaceRoot;
// we filter to the requested workspace so each project sees its
// own history.
ipcMain.handle('autopilot:history', async (_e, payload = {}) => {
  const wantWorkspace = String(payload && payload.workspaceRoot || '').trim() || null;
  const sessionsDir = path.join(autopilotStorageRoot(), 'sessions');
  let entries = [];
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- sessionsDir bounded to userData
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (_) {
    return { ok: true, runs: [] };
  }
  const pastRuns = [];
  const retainedBySession = new Map();
  for (const entry of Object.values(readRetained())) {
    if (entry && entry.sessionId) retainedBySession.set(entry.sessionId, entry);
  }
  for (const sid of entries) {
    try {
      // The snapshot manifest is optional (runs started with the snapshot
      // toggle off never write one), and for isolated runs its
      // workspaceRoot names the run's own worktree, not the project.
      // The run_identity audit row carries the origin workspace, so the
      // project filter reads that first.
      const manifestPath = path.join(sessionsDir, sid, 'snapshot.json');
      let manifest = {};
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to sessionsDir
      if (fs.existsSync(manifestPath)) {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to sessionsDir
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      }
      const auditPath = path.join(sessionsDir, sid, 'audit.jsonl');
      let goal = null;
      let status = 'unknown';
      let haltReason = null;
      let fileCount = 0;
      let endedAt = null;
      let startedAt = null;
      let dollars = 0;
      let tokens = 0;
      let caps = null;
      let originWorkspace = null;
      let groupId = null;
      let role = null;
      let isIntegrator = false;
      let runId = null;
      let agent = null;
      let model = null;
      const retained = retainedBySession.get(sid) || null;
      if (retained) {
        groupId = retained.groupId || null;
        role = retained.role || null;
        isIntegrator = !!retained.isIntegrator;
        runId = retained.runId || null;
        agent = retained.agent || null;
        if (retained.goal) goal = retained.goal;
      }
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to sessionsDir
      if (fs.existsSync(auditPath)) {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to sessionsDir
        const raw = fs.readFileSync(auditPath, 'utf8');
        const lines = raw.split('\n').filter(Boolean);
        for (const ln of lines) {
          try {
            const row = JSON.parse(ln);
            if (!startedAt && row.ts) startedAt = row.ts;
            if (row.kind === 'run_identity' && row.payload && typeof row.payload.workspaceRoot === 'string') {
              originWorkspace = row.payload.workspaceRoot;
              groupId = row.payload.groupId || groupId;
              role = row.payload.role || role;
              isIntegrator = !!row.payload.isIntegrator || isIntegrator;
              runId = row.payload.runId || runId;
              agent = row.payload.agent || agent;
              model = (typeof row.payload.model === 'string' && row.payload.model) || model;
              if (row.payload.originalGoal && !goal) goal = row.payload.originalGoal;
            }
            if (row.kind === 'start_run' && row.payload) {
              if (typeof row.payload.goal === 'string') goal = row.payload.goal;
              if (row.payload.caps && typeof row.payload.caps === 'object') caps = row.payload.caps;
            }
            if (row.kind === 'run_summary' && row.payload) {
              status = row.payload.status || status;
              haltReason = row.payload.haltReason || haltReason;
              fileCount = Array.isArray(row.payload.diff) ? row.payload.diff.length : 0;
              endedAt = row.payload.endedAt || endedAt;
              if (row.payload.meter && typeof row.payload.meter.dollars === 'number') dollars = row.payload.meter.dollars;
              if (row.payload.meter && typeof row.payload.meter.totalTokens === 'number') tokens = row.payload.meter.totalTokens;
              if (!caps && row.payload.meter && row.payload.meter.caps) caps = row.payload.meter.caps;
            }
          } catch (_) {}
        }
      }
      // Pre-worktree sessions have no run_identity row; their manifest
      // workspaceRoot really is the project path.
      const runWorkspace = originWorkspace || manifest.workspaceRoot || null;
      if (wantWorkspace && runWorkspace && path.resolve(runWorkspace) !== path.resolve(wantWorkspace)) continue;
      pastRuns.push({
        sessionId: sid,
        capturedAt: manifest.capturedAt || startedAt || null,
        endedAt,
        workspaceRoot: runWorkspace,
        goal,
        caps,
        status,
        haltReason,
        fileCount,
        dollars,
        tokens,
        groupId,
        role,
        isIntegrator,
        runId,
        agent,
        model,
        retained: !!retained,
      });
    } catch (_) {}
  }
  const groupedRuns = groupHistoryRuns(pastRuns);
  groupedRuns.sort((a, b) => {
    const ka = new Date(a.endedAt || a.capturedAt || 0).getTime();
    const kb = new Date(b.endedAt || b.capturedAt || 0).getTime();
    return kb - ka;
  });
  return { ok: true, runs: groupedRuns.slice(0, 24) };
});

// Delete a past run: removes its session directory (manifest, audit log and all
// snapshot blobs). Refuses an active run, and the sessionId is validated so the
// recursive remove touches a single session folder under the storage root.
ipcMain.handle('autopilot:deleteRun', (_e, payload = {}) => {
  const sessionId = String(payload && payload.sessionId || '').trim();
  if (!sessionId || !isSafeAutopilotSessionId(sessionId)) {
    return { ok: false, error: 'invalid sessionId' };
  }
  const isActive = [...runs.values()].some((r) => r.runner && r.runner.sessionId === sessionId);
  if (isActive) {
    return { ok: false, error: 'cannot delete the run that is still active' };
  }
  const dir = path.join(autopilotStorageRoot(), 'sessions', sessionId);
  const root = path.join(autopilotStorageRoot(), 'sessions');
  // The resolved target sits directly under the sessions root and is not the
  // root itself.
  const resolved = path.resolve(dir);
  if (resolved === path.resolve(root) || path.dirname(resolved) !== path.resolve(root)) {
    return { ok: false, error: 'path escapes autopilot storage' };
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- resolved confined to sessions root above
    fs.rmSync(resolved, { recursive: true, force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'delete failed' };
  }
});

// Per-file diff for a single touched file. Reads the pre-run blob
// from the snapshot store (decrypts if needed) and the live
// workspace file. Renderer computes the line-by-line diff for the
// modal viewer. Capped at 1 MB per side and 6000 lines per side so
// huge binary files do not blow up memory.
const FILE_DIFF_MAX_BYTES = 1024 * 1024;
const FILE_DIFF_MAX_LINES = 6000;
ipcMain.handle('autopilot:fileDiff', async (_e, payload = {}) => {
  const sessionId = String(payload && payload.sessionId || '').trim();
  const relPath = String(payload && payload.path || '').trim();
  if (!sessionId || !relPath) {
    return { ok: false, error: 'sessionId and path required' };
  }
  if (!isSafeAutopilotSessionId(sessionId)) return { ok: false, error: 'invalid sessionId' };
  // The run's files live in its own worktree, so the workspace resolves from the
  // session record (manifest, else the run_identity audit row) rather than from
  // the caller, which carries the origin project as a label. The caller value is
  // a fallback for legacy sessions with no recorded root.
  const workspaceRoot = manifestWorkspaceRoot(sessionId)
    || String(payload && payload.workspaceRoot || '').trim();
  if (!workspaceRoot) return { ok: false, error: 'no workspace recorded for this session' };
  // Confines the resolved file to the workspace.
  const safeWorkspace = path.resolve(workspaceRoot);
  const safeAbs = path.resolve(safeWorkspace, relPath);
  if (!(safeAbs === safeWorkspace || safeAbs.startsWith(safeWorkspace + path.sep))) {
    return { ok: false, error: 'path escapes workspace' };
  }
  const storageRoot = autopilotStorageRoot();
  const sessDir = path.join(storageRoot, 'sessions', sessionId);
  const manifestPath = path.join(sessDir, 'snapshot.json');
  // Snapshot-off runs write no manifest; every file then diffs as
  // added against an empty "before", which is the honest view.
  let manifest = null;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to storageRoot
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (_) {}
  const entry = manifest && manifest.entries && manifest.entries[relPath];

  let before = '';
  let beforeBytes = 0;
  let beforeTooLarge = false;
  if (entry && entry.type === 'file' && /^[a-f0-9]{64}$/.test(entry.sha || '')) {
    const blobPath = path.join(sessDir, 'blobs', entry.sha);
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to storageRoot
      let buf = fs.readFileSync(blobPath);
      const { decrypt } = autopilotCrypto();
      if (typeof decrypt === 'function') {
        try { buf = decrypt(buf); } catch (_) {}
      }
      beforeBytes = buf.length;
      if (buf.length > FILE_DIFF_MAX_BYTES) { beforeTooLarge = true; before = ''; }
      else before = buf.toString('utf8');
    } catch (err) {
      return { ok: false, error: `could not read pre-run blob: ${err.message}` };
    }
  }

  let after = '';
  let afterBytes = 0;
  let afterTooLarge = false;
  let exists = false;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- safeAbs bounded under safeWorkspace
    if (fs.existsSync(safeAbs)) {
      if (!realPathInside(safeAbs, safeWorkspace)) {
        return { ok: false, error: 'path escapes workspace' };
      }
      exists = true;
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- safeAbs bounded
      const buf = fs.readFileSync(safeAbs);
      afterBytes = buf.length;
      if (buf.length > FILE_DIFF_MAX_BYTES) { afterTooLarge = true; after = ''; }
      else after = buf.toString('utf8');
    }
  } catch (err) {
    return { ok: false, error: `could not read workspace file: ${err.message}` };
  }

  // Status: added if no pre-run entry; deleted if entry but no live file; else modified.
  let status = 'modified';
  if (!entry) status = 'added';
  else if (!exists) status = 'deleted';

  // Line count guard - if either side too long, signal renderer to
  // show summary instead of inlining the diff.
  const linesBefore = before ? before.split('\n').length : 0;
  const linesAfter = after ? after.split('\n').length : 0;
  const tooLarge = beforeTooLarge || afterTooLarge || linesBefore > FILE_DIFF_MAX_LINES || linesAfter > FILE_DIFF_MAX_LINES;

  return {
    ok: true,
    path: relPath,
    status,
    before: tooLarge ? '' : before,
    after: tooLarge ? '' : after,
    beforeBytes,
    afterBytes,
    linesBefore,
    linesAfter,
    tooLarge,
  };
});

// Live diff while a run is active. Caller polls every few seconds
// from the Autopilot page. Uses the async walker so we never freeze
// the main process for a multi-second diff. Targets the run named by
// runId; falls back to the first active run when none is supplied.
ipcMain.handle('autopilot:liveDiff', async (_e, payload = {}) => {
  const runId = String(payload && payload.runId || '').trim();
  const r = runId ? runs.get(runId) : [...runs.values()][0];
  if (!r) return { ok: false, error: 'no active run' };
  try {
    const res = await Autopilot.snapshot.diffWorkspaceAsync(
      r.runner.workspaceRoot,
      autopilotStorageRoot(),
      r.runner.sessionId,
    );
    return res;
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('autopilot:summary', async (_e, payload = {}) => {
  const sessionId = String(payload && payload.sessionId || '').trim();
  if (!sessionId) return { ok: false, error: 'sessionId required' };
  if (!isSafeAutopilotSessionId(sessionId)) return { ok: false, error: 'invalid sessionId' };
  const { decrypt } = autopilotCrypto();
  // Diff the recorded workspace rather than a caller-supplied path, using the
  // async walker so loading a past run from history does not freeze the UI.
  const workspaceRoot = manifestWorkspaceRoot(sessionId);
  return Autopilot.supervisor.summarizeRunAsync({
    sessionId,
    workspaceRoot,
    storageRoot: autopilotStorageRoot(),
    decrypt,
  });
});

// Read back the transcript written during a run. Bounded by the caller so a
// review panel never pulls two megabytes into the renderer at once; the tail is
// what a human reads, so that is what is returned.
ipcMain.handle('autopilot:transcript', async (_e, payload = {}) => {
  const sessionId = String((payload && payload.sessionId) || '').trim();
  // A session id starts with an alphanumeric and carries only [A-Za-z0-9._-].
  if (!sessionId || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) return { ok: false, error: 'bad sessionId' };
  const maxBytes = Math.min(Math.max(Number(payload.maxBytes) || 262144, 4096), 1048576);
  try {
    const file = path.join(autopilotStorageRoot(), 'sessions', sessionId, 'transcript.log');
    // Resolve both sides and require the file to sit under sessions/. The real
    // path is used where there is something to resolve, and the lexical form
    // where there is not.
    const sessionsRoot = path.join(autopilotStorageRoot(), 'sessions');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- both paths are built from the storage root
    const realOf = (target) => { try { return fs.realpathSync(target); } catch (_) { return path.resolve(target); } };
    const realRoot = realOf(sessionsRoot);
    const realFile = realOf(file);
    if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
      return { ok: false, error: 'bad sessionId' };
    }
    // The run may still be appending, so the size comes from the descriptor.
    let fd;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- confined to sessions/ above
    try { fd = fs.openSync(file, 'r'); } catch (_) {
      return { ok: true, text: '', bytes: 0, truncated: false };
    }
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, Math.max(0, size - len));
      return { ok: true, text: buf.toString('utf8'), bytes: size, truncated: size > len };
    } finally { try { fs.closeSync(fd); } catch (_) {} }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Fleet Receipt: aggregate a set of finished runs into one shareable summary
// (total spend, what landed, and the waste the governor caught). The renderer
// passes the fleet it launched as [{ sessionId, agent, model }]; each run is
// summarized from its own audit log and folded into the receipt. Pure
// aggregation lives in autonomy/receipt.
ipcMain.handle('autopilot:receipt', async (_e, payload = {}) => {
  const items = Array.isArray(payload && payload.runs) ? payload.runs : [];
  if (!items.length) return { ok: false, error: 'runs required' };
  const { decrypt } = autopilotCrypto();
  const storageRoot = autopilotStorageRoot();
  const rows = [];
  for (const it of items) {
    const sessionId = String(it && it.sessionId || '').trim();
    if (!sessionId || !isSafeAutopilotSessionId(sessionId)) continue;
    try {
      const sum = await Autopilot.supervisor.summarizeRunAsync({
        sessionId,
        workspaceRoot: manifestWorkspaceRoot(sessionId),
        storageRoot,
        decrypt,
      });
      if (sum && sum.ok) {
        rows.push(Autopilot.receipt.fromSummary(sum, {
          agent: it.agent || null,
          model: it.model || null,
          fleetStartedAt: Number(it.fleetStartedAt) || Number(sum.fleetStartedAt) || 0,
        }));
      }
    } catch (_) { /* skip a run that cannot be summarized rather than fail the whole receipt */ }
  }
  const receipt = Autopilot.receipt.buildFleetReceipt(rows, {
    label: typeof payload.label === 'string' ? payload.label.slice(0, 80) : null,
  });
  return { ok: true, receipt };
});

// ─── Model catalog IPC ───────────────────────────────────────────────────────────

const MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;
const MODEL_PROBE_TIMEOUT_MS = 11000;
const MODEL_PROBE_OUTPUT_CAP = 256 * 1024;
const modelCatalogCache = new Map();

function modelProbeCwd() {
  if (Array.isArray(config.projects) && config.activeProjectId) {
    const active = config.projects.find((p) => p && p.id === config.activeProjectId);
    if (active && active.path) {
      try {
        if (fs.existsSync(active.path) && fs.statSync(active.path).isDirectory()) return active.path;
      } catch (_) {}
    }
  }
  if (config.agentCwd && typeof config.agentCwd === 'string') {
    try {
      if (fs.existsSync(config.agentCwd) && fs.statSync(config.agentCwd).isDirectory()) return config.agentCwd;
    } catch (_) {}
  }
  return HOME;
}

function safeAgentCommandHead(agentCommand) {
  const tokens = String(agentCommand || 'claude').trim().split(/\s+/).filter(Boolean);
  const exe = tokens[0] || 'claude';
  const base = agentBaseName(exe);
  if (!modelFlagFor(base)) return null;
  return { exe, base, args: tokens.slice(1) };
}

const USED_MODELS_MAX = 12;
function noteUsedModels(command, ids) {
  const name = agentBaseName(command);
  const all = config.usedModels && typeof config.usedModels === 'object' ? config.usedModels : {};
  const before = Array.isArray(all[name]) ? all[name] : [];
  const fresh = [...new Set(ids)].filter((id) => !before.includes(id) && isModelValueUsable(id, name));
  if (!fresh.length) return;
  config = { ...config, usedModels: { ...all, [name]: [...fresh, ...before].slice(0, USED_MODELS_MAX) } };
  saveConfig(config);
}

function savedRoutingModels(vendor) {
  const entry = config.modelRouting && typeof config.modelRouting === 'object'
    ? config.modelRouting[vendor]
    : null;
  if (!entry || typeof entry !== 'object') return [];
  return uniqueModels(['cheap', 'smart']
    .map((k) => entry[k])
    .filter((value) => isModelValueUsable(value, vendor))
    .map((value) => ({ value, label: `${titleFromId(value)} (saved)` })));
}

function slashProbeArgs(vendor) {
  if (vendor === 'copilot') {
    return ['--no-color', '--no-auto-update', '--no-remote-export', '--no-custom-instructions', '--log-level', 'none', '--screen-reader'];
  }
  if (vendor === 'claude') {
    return ['--ax-screen-reader'];
  }
  if (vendor === 'gemini') {
    return ['--screen-reader', '--skip-trust'];
  }
  return [];
}

function runSlashModelProbe(agentCommand, vendor) {
  return new Promise((resolve) => {
    const head = safeAgentCommandHead(agentCommand);
    if (!head) return resolve({ ok: false, output: '', error: 'active agent is not supported for model discovery' });
    const env = Object.assign(buildAgentEnv(), {
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      NO_COLOR: '1',
      HUSK_MODEL_PROBE: '1',
    });
    const exe = resolveAgentExe(head.exe, env.PATH);
    const args = slashProbeArgs(vendor);
    let child;
    try {
      child = pty.spawn(exe, args, {
        name: 'xterm-256color',
        cols: 160,
        rows: 48,
        cwd: modelProbeCwd(),
        env,
      });
    } catch (err) {
      return resolve({ ok: false, output: '', error: (err && err.message) || String(err) });
    }

    let output = '';
    let settled = false;
    const timers = [];
    const done = (result) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      try { child.kill(); } catch (_) {}
      resolve(result);
    };
    // Slow-mounting TUIs eat the /model keystrokes if sent too early:
    // copilot needs the longest settle, claude a moderate one.
    const submitDelay = vendor === 'copilot' ? 2800 : (vendor === 'claude' ? 1800 : 900);
    timers.push(setTimeout(() => { try { child.write('/model\r'); } catch (_) {} }, submitDelay));
    timers.push(setTimeout(() => { try { child.write('\x1b'); } catch (_) {} }, submitDelay + 5200));
    timers.push(setTimeout(() => { try { child.write('\x03'); } catch (_) {} }, submitDelay + 5500));
    timers.push(setTimeout(() => {
      done({ ok: output.trim().length > 0, output, error: output.trim() ? '' : 'model picker produced no output' });
    }, MODEL_PROBE_TIMEOUT_MS));
    child.onData((d) => {
      if (output.length < MODEL_PROBE_OUTPUT_CAP) output += String(d);
    });
    child.onExit(() => {
      done({ ok: output.trim().length > 0, output, error: output.trim() ? '' : 'model picker exited with no output' });
    });
  });
}

function runAiderModelProbe(agentCommand) {
  return new Promise((resolve) => {
    const head = safeAgentCommandHead(agentCommand);
    if (!head) return resolve({ ok: false, output: '', error: 'active agent is not supported for model discovery' });
    const env = Object.assign(buildAgentEnv(), { NO_COLOR: '1', HUSK_MODEL_PROBE: '1' });
    const exe = resolveAgentExe(head.exe, env.PATH);
    let child;
    try {
      child = spawn(exe, ['--list-models', '', '--no-check-model-accepts-settings'], {
        cwd: modelProbeCwd(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return resolve({ ok: false, output: '', error: (err && err.message) || String(err) });
    }
    let output = '';
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch (_) {}
      resolve(result);
    };
    const collect = (d) => {
      if (output.length < MODEL_PROBE_OUTPUT_CAP) output += String(d);
    };
    const timer = setTimeout(() => {
      done({ ok: output.trim().length > 0, output, error: output.trim() ? '' : 'model list timed out' });
    }, MODEL_PROBE_TIMEOUT_MS);
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (err) => done({ ok: false, output, error: (err && err.message) || String(err) }));
    child.on('close', () => done({ ok: output.trim().length > 0, output, error: output.trim() ? '' : 'model list exited with no output' }));
  });
}

function runKiroModelProbe(agentCommand) {
  return new Promise((resolve) => {
    const head = safeAgentCommandHead(agentCommand);
    if (!head) return resolve({ ok: false, output: '', error: 'active agent is not supported for model discovery' });
    const env = Object.assign(buildAgentEnv(), { NO_COLOR: '1', HUSK_MODEL_PROBE: '1' });
    const exe = resolveAgentExe(head.exe, env.PATH);
    const args = [...(head.args || [])];
    if (!args.length || String(args[0]).startsWith('-')) args.unshift('chat');
    args.push('--list-models', '--format', 'json');
    let child;
    try {
      child = spawn(exe, args, {
        cwd: modelProbeCwd(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return resolve({ ok: false, output: '', error: (err && err.message) || String(err) });
    }
    let output = '';
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch (_) {}
      resolve(result);
    };
    const collect = (d) => {
      if (output.length < MODEL_PROBE_OUTPUT_CAP) output += String(d);
    };
    const timer = setTimeout(() => {
      done({ ok: output.trim().length > 0, output, error: output.trim() ? '' : 'model list timed out' });
    }, Math.min(MODEL_PROBE_TIMEOUT_MS, 8000));
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (err) => done({ ok: false, output, error: (err && err.message) || String(err) }));
    child.on('close', () => done({ ok: output.trim().length > 0, output, error: output.trim() ? '' : 'model list exited with no output' }));
  });
}

// What the CLI itself calls a model, taken from the catalog its own /model
// picker produced. The catalog carries the provider's own wording, so a model
// Husk has never heard of arrives correctly named the day it ships, where an
// alias like "opus[1m]" would otherwise read as a bare "Opus".
//
// Returns '' for a full versioned id such as claude-opus-5, whose id-derived
// name is already right, and '' before the catalog has been read. Both cases
// leave the id-derived name in place.
function catalogModelLabel(id, command = null) {
  const raw = String(id || '').trim();
  if (!raw) return '';
  const head = safeAgentCommandHead(command || config.agentCommand || 'claude');
  if (!head) return '';
  const cached = modelCatalogCache.get(`${head.base}:${head.exe}`);
  const live = cached && cached.value && Array.isArray(cached.value.models) ? cached.value.models : null;
  // The live catalog exists only once something has driven the CLI's picker in a
  // terminal, so fall back to the names already known for this vendor rather
  // than spawning the agent binary to title a row.
  const models = (live && live.length) ? live : fallbackModelsFor(head.base);
  if (!models || !models.length) return '';
  // Compare with the context tier and vendor prefix removed, so "opus[1m]",
  // "opus" and "claude-opus-5" all reach the same catalog row.
  const key = (s) => String(s || '').toLowerCase().replace(/\[[^\]]*\]/g, '').replace(/^claude-/, '');
  const want = key(raw);
  const hit = models.find((m) => key(m.value) === want);
  if (!hit) return '';
  // Catalog labels read "Opus 5 With 1M Context · Best for everyday use". The
  // panel wants the model's name: not the blurb, and not the context tier, which
  // it reports on its own row. The dropdown keeps the full wording.
  return String(hit.label || '').split('·')[0]
    .replace(/\bwith\s+1m\s+context\b/ig, '')
    .replace(/\(1m context\)/ig, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Codex chat obtains names from app-server, without scraping its terminal UI.
async function runCodexModelProbe(command) {
  const { createAcpClient } = require('./lib/acp-client');
  const { createFramer, encodeLine } = require('./lib/jsonrpc-stdio');
  const { codexSession, APP_SERVER_ARGS } = require('./lib/codex-app-server');
  const head = safeAgentCommandHead(command);
  const env = buildAgentEnv(command);
  let child, client, timer;
  try {
    child = spawn(resolveAgentExe(head.exe, env.PATH), APP_SERVER_ARGS, {
      cwd: modelProbeCwd(), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    client = createAcpClient({ send: (msg) => child.stdin.write(encodeLine(msg)) });
    const framer = createFramer((msg) => client.receive(msg));
    child.stdout.on('data', (chunk) => framer.push(chunk));
    child.stderr.resume();
    child.stdin.on('error', () => client.close());
    const failed = new Promise((_, reject) => {
      child.once('error', reject);
      child.once('close', () => reject(new Error('Codex model discovery exited before replying.')));
      timer = setTimeout(() => reject(new Error('Codex model discovery timed out.')), MODEL_PROBE_TIMEOUT_MS);
    });
    const read = async () => {
      await client.request('initialize', { clientInfo: { name: 'husk', title: 'Husk', version: app.getVersion() }, capabilities: { experimentalApi: true } });
      client.notify('initialized');
      const models = [];
      let cursor;
      const seen = new Set();
      do {
        const page = await client.request('model/list', cursor ? { cursor } : {});
        models.push(...(Array.isArray(page.data) ? page.data : []));
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor && seen.size < 20);
      return (codexSession({}, models).models?.available || []).map((m) => ({ value: m.id, label: m.name, description: m.description || '' }));
    };
    return { ok: true, models: await Promise.race([read(), failed]) };
  } catch (err) { return { ok: false, models: [], error: err.message || String(err) }; }
  finally { clearTimeout(timer); if (client) client.close(); if (child) { try { child.kill(); } catch (_) {} } }
}

async function discoverModelCatalog({ refresh = false, command = null, fast = false } = {}) {
  // `command` lets a caller ask for a specific vendor's models, since a workflow
  // step can run a different agent than the active one. Falls back to the active
  // agent when omitted.
  const rawCommand = command || config.agentCommand || 'claude';
  const head = safeAgentCommandHead(rawCommand);
  const vendor = head ? head.base : agentBaseName(rawCommand);
  const flag = modelFlagFor(vendor);
  const base = {
    ok: true,
    vendor,
    providerLabel: providerLabel(vendor),
    command: head ? head.exe : String(rawCommand || '').trim().split(/\s+/)[0],
    supported: !!(head && flag),
    flag,
    models: [],
    source: 'none',
    sourceLabel: 'No live catalog',
  };
  if (!base.supported) {
    return Object.assign(base, {
      ok: false,
      error: head ? `${providerLabel(vendor)} does not expose a model flag Husk can route yet.` : 'Active agent command is not supported.',
    });
  }

  // Reuse the same protocol catalog the chat picker displays, including its names.
  for (const chat of chatRuntime.list()) {
    if (chat.transport === 'openai' || agentBaseName(chat.command) !== vendor) continue;
    for (const ev of [...chat.events].reverse()) {
      const available = ev.models && ev.models.available;
      if (!Array.isArray(available) || !available.length) continue;
      if (available.length === 1) break; // Chat also augments single-entry catalogs.
      return Object.assign({}, base, {
        models: available.map((m) => ({ value: m.id, label: m.name || m.id, description: m.description || '' })),
        live: available.map((m) => m.id), readAt: Date.now(),
        source: 'chat-protocol', sourceLabel: `Listed by ${providerLabel(vendor)}`,
      });
    }
  }

  // Fast path: the known catalog plus any saved selections, with no live probe.
  // The live probe spawns the CLI in a PTY and drives its /model picker, which
  // takes seconds. Callers use fast for the dropdown and pass refresh only on an
  // explicit reload.
  if (fast && !refresh) {
    const cached = modelCatalogCache.get(`${vendor}:${head.exe}`);
    if (cached && cached.value && (cached.value.models || []).length) {
      return Object.assign({}, cached.value, { cached: true });
    }
    const known = uniqueModels([...fallbackModelsFor(vendor), ...savedRoutingModels(vendor)]);
    return Object.assign(base, {
      models: known,
      source: known.length ? 'fallback' : 'none',
      sourceLabel: known.length ? 'Known models. Refresh to read the live list.' : 'No models known; Refresh to read the live list.',
    });
  }

  const cacheKey = `${vendor}:${head.exe}`;
  const cached = modelCatalogCache.get(cacheKey);
  if (!refresh && cached && Date.now() - cached.cachedAt < MODEL_CATALOG_TTL_MS) {
    return Object.assign({}, cached.value, { cached: true });
  }

  const probe = vendor === 'codex' ? await runCodexModelProbe(rawCommand) : vendor === 'aider'
    ? await runAiderModelProbe(rawCommand)
    : (vendor === 'kiro-cli' ? await runKiroModelProbe(rawCommand) : await runSlashModelProbe(rawCommand, vendor));
  const probeOutput = probe.output || '';
  const authBlocked = (vendor === 'copilot' && /not logged in to select a model|use \/login to authenticate/i.test(probeOutput))
    || (vendor === 'kiro-cli' && /not logged in|opening browser|kiro-cli login/i.test(probeOutput));
  const partialCopilotCatalog = vendor === 'copilot' && !/Model\b[\s\S]{0,80}\bReasoning/i.test(probeOutput);
  const liveModels = (authBlocked || partialCopilotCatalog) ? [] : (Array.isArray(probe.models) ? probe.models : parseModelCatalog(probeOutput, vendor));
  const savedModels = savedRoutingModels(vendor);
  const fallbackModels = (!liveModels.length && !authBlocked) ? fallbackModelsFor(vendor) : [];
  const models = uniqueModels(liveModels.length ? liveModels : [...fallbackModels, ...savedModels]);
  const value = Object.assign(base, {
    models,
    // Only ids the CLI listed just now; routing picks and stale checks read these.
    live: liveModels.map((m) => m.value),
    readAt: Date.now(),
    source: liveModels.length ? (vendor === 'codex' ? 'app-server' : vendor === 'aider' || vendor === 'kiro-cli' ? 'list-models' : 'slash-model') : (fallbackModels.length ? 'fallback' : (savedModels.length ? 'saved' : 'none')),
    sourceLabel: liveModels.length
      ? `Listed by ${providerLabel(vendor)}`
      : (fallbackModels.length ? 'Known provider catalog' : (savedModels.length ? 'Saved selections' : 'No models discovered')),
    error: (liveModels.length || fallbackModels.length) ? '' : (authBlocked
      ? (vendor === 'kiro-cli' ? 'Kiro requires login before it will list models.' : 'Copilot requires login before it will list models.')
      : (partialCopilotCatalog ? 'Copilot model picker did not finish loading. Refresh models to retry.' : ((probe && probe.error) || 'No models were found in the provider output.'))),
  });
  modelCatalogCache.set(cacheKey, { cachedAt: Date.now(), value });
  return value;
}

ipcMain.handle('models:list', async (_e, opts = {}) => discoverModelCatalog({ refresh: !!(opts && opts.refresh), fast: !!(opts && opts.fast), command: opts && opts.command ? String(opts.command) : null }));

// ─── Config IPC ──────────────────────────────────────────────────────────────────

ipcMain.handle('config:get', () => {
  const seeded = seedTaskRouting(config, installedTaskVendors());
  if (seeded !== config) { config = seeded; saveConfig(config); }
  return shownConfig();
});
ipcMain.handle('config:recovery', () => configRecovery);
// Config keys the renderer may not write.
const CONFIG_KEYS_MAIN_OWNS = new Set(['statuslineTrust', 'background', 'scannerPath', 'trustedPublishers', 'usedModels', 'browserOwner', 'customClis']);
// The config as the window sees it: without the key web pages open with.
function shownConfig() {
  const shown = { ...config };
  return shown;
}

ipcMain.handle('config:set', (_e, partial) => {
  const incoming = {};
  for (const key of Object.keys(partial || {})) {
    if (!CONFIG_KEYS_MAIN_OWNS.has(key)) incoming[key] = partial[key];
  }
  config = seedTaskRouting({ ...config, ...incoming }, installedTaskVendors());
  saveConfig(config);
  if (Object.prototype.hasOwnProperty.call(incoming, 'theme')) syncNativeTheme();
  if (Object.prototype.hasOwnProperty.call(incoming, 'browserOpen')) browserHost.changed();
  return shownConfig();
});

// Probe well-known CLI agents on PATH so the rail's quick-switcher and the
// first-launch wizard can show which ones are installed. Cheap synchronous PATH
// walk, no subprocess. On Windows PATHEXT (.cmd, .bat, .exe) is walked too,
// because npm-installed CLIs land as <name>.cmd shims and Win32 file lookup does
// not auto-append PATHEXT.
const KNOWN_AGENTS = [
  {
    id: 'claude', label: 'Claude Code', command: 'claude',
    install: { tool: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code'] },
    login: ['auth', 'login'], logout: ['auth', 'logout'],
    docs: 'https://code.claude.com/docs/en/overview',
  },
  {
    id: 'copilot', label: 'GitHub Copilot CLI', command: 'copilot',
    install: { tool: 'npm', args: ['install', '-g', '@github/copilot'] },
    login: ['login'],
    docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli',
  },
  {
    id: 'codex', label: 'OpenAI Codex CLI', command: 'codex',
    install: { tool: 'npm', args: ['install', '-g', '@openai/codex'] },
    login: ['login'], logout: ['logout'],
    docs: 'https://github.com/openai/codex',
  },
  {
    id: 'aider', label: 'Aider', command: 'aider',
    install: { tool: 'pipx', args: ['install', 'aider-chat'] },
    docs: 'https://aider.chat/docs/install.html',
  },
  {
    id: 'gemini', label: 'Gemini CLI', command: 'gemini',
    install: { tool: 'npm', args: ['install', '-g', '@google/gemini-cli'] },
    docs: 'https://github.com/google-gemini/gemini-cli',
  },
  {
    id: 'kiro-cli', label: 'Kiro CLI', command: 'kiro-cli',
    login: ['login'], logout: ['logout'],
    docs: 'https://kiro.dev',
  },
];

// loginShellPath() returns the PATH a login+interactive shell produces, which
// sources .profile/.bashrc and so includes ~/.local/bin, nvm, and the like. A
// GUI/desktop launch inherits a stripped PATH, so a bare process.env.PATH check
// misreports CLIs installed in ~/.local/bin as missing. Read once at launch in
// the background; '' until it lands, on win32, or on failure. A caller that
// must not miss it awaits loginShellPathReady first.
function loginShellPath() {
  return loginShellPathValue;
}

// extraAgentBinDirs() are user-install locations a GUI/desktop launch's PATH
// omits and a login shell does not reliably restore (bash login shells read
// .bash_profile, not .profile/.bashrc). These are the same dirs the agent spawn
// force-prepends, so "FOUND" in the wizard implies the spawn resolves the CLI.
function extraAgentBinDirs() {
  if (process.platform === 'win32') return [];
  return [path.join(HOME, '.local', 'bin'), path.join(HOME, '.bun', 'bin')];
}

// Absolute path of a command on PATH, or null.
function resolveOnPath(binName) {
  if (/[\\/]/.test(String(binName)) && !path.isAbsolute(String(binName))) return null;
  if (path.isAbsolute(String(binName))) {
    try { const st = fs.statSync(binName); return st.isFile() && (process.platform === 'win32' || (st.mode & 0o111)) ? binName : null; } catch (_) { return null; }
  }
  const isWin = process.platform === 'win32';
  // Union of the inherited PATH, the login-shell PATH (nvm/pyenv), and the known
  // user-install dirs, deduped in order.
  const seen = new Set();
  const dirs = [process.env.PATH || '', isWin ? '' : loginShellPath()]
    .flatMap((p) => p.split(path.delimiter))
    .concat(extraAgentBinDirs())
    .filter((d) => d && !seen.has(d) && seen.add(d));
  const candidates = isWin
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => binName + e)
    : [binName];
  for (const d of dirs) {
    for (const c of candidates) {
      try {
        const p = path.join(d, c);
        const st = fs.statSync(p);
        if (!st.isFile()) continue;
        if (isWin) return p;
        if (st.mode & 0o111) return p;
      } catch (_) {}
    }
  }
  return null;
}

function isOnPath(binName) {
  return resolveOnPath(binName) !== null;
}

// On Windows, resolves a bare command name to its absolute path on PATH.
// Returns the name unchanged on POSIX, or when it is not found.
function spawnName(binName) {
  if (process.platform !== 'win32') return binName;
  return resolveOnPath(binName) || binName;
}

// The command that signs a CLI in or out, run under the name the user runs it
// by. A CLI with no command of its own for it signs in from its plain
// interactive start.
ipcMain.handle('agents:authCommand', (_e, { command, verb } = {}) => {
  const program = String(command || config.agentCommand || 'claude').trim().split(/\s+/)[0];
  const base = agentBaseName(program);
  const family = (base === 'claude' || /^claude[-_]/.test(base)) ? 'claude' : base;
  const def = KNOWN_AGENTS.find((a) => a.command === family);
  const args = def && def[verb === 'logout' ? 'logout' : 'login'];
  return { program, command: args ? `${program} ${args.join(' ')}` : program, own: !!args };
});

ipcMain.handle('agents:detect', async () => {
  await loginShellPathReady;
  const own = CustomClis.cleanClis(config.customClis);
  const ownVersions = await Promise.all(own.map((c) => (isOnPath(c.command) ? agentVersionAsync(c.command) : '')));
  const versions = await Promise.all(KNOWN_AGENTS.map((a) => (isOnPath(a.command) ? agentVersionAsync(a.command) : '')));
  // Probe the install tools too so the renderer can decide between Install
  // and 'Open install page'. npm and pipx are the most likely available.
  const tools = {
    npm: isOnPath('npm'),
    pipx: isOnPath('pipx'),
    pip: isOnPath('pip') || isOnPath('pip3'),
  };
  return {
    agents: KNOWN_AGENTS.map((a, i) => ({
      version: versions[i],
      id: a.id,
      label: a.label,
      command: a.command,
      docs: a.docs,
      installer: a.install ? a.install.tool : null,
      // The exact command Install runs, shown before it is run.
      installCommand: a.install ? `${a.install.tool} ${a.install.args.join(' ')}` : '',
      installable: a.install ? !!tools[a.install.tool] : false,
      available: isOnPath(a.command),
    })).concat(own.map((c, i) => ({
      version: ownVersions[i], id: `custom:${c.command}`, label: c.label, command: c.command, custom: true, chat: !!chatTransportFor(c.command),
      docs: '', installer: null, installCommand: '', installable: false, available: isOnPath(c.command),
    }))),
    tools,
    platform: process.platform,
  };
});

// Adds a CLI: finds the program, asks it how it can be talked to, and saves that.
ipcMain.handle('clis:add', async (_e, { command: typed, label } = {}) => {
  const checked = CustomClis.checkCommand(typed);
  if (!checked.ok) return checked;
  const { command } = checked;
  const have = CustomClis.cleanClis(config.customClis);
  if (KNOWN_AGENTS.some((a) => a.command === command)) return { ok: false, error: `Husk already knows ${agentLabel(command)}. It shows up here once it is installed.` };
  // Chats are kept by program name, so two of one name would mix. Copies of a CLI Husk knows share its sessions anyway.
  const same = (c) => c.command === command || (agentBaseName(c.command) === agentBaseName(command) && !KNOWN_AGENTS.some((a) => a.command === agentBaseName(command)));
  if (have.some(same)) return { ok: false, error: `${command} is already added.` };
  if (have.length >= CustomClis.MAX) return { ok: false, error: 'Remove a CLI first; that is as many as Husk keeps.' };
  await loginShellPathReady;
  const env = buildAgentEnv(command);
  const exe = isOnPath(command) ? resolveAgentExe(resolveOnPath(command), env.PATH) : '';
  if (!exe) return { ok: false, error: `Husk cannot find ${command}. Use a program on your PATH, or its full path.` };
  const known = chatTransportFor(command);
  let found = { transport: known, args: [] };
  if (!known) {
    // Asked in an empty folder of its own, so nothing lying around is read.
    const cwd = fs.mkdtempSync(path.join(CONFIG_DIR, 'probe-'));
    try {
      const version = await execFileAsync(exe, ['--version'], { env, cwd, timeout: 4000, windowsHide: true }).then((r) => r.stdout, () => '');
      found = await CustomClis.findTransport({ spawn, exe, env, cwd, version });
    } finally { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }); }
  }
  const entry = { command, label: CustomClis.checkName(label, command), ...found };
  config = { ...config, customClis: [...CustomClis.cleanClis(config.customClis).filter((c) => c.command !== command), entry],
    ...(Array.isArray(config.connectedClis) ? { connectedClis: [...new Set([...config.connectedClis, command])] } : {}) };
  saveConfig(config);
  setCustomClis(config.customClis);
  return { ok: true, chat: !!chatTransportFor(command), label: entry.label, config: shownConfig() };
});
ipcMain.handle('clis:remove', (_e, { command } = {}) => {
  const without = (list) => (Array.isArray(list) ? list.filter((c) => c !== command) : list);
  config = { ...config, customClis: CustomClis.cleanClis(config.customClis).filter((c) => c.command !== command), connectedClis: without(config.connectedClis), hiddenClis: without(config.hiddenClis),
    ...(config.agentCommand === command ? { agentCommand: 'claude' } : {}) };
  saveConfig(config);
  setCustomClis(config.customClis);
  return { ok: true, config: shownConfig() };
});

// Run the install command for a known agent and stream progress lines back to
// the renderer over the 'agents:install:progress' event. Resolves with
// { ok, code, error? } when the subprocess exits.
ipcMain.handle('agents:install', async (_e, { id }) => {
  const def = KNOWN_AGENTS.find((a) => a.id === id);
  if (!def || !def.install) return { ok: false, error: 'unknown agent' };
  const { tool, args } = def.install;
  if (!isOnPath(tool)) return { ok: false, error: `${tool} is not installed; open the docs link to install ${def.label} manually.` };
  return new Promise((resolve) => {
    let proc;
    const send = (line) => {
      if (mainWindow) mainWindow.webContents.send('agents:install:progress', { id, line });
    };
    try {
      // spawn looks the tool up via PATH, with PATHEXT resolution on Windows.
      proc = spawn(tool, args, { shell: process.platform === 'win32', windowsHide: true });
    } catch (err) {
      resolve({ ok: false, error: err.message });
      return;
    }
    send(`$ ${tool} ${args.join(' ')}`);
    proc.stdout.on('data', (d) => d.toString().split(/\r?\n/).forEach((l) => l && send(l)));
    proc.stderr.on('data', (d) => d.toString().split(/\r?\n/).forEach((l) => l && send(l)));
    proc.on('error', (err) => resolve({ ok: false, error: err.message }));
    proc.on('close', (code) => {
      if (code === 0) {
        send('done.');
        resolve({ ok: true, code, available: isOnPath(def.command) });
      } else {
        send(`exited ${code}`);
        resolve({ ok: false, code, error: `${tool} exited with code ${code}` });
      }
    });
  });
});

// ─── MCP servers (~/.claude.json mcpServers) ────────────────────────────────────
// ~/.claude.json's `mcpServers` object is the source of truth (Claude Code's
// user-scoped MCP config). A disabled entry moves to a Husk-private key
// `_huskMcpDisabled`, so a toggle hides it from claude and keeps the config.
// Curated list of well-known MCP servers users can install in one click.
// Each entry can declare required env vars; the renderer prompts for them.
// Anything that requires a path uses kind:'path' so the renderer opens the
// directory picker.
const MCP_CATALOG = [
  {
    id: 'filesystem',
    name: 'Filesystem (sandbox)',
    description: 'Restrict the agent to one folder. The agent already reads and writes files; this MCP confines it to a path you pick.',
    icon: '▤',
    template: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '<PATH>'] },
    inputs: [{ id: 'PATH', label: 'Folder the agent may access', kind: 'path', required: true }],
  },
  {
    id: 'memory',
    name: 'Memory',
    description: 'Structured key-value memory the agent reuses across conversations. Cleaner than asking the agent to read its own notes file.',
    icon: '◎',
    template: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
    inputs: [],
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Typed GitHub API tools (search code, list issues, open PRs) over a personal token. No gh CLI needed.',
    icon: '⌘',
    template: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
    inputs: [{ id: 'GITHUB_PERSONAL_ACCESS_TOKEN', label: 'GitHub Personal Access Token', kind: 'secret', required: true,
              hint: 'Create one at github.com/settings/tokens. Needs repo scope at minimum.' }],
    envKeys: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
  },
  {
    id: 'time',
    name: 'Time',
    description: 'Timezone-aware time tools. Useful when the agent needs to reason about dates in a specific zone.',
    icon: '◷',
    template: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-time'] },
    inputs: [],
  },
  {
    id: 'fetch',
    name: 'Fetch',
    description: 'Cleaner URL fetcher with HTML to text extraction. Easier on the agent than parsing raw HTML itself.',
    icon: '⇗',
    template: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-fetch'] },
    inputs: [],
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    description: 'Structured web search results (titles, snippets, URLs) without scraping a search page.',
    icon: '⊙',
    template: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-brave-search'] },
    inputs: [{ id: 'BRAVE_API_KEY', label: 'Brave API Key', kind: 'secret', required: true,
              hint: 'Get a free key at api-dashboard.search.brave.com' }],
    envKeys: ['BRAVE_API_KEY'],
  },
];

ipcMain.handle('mcp:catalog', () => MCP_CATALOG);

// Health still routes through the active CLI because only that CLI can report
// live connection state. Configuration writes go through SharedMcp below:
// one Husk MCP set is mirrored to every write-capable vendor adapter, so
// switching claude <-> copilot <-> gemini does not require reinstalling MCPs.
function activeMcpAdapter() {
  return getMcpAdapter(activeAgentCommand());
}

ipcMain.handle('mcp:list', () => {
  const active = activeMcpAdapter();
  const result = SharedMcp.list(activeAgentCommand());
  return {
    ...result,
    servers: (result.servers || []).map((server) => ({ ...server,
      commandMissing: !['http', 'sse'].includes(server.transport) && !!server.command && !isOnPath(server.command),
    })),
    agent: active.agent,
    activeAgent: active.agent,
    supportsWrite: true,
    supportsLiveStatus: active.supportsLiveStatus,
  };
});

// ─── Per-project MCP selection ──────────────────────────────────────────────
// The global list above says which servers exist; this says which of them a
// given folder runs. Husk stores the mapping itself rather than using any one
// CLI's project scope, because the CLIs disagree on whether they have one and
// none of them can subtract a global server for a single folder.

const ProjectMcp = require('./lib/project-mcp');

const projectMcpDir = () => path.join(app.getPath('userData'), 'project-mcp');

// The effective set for one folder, plus per-server provenance for the UI.
function resolveProjectMcp(cwd) {
  const servers = (() => {
    try {
      const r = SharedMcp.list(activeAgentCommand(), { sync: false });
      return (r && Array.isArray(r.servers)) ? r.servers : [];
    } catch (_) { return []; }
  })();
  return ProjectMcp.resolveEffective(servers, ProjectMcp.overridesFor(config.projectMcp, cwd));
}

// Flags that pin one launch to the folder's resolved set. Writes the config
// file the flags point at when the CLI needs one.
function projectMcpLaunchArgs(agentExe, cwd, existingArgs) {
  try {
    const resolved = resolveProjectMcp(cwd);
    if (!resolved.customized) return [];
    const forFile = ProjectMcp.serversForConfigFile(agentExe, resolved);
    const configFile = forFile.length ? ProjectMcp.writeConfigFile(projectMcpDir(), cwd, forFile) : null;
    return ProjectMcp.buildLaunchArgs({ agentExe, resolved, configFile, existingArgs });
  } catch (_) { return []; }
}

ipcMain.handle('projectMcp:get', (_e, cwd) => {
  const resolved = resolveProjectMcp(cwd);
  return {
    ok: true,
    path: ProjectMcp.normalizeProjectPath(cwd),
    rows: resolved.rows,
    effective: resolved.servers.map((s) => s.id),
    customized: resolved.customized,
    // Tells the UI whether the active CLI can honor a per-folder set at all.
    supported: !!ProjectMcp.agentKind(activeAgentCommand()),
  };
});

ipcMain.handle('projectMcp:set', (_e, payload = {}) => {
  const { path: cwd, id, state } = payload;
  const key = ProjectMcp.normalizeProjectPath(cwd);
  if (!key) return { ok: false, error: 'No project path' };
  if (!id) return { ok: false, error: 'No server id' };
  const map = { ...(config.projectMcp || {}) };
  const entry = { ...(map[key] || {}) };
  // Inherit is the absence of an entry, so the folder keeps following the
  // global list instead of pinning today's value forever.
  if (state === ProjectMcp.STATE_ON || state === ProjectMcp.STATE_OFF) entry[id] = state;
  else delete entry[id];
  if (Object.keys(entry).length) map[key] = entry;
  else delete map[key];
  config = { ...config, projectMcp: map };
  saveConfig(config);
  return { ok: true };
});

ipcMain.handle('projectMcp:clear', (_e, cwd) => {
  const key = ProjectMcp.normalizeProjectPath(cwd);
  if (!key) return { ok: false, error: 'No project path' };
  const map = { ...(config.projectMcp || {}) };
  delete map[key];
  config = { ...config, projectMcp: map };
  saveConfig(config);
  return { ok: true };
});

ipcMain.handle('mcp:health', () => activeMcpAdapter().health());
registerInstallHandler('mcp:add', (_e, payload = {}) => SharedMcp.add(payload), 'silent');
ipcMain.handle('mcp:update', (_e, payload = {}) => {
  // `id` is the (possibly edited) name from the form; `oldId` is the
  // original key. Locate by oldId, pass the new name as `newId` so the
  // shared layer can rewrite the JSON key when the two differ.
  const { id, oldId, ...rest } = payload || {};
  return SharedMcp.update(oldId || id, { ...rest, newId: id });
});
ipcMain.handle('mcp:remove', (_e, id) => SharedMcp.remove(id));
ipcMain.handle('mcp:clone', (_e, id) => SharedMcp.clone(id, activeAgentCommand()));
ipcMain.handle('mcp:toggle', async (_e, id) => {
  const server = (SharedMcp.list(activeAgentCommand(), { sync: false }).servers || []).find((x) => x.id === id);
  if (server && server.enabled === false && !(await installFoundation.confirmUse(`mcp:${id}`))) return { ok: false, canceled: true, error: 'Not enabled' };
  return SharedMcp.toggle(id, activeAgentCommand());
});

// addMany takes a list of canonical payloads (each already split into
// command/args + transport per the buildServerEntry contract) and tries
// to add() each one. Returns a per-id status map so the renderer can
// show which succeeded vs. which already existed vs. which errored.
registerInstallHandler('mcp:addMany', (_e, payload = {}) => {
  const items = Array.isArray(payload && payload.items) ? payload.items : [];
  if (!items.length) return { ok: false, error: 'no items supplied' };
  return SharedMcp.addMany(items);
});

// Lenient JSON parser surface. The renderer hands the raw textarea
// content; we return either { ok: true, entries: [{ id, payload }] }
// where each payload is already shapeEntry()-ed and ready for add()
// or update(), or { ok: false, error } for the user to fix and retry.
const McpJson = require('./lib/mcp-json');
ipcMain.handle('mcp:parseSnippet', (_e, payload = {}) => {
  const text = (payload && typeof payload.text === 'string') ? payload.text : '';
  const parsed = McpJson.parseLooseMcpJson(text);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  // Shape each entry, but tolerate per-entry errors so the renderer can
  // surface the bad ones and still proceed with the good ones.
  const items = [];
  const errors = [];
  for (const e of parsed.entries) {
    const shaped = McpJson.shapeEntry(e.id, e.entry);
    if (shaped.ok) items.push(shaped.payload);
    else errors.push({ id: e.id || '<unnamed>', error: shaped.error });
  }
  return { ok: true, items, errors };
});

// ─── Stats (statusline data) ─────────────────────────────────────────────────────

function safeCount(dir, predicate) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(predicate).length; }
  catch (_) { return 0; }
}
function readJSON(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }

// Resolve the active agent CLI's version by running `<cmd> --version`, using the
// agent spawn env so the command resolves against the user's real PATH. Every
// result (including empty) is cached, so each CLI is probed at most once per app
// session rather than on every stats poll.
const _agentVersionCache = new Map();
// Under the test harness only a fixture CLI inside the test home is run: a real
// CLI's first run can unpack hundreds of megabytes into that fresh home.
function skipVersionProbe(cmd) {
  if (process.env.HUSK_E2E !== '1') return false;
  const at = resolveOnPath(cmd);
  return !at || !isInside(HOME, at);
}
function agentVersionAsync(cmd) {
  if (_agentVersionCache.has(cmd)) return _agentVersionCache.get(cmd);
  if (skipVersionProbe(cmd)) return Promise.resolve('');
  const probe = new Promise((resolve) => {
    const child = require('child_process').execFile(cmd, ['--version'], { timeout: 4000, encoding: 'utf8', env: buildAgentEnv() }, (err, out) => {
      const m = !err && String(out).match(/\d+\.\d+(?:\.\d+)?/);
      const v = err ? '' : (m ? m[0] : String(out).trim().split('\n')[0].slice(0, 40));
      resolve(v);
    });
    try { child.stdin.end(); } catch (_) {}
  });
  _agentVersionCache.set(cmd, probe);
  return probe;
}

// Compact git summary for the status panel: branch, ahead/behind, and the
// count of dirty (staged, unstaged, or untracked) paths. Vendor-neutral and
// fast; bounded by a short timeout so a slow repo never stalls the panel.
async function gitSummary(cwd) {
  const dir = cwd || HOME;
  try {
    await execFileAsync('git', ['-C', dir, 'rev-parse', '--git-dir'], { timeout: 1500 });
  } catch (err) { return { isRepo: false, ...(['ENOENT', 'EACCES'].includes(err.code) ? { gitAvailable: false } : {}) }; }
  try {
    const { stdout: out } = await execFileAsync('git', ['-C', dir, 'status', '--porcelain=v1', '--branch'],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 2500 });
    const lines = out.split('\n');
    let branch = '';
    let ahead = 0;
    let behind = 0;
    let dirty = 0;
    for (const ln of lines) {
      if (!ln) continue;
      if (ln.startsWith('## ')) {
        // "## main...origin/main [ahead 2, behind 1]" or "## HEAD (no branch)"
        const head = ln.slice(3);
        branch = head.split(/\.\.\.| \(|\s\[/)[0].trim();
        const am = head.match(/ahead (\d+)/); if (am) ahead = Number(am[1]);
        const bm = head.match(/behind (\d+)/); if (bm) behind = Number(bm[1]);
      } else {
        dirty += 1;
      }
    }
    return { isRepo: true, branch, ahead, behind, dirty };
  } catch (_) { return { isRepo: true, branch: '', ahead: 0, behind: 0, dirty: 0 }; }
}

// Session stats for a Copilot chat, read from its own transcript at
// <COPILOT_HOME>/session-state/<uuid>/events.jsonl: the live model (from
// session.model_change), the turn count, and the summed output tokens. Copilot
// logs no input/context-window totals, so ctxTokens/ctxWindow stay 0 and the
// panel omits the Context Window row. Picks the newest session whose workspace
// cwd matches the active chat's cwd.
function readCopilotSessionStats(cwd) {
  const root = path.join(COPILOT_DIR, 'session-state');
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch (_) { return null; }
  const wantCwd = cwd ? path.resolve(cwd) : null;
  let best = null;
  let bestMtime = -1;
  for (const d of dirs) {
    const full = path.join(root, d.name);
    const ws = readCopilotWorkspace(full);
    if (!ws) continue;
    if (wantCwd && ws.cwd && path.resolve(ws.cwd) !== wantCwd) continue;
    let mt = 0;
    try { mt = fs.statSync(path.join(full, 'events.jsonl')).mtimeMs; } catch (_) { continue; }
    if (mt > bestMtime) { bestMtime = mt; best = path.join(full, 'events.jsonl'); }
  }
  if (!best) return null;
  let raw = '';
  try {
    const CAP = 512 * 1024;
    // Open once and size/read through the same descriptor. On a huge transcript
    // keep only the trailing CAP bytes.
    const fd = fs.openSync(best, 'r');
    try {
      const sz = fs.fstatSync(fd).size;
      const len = Math.min(sz, CAP);
      const b = Buffer.alloc(len);
      fs.readSync(fd, b, 0, len, sz > CAP ? sz - CAP : 0);
      raw = b.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch (_) { return null; }
  let model = '';
  let turns = 0;
  let outTokens = 0;
  let currentTokens = 0;
  let conversationTokens = 0;
  let systemTokens = 0;
  let toolDefinitionsTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let premiumRequests = 0;
  let apiDurationMs = 0;
  let totalNanoAiu = 0;
  let requestCount = 0;
  let metricOutputTokens = 0;
  const modelMetricTotals = new Map();
  const asNum = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch (_) { continue; }
    const t = o && o.type;
    const data = (o && o.data) || {};
    if (t === 'session.model_change' && typeof data.newModel === 'string') model = data.newModel;
    else if (t === 'user.message' || t === 'assistant.message') {
      turns += 1;
      if (t === 'assistant.message' && typeof data.model === 'string' && data.model) model = data.model;
    }
    if (typeof data.outputTokens === 'number') outTokens += data.outputTokens;
    if (t === 'session.shutdown') {
      if (typeof data.currentModel === 'string' && data.currentModel) model = data.currentModel;
      currentTokens = Math.max(currentTokens, asNum(data.currentTokens));
      conversationTokens = Math.max(conversationTokens, asNum(data.conversationTokens));
      systemTokens = Math.max(systemTokens, asNum(data.systemTokens));
      toolDefinitionsTokens = Math.max(toolDefinitionsTokens, asNum(data.toolDefinitionsTokens));
      premiumRequests = Math.max(premiumRequests, asNum(data.totalPremiumRequests));
      apiDurationMs = Math.max(apiDurationMs, asNum(data.totalApiDurationMs));
      totalNanoAiu = Math.max(totalNanoAiu, asNum(data.totalNanoAiu));
      const metrics = data.modelMetrics && typeof data.modelMetrics === 'object' ? data.modelMetrics : {};
      for (const [key, m] of Object.entries(metrics)) {
        if (!m || typeof m !== 'object') continue;
        const usage = m.usage && typeof m.usage === 'object' ? m.usage : {};
        const req = m.requests && typeof m.requests === 'object' ? m.requests : {};
        const prev = modelMetricTotals.get(key) || {};
        modelMetricTotals.set(key, {
          outputTokens: Math.max(asNum(prev.outputTokens), asNum(usage.outputTokens)),
          cacheReadTokens: Math.max(asNum(prev.cacheReadTokens), asNum(usage.cacheReadTokens)),
          cacheWriteTokens: Math.max(asNum(prev.cacheWriteTokens), asNum(usage.cacheWriteTokens)),
          reasoningTokens: Math.max(asNum(prev.reasoningTokens), asNum(usage.reasoningTokens)),
          requestCount: Math.max(asNum(prev.requestCount), asNum(req.count)),
          totalNanoAiu: Math.max(asNum(prev.totalNanoAiu), asNum(m.totalNanoAiu)),
        });
      }
    }
  }
  for (const m of modelMetricTotals.values()) {
    metricOutputTokens += asNum(m.outputTokens);
    cacheReadTokens += asNum(m.cacheReadTokens);
    cacheWriteTokens += asNum(m.cacheWriteTokens);
    reasoningTokens += asNum(m.reasoningTokens);
    requestCount += asNum(m.requestCount);
    totalNanoAiu = Math.max(totalNanoAiu, asNum(m.totalNanoAiu));
  }
  outTokens = Math.max(outTokens, metricOutputTokens);
  if (!model && turns === 0 && outTokens === 0 && currentTokens === 0) return null;
  return {
    model, turns, tokens: outTokens, outputTokens: outTokens,
    currentTokens, conversationTokens, systemTokens, toolDefinitionsTokens,
    cacheReadTokens, cacheWriteTokens, reasoningTokens,
    premiumRequests, requestCount, apiDurationMs, totalNanoAiu,
    ctxTokens: 0, ctxWindow: 0, ctxPct: 0, partialTokens: true,
  };
}

// Parse a CLI's own session usage counter out of its status line. Copilot
// prints "Session: N AIC used" (AI credits). Returns the number or null.
function parseAgentSessionUsage(agentCmd, tail) {
  if (!tail) return null;
  const clean = stripAnsi(tail);
  if (agentCmd === 'copilot') {
    // Keep the last occurrence: the status line is repainted, so the newest
    // frame in the tail holds the current count.
    let n = null;
    const re = /Session:\s*([\d,]+)\s*AIC used/gi;
    let m;
    while ((m = re.exec(clean)) !== null) n = Number(m[1].replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// Compact MCP summary for the status panel: how many servers the active
// agent has configured. Reads the agent's config only (cheap); live health
// stays on the MCP page where its async probe runs.
function mcpSummary() {
  try {
    const r = SharedMcp.list(activeAgentCommand(), { sync: false });
    const servers = (r && Array.isArray(r.servers)) ? r.servers : [];
    return {
      count: servers.length,
      enabled: servers.filter((s) => s.enabled !== false).length,
      supported: true,
    };
  } catch (_) { return { count: 0, enabled: 0, supported: false }; }
}

ipcMain.handle('stats:get', async () => {
  // The focused tab's own agent, so a codex tab beside a claude tab reads as
  // codex. The configured default stands in until a tab has started one.
  const agentLine = activeAgentCommand();
  const agentCmd = agentBaseName(agentLine);
  // The model, per-session context and plan-usage caches come from ~/.claude
  // state and describe the Claude CLI only, so they are read solely when the
  // active agent is claude (or an alias of it).
  const agentIsClaude = agentCmd === 'claude' || /^claude[-_]/.test(agentCmd);
  const skillsDir = SHARED_SKILLS_DIR;
  const skills = listClaudeSkills().filter((skill) => !skill.disabled).length;
  const workflowsDir = path.join(CLAUDE_DIR, 'workflows');
  const workflows = safeCount(workflowsDir, (e) => e.isFile() && e.name.endsWith('.md'))
                  + safeCount(workflowsDir, (e) => e.isDirectory());
  // Hooks are per-agent: Claude runs ~/.claude/hooks/*.hook.ts, Copilot
  // runs <COPILOT_HOME>/hooks/*.json. Count and expose whichever the active
  // agent uses; agents with no hook system report hooksApplicable false.
  let hooksDir = null;
  let hooks = 0;
  let hooksApplicable = false;
  if (agentIsClaude) {
    hooksDir = path.join(CLAUDE_DIR, 'hooks');
    hooks = safeCount(hooksDir, (e) => e.isFile() && e.name.endsWith('.hook.ts'));
    hooksApplicable = true;
  } else if (agentCmd === 'copilot') {
    hooksDir = path.join(COPILOT_DIR, 'hooks');
    hooks = safeCount(hooksDir, (e) => e.isFile() && e.name.endsWith('.json'));
    hooksApplicable = true;
  }
  // Caches written by the user's own statusline script.
  const stateDir = path.join(CLAUDE_DIR, 'MEMORY', 'STATE');
  const usage = agentIsClaude && planEndpointEnabled() ? readJSON(USAGE_CACHE_PATH, {}) : {};
  const location = readJSON(path.join(stateDir, 'location-cache.json'), {});
  const weather = readJSON(path.join(stateDir, 'weather-cache.json'), {});

  const activeProject = (Array.isArray(config.projects) && config.activeProjectId)
    ? config.projects.find((p) => p && p.id === config.activeProjectId) : null;
  const cwd = activePtyCwd || (activeProject && activeProject.path) || HOME;
  const [agentVersion, git] = await Promise.all([agentVersionAsync(agentCmd), gitSummary(cwd)]);
  return {
    skills, workflows, hooks, hooksApplicable,
    agent: agentCmd, agentIsClaude, agentVersion,
    huskVer: PKG.version,
    workspace: {
      name: (activeProject && activeProject.name) || path.basename(cwd) || '',
      cwd,
      git,
    },
    mcp: mcpSummary(),
    claudeDir: CLAUDE_DIR, skillsDir, hooksDir,
    workflowsDir,
    // Rich statusline data
    location: {
      city: location.city || '',
      region: location.region || '',
    },
    weather: {
      temp: weather.temperature_2m || weather.temp || '',
      condition: weather.condition || weather.weather || '',
    },
    usage: {
      h5_pct: usage.usage_5h || usage.five_hour_pct || 0,
      h5_reset: usage.reset_5h_clock || usage.reset_5h || '',
      week_pct: usage.usage_7d || usage.weekly_pct || 0,
      week_reset: usage.reset_7d_clock || usage.reset_7d || '',
      api_cost: usage.ws_cost_dollars || 0,
      extra_used: usage.extra_used_dollars || 0,
      extra_limit: usage.extra_limit_dollars || 0,
      session_cost: usage.session_cost || '',
      cache_present: Object.keys(usage).length > 0,
      plan_source_off: !planEndpointEnabled(),
      // Session model/turns read from each agent's own transcript, so the figure
      // belongs to the active agent: claude from ~/.claude, copilot from
      // ~/.copilot.
      session: agentIsClaude ? readActiveSessionStats()
        : (agentCmd === 'copilot' ? readCopilotSessionStats(activePtyCwd) : null),
      // A CLI's own session usage counter parsed from its status line
      // (Copilot's "N AIC used"). Null when the agent prints none.
      agentSession: (() => {
        const act = activeSessionId ? sessions.get(activeSessionId) : null;
        const n = act ? parseAgentSessionUsage(agentCmd, act.tailBuf) : null;
        return n == null ? null : { label: agentCmd === 'copilot' ? 'Session AIC' : 'Session usage', value: n };
      })(),
    },
    home: HOME,
  };
});

// ─── Skills reader ──────────────────────────────────────────────────────────────

const DISABLED_PREFIX = '_disabled_';

function extractDescription(content) {
  const fm = content.match(/^---[\s\S]*?\ndescription:\s*(.+?)\n[\s\S]*?---/m);
  if (fm) return fm[1].trim().replace(/^["']|["']$/g, '');
  const stripped = content.replace(/^---[\s\S]*?---\n?/, '');
  for (const line of stripped.split('\n')) {
    const t = line.trim();
    if (t && !t.startsWith('#')) return t.slice(0, 220);
  }
  return '';
}

function listClaudeSkills() {
  const skillsDir = prepareSharedSkills().shared;
  if (!fs.existsSync(skillsDir)) return [];
  try {
    const active = fs.readdirSync(skillsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .filter((e) => { try { return fs.statSync(path.join(skillsDir, e.name)).isDirectory(); } catch (_) { return false; } })
      .map((e) => {
        const dirName = e.name;
        const disabled = dirName.startsWith(DISABLED_PREFIX);
        const name = disabled ? dirName.slice(DISABLED_PREFIX.length) : dirName;
        const dir = path.join(skillsDir, dirName);
        let mdPath = path.join(dir, 'SKILL.md');
        if (!fs.existsSync(mdPath)) {
          try {
            const child = fs.readdirSync(dir).find((f) => f.endsWith('.md'));
            if (child) mdPath = path.join(dir, child);
          } catch (_) {}
        }
        let description = '';
        try { description = extractDescription(fs.readFileSync(mdPath, 'utf8')); } catch (_) {}
        // The directory's own mtime is when its files were written, i.e. the
        // install. Enabling or disabling renames the directory, and a rename
        // touches the parent rather than the entry.
        let installedAt = 0;
        try { installedAt = fs.statSync(dir).mtimeMs; } catch (_) {}
        let legacyClaude = false;
        try { legacyClaude = fs.realpathSync(dir).startsWith(path.join(CLAUDE_DIR, 'skills') + path.sep); } catch (_) {}
        return { source: disabled ? 'shared-inactive' : (legacyClaude ? 'shared-legacy' : 'shared'), name, id: dirName, path: dir, mdPath, description, disabled, installedAt };
      });
    let disabledEntries = [];
    try { disabledEntries = fs.readdirSync(DISABLED_SHARED_SKILLS_DIR, { withFileTypes: true }); } catch (_) {}
    const disabledShared = disabledEntries.filter((e) => e.isDirectory() && e.name.startsWith(DISABLED_PREFIX)).map((e) => {
      const dir = path.join(DISABLED_SHARED_SKILLS_DIR, e.name);
      const name = e.name.slice(DISABLED_PREFIX.length);
      const mdPath = path.join(dir, 'SKILL.md');
      let description = '';
      try { description = extractDescription(fs.readFileSync(mdPath, 'utf8')); } catch (_) {}
      let installedAt = 0;
      try { installedAt = fs.statSync(dir).mtimeMs; } catch (_) {}
      return { source: 'shared-disabled', name, id: e.name, path: dir, mdPath, description, disabled: true, installedAt };
    });
    const activeNames = new Set(active.map((item) => item.name));
    const legacyRoot = path.join(CLAUDE_DIR, 'skills');
    let legacyEntries = [];
    try { legacyEntries = fs.readdirSync(legacyRoot, { withFileTypes: true }); } catch (_) {}
    const disabledLegacy = legacyEntries
      .filter((e) => e.isDirectory() && e.name.startsWith(DISABLED_PREFIX))
      .map((e) => {
        const dir = path.join(legacyRoot, e.name);
        const name = e.name.slice(DISABLED_PREFIX.length);
        let mdPath = path.join(dir, 'SKILL.md');
        if (!fs.existsSync(mdPath)) {
          try { const child = fs.readdirSync(dir).find((f) => f.endsWith('.md')); if (child) mdPath = path.join(dir, child); } catch (_) {}
        }
        let description = '';
        try { description = extractDescription(fs.readFileSync(mdPath, 'utf8')); } catch (_) {}
        let installedAt = 0;
        try { installedAt = fs.statSync(dir).mtimeMs; } catch (_) {}
        return activeNames.has(name) ? null : { source: 'shared-legacy', name, id: e.name, path: dir, mdPath, description, disabled: true, installedAt };
      }).filter(Boolean);
    return [...active, ...disabledShared.filter((item) => !activeNames.has(item.name)), ...disabledLegacy];
  } catch (_) { return []; }
}

function listHuskPrompts() {
  if (!fs.existsSync(HUSK_PROMPTS_DIR)) return [];
  try {
    return fs.readdirSync(HUSK_PROMPTS_DIR, { withFileTypes: true })
      .filter((e) => e.isFile() && (e.name.endsWith('.md') || e.name.endsWith('.md.disabled')))
      .map((e) => {
        const fileName = e.name;
        const disabled = fileName.endsWith('.disabled');
        const baseName = disabled ? fileName.slice(0, -'.disabled'.length) : fileName;
        const name = baseName.replace(/\.md$/, '');
        const mdPath = path.join(HUSK_PROMPTS_DIR, fileName);
        let description = '';
        try { description = extractDescription(fs.readFileSync(mdPath, 'utf8')); } catch (_) {}
        return { source: 'husk', name, id: fileName, path: mdPath, mdPath, description, disabled };
      });
  } catch (_) { return []; }
}

// ─── Profiles (saved agent configurations) ───────────────────────────────────

function getProfiles() {
  const stored = config.profiles;
  if (!Array.isArray(stored) || stored.length === 0) return DEFAULT_PROFILES;
  return stored;
}

ipcMain.handle('profiles:list', () => getProfiles());

// ─── Workflows ────────────────────────────────────────────────────────────────

const WORKFLOWS_PATH = path.join(CONFIG_DIR, 'workflows.json');
// Runs outlive the process, so a workflow can report how its last run went.
const WORKFLOW_RUNS_PATH = path.join(CONFIG_DIR, 'workflow-runs.json');
const WF_RUNS_MAX = 200;
// Only the newest runs keep their step output, so a long history does not turn
// into a log archive on disk.
const WF_RUNS_WITH_LOGS = 20;
const WF_STEP_LOG_CHARS = 12000;

function loadWorkflows() {
  try {
    if (!fs.existsSync(WORKFLOWS_PATH)) return [];
    // The Array.isArray guard matches loadWorkflowRuns below: anything that
    // parses to a non-array reads as an empty list, so the workflows page shows
    // an empty grid the user can rebuild from.
    const list = JSON.parse(fs.readFileSync(WORKFLOWS_PATH, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch (_) { return []; }
}

function loadWorkflowRuns() {
  try {
    if (!fs.existsSync(WORKFLOW_RUNS_PATH)) return [];
    const list = JSON.parse(fs.readFileSync(WORKFLOW_RUNS_PATH, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch (_) { return []; }
}

// Newest first, capped. A summary only: the step scrollbacks stay in memory,
// since a history of every line every agent ever printed is not worth the disk.
function recordWorkflowRun(run, workflow) {
  try {
    const nodes = ((workflow.graph && workflow.graph.nodes) || []);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const steps = Object.entries(run.stepStates || {}).map(([id, st]) => {
      // Keep enough of the scrollback to replay the step's terminal after a
      // restart, trimmed from the front so the tail (the result) survives.
      const log = (run.logs && run.logs.get(id)) || { entries: [] };
      const entries = [];
      let chars = 0;
      for (let i = log.entries.length - 1; i >= 0; i -= 1) {
        const e = log.entries[i];
        chars += (e.text || '').length;
        if (chars > WF_STEP_LOG_CHARS) break;
        entries.unshift({ kind: e.kind, text: e.text, seq: e.seq });
      }
      return {
        nodeId: id,
        name: (byId.get(id) || {}).name || 'Step',
        status: st.status,
        ms: st.ms || 0,
        // Whether the per-step timer killed this step, recorded as a fact rather
        // than inferred later from a duration near the timeout.
        timedOut: st.timedOut === true,
        timeoutMs: Number.isFinite(st.timeoutMs) ? st.timeoutMs : null,
        // The vendor's own token report for this step, kept verbatim. Only
        // claude is run with stream-json, so this is absent for other agents
        // and the receipt says so.
        usage: st.usage || null,
        entries,
        truncated: entries.length < log.entries.length,
      };
    });
    const failed = steps.find((st) => st.status === 'failed');
    // The fingerprint of the graph as it ran, not as it stands now: a receipt
    // names the program it was earned on, and a workflow with an edited step is
    // a different program under the same id. Recomputed here rather than read
    // from the artifact, because a locally authored workflow has none.
    let graphHash = null;
    try {
      const h = WorkflowArtifact.graphHash(workflow.graph);
      if (h && h.ok) graphHash = h.hash;
    } catch (_) { /* a graph we cannot fingerprint still gets its history row */ }
    // The machine these steps ran on, recorded now rather than assembled at
    // publish time: the agents the graph named, the platform, and the Husk that
    // drove it. agentResolved is a single name because the schema holds it to
    // one, so it records the agent that ran the most steps while
    // requires.agentCommands lists them all.
    const agentCounts = new Map();
    for (const n of nodes) {
      const base = (run.taskRoutes && run.taskRoutes[n.id] ? run.taskRoutes[n.id].vendor : AgentOneShot.agentBaseName(n.agentCommand || 'claude'));
      if (base) agentCounts.set(base, (agentCounts.get(base) || 0) + 1);
    }
    const agentResolved = [...agentCounts.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0];
    let environment = null;
    try {
      // git decides, not the presence of a .git entry: a directory can carry an
      // empty .git and not be a repository. Failing the question means this is
      // not a work tree, which makes both fields below true.
      let vcs = 'none';
      let tracked = '0';
      if (run.cwd) {
        const git = (args) => require('child_process').execFileSync('git', args, {
          cwd: run.cwd, encoding: 'utf8', timeout: 4000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
        });
        try {
          if (String(git(['rev-parse', '--is-inside-work-tree']) || '').trim() === 'true') {
            vcs = 'git';
            // Bucketed, never exact: a reader only needs to know whether this
            // ran against something their size.
            const n = String(git(['ls-files']) || '').split('\n').filter(Boolean).length;
            tracked = n === 0 ? '0'
              : n <= 100 ? '1-100'
                : n <= 1000 ? '100-1k'
                  : n <= 10000 ? '1k-10k'
                    : n <= 100000 ? '10k-100k' : '100k+';
          }
        } catch (_) { /* not a work tree, or no git: the defaults above are the honest answer */ }
      }
      environment = {
        agentResolved: agentResolved ? agentResolved[0] : 'claude',
        // Left empty rather than guessed: Husk does not ask the CLI its version.
        agentVersion: '',
        os: process.platform,
        huskVersion: PKG.version,
        workspace: { vcs, trackedFiles: tracked, languages: [] },
      };
    } catch (_) {
      // Anything that could not be measured means no environment block at all,
      // so the receipt carries one fewer author claim.
      environment = null;
    }
    const entry = {
      id: run.id,
      workflowId: run.workflowId,
      graphHash,
      environment,
      // Which session under the autonomy storage root holds this run's chained
      // log, or null for a run with none. The publisher reads this to find the
      // rows it may attach; a row without it stays author-stated.
      auditSessionId: (run.audit && run.audit.sessionId) || null,
      workflowName: workflow.name || '',
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      ms: run.startedAt ? (new Date(run.finishedAt) - new Date(run.startedAt)) : 0,
      steps,
      edgesTaken: (run.edgesTaken || []).map((e) => ({ from: e.from, to: e.to })),
      failedStep: failed ? failed.name : '',
    };
    const list = loadWorkflowRuns();
    list.unshift(entry);
    const trimmed = list.slice(0, WF_RUNS_MAX).map((r, i) => (
      i < WF_RUNS_WITH_LOGS ? r : { ...r, steps: (r.steps || []).map((st) => ({ ...st, entries: undefined })) }
    ));
    writeJsonAtomic(WORKFLOW_RUNS_PATH, trimmed);
    wfPruneRunLogs(trimmed);
  } catch (_) { /* history is a nicety; never fail a run over it */ }
}

// Drop the log directories of runs the history no longer holds.
//
// The history is capped at WF_RUNS_MAX and the logs are not, so this keeps the
// two in step: a run that fell off the end of the list can no longer be
// published from.
//
// Only directories whose name is exactly the `run-<digits>` shape this feature
// mints are considered, so an autopilot session (`auto-<base36>-<hex>`) is never
// a candidate. And only a bounded number go per call, since this runs at the end
// of a run on the main thread.
const WF_LOG_PRUNE_MAX = 16;
const WF_RUN_SESSION_RE = /^run-[0-9]{1,20}$/;

function wfPruneRunLogs(history) {
  try {
    const keep = new Set();
    for (const row of history) {
      if (row && typeof row.auditSessionId === 'string') keep.add(row.auditSessionId);
    }
    const sessionsRoot = path.join(autopilotStorageRoot(), 'sessions');
    let entries;
    try { entries = fs.readdirSync(sessionsRoot, { withFileTypes: true }); } catch (_) { return; }
    let removed = 0;
    for (const entry of entries) {
      if (removed >= WF_LOG_PRUNE_MAX) break;
      if (!entry.isDirectory()) continue;
      if (!WF_RUN_SESSION_RE.test(entry.name)) continue;
      if (keep.has(entry.name)) continue;
      try {
        fs.rmSync(path.join(sessionsRoot, entry.name), { recursive: true, force: true });
        removed += 1;
      } catch (_) { /* a directory we cannot remove is not worth a second attempt */ }
    }
  } catch (_) { /* pruning is housekeeping; it never costs a run its history */ }
}

// Write through a temp file and rename, so a crash mid-write leaves the previous
// file intact: rename is atomic within a filesystem.
function writeJsonAtomic(target, value) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function saveWorkflows(list) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    writeJsonAtomic(WORKFLOWS_PATH, list);
  } catch (_) {}
}

// In-memory active runs: runId -> { workflow, steps state, currentChild }
const activeRuns = new Map();
// A finished run keeps its scrollback so its nodes can still be opened and read
// after the flow ends. Bounded: the last few runs, not every run forever.
const finishedRuns = new Map();
const WF_FINISHED_RUNS_MAX = 5;

ipcMain.handle('workflows:list', () => loadWorkflows().map(migrateWorkflow));

// Environment for spawned one-shot CLI agents (workflow steps, prompt
// generation). Mirrors the PTY env so user hooks resolve: ~/.bun/bin must be
// on PATH or every bun-based SessionEnd hook fails with 'bun: not found'.
function buildAgentEnv(command) {
  const env = Object.assign({}, process.env, { CLAUDE_DIR, HUSK_HOST: '1' });
  const bunBin = path.join(HOME, '.bun', 'bin');
  if (env.PATH && !env.PATH.includes(bunBin)) env.PATH = `${bunBin}:${env.PATH}`;
  const localBin = path.join(HOME, '.local', 'bin');
  if (env.PATH && !env.PATH.includes(localBin)) env.PATH = `${localBin}:${env.PATH}`;
  return applyByok(env, command);
}

// Legacy Anthropic-compatible settings apply only to an explicitly named Claude CLI.
function applyByok(env, command) {
  return applyCliEndpoint(env, config, command);
}

// How the active agent is billed, so the UI can be honest about the dollar
// figure. Claude bills per token only when ANTHROPIC_API_KEY is set; otherwise
// the run goes through a subscription, a flat monthly fee with usage limits. The
// other CLIs are metered by their own account, which Husk cannot see.
ipcMain.handle('autopilot:billingMode', () => {
  const agent = (config.agentCommand || 'claude').trim().split(/\s+/)[0].toLowerCase();
  const base = agent.split(/[\\/]/).pop();
  const hasKey = !!((process.env.ANTHROPIC_API_KEY && String(process.env.ANTHROPIC_API_KEY).trim())
    || (config.agentApiKey && String(config.agentApiKey).trim()));
  // Only claude-on-an-API-key is truly pay-per-token in a way Husk can price.
  const metered = base === 'claude' && hasKey;
  return { metered, agent: base, hasApiKey: hasKey };
});

ipcMain.handle('workflows:generateStepPrompt', async (_e, description) => {
  if (!description || typeof description !== 'string') return { ok: false, error: 'description required' };
  const cmd = (config.agentCommand || 'claude').trim().split(/\s+/)[0];
  if (!isOnPath(cmd)) return { ok: false, error: `${cmd} not found on PATH` };
  const prompt = `Write a concise instruction prompt for an AI assistant. The user wants: "${description.slice(0, 400)}"

Return ONLY the prompt text, no explanations, no markdown, no quotes. Start with an action verb. Keep it 1-3 sentences.`;
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (result.ok) { resolve(result); return; }
      signedOutMessage(cmd).then((m) => resolve(m ? { ok: false, error: m, signedOut: true } : result));
    };

    const child = require('child_process').spawn(cmd, AgentOneShot.oneShotArgs(cmd, prompt), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildAgentEnv(),
    });

    // Hard timeout. The spawn `timeout` option is unreliable when the CLI
    // catches SIGTERM, so force-kill with SIGKILL and resolve regardless.
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      const text = out.trim();
      finish(text
        ? { ok: true, prompt: text.slice(0, 8192) }
        : { ok: false, error: 'Timed out after 90s. The CLI may be slow or need authentication.' });
    }, 90000);

    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => {
      clearTimeout(killTimer);
      const text = out.trim();
      if (text.length > 0) finish({ ok: true, prompt: text.slice(0, 8192) });
      else finish({ ok: false, error: err.trim().slice(0, 300) || `exited ${code} with no output` });
    });
    child.on('error', (e) => { clearTimeout(killTimer); finish({ ok: false, error: e.message }); });
  });
});

// The single place a workflow record is minted. Installing an imported artifact
// goes through this function rather than around it, so the field list below
// stays the only shape that reaches workflows.json. That is what lets an
// artifact's own requires and receipts blocks live in a sidecar file keyed on
// the id this returns, instead of widening every write path to carry them.
function createWorkflowRecord(payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const id = `wf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  const validTriggers = ['manual', 'ai-suggested'];
  const entry = {
    id,
    name: String(p.name || 'New Workflow').slice(0, 80),
    description: String(p.description || '').slice(0, 256),
    graph: sanitizeGraph(p.graph),
    trigger: validTriggers.includes(p.trigger) ? p.trigger : 'manual',
    // Where this workflow came from, stated on the record rather than inferred
    // from whether a sidecar row can be found. A row can be absent in three
    // ways: a duplicate carries every prompt, an install can finish with its row
    // never reaching disk, and an unreadable store answers for every workflow at
    // once.
    //
    // Only workflows:install passes 'imported'. An artifact's fields are
    // projected onto an allowlist long before they arrive here, and
    // workflows:update carries its own whitelist which omits this.
    origin: p.origin === 'imported' ? 'imported' : 'local',
    createdAt: now,
    updatedAt: now,
  };
  saveWorkflows([...loadWorkflows(), entry]);
  return entry;
}

registerInstallHandler('workflows:create', (_e, payload = {}) => createWorkflowRecord(payload), 'silent');

// Duplicating carries the origin and drops the consent.
//
// The row travels, so the copy is still a stranger's work, and consentedAt is
// null, so the reader confirms it once on its own terms. The decision lives here
// rather than in the renderer so every caller gets it.
ipcMain.handle('workflows:duplicate', (_e, payload = {}) => {
  const sourceId = String((payload && payload.workflowId) || '').trim();
  if (!sourceId) return { ok: false, error: 'workflowId required' };
  const source = loadWorkflows().find((w) => w && w.id === sourceId);
  if (!source) return { ok: false, error: 'no workflow with that id' };

  const migrated = migrateWorkflow(source);
  const copy = createWorkflowRecord({
    name: `${migrated.name || 'Workflow'} copy`.slice(0, 80),
    description: migrated.description,
    graph: migrated.graph,
    trigger: migrated.trigger,
    // Carried on the record as well as through the sidecar copy below, because
    // the sidecar copy depends on the source's row being readable and this does
    // not.
    origin: migrated.origin === 'imported' ? 'imported' : 'local',
  });

  const row = sidecarFor(sourceId);
  if (row && row.origin === 'imported') {
    writeSidecar({
      workflowId: copy.id,
      origin: 'imported',
      artifact: row.artifact || null,
      boundCwd: row.boundCwd || null,
      installedAt: row.installedAt || null,
      consentedAt: null,
    });
  }
  return { ok: true, workflow: copy, sidecar: sidecarFor(copy.id) };
});

ipcMain.handle('workflows:update', (_e, payload = {}) => {
  if (!payload.id) return { ok: false, error: 'missing id' };
  const list = loadWorkflows().map((w) => {
    if (w.id !== payload.id) return w;
    const migrated = migrateWorkflow(w);
    return {
      ...migrated,
      name: payload.name !== undefined ? String(payload.name).slice(0, 80) : migrated.name,
      description: payload.description !== undefined ? String(payload.description).slice(0, 256) : migrated.description,
      graph: payload.graph !== undefined ? sanitizeGraph(payload.graph) : migrated.graph,
      trigger: ['manual','ai-suggested'].includes(payload.trigger) ? payload.trigger : (migrated.trigger || 'manual'),
      updatedAt: new Date().toISOString(),
    };
  });
  saveWorkflows(list);
  return { ok: true };
});

ipcMain.handle('workflows:delete', (_e, payload) => {
  const id = typeof payload === 'string' ? payload : payload && payload.id;
  const scheduleAction = payload && payload.scheduleAction;
  const live = [...activeRuns.values()].find((r) => r.workflowId === id && r.status === 'running');
  if (live) return { ok: false, error: 'this workflow is running; stop it first' };
  if (!id) return { ok: false, error: 'missing id' };
  const schedules = loadSchedules();
  const linked = schedules.filter((s) => s.target === 'workflow' && s.targetId === id);
  if (linked.length && !['pause', 'remove'].includes(scheduleAction)) return { ok: false, needsScheduleChoice: true, schedules: linked, error: 'Choose whether to pause or remove the schedules using this workflow.' };
  if (linked.length) saveSchedules(scheduleAction === 'remove'
    ? schedules.filter((s) => !linked.some((r) => r.id === s.id))
    : schedules.map((s) => linked.some((r) => r.id === s.id) ? { ...s, enabled: false } : s));
  saveWorkflows(loadWorkflows().filter((w) => w.id !== id));
  // The sidecar row goes with the workflow, so a row never outlives the workflow
  // it describes and cannot be inherited by a later id.
  pruneSidecarStore();
  return { ok: true };
});

// Tidy coordinates for a graph, computed from its shape alone: columns by
// depth, branches stacked, columns centred. Pure and read-only: the caller
// decides whether the result is ever saved.
ipcMain.handle('workflows:layout', (_e, payload = {}) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  try {
    return { ok: true, graph: layoutGraph(p.graph) };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'layout failed' };
  }
});

// opts is the second argument and carries the run's working directory. An
// imported workflow must have one. Locally authored workflows pass opts nothing
// and keep wfRunStep's own fallback chain.
// Starting a run, without an originating event. wfEmit broadcasts to every
// window and never reads the event it is handed, so a run started by the
// scheduler reaches the same surfaces a clicked one does.
function startWorkflowRun(workflowId, opts = {}) {
  const already = [...activeRuns.values()].find((r) => r.status === 'running');
  if (already) {
    return { ok: false, error: 'a workflow is already running', runId: already.id, workflowId: already.workflowId };
  }
  const raw = loadWorkflows().find((w) => w.id === workflowId);
  if (!raw) return { ok: false, error: 'workflow not found' };
  const workflow = migrateWorkflow(raw);
  if (!workflow.graph || !workflow.graph.nodes || !workflow.graph.nodes.length) {
    return { ok: false, error: 'workflow has no steps' };
  }

  // The gate runs against the directory as it is right now rather than as it was
  // at install time, and the probes are three syscalls.
  const sidecar = sidecarFor(workflowId);
  const requested = (opts && typeof opts.cwd === 'string' && opts.cwd) ? opts.cwd : null;
  const boundCwd = requested || (sidecar && sidecar.boundCwd) || null;
  const resolvedCwd = boundCwd ? path.resolve(boundCwd) : null;
  const gate = WorkflowInstall.runGateDecision(Object.assign(
    {
      sidecar,
      cwd: resolvedCwd,
      // The record's own account of where it came from, and whether the store
      // that would hold its consent row could be read. Together these separate
      // "locally authored" from "imported, and the row is missing".
      recordOrigin: workflow.origin === 'imported' ? 'imported' : 'local',
      storeUnreadable: loadSidecarStore().unreadable === true,
    },
    wfxDirFacts(resolvedCwd),
  ));
  if (!gate.ok) {
    return { ok: false, error: gate.message, code: gate.code, message: gate.message, detail: gate.detail, workflowId };
  }

  const taskRoutes = resolveWorkflowRoutes({ config: taskRoutingSnapshot(), nodes: sanitizeGraph(workflow.graph).nodes, available: installedTaskVendors() });
  if (!taskRoutes.ok) return taskRoutes;
  const runId = `run-${Date.now()}`;
  const runState = {
    id: runId,
    workflowId,
    taskRoutes: taskRoutes.routes,
    status: 'running',
    stepStates: {},   // keyed by node id; branching means the path is dynamic
    currentChild: null,
    children: new Set(),   // every concurrently-running step, so Stop kills them all
    startedAt: new Date().toISOString(),
    // null for a locally authored workflow, which is what keeps wfRunStep's
    // own fallback chain in play for everything with no bound directory.
    cwd: gate.cwd,
    // Whether the instructions this run executes were written by somebody else.
    // Read once here, where the sidecar is already in hand for the consent gate,
    // rather than per step: the answer holds for the whole run. Either source is
    // enough, so a duplicate of an imported workflow keeps the same answer.
    untrusted: workflow.origin === 'imported' || !!(sidecar && sidecar.origin === 'imported'),
  };
  activeRuns.set(runId, runState);
  executeWorkflow(null, workflow, runState);
  return { ok: true, runId, cwd: gate.cwd };
}

ipcMain.handle('workflows:run', async (_e, workflowId, opts = {}) => {
  if (!(await installFoundation.confirmUse(`workflow:${workflowId}`))) return { ok: false, cancelled: true };
  return startWorkflowRun(workflowId, opts);
});

// Returns a context block to inject at session start for ai-suggested workflows.
// The AI reads this and knows when to suggest running a workflow.
ipcMain.handle('workflows:getSessionContext', () => {
  const suggested = loadWorkflows().map(migrateWorkflow).filter((w) => w.trigger === 'ai-suggested');
  if (!suggested.length) return null;
  const lines = suggested.map((w) => {
    const steps = graphToOrderedSteps(w.graph);
    const stepSummary = steps.map((s, i) => `  Step ${i + 1}: ${s.name}`).join('\n');
    return `- "${w.name}": ${w.description || steps.map((s) => s.name).join(' -> ')}\n${stepSummary}`;
  }).join('\n');
  return `[Husk Workflows available - suggest running when relevant]\n${lines}\nTo suggest: mention the workflow by name and tell the user to click Run in the Workflows tab.`;
});

ipcMain.handle('workflows:stop', (_e, runId) => {
  const run = activeRuns.get(runId);
  if (!run) return { ok: false, error: 'run not found' };
  run.status = 'stopped';
  for (const c of (run.children || [])) { try { c.kill('SIGTERM'); } catch (_) {} }
  return { ok: true };
});

// The scrollback for one node. Opening a node's terminal replays this before it
// starts following the live stream, so a node opened late still shows what it
// did, and closing the terminal loses nothing.
ipcMain.handle('workflows:nodeLog', (_e, payload) => {
  const { runId, nodeId } = payload || {};
  const run = activeRuns.get(runId) || finishedRuns.get(runId);
  if (!run) {
    const stored = loadWorkflowRuns().find((r) => r.id === runId);
    const step = stored && (stored.steps || []).find((st) => st.nodeId === nodeId);
    if (!step) return { ok: false, error: 'run not found' };
    return {
      ok: true,
      entries: step.entries || [],
      dropped: step.truncated ? 1 : 0,
      status: step.status,
      output: '',
      running: false,
    };
  }
  const log = (run.logs && run.logs.get(nodeId)) || { entries: [], dropped: 0 };
  const state = run.stepStates[nodeId] || { status: 'pending' };
  return {
    ok: true,
    entries: log.entries,
    dropped: log.dropped,
    status: state.status,
    output: state.output || '',
    running: run.currentNodeId === nodeId,
  };
});

// Re-attach to a run already in flight, since the renderer can be reloaded, or
// the user can navigate away and back, while the agent keeps working in the main
// process.
ipcMain.handle('workflows:runs', () => ({ ok: true, runs: loadWorkflowRuns() }));

ipcMain.handle('workflows:activeRun', () => {
  const run = [...activeRuns.values()].find((r) => r.status === 'running');
  if (!run) return { ok: true, run: null };
  return {
    ok: true,
    run: {
      id: run.id,
      workflowId: run.workflowId,
      status: run.status,
      startedAt: run.startedAt,
      currentNodeId: run.currentNodeId || null,
      stepStates: Object.fromEntries(
        Object.entries(run.stepStates).map(([id, s]) => [id, { status: s.status }]),
      ),
      edgesTaken: run.edgesTaken || [],
      startedNodes: run.startedNodes || [],
    },
  };
});

// ─── Portable workflows ───────────────────────────────────────────────────────
//
// A workflow becomes one .husk.json you can commit, and someone else's file
// shows you exactly what it will run on your machine before you press Run.
// This section owns the four things that need the main process: writing a file
// out, reading a file in, checking what that file needs against this machine,
// and gating a run.
//
// Everything inside the file, including its own graphHash and receipts, was
// written elsewhere. Every check lives in src/lib/workflow-artifact.js where it
// is unit tested against deliberately awkward fixtures, and nothing here
// re-implements one: this file supplies the syscalls those checks are about and
// hands the results to pure functions.
//
// Two rules the handlers below keep.
//
// No value from a manifest reaches mcp:add, mcp:addMany or mcp:parseSnippet on
// any code path. requires.mcpServers carries a name, an optional fingerprint and
// a boolean and nothing else. The preflight's fix affordance is a label the
// renderer turns into a click that opens the empty MCP form.
//
// Every read of a cloned tree is confined, and every path component of it is
// lstat-ed.

const WorkflowArtifact = require('./lib/workflow-artifact');
const WorkflowReceipt = require('./lib/workflow-receipt');
const WorkflowInstall = require('./lib/workflow-install');
const WorkflowRegistry = require('./lib/workflow-registry');

// One row per workflow that came from a file, keyed on the local workflow id.
// Deliberately a separate file from workflows.json: see createWorkflowRecord
// above for why the record's field whitelist must never widen to hold this.
const WORKFLOW_ARTIFACTS_PATH = path.join(CONFIG_DIR, 'workflow-artifacts.json');

// Bounds on walking a cloned repository, in three directions at once: how deep
// the walk goes, how many entries it looks at in total, and how many candidates
// it collects.
const WFX_SCAN_DEPTH = 3;
const WFX_SCAN_ENTRIES = 4000;
const WFX_MAX_CANDIDATES = 32;
const WFX_SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'vendor', 'target']);

function loadSidecarStore() {
  try {
    if (!fs.existsSync(WORKFLOW_ARTIFACTS_PATH)) return WorkflowInstall.normalizeStore(null);
    return WorkflowInstall.normalizeStore(JSON.parse(fs.readFileSync(WORKFLOW_ARTIFACTS_PATH, 'utf8')));
  } catch (_) {
    // An unreadable store is not the same answer as a readable empty one, so it
    // says which it is. It degrades to empty rather than throwing, since taking
    // the workflows page down over this one file is its own kind of outage, and
    // the run gate treats a record that calls itself imported with no readable
    // row as a refusal.
    const empty = WorkflowInstall.normalizeStore(null);
    empty.unreadable = true;
    return empty;
  }
}

function saveSidecarStore(store) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    writeJsonAtomic(WORKFLOW_ARTIFACTS_PATH, WorkflowInstall.normalizeStore(store));
    return true;
  } catch (_) { return false; }
}

function sidecarFor(workflowId) {
  if (typeof workflowId !== 'string' || !workflowId) return null;
  const store = loadSidecarStore();
  return Object.prototype.hasOwnProperty.call(store.rows, workflowId) ? store.rows[workflowId] : null;
}

// Returns the row on success and null when it did not reach disk, so a caller
// can tell a recorded install from one whose row failed to persist.
function writeSidecar(row) {
  if (!row || !row.workflowId) return null;
  const store = loadSidecarStore();
  store.rows[row.workflowId] = row;
  return saveSidecarStore(store) ? row : null;
}

// Called after any workflow disappears, so a row never outlives the workflow it
// describes. Duplicating is handled by workflows:duplicate, which copies the row
// and clears its consent.
function pruneSidecarStore() {
  try {
    const live = loadWorkflows().map((w) => w && w.id).filter((id) => typeof id === 'string');
    const pruned = WorkflowInstall.pruneStore(loadSidecarStore(), live);
    if (pruned.removed > 0) saveSidecarStore(pruned.store);
    return pruned.removed;
  } catch (_) { return 0; }
}

// ─── machine facts ───────────────────────────────────────────────────────────

// The three directory probes the preflight rows and the run gate both read.
// Kept together so the sheet and the gate always agree about a path.
function wfxDirFacts(cwd) {
  const facts = { cwdIsDir: false, cwdIsHome: false, cwdInWorkTree: false };
  if (typeof cwd !== 'string' || !cwd) return facts;
  const abs = path.resolve(cwd);
  facts.cwdIsHome = abs === path.resolve(HOME);
  try { facts.cwdIsDir = fs.statSync(abs).isDirectory(); } catch (_) { facts.cwdIsDir = false; }
  if (facts.cwdIsDir) facts.cwdInWorkTree = wfxInWorkTree(abs);
  return facts;
}

function wfxInWorkTree(abs) {
  try {
    const out = execFileSync('git', ['-C', abs, 'rev-parse', '--is-inside-work-tree'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim() === 'true';
  } catch (_) { return false; }
}

// The top of the work tree the directory sits in, for the export dialog's
// default path. A bare repository or a detached directory has none, and the
// caller falls back rather than inventing one.
function wfxGitRoot(abs) {
  try {
    const out = execFileSync('git', ['-C', abs, 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    const root = out.trim();
    return root ? root : null;
  } catch (_) { return null; }
}

// The MCP servers configured here, reduced to the two fields a comparison is
// allowed to see. env is dropped before the fingerprint is taken and never
// leaves this function, and a fingerprint over it would mismatch for everyone
// anyway, since two people never share an API key.
function wfxLocalMcpServers() {
  try {
    const r = SharedMcp.list(activeAgentCommand(), { sync: false });
    const servers = (r && Array.isArray(r.servers)) ? r.servers : [];
    return servers
      .filter((s) => s && s.enabled !== false)
      .map((s) => ({ name: String(s.id || ''), fingerprint: WorkflowInstall.mcpFingerprint(s) }));
  } catch (_) { return []; }
}

// The skills installed here, fingerprinted by the bytes of their markdown. A
// disabled skill is left out rather than reported as present-but-off: from the
// workflow's point of view a skill the agent will not load is not there.
//
// Both the directory name and the display name are offered, since a manifest is
// author-declared prose and the format does not say which one the author wrote.
function wfxLocalSkills() {
  const out = [];
  const seen = new Set();
  const push = (id, fingerprint) => {
    if (typeof id !== 'string' || !id || seen.has(id)) return;
    seen.add(id);
    out.push({ id, fingerprint });
  };
  try {
    const items = [...listClaudeSkills(), ...listHuskPrompts()];
    for (const it of items) {
      if (!it || it.disabled) continue;
      let fingerprint = null;
      try { fingerprint = WorkflowInstall.skillFingerprint(fs.readFileSync(it.mdPath)); } catch (_) {}
      push(it.id, fingerprint);
      push(it.name, fingerprint);
    }
  } catch (_) {}
  return out;
}

// Marker file existence in the bound directory. The names come out of a file, so
// each one is resolved through resolveInside rather than path.join.
function wfxMarkerFiles(cwd, markers) {
  const found = {};
  if (typeof cwd !== 'string' || !cwd) return found;
  for (const marker of (Array.isArray(markers) ? markers : [])) {
    if (typeof marker !== 'string' || !marker) continue;
    try { found[marker] = fs.existsSync(resolveInside(cwd, marker)); }
    catch (_) { found[marker] = false; }
  }
  return found;
}

// ─── confined reads of a cloned tree ─────────────────────────────────────────

// A path is safe to read out of a clone when it resolves inside the clone and no
// component of it, from the root down to the leaf, is a symlink, so every
// component is walked rather than only the file itself.
function wfxResolveConfined(root, rel) {
  const abs = resolveInside(root, rel);
  const rootAbs = path.resolve(root);
  const parts = path.relative(rootAbs, abs).split(path.sep).filter(Boolean);
  let walk = rootAbs;
  for (const part of parts) {
    walk = path.join(walk, part);
    const st = fs.lstatSync(walk);
    if (st.isSymbolicLink()) throw new Error('refusing to follow a symlink inside the cloned repository');
  }
  return abs;
}

// Find the .husk.json files in a cloned tree, bounded in depth, in total entries
// looked at, and in candidates collected. Symlinked entries are skipped rather
// than followed, so the walk stays inside the tree and always terminates.
function wfxFindArtifacts(root) {
  const rootAbs = path.resolve(root);
  const found = [];
  let seen = 0;
  const walk = (dir, rel, depth) => {
    if (depth > WFX_SCAN_DEPTH || found.length >= WFX_MAX_CANDIDATES || seen >= WFX_SCAN_ENTRIES) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (found.length >= WFX_MAX_CANDIDATES || seen >= WFX_SCAN_ENTRIES) return;
      seen += 1;
      if (entry.isSymbolicLink()) continue;
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (WFX_SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), entryRel, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.husk.json')) continue;
      found.push({ relPath: entryRel, depth });
    }
  };
  walk(rootAbs, '', 0);
  // Shallowest first, then alphabetical, so the choice is deterministic across
  // machines and the surface can name the file it read.
  found.sort((a, b) => (a.depth - b.depth) || a.relPath.localeCompare(b.relPath));
  const preferred = found.find((f) => f.relPath === 'workflow.husk.json');
  if (preferred) {
    found.splice(found.indexOf(preferred), 1);
    found.unshift(preferred);
  }
  return found;
}

function wfxRefuse(code, message, detail, stage) {
  return {
    ok: false,
    stage: stage || 'source',
    code,
    message: String(message),
    detail: (detail === undefined || detail === null) ? null : String(detail).slice(0, 512),
  };
}

// The file is opened once and its kind, size and bytes all come from that one
// descriptor: an oversized file is refused by asking the filesystem how big it
// is rather than by reading it. parseArtifact repeats the size test on the
// string it gets, which covers the drag-drop path where there is no file to open.
function wfxReadArtifactAt(absPath) {
  let fd;
  // O_NONBLOCK keeps a fifo from parking the open until someone writes to it.
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0)); } catch (err) {
    return wfxRefuse('unreadable', 'that file could not be opened', err && err.message);
  }
  let bytes;
  let size = 0;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return wfxRefuse('not-a-file', 'that path is not a file', absPath);
    size = st.size;
    if (size > WorkflowArtifact.MAX_ARTIFACT_BYTES) {
      return wfxRefuse('too-large',
        `that file is ${size} bytes and a Husk workflow may be ${WorkflowArtifact.MAX_ARTIFACT_BYTES}`,
        `${size} bytes`);
    }
    bytes = fs.readFileSync(fd);
  } catch (err) {
    return wfxRefuse('unreadable', 'that file could not be read', err && err.message);
  } finally { fs.closeSync(fd); }
  // The validator's answer travels back exactly as it came, refusal code and
  // all, since a surface keys its title and its recovery advice off that code.
  const result = WorkflowArtifact.parseArtifact(bytes);
  if (!result.ok) return Object.assign({ stage: 'validate' }, result);
  // chainCheck is this machine's finding rather than a field of the file, and it
  // rides beside the artifact so the sheet gets both in one round trip.
  return { ok: true, artifact: result.artifact, warnings: result.warnings, chainCheck: result.chainCheck, bytes: size };
}

// ─── IPC: read an artifact ───────────────────────────────────────────────────

// payload: { source: 'repo' | 'file', url?, path? }
//
// The repo path reuses cloneRepo, the app's one network primitive here: git
// clone and nothing else. Every read below goes through wfxResolveConfined.
ipcMain.handle('workflows:artifactRead', async (_e, payload = {}) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const source = (p.source === 'file' || p.source === 'registry') ? p.source : 'repo';

  // A file a catalog named. The catalog decided which URL; everything after the
  // bytes arrive is the path a file off disk takes, through the same validator
  // and out to the same sheet. A registry buys the reader the URL and nothing
  // else, which is why this arm ends in parseArtifact like the other two.
  if (source === 'registry') {
    const registry = WorkflowRegistry.normalizeRegistryUrl(p.registryUrl);
    if (!registry.ok) return Object.assign({ stage: 'source' }, registry);
    const where = WorkflowRegistry.resolveArtifactUrl(p.entry, registry.url);
    if (!where.ok) return Object.assign({ stage: 'source' }, where);

    const got = await registryFetch(where.url, WorkflowArtifact.MAX_ARTIFACT_BYTES);
    if (!got.ok) return Object.assign({ stage: 'source' }, got);

    // Whether the bytes are the bytes the catalog named, settled before they
    // are read as a workflow: a file that is not the listed one is refused
    // without ever being parsed.
    const digest = WorkflowRegistry.checkArtifactBytes(got.bytes, p.entry);
    if (!digest.ok) return Object.assign({ stage: 'source' }, digest);

    const result = WorkflowArtifact.parseArtifact(got.bytes);
    if (!result.ok) return Object.assign({ stage: 'validate' }, result);
    return {
      ok: true,
      artifact: result.artifact,
      warnings: result.warnings,
      chainCheck: result.chainCheck,
      bytes: got.bytes.length,
      source: {
        kind: 'registry',
        path: null,
        relPath: null,
        root: null,
        url: where.url,
        registryUrl: registry.url,
        // Whether the catalog stated a digest at all. The check above already
        // refused a stated one that did not match, so this is the only
        // remaining distinction: attested, or listed without one.
        attested: digest.attested,
        digest: digest.digest,
        candidates: [],
      },
    };
  }

  if (source === 'file') {
    const raw = typeof p.path === 'string' ? p.path.trim() : '';
    if (!raw) return wfxRefuse('no-path', 'pick a .husk.json file to read', null);
    const abs = path.resolve(raw.startsWith('~/') ? path.join(HOME, raw.slice(2)) : raw);
    const read = wfxReadArtifactAt(abs);
    if (!read.ok) return read;
    return {
      ok: true,
      artifact: read.artifact,
      warnings: read.warnings,
      chainCheck: read.chainCheck,
      bytes: read.bytes,
      source: { kind: 'file', path: abs, relPath: path.basename(abs), root: null, url: null, candidates: [] },
    };
  }

  const url = typeof p.url === 'string' ? p.url.trim() : '';
  if (!url) return wfxRefuse('no-url', 'paste the https URL of a repository', null);
  const cloned = await cloneRepo(url, 'agent-repos');
  if (!cloned.ok) return wfxRefuse('clone-failed', cloned.error || 'that repository could not be cloned', url);

  const candidates = wfxFindArtifacts(cloned.root);
  if (!candidates.length) {
    return wfxRefuse('no-artifact-found',
      'that repository has no .husk.json in it',
      'Husk looks three directories deep for a file whose name ends in .husk.json');
  }
  let abs;
  try { abs = wfxResolveConfined(cloned.root, candidates[0].relPath); }
  catch (err) { return wfxRefuse('unsafe-path', 'that file is a link rather than a file, so Husk will not read it', err && err.message); }

  const read = wfxReadArtifactAt(abs);
  if (!read.ok) return Object.assign(read, { relPath: candidates[0].relPath });
  return {
    ok: true,
    artifact: read.artifact,
    warnings: read.warnings,
    chainCheck: read.chainCheck,
    bytes: read.bytes,
    source: {
      kind: 'repo',
      path: abs,
      relPath: candidates[0].relPath,
      root: cloned.root,
      url,
      candidates: candidates.map((c) => c.relPath),
      // Whether these bytes came off the network just now or out of a clone that
      // could not be refreshed. The sheet says which, since a fingerprint
      // recomputed from a copy of unknown age is a fact about the copy.
      stale: cloned.stale === true,
      staleReason: cloned.stale === true ? (cloned.staleReason || null) : null,
      fetchedAt: cloned.stale === true ? (cloned.fetchedAt || null) : null,
    },
  };
});

// The file picker for the install sheet's second source. Filtered to json,
// because a native filter cannot express the double extension .husk.json.
ipcMain.handle('workflows:pickArtifactFile', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a workflow file',
    properties: ['openFile'],
    filters: [{ name: 'Husk workflow', extensions: ['json'] }],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});

// ─── IPC: preflight ──────────────────────────────────────────────────────────

// payload: { artifact?, workflowId?, cwd? }
//
// The artifact is revalidated even though it just came back from
// workflows:artifactRead, since it crossed into the renderer and back.
// Revalidation is microseconds, and the projection it returns is the one every
// check below reads.
ipcMain.handle('workflows:preflight', (_e, payload = {}) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const stored = typeof p.workflowId === 'string' ? sidecarFor(p.workflowId) : null;
  const candidate = p.artifact || (stored && stored.artifact) || null;
  if (!candidate) return wfxRefuse('not-artifact', 'there is nothing to check yet', null, 'validate');

  const checked = WorkflowArtifact.validateArtifact(candidate);
  if (!checked.ok) return Object.assign({ stage: 'validate' }, checked);
  const artifact = checked.artifact;

  const cwdRaw = (typeof p.cwd === 'string' && p.cwd) ? p.cwd : (stored && stored.boundCwd) || null;
  const cwd = cwdRaw ? path.resolve(cwdRaw) : null;
  const dirFacts = wfxDirFacts(cwd);

  const agentsOnPath = {};
  for (const name of (artifact.requires.agentCommands || [])) agentsOnPath[name] = isOnPath(name);

  const facts = Object.assign({
    agentsOnPath,
    mcpServers: wfxLocalMcpServers(),
    skills: wfxLocalSkills(),
    markerFiles: wfxMarkerFiles(cwd, artifact.requires.workspace.markerFiles),
    cwd,
    huskVersion: PKG.version,
  }, dirFacts);

  const result = WorkflowInstall.evaluatePreflight(artifact, facts);
  if (!result.ok) return wfxRefuse('not-artifact', result.error, null, 'validate');
  return {
    ok: true,
    checks: result.checks,
    blocking: result.blocking,
    cautions: result.cautions,
    oks: result.oks,
    // Recomputed on this pass rather than carried over from the read, for the
    // same reason the artifact itself is: a finding is worth the moment it was
    // made.
    chainCheck: checked.chainCheck,
    cwd,
    huskVersion: PKG.version,
  };
});

// ─── IPC: install ────────────────────────────────────────────────────────────

// payload: { artifact, cwd, source? }
//
// One call rather than a create followed by a sidecar write, so there is never a
// window where the workflow exists and its row does not.
registerInstallHandler('workflows:install', (_e, payload = {}) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const checked = WorkflowArtifact.validateArtifact(p.artifact);
  if (!checked.ok) return Object.assign({ stage: 'validate' }, checked);
  const artifact = checked.artifact;

  const cwd = (typeof p.cwd === 'string' && p.cwd) ? path.resolve(p.cwd) : null;
  if (!cwd) return wfxRefuse('cwd-required', 'pick the directory this workflow will run in', null, 'install');
  const dirFacts = wfxDirFacts(cwd);
  if (dirFacts.cwdIsHome) return wfxRefuse('cwd-is-home', 'Husk will not bind an imported workflow to your home directory', cwd, 'install');
  if (!dirFacts.cwdIsDir) return wfxRefuse('cwd-not-a-directory', 'that path is not a directory', cwd, 'install');
  if (artifact.requires.workspace.vcs === 'git' && !dirFacts.cwdInWorkTree) {
    return wfxRefuse('cwd-not-a-work-tree', 'this workflow declares it needs git, and that directory is not inside a work tree', cwd, 'install');
  }

  const workflow = createWorkflowRecord({
    name: artifact.name,
    description: artifact.description || '',
    // The canonical n0..nk ids and the quantised layout come straight across,
    // and sanitizeGraph runs over them inside createWorkflowRecord.
    graph: artifact.graph,
    trigger: 'manual',
    // The one call site that may say this. It is what keeps the gate honest when
    // the sidecar row is missing for any reason.
    origin: 'imported',
  });

  const row = WorkflowInstall.sidecarRow({
    workflowId: workflow.id,
    origin: 'imported',
    artifact,
    boundCwd: cwd,
    installedAt: new Date().toISOString(),
    // Installing writes a file and executes nothing, so consent is asked for at
    // the first Run and recorded here when it is given.
    consentedAt: null,
  });
  // An install whose sidecar row did not reach disk is not an install, so the
  // record is removed rather than left behind half-installed.
  if (!writeSidecar(row)) {
    try { saveWorkflows(loadWorkflows().filter((w) => w && w.id !== workflow.id)); } catch (_) {}
    return wfxRefuse('sidecar-write-failed',
      'the workflow could not be marked as imported, so nothing was installed',
      null, 'install');
  }
  return { ok: true, workflow, sidecar: row };
});

// ─── The registry: fetching a catalog somebody else publishes ────────────────
//
// workflow-registry.js holds every rule about what an index may say. This is
// the part it deliberately does not do: the syscalls. One helper makes the
// request, and it is the only place in Husk that fetches a URL a user supplied.
//
// The request is deliberately dull. https on every hop, no credentials, no
// cookie jar, no request body, a short timeout, a byte ceiling enforced while
// the body streams rather than after it, and a small cap on redirects. A URL
// that needs any more than that is not a public catalog.
//
// What it does not settle: a redirect target is not known until the hop is
// taken, so a registry chooses, within https, which hosts this machine asks
// for. Adding a registry is trusting its author with that much.

const REGISTRY_TIMEOUT_MS = 10000;
const REGISTRY_MAX_REDIRECTS = 3;
// Registries are added explicitly until a public catalog is available.
const DEFAULT_REGISTRY_URL = '';
const RETIRED_REGISTRY_URL = 'https://raw.githubusercontent.com/DorShaer/husk-workflows/main/index.json';

function registryFetch(rawUrl, maxBytes) {
  return new Promise((resolve) => {
    const https = require('https');
    let hops = 0;

    const go = (target) => {
      let url;
      try { url = new URL(target); } catch (_) {
        return resolve({ ok: false, code: 'bad-registry-url', message: 'that is not a URL', detail: null });
      }
      if (url.protocol !== 'https:') {
        return resolve({ ok: false, code: 'bad-registry-url', message: 'a registry is fetched over https only', detail: url.protocol });
      }

      const req = https.request({
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { 'User-Agent': `Husk/${app.getVersion()}`, Accept: 'application/json' },
        timeout: REGISTRY_TIMEOUT_MS,
      }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.destroy();
          if (hops >= REGISTRY_MAX_REDIRECTS) {
            return resolve({ ok: false, code: 'fetch-failed', message: 'this registry redirects too many times', detail: `${hops} hops` });
          }
          hops += 1;
          let next;
          try { next = new URL(res.headers.location, url).toString(); } catch (_) {
            return resolve({ ok: false, code: 'fetch-failed', message: 'this registry redirects somewhere that is not a URL', detail: null });
          }
          return go(next);
        }
        if (status !== 200) {
          res.destroy();
          return resolve({ ok: false, code: 'fetch-failed', message: 'the registry did not answer with a catalog', detail: `HTTP ${status}` });
        }

        // The ceiling is enforced as the body arrives: a server that keeps
        // sending is cut off rather than buffered and measured afterwards.
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            return resolve({ ok: false, code: 'too-large', message: `that response is larger than the ${maxBytes} byte limit`, detail: null });
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ ok: true, bytes: Buffer.concat(chunks), url: url.toString() }));
        res.on('error', (err) => resolve({ ok: false, code: 'fetch-failed', message: 'the response ended early', detail: err && err.message }));
      });

      req.on('timeout', () => { req.destroy(); resolve({ ok: false, code: 'fetch-failed', message: 'the registry did not answer in time', detail: `${REGISTRY_TIMEOUT_MS}ms` }); });
      req.on('error', (err) => resolve({ ok: false, code: 'fetch-failed', message: 'the registry could not be reached', detail: err && err.message }));
      req.end();
    };

    go(rawUrl);
  });
}

// The registries this machine subscribes to, newest last. The default is one of
// them rather than a special case, so removing it is an ordinary act.
function registryList() {
  const stored = Array.isArray(config.workflowRegistries) ? config.workflowRegistries : null;
  if (!stored) return [];
  const out = [];
  for (const row of stored.slice(0, 16)) {
    const url = row && typeof row.url === 'string' ? WorkflowRegistry.normalizeRegistryUrl(row.url) : null;
    if (!url || !url.ok || url.url === RETIRED_REGISTRY_URL) continue;
    if (out.some((r) => r.url === url.url)) continue;
    out.push({
      url: url.url,
      addedAt: row && typeof row.addedAt === 'string' ? row.addedAt : null,
      builtin: url.url === DEFAULT_REGISTRY_URL,
    });
  }
  return out;
}

ipcMain.handle('registry:list', () => ({ ok: true, registries: registryList(), defaultUrl: DEFAULT_REGISTRY_URL }));

ipcMain.handle('registry:add', (_e, payload = {}) => {
  const checked = WorkflowRegistry.normalizeRegistryUrl(payload && payload.url);
  if (!checked.ok) return checked;
  const current = registryList();
  if (current.some((r) => r.url === checked.url)) {
    return { ok: true, registries: current, alreadyAdded: true };
  }
  const next = [...current, { url: checked.url, addedAt: new Date().toISOString() }];
  config = { ...config, workflowRegistries: next.map((r) => ({ url: r.url, addedAt: r.addedAt })) };
  if (!saveConfig(config)) return { ok: false, code: 'save-failed', message: 'the registry could not be saved', detail: null };
  return { ok: true, registries: registryList() };
});

ipcMain.handle('registry:remove', (_e, payload = {}) => {
  const url = payload && typeof payload.url === 'string' ? payload.url : '';
  const next = registryList().filter((r) => r.url !== url);
  config = { ...config, workflowRegistries: next.map((r) => ({ url: r.url, addedAt: r.addedAt })) };
  if (!saveConfig(config)) return { ok: false, code: 'save-failed', message: 'the change could not be saved', detail: null };
  return { ok: true, registries: registryList() };
});

// Fetches one catalog and reads it. The renderer never sees the bytes: it gets
// the validated index or a refusal, so no unparsed registry text is anywhere a
// DOM builder could reach it.
ipcMain.handle('registry:fetch', async (_e, payload = {}) => {
  const checked = WorkflowRegistry.normalizeRegistryUrl(payload && payload.url);
  if (!checked.ok) return checked;
  const got = await registryFetch(checked.url, WorkflowRegistry.MAX_INDEX_BYTES);
  if (!got.ok) return got;
  // The index records the URL that was asked for, not the one a redirect
  // landed on: an entry's artifact is resolved against the host the user
  // subscribed to.
  return WorkflowRegistry.parseIndex(got.bytes, { url: checked.url });
});

// Reading one workflow file a catalog names is not a channel of its own: it is
// workflows:artifactRead with source 'registry', so the install sheet behind it
// is the one that already exists.

// ─── Schedules ───────────────────────────────────────────────────────────────
//
// schedule.js owns when a schedule is owed a run. This owns the timer, the
// store, and what starting one means.
//
// The tick is a minute, and a schedule that came due while Husk was closed
// fires once rather than once per window it missed: a laptop that slept over a
// weekend must not wake up and start sixty runs.
//
// A schedule never starts a second copy of itself. If the thing it names is
// already running, the tick passes and the next one tries again, because two
// agents in one working directory is a merge conflict rather than throughput.

const Schedule = require('./lib/schedule');

const SCHEDULE_TICK_MS = 60000;
const MAX_SCHEDULES = 50;

function loadSchedules() {
  const stored = Array.isArray(config.schedules) ? config.schedules : [];
  const out = [];
  for (const raw of stored.slice(0, MAX_SCHEDULES)) {
    const checked = Schedule.validateSchedule(raw);
    if (checked.ok) out.push(checked.schedule);
  }
  return out;
}

function saveSchedules(list) {
  config = { ...config, schedules: list };
  return saveConfig(config);
}

function mintScheduleId(list) {
  const taken = new Set(list.map((s) => s && s.id));
  for (let i = 1; i <= MAX_SCHEDULES + 1; i += 1) {
    const id = `sch-${i}`;
    if (!taken.has(id)) return id;
  }
  return `sch-${Date.now()}`;
}

// Everything a row needs, with the next fire time computed here so the page
// never has to re-derive it and the two cannot disagree.
function scheduleRows() {
  const now = Date.now();
  const workflows = new Set(loadWorkflows().map((w) => w.id));
  return loadSchedules().map((s) => ({
    ...s,
    broken: s.target === 'workflow' && !workflows.has(s.targetId),
    nextRunAt: s.target === 'workflow' && !workflows.has(s.targetId) ? null : Schedule.nextRunAt(s, now),
    describe: Schedule.describe(s),
  }));
}

// Starts what one schedule names. Returns why it did not, so the tick can
// record a reason rather than silently skipping.
async function runSchedule(s) {
  if (s.target === 'workflow') {
    if (!s.targetId) return { ok: false, error: 'this schedule names no workflow' };
    const already = [...activeRuns.values()].some((r) => r.status === 'running' && r.workflowId === s.targetId);
    if (already) return { ok: false, error: 'that workflow is already running' };
    if (!(await installFoundation.allowUnattended(`workflow:${s.targetId}`))) {
      return { ok: false, error: 'Husk\'s security scanner flagged this workflow. Run it once by hand to decide.' };
    }
    try {
      return startWorkflowRun(s.targetId, { cwd: s.cwd || undefined });
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'the workflow could not be started' };
    }
  }
  return { ok: false, error: 'only workflows can be scheduled yet' };
}

let scheduleTimer = null;
async function scheduleTick() {
  const list = loadSchedules();
  if (!list.length) return;
  const due = Schedule.dueSchedules(list, Date.now());
  if (!due.length) return;

  // The stamp is written whether the start succeeded or not. A schedule whose
  // target is missing would otherwise be retried every tick forever.
  const stamped = new Set();
  for (const s of due) {
    const res = await runSchedule(s);
    stamped.add(s.id);
    if (!res || !res.ok) {
      log.warn(`[schedule] ${s.name}: ${(res && res.error) || 'did not start'}`);
    }
  }
  const now = new Date().toISOString();
  saveSchedules(loadSchedules().map((s) => (stamped.has(s.id) ? { ...s, lastRunAt: now } : s)));
}

function startScheduler() {
  if (scheduleTimer) return;
  scheduleTimer = setInterval(() => { scheduleTick().catch(() => {}); }, SCHEDULE_TICK_MS);
  // Unref so a pending tick never holds the process open at quit.
  if (typeof scheduleTimer.unref === 'function') scheduleTimer.unref();
}

function stopScheduler() {
  if (!scheduleTimer) return;
  clearInterval(scheduleTimer);
  scheduleTimer = null;
}

ipcMain.handle('schedules:list', () => ({ ok: true, schedules: scheduleRows() }));

ipcMain.handle('schedules:save', (_e, payload = {}) => {
  const checked = Schedule.validateSchedule(payload && payload.schedule);
  if (!checked.ok) return checked;
  const list = loadSchedules();
  const wanted = checked.schedule;
  const at = list.findIndex((s) => s.id && s.id === wanted.id);
  if (at === -1) {
    if (list.length >= MAX_SCHEDULES) {
      return { ok: false, code: 'too-many', message: `a machine may hold ${MAX_SCHEDULES} schedules` };
    }
    list.push({ ...wanted, id: mintScheduleId(list) });
  } else {
    // The stamp belongs to the run history, not to the edit, so it survives.
    list[at] = { ...wanted, id: list[at].id, lastRunAt: list[at].lastRunAt || '' };
  }
  if (!saveSchedules(list)) return { ok: false, code: 'save-failed', message: 'the schedule could not be saved' };
  return { ok: true, schedules: scheduleRows() };
});

ipcMain.handle('schedules:remove', (_e, payload = {}) => {
  const id = String((payload && payload.id) || '');
  if (!saveSchedules(loadSchedules().filter((s) => s.id !== id))) {
    return { ok: false, code: 'save-failed', message: 'the change could not be saved' };
  }
  return { ok: true, schedules: scheduleRows() };
});

// Starting one by hand does not move its clock: a schedule is a promise about
// when it runs on its own, and pressing Run is not one of those times.
ipcMain.handle('schedules:runNow', async (_e, payload = {}) => {
  const id = String((payload && payload.id) || '');
  const s = loadSchedules().find((x) => x.id === id);
  if (!s) return { ok: false, code: 'not-found', message: 'that schedule is gone' };
  const res = await runSchedule(s);
  return res && res.ok ? { ok: true } : { ok: false, code: 'run-failed', message: (res && res.error) || 'it could not be started' };
});

// ─── GitHub, through the gh CLI ──────────────────────────────────────────────
//
// gh-cli.js holds every rule about what to ask and how to read the answer. This
// is the part it deliberately does not do: the spawn.
//
// Husk stores no GitHub credential. gh is already logged in as whoever logged
// it in, and Husk borrows that for the length of one command. There is nothing
// here to leak and nothing to revoke but `gh auth logout`.
//
// The spawn takes an argv array and no shell, so a branch, a title or a search
// term is one argument however it is spelled. gh is resolved to an absolute
// path first, because a GUI-launched Husk inherits a shorter PATH than a
// terminal does and would otherwise report gh as missing on a machine that has
// it.

const GhCli = require('./lib/gh-cli');

const GH_TIMEOUT_MS = 20000;
// A repository with hundreds of open pull requests answers in megabytes. The
// list surface shows a page, so anything past this is a gh that ignored the
// limit rather than an answer worth buffering.
const GH_MAX_STDOUT = 8 * 1024 * 1024;

// Resolved once per run and remembered, since the answer only changes when the
// user installs gh, and a login-shell probe per keystroke would be absurd.
let ghExePath;
function resolveGh() {
  if (ghExePath === undefined) {
    const found = resolveAgentExe('gh', process.env.PATH || '');
    ghExePath = (found && found !== 'gh') ? found : null;
  }
  return ghExePath;
}

function runGh(cwd, args) {
  return new Promise((resolve) => {
    const exe = resolveGh();
    if (!exe) {
      return resolve({
        ok: false,
        code: 'gh-missing',
        message: GhCli.FAILURE_COPY['gh-missing'],
        detail: 'Husk looked on your PATH and through a login shell.',
      });
    }

    let child;
    try {
      child = spawn(exe, args, {
        cwd: cwd || undefined,
        // No shell: every element of args stays one argument.
        shell: false,
        timeout: GH_TIMEOUT_MS,
        env: { ...process.env, GH_PAGER: 'cat', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      });
    } catch (err) {
      return resolve({ ok: false, code: 'gh-failed', message: GhCli.FAILURE_COPY['gh-failed'], detail: err && err.message });
    }

    let out = '';
    let err = '';
    let capped = false;
    child.stdout.on('data', (d) => {
      if (capped) return;
      out += d.toString();
      if (out.length > GH_MAX_STDOUT) { capped = true; try { child.kill(); } catch (_) {} }
    });
    child.stderr.on('data', (d) => { if (err.length < 8192) err += d.toString(); });
    child.on('error', (e) => resolve({ ok: false, code: 'gh-failed', message: GhCli.FAILURE_COPY['gh-failed'], detail: e && e.message }));
    child.on('close', (codeNum) => {
      if (capped) {
        return resolve({ ok: false, code: 'gh-failed', message: 'that repository answered with more than Husk will read at once', detail: `${GH_MAX_STDOUT} byte limit` });
      }
      if (codeNum !== 0) return resolve(GhCli.classifyFailure(codeNum, err));
      resolve({ ok: true, stdout: out });
    });
  });
}

// The folder every call runs in. A GitHub surface follows the workspace the way
// Files does: the repository is whichever one the current folder sits in, and
// gh reads the remote from there rather than from anything Husk stores.
function ghCwd(payload) {
  const asked = payload && typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
  if (asked) return path.resolve(asked);
  const active = _projectsList().find((p) => p && p.id === config.activeProjectId);
  if (active && typeof active.path === 'string' && active.path) return path.resolve(active.path);
  return process.cwd();
}

ipcMain.handle('github:available', () => ({ ok: true, available: !!resolveGh(), path: resolveGh() || '' }));

ipcMain.handle('github:repo', async (_e, payload = {}) => {
  const res = await runGh(ghCwd(payload), GhCli.repoViewArgs());
  return res.ok ? GhCli.parseRepoView(res.stdout) : res;
});

ipcMain.handle('github:pulls', async (_e, payload = {}) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const cwd = ghCwd(p);
  const res = await runGh(cwd, GhCli.prListArgs(p));
  if (res.ok) return GhCli.parsePrList(res.stdout);

  // GitHub's GraphQL endpoint can time out when statusCheckRollup is requested
  // across a large closed/merged history. The list is still useful without
  // checks, so degrade that one expensive field rather than failing the page.
  if (res.code === 'github-unavailable' && p.includeChecks !== false) {
    const withoutChecks = await runGh(cwd, GhCli.prListArgs({ ...p, includeChecks: false }));
    if (withoutChecks.ok) {
      const parsed = GhCli.parsePrList(withoutChecks.stdout);
      if (parsed.ok) parsed.checksUnavailable = true;
      return parsed;
    }
  }
  return res;
});

ipcMain.handle('github:issues', async (_e, payload = {}) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const res = await runGh(ghCwd(p), GhCli.issueListArgs(p));
  return res.ok ? GhCli.parseIssueList(res.stdout) : res;
});

// ─── IPC: the sidecar ────────────────────────────────────────────────────────

// Every row at once, because the workflows grid paints every card in one pass
// and asking per card would be one IPC round trip per workflow on every
// repaint. The rows carry the whole artifact, which is bounded at a megabyte
// each by the reader that let them in.
//
// Each row travels with this machine's own finding about the log inside it,
// under `chainCheck`, recomputed on every read rather than stored: a tier above
// "author states" is something this machine did, just now, to the bytes in front
// of it.
ipcMain.handle('workflows:sidecars', () => {
  const rows = loadSidecarStore().rows;
  const sidecars = {};
  for (const id of Object.keys(rows)) {
    const row = rows[id];
    sidecars[id] = Object.assign({}, row, { chainCheck: wfxChainCheckFor(row && row.artifact) });
  }
  return { ok: true, sidecars };
});

// The answer for one stored artifact, in the four-field shape the surfaces
// read: { checked, valid, agrees, detail }. A workflow with no artifact, or one
// whose receipts ship no log, gets checked:false, which is the honest answer to
// "was there anything here to check" and leaves every figure author-stated.
function wfxChainCheckFor(artifact) {
  const unchecked = { checked: false, valid: null, agrees: null, detail: null };
  if (!artifact || !Array.isArray(artifact.receipts) || !artifact.receipts.length) return unchecked;
  try {
    let answer = unchecked;
    for (const receipt of artifact.receipts) {
      const check = WorkflowArtifact.checkReceiptEvidence(receipt);
      if (!check.checked) continue;
      // The first failure decides it for the file: an honest receipt beside one
      // contradicted by its own log does not earn a tier.
      if (check.valid !== true || check.agrees !== true) return check;
      answer = check;
    }
    return answer;
  } catch (_) {
    return unchecked;
  }
}

// Recording consent. The timestamp is written before the run starts rather
// than after it finishes, so a run that crashes does not ask again for
// something the user already read and agreed to.
ipcMain.handle('workflows:consent', (_e, payload = {}) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const row = sidecarFor(p.workflowId);
  if (!row) return wfxRefuse('no-sidecar', 'that workflow did not come from a file, so there is nothing to consent to', null, 'consent');
  if (row.consentedAt) return { ok: true, consentedAt: row.consentedAt, sidecar: row };
  row.consentedAt = new Date().toISOString();
  writeSidecar(row);
  return { ok: true, consentedAt: row.consentedAt, sidecar: row };
});

// Rebinding the directory. Changing it clears nothing: consent was given to a
// set of prompts, not to a folder, and the folder is named in the run header
// before the first step spawns either way.
ipcMain.handle('workflows:bindCwd', (_e, payload = {}) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const row = sidecarFor(p.workflowId);
  if (!row) return wfxRefuse('no-sidecar', 'that workflow did not come from a file', null, 'bind');
  const cwd = (typeof p.cwd === 'string' && p.cwd) ? path.resolve(p.cwd) : null;
  if (!cwd) return wfxRefuse('cwd-required', 'pick a directory', null, 'bind');
  const dirFacts = wfxDirFacts(cwd);
  if (dirFacts.cwdIsHome) return wfxRefuse('cwd-is-home', 'Husk will not bind an imported workflow to your home directory', cwd, 'bind');
  if (!dirFacts.cwdIsDir) return wfxRefuse('cwd-not-a-directory', 'that path is not a directory', cwd, 'bind');
  row.boundCwd = cwd;
  writeSidecar(row);
  return { ok: true, boundCwd: cwd, sidecar: row };
});

// ─── IPC: receipts ───────────────────────────────────────────────────────────

// The local run figures for every saved workflow, keyed on workflow id, in one
// call. Every card on the grid carries a receipts strip and the grid paints in
// one pass, so this follows workflows:sidecars rather than asking per card.
//
// The figures are aggregated against the fingerprint of the graph as it stands
// now, so editing a step drops the strip back to empty. That is the point of
// fingerprinting a run: those numbers were earned by a different program.
ipcMain.handle('workflows:receipts', () => {
  const runs = loadWorkflowRuns();
  const aggregates = {};
  for (const raw of loadWorkflows()) {
    try {
      const workflow = migrateWorkflow(raw);
      if (!workflow || typeof workflow.id !== 'string') continue;
      const fingerprint = WorkflowArtifact.graphHash(workflow.graph);
      if (!fingerprint || !fingerprint.ok) continue;
      const r = wfxReceiptsFor(workflow, fingerprint.hash, runs);
      if (r.summary && r.summary.runs > 0) aggregates[workflow.id] = r.summary;
    } catch (_) {
      // One unreadable workflow costs itself its strip and nothing else, since
      // the grid is drawn from this map.
    }
  }
  return { ok: true, aggregates };
});

// ─── IPC: export ─────────────────────────────────────────────────────────────

// The receipts a published file would carry, aggregated from local run
// history, and the same figures the card's own receipts strip reads.
//
// `receipts` is the wire form and is empty unless the aggregate is publishable.
// `summary` is the local form and is present whenever the runs could be read at
// all, which is what the strip needs: a single run is a number a reader may see
// on their own machine before it is a claim worth publishing.
//
// runs is passed in by callers that already hold the history, because
// loadWorkflowRuns parses the whole file and the workflows grid asks this
// question once per card.
//
// opts.attachLog asks for the runs' own audit rows to travel with the figures,
// which changes where the figures come from: with a log attached the receipt is
// built from the log, over exactly the runs whose rows are in it, so the reader
// recomputes the same numbers they were sent.
function wfxReceiptsFor(workflow, graphHash, runs, opts) {
  const attachLog = !!(opts && opts.attachLog);
  const agg = WorkflowReceipt.aggregateRuns(Array.isArray(runs) ? runs : loadWorkflowRuns(), {
    workflowId: workflow.id,
    graphHash,
    historyMax: WF_RUNS_MAX,
    stepTimeoutMs: WF_STEP_TIMEOUT_MS,
  });
  if (!agg.ok) return { receipts: [], summary: null, reason: agg.error };
  const a = agg.aggregate;
  const summary = {
    runs: a.runs,
    sourceRuns: a.sourceRuns,
    excluded: a.excluded,
    runsWindowed: a.runsWindowed,
    outcomes: a.outcomes,
    outcomeBasis: a.outcomeBasis,
    medianDurationMs: a.medianDurationMs,
    medianDurationN: a.medianDurationN,
    // Kept off the wire by aggregateRuns and carried here on purpose: two runs
    // are a range by the copy rule, and a range needs both ends.
    durationRangeMs: a.durationRangeMs,
    durationCensored: a.durationCensored,
    medianTokens: a.medianTokens,
    medianTokensN: a.medianTokensN,
    precision: a.precision,
    publishable: a.publishable,
    publishBlockers: a.publishBlockers,
  };
  if (!a.publishable) {
    return {
      receipts: [],
      summary,
      // Runs are stamped with the fingerprint of the graph they executed, so an
      // unhashed row cannot be attached to this graph or any other. Saying which
      // of the two reasons applies is what the publisher can act on.
      reason: a.excluded.unhashed > 0
        ? 'some runs in your history were recorded before Husk stamped a run with the graph it executed, so they cannot be attached to this fingerprint'
        : `nothing publishable yet: ${a.publishBlockers.join(', ')}`,
    };
  }
  // The environment is taken from the runs themselves rather than from this
  // machine as it stands now: recordWorkflowRun stamps each row as it finishes,
  // so the most recent matching row describes a machine that executed this
  // fingerprint. A row without the stamp contributes nothing, and the receipt
  // ships without an environment block.
  const matching = (Array.isArray(runs) ? runs : loadWorkflowRuns()).filter((r) => r
    && r.workflowId === workflow.id
    && r.graphHash === graphHash
    && r.environment && typeof r.environment === 'object');

  // With a log attached the figures are the log's, so the aggregate above
  // becomes only the local summary the publish sheet shows. A refusal travels
  // back rather than being downgraded to a quiet evidence:"none".
  const evidence = attachLog
    ? wfxCollectEvidence(workflow, graphHash, Array.isArray(runs) ? runs : loadWorkflowRuns())
    : null;
  if (evidence && !evidence.ok) return { receipts: [], summary, reason: null, refusal: evidence.refusal };
  const figures = evidence ? evidence.figures : a;

  // With evidence attached, the machine described is one of the machines the
  // attached rows came from. The environment stays an author claim either way,
  // and the session id of a run is its run id, so the pairing costs one lookup.
  const attached = evidence ? new Set(evidence.chain.sessionIds) : null;
  const described = attached ? matching.filter((r) => attached.has(r.id)) : matching;
  const environment = described.length ? described[0].environment : null;

  // Derived from what the receipt says rather than randomly, so republishing an
  // unchanged history produces an unchanged file. A format meant to be committed
  // next to code should not churn when nothing happened.
  const receiptId = `rcp_${crypto.createHash('sha256').update([
    graphHash,
    String(figures.runs),
    (figures.window && figures.window.firstRunAt) || '',
    (figures.window && figures.window.lastRunAt) || '',
  ].join('\u0000')).digest('hex').slice(0, 16)}`;

  const receipt = {
    id: receiptId,
    graphHash,
    runs: figures.runs,
    // A log carries no view of the history it was drawn from, so this stays the
    // aggregate's answer either way: a fact about the publisher's run list
    // rather than about the rows in the envelope, and never recomputed.
    runsWindowed: a.runsWindowed || (evidence ? evidence.windowed : false),
    window: figures.window,
    outcomes: figures.outcomes,
    outcomeBasis: figures.outcomeBasis,
    medianDurationMs: figures.medianDurationMs,
    durationCensored: figures.durationCensored,
    medianTokens: figures.medianTokens,
    // No log is shipped unless the publisher asks for one, so a receipt on its
    // own is an author claim and says so through this field.
    evidence: evidence ? 'inline' : 'none',
    chain: evidence ? evidence.chain : null,
  };
  if (environment) receipt.environment = environment;

  return {
    receipts: [receipt],
    summary,
    reason: null,
    warnings: evidence ? evidence.warnings : [],
  };
}

// One run's chained log, read off disk and bounded.
//
// The session id comes out of workflow-runs.json, so it is charset-checked
// before it is joined onto a path. The size is asked of the filesystem before
// the bytes are read, as in the artifact reader.
//
// The two ways this fails are two different sentences for the publisher, so they
// come back as two different reasons: a log that is simply missing, and one
// larger than a published file may carry, whose size the publisher can be told
// next to the budget it passed.
function wfxReadRunLog(sessionId) {
  if (typeof sessionId !== 'string' || !WF_RUN_SESSION_RE.test(sessionId)) {
    return { ok: false, reason: 'unreadable', bytes: 0 };
  }
  const file = path.join(autopilotStorageRoot(), 'sessions', sessionId, 'audit.jsonl');
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'unreadable', bytes: 0 };
    if (st.size > WorkflowArtifact.MAX_CHAIN_BYTES) return { ok: false, reason: 'too-large', bytes: st.size };
    const raw = fs.readFileSync(fd, 'utf8');
    const lines = raw.split('\n').filter((l) => l.length > 0);
    if (!lines.length) return { ok: false, reason: 'unreadable', bytes: st.size };
    return { ok: true, lines, bytes: st.size };
  } catch (_) {
    return { ok: false, reason: 'unreadable', bytes: 0 };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The evidence a publish may attach: whole sessions, newest first, each one
// walked here before it is offered to anybody.
//
// Sessions go in whole or not at all. A chain is a sequence of rows that hash
// into each other, so half of one is a chain that fails on arrival and collapses
// the receipt it came with. Whole sessions also keep the arithmetic honest,
// since the receipt is then rebuilt from exactly what is in the envelope.
//
// The budget is a refusal, never a trim, because trimming breaks the chain. Over
// budget, the publisher is told both numbers and can publish the same figures
// without the log.
function wfxCollectEvidence(workflow, graphHash, runs) {
  const warnings = [];
  const rows = (Array.isArray(runs) ? runs : []).filter((r) => r
    && r.workflowId === workflow.id
    && r.graphHash === graphHash
    && typeof r.auditSessionId === 'string');
  if (!rows.length) {
    return {
      ok: false,
      refusal: wfxRefuse('evidence-unavailable',
        'none of the runs behind these figures left a log Husk can attach',
        'a run records one only under a Husk that writes them, so the next run of this workflow will have one',
        'export'),
    };
  }

  // The history arrives newest first and a chain is written oldest first, so the
  // selection is taken off the front and reversed below, leaving a reader
  // walking the rows in the order they happened.
  const selected = [];
  let broken = 0;
  let oversize = 0;
  let oversizeBytes = 0;
  for (const row of rows) {
    if (selected.length >= WorkflowArtifact.MAX_CHAIN_SESSIONS) break;
    const read = wfxReadRunLog(row.auditSessionId);
    if (!read.ok) {
      if (read.reason === 'too-large') { oversize += 1; oversizeBytes = Math.max(oversizeBytes, read.bytes); }
      broken += 1;
      continue;
    }
    const walk = WorkflowArtifact.verifyArtifactChain(read.lines, row.auditSessionId, { graphHash });
    // A local log that does not check out is dropped rather than shipped, since
    // it would fail the same walk on the reader's machine. The publisher is told
    // how many were set aside.
    if (!walk.valid) { broken += 1; continue; }
    selected.push({ sessionId: row.auditSessionId, lines: read.lines });
  }
  if (!selected.length) {
    if (oversize === broken) {
      return {
        ok: false,
        refusal: wfxRefuse('evidence-too-large',
          'the log for these runs is larger than a published file may carry, so nothing was written',
          `one run's log alone is ${oversizeBytes} bytes, against a budget of ${WorkflowArtifact.MAX_CHAIN_BYTES} for every log in the file. Publishing without the log writes the same figures as author-stated.`,
          'export'),
      };
    }
    return {
      ok: false,
      refusal: wfxRefuse('evidence-unavailable',
        'the logs behind these figures do not hold together on this machine, so there is nothing to attach',
        `${broken} log${broken === 1 ? '' : 's'} could not be read, or did not check out on this machine`,
        'export'),
    };
  }
  if (broken > 0) {
    warnings.push({
      code: 'evidence-partial',
      message: `${broken} run log${broken === 1 ? ' was' : 's were'} unreadable and left out, so these figures cover the runs whose rows are attached`,
    });
  }
  // Two different reasons a run can be missing from the figures, and they get
  // two different sentences. Above: its log could not be read. Here: the loop
  // stopped at the session cap before it looked, which is what a publisher with
  // a long history hits and what makes the receipt a claim about the recent
  // past.
  const unexamined = rows.length - (selected.length + broken);
  const windowed = selected.length < rows.length;
  if (unexamined > 0) {
    warnings.push({
      code: 'evidence-windowed',
      message: `these figures cover the ${selected.length} most recent runs, which are the ones whose logs travel with the file`,
    });
  }

  selected.reverse();
  const lines = [];
  let bytes = 0;
  for (const session of selected) {
    for (const line of session.lines) {
      lines.push(line);
      bytes += Buffer.byteLength(line, 'utf8');
    }
  }
  if (bytes > WorkflowArtifact.MAX_CHAIN_BYTES || lines.length > WorkflowArtifact.MAX_CHAIN_LINES) {
    return {
      ok: false,
      refusal: wfxRefuse('evidence-too-large',
        'the logs for these runs are larger than a published file may carry, so nothing was written',
        `${bytes} bytes across ${lines.length} rows, against a budget of ${WorkflowArtifact.MAX_CHAIN_BYTES} bytes across ${WorkflowArtifact.MAX_CHAIN_LINES}. Publishing without the log writes the same figures as author-stated.`,
        'export'),
    };
  }

  // Walked once more as the single chain the file will carry, since that is the
  // arrangement the reader walks.
  const sessionIds = selected.map((s) => s.sessionId);
  const walk = WorkflowArtifact.verifyArtifactChain(lines, sessionIds, { graphHash });
  if (!walk.valid) {
    return {
      ok: false,
      refusal: wfxRefuse('evidence-unavailable',
        'the log Husk assembled for this file does not hold together, so nothing was written',
        `${walk.reason} (${walk.predicate})`,
        'export'),
    };
  }
  const derived = WorkflowReceipt.figuresFromChain(walk.sessions);
  if (!derived.ok) {
    return {
      ok: false,
      refusal: wfxRefuse('evidence-unavailable', 'the figures for this file could not be recomputed from its own log', derived.error, 'export'),
    };
  }
  if (!derived.figures.publishable) {
    return {
      ok: false,
      refusal: wfxRefuse('evidence-unavailable',
        'the attached runs do not add up to a receipt that can be published',
        `nothing publishable yet: ${derived.figures.publishBlockers.join(', ')}`,
        'export'),
    };
  }

  return {
    ok: true,
    warnings,
    windowed,
    figures: derived.figures,
    chain: {
      sessionIds,
      head: walk.head,
      lineCount: lines.length,
      lines,
    },
  };
}

// The path a published file defaults to. A workflow bound to a work tree
// belongs in that tree, committed next to the code its prompts assume, which
// is the whole premise of the format. Anything else falls back to the
// downloads folder rather than to a repo the workflow has nothing to do with.
function wfxDefaultExportPath(workflow, sidecar) {
  const fileName = WorkflowInstall.artifactFileName(workflow && workflow.name);
  const bound = sidecar && sidecar.boundCwd ? sidecar.boundCwd : null;
  if (bound) {
    const root = wfxGitRoot(bound);
    if (root) return path.join(root, '.husk', 'workflows', fileName);
  }
  let downloads = HOME;
  try { downloads = app.getPath('downloads') || HOME; } catch (_) {}
  return path.join(downloads, fileName);
}

// A .husk.json is meant to be committed, so it is written as an ordinary repo
// file: 0644, two-space JSON, and a trailing newline. writeJsonAtomic writes
// 0600 into a 0700 directory, which is right for the config folder it was built
// for and wrong for a file everyone who checks the repo out has to read.
function wfxWriteArtifactAtomic(target, artifact) {
  const text = `${JSON.stringify(artifact, null, 2)}\n`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, target);
  return Buffer.byteLength(text, 'utf8');
}

// payload: { workflowId, targetPath?, notes?, publisher?, revision?, attachLog? }
//
// targetPath skips the dialog, which is what a republish onto an already
// chosen file wants: the second publish of the same workflow writes
// immediately and offers an Undo rather than asking the same question again.
if (require('./lib/release-scope').sharing) ipcMain.handle('workflows:export', async (_e, payload = {}) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const raw = loadWorkflows().find((w) => w.id === p.workflowId);
  if (!raw) return wfxRefuse('not-found', 'that workflow is not in your list any more', p.workflowId, 'export');
  const workflow = migrateWorkflow(raw);

  // The one refusal that names a step before the builder phrases it, because it
  // is the refusal a user can act on: a step with no agent resolves at run time
  // to whatever the reader's config says, so the receipt would describe a
  // different program.
  const unbound = ((workflow.graph && workflow.graph.nodes) || [])
    .filter((n) => n && !n.agentCommand)
    .map((n) => ({ id: n.id, name: String(n.name || 'Step').slice(0, 64) }));
  if (unbound.length) {
    return Object.assign(wfxRefuse('bad-agent',
      `the step "${unbound[0].name}" does not say which agent it runs, so a published file could not say what it does`,
      unbound.map((s) => s.name).join(', '), 'export'),
    { step: unbound[0], steps: unbound });
  }

  const sidecar = sidecarFor(p.workflowId);
  const prior = sidecar && sidecar.artifact ? sidecar.artifact : null;
  const fingerprint = WorkflowArtifact.graphHash(workflow.graph);
  const receipts = fingerprint.ok
    ? wfxReceiptsFor(workflow, fingerprint.hash, null, { attachLog: p.attachLog === true })
    : { receipts: [], summary: null, reason: fingerprint.error };
  // The toggle is answered rather than absorbed: a publisher who asked for the
  // log is told when it could not be attached.
  if (receipts.refusal) return receipts.refusal;

  const built = WorkflowArtifact.buildArtifact(workflow, {
    huskVersion: PKG.version,
    // Republishing keeps the artifact's identity and moves its revision, so a
    // reader can tell a new version of a workflow they know from a different
    // workflow that happens to share a name.
    artifactId: (typeof p.artifactId === 'string' && p.artifactId) || (prior && prior.artifactId) || undefined,
    revision: Number.isSafeInteger(p.revision) ? p.revision : ((prior && prior.revision ? prior.revision : 0) + 1),
    publisher: p.publisher === undefined ? null : p.publisher,
    notes: typeof p.notes === 'string' ? p.notes : null,
    requires: (p.requires && typeof p.requires === 'object') ? p.requires : (prior ? prior.requires : undefined),
    receipts: receipts.receipts,
  });
  if (!built.ok) return Object.assign({ stage: 'export' }, built, { step: null });

  const warnings = (built.warnings || []).slice();
  // What the evidence collector set aside on the way to this file: logs it could
  // not read, and runs whose logs did not fit in the envelope. Both are
  // statements about which runs the figures cover, so they travel with them.
  for (const w of (receipts.warnings || [])) warnings.push(w);
  if (receipts.reason) {
    warnings.push({ code: 'no-receipts', message: receipts.reason });
  }

  let target = (typeof p.targetPath === 'string' && p.targetPath) ? path.resolve(p.targetPath) : null;
  if (!target) {
    const r = await dialog.showSaveDialog(mainWindow, {
      title: 'Export workflow',
      defaultPath: wfxDefaultExportPath(workflow, sidecar),
      filters: [{ name: 'Husk workflow', extensions: ['json'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    });
    if (r.canceled || !r.filePath) return { ok: false, cancelled: true, stage: 'export', code: 'cancelled', message: 'export cancelled', detail: null };
    target = r.filePath;
  }

  let bytes;
  try { bytes = wfxWriteArtifactAtomic(target, built.artifact); }
  catch (err) { return wfxRefuse('write-failed', 'that file could not be written', err && err.message, 'export'); }

  return {
    ok: true,
    path: target,
    bytes,
    artifact: built.artifact,
    warnings,
    receiptSummary: receipts.summary,
  };
});

// ─── Workflow graph model ─────────────────────────────────────────────────────
// A workflow is a graph of step nodes connected by edges. Edges carry a
// routing condition (used by the 2b branch engine; 2a treats all as 'always').

// Per-node scrollback. A run outlives the window that started it, and a node's
// terminal can be opened long after the node finished, so the output lives here
// rather than only in the event that announced it. Bounded, because a chatty
// agent would otherwise grow it forever.
const WF_LOG_MAX_ENTRIES = 4000;
const WF_LOG_MAX_CHARS = 400000;

function wfLogFor(run, nodeId) {
  if (!run.logs) run.logs = new Map();
  let log = run.logs.get(nodeId);
  if (!log) { log = { entries: [], chars: 0, dropped: 0 }; run.logs.set(nodeId, log); }
  return log;
}

function wfRecord(run, nodeId, entry) {
  const log = wfLogFor(run, nodeId);
  run.seq = (run.seq || 0) + 1;
  entry.seq = run.seq;
  log.entries.push(entry);
  log.chars += (entry.text || '').length;
  while (log.entries.length > WF_LOG_MAX_ENTRIES || log.chars > WF_LOG_MAX_CHARS) {
    const gone = log.entries.shift();
    if (!gone) break;
    log.chars -= (gone.text || '').length;
    log.dropped += 1;
  }
}

// Broadcast, not point-to-point: the window that asked for the run is not
// necessarily the window that needs to watch it.
function wfEmit(event, channel, data) {
  const run = data && data.runId ? activeRuns.get(data.runId) : null;
  if (run) {
    if (channel === 'wf:node:activity' && data.nodeId) {
      const entry = { t: Date.now(), kind: data.kind || 'text', text: String(data.text || '') };
      wfRecord(run, data.nodeId, entry);
      data.seq = entry.seq;   // the listener dedupes against the replayed buffer
    } else if (channel === 'wf:node:start' && data.nodeId) {
      run.currentNodeId = data.nodeId;
      wfLogFor(run, data.nodeId);
      if (!run.startedNodes) run.startedNodes = [];
      run.startedNodes.push({ nodeId: data.nodeId, at: Date.now() });
    } else if (channel === 'wf:node:done' && data.nodeId) {
      if (run.currentNodeId === data.nodeId) run.currentNodeId = null;
    } else if (channel === 'wf:edge:taken') {
      if (!run.edgesTaken) run.edgesTaken = [];
      run.edgesTaken.push({ edgeId: data.edgeId, from: data.from, to: data.to });
    }
  }
  for (const win of BrowserWindow.getAllWindows()) {
    try { if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, data); } catch (_) {}
  }
}

// How many steps may run at once. Agents are heavy, so parallel branches are
// bounded rather than unleashed.
const WF_MAX_PARALLEL = 4;
const WF_STEP_TIMEOUT_MS = wfLib.STEP_TIMEOUT_DEFAULT_MS;

function wfFormatLimit(ms) {
  return ms % 60000 === 0 ? `${ms / 60000} minute${ms === 60000 ? '' : 's'}` : `${Math.round(ms / 1000)} seconds`;
}

// ─── the run log ──────────────────────────────────────────────────────────────
//
// Every workflow run writes a hash-chained audit log, the same append-only JSONL
// the autonomy supervisor writes, through the same module. There is one chain
// implementation in this app and this uses it rather than growing a second one.
//
// The log is what lets a stranger's Husk recompute a receipt's figures from rows
// it re-hashes locally, and the tier of a figure it recomputes is "matches the
// shipped log". That is the ceiling: the chain is anchored at a public genesis
// constant with no signature, so a passing chain means this JSONL is internally
// consistent and nothing more.
//
// Row 1 is the binding, immediately after row 0 opens the session, and it
// carries the graphHash the run executed. Keeping it inside the chain is the
// point: a log moved onto another workflow's receipt names the wrong
// fingerprint, and moving it costs a rehash of every row after it.
//
// A row carries a node id, a step name already in the graph beside it, a status,
// a duration and the vendor's token report. No working directory, no prompt
// text, no agent output, since these rows get committed to a public repo.
// Nothing here is large enough to spill into the blob store either, and a
// blob_ref row reads as an opaque hash (the blobs go through safeStorage and are
// bound to this machine's keychain), dropping a step out of the recomputed
// figures.
const WF_AUDIT_ROWS = {
  start: WorkflowArtifact.ROW_START,
  binding: WorkflowArtifact.ROW_BINDING,
  stepStart: 'step_start',
  stepEnd: 'step_end',
  summary: WorkflowArtifact.ROW_SUMMARY,
};

// Open the log for one run and write the two rows that open a session. Returns
// the writer, or null when anything at all went wrong.
//
// Null is a run with no receipt and nothing else: the workflow still executes,
// the history row is still written, and the publish sheet says there is no log
// to attach.
function wfOpenRunAudit(run, workflow, graph) {
  try {
    // A run id is `run-${Date.now()}`, already inside the character set audit.js
    // confines a session directory to, so the log lands beside the autopilot
    // sessions under one storage root with no id translation. The `run-` prefix
    // is what tells the two apart on disk: autopilot mints `auto-<base36>-<hex>`,
    // and the prune below only touches ours.
    const opened = Autopilot.audit.createAuditLog(autopilotStorageRoot(), run.id, {});
    if (!opened.ok) return null;
    const fingerprint = WorkflowArtifact.graphHash(workflow.graph);
    // No fingerprint, no log: a chain whose binding row cannot name the graph it
    // ran is a chain no receipt may be built on.
    if (!fingerprint.ok) return null;
    const writer = opened.writer;
    const started = writer.append({
      kind: WF_AUDIT_ROWS.start,
      payload: {
        startedAt: run.startedAt,
        steps: graph.nodes.length,
        os: process.platform,
        huskVersion: PKG.version,
      },
    });
    if (!started.ok) return null;
    const bound = writer.append({ kind: WF_AUDIT_ROWS.binding, payload: { graphHash: fingerprint.hash } });
    if (!bound.ok) return null;
    return { writer, sessionId: run.id, graphHash: fingerprint.hash };
  } catch (_) {
    return null;
  }
}

// One row, appended to a run's log if it has one. Every call site is a place
// something already happened, so a failure here is swallowed: a full disk must
// not take down a run that is otherwise working, and a log that stops mid-run
// fails the reader's terminal-row check.
function wfAudit(run, kind, payload) {
  if (!run || !run.audit) return;
  try { run.audit.writer.append({ kind, payload }); } catch (_) {}
}

// A finished step, in the shape figuresFromChain reads back. `ms` and the
// vendor's usage record are the two figures a receipt is built from, and
// timedOut is what keeps a censored median from being quoted as a median.
function wfAuditStepEnd(run, node, state) {
  const st = state || {};
  wfAudit(run, WF_AUDIT_ROWS.stepEnd, {
    nodeId: node.id,
    status: typeof st.status === 'string' ? st.status : 'failed',
    ms: Number.isFinite(st.ms) ? st.ms : 0,
    timedOut: st.timedOut === true,
    timeoutMs: Number.isFinite(st.timeoutMs) ? st.timeoutMs : null,
    usage: st.usage || null,
  });
}

// Run one step to completion: build the prompt from its incoming context, spawn
// the agent, stream its output, and resolve with the result. Pure per-step; the
// scheduler owns ordering.
async function wfRunStep(event, run, graph, byId, step, incomingCtx) {
  const stepState = run.stepStates[step.id] || (run.stepStates[step.id] = { status: 'pending', output: '' });
  stepState.status = 'running';
  stepState.startedAt = Date.now();
  wfEmit(event, 'wf:node:start', { runId: run.id, nodeId: step.id });

  const activity = (kind, text) => {
    wfEmit(event, 'wf:node:activity', { runId: run.id, nodeId: step.id, kind, text: String(text || '') });
  };

  const route = run.taskRoutes[step.id];
  const commandTokens = route.command.trim().split(/\s+/);
  const cmd = commandTokens.shift();
  const prefixArgs = commandTokens;
  step = { ...step, model: route.model };
  activity('status', route.reason);
  // Steps run the agent found on PATH, by name only. A name carrying a path
  // separator is refused here, and isAllowedAgentCommand then holds the basename
  // to the agents Husk knows how to drive (workflow-graph.js:35-41).
  if (/[\\/]/.test(cmd)) {
    activity('error', `Step "${step.name}" names an agent by path ("${cmd}"). Steps run the agent found on your PATH, by name only.`);
    stepState.status = 'failed';
    stepState.ms = Date.now() - stepState.startedAt;
    wfEmit(event, 'wf:node:done', { runId: run.id, nodeId: step.id, status: 'failed' });
    return { status: 'failed', output: '' };
  }
  if (!isAllowedAgentCommand(cmd)) {
    activity('error', `Step "${step.name}" needs one of ${Array.from(wfLib.ALLOWED_AGENT_COMMANDS).join(', ')}; got "${cmd}".`);
    stepState.status = 'failed';
    stepState.ms = Date.now() - stepState.startedAt;
    wfEmit(event, 'wf:node:done', { runId: run.id, nodeId: step.id, status: 'failed' });
    return { status: 'failed', output: '' };
  }

  let prompt = step.prompt;
  const prevOutput = incomingCtx && incomingCtx.text ? incomingCtx.text : '';
  const prevName = incomingCtx && incomingCtx.from ? incomingCtx.from : '';
  if (prevOutput) {
    if (prompt.includes('{{previousOutput}}')) {
      prompt = prompt.replace(/\{\{previousOutput\}\}/g, prevOutput);
    } else if (step.passContext !== 'none') {
      const ctx = step.passContext === 'last50'
        ? prevOutput.split('\n').slice(-50).join('\n')
        : prevOutput;
      prompt = `${prompt}\n\n[Output from ${prevName ? `step "${prevName}"` : 'the previous steps'}]\n${ctx}`;
    }
  }

  const useStreamJson = cmd === 'claude';
  let wfSystem = 'You are running as an automated workflow step. Respond with only the direct result of the task. Do not use status banners, mode headers, structured output scaffolding, or voice notification commands. Plain, direct output only.';
  if (step.branchMode === 'ai') {
    const targets = graph.edges.filter((e) => e.from === step.id).map((e) => byId.get(e.to)).filter(Boolean).map((n) => n.name);
    if (targets.length >= 2) wfSystem += wfRouteInstruction(targets);
  }

  let args;
  const modelArgs = prefixArgs;
  if (cmd === 'claude') {
    args = ['-p', prompt, '--append-system-prompt', wfSystem, '--output-format', 'stream-json', '--verbose'];
    if (modelArgs.length) args = [...args, ...modelArgs];
  } else {
    args = AgentOneShot.oneShotArgs(cmd, `${wfSystem}\n\n${prompt}`, { untrusted: run.untrusted === true, modelArgs });
  }

  let resultText = '';
  let lineBuf = '';
  let sawAnyEvent = false;
  // run.cwd is set only for a workflow that came from a file, where the
  // directory was chosen at install, stored in the sidecar, and re-probed by the
  // gate on this Run press. Everything authored here leaves run.cwd null and
  // falls through the chain below instead.
  const wfCwd = run.cwd || activePtyCwd || (config && config.treeRoot) || HOME;
  // spawnName resolves the allowlisted name to the file it refers to.
  const child = spawn(spawnName(cmd), args, { cwd: wfCwd, stdio: ['ignore', 'pipe', 'pipe'], env: buildAgentEnv(cmd) });
  run.children.add(child);
  activity('status', step.model ? `Starting ${cmd} (${step.model})...` : `Starting ${cmd}...`);

  child.stdout.on('data', (d) => {
    if (!useStreamJson) { resultText += d.toString(); activity('text', d.toString()); return; }
    lineBuf += d.toString();
    let nl;
    while ((nl = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch (_) { activity('text', line); continue; }
      sawAnyEvent = true;
      // The result event is the only place the vendor states what the step cost.
      // Kept verbatim in the vendor's own spelling; workflow-receipt.js reads
      // both the camelCase and snake_case tiers, so nothing here normalizes.
      if (ev && ev.type === 'result' && ev.usage && typeof ev.usage === 'object') {
        stepState.usage = ev.usage;
      }
      handleStreamEvent(ev, activity, (txt) => { resultText = txt; });
    }
  });
  child.stderr.on('data', (d) => { const t = d.toString().trim(); if (t) activity('error', t); });

  const limitMs = wfLib.stepTimeoutFor(step, graph);
  stepState.timeoutMs = limitMs;
  const cancelTimer = wfLib.armStepTimer(child, limitMs, () => {
    activity('error', `Step reached its ${wfFormatLimit(limitMs)} time limit, stopping the agent.`);
    // Recorded before the kill, because the close handler cannot tell a step
    // stopped by the timer from one that failed on its own, and a receipt has to
    // count its censored runs before it quotes a median.
    stepState.timedOut = true;
  });

  await new Promise((resolve) => {
    child.on('close', async (code) => {
      cancelTimer();
      run.children.delete(child);
      const ms = Date.now() - stepState.startedAt;
      const silent = resultText === '' && (code !== 0 || (useStreamJson && !sawAnyEvent));
      if (silent && !stepState.timedOut && run.status !== 'stopped') {
        const signedOut = await signedOutMessage(cmd);
        if (signedOut) activity('error', signedOut);
        else if (useStreamJson && !sawAnyEvent) activity('error', 'No output from the agent. It may need authentication or stream-json is unsupported.');
      }
      stepState.status = run.status === 'stopped' ? 'cancelled' : (code === 0 ? 'done' : 'failed');
      stepState.ms = ms;
      stepState.output = resultText;
      wfEmit(event, 'wf:node:done', { runId: run.id, nodeId: step.id, status: stepState.status, output: resultText });
      resolve();
    });
    child.on('error', (e) => {
      cancelTimer();
      run.children.delete(child);
      activity('error', e.message);
      stepState.status = 'failed';
      stepState.ms = Date.now() - stepState.startedAt;
      wfEmit(event, 'wf:node:done', { runId: run.id, nodeId: step.id, status: 'failed' });
      resolve();
    });
  });

  return { status: stepState.status, output: resultText };
}

// Which outgoing edges a finished step activates. Two plain edges from a node
// both fire (parallel fan-out); conditional edges gate a branch. An AI-routed
// node picks exactly one by its ROUTE directive.
function wfActivatedEdges(graph, node, output, byId) {
  const out = graph.edges.filter((e) => e.from === node.id);
  if (!out.length) return { taken: [], decision: null };

  // AI routing is opt-in per node. Plain edges fan out in parallel by default.
  if (node.branchMode === 'ai' && out.length >= 2) {
    const res = wfResolveNext(graph, node, output, byId);
    if (res && res.edge) return { taken: [res.edge], decision: res.decision || (byId.get(res.edge.to) || {}).name };
    return { taken: [], decision: res && res.decision === 'END' ? 'END' : null };
  }

  const conditional = out.filter((e) => e.condition && (e.condition.type === 'contains' || e.condition.type === 'regex'));
  let anyCond = false;
  const taken = [];
  for (const e of conditional) {
    if (wfEdgeMatches(e.condition, output)) { taken.push(e); anyCond = true; }
  }
  for (const e of out) {
    const t = (e.condition && e.condition.type) || 'always';
    if (t === 'always') taken.push(e);
    else if (t === 'otherwise' && !anyCond) taken.push(e);
  }
  // Dedup, preserving order.
  const seen = new Set();
  return { taken: taken.filter((e) => (seen.has(e.id) ? false : seen.add(e.id))), decision: null };
}

// Dataflow scheduler. Nodes run when all their incoming edges have resolved and
// at least one was taken; independent ready nodes run concurrently. This is what
// gives parallel branches and join steps, on top of the conditional edges above.
async function executeWorkflow(event, workflow, run) {
  // Yield so ipcMain.handle returns the runId before any event fires.
  await new Promise((resolve) => setImmediate(resolve));

  const graph = sanitizeGraph(workflow.graph);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const incoming = new Map(graph.nodes.map((n) => [n.id, []]));
  graph.edges.forEach((e) => { if (incoming.has(e.to)) incoming.get(e.to).push(e); });

  const edgeState = new Map(graph.edges.map((e) => [e.id, 'pending']));  // pending|taken|skipped
  const nodeDone = new Set();   // reached a terminal state (done|failed|skipped)
  const running = new Set();
  run.stepStates = {};
  graph.nodes.forEach((n) => { run.stepStates[n.id] = { status: 'pending', output: '' }; });

  // Opened before the first step so the binding row is written before anything
  // has run, and against the graph this scheduler is about to walk rather than
  // whatever the store says later.
  run.audit = wfOpenRunAudit(run, workflow, graph);

  let anyFailed = false;
  let resolveAll;
  const allSettled = new Promise((r) => { resolveAll = r; });

  const edgesInto = (nodeId) => incoming.get(nodeId) || [];
  const nodeReady = (n) => {
    if (nodeDone.has(n.id) || running.has(n.id)) return false;
    const inc = edgesInto(n.id);
    if (!inc.length) return true;                               // a root
    return inc.every((e) => edgeState.get(e.id) !== 'pending'); // all inputs resolved
  };

  // Context handed to a node: the outputs of its taken predecessors, joined.
  const contextFor = (n) => {
    const inc = edgesInto(n.id).filter((e) => edgeState.get(e.id) === 'taken');
    const parts = inc.map((e) => {
      const st = run.stepStates[e.from];
      const from = (byId.get(e.from) || {}).name || '';
      return st && st.output ? { from, text: st.output } : null;
    }).filter(Boolean);
    if (!parts.length) return { from: '', text: '' };
    if (parts.length === 1) return parts[0];
    return { from: '', text: parts.map((p) => `[${p.from}]\n${p.text}`).join('\n\n') };
  };

  const markSkipped = (n) => {
    if (nodeDone.has(n.id)) return;
    run.stepStates[n.id].status = 'skipped';
    nodeDone.add(n.id);
    // A skipped step is logged with the rest, so the log describes the same
    // workflow the run history row lists and a reader counting step rows counts
    // the program whose fingerprint sits in row 1.
    wfAuditStepEnd(run, n, run.stepStates[n.id]);
    wfEmit(event, 'wf:node:done', { runId: run.id, nodeId: n.id, status: 'skipped' });
    // A skipped node takes none of its outgoing edges.
    graph.edges.filter((e) => e.from === n.id).forEach((e) => { if (edgeState.get(e.id) === 'pending') edgeState.set(e.id, 'skipped'); });
  };

  const finish = () => {
    if (run.status === 'running') run.status = anyFailed ? 'failed' : 'done';
    run.finishedAt = new Date().toISOString();
    run.currentNodeId = null;
    // The terminal row, written before the history row it has to agree with. Its
    // presence is what tells a reader the log reaches its end, which genesis
    // anchoring alone cannot show since the anchor covers the head.
    wfAudit(run, WF_AUDIT_ROWS.summary, {
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      ms: run.startedAt ? (new Date(run.finishedAt) - new Date(run.startedAt)) : 0,
      steps: graph.nodes.length,
    });
    recordWorkflowRun(run, workflow);
    wfEmit(event, 'wf:run:done', { runId: run.id, status: run.status });
    activeRuns.delete(run.id);
    run.children = new Set();
    finishedRuns.set(run.id, run);
    while (finishedRuns.size > WF_FINISHED_RUNS_MAX) finishedRuns.delete(finishedRuns.keys().next().value);
    resolveAll();
  };

  const pump = () => {
    if (run.status === 'stopped') {
      // Nothing new starts once stopped; wait for in-flight steps to settle.
      if (!running.size) finish();
      return;
    }
    // Skip any ready node whose inputs all resolved but none was taken.
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const n of graph.nodes) {
        if (!nodeReady(n)) continue;
        const inc = edgesInto(n.id);
        if (inc.length && !inc.some((e) => edgeState.get(e.id) === 'taken')) {
          markSkipped(n);
          progressed = true;
        }
      }
    }
    // Launch ready nodes up to the concurrency cap.
    for (const n of graph.nodes) {
      if (running.size >= WF_MAX_PARALLEL) break;
      if (!nodeReady(n)) continue;
      startNode(n);
    }
    if (!running.size && graph.nodes.every((n) => nodeDone.has(n.id))) finish();
    else if (!running.size && !graph.nodes.some((n) => nodeReady(n))) finish(); // deadlock guard
  };

  const startNode = (n) => {
    running.add(n.id);
    const ctx = contextFor(n);
    // The step rows are written here rather than inside wfRunStep, which has
    // three exits. The scheduler has one place a step begins and two where one
    // ends, and both already read the step's own state.
    wfAudit(run, WF_AUDIT_ROWS.stepStart, {
      nodeId: n.id,
      name: n.name || '',
      agent: (run.taskRoutes && run.taskRoutes[n.id] ? run.taskRoutes[n.id].vendor : AgentOneShot.agentBaseName(n.agentCommand || 'claude')) || '',
      model: (run.taskRoutes && run.taskRoutes[n.id] ? run.taskRoutes[n.id].model : n.model) || null,
    });
    wfRunStep(event, run, graph, byId, n, ctx).then(({ status, output }) => {
      wfAuditStepEnd(run, n, run.stepStates[n.id]);
      try { wfSettleNode(n, status, output); } catch (err) {
        wfEmit(event, 'wf:node:activity', { runId: run.id, nodeId: n.id, kind: 'error', text: `scheduler error: ${err && err.message}` });
        anyFailed = true;
      }
      pump();
    }).catch((err) => {
      running.delete(n.id); nodeDone.add(n.id); anyFailed = true;
      // A step that crashed still ended, and the log says so: a step_start with
      // no step_end is a shape the reader refuses.
      wfAuditStepEnd(run, n, Object.assign({}, run.stepStates[n.id], { status: 'failed' }));
      wfEmit(event, 'wf:node:activity', { runId: run.id, nodeId: n.id, kind: 'error', text: `step crashed: ${err && err.message}` });
      pump();
    });
  };

  const wfSettleNode = (n, status, output) => {
    {
      running.delete(n.id);
      nodeDone.add(n.id);
      if (status === 'failed') {
        anyFailed = true;
        graph.edges.filter((e) => e.from === n.id).forEach((e) => edgeState.set(e.id, 'skipped'));
      } else if (status === 'done') {
        const { taken, decision } = wfActivatedEdges(graph, n, output, byId);
        const takenIds = new Set(taken.map((e) => e.id));
        if (decision && decision !== 'END') {
          wfEmit(event, 'wf:node:activity', { runId: run.id, nodeId: n.id, kind: 'status', text: `Routing decision: continue to "${decision}"` });
        } else if (decision === 'END') {
          wfEmit(event, 'wf:node:activity', { runId: run.id, nodeId: n.id, kind: 'status', text: 'Routing decision: end the workflow' });
        }
        graph.edges.filter((e) => e.from === n.id).forEach((e) => {
          if (takenIds.has(e.id)) { edgeState.set(e.id, 'taken'); wfEmit(event, 'wf:edge:taken', { runId: run.id, edgeId: e.id, from: e.from, to: e.to }); }
          else edgeState.set(e.id, 'skipped');
        });
      } else {
        graph.edges.filter((e) => e.from === n.id).forEach((e) => edgeState.set(e.id, 'skipped'));
      }
    }
  };

  pump();
  await allSettled;
}

// Translates one claude stream-json event into activity feed lines.
function handleStreamEvent(ev, activity, setResult) {
  if (!ev || !ev.type) return;
  if (ev.type === 'system' && ev.subtype === 'init') {
    activity('status', `Agent ready (model: ${ev.model || 'default'})`);
  } else if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
    for (const block of ev.message.content) {
      if (block.type === 'text' && block.text && block.text.trim()) {
        activity('text', block.text.trim());
      } else if (block.type === 'tool_use') {
        const inp = block.input || {};
        const detail = inp.command || inp.file_path || inp.pattern || inp.description || inp.url || '';
        activity('tool', detail ? `${block.name}  ${String(detail).slice(0, 140)}` : block.name);
      }
    }
  } else if (ev.type === 'result') {
    if (ev.result) setResult(String(ev.result));
    const secs = Math.round((ev.duration_ms || 0) / 1000);
    activity('status', ev.is_error ? 'Agent finished with an error' : `Completed in ${secs}s`);
  }
}

ipcMain.handle('profiles:generate', async (_e, description) => {
  if (!description || typeof description !== 'string') return { ok: false, error: 'description required' };
  const cmd = (config.agentCommand || 'claude').trim().split(/\s+/)[0];
  if (!isOnPath(cmd)) return { ok: false, error: `${cmd} is not installed` };
  const prompt = `You are configuring an AI assistant profile. Based on this description: "${description.slice(0, 500)}"

Create an agent profile. Return ONLY valid JSON, no markdown fences, no explanation, with exactly these fields:
{"name":"short name 2-4 words","description":"one sentence what this agent does","systemPrompt":"detailed system prompt 2-5 sentences starting with You are..."}`;
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const child = require('child_process').spawn(cmd, ['-p', prompt], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      if (code !== 0) { resolve({ ok: false, error: err.slice(0, 200) || `exit ${code}` }); return; }
      const match = out.match(/\{[\s\S]*\}/);
      if (!match) { resolve({ ok: false, error: 'AI did not return valid JSON' }); return; }
      try {
        const parsed = JSON.parse(match[0]);
        resolve({ ok: true, name: String(parsed.name || '').slice(0, AGENT_NAME_MAX), description: String(parsed.description || '').slice(0, AGENT_DESC_MAX), systemPrompt: String(parsed.systemPrompt || '').slice(0, AGENT_PROMPT_MAX) });
      } catch (_) { resolve({ ok: false, error: 'Could not parse AI response' }); }
    });
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
  });
});

// Per-tool directories to scan for importable agents. To add a tool, append
// a { label, dir } entry. Files in each dir are parsed by parseAgentMd.
const AGENT_SOURCES = [
  { label: 'Claude Code', dir: path.join(HOME, '.claude', 'agents') },
  { label: 'GitHub Copilot', dir: path.join(COPILOT_DIR, 'agents') },
];

// Native agents directory per CLI. Both claude and copilot load the same
// markdown agent format from these locations, so a Husk agent written into
// each installed CLI's dir is usable in whichever CLI the user runs.
const CLAUDE_AGENTS_DIR = path.join(HOME, '.claude', 'agents');
const COPILOT_AGENTS_DIR = path.join(COPILOT_DIR, 'agents');
function installedAgentDirs() {
  const out = [];
  try { if (fs.existsSync(path.join(HOME, '.claude'))) out.push(CLAUDE_AGENTS_DIR); } catch (_) {}
  try { if (fs.existsSync(COPILOT_DIR)) out.push(COPILOT_AGENTS_DIR); } catch (_) {}
  return out;
}
// Mirror every user (non-builtin) agent profile into each installed CLI's agents
// dir. The stored record is the source of truth for every tool, so the file is
// rendered from the profile and written over whatever is there, and an edited
// name, description or system prompt reaches disk. The blast radius matches
// delete: a file whose name slugs to the same basename is replaced by the record.
function syncAgentFiles() {
  try {
    const dirs = installedAgentDirs();
    if (!dirs.length) return;
    const profiles = getProfiles().filter((p) => p && !p.builtin && (p.systemPrompt || p.name));
    for (const p of profiles) {
      const fname = agentFileName(p.name);
      const content = renderAgentMd(p);
      const newBody = agentMdBody(content);
      for (const dir of dirs) {
        const target = path.join(dir, fname);
        try {
          // mkdir recursive is idempotent.
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is a fixed CLI agents dir, fname is slugified
          fs.mkdirSync(dir, { recursive: true });
          let existing = null;
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to a CLI agents dir + slugified basename
          try { existing = fs.readFileSync(target, 'utf8'); } catch (_) {}
          // A file Husk rendered is Husk's to update, so an edit reaches disk.
          // Anything else belongs to the user or to the tool that installed it,
          // and is only ever extended, never traded for a shorter body.
          if (existing && !isHuskManaged(existing) && agentMdBody(existing).length > newBody.length) continue;
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to a CLI agents dir + slugified basename
          fs.writeFileSync(target, content, { mode: 0o600 });
        } catch (_) {}
      }
    }
  } catch (_) {}
}
function removeAgentFiles(name) {
  if (!name) return;
  const fname = agentFileName(name);
  for (const dir of installedAgentDirs()) {
    const target = path.join(dir, fname);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- bounded to a CLI agents dir + slugified basename
    try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch (_) {}
  }
}

ipcMain.handle('profiles:listImportableAgents', () => {
  try {
    const existing = new Set(getProfiles().map((p) => String(p.name || '').toLowerCase()));
    const out = [];
    // Dedupe by agent name (case-insensitive). The same agent can appear as
    // more than one file in a dir (e.g. an original `Algorithm.md` plus a
    // slug-mirrored `algorithm.md`); list it once.
    const seen = new Set();
    for (const src of AGENT_SOURCES) {
      if (!fs.existsSync(src.dir)) continue;
      for (const entry of fs.readdirSync(src.dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        try {
          const text = fs.readFileSync(path.join(src.dir, entry.name), 'utf8');
          const parsed = parseAgentMd(text);
          const name = (parsed.name || entry.name.replace(/\.md$/, '')).slice(0, 64);
          const key = name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            source: src.label,
            filename: entry.name,
            name,
            description: (parsed.description || '').slice(0, AGENT_DESC_MAX),
            systemPrompt: (parsed.body || '').slice(0, AGENT_PROMPT_MAX),
            alreadyImported: existing.has(key),
          });
        } catch (_) {}
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return { ok: true, agents: out };
  } catch (e) { return { ok: false, error: e.message }; }
});

registerInstallHandler('profiles:importAgents', (_e, payload = {}) => {
  const picks = Array.isArray(payload && payload.picks) ? payload.picks : [];
  const activateAfter = !!(payload && payload.activate);
  if (!picks.length) return { ok: false, error: 'nothing to import' };
  const byLabel = new Map(AGENT_SOURCES.map((s) => [s.label, s]));
  const list = getProfiles().slice();
  const importedIds = [];
  for (const pick of picks) {
    const src = byLabel.get(pick && pick.source);
    const fname = String((pick && pick.filename) || '');
    if (!src || !fname.endsWith('.md') || fname.includes('/') || fname.includes('\\') || fname.includes('..')) continue;
    try {
      const text = fs.readFileSync(path.join(src.dir, fname), 'utf8');
      const parsed = parseAgentMd(text);
      const id = `profile-imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      list.push({
        id,
        name: (parsed.name || fname.replace(/\.md$/, '')).slice(0, AGENT_NAME_MAX),
        description: (parsed.description || '').slice(0, AGENT_DESC_MAX),
        systemPrompt: (parsed.body || '').slice(0, AGENT_PROMPT_MAX),
        autoSelect: false,
        builtin: false,
      });
      importedIds.push(id);
    } catch (_) {}
  }
  let nextConfig = { ...config, profiles: list };
  if (activateAfter && importedIds.length) {
    const prevActive = Array.isArray(config.activeProfileIds)
      ? config.activeProfileIds
      : (config.activeProfileId ? [config.activeProfileId] : []);
    const active = prevActive.slice();
    for (const id of importedIds) { if (!active.includes(id)) active.push(id); }
    nextConfig = { ...nextConfig, activeProfileIds: active, activeProfileId: active[0] || null };
  }
  config = nextConfig;
  saveConfig(config);
  syncAgentFiles();
  return { ok: true, imported: importedIds.length, importedIds };
});

// ─── Install-from-repo flow ───────────────────────────────────────────────
//
// Lets a user point Husk at a cloned "agent pack" repo
// whose agents live in one of two layouts:
//   <repoRoot>/.github/agents/<agent>.agent.md   VSCode/Copilot-native layout
//   <repoRoot>/agents/<agent>.md                 legacy flat layout
// Companion skills live under <repoRoot>/.github/skills/ or <repoRoot>/skills/.
// The .github layout lets VSCode and Copilot consume the agents natively
// without Husk, so it is preferred; the legacy layout stays supported.
//
// Install is agent-agnostic. It does not write any per-CLI instructions file;
// instead it relies on each CLI's own native agent loading:
//   1) Copy each picked agent into ~/.claude/agents/, then mirror every
//      imported agent into all installed CLIs' native agents dirs via
//      syncAgentFiles (claude ~/.claude/agents, copilot ~/.copilot/agents, ...).
//      Copilot also reads the repo's own .github/agents/ when launched there,
//      so no copilot-instructions injection is needed.
//   2) Create a Husk profile per picked agent stamped with repoRoot. The
//      spawnPty cwd resolver consumes that field so the active CLI runs
//      inside the repo, which makes the agent's relative `skills/<id>/SKILL.md`
//      reads resolve.
//
// The renderer is expected to call repoAgents:pickDir first (or pass an
// already-known root), then repoAgents:scan to populate the picker, then
// repoAgents:install with the user's selection. scan also accepts an https
// repo URL; it is cloned into userData/agent-repos and scanned from there.

// Resolve where importable agents live inside a pointed-at repo. The current
// VSCode/Copilot-native layout keeps them in <root>/.github/agents/*.agent.md;
// older packs use a flat <root>/agents/*.md. First existing match wins.
// Returns { dir, ext } or null when neither directory exists.
function resolveRepoAgentsDir(root) {
  const candidates = [
    { dir: path.join(root, '.github', 'agents'), ext: '.agent.md' },
    { dir: path.join(root, 'agents'), ext: '.md' },
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c.dir) && fs.statSync(c.dir).isDirectory()) return c;
    } catch (_) {}
  }
  return null;
}

// Resolve the companion skills directory across both repo layouts.
function resolveRepoSkillsDir(root) {
  const candidates = [path.join(root, '.github', 'skills'), path.join(root, 'skills')];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch (_) {}
  }
  return null;
}

// Strip the agent-file extension (.agent.md or .md) to derive a fallback name
// when the file has no `name:` frontmatter field.
function stripAgentExt(filename) {
  return filename.replace(/\.agent\.md$/, '').replace(/\.md$/, '');
}

// Two spellings of one repository are one repository: a trailing .git and a
// trailing slash are punctuation, not identity. Anything else is a different
// remote and a checkout that carries it is not the answer to this URL.
function sameGitRemote(a, b) {
  const norm = (s) => String(s || '').trim().replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  return norm(a) !== '' && norm(a) === norm(b);
}

// When a reused clone was last brought up to date. FETCH_HEAD is written by
// every fetch and pull, so its mtime is the moment this checkout last agreed
// with the remote. A clone that has never been pulled has none, and the
// directory's own mtime is then the clone itself.
function repoFetchedAt(dest) {
  for (const rel of ['.git/FETCH_HEAD', '.git']) {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- managed clone under userData
      return fs.statSync(path.join(dest, rel)).mtime.toISOString();
    } catch (_) { /* try the next one */ }
  }
  return null;
}

// Clone an https repo URL into a managed userData directory and return the
// local path. The clone persists because installed agents keep repoRoot as
// their working directory. An existing clone is refreshed with a fast-forward
// pull instead of re-cloning. Validation and error wording live in
// src/lib/repo-agents.js. GIT_TERMINAL_PROMPT=0 makes private repos fail fast
// instead of hanging on a credential prompt.
//
// Resolves { ok: true, root, stale, staleReason?, fetchedAt? }. `stale` labels a
// copy returned after a pull that did not succeed, so the surface can say the
// fingerprint was recomputed from a checkout of unknown age. The copy is still
// returned, since an older checkout beats no checkout with no network.
const RepoAgents = require('./lib/repo-agents');
// Clones url into userData/<bucket>, reusing the checkout when it matches.
function cloneRepo(url, bucket) {
  return new Promise((resolve) => {
    const v = RepoAgents.validateRepoUrl(url);
    if (!v.ok) return resolve(v);
    const clonesRoot = path.join(app.getPath('userData'), bucket || 'agent-repos');
    const dest = path.join(clonesRoot, v.dirName);
    const { execFile } = require('child_process');
    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

    const cloneFresh = () => {
      try { fs.mkdirSync(clonesRoot, { recursive: true }); } catch (err) {
        return resolve({ ok: false, error: 'Husk cannot write to its data folder (permission denied).' });
      }
      execFile('git', ['clone', '--depth', '1', v.url, dest], { timeout: 120000, env: gitEnv }, (err) => {
        if (err) {
          try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
          return resolve({ ok: false, error: RepoAgents.friendlyCloneError(err) });
        }
        resolve({ ok: true, root: dest, stale: false });
      });
    };

    if (!fs.existsSync(path.join(dest, '.git'))) return cloneFresh();

    // Reuse is conditional on the checkout being the repository that was asked
    // for: the folder name carries a digest of the URL, and the remote is
    // checked before the clone is read.
    execFile('git', ['-C', dest, 'remote', 'get-url', 'origin'], { timeout: 15000, env: gitEnv }, (rErr, stdout) => {
      if (rErr || !sameGitRemote(stdout, v.url)) {
        try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
        return cloneFresh();
      }
      execFile('git', ['-C', dest, 'pull', '--ff-only'], { timeout: 60000, env: gitEnv }, (pErr) => {
        if (!pErr) return resolve({ ok: true, root: dest, stale: false });
        resolve({
          ok: true,
          root: dest,
          stale: true,
          staleReason: RepoAgents.friendlyCloneError(pErr),
          fetchedAt: repoFetchedAt(dest),
        });
      });
    });
  });
}

ipcMain.handle('repoAgents:pickDir', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Select an agent-pack repository',
    properties: ['openDirectory'],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});

ipcMain.handle('repoAgents:scan', async (_e, payload = {}) => {
  let root = String((payload && payload.root) || '').trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(root)) {
    const cloned = await cloneRepo(root, 'agent-repos');
    if (!cloned.ok) return cloned;
    root = cloned.root;
  } else {
    const v = RepoAgents.validateLocalRoot(root);
    if (!v.ok) return v;
    root = v.root;
  }
  try {
    const resolved = resolveRepoAgentsDir(root);
    const skillsDir = resolveRepoSkillsDir(root);
    const existingProfileNames = new Set(
      getProfiles().map((p) => String(p.name || '').toLowerCase())
    );
    const agents = [];
    if (resolved) {
      // Walk up to two levels below the agents dir; packs commonly group
      // agents in category subfolders (agents/core/*.md). filename is the
      // path relative to the agents dir so install can locate nested files.
      const walk = (dir, rel, depth) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            if (depth < 2) walk(path.join(dir, entry.name), entryRel, depth + 1);
            continue;
          }
          if (!entry.isFile() || !entry.name.endsWith(resolved.ext)) continue;
          try {
            const fp = path.join(dir, entry.name);
            const text = fs.readFileSync(fp, 'utf8');
            const parsed = parseAgentMd(text);
            const name = (parsed.name || stripAgentExt(entry.name)).slice(0, AGENT_NAME_MAX);
            agents.push({
              filename: entryRel,
              name,
              description: (parsed.description || '').slice(0, AGENT_DESC_MAX),
              bodyLength: (parsed.body || '').length,
              // Keyed on the file syncAgentFiles will write.
              alreadyInClaude: fs.existsSync(path.join(CLAUDE_DIR, 'agents', agentFileName(name))),
              alreadyImported: existingProfileNames.has(name.toLowerCase()),
            });
          } catch (_) {}
        }
      };
      walk(resolved.dir, '', 0);
      agents.sort((a, b) => a.name.localeCompare(b.name));
    }
    return {
      ok: true,
      root,
      agents,
      hasSkillsDir: !!skillsDir,
    };
  } catch (err) { return { ok: false, error: RepoAgents.friendlyScanError(err) }; }
});

registerInstallHandler('repoAgents:install', (_e, payload = {}) => {
  const rootCheck = RepoAgents.validateLocalRoot((payload && payload.root) || '');
  if (!rootCheck.ok) return rootCheck;
  const root = rootCheck.root;
  const picks = Array.isArray(payload && payload.picks) ? payload.picks : [];
  const installToAllAgents = payload.installToAllAgents !== false;
  const activate = !!payload.activate;
  if (!picks.length) return { ok: false, error: 'Nothing selected. Tick at least one agent to install.' };
  const resolved = resolveRepoAgentsDir(root);
  if (!resolved) return { ok: false, error: 'No agents directory found in that repo.' };
  const agentsDir = resolved.dir;
  // Containment baseline for the picks below: the real (symlink-resolved)
  // agents dir, so the per-file check compares real paths on both sides.
  let realAgentsDir;
  try { realAgentsDir = fs.realpathSync(agentsDir); } catch (_) {
    return { ok: false, error: 'No agents directory found in that repo.' };
  }
  const claudeAgentsDir = path.join(CLAUDE_DIR, 'agents');
  try { fs.mkdirSync(claudeAgentsDir, { recursive: true }); } catch (_) {}
  const list = getProfiles().slice();
  const importedIds = [];
  const copiedToClaude = [];
  const skippedExisting = [];
  for (const pick of picks) {
    // filename may be nested relative to the agents dir (core/reviewer.md);
    // resolve it, including any symlinks, and require the real file to live
    // inside the agents dir.
    const fname = String((pick && pick.filename) || '');
    if (!fname.endsWith('.md') || fname.includes('\\') || fname.includes('..') || path.isAbsolute(fname)) continue;
    let src;
    try { src = fs.realpathSync(path.resolve(agentsDir, fname)); } catch (_) { continue; }
    if (!src.startsWith(realAgentsDir + path.sep)) continue;
    const basename = path.basename(fname);
    try {
      const text = fs.readFileSync(src, 'utf8');
      const parsed = parseAgentMd(text);
      const name = (parsed.name || stripAgentExt(basename)).slice(0, 64);
      if (installToAllAgents) {
        const dest = path.join(claudeAgentsDir, basename);
        // Never replaces an agent the user already has; collisions are reported.
        try {
          fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
          copiedToClaude.push(dest);
        } catch (err) {
          if (err && err.code === 'EEXIST') skippedExisting.push(basename);
        }
      }
      const id = `profile-imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      list.push({
        id,
        name,
        description: (parsed.description || '').slice(0, AGENT_DESC_MAX),
        systemPrompt: (parsed.body || '').slice(0, AGENT_PROMPT_MAX),
        autoSelect: false,
        builtin: false,
        repoRoot: root,
        sourceFilename: fname,
      });
      importedIds.push(id);
    } catch (_) {}
  }
  let nextConfig = { ...config, profiles: list };
  if (activate && importedIds.length) {
    const prevActive = Array.isArray(config.activeProfileIds)
      ? config.activeProfileIds
      : (config.activeProfileId ? [config.activeProfileId] : []);
    const active = prevActive.slice();
    for (const id of importedIds) { if (!active.includes(id)) active.push(id); }
    nextConfig = { ...nextConfig, activeProfileIds: active, activeProfileId: active[0] || null };
  }
  config = nextConfig;
  saveConfig(config);
  // Agent-agnostic distribution: mirror the imported agents into every
  // installed CLI's native agents dir (claude, copilot, ...). Copilot also
  // reads the repo's own .github/agents/ when run there, so no per-CLI
  // instructions file is written.
  const distributedTo = [];
  if (installToAllAgents) {
    try { syncAgentFiles(); distributedTo.push(...installedAgentDirs()); } catch (_) {}
  }
  return {
    ok: true,
    imported: importedIds.length,
    importedIds,
    copiedToClaude,
    // Names the repository shares with agents the user already had. Those files
    // were left alone, and the list says which.
    skippedExisting,
    distributedTo,
  };
});

// ─── MCP install-from-repo flow ───────────────────────────────────────────
//
// Sibling of the repoAgents flow above. A user points Husk at a cloned
// repo that ships <root>/mcp-servers/<name>/, picks which servers to
// install AND which CLIs to install them into, and Husk handles the
// build (when needed) and the per-CLI config write.
//
// Pure scanning + spec-building lives in src/lib/repo-mcp.js so it can
// be unit-tested without spinning up Electron. The IPC layer below is
// the thin shell that connects the renderer to that module + the
// existing per-CLI MCP adapters in src/lib/mcp/.
//
// IPCs:
//   repoMcp:pickDir   native folder picker (same as repoAgents)
//   repoMcp:scan      scans <root>/mcp-servers/* and returns descriptions
//   repoMcp:build     runs npm install + npm run build inside one server
//   repoMcp:install   takes a built spec + a list of CLI targets, writes
//                     to each tool's MCP config via the existing adapters
//                     (or emits a config-snippet for tools we do not own
//                     a safe write path for yet, e.g. Codex/Aider)

const RepoMcp = require('./lib/repo-mcp');
const McpAdapters = require('./lib/mcp');

ipcMain.handle('repoMcp:pickDir', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Select a repo that ships mcp-servers/',
    properties: ['openDirectory'],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});

// Scans a repository for mcp-servers/, cloning it first when given a URL.
ipcMain.handle('repoMcp:scan', async (_e, payload = {}) => {
  let root = String((payload && payload.root) || '').trim();
  if (!root) return { ok: false, error: 'a repository URL or a folder path is required' };

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(root)) {
    const cloned = await cloneRepo(root, 'mcp-repos');
    if (!cloned.ok) return cloned;
    root = cloned.root;
  } else if (!path.isAbsolute(root)) {
    return { ok: false, error: 'a repository URL or an absolute folder path is required' };
  }
  return RepoMcp.scanRepoForMcpServers(root);
});

// Run `npm install` then (if the package declares it) `npm run build`
// inside one server directory. Streams a final stdout/stderr tail back
// to the renderer; no live event channel yet, keeps the wire surface
// minimal. Honors a 5-minute total wall-clock cap so a hung native
// build cannot freeze Husk.
ipcMain.handle('repoMcp:build', async (_e, payload = {}) => {
  const dir = String((payload && payload.dir) || '').trim();
  if (!dir || !path.isAbsolute(dir)) return { ok: false, error: 'absolute server dir required' };
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { ok: false, error: 'server dir does not exist' };
  }
  const pkgPath = path.join(dir, 'package.json');
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch (_) {}
  if (!pkg) return { ok: false, error: 'no readable package.json' };

  const cap = Date.now() + 5 * 60 * 1000;
  const runOnce = (script) => new Promise((resolve) => {
    // --ignore-scripts holds the install to fetching packages. MCP servers that
    // need a native build run it through the explicit `build` script below.
    const args = script === 'install'
      ? ['install', '--ignore-scripts', '--no-audit', '--no-fund']
      : ['run', script];
    let proc;
    try {
      // The command is resolved from PATH rather than left as a bare name.
      proc = spawn(spawnName('npm'), args, { cwd: dir, env: process.env, windowsHide: true });
    } catch (err) {
      resolve({ ok: false, error: err.message, stdoutTail: '', stderrTail: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 8192) stdout = stdout.slice(-4096); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 8192) stderr = stderr.slice(-4096); });
    const killer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} }, Math.max(1000, cap - Date.now()));
    proc.on('close', (code) => {
      clearTimeout(killer);
      if (code === 0) resolve({ ok: true, stdoutTail: stdout, stderrTail: stderr });
      else resolve({ ok: false, error: `npm ${args.join(' ')} exited ${code}`, stdoutTail: stdout, stderrTail: stderr });
    });
    proc.on('error', (err) => {
      clearTimeout(killer);
      resolve({ ok: false, error: err.message, stdoutTail: stdout, stderrTail: stderr });
    });
  });

  const stages = [];
  const installRes = await runOnce('install');
  stages.push({ stage: 'install', ...installRes });
  if (!installRes.ok) return { ok: false, stages };
  if (pkg.scripts && typeof pkg.scripts.build === 'string') {
    const buildRes = await runOnce('build');
    stages.push({ stage: 'build', ...buildRes });
    if (!buildRes.ok) return { ok: false, stages };
  }
  return { ok: true, stages };
});

// Targets and what each one does on install:
//   claude   → adapter.add() writes ~/.claude.json
//   copilot  → adapter.add() writes ~/.copilot/mcp-config.json
//   codex    → snippet only (TOML), no write yet
//   aider    → snippet only (CLI --mcp flag), no write yet
//   kiro-cli → snippet only (kiro-cli mcp add), no write yet
//
// Per-target results are independent. A failure in one does not block
// the others. The renderer paints a per-target status pill from the
// returned `results` map.
const SNIPPET_TARGETS = new Set(['codex', 'aider', 'kiro-cli']);
const WRITE_TARGETS = new Set(['claude', 'copilot', 'gemini']);
const KNOWN_TARGETS = new Set([...SNIPPET_TARGETS, ...WRITE_TARGETS]);

registerInstallHandler('repoMcp:install', (_e, payload = {}) => {
  const summary = payload && payload.server;
  const envValues = (payload && payload.envValues) || {};
  const targets = Array.isArray(payload && payload.targets) ? payload.targets : [];
  const serverId = String((payload && payload.serverId) || (summary && summary.name) || '').trim();
  if (!summary || typeof summary !== 'object') return { ok: false, error: 'server summary required' };
  if (!serverId || !/^[a-zA-Z0-9_-]+$/.test(serverId)) {
    return { ok: false, error: 'serverId must match [a-zA-Z0-9_-]+' };
  }
  if (!targets.length) return { ok: false, error: 'pick at least one target' };

  const built = RepoMcp.buildServerSpec(summary, envValues);
  if (!built.ok) return { ok: false, error: built.error };
  const spec = built.spec;

  const results = {};
  for (const target of targets) {
    if (!KNOWN_TARGETS.has(target)) {
      results[target] = { status: 'error', error: 'unknown target' };
      continue;
    }
    if (SNIPPET_TARGETS.has(target)) {
      const snippet = target === 'codex'
        ? RepoMcp.renderCodexSnippet(serverId, spec)
        : (target === 'kiro-cli' ? RepoMcp.renderKiroSnippet(serverId, spec) : RepoMcp.renderAiderSnippet(serverId, spec));
      results[target] = { status: 'snippet', snippet };
      continue;
    }
    // Real write path: hand off to the per-CLI adapter. add() refuses
    // duplicates, which is surfaced as an "already installed" status.
    const adapter = McpAdapters.ADAPTERS[target];
    if (!adapter || !adapter.supportsWrite) {
      results[target] = { status: 'error', error: 'adapter does not support writes' };
      continue;
    }
    const addRes = adapter.add({
      id: serverId,
      transport: spec.transport,
      command: spec.command,
      args: spec.args,
      env: spec.env || {},
    });
    if (addRes.ok) results[target] = { status: 'installed', configPath: adapter.configPath };
    else if (/already exists/i.test(addRes.error || '')) results[target] = { status: 'exists', configPath: adapter.configPath };
    else results[target] = { status: 'error', error: addRes.error, configPath: adapter.configPath };
  }
  return { ok: true, serverId, spec, results };
});

registerInstallHandler('profiles:create', (_e, payload = {}) => {
  const id = `profile-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const entry = {
    id,
    name: String(payload.name || 'New Agent').slice(0, AGENT_NAME_MAX),
    description: String(payload.description || '').slice(0, AGENT_DESC_MAX),
    systemPrompt: String(payload.systemPrompt || '').slice(0, AGENT_PROMPT_MAX),
    autoSelect: !!payload.autoSelect,
    builtin: false,
  };
  const profiles = [...getProfiles(), entry];
  config = { ...config, profiles };
  saveConfig(config);
  syncAgentFiles();
  return entry;
});

ipcMain.handle('profiles:update', (_e, payload = {}) => {
  if (!payload.id) return { ok: false, error: 'missing id' };
  const prev = getProfiles().find((p) => p.id === payload.id);
  const profiles = getProfiles().map((p) => {
    if (p.id !== payload.id) return p;
    return {
      ...p,
      name: payload.name !== undefined ? String(payload.name).slice(0, AGENT_NAME_MAX) : p.name,
      description: payload.description !== undefined ? String(payload.description).slice(0, AGENT_DESC_MAX) : p.description,
      systemPrompt: payload.systemPrompt !== undefined ? String(payload.systemPrompt).slice(0, AGENT_PROMPT_MAX) : p.systemPrompt,
      autoSelect: payload.autoSelect !== undefined ? !!payload.autoSelect : (p.autoSelect || false),
    };
  });
  config = { ...config, profiles };
  saveConfig(config);
  // If the name changed, drop the stale agent file before writing the new one.
  if (prev && payload.name !== undefined && String(payload.name).slice(0, 64) !== prev.name) removeAgentFiles(prev.name);
  syncAgentFiles();
  return { ok: true };
});

// Returns the active profile ids, falling back to the single-active
// field for configs that only set activeProfileId.
function getActiveIds() {
  const arr = Array.isArray(config.activeProfileIds) ? config.activeProfileIds : null;
  if (arr) return arr;
  return config.activeProfileId ? [config.activeProfileId] : [];
}
function writeActiveIds(ids) {
  config = { ...config, activeProfileIds: ids, activeProfileId: ids[0] || null };
  saveConfig(config);
}

ipcMain.handle('profiles:delete', (_e, id) => {
  if (!id) return { ok: false, error: 'missing id' };
  const removed = getProfiles().find((p) => p.id === id);
  const profiles = getProfiles().filter((p) => p.id !== id);
  const active = getActiveIds().filter((a) => a !== id);
  config = { ...config, profiles, activeProfileIds: active, activeProfileId: active[0] || null };
  saveConfig(config);
  if (removed) removeAgentFiles(removed.name);
  return { ok: true };
});

// Activate adds the profile to the active set. Null clears all (legacy).
ipcMain.handle('profiles:activate', (_e, id) => {
  if (id == null) { writeActiveIds([]); return { ok: true, activeIds: [] }; }
  const profile = getProfiles().find((p) => p.id === id);
  if (!profile) return { ok: false, error: 'profile not found' };
  const active = getActiveIds();
  if (!active.includes(id)) active.push(id);
  writeActiveIds(active);
  return { ok: true, activeIds: active, profile };
});

ipcMain.handle('profiles:deactivate', (_e, id) => {
  if (!id) return { ok: false, error: 'missing id' };
  const active = getActiveIds().filter((a) => a !== id);
  writeActiveIds(active);
  return { ok: true, activeIds: active };
});

ipcMain.handle('profiles:deactivateAll', () => {
  writeActiveIds([]);
  return { ok: true, activeIds: [] };
});

// Select every profile (bulk).
ipcMain.handle('profiles:activateAll', () => {
  const ids = getProfiles().map((p) => p.id).filter(Boolean);
  writeActiveIds(ids);
  return { ok: true, activeIds: ids };
});

// Replaces the active set in one write. The renderer computes the target set,
// so a bulk change over a filtered view costs one config write instead of N.
ipcMain.handle('profiles:setActive', (_e, ids) => {
  const known = new Set(getProfiles().map((p) => p.id));
  const next = (Array.isArray(ids) ? ids : []).filter((id) => known.has(id));
  writeActiveIds(next);
  return { ok: true, activeIds: next };
});

// Returns just the curated Husk prompts (the markdown files seeded from
// installer/prompts/ into ~/.config/husk/prompts/). The Skills page mixes
// these with Claude skills; the dedicated Prompts page wants only the prompts.
ipcMain.handle('prompts:list', () => {
  try {
    return { ok: true, prompts: listHuskPrompts() };
  } catch (err) {
    return { ok: false, error: err.message, prompts: [] };
  }
});

// ─── Projects IPC ──────────────────────────────────────────────────────────
// Projects are stored as { id, name, path, addedAt, lastUsedAt } in
// config.projects, with config.activeProjectId pointing at the current one.
// All persistence flows through config:set so the existing readJSON/write
// path stays the source of truth.

function _projectsList() {
  return Array.isArray(config.projects) ? config.projects : [];
}

ipcMain.handle('projects:list', () => {
  return {
    ok: true,
    // A project reached through a link also answers to the folder it points at.
    projects: _projectsList().map((p) => (p && p.path ? { ...p, realPath: realSessionPath(p.path) } : p)),
    activeProjectId: config.activeProjectId || null,
  };
});

ipcMain.handle('projects:create', (_e, payload = {}) => {
  const name = String(payload.name || '').trim().slice(0, 80);
  const projPath = String(payload.path || '').trim();
  if (!name) return { ok: false, error: 'Name is required.' };
  if (!projPath) return { ok: false, error: 'Path is required.' };
  try {
    if (!fs.existsSync(projPath) || !fs.statSync(projPath).isDirectory()) {
      return { ok: false, error: 'Path is not a directory that exists.' };
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const projects = _projectsList();
  if (projects.some((p) => p && p.path === projPath)) {
    return { ok: false, error: 'A project with that path already exists.' };
  }
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const entry = { id, name, path: projPath, addedAt: new Date().toISOString(), lastUsedAt: null };
  config = { ...config, projects: [...projects, entry] };
  saveConfig(config);
  return { ok: true, project: entry };
});

ipcMain.handle('projects:setActive', (_e, id) => {
  const projects = _projectsList();
  const found = projects.find((p) => p && p.id === id);
  if (!found) return { ok: false, error: 'Project not found.' };
  const stamped = projects.map((p) => p && p.id === id ? { ...p, lastUsedAt: new Date().toISOString() } : p);
  config = { ...config, projects: stamped, activeProjectId: id };
  saveConfig(config);
  return { ok: true, project: found };
});

ipcMain.handle('projects:clearActive', () => {
  config = { ...config, activeProjectId: null };
  saveConfig(config);
  return { ok: true };
});

ipcMain.handle('projects:delete', (_e, id) => {
  const projects = _projectsList();
  if (!projects.some((p) => p && p.id === id)) return { ok: false, error: 'Project not found.' };
  const remaining = projects.filter((p) => p && p.id !== id);
  const newActive = config.activeProjectId === id ? null : config.activeProjectId;
  config = { ...config, projects: remaining, activeProjectId: newActive };
  saveConfig(config);
  return { ok: true };
});

// Newest transcript activity for a folder, best effort. Transcripts are keyed
// by encoded cwd on disk, so the mtime of the newest one is a cheap and honest
// "last session here" signal without opening a single file.
function lastSessionMsForCwd(cwd) {
  try {
    const dir = path.join(CLAUDE_DIR, 'projects', claudeProjectDirName(cwd));
    let newest = 0;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      try {
        const st = fs.statSync(path.join(dir, f));
        if (st.size > 0 && st.mtimeMs > newest) newest = st.mtimeMs;
      } catch (_) {}
    }
    return newest || null;
  } catch (_) { return null; }
}

// Derived, per-project signal for the Projects board: what is going on in each
// folder right now. Computed on demand (page open, window focus), returned in
// one round trip, and never persisted, so the stored project record stays the
// small thing the user created. The renderer paints the list first and enriches
// when this lands.
ipcMain.handle('projects:state', async () => {
  const projects = _projectsList();
  const retainedRuns = Object.values(readRetained());
  const liveCwds = new Set();
  for (const [, s] of sessions) { if (s && s.pty && s.cwd) liveCwds.add(s.cwd); }
  const states = {};
  const gitTasks = [];
  for (const p of projects) {
    if (!p || !p.id) continue;
    const st = {
      available: false, isGit: false, branch: null, ahead: 0, behind: 0,
      dirty: 0, conflicts: 0, live: false, retainedCount: 0, lastSessionMs: null,
    };
    states[p.id] = st;
    try { st.available = fs.existsSync(p.path) && fs.statSync(p.path).isDirectory(); } catch (_) {}
    if (!st.available) continue;
    st.live = liveCwds.has(p.path);
    // Retained runs are worktrees kept alive for an Apply/Discard decision;
    // each one is an open loop for the workspace it came from.
    st.retainedCount = retainedRuns.filter((r) => r && r.workspaceRoot === p.path).length;
    st.lastSessionMs = lastSessionMsForCwd(p.path);
    // git decides; the .git entry is the fallback when git cannot be reached.
    let hasGitEntry = false;
    try { hasGitEntry = fs.existsSync(path.join(p.path, '.git')); } catch (_) {}
    // Run every project's git status concurrently and asynchronously, so opening
    // the board never blocks the main process for the sum of the git calls (and
    // never for up to N times the 4s timeout when repos hang).
    gitTasks.push(gitRun(['-C', p.path, 'status', '--porcelain=v1', '--branch'], { timeout: 4000, maxBuffer: 4 * 1024 * 1024 })
      .then((r) => {
        if (r.ok) { st.isGit = true; Object.assign(st, parseGitStatus(r.stdout)); }
        else { st.isGit = hasGitEntry; }
      }));
  }
  await Promise.all(gitTasks);
  return { ok: true, states, groups: groupBoard(projects, states, Date.now()) };
});

// Workspace-only detail for one project: the latest commit and the MCP servers
// this folder actually runs. Kept out of projects:state because the board never
// shows these; one git call per project would be paid for nothing.
ipcMain.handle('projects:inspect', (_e, id) => {
  const p = _projectsList().find((x) => x && x.id === id);
  if (!p) return { ok: false, error: 'Project not found.' };
  const out = { ok: true, lastCommit: null, mcpServers: [] };
  try {
    if (fs.existsSync(path.join(p.path, '.git'))) {
      const raw = execFileSync('git', ['-C', p.path, 'log', '-1', '--format=%s%x1f%ct'], {
        encoding: 'utf8', stdio: 'pipe', timeout: 4000,
      }).trim();
      const [subject, epoch] = raw.split('\x1f');
      if (subject) out.lastCommit = { subject: subject.slice(0, 200), ms: (Number(epoch) || 0) * 1000 };
    }
  } catch (_) { /* a repo with no commits yet has no latest commit */ }
  try {
    // What the agent actually gets in this folder: the global list with this
    // project's overrides applied. Each row carries where it came from so the
    // panel can separate an inherited server from one this project chose.
    const resolved = resolveProjectMcp(p.path);
    out.mcpServers = resolved.servers.map((s) => s.id).slice(0, 24);
    out.mcpRows = resolved.rows.filter((r) => r.on).slice(0, 24).map((r) => ({ id: r.id, source: r.source }));
    out.mcpExcluded = resolved.excluded.slice(0, 24);
    out.mcpCustomized = resolved.customized;
    out.mcpSupported = !!ProjectMcp.agentKind(activeAgentCommand());
  } catch (_) {}
  return out;
});

// Stamp when the user last looked at a project's workspace. Separate from
// lastUsedAt (which means "launched the agent here") so a future
// since-you-were-here digest has an honest baseline to diff against.
ipcMain.handle('projects:markViewed', (_e, id) => {
  const projects = _projectsList();
  if (!projects.some((p) => p && p.id === id)) return { ok: false, error: 'Project not found.' };
  const stamped = projects.map((p) => p && p.id === id ? { ...p, lastViewedAt: new Date().toISOString() } : p);
  config = { ...config, projects: stamped };
  saveConfig(config);
  return { ok: true };
});

// Delete a Husk prompt. Confines the unlink to HUSK_PROMPTS_DIR by resolving
// both the supplied path and the prompts directory, then requiring the resolved
// file to live directly under it.
ipcMain.handle('prompts:delete', (_e, mdPath) => {
  if (!mdPath || typeof mdPath !== 'string') return { ok: false, error: 'Missing path' };
  try {
    const promptsRoot = path.resolve(HUSK_PROMPTS_DIR);
    const target = path.resolve(mdPath);
    if (!target.startsWith(promptsRoot + path.sep)) {
      return { ok: false, error: 'Refusing to delete outside the prompts directory' };
    }
    if (!fs.existsSync(target)) return { ok: false, error: 'Prompt file not found' };
    fs.unlinkSync(target);
    // Also clear any disabled twin so the slot is fully reclaimed.
    try { fs.unlinkSync(target + '.disabled'); } catch (_) {}
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Frontmatter plus body for one prompt, rendered the way create writes it so
// an edited file is byte-identical in shape to a freshly created one.
function renderPromptMd(name, description, content) {
  const safeDesc = String(description).trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const body = String(content || '').trim() || `# ${name}\n\n${String(description).trim()}\n`;
  return `---\nname: ${name}\ndescription: "${safeDesc}"\n---\n\n${body}\n`;
}

// Resolve a caller-supplied prompt path against the prompts directory.
function resolvePromptPath(mdPath) {
  if (!mdPath || typeof mdPath !== 'string') return { error: 'Missing path' };
  const root = path.resolve(HUSK_PROMPTS_DIR);
  const target = path.resolve(mdPath);
  if (!target.startsWith(root + path.sep)) return { error: 'Refusing to touch a file outside the prompts directory' };
  return { target, root };
}

// Edit an existing prompt in place. A renamed prompt moves to the file its new
// name implies, and a disabled one stays disabled, so editing never silently
// switches a prompt back on.
ipcMain.handle('prompts:update', (_e, payload = {}) => {
  const { mdPath, name, description, content } = payload;
  const resolved = resolvePromptPath(mdPath);
  if (resolved.error) return { ok: false, error: resolved.error };
  if (!name || !/^[a-z][a-z0-9-]*$/.test(name)) {
    return { ok: false, error: 'Name must be lowercase letters, digits, dashes; start with a letter.' };
  }
  if (!description || !String(description).trim()) {
    return { ok: false, error: 'Description is required.' };
  }
  try {
    const { target, root } = resolved;
    const disabled = target.endsWith('.disabled');
    const nextPath = path.join(root, `${name}.md${disabled ? '.disabled' : ''}`);
    const body = renderPromptMd(name, description, content);
    if (nextPath === target) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- confined to the prompts dir above
      fs.writeFileSync(target, body, { mode: 0o644 });
    } else {
      // A rename claims the new name through the create itself: 'wx' fails when
      // the file exists. The enabled and disabled forms are both claimed, since
      // they are the same prompt.
      const twin = nextPath.endsWith('.disabled')
        ? nextPath.slice(0, -'.disabled'.length)
        : `${nextPath}.disabled`;
      let fd;
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- both paths are inside the prompts dir
        fd = fs.openSync(nextPath, 'wx', 0o644);
      } catch (err) {
        if (err && err.code === 'EEXIST') return { ok: false, error: `A prompt named "${name}" already exists.` };
        throw err;
      }
      // The other form of the same name is claimed the same way, then given
      // straight back.
      let twinFd;
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- both paths are inside the prompts dir
        twinFd = fs.openSync(twin, 'wx', 0o644);
      } catch (err) {
        try { fs.closeSync(fd); } catch (_) {}
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- both paths are inside the prompts dir
        try { fs.unlinkSync(nextPath); } catch (_) {}
        if (err && err.code === 'EEXIST') return { ok: false, error: `A prompt named "${name}" already exists.` };
        throw err;
      }
      try { fs.closeSync(twinFd); } catch (_) {}
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- both paths are inside the prompts dir
      try { fs.unlinkSync(twin); } catch (_) {}
      try { fs.writeSync(fd, body); } finally { try { fs.closeSync(fd); } catch (_) {} }
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- confined to the prompts dir above
      fs.unlinkSync(target);
    }
    return { ok: true, id: path.basename(nextPath), path: nextPath, mdPath: nextPath };
  } catch (err) {
    // A prompt that is not there is reported by the operation that reached for
    // it.
    if (err && err.code === 'ENOENT') return { ok: false, error: 'Prompt file not found' };
    return { ok: false, error: err.message };
  }
});

// Create a new Husk prompt. Always writes to HUSK_PROMPTS_DIR regardless of
// agentKind. Skills are stored in the shared Agent Skills library.
registerInstallHandler('prompts:create', (_e, payload = {}) => {
  const { name, description, content } = payload;
  if (!name || !/^[a-z][a-z0-9-]*$/.test(name)) {
    return { ok: false, error: 'Name must be lowercase letters, digits, dashes; start with a letter.' };
  }
  if (!description || !description.trim()) {
    return { ok: false, error: 'Description is required.' };
  }
  const md = renderPromptMd(name, description, content);
  try {
    fs.mkdirSync(HUSK_PROMPTS_DIR, { recursive: true });
    const fileName = `${name}.md`;
    const mdPath = path.join(HUSK_PROMPTS_DIR, fileName);
    if (fs.existsSync(mdPath + '.disabled')) {
      return { ok: false, error: `A prompt named "${name}" already exists (disabled).` };
    }
    try {
      fs.writeFileSync(mdPath, md, { flag: 'wx', mode: 0o644 });
    } catch (e) {
      if (e && e.code === 'EEXIST') return { ok: false, error: `A prompt named "${name}" already exists.` };
      throw e;
    }
    return { ok: true, id: fileName, path: mdPath, mdPath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}, 'silent');

ipcMain.handle('skills:list', () => {
  try {
    const agentKind = getAgentKind();
    const claudeItems = listClaudeSkills();
    const huskItems = listHuskPrompts();
    const items = agentKind === 'claude'
      ? [...claudeItems, ...huskItems]
      : [...huskItems, ...claudeItems];
    items.sort((a, b) => a.name.localeCompare(b.name));
    // Back-compat: renderer reads `skills` field with same shape (id replaces dirName).
    const skills = items.map((it) => ({ ...it, dirName: it.id }));
    return { ok: true, agentKind, items, skills };
  } catch (err) { return { ok: false, error: err.message, items: [], skills: [] }; }
});

ipcMain.handle('skills:read', (_e, mdPath) => {
  // Confined to the skills and prompts roots.
  if (typeof mdPath !== 'string' || !mdPath) return { ok: false, error: 'Missing path' };
  const legacySkillsDir = path.join(CLAUDE_DIR, 'skills');
  const allowedRoots = [SHARED_SKILLS_DIR, DISABLED_SHARED_SKILLS_DIR, legacySkillsDir, HUSK_PROMPTS_DIR];
  if (!allowedRoots.some((root) => isInside(root, mdPath)) || !allowedRoots.some((root) => realPathInside(mdPath, root))) {
    return { ok: false, error: 'Refusing to read outside skills/prompts directories' };
  }
  try { return { ok: true, content: fs.readFileSync(mdPath, 'utf8') }; }
  catch (err) { return { ok: false, error: err.message }; }
});

registerInstallHandler('skills:create', (_e, { name, description, content }, bundleFiles) => {
  if (!name || !/^[a-z][a-z0-9-]*$/.test(name)) {
    return { ok: false, error: 'Name must be lowercase letters, digits, dashes; start with a letter.' };
  }
  if (!description || !description.trim()) {
    return { ok: false, error: 'Description is required.' };
  }
  // Escape backslashes before quotes so YAML double-quoted strings parse.
  const safeDesc = description.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const body = (content || '').trim() || `# ${name}\n\n${description.trim()}\n\n## When to use\n\nDescribe trigger conditions.\n\n## How to use\n\nDescribe steps.\n`;
  const md = `---\nname: ${name}\ndescription: "${safeDesc}"\n---\n\n${body}\n`;
  try {
    const skillsDir = prepareSharedSkills().shared;
    const dir = path.join(skillsDir, name);
    fs.mkdirSync(dir);
    const mdPath = path.join(dir, 'SKILL.md');
    if (Array.isArray(bundleFiles)) {
      for (const file of bundleFiles) {
        const target = path.join(dir, file.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.content, { mode: 0o600, flag: 'wx' });
      }
    } else fs.writeFileSync(mdPath, md, { mode: 0o644 });
    prepareSharedSkills();
    return { ok: true, source: 'shared', id: name, path: dir, mdPath };
  } catch (err) {
    if (err && err.code === 'EEXIST') return { ok: false, error: `A skill named "${name}" already exists.` };
    return { ok: false, error: err.message };
  }
}, 'silent');

// Toggle a shared or legacy Claude skill (directory move) or a Husk prompt
// (file rename). Renderer passes the item's `id` and `source` so we route
// correctly. Back-compat: callers using only `dirName` still work.
ipcMain.handle('skills:toggle', async (_e, payload = {}) => {
  const { dirName, id, source } = payload;
  const itemId = id || dirName;
  if (!itemId) return { ok: false, error: 'No item id' };
  const enabling = source !== 'husk' && listClaudeSkills().find((sk) => sk.id === itemId && sk.disabled);
  if (enabling && !(await installFoundation.confirmUse(`skill:${enabling.name}`))) return { ok: false, canceled: true, error: 'Not enabled' };
  if (source === 'husk' || (!source && itemId.endsWith('.md') || itemId.endsWith('.md.disabled'))) {
    const isDisabled = itemId.endsWith('.disabled');
    const newName = isDisabled ? itemId.slice(0, -'.disabled'.length) : `${itemId}.disabled`;
    let oldPath, newPath;
    try {
      oldPath = resolveInside(HUSK_PROMPTS_DIR, itemId);
      newPath = resolveInside(HUSK_PROMPTS_DIR, newName);
    } catch (_) { return { ok: false, error: 'Invalid prompt name' }; }
    if (!fs.existsSync(oldPath)) return { ok: false, error: 'Prompt not found' };
    if (fs.existsSync(newPath)) return { ok: false, error: 'Target already exists' };
    try {
      fs.renameSync(oldPath, newPath);
      return { ok: true, source: 'husk', id: newName, dirName: newName, disabled: !isDisabled };
    } catch (err) { return { ok: false, error: err.message }; }
  }
  const isLegacy = source === 'shared-legacy';
  const isDisabledShared = source === 'shared-disabled';
  const isInactiveShared = source === 'shared-inactive';
  const isDisabled = itemId.startsWith(DISABLED_PREFIX);
  const newDirName = isDisabled ? itemId.slice(DISABLED_PREFIX.length) : DISABLED_PREFIX + itemId;
  const skillsDir = isLegacy ? path.join(CLAUDE_DIR, 'skills')
    : (isDisabledShared || (source !== 'shared-legacy' && !isInactiveShared && isDisabled) ? DISABLED_SHARED_SKILLS_DIR : prepareSharedSkills().shared);
  const targetDir = isLegacy ? skillsDir : (isDisabled ? SHARED_SKILLS_DIR : DISABLED_SHARED_SKILLS_DIR);
  let oldPath, newPath;
  try {
    oldPath = resolveInside(skillsDir, itemId);
    newPath = resolveInside(targetDir, newDirName);
  } catch (_) { return { ok: false, error: 'Invalid skill name' }; }
  if (!fs.existsSync(oldPath)) return { ok: false, error: 'Skill not found' };
  if (fs.existsSync(newPath)) {
    return { ok: false, error: 'A skill with that name already exists in the target state.' };
  }
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.renameSync(oldPath, newPath);
    if (isLegacy && !isDisabled) {
      const sharedLink = path.join(SHARED_SKILLS_DIR, itemId);
      try { if (isInside(SHARED_SKILLS_DIR, sharedLink) && fs.lstatSync(sharedLink).isSymbolicLink()) fs.unlinkSync(sharedLink); } catch (_) {}
    }
    if (isLegacy && isDisabled) {
      const sharedLink = path.join(SHARED_SKILLS_DIR, newDirName);
      try { fs.symlinkSync(newPath, sharedLink, process.platform === 'win32' ? 'junction' : 'dir'); } catch (_) {}
    }
    prepareSharedSkills();
    return {
      ok: true,
      source: isDisabled ? 'shared' : 'shared-disabled',
      id: newDirName,
      dirName: newDirName,
      disabled: !isDisabled,
    };
  } catch (err) { return { ok: false, error: err.message }; }
});

// ─── Plugins (agent-CLI plugin registry) ────────────────────────────────────
//
// Reads come straight from the registry files on disk (instant, no
// subprocess). Mutations shell out to the agent CLI so it remains the
// single writer of its own registry. Only agents with a plugin system
// are supported; everything else gets a graceful supported:false,
// mirroring sessions:list. Claude and Copilot both expose plugins, but
// their on-disk registries and supported verbs differ.

const Plugins = require('./lib/plugins');

const PLUGIN_CLI_TIMEOUT_MS = 180000; // installs may git-clone
const PLUGIN_CLI_OUTPUT_CAP = 65536;

function copilotCacheDir() {
  if (process.env.COPILOT_CACHE_HOME) return process.env.COPILOT_CACHE_HOME;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'copilot');
  const base = process.env.XDG_CACHE_HOME || path.join(HOME, '.cache');
  return path.join(base, 'copilot');
}

function activePluginContext() {
  const agent = agentBaseName(activeAgentCommand());
  if (agent === 'claude') return { agent, dir: CLAUDE_DIR, cacheDir: '' };
  if (agent === 'copilot') return { agent, dir: COPILOT_DIR, cacheDir: copilotCacheDir() };
  return null;
}

// Resolve a validated installed plugin's install path, confined to the plugins
// root. Returns null when unknown or outside the root.
function pluginInstallPath(id) {
  if (!Plugins.isSafePluginId(id)) return null;
  const ctx = activePluginContext();
  if (!ctx) return null;
  const inst = Plugins.readInstalled(ctx.dir, ctx.agent, ctx.cacheDir).find((p) => p.id === id);
  if (!inst || !inst.installPath) return null;
  if (!Plugins.isInsidePluginsRoot(ctx.dir, inst.installPath, ctx.agent)) return null;
  return inst.installPath;
}

ipcMain.handle('plugins:list', () => {
  const ctx = activePluginContext();
  if (!ctx) return { ok: true, supported: false, plugins: [] };
  return {
    ok: true,
    supported: true,
    agent: ctx.agent,
    capabilities: Plugins.pluginCapabilities(ctx.agent),
    plugins: Plugins.readInstalled(ctx.dir, ctx.agent, ctx.cacheDir),
  };
});

ipcMain.handle('plugins:catalog', () => {
  const ctx = activePluginContext();
  if (!ctx) return { ok: true, supported: false, catalog: [] };
  return {
    ok: true,
    supported: true,
    agent: ctx.agent,
    capabilities: Plugins.pluginCapabilities(ctx.agent),
    catalog: Plugins.readCatalog(ctx.dir, ctx.agent, ctx.cacheDir),
  };
});

ipcMain.handle('plugins:run', (_e, payload = {}) => {
  const ctx = activePluginContext();
  if (!ctx) return { ok: false, error: 'the active agent has no plugin system' };
  const verb = String(payload.action || '');
  // buildPluginCliArgs owns the verb allowlist and the id validation
  // (isSafePluginId); null means one of them failed. The id rides as a single
  // argv element with no shell.
  const argv = Plugins.buildPluginCliArgs(ctx.agent, verb, String(payload.id || ''));
  if (!argv) return { ok: false, error: 'invalid plugin action or identifier' };
  const cmd = activeAgentCommand().split(/\s+/)[0];
  if (!isAllowedAgentCommand(cmd)) return { ok: false, error: `agent command "${cmd}" is not allowlisted` };
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (res) => { if (!done) { done = true; resolve(res); } };
    let child;
    try {
      child = spawn(cmd, argv, { cwd: HOME, env: process.env, shell: false });
    } catch (err) {
      return finish({ ok: false, error: err.message });
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish({ ok: false, error: `plugin ${verb} timed out`, output: out });
    }, PLUGIN_CLI_TIMEOUT_MS);
    const collect = (d) => { if (out.length < PLUGIN_CLI_OUTPUT_CAP) out += String(d); };
    if (child.stdout) child.stdout.on('data', collect);
    if (child.stderr) child.stderr.on('data', collect);
    child.on('error', (err) => { clearTimeout(timer); finish({ ok: false, error: err.message, output: out }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code === 0
        ? { ok: true, output: out }
        : { ok: false, error: `plugin ${verb} exited with code ${code}`, output: out });
    });
  });
});

ipcMain.handle('plugins:files', (_e, payload = {}) => {
  const installPath = pluginInstallPath(String(payload.id || ''));
  if (!installPath) return { ok: false, error: 'plugin not found' };
  return { ok: true, files: Plugins.listPluginFiles(installPath) };
});

ipcMain.handle('plugins:readFile', (_e, payload = {}) => {
  const installPath = pluginInstallPath(String(payload.id || ''));
  if (!installPath) return { ok: false, error: 'plugin not found' };
  let abs;
  try { abs = resolveInside(installPath, String(payload.relPath || '')); }
  catch (_) { return { ok: false, error: 'invalid file path' }; }
  // Confine to the plugin dir, then read through one descriptor.
  if (!realPathInside(abs, installPath)) return { ok: false, error: 'file not found' };
  let fd;
  try { fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (_) { return { ok: false, error: 'file not found' }; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, error: 'not a regular file' };
    if (!Plugins.isEditableFile(abs, st.size)) return { ok: false, error: 'file is binary or too large to edit' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) { return { ok: false, error: err.message }; }
  finally { fs.closeSync(fd); }
});

ipcMain.handle('plugins:writeFile', (_e, payload = {}) => {
  const installPath = pluginInstallPath(String(payload.id || ''));
  if (!installPath) return { ok: false, error: 'plugin not found' };
  const content = typeof payload.content === 'string' ? payload.content : null;
  if (content == null) return { ok: false, error: 'content required' };
  if (Buffer.byteLength(content, 'utf8') > Plugins.MAX_FILE_BYTES) {
    return { ok: false, error: 'content too large' };
  }
  let abs;
  try { abs = resolveInside(installPath, String(payload.relPath || '')); }
  catch (_) { return { ok: false, error: 'invalid file path' }; }
  if (!Plugins.isEditableName(abs)) return { ok: false, error: 'file type is not editable' };
  if (!realPathInside(abs, installPath)) return { ok: false, error: 'file not found' };
  let fd;
  try { fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)); }
  catch (_) { return { ok: false, error: 'file not found' }; }
  try {
    if (!fs.fstatSync(fd).isFile()) return { ok: false, error: 'not a regular file' };
    fs.writeFileSync(fd, content);
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
  finally { fs.closeSync(fd); }
});

ipcMain.handle('plugins:openFolder', (_e, payload = {}) => {
  const installPath = pluginInstallPath(String(payload.id || ''));
  if (!installPath) return { ok: false, error: 'plugin not found' };
  shell.openPath(installPath);
  return { ok: true };
});

// Decode an encoded project dir name back to a real on-disk path. The CLI's
// encoding turns '/' into '-', so a directory name containing a literal dash
// reads the same as a separator. Try the all-slash interpretation first, then BFS
// over "merge adjacent segments with a dash" combinations and return the first
// that exists.
const projectPathCache = new Map();
function decodeProjectPath(encoded) {
  if (!encoded) return '';
  if (projectPathCache.has(encoded)) return projectPathCache.get(encoded);

  const naive = '/' + encoded.replace(/^-/, '').replace(/-/g, '/');
  if (fs.existsSync(naive)) { projectPathCache.set(encoded, naive); return naive; }

  const inner = encoded.replace(/^-/, '');
  const parts = inner.split('-');
  const queue = [parts];
  const seen = new Set();
  while (queue.length) {
    const arr = queue.shift();
    const key = arr.join('§');
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = '/' + arr.join('/');
    try { if (fs.existsSync(candidate)) { projectPathCache.set(encoded, candidate); return candidate; } } catch (_) {}
    for (let i = 0; i < arr.length - 1; i++) {
      const next = [...arr.slice(0, i), arr[i] + '-' + arr[i + 1], ...arr.slice(i + 2)];
      queue.push(next);
    }
  }
  // Fallback: return naive form (won't exist, but at least readable)
  projectPathCache.set(encoded, naive);
  return naive;
}

// Read up to N bytes of a file from offset 0
function readHead(filePath, bytes) {
  const buf = Buffer.alloc(bytes);
  const fd = fs.openSync(filePath, 'r');
  const n = fs.readSync(fd, buf, 0, bytes, 0);
  fs.closeSync(fd);
  return buf.toString('utf8', 0, n);
}

// Agents append a title entry to the transcript once the conversation earns a
// name, and further entries as they refine it. Both land wherever the
// conversation had reached, which in a long session is far past the head.
//
// Scan forward from wherever the last read stopped and keep the newest title, so
// a poll costs the bytes appended since the previous poll rather than the size of
// the whole transcript.
//
// The shape of the entry differs per CLI, so a dialect supplies a cheap
// substring to prefilter lines on and an extractor to pull the title out.
const TITLE_DIALECTS = Object.freeze({
  // claude: {"type":"ai-title","aiTitle":"..."}
  claude: {
    marker: '"ai-title"',
    extract: (o) => (o && o.type === 'ai-title' && typeof o.aiTitle === 'string' ? o.aiTitle : ''),
  },
  // gemini: {"$set":{"summary":"...", ...}}
  gemini: {
    marker: '"$set"',
    extract: (o) => (o && o.$set && typeof o.$set.summary === 'string' ? o.$set.summary : ''),
  },
});

const titleScanCache = new Map(); // `${dialect}:${path}` -> { size, mtimeMs, scanned, title }
const TITLE_CACHE_MAX = 1000;

// Per-file facts for the sessions:list poll, which stats every transcript on
// disk each tick. One entry per path, valid while the size and mtime hold, so
// an unchanged transcript is classified and read once, across launches too.
const sessionFacts = createFileFactsCache({
  file: path.join(CONFIG_DIR, 'session-cache.json'),
  max: 12000,
  carry: ['aiTitle', 'titleEnd', 'last', 'lastEnd'],
});
// How many claude chats one listing returns by default, and at most.
const SESSION_LIST_CAP = 300;
const SESSION_LIST_MAX = 20000;
function sessionFileReads(fullPath, st) {
  return sessionFacts.reads(fullPath, st);
}

// A claude transcript's latest ai-title and last turn time, read newest first
// from the end. A file that only grew is searched in its new bytes alone.
function* claudeTailFacts(fullPath, rc) {
  if (rc.aiTitle !== undefined && rc.last !== undefined && rc.titleEnd === rc.size && rc.lastEnd === rc.size) return rc;
  let fd;
  try { fd = fs.openSync(fullPath, 'r'); } catch (_) { return rc; }
  try {
    const size = fs.fstatSync(fd).size;
    const from = (end) => (typeof end === 'number' && end <= size ? end : 0);
    const title = yield* lastLineMatchSteps(fs, fd, size, TITLE_DIALECTS.claude.marker, (line) => {
      try { return String(TITLE_DIALECTS.claude.extract(JSON.parse(line)) || '').trim() || null; } catch (_) { return null; }
    }, from(rc.titleEnd));
    const turn = yield* lastLineMatchSteps(fs, fd, size, '"timestamp"', turnLineMs, from(rc.lastEnd));
    rc.aiTitle = title.value !== null ? title.value : (from(rc.titleEnd) ? rc.aiTitle || '' : '');
    rc.titleEnd = title.end;
    rc.last = turn.value !== null ? turn.value : (from(rc.lastEnd) && typeof rc.last === 'number' ? rc.last : null);
    rc.lastEnd = turn.end;
    rc.size = size;
    sessionFacts.touch();
  } catch (_) {} finally { try { fs.closeSync(fd); } catch (_) {} }
  return rc;
}

function latestTranscriptTitle(fullPath, dialectName) {
  const dialect = TITLE_DIALECTS[dialectName];
  if (!dialect) return '';

  const key = `${dialectName}:${fullPath}`;
  const prev = titleScanCache.get(key);

  // Open once and measure the descriptor, so the size and the bytes describe the
  // same file.
  let fd;
  try { fd = fs.openSync(fullPath, 'r'); } catch (_) { return ''; }

  let title = '';
  try {
    const st = fs.fstatSync(fd);
    // Resume from the previous read only when this is the same file, still
    // growing. A file that shrank was replaced, so start over.
    const resumable = prev && st.size >= prev.size;
    let scanned = resumable ? prev.scanned : 0;
    title = resumable ? prev.title : '';

    if (scanned < st.size) {
      const len = st.size - scanned;
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, scanned);
      const text = buf.toString('utf8', 0, n);
      // A read can land mid-line, so only consume up to the last newline and
      // leave the remainder for the next pass.
      const lastNl = text.lastIndexOf('\n');
      if (lastNl >= 0) {
        for (const line of text.slice(0, lastNl).split('\n')) {
          // Cheap prefilter: parsing every line of a large transcript is the
          // expensive part, and only these carry a title.
          if (line.indexOf(dialect.marker) === -1) continue;
          try {
            const found = String(dialect.extract(JSON.parse(line)) || '').trim();
            if (found) title = found;
          } catch (_) { /* a partial or malformed line is not a title */ }
        }
        scanned += Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
      }
    }

    if (titleScanCache.size > TITLE_CACHE_MAX) titleScanCache.clear();
    titleScanCache.set(key, { size: st.size, mtimeMs: st.mtimeMs, scanned, title });
    return title;
  } catch (_) {
    return title;
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
}

function latestAiTitle(fullPath) {
  return latestTranscriptTitle(fullPath, 'claude');
}

// ─── gemini sessions ────────────────────────────────────────────────────────
// gemini keeps one directory per project under ~/.gemini/tmp/<name>/, holding a
// .project_root naming the cwd and chats/session-<stamp>-<short-id>.jsonl per
// session. A session file opens with a header line carrying sessionId and
// startTime, then appends message entries, and writes its generated name into a
// {"$set":{"summary":"..."}} entry once the conversation earns one.
const GEMINI_DIR = path.join(HOME, '.gemini');

function geminiProjectRoot(projectDir) {
  try { return fs.readFileSync(path.join(projectDir, '.project_root'), 'utf8').trim(); }
  catch (_) { return ''; }
}

// First real user turn, used as the title until gemini writes its summary. The
// content is an array of parts, matching the transcript on disk.
function geminiFirstUserMessage(fullPath) {
  try {
    for (const line of readHead(fullPath, 32768).split('\n')) {
      if (!line.trim() || line.indexOf('"user"') === -1) continue;
      let o;
      try { o = JSON.parse(line); } catch (_) { continue; }
      if (!o || o.type !== 'user') continue;
      const c = o.content;
      let text = '';
      if (typeof c === 'string') text = c;
      else if (Array.isArray(c)) {
        const part = c.find((p) => p && typeof p.text === 'string' && p.text.trim());
        if (part) text = part.text;
      }
      text = String(text || '').replace(/\s+/g, ' ').trim();
      // Slash commands are not a conversation, so keep looking for a real turn.
      if (text && !text.startsWith('/')) return text.slice(0, 120);
    }
  } catch (_) { /* an unreadable transcript simply has no title */ }
  return '';
}

function listGeminiSessions(opts = {}) {
  const root = path.join(GEMINI_DIR, 'tmp');
  let projects = [];
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch (_) { return []; }

  const out = [];
  for (const proj of projects) {
    const projDir = path.join(root, proj.name);
    const cwd = geminiProjectRoot(projDir);
    const chatsDir = path.join(projDir, 'chats');
    let files = [];
    try { files = fs.readdirSync(chatsDir).filter((f) => f.endsWith('.jsonl')); }
    catch (_) { continue; }

    for (const f of files) {
      const fullPath = path.join(chatsDir, f);
      let st;
      try { st = fs.statSync(fullPath); } catch (_) { continue; }
      if (!st.isFile()) continue;

      let head = null;
      try { head = JSON.parse(readHead(fullPath, 4096).split('\n')[0] || 'null'); } catch (_) { head = null; }
      const id = head && typeof head.sessionId === 'string' ? head.sessionId : '';
      if (!id) continue;

      const summary = latestTranscriptTitle(fullPath, 'gemini');
      const firstMessage = withoutBrainContext(geminiFirstUserMessage(fullPath));
      // A transcript with no turn in it belongs to a chat that was opened and
      // closed without a word. It is not history, and callers that only need
      // history skip it. Resume-index and live-tab discovery pass includeEmpty
      // because both address sessions by position or by launch time.
      const hasContent = st.size > 0 && !!(summary || firstMessage);
      if (!hasContent && opts.includeEmpty !== true) continue;
      const startedMs = Date.parse((head && head.startTime) || '') || st.birthtimeMs || st.mtimeMs;

      out.push({
        id,
        project: proj.name,
        projectPath: cwd,
        originalCwd: cwd,
        path: fullPath,
        title: (summary || firstMessage || 'New Gemini chat').slice(0, 120),
        // True only for a name gemini generated, never the first-message fallback,
        // so a tab keeps its pending state until the session really earns a name.
        named: !!summary,
        firstMessage: firstMessage || summary || '',
        hasContent,
        startedISO: new Date(startedMs).toISOString(),
        startedMs,
        sizeBytes: st.size,
        mtime: st.mtimeMs,
      });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

// gemini resumes by position, not by id: `--resume <n>` where n indexes the
// project's sessions oldest-first, as `gemini --list-sessions` prints them. The
// index therefore has to be computed against the current list, since a new
// session shifts nothing but a deleted one would.
function geminiResumeIndex(sessionId, cwd) {
  const mine = listGeminiSessions({ includeEmpty: true })
    .filter((s) => !cwd || !s.originalCwd || s.originalCwd === cwd)
    .sort((a, b) => a.startedMs - b.startedMs);
  const at = mine.findIndex((s) => s.id === sessionId);
  return at === -1 ? 0 : at + 1;
}

// Parse the head of a claude session JSONL for the fields Husk titles a
// session by: claude's own ai-title, the first user message, a queued prompt,
// the start timestamp, and the original working directory. Returns null if the
// file cannot be read.
// True when a user-message body is a slash-command or system wrapper rather
// than a human sentence, so title derivation can skip it.
function isCommandWrapperText(t) {
  if (!t) return true;
  return /^<\/?(local-)?command[-a-z]*/i.test(t)
    || /^<command-(name|message|args)>/i.test(t)
    || /^<local-command-/i.test(t)
    || /^<system-reminder/i.test(t)
    || /^<user-prompt-submit-hook/i.test(t)
    || /^Caveat:/i.test(t);
}
function parseSessionHead(fullPath) {
  // The title is the one field that is not in the head: it is appended once the
  // conversation earns a name, so it is read from the whole transcript. The rest
  // describe how the session opened and are always in the first entries.
  let aiTitle = latestAiTitle(fullPath);
  let userMessage = ''; let queueContent = '';
  let startedISO = ''; let originalCwd = '';
  // An interactive session opens with the terminal preamble the CLI writes when
  // a person is driving it. One-shot helper runs (title generation, hooks that
  // summarise a conversation) land in the same project directory with the same
  // cwd and a fresh timestamp, but never emit that preamble.
  let interactive = false;
  try {
    const text = readHead(fullPath, 32768);
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch (_) { continue; }
      if (obj.type === 'mode' || obj.type === 'permission-mode' || obj.type === 'file-history-snapshot') interactive = true;
      if (!startedISO && obj.timestamp) startedISO = obj.timestamp;
      if (!originalCwd && typeof obj.cwd === 'string') originalCwd = obj.cwd;
      if (!userMessage && obj.type === 'user' && obj.message) {
        const c = obj.message.content;
        let text = '';
        if (typeof c === 'string') text = c.trim();
        else if (Array.isArray(c)) {
          const tp = c.find((p) => p && p.type === 'text' && typeof p.text === 'string');
          if (tp) text = tp.text.trim();
        }
        // Skip slash-command and system wrappers (e.g. "<local-command-...>",
        // "<command-name>", a caveat banner, a system-reminder), which are not
        // human messages, and keep scanning for a real one.
        if (text && !isCommandWrapperText(text)) userMessage = withoutBrainContext(text).trim() || userMessage;
      }
      if (!queueContent && obj.type === 'queue-operation' && typeof obj.content === 'string') queueContent = withoutBrainContext(obj.content).trim();
      if (interactive && aiTitle && startedISO && userMessage && originalCwd) break;
    }
  } catch (_) { return null; }
  if (!aiTitle && !userMessage) {
    try { userMessage = deepFirstUserMessage(fs, fullPath, fs.statSync(fullPath).size, { skip: isCommandWrapperText }); } catch (_) { userMessage = ''; }
  }
  return { aiTitle, userMessage, queueContent, startedISO, originalCwd, interactive };
}

// The display title a session would show, given its parsed head fields. Same
// priority the Sessions list uses: ai-title, else first user message, else a
// queued prompt.
function sessionTitleFrom(info) {
  if (!info) return '';
  return (info.aiTitle || info.userMessage || info.queueContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

// The active agent program name (first token of the configured command,
// lowercased): 'claude', 'copilot', 'codex', 'aider', etc. Husk is
// tool-agnostic, so anything that reads agent-specific state keys off this.
function activeAgentName() {
  const base = agentBaseName(config.agentCommand || 'claude');
  // A claude-* alias (claude-work, claude-test) is the real claude under another
  // name, same as transportFor treats it. Return 'claude' so the session, title,
  // chat-control and background-agent paths that key on the dialect work for it.
  if (base === 'claude' || /^claude[-_]/.test(base)) return 'claude';
  return base;
}

// Parse a copilot session's workspace.yaml (a flat key: value file) into an
// object. Returns null if it cannot be read.
// Copilot session state is polled from several places (title sync, Recent list,
// stats), so both readers below are cached on file identity (size + mtime):
// unchanged files parse once, and a poll cycle degrades to stat() calls.
const copilotWorkspaceCache = new Map(); // dir -> { sig, ws }
const copilotTitleCache = new Map(); // dir -> { sig, value }
const COPILOT_CACHE_MAX = 4000;

function readCopilotWorkspace(dir) {
  const yamlPath = path.join(dir, 'workspace.yaml');
  // The cache signature and the contents both come from one descriptor.
  let fd;
  try { fd = fs.openSync(yamlPath, 'r'); } catch (_) { return null; }
  try {
    const st = fs.fstatSync(fd);
    const sig = `${st.size}:${st.mtimeMs}`;
    const hit = copilotWorkspaceCache.get(dir);
    if (hit && hit.sig === sig) return hit.ws;
    const text = fs.readFileSync(fd, 'utf8');
    const o = {};
    for (const line of text.split('\n')) {
      const m = line.match(/^([A-Za-z_]+):\s*(.*)$/);
      if (m) o[m[1]] = m[2].trim();
    }
    if (copilotWorkspaceCache.size > COPILOT_CACHE_MAX) copilotWorkspaceCache.clear();
    copilotWorkspaceCache.set(dir, { sig, ws: o });
    return o;
  } catch (_) { return null; }
  finally { try { fs.closeSync(fd); } catch (_) {} }
}

function readCopilotSessionTitle(dir) {
  try {
    const eventsPath = path.join(dir, 'events.jsonl');
    const fd = fs.openSync(eventsPath, 'r');
    try {
      const CAP = 192 * 1024;
      const st = fs.fstatSync(fd);
      const sz = st.size;
      const sig = `${sz}:${st.mtimeMs}`;
      const hit = copilotTitleCache.get(dir);
      if (hit && hit.sig === sig) return hit.value;
      const len = Math.min(sz, CAP);
      const b = Buffer.alloc(len);
      fs.readSync(fd, b, 0, len, 0);
      const raw = b.toString('utf8');
      // An autopilot run is one whose own user turn opens with a marker.
      const value = { ...deriveCopilotSessionTitleFromEventsText(raw), autopilot: copilotUserMessages(raw).some(isAutopilotCopilotText) };
      if (copilotTitleCache.size > COPILOT_CACHE_MAX) copilotTitleCache.clear();
      copilotTitleCache.set(dir, { sig, value });
      return value;
    } finally { fs.closeSync(fd); }
  } catch (_) {
    return { title: '', firstMessage: '', generatedTitle: '', sawAssistant: false, autopilot: false };
  }
}

// Copilot bumps workspace.yaml's updated_at whenever a session is merely
// reopened, which would wrongly jump an untouched chat to the top of the list.
// Derive activity from the last real conversation turn in the event log instead;
// opening a session only appends session.*/tool.* events, never a message.
// shortcut: scans the last 512 KB of the log, upgrade if a session can trail more
// than that in tool/hook events after its final message.
const copilotActivityCache = new Map(); // dir -> { sig, ms }
function copilotLastTurnMs(dir) {
  let fd;
  try { fd = fs.openSync(path.join(dir, 'events.jsonl'), 'r'); } catch (_) { return 0; }
  try {
    const st = fs.fstatSync(fd);
    const sig = `${st.size}:${st.mtimeMs}`;
    const hit = copilotActivityCache.get(dir);
    if (hit && hit.sig === sig) return hit.ms;
    const start = Math.max(0, st.size - 512 * 1024);
    const b = Buffer.alloc(st.size - start);
    fs.readSync(fd, b, 0, b.length, start);
    const lines = b.toString('utf8').split('\n');
    let ms = 0;
    // Iterate from the end: the file ends with a complete line, so the last
    // message line parses even though the window's first line may be truncated.
    for (let i = lines.length - 1; i >= 0; i--) {
      const ln = lines[i];
      if (ln.indexOf('"timestamp"') === -1) continue;
      if (ln.indexOf('"user.message"') === -1 && ln.indexOf('"assistant.message"') === -1) continue;
      try {
        const o = JSON.parse(ln);
        if (o && (o.type === 'user.message' || o.type === 'assistant.message') && typeof o.timestamp === 'string') {
          const t = Date.parse(o.timestamp);
          if (isFinite(t)) { ms = t; break; }
        }
      } catch (_) {}
    }
    if (copilotActivityCache.size > COPILOT_CACHE_MAX) copilotActivityCache.clear();
    copilotActivityCache.set(dir, { sig, ms });
    return ms;
  } catch (_) { return 0; } finally { try { fs.closeSync(fd); } catch (_) {} }
}

function isAutopilotCopilotText(text) {
  const t = String(text || '').trim().replace(/^\|-\s*/, '').trim();
  return /^\[AUTONOMOUS MODE\]/.test(t)
    || /^\[COLLAB TEAM\]/.test(t)
    || /^\[COLLAB INTEGRATION\]/.test(t)
    || /^You are an orchestrator planning a team of autonomous coding agents\b/.test(t)
    || /^Integrate the team's parallel work:/i.test(t)
    || /^Continue autonomously\./i.test(t)
    || /^Continue working toward the goal autonomously\./i.test(t)
    || /^No human is available to answer questions\./i.test(t);
}

function isAutopilotCopilotSession(ws, eventTitle) {
  return isAutopilotWorkspacePath(ws && ws.cwd)
    || !!(eventTitle && eventTitle.autopilot)
    || isAutopilotCopilotText(eventTitle && eventTitle.firstMessage)
    || isAutopilotCopilotText(eventTitle && eventTitle.title);
}

// List copilot sessions from <COPILOT_HOME>/session-state/<uuid>/, normalized to
// the same shape the renderer consumes for claude sessions. Copilot stores the
// cwd and timestamps in each session's workspace.yaml; names are often null,
// so derive a stable title from the event log's first user turn.
function* copilotSessionRows(opts = {}) {
  const root = path.join(COPILOT_DIR, 'session-state');
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch (_) { return opts.withMeta ? { sessions: [], hiddenAutopilot: 0 } : []; }
  const out = [];
  let hiddenAutopilot = 0;
  for (const d of dirs) {
    yield;
    const full = path.join(root, d.name);
    const ws = readCopilotWorkspace(full);
    if (!ws || !ws.id) continue;
    const eventTitle = readCopilotSessionTitle(full);
    if (isAutopilotCopilotSession(ws, eventTitle)) {
      hiddenAutopilot++;
      if (opts.includeAutopilot !== true) continue;
    }
    // Last real turn first; with none, the stable created_at, not the
    // reopen-bumped updated_at, so an untouched chat keeps its place.
    let mtime = copilotLastTurnMs(full) || Date.parse(ws.created_at) || Date.parse(ws.updated_at) || 0;
    let sizeBytes = 0;
    try { const st = fs.statSync(path.join(full, 'events.jsonl')); sizeBytes = st.size; if (!mtime) mtime = st.mtimeMs; }
    catch (_) { if (!mtime) { try { mtime = fs.statSync(full).mtimeMs; } catch (_e) {} } }
    const startedMs = Date.parse(ws.created_at) || mtime;
    const name = (ws.name && ws.name !== 'null') ? ws.name.slice(0, 120) : '';
    // The CLI creates a session directory at launch and writes events.jsonl only
    // once the conversation starts, so a chat opened and closed without a turn
    // leaves a directory that holds nothing and cannot be resumed. It is listed
    // only for callers that bind a live tab to its session.
    const hasContent = sizeBytes > 0 || !!name;
    if (!hasContent && opts.includeEmpty !== true) continue;
    const title = name || eventTitle.title || 'New Copilot chat';
    const firstMessage = eventTitle.firstMessage || name || '';
    out.push({
      id: ws.id,
      project: ws.cwd || '',
      projectPath: ws.cwd || '',
      originalCwd: ws.cwd || '',
      path: full,
      title,
      // True once the session carries a real name (the CLI's generated one or
      // a user rename), not the first-user-message fallback.
      named: !!(name || eventTitle.generatedTitle),
      firstMessage,
      // Tab discovery prefers a session that carries content, since an empty one
      // can never earn a name.
      hasContent,
      startedISO: ws.created_at || new Date(mtime || 0).toISOString(),
      startedMs,
      sizeBytes,
      mtime,
    });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  if (opts.withMeta) return { sessions: out, hiddenAutopilot };
  return out;
}

function listCopilotSessions(opts = {}) {
  return drainSessions(copilotSessionRows(opts));
}

function sameResolvedPath(a, b) {
  if (!a || !b) return false;
  try { return path.resolve(a) === path.resolve(b); }
  catch (_) { return String(a) === String(b); }
}

function findCopilotSessionForResume(id, cwd) {
  const want = String(id || '');
  if (!want) return null;
  const targetCwd = String(cwd || '');
  const list = listCopilotSessions({ includeAutopilot: true, includeEmpty: true });
  return list.find((s) => {
    if (!s || s.id !== want) return false;
    return !targetCwd || !s.originalCwd || sameResolvedPath(s.originalCwd, targetCwd);
  }) || null;
}

// The id, folder, start and first typed message of a codex rollout. The first
// typed message sits after the tool and instruction preamble.
function codexHeadFacts(fullPath) {
  let id = path.basename(fullPath).replace(/\.jsonl$/, '').split('_')[0];
  let project = '';
  let startedISO = '';
  let title = '';
  // A rollout a running session spawned for a subagent or forked from another
  // thread is not a conversation the user started; it inherits the parent's
  // first message, so listing it would duplicate that session in the column.
  let subagent = false;
  for (const line of readHead(fullPath, 262144).split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch (_) { continue; }
    const payload = row && row.payload || {};
    if (!title && row.type === 'response_item' && payload.type === 'message' && payload.role === 'user' && Array.isArray(payload.content)) {
      const text = payload.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join(' ').trim();
      // Context blocks the CLI injects open with a tag; a typed message does not.
      if (text && !text.startsWith('<')) title = withoutBrainContext(text).trim();
    }
    if (row.type === 'session_meta') {
      if (payload.id) id = String(payload.id);
      if (payload.cwd) project = String(payload.cwd);
      if (payload.timestamp) startedISO = String(payload.timestamp);
      if (payload.source && typeof payload.source === 'object' && payload.source.subagent) subagent = true;
    }
    if (!title && row.type === 'event_msg' && payload.type === 'user_message') {
      title = withoutBrainContext(String(payload.message || '')).trim();
    }
  }
  return { id, project, startedISO, title: title.slice(0, 2000), subagent };
}

// Codex stores each conversation as a rollout JSONL under
// ~/.codex/sessions/YYYY/MM/DD. Keep this reader display-only: Husk does not
// rewrite Codex's transcript or rely on its internal SQLite index.
function listCodexSessions() {
  const codexHome = process.env.CODEX_HOME || path.join(HOME, '.codex');
  const roots = [path.join(codexHome, 'sessions'), path.join(codexHome, 'archived_sessions')];
  const files = [];
  const walk = (dir, depth = 0) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory() && depth < 4) walk(fullPath, depth + 1);
      else if (ent.isFile() && ent.name.endsWith('.jsonl')) files.push(fullPath);
    }
  };
  for (const root of roots) walk(root);

  const out = [];
  for (const fullPath of files) {
    let st;
    try { st = fs.statSync(fullPath); } catch (_) { continue; }
    if (!st.isFile() || st.size === 0) continue;
    let head;
    try {
      head = sessionFacts.fill(sessionFileReads(fullPath, st), 'codex', () => codexHeadFacts(fullPath));
    } catch (_) { continue; }
    const { id, project, startedISO, title, subagent } = head;
    if (subagent) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{3,120}$/.test(id)) continue;
    const startedMs = Date.parse(startedISO) || st.ctimeMs || st.mtimeMs;
    out.push({
      id, project, projectPath: project, originalCwd: project, path: fullPath,
      title: title.replace(/\s+/g, ' ').slice(0, 120) || 'Codex session',
      named: false, firstMessage: title, startedISO: startedISO || new Date(startedMs).toISOString(),
      startedMs, sizeBytes: st.size, mtime: st.mtimeMs,
    });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

// List saved sessions from every agent Husk can read, each row tagged with its
// owner. Husk is tool-agnostic: the source
// (and on-disk format) depends on which CLI is active. claude keeps JSONL
// transcripts under ~/.claude/projects; copilot keeps per-session folders under
// <COPILOT_HOME>/session-state; codex keeps rollout JSONL under ~/.codex/sessions.
// Agents we do not yet read return supported:false so the UI can say so instead
// of erroring.
const SESSION_LIST_AGENTS = ['claude', 'copilot', 'codex', 'gemini'];
// realCwd is the folder the session ran in with links resolved, so one project
// reached by two paths matches itself. cwdMissing marks a folder that is gone,
// whose resolved path is only a guess.
function placeSession(s, agent) {
  const cwd = s.originalCwd || s.projectPath;
  const cwdMissing = !!cwd && !fs.existsSync(cwd);
  return { ...s, agent, realCwd: cwdMissing ? '' : realSessionPath(cwd), cwdMissing };
}

// One listing at a time per request shape; a poll that arrives mid-listing
// shares it.
const sessionListInflight = new Map();
let sessionFactsSaveTimer = null;
ipcMain.handle('sessions:list', (_e, opts = {}) => {
  const key = JSON.stringify(opts || {});
  if (!sessionListInflight.has(key)) {
    const p = listAllSessions(opts || {}).finally(() => {
      sessionListInflight.delete(key);
      clearTimeout(sessionFactsSaveTimer);
      sessionFactsSaveTimer = setTimeout(() => { sessionFacts.save().catch(() => {}); }, 1500);
    });
    sessionListInflight.set(key, p);
  }
  return sessionListInflight.get(key);
});
app.on('before-quit', () => { clearTimeout(sessionFactsSaveTimer); sessionFacts.save().catch(() => {}); });

async function listAllSessions(opts) {
  await sessionFacts.load();
  const primary = await listAgentSessions(opts);
  const decorate = (r, name) => (r.sessions || []).map((s) => placeSession(s, name));
  const hiddenClis = new Set(Array.isArray(config.hiddenClis) ? config.hiddenClis : []);
  if (opts.selectedOnly === true) {
    return { ...primary, currentRealCwd: realSessionPath(activePtyCwd), sessions: hiddenClis.has(primary.agent) ? [] : decorate(primary, primary.agent) };
  }
  const sessions = [];
  let hidden = 0;
  for (const name of SESSION_LIST_AGENTS) {
    if (hiddenClis.has(name)) continue;
    let r = null;
    try { r = name === primary.agent ? primary : await listAgentSessions({ agent: name }); } catch (_) { continue; }
    hidden += Number(r.hiddenAutopilotSessions || 0);
    sessions.push(...decorate(r, name));
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return {
    ...primary,
    supported: true,
    // False when the selected tool keeps no session list Husk reads.
    agentSupported: primary.supported !== false,
    currentCwd: activePtyCwd || '',
    currentRealCwd: realSessionPath(activePtyCwd),
    sessions,
    hiddenAutopilotSessions: hidden,
  };
}

async function listAgentSessions(opts = {}) {
  // The list follows the agent the caller is using (the active chat tab), not
  // just the configured default, so a copilot or gemini chat's sessions show up
  // too. A claude-* alias counts as claude. A non-empty agent request names the
  // agent to list; an empty/missing one means "use the configured default"
  // (agentBaseName('') is 'claude', so only map through it when a name was sent).
  const raw = opts && typeof opts.agent === 'string' ? opts.agent.trim() : '';
  const req = raw ? agentBaseName(raw) : '';
  const reqAgent = (req === 'claude' || /^claude[-_]/.test(req)) ? 'claude' : req;
  const agent = reqAgent || activeAgentName();
  if (agent === 'copilot') {
    const listed = await drainSessionsPaced(copilotSessionRows({ withMeta: true }));
    return {
      ok: true,
      agent,
      supported: true,
      sessionsDir: path.join(COPILOT_DIR, 'session-state'),
      currentCwd: activePtyCwd || '',
      sessions: listed.sessions,
      hiddenAutopilotSessions: listed.hiddenAutopilot,
    };
  }
  if (agent === 'gemini') {
    return {
      ok: true,
      agent,
      supported: true,
      sessionsDir: path.join(GEMINI_DIR, 'tmp'),
      currentCwd: activePtyCwd || '',
      sessions: listGeminiSessions(),
      hiddenAutopilotSessions: 0,
    };
  }
  if (agent === 'codex') {
    const codexHome = process.env.CODEX_HOME || path.join(HOME, '.codex');
    return {
      ok: true,
      agent,
      supported: true,
      sessionsDir: path.join(codexHome, 'sessions'),
      currentCwd: activePtyCwd || '',
      sessions: listCodexSessions(),
      hiddenAutopilotSessions: 0,
    };
  }
  if (agent !== 'claude') {
    return { ok: true, agent, supported: false, sessionsDir: '', sessions: [] };
  }
  // A missing projects dir just means no sessions yet (a fresh install, or a
  // machine that has never run claude) and lists as empty.
  const projectsDir = path.join(CLAUDE_DIR, 'projects');

  // Chats only, newest first. A print run or an autopilot worktree is dropped
  // before it can take a place under the cap.
  let hiddenAutopilot = 0;
  const cap = Math.min(SESSION_LIST_MAX, Math.max(SESSION_LIST_CAP, Number(opts.limit) || 0));
  const top = await drainSessionsPaced(claudeTranscripts(projectsDir, {
    cap,
    reads: sessionFileReads,
    accept: ({ id, project, scan }) => {
      // Husk's own chats are recorded as it opens them and are kept whatever
      // their turns are marked.
      if (scan.oneShot && !chatSessionRegistry.has(id)) return false;
      if (isAutopilotWorkspacePath(scan.originalCwd || decodeProjectPath(project))) { hiddenAutopilot++; return false; }
      return true;
    },
  }));

  const out = [];
  let since = Date.now();
  for (const { id, project: projName, fullPath, st, scan } of top) {
    if (Date.now() - since > 10) { await new Promise((resolve) => setImmediate(resolve)); since = Date.now(); }
    const rc = await drainSessionsPaced(claudeTailFacts(fullPath, sessionFileReads(fullPath, st)));
    {
      // The title comes from the whole transcript: it is appended once the
      // conversation earns a name, which for a long session is far past the head.
      const aiTitle = rc.aiTitle || '';
      const { startedISO, queueContent, originalCwd, headComplete } = scan;
      let userMessage = scan.userMessage;

      // A first line longer than the head window hides the first message from it.
      if (!aiTitle && !userMessage && !headComplete) {
        userMessage = sessionFacts.fill(rc, 'deep', () => deepFirstUserMessage(fs, fullPath, st.size, { skip: isCommandWrapperText }).slice(0, 400));
      }
      const firstMessage = (aiTitle || userMessage || queueContent || '').slice(0, 220);

      const sessionStartMs = startedISO ? Date.parse(startedISO) : st.mtimeMs;

      // Authoritative cwd is what the JSONL recorded; fall back to decoded project name
      const cwdAuthoritative = originalCwd || decodeProjectPath(projName);

      out.push({
        id,
        project: projName,
        projectPath: cwdAuthoritative,
        originalCwd: originalCwd || '',
        path: fullPath,
        title: firstMessage,
        // True once the transcript carries a generated title, not just the
        // first user message standing in for one.
        named: !!aiTitle,
        firstMessage: firstMessage || '',
        startedISO: startedISO || new Date(st.mtimeMs).toISOString(),
        startedMs: sessionStartMs,
        sizeBytes: st.size,
        // Last-activity from the transcript's final entry; tracks real activity
        // more reliably than the file mtime. When a transcript carries no human
        // turn at all (an SDK sidecar), fall back to its birth time, not its
        // mtime: reopening a session rewrites metadata lines and bumps the mtime,
        // which would wrongly jump an untouched chat to the top as "now".
        mtime: typeof rc.last === 'number' ? rc.last : (st.birthtimeMs || st.mtimeMs),
      });
    }
  }

  // Deduplicate Claude's shadow/sidecar JSONL files: one conversation can persist
  // several (queue snapshots, resume shadows) sharing the same first user prompt
  // and ai-title. Group by (project, title, firstMessage) and keep the largest,
  // since the canonical session grows past its shadows.
  const dedup = new Map();
  for (const s of out) {
    const key = `${s.project}${(s.title || '').toLowerCase()}${(s.firstMessage || '').slice(0, 200).toLowerCase()}${s.startedISO || ''}`;
    const cur = dedup.get(key);
    if (!cur || s.sizeBytes > cur.sizeBytes
        || (s.sizeBytes === cur.sizeBytes && s.mtime > cur.mtime)) {
      dedup.set(key, s);
    }
  }
  const deduped = [...dedup.values()].sort((a, b) => b.mtime - a.mtime);
  // currentCwd is the live working directory of the active chat. The renderer
  // uses it to scope the rail's Recent list to this project, so only this
  // project's sessions appear there.
  return {
    ok: true,
    agent: 'claude',
    supported: true,
    sessionsDir: projectsDir,
    currentCwd: activePtyCwd || '',
    sessions: deduped,
    hiddenAutopilotSessions: hiddenAutopilot,
    // Transcripts past the cap, not yet read; the list can be asked for more.
    olderUnread: top.older || 0,
  };
}

// Resolve the agent-session title for a LIVE chat tab so the tab can show the
// same name the Sessions list shows instead of a generic "Chat N". Two modes:
//   knownAgentId  -> refresh the title for an already-linked session, and
//                    return a user-set custom name when one is saved.
//   huskSessionId -> discover which agent session this tab spawned, by matching
//                    the tab's resolved cwd and launch time against the claude
//                    session files, skipping ids that other tabs already own.
ipcMain.handle('sessions:resolveLiveTitle', (_e, payload = {}) => {
  const projectsDir = path.join(CLAUDE_DIR, 'projects');
  const names = (config.sessionNames && typeof config.sessionNames === 'object') ? config.sessionNames : {};
  const customFor = (id) => (Object.prototype.hasOwnProperty.call(names, id) ? names[id] : null);
  const agent = activeAgentName();

  if (agent === 'copilot') {
    const known = String((payload && payload.knownAgentId) || '');
    if (known) {
      // Known id: read exactly that session's dir instead of scanning every
      // session under session-state, since this path polls every few seconds per
      // open tab. The id is validated before it is joined onto a path.
      const custom = customFor(known);
      let hit = null;
      if (/^[A-Za-z0-9][A-Za-z0-9-]{5,80}$/.test(known)) {
        const dir = path.join(COPILOT_DIR, 'session-state', known);
        const ws = readCopilotWorkspace(dir);
        if (ws && ws.id) {
          const eventTitle = readCopilotSessionTitle(dir);
          const name = (ws.name && ws.name !== 'null') ? ws.name.slice(0, 120) : '';
          let sizeBytes = 0;
          try { sizeBytes = fs.statSync(path.join(dir, 'events.jsonl')).size; } catch (_) { sizeBytes = 0; }
          hit = {
            title: name || eventTitle.title || 'New Copilot chat',
            named: !!(name || eventTitle.generatedTitle),
            hasContent: sizeBytes > 0 || !!name,
          };
        }
      }
      if (hit || custom != null) {
        return {
          ok: true, agentId: known, custom: custom != null,
          title: custom != null ? custom : (hit ? hit.title : ''),
          named: custom != null || !!(hit && hit.named),
          // Still bound to an empty session, which cannot earn a name. Keep the
          // binding open so discovery can move the tab to the real session.
          provisional: custom == null && !(hit && hit.hasContent),
        };
      }
      return { ok: false };
    }
    // Discovery has to see empty sessions too: a tab that just launched owns one
    // until the first turn writes events.jsonl, and the provisional binding is
    // what lets the tab move to the real session once it does.
    const list = listCopilotSessions({ includeEmpty: true });
    const s = sessions.get(String((payload && payload.huskSessionId) || ''));
    if (!s || !s.cwd) return { ok: false };
    const startedAt = s.startedAt || 0;
    const exclude = new Set(Array.isArray(payload && payload.excludeAgentIds) ? payload.excludeAgentIds : []);

    // Candidates are the sessions in this tab's cwd that this tab could have
    // started. Two rules pick between them.
    //
    // The tab launches the CLI, so its session cannot predate it. Sessions that
    // started before the tab belong to an earlier chat and are only considered
    // when nothing started after it, with a little slack for clock skew.
    //
    // Prefer a session that carries content. The CLI can create several session
    // directories for one chat and write the conversation into only the last, so
    // the empty ones left behind can never earn a name.
    const candidates = [];
    for (const x of list) {
      if (exclude.has(x.id)) continue;
      if (x.originalCwd && x.originalCwd !== s.cwd) continue;
      if (isFinite(x.startedMs) && x.startedMs < startedAt - 60_000) continue;
      candidates.push(x);
    }
    if (!candidates.length) return { ok: false };
    const pick = (pool) => pool.reduce((a, b) => (!a || b.startedMs < a.startedMs ? b : a), null);
    const startedAfter = candidates.filter((x) => !isFinite(x.startedMs) || x.startedMs >= startedAt);
    const pool = startedAfter.length ? startedAfter : candidates;
    const best = pick(pool.filter((x) => x.hasContent)) || pick(pool);
    if (!best) return { ok: false };

    const custom = customFor(best.id);
    return {
      ok: true, agentId: best.id, custom: custom != null,
      title: custom != null ? custom : best.title,
      named: custom != null || !!best.named,
      // The only candidate was an empty session, so this binding is a guess. The
      // renderer keeps probing so the tab can move to the real session once the
      // conversation starts writing.
      provisional: custom == null && !best.hasContent,
    };
  }

  if (agent === 'gemini') {
    const known = String((payload && payload.knownAgentId) || '');
    const list = listGeminiSessions({ includeEmpty: true });
    if (known) {
      const custom = customFor(known);
      const hit = list.find((x) => x.id === known) || null;
      if (hit || custom != null) {
        return {
          ok: true, agentId: known, custom: custom != null,
          title: custom != null ? custom : (hit ? hit.title : ''),
          named: custom != null || !!(hit && hit.named),
          provisional: custom == null && !(hit && hit.hasContent),
        };
      }
      return { ok: false };
    }

    // Same rules as copilot: a tab cannot own a session that predates it, and a
    // session carrying content beats an empty one that merely started earlier.
    const s = sessions.get(String((payload && payload.huskSessionId) || ''));
    if (!s || !s.cwd) return { ok: false };
    const startedAt = s.startedAt || 0;
    const exclude = new Set(Array.isArray(payload && payload.excludeAgentIds) ? payload.excludeAgentIds : []);
    const candidates = list.filter((x) => {
      if (exclude.has(x.id)) return false;
      if (x.originalCwd && x.originalCwd !== s.cwd) return false;
      if (isFinite(x.startedMs) && x.startedMs < startedAt - 60_000) return false;
      return true;
    });
    if (!candidates.length) return { ok: false };
    const pick = (pool) => pool.reduce((a, b) => (!a || b.startedMs < a.startedMs ? b : a), null);
    const startedAfter = candidates.filter((x) => !isFinite(x.startedMs) || x.startedMs >= startedAt);
    const pool = startedAfter.length ? startedAfter : candidates;
    const best = pick(pool.filter((x) => x.hasContent)) || pick(pool);
    if (!best) return { ok: false };
    const custom = customFor(best.id);
    return {
      ok: true, agentId: best.id, custom: custom != null,
      title: custom != null ? custom : best.title,
      named: custom != null || !!best.named,
      provisional: custom == null && !best.hasContent,
    };
  }

  if (agent !== 'claude') return { ok: false };

  const known = String((payload && payload.knownAgentId) || '');
  if (known) {
    let projects = [];
    try { projects = fs.readdirSync(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch (_) { projects = []; }
    for (const proj of projects) {
      const full = path.join(projectsDir, proj.name, known + '.jsonl');
      let st; try { st = fs.statSync(full); } catch (_) { continue; }
      if (!st.isFile()) continue;
      const custom = customFor(known);
      const head = parseSessionHead(full);
      return {
        ok: true, agentId: known, custom: custom != null,
        title: custom != null ? custom : sessionTitleFrom(head),
        named: custom != null || !!(head && head.aiTitle),
      };
    }
    const custom = customFor(known);
    return custom != null ? { ok: true, agentId: known, custom: true, title: custom, named: true } : { ok: false };
  }

  const huskId = String((payload && payload.huskSessionId) || '');
  const s = sessions.get(huskId);
  if (!s || !s.cwd) return { ok: false };
  const startedAt = s.startedAt || 0;
  const exclude = new Set(Array.isArray(payload && payload.excludeAgentIds) ? payload.excludeAgentIds : []);

  let projects = [];
  try { projects = fs.readdirSync(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch (_) { return { ok: false }; }
  let best = null;
  for (const proj of projects) {
    const projPath = path.join(projectsDir, proj.name);
    let files = [];
    try { files = fs.readdirSync(projPath); } catch (_) { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const id = f.slice(0, -6);
      if (exclude.has(id)) continue;
      const full = path.join(projPath, f);
      let st; try { st = fs.statSync(full); } catch (_) { continue; }
      if (st.size === 0) continue;
      // Cheap window filter: the file this tab created was last written at or
      // after the tab launched. 10s slack absorbs clock skew.
      if (st.mtimeMs < startedAt - 10_000) continue;
      const info = parseSessionHead(full);
      if (!info) continue;
      // Only a real chat can back a tab. Helper runs share this directory, this
      // cwd and this minute, and carry a title describing a different
      // conversation.
      if (!info.interactive) continue;
      if (info.originalCwd && info.originalCwd !== s.cwd) continue;
      const startedMs = info.startedISO ? Date.parse(info.startedISO) : st.mtimeMs;
      // Must have begun around or after this tab launched (not a resumed older
      // session, which keeps its original earlier start timestamp).
      if (isFinite(startedMs) && startedMs < startedAt - 60_000) continue;
      // The tab spawned exactly one session; among unclaimed sessions in this
      // cwd, pick the earliest one that began after launch.
      if (!best || startedMs < best.startedMs) best = { id, startedMs, info };
    }
  }
  if (!best) return { ok: false };
  const custom = customFor(best.id);
  return {
    ok: true, agentId: best.id, custom: custom != null,
    title: custom != null ? custom : sessionTitleFrom(best.info),
    named: custom != null || !!(best.info && best.info.aiTitle),
  };
});

// Save (or clear, when name is empty) a user's custom name for an agent
// session, keyed by the stable claude session id so it survives restarts.
// The command that resumes a session, built where the session state lives.
// claude and copilot resume by id, so the string is fixed. gemini resumes by
// position in its own list, so the index has to be resolved against the sessions
// on disk right now rather than baked into a stale render.
//
// A session a background agent is still holding is the one case where the
// resume form is not the answer. The CLI owns that transcript for as long as
// the agent lives and refuses a second reader, so the command that opens it is
// an attach, and the command that opens a copy of it forks. Both are named
// here, where the state is, rather than guessed by a surface after the refusal
// has already been printed into a terminal.
ipcMain.handle('sessions:resumeCommand', async (_e, payload = {}) => {
  const agent = String(payload.agent || activeAgentName()).trim().toLowerCase();
  const id = String(payload.id || '');
  if (!id) return { ok: false, error: 'no session id' };
  if (agent === 'claude') {
    // A session one of this window's own chat tabs is running is not held by
    // somebody else: it is open here, and the answer is that tab, not a second
    // reader the CLI would refuse or a copy nobody asked for.
    const own = chatRuntime.list().find((c) => c && String(c.sessionId || '') === id);
    if (own) return { ok: true, mode: 'open', tabId: own.tabId, command: `claude --resume ${id}`, cwd: own.cwd || '' };
    const holder = await sessionHolder(id);
    const fork = `claude --resume ${id} --fork-session`;
    if (holder && holder.kind === 'background') {
      return {
        ok: true,
        mode: 'attach',
        command: `claude attach ${holder.id}`,
        forkCommand: fork,
        agentId: holder.id,
        agentName: holder.name,
        agentState: holder.state,
        cwd: holder.cwd,
      };
    }
    // A chat open in another window. There is no id to attach to, so the copy
    // is the only way in, and it is named as a copy rather than offered as a
    // resume that would be refused.
    if (holder) {
      return {
        ok: true,
        mode: 'fork',
        command: fork,
        forkCommand: fork,
        agentName: holder.name,
        cwd: holder.cwd,
      };
    }
    return { ok: true, mode: 'resume', command: `claude --resume ${id}` };
  }
  if (agent === 'copilot') {
    const hit = findCopilotSessionForResume(id, String(payload.cwd || ''));
    if (!hit) return { ok: false, error: 'that copilot session is no longer listed' };
    if (!hit.hasContent) return { ok: false, error: 'Copilot is still creating that session; try again in a moment' };
    return { ok: true, command: `copilot --resume=${id}` };
  }
  if (agent === 'gemini') {
    const index = geminiResumeIndex(id, String(payload.cwd || ''));
    if (!index) return { ok: false, error: 'that gemini session is no longer listed' };
    return { ok: true, command: `gemini --resume ${index}` };
  }
  if (agent === 'codex') return { ok: true, command: `codex resume ${id}` };
  return { ok: false, error: `resume is not supported for ${agent} sessions` };
});

// ─── Background agents ───────────────────────────────────────────────────────
// A chat can start agents that keep working on their own. They are separate
// top-level sessions rather than turns inside the chat, so they surface as peers
// in a naive session listing, and the CLI points at its own picker rather than
// resuming one while it is still running.

// Read offsets into the transcripts in-process agents are matched against. It
// lives for the process so a five megabyte conversation is scanned once and
// every later poll reads only what was appended.
const subagentScanCache = new Map();
// The opening line of each subagent transcript, which never changes once written.
const subagentHeadCache = new Map();

// The parent a background agent was forked from. Two records carry it and
// neither is sufficient alone: the transcript's snake_case `session_id` names
// the process that wrote the line, so on a forked file it keeps naming the
// parent while `sessionId` names the child, but only once the agent has written
// a turn. The daemon roster is exact from spawn and dropped at exit. Together
// they cover the whole lifetime.
function bgAgentParent(sessionId, projDir) {
  try {
    const roster = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'daemon', 'roster.json'), 'utf8'));
    const workers = (roster && roster.workers) || {};
    for (const w of Object.values(workers)) {
      if (!w || w.sessionId !== sessionId) continue;
      const launch = w.dispatch && w.dispatch.launch;
      if (launch && launch.fork && typeof launch.sessionId === 'string') {
        return path.basename(launch.sessionId).replace(/\.jsonl$/, '');
      }
    }
  } catch (_) {}
  try {
    // Bounded: the first line carrying session_id sits within a couple of MB
    // even when early turns drag large attachments with them.
    const head = readHead(path.join(projDir, `${sessionId}.jsonl`), 2 * 1024 * 1024);
    for (const line of head.split('\n')) {
      const m = line.match(/"session_id":"([0-9a-f-]{16,})"/);
      if (m && m[1] !== sessionId) return m[1];
    }
  } catch (_) {}
  return '';
}

// Durable per-agent state. Survives the worker, unlike the roster, and is where
// the one-line "what it is doing" comes from.
function bgAgentJobState(shortId) {
  if (!shortId) return {};
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'jobs', shortId, 'state.json'), 'utf8'));
    return {
      state: j.state || '',
      detail: typeof j.detail === 'string' ? j.detail.replace(/\s+/g, ' ').trim().slice(0, 160) : '',
      intent: typeof j.intent === 'string' ? j.intent.replace(/\s+/g, ' ').trim().slice(0, 400) : '',
      needs: typeof j.needs === 'string' ? j.needs.slice(0, 160) : '',
      ask: j.block && Array.isArray(j.block.questions) && j.block.questions[0] && typeof j.block.questions[0].question === 'string' ? j.block.questions[0].question.slice(0, 240) : '',
      tokens: Number(j.tokens) || 0,
      updatedAt: Number(j.updatedAt) || 0,
    };
  } catch (_) { return {}; }
}

// Where a session's transcript actually lives. An agent can belong to any
// project on the machine (the map lists them all), so the lookup starts at the
// project dir its own cwd names and then scans the projects root once. Bounded:
// one readdir over a directory with one entry per project.
function bgFindTranscript(sessionId, cwdHint) {
  const id = String(sessionId || '');
  if (!/^[0-9a-fA-F-]{16,}$/.test(id)) return '';
  const name = `${id}.jsonl`;
  const projRoot = path.join(CLAUDE_DIR, 'projects');
  if (cwdHint) {
    const p = path.join(projRoot, String(cwdHint).replace(/[^a-zA-Z0-9]/g, '-'), name);
    if (fs.existsSync(p)) return p;
  }
  try {
    for (const dir of fs.readdirSync(projRoot)) {
      const p = path.join(projRoot, dir, name);
      if (fs.existsSync(p)) return p;
    }
  } catch (_) {}
  return '';
}

// The working directory a transcript was recorded in, read off its head lines.
// Resuming from anywhere else makes the CLI deny the session exists.
function bgTranscriptCwd(transcript) {
  try {
    const head = readHead(transcript, 256 * 1024);
    for (const line of head.split('\n')) {
      const m = line.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
      if (m) { try { return JSON.parse(`"${m[1]}"`); } catch (_) { return m[1]; } }
    }
  } catch (_) {}
  return '';
}

// The CLI's own inventory of what it is running, parsed once. Both the fleet
// list and the question "is this session busy" read the same answer, so the two
// can never disagree about which agent is live.
async function bgAgentRows({ cwd = '', all = false, allProjects = false, timeout = 8000 } = {}) {
  const args = ['agents', '--json'];
  // Background agents belong to the machine, not to one project. The fleet
  // surfaces ask for all of them; anything scoped passes its own directory.
  if (cwd && !allProjects) args.push('--cwd', cwd);
  if (all) args.push('--all');
  let exe = resolveOnPath('claude');
  if (!exe) {
    await loginShellPathReady;
    exe = resolveOnPath('claude');
    if (!exe) return { ok: false, rows: [], error: 'Claude CLI was not found on PATH' };
  }
  const env = buildAgentEnv();
  let raw = '';
  try {
    raw = await new Promise((resolve, reject) => {
      execFile(exe, args, { env, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) reject(err); else resolve(String(stdout || ''));
      });
    });
  } catch (err) {
    return { ok: false, rows: [], error: (err && err.message) || 'could not list agents' };
  }
  let rows = [];
  try { rows = JSON.parse(raw); } catch (_) {
    return { ok: false, rows: [], error: 'agent list was not readable' };
  }
  return { ok: true, rows: Array.isArray(rows) ? rows : [] };
}

// Whether a process is still there. Signal 0 delivers nothing and only asks;
// EPERM is a process this user does not own, which is still a process.
function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (err) { return err && err.code === 'EPERM'; }
}

// Who is holding a session right now, when anybody is. A held session cannot be
// resumed: the CLI will not open a second reader on a transcript a live process
// is writing, and says so instead of opening.
//
// The test is the process, not the reported state. A background agent that has
// finished its turn reports state "done" and keeps its pid, because the agent
// is idle rather than gone, and it holds the session for exactly as long as
// that process lives. Reading the state word here would call that session free
// and hand back a command the CLI refuses. An interactive row is a chat open
// somewhere else, which is held the same way and has no agent id to attach to.
//
// The probe is short and every failure answers "nobody is holding it". A slow
// or missing CLI must not turn opening a session into a stall, and the resume
// that answer falls back to is what this path did before the question existed.
async function sessionHolder(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const res = await bgAgentRows({ all: true, allProjects: true, timeout: 3000 });
  if (!res.ok) return null;
  for (const r of res.rows) {
    if (!r || String(r.sessionId || '') !== id) continue;
    if (!pidAlive(r.pid)) continue;
    const background = r.kind === 'background';
    return {
      kind: background ? 'background' : 'interactive',
      // Only a background agent has an id the CLI will attach to.
      id: background ? String(r.id || id.slice(0, 8)) : '',
      sessionId: id,
      name: String(r.name || '').slice(0, 120),
      state: String(r.state || ''),
      status: String(r.status || ''),
      cwd: String(r.cwd || ''),
    };
  }
  return null;
}

ipcMain.handle('bgAgents:list', async (_e, payload = {}) => {
  const agent = activeAgentName();
  // A CLI with no agent concept reports that it has none. A chat asking about its
  // own agents has one, whatever CLI new chats start with.
  if (agent !== 'claude' && !(payload && payload.fromChat)) return { ok: true, supported: false, controllable: false, agents: [], chats: [] };
  const cwd = String((payload && payload.cwd) || activePtyCwd || '').trim();
  const listed = await bgAgentRows({
    cwd,
    all: !!(payload && payload.all),
    allProjects: !!(payload && payload.allProjects),
  });
  if (!listed.ok) return { ok: false, supported: true, controllable: true, agents: [], chats: [], error: listed.error };
  const rows = listed.rows;
  if (!rows.length) return { ok: true, supported: true, controllable: true, agents: [], chats: [] };
  // The chats an agent can descend from. They are listed alongside agents but
  // are not agents, so they travel separately and only the graph reads them.
  const chats = rows
    .filter((r) => r && r.kind === 'interactive' && r.sessionId)
    .map((r) => ({
      id: String(r.sessionId).slice(0, 8),
      sessionId: String(r.sessionId),
      name: String(r.name || '').slice(0, 120),
      cwd: String(r.cwd || ''),
      status: String(r.status || ''),
      startedAt: Number(r.startedAt) || 0,
    }));
  const agents = rows
    .filter((r) => r && r.kind === 'background' && r.sessionId)
    .map((r) => {
      const shortId = String(r.id || String(r.sessionId).slice(0, 8));
      const job = bgAgentJobState(shortId);
      // Resolved against the agent's own project, not the asking chat's, so an
      // agent from another project still finds its transcript.
      const transcript = bgFindTranscript(String(r.sessionId), String(r.cwd || '') || cwd);
      let lastActivityAt = 0;
      if (transcript) { try { lastActivityAt = Math.round(fs.statSync(transcript).mtimeMs); } catch (_) {} }
      const parentSessionId = transcript ? bgAgentParent(String(r.sessionId), path.dirname(transcript)) : '';
      const parentTranscript = parentSessionId ? bgFindTranscript(parentSessionId, String(r.cwd || '') || cwd) : '';
      return {
        id: shortId,
        sessionId: String(r.sessionId),
        name: String(r.name || '').slice(0, 120),
        cwd: String(r.cwd || ''),
        // Live means working or waiting on the user. Every other reported
        // state has stopped.
        running: agentIsLive(r.state),
        // A live agent is reached by attaching to it; a stopped one resumes
        // from its transcript like any other chat.
        attachable: agentIsLive(r.state),
        // Whether the session is spoken for, which is a different question from
        // whether the agent is mid-turn. An idle agent still owns its
        // transcript for as long as its process lives, and the CLI refuses to
        // resume a session anything is holding.
        held: pidAlive(r.pid),
        status: String(r.status || ''),
        state: agentSettle(String(r.state || ''), Math.max(lastActivityAt, job.updatedAt || 0, Number(r.startedAt) || 0)),
        detail: job.detail || '',
        intent: job.intent || '',
        needs: agentDisplayNeeds(job.needs),
        ask: job.ask || '',
        tokens: job.tokens || 0,
        startedAt: Number(r.startedAt) || 0,
        updatedAt: Math.max(job.updatedAt || 0, lastActivityAt),
        parentSessionId,
        // The prompt in the parent chat this agent was started under, by time.
        prompt: parentTranscript ? Subagents.promptFor(Subagents.transcriptIndex(parentTranscript, subagentScanCache), { startedAt: Number(r.startedAt) || 0 }) : null,
        // An agent can be listed and running with nothing on disk yet, so the
        // caller must not treat a missing transcript as a missing agent.
        hasTranscript: !!transcript,
        transcript,
      };
    });
  // The agents a chat runs inside its own process. The CLI inventory lists
  // sessions, and these are not sessions, so they are read off the session
  // directory of everything that could be running one.
  const now = Date.now();
  const fleet = agents.slice();
  for (const r of rows) {
    if (!r || !r.sessionId) continue;
    const t = bgFindTranscript(String(r.sessionId), String(r.cwd || '') || cwd);
    if (!t) continue;
    try {
      fleet.push(...Subagents.scanParent({
        dir: t.replace(/\.jsonl$/, ''),
        sessionId: String(r.sessionId),
        cwd: String(r.cwd || ''),
        // A parent that has exited cannot still be running anything, whatever
        // its files were left saying.
        alive: pidAlive(r.pid),
        transcript: t,
      }, { cache: subagentScanCache, now, heads: subagentHeadCache }));
    } catch (_) {}
  }
  const listedFleet = Subagents.describe(Subagents.retainLastBatch(fleet));
  for (const a of listedFleet) if (a && a.transcript) a.pulse = bgPulse(a.kind === 'subagent' ? a.transcript : bgConversation(a.transcript, a.sessionId));
  // Blocked is the CLI's word for any agent waiting on a person; only a question
  // or an approval needs one. An agent done with its work is ready instead.
  for (const a of listedFleet) {
    if (!a || a.state !== 'blocked') continue;
    a.wait = agentWaitingOn({ needs: a.needs, ask: a.ask, pending: a.pulse && a.pulse.pending, said: (a.pulse && a.pulse.said) || a.detail });
    if (a.wait.kind === 'ready') { a.state = 'ready'; a.running = false; a.needs = ''; }
  }
  return { ok: true, supported: true, controllable: true, agents: listedFleet, chats };
});

// The tail of one agent's conversation, compacted to what a human skims: what
// it said last, which tools it reached for, what it was asked. Read fresh per
// call off the transcript tail, so the detail pane can poll it while the agent
// works and the feed moves in near real time.
const BG_PEEK_TAIL_BYTES = 192 * 1024;

// The last stretch of a transcript, starting on a whole line.
const BG_ACTIVITY_TAIL_BYTES = 2 * 1024 * 1024;

function bgReadTail(transcript, limit = BG_PEEK_TAIL_BYTES) {
  const fd = fs.openSync(transcript, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - limit);
    const buf = Buffer.alloc(Math.min(size, limit));
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8', 0, n);
    // A mid-file start lands inside a line; drop the partial one.
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline < 0 ? '' : text.slice(newline + 1);
    }
    return { text, truncated: start > 0 };
  } finally { fs.closeSync(fd); }
}

// Tool-call times per transcript, re-read only when the file has moved.
const bgPulseCache = new Map();
function bgPulse(transcript) {
  if (!transcript) return null;
  let st = null;
  try { st = fs.statSync(transcript); } catch (_) { return null; }
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = bgPulseCache.get(transcript);
  if (hit && hit.key === key) return hit.pulse;
  let pulse = null;
  try {
    const tail = bgReadTail(transcript);
    pulse = pulseFromTranscript(tail.text, { truncated: tail.truncated });
  } catch (_) { return null; }
  if (bgPulseCache.size > 400) bgPulseCache.clear();
  bgPulseCache.set(transcript, { key, pulse });
  return pulse;
}
// The feed from Husk's own record of a chat, else from the CLI's session log
// where Husk reads one. noPreview means neither exists for this CLI.
function peekFromChatEvents(agent, sessionId, cwd, activity) {
  const summarize = activity ? activityFromEvents : peekFromEvents;
  const kept = transcriptId(agent, sessionId);
  if (kept && transcriptStore.has(kept)) return { ok: true, ...summarize(transcriptStore.read(kept)) };
  if (agent !== 'copilot' && agent !== 'codex') return { ok: true, entries: [], model: '', empty: true, noPreview: agent !== 'claude' };
  const hist = readSessionHistory({ agent, sessionId, cwd, tailBytes: activity ? BG_ACTIVITY_TAIL_BYTES : BG_PEEK_TAIL_BYTES });
  if (!hist.ok) return { ok: true, entries: [], model: '', empty: true };
  return { ok: true, ...summarize(hist.events), truncated: hist.truncated };
}

ipcMain.handle('bgAgents:peek', (_e, payload = {}) => {
  const activity = payload?.activity === true;
  const sessionId = String((payload && payload.sessionId) || '').trim();
  const agent = agentBaseName(String((payload && payload.agent) || 'claude'));
  const family = (agent === 'claude' || /^claude[-_]/.test(agent)) ? 'claude' : agent;
  const cwd = String((payload && payload.cwd) || '');
  if (family !== 'claude') {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{3,120}$/.test(sessionId)) return { ok: false, error: 'no session' };
    return peekFromChatEvents(family, sessionId, cwd, activity);
  }
  // An in-process agent has no session to look up, so it names its file. The
  // path is confined to the projects tree, which is the only place a transcript
  // this reads can be.
  const named = String((payload && payload.transcript) || '').trim();
  let transcript = '';
  if (named) {
    const projRoot = path.join(CLAUDE_DIR, 'projects');
    if (!named.endsWith('.jsonl') || !isInside(projRoot, named) || !realPathInside(named, projRoot)) {
      return { ok: false, error: 'no transcript' };
    }
    transcript = named;
  } else {
    if (!/^[0-9a-fA-F-]{16,}$/.test(sessionId)) return { ok: false, error: 'no session' };
    transcript = bgConversation(bgFindTranscript(sessionId, cwd), sessionId);
  }
  if (!transcript) return named ? { ok: true, entries: [], model: '', empty: true } : peekFromChatEvents('claude', sessionId, cwd, activity);
  let tail = null;
  try { tail = bgReadTail(transcript, activity ? BG_ACTIVITY_TAIL_BYTES : BG_PEEK_TAIL_BYTES); } catch (err) { return { ok: false, error: err.message }; }
  if (activity) {
    const events = claudeTranscriptToEvents(tail.text, { includeSidechains: !!named, unbounded: true });
    return { ok: true, ...activityFromEvents(events), truncated: tail.truncated };
  }
  return { ok: true, ...peekFromTranscript(tail.text) };
});

// How to reach one agent, validated before it is handed back the way copilot and
// gemini already are, so the command opens onto something.
ipcMain.handle('bgAgents:openCommand', (_e, payload = {}) => {
  const agent = activeAgentName();
  if (agent !== 'claude') return { ok: false, error: 'Background agents are not available for the active tool' };
  const id = String((payload && payload.id) || '').trim();
  const sessionId = String((payload && payload.sessionId) || '').trim();
  // The transcript names the only directory the CLI will resume this session
  // from. Found wherever it lives, so opening works from any project, and the
  // tab is told to start there instead of in the asking chat's directory.
  const hint = String((payload && payload.cwd) || activePtyCwd || '');
  const attach = !!(payload && payload.attach);
  let transcript = sessionId ? bgFindTranscript(sessionId, hint) : '';
  let resumeId = sessionId;
  if (transcript && !attach) {
    transcript = bgConversation(transcript, sessionId);
    if (!bgHasTurns(transcript)) return { ok: false, error: 'That agent has no conversation to open yet' };
    resumeId = path.basename(transcript, '.jsonl');
  }
  const plan = bgOpenCommand({
    id,
    sessionId: resumeId,
    attach,
    transcript,
    cwd: (transcript && bgTranscriptCwd(transcript)) || String((payload && payload.cwd) || ''),
  });
  if (!plan.ok || plan.mode !== 'resume') return plan;
  // The CLI refuses to resume in a folder that is gone; say so before anything is stopped.
  if (plan.cwd && !fs.existsSync(plan.cwd)) return { ok: false, error: `The folder this agent worked in no longer exists: ${plan.cwd}` };
  return { ...plan, sessionId: resumeId };
});

// Whether a transcript holds a conversation, not only the title rows a new session writes.
function bgHasTurns(transcript) {
  try {
    if (fs.statSync(transcript).size > 64 * 1024) return true;
    return /"type":"(?:user|assistant)"/.test(readHead(transcript, 64 * 1024));
  } catch (_) { return false; }
}

// The transcript holding a session's conversation. A session continued in the
// background has no turns of its own until it is prompted; its conversation is
// the session it continued from.
function bgConversation(transcript, sessionId) {
  if (!transcript || bgHasTurns(transcript)) return transcript;
  const from = bgContinuedFrom(sessionId, path.dirname(transcript));
  return from ? path.join(path.dirname(transcript), `${from}.jsonl`) : transcript;
}

// The session whose transcript ends by naming this one as where it continued.
const bgContinuedCache = new Map();
function bgContinuedFrom(sessionId, dir) {
  const hit = bgContinuedCache.get(sessionId);
  if (hit && (hit.from || Date.now() - hit.at < 10000)) return hit.from;
  const needle = `"continuedInSessionId":"${sessionId}"`;
  let names = [];
  let born = 0;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n !== `${sessionId}.jsonl`);
    const st = fs.statSync(path.join(dir, `${sessionId}.jsonl`));
    born = Math.min(st.birthtimeMs || st.mtimeMs, st.mtimeMs);
  } catch (_) { return ''; }
  for (const name of names) {
    const file = path.join(dir, name);
    let fd = null;
    try {
      // The marker is written as the session moves, so only files touched since then can hold it.
      fd = fs.openSync(file, 'r');
      if (fs.fstatSync(fd).mtimeMs < born - 5000) continue;
      if (fs.readFileSync(fd, 'utf8').includes(needle)) {
        const from = name.slice(0, -'.jsonl'.length);
        bgContinuedCache.set(sessionId, { from, at: Date.now() });
        return from;
      }
    } catch (_) {
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    }
  }
  if (bgContinuedCache.size > 400) bgContinuedCache.clear();
  bgContinuedCache.set(sessionId, { from: '', at: Date.now() });
  return '';
}

// End one agent. `stop` halts the worker and keeps the conversation; `remove`
// discards the job and its worktree.
ipcMain.handle('bgAgents:control', async (_e, payload = {}) => {
  const agent = activeAgentName();
  if (agent !== 'claude') return { ok: false, error: 'Background agents are not available for the active tool' };
  const plan = bgControlArgs(payload && payload.action, payload && payload.id);
  if (!plan.ok) return plan;
  const env = buildAgentEnv();
  const exe = resolveAgentExe('claude', env.PATH);
  const run = () => new Promise((resolve, reject) => {
    execFile(exe, plan.args, { env, timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || stdout || err.message || '').trim()));
      else resolve(String(stdout || '').trim());
    });
  });
  // A stop the CLI could not confirm gets one more try after the pause it asks
  // for, which covers a service that really is restarting. An agent whose
  // worker is gone fails the same way twice and is reported as stale so the
  // user can delete it instead of being told to try again forever.
  let failure = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = await run();
      return { ok: true, action: plan.args[0], id: plan.args[1], message: out.slice(0, 200) };
    } catch (err) {
      failure = bgControlFailure(payload.action, plan.args[1], err && err.message);
      if (!failure.stale) break;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  return failure;
});

ipcMain.handle('sessions:rename', (_e, payload = {}) => {
  const agentId = String((payload && payload.agentId) || '');
  if (!agentId) return { ok: false };
  const name = String((payload && payload.name) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const names = (config.sessionNames && typeof config.sessionNames === 'object') ? { ...config.sessionNames } : {};
  if (name) names[agentId] = name; else delete names[agentId];
  config = { ...config, sessionNames: names };
  saveConfig(config);
  return { ok: true, name };
});

// Permanently delete sessions: the CLI's own record and what Husk keeps with it.
// items: [{ path, agent, id }]. Asks natively unless the caller already did.
ipcMain.handle('sessions:delete', async (_e, payload) => {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  if (!items.length) return { ok: false, error: 'No sessions selected' };

  const roots = {
    claude: path.join(CLAUDE_DIR, 'projects'),
    copilot: path.join(COPILOT_DIR, 'session-state'),
    codex: path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions'),
    gemini: path.join(GEMINI_DIR, 'tmp'),
  };
  const safe = [];
  for (const it of items) {
    const targets = it && sessionTargets({ agent: it.agent, file: it.path, id: it.id }, roots);
    if (targets) safe.push({ path: it.path, agent: it.agent, id: String(it.id || ''), targets });
  }
  if (!safe.length) return { ok: false, error: 'No valid session paths' };

  if (payload?.confirm !== false) {
    const r = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Cancel', 'Delete'],
      defaultId: 0,
      cancelId: 0,
      title: 'Delete sessions',
      message: safe.length === 1
        ? 'Permanently delete this session?'
        : `Permanently delete ${safe.length} sessions?`,
      detail: safe.map((it) => path.basename(it.path)).slice(0, 10).join('\n')
        + (safe.length > 10 ? `\n…and ${safe.length - 10} more` : ''),
    });
    if (r.response !== 1) return { ok: false, cancelled: true };
  }

  const failed = [];
  const gone = [];
  for (const it of safe) {
    try {
      for (const target of it.targets) fs.rmSync(target, { recursive: true });
      gone.push(it.id);
    } catch (err) { failed.push({ path: it.path, error: err.message }); continue; }
    transcriptStore.remove(transcriptId(it.agent, it.id));
  }
  const without = (map) => Object.fromEntries(Object.entries(map && typeof map === 'object' ? map : {}).filter(([id]) => !gone.includes(id)));
  config = { ...config, sessionNames: without(config.sessionNames), sessionFolderOf: without(config.sessionFolderOf) };
  saveConfig(config);
  return { ok: failed.length === 0, deleted: gone.length, failed };
});

// ─── File system actions ─────────────────────────────────────────────────────────

ipcMain.handle('fs:open', (_e, p) => { if (!p) return false; shell.openPath(p); return true; });

// A picture a chat's tool call names, decoded for the thread.
ipcMain.handle('chat:image', (_e, { tabId, path: name } = {}) => {
  const run = imageTail.then(async () => {
    const chat = chatRuntime.info(tabId);
    if (!chat || !chat.cwd || typeof name !== 'string' || !name || name.includes('\0') || isRemotePath(chat.cwd, name)) return { ok: false };
    try {
      const source = bgImage.readRegularFile(path.resolve(chat.cwd, name), bgImage.MAX_BYTES);
      const { mime } = imagePreview.inspect(source);
      return { ok: true, pixels: imagePreview.pixels(await imageHelper(`decodePixels(${helperArgs(source, mime, imagePreview.MAX_SIDE)})`)) };
    } catch (_) { return { ok: false }; }
  });
  imageTail = run.catch(() => {});
  return run;
});
function isPicture(file) {
  try { return namedAsPicture(file, imagePreview.inspect(bgImage.readRegularFile(file, bgImage.MAX_BYTES)).format); } catch (_) { return false; }
}

// Opens a file a chat wrote in the desktop's own app for it. A file outside the
// chat's folder, or one the desktop would run, is shown in its folder instead.
ipcMain.handle('fs:openFromChat', async (_e, { tabId, path: name, fromRepo } = {}) => {
  const chat = chatRuntime.info(tabId);
  if (!chat || !chat.cwd || typeof name !== 'string' || !name || name.includes('\0')) return { ok: false, error: 'This chat is not running.' };
  let base = chat.cwd;
  if (fromRepo) base = String(await gitOutA(['-C', chat.cwd, 'rev-parse', '--show-toplevel']) || '').trim() || base;
  if (isRemotePath(base, name)) return { ok: false, error: 'Husk does not open files on a network share outside this chat\'s folder.' };
  const file = path.resolve(base, name);
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return { ok: false, error: 'That file is no longer there.' }; }
  if (!stat.isFile() || !(realPathInside(file, base) || isPicture(file)) || !opensAsDocument(fs.realpathSync(file), stat)) {
    shell.showItemInFolder(file);
    return { ok: true, revealed: true };
  }
  const error = await shell.openPath(file);
  return error ? { ok: false, error } : { ok: true };
});

// Files in the agent's "context" tray (CONTEXT_DIR). Listed
// under the Chat section in the rail so the user can see at a glance what
// they have shared with the agent, click to re-inject, or remove.
ipcMain.handle('context:list', () => {
  const ctxDir = CONTEXT_DIR;
  try {
    if (!fs.existsSync(ctxDir)) return { ok: true, items: [] };
    const items = fs.readdirSync(ctxDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => {
        const p = path.join(ctxDir, e.name);
        let size = 0; let mtime = 0;
        try { const st = fs.statSync(p); size = st.size; mtime = st.mtimeMs; } catch (_) {}
        return { name: e.name, path: p, size, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return { ok: true, items };
  } catch (err) { return { ok: false, error: err.message, items: [] }; }
});

ipcMain.handle('context:remove', (_e, filePath) => {
  if (!filePath) return { ok: false, error: 'No path' };
  const ctxDir = CONTEXT_DIR;
  // Only removes files inside the context dir.
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(ctxDir) + path.sep)) {
    return { ok: false, error: 'Refusing to remove outside the context folder' };
  }
  try { fs.unlinkSync(resolved); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
});

registerInstallHandler('fs:dropFile', async (_e, { sourcePath, kind }) => {
  if (!sourcePath || typeof sourcePath !== 'string') return { ok: false, error: 'No source path' };
  if (!fs.existsSync(sourcePath)) return { ok: false, error: 'Source not found' };
  try {
    // Require a plain file name: no leading "..", no separators, no control
    // characters.
    const baseName = path.basename(sourcePath);
    if (!baseName || baseName.startsWith('..') || /[\/\\]/.test(baseName)) {
      return { ok: false, error: 'Invalid file name' };
    }
    if (/[\x00-\x1F\x7F-\x9F]/.test(baseName)) {
      return { ok: false, error: 'That file name contains control characters' };
    }
    let destDir; let dest;
    if (kind === 'skill') {
      const skillName = baseName.replace(/\.md$/i, '');
      if (!/^[A-Za-z0-9._-]+$/.test(skillName)) return { ok: false, error: 'Invalid skill name' };
      destDir = path.resolve(path.join(SHARED_SKILLS_DIR, skillName));
      const skillsRoot = path.resolve(SHARED_SKILLS_DIR);
      if (!destDir.startsWith(skillsRoot + path.sep)) return { ok: false, error: 'Refusing path outside skills/' };
      prepareSharedSkills();
      fs.mkdirSync(destDir);
      dest = path.join(destDir, 'SKILL.md');
    } else {
      destDir = path.resolve(CONTEXT_DIR);
      const resolvedDest = path.resolve(path.join(destDir, baseName));
      if (!resolvedDest.startsWith(destDir + path.sep)) return { ok: false, error: 'Refusing path outside the context folder' };
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      dest = resolvedDest;
    }
    const buf = fs.readFileSync(sourcePath);
    const fd = fs.openSync(dest, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC
      | (fs.constants.O_NOFOLLOW || 0), 0o644);
    try { fs.writeFileSync(fd, buf); } finally { fs.closeSync(fd); }
    if (kind === 'skill') prepareSharedSkills();
    return { ok: true, dest };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('dialog:pickFile', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle('dialog:pickDir', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});

ipcMain.handle('fs:listDir', async (_e, { dir, showHidden }) => {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const filtered = entries.filter((e) => showHidden || !e.name.startsWith('.'));
    const dirs = filtered.filter((e) => e.isDirectory()).map((e) => ({ name: e.name, isDir: true }));
    const files = filtered.filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => ({ name: e.name, isDir: false }));
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return { ok: true, entries: [...dirs, ...files] };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('fs:home', () => HOME);
ipcMain.handle('fs:checkFolder', (_e, dir) => {
  try { return { ok: typeof dir === 'string' && fs.statSync(dir).isDirectory() }; } catch (_) { return { ok: false }; }
});
ipcMain.handle('fs:recreateFolder', (_e, dir) => {
  try {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { ok: false, error: 'Choose an absolute folder path' };
    fs.mkdirSync(dir, { recursive: true }); return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});

// ─── Files command-center IPC ────────────────────────────────────────────────
// Backs the Files page: a fuzzy-searchable index, inline preview, and git
// decoration. Every read is confined under `root` via path-confine.
const FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024; // 2 MB: past this the renderer would jank
const FILE_INDEX_MAX = 20000;                    // cap the flat index so search stays instant
const { detectLanguage } = require('./lib/lang-detect');

// A path is safe to read when it resolves inside root. resolveInside throws on
// an absolute path, one that climbs out of root, or one carrying a null byte,
// and all three become a uniform error.
function confinedAbs(root, rel) {
  if (rel === '' || rel === '.') return path.resolve(root);
  return resolveInside(root, rel);
}

// Flat file index for fuzzy search. Prefer `git ls-files` (fast, honors
// .gitignore) and fall back to a bounded manual walk for non-repos.
ipcMain.handle('fs:indexFiles', async (_e, { root, showHidden } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  try {
    let files = null;
    try {
      const out = execFileSync('git', ['-C', rootAbs, 'ls-files', '--cached', '--others', '--exclude-standard'],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      files = out.split('\n').filter(Boolean);
    } catch (_) { files = null; }
    let truncated = false;
    if (!files) {
      files = [];
      const skip = new Set(['.git', 'node_modules', 'dist', 'build', '.cache', '.next', 'out', 'coverage']);
      const walk = (absDir, rel) => {
        if (files.length >= FILE_INDEX_MAX) { truncated = true; return; }
        let ents;
        try { ents = fs.readdirSync(absDir, { withFileTypes: true }); } catch (_) { return; }
        for (const ent of ents) {
          if (files.length >= FILE_INDEX_MAX) { truncated = true; return; }
          if (!showHidden && ent.name.startsWith('.')) continue;
          if (ent.isDirectory() && skip.has(ent.name)) continue;
          const childRel = rel ? rel + '/' + ent.name : ent.name;
          if (ent.isDirectory()) walk(path.join(absDir, ent.name), childRel);
          else if (ent.isFile()) files.push(childRel);
        }
      };
      walk(rootAbs, '');
    } else if (files.length > FILE_INDEX_MAX) {
      files = files.slice(0, FILE_INDEX_MAX);
      truncated = true;
    }
    if (!showHidden) files = files.filter((p) => !p.split('/').some((seg) => seg.startsWith('.')));
    return { ok: true, files, truncated };
  } catch (err) { return { ok: false, error: err.message }; }
});

// Read one file for preview: confined, size-capped, binary-sniffed.
ipcMain.handle('fs:readFile', async (_e, { root, rel } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  if (typeof rel !== 'string' || !rel) return { ok: false, error: 'rel required' };
  let abs;
  try { abs = confinedAbs(root, rel); }
  catch (_) { return { ok: false, error: 'path outside root' }; }
  // confinedAbs proves the path string is inside root; canonicalize and re-check
  // so the resolved target is inside root too.
  try {
    const real = fs.realpathSync(abs);
    if (!isInside(path.resolve(root), real)) return { ok: false, error: 'path outside root' };
  } catch (_) { return { ok: false, error: 'could not resolve path' }; }
  // Open without following a final-component symlink, then stat and read through
  // the same handle, so the canonicalized path checked above and the bytes
  // returned are the same file object. O_NOFOLLOW is POSIX-only; elsewhere the
  // realpath check above is the guard.
  let fd;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) { return { ok: false, error: err.message }; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, error: 'not a file' };
    if (st.size > FILE_PREVIEW_MAX_BYTES) {
      return { ok: false, error: 'too-large', bytes: st.size, reason: `File is ${(st.size / 1048576).toFixed(1)} MB; open it in your editor.` };
    }
    const buf = Buffer.alloc(st.size);
    const read = fs.readSync(fd, buf, 0, st.size, 0);
    const data = read === st.size ? buf : buf.subarray(0, read);
    // Binary sniff: a NUL byte in the first 8 KB means not text.
    const scan = data.subarray(0, Math.min(data.length, 8192));
    if (scan.includes(0)) return { ok: false, error: 'binary', bytes: st.size, reason: 'Binary file (no text preview).' };
    const text = data.toString('utf8');
    const firstLine = text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n'));
    return { ok: true, text, lang: detectLanguage(rel, firstLine), bytes: st.size, truncated: false, mtimeMs: st.mtimeMs };
  } catch (err) { return { ok: false, error: err.message }; }
  finally { try { fs.closeSync(fd); } catch (_) {} }
});

// Write edited text back to a file for the inline editor. Confined and
// symlink-guarded like readFile. Takes an optional `expectMtimeMs`: when the file
// on disk has changed since the editor loaded it, the write is refused as a
// conflict unless `force` is set.
ipcMain.handle('fs:writeFile', async (_e, { root, rel, content, expectMtimeMs, force } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  if (typeof rel !== 'string' || !rel) return { ok: false, error: 'rel required' };
  if (typeof content !== 'string') return { ok: false, error: 'content must be a string' };
  if (content.length > FILE_PREVIEW_MAX_BYTES) return { ok: false, error: 'content too large to save' };
  let abs;
  try { abs = confinedAbs(root, rel); }
  catch (_) { return { ok: false, error: 'path outside root' }; }
  try {
    const real = fs.realpathSync(abs);
    if (!isInside(path.resolve(root), real)) return { ok: false, error: 'path outside root' };
    abs = real;
  } catch (_) {
    // New file: confine its parent instead.
    if (!realParentInside(abs, root)) return { ok: false, error: 'path outside root' };
  }
  try {
    let current = null;
    try { current = fs.lstatSync(abs); } catch (_) { current = null; }
    if (current) {
      if (current.isSymbolicLink()) return { ok: false, error: 'path is a symbolic link' };
      if (!current.isFile()) return { ok: false, error: 'not a file' };
      if (!force && typeof expectMtimeMs === 'number' && Math.abs(current.mtimeMs - expectMtimeMs) > 1) {
        return { ok: false, error: 'conflict', reason: 'This file changed on disk since you opened it (the agent may have edited it). Reload to see the new version, or save anyway to overwrite it.' };
      }
    }
    const fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC
      | (fs.constants.O_NOFOLLOW || 0), 0o644);
    try { fs.writeFileSync(fd, content, 'utf8'); } finally { fs.closeSync(fd); }
    const st = fs.statSync(abs);
    return { ok: true, bytes: st.size, mtimeMs: st.mtimeMs };
  } catch (err) { return { ok: false, error: err.message }; }
});

// Git working-tree status for the whole root. Returns raw porcelain lines; the
// renderer parses them with lib/git-porcelain so parsing is unit-tested.
ipcMain.handle('fs:gitStatus', async (_e, { root } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  // Async git: this backs the Files panel's work-tree read, which also fires on
  // a watch burst, so a synchronous spawn here would stall every window too.
  if (await gitOutA(['-C', rootAbs, 'rev-parse', '--git-dir']) === null) {
    return { ok: true, isRepo: false, porcelain: '' };
  }
  const out = await gitOutA(['-C', rootAbs, 'status', '--porcelain=v1'], { maxBuffer: 16 * 1024 * 1024 });
  if (out === null) return { ok: false, error: 'could not read status' };
  return { ok: true, isRepo: true, porcelain: out };
});

// The environment every git call that takes a path runs under.
//
// git matches a pathspec by wildmatch as well as literally, so without
// GIT_LITERAL_PATHSPECS a file whose own name holds a bracket or a star reaches
// files beside it. The rest keeps a read from ever blocking: no credential
// prompt, and no index lock taken for a read.
const GIT_PATH_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  GCM_INTERACTIVE: 'never',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_LITERAL_PATHSPECS: '1',
};

// Unified git diff for one file (staged + unstaged). Path confined, and passed
// as a pathspec after `--`.
ipcMain.handle('fs:gitDiff', async (_e, { root, rel } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  if (typeof rel !== 'string' || !rel) return { ok: false, error: 'rel required' };
  const rootAbs = path.resolve(root);
  try { confinedAbs(root, rel); } catch (_) { return { ok: false, error: 'path outside root' }; }
  try {
    const unstaged = execFileSync('git', ['-C', rootAbs, 'diff', '--', rel],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...GIT_PATH_ENV } });
    const staged = execFileSync('git', ['-C', rootAbs, 'diff', '--cached', '--', rel],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...GIT_PATH_ENV } });
    let diff = (staged ? staged + '\n' : '') + unstaged;
    // An untracked file has no tracked diff. Show its whole content as added by
    // diffing against an empty tree; git diff --no-index exits non-zero when the
    // files differ, so read the diff from the thrown error's stdout.
    if (!diff.trim()) {
      const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
      try {
        execFileSync('git', ['-C', rootAbs, 'diff', '--no-index', '--', nullDev, rel],
          { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...GIT_PATH_ENV } });
      } catch (e) {
        if (e && typeof e.stdout === 'string' && e.stdout.trim()) diff = e.stdout;
      }
    }
    return { ok: true, diff };
  } catch (err) { return { ok: false, error: err.message }; }
});

// ─── Source control IPC ──────────────────────────────────────────────────────
// Backs the Source page. Reads resolve `root` and leave it unconfined the way
// fs:gitStatus does; every write runs gitMutateGate first, every renderer
// string that reaches an argv passes src/lib/git-ref.js, and every operand list
// follows a '--'. A commit message and a hunk patch travel on stdin, so neither
// appears in argv.

const SC_MAX_ENTRIES = 5000;              // rows one status read may describe
const SC_MAX_PATHS = 500;                 // paths one call may name
const SC_PATH_CHUNK = 200;                // paths per invocation, so argv stays bounded
const SC_MAX_DIFF_LINES = 20000;          // changed lines past which a diff is refused
const SC_MAX_PATCH_BYTES = 4 * 1024 * 1024;
const SC_WATCH_DEBOUNCE_MS = 250;
const SC_REF_FORMAT = '%(refname:short)%1f%(objectname:short=12)%1f%(upstream:short)%1f'
  + '%(upstream:track)%1f%(committerdate:unix)%1f%(contents:subject)%1f%(HEAD)%1f%(worktreepath)';
const SC_LOG_FORMAT = '%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%ct%x1f%D%x1f%s%x1f%b%x1e';
const SC_DIFF_SIDES = new Set(['worktree', 'index', 'untracked', 'commit']);
const SC_HUNK_ACTIONS = new Set(['stage', 'unstage', 'discard']);

// Credential helpers stay shut on every call, and GIT_OPTIONAL_LOCKS keeps this
// page's polling off the index lock while an agent runs git in the terminal.
// GIT_LITERAL_PATHSPECS makes every operand a plain path, so a name git
// reported is the only name git acts on.
// One options bag for every git read here: an explicit timeout, an explicit
// buffer cap, and stdin ignored.
function gitOpts(over) {
  const o = over && typeof over === 'object' ? over : {};
  return {
    encoding: 'utf8',
    timeout: typeof o.timeout === 'number' ? o.timeout : 5000,
    maxBuffer: typeof o.maxBuffer === 'number' ? o.maxBuffer : 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...GIT_PATH_ENV },
  };
}

// stdout, or null when git exits non-zero. Callers read the null as the failure
// branch.
function gitOut(args, over) {
  try { return execFileSync('git', args, gitOpts(over)); }
  catch (_) { return null; }
}

// stdout even on a non-zero exit, which is how `diff --no-index` reports two
// files that differ.
function gitOutEither(args, over) {
  try { return execFileSync('git', args, gitOpts(over)); }
  catch (err) { return err && typeof err.stdout === 'string' ? err.stdout : null; }
}

function gitLine(args, over) {
  const out = gitOut(args, over);
  return typeof out === 'string' && out.trim() ? out.trim() : null;
}

// Async git for every write and for fetch, so a slow call cannot block the
// window. `input` is written to stdin and the stream is closed. Resolves
// { ok, code, stdout, stderr, timedOut }.
function gitRun(args, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  return new Promise((resolve) => {
    const settle = (err, stdout, stderr) => resolve({
      ok: !err,
      code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
      errorCode: err && typeof err.code === 'string' ? err.code : '',
      stdout: typeof stdout === 'string' ? stdout : '',
      stderr: typeof stderr === 'string' ? stderr : '',
      timedOut: !!(err && (err.killed || err.signal)),
    });
    let child = null;
    try {
      child = execFile('git', args, {
        encoding: 'utf8',
        timeout: typeof o.timeout === 'number' ? o.timeout : 20000,
        maxBuffer: typeof o.maxBuffer === 'number' ? o.maxBuffer : 8 * 1024 * 1024,
        env: { ...process.env, ...GIT_PATH_ENV },
      }, settle);
    } catch (err) { return settle(err, '', ''); }
    if (child && child.stdin) {
      child.stdin.on('error', () => {});
      try { child.stdin.end(typeof o.input === 'string' ? o.input : ''); } catch (_) {}
    }
  });
}

const gitSetup = require('./lib/git-setup').createGitSetup({ run: gitRun });
ipcMain.handle('git:available', (_e, { refresh } = {}) => gitSetup.available(!!refresh));

// Async forms of gitOut/gitLine, used by the hot read handlers (git:repo,
// git:status) so a slow git on the 3s source-control poll or a file-watch burst
// never blocks the main process and stalls every window's streaming.
async function gitOutA(args, over) {
  const r = await gitRun(args, { timeout: 5000, ...(over && typeof over === 'object' ? over : {}) });
  return r.ok ? r.stdout : null;
}
async function gitLineA(args, over) {
  const out = await gitOutA(args, over);
  return typeof out === 'string' && out.trim() ? out.trim() : null;
}

function scInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}

// git stderr names absolute paths, so known exits get a fixed sentence and only
// a capped fragment ever crosses the bridge.
function scDetail(text) {
  const s = typeof text === 'string' ? text.trim() : '';
  return s ? s.slice(0, 512) : null;
}

// A repository-relative path is usable only when it passes both the allowlist
// and the confinement check: one proves the string is a plain path, the other
// proves it resolves inside root.
function scRel(root, rel) {
  const v = GitRef.validatePathspec(rel);
  if (!v.ok) return { ok: false, error: 'bad path' };
  try { confinedAbs(root, rel); } catch (_) { return { ok: false, error: 'path outside root' }; }
  return { ok: true, value: v.value };
}

// One bad path refuses the whole call rather than acting on part of the list.
function scPathList(root, paths) {
  if (!Array.isArray(paths) || !paths.length) return { ok: false, error: 'no paths given' };
  if (paths.length > SC_MAX_PATHS) return { ok: false, error: 'too many paths in one call' };
  const list = [];
  for (const p of paths) {
    const r = scRel(root, p);
    if (!r.ok) return { ok: false, error: r.error };
    list.push(r.value);
  }
  return { ok: true, list };
}

function scChunks(list) {
  const out = [];
  for (let i = 0; i < list.length; i += SC_PATH_CHUNK) out.push(list.slice(i, i + SC_PATH_CHUNK));
  return out;
}

// The precondition every mutating handler runs first. A write is allowed only
// in a folder the user registered as a project or in a worktree that project
// owns, never in the home folder and never inside a run's workspace.
function gitMutateGate(root) {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  let abs;
  try { abs = path.resolve(root); } catch (_) { return { ok: false, error: 'bad root' }; }
  if (abs === path.resolve(HOME)) return { ok: false, error: 'the home folder is not a project' };
  if (isAutopilotWorkspacePath(abs)) return { ok: false, error: 'a run workspace is read-only here' };
  const projects = _projectsList().filter((p) => p && typeof p.path === 'string' && p.path);
  for (const p of projects) {
    if (path.resolve(p.path) === abs) return { ok: true, root: abs };
  }
  for (const p of projects) {
    const listed = gitOut(['-C', path.resolve(p.path), 'worktree', 'list', '--porcelain']);
    if (listed === null) continue;
    for (const w of GitRefs.parseWorktreeList(listed)) {
      if (w && typeof w.path === 'string' && w.path && path.resolve(w.path) === abs) return { ok: true, root: abs };
    }
  }
  return { ok: false, error: 'this folder is not one of your projects' };
}

// An in-progress operation is read from the files git leaves in the git
// directory rather than from parsing git's prose.
const SC_STATE_FILES = [
  ['MERGE_HEAD', 'merging'],
  ['rebase-merge', 'rebasing'],
  ['rebase-apply', 'rebasing'],
  ['CHERRY_PICK_HEAD', 'cherry-picking'],
  ['BISECT_LOG', 'bisecting'],
];

function scRepoState(gitDir) {
  if (!gitDir) return 'clean';
  for (const [name, state] of SC_STATE_FILES) {
    try { if (fs.existsSync(path.join(gitDir, name))) return state; } catch (_) {}
  }
  return 'clean';
}

function scMtime(abs) {
  try { return fs.statSync(abs).mtimeMs; } catch (_) { return null; }
}

// The left count is the upstream side, so it reads as behind, and the right
// count as ahead.
async function scTrackCounts(rootAbs) {
  const counts = await gitLineA(['-C', rootAbs, 'rev-list', '--left-right', '--count', '@{u}...HEAD']);
  const parts = counts ? counts.split(/\s+/) : [];
  const behind = parts.length >= 2 ? Number(parts[0]) : NaN;
  const ahead = parts.length >= 2 ? Number(parts[1]) : NaN;
  return {
    ahead: Number.isFinite(ahead) ? ahead : null,
    behind: Number.isFinite(behind) ? behind : null,
  };
}

function scDiffArgv(rootAbs, side, rel, ctx, ignoreWs, sha) {
  const ws = ignoreWs ? ['-w'] : [];
  if (side === 'index') {
    return ['-C', rootAbs, 'diff', '--cached', '--no-color', '--no-ext-diff', '--find-renames', '-U' + ctx, ...ws, '--', rel];
  }
  if (side === 'untracked') {
    const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
    return ['-C', rootAbs, 'diff', '--no-color', '--no-ext-diff', '--no-index', '-U' + ctx, '--', nullDev, rel];
  }
  if (side === 'commit') {
    return ['-C', rootAbs, 'show', '--no-color', '--no-ext-diff', '--find-renames', '--format=', '-U' + ctx, '--end-of-options', sha, '--', rel];
  }
  return ['-C', rootAbs, 'diff', '--no-color', '--no-ext-diff', '--find-renames', '-U' + ctx, ...ws, '--', rel];
}

// Changed-line count for the same side the read will paint, taken from numstat
// so the size is known before the diff itself is read. An untracked file is
// measured against the empty side, which is the comparison its read performs.
function scGuardArgv(rootAbs, side, rel, sha) {
  if (side === 'index') return ['-C', rootAbs, 'diff', '--cached', '--numstat', '--', rel];
  if (side === 'untracked') {
    const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
    return ['-C', rootAbs, 'diff', '--numstat', '--no-index', '--', nullDev, rel];
  }
  if (side === 'commit') {
    return ['-C', rootAbs, 'show', '--numstat', '--find-renames', '--format=', '--end-of-options', sha, '--', rel];
  }
  return ['-C', rootAbs, 'diff', '--numstat', '--', rel];
}

function scGuardLines(rootAbs, side, rel, sha) {
  const argv = scGuardArgv(rootAbs, side, rel, sha);
  const opts = { timeout: 8000, maxBuffer: 1024 * 1024 };
  // --no-index exits non-zero whenever the two sides differ, which is the
  // ordinary answer for an untracked file.
  const out = side === 'untracked' ? gitOutEither(argv, opts) : gitOut(argv, opts);
  const rows = GitRefs.parseNumstat(out || '');
  return rows.reduce((n, f) => n + (f.adds || 0) + (f.dels || 0), 0);
}

// The basename of any other worktree holding this branch, or null. Answering in
// main keeps a stale list from turning into a git error naming a data path.
function scWorktreeHolding(rootAbs, branch) {
  const list = GitRefs.parseWorktreeList(gitOut(['-C', rootAbs, 'worktree', 'list', '--porcelain']) || '');
  for (const w of list) {
    if (!w || w.branch !== branch || !w.path) continue;
    if (path.resolve(w.path) === rootAbs) continue;
    return path.basename(w.path);
  }
  return null;
}

// git lists the files it would overwrite one per tab-indented line.
function scConflictPaths(stderr) {
  const out = [];
  for (const line of String(stderr || '').split('\n')) {
    if (line[0] !== '\t') continue;
    const p = line.trim();
    if (p) out.push(p.slice(0, 200));
    if (out.length >= 20) break;
  }
  return out;
}

// Repository shape, head, upstream and in-progress state in one snapshot.
ipcMain.handle('git:repo', async (_e, { root } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  try {
    const git = await gitSetup.available();
    if (!git.available) return { ok: true, isRepo: false, gitAvailable: false, gitMessage: git.error };
    if (await gitOutA(['-C', rootAbs, 'rev-parse', '--git-dir']) === null) return gitSetup.nonRepository(rootAbs);
    const gitDir = await gitLineA(['-C', rootAbs, 'rev-parse', '--absolute-git-dir']) || '';
    const toplevel = await gitLineA(['-C', rootAbs, 'rev-parse', '--show-toplevel']) || rootAbs;
    const branch = await gitLineA(['-C', rootAbs, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    const headShortSha = await gitLineA(['-C', rootAbs, 'rev-parse', '--short=12', 'HEAD']);
    const unborn = headShortSha === null;
    const head = unborn
      ? []
      : String(await gitOutA(['-C', rootAbs, 'log', '-1', '--format=%H%x1f%an%x1f%ct%x1f%s']) || '').trim().split('\x1f');
    const upstream = await gitLineA(['-C', rootAbs, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    const counts = upstream ? await scTrackCounts(rootAbs) : { ahead: null, behind: null };
    const fetchedAtMs = gitDir ? scMtime(path.join(gitDir, 'FETCH_HEAD')) : null;
    const hasFetched = fetchedAtMs !== null;
    const remoteUrl = await gitLineA(['-C', rootAbs, 'config', '--get', 'remote.origin.url']);
    const worktrees = GitRefs.parseWorktreeList(await gitOutA(['-C', rootAbs, 'worktree', 'list', '--porcelain']) || '')
      .map((w) => ({
        basename: w.path ? path.basename(w.path) : '',
        branch: w.branch || null,
        detached: !!w.detached,
        managed: isAutopilotWorkspacePath(w.path || ''),
      }));
    const stashCount = String(await gitOutA(['-C', rootAbs, 'stash', 'list', '--format=%gd']) || '')
      .split('\n').filter((l) => l.trim()).length;
    const headAt = Number(head[2]);
    return {
      ok: true,
      isRepo: true,
      toplevel,
      gitDir,
      branch: branch || null,
      detached: !unborn && !branch,
      unborn,
      headSha: head[0] || null,
      headShortSha: headShortSha || null,
      headSubject: (head[3] || '').slice(0, 200),
      headAuthor: head[1] || null,
      headAtMs: Number.isFinite(headAt) && headAt > 0 ? headAt * 1000 : null,
      upstream: upstream || null,
      ahead: counts.ahead,
      // A behind count is withheld until a fetch has run, because the local copy
      // of the remote ref is what it would be counted against.
      behind: hasFetched ? counts.behind : null,
      hasFetched,
      fetchedAtMs,
      remoteUrl: remoteUrl || null,
      webUrl: remoteUrl ? webUrlFor(remoteUrl, { kind: 'repo' }) : null,
      state: scRepoState(gitDir),
      worktrees,
      stashCount,
      readAt: Date.now(),
    };
  } catch (_) { return { ok: false, error: 'could not read the repository' }; }
});

// Working-tree status as raw porcelain plus the two numstat sides and one mtime
// per entry. The renderer parses the porcelain with the same unit-tested module.
ipcMain.handle('git:status', async (_e, { root } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  const readAt = Date.now();
  const big = { timeout: 6000, maxBuffer: 16 * 1024 * 1024 };
  try {
    const git = await gitSetup.available();
    if (!git.available) return { ok: true, isRepo: false, gitAvailable: false, gitMessage: git.error, porcelain: '' };
    if (await gitOutA(['-C', rootAbs, 'rev-parse', '--git-dir']) === null) {
      return { ...await gitSetup.nonRepository(rootAbs), porcelain: '', numstat: { staged: [], unstaged: [] }, mtimes: {}, truncated: false, readAt };
    }
    const raw = await gitOutA(['-C', rootAbs, 'status', '--porcelain=v1', '--untracked-files=all', '--renames'], big);
    if (raw === null) return { ok: false, error: 'could not read status' };
    const lines = raw.split('\n').filter((l) => l.length >= 3);
    const truncated = lines.length > SC_MAX_ENTRIES;
    const kept = truncated ? lines.slice(0, SC_MAX_ENTRIES) : lines;
    const porcelain = kept.length ? kept.join('\n') + '\n' : '';
    const unstaged = GitRefs.parseNumstat(await gitOutA(['-C', rootAbs, 'diff', '--numstat', '-z', '--'], big) || '');
    const staged = GitRefs.parseNumstat(await gitOutA(['-C', rootAbs, 'diff', '--cached', '--numstat', '-z', '--'], big) || '');
    // Every path is confined again before it is stat'd. A path that fails keeps
    // its row with a null mtime, so the count stays honest.
    const mtimes = {};
    for (const entry of parsePorcelain(porcelain)) {
      const rel = entry && typeof entry.path === 'string' ? entry.path : '';
      if (!rel) continue;
      let abs = null;
      try { abs = confinedAbs(rootAbs, rel); } catch (_) { abs = null; }
      mtimes[rel] = abs ? scMtime(abs) : null;
    }
    return { ok: true, isRepo: true, porcelain, numstat: { staged, unstaged }, mtimes, truncated, readAt };
  } catch (_) { return { ok: false, error: 'could not read status' }; }
});

// One side of one file's diff. The staged and unstaged sides are separate calls
// and are never concatenated.
ipcMain.handle('git:diff', async (_e, { root, rel, side, sha, context, ignoreWs } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  const kind = typeof side === 'string' && SC_DIFF_SIDES.has(side) ? side : 'worktree';
  const r = scRel(rootAbs, rel);
  if (!r.ok) return { ok: false, error: r.error };
  let commitSha = null;
  if (kind === 'commit') {
    const v = GitRef.validateSha(sha);
    if (!v.ok) return { ok: false, error: 'bad commit id' };
    commitSha = v.value;
  }
  const ctx = scInt(context, 0, 2000, 3);
  try {
    // The numstat guard answers in milliseconds, so a lock file is refused
    // before anything tries to read its diff.
    const changed = scGuardLines(rootAbs, kind, r.value, commitSha);
    if (changed > SC_MAX_DIFF_LINES) return { ok: false, error: 'diff too large', lines: changed };
    const argv = scDiffArgv(rootAbs, kind, r.value, ctx, !!ignoreWs, commitSha);
    const opts = { timeout: 8000, maxBuffer: 32 * 1024 * 1024 };
    const out = kind === 'untracked' ? gitOutEither(argv, opts) : gitOut(argv, opts);
    if (out === null) return { ok: false, error: 'could not read the diff' };
    return { ok: true, diff: out, context: ctx, lines: out ? out.split('\n').length : 0, truncated: false };
  } catch (_) { return { ok: false, error: 'could not read the diff' }; }
});

// A changed image file as a picture. The file is read and checked here and
// decoded in the helper window; only plain pixels of a checked size are returned.
// One request runs at a time, and a request that a newer one overtook is dropped.
let imageSeq = 0;
let imageTail = Promise.resolve();
ipcMain.handle('git:image', (_e, { root, rel } = {}) => {
  const mine = ++imageSeq;
  const run = imageTail.then(async () => {
    if (mine !== imageSeq) return { ok: false, error: 'superseded' };
    let gate = chatFolderGate(root);
    if (!gate.ok) gate = gitMutateGate(root);
    if (!gate.ok) return gate;
    const r = scRel(gate.root, rel);
    if (!r.ok) return { ok: false, error: r.error };
    try {
      const abs = confinedAbs(gate.root, r.value);
      if (!realPathInside(abs, gate.root)) return { ok: false, error: 'path outside root' };
      const source = bgImage.readRegularFile(abs, bgImage.MAX_BYTES, (opened) => {
        const real = fs.realpathSync(abs);
        const now = fs.statSync(real);
        if (!isInside(fs.realpathSync(gate.root), real) || now.dev !== opened.dev || now.ino !== opened.ino) throw new Error('Choose the image file itself.');
      });
      const { mime, width, height } = imagePreview.inspect(source);
      const shown = imagePreview.pixels(await imageHelper(`decodePixels(${helperArgs(source, mime, imagePreview.MAX_SIDE)})`));
      return { ok: true, pixels: shown, width, height, bytes: source.length };
    } catch (err) {
      const limit = /15 MB|megapixels/.test(String(err && err.message));
      return { ok: false, error: 'could not read the image', note: limit ? `${err.message} It is not shown here.` : undefined };
    }
  });
  imageTail = run.catch(() => {});
  return run;
});

// Stage whole files. No -A and no synthesized directory pathspec: the call
// stages what it names and nothing else.
ipcMain.handle('git:stage', async (_e, { root, paths } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  const list = scPathList(rootAbs, paths);
  if (!list.ok) return { ok: false, error: list.error };
  try {
    for (const chunk of scChunks(list.list)) {
      const r = await gitRun(['-C', rootAbs, 'add', '--', ...chunk], { timeout: 20000 });
      if (!r.ok) return { ok: false, error: 'could not stage those files', detail: scDetail(r.stderr) };
    }
    return { ok: true, staged: list.list.length };
  } catch (_) { return { ok: false, error: 'could not stage those files' }; }
});

// Unstage whole files. A repository with no commits yet has no HEAD to restore
// from, so the first staging in a new project is undone by dropping the index
// entries instead.
ipcMain.handle('git:unstage', async (_e, { root, paths } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  const list = scPathList(rootAbs, paths);
  if (!list.ok) return { ok: false, error: list.error };
  try {
    const hasHead = (await gitRun(['-C', rootAbs, 'rev-parse', '--verify', '--quiet', 'HEAD'], { timeout: 10000 })).ok;
    for (const chunk of scChunks(list.list)) {
      const argv = hasHead
        ? ['-C', rootAbs, 'restore', '--staged', '--', ...chunk]
        : ['-C', rootAbs, 'rm', '--cached', '-r', '--quiet', '--', ...chunk];
      const r = await gitRun(argv, { timeout: 20000 });
      if (!r.ok) return { ok: false, error: 'could not unstage those files', detail: scDetail(r.stderr) };
    }
    return { ok: true, unstaged: list.list.length };
  } catch (_) { return { ok: false, error: 'could not unstage those files' }; }
});

// One hunk, addressed by index. Main re-reads the diff, parses it with the
// module the renderer paints from, and builds the patch here, so the renderer
// never authors or transmits one. The patch goes to git on stdin.
ipcMain.handle('git:hunk', async (_e, { root, rel, side, hunkIndex, action, context, confirm } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return { ok: false, code: 'refused', error: gate.error };
  const rootAbs = gate.root;
  const act = typeof action === 'string' && SC_HUNK_ACTIONS.has(action) ? action : null;
  if (!act) return { ok: false, code: 'refused', error: 'unknown hunk action' };
  const kind = side === 'index' || side === 'worktree' ? side : null;
  if (!kind) return { ok: false, code: 'refused', error: 'unknown diff side' };
  if (act === 'discard' && kind !== 'worktree') return { ok: false, code: 'refused', error: 'only a working tree hunk can be discarded' };
  if (act === 'discard' && confirm !== true) return { ok: false, code: 'refused', error: 'discarding needs a confirmation' };
  if (!Number.isInteger(hunkIndex) || hunkIndex < 0) return { ok: false, code: 'refused', error: 'bad hunk index' };
  const r = scRel(rootAbs, rel);
  if (!r.ok) return { ok: false, code: 'refused', error: r.error };
  const ctx = scInt(context, 0, 2000, 3);
  try {
    const text = gitOut(scDiffArgv(rootAbs, kind, r.value, ctx, false, null), { timeout: 8000, maxBuffer: 32 * 1024 * 1024 });
    if (text === null) return { ok: false, code: 'stale-diff', error: 'could not read the diff' };
    const parsed = UnifiedDiff.parseUnifiedDiff(text);
    // The patch is built from the file the caller named, found by path rather
    // than by position, so a read that describes more than one file cannot
    // point the hunk at a different file.
    const files = parsed && Array.isArray(parsed.files) ? parsed.files : [];
    const file = files.find((f) => f && (f.newPath === r.value || f.oldPath === r.value)) || null;
    if (!file || !Array.isArray(file.hunks) || hunkIndex >= file.hunks.length) {
      return { ok: false, code: 'stale-diff', error: 'that hunk is no longer there' };
    }
    const patch = UnifiedDiff.buildHunkPatch(file, hunkIndex, { reverse: false });
    if (typeof patch !== 'string' || !patch) return { ok: false, code: 'refused', error: 'that hunk cannot be applied on its own' };
    if (Buffer.byteLength(patch, 'utf8') > SC_MAX_PATCH_BYTES) return { ok: false, code: 'refused', error: 'that hunk is too large to apply' };

    // The check pass runs first and a failure re-reads the pane instead of
    // guessing at a merge.
    const base = ['-C', rootAbs, 'apply', '--cached', '--whitespace=nowarn'];
    const rev = act === 'unstage' ? ['-R'] : [];
    const check = await gitRun([...base, '--check', ...rev, '-'], { timeout: 15000, input: patch });
    if (!check.ok) return { ok: false, code: 'stale-diff', error: 'this diff moved since it was read', detail: scDetail(check.stderr) };

    if (act === 'discard') {
      // The hunk goes into the index and straight into a stash, so it stays
      // recoverable. Anything else already staged would travel with it, so the
      // call refuses instead.
      const indexClean = await gitRun(['-C', rootAbs, 'diff', '--cached', '--quiet'], { timeout: 15000 });
      if (!indexClean.ok) return { ok: false, code: 'refused', error: 'commit or unstage the staged changes before discarding a hunk' };
      const staged = await gitRun([...base, '-'], { timeout: 15000, input: patch });
      if (!staged.ok) return { ok: false, code: 'apply-failed', error: 'could not apply that hunk', detail: scDetail(staged.stderr) };
      const stash = await gitRun(['-C', rootAbs, 'stash', 'push', '--staged', '--message', 'husk discard ' + new Date().toISOString()], { timeout: 30000 });
      if (!stash.ok) {
        await gitRun([...base, '-R', '-'], { timeout: 15000, input: patch });
        return { ok: false, code: 'apply-failed', error: 'could not set that hunk aside', detail: scDetail(stash.stderr) };
      }
      return { ok: true };
    }

    const applied = await gitRun([...base, ...rev, '-'], { timeout: 15000, input: patch });
    if (!applied.ok) return { ok: false, code: 'apply-failed', error: 'could not apply that hunk', detail: scDetail(applied.stderr) };
    return { ok: true };
  } catch (_) { return { ok: false, code: 'apply-failed', error: 'could not apply that hunk' }; }
});

// Discard, in two named modes. Tracked changes go to a stash whose ref comes
// back so an Undo can restore exactly what was taken; untracked files go to the
// OS trash. Neither mode runs a verb that removes work outright.
ipcMain.handle('git:discard', async (_e, { root, paths, mode, confirm } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  if (confirm !== true) return { ok: false, error: 'discarding needs a confirmation' };
  if (mode !== 'tracked' && mode !== 'untracked') return { ok: false, error: 'unknown discard mode' };
  const list = scPathList(rootAbs, paths);
  if (!list.ok) return { ok: false, error: list.error };
  try {
    if (mode === 'tracked') {
      // A stash takes the index side and the working tree side of a path
      // together. The confirm names the side the reader did not select, and the
      // stash pop puts both sides back where they were.
      const before = gitLine(['-C', rootAbs, 'rev-parse', '--short=12', 'refs/stash']);
      const message = 'husk discard ' + new Date().toISOString();
      const r = await gitRun(['-C', rootAbs, 'stash', 'push', '--message', message, '--', ...list.list], { timeout: 30000 });
      if (!r.ok) return { ok: false, error: 'could not set those changes aside', detail: scDetail(r.stderr) };
      const stashRef = gitLine(['-C', rootAbs, 'rev-parse', '--short=12', 'refs/stash']);
      if (!stashRef || stashRef === before) return { ok: false, error: 'those files had nothing to discard' };
      return { ok: true, stashRef, restored: list.list.length, trashed: 0, failed: [] };
    }
    const failed = [];
    let trashed = 0;
    for (const rel of list.list) {
      let abs = null;
      try { abs = confinedAbs(rootAbs, rel); } catch (_) { abs = null; }
      if (!abs || !realPathInside(abs, rootAbs)) { failed.push({ path: rel, reason: 'path outside root' }); continue; }
      try {
        await shell.trashItem(abs);
        trashed += 1;
      } catch (_) { failed.push({ path: rel, reason: 'could not move it to the trash' }); }
    }
    return { ok: true, stashRef: null, restored: 0, trashed, failed };
  } catch (_) { return { ok: false, error: 'could not discard those changes' }; }
});

// Undo for a tracked discard. The ref identifies the stash that was made, so a
// pop restores what was taken rather than whatever sits on top of the stack.
ipcMain.handle('git:stashPop', async (_e, { root, ref } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  const v = GitRef.validateStashRef(ref);
  if (!v.ok) return { ok: false, error: 'that is not a stash reference' };
  try {
    let target = v.value;
    if (target.indexOf('stash@{') !== 0) {
      // A stash commit id is matched back to its current position, because the
      // position moves as other stashes are pushed and dropped.
      target = null;
      const listed = String(gitOut(['-C', rootAbs, 'stash', 'list', '--format=%gd%x1f%H']) || '');
      for (const line of listed.split('\n')) {
        if (!line) continue;
        const [gd, sha] = line.split('\x1f');
        if (gd && sha && sha.indexOf(v.value) === 0) { target = gd; break; }
      }
      if (!target) return { ok: false, error: 'that stash is gone' };
    }
    // --index puts the staged half back on the index and the rest on the
    // working tree, so a discard of a path holding both sides is undone to the
    // split it had. git refuses --index without dropping the stash when the
    // index cannot be reinstated, so a plain pop still restores the content.
    let r = await gitRun(['-C', rootAbs, 'stash', 'pop', '--index', '--end-of-options', target], { timeout: 20000 });
    if (r.ok) return { ok: true, index: true };
    r = await gitRun(['-C', rootAbs, 'stash', 'pop', '--end-of-options', target], { timeout: 20000 });
    if (r.ok) return { ok: true, index: false };
    const err = String(r.stderr || '');
    if (/would be overwritten|already exists|could not restore untracked/i.test(err)) {
      return { ok: false, error: 'popping would overwrite local changes' };
    }
    if (/not a stash|no stash|unknown revision|not a valid reference|bad revision/i.test(err)) {
      return { ok: false, error: 'that stash is gone' };
    }
    return { ok: false, error: 'could not restore that stash', detail: scDetail(err) };
  } catch (_) { return { ok: false, error: 'could not restore that stash' }; }
});

// Commit what the index already holds. The message travels on stdin, -a is
// never passed, and hooks always run. Husk composes the message itself and git
// is never handed an editor template, so cleanup only trims whitespace and a
// subject is free to open with a hash.
ipcMain.handle('git:commit', async (_e, { root, subject, body, amend, confirmedPublished } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  const subj = typeof subject === 'string' ? subject.trim() : '';
  if (!subj) return { ok: false, error: 'a commit needs a subject' };
  if (subj.includes('\n') || subj.includes('\r')) return { ok: false, error: 'the subject has to be one line' };
  if (Buffer.byteLength(subj, 'utf8') > 200) return { ok: false, error: 'the subject is longer than 200 bytes' };
  const text = typeof body === 'string' ? body : '';
  if (Buffer.byteLength(text, 'utf8') > 8192) return { ok: false, error: 'the message body is longer than 8192 bytes' };
  const doAmend = amend === true;
  try {
    const hasHead = (await gitRun(['-C', rootAbs, 'rev-parse', '--verify', '--quiet', 'HEAD'], { timeout: 10000 })).ok;
    if (doAmend && !hasHead) return { ok: false, code: 'amend-unborn', error: 'there is no commit to amend yet' };
    if (!doAmend) {
      const probe = await gitRun(['-C', rootAbs, 'diff', '--cached', '--quiet'], { timeout: 10000 });
      if (probe.ok) return { ok: false, code: 'nothing-staged', error: 'nothing is staged' };
    }
    if (doAmend && confirmedPublished !== true) {
      const published = await gitRun(['-C', rootAbs, 'merge-base', '--is-ancestor', 'HEAD', '@{u}'], { timeout: 10000 });
      if (published.ok) return { ok: false, code: 'amend-published', error: 'that commit is already on its upstream branch' };
    }
    const message = text.trim() ? subj + '\n\n' + text.trim() + '\n' : subj + '\n';
    const r = await gitRun(['-C', rootAbs, 'commit', '--cleanup=whitespace', '--file', '-', ...(doAmend ? ['--amend'] : [])],
      { timeout: 30000, input: message });
    if (!r.ok) {
      if (r.timedOut) return { ok: false, error: 'the commit timed out, so a hook may still be running' };
      const err = String(r.stderr || '') + String(r.stdout || '');
      if (/tell me who you are|unable to auto-detect email|empty ident name/i.test(err)) {
        return {
          ok: false,
          code: 'no-identity',
          error: 'git does not know who you are yet. Run git config --global user.name "Your Name" and git config --global user.email "you@example.com", then commit again.',
        };
      }
      if (/hook/i.test(err)) return { ok: false, code: 'hook-failed', error: 'a hook in this repository refused the commit', detail: scDetail(err) };
      return { ok: false, error: 'could not create the commit', detail: scDetail(err) };
    }
    // The sha is read back from git, so the toast can only name a commit that
    // was actually made.
    const read = String(gitOut(['-C', rootAbs, 'log', '-1', '--format=%H%x1f%h%x1f%s']) || '').trim().split('\x1f');
    return { ok: true, sha: read[0] || null, shortSha: read[1] || null, subject: (read[2] || '').slice(0, 200) };
  } catch (_) { return { ok: false, error: 'could not create the commit' }; }
});

// Local and remote branches with their tracking counts. worktreepath answers
// which branches another worktree holds, reduced to a basename here.
function scReadRefs(rootAbs, namespace) {
  const out = gitOut(['-C', rootAbs, 'for-each-ref', '--sort=-committerdate', '--count=500', '--format=' + SC_REF_FORMAT, namespace],
    { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
  if (out === null) return null;
  return GitRefs.parseForEachRef(out).map((b) => ({
    name: b.name,
    sha: b.sha,
    upstream: b.upstream,
    ahead: b.ahead,
    behind: b.behind,
    gone: b.gone,
    dateMs: b.dateMs,
    subject: String(b.subject || '').slice(0, 200),
    isHead: b.isHead,
    worktreePath: b.worktreePath ? path.basename(b.worktreePath) : null,
  }));
}

ipcMain.handle('git:branches', async (_e, { root } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  try {
    const local = scReadRefs(rootAbs, 'refs/heads');
    const remote = scReadRefs(rootAbs, 'refs/remotes');
    if (local === null && remote === null) return { ok: false, error: 'could not read the branches' };
    const locals = local || [];
    const remotes = remote || [];
    return {
      ok: true,
      local: locals,
      remote: remotes,
      truncated: locals.length >= 500 || remotes.length >= 500,
      readAt: Date.now(),
    };
  } catch (_) { return { ok: false, error: 'could not read the branches' }; }
});

// Switch branches. `switch` reads its argument as a branch and never as a path,
// --no-guess keeps a bare name from creating a tracking branch, and --force is
// never passed, so git's refusal to overwrite local work reaches the user.
ipcMain.handle('git:switch', async (_e, { root, branch } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  const v = GitRef.validateBranchName(branch);
  if (!v.ok) return { ok: false, code: 'unknown-ref', error: 'that branch name ' + v.reason };
  try {
    const held = scWorktreeHolding(rootAbs, v.value);
    if (held) return { ok: false, code: 'checked-out-elsewhere', error: 'that branch is open in another worktree', detail: held };
    if (gitOut(['-C', rootAbs, 'rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/heads/' + v.value]) === null) {
      return { ok: false, code: 'unknown-ref', error: 'there is no branch by that name here' };
    }
    const r = await gitRun(['-C', rootAbs, 'switch', '--no-guess', '--', v.value], { timeout: 20000 });
    if (r.ok) return { ok: true, branch: v.value };
    const err = String(r.stderr || '');
    if (/would be overwritten|local changes|Please commit your changes/i.test(err)) {
      return {
        ok: false,
        code: 'would-overwrite',
        error: 'switching would overwrite changes in the working tree',
        detail: scDetail(err),
        conflicts: scConflictPaths(err),
      };
    }
    return { ok: false, error: 'could not switch branches', detail: scDetail(err) };
  } catch (_) { return { ok: false, error: 'could not switch branches' }; }
});

// Create a branch, optionally switching to it.
ipcMain.handle('git:createBranch', async (_e, { root, name, from, checkout } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  const v = GitRef.validateBranchName(name);
  if (!v.ok) return { ok: false, error: 'that branch name ' + v.reason };
  let start = 'HEAD';
  if (typeof from === 'string' && from && from !== 'HEAD') {
    const vf = GitRef.validateRef(from);
    if (!vf.ok) return { ok: false, error: 'that starting point ' + vf.reason };
    if (gitOut(['-C', rootAbs, 'rev-parse', '--verify', '--quiet', '--end-of-options', vf.value]) === null) {
      return { ok: false, error: 'that starting point does not exist here' };
    }
    start = vf.value;
  }
  try {
    if (gitOut(['-C', rootAbs, 'rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/heads/' + v.value]) !== null) {
      return { ok: false, code: 'branch-exists', error: v.value + ' already exists' };
    }
    // check-ref-format only ever sees a name the allowlist already accepted.
    if (gitOut(['-C', rootAbs, 'check-ref-format', '--branch', v.value]) === null) {
      return { ok: false, error: 'git will not accept that branch name' };
    }
    const argv = checkout === true
      ? ['-C', rootAbs, 'switch', '--create', '--end-of-options', v.value, start]
      : ['-C', rootAbs, 'branch', '--end-of-options', v.value, start];
    const r = await gitRun(argv, { timeout: 10000 });
    if (!r.ok) return { ok: false, error: 'could not create that branch', detail: scDetail(r.stderr) };
    return { ok: true, name: v.value, sha: gitLine(['-C', rootAbs, 'rev-parse', '--short=12', '--end-of-options', 'refs/heads/' + v.value]) };
  } catch (_) { return { ok: false, error: 'could not create that branch' }; }
});

// Delete a branch. -d is always tried first and -D is a separate call carrying
// its own confirmation and the sha the user was shown, so one call can never
// escalate and a force delete can never land on a branch that moved.
ipcMain.handle('git:deleteBranch', async (_e, { root, branch, force, expectSha, confirm } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  if (confirm !== true) return { ok: false, error: 'deleting needs a confirmation' };
  const v = GitRef.validateBranchName(branch);
  if (!v.ok) return { ok: false, error: 'that branch name ' + v.reason };
  try {
    const tip = gitLine(['-C', rootAbs, 'rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/heads/' + v.value]);
    if (!tip) return { ok: false, error: 'there is no branch by that name here' };
    const current = gitLine(['-C', rootAbs, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (current === v.value) return { ok: false, code: 'current', error: 'that is the branch you are on' };
    const held = scWorktreeHolding(rootAbs, v.value);
    if (held) return { ok: false, code: 'checked-out-elsewhere', error: 'that branch is open in another worktree', detail: held };

    if (force === true) {
      const ve = GitRef.validateSha(expectSha);
      if (!ve.ok) return { ok: false, error: 'a force delete needs the sha that was shown' };
      if (tip.indexOf(ve.value) !== 0 && ve.value.indexOf(tip) !== 0) {
        return { ok: false, code: 'branch-moved', error: 'that branch moved since it was read' };
      }
      const forced = await gitRun(['-C', rootAbs, 'branch', '-D', '--end-of-options', v.value], { timeout: 10000 });
      if (!forced.ok) return { ok: false, error: 'could not delete that branch', detail: scDetail(forced.stderr) };
      return { ok: true, branch: v.value, sha: tip };
    }

    const r = await gitRun(['-C', rootAbs, 'branch', '-d', '--end-of-options', v.value], { timeout: 10000 });
    if (r.ok) return { ok: true, branch: v.value, sha: tip };
    const err = String(r.stderr || '');
    if (/not fully merged/i.test(err)) {
      // The range is assembled here from two parts git itself confirmed.
      const listed = String(gitOut(['-C', rootAbs, 'log', '--max-count=20', '--format=%h%x1f%s', '--end-of-options', 'HEAD..' + v.value, '--']) || '');
      const unmerged = listed.split('\n').filter(Boolean).map((l) => {
        const [shortSha, subject] = l.split('\x1f');
        return { shortSha: shortSha || '', subject: String(subject || '').slice(0, 200) };
      });
      return { ok: false, code: 'unmerged', error: 'that branch has commits no other branch holds', unmerged };
    }
    return { ok: false, error: 'could not delete that branch', detail: scDetail(err) };
  } catch (_) { return { ok: false, error: 'could not delete that branch' }; }
});

// Commit records for the History tab, returned raw so the renderer parses them
// with the same tested module.
ipcMain.handle('git:log', async (_e, { root, ref, limit, skip, rel } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  const count = Number.isInteger(limit) ? scInt(limit, 1, 200, 50) : 50;
  const offset = Number.isInteger(skip) ? scInt(skip, 0, 10000, 0) : 0;
  let refArgs = [];
  if (typeof ref === 'string' && ref) {
    const v = GitRef.validateRef(ref);
    if (!v.ok) return { ok: false, error: 'bad ref' };
    if (gitOut(['-C', rootAbs, 'rev-parse', '--verify', '--quiet', '--end-of-options', v.value]) === null) {
      return { ok: false, error: 'that ref does not exist here' };
    }
    refArgs = ['--end-of-options', v.value];
  }
  let pathArgs = [];
  if (typeof rel === 'string' && rel) {
    const r = scRel(rootAbs, rel);
    if (!r.ok) return { ok: false, error: r.error };
    pathArgs = [r.value];
  }
  try {
    const out = gitOut(['-C', rootAbs, 'log', '--no-color', '--date-order', '--max-count=' + (count + 1),
      '--skip=' + offset, '--format=' + SC_LOG_FORMAT, ...refArgs, '--', ...pathArgs],
    { timeout: 8000, maxBuffer: 16 * 1024 * 1024 });
    if (out === null) return { ok: false, error: 'could not read the history' };
    // One more record than asked for is read and dropped, so Load more is only
    // offered when there is more.
    const chunks = out.split('\x1e').filter((c) => c.replace(/^[\r\n]+/, '') !== '');
    const hasMore = chunks.length > count;
    const kept = chunks.slice(0, count);
    return { ok: true, records: kept.length ? kept.join('\x1e') + '\x1e' : '', hasMore, readAt: Date.now() };
  } catch (_) { return { ok: false, error: 'could not read the history' }; }
});

// One commit: its record and the files it touched.
ipcMain.handle('git:show', async (_e, { root, sha } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  const v = GitRef.validateSha(sha);
  if (!v.ok) return { ok: false, error: 'bad commit id' };
  const opts = { timeout: 8000, maxBuffer: 16 * 1024 * 1024 };
  try {
    const record = gitOut(['-C', rootAbs, 'show', '--no-patch', '--format=' + SC_LOG_FORMAT, '--end-of-options', v.value, '--'], opts);
    if (record === null) return { ok: false, error: 'there is no commit by that id here' };
    const stat = gitOut(['-C', rootAbs, 'show', '--numstat', '--find-renames', '--format=', '--end-of-options', v.value, '--'], opts) || '';
    const named = gitOut(['-C', rootAbs, 'show', '--name-status', '--no-renames', '-z', '--format=', '--end-of-options', v.value, '--'], opts) || '';
    const kinds = new Map(Array.from(named.matchAll(/([A-Z])\0([^\0]+)\0/g), (m) => [m[2], m[1]]));
    const parsed = GitRefs.parseNumstat(stat);
    const truncated = parsed.length > SC_MAX_ENTRIES;
    const files = (truncated ? parsed.slice(0, SC_MAX_ENTRIES) : parsed).map((f) => ({
      status: f.oldPath ? 'R' : kinds.get(f.path) || 'M',
      path: f.path,
      oldPath: f.oldPath,
      adds: f.adds,
      dels: f.dels,
      binary: f.binary,
    }));
    return { ok: true, record, files, truncated };
  } catch (_) { return { ok: false, error: 'could not read that commit' }; }
});

// The only call that touches the network. The remote name has to match an entry
// git itself enumerated, no refspec is accepted, and no credential is collected:
// an auth-shaped failure hands the command back to the user.
ipcMain.handle('git:fetch', async (_e, { root, remote } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  try {
    const names = String(gitOut(['-C', rootAbs, 'remote']) || '').split('\n').map((s) => s.trim()).filter(Boolean);
    if (!names.length) return { ok: false, error: 'this repository has no remote' };
    let name = names.includes('origin') ? 'origin' : names[0];
    if (typeof remote === 'string' && remote) {
      if (!names.includes(remote)) return { ok: false, error: 'that remote is not configured here' };
      name = remote;
    }
    const r = await gitRun(['-C', rootAbs, 'fetch', '--prune', '--no-tags', '--', name], { timeout: 60000 });
    if (!r.ok) {
      if (r.timedOut) return { ok: false, code: 'timeout', error: 'the fetch timed out' };
      const err = String(r.stderr || '');
      if (/authentication failed|could not read username|could not read password|permission denied|publickey|terminal prompts disabled|invalid username or password|repository not found/i.test(err)) {
        return { ok: false, code: 'auth-required', error: 'this remote needs credentials Husk does not hold', detail: scDetail(err) };
      }
      return { ok: false, code: 'network', error: 'could not reach ' + name, detail: scDetail(err) };
    }
    const counts = await scTrackCounts(rootAbs);
    const gitDir = gitLine(['-C', rootAbs, 'rev-parse', '--absolute-git-dir']);
    return {
      ok: true,
      ahead: counts.ahead,
      behind: counts.behind,
      fetchedAtMs: gitDir ? scMtime(path.join(gitDir, 'FETCH_HEAD')) : null,
    };
  } catch (_) { return { ok: false, code: 'network', error: 'could not fetch' }; }
});

// The remote's web address, built by the allowlist converter. The handler
// returns the URL and opens nothing.
ipcMain.handle('git:openRemote', async (_e, { root, kind, ref, rel, line, sha } = {}) => {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'root required' };
  const rootAbs = path.resolve(root);
  const want = kind === 'file' || kind === 'commit' ? kind : 'repo';
  const opts = { kind: want };
  if (want === 'commit') {
    const v = GitRef.validateSha(sha);
    if (!v.ok) return { ok: false, error: 'bad commit id' };
    opts.sha = v.value;
  }
  if (want === 'file') {
    const vr = GitRef.validateRef(ref);
    if (!vr.ok) return { ok: false, error: 'bad ref' };
    const vp = scRel(rootAbs, rel);
    if (!vp.ok) return { ok: false, error: vp.error };
    opts.ref = vr.value;
    opts.path = vp.value;
    opts.line = scInt(line, 0, 10000000, 0);
  }
  try {
    const remoteUrl = gitLine(['-C', rootAbs, 'config', '--get', 'remote.origin.url']);
    if (!remoteUrl) return { ok: false, code: 'no-remote', error: 'this repository has no remote' };
    const url = webUrlFor(remoteUrl, opts);
    if (!url) return { ok: false, code: 'unknown-host', error: 'Husk cannot turn that remote into a web address' };
    return { ok: true, url };
  } catch (_) { return { ok: false, code: 'unknown-host', error: 'Husk cannot turn that remote into a web address' }; }
});

// The one write reachable from the empty state. The branch name is a literal
// here, and a folder that already sits inside a repository is refused.
// Initialization also accepts an open chat folder without registering it as a project.
function chatFolderGate(root) {
  if (typeof root !== 'string' || !root) return { ok: false, error: 'Choose a working folder first.' };
  let resolved;
  try { resolved = fs.realpathSync(path.resolve(root)); if (!fs.statSync(resolved).isDirectory()) return { ok: false, error: 'The working folder is no longer a directory.' }; } catch (_) { return { ok: false, error: 'Working folder not found.' }; }
  if (resolved === path.parse(resolved).root || resolved === fs.realpathSync(HOME) || isAutopilotWorkspacePath(resolved)) return { ok: false, code: 'ineligible', error: 'Choose a project folder.' };
  const allowed = [...chatRuntime.list().map(c => c.cwd), ..._projectsList().map(p => p && p.path)].filter(Boolean);
  if (!allowed.some(p => { try { return fs.realpathSync(p) === resolved; } catch (_) { return false; } })) return { ok: false, code: 'ineligible', error: 'This folder is not an open chat or project.' };
  return { ok: true, root: resolved };
}

const folderChanges = require('./lib/folder-changes').createFolderChanges();
for (const action of ['begin', 'finish', 'status', 'diff']) {
  ipcMain.handle('folderChanges:' + action, async (_e, input = {}) => {
    const gate = chatFolderGate(input.root);
    if (!gate.ok) return gate;
    try { return await folderChanges[action](gate.root, action === 'diff' ? input.rel : input.id); }
    catch (_) { return { ok: false, error: 'Could not compare the working folder.' }; }
  });
}

ipcMain.handle('git:init', async (_e, { root, confirm } = {}) => {
  let gate = gitMutateGate(root);
  if (!gate.ok) gate = chatFolderGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  if (confirm !== true) return { ok: false, error: 'initializing needs a confirmation' };
  try { return await gitSetup.initialize(rootAbs); }
  catch (_) { return { ok: false, error: 'Could not initialize Git. Check the folder and try again.' }; }
});

// One watcher per window, on the resolved git directory only and never on the
// working tree. Bursts are coalesced into one message. This is an accelerator:
// the page's own poll is what makes freshness correct.
let scWatch = null;

function scStopWatch() {
  if (!scWatch) return;
  if (scWatch.timer) { try { clearTimeout(scWatch.timer); } catch (_) {} }
  try { scWatch.watcher.close(); } catch (_) {}
  scWatch = null;
}

function scWatchReason(name) {
  const base = typeof name === 'string' ? name : '';
  if (base === 'HEAD' || base === 'ORIG_HEAD') return 'head';
  if (base === 'index' || base.indexOf('index.') === 0) return 'index';
  if (base === 'FETCH_HEAD') return 'fetch';
  return 'refs';
}

ipcMain.handle('git:watch', async (_e, { root } = {}) => {
  const gate = gitMutateGate(root);
  if (!gate.ok) return gate;
  const rootAbs = gate.root;
  const gitDir = gitLine(['-C', rootAbs, 'rev-parse', '--absolute-git-dir']);
  if (!gitDir) return { ok: false, error: 'this folder is not a repository' };
  scStopWatch();
  try {
    const watcher = fs.watch(gitDir, { persistent: false }, (_type, name) => {
      if (!scWatch) return;
      if (!scWatch.reason) scWatch.reason = scWatchReason(name);
      if (scWatch.timer) return;
      scWatch.timer = setTimeout(() => {
        const reason = scWatch && scWatch.reason ? scWatch.reason : 'refs';
        if (scWatch) { scWatch.timer = null; scWatch.reason = null; }
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('git:changed', { root: rootAbs, reason });
        }
      }, SC_WATCH_DEBOUNCE_MS);
    });
    watcher.on('error', () => { scStopWatch(); });
    scWatch = { root: rootAbs, gitDir, watcher, timer: null, reason: null };
    if (mainWindow) {
      try { mainWindow.removeListener('closed', scStopWatch); } catch (_) {}
      mainWindow.once('closed', scStopWatch);
    }
    return { ok: true, watching: true };
  } catch (_) {
    scStopWatch();
    return { ok: false, error: 'could not watch this repository' };
  }
});

ipcMain.handle('git:unwatch', async () => {
  scStopWatch();
  return { ok: true, watching: false };
});

// ─── Voice (local TTS, no API keys) ─────────────────────────────────────────────
//
// Two backends:
//   - Linux: Piper (downloaded into ~/.local/share/husk/piper, ~50 MB)
//   - macOS: the built-in `say` command, with no install or download. The Piper
//     binary is x86_64 ELF and does not run on Darwin, so the darwin branch uses
//     `say` and never installs Piper.

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

// Detect WSL: /proc/version on WSL kernels contains "microsoft" or "wsl".
// Result is cached so /proc/version is only read once.
const IS_WSL = (() => {
  try {
    const v = fs.readFileSync('/proc/version', 'utf8').toLowerCase();
    return v.includes('microsoft') || v.includes('wsl');
  } catch (_) { return false; }
})();

// Under WSL the user's HOME is often /mnt/c/Users/…, a Windows-backed
// filesystem. Extracting Linux tarballs (which contain symlinks) onto it
// fails with "Invalid argument". When we detect that situation we compute
// a path that lives on the native Linux filesystem instead.
function getHuskDataDir() {
  if (!IS_MAC && IS_WSL && HOME.startsWith('/mnt/')) {
    // Honour $XDG_DATA_HOME if it is set and itself not Windows-mounted.
    const xdg = process.env.XDG_DATA_HOME;
    if (xdg && !xdg.startsWith('/mnt/')) return path.join(xdg, 'husk');
    // Derive a native /home/<user> from environment variables.
    const user = process.env.USER || process.env.LOGNAME;
    if (user) return path.join('/home', user, '.local', 'share', 'husk');
    // Last resort: use the system temp directory (universally writable).
    return path.join(os.tmpdir(), 'husk');
  }
  return path.join(HOME, '.local', 'share', 'husk');
}

const HUSK_DATA = getHuskDataDir();
const PIPER_DIR = path.join(HUSK_DATA, 'piper');
const PIPER_BIN = path.join(PIPER_DIR, IS_WIN ? 'piper.exe' : 'piper');
const VOICES_DIR = path.join(PIPER_DIR, 'voices');

const PIPER_RELEASE = IS_WIN
  ? 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip'
  : 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz';
// Expected sha256 of the release assets above.
const PIPER_SHA256 = IS_WIN
  ? 'f3c58906402b24f3a96d92145f58acba6d86c9b5db896d207f78dc80811efcea'
  : 'a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992';
const VOICE_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main';
const MAC_SAY_BIN = '/usr/bin/say';
const MAC_DEFAULT_VOICE = 'Samantha';
// A small curated list of macOS system voices that ship by default. The
// renderer feeds these into the same dropdown that lists Piper voices on
// Linux, so the existing UI keeps working unchanged.
const MAC_SAY_VOICES = ['Samantha', 'Alex', 'Daniel', 'Karen', 'Moira', 'Tessa', 'Victoria'];

function listInstalledVoices() {
  if (IS_MAC) return MAC_SAY_VOICES;
  try {
    return fs.readdirSync(VOICES_DIR)
      .filter((f) => f.endsWith('.onnx'))
      .map((f) => f.slice(0, -5));
  } catch (_) { return []; }
}

function piperReady() {
  if (IS_MAC) return fs.existsSync(MAC_SAY_BIN);
  return fs.existsSync(PIPER_BIN) && listInstalledVoices().length > 0;
}

ipcMain.handle('voice:status', () => ({
  installed: piperReady(),
  binaryPresent: IS_MAC ? fs.existsSync(MAC_SAY_BIN) : fs.existsSync(PIPER_BIN),
  voices: listInstalledVoices(),
  platform: process.platform,
  backend: IS_MAC ? 'say' : 'piper',
}));

function emitVoiceProgress(stage, detail) {
  if (mainWindow) mainWindow.webContents.send('voice:progress', { stage, detail });
}

function runStep(cmd, args, label) {
  return new Promise((resolve, reject) => {
    emitVoiceProgress('step', label);
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString('utf8'); });
    p.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${label} failed: ${err.slice(0, 300)}`)));
    p.on('error', reject);
  });
}

ipcMain.handle('voice:install', async (_e, { voice = 'en_US-amy-medium' } = {}) => {
  // macOS uses the built-in `say` command. No download, no install.
  if (IS_MAC) {
    if (!fs.existsSync(MAC_SAY_BIN)) {
      return { ok: false, error: 'macOS say(1) not found at /usr/bin/say' };
    }
    emitVoiceProgress('done', 'macOS say is ready (no install needed)');
    return { ok: true, voices: listInstalledVoices(), backend: 'say' };
  }
  try {
    fs.mkdirSync(HUSK_DATA, { recursive: true });
    fs.mkdirSync(VOICES_DIR, { recursive: true });

    if (!fs.existsSync(PIPER_BIN)) {
      // Windows ships a .zip (piper.exe + DLLs + espeak-ng-data); Linux a
      // .tar.gz. `tar -xf` auto-detects both on Win10+ (bsdtar) and Linux.
      // Private staging directory per install.
      const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-piper-'));
      const archivePath = path.join(stageDir, IS_WIN ? 'piper.zip' : 'piper.tar.gz');
      const cleanup = () => { try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (_) {} };
      try {
        await runStep('curl', ['-fsSL', '-o', archivePath, PIPER_RELEASE], 'Downloading Piper binary');

        // Checked before extraction.
        const got = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
        if (got !== PIPER_SHA256) {
          return { ok: false, error: 'The downloaded voice engine did not match its expected checksum, so it was discarded. Nothing was installed.' };
        }

        await runStep('tar', ['-xf', archivePath, '-C', HUSK_DATA], 'Extracting Piper');
      } finally { cleanup(); }
      if (!IS_WIN) { try { fs.chmodSync(PIPER_BIN, 0o755); } catch (_) {} }
    }

    const onnxPath = path.join(VOICES_DIR, voice + '.onnx');
    const jsonPath = onnxPath + '.json';
    if (!fs.existsSync(onnxPath) || !fs.existsSync(jsonPath)) {
      const parts = voice.split('-');
      const lang = parts[0].split('_')[0];
      const locale = parts[0];
      const name = parts[1];
      const quality = parts[2];
      const url = `${VOICE_BASE}/${lang}/${locale}/${name}/${quality}/${voice}`;
      await runStep('curl', ['-fsSL', '-o', onnxPath, url + '.onnx'], `Downloading voice ${voice}`);
      await runStep('curl', ['-fsSL', '-o', jsonPath, url + '.onnx.json'], 'Downloading voice metadata');
    }

    emitVoiceProgress('done', 'Voice ready');
    return { ok: true, voices: listInstalledVoices() };
  } catch (err) {
    emitVoiceProgress('error', err.message);
    return { ok: false, error: err.message };
  }
});

let speakProc = null;
ipcMain.handle('voice:speak', async (_e, { text, voice, rate = 1.0 }) => {
  if (!text || !text.trim()) return { ok: false, error: 'Empty text' };

  if (IS_MAC) {
    if (!fs.existsSync(MAC_SAY_BIN)) return { ok: false, error: 'macOS say(1) not found' };
    if (speakProc) { try { speakProc.kill(); } catch (_) {} speakProc = null; }
    const sayVoice = (voice && MAC_SAY_VOICES.includes(voice)) ? voice : MAC_DEFAULT_VOICE;
    // say's -r is words per minute. Default ~175. Map our 0.5..1.6 scalar onto a sensible range.
    const wpm = Math.max(120, Math.min(280, Math.round(175 * (rate || 1.0))));
    const args = ['-v', sayVoice, '-r', String(wpm), text];
    const proc = spawn(MAC_SAY_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    speakProc = proc;
    proc.on('close', () => { if (speakProc === proc) speakProc = null; });
    proc.on('error', () => { if (speakProc === proc) speakProc = null; });
    return { ok: true };
  }

  if (!piperReady()) return { ok: false, error: 'Piper not installed' };

  const onnxPath = path.join(VOICES_DIR, (voice || 'en_US-amy-medium') + '.onnx');
  const jsonPath = onnxPath + '.json';
  if (!fs.existsSync(onnxPath)) return { ok: false, error: 'Voice file missing' };

  let sampleRate = 22050;
  try { sampleRate = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))?.audio?.sample_rate || 22050; } catch (_) {}

  // Stop any in-flight speech so we don't queue forever.
  if (speakProc) { try { speakProc.kill(); } catch (_) {} speakProc = null; }

  if (IS_WIN) {
    // Windows has no aplay/ffplay. Render to a temp WAV, then play it with the
    // built-in .NET SoundPlayer via PowerShell and delete it afterward. cwd is
    // PIPER_DIR so piper.exe finds its DLLs and espeak-ng-data.
    const wavPath = path.join(os.tmpdir(), `husk-voice-${Date.now()}.wav`);
    const winArgs = ['--model', onnxPath, '--output_file', wavPath];
    if (rate && rate !== 1.0) winArgs.push('--length-scale', String(1.0 / rate));
    const piper = spawn(PIPER_BIN, winArgs, { cwd: PIPER_DIR, stdio: ['pipe', 'ignore', 'ignore'] });
    speakProc = piper;
    try { piper.stdin.write(text); piper.stdin.end(); } catch (_) {}
    piper.on('error', () => { if (speakProc === piper) speakProc = null; });
    piper.on('close', (code) => {
      if (speakProc === piper) speakProc = null;
      if (code !== 0) { try { fs.unlinkSync(wavPath); } catch (_) {} return; }
      const ps = spawn('powershell', ['-NoProfile', '-Command',
        `(New-Object Media.SoundPlayer -ArgumentList '${wavPath}').PlaySync(); Remove-Item -LiteralPath '${wavPath}'`],
        { stdio: 'ignore' });
      speakProc = ps;
      ps.on('close', () => { if (speakProc === ps) speakProc = null; });
      ps.on('error', () => { if (speakProc === ps) speakProc = null; });
    });
    return { ok: true };
  }

  const piperArgs = ['--model', onnxPath, '--output-raw'];
  if (rate && rate !== 1.0) piperArgs.push('--length-scale', String(1.0 / rate));

  const env = { ...process.env, LD_LIBRARY_PATH: PIPER_DIR };
  const piper = spawn(PIPER_BIN, piperArgs, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  speakProc = piper;

  const player = fs.existsSync('/usr/bin/aplay') ? '/usr/bin/aplay' : (fs.existsSync('/usr/bin/ffplay') ? '/usr/bin/ffplay' : null);
  if (!player) { piper.kill(); return { ok: false, error: 'No audio player found (need aplay or ffplay)' }; }

  const playerArgs = player.endsWith('aplay')
    ? ['-q', '-r', String(sampleRate), '-f', 'S16_LE', '-t', 'raw', '-']
    : ['-nodisp', '-autoexit', '-loglevel', 'quiet', '-f', 's16le', '-ar', String(sampleRate), '-ac', '1', '-i', '-'];
  const aud = spawn(player, playerArgs, { stdio: ['pipe', 'ignore', 'ignore'] });

  piper.stdout.pipe(aud.stdin);
  piper.stdin.write(text);
  piper.stdin.end();

  piper.on('close', () => { speakProc = null; try { aud.stdin.end(); } catch (_) {} });
  return { ok: true };
});

ipcMain.handle('voice:stop', () => {
  if (speakProc) { try { speakProc.kill('SIGTERM'); } catch (_) {} speakProc = null; }
  return { ok: true };
});

ipcMain.handle('voice:uninstall', async () => {
  if (speakProc) { try { speakProc.kill('SIGTERM'); } catch (_) {} speakProc = null; }
  // macOS: nothing to uninstall (using built-in say). Just confirm.
  if (IS_MAC) return { ok: true, voices: listInstalledVoices() };
  try {
    if (fs.existsSync(PIPER_DIR)) fs.rmSync(PIPER_DIR, { recursive: true, force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ─── Auto-update (electron-updater + GitHub Releases) ──────────────────────────
//
// Flow per platform:
//   Windows NSIS  full auto-update: check, download, quitAndInstall
//   AppImage      full auto-update (the AppImage runtime swaps in the new image)
//   macOS dmg     auto-update requires signing. On unsigned builds we surface
//                 the new version + a 'Download from GitHub' button, no install.
//   deb / rpm     install through the system package manager with authorization.
//   dev mode      autoUpdater is disabled by electron-updater itself.
//
// Status events are pushed to the renderer over 'update:status'. A pending
// update marks the topbar Help button and its menu from every page, a one-time
// notice announces each new release, and Preferences > About carries the CTA
// for whichever state we are in.

let updaterInstance = null;
let updaterInitialTimer = null;
let updaterPeriodicTimer = null;
let updaterLogPath = null;
function stopAutoUpdater() {
  if (updaterInitialTimer) { clearTimeout(updaterInitialTimer); updaterInitialTimer = null; }
  if (updaterPeriodicTimer) { clearInterval(updaterPeriodicTimer); updaterPeriodicTimer = null; }
}
let updateState = { status: 'idle', current: PKG.version };
let updateInstallAttempted = false;

function sendUpdateStatus(extra = {}) {
  updateState = { ...updateState, ...extra };
  if (mainWindow) mainWindow.webContents.send('update:status', updateState);
}

// How this copy of Husk was installed. electron-builder writes package-type next
// to the app for deb/rpm/pacman targets; its absence plus an APPIMAGE env var
// means AppImage. The renderer uses this to name the right manual update command
// when the automatic path cannot complete.
function huskPackageType() {
  try {
    return fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim();
  } catch (_) {
    if (process.env.APPIMAGE) return 'appimage';
    return process.platform === 'darwin' ? 'dmg' : (process.platform === 'win32' ? 'nsis' : '');
  }
}

function setupAutoUpdater() {
  if (!app.isPackaged) {
    sendUpdateStatus({ status: 'idle', dev: true });
    return;
  }
  let autoUpdater;
  try { autoUpdater = require('electron-updater').autoUpdater; }
  catch (err) {
    sendUpdateStatus({ status: 'error', error: 'updater module missing' });
    return;
  }
  updaterInstance = autoUpdater;
  autoUpdater.autoDownload = false;       // we choose when to download
  autoUpdater.autoInstallOnAppQuit = false;
  // No web installer is shipped, so the feed may not name one.
  autoUpdater.disableWebInstaller = true;

  // Route the updater's log to a file. It defaults to `console`, whose output is
  // unreachable for a GUI-launched app.
  try {
    const log = require('electron-log');
    log.transports.file.level = 'info';
    autoUpdater.logger = log;
    updaterLogPath = log.transports.file.getFile().path;
  } catch (_) { /* logging is best effort, never block the updater */ }

  // electron-updater renames the AppImage on disk when the existing filename
  // carries a version (AppImageUpdater.doInstall). The installer uses a stable
  // name so this rarely fires, but a hand-installed versioned AppImage still
  // needs its launcher repointed at the new file.
  autoUpdater.on('appimage-filename-updated', (newPath) => {
    try {
      const link = path.join(os.homedir(), '.local', 'bin', 'husk');
      if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) {
        fs.rmSync(link, { force: true });
      }
      fs.symlinkSync(newPath, link);
    } catch (_) { /* the app still updated; a stale symlink is not fatal */ }
  });

  autoUpdater.on('checking-for-update', () => sendUpdateStatus({ status: 'checking' }));
  autoUpdater.on('update-available', (info) => sendUpdateStatus({
    status: 'available',
    version: info.version,
    releaseDate: info.releaseDate,
    releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : '',
    url: `https://github.com/DorShaer/Husk/releases/tag/v${info.version}`,
  }));
  autoUpdater.on('update-not-available', () => sendUpdateStatus({ status: 'up-to-date' }));
  autoUpdater.on('download-progress', (p) => sendUpdateStatus({
    status: 'downloading',
    percent: Math.round(p.percent || 0),
  }));
  autoUpdater.on('update-downloaded', (info) => sendUpdateStatus({
    status: 'ready',
    version: info.version,
  }));
  // Tag which phase failed. A failed check and a failed install need different
  // copy: one cannot reach GitHub, the other was refused by the package manager
  // and has a manual command the user can run instead.
  autoUpdater.on('error', (err) => sendUpdateStatus({
    status: 'error',
    error: (err && err.message) || String(err),
    phase: updateInstallAttempted ? 'install' : 'check',
    packageType: huskPackageType(),
    logPath: updaterLogPath,
  }));

  // Fire one check shortly after launch and again every 6 hours. Both timers are
  // stored and unref'd so they can be cleared at quit and never pin the event
  // loop open after the window closes.
  updaterInitialTimer = setTimeout(() => { try { autoUpdater.checkForUpdates(); } catch (_) {} }, 4000);
  updaterInitialTimer.unref();
  updaterPeriodicTimer = setInterval(() => { try { autoUpdater.checkForUpdates(); } catch (_) {} }, 6 * 60 * 60 * 1000);
  updaterPeriodicTimer.unref();
}

// Synchronous on purpose. The preload reads this at document start and stamps
// the theme onto <body> the moment it exists, which is what keeps a light
// install from painting index.html's baked-in dark default first.
ipcMain.on('config:boot-theme', (e) => {
  e.returnValue = {
    theme: config.theme,
    accent: config.accent,
    mode: themes.isLightTheme(config.theme) ? 'light' : 'dark',
    accentVars: config.accent === themes.CUSTOM_ACCENT ? themes.deriveAccent(config.accentCustom, config.theme) : null,
    // Read here too, so the preload restores the saved zoom before first paint.
    uiZoom: sanitizeZoom(config.uiZoom),
  };
});

ipcMain.handle('update:get', () => updateState);

ipcMain.handle('update:check', async () => {
  // In dev mode there is no updater. Re-emit current state (preserving dev:true)
  // so the popover refreshes its dev-mode copy instead of looking dead.
  if (!updaterInstance) { sendUpdateStatus({}); return updateState; }
  try { await updaterInstance.checkForUpdates(); } catch (err) {
    sendUpdateStatus({ status: 'error', error: err.message });
  }
  return updateState;
});

ipcMain.handle('update:download', async () => {
  if (!updaterInstance) return { ok: false, error: 'no updater' };
  try { await updaterInstance.downloadUpdate(); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('update:install', () => {
  if (!updaterInstance) return { ok: false, error: 'no updater' };
  // Quit, install, relaunch, with forceRunAfter so the user does not have to
  // relaunch by hand. Called inline and reported on: on Linux the install shells
  // out to the package manager through pkexec, and those failures reach the
  // renderer rather than being swallowed here.
  updateInstallAttempted = true;
  try {
    updaterInstance.quitAndInstall(false, true);
    // A successful install quits the app, so reaching this line means the
    // package manager declined. electron-updater reports that through its
    // 'error' event, which the handler above turns into an 'install' failure.
    return { ok: true };
  } catch (err) {
    const message = (err && err.message) || String(err);
    sendUpdateStatus({
      status: 'error',
      error: message,
      phase: 'install',
      packageType: huskPackageType(),
      logPath: updaterLogPath,
    });
    return { ok: false, error: message };
  }
});

ipcMain.handle('update:open-release', (_e, url) => {
  if (typeof url === 'string' && /^https:\/\/github\.com\/DorShaer\/Husk\/releases/.test(url)) {
    shell.openExternal(url);
    return { ok: true };
  }
  shell.openExternal('https://github.com/DorShaer/Husk/releases');
  return { ok: true };
});

// Open an http(s) URL in the user's default browser. Used by the
// terminal link click handler (xterm WebLinksAddon) and any future
// in-renderer surface that needs to surface a clickable URL.
// ─── Web preview ─────────────────────────────────────────────────────────────

const { localUrl: previewUrl } = require('./lib/preview-url');
const { serveFolder } = require('./lib/static-site');
const { devScript } = require('./lib/dev-script');
const { holdsSecret } = require('./lib/page-driver');
const { createDockerBrowser, SAYS: BROWSER_NEEDS } = require('./lib/docker-browser');
// Test runs point the isolated browser at a stand-in; unset in normal use.
const webStub = process.env.HUSK_E2E === '1' ? Number(process.env.HUSK_WEB_STUB) || 0 : 0;
const previewEmit = (key, event) => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('preview:event', { key, event }); } catch (_) {} };
const previewViews = require('./lib/preview-view').createPreviewViews({
  WebContentsView: require('electron').WebContentsView,
  getWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
  emit: (key, event) => previewEmit(key, { ...event, web: false }),
  paused: (key) => previewHeld.has(key),
  typed: (key) => typedHere(key),
  color: cursorColor,
});
// The agent's cursor in the app's accent, deep enough to carry white text on any page.
function cursorColor() {
  const accent = themes.ACCENTS.find((a) => a.id === config.accent);
  try { return themes.deriveAccent(accent ? accent.swatch[0] : config.accentCustom, 'light')['--accent']; } catch (_) { return ''; }
}
const previewRunner = require('./lib/preview-runner').createRunner({ spawn, env: () => buildAgentEnv(''), emit: (key, event) => { if (event.type === 'url') browserPolicy.own(key, event.url); previewEmit(key, event); } });
const previewSites = new Map(); // key -> { root, file, url, close }
function closePreview(key) {
  previewKind.delete(key);
  previewHeld.delete(key);
  typedLast.delete(key);
  previewViews.close(key);
  webPages.close(key);
  previewRunner.stop(key);
  const site = previewSites.get(key);
  if (site) { previewSites.delete(key); site.close(); }
}
// Ends every page. Machines get a moment to be ended before the app is gone.
let pagesEnding = null;
function closeAllPreviews() {
  previewViews.closeAll();
  previewRunner.stopAll();
  if (webPages.count()) pagesEnding = Promise.race([webPages.closeAll(), new Promise((r) => setTimeout(r, 5000))]).finally(() => { pagesEnding = null; });
  for (const key of [...previewSites.keys()]) closePreview(key);
}
app.on('before-quit', closeAllPreviews);
app.on('will-quit', (event) => {
  if (!pagesEnding) return;
  event.preventDefault();
  pagesEnding.finally(leave);
});

// Whether an address a chat mentioned answers, and whether what it serves is a
// page. url is the part of it that was tried.
ipcMain.handle('preview:probe', async (_e, { key, url: value } = {}) => {
  const url = previewUrl(value) && browserPolicy.tries(key, previewUrl(value));
  if (!url) return { up: false, page: false };
  try {
    const res = await fetch(url, { headers: { Accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(4000) });
    if (res.body) res.body.cancel().catch(() => {});
    const page = (res.status >= 300 && res.status < 400) || /\btext\/html\b/i.test(res.headers.get('content-type') || '');
    return { url, up: true, page: page && res.status !== 404 };
  } catch (err) {
    // The panel takes a certificate this computer made for itself.
    const signed = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(String(err.cause && err.cause.code));
    return { url, up: signed, page: signed };
  }
});
// The folder a preview may run or serve: this chat's own, or one it wrote an app in.
function previewRoot(key, root) {
  if (appWatch.runs(key, root)) return { ok: true, root };
  return chatFolderGate(root);
}
ipcMain.handle('preview:options', (_e, { key, root } = {}) => {
  const wrote = appWatch.latest(key);
  if (wrote.app) return { ok: true, root: wrote.app.root, command: wrote.app.command, page: '' };
  if (wrote.page) return { ok: true, root: '', command: '', page: wrote.page };
  const gate = chatFolderGate(root);
  if (!gate.ok) return gate;
  const script = devScript(gate.root);
  const page = ['index.html', 'public/index.html', 'dist/index.html'].map((p) => path.join(gate.root, p)).find((p) => fs.existsSync(p)) || '';
  return { ok: true, root: gate.root, command: script ? script.label : '', page };
});
ipcMain.handle('preview:run', (_e, { key, root } = {}) => {
  const gate = previewRoot(key, root);
  if (!gate.ok) return gate;
  const script = devScript(gate.root);
  if (!script || typeof key !== 'string') return { ok: false, error: 'This folder has no script that starts an app.' };
  previewRunner.start(key, gate.root, script.steps);
  return { ok: true };
});
// Serves a page's folder for one chat and answers with the page's address.
async function previewSite(key, file) {
  const dir = path.dirname(file);
  // Folders that hold far more than one app serve only what this chat wrote.
  const { cwd } = chatRuntime.info(key) || {};
  const same = (a, b) => realPathInside(a, b) && realPathInside(b, a);
  const own = !!cwd && !realPathInside(HOME, cwd) && realPathInside(dir, cwd);
  const personal = ['desktop', 'documents', 'downloads', 'music', 'pictures', 'videos'].some((name) => { try { return same(dir, app.getPath(name)); } catch (_) { return false; } })
    || (same(path.dirname(dir), HOME) && /^(?:desktop|documents|downloads|movies|music|pictures|public|videos)$/i.test(path.basename(dir)));
  const shared = personal || realPathInside(HOME, dir) || same(dir, os.tmpdir()) || (!own && same(path.dirname(dir), HOME));
  let site = previewSites.get(key);
  if (!site || site.root !== dir) {
    if (site) site.close();
    site = { root: dir, ...await serveFolder(dir, shared ? (f) => appWatch.wrote(key, f) : undefined) };
    previewSites.set(key, site);
  }
  site.file = file;
  return site.url + encodeURIComponent(path.basename(file));
}
ipcMain.handle('preview:site', async (_e, { key, root, file } = {}) => {
  if (typeof key !== 'string' || typeof file !== 'string' || !path.isAbsolute(file)) return { ok: false, error: 'No page to open.' };
  if (!appWatch.wrote(key, file)) {
    const gate = chatFolderGate(root);
    if (!gate.ok) return gate;
    if (!realPathInside(file, gate.root)) return { ok: false, error: 'That page is outside this chat\'s folder.' };
  }
  try { return { ok: true, url: await previewSite(key, file) }; } catch (_) { return { ok: false, error: 'Could not open that page.' }; }
});

// Docker gets only what it needs to be found and to find its own settings.
const DOCKER_ENV = /^(?:PATH|HOME|DOCKER_\w+|XDG_\w+|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles|SystemRoot|windir|TEMP|TMP)$/i;
function dockerEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => DOCKER_ENV.test(k)));
  if (process.platform !== 'win32') env.PATH = [env.PATH, '/usr/local/bin', '/opt/homebrew/bin', path.join(HOME, '.docker', 'bin')].filter(Boolean).join(':');
  return env;
}
const dockerBrowser = createDockerBrowser({ env: dockerEnv, owner: browserOwner, keep: (name, text) => writePrivate(fs, BROWSER_DIR, name, text) });
const { createWebPages, HELD: WebPagesHeld } = require('./lib/web-pages');
const webPages = createWebPages({
  box: dockerBrowser, emit: (key, event) => previewEmit(key, { ...event, web: true }), stub: webStub, color: cursorColor,
  idleMs: Number(webStub && process.env.HUSK_WEB_IDLE_MS) || undefined, beatMs: Number(webStub && process.env.HUSK_WEB_BEAT_MS) || undefined,
  // Always the user's to answer, also in a chat that is allowed everything.
  confirm: async (key, { label, action, key: pressed, url }) => (await chatRuntime.ask({
    tabId: key, always: true, title: action === 'press' ? `Press ${pressed}` : action === 'choose' ? 'Choose from a menu' : 'Click a button', site: { what: 'do', name: hostOf(url), url, says: label },
    options: [{ optionId: 'once', name: action === 'press' ? 'Press it' : action === 'choose' ? 'Choose it' : 'Click it', kind: 'allow_once' }, { optionId: 'no', name: 'Not now', kind: 'reject_once' }],
  })) === 'once',
});
// A random name of this install's own, so its containers can be told from another's.
function browserOwner() {
  if (!config.browserOwner) { config.browserOwner = crypto.randomBytes(8).toString('hex'); saveConfig(config); }
  return config.browserOwner;
}

const hostOf = (url) => { try { return new URL(url).host; } catch (_) { return 'this page'; } };
const previewKind = new Map(); // key -> 'local' | 'web', whichever page the chat has open
const pageOf = (key) => { const p = previewKind.get(key) === 'web' ? webPages : previewViews; return p.has(key) ? p : null; };
// Chats the user has taken a local page back in: 'user' until they give it back,
// 'typing' until their next message.
const previewHeld = new Map();
const typedLast = new Map(); // key -> when the user last typed on a local page
function typedHere(key) {
  typedLast.set(key, Date.now());
  if (previewHeld.has(key)) return;
  previewHeld.set(key, 'typing');
  previewEmit(key, { type: 'held', on: true, typing: true });
}
function handBack(key, at) {
  webPages.handBack(key, at);
  if (previewHeld.get(key) !== 'typing' || at < typedLast.get(key)) return;
  previewHeld.delete(key);
  previewEmit(key, { type: 'held', on: false });
}

const OFF = { error: 'The user has turned the browser off for agents in Husk. They can turn it on in Preferences.' };
const SETUP = 'The isolated browser is not set up yet. The user now sees how to set it up beside this chat. Ask them to finish that, then try again.';
const wishes = new Map(); // key -> the last thing this chat was sent to
async function openWeb(key, url, agent = false) {
  const wish = {};
  wishes.set(key, wish);
  const wanted = () => wishes.get(key) === wish;
  const need = webPages.has(key) ? '' : await dockerBrowser.needs();
  if (!wanted()) throw new Error('The user went to another page meanwhile.');
  if (need) { previewEmit(key, { type: 'setup', url, need }); throw Object.assign(new Error(SETUP), { code: 'setup' }); }
  previewKind.set(key, 'web');
  previewViews.hideOne(key);
  previewEmit(key, { type: 'starting', url, agent });
  let landed;
  try { landed = await webPages.open(key, url, { agent }); } catch (err) {
    if (!wanted()) throw err;
    if (webPages.has(key)) { if (err.code !== 'held') previewEmit(key, { type: 'failed', text: err.message, web: true }); }
    else if (err.code !== 'closed') previewEmit(key, { type: 'ended', code: err.code || 'lost', text: err.message, web: true });
    throw err;
  }
  if (!wanted()) {
    if (previewKind.get(key) !== 'web') webPages.close(key);
    throw new Error('The user went to another page meanwhile.');
  }
  previewEmit(key, { type: 'opened', url, web: true, agent });
  return landed;
}

// Asks whether an agent may open an address, naming only what Husk itself read from it.
// note is a warning, which only the user can answer.
async function askOpen(key, url, file, note) {
  const web = !file && !previewUrl(url);
  const name = file ? path.basename(file) : new URL(url).host;
  const answer = await chatRuntime.ask({
    tabId: key, always: !!note, title: `Open ${name}`, site: { what: 'open', name, url: file || url, web, note },
    options: [{ optionId: 'once', name: 'Open', kind: 'allow_once' }, ...(web ? [{ optionId: 'any', name: 'Allow every site in this chat', kind: 'allow_always' }] : []), { optionId: 'no', name: 'Not now', kind: 'reject_once' }],
  });
  const yes = (answer === 'once' || answer === 'any') && browserPolicy.mode() !== 'never';
  if (yes) browserPolicy.allow(key, url, answer);
  return yes ? '' : answer === 'no' ? 'The user said no. Do not ask again; go on without the page.' : 'The user did not answer. Go on without the page, or ask them.';
}

// A chat whose commands run unasked needs the user's word before its first web page.
const LOOSE = 'This chat runs commands without asking. Text on a web page can influence what it runs.';
const isLoose = (key) => runsUnasked((chatRuntime.info(key) || {}).command) && !browserPolicy.told(key);

async function agentOpens(key, args) {
  const given = String(args.url || '').trim();
  const { cwd } = chatRuntime.info(key) || {};
  let url = given ? previewUrl(given) || webUrl(given) : '';
  let file = '';
  if (given && !url) return { error: 'Only public http and https addresses, and pages on this computer, can be opened.' };
  if (!url && args.path) {
    file = path.resolve(cwd || HOME, String(args.path).replace(/^~(?=\/)/, HOME));
    if (!appWatch.wrote(key, file) && !(cwd && realPathInside(file, cwd))) return { error: 'Only pages in this chat\'s folder, or written in this chat, can be opened. The user can open others themselves.' };
    if (!/\.html?$/i.test(file) || !fs.existsSync(file)) return { error: 'There is no HTML file at that path.' };
    url = await previewSite(key, file);
    browserPolicy.own(key, url);
  }
  if (!url) { previewEmit(key, { type: 'blank' }); return { text: 'The browser panel is open on its start page. Nothing is loaded in it yet.' }; }
  const web = !previewUrl(url);
  if (web && holdsSecret(url)) return { error: 'That address carries what looks like a key or token, so it was not opened.' };
  const loose = web && isLoose(key);
  let chosen = browserPolicy.named(key, url, file ? path.basename(file) : '');
  if (loose || browserPolicy.open(key, url, file ? path.basename(file) : '') === 'ask') {
    const refused = await askOpen(key, url, file, loose ? LOOSE : '');
    if (refused) return { error: refused };
    if (loose) browserPolicy.tell(key);
    chosen = true;
  }
  if (pausedFor(key, 'open')) return { error: pausedFor(key, 'open') };
  if (web) {
    let landed;
    try { landed = await openWeb(key, url, true); } catch (err) { return { error: err.message }; }
    if (chosen) for (const at of browserPolicy.follows(key, url) ? [url, landed] : [url]) browserPolicy.allowSite(key, at);
  } else {
    wishes.delete(key);
    const missing = await previewViews.ready(key, url);
    if (missing) return { error: missing === 'unsaved' ? 'The page that is open has unsaved changes, so it stayed. The user can leave it from the panel.' : `Nothing answers at ${url}. Start the server and check its port.` };
    previewKind.set(key, 'local');
    previewEmit(key, { type: 'opened', url, site: file, agent: true });
    await new Promise((r) => setTimeout(r, 500));
  }
  return agentLooks(key, {});
}

async function agentLooks(key, args) {
  const page = pageOf(key);
  if (!page) return { error: 'Nothing is open in the browser panel. Call open first.' };
  const seen = await page.look(key, args);
  // Links and redirects can lead to a website the user has not said yes to; what
  // it holds is kept back until they do.
  if (page === webPages) {
    const verdict = browserPolicy.read(key, seen.url);
    const host = pageHost(seen.url);
    if (verdict === 'no') return browserPolicy.mode() === 'never' ? OFF : { error: 'The page is at an address that is not a public website, so it was not read. Go back, or open another.' };
    if (verdict === 'ask') {
      const answer = await chatRuntime.ask({
        tabId: key, title: `Go on at ${host}`, site: { what: 'read', name: host, url: seen.url.slice(0, 2000), web: true },
        options: [{ optionId: 'once', name: 'Go on', kind: 'allow_once' }, { optionId: 'any', name: 'Allow every site in this chat', kind: 'allow_always' }, { optionId: 'no', name: 'Not now', kind: 'reject_once' }],
      });
      if (answer !== 'once' && answer !== 'any') return { error: `The page is now at ${host}, and the user did not allow reading it. Go back, or ask them.` };
      browserPolicy.allow(key, `https://${host}/`, answer);
      return agentLooks(key, args);
    }
  } else {
    const asks = previewViews.frames(key).map(previewUrl).find((url) => browserPolicy.readLocal(key, url) === 'ask');
    if (asks) { const refused = await askOpen(key, asks, ''); return refused ? { error: refused } : agentLooks(key, args); }
  }
  const outside = page === webPages || previewViews.outside(key);
  if (outside && isLoose(key)) {
    const refused = await askOpen(key, seen.url, '', LOOSE);
    if (refused) return { error: refused };
    browserPolicy.tell(key);
    return agentLooks(key, args);
  }
  // What a web page says has now reached the agent, so its commands ask again.
  if (browserPolicy.mode() === 'never') return OFF;
  if (outside && browserPolicy.readSite(key) && (chatRuntime.info(key) || {}).allowAll) {
    chatRuntime.allowAll({ tabId: key, on: false });
    chatRuntime.say({ tabId: key, text: 'This chat has read a web page, so commands ask again. You can allow all once more.' });
  }
  return seen;
}

// Why an agent may not touch the page right now, or ''.
function pausedFor(key, name) {
  if (pageOf(key) === webPages) return webPages.held(key) ? WebPagesHeld : '';
  return name !== 'look' && previewHeld.has(key) ? 'The user has paused you on this page. You can still look. Ask them before trying again.' : '';
}

// One call at a time for each chat, in the order they came.
const agentTurns = new Map(); // key -> the last call
function browserCall(key, name, args) {
  const turn = (agentTurns.get(key) || Promise.resolve()).then(() => browserAnswer(key, name, args));
  const over = turn.catch(() => {}).then(() => { if (agentTurns.get(key) === over) agentTurns.delete(key); });
  agentTurns.set(key, over);
  return turn;
}

async function browserAnswer(key, name, args) {
  if (browserPolicy.mode() === 'never') return OFF;
  const paused = pausedFor(key, name);
  if (paused) { previewEmit(key, { type: 'waiting' }); return { error: paused }; }
  if (name === 'open') return agentOpens(key, args);
  const page = pageOf(key);
  if (!page) return { error: 'Nothing is open in the browser panel. Call open first.' };
  if (name === 'look') { previewEmit(key, { type: 'agent', text: 'Looking at the page' }); return agentLooks(key, args); }
  const url = page.where(key);
  if (page === webPages && browserPolicy.act(key, url) !== 'yes') return agentLooks(key, {});
  if (browserPolicy.act(key, url) === 'ask') {
    const host = new URL(url).host;
    const answer = await chatRuntime.ask({
      tabId: key, title: `Use ${host}`, site: { what: 'use', name: host, url },
      options: [{ optionId: 'once', name: 'Let it click and type', kind: 'allow_once' }, { optionId: 'no', name: 'Not now', kind: 'reject_once' }],
    });
    if (browserPolicy.mode() === 'never') return OFF;
    if (answer !== 'once') return { error: 'The user did not allow clicking and typing on that page. You can still look.' };
    browserPolicy.allow(key, url);
    const since = pausedFor(key, name);
    if (since) return { error: since };
    // The answer was for the page that was open when it was asked.
    if (page !== pageOf(key) || browserPolicy.act(key, page.where(key)) !== 'yes') return { error: 'The page changed while the user was answering. Look at it again first.' };
  }
  await page.act(key, args);
  return agentLooks(key, {});
}
const browserHost = require('./lib/browser-host').createBrowserHost({ call: browserCall, enabled: () => browserPolicy.mode() !== 'never', version: app.getVersion() });
const BROWSER_DIR = path.join(CONFIG_DIR, 'browser');
try { fs.rmSync(BROWSER_DIR, { recursive: true, force: true }); } catch (_) {}
app.on('before-quit', () => { browserHost.close(); try { fs.rmSync(BROWSER_DIR, { recursive: true, force: true }); } catch (_) {} });
// How a chat's CLI reaches the page: the server to start, and the same as a config file.
async function browserFor(key) {
  try {
    const server = await browserHost.serverFor(key);
    const { name, ...entry } = server;
    const file = writePrivate(fs, BROWSER_DIR, `${String(key).replace(/[^\w-]/g, '')}.json`, JSON.stringify({ mcpServers: { [name]: entry } }));
    return { ...server, file };
  } catch (_) { return null; }
}

// ── the panel's own requests ──
const isKey = (key) => typeof key === 'string' && !!key;
ipcMain.handle('preview:address', (_e, { key, typed } = {}) => {
  const url = typedAddress(typed);
  const web = !!url && !previewUrl(url);
  if (url && !web && isKey(key)) { browserPolicy.own(key, url); wishes.delete(key); }
  return { url, web };
});
// A website the panel opens. One the user chose is their approval of that site;
// going back or opening a page again is not.
ipcMain.handle('preview:web', async (_e, { key, url, chosen } = {}) => {
  const to = webUrl(url);
  if (!isKey(key) || !to) return { ok: false, error: 'That is not a public web address.' };
  if (chosen) browserPolicy.allow(key, to);
  try { await openWeb(key, to); return { ok: true }; } catch (err) { return { ok: false, code: err.code || '', error: err.message }; }
});
ipcMain.handle('preview:show', (_e, { key, url, rect, load } = {}) => {
  if (!isKey(key)) return { ok: false };
  previewKind.set(key, 'local');
  webPages.watch(key, false);
  return previewViews.show(key, url, rect, !!load);
});
// What a chat has open, for a window that was reloaded.
ipcMain.handle('preview:current', (_e, key) => {
  const page = pageOf(key);
  const url = page ? page.url(key) : '';
  if (!url) return null;
  const site = previewSites.get(key);
  return { url, web: page === webPages, held: page === webPages ? webPages.held(key) : previewHeld.get(key) || '', site: site && url.startsWith(site.url) ? site.file : '', running: previewRunner.status(key).running };
});
ipcMain.handle('preview:survey', async (_e, key) => { const page = pageOf(key); try { return page ? await page.survey(key) : null; } catch (_) { return null; } });
ipcMain.handle('preview:shot', (_e, key) => { const page = pageOf(key); return page ? page.shot(key) : ''; });
ipcMain.handle('preview:copy', (_e, key) => (pageOf(key) === webPages ? webPages.copy(key).catch(() => '') : ''));
ipcMain.handle('preview:stop', async (_e, key) => { closePreview(key); return { ok: true }; });
ipcMain.on('preview:hold', (_e, { key, on } = {}) => {
  if (pageOf(key) === webPages) webPages.hold(key, on);
  else { if (on) previewHeld.set(key, 'user'); else previewHeld.delete(key); previewEmit(key, { type: 'held', on: !!on }); }
});
ipcMain.on('preview:drop', (_e, key) => { browserHost.drop(key); closePreview(key); previewViews.drop(key); appWatch.drop(key); wishes.delete(key); browserPolicy.drop(key); });
ipcMain.on('preview:reply', (_e, { key, ...answer } = {}) => webPages.reply(key, answer));
ipcMain.on('preview:leaveAnyway', (_e, key) => previewViews.leaveAnyway(key));
ipcMain.on('preview:embed', (_e, { key, host } = {}) => previewViews.embed(key, host));
ipcMain.on('preview:focus', (_e, key) => previewViews.focus(key));
ipcMain.on('preview:place', (_e, { key, rect } = {}) => { if (rect) previewViews.place(key, rect); });
ipcMain.on('preview:hide', () => previewViews.hide());
ipcMain.on('preview:go', (_e, { key, action } = {}) => { const page = pageOf(key); if (page) page.go(key, action); });
ipcMain.on('preview:input', (_e, { key, event } = {}) => webPages.input(key, event));
ipcMain.on('preview:size', (_e, { key, ...size } = {}) => webPages.size(key, size));
ipcMain.on('preview:watch', (_e, { key, on } = {}) => webPages.watch(key, !!on));
ipcMain.on('preview:drawn', (_e, key) => webPages.drawn(key));

ipcMain.handle('browser:status', async () => { const need = await dockerBrowser.needs(); return { need, says: BROWSER_NEEDS[need] || '', alone: dockerBrowser.alone() }; });
ipcMain.handle('browser:prepare', async () => { try { await dockerBrowser.prepare(); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; } });
ipcMain.handle('browser:remove', async () => { await webPages.closeAll('off'); await dockerBrowser.remove(); return { ok: true }; });

ipcMain.handle('urls:openExternal', async (_e, url) => {
  if (typeof url !== 'string') return { ok: false, error: 'invalid url' };
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'unsupported scheme' };
  try { await shell.openExternal(url); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message || 'Could not open your browser.' }; }
});

// ─── Lifecycle ────────────────────────────────────────────────────────────────────

// Only one Husk at a time. A second launch focuses the existing window instead
// of spawning another process tree.
const gotLock = app.requestSingleInstanceLock();
// The running instance records its version here so a second launch can tell a
// repeat double-click (same version: focus and stay silent) from a launch of a
// different version (warn, since the new binary quits and the running window
// takes focus).
const instanceInfoPath = () => path.join(app.getPath('userData'), 'instance.json');
installFoundation = require('./lib/install-foundation').registerFoundation({
  ipcMain, dialog, window: () => mainWindow,
  getConfig: () => config,
  setConfig: (partial) => { config = { ...config, ...partial }; saveConfig(config); },
  installers: installHandlers,
  agentDir: path.join(CLAUDE_DIR, 'agents'), skillsDir: SHARED_SKILLS_DIR, promptsDir: HUSK_PROMPTS_DIR,
  prepareSkills: prepareSharedSkills, resolveAgents: resolveRepoAgentsDir,
  listWorkflows: () => loadWorkflows(),
  storePath: path.join(CONFIG_DIR, 'scan-results.json'),
  listLibrary: () => {
    const ScanGate = require('./lib/scan-gate');
    let servers = [];
    try { servers = SharedMcp.list(activeAgentCommand(), { sync: false }).servers || []; } catch (_) {}
    return [
      ...ScanGate.skillItems(listClaudeSkills(), fs),
      ...ScanGate.agentItems(getProfiles()),
      ...ScanGate.workflowItems(loadWorkflows()),
      ...ScanGate.mcpItems(servers),
    ];
  },
  readAgentPicks: (picks) => {
    const byLabel = new Map(AGENT_SOURCES.map((s) => [s.label, s]));
    const out = [];
    for (const pick of picks) {
      const src = byLabel.get(pick && pick.source);
      const fname = String((pick && pick.filename) || '');
      if (!src || !/^[^/\\]+\.md$/.test(fname) || fname.includes('..')) continue;
      try { out.push({ path: `agents/${fname}`, content: fs.readFileSync(path.join(src.dir, fname)) }); } catch (_) {}
    }
    return out;
  },
  workflowExport: (id) => {
    const workflow = loadWorkflows().find((w) => w.id === id);
    const built = WorkflowArtifact.buildArtifact(workflow, { huskVersion: PKG.version });
    return built.ok ? built.artifact : null;
  },
});

if (!gotLock) {
  let runningVersion = null;
  try { runningVersion = JSON.parse(fs.readFileSync(instanceInfoPath(), 'utf8')).version || null; } catch (_) {}
  if (runningVersion && runningVersion !== app.getVersion()) {
    const { dialog } = require('electron');
    try {
      dialog.showErrorBox(
        'A different Husk version is already running',
        `You launched Husk v${app.getVersion()}, but v${runningVersion} is still running.\n\n`
        + 'The running window was focused instead. To switch versions, fully quit '
        + 'the running Husk first, then launch again.'
      );
    } catch (_) {}
  }
  app.quit();
} else {
  try { fs.writeFileSync(instanceInfoPath(), JSON.stringify({ version: app.getVersion(), pid: process.pid })); } catch (_) {}
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // Surface main-process errors instead of swallowing them silently.
  process.on('uncaughtException', (err) => { try { console.error('[husk] uncaughtException:', err); } catch (_) {} });
  process.on('unhandledRejection', (err) => { try { console.error('[husk] unhandledRejection:', err); } catch (_) {} });

  app.whenReady().then(async () => {
    try { app.setAboutPanelOptions({ applicationName: 'Husk', applicationVersion: PKG.version, website: DOCS_URL }); } catch (_) {}
    // Secret fields decrypt once the keychain is reachable; a plain one on disk is re-written sealed.
    {
      const opened = ConfigSecrets.unsealConfig(config, configKeychain);
      config = opened.config;
      if (opened.failed.length) console.error(`[config] could not decrypt: ${opened.failed.join(', ')}`);
      else if (ConfigSecrets.needsSeal(config, configKeychain)) saveConfig(config);
    }
    protocol.handle(bgImage.SCHEME, serveBackground);
    prepareSharedSkills();
    bootstrapHuskPromptsIfNeeded();
    // Make existing Husk agents available to every installed CLI (writes any
    // missing agent files into ~/.claude/agents and ~/.copilot/agents).
    syncAgentFiles();
    startStatuslineRefresh();
    startUsageRefresh();
    startScheduler();
    // Recover or prune worktrees left behind by a crash before any new run
    // can create one. Guarded so it never blocks the window from opening.
    try { reconcileOrphanWorktrees(); } catch (_) {}
    pruneTranscripts();
    createWindow();
    setupAutoUpdater();
  });
  app.on('window-all-closed', () => {
    killPtyTree(); stopStatuslineRefresh(); stopUsageRefresh(); stopScheduler(); stopAutoUpdater();
    // Exit hard. app.quit()'s graceful teardown waits for the GPU and renderer
    // processes to exit, which on a real compositor can hang and leave the main
    // process alive with no window. app.exit() terminates immediately.
    if (pagesEnding) pagesEnding.finally(leave); else leave();
  });
  app.on('before-quit', () => { killPtyTree(); stopStatuslineRefresh(); stopUsageRefresh(); stopAutoUpdater(); });
  app.on('will-quit', () => { killPtyTree(); });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  process.on('SIGINT',  () => { killPtyTree(); app.quit(); });
  process.on('SIGTERM', () => { killPtyTree(); app.quit(); });
  process.on('SIGHUP',  () => { killPtyTree(); app.quit(); });
  process.on('exit',    () => { killPtyTree(); reapNow(); });
}
