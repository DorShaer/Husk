'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { realPathInside } = require('./path-confine');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};

// The file a request path names under root, or null. Hidden files and folders,
// and types a page has no use for, are not served.
function siteFile(root, requestPath) {
  let name;
  try { name = decodeURIComponent(String(requestPath || '/').split(/[?#]/)[0]); } catch (_) { return null; }
  if (name.includes('\0') || name.includes('\\')) return null;
  const parts = name.split('/').filter(Boolean);
  if (parts.some((p) => p.startsWith('.'))) return null;
  let file = path.join(root, ...parts);
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the type check ahead of the confinement check; no data is read
    if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the type check ahead of the confinement check; no data is read
    if (!fs.statSync(file).isFile()) return null;
  } catch (_) { return null; }
  if (!TYPES[path.extname(file).toLowerCase()] || !realPathInside(file, root)) return null;
  return file;
}

// Serves one folder's pages to this machine on a free port. allow narrows it to
// chosen files. Resolves { url, close }.
function serveFolder(root, allow = () => true) {
  const server = http.createServer((req, res) => {
    const { port } = server.address();
    const known = [`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host);
    const file = known && (req.method === 'GET' || req.method === 'HEAD') ? siteFile(root, req.url) : null;
    // Browsers ask for an icon unprompted; having none is not the page's error.
    if (known && !file && req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (!file || !allow(file)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()], 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- siteFile confined the path to the served folder
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}/`,
      close: () => { server.close(); server.closeAllConnections(); },
    }));
  });
}

module.exports = { serveFolder };
