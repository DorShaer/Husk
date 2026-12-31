'use strict';

// What a command line is for, when it plainly says so: 'test', 'install', 'git', or ''.
// Only the start of each command in it counts. Words in quotes, and a script passed
// inline, are what a command is given, not what it is. Pure: no DOM. Loaded by the
// renderer as a classic script, ahead of chat-events.js.
(() => {
// What may stand before a command without changing what it is.
const BEFORE = /^(?:[({!]|do|then|else|if|while|until|time|sudo|command|exec|nohup|rtk|env|npx|bunx|xvfb-run|timeout \S+|cd \S+$|[A-Za-z_]\w*=\S*)(?: +|$)/;
// Read without the options, and without the folder the program is in.
const TEST = [
  /^(?:npm|pnpm|yarn|bun|deno)(?: run)? (?:test|t|e2e|spec)(?:$|[ :])/, /^(?:go|cargo|dotnet|swift|mix|flutter) test\b/, /^(?:crystal|rake|make) (?:spec|test|check)\b/,
  /^(?:vitest|jest|mocha|ava|pytest|tox|rspec|phpunit|ctest)(?:$| )/, /^(?:playwright test|cypress run)\b/, /^python3? (?:pytest|unittest)\b/,
  /^(?:mvn|mvnw|gradle|gradlew) .*\b(?:test|verify|check)\b/,
];
const INSTALL = [
  /^(?:npm|pnpm|bun|yarn) (?:install|i|ci|add)(?:$| )/, /^(?:pip|pip3|uv pip|python3? pip|brew|apt|apt-get|dnf|gem|bundle|composer|poetry|shards|pipx) (?:install|add|require)(?:$| )/,
  /^(?:cargo|uv|go) (?:add|get|install|sync)(?:$| )/,
];
// A script of the project's own, by a name that says it runs tests.
const RUNNER = /^(?:node|bun|bash|sh|zsh|ruby|python3?)$/;
const SCRIPT = /\.(?:js|cjs|mjs|ts|cts|mts|jsx|tsx|py|rb|sh)$/;
const TEST_NAME = /^(?:run[-_](?:unit|e2e|tests?|specs?)\b|(?:unit|e2e|specs?)\.|tests?[-_.])|[-_.](?:test|spec)\.\w+$/;
function runsTests(cmd, bare) {
  if (TEST.some((re) => re.test(bare)) || /^node .*--test\b/.test(cmd)) return true;
  const words = bare.split(' ');
  const file = (RUNNER.test(words[0]) ? words[1] : words[0]) || '';
  return SCRIPT.test(file) && TEST_NAME.test(file.split('/').pop());
}

function withoutInline(text) {
  const kept = [];
  let until = '';
  for (const line of text.split('\n')) {
    if (until) { if (line.trim() === until) until = ''; continue; }
    kept.push(line);
    const m = /(?:^|[^<])<<-? ?["']?(\w+)/.exec(line);
    if (m) until = m[1];
  }
  return kept.join('\n');
}

function commandKind(command) {
  const plain = withoutInline(String(command || '').slice(0, 20000)).replace(/\\\n/g, ' ').replace(/'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, 'x');
  const found = new Set();
  for (const part of plain.split(/[;&|\n]+/)) {
    let cmd = part.trim().replace(/\s+/g, ' ');
    for (let next = cmd.replace(BEFORE, ''); next !== cmd; next = cmd.replace(BEFORE, '')) cmd = next;
    const bare = cmd.replace(/ -\S+/g, '').replace(/^\S*\//, '');
    if (runsTests(cmd, bare)) found.add('test');
    else if (INSTALL.some((re) => re.test(bare))) found.add('install');
    else if (/^(?:git|gh) /.test(cmd)) found.add('git');
  }
  return ['test', 'install', 'git'].find((kind) => found.has(kind)) || '';
}

(function publish(exports) {
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
  if (typeof window !== 'undefined') window.HuskCommandKind = exports;
})({ commandKind });
})();
