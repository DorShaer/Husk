'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createChatImages } = require('../../src/lib/chat-images');

test('a kept picture is read back by its id, and the same one is held once', () => {
  const store = createChatImages();
  const id = store.keep({ mimeType: 'image/png', data: 'QUJD' });
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(store.get(id), 'data:image/png;base64,QUJD');
  assert.equal(store.keep({ mimeType: 'image/png', data: 'QUJD' }), id);
  assert.equal(store.get('nope'), null);
});

test('what is not a picture is refused, and the oldest goes when space runs out', () => {
  const store = createChatImages({ maxChars: 60 });
  assert.equal(store.keep({ mimeType: 'text/html', data: 'QUJD' }), null);
  assert.equal(store.keep({ mimeType: 'image/png', data: '' }), null);
  assert.equal(store.keep({ mimeType: 'image/png', data: 'A'.repeat(61) }), null);
  const [a, b, c] = ['AAAA', 'BBBB', 'CCCC'].map((data) => store.keep({ mimeType: 'image/png', data }));
  assert.equal(store.get(a), null);
  assert.ok(store.get(b) && store.get(c));
});
