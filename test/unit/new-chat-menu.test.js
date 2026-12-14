'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { detectedAgents, splitConnected, newChatEntries } = require('../../src/lib/new-chat-menu');

const agents = [
  { command: 'claude', label: 'Claude Code', available: true },
  { command: 'copilot', label: 'GitHub Copilot CLI', available: false },
  { command: 'gemini', label: 'Gemini CLI', available: true },
  { command: 'aider', label: 'Aider', available: true },
];

test('one entry per detected CLI, then the terminal, each chat naming its folder', () => {
  const entries = newChatEntries({ agents, folder: '~/work/app' });
  assert.deepStrictEqual(entries.map((e) => e.label), ['New chat with Claude Code', 'New chat with Gemini CLI', 'New chat with Aider', 'Terminal']);
  assert.deepStrictEqual(entries.map((e) => e.command), ['claude', 'gemini', 'aider', '']);
  assert.deepStrictEqual(entries.map((e) => e.kind), ['chat', 'chat', 'chat', 'terminal']);
  assert.deepStrictEqual(entries.map((e) => e.sub), ['~/work/app', '~/work/app', '~/work/app', '']);
});

test('the CLI used last comes first and unused ones keep their order', () => {
  const order = detectedAgents(agents, { gemini: 200, aider: 100, copilot: 999 }).map((a) => a.command);
  assert.deepStrictEqual(order, ['gemini', 'aider', 'claude']);
});

test('a single detected CLI still names its vendor', () => {
  const entries = newChatEntries({ agents: agents.slice(0, 2), folder: '/w' });
  assert.deepStrictEqual(entries.map((e) => [e.label, e.command]), [['New chat with Claude Code', 'claude'], ['Terminal', '']]);
});

test('nothing detected still offers a plain new chat on the default CLI', () => {
  for (const list of [[], null, undefined]) {
    assert.deepStrictEqual(newChatEntries({ agents: list }).map((e) => [e.label, e.command, e.sub]), [['New chat', '', ''], ['Terminal', '', '']]);
  }
});

test('connected CLIs lead and the rest sit under More CLIs after the terminal', () => {
  const entries = newChatEntries({ agents, connected: ['aider'] });
  assert.deepStrictEqual(entries.map((e) => [e.command, e.group || 'main']), [['aider', 'main'], ['', 'main'], ['claude', 'more'], ['gemini', 'more']]);
});

test('an unset connected list keeps every detected CLI up front', () => {
  assert.deepStrictEqual(splitConnected([{ command: 'a' }], undefined), { main: [{ command: 'a' }], more: [] });
  assert.deepStrictEqual(splitConnected([{ command: 'a' }, { command: 'b' }], ['b']), { main: [{ command: 'b' }], more: [{ command: 'a' }] });
});

test('connected CLIs none of which are installed fall back to the plain new chat', () => {
  const entries = newChatEntries({ agents, connected: ['copilot'] });
  assert.deepStrictEqual(entries.map((e) => e.label), ['New chat', 'Terminal', 'New chat with Claude Code', 'New chat with Gemini CLI', 'New chat with Aider']);
});

test('a custom default command (claude-bright) is offered beside the detected CLIs', () => {
  const entries = newChatEntries({ agents, custom: 'claude-bright', folder: '/w' });
  assert.deepStrictEqual(entries.map((e) => e.command), ['claude-bright', 'claude', 'gemini', 'aider', '']);
  assert.equal(entries[0].label, 'New chat with claude-bright');
});

test('a custom command stays in the main list when only some CLIs are connected', () => {
  const entries = newChatEntries({ agents, connected: ['aider'], custom: 'claude-bright' });
  assert.deepStrictEqual(entries.map((e) => [e.command, e.group || 'main']), [['claude-bright', 'main'], ['aider', 'main'], ['', 'main'], ['claude', 'more'], ['gemini', 'more']]);
});

test('a custom command that matches a detected CLI is not listed twice', () => {
  const entries = newChatEntries({ agents, custom: 'claude' });
  assert.deepStrictEqual(entries.map((e) => e.command), ['claude', 'gemini', 'aider', '']);
  assert.deepStrictEqual(newChatEntries({ agents: [], custom: '' }).map((e) => e.label), ['New chat', 'Terminal']);
});
