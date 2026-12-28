'use strict';

const test = require('node:test');
const assert = require('node:assert');
const dns = require('node:dns');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const { createDockerBrowser, IMAGE, DOCKERFILE } = require('../../src/lib/docker-browser');
const { openLine, publicLookup } = require('../../src/lib/browser-line');

// docker as a script: answers(args) gives { code, out, err } or an error code.
function scripted(answers, now) {
  const calls = [];
  const start = (exe, args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    calls.push(args.join(' '));
    const r = answers(args) || {};
    child.stdin.resume();
    setImmediate(() => { if (typeof r === 'string') { child.emit('error', { code: r }); return; } child.stdout.write(r.out || ''); child.stderr.write(r.err || ''); setImmediate(() => child.emit('close', r.code || 0)); });
    return child;
  };
  const kept = [];
  return { calls, kept, box: createDockerBrowser({ start, now, env: () => ({}), owner: () => 'me', keep: (name, text) => { kept.push(text); return `/kept/${name}`; } }) };
}

test('what a website still needs is told apart', async () => {
  const cases = [['missing', () => 'ENOENT'], ['stopped', () => ({ code: 1, err: 'Cannot connect' })], ['denied', () => ({ code: 1, err: 'permission denied while trying' })], ['windows', () => ({ out: 'windows\n' })],
    ['image', (a) => (a[0] === 'image' ? { code: 1 } : { out: a[0] === 'version' ? 'linux' : '' })], ['', (a) => ({ out: a[0] === 'version' ? 'linux' : a[0] === 'image' ? new Date().toISOString() : '' })]];
  for (const [need, answers] of cases) assert.equal(await scripted(answers).box.needs(), need);
});

test('what a crash left is removed once, by this install\'s own mark, and an old image is made anew once', async () => {
  const s = scripted((a) => ({ out: a[0] === 'version' ? 'linux' : a[0] === 'ps' ? 'aa\nbb' : a[1] === 'inspect' ? '2026-01-01T00:00:00Z' : '' }), () => Date.parse('2026-02-01'));
  await s.box.needs(); await s.box.needs();
  assert.deepEqual(s.calls.filter((c) => /^(?:ps|rm)/.test(c)), ['ps -aq --filter label=husk-browser=me', 'rm -f aa bb']);
  assert.equal(s.calls.filter((c) => c.startsWith('run')).length, 1);
  assert.equal(s.calls.filter((c) => c.startsWith('build --pull --no-cache')).length, 1);
});

test('the image is built once for everyone who waits, and a failure is said', async () => {
  const s = scripted(() => ({}));
  await Promise.all([s.box.prepare(), s.box.prepare()]);
  assert.equal(s.calls.length, 1);
  await assert.rejects(scripted(() => ({ code: 1 })).box.prepare(), { code: 'build' });
  assert.match(DOCKERFILE, /^FROM debian:stable-slim\n/);
});

test('a container gets no network, no files, no rights and an end', () => {
  const { args, name } = scripted(() => ({})).box.make(['--x']);
  const line = args.join(' ');
  for (const part of ['--network none', '--read-only', '--cap-drop ALL', '--security-opt no-new-privileges', '--pids-limit', '--memory', `--env TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`, '--rm', `--name ${name}`, `${IMAGE} perl`]) assert.ok(line.includes(part), part);
  assert.equal(/--privileged|--volume|--mount|--publish|--device|sock/.test(line), false);
});

test('the browser makes a sandbox of its own where docker lets it, and only then', async () => {
  const ready = (a) => ({ out: a[0] === 'version' ? 'linux' : a[0] === 'image' ? new Date().toISOString() : '' });
  const yes = scripted(ready);
  await yes.box.needs();
  const tried = yes.calls.find((c) => c.includes('unshare'));
  const made = yes.box.make(['--x']).args.join(' ');
  const limits = (c) => c.slice(0, c.indexOf(IMAGE)).replace(/husk-browser-[0-9a-f]+/, '');
  assert.equal(limits(tried), limits(made));
  assert.ok(made.includes('--security-opt seccomp=/kept/seccomp.json') && !made.includes('--no-sandbox'));
  assert.equal(yes.box.alone(), false);
  const no = scripted((a) => (a.includes('unshare') ? { code: 125 } : ready(a)));
  assert.equal(await no.box.needs(), '');
  const plain = no.box.make(['--x']).args.join(' ');
  assert.ok(!plain.includes('seccomp=') && plain.endsWith('chromium --no-sandbox --x'));
  assert.equal(no.box.alone(), true);
});

test('a container\'s system calls are docker\'s own list, and what a browser\'s sandbox takes', async () => {
  const s = scripted(() => ({}));
  await s.box.needs(); s.box.make([]);
  const { defaultAction, syscalls, archMap } = JSON.parse(s.kept[0]);
  assert.equal(defaultAction, 'SCMP_ACT_ERRNO');
  assert.deepEqual(archMap.flatMap((a) => a.subArchitectures), []);
  const allowed = syscalls.filter((c) => c.action === 'SCMP_ACT_ALLOW');
  const always = allowed.filter((c) => !c.args).flatMap((c) => c.names);
  for (const name of ['read', 'execve', 'clone', 'unshare', 'chroot', 'seccomp']) assert.ok(always.includes(name), name);
  for (const name of ['mount', 'umount2', 'pivot_root', 'setns', 'ptrace', 'bpf', 'io_uring_setup', 'keyctl', 'add_key', 'userfaultfd', 'perf_event_open', 'process_vm_readv', 'socketcall', 'socket', 'socketpair', 'personality', 'init_module', 'open_by_handle_at']) assert.equal(always.includes(name), false, name);
  assert.deepEqual(allowed.filter((c) => c.names[0] === 'socket').map((c) => c.args[0].value), [1, 2]);
});

test('names that lead to this computer or its network are not looked up for a browser', async (t) => {
  let found = [];
  t.mock.method(dns, 'lookup', (_host, _options, done) => done(null, found.map((address) => ({ address, family: net.isIP(address) }))));
  t.mock.method(os, 'networkInterfaces', () => ({
    lo: [{ family: 'IPv4', address: '127.0.0.1', cidr: '127.0.0.1/8' }],
    lan: [{ family: 'IPv6', address: '2a02:1:2:3::5', cidr: '2a02:1:2:3::5/64' }, { family: 'IPv6', address: 'fe80::1', cidr: 'fe80::1/64' }, { family: 'IPv4', address: '20.30.40.50', cidr: '20.30.40.50/24' }],
    odd: [{ family: 'IPv4', address: '1.2.3.4', cidr: null }, { family: 'IPv4', address: '1.2.3.4', cidr: '1.2.3.4/0' }],
  }));
  const look = (...addresses) => { found = addresses; return new Promise((r) => { publicLookup('x.example', { all: true }, (err, all) => r(err ? err.code : all.length)); }); };
  for (const own of ['127.0.0.1', '::1', '192.168.1.1', '20.30.40.50', '20.30.40.1', '2a02:1:2:3::5', '2a02:1:2:3::9', '2a02:1:2:ff::1']) assert.equal(await look(own), 'ENOTPUBLIC', own);
  assert.equal(await look('9.9.9.9', '2a02:1:2:3::9'), 'ENOTPUBLIC');
  assert.equal(await look(), 'ENOTPUBLIC');
  assert.equal(await look('9.9.9.9', '20.30.41.1', '2a02:1:3::1'), 3);
  // The same for an address written out.
  const s = line();
  s.say('D', 1, 'CONNECT [2a02:1:2:9::1]:443 HTTP/1.1\r\n\r\n');
  await until(() => /502/.test(s.heard(1)));
  assert.equal(s.l.missed('[2a02:1:2:9::1]'), 'ENOTPUBLIC');
  s.l.close();
});

// The container's end of the line.
function line(stub) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
  const got = [];
  const messages = [];
  let held = Buffer.alloc(0);
  let closed = false;
  child.stdin.on('data', (d) => { held = Buffer.concat([held, d]); while (held.length >= 9) { const type = String.fromCharCode(held[0]); const size = type === 'A' ? 0 : held.readUInt32BE(5); if (held.length < 9 + size) break; got.push([type, held.readUInt32BE(1), type === 'A' ? held.readUInt32BE(5) : held.subarray(9, 9 + size).toString('latin1')]); held = held.subarray(9 + size); } });
  const l = openLine({ run: { exe: 'x', args: [], env: {} }, stub, onMessage: (t) => messages.push(t), onClose: () => { closed = true; }, start: () => child });
  const say = (type, n, data = '') => { const b = Buffer.from(data, 'latin1'); const h = Buffer.alloc(9); h.write(type); h.writeUInt32BE(n, 1); h.writeUInt32BE(b.length, 5); child.stdout.write(Buffer.concat([h, b])); };
  const heard = (n) => got.filter((f) => f[0] === 'D' && f[1] === n).map((f) => f[2]).join('');
  return { l, say, got, heard, messages, child, isClosed: () => closed };
}
const until = async (ok) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok()); };

test('control messages are put together from their pieces, and nonsense ends the line', async () => {
  const s = line();
  s.say('D', 0, '{"a":'); s.say('D', 0, '1}\0{"b":2}\0{');
  await until(() => s.messages.length === 2);
  assert.deepEqual(s.messages, ['{"a":1}', '{"b":2}']);
  s.l.send('hello');
  await until(() => s.heard(0) === 'hello\0');
  s.say('X', 1, 'x');
  await until(s.isClosed);
});

test('the proxy refuses what is not the public web, and says why', async () => {
  const s = line();
  const asks = ['CONNECT 192.168.1.1:443', 'CONNECT [::1]:443', 'CONNECT 169.254.169.254:80', 'CONNECT localhost:22', 'GET http://127.0.0.1:80/', 'GET http://10.0.0.1/', 'GET ftp://example.com/', 'GET /plain'];
  asks.forEach((ask, i) => s.say('D', i + 1, `${ask} HTTP/1.1\r\nHost: x\r\n\r\n`));
  await until(() => asks.every((_a, i) => s.got.some((f) => f[0] === 'C' && f[1] === i + 1)));
  assert.equal(asks.some((_a, i) => /200/.test(s.heard(i + 1))), false);
  assert.equal(s.l.missed('192.168.1.1'), 'ENOTPUBLIC');
  // A number is one connection's for good.
  const said = () => s.heard(1);
  const before = said();
  s.say('D', 1, 'CONNECT x.example:80 HTTP/1.1\r\n\r\n');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(said(), before);
  s.l.close();
});

test('connections made together are all served, whichever is heard of first', async () => {
  const server = http.createServer((_req, res) => res.end('served'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const s = line(server.address().port);
  const all = [7, 3, 9, 1, 8];
  for (const n of all) s.say('D', n, 'GET http://x.example/ HTTP/1.1\r\nHost: x.example\r\n\r\n');
  await until(() => all.every((n) => s.heard(n).includes('served')));
  s.l.close(); server.close(); server.closeAllConnections();
});

test('a large answer waits for the browser to take it', async () => {
  const body = 'z'.repeat(3 * 1024 * 1024);
  const server = http.createServer((_req, res) => res.end(body));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const s = line(server.address().port);
  s.say('D', 1, 'GET http://big.example/ HTTP/1.1\r\nHost: big.example\r\n\r\n');
  await until(() => s.heard(1).length >= 262144);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.heard(1).length, 262144);
  let given = 0;
  const take = () => { const n = s.heard(1).length - given; if (!n) return; given += n; const h = Buffer.alloc(9); h.write('A'); h.writeUInt32BE(1, 1); h.writeUInt32BE(n, 5); s.child.stdout.write(h); };
  await until(() => { take(); return s.heard(1).length > body.length; });
  assert.ok(s.heard(1).includes('z'.repeat(1000)));
  s.l.close(); server.close(); server.closeAllConnections();
});

test('a site that hangs up after its answer has all of it delivered, however slowly it is taken', async () => {
  const size = 1024 * 1024;
  const server = net.createServer((c) => { c.on('error', () => {}); c.end('z'.repeat(size)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const s = line(server.address().port);
  s.say('D', 1, 'CONNECT x.example:443 HTTP/1.1\r\n\r\n');
  const over = () => s.got.some((f) => f[0] === 'C' && f[1] === 1);
  let given = 0;
  for (let i = 0; i < 3000 && !over(); i++) {
    await new Promise((r) => setTimeout(r, 1));
    const n = Math.min(20000, s.heard(1).length - given);
    if (!n) continue;
    given += n;
    const h = Buffer.alloc(9); h.write('A'); h.writeUInt32BE(1, 1); h.writeUInt32BE(n, 5); s.child.stdout.write(h);
  }
  assert.equal(s.heard(1).length, size + 'HTTP/1.1 200 OK\r\n\r\n'.length);
  assert.equal(over(), true);
  s.l.close(); server.close();
});

test('a browser that does not keep to its windows gets no more than one, or is ended', async () => {
  const taken = [];
  const server = net.createServer((c) => { c.on('error', () => {}); c.pause(); taken.push(c); c.write('z'.repeat(2 * 1024 * 1024)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const open = async () => { const s = line(server.address().port); s.say('D', 1, 'CONNECT x.example:443 HTTP/1.1\r\n\r\n'); await until(() => s.heard(1).length >= 262144); return s; };
  // It says it took far more than it was sent.
  const greedy = await open();
  const before = greedy.heard(1).length;
  const h = Buffer.alloc(9); h.write('A'); h.writeUInt32BE(1, 1); h.writeUInt32BE(0xffffffff, 5);
  greedy.child.stdout.write(h);
  await until(() => greedy.heard(1).length > before);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(greedy.heard(1).length, before + 262144);
  assert.equal(greedy.isClosed(), false);
  greedy.l.close();
  // It sends without waiting for any of it to be taken.
  const pushy = await open();
  const part = 'y'.repeat(262144);
  for (let i = 0; i < 80 && !pushy.isClosed(); i++) { pushy.say('D', 1, part); await new Promise((r) => setImmediate(r)); }
  await until(pushy.isClosed);
  // It reads nothing of what it is sent.
  const deaf = line(server.address().port);
  deaf.child.stdin.pause();
  for (let i = 0; i < 40 && !deaf.isClosed(); i++) deaf.l.send('x'.repeat(1024 * 1024));
  assert.equal(deaf.isClosed(), true);
  for (const c of taken) c.destroy();
  server.close();
});

test('an answer that cannot be passed on ends its own connection only', async () => {
  const server = net.createServer((c) => { c.on('error', () => {}); c.once('data', () => c.end('HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n')); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const s = line(server.address().port);
  s.say('D', 1, 'GET http://odd.example/ HTTP/1.1\r\nHost: odd.example\r\n\r\n');
  await until(() => s.got.some((f) => f[0] === 'C' && f[1] === 1));
  assert.equal(s.isClosed(), false);
  s.l.close(); server.close();
});
