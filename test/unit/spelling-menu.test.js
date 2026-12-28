'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spellingMenu } = require('../../src/lib/spelling-menu');

test('a misspelled word offers what it may have been and can be kept', () => {
  const did = [];
  const contents = { replaceMisspelling: (w) => did.push(['replace', w]), session: { addWordToSpellCheckerDictionary: (w) => did.push(['add', w]) } };
  const menu = spellingMenu({ isEditable: true, misspelledWord: 'helo', dictionarySuggestions: ['hello', 'help'] }, contents);
  assert.deepEqual(menu.map((m) => m.label || m.type), ['hello', 'help', 'separator', 'Add to dictionary']);
  menu[0].click(); menu[3].click();
  assert.deepEqual(did, [['replace', 'hello'], ['add', 'helo']]);
  assert.equal(spellingMenu({ isEditable: true, misspelledWord: 'xqz', dictionarySuggestions: [] }, contents)[0].enabled, false);
  assert.deepEqual(spellingMenu({ isEditable: true, misspelledWord: '' }, contents), []);
  assert.deepEqual(spellingMenu({ isEditable: false, misspelledWord: 'helo' }, contents), []);
});
