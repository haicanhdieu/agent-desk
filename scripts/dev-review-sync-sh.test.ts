import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// .agent/skills/dev-review/scripts/sync.sh, driven in a throwaway repo whose `origin` is a local bare repo (no network).
// The repo holds a copy of the skill and pod scripts, because in place the script runs from the tree it switches.
const here = resolve(__dirname, '..');
const branch = 'feat/12-add-thing';

// Each test runs many real git and bash processes; the 5 s default times out on a loaded machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let dir: string;
let repo: string;

const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const inherited = { ...process.env };
  for (const key of Object.keys(inherited)) if (key.startsWith('AGENTDESK_')) delete inherited[key];
  return {
    ...inherited,
    HOME: join(dir, 'home'),
    PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`,
    VERIFY_LOCK_DIR: join(dir, 'lock'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...extra,
  };
};

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: env() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

const write = (file: string, text: string): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};

const commitFile = (file: string, text: string): string => {
  write(file, text);
  git(repo, 'add', '--', file);
  git(repo, 'commit', '-q', '-m', `change ${file}`);
  return git(repo, 'rev-parse', 'HEAD');
};

/** Pushes the PR branch (cut from main, changed by `change`) and leaves the checkout on a clean main without it. */
const pushPr = (change: () => void = () => commitFile('apps/api/src/a.ts', 'export const a = 1;\n')): string => {
  git(repo, 'switch', '-q', '-c', branch, 'main');
  change();
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'push', '-q', 'origin', branch);
  git(repo, 'switch', '-q', 'main');
  git(repo, 'branch', '-q', '-D', branch);
  return head;
};

const advanceMain = (file: string, text: string): string => {
  const head = commitFile(file, text);
  git(repo, 'push', '-q', 'origin', 'main');
  return head;
};

const run = (pod: boolean, base = 'main', script = join(repo, '.agent/skills/dev-review/scripts/sync.sh')) =>
  spawnSync('bash', [script, '5', branch, base], {
    cwd: repo,
    encoding: 'utf8',
    env: env(pod ? { AGENTDESK_REPO_DIR: repo } : {}),
  });

const current = (): string => git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
const worktrees = (): number => git(repo, 'worktree', 'list').split('\n').length;
const pnpmCalls = (): string => (existsSync(join(dir, 'pnpm.log')) ? readFileSync(join(dir, 'pnpm.log'), 'utf8') : '');
const stub = (name: string, body: string): void => {
  writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, 'bin', name), 0o755);
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sync-sh-')));
  repo = join(dir, 'repo');
  const origin = join(dir, 'origin.git');
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'home'));
  stub('pnpm', `echo "$PWD: pnpm $*" >> "${join(dir, 'pnpm.log')}"`);
  stub('devbox', 'shift 2; exec "$@"');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  for (const part of ['.agent/skills/dev-review/scripts', '.agent/skills/dev-build/scripts']) {
    cpSync(join(here, part), join(repo, part), { recursive: true });
  }
  for (const file of ['scripts/detect-env.sh', 'scripts/runner-env.sh']) {
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    cpSync(join(here, file), join(repo, file));
  }
  mkdirSync(join(repo, '.claude'));
  symlinkSync('../.agent/skills', join(repo, '.claude/skills'));
  write('shared.txt', 'base\n');
  write('AGENTS.md', '# rules\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('dev-review sync.sh on a runner pod', () => {
  it('works in place on the main checkout, so Serena sees the PR', () => {
    const head = pushPr();
    const result = run(true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`WORKTREE=${repo}\nBRANCH=${branch}\nBASE=main\nMODE=new\nIN_PLACE=yes\n`);
    expect(result.stdout).toContain(`HEAD=${head}\nPUSH_NEEDED=no\nAGENT_RULES=no\n`);
    expect(current()).toBe(branch);
    expect(worktrees()).toBe(1);
    expect(git(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe(`origin/${branch}`);
    expect(pnpmCalls()).toBe(`${repo}: pnpm install --frozen-lockfile\n`);
  });

  it('gives the same result through .claude/skills', () => {
    pushPr();
    const result = run(true, 'main', join(repo, '.claude/skills/dev-review/scripts/sync.sh'));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`WORKTREE=${repo}\n`);
  });

  it('rebases on the fresh base in place', () => {
    pushPr();
    const base = advanceMain('other.txt', 'x\n');
    const result = run(true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('REBASE=clean\n');
    expect(result.stdout).toContain('PUSH_NEEDED=yes\n');
    expect(git(repo, 'merge-base', 'HEAD', base)).toBe(base);
  });

  it('reuses the checkout when an in-place dev-build left it on the PR branch', () => {
    pushPr();
    git(repo, 'switch', '-q', branch);
    const result = run(true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`WORKTREE=${repo}\nBRANCH=${branch}\nBASE=main\nMODE=reused\nIN_PLACE=yes\n`);
  });

  it.each([
    ['.agent/models.json'],
    ['.agent/skills/dev-review/scripts/flags-extra.sh'],
    ['.claude/settings.json'],
    ['.serena/project.yml'],
    ['scripts/serena-search-guard.mjs'],
    ['apps/api/AGENTS.md'],
    ['CLAUDE.md'],
    ['.mcp.json'],
  ])('uses a run worktree and leaves the checkout alone when the PR changes %s', (file) => {
    pushPr(() => commitFile(file, 'changed\n'));
    const before = git(repo, 'rev-parse', 'HEAD');
    const result = run(true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(`not in place: the PR changes ${file}`);
    expect(result.stdout).toContain(`WORKTREE=${repo}-wt/pr-5\n`);
    expect(result.stdout).toContain('IN_PLACE=no\n');
    expect(current()).toBe('main');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(pnpmCalls()).toBe(`${repo}-wt/pr-5: pnpm install --frozen-lockfile\n`);
  });

  it.each([
    ['a delete', () => git(repo, 'rm', '-q', 'AGENTS.md')],
    ['a rename away', () => git(repo, 'mv', 'AGENTS.md', 'notes.md')],
  ])('counts %s of a protected file', (_name, change) => {
    pushPr(() => {
      change();
      git(repo, 'commit', '-q', '-m', 'move');
    });
    const result = run(true);
    expect(result.stderr).toContain('not in place: the PR changes AGENTS.md');
    expect(result.stdout).toContain(`WORKTREE=${repo}-wt/pr-5\n`);
  });

  it('uses a run worktree when the base is not main', () => {
    git(repo, 'push', '-q', 'origin', 'main:refs/heads/release');
    pushPr();
    const result = run(true, 'release');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('not in place: the base is release, not main');
    expect(result.stdout).toContain(`WORKTREE=${repo}-wt/pr-5\n`);
    expect(current()).toBe('main');
  });

  it('leaves a protected PR branch that the checkout already holds, and does not run from it', () => {
    pushPr(() => commitFile('scripts/new.mjs', '1\n'));
    git(repo, 'switch', '-q', branch);
    const result = run(true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('switched the checkout to main');
    expect(result.stdout).toContain(`WORKTREE=${repo}-wt/pr-5\n`);
    expect(current()).toBe('main');
    expect(existsSync(join(repo, 'scripts/new.mjs'))).toBe(false);
  });

  it('refuses instead of leaving a protected PR branch when the tree is dirty', () => {
    pushPr(() => commitFile('scripts/new.mjs', '1\n'));
    git(repo, 'switch', '-q', branch);
    write('stray.txt', 'x');
    const result = run(true);
    expect(result.status).toBe(3);
    expect(current()).toBe(branch);
    expect(worktrees()).toBe(1);
  });

  it('refuses a dirty tree, untracked files included, and switches nothing', () => {
    pushPr();
    write('stray.txt', 'x');
    const result = run(true);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('uncommitted changes');
    expect(current()).toBe('main');
    expect(git(repo, 'branch', '--list', branch)).toBe('');
  });

  it.each(['diverged', 'ahead'])('refuses a local branch that has %s and switches nothing', (kind) => {
    pushPr();
    git(repo, 'fetch', '-q', 'origin');
    git(repo, 'switch', '-q', '-c', branch, kind === 'ahead' ? `origin/${branch}` : 'main');
    const local = commitFile('local.txt', 'x\n');
    git(repo, 'switch', '-q', 'main');
    const result = run(true);
    expect(result.status).toBe(3);
    expect(current()).toBe('main');
    expect(git(repo, 'rev-parse', branch)).toBe(local);
  });

  it('leaves a conflict in place, mid-rebase, for the Branch syncer', () => {
    pushPr(() => commitFile('shared.txt', 'pr\n'));
    advanceMain('shared.txt', 'main\n');
    const result = run(true);
    expect(result.status, result.stderr).toBe(4);
    expect(result.stdout).toContain(`WORKTREE=${repo}\n`);
    expect(result.stdout).toContain('IN_PLACE=yes\nREBASE=conflicts\nCONFLICTS=shared.txt\n');
    expect(git(repo, 'status')).toContain('rebase');
  });

  it('goes back to main when the install fails, and can be retried', () => {
    const head = pushPr();
    advanceMain('other.txt', 'x\n');
    const ok = readFileSync(join(dir, 'bin/pnpm'), 'utf8');
    writeFileSync(join(dir, 'bin/pnpm'), '#!/bin/sh\nexit 1\n');
    const result = run(true);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('install failed; went back to main');
    expect(current()).toBe('main');
    expect(git(repo, 'branch', '--list', branch)).toBe('');
    expect(git(repo, 'ls-remote', 'origin', `refs/heads/${branch}`)).toContain(head);
    writeFileSync(join(dir, 'bin/pnpm'), ok);
    expect(run(true).status).toBe(0);
  });

  it('keeps a branch it did not create when the install fails, without its own rebase', () => {
    const head = pushPr();
    git(repo, 'fetch', '-q', 'origin');
    git(repo, 'branch', '-q', branch, `origin/${branch}`);
    advanceMain('other.txt', 'x\n');
    stub('pnpm', 'exit 1');
    expect(run(true).status).toBe(1);
    expect(current()).toBe('main');
    expect(git(repo, 'rev-parse', branch)).toBe(head);
  });
});

describe('dev-review sync.sh off a pod', () => {
  it('uses a run worktree, as before', () => {
    pushPr();
    const result = run(false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`WORKTREE=${repo}-wt/pr-5\n`);
    expect(result.stdout).toContain('IN_PLACE=no\n');
    expect(result.stderr).not.toContain('not in place');
    expect(current()).toBe('main');
    expect(pnpmCalls()).toBe(`${repo}-wt/pr-5: pnpm install\n`);
  });

  it('reuses the checkout that holds the branch, even for a protected file, as before', () => {
    pushPr(() => commitFile('scripts/new.mjs', '1\n'));
    git(repo, 'switch', '-q', branch);
    const result = run(false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`WORKTREE=${repo}\n`);
    expect(current()).toBe(branch);
  });
});
