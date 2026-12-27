'use strict';

const fs = require('fs');
const path = require('path');
const { realPathInside } = require('./path-confine');

// What deleting one session removes from its CLI's own store, or null when the
// path is not a session of that CLI. roots maps a CLI name to its store.
function sessionTargets({ agent, file, id } = {}, roots) {
  const root = roots && Object.prototype.hasOwnProperty.call(roots, agent) ? roots[agent] : '';
  if (!root || typeof file !== 'string' || !file) return null;
  const abs = path.resolve(file);
  let st;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the type check ahead of the confinement check; no data is read
  try { st = fs.lstatSync(abs); } catch (_) { return null; }
  if (st.isSymbolicLink() || !realPathInside(abs, root)) return null;
  if (agent === 'copilot') {
    return st.isDirectory() && path.dirname(abs) === path.resolve(root) && path.basename(abs) === id ? [abs] : null;
  }
  if (!st.isFile() || !abs.endsWith('.jsonl')) return null;
  const out = [abs];
  if (agent === 'claude') {
    // Subagent logs and saved tool results sit in a folder named after the session.
    const side = abs.slice(0, -'.jsonl'.length);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a sibling of a path already confined to the store
    try { if (fs.lstatSync(side).isDirectory()) out.push(side); } catch (_) {}
  }
  return out;
}

module.exports = { sessionTargets };
