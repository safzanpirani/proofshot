import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCanonicalSkillFiles } from '../utils/skills.js';

const { findConfigPathMock, loadConfigMock, loadSessionMock, findExecutablePathMock, readCommandVersionMock, resolveSessionBrowserMock } =
  vi.hoisted(() => ({
    findConfigPathMock: vi.fn(),
    loadConfigMock: vi.fn(),
    loadSessionMock: vi.fn(),
    findExecutablePathMock: vi.fn(),
    readCommandVersionMock: vi.fn(),
    resolveSessionBrowserMock: vi.fn(),
  }));

vi.mock('../utils/config.js', () => ({
  findConfigPath: findConfigPathMock,
  loadConfig: loadConfigMock,
}));

vi.mock('../session/state.js', () => ({
  loadSession: loadSessionMock,
}));

vi.mock('../utils/process.js', () => ({
  findExecutablePath: findExecutablePathMock,
  readCommandVersion: readCommandVersionMock,
}));

vi.mock('../browser/executable.js', () => ({
  resolveSessionBrowser: resolveSessionBrowserMock,
}));

import { doctorCommand, inspectInstalledSkill } from './doctor.js';
describe('doctorCommand', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    findConfigPathMock.mockReturnValue('/tmp/proofshot.config.json');
    loadConfigMock.mockReturnValue({
      output: './proofshot-artifacts',
      headless: true,
      viewport: { width: 1280, height: 720 },
      devServer: { port: 3000, startupTimeout: 30000 },
      defaultPages: ['/'],
    });
    loadSessionMock.mockReturnValue(null);
    findExecutablePathMock.mockImplementation((name: string) =>
      name === 'agent-browser' ? '/usr/local/bin/agent-browser' : '/opt/homebrew/bin/ffmpeg',
    );
    readCommandVersionMock.mockImplementation((name: string) =>
      name === 'agent-browser' ? 'agent-browser 0.25.3' : 'ffmpeg version 7.0',
    );
    resolveSessionBrowserMock.mockReturnValue({ path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', source: 'agent-browser', pass: null, detail: 'ok' });
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it('prints a diagnostic summary for the current environment', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await doctorCommand();

    const output = logSpy.mock.calls.map(([line]) => String(line)).join('\n');
    expect(output).toContain('ProofShot Doctor');
    expect(output).toContain('agent-browser');
    expect(output).toContain('ffmpeg');
    expect(output).toContain('1280x720');
    expect(output).toContain('proofshot-artifacts');
    expect(output).toContain('✓ no active session');
    expect(readCommandVersionMock).toHaveBeenCalledWith('ffmpeg', ['-version']);
  });

  it('returns a failure status when required runtime tooling is unavailable', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    findExecutablePathMock.mockImplementation((name: string) =>
      name === 'ffmpeg' ? '/opt/homebrew/bin/ffmpeg' : null,
    );
    readCommandVersionMock.mockImplementation((name: string) =>
      name === 'ffmpeg' ? 'ffmpeg version 7.0' : null,
    );

    await doctorCommand({ json: true });

    expect(process.exitCode).toBe(1);
  });
});

describe('doctor browser check', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    findConfigPathMock.mockReturnValue(null);
    loadConfigMock.mockReturnValue({ output: './proofshot-artifacts', headless: true, viewport: { width: 1280, height: 720 }, browser: {} });
    loadSessionMock.mockReturnValue(null);
    findExecutablePathMock.mockReturnValue('/usr/local/bin/tool');
    readCommandVersionMock.mockReturnValue('tool 1.0');
  });
  afterEach(() => { process.exitCode = undefined; vi.restoreAllMocks(); });

  it('fails and names the fix when no browser can be launched', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    resolveSessionBrowserMock.mockReturnValue({ path: null, source: 'none', pass: null, detail: 'Chrome not found. Run "agent-browser install"' });

    await doctorCommand();

    expect(process.exitCode).toBe(1);
    expect(logSpy.mock.calls.map(([line]) => String(line)).join('\n')).toContain('agent-browser install');
  });
});

describe('inspectInstalledSkill', () => {
  let skillDir: string;
  beforeEach(() => { skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proofshot-skill-')); });
  afterEach(() => fs.rmSync(skillDir, { recursive: true, force: true }));

  const install = (agent: string) => {
    for (const file of getCanonicalSkillFiles(agent)) {
      fs.mkdirSync(path.dirname(path.join(skillDir, file.relativePath)), { recursive: true });
      fs.writeFileSync(path.join(skillDir, file.relativePath), file.content);
    }
  };

  it('reports current only when SKILL.md and every bundled reference match', () => {
    install('claude');
    expect(inspectInstalledSkill('claude', skillDir)).toMatchObject({ status: 'current', differingFiles: [], fix: null });
  });

  it('names the differing file and the command that repairs a hand-edited copy', () => {
    install('codex');
    const reference = getCanonicalSkillFiles('codex').find((file) => file.relativePath.startsWith('references/'))!;
    fs.rmSync(path.join(skillDir, reference.relativePath));
    fs.appendFileSync(path.join(skillDir, 'SKILL.md'), '\nlocal note\n');
    expect(inspectInstalledSkill('codex', skillDir)).toMatchObject({
      status: 'divergent',
      differingFiles: ['SKILL.md', reference.relativePath],
      fix: 'proofshot install --only codex --force',
    });
  });
});
