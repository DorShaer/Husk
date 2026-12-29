'use strict';

// Newline-delimited JSON framing for a child process's stdio. Both the Agent
// Client Protocol (JSON-RPC 2.0) and claude's stream-json mode write one JSON
// document per line, so one framer serves both transports.
//
// createFramer(onMessage, onParseError) returns { push, flush }. push takes
// a chunk (Buffer or string) that may hold part of a line, several lines, or
// a line split across chunks. Each complete line is parsed and handed to
// onMessage. A line that is not JSON goes to onParseError with the raw text
// and never throws, since an agent's stray stderr-ish print must not take the
// chat down. flush parses whatever is left without a trailing newline (used
// at child exit).
const { StringDecoder } = require('node:string_decoder');

// A line longer than this is dropped whole, so one that never ends cannot
// grow without limit.
const MAX_LINE = 64 * 1024 * 1024;

function createFramer(onMessage, onParseError, { maxLine = MAX_LINE } = {}) {
  let buf = '';
  let skipping = false;
  // Bytes arrive cut anywhere, also inside one character.
  const decoder = new StringDecoder('utf8');
  const emit = typeof onMessage === 'function' ? onMessage : () => {};
  const fail = typeof onParseError === 'function' ? onParseError : () => {};

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (_) {
      fail(trimmed);
      return;
    }
    emit(msg);
  }

  function take(text) {
    // Only what just arrived can hold the next line end.
    let from = buf.length;
    buf += text;
    let nl;
    while ((nl = buf.indexOf('\n', from)) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      from = 0;
      if (skipping) skipping = false; else handleLine(line);
    }
    if (buf.length > maxLine) {
      if (!skipping) fail(`${buf.slice(0, 200)}... (a line over ${maxLine} characters, dropped)`);
      skipping = true;
      buf = '';
    }
  }

  function push(chunk) {
    take(typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk || ''));
  }

  function flush() {
    const rest = buf + decoder.end();
    buf = '';
    if (skipping) { skipping = false; return; }
    if (rest.trim()) handleLine(rest);
  }

  return { push, flush };
}

// encodeLine serializes one message as a newline-terminated JSON line.
function encodeLine(msg) {
  return JSON.stringify(msg) + '\n';
}

module.exports = { createFramer, encodeLine };
