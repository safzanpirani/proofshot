import { describe, expect, it } from 'vitest';
import { parseScenario, ScenarioError } from './scenario.js';

describe('parseScenario', () => {
  it('keeps an existing run scenario valid and names its legacy assertions by position', () => {
    const scenario = parseScenario({
      run: 'npm run dev',
      port: 5173,
      url: '/',
      viewports: [[390, 844], [1280, 720]],
      steps: [{ assertVisible: 'Todos' }, { screenshot: 'home.png', fullPage: false }, { assertNoConsoleErrors: true }],
      failOnConsoleErrors: true,
    });
    expect(scenario.steps).toEqual([
      { kind: 'check', name: 'visible-1', type: 'visible', value: 'Todos' },
      { kind: 'screenshot', name: 'home.png', fullPage: false },
      { kind: 'check', name: 'no-console-errors-3', type: 'no-console-errors' },
    ]);
  });

  it('parses a compare scenario with named checks, stable selectors, ready and env', () => {
    const scenario = parseScenario({
      start: 'npm ci && npm run dev -- --port $PORT --strictPort',
      ready: { path: '/', timeoutSec: 300 },
      env: { VITE_API: 'http://127.0.0.1:9' },
      expected: 'saved-status',
      steps: [
        { open: '/settings' },
        { exec: ['fill', '#name', 'Ada'] },
        { exec: ['find', 'role', 'button', 'click', '--name', 'Save'] },
        { wait: { text: 'Saved' } },
        { check: 'saved-status', visible: 'Saved' },
        { check: 'name-kept', eval: "document.querySelector('#name').value === 'Ada'" },
      ],
    });
    expect(scenario.expected).toBe('saved-status');
    expect(scenario.viewports).toEqual([[1280, 720]]);
    expect(scenario.ready).toEqual({ path: '/', timeoutMs: 300000 });
    expect(scenario.steps[3]).toEqual({ kind: 'wait', args: ['--text', 'Saved'] });
  });

  it.each([
    [{ start: 'npm run dev', steps: [] }, /must use \$PORT/],
    [{ start: 'vite --port $PORT', steps: [{ exec: ['click', '@e3'] }] }, /snapshot ref/],
    [{ start: 'vite --port $PORT', steps: [{ exec: ['open', 'https://example.com'] }] }, /cannot run "open"/],
    [{ start: 'vite --port $PORT', expected: 'saved', steps: [{ check: 'other', visible: 'x' }] }, /no step checks it/],
    [{ start: 'vite --port $PORT', steps: [{ check: 'a', visible: 'x' }, { check: 'a', absent: 'y' }] }, /used twice/],
    [{ start: 'vite --port $PORT', steps: [{ check: 'Bad Name', visible: 'x' }] }, /lowercase/],
    [{ start: 'vite --port $PORT', env: { PORT: '1' }, steps: [] }, /ProofShot sets PORT/],
    [{ start: 'vite --port $PORT', ready: { path: '/', log: 'ready' }, steps: [] }, /either path or log/],
    [{ steps: [] }, /Give start/],
  ])('rejects an invalid scenario (%#)', (input, message) => {
    expect(() => parseScenario(input)).toThrow(ScenarioError);
    expect(() => parseScenario(input)).toThrow(message);
  });
});
