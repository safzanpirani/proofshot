import * as fs from 'fs';
import { execFileSync } from 'child_process';

export type BrowserSource = 'config' | 'env' | 'agent-browser' | 'system' | 'none';

export interface BrowserResolution {
  /** Browser ProofShot expects agent-browser to launch, when known. */
  path: string | null;
  source: BrowserSource;
  /** Path ProofShot passes with --executable-path; null leaves the choice to agent-browser. */
  pass: string | null;
  detail: string;
}

export interface AgentBrowserChromeProbe {
  status: 'pass' | 'fail' | 'unknown';
  path: string | null;
  message: string;
}

const SYSTEM_BROWSERS: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ],
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
};

/**
 * Ask agent-browser which Chrome it would launch. `doctor --offline --quick`
 * skips the network and launch probes, so this costs tens of milliseconds.
 * Versions without `doctor --json` report `unknown`.
 */
export function probeAgentBrowserChrome(
  run: (args: string[]) => string = (args) => execFileSync('agent-browser', args, {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10000,
  }),
): AgentBrowserChromeProbe {
  let output: string;
  try {
    output = run(['doctor', '--offline', '--quick', '--json']);
  } catch (error) {
    // doctor exits 1 when a check fails but still prints its JSON report.
    const stdout = error && typeof error === 'object' && 'stdout' in error ? error.stdout : undefined;
    if (typeof stdout !== 'string' && !Buffer.isBuffer(stdout)) {
      return { status: 'unknown', path: null, message: 'agent-browser doctor is unavailable' };
    }
    output = stdout.toString();
  }
  try {
    const report = JSON.parse(output) as { checks?: Array<{ id?: unknown; status?: unknown; message?: unknown }> };
    const check = report.checks?.find((item) => item.id === 'chrome.installed');
    if (!check || typeof check.message !== 'string') {
      return { status: 'unknown', path: null, message: 'agent-browser doctor did not report a browser' };
    }
    const path = check.message.match(/ at (.+)$/)?.[1]?.trim() ?? null;
    return { status: check.status === 'pass' ? 'pass' : 'fail', path, message: check.message };
  } catch {
    return { status: 'unknown', path: null, message: 'agent-browser doctor printed no JSON report' };
  }
}

export function findSystemBrowser(
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = fs.existsSync,
): string | null {
  return (SYSTEM_BROWSERS[platform] ?? []).find((candidate) => exists(candidate)) ?? null;
}

/**
 * Decide which browser a session uses. An explicit config or
 * AGENT_BROWSER_EXECUTABLE_PATH wins. Otherwise agent-browser picks its own;
 * when it reports that it has none, ProofShot passes an installed system Chrome
 * so agents never need to export the variable by hand.
 */
export function resolveBrowserExecutable(input: {
  configured?: string;
  env?: NodeJS.ProcessEnv;
  probe: () => AgentBrowserChromeProbe;
  system: () => string | null;
}): BrowserResolution {
  if (input.configured) {
    return { path: input.configured, source: 'config', pass: input.configured, detail: 'browser.executablePath in proofshot.config.json' };
  }
  const fromEnv = input.env?.AGENT_BROWSER_EXECUTABLE_PATH;
  if (fromEnv) return { path: fromEnv, source: 'env', pass: null, detail: 'AGENT_BROWSER_EXECUTABLE_PATH' };
  const probe = input.probe();
  if (probe.status === 'pass') return { path: probe.path, source: 'agent-browser', pass: null, detail: probe.message };
  if (probe.status === 'fail') {
    const system = input.system();
    if (system) return { path: system, source: 'system', pass: system, detail: `agent-browser has no browser (${probe.message}); using the installed system browser` };
    return { path: null, source: 'none', pass: null, detail: `${probe.message}. Run "agent-browser install" or set browser.executablePath in proofshot.config.json.` };
  }
  return { path: null, source: 'agent-browser', pass: null, detail: `${probe.message}; agent-browser chooses its browser` };
}

export function resolveSessionBrowser(configured?: string): BrowserResolution {
  return resolveBrowserExecutable({
    configured,
    env: process.env,
    probe: () => probeAgentBrowserChrome(),
    system: () => findSystemBrowser(),
  });
}
