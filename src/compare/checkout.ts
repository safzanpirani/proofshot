import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { findExecutablePath } from '../utils/process.js';

export type CheckoutKind = 'ovnfs' | 'git-worktree';

export interface Checkout {
  kind: CheckoutKind;
  path: string;
  /** Remove exactly what this checkout created. Safe to call twice. */
  remove(): void;
}

export function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
  }).trim();
}

export function resolveCommit(repo: string, revision: string): string {
  return git(['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`], repo);
}

/**
 * Open a cold checkout of one commit: tracked files only, so each side installs
 * its own dependencies. ovnfs gives a copy-on-write view without copying the
 * repository; otherwise a detached git worktree goes inside a fresh temp dir.
 */
export function createCheckout(repo: string, sha: string, name: string): Checkout {
  const checkout = findExecutablePath('ovnfs') ? createOvnfsCheckout(repo, sha, name) : createWorktree(repo, sha, name);
  try {
    const head = git(['rev-parse', 'HEAD'], checkout.path);
    if (head !== sha) throw new Error(`Checkout is at ${head}, expected ${sha}`);
    if (git(['status', '--porcelain', '--ignored=matching'], checkout.path)) {
      throw new Error('The new checkout already contains local or ignored files');
    }
  } catch (error) {
    checkout.remove();
    throw error;
  }
  return checkout;
}

function createOvnfsCheckout(repo: string, sha: string, name: string): Checkout {
  const reply = JSON.parse(execFileSync('ovnfs', [
    'new', '--rev', sha, '--name', name, '--rule', 'hidden !tracked & ignored', '--json',
  ], { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 })) as {
    checkout?: { name?: unknown; id?: unknown; path?: unknown };
  };
  const created = reply.checkout;
  if (!created || created.name !== name || typeof created.id !== 'string' || typeof created.path !== 'string') {
    throw new Error('ovnfs returned an unexpected checkout identity');
  }
  const id = created.id;
  let removed = false;
  return {
    kind: 'ovnfs',
    path: created.path,
    remove() {
      if (removed) return;
      removed = true;
      execFileSync('ovnfs', ['rm', name, '--if-id', id], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    },
  };
}

function createWorktree(repo: string, sha: string, name: string): Checkout {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'proofshot-compare-'));
  const target = path.join(parent, name);
  try {
    git(['worktree', 'add', '--detach', target, sha], repo);
  } catch (error) {
    fs.rmSync(parent, { recursive: true, force: true });
    throw error;
  }
  let removed = false;
  return {
    kind: 'git-worktree',
    path: target,
    remove() {
      if (removed) return;
      removed = true;
      // Only the temp dir this function created, never a caller-supplied path.
      if (path.dirname(target) !== parent || !path.basename(parent).startsWith('proofshot-compare-')) return;
      try { git(['worktree', 'remove', '--force', target], repo); } catch { /* removed below */ }
      fs.rmSync(parent, { recursive: true, force: true });
      try { git(['worktree', 'prune'], repo); } catch { /* best effort */ }
    },
  };
}
