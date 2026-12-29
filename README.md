<p align="center">
  <img src="brand-assets/banners/proofshot-banner.svg" alt="ProofShot — Visual verification for AI coding agents" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/AmElmo/proofshot/stargazers"><img src="https://img.shields.io/github/stars/AmElmo/proofshot?style=flat&color=f5c542" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/proofshot"><img src="https://img.shields.io/npm/v/proofshot?color=0ea5e9" alt="npm version"></a>
  <a href="https://github.com/AmElmo/proofshot/blob/main/LICENSE"><img src="https://img.shields.io/github/license/AmElmo/proofshot" alt="license"></a>
  <a href="https://www.npmjs.com/package/proofshot"><img src="https://img.shields.io/npm/dm/proofshot?color=6366f1" alt="downloads"></a>
</p>

<p align="center">
  <strong>Open-source, agent-agnostic CLI that gives AI coding agents eyes.</strong><br>
  Your agent builds a feature — ProofShot records video proof it works.
</p>

<p align="center">
  Works with Claude Code &middot; Cursor &middot; Codex &middot; OpenCode &middot; Gemini CLI &middot; Windsurf &middot; GitHub Copilot &middot; any agent that runs shell commands
</p>

---

## Why ProofShot?

AI coding agents build UI features blind. They write code but can't verify the result looks right, works correctly, or throws no errors.

ProofShot closes the loop: an open-source CLI that plugs into *any* AI coding agent and gives it a verification workflow — test in a real browser, record video proof, collect errors, and bundle everything for the human to review.

The human gets a video recording, screenshots of key moments, and a report of any console or server errors found. View artifacts locally, or run `proofshot pr` to upload everything to the GitHub PR as an inline comment. No vendor lock-in. No cloud dependency.

<p align="center">
  <img src="brand-assets/screenshots/viewer-timeline.png" alt="ProofShot Viewer — video playback with interactive timeline" width="100%" />
  <br>
  <em>The interactive viewer: video recording with scrub bar, action markers, and step-by-step timeline</em>
</p>

## How Is This Different?

The #1 question: "Why not just use Playwright MCP / Chrome DevTools MCP / agent-browser directly?"

**Short answer:** those tools control a browser. ProofShot is a verification workflow that bundles proof artifacts for human review.

| | Playwright MCP | DevTools MCP | agent-browser | ProofShot |
|---|---|---|---|---|
| Browser control | ✅ | ✅ | ✅ | ✅ (via agent-browser) |
| Video recording | ✅ | ❌ | ✅ | ✅ |
| Screenshot capture | ✅ | ✅ | ✅ | ✅ |
| Console error collection | ❌ | ✅ | ✅ | ✅ |
| Dev server log capture | ❌ | ❌ | ❌ | ✅ |
| Error detection (10+ languages) | ❌ | ❌ | ❌ | ✅ |
| Action timeline with timestamps | ❌ | ❌ | ❌ | ✅ |
| Interactive HTML viewer | ❌ | ❌ | ❌ | ✅ |
| Video-synced log playback | ❌ | ❌ | ❌ | ✅ |
| PR comment upload (`proofshot pr`) | ❌ | ❌ | ❌ | ✅ |
| Visual diff (`proofshot diff`) | ❌ | ❌ | ❌ | ✅ |
| Agent-agnostic skill install | ❌ | ❌ | ❌ | ✅ |
| Compact element refs (vs full a11y tree) | ❌ | N/A | ✅ | ✅ |

ProofShot sits **on top of** agent-browser. It adds session management, server log capture, error detection, video trimming, timestamp synchronization, the interactive viewer, and the PR upload workflow. The browser primitives come from agent-browser — ProofShot is the verification layer.

**Use Playwright MCP or DevTools MCP** if you want live debugging or DOM inspection during development. **Use ProofShot** if you want bundled proof artifacts you can review in seconds or attach to a PR.

## Install

```bash
npm install -g proofshot
proofshot install
```

The first command installs the CLI and [agent-browser](https://github.com/vercel-labs/agent-browser) (with headless Chromium). The second detects your AI coding tools and installs the ProofShot skill at user level — works across all your projects automatically.

## How It Works

Three-step workflow: **start**, **test**, **stop**.

```bash
# 1. Start — open browser, begin recording, capture server logs
proofshot start --run "npm run dev" --port 3000 --description "Login form verification"
# If the project volume is low on space, put artifacts elsewhere:
proofshot start --output /tmp/proofshot-artifacts --port 3000 --description "Login form verification"

# 2. Test — the AI agent drives the browser
agent-browser snapshot -i                                    # See interactive elements
proofshot snapshot -i                                        # Logged shorthand during a session
agent-browser open http://localhost:3000/login               # Navigate
agent-browser fill @e2 "test@example.com"                    # Fill form
agent-browser click @e5                                      # Click submit
proofshot exec screenshot step-login.png                      # Capture proof (path is relative to the session folder)

# 3. Stop — bundle video + screenshots + errors into proof artifacts
proofshot stop
```

The skill file teaches the agent this workflow automatically. The user just says *"verify this with proofshot"* and the agent handles the rest.

## Output Artifacts

Each session produces a timestamped folder in `./proofshot-artifacts/`:

| File | Description |
|------|-------------|
| `session.webm` | Video recording of the entire session |
| `viewer.html` | Standalone interactive viewer with scrub bar, timeline, and Console/Server log tabs |
| `SUMMARY.md` | Markdown report with errors, screenshots, and video |
| `step-*.png` | Screenshots captured at key moments |
| `session-log.jsonl` | Append-only action outcomes with timestamps, status, URL, and evidence data |
| `result.json` | Machine-readable assertions and evidence availability |
| `manifest.json` | Explicit screenshot and metadata manifest |
| `server.log` | Dev server stdout/stderr (when using `--run`) |
| `console-output.log` | Browser console output |

<p align="center">
  <img src="brand-assets/screenshots/artifacts-folder.png" alt="ProofShot artifacts folder" width="480" />
  <br>
  <em>Generated artifacts for a single verification session</em>
</p>

The viewer also includes tabs for browsing console and server logs, with error highlighting and timestamps synced to the video:

<p align="center">
  <img src="brand-assets/screenshots/viewer-console.png" alt="ProofShot Viewer — console logs tab" width="100%" />
  <br>
  <em>Console logs tab with error highlighting and video-synced timestamps</em>
</p>

## Commands

### `proofshot install`

Detect AI coding tools on your machine and install the ProofShot skill. Run once per machine.

```bash
proofshot install               # Interactive tool selection
proofshot install --only claude  # Only install for specific tools
proofshot install --skip cursor  # Skip specific tools
proofshot install --force        # Overwrite existing installations
```

### `proofshot start`

Start a verification session: browser, recording, error capture.

```bash
proofshot start --port 3000                            # Server already running on :3000
proofshot start --run "npm run dev" --port 3000         # Start and capture server
proofshot start --run 'next dev -p $PORT' --port 3100    # A command that says $PORT gets --port in it
proofshot start --description "Verify checkout flow"    # Add description to report
proofshot start --url http://localhost:3000/login       # Open specific URL
proofshot start --headed                                # Show browser (debugging)
proofshot start --run "npm run dev" --take-port         # Deliberately take an occupied port
```

Without `--run`, ProofShot refuses to start unless a server already listens on the port, and the proof has no server log. A session left behind by a crash (its browser and server are gone) is cleared automatically on the next `start`; a session that still owns a browser or server needs `proofshot stop`.

If `start` times out during recording setup, run `proofshot stop` in the same directory. It closes the unfinished session without generating proof.

When `agent-browser` reports that it has no browser, ProofShot passes an installed system Chrome or Chromium. `proofshot doctor` shows which browser a session will use.
```

You can also configure browser launch behavior in `proofshot.config.json`:

```json
{
  "browser": {
    "configPath": "./agent-browser.local.json",
    "ignoreHttpsErrors": true,
    "executablePath": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  }
}
```

Set `browser.configPath` when you need ProofShot to run `agent-browser` against a project-specific config instead of inheriting `~/.agent-browser/config.json`. Relative paths are resolved from the directory that contains `proofshot.config.json`.

### `proofshot stop`

Stop recording, collect errors, generate proof artifacts.

```bash
proofshot stop              # Stop session and close browser
proofshot stop --no-close   # Stop but keep browser open
proofshot stop --allow-incomplete # Deliberately accept unavailable evidence
```

### `proofshot exec`

Pass-through to agent-browser with automatic session logging. Captures timestamps, element data, and resolves screenshot paths.

When a ProofShot session is active, `proofshot exec` reuses the same isolated `agent-browser` session that `proofshot start` created for that run. This keeps screenshots, console logs, video recording, and browser actions pointed at the same browser session.

```bash
proofshot exec click @e3
proofshot exec screenshot step-checkout          # saved as step-checkout.png
proofshot screenshot cropped.png --viewport-only
proofshot assert visible "Checkout" --name checkout-visible
proofshot assert eval "document.title === 'Cart'"
proofshot assert no-console-errors
```

### `proofshot diff`

Compare current screenshots against a baseline for visual regression.

```bash
proofshot diff --baseline ./session-a --current ./session-b --threshold 0.1
```

### `proofshot pr`

Upload session artifacts to GitHub and post a verification comment on the PR. Finds all sessions recorded on the current branch, uploads screenshots and video, and posts a formatted comment with embedded screenshots.

```bash
proofshot pr              # Latest session matching current HEAD
proofshot pr 42           # Target a specific PR
proofshot pr --session ./proofshot-artifacts/session-name
proofshot pr --session ./proofshot-artifacts/compare/<run>   # Post a proven compare run as before/after
proofshot pr --all-sessions --sha HEAD
proofshot pr --dry-run    # Preview the markdown without posting
proofshot pr --upload-provider github-web-attachments  # Use GitHub's internal attachment flow
```

By default, ProofShot uses the official GitHub repository contents API and uploads artifacts to a dedicated `proofshot-artifacts` branch. This works with normal `gh` authentication and `GH_TOKEN`.

The `github-web-attachments` provider is still available for inline GitHub-hosted media, but it relies on GitHub's internal web upload endpoint and may reject browser-based `gh auth login` OAuth sessions.

Converts `.webm` video to `.mp4` if `ffmpeg` is available.

For a compare run, `proofshot pr` posts the expected check's before and after screenshots, the pixel diff, both recordings, the check table and a rerun command. It refuses a run that is not proven (exit 1) and a run whose head commit is not the PR's head (exit 4).

### `proofshot clean`

Remove artifacts after validating the configured path.

```bash
proofshot clean
proofshot clean --dry-run --older-than 7d
proofshot clean --trash --older-than 4w
```

### `proofshot doctor`

Print the current ProofShot environment: config path, browser mode, viewport, installed binaries, the browser agent-browser will launch, any active session, and whether the installed Claude and Codex skills match this version (with the command that fixes a mismatch).

```bash
proofshot doctor
proofshot doctor --json
```

### `proofshot run`

Run a repeatable scenario with viewports, named checks, screenshots, and error policies. A scenario with `start` serves the app on a free port passed as `$PORT`; a scenario with `run` and `port` keeps a fixed port.

```bash
proofshot run proofshot.scenario.json
```

### `proofshot compare`

Prove that a commit fixes a bug. ProofShot checks out the base and head commits, installs and serves each on its own port with its own browser session, replays one scenario on both, and reports **proven** only when the expected check is the only failing check on base and every check passes on head, in the same order.

```bash
proofshot compare .proofshot/save-settings.json --base origin/main --head HEAD --expect saved-status --repeat 2
```

```json
{
  "start": "npm ci && npm run dev -- --port $PORT --strictPort",
  "ready": { "path": "/", "timeoutSec": 600 },
  "url": "/settings",
  "expected": "saved-status",
  "steps": [
    { "exec": ["fill", "#display-name", "Ada"] },
    { "exec": ["click", "button[type=submit]"] },
    { "check": "saved-status", "visible": "Saved" }
  ]
}
```

Exit codes: `0` proven, `1` not proven, `2` infrastructure failure (checkout, server, browser or step), `3` invalid input, `4` stale, `5` inconsistent repeats. Each side is a normal ProofShot session under one run directory with a `compare.html` page that pairs screenshots with pixel diffs and shows both videos. The full scenario format is in [skills/references/compare.md](skills/references/compare.md).

## Supported Agents

`proofshot install` detects and configures skills for:

| Agent | Install location |
|-------|-----------------|
| **Claude Code** | `~/.claude/skills/proofshot/SKILL.md` |
| **Cursor** | `~/.cursor/rules/proofshot.mdc` |
| **Codex (OpenAI)** | `~/.codex/skills/proofshot/SKILL.md` |
| **OpenCode** | `~/.config/opencode/skills/proofshot/SKILL.md` |
| **Gemini CLI** | Appends to `~/.gemini/GEMINI.md` |
| **Windsurf** | Appends to `~/.codeium/windsurf/memories/global_rules.md` |

All skills install at **user level** — no per-project configuration needed.

## Try It

The repo includes sample apps so you can see ProofShot in action without your own project.

```bash
git clone https://github.com/AmElmo/proofshot.git
cd proofshot
pnpm install && pnpm build && pnpm link --global "$(pwd)"

# Set up the sample app
cd test/fixtures/sample-app
npm install
```

Open your AI agent in the `test/fixtures/sample-app/` directory and prompt it:

> Verify the sample app with proofshot. Start on the homepage, check the hero section, navigate to the Dashboard and check the metrics, then go to Settings and update the profile name. Screenshot each page.

Or run the automated test script without an agent:

```bash
bash test-proofshot.sh
```

Check `proofshot-artifacts/` for the video, screenshots, and report.

## Error Detection

ProofShot automatically detects errors from server logs across 10+ languages: JavaScript/Node.js, Python, Ruby/Rails, Go, Java/Kotlin, Rust, PHP, C#/.NET, Elixir/Phoenix, and more. Add patterns for new languages in [`src/utils/error-patterns.ts`](src/utils/error-patterns.ts).

## Documentation

- **[Architecture](docs/architecture.md)** — How ProofShot works under the hood, why agent-browser was chosen, the session lifecycle, viewer internals, and design decisions.
- **[Test Apps](docs/test-apps.md)** — Three sample apps with ready-to-use prompts for testing ProofShot end-to-end across different UI patterns (SaaS dashboard, kanban board, chat interface).

## Contributing

Contributions welcome! The project uses TypeScript (ESM-only) with tsup for builds and vitest for tests.

```bash
pnpm install
pnpm build       # Build (required after changes)
pnpm test        # Run tests
pnpm dev         # Watch mode
```

Three sample apps in `test/fixtures/` cover different UI patterns for end-to-end testing: a SaaS dashboard (`sample-app`), a kanban board (`todo-app`), and a chat interface (`chat-app`).

Built on [agent-browser](https://github.com/vercel-labs/agent-browser) by Vercel.

## License

[MIT](LICENSE)
