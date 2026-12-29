import * as path from 'path';
import * as fs from 'fs';
import { createHash, randomUUID } from 'crypto';
import chalk from 'chalk';
import { execSync } from 'child_process';
import { loadConfig, type ProofShotConfig } from '../utils/config.js';
import { ab, abArgs, setAgentBrowserDefaults } from '../utils/exec.js';
import { ensureDevServer, type ReadyCheck } from '../server/start.js';
import { closeBrowser, openBrowser } from '../browser/session.js';
import { resolveSessionBrowser } from '../browser/executable.js';
import { startRecording, stopRecording } from '../browser/capture.js';
import { ensureOutputDir, generateTimestamp, generateSessionDirName } from '../artifacts/bundle.js';
import { isPortOpen } from '../utils/port.js';
import {
  saveSession,
  hasActiveSession,
  clearSession,
  acquireSessionStartLock,
  generateAgentBrowserSessionName,
  releaseSessionStartLock,
  type SessionStartLock,
  type SessionState,
  writeSessionPointer,
  loadSession,
} from '../session/state.js';
import { writeMetadata } from '../session/metadata.js';
import { getProcessIdentity, processIdentityMatches, terminateOwnedProcessTree } from '../utils/process.js';
import { PROOFSHOT_COMMIT } from '../version.js';
import { consoleReporter, type Reporter } from '../utils/reporter.js';

export interface StartOptions {
  description?: string;
  port?: number;
  run?: string;
  headed?: boolean;
  output?: string;
  url?: string;
  /** Accepted for old scripts. Stale sessions are now cleared automatically. */
  force?: boolean;
  takePort?: boolean;
  scenarioManifest?: string;
  /** Directory for git provenance and the server command. Defaults to process.cwd(). */
  cwd?: string;
  /** Use this configuration instead of loading proofshot.config.json from cwd. */
  config?: ProofShotConfig;
  /** Directory holding .session.json and the start lock. Defaults to config.output. */
  stateRoot?: string;
  /** Exact session directory; must sit inside the output directory. */
  sessionDir?: string;
  /** Environment for the server command. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  ready?: ReadyCheck;
  reporter?: Reporter;
}

export type StartStage = 'state' | 'server' | 'browser' | 'recording';

export type StartOutcome =
  | { ok: true; session: SessionState }
  | { ok: false; stage: StartStage; reason: string; sessionDir?: string };

export function parseChangedFiles(status: string): string[] {
  const output = status.trimEnd();
  return output ? output.split('\n').map((line) => line.slice(3).trim()).filter(Boolean) : [];
}

export function hashWorkingTreeDiff(trackedDiff: Buffer, untrackedFiles: string[], cwd = process.cwd()): string {
  const hash = createHash('sha256').update(trackedDiff);
  for (const file of [...untrackedFiles].sort()) {
    const filePath = path.resolve(cwd, file);
    const stat = fs.lstatSync(filePath);
    hash.update('\0untracked\0').update(file).update('\0');
    if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(filePath));
    else if (stat.isFile()) hash.update(fs.readFileSync(filePath));
  }
  return hash.digest('hex');
}

/** Port named by an explicit --url, when it points at this machine. */
export function portFromUrl(url: string): number | undefined {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  const local = ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(parsed.hostname);
  if (!local) return undefined;
  if (parsed.port) return Number(parsed.port);
  return parsed.protocol === 'https:' ? 443 : 80;
}

interface GitProvenance {
  branch: string;
  commitSha: string;
  dirty: boolean;
  changedFiles: string[];
  diffHash: string | null;
}

function readGitProvenance(cwd: string): GitProvenance {
  const git = { encoding: 'utf-8' as const, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], cwd };
  const provenance: GitProvenance = { branch: '', commitSha: '', dirty: false, changedFiles: [], diffHash: null };
  try {
    provenance.branch = execSync('git branch --show-current', git).trim();
  } catch { /* Non-fatal outside a git repo. */ }
  try {
    const status = execSync('git status --porcelain', git).trimEnd();
    provenance.dirty = Boolean(status);
    provenance.changedFiles = parseChangedFiles(status);
    if (provenance.dirty) {
      const diff = execSync('git diff HEAD --binary', { ...git, encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 });
      const untrackedOutput = execSync('git ls-files --others --exclude-standard -z', {
        ...git,
        encoding: 'buffer',
        maxBuffer: 50 * 1024 * 1024,
      });
      const untrackedFiles = untrackedOutput.toString('utf-8').split('\0').filter(Boolean).sort();
      provenance.diffHash = hashWorkingTreeDiff(diff, untrackedFiles, cwd);
    }
  } catch { /* git provenance remains unavailable */ }
  try {
    provenance.commitSha = execSync('git rev-parse HEAD', git).trim();
  } catch { /* Non-fatal outside a git repo. */ }
  return provenance;
}

/**
 * A --run command that says $PORT gets the session's port, as a scenario's
 * start does. Any other command keeps the caller's environment: a dev script
 * may start several servers, and PORT would send them all to one port.
 */
function serverEnv(command: string, port: number): NodeJS.ProcessEnv | undefined {
  return /\$(?:PORT\b|\{PORT\b)/.test(command) ? { ...process.env, PORT: String(port) } : undefined;
}

/**
 * True when a saved session still owns a live browser or server. Any browser
 * command would launch a fresh browser for a dead session, so ask agent-browser
 * which sessions are running instead; when it cannot say, assume alive.
 */
function sessionResourcesAlive(session: SessionState): boolean {
  try {
    const listed = JSON.parse(abArgs(['session', 'list', '--json'], { timeoutMs: 5000 })) as { data?: { sessions?: unknown } };
    const sessions = listed.data?.sessions;
    if (!Array.isArray(sessions) || sessions.includes(session.sessionName)) return true;
  } catch {
    return true;
  }
  return session.serverProcess
    ? processIdentityMatches(getProcessIdentity(session.serverProcess.pid), session.serverProcess)
    : false;
}

/**
 * Start a session: optional dev server, browser, recording, saved state.
 * Returns a failure instead of exiting so `run` and `compare` can recover.
 */
export async function startSession(options: StartOptions): Promise<StartOutcome> {
  const out = options.reporter ?? consoleReporter;
  const cwd = options.cwd ?? process.cwd();
  const config = options.config ? structuredClone(options.config) : loadConfig(cwd);
  const defaultOutputDir = path.resolve(options.stateRoot ?? config.output);
  setAgentBrowserDefaults({ configPath: config.browser.configPath });
  if (options.port) config.devServer.port = options.port;
  else if (options.url) {
    // `--url http://localhost:43112/x` already names the port; do not wait on
    // the configured default (3000) for a server that will never listen there.
    const inferred = portFromUrl(options.url);
    if (inferred !== undefined) config.devServer.port = inferred;
  }
  if (options.output) config.output = options.output;
  else config.output = defaultOutputDir;
  if (options.headed !== undefined) config.headless = !options.headed;

  const outputDir = path.resolve(config.output);
  const timestamp = generateTimestamp();
  const sessionRoots = [...new Set([defaultOutputDir, outputDir])];
  let startLock: SessionStartLock;
  try {
    startLock = acquireSessionStartLock(defaultOutputDir);
  } catch (error) {
    const reason = `Could not start a session: ${error instanceof Error ? error.message : error}`;
    out.error(chalk.red('✗') + ` ${reason}`);
    return { ok: false, stage: 'state', reason };
  }
  let startLockReleased = false;
  const releaseStartLock = (): void => {
    if (startLockReleased) return;
    releaseSessionStartLock(startLock);
    startLockReleased = true;
  };
  const activeSessionRoots = sessionRoots.filter((root) => hasActiveSession(root));

  if (activeSessionRoots.length > 0) {
    const existingSessions = activeSessionRoots
      .map((root) => loadSession(root))
      .filter((session, index, sessions): session is SessionState => session !== null && sessions.findIndex((candidate) => candidate?.outputDir === session.outputDir && candidate.sessionName === session.sessionName) === index);
    const live = existingSessions.find(sessionResourcesAlive);
    if (live) {
      releaseStartLock();
      const reason = `A session started at ${live.startedAt} still owns a browser or server. Run "proofshot stop" first.`;
      out.log(chalk.yellow(`⚠ ${reason}`));
      return { ok: false, stage: 'state', reason };
    }
    // Its browser and owned server are gone, so nothing can finish it: clear it.
    for (const root of activeSessionRoots) clearSession(root);
    for (const stale of existingSessions) {
      out.log(chalk.yellow('⚠') + chalk.dim(` Cleared a stale session from ${stale.startedAt}; its browser and server were already gone. Unfinalized evidence: ${stale.sessionDir}`));
    }
  }

  if (!options.run && !(await isPortOpen(config.devServer.port))) {
    releaseStartLock();
    const reason = `Nothing is listening on :${config.devServer.port}. Pass --run "<dev command>" so ProofShot starts the server and records its log, or start the server first.`;
    out.error(chalk.red('✗') + ` ${reason}`);
    return { ok: false, stage: 'server', reason };
  }

  ensureOutputDir(outputDir);

  const sessionDirName = generateSessionDirName(timestamp, options.description || null);
  const sessionDir = options.sessionDir ? path.resolve(options.sessionDir) : path.join(outputDir, sessionDirName);
  // Session names are global to agent-browser, but the start lock covers only one root.
  const sessionName = generateAgentBrowserSessionName(`${timestamp}-${randomUUID().slice(0, 8)}`);
  ensureOutputDir(sessionDir);

  const videoPath = path.join(sessionDir, 'session.webm');
  const serverErrorLog = path.join(sessionDir, 'server.log');
  const provenance = readGitProvenance(cwd);

  writeMetadata(sessionDir, {
    ...provenance,
    startedAt: new Date().toISOString(),
    description: options.description || null,
    proofshotBuildSha: PROOFSHOT_COMMIT,
    scenarioManifest: options.scenarioManifest || null,
  });

  const ownershipToken = randomUUID();
  // Save ownership before the first browser call: even an interrupted start
  // must be recoverable by stop, but exec must not use it as a recording.
  const session: SessionState = {
    schemaVersion: 2, ownershipToken, startedAt: new Date().toISOString(),
    description: options.description || null, outputDir, sessionDir, sessionName, videoPath, serverErrorLog,
    port: config.devServer.port, serverCommand: options.run || null,
    serverAlreadyRunning: true, serverPumpPid: null, serverProcess: null,
    recordingActive: false,
    viewport: { width: config.viewport.width, height: config.viewport.height },
    initialViewport: { width: config.viewport.width, height: config.viewport.height },
    viewportChanges: [], headless: config.headless, deviceScaleFactor: 1, proofshotCommit: PROOFSHOT_COMMIT,
  };
  let browserOpened = false;
  let recordingStarted = false;

  const fail = async (stage: StartStage, reason: string, detail = ''): Promise<StartOutcome> => {
    let cleanupFailed = false;
    if (recordingStarted) {
      try { stopRecording(sessionName); } catch { /* continue releasing other resources */ }
    }
    if (browserOpened) {
      try { closeBrowser(sessionName); } catch (error) {
        cleanupFailed = true;
        out.error(`Could not close ${sessionName}: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (session.serverProcess) {
      try { await terminateOwnedProcessTree(session.serverProcess); } catch (error) {
        cleanupFailed = true;
        out.error(chalk.red('✗') + ` Startup rollback could not stop the server: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (cleanupFailed && browserOpened) {
      out.error(`Run "proofshot stop" to retry cleanup of ${sessionName}.`);
    } else {
      for (const root of sessionRoots) {
        try { clearSession(root); } catch { /* continue releasing other state */ }
      }
    }
    // Failed startup logs and metadata are diagnostic artifacts. Releasing
    // session state must not erase the explanation for the failure.
    out.error(chalk.dim(`Startup diagnostics retained at ${sessionDir}`));
    try { releaseStartLock(); } catch { /* process exit will leave a recoverable stale claim */ }
    out.error(chalk.red('✗') + ` ${reason}${detail}`);
    return { ok: false, stage, reason, sessionDir };
  };

  if (options.run) {
    out.log(chalk.dim(`Starting: ${options.run}`));
    try {
      const serverResult = await ensureDevServer(
        options.run,
        config.devServer.port,
        options.ready?.timeoutMs ?? config.devServer.startupTimeout,
        serverErrorLog,
        { takePort: options.takePort, ownershipToken, cwd, env: options.env ?? serverEnv(options.run, config.devServer.port), ready: options.ready },
      );
      session.serverPumpPid = serverResult.pumpPid;
      session.serverProcess = serverResult.processIdentity;
      session.serverAlreadyRunning = false;
      out.log(chalk.green('✓') + ` Dev server started on :${config.devServer.port}`);
      out.log(chalk.dim(`  Server logs → ${serverErrorLog}`));
    } catch (error) {
      return fail('server', `Failed to start dev server: ${error instanceof Error ? error.message : error}`);
    }
  } else {
    out.log(chalk.yellow('⚠') + chalk.dim(` No --run: the server on :${config.devServer.port} is not ProofShot's, so the proof will have no server log.`));
  }

  const baseUrl = `http://localhost:${config.devServer.port}`;
  const openUrl = options.url || baseUrl;
  const browser = resolveSessionBrowser(config.browser.executablePath);
  const browserConfig = browser.pass ? { ...config.browser, executablePath: browser.pass } : config.browser;
  if (browser.source === 'system') out.log(chalk.dim(`Browser: ${browser.path} (${browser.detail})`));

  try {
    saveSession(session);
    if (outputDir !== defaultOutputDir) writeSessionPointer(defaultOutputDir, outputDir);
  } catch (error) {
    return fail('state', `Failed to save session state: ${error instanceof Error ? error.message : error}`);
  }

  out.log(chalk.dim('Opening browser...'));
  try {
    browserOpened = true;
    openBrowser(openUrl, config.viewport, config.headless, sessionName, browserConfig);
    out.log(chalk.green('✓') + ' Browser ready');
  } catch (error) {
    return fail(
      'browser',
      `Failed to open browser: ${error instanceof Error ? error.message : error}`,
      chalk.dim('\nRun "proofshot doctor" to see which browser agent-browser launches.'),
    );
  }

  const RECORDING_RETRIES = 3;
  const RETRY_DELAY_MS = 2000;
  let lastError: unknown;

  for (let attempt = 1; attempt <= RECORDING_RETRIES; attempt++) {
    try {
      startRecording(videoPath, sessionName);
      recordingStarted = true;
      out.log(chalk.green('✓') + ' Recording started');
      break;
    } catch (error) {
      lastError = error;
      if (attempt < RECORDING_RETRIES) {
        out.log(
          chalk.yellow('⚠') +
            ` Recording failed (attempt ${attempt}/${RECORDING_RETRIES}), retrying in ${RETRY_DELAY_MS / 1000}s...`,
        );
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }

  if (!recordingStarted) {
    return fail(
      'recording',
      `Failed to initialize recording after ${RECORDING_RETRIES} attempts: ${lastError instanceof Error ? lastError.message : lastError}`,
      chalk.dim('\nRecording is required — ProofShot cannot proceed without video capture.') +
        chalk.dim('\nRun "proofshot doctor"; if the port was already in use, stop the old server first.'),
    );
  }

  try {
    session.startedAt = new Date().toISOString();
    session.deviceScaleFactor = readBrowserNumber('window.devicePixelRatio', sessionName) ?? 1;
    session.browserVersion = readBrowserString('navigator.userAgent', sessionName);
    session.agentBrowserVersion = readAgentBrowserVersion();
    session.recordingActive = true;
    saveSession(session);
  } catch (error) {
    return fail('state', `Failed to save session state: ${error instanceof Error ? error.message : error}`);
  }

  out.log('');
  out.log(chalk.green.bold('✅ ProofShot session started'));
  out.log('');
  out.log(`Server:     ${options.run ? chalk.cyan(options.run) : chalk.dim('external')} on :${config.devServer.port}`);
  out.log(`Browser:    ${browser.path ?? 'agent-browser default'} (${config.headless ? 'headless' : 'headed'})`);
  out.log(`Session:    ${chalk.dim(sessionName)}`);
  out.log(`Recording:  ${chalk.dim(videoPath)}`);
  out.log(`Errors log: ${chalk.dim(serverErrorLog)}`);

  if (options.description) {
    out.log(`Verifying:  ${chalk.white(options.description)}`);
  }

  out.log('');
  out.log(chalk.dim('Use proofshot exec to navigate and test:'));
  out.log(chalk.dim('  proofshot exec snapshot -i            # See interactive elements'));
  out.log(chalk.dim('  proofshot exec click @e3              # Click an element'));
  out.log(chalk.dim('  proofshot exec fill @e2 "text"        # Fill a form field'));
  out.log(chalk.dim('  proofshot screenshot step             # Capture a moment (step.png)'));
  out.log('');
  out.log(`When done, run: ${chalk.white('proofshot stop')}`);
  releaseStartLock();
  return { ok: true, session };
}

export async function startCommand(options: StartOptions): Promise<boolean> {
  const outcome = await startSession(options);
  if (!outcome.ok) process.exitCode = 1;
  return outcome.ok;
}

function parseBrowserValue(raw: string): unknown {
  let value: unknown = raw;
  for (let index = 0; index < 2 && typeof value === 'string'; index++) {
    try { value = JSON.parse(value); } catch { break; }
  }
  return value;
}

function readBrowserString(expression: string, sessionName: string): string | null {
  try {
    const value = parseBrowserValue(abArgs(['eval', expression], { session: sessionName }));
    return typeof value === 'string' ? value : null;
  } catch { return null; }
}

function readBrowserNumber(expression: string, sessionName: string): number | null {
  try {
    const value = parseBrowserValue(abArgs(['eval', expression], { session: sessionName }));
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch { return null; }
}

function readAgentBrowserVersion(): string | null {
  try { return ab('--version', 5000); } catch { return null; }
}
