# ProofShot browser proof

Use ProofShot after a change affects a visible interface, when the user asks for screenshots, a recording or before-and-after proof, and before you claim that a UI bug is fixed.

## Record a session

1. Run `proofshot doctor`. Stop when it reports agent-browser, the browser or ffmpeg as missing; it prints the fix.
2. Start the session. ProofShot runs the server, records its log, and opens a headless browser:

   ```bash
   proofshot start --run "<dev command>" --port <port> --description "<scope>"
   ```

   Without `--run`, a server must already listen on the port and the proof has no server log. A session left over from a crashed run is cleared on the next start; a session that still owns a browser or server needs `proofshot stop` first. Use `--take-port` only after confirming that ProofShot may stop the process on that port.
3. Drive the page through ProofShot so every action enters the evidence log:

   ```bash
   proofshot snapshot -i
   proofshot exec click @e3
   proofshot exec fill @e2 "example value"
   proofshot assert visible "Saved" --name saved-status
   proofshot screenshot after-save
   ```

   - Target elements with `@eN` refs from the latest snapshot, CSS selectors, or `find`, as in `proofshot exec find role button click --name Save`. Playwright syntax such as `text=` or `role=` does not work.
   - Add a `proofshot assert` for every behavior the proof must establish: `visible`, `absent`, `url`, `eval "<expression that returns true>"` or `no-console-errors`.
   - Screenshots are full-page PNGs in the session folder. Use `--viewport-only` only when a crop is intentional.
4. Open every key screenshot with the runtime's native image viewer. Accessibility output cannot prove spacing, clipping, color, hierarchy or responsive layout.
5. Run `proofshot stop`, also after a failed step. It finishes the video, writes `SUMMARY.md`, `result.json` and `viewer.html`, and stops the server it started.

The run failed when an assertion or action failed, an error count is nonzero, the session log is malformed, or console, server, browser or video evidence is unavailable. `--allow-incomplete` permits diagnostic collection; it does not turn missing evidence into proof. Never edit generated artifacts.

## Prove a fix across two commits

When the claim is that a commit fixes a bug, run `proofshot compare` instead of recording two sessions by hand. It checks out the base and head commits, serves each on its own port and browser, replays one scenario on both, and reports **proven** only when the expected check is the only failing check on base and every check passes on head. Read references/compare.md (below) before writing the scenario.

```bash
proofshot compare .proofshot/save-settings.json --expect saved-status --repeat 2
```

## Publish and report

Run `proofshot pr --dry-run` first, then `proofshot pr`. Pass `--session <compare run dir>` to post a proven comparison as a before/after section. ProofShot refuses incomplete sessions, unproven comparisons, and comparisons whose head is not the PR head.

Report these facts separately:

- Visible observations from screenshots you inspected.
- Assertion and action results, or the compare verdict and its reason.
- Console and server errors.
- Unavailable evidence and remaining human checks.

A recording proves only the flow that ran. Tests remain a separate correctness check.

# Compare: prove a fix on two commits

`proofshot compare <scenario>` answers one question: does the head commit fix the behavior that the expected check observes, without changing any other check?

## Write the scenario

Commit the scenario with the fix, for example as `.proofshot/<name>.json`, so reviewers can rerun the proof from the PR.

```json
{
  "description": "Settings save shows a confirmation",
  "start": "npm ci && npm run dev -- --port $PORT --strictPort",
  "ready": { "path": "/", "timeoutSec": 600 },
  "env": { "VITE_API_URL": "http://127.0.0.1:9" },
  "viewports": [[1280, 720]],
  "url": "/settings",
  "expected": "saved-status",
  "steps": [
    { "check": "form-visible", "visible": "Display name" },
    { "exec": ["fill", "#display-name", "Ada"] },
    { "exec": ["click", "button[type=submit]"] },
    { "wait": { "text": "Saved" } },
    { "check": "saved-status", "visible": "Saved" },
    { "check": "name-kept", "eval": "document.querySelector('#display-name').value === 'Ada'" }
  ]
}
```

- `start` runs in a fresh checkout of each commit and must serve on `$PORT`. Install dependencies in it; ignored files such as `node_modules` and `.env` are not copied. Put non-secret settings in `env`.
- `ready` is a path that must answer below HTTP 400, or `{"log": "<regex>"}` for a log line. The default timeout is 600 seconds, which covers a cold install. A server that exits or never becomes ready is an infrastructure failure, not a reproduction.
- Steps: `open` (a path), `exec` (agent-browser arguments), `wait` (milliseconds, a selector, `{"text"}` or `{"url"}`), `screenshot`, and `check`. Snapshot refs such as `@e3` change between runs, so scenarios reject them; use CSS selectors or `find`.
- A check takes a unique lowercase name and one of `visible`, `absent`, `url`, `eval` or `noConsoleErrors`. Write the bug as a check that returns false, such as `visible` for a missing message. A step that throws, such as a click on a missing button, stops the side as an infrastructure failure.
- The same file works with `proofshot run` for a single recorded session.

## Run it

```bash
proofshot compare .proofshot/save-settings.json --base origin/main --head HEAD --expect saved-status --repeat 2
```

`--base` defaults to the merge-base of the head and the remote default branch, `--head` to `HEAD`, and `--expect` to the scenario's `expected`. Both revisions resolve to commits once; uncommitted edits never run, and ProofShot warns when the tree is dirty. `--repeat N` alternates which side goes first. `--json` prints the manifest on stdout.

| Exit | Outcome | Meaning |
| --- | --- | --- |
| 0 | proven | Only the expected check failed on base; head ran the same checks in the same order and passed all of them |
| 1 | not proven | Base passed everything, base failed an unrelated check, head still fails or regressed, or the checks differ |
| 2 | infrastructure | A checkout, server, browser or step failed, or the browser version changed |
| 3 | invalid | Bad arguments or scenario |
| 4 | stale | A revision moved during the run, or `pr` found a different PR head |
| 5 | inconsistent | Repeated rounds disagreed |

## Read the evidence

The run directory (printed at the end, under the configured output directory) holds `compare.html`, `manifest.json`, the frozen `scenario.json`, and one normal ProofShot session per side and round in `round-N/base` and `round-N/head`, each with video, screenshots, `server.log`, `proofshot.log`, `result.json` and `viewer.html`. Every check saves `check-<name>.png`; `compare.html` pairs screenshots by name with a pixel diff and shows both videos. Open the expected check's screenshots before reporting.

## Isolation

Each side gets its own checkout at the exact commit (an ovnfs checkout when `ovnfs` is installed, otherwise a detached git worktree in a temp directory), a free port, its own agent-browser session, and its own server process group, all removed at the end. The server inherits your environment and `HOME` so package-manager caches keep installs fast; ProofShot adds `PORT` and the scenario's `env`. Run only trusted revisions: app code can still reach the network.
