---
name: proofshot
description: Records and inspects browser proof for visible UI changes, and proves a fix by replaying one scenario on two commits. Use after modifying UI, when a user asks for screenshots, demos, recordings, or before-and-after proof, and before claiming that a visual change works or a UI bug is fixed.
compatibility: opencode
---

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

When the claim is that a commit fixes a bug, run `proofshot compare` instead of recording two sessions by hand. It checks out the base and head commits, serves each on its own port and browser, replays one scenario on both, and reports **proven** only when the expected check is the only failing check on base and every check passes on head. Read [references/compare.md](references/compare.md) before writing the scenario.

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
