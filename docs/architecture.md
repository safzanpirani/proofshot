# Architecture

How ProofShot works under the hood, and why it's built the way it is.

## Overview

```
┌──────────────┐     shell commands      ┌───────────────┐     CLI calls     ┌──────────────────┐
│  AI Coding   │ ──────────────────────► │   ProofShot   │ ───────────────► │  agent-browser   │
│    Agent     │                         │     CLI       │                   │  (Rust + Node)   │
│              │  "proofshot start"       │               │  "ab open ..."   │                  │
│  Claude Code │  "proofshot exec ..."   │  session mgmt │  "ab click ..."  │  Chromium daemon │
│  Cursor      │  "proofshot stop"       │  video trim   │  "ab screenshot" │  video recording │
│  Codex       │                         │  error detect  │                  │  element refs    │
│  OpenCode    │                         │  artifact gen  │                  │                  │
│  Gemini CLI  │                         │  artifact gen  │                  │                  │
│  Windsurf    │                         │               │                   │                  │
└──────────────┘                         └───────────────┘                   └──────────────────┘
```

ProofShot is a thin orchestration layer between AI coding agents and a browser. The agent calls ProofShot CLI commands via shell. ProofShot manages session state, logging, and artifact generation, delegating all browser work to [agent-browser](https://github.com/vercel-labs/agent-browser).

## Why agent-browser?

The choice of agent-browser as the browser automation layer is the most important architectural decision in ProofShot.

**Agent-agnostic by design.** agent-browser exposes a CLI interface (`agent-browser open`, `agent-browser click @e3`). Any AI agent that can run shell commands can drive it. This is what makes ProofShot work with Claude Code, Cursor, Codex, OpenCode, Gemini CLI, and Windsurf without custom integrations for each.

**Persistent daemon.** agent-browser runs a Node.js daemon that maintains browser state across CLI calls. This means `proofshot exec click @e3` and the next `proofshot exec screenshot step.png` operate on the same browser tab and page state. Without this, each command would need to reconnect to the browser.

**Stable element references.** The `@eN` ref system (`@e1`, `@e2`, etc.) provides stable handles to interactive elements. An agent takes a snapshot, sees `@e3: Submit button`, and can target it reliably. This is far more robust than CSS selectors or XPath for AI-driven interaction.

**Lightweight context.** agent-browser's snapshot output is ~93% smaller than Playwright MCP's equivalent. This matters because AI agents have context limits — smaller snapshots mean more room for reasoning.

**Built-in recording.** Playwright's screencast API captures the video without ffmpeg. ProofShot uses ffprobe to validate the resulting file. ProofShot uses ffmpeg for optional dead-time trimming and PR upload conversion.

All browser commands in ProofShot go through one shell-free wrapper:

```typescript
// src/utils/exec.ts
export function abArgs(args: readonly string[], options: AgentBrowserCommandOptions = {}): string {
  const fullArgs = buildAgentBrowserArgs(args, options);
  return execFileSync('agent-browser', fullArgs, {
    encoding: 'utf-8',
    timeout: options.timeoutMs ?? 30000,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
```

The argv boundary prevents shell injection and preserves argument values. ProofShot redacts values from logged `fill` and `type` actions.

## Session lifecycle

ProofShot uses a three-phase model: **start**, **exec** (repeated), **stop**.

### Start

```
proofshot start --run "npm run dev" --port 3000 --description "Login flow"
```

1. Acquire the start lock, reject any session that still owns a browser or server, and clear stale state.
2. Write `metadata.json` in the session directory.
3. With `--run`, start the server under a log pump and wait for readiness. Without it, require a listening server.
4. Atomically save `.session.json` with `recordingActive: false`. Write a pointer in the configured output directory if `--output` redirects the session.
5. Open Chromium under a unique agent-browser session name.
6. Start video recording and save the active state. Only then can `exec` use the session.

If recording fails, ProofShot tries to close the browser and stop its own server. It keeps the startup logs and metadata. If cleanup fails or startup stops unexpectedly, `proofshot stop` can recover the unfinished session.

### Exec

```
proofshot exec click @e3
proofshot exec screenshot step-login.png
```

Each `exec` call:

1. Loads `.session.json`, validates recording is active
2. Resolves screenshot paths inside the active session directory
3. Captures optional overlay data before a ref-targeted action
4. Forwards an argv array to agent-browser
5. Appends the outcome to `session-log.jsonl` with start and finish times, exit status, resulting URL, assertion data, and redacted diagnostics
6. Returns agent-browser's output and status

Element data capture reads the exact ref with `get box --json`, then reads its text label. Each optional read has a 1.5-second timeout. When the browser cannot resolve the box, ProofShot skips overlay data and proceeds with the action. This avoids ambiguous text selectors and handles IDs containing CSS punctuation.

### Stop

```
proofshot stop
```

For an unfinished session, `stop` takes the start lock and checks ownership and recording state again. It retries pending cleanup without collecting evidence or writing a new proof. If a previous `stop --no-close` left only server cleanup pending, the browser stays open.

For an active recording:

1. Collect console errors and console output from the browser (point-in-time snapshots)
2. Stop video recording
3. Close browser (unless `--no-close`)
4. Validate the video with ffprobe
5. **Trim video** — select the nearest preceding keyframe and remove dead time with ffmpeg. Restore the validated original when trimming fails
6. **Extract server errors** — scan `server.log` with multi-language regex patterns
7. Validate the JSONL action log and collect assertion results
8. Generate `result.json`, `manifest.json`, `SUMMARY.md`, and `viewer.html`
9. Stop the exact owned server process and clear safe session state

The viewer applies the video trim offset to its in-memory timeline. ProofShot preserves the append-only action log. Missing or malformed required evidence marks `result.json` as incomplete. `proofshot stop` returns a nonzero status unless the caller explicitly passes `--allow-incomplete`.

## Interactive viewer

The viewer (`viewer.html`) is a self-contained HTML file that serves as the primary proof artifact. It has no external dependencies — you can open it in any browser or attach it to a PR.

```
┌─────────────────────────────────────────────┐
│  Header: description, error badges          │
├────────────────────────┬────────────────────┤
│                        │                    │
│  Video (62%)           │  Timeline (38%)    │
│                        │                    │
│  Custom scrub bar      │  Action steps      │
│  with action markers   │  with timestamps   │
│                        │                    │
│  Overlay layer:        │  Click to seek     │
│  - Click ripples       │  Arrow key nav     │
│  - Scroll indicators   │                    │
│  - Action toasts       │                    │
│                        │                    │
└────────────────────────┴────────────────────┘
```

Key features:

- **Scrub bar markers** — each action gets a marker on the progress bar, positioned at its timestamp. Click a marker to jump to that moment.
- **Action overlays** — click ripples, scroll indicators, and action label toasts rendered on a transparent layer over the video, synced via `requestAnimationFrame`. Coordinates are scaled from the original viewport size to the current video display size.
- **Timeline sync** — clicking a step in the timeline seeks the video. Playing the video highlights the current step and auto-scrolls it into view.
- **Error badges** — top-right corner shows captured console and server error counts. Green means the captured source has no detected errors. Red means the captured source has errors.
- **Safe rendering** — inline data escapes script delimiters. Untrusted labels and log text render through DOM text nodes.

## Skill installation

`proofshot install` detects AI tools on the machine and installs a skill file that teaches the agent the ProofShot workflow.

Two installation strategies:

| Strategy | Used by | How it works |
|----------|---------|-------------|
| **File** | Claude Code, Cursor, Codex, OpenCode | Writes a standalone skill file to the tool's config directory |
| **Append** | Gemini CLI, Windsurf | Appends to an existing config file using `<!-- proofshot:start -->` / `<!-- proofshot:end -->` markers for clean updates |

All installations are at **user level** (home directory), not per-project. This means one `proofshot install` works across every project on the machine.

Detection checks both binary availability (`which <tool>`) and config directory existence, so it finds tools even if they're not on PATH.

## Error detection

`src/utils/error-patterns.ts` scans server logs with regex patterns for 10+ languages:

- **JavaScript / Node.js** — `Error:`, `ERR_`, unhandled rejections, stack traces
- **Python** — `Traceback`, `File:line`, exception classes
- **Ruby / Rails** — `ActionController` errors, `FATAL--` prefix
- **Go** — `panic:`, goroutine stacks, `runtime error:`
- **Java / Kotlin** — `Exception in thread`, `Caused by:`, `at` stack frames
- **Rust** — `thread panicked`, `error[E***]` compiler errors
- **PHP** — `Parse error`, `Fatal error`, `Warning`
- **C# / .NET** — `Unhandled exception`, `:line N`
- **Elixir / Phoenix** — `** (EXIT)`, runtime errors
- **Generic** — `FATAL`, `CRITICAL`, `Segmentation fault`, `out of memory`

Adding support for a new language is one entry in the `PATTERNS` array.

## Project structure

```
src/
├── cli.ts                    # Commander.js command registration
├── commands/
│   ├── install.ts            # Tool detection + skill installation
│   ├── start.ts              # Session init: server, browser, recording
│   ├── stop.ts               # Cleanup: trim, errors, artifacts
│   ├── exec.ts               # Action logging + agent-browser passthrough
│   ├── diff.ts               # Visual regression (screenshot comparison)
│   ├── pr.ts                 # GitHub PR description formatting
│   └── clean.ts              # Artifact directory removal
├── browser/
│   ├── session.ts            # Browser open/close, console collection
│   ├── capture.ts            # Recording start/stop, screenshots, diffs
│   ├── navigate.ts           # URL navigation, snapshot
│   └── interact.ts           # Click, fill, type, scroll, press
├── server/
│   └── start.ts              # Dev server spawn + port waiting
├── session/
│   └── state.ts              # .session.json read/write/clear
├── artifacts/
│   ├── viewer.ts             # Interactive HTML viewer generation
│   ├── summary.ts            # Markdown summary generation
│   ├── pr-format.ts          # PR description formatting
│   └── bundle.ts             # Artifact bundling
└── utils/
    ├── config.ts             # Config file search + merge
    ├── exec.ts               # Shell-free agent-browser argv wrapper and process helpers
    ├── error-patterns.ts     # Multi-language regex patterns
    ├── port.ts               # isPortOpen, waitForPort
    └── skills.ts             # Skill file bundling
```

## Design decisions

**ESM-only with `.js` extensions.** All imports use explicit `.js` extensions (`import { ab } from '../utils/exec.js'`). This ensures files resolve correctly after TypeScript compilation without relying on module resolution heuristics.

**tsup with two entry points.** The CLI binary (`bin/proofshot.ts`) builds to a single file with a shebang. The library entry (`src/index.ts`) builds with code splitting and `.d.ts` generation. This supports both CLI usage and programmatic import by other tools.

**Minimal dependencies.** Five production dependencies cover the CLI, terminal output, port detection, and PNG comparison. agent-browser remains an optional peer dependency.

**Session state in the output directory.** `.session.json` lives in the configured output directory. An atomic start lock prevents concurrent starts for the same configured root. A pointer connects custom output directories to later `exec` and `stop` calls.

**Config file walk-up.** `proofshot.config.json` is searched from cwd upward to filesystem root, supporting monorepo layouts where config lives at the repo root.

**Fail closed for proof.** Optional overlay capture can fail without ending a session. Required video, action-log, console, and managed-server evidence receives an explicit availability status. Missing or malformed required evidence produces an incomplete result and a nonzero exit status. `--allow-incomplete` provides an explicit diagnostic escape hatch without turning incomplete evidence into a clean result.
