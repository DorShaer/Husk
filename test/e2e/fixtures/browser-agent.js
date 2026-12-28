'use strict';

const { expect } = require('@playwright/test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// The agent's side of the browser: the tool server Husk hands a chat's CLI, started
// the way the CLI starts it and spoken to over its stdio.
async function browserAgent(homeDir) {
  const started = () => fs.readFileSync(path.join(homeDir, 'capture.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv).filter((a) => a && a.includes('--mcp-config')).pop();
  await expect.poll(() => { try { return !!started(); } catch (_) { return false; } }, { timeout: 15000 }).toBe(true);
  const argv = started();
  const file = argv[argv.indexOf('--mcp-config') + 1];
  expect(fs.statSync(file).mode & 0o077).toBe(0);
  const [name, cfg] = Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers)[0];
  expect(name).toBe('husk_browser');
  const child = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env } });
  const waiting = new Map();
  const told = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (m.id === undefined) told.push(m.method); else waiting.get(m.id)(m);
    }
  });
  let id = 0;
  const ask = (method, params) => new Promise((resolve) => { waiting.set(++id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const start = await ask('initialize', { protocolVersion: '2025-06-18' });
  expect(start.result.instructions).toContain('Call open');
  const use = async (tool, args) => {
    const { result } = await ask('tools/call', { name: tool, arguments: args });
    return { error: !!result.isError, text: result.content.filter((c) => c.type === 'text').map((c) => c.text).join(), images: result.content.filter((c) => c.type === 'image') };
  };
  return { ask, use, told, config: { file, ...cfg }, end: () => child.kill() };
}

// The number an element carries in what a look returned.
const numberOf = (text, label) => Number((new RegExp(`(\\d+)\\. \\w+(?:\\[[\\w-]+\\])? "${label}"`).exec(text) || [])[1]);

module.exports = { browserAgent, numberOf };
