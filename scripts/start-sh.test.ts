import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every test spawns git and bash several times; on a loaded CI runner (the suite files run in parallel) the first
// one took 11.8 s against the 5 s default and timed out, though it needs about 0.1 s alone.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// .agent/skills/dev-build/scripts/start.sh, driven in a throwaway repo whose `origin` is a local bare repo (no network).
const start = resolve(__dirname, '..', '.agent', 'skills', 'dev-build', 'scripts', 'start.sh');
const run = '12';
const single = 'feat/12-add-thing';

let dir: string;
let repo: string;

const env = (): NodeJS.ProcessEnv => {
  const inherited = { ...process.env };
  // Not a runner pod unless a test says so (scripts/detect-env.sh reads AGENTDESK_*).
  for (const key of Object.keys(inherited)) if (key.startsWith('AGENTDESK_')) delete inherited[key];
  return {
    ...inherited,
    PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`,
    VERIFY_LOCK_DIR: join(dir, 'lock'),
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
};

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: env() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

const startSh = (...args: string[]) => spawnSync('bash', [start, ...args], { cwd: repo, encoding: 'utf8', env: env() });

/** The same, on a runner pod as detect-env.sh sees one (the Job sets AGENTDESK_REPO_DIR). */
const startShOnPod = (...args: string[]) =>
  spawnSync('bash', [start, ...args], { cwd: repo, encoding: 'utf8', env: { ...env(), AGENTDESK_REPO_DIR: repo } });

const commit = (cwd: string, message: string): string => {
  git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};

/** A local branch in its own worktree, one commit ahead of main. */
const branchWithWork = (branch: string): { wt: string; head: string } => {
  const wt = join(dir, `work-${branch.replaceAll('/', '_')}`);
  git(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
  return { wt, head: commit(wt, `work on ${branch}`) };
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'start-sh-')));
  repo = join(dir, 'repo');
  const origin = join(dir, 'origin.git');
  mkdirSync(join(dir, 'bin'));
  for (const name of ['pnpm', 'devbox']) {
    writeFileSync(join(dir, 'bin', name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  commit(repo, 'base');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('start.sh worktree mode', () => {
  it('starts a new run from origin/main in a run worktree', () => {
    const result = startSh(run, 'feat', 'add-thing');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `BRANCH=${single}\nCHECKOUT=${repo}-wt/12\nWORKTREE=${repo}-wt/12\nMODE=new\nBASE=origin/main\n`,
    );
  });

  it("pushes the run's branch at the start and tracks it", () => {
    expect(startSh(run, 'feat', 'add-thing').status).toBe(0);
    expect(git(repo, 'ls-remote', '--heads', 'origin', single)).toContain(`refs/heads/${single}`);
    expect(git(`${repo}-wt/12`, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe(`origin/${single}`);
  });

  it('leaves nothing behind when the first push fails, so it can be retried', () => {
    const hook = join(dir, 'origin.git', 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    expect(startSh(run, 'feat', 'add-thing').status).toBe(1);
    expect(existsSync(`${repo}-wt/12`)).toBe(false);
    expect(git(repo, 'branch', '--list', single)).toBe('');
    rmSync(hook);
    expect(startSh(run, 'feat', 'add-thing').status).toBe(0);
  });

  it('refuses an existing branch', () => {
    git(repo, 'branch', single);
    expect(startSh(run, 'feat', 'add-thing').status).toBe(3);
  });
});

describe('start.sh on a runner pod', () => {
  it("works in place without --in-place, on the pod's one checkout", () => {
    const result = startShOnPod(run, 'feat', 'add-thing');
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('runner pod: working in place');
    expect(result.stdout).toContain(`CHECKOUT=${repo}\nWORKTREE=${repo}\nMODE=new\n`);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(single);
    expect(existsSync(`${repo}-wt`)).toBe(false);
  });

  it('works in place when started through a symlinked skills folder (.claude/skills)', () => {
    symlinkSync(resolve(__dirname, '..', '.agent', 'skills'), join(dir, 'skills'));
    const via = join(dir, 'skills', 'dev-build', 'scripts', 'start.sh');
    const result = spawnSync('bash', [via, run, 'feat', 'add-thing'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...env(), AGENTDESK_REPO_DIR: repo },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`CHECKOUT=${repo}\n`);
  });

  it('resumes in place without --in-place', () => {
    expect(startShOnPod(run, 'feat', 'add-thing').status).toBe(0);
    git(repo, 'switch', '-q', 'main');
    git(repo, 'branch', '-q', '-D', single);
    const result = startShOnPod(run, '--resume', single);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`CHECKOUT=${repo}\n`);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(single);
  });

  it('warns loudly when --touches forces a worktree on a pod', () => {
    const result = startShOnPod(run, 'feat', 'add-thing', '--touches', '.agent/skills/dev-build/x.md');
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('WARNING: this is a runner pod');
    expect(result.stdout).toContain(`CHECKOUT=${repo}-wt/12\n`);
  });

  it('keeps a run worktree off a pod when --in-place is not passed', () => {
    const result = startSh(run, 'feat', 'add-thing');
    expect(result.stdout).toContain(`CHECKOUT=${repo}-wt/12\n`);
    expect(result.stderr).not.toContain('runner pod');
  });
});

describe('start.sh --in-place', () => {
  it('cuts the branch from origin/main and stays at the repo path', () => {
    const main = git(repo, 'rev-parse', 'main');
    const result = startSh(run, 'feat', 'add-thing', '--in-place');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `BRANCH=${single}\nCHECKOUT=${repo}\nWORKTREE=${repo}\nMODE=new\nBASE=origin/main\n`,
    );
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(single);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(main);
    expect(existsSync(`${repo}-wt`)).toBe(false);
    expect(git(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe(`origin/${single}`);
    expect(git(repo, 'ls-remote', '--heads', 'origin', single)).toContain(`refs/heads/${single}`);
  });

  it('refuses a dirty tree and changes nothing', () => {
    writeFileSync(join(repo, 'f.txt'), 'a');
    git(repo, 'add', 'f.txt');
    git(repo, 'commit', '-q', '-m', 'add f');
    git(repo, 'push', '-q', 'origin', 'main');
    writeFileSync(join(repo, 'f.txt'), 'changed');
    const result = startSh(run, 'feat', 'add-thing', '--in-place');
    expect(result.status).toBe(3);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(repo, 'branch', '--list', single)).toBe('');
  });

  it('refuses a tree with an untracked file and changes nothing, but ignores ignored files', () => {
    writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'ignore');
    git(repo, 'push', '-q', 'origin', 'main');
    writeFileSync(join(repo, 'ignored.txt'), 'local only');
    writeFileSync(join(repo, 'stray.txt'), 'untracked');
    const result = startSh(run, 'feat', 'add-thing', '--in-place');
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('uncommitted changes');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(repo, 'branch', '--list', single)).toBe('');
    expect(git(repo, 'ls-remote', '--heads', 'origin', single)).toBe('');
    expect(git(repo, 'status', '--porcelain')).toBe('?? stray.txt');
    rmSync(join(repo, 'stray.txt'));
    expect(startSh(run, 'feat', 'add-thing', '--in-place').status).toBe(0);
  });

  it('falls back to a run worktree when the task touches the dev-build skill', () => {
    const result = startSh(run, 'feat', 'add-thing', '--in-place', '--touches', '.agent/skills/dev-build/x.md a.ts');
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(join(repo, '.agent/skills/dev-build/'));
    expect(result.stdout).toContain(`CHECKOUT=${repo}-wt/12\n`);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  });

  it('stays in place when --touches names other files', () => {
    const result = startSh(run, 'feat', 'add-thing', '--in-place', '--touches', 'apps/api/a.ts');
    expect(result.stdout).toContain(`CHECKOUT=${repo}\n`);
  });

  it('switches back and removes the branch when the first push fails', () => {
    const hook = join(dir, 'origin.git', 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    expect(startSh(run, 'feat', 'add-thing', '--in-place').status).toBe(1);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(repo, 'branch', '--list', single)).toBe('');
    rmSync(hook);
    expect(startSh(run, 'feat', 'add-thing', '--in-place').status).toBe(0);
  });

  it('switches back and removes the branch when the install fails', () => {
    writeFileSync(join(dir, 'bin', 'pnpm'), '#!/bin/sh\nexit 1\n');
    expect(startSh(run, 'feat', 'add-thing', '--in-place').status).toBe(1);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(repo, 'branch', '--list', single)).toBe('');
    expect(git(repo, 'ls-remote', '--heads', 'origin', single)).toBe('');
    writeFileSync(join(dir, 'bin', 'pnpm'), '#!/bin/sh\nexit 0\n');
    expect(startSh(run, 'feat', 'add-thing', '--in-place').status).toBe(0);
  });

  it('refuses an existing branch', () => {
    git(repo, 'branch', single);
    expect(startSh(run, 'feat', 'add-thing', '--in-place').status).toBe(3);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  });
});

describe('start.sh --resume', () => {
  const pushed = (): string => {
    const { wt, head } = branchWithWork(single);
    git(wt, 'push', '-q', 'origin', single);
    git(repo, 'worktree', 'remove', wt);
    git(repo, 'branch', '-D', single);
    return head;
  };

  it('in place tracks the existing remote branch', () => {
    const head = pushed();
    const result = startSh(run, '--resume', single, '--in-place');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `BRANCH=${single}\nCHECKOUT=${repo}\nWORKTREE=${repo}\nMODE=resume\nBASE=origin/main\nBEHIND=0\nAHEAD=1\n`,
    );
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe(`origin/${single}`);
  });

  it('in place refuses a branch checked out in another worktree', () => {
    pushed();
    const other = join(dir, 'other');
    git(repo, 'worktree', 'add', '-q', '--track', '-b', single, other, `origin/${single}`);
    const result = startSh(run, '--resume', single, '--in-place');
    expect(result.status).toBe(3);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  });

  it('without the flag reopens the branch in a run worktree', () => {
    pushed();
    const result = startSh(run, '--resume', single);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`CHECKOUT=${repo}-wt/12\nWORKTREE=${repo}-wt/12\nMODE=resume\nBASE=origin/main\n`);
  });

  it('refuses a branch checked out in another worktree', () => {
    pushed();
    git(repo, 'worktree', 'add', '-q', '--track', '-b', single, join(dir, 'other'), `origin/${single}`);
    expect(startSh(run, '--resume', single).status).toBe(3);
  });

  it.each([`${single}--u1`, `${single}--t3`, 'main'])('rejects the branch %s', (branch) => {
    expect(startSh(run, '--resume', branch).status).toBe(2);
  });
});

describe('start.sh removed flags', () => {
  it.each([
    ['feat', 'add-thing', '--integration'],
    ['--unit', '1', '--base', single],
    ['--task', '3', '--base', single],
    ['feat', 'add-thing', '--base', 'main'],
  ])('prints the usage and exits 2 for %j', (...args) => {
    const result = startSh(run, ...args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('bash start.sh');
    expect(result.stderr).not.toContain('set -euo');
    expect(git(repo, 'branch', '--list', single)).toBe('');
  });
});
