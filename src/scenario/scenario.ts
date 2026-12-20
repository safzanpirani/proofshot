import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { ReadyCheck } from '../server/start.js';

/** A named check: the unit `compare` judges and `run` reports. */
export type CheckType = 'visible' | 'absent' | 'url' | 'eval' | 'no-console-errors';

export type ScenarioStep =
  | { kind: 'open'; path: string }
  | { kind: 'exec'; args: string[] }
  | { kind: 'wait'; args: string[] }
  | { kind: 'screenshot'; name: string; fullPage: boolean }
  | { kind: 'check'; name: string; type: CheckType; value?: string };

export interface Scenario {
  description?: string;
  /** Command that serves the app on $PORT (ProofShot picks a free port). */
  start?: string;
  /** Legacy: command that serves the app on the fixed `port`. */
  run?: string;
  port?: number;
  url: string;
  ready: ReadyCheck;
  env: Record<string, string>;
  viewports: Array<[number, number]>;
  steps: ScenarioStep[];
  /** Check that must fail on base and pass on head for `compare` to prove a fix. */
  expected?: string;
  failOnConsoleErrors?: boolean;
  failOnServerErrors?: boolean;
}

export class ScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScenarioError';
  }
}

// Check names become screenshot filenames on case-insensitive filesystems.
export const CHECK_NAME = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const LEGACY_CHECKS: Record<string, CheckType> = {
  assertVisible: 'visible',
  assertAbsent: 'absent',
  assertUrl: 'url',
  assertNoConsoleErrors: 'no-console-errors',
};
const CHECK_KEYS: Record<string, CheckType> = {
  visible: 'visible',
  absent: 'absent',
  url: 'url',
  eval: 'eval',
  noConsoleErrors: 'no-console-errors',
};
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV = 'PORT';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function localPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
    throw new ScenarioError(`${field} must be a local path that starts with "/"`);
  }
  return value;
}

function parseStep(raw: unknown, index: number): ScenarioStep {
  const where = `steps[${index}]`;
  if (!isObject(raw)) throw new ScenarioError(`${where} must be an object`);

  for (const [key, type] of Object.entries(LEGACY_CHECKS)) {
    if (!(key in raw)) continue;
    const value = raw[key];
    if (type === 'no-console-errors' ? value !== true : typeof value !== 'string' || !value.trim()) {
      throw new ScenarioError(`${where}.${key} must be ${type === 'no-console-errors' ? 'true' : 'non-empty text'}`);
    }
    const name = raw.check === undefined ? `${type}-${index + 1}` : raw.check;
    return { kind: 'check', name: checkName(name, where), type, ...(typeof value === 'string' ? { value } : {}) };
  }

  if ('check' in raw) {
    const name = checkName(raw.check, where);
    const keys = Object.keys(CHECK_KEYS).filter((key) => key in raw);
    if (keys.length !== 1) {
      throw new ScenarioError(`${where} must give exactly one of ${Object.keys(CHECK_KEYS).join(', ')} with "check"`);
    }
    const type = CHECK_KEYS[keys[0]];
    const value = raw[keys[0]];
    if (type === 'no-console-errors') {
      if (value !== true) throw new ScenarioError(`${where}.noConsoleErrors must be true`);
      return { kind: 'check', name, type };
    }
    if (typeof value !== 'string' || !value.trim()) throw new ScenarioError(`${where}.${keys[0]} must be non-empty text`);
    return { kind: 'check', name, type, value };
  }

  if ('open' in raw) return { kind: 'open', path: localPath(raw.open, `${where}.open`) };

  if ('exec' in raw) {
    const args = raw.exec;
    if (!Array.isArray(args) || args.length === 0 || args.some((arg) => typeof arg !== 'string')) {
      throw new ScenarioError(`${where}.exec must be a non-empty array of agent-browser arguments`);
    }
    if (args.some((arg) => /^@e\d+$/.test(arg))) {
      throw new ScenarioError(`${where}.exec uses a snapshot ref; refs change between runs. Use a CSS selector or "find".`);
    }
    if (['open', 'goto', 'navigate', 'close', 'record', 'screenshot', 'set'].includes(args[0])) {
      throw new ScenarioError(`${where}.exec cannot run "${args[0]}"; use the open or screenshot step, or viewports`);
    }
    return { kind: 'exec', args: args as string[] };
  }

  if ('wait' in raw) {
    const wait = raw.wait;
    if (Number.isInteger(wait) && Number(wait) > 0 && Number(wait) <= 60000) return { kind: 'wait', args: [String(wait)] };
    if (typeof wait === 'string' && wait.trim()) return { kind: 'wait', args: [wait] };
    if (isObject(wait) && typeof wait.text === 'string' && wait.text) return { kind: 'wait', args: ['--text', wait.text] };
    if (isObject(wait) && typeof wait.url === 'string' && wait.url) return { kind: 'wait', args: ['--url', wait.url] };
    throw new ScenarioError(`${where}.wait must be milliseconds (1-60000), a selector, {"text": "..."} or {"url": "..."}`);
  }

  if ('screenshot' in raw) {
    if (typeof raw.screenshot !== 'string' || !/^[\w.-]+$/.test(raw.screenshot)) {
      throw new ScenarioError(`${where}.screenshot must be a file name (letters, digits, ".", "_", "-")`);
    }
    const name = path.extname(raw.screenshot) ? raw.screenshot : `${raw.screenshot}.png`;
    return { kind: 'screenshot', name, fullPage: raw.fullPage !== false };
  }

  throw new ScenarioError(`Unsupported scenario step ${where}: ${JSON.stringify(raw)}`);
}

function checkName(value: unknown, where: string): string {
  if (typeof value !== 'string' || !CHECK_NAME.test(value)) {
    throw new ScenarioError(`${where}.check must be 1-48 lowercase letters, digits and inner hyphens`);
  }
  return value;
}

function parseViewports(value: unknown): Array<[number, number]> {
  if (value === undefined) return [[1280, 720]];
  if (!Array.isArray(value) || value.length === 0 || value.some((viewport) =>
    !Array.isArray(viewport) || viewport.length !== 2 ||
    viewport.some((side) => !Number.isInteger(side) || side < 1 || side > 16384))) {
    throw new ScenarioError('viewports must contain [width, height] pairs from 1 to 16384');
  }
  return value as Array<[number, number]>;
}

function parseReady(value: unknown): ReadyCheck {
  if (value === undefined) return {};
  if (typeof value === 'string') return { path: localPath(value, 'ready') };
  if (!isObject(value)) throw new ScenarioError('ready must be a path or {"path"|"log", "timeoutSec"}');
  const ready: ReadyCheck = {};
  if (value.path !== undefined) ready.path = localPath(value.path, 'ready.path');
  if (value.log !== undefined) {
    if (typeof value.log !== 'string' || !value.log) throw new ScenarioError('ready.log must be a regular expression');
    try { new RegExp(value.log); } catch (error) {
      throw new ScenarioError(`ready.log is not a valid regular expression: ${error instanceof Error ? error.message : error}`);
    }
    ready.log = value.log;
  }
  if (ready.path && ready.log) throw new ScenarioError('ready takes either path or log, not both');
  if (value.timeoutSec !== undefined) {
    if (!Number.isInteger(value.timeoutSec) || Number(value.timeoutSec) < 1 || Number(value.timeoutSec) > 3600) {
      throw new ScenarioError('ready.timeoutSec must be an integer from 1 to 3600');
    }
    ready.timeoutMs = Number(value.timeoutSec) * 1000;
  }
  return ready;
}

function parseEnv(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new ScenarioError('env must be an object of strings');
  for (const [name, entry] of Object.entries(value)) {
    if (!ENV_NAME.test(name) || name === RESERVED_ENV) throw new ScenarioError(`env.${name} is not allowed (ProofShot sets PORT)`);
    if (typeof entry !== 'string') throw new ScenarioError(`env.${name} must be a string`);
  }
  return value as Record<string, string>;
}

/** Validate a parsed scenario. Existing `run` scenarios stay valid. */
export function parseScenario(value: unknown): Scenario {
  if (!isObject(value)) throw new ScenarioError('A scenario must be a JSON object');
  if (value.start !== undefined && value.run !== undefined) throw new ScenarioError('Use start (with $PORT) or run (with port), not both');
  for (const key of ['start', 'run', 'description', 'expected'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || !(value[key] as string).trim())) {
      throw new ScenarioError(`${key} must be non-empty text`);
    }
  }
  if (value.port !== undefined && (!Number.isInteger(value.port) || Number(value.port) < 1 || Number(value.port) > 65535)) {
    throw new ScenarioError('port must be an integer from 1 to 65535');
  }
  if (value.start === undefined && value.port === undefined) {
    throw new ScenarioError('Give start (a command serving on $PORT) or port (a server you already run)');
  }
  if (typeof value.start === 'string' && !/\$\{?PORT\b/.test(value.start)) {
    throw new ScenarioError('start must use $PORT so each run gets its own free port');
  }
  if (!Array.isArray(value.steps)) throw new ScenarioError('steps must be an array');
  const steps = value.steps.map(parseStep);
  const names = steps.filter((step) => step.kind === 'check').map((step) => step.name);
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate) throw new ScenarioError(`Check name "${duplicate}" is used twice`);
  if (value.expected !== undefined && !names.includes(value.expected as string)) {
    throw new ScenarioError(`expected names "${value.expected}", but no step checks it`);
  }
  for (const key of ['failOnConsoleErrors', 'failOnServerErrors'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new ScenarioError(`${key} must be true or false`);
  }
  return {
    description: value.description as string | undefined,
    start: value.start as string | undefined,
    run: value.run as string | undefined,
    port: value.port as number | undefined,
    url: value.url === undefined ? '/' : localPath(value.url, 'url'),
    ready: parseReady(value.ready),
    env: parseEnv(value.env),
    viewports: parseViewports(value.viewports),
    steps,
    expected: value.expected as string | undefined,
    failOnConsoleErrors: value.failOnConsoleErrors as boolean | undefined,
    failOnServerErrors: value.failOnServerErrors as boolean | undefined,
  };
}

export interface LoadedScenario {
  scenario: Scenario;
  path: string;
  bytes: Buffer;
  sha256: string;
}

export function loadScenarioFile(filePath: string): LoadedScenario {
  const resolved = path.resolve(filePath);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(resolved);
  } catch (error) {
    throw new ScenarioError(`Cannot read scenario ${resolved}: ${error instanceof Error ? error.message : error}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf-8'));
  } catch (error) {
    throw new ScenarioError(`Scenario ${resolved} is not valid JSON: ${error instanceof Error ? error.message : error}`);
  }
  return {
    scenario: parseScenario(parsed),
    path: resolved,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

/** Check name as recorded for one viewport; multi-viewport runs prefix the size. */
export function viewportCheckName(name: string, viewport: [number, number], viewportCount: number): string {
  return viewportCount > 1 ? `${viewport[0]}x${viewport[1]}/${name}` : name;
}

export function viewportFileName(name: string, viewport: [number, number], viewportCount: number): string {
  return viewportCount > 1 ? `${viewport[0]}x${viewport[1]}-${name}` : name;
}
