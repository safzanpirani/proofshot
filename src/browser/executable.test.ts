import { describe, expect, it } from 'vitest';
import { probeAgentBrowserChrome, resolveBrowserExecutable } from './executable.js';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const doctorReport = (status: string, message: string) => JSON.stringify({
  checks: [{ category: 'Chrome', id: 'chrome.installed', status, message }],
});

describe('probeAgentBrowserChrome', () => {
  it('reads the browser agent-browser doctor would launch', () => {
    expect(probeAgentBrowserChrome(() => doctorReport('pass', `Google Chrome 159.0 at ${chrome}`))).toEqual({
      status: 'pass',
      path: chrome,
      message: `Google Chrome 159.0 at ${chrome}`,
    });
  });

  it('reads the report doctor prints when it exits 1 for a missing browser', () => {
    const probe = probeAgentBrowserChrome(() => {
      throw Object.assign(new Error('exit 1'), { stdout: doctorReport('fail', 'Chrome not found') });
    });
    expect(probe).toMatchObject({ status: 'fail', path: null });
  });

  it('reports unknown for an agent-browser without doctor --json', () => {
    expect(probeAgentBrowserChrome(() => { throw new Error('unknown command'); }).status).toBe('unknown');
    expect(probeAgentBrowserChrome(() => 'not json').status).toBe('unknown');
  });
});

describe('resolveBrowserExecutable', () => {
  const failingProbe = () => ({ status: 'fail' as const, path: null, message: 'Chrome not found' });

  it('passes an installed system Chrome when agent-browser has no browser', () => {
    expect(resolveBrowserExecutable({ probe: failingProbe, system: () => chrome })).toMatchObject({
      source: 'system',
      path: chrome,
      pass: chrome,
    });
  });

  it('leaves the choice to agent-browser when it has a browser', () => {
    const resolution = resolveBrowserExecutable({
      probe: () => ({ status: 'pass', path: '/opt/chrome-for-testing/chrome', message: 'ok' }),
      system: () => chrome,
    });
    expect(resolution).toMatchObject({ source: 'agent-browser', path: '/opt/chrome-for-testing/chrome', pass: null });
  });

  it('prefers the configured path, then AGENT_BROWSER_EXECUTABLE_PATH, without probing', () => {
    const probe = () => { throw new Error('must not probe'); };
    expect(resolveBrowserExecutable({ configured: '/custom/chrome', probe, system: () => chrome }))
      .toMatchObject({ source: 'config', pass: '/custom/chrome' });
    expect(resolveBrowserExecutable({ env: { AGENT_BROWSER_EXECUTABLE_PATH: chrome }, probe, system: () => null }))
      .toMatchObject({ source: 'env', path: chrome, pass: null });
  });

  it('reports no browser with a fix when nothing is installed', () => {
    const resolution = resolveBrowserExecutable({ probe: failingProbe, system: () => null });
    expect(resolution.source).toBe('none');
    expect(resolution.detail).toContain('agent-browser install');
  });
});
