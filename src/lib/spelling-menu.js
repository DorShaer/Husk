'use strict';

// The menu for a misspelled word: what it may have been, and a way to keep it.
// Empty when the click was not on one.
function spellingMenu(params, contents) {
  const word = params && params.isEditable ? String(params.misspelledWord || '') : '';
  if (!word || !contents) return [];
  const words = (params.dictionarySuggestions || []).slice(0, 5);
  return [
    ...(words.length ? words.map((label) => ({ label, click: () => contents.replaceMisspelling(label) })) : [{ label: 'No suggestions', enabled: false }]),
    { type: 'separator' },
    { label: 'Add to dictionary', click: () => contents.session.addWordToSpellCheckerDictionary(word) },
  ];
}

module.exports = { spellingMenu };
