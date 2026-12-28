'use strict';

const path = require('path');

const set = (list) => new Set(list.split(' ').map((ext) => '.' + ext));
// Types every desktop shows in a viewer, a browser or an office app.
const DOCUMENTS = set('txt md markdown rst log csv tsv json jsonc yml yaml toml xml css html htm pdf rtf docx xlsx pptx odt ods odp png jpg jpeg gif webp svg bmp ico mp3 wav ogg mp4 webm mov');
// Source files. Windows can run some of these by association, so they open elsewhere only.
const SOURCE = set('js mjs cjs jsx ts tsx vue svelte py rb go rs java kt swift c h cc cpp hpp cs php lua sql scss sass less diff patch ini conf cfg');

// True when opening the file shows it. Any other type is unknown and may start something.
function opensAsDocument(file, stat, platform = process.platform) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (platform === 'win32') return DOCUMENTS.has(ext);
  return (DOCUMENTS.has(ext) || SOURCE.has(ext)) && !(stat && stat.mode & 0o111);
}

const PICTURES = new Map([['.png', 'png'], ['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.gif', 'gif'], ['.webp', 'webp']]);

// True when the file's name says the same picture format as its content.
function namedAsPicture(file, format) {
  return !!format && PICTURES.get(path.extname(String(file || '')).toLowerCase()) === format;
}

module.exports = { opensAsDocument, namedAsPicture };
