// The side panel: what is left of the plan, where the branch stands, what needs a hand,
// what the agent has to work with, and what this chat has done. A classic script that
// shares app.js's helpers (escapeHtml, toast, setPage, TABS, lastStats) and is painted
// by refreshStatusline(), which every poll calls.

const SP_STORY_MS = 60000;
const SP_MCP_MS = 15 * 60000;
const SP_SLOT_MS = 10 * 60000;
const SP_ICONS = {
  copy: 'M9 11a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2ZM5 15V6a2 2 0 0 1 2-2h8',
  down: 'm6 9 6 6 6-6', check: 'M5 12.5l4.5 4.5L19 7.5',
  plug: 'M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0ZM12 18v4',
  key: 'M15 7a4 4 0 1 1-3.5 6L5 19.5V22H2v-3l7.2-7.2A4 4 0 0 1 15 7Z',
  push: 'M12 19V6M6 12l6-6 6 6M5 21h14',
  spark: 'M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2ZM19 17v4M17 19h4',
  hook: 'M12 7a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM12 7v15M5 13a7 7 0 0 0 14 0M3 15l2-2 2 2M17 15l2-2 2 2',
  flow: 'M4 4h6v6H4ZM14 14h6v6h-6ZM7 10v4a3 3 0 0 0 3 3h4',
};
const spIcon = (name) => `<svg class="sp-i" viewBox="0 0 24 24" aria-hidden="true"><path d="${SP_ICONS[name]}"/></svg>`;
const spCount = (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`;

const sp = {
  clock: false,          // resets as clock time rather than time left
  filesOpen: false,
  tile: '',              // the toolkit list that is open
  query: '',
  story: null, storyKey: '', storyAt: 0, storyBusy: false, pushing: false,
  mcpAt: 0, mcp: null, mcpAgent: '',
  skills: null, flows: null,
};

// The clock a limit's reset is told by: "at 22:59", with the day once it is not today.
function clockPhrase(at) {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? `at ${time}` : `on ${d.toLocaleDateString([], { weekday: 'short' })} at ${time}`;
}

// ── limits ──
function spLimits(u, claudeTab, isCopilotAgent) {
  const note = (title, text) => `<h2>${escapeHtml(title)}</h2><p>${escapeHtml(text)}</p>`;
  if (!claudeTab) {
    if (u.agentSession) return note(`${fmtThousands(u.agentSession.value)} used`, `${u.agentSession.label}, as your CLI reports it`);
    return note('Plan limits', isCopilotAgent ? 'Copilot does not report plan limits. Its session usage is below.' : 'They appear here when your CLI reports them.');
  }
  if (!u.cache_present) {
    return note('Plan limits', u.plan_source_off ? 'They come from what the CLI reports in chat. The usage bell in the top bar lists them.' : 'Reading them now. The first figures take a few seconds after launch.');
  }
  const now = Date.now();
  const at = [Date.parse(u.h5_reset || ''), Date.parse(u.week_reset || '')];
  const h5 = window.HuskUsagePace.pace('h5', { pct: u.h5_pct, resetAt: at[0] }, now);
  const week = window.HuskUsagePace.pace('week', { pct: u.week_pct, resetAt: at[1] }, now);
  const says = window.HuskUsagePace.summary(h5, week);
  const ring = (cls, r, pct) => `<circle class="${cls} sp-ring-bed" cx="69" cy="69" r="${r}"/>${pct ? `<circle class="${cls} sp-ring-used" cx="69" cy="69" r="${r}" pathLength="100" style="stroke-dasharray:${pct} 100"/>` : ''}`;
  const legend = (cls, name, l, i) => `<span class="sp-leg ${cls}"><em>${name}<b>${fmtPct(l.pct)}</b></em><small>${!l.left ? (l.pct ? 'Reset time not known' : 'Not started yet') : escapeHtml(sp.clock ? `Resets ${clockPhrase(at[i])}` : `Resets in ${window.HuskUsagePace.span(l.left)}`)}</small></span>`;
  return `<div class="sp-hero${says.hot ? ' is-hot' : ''}"><h2>${escapeHtml(says.title)}</h2><p>${escapeHtml(says.text)}</p>
    <button type="button" class="sp-duo" data-act="clock" title="Switch between time left and clock time">
      <span class="sp-rings"><svg viewBox="0 0 138 138" aria-hidden="true">${ring('sp-h5', 61, h5.pct)}${ring('sp-week', 46, week.pct)}</svg><b class="${week.pct > h5.pct ? 'sp-week' : 'sp-h5'}"${h5.pct || week.pct ? '' : ' data-zero'}><span>${Math.round(Math.max(h5.pct, week.pct))}<i>%</i></span></b></span>
      <span class="sp-legs">${legend('sp-h5', '5-hour', h5, 0)}${legend('sp-week', 'Weekly', week, 1)}</span>
    </button></div>`;
}

// ── branch ──
function spGraph(s) {
  const dots = [...s.commits].reverse();
  const more = s.ahead - dots.length;
  const [x0, x1] = [74, 252];
  const x = (i) => (dots.length < 2 ? (x0 + x1) / 2 : x0 + i * (x1 - x0) / (dots.length - 1));
  const off = s.ahead || s.fileCount;
  const shown = s.fileCount > 99 ? '99+' : String(s.fileCount);
  const says = [spStanding(s), s.fileCount ? spCount(s.fileCount, 'file to commit', 'files to commit') : ''].filter(Boolean).join(', ');
  return `<svg class="sp-graph" viewBox="0 5 325 66" role="group" aria-label="${escapeAttr(says)}">
    <defs><linearGradient id="sp-way" gradientUnits="userSpaceOnUse" x1="24" y1="0" x2="110" y2="0"><stop class="sp-stop-a"/><stop class="sp-stop-b" offset="1"/></linearGradient></defs>
    <path class="sp-base" d="M16 62H309"/><circle class="sp-node" cx="24" cy="62" r="5"/>${s.behind ? '<circle class="sp-node" cx="190" cy="62" r="4"/><circle class="sp-node" cx="215" cy="62" r="4"/>' : ''}
    <text x="309" y="57" text-anchor="end">${escapeHtml(s.base || s.branch)}</text>
    ${off ? `<path class="sp-way" pathLength="100" d="M29 62C52 62 46 26 70 26H${s.ahead ? x1 : 120}"/>` : '<circle class="sp-tip" cx="292" cy="62" r="6"/>'}
    ${s.fileCount ? `<path class="sp-open" d="M${s.ahead ? 258 : 122} 26H280"/><circle class="sp-halo" cx="292" cy="26" r="17"/><circle class="sp-tip" cx="292" cy="26" r="12"/><text class="sp-tip-n" x="292" y="30.5">${shown}</text>` : ''}
    ${dots.map((c, i) => `<circle class="sp-dot" cx="${x(i).toFixed(1)}" cy="26" r="5"/>`).join('')}${more > 0 ? `<text x="${x0}" y="14" text-anchor="middle">+${more}</text>` : ''}
    ${dots.map((c, i) => `<circle class="sp-hit" tabindex="0" role="button" aria-label="${escapeAttr(c.subject)}, copy SHA" cx="${x(i).toFixed(1)}" cy="26" r="${Math.min(16, (x1 - x0) / Math.max(1, dots.length - 1) / 2).toFixed(1)}" data-act="sha" data-sha="${escapeAttr(c.sha)}" data-subject="${escapeAttr(c.subject)}"/>`).join('')}
  </svg>`;
}
function spStanding(s) {
  if (!s.base) return s.head ? '' : 'No commits yet';
  if (!s.ahead && !s.behind) return `Level with ${s.base}`;
  if (s.ahead && s.behind) return `${s.ahead} ahead, ${s.behind} behind ${s.base}`;
  return s.ahead ? `${spCount(s.ahead, 'commit', 'commits')} ahead of ${s.base}` : `${spCount(s.behind, 'commit', 'commits')} behind ${s.base}`;
}
const spSha = (sha) => `<button type="button" class="sp-sha" data-act="sha" data-sha="${escapeAttr(sha)}" title="Copy the full SHA">${escapeHtml(sha.slice(0, 8))}${spIcon('copy')}</button>`;
function spCommitLine(s, commit) {
  const c = commit || s.commits[0] || s.last;
  const text = commit ? commit.subject : spStanding(s) || (c && c.subject) || '';
  return `<span title="${escapeAttr(commit ? commit.subject : '')}">${escapeHtml(text)}</span>${c ? spSha(c.sha) : ''}`;
}
function spBranch(ws, g) {
  const head = (tail = '') => `<div class="sp-top"><span>Your branch</span>${tail}</div>`;
  if (!ws.name) return '';
  if (!g.isRepo) return `${head()}<p class="sp-line">${g.gitAvailable === false ? 'Git is not available on this computer' : 'This folder is not a git repository'}</p>`;
  const s = sp.story && sp.story.ok ? sp.story : null;
  const branch = (s && s.branch) || (s && s.head ? '' : g.branch) || '';
  const cut = branch.lastIndexOf('/');
  const name = branch ? `<button type="button" class="sp-name" data-act="copy-branch" title="Copy ${escapeAttr(branch)}">${cut > 0 ? `<span>${escapeHtml(branch.slice(0, cut))}</span>` : ''}<b>${escapeHtml(branch.slice(cut + 1))}</b></button>`
    : '<div class="sp-name"><span>Not on a branch</span><b>Detached</b></div>';
  const copy = branch ? `<button type="button" class="sp-ib" data-act="copy-branch" title="Copy branch name" aria-label="Copy branch name">${spIcon('copy')}</button>` : '';
  if (!s) return head(copy) + name;
  const change = (f) => (f.fresh ? '<span class="sp-add">new</span>' : `${f.adds ? `<span class="sp-add">+${f.adds}</span>` : ''}${f.dels ? `<span class="sp-del">-${f.dels}</span>` : ''}`);
  const files = !s.fileCount ? '' : `<button type="button" class="sp-more" data-act="files" aria-expanded="${sp.filesOpen}"><span>${spCount(s.fileCount, 'file to commit', 'files to commit')}</span>${change(s)}<i class="sp-chev">${spIcon('down')}</i></button>
    ${sp.filesOpen ? `<div class="sp-files">${s.files.map((f) => `<button type="button" data-act="file" data-path="${escapeAttr(f.path)}" title="${escapeAttr(f.path)}"><span>${escapeHtml(f.path)}</span>${change(f)}</button>`).join('')}${s.fileCount > s.files.length ? `<p class="sp-line">${s.fileCount - s.files.length} more in Changes</p>` : ''}</div>` : ''}`;
  return `${head(copy)}${name}${s.base ? spGraph(s) : ''}<div class="sp-commit">${spCommitLine(s)}</div>${files}`;
}

// ── needs attention ──
// Only what someone can act on, the most pressing first.
function spAsks() {
  const asks = [];
  const name = (id) => id.replace(/^claude\.ai /, '');
  for (const m of sp.mcp || []) if (m.state === 'failed') asks.push(['bad', 'plug', `${name(m.id)} does not connect`, 'Its tools are off until it does', 'Fix', 'mcp']);
  for (const m of sp.mcp || []) if (m.state === 'auth') asks.push(['warn', 'key', `${name(m.id)} needs you to sign in`, 'Its tools are off until you do', 'Sign in', 'mcp']);
  const s = sp.story;
  const days = s && s.unpushed && s.unpushedSince ? Math.floor((Date.now() - s.unpushedSince) / 864e5) : 0;
  if (days >= 1 && s.branch) asks.push(['warn', 'push', `${spCount(s.unpushed, 'commit', 'commits')} not pushed for ${spCount(days, 'day', 'days')}`, 'Only this computer has them', sp.pushing ? 'Pushing' : 'Push', 'push']);
  return asks;
}
function spAttention() {
  const asks = spAsks();
  if (!asks.length) return sp.mcp && sp.story && sp.story.ok ? `<div class="sp-top"><span>Needs attention</span></div><p class="sp-line sp-clear">${spIcon('check')}Nothing right now</p>` : '';
  return `<div class="sp-top"><span>Needs attention</span><span class="sp-badge">${asks.length}</span></div><div class="sp-asks">${asks.map(([tone, icon, what, why, go, act]) => `<button type="button" class="sp-ask" data-act="${act}" data-tone="${tone}" title="${escapeAttr(`${what}. ${why}`)}"><span class="sp-sq">${spIcon(icon)}</span><b>${escapeHtml(what)}</b><em>${go}</em></button>`).join('')}</div>`;
}

// ── toolkit ──
const SP_MCP_WORDS = { connected: 'On', failed: 'Does not connect', auth: 'Needs sign-in', disabled: 'Off', off: 'Off', unknown: 'Set up' };
function spKitList() {
  const s = lastStats;
  const tags = (names, act, none) => (names.length ? `<div class="sp-tags">${names.map((n) => `<button type="button" data-act="${act}">${escapeHtml(n)}</button>`).join('')}</div>` : `<p>${none}</p>`);
  if (sp.tile === 'mcp') return (sp.mcp || []).map((m) => `<div class="sp-srv" data-state="${m.state}">${escapeHtml(m.id.replace(/^claude\.ai /, ''))}<span>${SP_MCP_WORDS[m.state] || 'Set up'}</span></div>`).join('') || '<p>No servers yet</p>';
  if (sp.tile === 'hooks') return tags(s.hookNames || [], 'hooks-folder', 'No hooks yet');
  if (sp.tile === 'workflows') return sp.flows ? tags(sp.flows, 'page-workflows', 'No workflows yet. Chain steps and agents into one you can run again.') : '<p>Reading them now</p>';
  if (!sp.skills) return '<p>Reading them now</p>';
  const q = sp.query.trim().toLowerCase();
  return tags(sp.skills.filter((n) => n.toLowerCase().includes(q)), 'page-skills', q ? 'No skill by that name' : 'No skills yet');
}
function spToolkit(s) {
  const on = (sp.mcp || []).filter((m) => m.state === 'connected').length;
  const checked = (sp.mcp || []).some((m) => m.state !== 'unknown' && m.state !== 'off');
  const mcp = s.mcp || {};
  const value = checked ? [on, sp.mcp.length] : [mcp.enabled, mcp.count];
  const tiles = [
    ['skills', 243, 'spark', escapeHtml(s.skills), 'Skills'],
    mcp.supported && ['mcp', 292, 'plug', `${escapeHtml(value[0])} <small>of ${escapeHtml(value[1])} on</small>`, 'MCP servers'],
    s.hooksApplicable && ['hooks', 158, 'hook', escapeHtml(s.hooks), 'Hooks'],
    ['workflows', 65, 'flow', escapeHtml(sp.flows ? sp.flows.length : s.workflows), 'Workflows'],
  ].filter(Boolean);
  return `<div class="sp-top"><span>Toolkit</span></div><div class="sp-tiles">${tiles.map(([key, hue, icon, n, label]) => `<button type="button" data-act="tile-${key}" aria-expanded="${sp.tile === key}" style="--sp-hue:${hue}"><span class="sp-ic">${spIcon(icon)}</span><b>${n}</b><span class="sp-tile-name">${label}</span><i class="sp-chev">${spIcon('down')}</i></button>`).join('')}</div>
    ${sp.tile ? `<div class="sp-kit">${sp.tile === 'skills' ? `<input type="text" class="sp-find" placeholder="Find a skill" aria-label="Find a skill" value="${escapeAttr(sp.query)}">` : ''}<div class="sp-pick">${spKitList()}</div></div>` : ''}`;
}

// ── this chat ──
// Steps the agent took, ten minutes to a bar. A long pause shows as a short gap.
function spActivity() {
  const all = TABS.get(activeTabId)?.chatState?.items || [];
  const items = all.filter((it) => it && it.kind === 'tool' && it.startedAt);
  if (items.length < 2) return '';
  const slots = new Map();
  for (const it of items) { const k = Math.floor(it.startedAt / SP_SLOT_MS); slots.set(k, (slots.get(k) || 0) + 1); }
  const keys = [...slots.keys()].sort((a, b) => a - b);
  const bars = [];
  keys.forEach((k, i) => { for (let g = i ? Math.min(2, k - keys[i - 1] - 1) : 0; g > 0; g--) bars.push(0); bars.push(slots.get(k)); });
  const shown = bars.slice(-48);
  while (shown.length < 12) shown.push(0);
  const top = Math.max(...shown);
  const first = new Date(Math.min(...items.map((it) => it.startedAt)));
  const time = first.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const since = first.toDateString() === new Date().toDateString() ? time : `${first.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
  const ses = lastStats.usage?.session || {};
  const turns = ses.turns || all.filter((it) => it && it.kind === 'user').length;
  const says = [turns && [turns, turns === 1 ? 'turn' : 'turns'], ses.tokens && !ses.partialTokens && [fmtThousands(ses.tokens), 'tokens']].filter(Boolean);
  return `<div class="sp-act"><p>${says.map(([n, word]) => `<b>${escapeHtml(n)}</b> ${word}`).join(', ')}</p>
    <div class="sp-pulse" role="img" aria-label="${items.length} steps the agent took in this chat">${shown.map((n) => `<i style="height:${Math.round(n / top * 100)}%"${n ? ` title="${spCount(n, 'step', 'steps')} in 10 minutes"` : ' data-zero'}></i>`).join('')}</div>
    <div class="sp-axis"><span>${escapeHtml(since)}</span><span>${items.length} steps</span><span>Now</span></div></div>`;
}
function spAgents() {
  const pinned = getActiveProfileIds().map((id) => profilesCache.find((p) => p.id === id)).filter(Boolean);
  const hues = csTagHues(pinned.map((p) => p.name));
  const initial = (n) => ([...String(n).trim()][0] || '?').toUpperCase();
  const names = pinned.map((p) => p.name).join(', ');
  const crew = pinned.length
    ? `<button type="button" class="sp-crew" data-act="page-agents" title="${escapeAttr(names)}" aria-label="Pinned agents: ${escapeAttr(names)}">${pinned.slice(0, 5).map((p) => `<i style="--sp-hue:${hues.get(p.name) ?? 243}">${escapeHtml(initial(p.name))}</i>`).join('')}${pinned.length > 5 ? `<span>+${pinned.length - 5}</span>` : ''}</button>`
    : '<button type="button" class="sp-pin" data-act="page-agents">Pin one</button>';
  return `<div class="sp-top"><span>Available agents in this chat</span>${crew}</div>${spActivity() || '<p class="sp-line">What the agent does shows here as it works</p>'}`;
}

// Figures only some CLIs or plans have, as plain labelled rows.
function spExtras(u, isCopilotAgent) {
  const ses = u.session || {};
  const row = (label, value) => `<div class="sp-row"><span class="sp-label">${escapeHtml(label)}</span><span class="sp-value">${escapeHtml(value)}</span></div>`;
  const kept = (label, value) => (value ? row(label, fmtThousands(value)) : '');
  // A native chat shows its own context meter under the message box.
  const use = TABS.get(activeTabId)?.mode === 'chat' ? null : focusedContextUse();
  const rows = [
    use ? row('Context', `${fmtCtx(use.used)} of ${fmtCtx(use.size)}, ${fmtPct(use.pct)}`) : '',
    ...(isCopilotAgent ? [
      kept('Current tokens', ses.currentTokens), kept('Conversation', ses.conversationTokens), kept('Output tokens', ses.outputTokens), kept('Reasoning', ses.reasoningTokens),
      ses.cacheReadTokens || ses.cacheWriteTokens ? row('Cache', `${fmtThousands(ses.cacheReadTokens || 0)} read, ${fmtThousands(ses.cacheWriteTokens || 0)} written`) : '',
      ses.systemTokens || ses.toolDefinitionsTokens ? row('System, tools', `${fmtThousands(ses.systemTokens || 0)}, ${fmtThousands(ses.toolDefinitionsTokens || 0)}`) : '',
      kept('Premium requests', ses.premiumRequests),
      ses.apiDurationMs ? row('API time', fmtMs(ses.apiDurationMs)) : '',
    ] : []),
    Number(u.api_cost) ? row('API cost', `$${u.api_cost}`) : '',
    Number(u.extra_limit) ? row('Extra usage', `$${u.extra_used} of $${u.extra_limit}`) : '',
    u.session_cost ? row('Session cost', String(u.session_cost)) : '',
  ].join('');
  return rows ? `<div class="sp-rows">${rows}</div>` : '';
}

// ── painting ──
// Each card is replaced only when its own words change, so a poll does not drop the
// focus, the pointer's place, or what is being typed.
function spPaintCard(box, id, html) {
  let card = box.querySelector(`[data-card="${id}"]`);
  if (!card) { card = document.createElement('section'); card.dataset.card = id; box.appendChild(card); }
  if (card._html === html) return;
  const active = card.contains(document.activeElement) ? document.activeElement : null;
  const [act, sha, typing] = active ? [active.dataset.act, active.dataset.sha, active.classList.contains('sp-find') ? active.selectionStart : -1] : ['', '', -1];
  const scrolled = card.querySelector('.sp-pick')?.scrollTop || 0;
  card._html = html;
  card.hidden = !html;
  // eslint-disable-next-line no-unsanitized/property -- every value above goes through escapeHtml or escapeAttr
  card.innerHTML = html;
  if (scrolled && card.querySelector('.sp-pick')) card.querySelector('.sp-pick').scrollTop = scrolled;
  if (typing >= 0) { const find = card.querySelector('.sp-find'); if (find) { find.focus(); find.setSelectionRange(typing, typing); } }
  else if (act) (card.querySelector(`[data-act="${CSS.escape(act)}"]${sha ? `[data-sha="${CSS.escape(sha)}"]` : ''}`) || card.querySelector(`[data-act="${CSS.escape(act)}"]`))?.focus({ preventScroll: true });
}
function paintStatusPanel() {
  const box = document.getElementById('sp-content');
  const s = lastStats;
  if (!box || !s) return;
  const u = s.usage || {};
  const claudeTab = typeof s.agentIsClaude === 'boolean' ? s.agentIsClaude : agentKindCache === 'claude';
  const isCopilotAgent = String(s.agent || '').toLowerCase() === 'copilot';
  const ws = s.workspace || {};
  const agentName = (s.agent || 'claude').replace(/^\w/, (c) => c.toUpperCase());
  spPaintCard(box, 'limits', spLimits(u, claudeTab, isCopilotAgent));
  spPaintCard(box, 'branch', spBranch(ws, ws.git || {}));
  spPaintCard(box, 'attention', spAttention());
  spPaintCard(box, 'toolkit', spToolkit(s));
  spPaintCard(box, 'chat', spAgents());
  spPaintCard(box, 'extras', spExtras(u, isCopilotAgent));
  spPaintCard(box, 'versions', `<span>${escapeHtml(`${agentName} ${s.agentVersion || ''}`.trim())}</span><span>Husk ${escapeHtml(s.huskVer || '')}</span>`);
}

async function refreshStatusline() {
  refreshShellStatusBar();
  if (!lastStats) return;
  const u = lastStats.usage || {};
  // Stabilize the context reading: cache the last good one and fall back to it
  // when a mid-turn poll returns no session or ctxTokens===0. The next good
  // poll overwrites it, and activateTab() clears it on a session switch.
  if (u.session && u.session.ctxTokens > 0) lastGoodCtx = u.session;
  spReadStory();
  spReadMcp();
  if (!sp.flows) spReadFlows();
  paintStatusPanel();
}

// ── reading ──
const spVisible = () => document.visibilityState === 'visible' && !!document.getElementById('sp-content')?.offsetParent;
// Read again when the poll says the repository moved, and now and then for the rest.
async function spReadStory(force) {
  const ws = lastStats.workspace || {};
  const g = ws.git || {};
  const key = JSON.stringify([ws.cwd, g.isRepo, g.branch, g.ahead, g.behind, g.dirty]);
  const root = ws.cwd || '';
  if (!g.isRepo) { sp.story = null; sp.storyKey = key; return; }
  if (sp.storyBusy || (!force && key === sp.storyKey && Date.now() - sp.storyAt < SP_STORY_MS) || !spVisible()) return;
  if (sp.root !== root) { sp.root = root; sp.story = null; }
  sp.storyBusy = true;
  try {
    const story = await window.husk.git.story(root);
    if (sp.root === root) { sp.story = story; sp.storyKey = key; sp.storyAt = Date.now(); }
  } catch (_) { /* the card keeps the branch name the poll gave */ }
  finally { sp.storyBusy = false; }
  paintStatusPanel();
}
// Asking the CLI how its servers are starts every one of them, so it is asked rarely,
// and not while Husk is still coming up.
async function spReadMcp() {
  const agent = lastStats.agent || '';
  if (agent !== sp.mcpAgent) { sp.mcpAgent = agent; sp.mcp = null; sp.mcpAt = 0; }
  if (Date.now() - sp.mcpAt < SP_MCP_MS || performance.now() < 20000 || !spVisible()) return;
  sp.mcpAt = Date.now();
  await spLoadMcp(true);
}
async function spLoadMcp(live) {
  const agent = sp.mcpAgent;
  try {
    const list = await window.husk.mcp.list();
    const known = new Map(((list && list.servers) || []).map((m) => [m.id, m.enabled === false ? 'off' : 'unknown']));
    if (live && list && list.supportsLiveStatus) {
      const health = await window.husk.mcp.health();
      for (const [id, state] of Object.entries((health && health.status) || {})) if (known.get(id) !== 'off') known.set(id, state);
    }
    if (agent === sp.mcpAgent) sp.mcp = [...known].map(([id, state]) => ({ id, state }));
  } catch (_) { return; }
  paintStatusPanel();
}
async function spReadFlows() {
  sp.flows = sp.flows || null;
  try { sp.flows = ((await window.husk.workflows.list()) || []).map((w) => String(w.name || 'Untitled')); } catch (_) { return; }
  paintStatusPanel();
}
async function spReadSkills() {
  try {
    const r = await window.husk.skills.list();
    sp.skills = ((r && r.items) || []).filter((it) => !it.disabled && it.kind !== 'prompt').map((it) => String(it.name)).sort((a, b) => a.localeCompare(b));
  } catch (_) { sp.skills = []; }
  paintStatusPanel();
}

// ── acting ──
function spCopy(text, done) {
  navigator.clipboard.writeText(text).then(() => toast(done, 'success'), () => toast('Could not copy', 'error'));
}
async function spPush() {
  // What is asked about is what goes out, also when another chat comes up meanwhile.
  const { story: s, root } = sp;
  if (sp.pushing || !s || !s.branch) return;
  const yes = await openConfirmDialog({
    title: `Push ${spCount(s.unpushed, 'commit', 'commits')} to ${s.remote}?`,
    bodyHtml: `<p>Everyone with access to the repository will see <strong>${escapeHtml(s.branch)}</strong>. Files that are not committed stay here.</p>`,
    confirmLabel: 'Push', destructive: false,
  });
  if (!yes) return;
  sp.pushing = true;
  paintStatusPanel();
  const r = await window.husk.git.push(root, { branch: s.branch, head: s.head, remote: s.remote, confirm: true }).catch(() => null);
  sp.pushing = false;
  if (r && r.ok) toast(`Pushed ${spCount(r.count, 'commit', 'commits')} to ${r.remote}`, 'success');
  else toast((r && r.error) || 'The push failed.', 'error');
  await spReadStory(true);
  paintStatusPanel();
}
function spOpenChanges(path) { setPage('chat'); window.ChatCanvas.open({ tab: 'changes', ...(path ? { path } : {}) }); }

(function wireStatusPanel() {
  const box = document.getElementById('sp-content');
  if (!box) return;
  const showCommit = (el) => {
    const line = box.querySelector('.sp-commit');
    if (!line || !sp.story) return;
    const c = el ? sp.story.commits.find((x) => x.sha === el.dataset.sha) : null;
    // eslint-disable-next-line no-unsanitized/property -- escaped in spCommitLine
    line.innerHTML = spCommitLine(sp.story, c);
    const hits = [...box.querySelectorAll('.sp-hit')];
    box.querySelectorAll('.sp-dot').forEach((d, i) => d.classList.toggle('is-on', !!c && hits[i].dataset.sha === c.sha));
  };
  const act = (el) => {
    const name = el.dataset.act;
    if (name === 'clock') { sp.clock = !sp.clock; paintStatusPanel(); }
    else if (name === 'copy-branch') spCopy((sp.story && sp.story.branch) || lastStats.workspace.git.branch, 'Branch name copied');
    else if (name === 'sha') spCopy(el.dataset.sha, `Copied ${el.dataset.sha.slice(0, 8)}`);
    else if (name === 'files') { sp.filesOpen = !sp.filesOpen; paintStatusPanel(); }
    else if (name === 'file') spOpenChanges(el.dataset.path);
    else if (name === 'push') spPush();
    else if (name === 'mcp') setPage('mcp');
    else if (name === 'hooks-folder') window.husk.fs.open(lastStats.hooksDir);
    else if (name.startsWith('page-')) setPage(name.slice(5));
    else if (name.startsWith('tile-')) {
      const tile = name.slice(5);
      sp.tile = sp.tile === tile ? '' : tile;
      sp.query = '';
      paintStatusPanel();
      if (!sp.tile) return;
      if (tile === 'skills') spReadSkills();
      if (tile === 'workflows') spReadFlows();
      if (tile === 'mcp' && !sp.mcp) spLoadMcp(false);
      box.querySelector('[data-card="toolkit"]').scrollIntoView({ block: 'nearest' });
    }
  };
  box.addEventListener('click', (e) => { const el = e.target.closest('[data-act]'); if (el) act(el); });
  box.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('.sp-hit')) { e.preventDefault(); act(e.target.closest('.sp-hit')); }
  });
  box.addEventListener('input', (e) => { if (e.target.closest('.sp-find')) { sp.query = e.target.value; paintStatusPanel(); } });
  // The commit pointed at stays until the pointer leaves the card, so its SHA is in reach.
  for (const type of ['mouseover', 'focusin']) box.addEventListener(type, (e) => { const hit = e.target.closest('.sp-hit'); if (hit) showCommit(hit); });
  box.addEventListener('mouseout', (e) => { const card = e.target.closest('[data-card="branch"]'); if (card && !card.contains(e.relatedTarget)) showCommit(null); });
})();
