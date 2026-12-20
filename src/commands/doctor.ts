import chalk from 'chalk';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { PROOFSHOT_VERSION } from '../version.js';
import { findConfigPath, loadConfig } from '../utils/config.js';
import { findExecutablePath, readCommandVersion } from '../utils/process.js';
import { loadSession } from '../session/state.js';
import { getCanonicalSkillFiles } from '../utils/skills.js';
import { resolveSessionBrowser } from '../browser/executable.js';

function statusLabel(ok: boolean, text: string): string {
  return ok ? `${chalk.green('✓')} ${text}` : `${chalk.yellow('⚠')} ${text}`;
}

function printLine(label: string, value: string): void {
  console.log(`${label.padEnd(14)} ${value}`);
}

export interface SkillStatus {
  agent: string;
  installedPath: string;
  status: 'current' | 'divergent' | 'missing';
  /** Files that differ from or are missing next to the bundled skill. */
  differingFiles: string[];
  fix: string | null;
}

/** Compare an installed skill directory with every file the bundled skill ships. */
export function inspectInstalledSkill(agent: string, skillDir: string): SkillStatus {
  const installedPath = path.join(skillDir, 'SKILL.md');
  const differingFiles = getCanonicalSkillFiles(agent)
    .filter((file) => {
      const target = path.join(skillDir, file.relativePath);
      return !fs.existsSync(target) || hash(fs.readFileSync(target, 'utf-8')) !== hash(file.content);
    })
    .map((file) => file.relativePath);
  const status = !fs.existsSync(installedPath) ? 'missing' : differingFiles.length === 0 ? 'current' : 'divergent';
  return {
    agent,
    installedPath,
    status,
    differingFiles,
    fix: status === 'current' ? null : `proofshot install --only ${agent}${status === 'divergent' ? ' --force' : ''}`,
  };
}

export async function doctorCommand(options: { json?: boolean } = {}): Promise<void> {
  const configPath = findConfigPath();
  const config = loadConfig();
  const outputDir = config.output;
  const session = loadSession(outputDir);

  const agentBrowserPath = findExecutablePath('agent-browser');
  const ffmpegPath = findExecutablePath('ffmpeg');
  const agentBrowserVersion = readCommandVersion('agent-browser');
  const ffmpegVersion = readCommandVersion('ffmpeg', ['-version']);
  const agentBrowserHealthy = Boolean(agentBrowserPath && agentBrowserVersion);
  const ffmpegHealthy = Boolean(ffmpegPath && ffmpegVersion);
  const browser = agentBrowserHealthy ? resolveSessionBrowser(config.browser?.executablePath) : null;
  const browserHealthy = browser !== null && browser.source !== 'none';
  if (!agentBrowserHealthy || !ffmpegHealthy || !browserHealthy) process.exitCode = 1;
  const skills = ['claude', 'codex'].map((agent) => inspectInstalledSkill(agent, path.join(os.homedir(), `.${agent}`, 'skills', 'proofshot')));

  if (options.json) {
    console.log(JSON.stringify({
      proofshotVersion: PROOFSHOT_VERSION,
      configPath,
      outputDir,
      browserMode: config.headless ? 'headless' : 'headed',
      viewport: config.viewport,
      agentBrowser: { path: agentBrowserPath, version: agentBrowserVersion },
      browser,
      ffmpeg: { path: ffmpegPath, version: ffmpegVersion },
      session,
      skills,
    }, null, 2));
    return;
  }

  console.log(chalk.bold('ProofShot Doctor'));
  console.log('');

  printLine('ProofShot', PROOFSHOT_VERSION);
  printLine('Config', configPath || chalk.dim('not found'));
  printLine('Output', outputDir);
  printLine('Browser mode', config.headless ? 'headless' : 'headed');
  printLine('Viewport', `${config.viewport.width}x${config.viewport.height}`);
  console.log('');

  console.log(statusLabel(agentBrowserHealthy, 'agent-browser'));
  printLine('Path', agentBrowserPath || chalk.dim('not found'));
  printLine('Version', agentBrowserVersion || chalk.dim('not available'));
  console.log('');

  console.log(statusLabel(browserHealthy, 'browser'));
  printLine('Path', browser?.path || chalk.dim(browser ? 'chosen by agent-browser' : 'agent-browser unavailable'));
  if (browser) printLine('Source', `${browser.source}: ${browser.detail}`);
  console.log('');

  console.log(statusLabel(ffmpegHealthy, 'ffmpeg'));
  printLine('Path', ffmpegPath || chalk.dim('not found'));
  printLine('Version', ffmpegVersion || chalk.dim('not available'));
  console.log('');

  console.log(session ? statusLabel(true, 'active session') : `${chalk.green('✓')} no active session`);
  if (session) {
    printLine('Session dir', session.sessionDir);
    printLine('Recording', session.recordingActive ? 'active' : 'stopped');
    printLine('Port', String(session.port));
  } else {
    printLine('Session dir', chalk.dim('none'));
  }
  console.log('');
  for (const skill of skills) {
    console.log(statusLabel(skill.status === 'current', `${skill.agent} skill: ${skill.status}`));
    printLine('Path', skill.installedPath);
    if (skill.status === 'divergent') printLine('Differs', skill.differingFiles.join(', '));
    if (skill.fix) printLine('Fix', skill.fix);
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
