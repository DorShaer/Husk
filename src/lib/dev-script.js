'use strict';

const fs = require('fs');
const path = require('path');

const SCRIPTS = ['dev', 'start', 'serve'];
// Tools whose apps open their own window or device rather than a page.
const NOT_WEB = /\b(?:electron|electron-forge|electron-vite|tauri|nw|neutralino|react-native|expo)\b/;
const LOCKS = [['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn']];

function has(root, name) {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed names in a folder the caller has checked
  return fs.existsSync(path.join(root, name));
}

// How a project starts its own web server: { steps: [[tool, ...args]], label },
// or null when it has no script for it. Installs first when nothing is installed.
function devScript(root) {
  let pkg;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fixed name in a folder the caller has checked
  try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch (_) { return null; }
  const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {};
  const script = SCRIPTS.find((s) => typeof scripts[s] === 'string' && scripts[s].trim() && !NOT_WEB.test(scripts[s]));
  if (!script) return null;
  const lock = LOCKS.find(([file]) => has(root, file));
  const tool = lock ? lock[1] : 'npm';
  const needs = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0 && !has(root, 'node_modules');
  const steps = [...(needs ? [[tool, 'install']] : []), [tool, 'run', script]];
  return { steps, label: steps.map((s) => s.join(' ')).join(', then ') };
}

module.exports = { devScript };
