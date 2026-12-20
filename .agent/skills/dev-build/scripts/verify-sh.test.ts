import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/dev-build/scripts/verify.sh runs lint, typecheck and tests for every touched package. A run pod has
// 2 GiB, and each of those commands is a node process of 0.5-1 GiB, so how many run at once is what keeps the pod alive.
// The tests drive the real script in a throwaway git repo with a stub `pnpm` that records how many run at the same time.
const verify = resolve(__dirname, 'verify.sh');
// 2 packages give 4 light commands (enough to tell a cap of 1, 2 or 3 apart) and keep a serial run near 2.4 s. With 4
// packages a CHECK_CONCURRENCY=1 run is 12 x 0.4 s = 4.8 s of fixed sleeping, right at the 5 s test timeout.
const PACKAGES = ['a', 'b'];

let dir: string;
let repo: string;
let bin: string;
let state: string;
let base: string;

const sh = (cwd: string, cmd: string): string =>
  spawnSync('bash', ['-c', cmd], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  }).stdout.trim();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'verify-sh-'));
  repo = join(dir, 'repo');
  bin = join(dir, 'bin');
  state = join(dir, 'state');
  for (const d of [repo, bin, state]) mkdirSync(d);
  sh(
    repo,
    'git init -q -b main && git config user.email t@t && git config user.name t && git commit -q --allow-empty -m base',
  );
  base = sh(repo, 'git rev-parse HEAD');
  for (const p of PACKAGES) {
    mkdirSync(join(repo, 'packages', p), { recursive: true });
    writeFileSync(join(repo, 'packages', p, 'index.ts'), `export const ${p} = 1;\n`);
  }
  sh(repo, 'git add -A && git commit -q -m change');
  // `pnpm` counts the commands running at this moment (its own marker included) and holds for a short while.
  const stub = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub(
    'pnpm',
    `mkdir "$STUB_STATE/run.$$"; ls "$STUB_STATE" | grep -c '^run\\.' >> "$STUB_STATE/peaks"; sleep 0.4; rmdir "$STUB_STATE/run.$$"`,
  );
  stub('devbox', 'echo "fix: clean."');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// A run pod exports CHECK_CONCURRENCY (scripts/runner-env.sh); drop it so the tests do not depend on the caller's env.
const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const inherited = { ...process.env };
  delete inherited['CHECK_CONCURRENCY'];
  delete inherited['VERIFY_MAX_PARALLEL'];
  delete inherited['AGENTDESK_LOCK_HELD']; // set when this suite itself runs under the lock
  return {
    ...inherited,
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
    STUB_STATE: state,
    VERIFY_LOCK_DIR: join(dir, 'lock'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    // No real memory guard unless a test gives one: it would read this machine's memory.
    MEM_GUARD: join(dir, 'no-mem-guard.sh'),
    ...extra,
  };
};

const peak = (): number =>
  Math.max(0, ...readFileSync(join(state, 'peaks'), 'utf8').split('\n').filter(Boolean).map(Number));

/** Starts verify.sh and resolves with its exit code once it ends. */
const runVerify = (extra: NodeJS.ProcessEnv = {}): Promise<number | null> =>
  new Promise((done) => {
    const child = spawn('bash', [verify, repo, base], { env: env(extra), stdio: 'ignore' });
    child.on('close', done);
  });

describe('verify.sh', { timeout: 60_000 }, () => {
  it('names each failed test case, so the next round can run it again', async () => {
    writeFileSync(join(repo, 'packages/a/x.test.ts'), "it('boom', () => {});\n");
    sh(repo, 'git add -A && git commit -q -m test');
    writeFileSync(
      join(bin, 'pnpm'),
      '#!/bin/sh\ncase "$*" in *vitest*) echo " FAIL  x.test.ts > group > boom"; exit 1;; esac\n',
    );
    const r = spawnSync('bash', [verify, repo, base], { env: env(), encoding: 'utf8' });
    expect(r.stdout).toContain('FAILED_CASE: packages/a/x.test.ts::group > boom');
  });

  it('says so when a red test run names no case', async () => {
    writeFileSync(join(repo, 'packages/a/x.test.ts'), "it('boom', () => {});\n");
    sh(repo, 'git add -A && git commit -q -m test');
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\ncase "$*" in *vitest*) exit 137;; esac\n');
    const r = spawnSync('bash', [verify, repo, base], { env: env(), encoding: 'utf8' });
    expect(r.stdout).toContain('FAILED_UNNAMED: packages_a');
  });

  it('passes when every command passes', async () => {
    expect(await runVerify()).toBe(0);
  });

  it('runs at most 2 lint/typecheck commands at the same time, however many packages changed', async () => {
    expect(await runVerify()).toBe(0);
    // 2 packages x (lint + typecheck) = 4 light commands; run all at once they peak at 4.
    expect(peak()).toBeLessThanOrEqual(2);
    expect(peak()).toBe(2);
  });

  it('follows CHECK_CONCURRENCY: 1 runs the lint/typecheck commands one at a time', async () => {
    expect(await runVerify({ CHECK_CONCURRENCY: '1' })).toBe(0);
    expect(peak()).toBe(1);
  });

  it('VERIFY_MAX_PARALLEL wins over CHECK_CONCURRENCY', async () => {
    expect(await runVerify({ CHECK_CONCURRENCY: '1', VERIFY_MAX_PARALLEL: '3' })).toBe(0);
    expect(peak()).toBe(3);
  });

  it('two verify runs at once (units of a multi-unit run) take turns instead of piling up', async () => {
    const codes = await Promise.all([runVerify(), runVerify()]);
    expect(codes).toEqual([0, 0]);
    expect(peak()).toBeLessThanOrEqual(2);
    // The second run waits for the first to finish, so the two together take a while.
  }, 30_000);

  it('frees its turn when it ends, even if a command failed', async () => {
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 1\n');
    expect(await runVerify()).toBe(1);
    // The lock is gone: the next run starts at once instead of waiting for a dead holder.
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n');
    expect(await runVerify()).toBe(0);
  }, 30_000);

  it('takes over a turn whose holder is gone', async () => {
    mkdirSync(join(dir, 'lock'));
    writeFileSync(join(dir, 'lock', 'pid'), '999999\n');
    expect(await runVerify()).toBe(0);
  });
});

// The picker (select-tests.mjs) decides which test files run: only the cases the change touches, never `--changed` and
// never a whole package. A stub `pnpm` records its arguments so the tests can read the exact test commands.
describe('verify.sh test scope', { timeout: 60_000 }, () => {
  const commitFiles = (files: Record<string, string>, msg: string): string => {
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(join(repo, f, '..'), { recursive: true });
      writeFileSync(join(repo, f), body);
    }
    sh(repo, `git add -A && git commit -q -m ${msg}`);
    return sh(repo, 'git rev-parse HEAD');
  };
  const recorder = (): void => {
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho "$*" >> "$STUB_STATE/args"\nexit 0\n');
    chmodSync(join(bin, 'pnpm'), 0o755);
  };
  const args = (): string[] => {
    try {
      return readFileSync(join(state, 'args'), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  const tests = (): string[] => args().filter((a) => a.includes('vitest'));
  const verifyOut = (extra: string[] = [], envExtra: NodeJS.ProcessEnv = {}) => {
    const r = spawnSync('bash', [verify, repo, base, ...extra], { env: env(envExtra), encoding: 'utf8' });
    return { code: r.status, out: r.stdout };
  };

  beforeEach(recorder);
  const spec = (title: string): string => `it('${title}', () => {});\n`;

  it('runs the changed test files by name, with no --changed', () => {
    commitFiles({ 'packages/a/index.ts': 'export const a = 2;\n', 'packages/a/index.test.ts': spec('does x') }, 'test');
    const r = verifyOut();
    expect(r.code).toBe(0);
    expect(tests()).toEqual(['--filter @agentdesk/a exec vitest run index.test.ts --passWithNoTests -t does x$']);
    expect(args().join('\n')).not.toContain('--changed');
  });

  it('starts no test process when nothing is selected, and still passes', () => {
    const r = verifyOut();
    expect(r.code).toBe(0);
    expect(tests()).toEqual([]);
    expect(r.out).toContain('SELECTED unit packages/a: 0 selected');
    expect(r.out).toContain('VERIFY: PASS');
  });

  it('--since scopes the tests to the fix and keeps lint and typecheck on the whole branch', () => {
    commitFiles({ 'packages/a/a.test.ts': spec('a case') }, 'one');
    const first = sh(repo, 'git rev-parse HEAD');
    commitFiles({ 'packages/b/b.test.ts': spec('b case') }, 'two');
    const r = verifyOut(['--since', first]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`SCOPE: since=${first}`);
    expect(tests()).toEqual(['--filter @agentdesk/b exec vitest run b.test.ts --passWithNoTests -t b case$']);
    expect(args()).toContain('--filter @agentdesk/a lint');
    expect(args()).toContain('--filter @agentdesk/b typecheck');
  });

  it('falls back to the branch scope when --since is not an ancestor of HEAD', () => {
    commitFiles({ 'packages/a/a.test.ts': spec('a case') }, 'one');
    const r = verifyOut(['--since', 'deadbeef']);
    expect(r.out).toContain('SCOPE: since=branch (given sha is not an ancestor)');
    expect(tests()).toEqual(['--filter @agentdesk/a exec vitest run a.test.ts --passWithNoTests -t a case$']);
  });

  it('--red runs a test file the fix did not touch', () => {
    commitFiles({ 'packages/a/a.test.ts': spec('a case'), 'packages/b/b.test.ts': spec('b case') }, 'one');
    const first = sh(repo, 'git rev-parse HEAD');
    commitFiles({ 'packages/b/other.ts': 'export {};\n' }, 'two');
    const red = join(dir, 'red.txt');
    writeFileSync(red, 'packages/a/a.test.ts::a case\n');
    verifyOut(['--since', first, '--red', red]);
    expect(tests()).toEqual(['--filter @agentdesk/a exec vitest run a.test.ts --passWithNoTests -t a case$']);
  });

  it('runs several files of a package with one pattern that names only their selected cases', () => {
    commitFiles({ 'packages/a/a.test.ts': spec('a case'), 'packages/a/b.test.ts': spec('b case') }, 'two');
    verifyOut();
    expect(tests()).toEqual([
      '--filter @agentdesk/a exec vitest run a.test.ts b.test.ts --passWithNoTests -t a case$|b case$',
    ]);
  });

  it('runs only the scripts cases that changed, never the whole scripts suite', () => {
    commitFiles({ 'scripts/foo.test.ts': spec('foo case'), 'scripts/foo.sh': '#!/bin/sh\n' }, 'scripts');
    verifyOut();
    expect(tests()).toEqual(['exec vitest run --root scripts foo.test.ts -t foo case$']);
    expect(args().join('\n')).not.toContain('test:scripts');
  });

  it('fails an integration file when no container engine runs, and not when none is selected', () => {
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'docker'), 0o755);
    expect(verifyOut().code).toBe(0);
    commitFiles({ 'packages/a/x.int.test.ts': spec('int case') }, 'int');
    const r = verifyOut();
    expect(r.code).toBe(1);
    expect(r.out).toContain('no container engine is running');
    expect(tests()).toEqual([]);
  });

  it('runs an integration file when an engine runs', () => {
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'docker'), 0o755);
    commitFiles({ 'packages/a/x.int.test.ts': spec('int case') }, 'int');
    expect(verifyOut().code).toBe(0);
    expect(tests()).toEqual(['--filter @agentdesk/a exec vitest run x.int.test.ts --passWithNoTests -t int case$']);
  });

  it('runs fix and every job under the memory guard, each with its own label', () => {
    commitFiles({ 'packages/a/a.test.ts': spec('a case') }, 'one');
    const guard = join(dir, 'mem-guard.sh');
    writeFileSync(guard, 'echo "$1 $2 $3 $4" >> "$STUB_STATE/guard"\nshift 5\n"$@"\n');
    const r = verifyOut([], { MEM_GUARD: guard });
    expect(r.code).toBe(0);
    expect(readFileSync(join(state, 'guard'), 'utf8').split('\n').filter(Boolean).sort()).toEqual(
      [
        'run --label verify-fix --retry-low',
        'run --label packages_a.lint --retry-low',
        'run --label packages_a.typecheck --retry-low',
        'run --label packages_b.lint --retry-low',
        'run --label packages_b.typecheck --retry-low',
        'run --label packages_a.test --retry-low',
      ].sort(),
    );
    expect(tests()).toEqual(['--filter @agentdesk/a exec vitest run a.test.ts --passWithNoTests -t a case$']);
  });

  it('a job the guard stops (exit 76) fails the run with a MEMGUARD line', () => {
    commitFiles({ 'packages/a/a.test.ts': spec('a case') }, 'one');
    const guard = join(dir, 'mem-guard.sh');
    writeFileSync(guard, 'case "$3" in *.test) exit 76 ;; esac\nshift 5\n"$@"\n');
    const r = verifyOut([], { MEM_GUARD: guard });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^MEMGUARD: packages_a\.test stopped \(exit 76, retryable\)$/m);
    expect(r.out).toMatch(/^VERIFY: FAIL$/m);
  });

  it('writes one gate record row with the head, scope, counts, seconds per job and exit', () => {
    commitFiles({ 'packages/a/a.test.ts': spec('a case') }, 'one');
    const head = sh(repo, 'git rev-parse HEAD');
    const r = verifyOut();
    expect(r.out).toMatch(/TIMING: packages_a\.test \d+/);
    const rows = readFileSync(join(repo, sh(repo, 'git rev-parse --git-path dev-build'), 'gates.tsv'), 'utf8')
      .split('\n')
      .filter(Boolean);
    expect(rows).toHaveLength(1);
    const cols = (rows[0] ?? '').split('\t');
    expect(cols[1]).toBe('verify');
    expect(cols[2]).toBe(head);
    expect(cols[4]).toBe('branch');
    expect(cols[5]).toBe('unit=1,int=0');
    expect(cols[6]).toMatch(/packages_a\.test=\d+/);
    expect(cols[7]).toBe('0');
  });
});
