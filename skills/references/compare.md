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

Each side gets its own checkout at the exact commit (an ovnfs checkout when `ovnfs` is installed, otherwise a detached git worktree in a temp directory), a free port, its own agent-browser session, and its own server process group, all removed at the end. The server inherits your environment and `HOME`; ProofShot adds `PORT` and the scenario's `env`. Run only trusted revisions: app code can still reach the network.

Known limit: pnpm cannot hard-link from its global store into an ovnfs checkout, so a pnpm monorepo downloads every package again on each side, and that install time counts against `ready.timeoutSec`. A large monorepo can need 7 minutes or more per side, so raise `timeoutSec` well above that and use the repo's pinned Node and package-manager versions; npm and small projects are unaffected.
