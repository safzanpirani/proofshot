/**
 * The compare verdict. Only an explicit failure of the expected check on base,
 * with every check passing on head, proves a fix. A server that never came up,
 * a crashed step or a missing check says nothing about the behavior.
 */

export type Outcome = 'proven' | 'not-proven' | 'infrastructure' | 'invalid' | 'stale' | 'inconsistent';

export type VerdictDetail =
  | 'proven'
  | 'not-reproduced'
  | 'unrelated-base-failure'
  | 'still-failing'
  | 'regressed'
  | 'check-mismatch'
  | 'side-failed'
  | 'browser-changed'
  | 'duplicate-check'
  | 'repeat-disagreement'
  | 'revision-moved'
  | 'interrupted';

export const EXIT_CODES: Record<Outcome, number> = {
  proven: 0,
  'not-proven': 1,
  infrastructure: 2,
  invalid: 3,
  stale: 4,
  inconsistent: 5,
};

export interface ObservedCheck {
  name: string;
  passed: boolean;
}

export interface SideObservation {
  role: 'base' | 'head';
  checks: ObservedCheck[];
  /** The side could not run its scenario: checkout, server, browser or a step failed. */
  error?: { stage: string; message: string };
  browserVersion?: string | null;
}

export interface Verdict {
  outcome: Outcome;
  detail: VerdictDetail;
  reason: string;
}

/** A check matches the expected name in any viewport (`WxH/name`). */
export function isExpectedCheck(name: string, expected: string): boolean {
  return name === expected || name.endsWith(`/${expected}`);
}

const label = (role: 'base' | 'head') => (role === 'base' ? 'Base' : 'Head');

export function judgeRound(base: SideObservation, head: SideObservation, expected: string): Verdict {
  // A side skipped because the other failed is not the cause; report the real failure.
  const failed = [base, head].filter((side) => side.error).sort((a, b) => Number(a.error!.stage === 'skipped') - Number(b.error!.stage === 'skipped'))[0];
  if (failed?.error) {
    return {
      outcome: 'infrastructure',
      detail: failed.error.stage === 'interrupted' ? 'interrupted' : 'side-failed',
      reason: `${label(failed.role)} could not run the scenario (${failed.error.stage}): ${failed.error.message}`,
    };
  }
  for (const side of [base, head]) {
    const names = side.checks.map((check) => check.name);
    const duplicate = names.find((name, index) => names.indexOf(name) !== index);
    if (duplicate) {
      return { outcome: 'invalid', detail: 'duplicate-check', reason: `${label(side.role)} recorded check "${duplicate}" twice.` };
    }
  }
  const sameChecks = base.checks.length === head.checks.length &&
    base.checks.every((check, index) => check.name === head.checks[index]?.name);
  const ranExpected = (side: SideObservation) => side.checks.some((check) => isExpectedCheck(check.name, expected));
  if (!sameChecks || !ranExpected(base) || !ranExpected(head)) {
    const missing = [base, head].find((side) => !ranExpected(side));
    return {
      outcome: 'not-proven',
      detail: 'check-mismatch',
      reason: missing
        ? `${label(missing.role)} never ran the expected check "${expected}".`
        : 'Base and head did not execute the same checks in the same order.',
    };
  }
  if (base.browserVersion && head.browserVersion && base.browserVersion !== head.browserVersion) {
    return { outcome: 'infrastructure', detail: 'browser-changed', reason: 'The browser version changed between base and head.' };
  }
  const baseFailures = base.checks.filter((check) => !check.passed);
  const headFailure = head.checks.find((check) => !check.passed);
  if (headFailure) {
    return baseFailures.length > 0
      ? { outcome: 'not-proven', detail: 'still-failing', reason: `Head still fails "${headFailure.name}".` }
      : { outcome: 'not-proven', detail: 'regressed', reason: `Base passed every check; head fails "${headFailure.name}".` };
  }
  if (baseFailures.length === 0) {
    return { outcome: 'not-proven', detail: 'not-reproduced', reason: 'Base and head both passed every check, so the base never showed the bug.' };
  }
  const unrelated = baseFailures.find((check) => !isExpectedCheck(check.name, expected));
  if (unrelated) {
    return {
      outcome: 'not-proven',
      detail: 'unrelated-base-failure',
      reason: `Base also failed "${unrelated.name}", so the change fixed more than "${expected}".`,
    };
  }
  return { outcome: 'proven', detail: 'proven', reason: `"${expected}" failed on base and every check passed on head.` };
}

export interface RoundObservation {
  base: SideObservation;
  head: SideObservation;
  verdict: Verdict;
}

const signature = (side: SideObservation) => JSON.stringify(side.checks.map((check) => [check.name, check.passed]));

/** Combine repeated rounds: any infrastructure failure wins, then any disagreement. */
export function summarizeRounds(rounds: RoundObservation[]): Verdict {
  const first = rounds[0];
  if (!first) return { outcome: 'infrastructure', detail: 'side-failed', reason: 'No comparison round ran.' };
  const problem = rounds.find((round) => round.verdict.outcome === 'infrastructure' || round.verdict.outcome === 'invalid');
  if (problem) return problem.verdict;
  const base = signature(first.base);
  const head = signature(first.head);
  const disagreeing = rounds.findIndex((round) => signature(round.base) !== base || signature(round.head) !== head);
  if (disagreeing >= 0) {
    const side = signature(rounds[disagreeing].base) !== base ? 'base' : 'head';
    return {
      outcome: 'inconsistent',
      detail: 'repeat-disagreement',
      reason: `Round ${disagreeing + 1} gave different check results on ${side} than round 1.`,
    };
  }
  return first.verdict;
}
