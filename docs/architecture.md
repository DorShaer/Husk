# Architecture

Husk is an Electron app that wraps a CLI agent and adds a UI surface around it. The agent itself is unmodified. A chat tab shows the agent one of two ways. **Chat view** runs supported agents headlessly through their native machine protocol and the renderer paints the conversation itself. **Terminal view** runs the CLI in a real PTY and shows its own TUI in xterm; it is the fallback for CLIs without a chat transport, and `chatView: terminal` in config pins every agent there. Codex has both a native app-server Chat transport and a terminal fallback. A plain login shell lives separately on the Terminal page.

## Chat view

Chat view is a client for three wire protocols, normalized into one event model so the renderer never needs to know which CLI it is talking to.

- **Agent Client Protocol (ACP)**: newline-delimited JSON-RPC 2.0 over stdio. Used for `copilot --acp`, `gemini --acp` and `kiro-cli acp`. Husk sends `initialize`, `session/new`, `session/prompt` (text plus pasted image blocks), `session/set_model` and `session/cancel`; the agent streams `session/update` notifications (message and thought chunks, tool calls and updates with diffs, plans, available commands, session title, context usage) and asks `session/request_permission`, which Husk answers from the inline permission card. Husk advertises no fs or terminal capability, so agents use their own tools.
- **claude stream-json**: `claude -p --input-format stream-json --output-format stream-json --include-partial-messages --permission-prompt-tool stdio`. Husk sends an `initialize` control request first (without it the CLI auto-denies guarded tools; its reply also carries the CLI's own model list), then user lines with text and image blocks, and `set_model` control requests to switch the model in place; it reads partial text deltas, full assistant messages, tool results and `control_request` permission prompts, and answers those with `control_response` (allow, allow with the CLI's own permission suggestions for the session, or deny).
- **Codex app-server**: starts `codex app-server` and speaks JSON-RPC over stdio. Husk initializes the server, starts or resumes a thread, sends user turns and interrupts, and normalizes streamed messages, reasoning, tool activity, file diffs, model choices, context usage and approval requests into the shared chat event model.

The pieces, all under `src/lib/` and unit-tested with a fake child process:

| File | Role |
|------|------|
| `jsonrpc-stdio.js` | Line framer for stdio protocols |
| `acp-client.js` | ACP request / notification / server-request handling |
| `claude-stream.js` | claude argv and stdin line encoders |
| `chat-transport.js` | Which protocol a CLI speaks (aider: none; Codex: app-server) |
| `codex-app-server.js` | Codex app-server JSON-RPC messages normalized into Husk chat events |
| `chat-events.js` | Normalizers for ACP, Claude stream-json and Codex app-server plus the pure thread reducer; also loaded by the renderer as `window.HuskChatEvents` |
| `chat-runtime.js` | One child per tab: spawn in its own process group, handshake, prompt, permission, model switch, cancel, stop, and a bounded replay log so a renderer reload rebuilds the thread without restarting the agent |
| `transcript-replay.js` | Turns a past claude or copilot session log into chat events, so a resumed session opens in Chat view with its history (only the tail of a very large log is read) |
| `feedback-url.js` | Prefilled GitHub issue links for Report a bug and Request a feature |

`main.js` wires the runtime to the `chat:*` IPC channels and gives each chat tab a shadow entry in the session table (cwd plus the pinned claude session id) so the status panel resolves the same readouts as a terminal tab. In the renderer, `chat-ui.js` paints the thread incrementally from the reducer state, `chat-jobs.js` paints what a chat runs beside its replies (the `job` and `jobs` events) on top of the message box, and `chat-md.js` renders markdown without ever using innerHTML on agent text. End-to-end coverage drives the real main-process path against `test/e2e/fixtures/fake-acp-agent.js`, a deterministic ACP agent reached through a PATH shim.

## Browser panel

The canvas shows either the browser or the Changes, Pull request and Checks tabs. The browser shows one page per chat, painted by `src/renderer/preview.js`. There are two engines behind it:

- **Local pages** are a `WebContentsView` that the main process keeps over the panel (`preview-view.js`). `app-watch.js`, `static-site.js`, `dev-script.js` and `preview-runner.js` find what a chat built and serve or start it.
- **Websites** run in Chromium in a Docker container without a network (`docker-browser.js`). `web-pages.js` keeps one container per chat and forks `web-page.js`, which speaks the DevTools protocol and passes pictures to the panel and input back. `browser-relay.pl` runs in the container and carries the control line and the browser's connections over the container's standard input and output; `browser-line.js` is the other end and the proxy.

Agents reach the page through an MCP server with three tools: `open`, `look` and `act`. The CLI starts `browser-bridge.js`, which passes lines to `browser-host.js` in the running app. `page-driver.js` carries out a call on either engine and `browser-policy.js` decides whether it needs the user's yes. `page-marker.js` and `page-marks.js` handle pointing at the page. See [browser.md](browser.md) for what the user sees.

## Changes canvas

The Chat page's Changes canvas (`src/renderer/chat-canvas.js`) reads working-tree status and file diffs through the existing Git IPC handlers. At the start and end of each chat turn, the renderer compares status snapshots and adds a receipt for paths that changed during that interval. For non-Git folders, `folder-changes.js` captures bounded in-memory file snapshots before sending a prompt and when the turn ends. It reports additions, edits and deletions and supplies line diffs without creating a repository. This comparison covers the last turn and is replaced by the next turn or app restart. The canvas offers Initialize Git with a folder confirmation; it creates no commit or remote. The canvas also reads the current branch's open pull request and check summaries through the GitHub IPC handlers; Fix and Explain send prompts to the active chat. It does not stage or commit files. Those actions stay on the Source page. Diff and GitHub values are rendered as text, and external check or pull-request links go through Husk's confirmation-gated URL bridge.

## Repo layout

```
husk/
├── src/                       Application source
│   ├── main.js                Electron main process: PTY, IPC, agent control, MCP, updates
│   ├── preload.js             contextBridge -> window.husk; default UI scale
│   ├── lib/                   Pure helpers, unit-tested
│   │   ├── shell-quote.js     POSIX argv serializer
│   │   ├── path-confine.js    resolveInside / isInside under a root
│   │   ├── pty-spawn.js       Per-platform pty.spawn argv assembly
│   │   ├── shared-skills.js   Shared Agent Skills paths and native directory links
│   │   ├── user-path.js       Inherit shell PATH on GUI launch
│   │   ├── agent-md.js        Agent markdown frontmatter parser
│   │   ├── workflow-graph.js  Sanitize, migrate, traverse, route
│   │   ├── mcp-status.js      Parse `claude mcp list` output into a status map
│   │   ├── mcp/               Per-agent MCP adapters
│   │   │   ├── index.js       getAdapter(agentCommand) selector
│   │   │   ├── common.js      Shared shape, read/write, build helpers
│   │   │   ├── claude.js      ~/.claude.json + `claude mcp list`
│   │   │   ├── copilot.js     ~/.copilot/mcp-config.json (no live probe)
│   │   │   ├── gemini.js      ~/.gemini/settings.json (no live probe)
│   │   │   └── stub.js        Empty-list stub for codex / aider
│   │   ├── autonomy/          Autopilot safety: budget, hash-chained audit, snapshot, supervisor
│   │   └── ...                ~20 more helpers (autopilot-*, agent-*, git-porcelain, fuzzy,
│   │                          highlight, lang-detect, recap-extract, plugins, ...)
│   └── renderer/              Single-page Electron view
│       ├── index.html
│       ├── app.js
│       ├── chat-canvas.js     Changes, browser, pull request, and checks beside a chat
│       ├── preview.js         The browser panel
│       ├── styles.css
│       ├── assets/            App-time assets (logo)
│       └── vendor/            Bundled xterm.js + addons
├── installer/                 Source installers and packaging assets
│   ├── install.sh             Source install, Linux / macOS
│   ├── install.ps1            Source install, Windows
│   ├── uninstall.sh           Removes the launcher, OS registration and data
│   ├── husk-icon.png          Source for OS icons (1024x1024)
│   ├── index.html             The dorshaer.github.io/Husk landing page
│   ├── after-install.sh       Debian post-install
│   ├── after-remove.sh        Debian post-remove
│   └── prompts/               Curated default Husk prompts (seed -> ~/.config/husk/prompts/)
├── scripts/                   Installers served over the network, plus the dev launcher
│   ├── install.sh             The Linux / macOS one-liner
│   ├── install.ps1            The Windows one-liner
│   └── run.sh                 Run from the source tree, no OS registration
├── test/
│   ├── unit/                  node:test unit tests against src/lib/
│   ├── e2e/                   Playwright smoke that boots real Electron
│   ├── perf/                  Memory and stability profiling
│   └── playwright*.config.js  Config for the two suites above
├── docs/                      You are here
├── .github/                   CI: lint, security, release, dependabot
├── package.json               electron-builder config + scripts
├── README.md
├── SECURITY.md
└── LICENSE
```

## Process model

```
+--------------------+       IPC       +-----------------------+
|   Electron main    |  <----------->  |       Renderer        |
|   src/main.js      |                 |    src/renderer/      |
|                    |                 |                       |
|  - node-pty        |   PTY stream    |  - chat and canvas    |
|  - per-platform    |  ------------>  |  - agents + workflows |
|    spawn (see lib) |                 |  - skills + prompts   |
|  - IPC handlers    |                 |  - sessions + files   |
|  - MCP adapters    |                 |  - MCP + preferences  |
|  - voice           |                 |  - status panel       |
|  - updates         |                 |                       |
+--------------------+                 +-----------------------+
         |                                        |
         v                                        v
   ~/.claude/*                             contextBridge
   ~/.config/husk/*                        window.husk API
   ~/.local/share/husk/*                   (src/preload.js)
```

- **Main process (`src/main.js`).** Owns OS-facing concerns: spawns terminal sessions inside `node-pty`, runs native chat transports over child-process stdio, owns IPC handlers, and reads or writes user data under `~/.agents/`, `~/.claude/`, `~/.kiro/`, `~/.config/husk/`, and `~/.local/share/husk/`. Single source of truth for the agent process tree.
- **Preload (`src/preload.js`).** A small bridge. Exposes `window.husk` via Electron's `contextBridge`. The renderer never gets `require`, `process`, or Node globals.
- **Renderer (`src/renderer/`).** Single-page Electron view. xterm.js terminal mounts on the Chat page; the rail navigates between Chat, Terminal, Agents, Workflows, Autopilot, Projects, Prompts, Skills, MCP, Plugins, Brain, Files, Source, GitHub, Schedule, Artifacts, Sessions. Preferences is its own page. CSS lives in `styles.css`; vendored xterm in `vendor/`.

Electron security baseline: `contextIsolation: true`, `nodeIntegration: false`. CSP restricts the renderer to its own origin (no remote scripts). DevTools is off in packaged builds (`devTools: !app.isPackaged`). External URL clicks pass through a confirm dialog before `shell.openExternal`. Full posture in [`../SECURITY.md`](../SECURITY.md).

## PTY and the agent

`spawnPty()` builds the agent command and hands it to `node-pty`. The per-platform argv comes from `src/lib/pty-spawn.js`. The platforms differ because each one needs something different to give the agent a real controlling terminal:

- **Linux:** `pty.spawn('/usr/bin/script', ['-q', '-c', shJoin(agentExe, agentArgs), '/dev/null'])`. GNU `script` does the `setsid + TIOCSCTTY` dance for us. Without it `claude --resume <id>` exits 129. When `/usr/bin/script` is unavailable, the spawn falls back to `pty.spawn('/bin/sh', ['-c', cmdStr])`.
- **macOS:** `pty.spawn(agentExe, agentArgs)`. No shell parser involved. node-pty handles the tty on Darwin, and BSD `script(1)` does not accept `-c`, so the Linux trick is harmful here.
- **Windows:** `pty.spawn(resolvedViaPathExt, agentArgs)` when the program name resolves to a real file. Win32 `CreateProcess` does not honor `PATHEXT`, so a bare `pty.spawn('claude')` would miss `claude.cmd`. `resolveWindowsExe` walks `PATH` and applies `PATHEXT` itself, then spawns the resolved path directly. If no resolution is possible, it falls back to `pty.spawn('cmd.exe', ['/c', rawCmd])`. Persona injection (the agentName plus recap override) is skipped on Windows because cmd.exe quoting plus node-pty's argv-to-cmdline serializer would shatter the long quoted prompt.

When the agent is `claude` (and the user did not pass their own `--settings`), the main process injects:
- an inline `--settings` JSON string overriding `statusLine` to a no-op command (Husk renders its own STATUS panel). claude merges the string over the user's `settings.json`, so every other setting still applies; because it is a string rather than a temp file, claude never writes trust data back into it (see `src/lib/agent-inject.js`);
- an `--append-system-prompt` directive that names the agent according to `cfg.agentName` and (optionally) suppresses recap lines.

## IPC surface

The full `window.husk.*` API exposed through `src/preload.js`:

| Namespace | What |
|-----------|------|
| `pty` | start / write / resize / restart, plus onData / onExit subscriptions |
| `chat` | Chat view: transportFor / start / prompt (text and images) / cancel / permission / setModel / compact / stop / list (live tabs with replay logs) / history (a past session's log as chat events) / handoff / handoffTo (move a tab to another CLI), plus onEvent / onExit |
| `git` / `github` | Repository status, file diffs, and pull request/check data used by Source, GitHub, and the Chat Changes canvas |
| `preview` / `browser` | The page beside a chat (address, show, go, input, survey, shot) and the state of the isolated browser (status, prepare, remove) |
| `terminal` | defaults for the Terminal page's shell tabs |
| `feedback` | url / open: prefilled GitHub issues for bug reports and feature requests |
| `recap` | extract a recap line from terminal rows (in-process, no IPC) |
| `text` | pure text helpers for the Files page: fuzzy filter, syntax highlight, git porcelain parse (in-process, no IPC) |
| `config` | get / set (persisted in `~/.config/husk/config.json` mode 0600) |
| `stats` | location, time, weather, tool counts, learning sparkline, usage |
| `skills` | list (shared, disabled and legacy skills) / read / toggle / create |
| `sessions` | list / read / findClaudeId / delete |
| `brain` | graph / addNote / addRule / rule / addFiles / addImage / pin / remove / setEnabled (the Brain page's memory store) |
| `schedules` | list / save / remove / runNow (the Schedule page) |
| `bgAgents` | list / peek / openCommand / control (background agent roster) |
| `background` | choose / remove / setDisplay (the app background image) |
| `plugins` | list / catalog / run / files / readFile / writeFile / openFolder |
| `prompts` | list / create / delete (Husk-managed prompt store) |
| `projects` | list / create / setActive / clearActive / delete |
| `fs` | open / dropFile (path-containment-checked) / listDir / home |
| `context` | list / remove (the rail "In context" backing) |
| `agents` | detect (PATHEXT-aware) / install (npm or pipx, streamed) / install-progress events |
| `workflows` | list / create / update / delete / run / stop, plus generateStepPrompt and per-node and edge progress events |
| `profiles` | list / create / update / delete / activate / deactivate / deactivateAll, plus generate / listImportableAgents / importAgents |
| `repoAgents` | pickDir / scan / install agent files found in a repo |
| `repoMcp` | pickDir / scan / build / install MCP servers found in a repo |
| `autopilot` | start / startCollab / status / revert / apply / discard / history / billingMode and the run event stream |
| `models` | list an agent's available models; `openai:models` lists a BYOK OpenAI-compatible endpoint's models |
| `registry` | list / add / remove / fetch (workflow registry sources) |
| `claudeTrust` | per-folder trust status / accept for the claude CLI |
| `mcp` | catalog / list / add / update / clone / remove / toggle / health, all dispatched through the active agent's adapter, plus per-project selection (`projectMcp:get` / `set` / `clear`) exposed as projectGet / projectSet / projectClear |
| `dialog` / `dialog2` | pickFile / pickDir |
| `voice` | status / install / speak / stop / uninstall, plus progress events |
| `urls` | openExternal (confirm-dialog gated) |
| `updates` | get / check / download / install / openRelease, plus status events |
| `ui` | setRouteState / takeReloadState (and sync variants), the `ui:*` IPC handlers in `main.js` that carry route and reload state across renderer reloads; zoom (zoomIn / zoomOut / zoomReset / zoomSet / zoomGet) also lives here but runs renderer-side through `webFrame` (`src/lib/ui-zoom.js`), not a main-process handler |

### MCP adapter pattern

`mcp:*` IPC handlers expose one Husk-level MCP registry. Mutating handlers go through `src/lib/mcp/shared.js`, which mirrors add/update/toggle/remove to every write-capable adapter and backfills entries that exist in only one vendor config. Live health still uses the active agent's adapter (`getAdapter(config.agentCommand)`) because only that CLI can report its connection state. The adapters:

| Agent | Config file | Live status probe |
|-------|-------------|------------------|
| `claude` | `~/.claude.json` | yes, parses `claude mcp list` via `src/lib/mcp-status.js` |
| `copilot` | `~/.copilot/mcp-config.json` | no, reports configured entries |
| `gemini` | `~/.gemini/settings.json` | no, returns `configured` for every entry |
| `codex`, `aider`, `kiro-cli`, other binaries | no automatic config path | snippet-only install where supported |

The file-backed Claude, Copilot and Gemini adapters use the same `mcpServers` shape plus Husk's private `_huskMcpDisabled` sidecar, so the agent CLI can read the config Husk writes. Agents without a supported file adapter get a pasteable config snippet where possible.

Session history comes from each CLI's own local logs. For example, Claude stores project transcripts under `~/.claude/projects/` and Copilot stores event logs under `~/.copilot/session-state/`. Husk reads those logs to show past sessions and replay supported transcripts; it does not rewrite the agent's session history.

## Where data lives

| Path | What |
|------|------|
| `~/.claude/CLAUDE.md` | The agent's system prompt (claude convention) |
| `~/.agents/skills/` | Shared Agent Skills library used directly by Codex, Copilot and Gemini; Husk links enabled skills into Claude Code and Kiro's native skill directories |
| `~/.claude/skills/` | Claude Code's native skills directory; Husk links shared skills here and adopts existing skills |
| `~/.kiro/skills/` | Kiro's native skills directory; Husk links enabled shared skills here |
| `~/.config/husk/skills-disabled/` | Disabled shared skills, kept outside native skill discovery paths |
| `~/.claude/projects/` | Claude Code project transcripts, read for session history |
| `~/.copilot/session-state/` | Copilot CLI event logs, read for session history |
| `~/.config/husk/context/` | Files attached through the context tray |
| `~/.claude.json` | claude's user config; Husk writes `mcpServers` here at mode 0600 |
| `~/.copilot/mcp-config.json` | copilot's MCP config; Husk writes here at mode 0600 when the active agent is copilot |
| `~/.gemini/settings.json` | gemini's user settings; Husk touches only `mcpServers` and the disabled sidecar, mode 0600, when the active agent is gemini |
| `~/.config/husk/config.json` | Husk's own preferences, mode 0600 |
| `~/.config/husk/prompts/` | Husk-managed prompts (seeded from `installer/prompts/` on first launch) |
| `~/.local/share/husk/piper/` | Piper TTS binary + voice models (Linux and Windows) |

## Packaging

`electron-builder` produces:
- Linux: `AppImage`, `deb`, `rpm`
- macOS: `dmg` and `zip` for both x64 and arm64
- Windows: NSIS `.exe` and a portable `zip` for x64

Artifact names follow `husk-v${version}-${os}-${arch}.${ext}` (configured under `build.{linux,mac,win}.artifactName` in `package.json`), so a release directory looks like `husk-v<version>-linux-x86_64.AppImage`, `husk-v<version>-mac-arm64.dmg`, `husk-v<version>-win-x64.exe`, etc.

Curated prompts and platform icons from `installer/` are shipped as `extraResources`, not inside the asar, so the main process can copy from `process.resourcesPath/installer/prompts/` into `~/.config/husk/prompts/` on first launch (`bootstrapHuskPromptsIfNeeded` in `src/main.js`).

The release workflow in `.github/workflows/release.yml` builds for all three OSes on `git tag v*` push, then:
- generates a `SHA256SUMS` over the release directory,
- signs every artifact with `actions/attest-build-provenance` (Sigstore-backed),
- extracts the release body from the annotated tag message and feeds it to `softprops/action-gh-release@v2` as `body_path`.

`electron-builder` is invoked with `--publish never` so release notes have one writer (the release workflow) and the in-app updater pulls from there via `electron-updater`.

## Threading and shutdown

- `app.requestSingleInstanceLock()`: a second `husk` invocation focuses the existing window instead of starting another process tree.
- `killPtyTree()`: on window close or quit, SIGTERMs the PTY's process group, then SIGKILLs after 250 ms grace. Wired to `window-all-closed`, `before-quit`, `will-quit`, `SIGINT`, `SIGTERM`, `SIGHUP`, `exit`.
- `run.sh` reaps stale Electron processes whose `--app-path` matches the local source dir, so a hard kill from the prior run does not pile up inotify watchers.

## Preferences, recovery and help

The Preferences view groups startup and history under Workspace, visual choices under Appearance, speech under Voice & recaps, usage controls under Usage & limits, optional API endpoints under Connections, and version information and guidance under About & help. The default chat CLI supplies new-chat defaults; each discussion retains its own selected vendor and connection.

`config-store.js` validates configuration, replaces files atomically and retains a recovery copy. Chat runtime replay and main-process view snapshots preserve active threads and drafts through renderer reloads; a requested agent restart waits until its reply finishes. Apply compares the current file with the run's original snapshot before replacing changed content.

`help-content.js` holds bundled documentation, shortcuts and troubleshooting topics. `help-ui.js` renders those topics offline, with native-menu, toolbar and Preferences entry points. Bundle sharing remains disabled for this release.

Git capabilities are probed separately from repository state. An unavailable executable keeps plain-folder comparisons enabled and offers installation and recheck actions in Changes and Source. Existing but unreadable repository metadata remains an error rather than being treated as a new folder. Git initialization checks the folder, existing directory/file and bare repository markers, and duplicate requests before running; unsupported initial-branch flags on older Git use a separate HEAD setup step.
