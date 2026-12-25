import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadConfig } from '../utils/config.js';
import { abArgs, setAgentBrowserDefaults } from '../utils/exec.js';
import { loadSession, saveSession, type SessionState } from '../session/state.js';
import { writeJsonAtomic } from '../utils/atomic.js';
import { getConsoleOutputJson } from '../browser/session.js';

const SESSION_LOG_FILENAME = 'session-log.jsonl';
const RESULT_FILENAME = 'result.json';

export interface SessionLogEntry {
  action: string;
  relativeTimeSec: number;
  timestamp: string;
  startedAt: string;
  finishedAt: string;
  exitStatus: number;
  success: boolean;
  stderr?: string;
  resultingUrl?: string;
  screenshot?: { path: string; width: number; height: number };
  assertion?: { type: string; name?: string; expected?: string; passed: boolean; message: string };
  element?: {
    label: string;
    bbox: { x: number; y: number; width: number; height: number };
    viewport: { width: number; height: number };
  };
}

export interface SessionLogReadResult {
  entries: SessionLogEntry[];
  malformedLines: number[];
}

function isSessionLogEntry(value: unknown): value is SessionLogEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as SessionLogEntry;
  return typeof entry.action === 'string' &&
    typeof entry.relativeTimeSec === 'number' && Number.isFinite(entry.relativeTimeSec) &&
    [entry.timestamp, entry.startedAt, entry.finishedAt].every((time) =>
      typeof time === 'string' && Number.isFinite(Date.parse(time))) &&
    Date.parse(entry.finishedAt) >= Date.parse(entry.startedAt) &&
    Number.isInteger(entry.exitStatus) && entry.exitStatus >= 0 &&
    typeof entry.success === 'boolean' && entry.success === (entry.exitStatus === 0) &&
    (entry.assertion === undefined || (entry.assertion !== null &&
      typeof entry.assertion.type === 'string' && typeof entry.assertion.passed === 'boolean' &&
      typeof entry.assertion.message === 'string' && entry.assertion.passed === entry.success));
}

/** Read all complete JSONL records and report malformed lines by 1-based line number. */
export function readSessionLog(sessionDir: string): SessionLogReadResult {
  const logPath = path.join(sessionDir, SESSION_LOG_FILENAME);
  if (!fs.existsSync(logPath)) return { entries: [], malformedLines: [] };

  const entries: SessionLogEntry[] = [];
  const malformedLines: number[] = [];
  const lines = fs.readFileSync(logPath, 'utf-8').split('\n');
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    try {
      const entry: unknown = JSON.parse(line);
      if (!isSessionLogEntry(entry)) throw new Error('Invalid action record');
      entries.push(entry);
    } catch {
      malformedLines.push(index + 1);
    }
  });
  return { entries, malformedLines };
}

/**
 * Load existing session log entries from disk.
 */
export function loadSessionLog(sessionDir: string): SessionLogEntry[] {
  return readSessionLog(sessionDir).entries;
}

/**
 * For screenshot commands, resolve relative paths into the session directory
 * so agents can just say `proofshot exec screenshot step-name`. A name without
 * an extension gets `.png`: agent-browser writes PNG either way, and `stop`, the
 * viewer and `pr` only count `.png` files.
 */
export function resolveScreenshotPath(args: string[], sessionDir: string): string[] {
  if (args[0] !== 'screenshot' || args.length < 2) return args;

  const viewportOnly = args.includes('--viewport-only');
  const normalized = args.filter((arg) => arg !== '--viewport-only');
  const withMode = viewportOnly || normalized.includes('--full') ? normalized : [...normalized, '--full'];
  const optionsWithValues = new Set([
    '--screenshot-dir',
    '--screenshot-format',
    '--screenshot-quality',
  ]);
  const positional: string[] = [];
  for (let index = 1; index < normalized.length; index += 1) {
    const arg = normalized[index];
    if (optionsWithValues.has(arg)) {
      index += 1;
      continue;
    }
    if (!arg.startsWith('-')) positional.push(arg);
  }
  const screenshotPath = positional.at(-1);
  if (!screenshotPath) return withMode;

  const named = path.extname(screenshotPath) ? screenshotPath : `${screenshotPath}.png`;
  const resolved = path.isAbsolute(named) ? named : path.join(sessionDir, named);
  return withMode.map((arg) => arg === screenshotPath ? resolved : arg);
}

function parseBrowserValue(raw: string): unknown {
  let value: unknown = raw;
  for (let index = 0; index < 2 && typeof value === 'string'; index++) {
    try { value = JSON.parse(value); } catch { break; }
  }
  return value;
}

function readPageUrl(sessionName: string): string {
  const value = parseBrowserValue(abArgs(['eval', 'window.location.href'], { session: sessionName }));
  if (typeof value !== 'string') throw new Error('agent-browser returned an invalid page URL');
  return value;
}

export function formatLoggedAction(args: readonly string[]): string {
  const command = args[0]?.toLowerCase();
  if (command === 'fill') {
    return [args[0], args[1], '[REDACTED]'].filter((value) => value !== undefined).join(' ');
  }
  if (command === 'type') {
    const target = args[1]?.match(/^@e\d+$/) ? args[1] : undefined;
    return [args[0], target, '[REDACTED]'].filter((value) => value !== undefined).join(' ');
  }
  return args.join(' ');
}

function redactEnteredValues(value: string, args: readonly string[]): string {
  const command = args[0]?.toLowerCase();
  const entered = command === 'fill'
    ? args.slice(2)
    : command === 'type'
      ? (args[1]?.match(/^@e\d+$/) ? args.slice(2) : args.slice(1))
      : [];
  const values = [...new Set([entered.join(' '), ...entered])]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
  const variants = values.flatMap((item) => {
    const encoded = encodeURIComponent(item);
    return [item, encoded, encoded.replace(/%20/g, '+'), JSON.stringify(item).slice(1, -1)];
  });
  return [...new Set(variants)]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length)
    .reduce((redacted, item) => redacted.split(item).join('[REDACTED]'), value);
}

function redactStderr(stderr: string): string {
  return stderr
    .replace(/(token|password|secret|authorization|cookie)(\s*[:=]\s*)\S+/gi, '$1$2[REDACTED]')
    .slice(0, 4000);
}

function pngDimensions(filePath: string): { width: number; height: number } | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(filePath, 'r');
    const bytes = Buffer.alloc(24);
    if (fs.readSync(descriptor, bytes, 0, bytes.length, 0) !== bytes.length ||
      !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      bytes.toString('ascii', 12, 16) !== 'IHDR') return undefined;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  } catch { return undefined; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function appendLog(sessionDir: string, entry: SessionLogEntry): void {
  fs.appendFileSync(path.join(sessionDir, SESSION_LOG_FILENAME), JSON.stringify(entry) + '\n', { mode: 0o600 });
}

function runAssertion(args: string[], session: SessionState): NonNullable<SessionLogEntry['assertion']> {
  const type = args[1]?.trim() || 'unknown';
  const expected = args.slice(2).join(' ').trim();
  let passed = false;
  let message = '';
  if (type === 'visible' || type === 'absent') {
    if (!expected) return { type, passed: false, message: `assert ${type} requires text` };
    const script = `(() => {
      const wanted = ${JSON.stringify(expected)};
      const matches = [...document.querySelectorAll('body *')].filter((element) => element.textContent?.includes(wanted));
      // A matching descendant also makes every intermediate parent match.
      // Mark direct parents once instead of comparing every pair of matches.
      const matchedParents = new Set(matches.map((element) => element.parentElement));
      const smallest = matches.filter((element) => !matchedParents.has(element));
      const visible = (element) => {
        if (typeof element.checkVisibility === 'function') {
          return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
        }
        for (let current = element; current; current = current.parentElement) {
          const style = getComputedStyle(current);
          if (current.hidden || style.display === 'none' || style.visibility === 'hidden' ||
              style.visibility === 'collapse' || style.contentVisibility === 'hidden' || Number(style.opacity) === 0) return false;
        }
        return element.getClientRects().length > 0;
      };
      return smallest.some(visible);
    })()`;
    const visible = parseBrowserValue(abArgs(['eval', script], { session: session.sessionName }));
    if (typeof visible !== 'boolean') throw new Error('agent-browser returned malformed visibility data');
    passed = type === 'visible' ? visible : !visible;
    message = `${JSON.stringify(expected)} was ${visible ? 'visible' : 'not visible'}`;
  } else if (type === 'url') {
    if (!expected) return { type, passed: false, message: 'assert url requires a non-empty URL fragment' };
    const url = readPageUrl(session.sessionName);
    passed = url.includes(expected);
    message = `URL was ${url}`;
  } else if (type === 'no-console-errors') {
    if (expected) return { type, expected, passed: false, message: 'assert no-console-errors does not accept a value' };
    const errors = abArgs(['errors'], { session: session.sessionName });
    const messages = getConsoleOutputJson(session.sessionName).filter((item) => item.type === 'error');
    passed = (!errors.trim() || errors.trim() === 'No errors') && messages.length === 0;
    message = passed ? 'No console errors were captured' : 'Console errors were captured';
  } else if (type === 'eval') {
    if (!expected) return { type, passed: false, message: 'assert eval requires a JavaScript expression' };
    const value = parseBrowserValue(abArgs(['eval', expected], { session: session.sessionName }));
    passed = value === true;
    message = `Expression returned ${JSON.stringify(value) ?? 'undefined'}`;
  } else {
    return {
      type,
      ...(expected ? { expected } : {}),
      passed: false,
      message: `Unknown assertion ${JSON.stringify(type)}. Use visible, absent, url, eval, or no-console-errors.`,
    };
  }
  return { type, expected: expected || undefined, passed, message };
}

export function materializeCurlInput(args: string[]): {
  args: string[];
  cleanup: () => void;
} {
  const curlIndex = args.indexOf('--curl');
  const sourcePath = curlIndex >= 0 ? args[curlIndex + 1] : undefined;
  if (
    args[0] !== 'cookies' ||
    args[1] !== 'set' ||
    !sourcePath?.startsWith('/dev/fd/')
  ) {
    return { args, cleanup: () => {} };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proofshot-curl-'));
  const materializedPath = path.join(tempDir, 'cookies.txt');
  try {
    fs.copyFileSync(sourcePath, materializedPath);
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
  return {
    args: args.map((arg, index) => (
      index === curlIndex + 1 ? materializedPath : arg
    )),
    cleanup: () => fs.rmSync(tempDir, { recursive: true, force: true }),
  };
}

/**
 * Parse an element ref (@eN) from command args.
 */
function parseElementRef(args: string[]): string | null {
  return args[1]?.match(/^@e\d+$/)?.[0] ?? null;
}

/**
 * Capture element bounding box and label before action execution.
 *
 * Resolve the exact ref through the browser instead of reconstructing a selector
 * from its ID or text. Overlay metadata is optional and must not delay an action
 * with a chain of long retries. These reads do not invalidate snapshot refs.
 */
function captureElementData(
  ref: string,
  viewport: { width: number; height: number },
  sessionName?: string,
): SessionLogEntry['element'] | null {
  try {
    const options = { session: sessionName, timeoutMs: 1500 };
    const raw = JSON.parse(abArgs(['get', 'box', ref, '--json'], options));
    const bbox = raw?.data ?? raw;
    if (raw?.success === false || !bbox ||
      ![bbox.x, bbox.y, bbox.width, bbox.height].every((value) => typeof value === 'number' && Number.isFinite(value)) ||
      bbox.width <= 0 || bbox.height <= 0) return null;
    let label = '';
    try {
      const text = JSON.parse(abArgs(['get', 'text', ref, '--json'], options));
      if (typeof text?.data?.text === 'string') label = text.data.text;
    } catch { /* a label is optional */ }

    return {
      label: label || '',
      bbox: { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height },
      viewport,
    };
  } catch {
    return null;
  }
}

/**
 * Check if the action is ref-targeted (click, fill, type with @eN).
 */
function isRefTargetedAction(args: string[]): boolean {
  const cmd = args[0]?.toLowerCase();
  return (cmd === 'click' || cmd === 'fill' || cmd === 'type') && parseElementRef(args) !== null;
}

export interface ActionResult {
  exitStatus: number;
  success: boolean;
  /** Text agent-browser printed, or the assertion message. */
  output: string;
  /** Redacted error text when the action itself failed. */
  error?: string;
  /** Redacted stdout/stderr from a failed agent-browser call. */
  failedStdout?: string;
  failedStderr?: string;
  hint?: string | null;
  assertion?: NonNullable<SessionLogEntry['assertion']>;
}

/**
 * Run one agent-browser command or ProofShot assertion inside a session and
 * append its outcome to session-log.jsonl. Never prints and never touches
 * process.exitCode, so `exec`, `run` and `compare` share one action path.
 *
 * 1. Resolve screenshot paths into the session dir
 * 2. For ref-targeted actions, capture element bbox + label BEFORE execution
 * 3. Pass through to agent-browser (or evaluate the assertion locally)
 * 4. If action was `set viewport`, verify it and update cached viewport state
 * 5. Append the outcome to session-log.jsonl (and result.json for assertions)
 */
export function executeAction(
  args: string[],
  session: SessionState | null,
  options: { checkName?: string } = {},
): ActionResult {
  const action = formatLoggedAction(args);
  const materialized = materializeCurlInput(args);

  // Resolve args (screenshot path rewriting)
  let resolvedArgs = materialized.args;
  if (session) {
    resolvedArgs = resolveScreenshotPath(resolvedArgs, session.sessionDir);
  }

  // Capture element data BEFORE execution (element may be gone after click navigation)
  let elementData: SessionLogEntry['element'] | undefined;
  if (session && isRefTargetedAction(args)) {
    const ref = parseElementRef(args)!;
    const viewport = session.viewport || { width: 1280, height: 720 };
    const captured = captureElementData(ref, viewport, session.sessionName);
    if (captured) elementData = captured;
  }

  const started = new Date();
  const result: ActionResult = { exitStatus: 0, success: false, output: '' };
  let capturedStderr = '';
  let assertion: NonNullable<SessionLogEntry['assertion']> | undefined;

  try {
    if (args[0] === 'assert' && session) {
      assertion = runAssertion(args, session);
      if (options.checkName) assertion = { ...assertion, name: options.checkName };
      result.output = assertion.message;
    } else {
      result.output = abArgs(resolvedArgs, { timeoutMs: 60000, session: session?.sessionName });
    }
    // Verification belongs to the action outcome, before logging or printing success.
    if (session && args[0] === 'set' && args[1] === 'viewport') {
      const requestedWidth = Number(args[2]);
      const requestedHeight = Number(args[3]);
      const actualViewport = settleViewport(session.sessionName, requestedWidth, requestedHeight, resolvedArgs);
      if (actualViewport) {
        session.viewport = actualViewport;
        session.viewportChanges.push({ ...actualViewport, timestamp: new Date().toISOString() });
        saveSession(session);
      }
      if (!actualViewport || actualViewport.width !== requestedWidth || actualViewport.height !== requestedHeight) {
        throw new Error(`Viewport remained ${actualViewport?.width ?? 'undefined'}x${actualViewport?.height ?? 'undefined'}; requested ${requestedWidth}x${requestedHeight}.`);
      }
    }
    result.success = assertion ? assertion.passed : true;
    if (assertion && !assertion.passed) result.exitStatus = 1;
  } catch (error: any) {
    const processError = error?.cause ?? error;
    const stderr = processError?.stderr?.toString?.() || '';
    const storedError = stderr || ((args[0] === 'fill' || args[0] === 'type')
      ? 'Browser command failed'
      : error?.message || 'Unknown error');
    capturedStderr = redactStderr(redactEnteredValues(storedError, args));
    result.exitStatus = processError?.status || 1;
    result.success = false;
    result.error = capturedStderr;
    const stdout = processError?.stdout?.toString?.() || '';
    if (stdout) result.failedStdout = redactEnteredValues(stdout, args);
    if (stderr) result.failedStderr = redactEnteredValues(stderr, args);
    result.hint = describeSelectorSyntaxError(args, stderr);
  } finally {
    materialized.cleanup();
    if (session) {
      const finished = new Date();
      const entry: SessionLogEntry = {
        action,
        timestamp: started.toISOString(),
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        relativeTimeSec: parseFloat(((started.getTime() - new Date(session.startedAt).getTime()) / 1000).toFixed(1)),
        exitStatus: result.exitStatus,
        success: result.success,
        ...(capturedStderr ? { stderr: capturedStderr } : {}),
        ...(elementData ? { element: elementData } : {}),
        ...(assertion ? { assertion } : {}),
      };
      try {
        entry.resultingUrl = redactEnteredValues(readPageUrl(session.sessionName), args);
      } catch { /* browser unavailable */ }
      if (args[0] === 'screenshot') {
        const screenshotPath = resolvedArgs.find((arg) => arg.endsWith('.png'));
        const dimensions = screenshotPath ? pngDimensions(screenshotPath) : undefined;
        if (screenshotPath && dimensions) entry.screenshot = { path: screenshotPath, ...dimensions };
      }
      appendLog(session.sessionDir, entry);
      if (assertion) {
        const assertions = loadSessionLog(session.sessionDir).filter((item) => item.assertion).map((item) => item.assertion);
        writeJsonAtomic(path.join(session.sessionDir, RESULT_FILENAME), { assertions, passed: assertions.every((item) => item?.passed) });
      }
    }
  }
  if (assertion) result.assertion = assertion;
  return result;
}

/**
 * proofshot exec <agent-browser-args...>
 *
 * Finds the active session, runs the action through `executeAction`, prints
 * agent-browser's output, and exits with the action's status.
 */
export async function execCommand(args: string[], options: { checkName?: string } = {}): Promise<void> {
  const config = loadConfig();
  setAgentBrowserDefaults({ configPath: config.browser.configPath });
  const session = loadSession(path.resolve(config.output));

  if (session && !session.recordingActive) {
    console.error(
      'Error: Session has no active recording. Video capture is required.\n' +
        'Run "proofshot stop" to end this session, then start a new one.',
    );
    process.exit(1);
  }

  const result = executeAction(args, session, options);
  if (result.assertion && !result.assertion.passed) {
    process.stderr.write(`Error: ${result.output}\n`);
  } else if (result.error !== undefined) {
    if (result.failedStdout) process.stdout.write(result.failedStdout);
    if (result.failedStderr) process.stderr.write(result.failedStderr);
    else process.stderr.write(`Error: ${result.error}\n`);
    if (result.hint) process.stderr.write(result.hint);
  } else if (result.output.trim()) {
    process.stdout.write(result.output);
    if (!result.output.endsWith('\n')) process.stdout.write('\n');
  }
  if (result.exitStatus) process.exitCode = result.exitStatus;
}

/** Read the live viewport once; null when the browser cannot answer. */
function readViewport(sessionName: string): { width: number; height: number } | null {
  try {
    const vpJson = abArgs(['eval', 'JSON.stringify({width: window.innerWidth, height: window.innerHeight})'], {
      session: sessionName,
    });
    const vp = parseBrowserValue(vpJson) as { width?: unknown; height?: unknown };
    if (!vp || typeof vp.width !== 'number' || typeof vp.height !== 'number' || !Number.isInteger(vp.width) || !Number.isInteger(vp.height)) return null;
    return { width: vp.width, height: vp.height };
  } catch {
    return null;
  }
}

/**
 * agent-browser drops `set viewport` about half the time while a recording is
 * active (0.35, 0.36), and re-issuing the identical size is ignored as well.
 * Some drops show the new size for a few milliseconds before the old one
 * returns, so a size counts only once it has held for `holdMs`.
 * A retry resizes to a neighbouring size and then, after a pause, to the
 * requested one. Without the pause it lands in half the tries, with it in six
 * of seven, so five tries in all are enough.
 */
function settleViewport(
  sessionName: string,
  width: number,
  height: number,
  setArgs: readonly string[],
): { width: number; height: number } | null {
  const tries = 5;
  const deadlineMs = 750;
  const stepMs = 150;
  const holdMs = 300;
  const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  let last: { width: number; height: number } | null = null;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    const started = Date.now();
    let matchedAt: number | null = null;
    while (matchedAt !== null || Date.now() - started < deadlineMs) {
      last = readViewport(sessionName);
      if (last?.width !== width || last.height !== height) matchedAt = null;
      else if (matchedAt === null) matchedAt = Date.now();
      else if (Date.now() - matchedAt >= holdMs) return last;
      pause(stepMs);
    }
    if (attempt < tries) {
      try {
        const nudge = setArgs.map((arg, index) => (index === 2 ? String(width + 1) : index === 3 ? String(height + 1) : arg));
        abArgs(nudge, { timeoutMs: 60000, session: sessionName });
        pause(holdMs);
        abArgs(setArgs, { timeoutMs: 60000, session: sessionName });
      } catch {
        return last;
      }
    }
  }
  return last;
}

/** Playwright-style engine prefixes that agent-browser's selectors do not accept. */
const PLAYWRIGHT_SELECTOR_PREFIXES = ['text=', 'role=', 'label=', 'placeholder=', 'alt=', 'title=', 'testid='];

/**
 * agent-browser reports a missing element the same way whether the selector was
 * wrong or the element genuinely isn't there. Agents read that as "the page is
 * gone" and re-navigate, which never helps. When the selector is Playwright
 * syntax, say so and give the two forms that do work.
 */
export function describeSelectorSyntaxError(args: string[], stderr: string): string | null {
  if (!/not found/i.test(stderr)) return null;

  const command = args[0]?.toLowerCase();
  if (command !== 'click' && command !== 'fill' && command !== 'type' && command !== 'hover') {
    return null;
  }

  const selector = args[1];
  if (!selector) return null;

  const prefix = PLAYWRIGHT_SELECTOR_PREFIXES.find((candidate) => selector.startsWith(candidate));
  if (!prefix) return null;

  const locator = prefix.slice(0, -1);
  const value = selector.slice(prefix.length);

  return (
    `\nHint: "${selector}" is Playwright selector syntax, which agent-browser does not accept.\n` +
    `The page is probably fine — re-navigating will not fix this. Use either:\n` +
    `  proofshot exec find ${locator} ${value} ${command}\n` +
    `  proofshot exec snapshot -i    # then target the @eN ref it prints\n`
  );
}
