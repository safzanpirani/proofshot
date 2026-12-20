import * as fs from 'fs';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { Transform } from 'stream';
import { isPortOpen } from '../utils/port.js';
import {
  findPidsListeningOnPort,
  getProcessIdentity,
  killPids,
  spawnShellCommand,
  terminateProcessTree,
} from '../utils/process.js';

export interface ServerStartResult {
  alreadyRunning: boolean;
  port: number;
  /** PID of the detached log pump owning the dev server, or null if we didn't start one. */
  pumpPid: number | null;
  processIdentity: { pid: number; startTime: string; command: string; ownershipToken: string } | null;
}

/** Read a bounded tail so a noisy startup cannot flood the error message. */
export function readStartupLogTail(logPath: string): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(logPath, 'r');
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 8192));
    const count = fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    let tail = buffer.subarray(0, count).toString('utf-8');
    if (size > buffer.length) tail = tail.slice(tail.indexOf('\n') + 1);
    return tail.trimEnd().split('\n').slice(-20).map((line) => line.replace(/^\d+\t/, '')).join('\n');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Kill whatever process is listening on the given port.
 * Retries up to 3 times to ensure the port is actually freed.
 * Returns true if something was killed.
 */
async function takePort(port: number): Promise<boolean> {
  let killed = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const pids = findPidsListeningOnPort(port);
    if (pids.length > 0) {
      for (const pid of pids) {
        const identity = getProcessIdentity(pid);
        if (!identity) continue;
        try {
          process.kill(pid, 'SIGTERM');
          killed = true;
        } catch { /* process exited */ }
      }
    }

    // Wait for the OS to release the port
    await new Promise((r) => setTimeout(r, 1000));
    if (!(await isPortOpen(port))) return killed;
  }
  const remaining = findPidsListeningOnPort(port);
  if (remaining.length > 0) killed = killPids(remaining) || killed;
  return killed;
}

/**
 * Create a Transform stream that prepends an epoch-ms timestamp to each line.
 * Format: "1720612345678\toriginal line\n"
 */
function createTimestampTransform(): Transform {
  let buffer = '';
  return new Transform({
    transform(chunk, _encoding, callback) {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        this.push(`${Date.now()}\t${line}\n`);
      }
      callback();
    },
    flush(callback) {
      if (buffer) this.push(`${Date.now()}\t${buffer}\n`);
      callback();
    },
  });
}

export interface ReadyCheck {
  /** Wait until GET http://localhost:PORT<path> answers below 400. */
  path?: string;
  /** Wait until a server log line matches this regular expression. */
  log?: string;
  timeoutMs?: number;
  /** Polled while waiting; true abandons the wait (an interrupted compare). */
  shouldStop?: () => boolean;
}

/**
 * Wait for the server the pump runs: an HTTP path, a log line, or (default)
 * an open port. Fails at once when the server process exits first.
 */
export async function waitForServerReady(input: {
  port: number;
  timeoutMs: number;
  logPath: string;
  ready?: ReadyCheck;
  exited: () => number | null | undefined;
}): Promise<void> {
  const deadline = Date.now() + input.timeoutMs;
  const pattern = input.ready?.log ? new RegExp(input.ready.log, 'm') : null;
  let last = 'nothing listening yet';
  while (Date.now() < deadline) {
    const exitCode = input.exited();
    if (exitCode !== undefined) throw new Error(`Server exited (code ${exitCode ?? 'unknown'}) before it was ready`);
    if (input.ready?.shouldStop?.()) throw new Error('Interrupted while waiting for the server');
    if (pattern) {
      let log = '';
      try { log = fs.readFileSync(input.logPath, 'utf-8').replace(/^\d+\t/gm, ''); } catch { /* not written yet */ }
      if (pattern.test(log)) return;
      last = `no log line matched /${input.ready!.log}/`;
    } else if (input.ready?.path) {
      try {
        const response = await fetch(`http://localhost:${input.port}${input.ready.path}`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(2000),
        });
        await response.body?.cancel();
        if (response.status < 400) return;
        last = `GET ${input.ready.path} answered HTTP ${response.status}`;
      } catch (error) {
        last = `GET ${input.ready.path}: ${error instanceof Error ? error.message : error}`;
      }
    } else if (await isPortOpen(input.port)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out after ${Math.round(input.timeoutMs / 1000)}s waiting for the server (${last})`);
}

/**
 * Start a dev server command and wait for it to be ready.
 * Only called when the agent provides a --run command.
 * Pipes stdout/stderr to logPath for server error capture.
 */
export async function ensureDevServer(
  command: string,
  port: number,
  startupTimeout: number,
  logPath: string,
  options: {
    takePort?: boolean;
    ownershipToken: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    ready?: ReadyCheck;
  },
): Promise<ServerStartResult> {
  if (await isPortOpen(port)) {
    const owners = findPidsListeningOnPort(port).map((pid) => getProcessIdentity(pid)).filter(Boolean);
    const ownerText = owners.map((owner) => `PID ${owner!.pid}: ${owner!.command}`).join('\n') || 'owner unavailable';
    if (!options.takePort) {
      throw new Error(`Port ${port} is already in use.\n${ownerText}\nRetry with --take-port to authorize takeover.`);
    }
    const killed = await takePort(port);
    if (killed) {
      process.stderr.write(`Port ${port} was in use — killed existing process\n`);
    }
    // Final check — if still occupied, fail fast with a clear message
    if (await isPortOpen(port)) {
      throw new Error(
        `Port ${port} is still in use after attempting to kill the process.\n` +
          `Manually stop whatever is running on port ${port} and retry.`,
      );
    }
  }

  // Run the server under a detached log pump. Piping its stdio through this
  // process would keep our event loop alive forever -- `proofshot start` never
  // exited, which hung every agent-driven session.
  // tsup emits the pump next to the CLI bundle (dist/bin/); the library bundle
  // lives in dist/src/, so check both rather than assuming one layout.
  const pumpCandidates = [
    new URL('./log-pump.js', import.meta.url),
    new URL('../bin/log-pump.js', import.meta.url),
  ].map((url) => fileURLToPath(url));
  const pumpScript = pumpCandidates.find((candidate) => fs.existsSync(candidate));
  if (!pumpScript) {
    throw new Error(
      `Could not locate log-pump.js (looked in: ${pumpCandidates.join(', ')}). ` +
        'Reinstall proofshot or run "npm run build".',
    );
  }
  const proc = spawn(process.execPath, [pumpScript, `--proofshot-owner=${options.ownershipToken}`, logPath, command], {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    stdio: 'ignore',
    detached: true,
  });
  let exitCode: number | null | undefined;
  proc.once('exit', (code) => { exitCode = code; });

  proc.unref();

  try {
    await waitForServerReady({ port, timeoutMs: startupTimeout, logPath, ready: options.ready, exited: () => exitCode });
  } catch (error) {
    // Clean up the spawned process if it failed to start on the expected port
    try {
      if (proc.pid) terminateProcessTree(proc.pid);
    } catch {
      // Already exited
    }
    const logTail = readStartupLogTail(logPath);
    throw new Error(
      `Failed to start dev server with "${command}" on port ${port}.\n` +
        `Make sure the command is correct and the port is available.\n` +
        `Original error: ${error instanceof Error ? error.message : error}\n` +
        `Server log: ${logPath}` +
        (logTail ? `\nLast server output:\n${logTail}` : '\nNo server output was captured.'),
    );
  }

  // Small delay for stability
  await new Promise((resolve) => setTimeout(resolve, 1000));

  const identity = proc.pid ? getProcessIdentity(proc.pid) : null;
  if (!identity) {
    if (proc.pid) terminateProcessTree(proc.pid);
    throw new Error('Started the dev server pump but could not verify its process identity');
  }
  return {
    alreadyRunning: false,
    port,
    pumpPid: proc.pid ?? null,
    processIdentity: { ...identity, ownershipToken: options.ownershipToken },
  };
}
