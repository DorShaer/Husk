'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { readStory, push, parseNumstat, register, COMMITS } = require('../../src/lib/branch-story');

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@b' };
const out = async (args) => { try { return execFileSync('git', args, { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'ignore'] }); } catch (_) { return null; } };
const run = async (args) => { const r = spawnSync('git', args, { encoding: 'utf8', env: ENV }); return { ok: r.status === 0, stderr: r.stderr }; };

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'husk-story-'));
  const [work, far] = [path.join(dir, 'work'), path.join(dir, 'far.git')];
  const git = (...args) => execFileSync('git', ['-C', work, ...args], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', far], { env: ENV });
  execFileSync('git', ['init', '-q', '-b', 'main', work], { env: ENV });
  const write = (name, text) => fs.writeFileSync(path.join(work, name), text);
  const commit = (subject) => { write('a.txt', subject); git('add', '-A'); git('commit', '-q', '-m', subject); };
  return { work, git, write, commit, far };
}

test('a branch is told by its commits over the default one, its open files, and what no remote has', async () => {
  const { work, git, write, commit, far } = repo();
  commit('first');
  git('remote', 'add', 'origin', far);
  git('push', '-q', '-u', 'origin', 'main');
  git('switch', '-q', '-c', 'feat/x');
  for (let i = 1; i <= COMMITS + 2; i++) commit(`step ${i}`);
  write('a.txt', 'one\ntwo\n');
  write('new file.txt', 'x');
  const s = await readStory(out, work);
  assert.deepEqual([s.branch, s.base, s.ahead, s.behind, s.unpushed], ['feat/x', 'main', COMMITS + 2, 0, COMMITS + 2]);
  assert.equal(s.commits.length, COMMITS);
  assert.equal(s.commits[0].subject, `step ${COMMITS + 2}`);
  assert.match(s.commits[0].sha, /^[0-9a-f]{40}$/);
  assert.deepEqual([s.fileCount, s.adds, s.dels], [2, 2, 1]);
  assert.deepEqual(s.files.map((f) => [f.path, !!f.fresh]), [['a.txt', false], ['new file.txt', true]]);
  assert.ok(s.unpushedSince > 0);

  // Asked about another branch, nothing leaves this computer.
  const head = () => git('rev-parse', 'HEAD').trim();
  assert.equal((await push({ out, run }, work, { branch: 'main', head: head(), remote: 'origin' })).ok, false);
  // Nor does a commit made after the question.
  assert.equal((await push({ out, run }, work, { branch: 'feat/x', head: git('rev-parse', 'HEAD~1').trim(), remote: 'origin' })).ok, false);
  assert.equal((await push({ out, run }, work, { branch: 'feat/x', head: head(), remote: 'other' })).ok, false);
  assert.deepEqual(await push({ out, run }, work, { branch: 'feat/x', head: head(), remote: 'origin' }), { ok: true, remote: 'origin', count: COMMITS + 2 });
  assert.equal(git('rev-parse', '--abbrev-ref', 'feat/x@{upstream}').trim(), 'origin/feat/x');
  assert.equal((await readStory(out, work)).unpushed, 0);

  // A remote that moved on refuses, and is never forced.
  git('commit', '-q', '--amend', '-m', 'rewritten');
  const refused = await push({ out, run }, work, { branch: 'feat/x', head: head(), remote: 'origin' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /commits you do not have/);
});

test('on the default branch it is measured against its remote copy', async () => {
  const { work, git, commit, far } = repo();
  commit('first');
  git('remote', 'add', 'origin', far);
  git('push', '-q', '-u', 'origin', 'main');
  commit('second');
  const s = await readStory(out, work);
  assert.deepEqual([s.branch, s.base, s.ahead, s.commits.length], ['main', 'main', 1, 1]);
});

test('no commits, no remote, and a detached head are all told plainly', async () => {
  const { work, git, commit } = repo();
  let s = await readStory(out, work);
  assert.deepEqual([s.ok, s.head, s.branch, s.ahead], [true, '', 'main', 0]);
  commit('first');
  s = await readStory(out, work);
  assert.deepEqual([s.base, s.unpushed, s.last.subject], ['', 0, 'first']);
  assert.match((await push({ out, run }, work, { branch: 'main', head: s.head, remote: s.remote })).error, /no remote/);
  git('checkout', '-q', '--detach');
  assert.equal((await readStory(out, work)).branch, '');
});

test('numstat reads renames and binary files', () => {
  assert.deepEqual(parseNumstat('1\t2\ta b.txt\0-\t-\tpic.png\0' + '3\t0\t\0old.js\0new.js\0'), [
    { path: 'a b.txt', adds: 1, dels: 2 }, { path: 'pic.png', adds: 0, dels: 0 }, { path: 'new.js', adds: 3, dels: 0 },
  ]);
});

test('a push only leaves a folder Husk may change, and only once confirmed', async () => {
  const { work, git, commit, far } = repo();
  commit('first');
  git('remote', 'add', 'origin', far);
  const handlers = {};
  let ok = false;
  register({ handle: (name, fn) => { handlers[name] = fn; } }, { out, run, gate: (root) => (ok ? { ok, root } : { ok, error: 'no' }) });
  const ask = (more) => handlers['git:push'](null, { root: work, branch: 'main', head: git('rev-parse', 'HEAD').trim(), remote: 'origin', confirm: true, ...more });
  assert.match((await ask()).error, /under Projects/);
  ok = true;
  assert.equal((await ask({ confirm: undefined })).error, 'Nothing was pushed.');
  assert.equal(git('ls-remote', 'origin').toString().trim(), '');
  assert.equal((await ask()).ok, true);
});
