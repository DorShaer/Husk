'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// The containers websites open in, on this computer. Each is made from an image
// built here out of Debian's own packages, has no network, no files of the user's
// and no rights, and is gone once its browser is closed. The browser runs each page
// in a sandbox of its own inside it, where docker allows that.

const LABEL = 'husk-browser';
const RELAY = fs.readFileSync(path.join(__dirname, 'browser-relay.pl'));
const DOCKERFILE = `FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-liberation && rm -rf /var/lib/apt/lists/* && useradd -m -u 10001 husk
RUN echo ${RELAY.toString('base64')} | base64 -d > /usr/local/lib/husk-relay.pl
USER husk
`;
const IMAGE = `${LABEL}:${crypto.createHash('sha256').update(DOCKERFILE).digest('hex').slice(0, 12)}`;
const CALLS = fs.readFileSync(path.join(__dirname, 'browser-seccomp.json'), 'utf8');
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone; // sites tell the user's own time
const STALE_MS = 14 * 24 * 60 * 60 * 1000;
const ASK_MS = 15000;
const BUILD_MS = 30 * 60 * 1000;

const SAYS = {
  missing: 'Docker is not installed on this computer.',
  stopped: 'Docker is installed but not running.',
  denied: 'This account may not use Docker yet.',
  windows: 'Docker is set to Windows containers. Switch it to Linux containers.',
  build: 'The browser could not be downloaded. Check the connection and the free disk space, then try again.',
};
const fail = (code) => Object.assign(new Error(SAYS[code]), { code });

// env() gives the environment docker is found and run with; owner() this install's own
// name; keep(name, text) writes a file for docker to read and gives its path.
function createDockerBrowser({ keep, env = () => process.env, owner = () => '', start = spawn, now = Date.now }) {
  function docker(args, { input = '', ms = ASK_MS } = {}) {
    return new Promise((resolve) => {
      let out = '';
      let err = '';
      let child;
      const done = (code) => { clearTimeout(timer); resolve({ code, out: out.trim(), err }); };
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} done('late'); }, ms);
      try { child = start('docker', args, { env: env(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); } catch (_) { done('ENOENT'); return; }
      child.stdout.on('data', (d) => { out = (out + d).slice(-20000); });
      child.stderr.on('data', (d) => { err = (err + d).slice(-20000); });
      child.on('error', (e) => done(e.code || 'ENOENT'));
      child.on('close', done);
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  const build = (fresh) => docker(['build', '--pull', ...(fresh ? ['--no-cache'] : []), '--label', LABEL, '--tag', IMAGE, '-'], { input: DOCKERFILE, ms: BUILD_MS });
  const newName = () => `${LABEL}-${crypto.randomBytes(8).toString('hex')}`;
  const container = (name, calls, command) => ['run', '--rm', '--interactive', '--init', '--pull', 'never', '--name', name, '--label', `${LABEL}=${owner()}`, '--network', 'none', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', ...(calls ? ['--security-opt', `seccomp=${keep('seccomp.json', CALLS)}`] : []), '--pids-limit', '2048', '--memory', '3g', '--cpus', '2', '--log-driver', 'none', '--env', 'HOME=/tmp', '--env', `TZ=${ZONE}`, IMAGE, ...command];
  let sandbox; // whether the browser can make one of its own, once tried
  let building = null;
  let renewed = false;
  let swept = false;

  return {
    // '' when a website can open, else what is needed first: 'missing', 'stopped',
    // 'denied', 'windows' or 'image'.
    async needs() {
      const server = await docker(['version', '--format', '{{.Server.Os}}']);
      if (server.code === 'ENOENT') return 'missing';
      if (server.code !== 0) return /permission denied/i.test(server.err) ? 'denied' : 'stopped';
      if (server.out === 'windows') return 'windows';
      if (!swept) {
        swept = true;
        // What a crash left behind.
        const left = await docker(['ps', '-aq', '--filter', `label=${LABEL}=${owner()}`]);
        if (left.code === 0 && left.out) await docker(['rm', '-f', ...left.out.split(/\s+/)]);
      }
      const image = await docker(['image', 'inspect', '--format', '{{.Created}}', IMAGE]);
      if (image.code !== 0) return 'image';
      if (!sandbox) sandbox = (await docker(container(newName(), true, ['unshare', '--user', '--map-root-user', '--pid', '--net', '--fork', 'chroot', '/', 'true']))).code === 0;
      // A browser ages quickly, so its image is made anew now and then, behind the scenes.
      if (!renewed && !building && now() - Date.parse(image.out) > STALE_MS) {
        renewed = true;
        building = build(true).then(() => docker(['image', 'prune', '-f', '--filter', `label=${LABEL}`])).finally(() => { building = null; });
      }
      return '';
    },
    // Builds the image, once for everyone who asks meanwhile.
    async prepare() {
      if (!building) building = build(false).finally(() => { building = null; });
      const built = await building;
      if (built && built.code !== 0) throw fail('build');
    },
    async remove() { await docker(['image', 'rm', '-f', IMAGE], { ms: 60000 }); },
    // A new container's name, and the command that runs a browser in it.
    make(browser) {
      const name = newName();
      return { name, exe: 'docker', env: env(), args: container(name, sandbox, ['perl', '/usr/local/lib/husk-relay.pl', 'chromium', ...(sandbox ? [] : ['--no-sandbox']), ...browser]) };
    },
    // Whether the container is the only sandbox a page is in.
    alone: () => sandbox === false,
    async kill(name) { await docker(['rm', '-f', name]); },
  };
}

module.exports = { createDockerBrowser, SAYS, IMAGE, DOCKERFILE };
