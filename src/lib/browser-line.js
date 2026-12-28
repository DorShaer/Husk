'use strict';

const { spawn } = require('child_process');
const dns = require('dns');
const http = require('http');
const net = require('net');
const os = require('os');
const { Duplex } = require('stream');
const { publicIp } = require('./browser-policy');

// The line to a browser in a container that has no network: its control messages,
// and a proxy that fetches for it from public addresses only. See browser-relay.pl
// for what travels on it.

const HEAD = 9;
const CHUNK = 65536;
const WINDOW = 262144;
const FRAME_MAX = 1024 * 1024;
const MESSAGE_MAX = 32 * 1024 * 1024;
const BEHIND_MAX = 32 * 1024 * 1024; // written to the container and not read by it yet
const CONNECT_MS = 20000;
const ADDRESS_MS = 1500; // for each address of a site, before its next one is tried

const frame = (type, n, data = Buffer.alloc(0), size = data.length) => { const h = Buffer.allocUnsafe(HEAD); h.write(type, 0, 'latin1'); h.writeUInt32BE(n, 1); h.writeUInt32BE(size, 5); return data.length ? Buffer.concat([h, data]) : h; };

// Whether an address is this computer's own or on a network it is on. A home gets up
// to a /48 of public IPv6 addresses, of which each of its networks is a part.
function near(ip) {
  const own = new net.BlockList();
  for (const { address, family, cidr } of Object.values(os.networkInterfaces()).flat()) {
    const bits = Number(String(cidr).split('/')[1]);
    if (!(bits >= 8)) continue;
    if (family === 'IPv4') own.addSubnet(address, bits, 'ipv4');
    else if (publicIp(address)) own.addSubnet(address, Math.min(bits, 48), 'ipv6');
  }
  return own.check(ip, net.isIPv4(ip) ? 'ipv4' : 'ipv6');
}
const outside = (ip) => publicIp(ip) && !near(ip);

// Every address a name has, or an error when one of them is not out on the public web.
function publicLookup(host, options, done) {
  dns.lookup(host, { ...options, all: true }, (err, found) => {
    if (err) { done(err); return; }
    if (!found.length || found.some((a) => !outside(a.address))) { done(Object.assign(new Error('not public'), { code: 'ENOTPUBLIC' })); return; }
    if (options.all) done(null, found); else done(null, found[0].address, found[0].family);
  });
}

// run: { exe, args, env }. stub: a port here that plays the whole web, for tests.
function openLine({ run, stub = 0, onMessage, onClose, start = spawn }) {
  const child = start(run.exe, run.args, { env: run.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const lines = new Map(); // number -> stream
  const missed = new Map(); // host -> why it could not be reached
  const ended = new Set(); // lines ended here, of which more may still arrive
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    for (const s of lines.values()) s.destroy();
    lines.clear();
    try { child.stdin.end(); } catch (_) {}
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 1500).unref();
    onClose();
  }
  const write = (data) => { if (closed) return; if (child.stdin.writableLength > BEHIND_MAX) close(); else child.stdin.write(data); };
  child.on('error', close);
  child.on('exit', close);
  child.stdin.on('error', close);

  // ── the proxy ──
  const target = (host, port) => {
    const name = String(host).replace(/^\[|\]$/g, '');
    if (stub) return name.startsWith('nosuch.') ? { lookup: (_h, _o, done) => done(Object.assign(new Error('x'), { code: 'ENOTFOUND' })), host: name, port } : { host: '127.0.0.1', port: stub };
    if (net.isIP(name) && !outside(name)) return null;
    return { host: name, port, lookup: publicLookup, autoSelectFamilyAttemptTimeout: ADDRESS_MS };
  };
  const miss = (host, err) => { missed.set(host, (err && err.code) || ''); if (missed.size > 200) missed.delete(missed.keys().next().value); };
  const proxy = http.createServer({ requestTimeout: 0, headersTimeout: 60000 }, (req, res) => {
    let url;
    try { url = new URL(req.url); } catch (_) { req.socket.destroy(); return; }
    const to = url.protocol === 'http:' && target(url.hostname, Number(url.port) || 80);
    const refuse = (err) => { miss(url.hostname, err); if (!res.headersSent) req.socket.destroy(); else res.destroy(); };
    if (!to) { refuse({ code: 'ENOTPUBLIC' }); return; }
    const headers = { ...req.headers, host: url.host };
    for (const name of ['proxy-connection', 'proxy-authorization']) delete headers[name];
    const out = http.request({ ...to, method: req.method, path: url.pathname + url.search, headers, setHost: false }, (got) => {
      missed.delete(url.hostname);
      got.on('error', () => res.destroy());
      // Not every answer a site can give is one that can be passed on.
      try { res.writeHead(got.statusCode, got.statusMessage, got.headers); } catch (_) { res.destroy(); return; }
      got.pipe(res);
    });
    out.setTimeout(120000, () => out.destroy());
    out.on('error', refuse);
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  proxy.on('connect', (req, socket, first) => {
    const m = /^(\[[\da-f:.]+\]|[^:/]+):(\d{1,5})$/i.exec(req.url);
    const host = m ? m[1] : '';
    const to = m && target(host, Number(m[2]));
    const refuse = (err) => { miss(host, err); if (socket.writable) socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); };
    socket.on('error', () => {});
    if (!to) { refuse({ code: 'ENOTPUBLIC' }); return; }
    const up = net.connect(to);
    let through = false;
    const late = setTimeout(() => up.destroy(Object.assign(new Error('late'), { code: 'ETIMEDOUT' })), CONNECT_MS);
    up.on('connect', () => {
      clearTimeout(late);
      through = true;
      missed.delete(host);
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      if (first.length) up.write(first);
      up.pipe(socket); socket.pipe(up);
    });
    up.on('error', (err) => { clearTimeout(late); if (through) socket.destroy(); else refuse(err); });
    up.on('close', () => { if (through && !up.readableEnded) socket.destroy(); });
    socket.on('close', () => { clearTimeout(late); up.destroy(); });
  });
  proxy.on('clientError', (_err, socket) => socket.destroy());

  // One connection of the browser's, as a socket of the proxy's. Neither side
  // sends more than a window ahead of what the other has taken, whatever it says.
  function connection(n) {
    let room = WINDOW;
    let waiting = null;
    const s = new Duplex({
      read() { if (s.owed) { write(frame('A', n, undefined, s.owed)); s.owed = 0; } },
      write(data, _enc, done) {
        let at = 0;
        const next = () => {
          while (at < data.length && room > 0) { const part = data.subarray(at, at + Math.min(CHUNK, room)); room -= part.length; at += part.length; write(frame('D', n, part)); }
          if (at >= data.length) { waiting = null; done(); } else waiting = next;
        };
        next();
      },
      destroy(err, done) { if (lines.get(n) === s) { lines.delete(n); ended.add(n); if (ended.size > 1000) ended.delete(ended.values().next().value); write(frame('C', n)); } done(err); },
    });
    s.owed = 0;
    // The other end closes both ways at once, after what was written last.
    s.on('finish', () => s.destroy());
    s.took = (size) => { room = Math.min(WINDOW, room + size); if (waiting) waiting(); };
    s.setTimeout = s.setNoDelay = s.setKeepAlive = () => s;
    lines.set(n, s);
    proxy.emit('connection', s);
    return s;
  }

  // ── what arrives ──
  let held = Buffer.alloc(0);
  let parts = [];
  let size = 0;
  function control(data) {
    for (let from = 0; ;) {
      const end = data.indexOf(0, from);
      const part = data.subarray(from, end === -1 ? undefined : end);
      parts.push(part); size += part.length;
      if (size > MESSAGE_MAX) { close(); return; }
      if (end === -1) return;
      const text = Buffer.concat(parts).toString('utf8');
      parts = []; size = 0; from = end + 1;
      onMessage(text);
    }
  }
  child.stdout.on('data', (chunk) => {
    held = held.length ? Buffer.concat([held, chunk]) : chunk;
    let at = 0;
    while (!closed && held.length - at >= HEAD) {
      const type = String.fromCharCode(held[at]);
      const n = held.readUInt32BE(at + 1);
      const length = held.readUInt32BE(at + 5);
      if (type === 'A') { at += HEAD; const s = lines.get(n); if (s) s.took(length); continue; }
      if (length > FRAME_MAX || !'DC'.includes(type)) { close(); return; }
      if (held.length - at < HEAD + length) break;
      const data = held.subarray(at + HEAD, at + HEAD + length);
      at += HEAD + length;
      if (n === 0) { if (type === 'D') control(data); continue; }
      let s = lines.get(n);
      if (type === 'C') { if (s) { lines.delete(n); s.push(null); s.destroy(); } continue; }
      // Connections made together are heard of in any order.
      if (!s) { if (ended.has(n) || lines.size > 500) continue; s = connection(n); }
      if (s.push(Buffer.from(data))) write(frame('A', n, undefined, data.length)); else if ((s.owed += data.length) > 2 * WINDOW) close();
    }
    held = Buffer.from(held.subarray(at));
  });

  return { send: (text) => { const data = Buffer.from(`${text}\0`); for (let i = 0; i < data.length; i += CHUNK) write(frame('D', 0, data.subarray(i, i + CHUNK))); }, close, missed: (host) => missed.get(host) };
}

module.exports = { openLine, publicLookup };
