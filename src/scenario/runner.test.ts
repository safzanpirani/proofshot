import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../session/state.js';
import type { ActionResult } from '../commands/exec.js';
import { runScenarioSteps } from './runner.js';
import { parseScenario } from './scenario.js';

const session = { sessionName: 'proofshot-test', sessionDir: '/tmp/proofshot-test' } as SessionState;
const ok: ActionResult = { exitStatus: 0, success: true, output: '' };

describe('runScenarioSteps', () => {
  const scenario = parseScenario({
    start: 'vite --port $PORT',
    viewports: [[390, 844], [1280, 720]],
    steps: [
      { check: 'saved-status', visible: 'Saved' },
      { exec: ['click', '#next'] },
      { check: 'next-page', url: '/next' },
    ],
  });

  it('records failed checks, captures a screenshot per check and names both per viewport', () => {
    const act = vi.fn((args: string[], options?: { checkName?: string }): ActionResult => args[0] === 'assert'
      ? { exitStatus: 1, success: false, output: 'not visible', assertion: { type: args[1], name: options?.checkName, passed: false, message: 'not visible' } }
      : ok);

    const result = runScenarioSteps(session, scenario, 'http://localhost:4000', { captureChecks: true }, act);

    expect(result.failure).toBeUndefined();
    expect(result.checks.map((check) => [check.name, check.passed, check.screenshot])).toEqual([
      ['390x844/saved-status', false, '390x844-check-saved-status.png'],
      ['390x844/next-page', false, '390x844-check-next-page.png'],
      ['1280x720/saved-status', false, '1280x720-check-saved-status.png'],
      ['1280x720/next-page', false, '1280x720-check-next-page.png'],
    ]);
    expect(act).toHaveBeenCalledWith(['open', 'http://localhost:4000/'], undefined);
  });

  it('stops at a failed action so later checks never run against the wrong state', () => {
    const act = vi.fn((args: string[]): ActionResult => args[0] === 'click'
      ? { exitStatus: 1, success: false, output: '', error: 'Element not found: #next' }
      : args[0] === 'assert'
        ? { ...ok, assertion: { type: args[1], passed: true, message: 'ok' } }
        : ok);

    const result = runScenarioSteps(session, scenario, 'http://localhost:4000', {}, act);

    expect(result.checks.map((check) => check.name)).toEqual(['390x844/saved-status']);
    expect(result.failure).toEqual({ step: '[390x844] click #next', message: 'Element not found: #next' });
  });

  it('treats an assertion that could not be evaluated as a failed step, not a failed check', () => {
    const act = vi.fn((args: string[]): ActionResult => args[0] === 'assert'
      ? { exitStatus: 1, success: false, output: '', error: 'Browser command failed: eval' }
      : ok);

    const result = runScenarioSteps(session, scenario, 'http://localhost:4000', {}, act);

    expect(result.checks).toEqual([]);
    expect(result.failure?.step).toContain('check saved-status');
  });
});
