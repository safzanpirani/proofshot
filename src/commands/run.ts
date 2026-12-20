import * as path from 'path';
import chalk from 'chalk';
import { loadConfig } from '../utils/config.js';
import { findFreePort } from '../utils/port.js';
import { loadScenarioFile } from '../scenario/scenario.js';
import { runScenarioSteps } from '../scenario/runner.js';
import { startSession } from './start.js';
import { stopCommand } from './stop.js';

/**
 * proofshot run <scenario>: one recorded session that replays a JSON scenario.
 * A scenario with `start` gets a free port in $PORT; a legacy `run` scenario
 * uses its fixed `port`; a scenario with neither drives a server you started.
 */
export async function runCommand(scenarioPath: string): Promise<void> {
  const { scenario, path: resolved } = loadScenarioFile(scenarioPath);
  const port = scenario.port ?? await findFreePort();
  const outcome = await startSession({
    run: scenario.start ?? scenario.run,
    port,
    url: `http://localhost:${port}${scenario.url}`,
    description: scenario.description || `Scenario ${path.basename(resolved)}`,
    scenarioManifest: resolved,
    env: { ...process.env, ...scenario.env, PORT: String(port) },
    ready: { ...scenario.ready, timeoutMs: scenario.ready.timeoutMs ?? loadConfig().devServer.startupTimeout },
  });
  if (!outcome.ok) {
    process.exitCode = 1;
    return;
  }
  let failed = false;
  try {
    const result = runScenarioSteps(outcome.session, scenario, `http://localhost:${port}`);
    const failedChecks = result.checks.filter((check) => !check.passed);
    for (const check of result.checks) {
      console.log(`${check.passed ? chalk.green('✓') : chalk.red('✗')} ${check.name}: ${check.message}`);
    }
    if (result.failure) console.error(chalk.red('✗') + ` Scenario step failed: ${result.failure.step}\n  ${result.failure.message}`);
    failed = Boolean(result.failure) || failedChecks.length > 0;
  } finally {
    await stopCommand({
      allowIncomplete: false,
      failOnConsoleErrors: scenario.failOnConsoleErrors,
      failOnServerErrors: scenario.failOnServerErrors,
    });
    if (failed) process.exitCode = 1;
  }
}
