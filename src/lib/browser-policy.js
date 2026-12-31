'use strict';

const net = require('net');
const { localUrl, findLocalUrls } = require('./preview-url');

// Decides what an agent may do with the browser beside its chat without asking.
// Answers are 'yes', 'ask' or 'no'. Only a person's words, a person's answer or
// this chat's own commands widen what is allowed.

const MODES = ['auto', 'ask', 'never'];
// Search pages an agent may start from. Their other pages are sites like any other.
const SEARCH = { 'google.com': ['/', '/search'], 'duckduckgo.com': ['/', '/html/'], 'bing.com': ['/', '/search'] };
// Sites people call by name alone.
const CALLED = new Set(['github.com', 'gitlab.com', 'google.com', 'youtube.com', 'wikipedia.org', 'reddit.com', 'stackoverflow.com', 'linkedin.com']);
const LOOPBACK = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'];
const URL_MAX = 2000;
const PLAIN_MAX = 300;
const TEXT_KEEP = 20000;

const V4_RESERVED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
];
const reserved = new net.BlockList();
for (const [base, bits] of V4_RESERVED) reserved.addSubnet(base, bits, 'ipv4');

function publicIp(ip) {
  if (net.isIPv4(ip)) return !reserved.check(ip, 'ipv4');
  if (!net.isIPv6(ip)) return false;
  // Public IPv6 is 2000::/3 without its tunnelling and documentation ranges.
  const inside = (base, bits) => { const b = new net.BlockList(); b.addSubnet(base, bits, 'ipv6'); return b.check(ip, 'ipv6'); };
  return inside('2000::', 3) && !inside('2001::', 23) && !inside('2001:db8::', 32) && !inside('2002::', 16);
}

const bare = (host) => host.replace(/^www\.(?=[^.]+\.)/, '');

// Whether a host is one the public web could answer for.
function publicHost(hostname) {
  const host = hostname.replace(/\.$/, '');
  const ip = host.replace(/^\[|\]$/g, '');
  if (net.isIP(ip)) return publicIp(ip);
  const labels = host.split('.');
  return labels.length > 1 && labels.every(Boolean)
    && !['localhost', 'local', 'internal', 'lan', 'home', 'corp', 'intranet', 'arpa', 'onion'].includes(labels[labels.length - 1]);
}

// A public web address as the isolated browser opens it, or '' for anything else.
function webUrl(value) {
  const text = String(value || '').trim();
  if (!text || text.length > URL_MAX) return '';
  let url;
  try { url = new URL(text); } catch (_) { return ''; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  return publicHost(url.hostname) ? url.href : '';
}

// The host a page belongs to, with its port, however long or odd its address: ''
// for the browser's own empty and error pages, null when it is no public site.
function pageHost(address) {
  const text = String(address || '');
  if (!text || text === 'about:blank' || text.startsWith('chrome-error:')) return '';
  try { const { host, hostname } = new URL(new URL(text).origin); return publicHost(hostname) ? host : null; } catch (_) { return null; }
}

// What a person typed in the address field: an address, or words to search for.
// '' for an address that cannot be opened here.
function typedAddress(value) {
  const text = String(value || '').trim().slice(0, URL_MAX);
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return localUrl(text) || webUrl(text);
  if (/^:\d+(?:[/?#]|$)/.test(text)) return localUrl(`http://localhost${text}`);
  if (/^(?:[a-z][a-z\d+.-]*:(?![\d\s])|[~/\\]|\.\.?[/\\]|[^/\s]+\.html?$)/i.test(text)) return '';
  // eslint-disable-next-line security/detect-unsafe-regex -- text is cut to URL_MAX
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w-]+\.localhost)(?::\d+)?(?:[/?#]|$)/i.test(text)) return localUrl(`http://${text}`);
  // eslint-disable-next-line security/detect-unsafe-regex -- text is cut to URL_MAX
  if (/^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\])(?::\d+)?(?:[/?#]|$)/i.test(text)) return webUrl(`http://${text}`);
  // eslint-disable-next-line security/detect-unsafe-regex -- text is cut to URL_MAX
  if (/^[^\s/?#]+(?:\.[^\s/?#.:]{2,}|:\d+|\.[^\s/?#.:]{2,}:\d+)(?:[/?#]\S*)?$/.test(text) && !/^[^/?#]+\.(?:m?js|css|json|txt|pdf|png|jpe?g|svg)$/i.test(text)) return webUrl(`https://${text}`);
  return `https://duckduckgo.com/?q=${encodeURIComponent(text.slice(0, 500))}`;
}

const words = (text) => String(text || '').toLowerCase().slice(-TEXT_KEEP);
// Whether a text holds a name on its own: not the end of a longer one, not a
// person's address at it, and not the same host on another port.
// eslint-disable-next-line security/detect-non-literal-regexp -- name is a host, escaped here
const has = (text, name) => new RegExp(`(?:^|//|[^\\p{L}\\p{N}.@/-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}]|:\\d)`, 'u').test(text);

// Whether a person's message names this address: its host and port, or for a well
// known site's plain address its name alone.
function names(text, url) {
  const said = words(text);
  const u = new URL(url);
  const port = u.port ? `:${u.port}` : '';
  if (localUrl(url)) return [u.hostname, ...LOOPBACK].some((host) => has(said, host + port));
  const host = bare(u.hostname);
  return has(said, host + port) || has(said, `www.${host}${port}`) || (!port && CALLED.has(host) && !u.search && !u.hash && has(said, host.split('.')[0]));
}

function isSearch(url) {
  const u = new URL(url);
  const paths = u.protocol === 'https:' && !u.port && SEARCH[bare(u.hostname)];
  // A query with a shortcut in it leads straight to some other site.
  return !!paths && paths.includes(u.pathname) && !/[!\\]/.test(u.searchParams.get('q') || '') && !u.searchParams.has('btnI');
}

// Programs that start servers. An address any other command shows may be someone else's.
const RUNNER = /^(?:npm|pnpm|yarn|bunx?|npx|node|deno|vite|next|nuxt|astro|serve|http-server|python[\d.]*|uv|uvicorn|gunicorn|flask|streamlit|jupyter(?:-lab)?|rails|ruby|bundle|php|java|mvn|gradle|dotnet|go|cargo|docker|docker-compose|podman|make|just|task|hugo|jekyll|caddy|\.{1,2}\/[\w./-]+|bin\/[\w.-]+)$/;
const BEFORE = /^(?:\w+=.*|env|exec|nohup|setsid|sudo|time)$/;
// The program each part of a command line runs, wherever its arguments point.
// Quoted text is an argument whatever is in it; a line that leaves a quote open tells nothing.
function programs(command) {
  const line = command.replace(/'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]/g, ' - ').replace(/\d*>&\d*|\d*>+\s*\S+/g, ' ');
  if (/['"`]|<<|\$\(/.test(line)) return [];
  return line.split(/&&|\|\||[;|&()\n]/).map((part) => part.trim().split(/\s+/).find((word) => !BEFORE.test(word)) || '');
}
const startsServer = (command) => programs(command).some((name) => RUNNER.test(name) || RUNNER.test(name.split('/').pop()));

function createBrowserPolicy({ mode = () => 'auto' } = {}) {
  const chats = new Map(); // key -> { said, yes: Set, own: Set, any, read, told }
  const chat = (key) => {
    if (!chats.has(key)) chats.set(key, { said: '', yes: new Set(), own: new Set(), any: false, read: false, told: false });
    return chats.get(key);
  };
  const current = () => (MODES.includes(mode()) ? mode() : 'auto');
  // A server on this computer is its port, whichever name it is reached by; a website is its host.
  const place = (url) => { const u = new URL(url); return localUrl(url) ? `:${u.port || (u.protocol === 'https:' ? 443 : 80)}` : bare(pageHost(url) || u.host); };

  return {
    mode: current,
    // The message a person just sent in this chat.
    said(key, text) { chat(key).said = words(text); },
    // Local addresses printed by a server this chat started, until it reads a website.
    printed(key, text, command = '') { const c = chat(key); if (!c.read && startsServer(command)) for (const url of findLocalUrls(text)) c.own.add(place(url)); },
    // An address of this chat's own making: a page it wrote or a server started for it.
    own(key, url) { chat(key).own.add(place(url)); },
    // Whether the agent may do anything on this website unasked: the user named it, or
    // said yes to it or to every site. Someone who wants to be asked still is.
    free(key, url) { const c = chat(key); const host = pageHost(url); return current() === 'auto' && !!host && (c.any || c.yes.has(bare(host)) || names(c.said, `https://${host}/`)); },
    // name is the file's, for a page that is one.
    open(key, url, name = '') {
      const c = chat(key);
      if (current() === 'never') return 'no';
      if (!url) return 'yes';
      const here = !!localUrl(url);
      // A long address can carry more than a place, so a person sees it first.
      if (!here && !this.free(key, url) && url.length > PLAIN_MAX && !c.said.includes(url.toLowerCase())) return 'ask';
      if (this.named(key, url, name) || c.yes.has(place(url)) || (!here && c.any)) return 'yes';
      if (current() === 'ask') return 'ask';
      // Once a chat has read a website, addresses here that are not its own ask as well.
      return (here ? !c.read || c.own.has(place(url)) : isSearch(url)) ? 'yes' : 'ask';
    },
    // Reading a website, however the page came to be there.
    read(key, url) {
      const c = chat(key);
      const host = pageHost(url);
      if (current() === 'never' || host === null) return 'no';
      return !host || c.any || c.yes.has(bare(host)) || names(c.said, `https://${host}/`) || (current() === 'auto' && isSearch(url)) ? 'yes' : 'ask';
    },
    // Notes that a website's words reached this chat. True the first time.
    readSite(key) { const c = chat(key); const first = !c.read; c.read = true; return first; },
    // An address a chat mentioned, as Husk may try it by itself, or '': in full for
    // this chat's own server, the front page of any other.
    tries(key, url) {
      const c = chat(key);
      if (c.own.has(place(url))) return url;
      return current() === 'auto' && !c.read ? `${new URL(url).origin}/` : '';
    },
    // Whether where an address leads by itself is part of what the user asked for:
    // a site's front address, or an address written out in full.
    follows(key, url) { const u = new URL(url); return (u.pathname === '/' && !u.search) || has(chat(key).said, u.href.toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '')); },
    // Whether the last message named an address, or a file by its name.
    named(key, url, name = '') { const c = chat(key); return name ? has(c.said, name.toLowerCase()) : names(c.said, url); },
    // Clicking and typing on the page that is open.
    act(key, url) {
      const c = chat(key);
      if (current() === 'never') return 'no';
      if (!localUrl(url)) return this.read(key, url);
      return c.own.has(place(url)) || c.yes.has(place(url)) || names(c.said, url) ? 'yes' : 'ask';
    },
    // A person's answer. scope 'any' covers every site for the rest of the chat.
    allow(key, url, scope) {
      if (scope === 'any') chat(key).any = true;
      if (localUrl(url)) chat(key).yes.add(place(url)); else this.allowSite(key, url);
    },
    // A website only, for an address that comes from the isolated browser.
    allowSite(key, url) { const host = pageHost(url); if (host) chat(key).yes.add(bare(host)); },
    // Reading a page on this computer, which may have led on to another app here.
    readLocal(key, url) { const c = chat(key); return !url || !c.read || c.own.has(place(url)) || c.yes.has(place(url)) || names(c.said, url) ? 'yes' : 'ask'; },
    // Whether the user agreed to websites in a chat whose commands run unasked.
    told: (key) => chat(key).told,
    tell(key) { chat(key).told = true; },
    drop(key) { chats.delete(key); },
  };
}

module.exports = { webUrl, pageHost, typedAddress, names, publicIp, createBrowserPolicy };
