import { spawn, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/dev-build/scripts/commit-task.sh: commits one dev-build task's owned paths in a shared checkout.
const script = resolve(__dirname, 'commit-task.sh');

let dir: string;
let work: string;
let ownership: string;
let fixLog: string;
let fixStub: string;

const git = (...args: string[]): string => {
  const run = spawnSync('git', args, { cwd: work, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
};
const write = (path: string, text: string): void => {
  mkdirSync(join(work, path, '..'), { recursive: true });
  writeFileSync(join(work, path), text);
};
const read = (path: string): string => readFileSync(join(work, path), 'utf8');
const status = (): string => git('status', '--porcelain', '--untracked-files=all');
const filesOf = (rev: string): string[] =>
  git('show', '--name-only', '--format=', rev).split('\n').filter(Boolean).sort();
const message = (rev = 'HEAD'): string => git('log', '-1', '--format=%B', rev).trimEnd();
const commitCount = (): number => Number(git('rev-list', '--count', 'HEAD').trim());

const PLAN = [
  '# Plan',
  '',
  '### Task 1: one',
  '',
  '- [ ] **Step 1:** write',
  '- [ ] **Step 2:** test',
  '',
  '### Task 2: two',
  '',
  '- [ ] **Step 1:** write',
  '',
  '### Task 3: three',
  '',
  '- [ ] **Step 1:** write',
  '',
].join('\n');

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const inherited = { ...process.env };
  for (const key of Object.keys(inherited)) if (key.startsWith('AGENTDESK_LOCK_HELD')) delete inherited[key];
  delete inherited['LOCK_NAME'];
  delete inherited['GIT_OPTIONAL_LOCKS'];
  return {
    ...inherited,
    TMPDIR: join(dir, 'tmp'),
    COMMIT_TASK_FIX: fixStub,
    COMMIT_TASK_RETRY_SLEEP: '0.05',
    AGENTDESK_LOCK_POLL: '0.05',
    ...extra,
  };
};

const msgFile = (text = 'feat(x): do the thing\n'): string => {
  const path = join(dir, `msg-${Math.random().toString(36).slice(2)}`);
  writeFileSync(path, text);
  return path;
};

const run = (args: string[], extra: Record<string, string> = {}, cwd = work): SpawnSyncReturns<string> =>
  spawnSync('bash', [script, ...args], { cwd, env: env(extra), encoding: 'utf8' });

// The run state (ownership.json) lives under the checkout's own git dir, as phases/waves.md W1 puts it.
const stateDir = (checkout: string): string => {
  const out = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'dev-build'], {
    cwd: checkout,
    encoding: 'utf8',
  });
  if (out.status !== 0) throw new Error(out.stderr);
  const state = join(out.stdout.trim(), '7');
  mkdirSync(state, { recursive: true });
  return state;
};

const runAsync = (
  args: string[],
  extra: Record<string, string> = {},
  onStderr?: (text: string) => void,
): Promise<{ code: number | null; stdout: string; stderr: string }> =>
  new Promise((done) => {
    const child = spawn('bash', [script, ...args], { cwd: work, env: env(extra) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      onStderr?.(stderr);
    });
    child.on('close', (code) => done({ code, stdout, stderr }));
  });

const commit = (task: string, extra: string[] = [], text?: string, owner = ownership): SpawnSyncReturns<string> =>
  run([owner, task, msgFile(text), 'plan.md', ...extra]);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'commit-task-'));
  mkdirSync(join(dir, 'tmp'));
  work = join(dir, 'work');
  spawnSync('git', ['init', '-q', '--bare', join(dir, 'origin.git')]);
  spawnSync('git', ['clone', '-q', join(dir, 'origin.git'), work]);
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  write('a/one.ts', 'one\n');
  write('b/two.ts', 'two\n');
  write('c/three.ts', 'three\n');
  write('d/other.ts', 'other\n');
  write('plan.md', PLAN);
  git('add', '--', 'a/one.ts', 'b/two.ts', 'c/three.ts', 'd/other.ts', 'plan.md');
  git('commit', '-q', '-m', 'init');
  git('push', '-q', 'origin', 'HEAD');

  ownership = join(stateDir(work), 'ownership.json');
  writeFileSync(
    ownership,
    JSON.stringify({
      '1': ['a/one.ts', 'a/new.ts', 'a/space name.ts'],
      '2': ['b/two.ts', '@deps'],
      '3': ['c/three.ts'],
      '4': ['d/other.ts'],
      '5': ['@no-files'],
      '6': ['a'],
    }),
  );
  fixLog = join(dir, 'fix.log');
  fixStub = join(dir, 'fix-stub.sh');
  writeFileSync(fixStub, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >> '${fixLog}'\necho 'fix: clean.'\n`, {
    mode: 0o755,
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('commit-task.sh commit', () => {
  it('commits only owned changed paths; another task’s unstaged edit stays unstaged', () => {
    write('a/one.ts', 'one v2\n');
    write('b/two.ts', 'two v2\n');
    const result = commit('1');
    expect(result.status, result.stderr).toBe(0);
    const sha = git('rev-parse', 'HEAD').trim();
    expect(result.stdout).toContain(`COMMIT=${sha}`);
    expect(result.stdout).toContain('PATHS=a/one.ts');
    expect(filesOf('HEAD')).toEqual(['a/one.ts', 'plan.md']);
    expect(status()).toBe(' M b/two.ts\n');
    expect(readFileSync(fixLog, 'utf8').split('\n').filter(Boolean)).toEqual(['a/one.ts']);
  });

  it('leaves a file another task staged staged and uncommitted', () => {
    write('a/one.ts', 'one v2\n');
    write('b/two.ts', 'two v2\n');
    git('add', '--', 'b/two.ts');
    expect(commit('1').status).toBe(0);
    expect(filesOf('HEAD')).toEqual(['a/one.ts', 'plan.md']);
    expect(status()).toBe('M  b/two.ts\n');
  });

  it('commits an untracked new owned file, including one with a space in its name', () => {
    write('a/new.ts', 'new\n');
    write('a/space name.ts', 'spaced\n');
    write('d/stray.ts', 'stray\n');
    const result = commit('1');
    expect(result.status, result.stderr).toBe(0);
    expect(filesOf('HEAD')).toEqual(['a/new.ts', 'a/space name.ts', 'plan.md']);
    expect(status()).toBe('?? d/stray.ts\n');
  });

  it('refuses a changed path outside ownership with exit 3, before formatting or staging', () => {
    write('a/one.ts', 'one v2\n');
    write('b/two.ts', 'two v2\n');
    const before = commitCount();
    const result = commit('1', ['--', 'a/one.ts', 'b/two.ts']);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('OUTSIDE OWNERSHIP: b/two.ts');
    expect(existsSync(fixLog)).toBe(false);
    expect(commitCount()).toBe(before);
    expect(status()).toBe(' M a/one.ts\n M b/two.ts\n');
    expect(read('plan.md')).toBe(PLAN);
  });

  it('refuses a listed path that climbs out of an owned path', () => {
    write('b/two.ts', 'two v2\n');
    const result = commit('6', ['--', 'a/../b/two.ts']);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('OUTSIDE OWNERSHIP: a/../b/two.ts');
    expect(status()).toBe(' M b/two.ts\n');
  });

  it('with an explicit owned path list, commits only those paths', () => {
    write('a/one.ts', 'one v2\n');
    write('a/new.ts', 'new\n');
    const result = commit('1', ['--', 'a/new.ts']);
    expect(result.status, result.stderr).toBe(0);
    expect(filesOf('HEAD')).toEqual(['a/new.ts', 'plan.md']);
    expect(status()).toBe(' M a/one.ts\n');
  });

  it('ticks the task’s plan boxes in the same commit and leaves other tasks’ boxes alone', () => {
    write('b/two.ts', 'two v2\n');
    expect(commit('2').status).toBe(0);
    const plan = git('show', 'HEAD:plan.md');
    expect(plan).toBe(PLAN.replace('### Task 2: two\n\n- [ ]', '### Task 2: two\n\n- [x]'));
    expect(read('plan.md')).toBe(plan);
  });

  it('ends the message with the Task trailer, appending it when missing', () => {
    write('a/one.ts', 'one v2\n');
    expect(commit('1', [], 'feat(x): one\n\nCo-Authored-By: A <a@example.com>\n').status).toBe(0);
    expect(message()).toBe('feat(x): one\n\nCo-Authored-By: A <a@example.com>\nTask: 1');
    write('b/two.ts', 'two v2\n');
    expect(commit('2', [], 'feat(x): two\n\nTask: 2\n').status).toBe(0);
    expect(message()).toBe('feat(x): two\n\nTask: 2');
    write('c/three.ts', 'three v2\n');
    expect(commit('3', [], 'feat(x): three\n').status).toBe(0);
    expect(message()).toBe('feat(x): three\n\nTask: 3');
  });

  it('ends the message with exactly one Task trailer, after Co-Authored-By, dropping stale ones', () => {
    write('a/one.ts', 'one v2\n');
    const text = 'feat(x): one\n\nTask: 1\nCo-Authored-By: A <a@example.com>\nTask: 2\n';
    expect(commit('1', [], text).status).toBe(0);
    expect(message()).toBe('feat(x): one\n\nCo-Authored-By: A <a@example.com>\nTask: 1');
    write('b/two.ts', 'two v2\n');
    expect(commit('2', [], 'feat(x): two\n\nTask: 9\n').status).toBe(0);
    expect(message()).toBe('feat(x): two\n\nTask: 2');
  });

  it('commits a staged rename inside an owned directory', () => {
    write('b/two.ts', 'two v2\n');
    git('mv', 'a/one.ts', 'a/moved.ts');
    const result = commit('6');
    expect(result.status, result.stderr).toBe(0);
    // Task 6 has no plan section, so plan.md is not part of this commit.
    expect(git('show', '--name-status', '--format=', 'HEAD').trim()).toBe('R100\ta/one.ts\ta/moved.ts');
    expect(status()).toBe(' M b/two.ts\n');
  });

  it('exits 4 when there is nothing to commit', () => {
    write('b/two.ts', 'two v2\n');
    const before = commitCount();
    expect(commit('1').status).toBe(4);
    expect(commit('5').status).toBe(4);
    expect(commitCount()).toBe(before);
    expect(existsSync(fixLog)).toBe(false);
  });

  it('exits 1 when the formatter does not print fix: clean.', () => {
    writeFileSync(fixStub, '#!/usr/bin/env bash\necho "fix: issues remain"\nexit 1\n', { mode: 0o755 });
    write('a/one.ts', 'one v2\n');
    const before = commitCount();
    const result = commit('1');
    expect(result.status).toBe(1);
    expect(commitCount()).toBe(before);
    expect(status()).toBe(' M a/one.ts\n');
  });

  it('exits 1 for a task missing from ownership.json', () => {
    expect(commit('9').status).toBe(1);
  });

  it('a re-run after a second edit adds a second commit with the same trailer (no amend)', () => {
    write('a/one.ts', 'one v2\n');
    expect(commit('1').status).toBe(0);
    const first = git('rev-parse', 'HEAD').trim();
    write('a/one.ts', 'one v3\n');
    expect(commit('1').status).toBe(0);
    expect(git('rev-parse', 'HEAD~1').trim()).toBe(first);
    expect(git('log', '--format=%H', '--grep', '^Task: 1$').split('\n').filter(Boolean)).toHaveLength(2);
  });
});

describe('commit-task.sh checkout', () => {
  let wt: string;
  let wtOwnership: string;
  const gitIn = (cwd: string, ...args: string[]): string => {
    const out = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`);
    return out.stdout;
  };

  beforeEach(() => {
    wt = join(dir, 'wt');
    git('worktree', 'add', '-q', '-b', 'run', wt);
    wtOwnership = join(stateDir(wt), 'ownership.json');
    writeFileSync(wtOwnership, JSON.stringify({ '1': ['a/one.ts'] }));
    writeFileSync(join(wt, 'a', 'one.ts'), 'one in the run worktree\n');
  });

  it('refuses, from the main checkout, an ownership.json of a linked worktree, and commits nothing', () => {
    const mainHead = git('rev-parse', 'HEAD').trim();
    const runHead = gitIn(wt, 'rev-parse', 'HEAD').trim();
    write('a/one.ts', 'one in the main checkout\n');
    for (const args of [
      [wtOwnership, '1', msgFile(), join(wt, 'plan.md')],
      ['--stash', wtOwnership, '1'],
      ['--discard', wtOwnership, '1'],
    ]) {
      const result = run(args);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain('does not belong to this checkout');
    }
    expect(existsSync(fixLog)).toBe(false);
    expect(git('rev-parse', 'HEAD').trim()).toBe(mainHead);
    expect(gitIn(wt, 'rev-parse', 'HEAD').trim()).toBe(runHead);
    expect(status()).toBe(' M a/one.ts\n');
    expect(gitIn(wt, 'status', '--porcelain')).toBe(' M a/one.ts\n');
  });

  it('refuses an ownership.json outside any checkout git dir', () => {
    const stray = join(dir, 'ownership.json');
    writeFileSync(stray, JSON.stringify({ '1': ['a/one.ts'] }));
    write('a/one.ts', 'one v2\n');
    const before = commitCount();
    const result = commit('1', [], undefined, stray);
    expect(result.status).toBe(2);
    expect(commitCount()).toBe(before);
  });

  it('commits from the linked worktree into the worktree branch only', () => {
    const mainHead = git('rev-parse', 'HEAD').trim();
    const result = run([wtOwnership, '1', msgFile(), join(wt, 'plan.md')], {}, wt);
    expect(result.status, result.stderr).toBe(0);
    expect(git('rev-parse', 'HEAD').trim()).toBe(mainHead);
    expect(gitIn(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort()).toEqual([
      'a/one.ts',
      'plan.md',
    ]);
    expect(gitIn(wt, 'show', 'HEAD:a/one.ts')).toBe('one in the run worktree\n');
  });

  it('resolves a relative plan path against the checkout, not the working directory', () => {
    const result = run([wtOwnership, '1', msgFile(), 'plan.md'], {}, join(wt, 'a'));
    expect(result.status, result.stderr).toBe(0);
    expect(gitIn(wt, 'show', 'HEAD:plan.md')).toContain('### Task 1: one\n\n- [x]');
  });
});

describe('commit-task.sh with the real fix-changed.mjs', () => {
  // The real formatter path: commit-task.sh -> pod-lock.sh -> node scripts/fix-changed.mjs --paths, with a stub
  // `pnpm` on PATH (as fix-changed.test.ts does) that records its arguments.
  let pnpmLog: string;
  const realFix = (): Record<string, string> => ({
    COMMIT_TASK_FIX: '',
    PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`,
  });
  const pnpmCalls = (): string[] =>
    existsSync(pnpmLog) ? readFileSync(pnpmLog, 'utf8').split('\n').filter(Boolean) : [];

  beforeEach(() => {
    pnpmLog = join(dir, 'pnpm.log');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'pnpm'), `#!/bin/sh\necho "$@" >> '${pnpmLog}'\nexit 0\n`, { mode: 0o755 });
    mkdirSync(join(work, 'scripts'));
    copyFileSync(
      resolve(__dirname, '..', '..', '..', '..', 'scripts', 'fix-changed.mjs'),
      join(work, 'scripts', 'fix-changed.mjs'),
    );
    git('add', '--', 'scripts/fix-changed.mjs');
    git('commit', '-q', '-m', 'add the formatter');
    writeFileSync(ownership, JSON.stringify({ '1': ['a/one.ts', 'b/two.ts'] }));
  });

  it('commits a deletion-only task (the formatter has no file left to format)', () => {
    rmSync(join(work, 'a', 'one.ts'));
    const result = run([ownership, '1', msgFile(), 'plan.md'], realFix());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('fix: no changed files.');
    expect(git('show', '--name-status', '--format=', 'HEAD').trim()).toBe('D\ta/one.ts\nM\tplan.md');
    expect(pnpmCalls()).toEqual([]);
    expect(status()).toBe('');
  });

  it('commits a task that deletes one owned file and modifies another, formatting only the one left', () => {
    rmSync(join(work, 'a', 'one.ts'));
    write('b/two.ts', 'two v2\n');
    const result = run([ownership, '1', msgFile(), 'plan.md'], realFix());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('fix: clean.');
    expect(git('show', '--name-status', '--format=', 'HEAD').trim()).toBe('D\ta/one.ts\nM\tb/two.ts\nM\tplan.md');
    const calls = pnpmCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('prettier --write');
    expect(calls[0]).toContain('b/two.ts');
    expect(calls[0]).not.toContain('a/one.ts');
  });

  it('commits a normal modify after the formatter prints fix: clean.', () => {
    write('a/one.ts', 'one v2\n');
    const result = run([ownership, '1', msgFile(), 'plan.md'], realFix());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('fix: clean.');
    expect(filesOf('HEAD')).toEqual(['a/one.ts', 'plan.md']);
    expect(pnpmCalls()).toHaveLength(1);
    expect(pnpmCalls()[0]).toContain('a/one.ts');
  });

  it('still exits 1 when the real formatter reports issues it cannot fix', () => {
    writeFileSync(join(dir, 'bin', 'pnpm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    write('a/one.ts', 'one v2\n');
    const before = commitCount();
    const result = run([ownership, '1', msgFile(), 'plan.md'], realFix());
    expect(result.status).toBe(1);
    expect(commitCount()).toBe(before);
  });
});

describe('commit-task.sh index.lock', () => {
  it('retries while index.lock is held and succeeds once it is gone', async () => {
    write('a/one.ts', 'one v2\n');
    const lockFile = join(work, '.git', 'index.lock');
    writeFileSync(lockFile, '');
    const result = await runAsync(
      [ownership, '1', msgFile(), 'plan.md'],
      { COMMIT_TASK_RETRY_SLEEP: '0.2' },
      (stderr) => {
        if (stderr.includes('RETRY 2') && existsSync(lockFile)) rmSync(lockFile);
      },
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain('RETRY 2');
    expect(filesOf('HEAD')).toEqual(['a/one.ts', 'plan.md']);
  }, 30_000);

  it('exits 1 after the retries when index.lock is held forever', () => {
    write('a/one.ts', 'one v2\n');
    writeFileSync(join(work, '.git', 'index.lock'), '');
    const before = commitCount();
    const result = run([ownership, '1', msgFile(), 'plan.md'], { COMMIT_TASK_RETRIES: '3' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('RETRY 3');
    expect(result.stderr).not.toContain('RETRY 4');
    expect(commitCount()).toBe(before);
  });

  it('tries 30 times by default, never removing index.lock, then exits 1', () => {
    write('a/one.ts', 'one v2\n');
    const lockFile = join(work, '.git', 'index.lock');
    writeFileSync(lockFile, '');
    const result = run([ownership, '1', msgFile(), 'plan.md'], { COMMIT_TASK_RETRY_SLEEP: '0.01' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('RETRY 30 of 30');
    expect(result.stderr).not.toContain('RETRY 31');
    expect(existsSync(lockFile)).toBe(true);
    expect(existsSync(join(dir, 'tmp', 'agentdesk-git.lock'))).toBe(false);
  }, 30_000);

  it('waits a jittered 0.2 to 1 s between tries by default', () => {
    write('a/one.ts', 'one v2\n');
    writeFileSync(join(work, '.git', 'index.lock'), '');
    const env2 = { COMMIT_TASK_RETRIES: '2', COMMIT_TASK_RETRY_SLEEP: '' };
    const result = run([ownership, '1', msgFile(), 'plan.md'], env2);
    expect(result.status).toBe(1);
    const waits = [...result.stderr.matchAll(/waiting ([0-9.]+) s/g)].map((match) => Number(match[1]));
    expect(waits).toHaveLength(2);
    for (const wait of waits) {
      expect(wait).toBeGreaterThanOrEqual(0.2);
      expect(wait).toBeLessThanOrEqual(1);
    }
  }, 30_000);
});

describe('commit-task.sh git lock', () => {
  it('waits for the named git lock and leaves LOCK_NAME unset for the formatter', async () => {
    writeFileSync(
      fixStub,
      `#!/usr/bin/env bash\necho "LOCK_NAME=\${LOCK_NAME-unset}" >> '${fixLog}'\necho 'fix: clean.'\n`,
      { mode: 0o755 },
    );
    write('a/one.ts', 'one v2\n');
    const lockDir = join(dir, 'tmp', 'agentdesk-git.lock');
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, 'pid'), `${process.pid}\n`);
    const before = commitCount();
    const pending = runAsync([ownership, '1', msgFile(), 'plan.md']);
    while (!existsSync(fixLog)) await new Promise((done) => setTimeout(done, 20));
    await new Promise((done) => setTimeout(done, 300));
    expect(commitCount()).toBe(before);
    rmSync(lockDir, { recursive: true });
    const result = await pending;
    expect(result.code, result.stderr).toBe(0);
    expect(commitCount()).toBe(before + 1);
    expect(readFileSync(fixLog, 'utf8')).toBe('LOCK_NAME=unset\n');
  }, 30_000);
});

describe('commit-task.sh formatter environment', () => {
  it('runs the formatter with GIT_OPTIONAL_LOCKS=0, so its git status never takes index.lock', () => {
    writeFileSync(
      fixStub,
      `#!/usr/bin/env bash\necho "GIT_OPTIONAL_LOCKS=\${GIT_OPTIONAL_LOCKS-unset}" >> '${fixLog}'\necho 'fix: clean.'\n`,
      { mode: 0o755 },
    );
    write('a/one.ts', 'one v2\n');
    const result = commit('1');
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(fixLog, 'utf8')).toBe('GIT_OPTIONAL_LOCKS=0\n');
  });
});

describe('commit-task.sh concurrency', () => {
  it('3 concurrent invocations on disjoint tasks give 3 commits with exactly their paths', async () => {
    write('a/one.ts', 'one v2\n');
    write('a/new.ts', 'new\n');
    write('b/two.ts', 'two v2\n');
    write('c/three.ts', 'three v2\n');
    const results = await Promise.all(
      ['1', '2', '3'].map((task) => runAsync([ownership, task, msgFile(`feat(x): task ${task}\n`), 'plan.md'])),
    );
    for (const result of results) expect(result.code, result.stderr).toBe(0);
    expect(commitCount()).toBe(4);
    const byTask = (task: string): string => git('log', '--format=%H', '--grep', `^Task: ${task}$`).trim();
    expect(filesOf(byTask('1'))).toEqual(['a/new.ts', 'a/one.ts', 'plan.md']);
    expect(filesOf(byTask('2'))).toEqual(['b/two.ts', 'plan.md']);
    expect(filesOf(byTask('3'))).toEqual(['c/three.ts', 'plan.md']);
    expect(status()).toBe('');
    expect(git('show', 'HEAD:a/one.ts')).toBe('one v2\n');
    expect(git('show', 'HEAD:a/new.ts')).toBe('new\n');
    expect(git('show', 'HEAD:b/two.ts')).toBe('two v2\n');
    expect(git('show', 'HEAD:c/three.ts')).toBe('three v2\n');
    expect(git('show', 'HEAD:plan.md')).not.toContain('- [ ]');
  }, 30_000);
});

describe('commit-task.sh stash, pop, discard', () => {
  it('--stash then --pop restores the task’s content and leaves other tasks’ files alone', () => {
    write('a/one.ts', 'one v2\n');
    write('a/new.ts', 'new\n');
    write('b/two.ts', 'two v2\n');
    write('c/three.ts', 'three v2\n');
    git('add', '--', 'c/three.ts');
    const stash = run(['--stash', ownership, '1']);
    expect(stash.status, stash.stderr).toBe(0);
    expect(stash.stdout).toContain('STASH=dev-build task 1');
    expect(status()).toBe(' M b/two.ts\nM  c/three.ts\n');
    expect(read('a/one.ts')).toBe('one\n');
    expect(existsSync(join(work, 'a/new.ts'))).toBe(false);

    const pop = run(['--pop', ownership, '1']);
    expect(pop.status, pop.stderr).toBe(0);
    expect(read('a/one.ts')).toBe('one v2\n');
    expect(read('a/new.ts')).toBe('new\n');
    expect(read('b/two.ts')).toBe('two v2\n');
    expect(status()).toBe(' M a/one.ts\n M b/two.ts\nM  c/three.ts\n?? a/new.ts\n');
    expect(git('stash', 'list')).toBe('');
  });

  it('--pop picks the named stash even when it is not the newest', () => {
    write('a/one.ts', 'one v2\n');
    expect(run(['--stash', ownership, '1']).status).toBe(0);
    write('b/two.ts', 'two v2\n');
    expect(run(['--stash', ownership, '2']).status).toBe(0);
    expect(run(['--pop', ownership, '1']).status).toBe(0);
    expect(read('a/one.ts')).toBe('one v2\n');
    expect(read('b/two.ts')).toBe('two\n');
    expect(git('stash', 'list')).toContain('dev-build task 2');
  });

  it('--pop exits 1 when there is no stash for the task', () => {
    expect(run(['--pop', ownership, '1']).status).toBe(1);
  });

  it('--discard removes only that task’s changes', () => {
    write('a/one.ts', 'one v2\n');
    write('a/new.ts', 'new\n');
    write('b/two.ts', 'two v2\n');
    write('c/three.ts', 'three v2\n');
    git('add', '--', 'c/three.ts');
    const result = run(['--discard', ownership, '1']);
    expect(result.status, result.stderr).toBe(0);
    expect(read('a/one.ts')).toBe('one\n');
    expect(existsSync(join(work, 'a/new.ts'))).toBe(false);
    expect(status()).toBe(' M b/two.ts\nM  c/three.ts\n');
  });
});
