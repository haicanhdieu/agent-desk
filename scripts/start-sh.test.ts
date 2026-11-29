import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/dev-build/scripts/start.sh, driven in a throwaway repo whose `origin` is a local bare repo (no network).
const start = resolve(__dirname, '..', '.agent', 'skills', 'dev-build', 'scripts', 'start.sh');
const run = '12';
const single = 'feat/12-add-thing';
const unit = `${single}--u1`;

let dir: string;
let repo: string;

const env = (): NodeJS.ProcessEnv => {
  const inherited = { ...process.env };
  delete inherited['AGENTDESK_LOCK_HELD'];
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

describe('start.sh --task', () => {
  it('cuts from the local unit head, pushed or not', () => {
    const { head } = branchWithWork(single);
    const result = startSh(run, '--task', '3', '--base', single);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`BRANCH=${single}--t3\nWORKTREE=${repo}-wt/12-t3\nMODE=task\nBASE=${head}\n`);
    expect(git(`${repo}-wt/12-t3`, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('names the worktree after the unit', () => {
    branchWithWork(unit);
    const result = startSh(run, '--task', '3', '--base', unit);
    expect(result.stdout).toContain(`BRANCH=${unit}--t3\nWORKTREE=${repo}-wt/12-u1-t3\n`);
  });

  it('refuses an existing task branch and changes nothing', () => {
    branchWithWork(single);
    const left = branchWithWork(`${single}--t3`);
    const result = startSh(run, '--task', '3', '--base', single);
    expect(result.status).toBe(3);
    expect(git(repo, 'rev-parse', `${single}--t3`)).toBe(left.head);
    expect(existsSync(`${repo}-wt/12-t3`)).toBe(false);
  });

  it('leaves nothing behind when the install fails, so it can be retried', () => {
    branchWithWork(single);
    writeFileSync(join(dir, 'bin', 'devbox'), '#!/bin/sh\nexit 1\n');
    expect(startSh(run, '--task', '3', '--base', single).status).not.toBe(0);
    expect(existsSync(`${repo}-wt/12-t3`)).toBe(false);
    writeFileSync(join(dir, 'bin', 'devbox'), '#!/bin/sh\nexit 0\n');
    expect(startSh(run, '--task', '3', '--base', single).status).toBe(0);
  });

  it('refuses an existing task worktree path', () => {
    branchWithWork(single);
    mkdirSync(`${repo}-wt/12-t3`, { recursive: true });
    expect(startSh(run, '--task', '3', '--base', single).status).toBe(3);
  });

  it.each([
    ['1a', single],
    ['12345', single],
    ['3', 'main'],
    ['3', 'feat/13-other-issue'],
    ['3', `${single}--t1`],
  ])('rejects task %s on base %s', (task, base) => {
    expect(startSh(run, '--task', task, '--base', base).status).toBe(2);
  });

  it('refuses a base that does not exist locally', () => {
    expect(startSh(run, '--task', '3', '--base', single).status).toBe(3);
  });
});

describe('start.sh --resume of a task branch', () => {
  it.each([
    [single, '12-t3'],
    [unit, '12-u1-t3'],
  ])('reopens a pushed task branch of %s', (parent, wtName) => {
    const { wt } = branchWithWork(parent);
    git(wt, 'push', '-q', 'origin', parent);
    const task = branchWithWork(`${parent}--t3`);
    git(task.wt, 'push', '-q', 'origin', `${parent}--t3`);
    git(repo, 'worktree', 'remove', task.wt);
    const result = startSh(run, '--resume', `${parent}--t3`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`WORKTREE=${repo}-wt/${wtName}\nMODE=resume\nBASE=origin/${parent}\n`);
  });
});

describe('start.sh older modes', () => {
  it('starts a new run from origin/main', () => {
    const result = startSh(run, 'feat', 'add-thing');
    expect(result.stdout).toContain(`BRANCH=${single}\nWORKTREE=${repo}-wt/12\nMODE=new\n`);
  });

  it.each([[[]], [['--integration']]])("pushes the run's branch at the start and tracks it %j", (flags) => {
    expect(startSh(run, 'feat', 'add-thing', ...flags).status).toBe(0);
    expect(git(repo, 'ls-remote', '--heads', 'origin', single)).toContain(`refs/heads/${single}`);
    expect(git(`${repo}-wt/12`, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe(`origin/${single}`);
  });

  it('leaves nothing behind when the first push fails, so it can be retried', () => {
    const hook = join(dir, 'origin.git', 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    expect(startSh(run, 'feat', 'add-thing').status).not.toBe(0);
    expect(existsSync(`${repo}-wt/12`)).toBe(false);
    expect(git(repo, 'branch', '--list', single)).toBe('');
    rmSync(hook);
    expect(startSh(run, 'feat', 'add-thing').status).toBe(0);
  });

  it('starts a unit from the pushed integration branch', () => {
    expect(startSh(run, 'feat', 'add-thing', '--integration').status).toBe(0);
    const result = startSh(run, '--unit', '1', '--base', single);
    expect(result.stdout).toContain(`BRANCH=${unit}\nWORKTREE=${repo}-wt/12-u1\nMODE=unit\n`);
  });
});
