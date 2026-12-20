import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from './run.js';

const mocks = vi.hoisted(() => ({
  startSession: vi.fn(),
  executeAction: vi.fn(),
  stopCommand: vi.fn(),
  findFreePort: vi.fn(),
}));

vi.mock('./start.js', () => ({ startSession: mocks.startSession }));
vi.mock('./exec.js', () => ({ executeAction: mocks.executeAction }));
vi.mock('./stop.js', () => ({ stopCommand: mocks.stopCommand }));
vi.mock('../utils/port.js', () => ({ findFreePort: mocks.findFreePort }));

const session = { sessionName: 'proofshot-test', sessionDir: '/tmp/proofshot-test' };
let directory: string;

function writeScenario(scenario: unknown): string {
  const scenarioPath = path.join(directory, 'scenario.json');
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario));
  return scenarioPath;
}

describe('runCommand', () => {
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'proofshot-run-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.startSession.mockResolvedValue({ ok: true, session });
    mocks.executeAction.mockReturnValue({ exitStatus: 0, success: true, output: '' });
    mocks.findFreePort.mockResolvedValue(45123);
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    Object.values(mocks).forEach((mock) => mock.mockReset());
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('aborts without actions or cleanup when start does not acquire a session', async () => {
    mocks.startSession.mockResolvedValue({ ok: false, stage: 'state', reason: 'busy' });

    await runCommand(writeScenario({ port: 3000, viewports: [[1280, 720]], steps: [{ screenshot: 'home.png' }] }));

    expect(process.exitCode).toBe(1);
    expect(mocks.executeAction).not.toHaveBeenCalled();
    expect(mocks.stopCommand).not.toHaveBeenCalled();
  });

  it.each(['set', 'open'])('stops immediately after failed %s setup, even without steps', async (command) => {
    mocks.executeAction.mockImplementation((args: string[]) => args[0] === command
      ? { exitStatus: 1, success: false, output: '', error: `${command} failed` }
      : { exitStatus: 0, success: true, output: '' });

    await runCommand(writeScenario({ port: 3000, url: '/', viewports: [[390, 844], [1280, 720]], steps: [] }));

    expect(mocks.executeAction).toHaveBeenCalledTimes(command === 'set' ? 1 : 2);
    expect(mocks.stopCommand).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });

  it('records every failing check instead of stopping at the first one', async () => {
    mocks.executeAction.mockImplementation((args: string[], _session: unknown, options?: { checkName?: string }) => args[0] === 'assert'
      ? { exitStatus: 1, success: false, output: 'missing', assertion: { type: args[1], name: options?.checkName, passed: false, message: 'missing' } }
      : { exitStatus: 0, success: true, output: '' });

    await runCommand(writeScenario({
      port: 3000,
      steps: [{ assertVisible: 'Saved' }, { check: 'title', visible: 'Settings' }, { screenshot: 'after' }],
    }));

    const asserted = mocks.executeAction.mock.calls.filter(([args]) => args[0] === 'assert');
    expect(asserted.map(([, , options]) => options.checkName)).toEqual(['visible-1', 'title']);
    expect(mocks.executeAction).toHaveBeenCalledWith(['screenshot', 'after.png'], session, undefined);
    expect(mocks.stopCommand).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });

  it('serves a start scenario on a free port passed as $PORT with the scenario env', async () => {
    await runCommand(writeScenario({
      start: 'npm run dev -- --port $PORT',
      env: { API_URL: 'http://127.0.0.1:9' },
      ready: { path: '/health', timeoutSec: 90 },
      steps: [],
    }));

    expect(mocks.startSession).toHaveBeenCalledWith(expect.objectContaining({
      run: 'npm run dev -- --port $PORT',
      port: 45123,
      url: 'http://localhost:45123/',
      env: expect.objectContaining({ PORT: '45123', API_URL: 'http://127.0.0.1:9' }),
      ready: expect.objectContaining({ path: '/health', timeoutMs: 90000 }),
    }));
    expect(process.exitCode).toBeUndefined();
  });
});
