import { executeAction, type ActionResult } from '../commands/exec.js';
import type { SessionState } from '../session/state.js';
import {
  viewportCheckName,
  viewportFileName,
  type CheckType,
  type Scenario,
  type ScenarioStep,
} from './scenario.js';

export interface CheckOutcome {
  /** Check name, prefixed with WIDTHxHEIGHT/ when the scenario has several viewports. */
  name: string;
  type: CheckType;
  passed: boolean;
  message: string;
  /** Screenshot taken right after the check, relative to the session dir. */
  screenshot?: string;
}

export interface StepFailure {
  step: string;
  message: string;
}

export interface ScenarioRunResult {
  checks: CheckOutcome[];
  screenshots: string[];
  /** An action, navigation or check evaluation failed; later steps did not run. */
  failure?: StepFailure;
}

export interface RunStepsOptions {
  /** Take a screenshot after every check (compare pairs them by name). */
  captureChecks?: boolean;
  /** Polled between steps; a true result stops the run as interrupted. */
  interrupted?: () => boolean;
  onStep?: (description: string) => void;
}

type Act = (args: string[], options?: { checkName?: string }) => ActionResult;

function describeStep(step: ScenarioStep): string {
  switch (step.kind) {
    case 'open': return `open ${step.path}`;
    case 'exec': return step.args.join(' ');
    case 'wait': return `wait ${step.args.join(' ')}`;
    case 'screenshot': return `screenshot ${step.name}`;
    case 'check': return `check ${step.name} (${step.type}${step.value === undefined ? '' : ` ${step.value}`})`;
  }
}

function failureMessage(result: ActionResult): string {
  return (result.error || result.output || `exit ${result.exitStatus}`).trim().slice(0, 1200);
}

/**
 * Replay a scenario inside an open session. A failed check is recorded and
 * the run continues; a failed action, navigation or check evaluation stops it,
 * because later checks would not observe the state the scenario intends.
 */
export function runScenarioSteps(
  session: SessionState,
  scenario: Scenario,
  baseUrl: string,
  options: RunStepsOptions = {},
  act: Act = (args, actOptions) => executeAction(args, session, actOptions),
): ScenarioRunResult {
  const result: ScenarioRunResult = { checks: [], screenshots: [] };
  const count = scenario.viewports.length;
  const run = (description: string, args: string[], checkName?: string): ActionResult | null => {
    if (options.interrupted?.()) {
      result.failure = { step: description, message: 'Interrupted' };
      return null;
    }
    options.onStep?.(description);
    const outcome = act(args, checkName ? { checkName } : undefined);
    if (outcome.error !== undefined || (!outcome.assertion && outcome.exitStatus !== 0)) {
      result.failure = { step: description, message: failureMessage(outcome) };
      return null;
    }
    return outcome;
  };

  for (const viewport of scenario.viewports) {
    const [width, height] = viewport;
    if (!run(`set viewport ${width}x${height}`, ['set', 'viewport', String(width), String(height)])) return result;
    if (!run(`open ${scenario.url}`, ['open', `${baseUrl}${scenario.url}`])) return result;
    for (const step of scenario.steps) {
      const description = count > 1 ? `[${width}x${height}] ${describeStep(step)}` : describeStep(step);
      if (step.kind === 'open') {
        if (!run(description, ['open', `${baseUrl}${step.path}`])) return result;
      } else if (step.kind === 'exec') {
        if (!run(description, step.args)) return result;
      } else if (step.kind === 'wait') {
        if (!run(description, ['wait', ...step.args])) return result;
      } else if (step.kind === 'screenshot') {
        const name = viewportFileName(step.name, viewport, count);
        if (!run(description, ['screenshot', ...(step.fullPage ? [] : ['--viewport-only']), name])) return result;
        result.screenshots.push(name);
      } else {
        const name = viewportCheckName(step.name, viewport, count);
        const outcome = run(description, ['assert', step.type, ...(step.value === undefined ? [] : [step.value])], name);
        if (!outcome?.assertion) {
          if (outcome) result.failure = { step: description, message: failureMessage(outcome) };
          return result;
        }
        const check: CheckOutcome = { name, type: step.type, passed: outcome.assertion.passed, message: outcome.assertion.message };
        if (options.captureChecks) {
          const file = viewportFileName(`check-${step.name}.png`, viewport, count);
          if (!run(`screenshot ${file}`, ['screenshot', '--viewport-only', file])) return result;
          check.screenshot = file;
          result.screenshots.push(file);
        }
        result.checks.push(check);
      }
    }
  }
  return result;
}
