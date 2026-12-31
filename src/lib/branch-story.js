'use strict';

// What the side panel tells of a branch: the commits it has over the one it left,
// the files not committed yet, and what no remote has. Git runs through the caller's
// own helpers, so its limits and environment hold here too:
//   out(args)  -> Promise<string | null>   stdout, or null when git failed
//   run(args, opts) -> Promise<{ ok, stderr, timedOut }>
//   gate(root) -> { ok, root, error }      where Husk may change a repository

const COMMITS = 8;
const FILES = 60;
const SEP = '\x1f';

const lines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
const number = (text) => { const n = parseInt(String(text || '').trim(), 10); return Number.isFinite(n) ? n : 0; };

// `git diff --numstat -z`: "adds\tdels\tpath\0", and for a rename the path is empty and
// the old and new names follow as records of their own. A binary file counts as "-".
function parseNumstat(raw) {
  const parts = String(raw || '').split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i]);
    if (!m) continue;
    let path = m[3];
    if (!path) { path = parts[i + 2] || ''; i += 2; }
    if (path) out.push({ path, adds: number(m[1]), dels: number(m[2]) });
  }
  return out;
}

async function readStory(out, root) {
  const git = (...args) => out(['-C', root, ...args]);
  const exists = async (ref) => (await git('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)) !== null;
  const head = lines(await git('rev-parse', '--verify', '--quiet', 'HEAD'))[0] || '';
  const branch = lines(await git('symbolic-ref', '--quiet', '--short', 'HEAD'))[0] || '';
  const remotes = lines(await git('remote'));
  const remote = remotes.includes('origin') ? 'origin' : remotes[0] || '';

  const changed = head ? await git('diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', 'HEAD', '--') : '';
  const fresh = String((await git('ls-files', '--others', '--exclude-standard', '-z')) || '').split('\0').filter(Boolean);
  const files = [...parseNumstat(changed), ...fresh.map((path) => ({ path, adds: 0, dels: 0, fresh: true }))];
  const story = {
    ok: true, branch, head, remote,
    base: '', ahead: 0, behind: 0, commits: [],
    fileCount: files.length, adds: files.reduce((n, f) => n + f.adds, 0), dels: files.reduce((n, f) => n + f.dels, 0), files: files.slice(0, FILES),
    unpushed: 0, unpushedSince: 0,
  };
  if (!head) return story;

  // The branch this one is measured against: the remote's own default, else a main or
  // master, here or there. Standing on it, that is its copy on the remote.
  const pointed = remote ? lines(await git('symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`))[0] : '';
  const tries = [pointed, ...['main', 'master'].flatMap((n) => [remote && `${remote}/${n}`, n])].filter((r) => r && r !== branch);
  let base = '';
  for (const ref of tries) if (await exists(ref)) { base = ref; break; }
  const read = async (range, count) => String((await git('log', '--no-color', `--max-count=${count}`, `--format=%H${SEP}%ct${SEP}%s`, ...range, '--')) || '')
    .split('\n').filter(Boolean).map((l) => { const [sha, at, ...subject] = l.split(SEP); return { sha, at: number(at) * 1000, subject: subject.join(SEP) }; });
  if (base) {
    story.base = remote && base.startsWith(`${remote}/`) ? base.slice(remote.length + 1) : base;
    const [behind, ahead] = String((await git('rev-list', '--left-right', '--count', `${base}...HEAD`)) || '').trim().split(/\s+/).map(number);
    story.behind = behind || 0;
    story.ahead = ahead || 0;
    if (story.ahead) story.commits = await read([`${base}..HEAD`], COMMITS);
  }
  if (!story.commits.length) story.last = (await read(['HEAD'], 1))[0] || null;
  if (remote) {
    story.unpushed = number(await git('rev-list', '--count', 'HEAD', '--not', '--remotes'));
    if (story.unpushed) story.unpushedSince = ((await read(['HEAD', '--not', '--remotes'], 500)).pop() || {}).at || 0;
  }
  return story;
}

// Sends the branch to the remote under its own name and follows it from then on.
// Never forced: a remote that has moved on refuses, and that is what is said.
// head and remote are what the user was shown. That very commit is what is sent, so
// nothing newer goes out with their yes.
async function push({ out, run }, root, { branch, head, remote }) {
  const story = await readStory(out, root);
  if (!story.branch || story.branch !== branch || story.head !== head || story.remote !== remote) return { ok: false, error: 'The branch changed since you were asked. Nothing was pushed.' };
  if (!story.remote) return { ok: false, error: 'This repository has no remote to push to.' };
  const r = await run(['-C', root, 'push', '--', remote, `${head}:refs/heads/${branch}`], { timeout: 120000 });
  if (r.ok) {
    await run(['-C', root, 'branch', `--set-upstream-to=${remote}/${branch}`, branch]);
    return { ok: true, remote, count: story.unpushed };
  }
  const said = String(r.stderr || '');
  if (r.timedOut) return { ok: false, error: 'The push took too long and was stopped.' };
  if (/authentication failed|could not read|permission denied|publickey|prompts disabled|invalid username|not found/i.test(said)) return { ok: false, error: `${story.remote} did not accept your sign-in. Push once from a terminal to sign in.` };
  if (/non-fast-forward|fetch first|\[rejected\]/i.test(said)) return { ok: false, error: `${story.remote} has commits you do not have. Pull them first.` };
  return { ok: false, error: lines(said).pop() || 'The push failed.' };
}

function register(ipcMain, { out, run, gate }) {
  const at = (root) => (typeof root === 'string' && root ? require('node:path').resolve(root) : '');
  ipcMain.handle('git:story', async (_e, { root } = {}) => {
    try { return at(root) ? await readStory(out, at(root)) : { ok: false }; } catch (_) { return { ok: false }; }
  });
  ipcMain.handle('git:push', async (_e, { root, branch, head, remote, confirm } = {}) => {
    if (!at(root) || typeof branch !== 'string' || confirm !== true) return { ok: false, error: 'Nothing was pushed.' };
    const allowed = gate(at(root));
    if (!allowed.ok) return { ok: false, error: 'Add this folder under Projects to push from here.' };
    try { return await push({ out, run }, allowed.root, { branch, head, remote }); } catch (_) { return { ok: false, error: 'The push failed.' }; }
  });
}

module.exports = { readStory, push, parseNumstat, register, COMMITS };
