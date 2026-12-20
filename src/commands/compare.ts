import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import chalk from 'chalk';
import { loadConfig, type ProofShotConfig } from '../utils/config.js';
import { findFreePort } from '../utils/port.js';
import { writeJsonAtomic } from '../utils/atomic.js';
import type { Reporter } from '../utils/reporter.js';
import { generateTimestamp, generateSessionDirName } from '../artifacts/bundle.js';
import { diffScreenshots } from '../browser/capture.js';
import { writeCompareViewer } from '../artifacts/viewer.js';
import { startSession } from './start.js';
import { stopCommand, type StopSummary } from './stop.js';
import { createCheckout, git, resolveCommit, type Checkout, type CheckoutKind } from '../compare/checkout.js';
import {
  EXIT_CODES,
  judgeRound,
  summarizeRounds,
  type Outcome,
  type SideObservation,
  type Verdict,
  type VerdictDetail,
} from '../compare/verdict.js';
import { loadScenarioFile, ScenarioError, type LoadedScenario, type Scenario } from '../scenario/scenario.js';
import { runScenarioSteps, type CheckOutcome } from '../scenario/runner.js';
import { PROOFSHOT_COMMIT } from '../version.js';

export const COMPARE_MANIFEST = 'manifest.json';
export const COMPARE_VIEWER = 'compare.html';
const DEFAULT_READY_TIMEOUT_MS = 10 * 60 * 1000;

export interface CompareOptions {
  base?: string;
  head?: string;
  expect?: string;
  repeat?: number;
  json?: boolean;
  output?: string;
  headed?: boolean;
}

export type Role = 'base' | 'head';

export interface CompareSide {
  role: Role;
  sha: string;
  /** Session directory relative to the run directory. */
  dir: string;
  port: number | null;
  checks: CheckOutcome[];
  screenshots: string[];
  video: string | null;
  viewer: string | null;
  browserVersion: string | null;
  error?: { stage: string; message: string };
  /** Evidence ProofShot could not collect (video, console, server log). */
  evidenceWarnings: string[];
  durationMs: number;
}

export interface ScreenshotDiff {
  name: string;
  base: string;
  head: string;
  diff: string | null;
  mismatchPercent: number | null;
  note?: string;
}

export interface CompareRound {
  round: number;
  order: [Role, Role];
  base: CompareSide;
  head: CompareSide;
  verdict: Verdict;
  diffs: ScreenshotDiff[];
}

export interface CompareManifest {
  kind: 'proofshot-compare';
  schemaVersion: 1;
  createdAt: string;
  finishedAt: string;
  proofshotCommit: string | null;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  scenario: {
    file: string;
    sha256: string;
    /** Path inside the repository, when the scenario lives there. */
    sourcePath: string | null;
    /** The head commit holds exactly these scenario bytes, so reviewers can rerun it. */
    atHead: boolean;
    description: string | null;
  };
  expected: string;
  repeat: number;
  checkout: CheckoutKind | null;
  dirtyWorkingTree: boolean;
  isolation: string;
  rounds: CompareRound[];
  outcome: Outcome;
  detail: VerdictDetail;
  reason: string;
  exitCode: number;
  warnings: string[];
}

class InputError extends Error {}

/** A side stopped before its checks could mean anything; `stage` says where. */
class SideError extends Error {
  constructor(public readonly stage: string, message: string) {
    super(message);
  }
}

function fileReporter(logPath: string): Reporter {
  // eslint-disable-next-line no-control-regex
  const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, '');
  return {
    log: (line) => fs.appendFileSync(logPath, plain(line) + '\n'),
    error: (line) => fs.appendFileSync(logPath, plain(line) + '\n'),
  };
}

/** Merge-base of HEAD and the remote default branch (origin/HEAD, then main/master). */
export function defaultBase(repo: string, head: string): { ref: string; sha: string } {
  const candidates: string[] = [];
  try { candidates.push(git(['rev-parse', '--abbrev-ref', 'origin/HEAD'], repo)); } catch { /* no remote HEAD */ }
  candidates.push('origin/main', 'origin/master', 'main', 'master');
  for (const ref of candidates) {
    let tip: string;
    try { tip = resolveCommit(repo, ref); } catch { continue; }
    if (tip === head) continue;
    const sha = git(['merge-base', head, tip], repo);
    if (sha && sha !== head) return { ref: `merge-base(${ref})`, sha };
  }
  throw new InputError('Could not find a default base. Pass --base <rev>.');
}

function scenarioProvenance(repo: string, scenarioPath: string, frozen: string, head: string): { sourcePath: string | null; atHead: boolean } {
  const relative = path.relative(fs.realpathSync(repo), fs.realpathSync(scenarioPath)).split(path.sep).join('/');
  if (!relative || relative.startsWith('../') || path.isAbsolute(relative)) return { sourcePath: null, atHead: false };
  try {
    return {
      sourcePath: relative,
      atHead: git(['rev-parse', '--verify', `${head}:${relative}`], repo) === git(['hash-object', '--path', relative, '--', frozen], repo),
    };
  } catch {
    return { sourcePath: relative, atHead: false };
  }
}

interface RunContext {
  repo: string;
  runDir: string;
  runId: string;
  scenario: Scenario;
  scenarioFile: string;
  config: ProofShotConfig;
  headed?: boolean;
  interrupted: () => boolean;
  progress: (line: string) => void;
  checkoutKind: CheckoutKind | null;
}

async function runSide(context: RunContext, role: Role, sha: string, round: number): Promise<CompareSide> {
  const started = Date.now();
  const roundDir = path.join(context.runDir, `round-${round}`);
  const relativeDir = path.posix.join(`round-${round}`, role);
  const sessionDir = path.join(roundDir, role);
  fs.mkdirSync(sessionDir, { recursive: true });
  const out = fileReporter(path.join(sessionDir, 'proofshot.log'));
  const side: CompareSide = {
    role, sha, dir: relativeDir, port: null, checks: [], screenshots: [], video: null, viewer: null,
    browserVersion: null, evidenceWarnings: [], durationMs: 0,
  };
  let checkout: Checkout | null = null;
  try {
    if (context.interrupted()) throw new SideError('interrupted', 'Interrupted before the side started');
    context.progress(`  ${role} ${sha.slice(0, 12)}: checkout`);
    try {
      checkout = createCheckout(context.repo, sha, `proofshot-${context.runId}-r${round}-${role}`);
      context.checkoutKind = checkout.kind;
    } catch (error) {
      throw new SideError('checkout', `Could not create a checkout: ${error instanceof Error ? error.message : error}`);
    }
    const port = await findFreePort();
    side.port = port;
    context.progress(`  ${role}: starting the app on :${port} (log: ${path.join(sessionDir, 'server.log')})`);
    const outcome = await startSession({
      run: context.scenario.start,
      port,
      cwd: checkout.path,
      config: context.config,
      stateRoot: roundDir,
      sessionDir,
      env: { ...process.env, ...context.scenario.env, PORT: String(port) },
      ready: {
        ...context.scenario.ready,
        timeoutMs: context.scenario.ready.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
        shouldStop: context.interrupted,
      },
      headed: context.headed,
      description: `${role} ${sha.slice(0, 12)}`,
      scenarioManifest: context.scenarioFile,
      reporter: out,
    });
    if (!outcome.ok) {
      throw new SideError(context.interrupted() ? 'interrupted' : outcome.stage, outcome.reason);
    }
    side.browserVersion = outcome.session.browserVersion ?? null;
    let summary: StopSummary | null = null;
    try {
      context.progress(`  ${role}: replaying ${context.scenario.steps.length} step(s)`);
      const result = runScenarioSteps(outcome.session, context.scenario, `http://localhost:${port}`, {
        captureChecks: true,
        interrupted: context.interrupted,
        onStep: (step) => out.log(`step: ${step}`),
      });
      side.checks = result.checks;
      side.screenshots = result.screenshots;
      if (result.failure) {
        side.error = {
          stage: result.failure.message === 'Interrupted' ? 'interrupted' : 'step',
          message: `${result.failure.step}: ${result.failure.message}`,
        };
      }
    } finally {
      summary = await stopCommand({ stateRoot: roundDir, cwd: checkout.path, reporter: out, allowIncomplete: true });
    }
    if (summary) {
      side.evidenceWarnings = summary.incompleteReasons;
      side.video = summary.videoAvailable ? path.posix.join(relativeDir, 'session.webm') : null;
      side.viewer = summary.viewerPath ? path.posix.join(relativeDir, path.basename(summary.viewerPath)) : null;
    } else {
      side.evidenceWarnings.push('The session could not be finalized');
    }
  } catch (error) {
    side.error = {
      stage: error instanceof SideError ? error.stage : 'infrastructure',
      message: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
    };
  } finally {
    if (checkout) {
      try { checkout.remove(); } catch (error) {
        side.evidenceWarnings.push(`Could not remove the ${role} checkout: ${error instanceof Error ? error.message : error}`);
      }
    }
    side.durationMs = Date.now() - started;
  }
  context.progress(`  ${role}: ${side.error ? `failed (${side.error.stage})` : side.checks.map((check) => `${check.name}=${check.passed ? 'pass' : 'FAIL'}`).join(' ')}`);
  return side;
}

function skippedSide(role: Role, sha: string, round: number, message: string): CompareSide {
  return {
    role, sha, dir: path.posix.join(`round-${round}`, role), port: null, checks: [], screenshots: [], video: null,
    viewer: null, browserVersion: null, error: { stage: 'skipped', message }, evidenceWarnings: [], durationMs: 0,
  };
}

function observation(side: CompareSide): SideObservation {
  return {
    role: side.role,
    checks: side.checks.map((check) => ({ name: check.name, passed: check.passed })),
    error: side.error,
    browserVersion: side.browserVersion,
  };
}

function pairScreenshots(runDir: string, round: CompareRound): ScreenshotDiff[] {
  const diffs: ScreenshotDiff[] = [];
  const headShots = new Set(round.head.screenshots);
  for (const name of round.base.screenshots) {
    if (!headShots.has(name)) continue;
    const base = path.posix.join(round.base.dir, name);
    const head = path.posix.join(round.head.dir, name);
    const diff = path.posix.join(`round-${round.round}`, 'diffs', name);
    fs.mkdirSync(path.join(runDir, path.dirname(diff)), { recursive: true });
    try {
      const mismatchPercent = diffScreenshots(path.join(runDir, base), path.join(runDir, head), path.join(runDir, diff));
      diffs.push({ name, base, head, diff, mismatchPercent });
    } catch (error) {
      diffs.push({ name, base, head, diff: null, mismatchPercent: null, note: error instanceof Error ? error.message : String(error) });
    }
  }
  return diffs;
}

function printSummary(manifest: CompareManifest, runDir: string): void {
  const color = manifest.outcome === 'proven' ? chalk.green.bold : manifest.outcome === 'not-proven' ? chalk.yellow.bold : chalk.red.bold;
  const last = manifest.rounds.at(-1);
  console.log('');
  console.log(color(`${manifest.outcome.toUpperCase()} (${manifest.detail})`) + ` — ${manifest.reason}`);
  console.log('');
  console.log(chalk.dim(`base ${manifest.base.sha.slice(0, 12)} (${manifest.base.ref}) → head ${manifest.head.sha.slice(0, 12)} (${manifest.head.ref}), ${manifest.rounds.length} round(s)`));
  if (last && !last.base.error && !last.head.error) {
    console.log('');
    for (const [index, check] of last.head.checks.entries()) {
      const before = last.base.checks[index];
      const mark = (passed: boolean | undefined) => passed === undefined ? '—' : passed ? 'pass' : 'FAIL';
      const expected = check.name === manifest.expected || check.name.endsWith(`/${manifest.expected}`) ? chalk.cyan(' (expected)') : '';
      console.log(`  ${check.name.padEnd(32)} base ${mark(before?.passed).padEnd(5)} head ${mark(check.passed)}${expected}`);
    }
  }
  for (const warning of manifest.warnings) console.log(chalk.yellow(`⚠ ${warning}`));
  console.log('');
  console.log(`Viewer:   ${path.join(runDir, COMPARE_VIEWER)}`);
  console.log(`Manifest: ${path.join(runDir, COMPARE_MANIFEST)}`);
}

/**
 * proofshot compare <scenario>: replay one scenario on isolated checkouts of
 * two commits and say whether the head fixed exactly the expected check.
 * Returns the exit code (0 proven, 1 not proven, 2 infrastructure, 3 invalid
 * input, 4 stale, 5 inconsistent).
 */
export async function compareCommand(scenarioPath: string, options: CompareOptions): Promise<number> {
  const stderr = (line: string) => process.stderr.write(line + '\n');
  let repo: string;
  let loaded: LoadedScenario;
  let base: { ref: string; sha: string };
  let head: { ref: string; sha: string };
  let expected: string;
  const repeat = options.repeat ?? 1;
  try {
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) throw new InputError('--repeat must be an integer from 1 to 10');
    try { repo = git(['rev-parse', '--show-toplevel'], process.cwd()); } catch { throw new InputError('Run compare inside a git repository'); }
    loaded = loadScenarioFile(scenarioPath);
    if (!loaded.scenario.start) throw new InputError('compare needs "start": a command that serves the app on $PORT');
    expected = options.expect ?? loaded.scenario.expected ?? '';
    if (!expected) throw new InputError('Name the check that shows the bug with --expect <check> or "expected" in the scenario');
    if (!loaded.scenario.steps.some((step) => step.kind === 'check' && step.name === expected)) {
      throw new InputError(`No step checks "${expected}"`);
    }
    try {
      head = { ref: options.head ?? 'HEAD', sha: resolveCommit(repo, options.head ?? 'HEAD') };
      base = options.base ? { ref: options.base, sha: resolveCommit(repo, options.base) } : defaultBase(repo, head.sha);
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError(`Cannot resolve a revision: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
    }
    if (base.sha === head.sha) throw new InputError(`--base and --head both resolve to ${head.sha.slice(0, 12)}. Commit the fix first.`);
  } catch (error) {
    if (error instanceof InputError || error instanceof ScenarioError) {
      stderr(chalk.red('✗') + ` ${error.message}`);
      return EXIT_CODES.invalid;
    }
    throw error;
  }

  const config = loadConfig(repo);
  const warnings: string[] = [];
  const dirty = Boolean(git(['status', '--porcelain', '--untracked-files=no'], repo));
  if (dirty) {
    const warning = `The working tree has uncommitted edits. They are NOT part of this comparison: only ${base.sha.slice(0, 12)} and ${head.sha.slice(0, 12)} run.`;
    warnings.push(warning);
    stderr(chalk.yellow.bold(`⚠ ${warning}`));
  }

  const runId = randomUUID().slice(0, 8);
  const runDir = path.resolve(options.output ?? path.join(config.output, 'compare', generateSessionDirName(generateTimestamp(), `${expected}-${runId}`)));
  if (fs.existsSync(runDir) && fs.readdirSync(runDir).length > 0) {
    stderr(chalk.red('✗') + ` Output directory is not empty: ${runDir}`);
    return EXIT_CODES.invalid;
  }
  fs.mkdirSync(runDir, { recursive: true });
  const scenarioFile = path.join(runDir, 'scenario.json');
  fs.writeFileSync(scenarioFile, loaded.bytes, { mode: 0o444 });
  const provenance = scenarioProvenance(repo, loaded.path, scenarioFile, head.sha);
  if (!provenance.atHead) warnings.push('The head commit does not contain this scenario, so reviewers cannot rerun the proof from the PR.');

  let interrupted = false;
  const onSignal = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    stderr(chalk.yellow('Interrupted: stopping the current side and removing its checkout (press Ctrl-C again to exit at once)'));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const createdAt = new Date().toISOString();
  const context: RunContext = {
    repo,
    runDir,
    runId,
    scenario: loaded.scenario,
    scenarioFile,
    config,
    headed: options.headed,
    interrupted: () => interrupted,
    progress: stderr,
    checkoutKind: null,
  };
  stderr(chalk.dim(`Evidence: ${runDir}`));
  const rounds: CompareRound[] = [];
  try {
    for (let round = 1; round <= repeat; round++) {
      const order: [Role, Role] = round % 2 === 1 ? ['base', 'head'] : ['head', 'base'];
      stderr(chalk.bold(`Round ${round}/${repeat}: ${order.join(' then ')}`));
      const sides: Partial<Record<Role, CompareSide>> = {};
      for (const role of order) {
        const sha = role === 'base' ? base.sha : head.sha;
        const failed = order.map((other) => sides[other]).find((side) => side?.error);
        // A failed side already decides the round; skip the other side's cold install.
        sides[role] = failed
          ? skippedSide(role, sha, round, `Not run: ${failed.role} failed at ${failed.error!.stage}`)
          : await runSide(context, role, sha, round);
      }
      const record: CompareRound = {
        round,
        order,
        base: sides.base!,
        head: sides.head!,
        verdict: judgeRound(observation(sides.base!), observation(sides.head!), expected),
        diffs: [],
      };
      record.diffs = pairScreenshots(runDir, record);
      rounds.push(record);
      if (interrupted || record.verdict.outcome === 'infrastructure' || record.verdict.outcome === 'invalid') break;
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }

  let verdict = summarizeRounds(rounds.map((round) => ({
    base: observation(round.base),
    head: observation(round.head),
    verdict: round.verdict,
  })));
  if (interrupted) {
    verdict = { outcome: 'infrastructure', detail: 'interrupted', reason: 'The comparison was interrupted.' };
  } else {
    let moved = false;
    try {
      moved = resolveCommit(repo, head.ref) !== head.sha || (options.base !== undefined && resolveCommit(repo, base.ref) !== base.sha);
    } catch { moved = true; }
    if (moved) verdict = { outcome: 'stale', detail: 'revision-moved', reason: 'A revision moved during the comparison. Run it again.' };
  }
  for (const round of rounds) {
    for (const side of [round.base, round.head]) {
      for (const reason of side.evidenceWarnings) warnings.push(`Round ${round.round} ${side.role}: ${reason}`);
    }
  }

  const manifest: CompareManifest = {
    kind: 'proofshot-compare',
    schemaVersion: 1,
    createdAt,
    finishedAt: new Date().toISOString(),
    proofshotCommit: PROOFSHOT_COMMIT,
    base,
    head,
    scenario: {
      file: 'scenario.json',
      sha256: createHash('sha256').update(loaded.bytes).digest('hex'),
      ...provenance,
      description: loaded.scenario.description ?? null,
    },
    expected,
    repeat,
    checkout: context.checkoutKind,
    dirtyWorkingTree: dirty,
    isolation: 'Each side: its own checkout at the exact commit (tracked files only), free port, agent-browser session and server process group. The server inherits your environment and HOME so package caches work; the scenario env and PORT are added.',
    rounds,
    outcome: verdict.outcome,
    detail: verdict.detail,
    reason: verdict.reason,
    exitCode: EXIT_CODES[verdict.outcome],
    warnings,
  };
  writeJsonAtomic(path.join(runDir, COMPARE_MANIFEST), manifest);
  writeCompareViewer(runDir, manifest);

  if (options.json) console.log(JSON.stringify({ runDir, viewer: path.join(runDir, COMPARE_VIEWER), ...manifest }, null, 2));
  else printSummary(manifest, runDir);
  return manifest.exitCode;
}

/** Read a compare run's manifest, or null when the directory holds something else. */
export function readCompareManifest(runDir: string): CompareManifest | null {
  const manifestPath = path.join(runDir, COMPARE_MANIFEST);
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const value = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Partial<CompareManifest>;
    return value.kind === 'proofshot-compare' && value.schemaVersion === 1 && Array.isArray(value.rounds) ? value as CompareManifest : null;
  } catch {
    return null;
  }
}
