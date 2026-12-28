'use strict';

const fs = require('fs');
const path = require('path');
const { stripAnsi } = require('./strip-ansi');

const TAIL_BYTES = 32 * 1024;

// The end of what a command in the background has printed, as plain lines. file is
// where its CLI says the output goes, read only when it is that job's own file.
function readJobOutput(file, id) {
  const none = { ok: false, error: 'Its output cannot be shown here.' };
  if (!file || !path.isAbsolute(file) || path.basename(file) !== `${id}.output` || path.basename(path.dirname(file)) !== 'tasks') return none;
  let fd = null;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- named by the CLI for this job and checked above
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the same file, to see that its name is no link
    const named = fs.lstatSync(file);
    if (!st.isFile() || !named.isFile() || named.dev !== st.dev || named.ino !== st.ino) return none;
    const start = Math.max(0, st.size - TAIL_BYTES);
    const bytes = Buffer.alloc(st.size - start);
    let text = bytes.toString('utf8', 0, fs.readSync(fd, bytes, 0, bytes.length, start));
    // A start inside the file lands inside a line, so that line is left out.
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return { ok: true, cut: start > 0, text: plain(text) };
  } catch (_) { return none; } finally { if (fd !== null) fs.closeSync(fd); }
}

// What a line shows after its colours and its own rewrites.
function plain(text) {
  return stripAnsi(text).split('\n').map((raw) => {
    const line = raw.replace(/\r+$/, '');
    // eslint-disable-next-line no-control-regex
    return line.slice(line.lastIndexOf('\r') + 1).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  }).join('\n').trimEnd();
}

module.exports = { readJobOutput, TAIL_BYTES };
