'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { commandKind } = require('../../src/lib/command-kind');
const { callDoing } = require('../../src/lib/chat-events');

test('a command that runs tests, installs or uses git is told by what it starts with', () => {
  const says = {
    test: ['npm test', 'npm run test:unit', 'cd /a/b && bun test src', 'CI=1 npx playwright test -g "x"', 'timeout 500 node scripts/run-e2e.js a.config.js 2>&1 | tail -5', './node_modules/.bin/vitest run', 'go test ./...', 'crystal spec', 'python3 -m pytest', 'node --test a.js', './gradlew test',
      "python3 - <<'E'\nprint('git push')\nE\nnode scripts/run-unit.js", 'npm ci && npm test && git push', 'for i in 1 2; do npm test; done'],
    install: ['npm install', 'npm i left-pad', 'pnpm add -D x', 'bun install', 'sudo apt-get -y install jq', 'pip install -r a.txt', 'brew install gh', 'git pull && npm ci'],
    git: ['git status', 'cd x && git commit -m "run npm test"', 'git -C /a push', 'gh pr view 3', 'git log | head'],
    '': ['ls', 'echo npm test', 'echo "npm test"', 'sleep 5', "cat > a.sh <<'EOF'\nnpm test\ngit push\nEOF", 'cat test/unit/a.test.js', 'node scripts/unit-convert.js', 'node build.js', 'npm run build', '# npm test', 'rm -rf test', 'bash -c "npm test"', '', undefined],
  };
  for (const [kind, list] of Object.entries(says)) for (const c of list) assert.equal(commandKind(c), kind, String(c));
});

test('each of them has its own word and mark, and a search in git is still a search', () => {
  const of = (command) => { const d = callDoing({ title: 'Bash', toolKind: 'execute', input: { command } }); return `${d.word}, ${d.mark}`; };
  assert.deepEqual(['npm test', 'npm ci', 'git push', 'git grep x', 'ls'].map(of), ['Running tests, test', 'Installing packages, install', 'Using git, git', 'Searching, search', 'Running, run']);
});
