<div align="center">

<img src="src/renderer/assets/husk-logo.png" alt="Husk" width="180" />

# 
[![Typing SVG](https://readme-typing-svg.demolab.com?font=Cause&weight=900&size=30&pause=1000&color=F74A1D&width=435&lines=CLI+Agents.+But+for+everyone)](https://git.io/typing-svg)

[![Latest release](https://img.shields.io/github/v/release/DorShaer/Husk?color=F74A1D&label=release&sort=semver)](https://github.com/DorShaer/Husk/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/DorShaer/Husk/total?color=F74A1D&label=downloads)](https://github.com/DorShaer/Husk/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/DorShaer/Husk/ci.yml?branch=main&label=CI)](https://github.com/DorShaer/Husk/actions/workflows/ci.yml)
[![apt install husk](https://img.shields.io/badge/apt-install%20husk-A81D33?logo=debian&logoColor=white)](https://dorshaer.github.io/Husk/)
[![Platforms](https://img.shields.io/badge/platform-linux%20%7C%20macOS%20%7C%20windows-informational)](https://github.com/DorShaer/Husk/releases/latest)
[![License: Elastic 2.0](https://img.shields.io/badge/license-Elastic%202.0-blue)](LICENSE)
[![Stars](https://img.shields.io/github/stars/DorShaer/Husk?style=flat&color=F74A1D)](https://github.com/DorShaer/Husk/stargazers)

Husk wraps `claude`, `copilot`, `codex`, `aider`, `gemini`, `kiro`, or any other terminal-based AI agent in a clean desktop window. Agents that speak a machine protocol run as a native chat: streamed markdown, tool calls you can open, diffs, permission cards, a model picker, image paste and a browser you share with the agent. The rest run in a real PTY. Sessions, a Terminal page, drag-drop file context, voice output and a one-glance dashboard come with it. Clone, install, run.


https://github.com/user-attachments/assets/83dcddc4-27eb-4c3c-b36c-388214416d6f

<br />

</div>

---

## Why Husk

CLI agents are powerful and free. But they live in a black-on-black terminal that newcomers find intimidating, lose track of work in, and never discover the features of. Husk keeps the agent exactly as it is and adds the surface that makes it usable: a real chat window, every past session one click away, file and image drops, a status panel, a skills view, voice readback, and an installer that takes care of itself. If you can already use the terminal, Husk does not get in your way. If you cannot, Husk makes the same agent approachable.

<div align="center">

<img src="docs/images/husk-chat.png" alt="A Husk chat with its named steps, the Sessions list, and the side panel with usage, branch, and toolkit" width="900" />
<br /><sub><i>Follow each step an agent takes, with your limits, your branch, and the tools it can use beside the conversation.</i></sub>

<br /><br />

<img src="docs/images/husk-browser.png" alt="The agent using a page in the browser panel, with its named cursor and a bar that says what it does" width="900" />
<br /><sub><i>See the app an agent is building, or a website, beside the chat. Point at anything on the page and say what should change.</i></sub>

<br /><br />

<img src="docs/images/husk-changes.png" alt="A chat showing files changed in a turn beside a line diff, without Git initialized" width="900" />
<br /><sub><i>Review files added, edited, or deleted during a turn, with diffs even in a folder without Git. Initialize a local repository from Changes when you want history.</i></sub>

<br /><br />

<img src="docs/images/husk-brain.png" alt="Brain page with saved memories and the connections between them" width="900" />
<br /><sub><i>Save notes, teach Husk from text files, or let it keep a short record after a chat. Before your next message it brings back only the memories that fit, and the Synapses view shows how they connect.</i></sub>

<br /><br />

<img src="docs/images/husk-agents.png" alt="Agents page" width="450" />
<img src="docs/images/husk-workflows.png" alt="Workflows hub" width="450" />
<br /><sub><i>Curate the agent personas active for the next session. Start a multi-step automation from a ready-made topology, or build your own in the graph editor.</i></sub>

<br /><br />

<img src="docs/images/husk-agent-map.png" alt="A live map of background agents, their states, recent tool calls, and a waiting request" width="900" />
<br /><sub><i>Follow the agents a chat starts, inspect their recent activity, and answer the one that needs you without leaving the map.</i></sub>

<br /><br />

<img src="docs/images/husk-workflow-run.png" alt="A workflow on the graph" width="900" />
<br /><sub><i>Lay a workflow out on the graph, then run it and watch it play out: each step lights up as it runs, the edge fires to the next, and every node keeps its own terminal.</i></sub>

<br /><br />

<img src="docs/images/husk-projects.png" alt="Pin a project folder" width="450" />
<img src="docs/images/husk-prompts.png" alt="Prompts library" width="450" />
<br /><sub><i>Pin folders as Projects so the agent always starts in the right cwd. Save reusable prompts and fire them with one click.</i></sub>

<br /><br />

<img src="docs/images/husk-skills.png" alt="Skills page" width="450" />
<img src="docs/images/husk-mcp.png" alt="MCP servers page" width="450" />
<br /><sub><i>Browse skills by source, switch them on per skill or a whole folder at once, and see what was added recently. MCP servers with live connection state and a curated catalog.</i></sub>

<br /><br />

<img src="docs/images/husk-mcp-install.png" alt="Install a custom MCP server" width="600" />
<br /><sub><i>Install any MCP server: pick stdio or HTTP/SSE, fill the form, or paste the canonical JSON shape and Husk fills it for you.</i></sub>

</div>

## Install

**One line, any OS.** Checksums verified, no `git clone`, no Node.

```bash
# Linux and macOS
curl -fsSL https://dorshaer.github.io/Husk/install.sh | bash
```

```powershell
# Windows
irm https://dorshaer.github.io/Husk/install.ps1 | iex
```

On Debian/Ubuntu it wires up the signed apt repo and installs Husk, so `apt upgrade` keeps it current. On Fedora it installs the `.rpm`, on other Linux the AppImage, on macOS the `.dmg`, on Windows the installer.

Full per-platform install page: **[dorshaer.github.io/Husk](https://dorshaer.github.io/Husk/)**.

### Linux

```bash
# Debian / Ubuntu: add the signed apt repo once, then `apt upgrade` keeps Husk current
curl -fsSL https://dorshaer.github.io/Husk/husk.gpg | sudo tee /usr/share/keyrings/husk.gpg > /dev/null
echo "deb [signed-by=/usr/share/keyrings/husk.gpg] https://dorshaer.github.io/Husk/apt stable main" | sudo tee /etc/apt/sources.list.d/husk.list
sudo apt update && sudo apt install husk

# Or install a downloaded .deb by hand
sudo dpkg -i husk-v*-linux-amd64.deb || sudo apt -f install

# Fedora / RHEL: install a downloaded RPM with DNF
sudo dnf install ./husk-v*-linux-x86_64.rpm

# Or run the portable AppImage (no root; needs libfuse2)
chmod +x husk-v*-linux-x86_64.AppImage && ./husk-v*-linux-x86_64.AppImage

# Or build from source
git clone https://github.com/DorShaer/Husk.git && cd Husk && ./installer/install.sh
```

Only x86_64 Linux builds are published today. There is no arm64 Linux build yet, and the binaries are glibc-linked, so musl distros (Alpine) are not supported.

### macOS

```bash
# One line (Apple Silicon or Intel, auto-detected)
curl -fsSL https://dorshaer.github.io/Husk/install.sh | bash

# Or download the .dmg from the releases page and drag Husk to Applications.
# Husk is not code-signed yet, so clear the quarantine flag on first launch:
xattr -dr com.apple.quarantine /Applications/Husk.app
```

### Windows

```powershell
# One line: downloads the installer, verifies its checksum, runs it
irm https://dorshaer.github.io/Husk/install.ps1 | iex
```

Or download `husk-v<version>-win-x64.exe` from the [latest release](https://github.com/DorShaer/Husk/releases/latest) and run it. The build is not code-signed yet, so SmartScreen shows a warning; choose **More info > Run anyway**.

## Download

Prefer to grab an installer by hand? Pull the latest for your OS from the [releases page](https://github.com/DorShaer/Husk/releases):

| OS | Download |
|----|----------|
| Linux | `husk-v<version>-linux-x86_64.AppImage` (double-click), `-amd64.deb`, or `-x86_64.rpm` |
| macOS | `husk-v<version>-mac-arm64.dmg` (Apple Silicon) or `husk-v<version>-mac-x64.dmg` (Intel); drag to Applications |
| Windows | `husk-v<version>-win-x64.exe` (NSIS installer) |

No Node, no npm, no `git clone`. Husk bundles its own Electron runtime.

> **macOS first launch (unsigned builds).** The .dmg ships unsigned today. Drag Husk to Applications, try to open it, click **Cancel** on the Gatekeeper prompt, then open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway**. A second prompt confirms and Husk launches normally from then on. Faster path if you live in the terminal: `xattr -dr com.apple.quarantine /Applications/Husk.app`. Apple Developer ID signing is on the roadmap.

### Verifying your download

Every release ships a `SHA256SUMS` file plus Sigstore build-provenance attestations bound to the workflow run that produced the artifacts.

```bash
# Checksum the file you downloaded
sha256sum -c SHA256SUMS

# Verify provenance (requires gh CLI 2.49+)
gh attestation verify husk-v<version>-mac-arm64.dmg --repo DorShaer/Husk
```

## Install from source

For contributors and tinkerers:

```bash
git clone https://github.com/DorShaer/Husk.git husk
cd husk
./installer/install.sh
```

`install.sh` runs `npm install`, rebuilds `node-pty` for Electron's Node ABI, registers Husk with your OS (`.desktop` on Linux, `.app` bundle in `~/Applications` on macOS).

For pure dev mode without system registration:

```bash
./scripts/run.sh
```

The full walkthrough (prerequisites, building your own `.deb`/`.dmg`/`.exe`, troubleshooting) is in [docs/build-from-source.md](docs/build-from-source.md).

## Uninstall

```bash
./installer/uninstall.sh               # remove launcher and icon; asks whether to keep your data (Enter keeps it)
./installer/uninstall.sh --keep-data   # preserve config and Piper voices, without asking
./installer/uninstall.sh --remove-data # delete them too, without asking
```

The source checkout and `node_modules/` are protected; if the checkout is inside
a cleanup path such as `~/.local/share/husk`, the uninstaller skips that path.

## Usage

1. Launch Husk from your applications menu, or run `husk` from a terminal after installing.
2. On first run, connect your CLIs and choose your workspace and appearance. Preferences > Workspace contains the default chat CLI and startup options. Voice & recaps contains the assistant name.
3. Start chatting. Agents with a machine protocol (Claude over stream-json; Copilot, Gemini and Kiro over the Agent Client Protocol; Codex over its app-server) open as a **native chat**. Aider opens in the agent's own terminal, a real PTY where slash commands, stdin and ctrl-c all work. You can pin every agent to the terminal view in Preferences (Chat view).
   - **The thread.** Replies stream as markdown. A thought folds under `Thinking`. Each tool call is one line you can open into its input, output and diff (Formatted or Raw). A permission request becomes a card with the agent's own choices. A live row at the foot of the thread says when the agent is thinking or running a tool. When a turn changes files, open the Changes canvas to inspect the working-tree diff, pull request and checks beside the conversation.
   - **Sessions.** The column beside the thread lists every past session, grouped by folder, project and day, with its live state. Click one to reopen it with its history. A cold start reopens your newest session. Change this in Preferences > Workspace > Reopen the most recent conversation. Chat tabs survive a reload.
   - **The composer.** `/` lists every command the agent offers; scroll, or keep typing to narrow. `@` completes a file path. Up and Down recall earlier prompts. Alt+Backspace and Alt+Delete remove a word. Paste or drop an image and it goes with your next message.
   - **While it works.** Enter queues your next message and sends it when the agent is free. Up on an empty field takes the last queued message back, to edit or to delete. **Edit and resend** under a reply rewrites that prompt and replaces everything after it.
   - **What still runs.** A line above the message box names the agents and commands a chat keeps running after its reply. Open it to follow, read or stop each one.
   - **Usage limits.** A message sent while a plan limit is reached waits, and goes out when the limit resets.
   - **Models.** The model chip in the composer, or `/model`, lists the models your CLI itself offers and switches in place, without restarting the session. Type any other id the CLI accepts. The effort chip appears for models that take one.
   - **Help.** The help button and native Help menu open the bundled documentation, keyboard shortcuts and troubleshooting guide, even offline. They also link to the repository and prefilled bug reports or feature requests.
4. Drag files onto the window to share them with the agent, or use **Attach** in the composer.
5. Switch pages with the rail or `Alt+1..7`. Open the command palette with `Cmd/Ctrl+Shift+K`. Outside terminals, `Cmd/Ctrl+K` also works.
6. If a chat starts agents that keep working on their own, the topbar says how many are running and how many are waiting on you. Click it or press `Alt+A` to pick one and continue its conversation.

### Pages

- **Chat**: the conversation as a native thread, with a Sessions column beside it (or the CLI's own terminal when Preferences says so, or the CLI has no chat protocol). Open the Changes canvas to inspect the working-tree diff, the branch's pull request, and its checks beside the conversation. Drag-drop files and images; the status panel folds out on the right with your plan limits, the branch and its commits, what needs attention, and the skills, MCP servers, hooks, and agents in reach. Drag the edges of the navigation sidebar, Sessions column, and status panel to resize them; widths are remembered, and double-click resets them. Split the view to run two chats side by side (`Ctrl+\`). Chat actions copies the chat ID or resume command. Move discussion can also continue in a specific destination chat ID. The New menu lists installed CLIs; the composer's CLI and folder chips switch the conversation context, with an option to carry its history into the new session. The model picker follows the selected CLI, and switching CLIs asks you to pick a model for the new chat. When context runs low, Husk offers compaction where supported or a fresh conversation with the same CLI.
- **Browser**: a panel beside the chat that you and the agent share. Apps on this computer open directly; websites open in a Docker container without your files or your network. Point at an element, box an area or draw, and send it with a note. Preferences > Browser decides whether agents may open pages. See [the browser guide](docs/browser.md).
- **Terminal**: a real shell in your project, in tabs, pinned in the rail above the tool selector.
- **Brain**: what Husk remembers. Save notes, teach it from text files, or let it capture a short record after a chat; the memories that fit are recalled into your next message. Mark a note as a rule to send it with unrelated chat prompts too. Rules default to global scope, can be limited to a workspace, and are included when a terminal session starts. The Rules tab shows disabled rules and rules held back by the prompt budget. Every memory can be pinned, edited, or removed, and the Synapses view shows how they connect.
- **Agents**: pick which agent personas activate for the next session. Multiple can be active at once; import from any local CLI's agent dir, or install an agent pack from a local repo folder or a repo URL (e.g. `https://github.com/dev/agent-repo`). The live Agents map follows the background agents a chat starts, their recent tool calls, and any request waiting for you.
- **Workflows**: a visual graph editor for chained steps with conditional branching and AI-decided routing.
- **Projects**: switch the agent cwd between known project directories (so Claude's "remember this folder" trust prompts work).
- **Autopilot**: hand the agent a goal and walk away. Solo runs one agent; Team splits the goal across collaborating parallel runs. Each run executes in its own git worktree with a dedicated PTY, an independent time/token/dollar budget, a hash-chained audit log, and an optional pre-run snapshot for one-click revert. A swarm bar shows every active run.
  Models lets you assign a CLI and model independently to Simple tasks, Complex tasks, Planner, and Integrator, or choose Auto by Husk for a job. Review a saved run and its changes before applying or discarding it. A job can override the worker vendor/model without changing planner or integrator settings. Routing is captured when work starts so later settings changes do not redirect queued jobs. See [multi-vendor routing](docs/multi-vendor-routing.md).
- **Prompts**: local-only prompt library; one click sends a saved prompt into the agent.
- **Skills**: install and manage Agent Skills in the shared `~/.agents/skills/` library. Husk exposes them through each agent's native skill location, so one skill can be used across agents.
- **MCP**: install / toggle / health-check Model Context Protocol servers. Clone one to start a variant from its settings.
- **Plugins**: browse and manage Husk plugins.
- **Source**: read the working-tree diff, stage a file or an individual change, and commit, on the branch you are on.
- **Files**: drag-drop file context, with a tree view of your working directory.
- **Schedule**: run a workflow on a recurrence, every so often, daily, or on a chosen weekday.
- **Artifacts**: a ledger of every workflow and autopilot run with its outcome, time, tokens and cost, and the per step detail.
- **GitHub**: the open pull requests and issues for the current project, with their checks, labels and review state, filtered as you type.
- **Sessions**: resume any prior agent session from its JSONL log. Group the roster into folders you name. Agents a chat started are grouped under that chat rather than listed beside it.

A command palette (`Cmd/Ctrl+Shift+K`, or `Cmd/Ctrl+K` outside terminals) searches chats, projects, workflows, agents, prompts and skills from anywhere. Preferences is its own page, opened from the rail, grouping settings into Workspace, Appearance, Browser, Voice & recaps, Usage & limits, Connections, and About & help (the About group reports the version and checks for updates).

## Architecture

```
husk/
├── src/                       Application source
│   ├── main.js                Electron main process: IPC, agent control
│   ├── preload.js             contextBridge window.husk surface
│   ├── lib/                   Pure helpers (unit-tested)
│   │   ├── shell-quote.js     POSIX argv serializer
│   │   ├── path-confine.js    resolveInside / isInside under a root
│   │   ├── pty-spawn.js       Per-platform pty.spawn argv assembly
│   │   ├── user-path.js       Inherit shell PATH on GUI launch
│   │   ├── agent-md.js        Agent markdown frontmatter parser
│   │   ├── workflow-graph.js  Sanitize, migrate, traverse, route
│   │   ├── chat-runtime.js    Chat view: one headless agent per tab (ACP, stream-json, or Codex app-server)
│   │   ├── chat-events.js     Both wires normalized into one event model + thread reducer
│   │   ├── mcp/               Per-agent MCP adapters
│   │   ├── autonomy/          Autopilot budget, audit log, snapshot, supervisor
│   │   └── ...                ~40 modules total; see docs/architecture.md
│   └── renderer/              UI (single-page Electron view)
│       ├── index.html
│       ├── app.js
│       ├── chat-canvas.js     Changes, browser, pull request, and checks beside a chat
│       ├── styles.css
│       ├── assets/
│       └── vendor/            Bundled xterm.js + addons
├── test/                      Unit tests (node:test) + Electron smoke
│   ├── unit/                  node:test unit suite (500+ tests)
│   └── e2e/                   Playwright smoke (real Electron boot)
├── installer/                  source installers, packaging assets, landing page
├── package.json
├── README.md
└── LICENSE
```

```
+--------------------+       IPC       +-----------------------+
|   Electron main    |  <----------->  |       Renderer        |
|   src/main.js      |                 |    src/renderer/      |
|                    |                 |                       |
|  - node-pty        |   PTY stream    |  - chat surface       |
|  - headless chat   |   chat events   |    (native thread or  |
|    agents (ACP /   |  ------------>  |    agent terminal)    |
|    Codex / stream) |                 |  - agents + workflows |
|  - per-platform    |                 |                       |
|    spawn (see lib) |                 |  - skills + prompts   |
|  - all IPC handlers|                 |  - sessions + files   |
|  - shell PATH      |                 |  - MCP + preferences  |
|    augmentation    |                 |  - status panel       |
+--------------------+                 +-----------------------+
         |                                        |
         v                                        v
   ~/.agents/*, ~/.claude/*,               contextBridge
   ~/.kiro/*, ~/.config/husk/*              window.husk API
   (agent skills and user state)            (src/preload.js)
```

- `src/main.js` is the Electron main process. It assembles the PTY spawn per platform (see `src/lib/pty-spawn.js`): direct `pty.spawn(exe, argv)` on macOS, `/usr/bin/script -q -c <argv>` on Linux so `claude --resume` gets its TIOCSCTTY setup, and PATH+PATHEXT resolution before `pty.spawn` on Windows. It also runs the Chat view's headless agents (Agent Client Protocol, Codex app-server, or Claude stream-json, one child per tab) and exposes IPC handlers for chat, shared skills, sessions, voice, MCP servers, file drops, workflows, agents, projects, and live stats.
- `src/lib/` holds the pure helpers: shell-quote, path-confine, pty-spawn, user-path, agent-md, workflow-graph, the `mcp/` per-agent adapters, the `autonomy/` Autopilot safety modules, and about twenty more (see `docs/architecture.md`). Each is small, with no Electron / fs / spawn coupling, and unit-tested. New IPC handler logic should land here.
- `src/preload.js` exposes a narrow `window.husk` API to the renderer through `contextBridge`. The renderer never gets Node access.
- `src/renderer/` is the renderer: a single-page Electron view with rail navigation, the native chat thread (`chat-ui.js`, `chat-md.js`) beside an embedded xterm, a status panel, and the Chat / Terminal / Agents / Workflows / Autopilot / Projects / Prompts / Skills / MCP / Plugins / Source / Files / Schedule / Artifacts / GitHub / Sessions surfaces plus Preferences.
- `installer/` holds the source installers (`install.sh`, `install.ps1`, `uninstall.sh`) alongside the packaging assets they use. `scripts/` holds the published one-line installers and the dev launcher (`run.sh`). The repo root stays free of loose scripts.

### Updating what we vendor

```bash
./scripts/update-vendor.sh            # dependencies, every gate
./scripts/update-vendor.sh --fast     # skip the package build and the e2e run
./scripts/update-vendor.sh --commit   # commit once everything passes
```

Refreshes the npm tree within the ranges `package.json` already allows, then refuses to leave anything
staged unless it passes:

- **Privacy.** Every line the run added is searched for identifiers belonging
  to the machine running it: home directory, username, hostname, git name and
  email. Those are read from the environment at run time and never written to a
  file, because hard-coding them is the thing being guarded against.
- **Secrets and CVEs.** gitleaks over full history and trivy over the manifests,
  both pinned to the versions CI uses so a local pass means a CI pass.
- **Package size.** Builds the `.deb` and fails below the 100 MiB ceiling that
  the apt channel silently breaks at.
- **Tests.** Unit always, end-to-end unless `--fast`.

A failing gate restores the working tree, so a bad run leaves nothing behind.

### Testing

```bash
npm test         # node:test unit suite
npm run test:e2e # Playwright smoke that boots real Electron
npm run test:all # both
```

CI runs both jobs on every push to `main`, `development`, and `dev/**`, and on every pull request to `main` or `development`.

## Branches

- `main` carries released code. Tags `v*` are cut from here, the release workflow builds installers, and SHA256SUMS plus Sigstore build-provenance attestations ship alongside them.
- `development` is the integration branch where active work lands. Feature branches use `dev/<short-name>` and open pull requests against `development`.
- Releases merge `development` into `main`, then a `v<x>.<y>.<z>` tag triggers the release pipeline.
- CI (lint, security scans, unit tests, Electron smoke) runs on every push and pull request to either long-lived branch.

## Configuration

Preferences groups settings into Workspace, Appearance, Browser, Voice & recaps, Usage & limits, Connections, and About & help. Search finds individual settings. Most preferences are stored in `~/.config/husk/config.json`; supported API keys use the operating system keychain.

- **Default chat CLI** in Workspace chooses the starting CLI. The New chat menu still lets you choose a different installed CLI for each discussion. **Add a CLI**, under CLIs, takes any other agent CLI on your computer by its command: one that speaks the Agent Client Protocol, or is Claude Code under another name, works in chat and with Move discussion, and any other opens in its own terminal screen. **Agent name** lives in Voice & recaps.
- **Active agent profiles**: one or more agent personas applied to the next session
- **Chat view** (`chatView`: `chat` or `terminal`): how a new chat opens, native chat or the agent's own terminal. Chat is the default for CLIs with a protocol
- **Active project**: drives the agent's working directory so per-folder trust prompts work
- **Theme and accent color**: 21 themes, 5 of them light. The dark set is Dark, Midnight, Tokyo Night, Catppuccin, Rose Pine, Gruvbox, Nord, Dracula, Ember, Solarized Dark, One Dark, Monokai, Everforest, Kanagawa, Eclipse, and High contrast dark. The light set is Light, Sepia, Solarized Light, High contrast light, and Glass (clear glass plates, frosted and transparent panes with lit edges, on a cool silver field). Pick a built-in accent or a custom color.
- **Background image**: open Preferences → Appearance and use the first card to choose a local PNG, JPEG or WebP. Husk checks its byte and pixel limits, re-encodes it in a sandboxed helper, and stores a private copy without the source path. The image appears behind the interface, with a preview and adjustable dim and blur.
- **Browser** (`browserOpen`: `auto`, `ask` or `never`): whether an agent may open pages beside the chat
- **Usage**: a bell shows context, plan and daily budget readings when available. Warnings have configurable thresholds. An optional daily-budget confirmation asks before sending.
- **Transcript retention**: keep local chat history for continuation between CLIs, with a default retention of 30 days.
- **Voice** (enable, voice model, speaking rate)
- **Show recap line** (when off, suppresses end-of-response summaries)
- **Reopen the last session on launch** (`resumeLastOnLaunch`, on by default)
- **Sidebar default state**, **status panel collapsed** and its **width**, **file tree root**, **show hidden files**

## Privacy

Husk stores your data on your machine. No telemetry. No analytics. Network requests support configured integrations such as GitHub, updates, voice downloads, the websites you open in the browser panel and plan-usage readings, alongside each agent CLI's model calls. Usage preferences can disable direct plan-usage requests and rely on events reported by the CLI. Transcript storage, background processing and bundle staging run locally; a configured external scanner runs on the staged files.

## License

Husk is source-available under the [Elastic License 2.0](LICENSE). You can use it, read it and change it, at home or at work, for free. You may not offer it to others as a hosted service, remove or bypass any license-key gate, or strip the notices. Releases before 2.13.0 were published under the MIT License and stay available under it.

## Credits

The terminal embedding uses [`xterm.js`](https://github.com/xtermjs/xterm.js) plus [`node-pty`](https://github.com/microsoft/node-pty). On Linux the PTY is established through `script(1)` so `claude --resume` gets its controlling terminal. Voice is via [Piper TTS](https://github.com/rhasspy/piper). The workflow editor uses [Drawflow](https://github.com/jerosoler/Drawflow).


More detail: [chat continuation, Brain rules and usage](docs/chat-continuation.md) and [installation and updates](docs/installation.md).
