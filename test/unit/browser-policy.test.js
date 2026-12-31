'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { webUrl, typedAddress, names, publicIp, createBrowserPolicy } = require('../../src/lib/browser-policy');

test('only public web addresses are web pages', () => {
  for (const ok of ['https://example.com', 'http://example.com:8080/a?b#c', 'https://93.184.216.34/', 'https://[2606:4700::1111]/', 'https://xn--bcher-kva.example/']) assert.ok(webUrl(ok), ok);
  for (const no of [
    '', 'example.com', 'file:///x', 'chrome://version', 'javascript:1', 'data:text/html,x', 'view-source:https://example.com', 'about:blank', 'ftp://example.com',
    'http://localhost', 'http://localhost.', 'http://app.localhost', 'http://127.0.0.1', 'http://127.1', 'http://2130706433', 'http://0x7f.1', 'http://0177.0.0.1', 'http://0.0.0.0', 'http://10.1.2.3', 'http://172.20.0.1',
    'http://192.168.1.1', 'http://169.254.1.1/a', 'http://100.100.100.200', 'http://[::1]', 'http://[::ffff:10.0.0.1]', 'http://[fd00::1]', 'http://[fe80::1]', 'http://[2002:a00:1::1]',
    'http://build.internal', 'http://printer.local', 'http://router', 'http://user:pw@example.com', 'https://example.com/' + 'a'.repeat(3000),
  ]) assert.equal(webUrl(no), '', no);
  assert.equal(publicIp('8.8.8.8'), true);
  assert.equal(publicIp('nonsense'), false);
});

test('the address field takes addresses and searches for the rest', () => {
  const cases = {
    'localhost:5173': 'http://localhost:5173/', '127.0.0.1:80/a': 'http://127.0.0.1/a', '0.0.0.0:3000': 'http://localhost:3000/', 'http://localhost:3000': 'http://localhost:3000/',
    'example.com': 'https://example.com/', 'example.com:8443/x?y': 'https://example.com:8443/x?y', 'https://example.com/a': 'https://example.com/a',
    'coffee near me': 'https://duckduckgo.com/?q=coffee%20near%20me', 'what is 1.5': 'https://duckduckgo.com/?q=what%20is%201.5', node: 'https://duckduckgo.com/?q=node',
    ':3000': 'http://localhost:3000/', ':3000/a': 'http://localhost:3000/a', '8.8.8.8': 'http://8.8.8.8/', 'error: no such file': 'https://duckduckgo.com/?q=error%3A%20no%20such%20file',
    'file:///x': '', 'javascript:void(0)': '', 'http://10.0.0.1/': '', '': '', '192.168.1.5:3000': '', 'studio.local': '', 'studio:3000': '', '/home/me/a.html': '', '~/a.html': '', './a.html': '', 'index.html': '', 'node.js': 'https://duckduckgo.com/?q=node.js',
  };
  for (const [typed, want] of Object.entries(cases)) assert.equal(typedAddress(typed), want, typed);
});

test('a message names a site by its host or its plain name', () => {
  assert.ok(names('open github.com please', 'https://github.com/a/b?c=d'));
  assert.ok(names('open www.github.com', 'https://github.com/'));
  assert.ok(names('Open GitHub', 'https://www.github.com/'));
  assert.ok(names('see https://docs.python.org/3/', 'https://docs.python.org/3/library/'));
  assert.ok(names('look at localhost:5173', 'http://localhost:5173/'));
  assert.ok(names('look at localhost:5173', 'http://127.0.0.1:5173/'));
  assert.ok(names('open example.com:8443', 'https://example.com:8443/a'));
  assert.ok(names('Go to github.com.', 'https://github.com/a'));
  for (const [text, url] of [
    ['open github', 'https://github.com/?q=notes'], ['open github', 'https://github.other.com/'], ['open github', 'https://github.example/'], ['open github', 'https://pages.github.io/'],
    ['fix the login test', 'https://login.io/'], ['start the dev server', 'https://www.dev/'], ['reply to sam@other.net', 'https://other.net/'], ['read src/other.net', 'https://other.net/'],
    ['look at localhost:5173', 'http://localhost:9000/'], ['localhost is slow', 'http://localhost:9000/'], ['open example.com', 'https://example.com:8443/'], ['open example.com:8443', 'https://example.com/'],
    ['open mygithub.com', 'https://github.com/x'], ['open github.com.other.net', 'https://github.com/x'], ['go to it', 'https://go.to/'], ['hello', 'https://example.com/'], ['', 'https://example.com/'],
  ]) assert.equal(names(text, url), false, `${text} -> ${url}`);
});

test('what opens by itself, what asks and what is refused', () => {
  let mode = 'auto';
  const p = createBrowserPolicy({ mode: () => mode });
  p.said('a', 'open example.com and compare');
  assert.equal(p.open('a', ''), 'yes');
  assert.equal(p.open('a', 'https://example.com/x?y=1'), 'yes');
  assert.equal(p.open('a', 'https://other.org/?d=1'), 'ask');
  assert.equal(p.open('a', 'http://localhost:3000/'), 'yes');
  assert.equal(p.open('a', 'https://duckduckgo.com/?q=x'), 'yes');
  assert.equal(p.open('a', 'https://www.google.com/search?q=x'), 'yes');
  assert.equal(p.open('a', 'https://www.google.com/url?q=https://other.org'), 'ask');
  assert.equal(p.open('a', `https://www.google.com/search?q=${'x'.repeat(400)}`), 'ask');
  for (const q of ['!ducky x', 'x !g', '\\x']) assert.equal(p.open('a', `https://duckduckgo.com/?q=${encodeURIComponent(q)}`), 'ask', q);
  assert.equal(p.open('a', 'https://www.google.com/search?q=x&btnI=1'), 'ask');
  // On a site the user named an agent is free, also with a long address. One who wants
  // to be asked still is, unless it is the very one named.
  const long = `https://example.com/${'x'.repeat(400)}`;
  assert.deepEqual([p.free('a', long), p.open('a', long)], [true, 'yes']);
  for (const url of ['https://other.org/', 'https://www.google.com/search?q=x', 'http://localhost:3000/', 'https://example.com.evil.org/', 'about:blank']) assert.equal(p.free('a', url), false, url);
  mode = 'ask';
  assert.deepEqual([p.free('a', long), p.open('a', long)], [false, 'ask']);
  p.said('c', `open ${long}`);
  assert.equal(p.open('c', long), 'yes');
  mode = 'auto';
  // An answer covers that site in that chat only.
  p.allow('a', 'https://www.other.org/');
  assert.equal(p.open('a', 'https://other.org/z'), 'yes');
  assert.equal(p.open('b', 'https://other.org/z'), 'ask');
  p.allow('b', 'https://other.org/', 'any');
  assert.equal(p.open('b', 'https://third.net/'), 'yes');
  // The next message replaces what the last one named.
  p.said('a', 'thanks');
  assert.equal(p.open('a', 'https://example.com/x?y=1'), 'ask');
  mode = 'ask';
  assert.equal(p.open('a', 'http://localhost:3000/'), 'ask');
  assert.equal(p.open('a', 'https://duckduckgo.com/?q=x'), 'ask');
  p.said('a', 'show me localhost:3000');
  assert.equal(p.open('a', 'http://localhost:3000/'), 'yes');
  // One yes covers a page on this computer for the rest of the chat.
  p.said('a', 'thanks');
  p.own('a', 'http://localhost:3000/');
  assert.equal(p.open('a', 'http://localhost:3000/'), 'ask');
  p.allow('a', 'http://localhost:3000/');
  assert.equal(p.open('a', 'http://127.0.0.1:3000/b'), 'yes');
  mode = 'never';
  for (const url of ['', 'http://localhost:3000/', 'https://example.com/']) assert.equal(p.open('a', url), 'no');
  assert.equal(p.act('a', 'http://localhost:3000/'), 'no');
  mode = 'something else';
  assert.equal(p.mode(), 'auto');
  p.drop('b');
  assert.equal(p.open('b', 'https://third.net/'), 'ask');
});

test('an agent uses its own local pages freely and asks about the others', () => {
  const p = createBrowserPolicy();
  assert.equal(p.act('a', 'http://localhost:8080/admin'), 'ask');
  p.printed('a', 'ready on http://localhost:5173/ and http://0.0.0.0:4000', 'cd app && npm run dev');
  assert.equal(p.act('a', 'http://localhost:5173/deep'), 'yes');
  assert.equal(p.act('a', 'http://localhost:4000/'), 'yes');
  assert.equal(p.act('b', 'http://localhost:5173/'), 'ask');
  p.own('a', 'http://127.0.0.1:6000/index.html');
  assert.equal(p.act('a', 'http://127.0.0.1:6000/other.html'), 'yes');
  p.allow('a', 'http://localhost:8080/');
  assert.equal(p.act('a', 'http://localhost:8080/admin'), 'yes');
  // A website is the agent's to read and use only once a person named it or said yes.
  assert.deepEqual([p.act('a', 'https://example.com/'), p.read('a', 'https://example.com/')], ['ask', 'ask']);
  p.allow('a', 'https://example.com/');
  assert.deepEqual([p.act('a', 'https://www.example.com/x'), p.read('a', 'https://example.com/y'), p.read('a', 'https://sub.example.com/')], ['yes', 'yes', 'ask']);
  p.said('b', 'see example.com');
  assert.deepEqual([p.read('b', 'https://example.com/'), p.read('b', ''), p.read('b', 'about:blank'), p.read('b', 'chrome-error://chromewebdata/')], ['yes', 'yes', 'yes', 'yes']);
  // An address that belongs to no public site is not read, and a long or odd one is still told by its host.
  for (const url of ['http://localhost:1/', 'http://10.0.0.1/', 'data:text/html,x', 'not an address']) assert.equal(p.read('b', url), 'no', url);
  assert.deepEqual([p.read('b', `https://other.org/${'x'.repeat(5000)}`), p.read('b', 'blob:https://other.org/1'), p.read('b', `https://example.com/${'x'.repeat(5000)}`)], ['ask', 'ask', 'yes']);
  assert.deepEqual([p.act('b', `https://other.org/${'x'.repeat(5000)}`), p.act('b', 'http://10.0.0.1/')], ['ask', 'no']);
  // An address the isolated browser reports opens nothing on this computer.
  for (const url of ['http://localhost:3000/', 'http://127.0.0.1:3000/', 'about:blank', '']) p.allowSite('b', url);
  assert.equal(p.act('b', 'http://localhost:3000/'), 'ask');
  p.allowSite('b', 'https://www.third.net/x');
  assert.equal(p.read('b', 'https://third.net/'), 'yes');
  // Only what starts a server makes its address the chat's own.
  for (const [command, own] of [['npm run dev', true], ['cd app && PORT=1 ./bin/dev --watch', true], ['npm run dev > dev.log 2>&1 & sleep 2; cat dev.log', true], ['python3 -m http.server', true], ['cat README.md', false], ['cat ./README.md', false], ['grep -rn localhost docs/node.md', false], ['cat docs/go make next', false], ['head -5 bin/serve > npm', false], ['/usr/bin/cat README.md', false], [`grep -E '(npm|yarn) run' README.md`, false], ['grep "a; npm start" x', false], ['cat README.md | grep "it\'s; npm', false], ['echo $(cat x) ; npm run dev', false], ['npm run dev -- --host "0.0.0.0"', true], ['/usr/bin/python3 app.py', true], ['bin/dev', true], ['NODE_ENV=dev nohup node_modules/.bin/vite &', true], ['git log | head', false], ['', false]]) {
    const q = createBrowserPolicy();
    q.printed('a', 'http://localhost:8080', command);
    assert.equal(q.act('a', 'http://localhost:8080/'), own ? 'yes' : 'ask', command);
  }
  // Starting from a search page is no yes to the rest of that site.
  assert.equal(p.open('c', 'https://www.google.com/search?q=x'), 'yes');
  assert.deepEqual([p.read('c', 'https://www.google.com/search?q=x'), p.read('c', 'https://www.google.com/maps'), p.open('c', 'https://www.google.com/url?q=x')], ['yes', 'ask', 'ask']);
});

test('after a website was read, this computer\'s other addresses ask, and are not tried', () => {
  let mode = 'auto';
  const p = createBrowserPolicy({ mode: () => mode });
  p.printed('a', 'ready on http://localhost:5173/', 'npm run dev');
  assert.equal(p.tries('a', 'http://localhost:9000/api?go=1#x'), 'http://localhost:9000/');
  assert.equal(p.tries('a', 'http://localhost:5173/?token=1'), 'http://localhost:5173/?token=1');
  assert.deepEqual([p.readSite('a'), p.readSite('a')], [true, false]);
  p.printed('a', 'ready on http://localhost:7000/', 'npm run dev');
  assert.equal(p.act('a', 'http://localhost:7000/'), 'ask');
  assert.deepEqual([p.open('a', 'http://localhost:9000/'), p.open('a', 'http://localhost:5173/')], ['ask', 'yes']);
  assert.equal(p.tries('a', 'http://localhost:9000/api'), '');
  assert.equal(p.tries('a', 'http://localhost:5173/'), 'http://localhost:5173/');
  assert.equal(p.open('b', 'http://localhost:9000/'), 'yes');
  for (mode of ['ask', 'never']) assert.equal(p.tries('b', 'http://localhost:9000/'), '');
});

test('where an address leads by itself is covered only for a front page or an address written in full', () => {
  const p = createBrowserPolicy();
  p.said('a', 'open https://t.example/AbC and google');
  for (const [url, yes] of [['https://t.example/AbC', true], ['https://t.example/', true], ['https://google.com/', true], ['https://t.example/Ab', false], ['https://t.example/other', false], ['https://www.google.com/url?q=https://x.example/', false]]) assert.equal(p.follows('a', url), yes, url);
});

test('a page here that leads to another app here is read once the chat has read no website, or with a yes', () => {
  const p = createBrowserPolicy();
  assert.equal(p.readLocal('k', 'http://localhost:4000/'), 'yes');
  p.own('k', 'http://localhost:3000/');
  p.readSite('k');
  assert.equal(p.readLocal('k', 'http://localhost:3000/x'), 'yes');
  assert.equal(p.readLocal('k', 'http://localhost:4000/'), 'ask');
  p.allow('k', 'http://localhost:4000/');
  assert.equal(p.readLocal('k', 'http://localhost:4000/'), 'yes');
});

test('agreeing to websites in a chat that runs unasked is noted only once said', () => {
  const p = createBrowserPolicy();
  assert.equal(p.told('k'), false);
  p.tell('k');
  assert.deepEqual([p.told('k'), p.told('other')], [true, false]);
});
