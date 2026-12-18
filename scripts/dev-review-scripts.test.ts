import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// preflight.sh, board.sh, pod-run.sh and cleanup.sh. `gh`, `pnpm` and `devbox` are shims (no network). A runner pod has
// no `jq`, so `jq` on PATH fails here; the `gh` shim reaches the real one only to play gh's built-in --jq.
const skills = resolve(__dirname, '..', '.agent', 'skills');
const preflight = join(skills, 'dev-review/scripts/preflight.sh');
const board = join(skills, 'dev-build/scripts/board.sh');
const podRun = join(skills, 'dev-review/scripts/pod-run.sh');
const cleanup = join(skills, 'dev-review/scripts/cleanup.sh');
const realJq = spawnSync('bash', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();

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
    // No real memory guard unless a test gives one: it would read this machine's memory.
    MEM_GUARD: join(dir, 'no-mem-guard.sh'),
    ...extra,
  };
};

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: env() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

const stub = (name: string, body: string): void => {
  writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, 'bin', name), 0o755);
};

const log = (name: string): string => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');

type Pr = {
  state: string;
  isCrossRepository: boolean;
  headRefName: string;
  baseRefName: string;
  closingIssuesReferences: { number: number }[];
  body: string;
  comments: { body: string }[];
};
const openPr: Pr = {
  state: 'OPEN',
  isCrossRepository: false,
  headRefName: 'feat/12-add-thing',
  baseRefName: 'main',
  closingIssuesReferences: [{ number: 12 }],
  body: 'Closes #12',
  comments: [],
};

/** A `gh` that answers from fixtures and applies --jq to them, as the real one does. */
const fakeGh = (pr: Pr, boardMode: 'ok' | 'none' = 'ok'): void => {
  writeFileSync(join(dir, 'pr.json'), JSON.stringify(pr));
  const items = { items: [{ content: { url: 'https://github.com/o/r/issues/12' }, status: 'In review' }] };
  const fields = { fields: [{ name: 'Status', id: 'F1', options: [{ name: 'QA', id: 'O1' }] }] };
  writeFileSync(join(dir, 'items.json'), JSON.stringify(items));
  writeFileSync(join(dir, 'fields.json'), JSON.stringify(fields));
  const gone = boardMode === 'none' ? 'echo "no project" >&2; exit 1' : ':';
  stub(
    'gh',
    `echo "$*" >> "${join(dir, 'gh.log')}"
all="$*"
filter=""
while [ $# -gt 0 ]; do case "$1" in --jq|-q) filter=$2; shift 2 ;; *) shift ;; esac; done
out() { if [ -n "$filter" ]; then "${realJq}" -r "$filter" "$1"; else cat "$1"; fi; }
j() { printf '%s' "$1" > "${join(dir, 'tmp.json')}"; out "${join(dir, 'tmp.json')}"; }
case "$all" in
  "repo view"*) j '{"nameWithOwner":"o/r"}' ;;
  "pr view"*) out "${join(dir, 'pr.json')}" ;;
  "project "*) ${gone}
    case "$all" in
      "project item-list"*) out "${join(dir, 'items.json')}" ;;
      "project field-list"*) out "${join(dir, 'fields.json')}" ;;
      "project view"*) j '{"id":"P1"}' ;;
      "project item-add"*) j '{"id":"I1"}' ;;
    esac ;;
  "issue view"*) j '{"labels":[],"number":12}' ;;
esac`,
  );
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'dev-review-sh-')));
  repo = join(dir, 'repo');
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'home'));
  stub('jq', 'echo "jq: not found" >&2; exit 127');
  stub('pnpm', `echo "pnpm $*" >> "${join(dir, 'cmd.log')}"`);
  stub('devbox', `echo "devbox $*" >> "${join(dir, 'cmd.log')}"`);
  stub('node', `echo "node $*" >> "${join(dir, 'cmd.log')}"`);
  git(dir, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const sh = (script: string, args: string[], extra: NodeJS.ProcessEnv = {}, cwd = repo) =>
  spawnSync('bash', [script, ...args], { cwd, encoding: 'utf8', env: env(extra) });

describe('dev-review preflight.sh without jq', () => {
  it('prints the PR facts', () => {
    fakeGh(openPr);
    const result = sh(preflight, ['5']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      'VERDICT=GO\nREPO=o/r\nPR=5\nHEAD_BRANCH=feat/12-add-thing\nBASE_BRANCH=main\nISSUE=12\nBOARD=In review\n',
    );
  });

  it('reads the issue from the body when GitHub links none', () => {
    fakeGh({ ...openPr, closingIssuesReferences: [], body: 'About #3\n\nFixes: #12\nRefs #4' });
    expect(sh(preflight, ['5']).stdout).toContain('ISSUE=12\n');
  });

  it('says ISSUE=none without a linked issue', () => {
    fakeGh({ ...openPr, closingIssuesReferences: [], body: '' });
    const result = sh(preflight, ['5']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('ISSUE=none\nBOARD=none\n');
  });

  it.each([
    [{ state: 'MERGED' }, 'PR #5 is MERGED'],
    [{ isCrossRepository: true }, 'from a fork'],
    [{ comments: [{ body: '**dev-review: I stopped before merging.' }] }, 'has no answer yet'],
  ])('stops on %j', (change, reason) => {
    fakeGh({ ...openPr, ...change });
    const result = sh(preflight, ['5']);
    expect(result.status).toBe(10);
    expect(result.stdout).toContain(reason);
  });

  it('goes on when the project has no board', () => {
    fakeGh(openPr, 'none');
    const result = sh(preflight, ['5']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('VERDICT=GO\n');
    expect(result.stdout).toContain('BOARD=none\n');
    expect(result.stderr).toContain('board unavailable');
  });
});

describe('board.sh without jq', () => {
  it('sets a status', () => {
    fakeGh(openPr);
    const result = sh(board, ['status', '12', 'QA']);
    expect(result.status, result.stderr).toBe(0);
    expect(log('gh.log')).toContain('--field-id F1 --single-select-option-id O1');
  });
});

describe('dev-review pod-run.sh', () => {
  const onPod = (): NodeJS.ProcessEnv => {
    mkdirSync(join(repo, 'scripts'));
    writeFileSync(join(repo, 'scripts/detect-env.sh'), 'echo mode=runner-pod\n');
    return {};
  };

  it.each([
    [['fix'], 'devbox run fix'],
    [['install'], 'devbox run -- pnpm install'],
    [['run', 'pnpm', 'lint'], 'pnpm lint'],
  ])('off a pod runs %j through devbox as before', (args, want) => {
    const result = sh(podRun, [repo, ...args]);
    expect(result.status, result.stderr).toBe(0);
    expect(log('cmd.log')).toBe(`${want}\n`);
  });

  it.each([
    [['fix'], 'node scripts/fix-changed.mjs'],
    [['install'], 'pnpm install'],
    [['install', '--frozen-lockfile'], 'pnpm install --frozen-lockfile'],
    [['run', 'pnpm', 'typecheck'], 'pnpm typecheck'],
  ])('on a pod runs %j without devbox', (args, want) => {
    onPod();
    const result = sh(podRun, [repo, ...args]);
    expect(result.status, result.stderr).toBe(0);
    expect(log('cmd.log')).toBe(`${want}\n`);
  });

  it('exits with the command’s code', () => {
    onPod();
    expect(sh(podRun, [repo, 'run', 'false']).status).toBe(1);
  });

  it.each([
    [['fix'], 'run --label pod-run-fix --retry-low -- node scripts/fix-changed.mjs'],
    [['run', 'pnpm', 'typecheck'], 'run --label pod-run-run --retry-low -- pnpm typecheck'],
  ])('runs %j under the memory guard when there is one', (args, want) => {
    onPod();
    const guard = join(dir, 'mem-guard.sh');
    writeFileSync(guard, `echo "$*" >> "${join(dir, 'guard.log')}"\nshift 5\n"$@"\n`);
    const result = sh(podRun, [repo, ...args], { MEM_GUARD: guard });
    expect(result.status, result.stderr).toBe(0);
    expect(log('guard.log')).toBe(`${want}\n`);
    expect(log('cmd.log')).toBe(`${want.split(' -- ')[1]}\n`);
  });

  it('passes the guard’s exit 76 through, so the agent can wait and retry once', () => {
    onPod();
    const guard = join(dir, 'mem-guard.sh');
    writeFileSync(guard, 'exit 76\n');
    expect(sh(podRun, [repo, 'run', 'pnpm', 'typecheck'], { MEM_GUARD: guard }).status).toBe(76);
    expect(log('cmd.log')).toBe('');
  });

  it.each([[[]], [['nope']], [['run']]])('rejects %j', (args) => {
    expect(sh(podRun, [repo, ...args]).status).toBe(2);
  });
});

describe('dev-review cleanup.sh', () => {
  const origin = (): void => {
    const bare = join(dir, 'origin.git');
    git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', '-q', '-u', 'origin', 'main');
  };

  it('removes a run worktree', () => {
    const wt = join(dir, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', wt);
    const result = sh(cleanup, [wt]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(wt)).toBe(false);
    expect(result.stdout).toContain('CLEANUP=removed-worktree\n');
  });

  it('never removes the main checkout: it goes to an up-to-date main', () => {
    origin();
    git(repo, 'switch', '-q', '-c', 'feat/x');
    const other = join(dir, 'other');
    git(dir, 'clone', '-q', join(dir, 'origin.git'), other);
    git(other, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'merged');
    git(other, 'push', '-q', 'origin', 'main');
    const result = sh(cleanup, [repo]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('CLEANUP=checkout-on-main\n');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(other, 'rev-parse', 'HEAD'));
  });

  it('leaves a dirty main checkout alone', () => {
    origin();
    git(repo, 'switch', '-q', '-c', 'feat/x');
    writeFileSync(join(repo, 'stray.txt'), 'x');
    const result = sh(cleanup, [repo]);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('left on feat/x');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat/x');
  });
});
