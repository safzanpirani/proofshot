import { describe, expect, it } from 'vitest';
import { EXIT_CODES, judgeRound, summarizeRounds, type SideObservation } from './verdict.js';

const side = (role: 'base' | 'head', checks: Array<[string, boolean]>, extra: Partial<SideObservation> = {}): SideObservation => ({
  role,
  checks: checks.map(([name, passed]) => ({ name, passed })),
  browserVersion: 'Chrome/159',
  ...extra,
});

describe('judgeRound', () => {
  it('proves a fix when only the expected check failed on base and head passes every check', () => {
    const verdict = judgeRound(
      side('base', [['page-loads', true], ['saved-status', false]]),
      side('head', [['page-loads', true], ['saved-status', true]]),
      'saved-status',
    );
    expect(verdict).toMatchObject({ outcome: 'proven', detail: 'proven' });
  });

  it('matches the expected check in every viewport of a multi-viewport scenario', () => {
    const verdict = judgeRound(
      side('base', [['390x844/saved-status', false], ['1280x720/saved-status', false]]),
      side('head', [['390x844/saved-status', true], ['1280x720/saved-status', true]]),
      'saved-status',
    );
    expect(verdict.outcome).toBe('proven');
  });

  it('does not prove a fix when the base also failed an unrelated earlier check', () => {
    const verdict = judgeRound(
      side('base', [['page-loads', false], ['saved-status', false]]),
      side('head', [['page-loads', true], ['saved-status', true]]),
      'saved-status',
    );
    expect(verdict).toMatchObject({ outcome: 'not-proven', detail: 'unrelated-base-failure' });
    expect(verdict.reason).toContain('page-loads');
  });

  it('does not prove a fix when nothing failed on base', () => {
    const verdict = judgeRound(side('base', [['saved-status', true]]), side('head', [['saved-status', true]]), 'saved-status');
    expect(verdict).toMatchObject({ outcome: 'not-proven', detail: 'not-reproduced' });
  });

  it('reports a head that still fails, and a head that regressed a passing base', () => {
    expect(judgeRound(side('base', [['saved-status', false]]), side('head', [['saved-status', false]]), 'saved-status'))
      .toMatchObject({ outcome: 'not-proven', detail: 'still-failing' });
    expect(judgeRound(
      side('base', [['saved-status', true], ['title', true]]),
      side('head', [['saved-status', true], ['title', false]]),
      'saved-status',
    )).toMatchObject({ outcome: 'not-proven', detail: 'regressed' });
  });

  it('does not prove a fix when head skipped the expected check', () => {
    const verdict = judgeRound(
      side('base', [['page-loads', true], ['saved-status', false]]),
      side('head', [['page-loads', true]]),
      'saved-status',
    );
    expect(verdict).toMatchObject({ outcome: 'not-proven', detail: 'check-mismatch' });
    expect(verdict.reason).toContain('Head never ran');
  });

  it('does not prove a fix when head ran the checks in another order', () => {
    const verdict = judgeRound(
      side('base', [['page-loads', true], ['saved-status', false]]),
      side('head', [['saved-status', true], ['page-loads', true]]),
      'saved-status',
    );
    expect(verdict).toMatchObject({ outcome: 'not-proven', detail: 'check-mismatch' });
  });

  it.each(['base', 'head'] as const)('treats an infrastructure error on %s as infrastructure, never as a failing check', (role) => {
    const error = { stage: 'server', message: 'Server exited (code 1) before it was ready' };
    const base = side('base', role === 'base' ? [] : [['saved-status', false]], role === 'base' ? { error } : {});
    const head = side('head', role === 'head' ? [] : [['saved-status', true]], role === 'head' ? { error } : {});
    const verdict = judgeRound(base, head, 'saved-status');
    expect(verdict).toMatchObject({ outcome: 'infrastructure', detail: 'side-failed' });
    expect(verdict.reason).toContain(role === 'base' ? 'Base' : 'Head');
    expect(EXIT_CODES[verdict.outcome]).toBe(2);
  });

  it('reports the side that failed, not the side skipped because of it', () => {
    const verdict = judgeRound(
      side('base', [], { error: { stage: 'skipped', message: 'Not run: head failed at server' } }),
      side('head', [], { error: { stage: 'server', message: 'Server exited (code 1) before it was ready' } }),
      'saved-status',
    );
    expect(verdict.reason).toMatch(/^Head could not run the scenario \(server\)/);
  });

  it('treats a step that failed after the expected check failed as infrastructure', () => {
    const verdict = judgeRound(
      side('base', [['saved-status', false]], { error: { stage: 'step', message: 'click #next: Element not found' } }),
      side('head', [['saved-status', true]]),
      'saved-status',
    );
    expect(verdict.outcome).toBe('infrastructure');
  });

  it('refuses to compare runs from different browser versions', () => {
    const verdict = judgeRound(
      side('base', [['saved-status', false]]),
      side('head', [['saved-status', true]], { browserVersion: 'Chrome/160' }),
      'saved-status',
    );
    expect(verdict).toMatchObject({ outcome: 'infrastructure', detail: 'browser-changed' });
  });
});

describe('summarizeRounds', () => {
  const proven = () => {
    const base = side('base', [['saved-status', false]]);
    const head = side('head', [['saved-status', true]]);
    return { base, head, verdict: judgeRound(base, head, 'saved-status') };
  };

  it('keeps a verdict that every round agrees on', () => {
    expect(summarizeRounds([proven(), proven()])).toMatchObject({ outcome: 'proven' });
  });

  it('marks repeats that disagree as inconsistent', () => {
    const base = side('base', [['saved-status', true]]);
    const head = side('head', [['saved-status', true]]);
    const flaky = { base, head, verdict: judgeRound(base, head, 'saved-status') };
    const verdict = summarizeRounds([proven(), flaky]);
    expect(verdict).toMatchObject({ outcome: 'inconsistent', detail: 'repeat-disagreement' });
    expect(verdict.reason).toContain('Round 2');
    expect(EXIT_CODES[verdict.outcome]).toBe(5);
  });

  it('lets an infrastructure failure in any round win over agreement', () => {
    const base = side('base', [], { error: { stage: 'checkout', message: 'disk full' } });
    const head = side('head', [['saved-status', true]]);
    const broken = { base, head, verdict: judgeRound(base, head, 'saved-status') };
    expect(summarizeRounds([proven(), broken]).outcome).toBe('infrastructure');
  });

  it('maps every outcome to a distinct exit code', () => {
    expect(new Set(Object.values(EXIT_CODES)).size).toBe(Object.keys(EXIT_CODES).length);
    expect(EXIT_CODES).toEqual({ proven: 0, 'not-proven': 1, infrastructure: 2, invalid: 3, stale: 4, inconsistent: 5 });
  });
});
