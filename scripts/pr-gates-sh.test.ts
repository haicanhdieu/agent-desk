import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// .agent/skills/create-pr/scripts/pr-gates.sh gates only what a branch changes. The tests drive the real script in a
// throwaway git repo with stub tools that record their arguments.
const gates = resolve(__dirname, '..', '.agent', 'skills', 'create-pr', 'scripts', 'pr-gates.sh');
const PACKAGES = ['a', 'b'];

// Each test runs the real script with many git and stub processes; the 5 s default times out on a loaded machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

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
  dir = mkdtempSync(join(tmpdir(), 'pr-gates-sh-'));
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
  const stub = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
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
    MEM_GUARD: 'off', // the memory guard follows the real cgroup when this suite runs in a pod; its own cases turn it on
    ...extra,
  };
};

describe('pr-gates.sh', () => {
  const commit = (files: Record<string, string>): void => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), text);
    }
    sh(repo, 'git add -A && git commit -q -m more');
  };

  const spec = (title: string): string => `it('${title}', () => {});\n`;

  /** Runs verify.sh with stubs that record their arguments; returns one line per call. */
  const calls = async (
    args: string[] = [],
    extra: NodeJS.ProcessEnv = {},
    baseArg: string = base,
  ): Promise<{ code: number | null; log: string }> => {
    for (const name of ['pnpm', 'docker', 'curl']) {
      const body = name === 'curl' ? 'exit 7' : 'exit 0';
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "$STUB_STATE/calls"\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const code = await new Promise<number | null>((done) => {
      const child = spawn('bash', [gates, repo, baseArg, ...args], { env: env(extra) });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('close', (c) => {
        writeFileSync(join(state, 'out'), out);
        done(c);
      });
    });
    return { code, log: readFileSync(join(state, 'calls'), 'utf8') };
  };

  it("runs only the picker's test files, shared packages included, and gates changed-line coverage", async () => {
    commit({ 'coverage-thresholds.json': '{}', 'packages/a/index.test.ts': spec('does x') });
    const { code, log } = await calls();
    expect(code).toBe(0);
    expect(log).toContain(
      'pnpm --filter @agentdesk/a exec vitest run index.test.ts --passWithNoTests --coverage.enabled',
    );
    expect(log).toMatch(/run index\.test\.ts .*-t does x\$\n/);
    expect(log).not.toMatch(/--changed|test:unit|test:scripts|pnpm typecheck/);
    expect(log).toMatch(/patch-coverage\.ts .*coverage-thresholds\.json/);
  });

  it('starts no test process when the picker selects nothing, and patch coverage runs on the reports that exist', async () => {
    commit({ 'coverage-thresholds.json': '{}' });
    const { code, log } = await calls();
    expect(code).toBe(0);
    expect(log).not.toContain('vitest');
  });

  it('leaves a package.json change to CI instead of running the whole package', async () => {
    commit({ 'packages/a/package.json': '{"name":"@agentdesk/a"}' });
    const { log } = await calls();
    expect(log).not.toContain('vitest');
    const text = readFileSync(join(state, 'out'), 'utf8');
    expect(text).toContain('LEFT TO CI: packages/a/package.json (config change)');
  });

  it("runs only the picker's integration files in the coverage fallback", async () => {
    commit({
      'coverage-thresholds.json': '{}',
      'packages/a/index.test.ts': spec('unit case'),
      'packages/a/index.int.test.ts': spec('int case'),
    });
    const { log } = await calls();
    // an int file is changed, so the integration job runs at the start, named by file and never by --changed
    expect(log).toContain('exec vitest run index.int.test.ts --passWithNoTests --coverage.enabled');
    expect(log).toMatch(/run index\.int\.test\.ts .*-t int case\$\n/);
    expect(log).not.toContain('--changed');
  });

  it('writes one gate record row and reuses a pass on the same head', async () => {
    commit({ 'packages/a/index.test.ts': spec('does x') });
    const head = sh(repo, 'git rev-parse HEAD');
    await calls();
    const rec = join(repo, sh(repo, 'git rev-parse --git-path dev-build'), 'gates.tsv');
    const cols = readFileSync(rec, 'utf8').trim().split('\t');
    expect(cols.slice(1, 5)).toEqual(['pr-gates', head, base, 'branch']);
    expect(cols[7]).toBe('0');
    expect(cols[8]).toBe('-');
    const second = await calls();
    expect(readFileSync(join(state, 'out'), 'utf8')).toContain(`REUSED: pr-gates PASS @${head}`);
    expect(readFileSync(join(state, 'out'), 'utf8')).toContain('VERIFY: PASS');
    expect(second.log.split('\n').filter((l) => l.includes('vitest'))).toHaveLength(1); // only the first run ran it
  });

  it('does not reuse after a new commit, with a dirty tree, after a failed row, or with other options', async () => {
    commit({ 'packages/a/index.test.ts': spec('does x') });
    await calls();
    const runs = (log: string): number => log.split('\n').filter((l) => l.includes('vitest')).length;
    commit({ 'packages/a/more.test.ts': spec('more') });
    expect(runs((await calls()).log)).toBe(2); // a new head runs again
    writeFileSync(join(repo, 'dirty.txt'), 'x');
    expect(runs((await calls()).log)).toBe(3); // a dirty tree runs again
    rmSync(join(repo, 'dirty.txt'));
    const rec = join(repo, sh(repo, 'git rev-parse --git-path dev-build'), 'gates.tsv');
    writeFileSync(rec, readFileSync(rec, 'utf8').replace(/\t0\t-\n/g, '\t1\t-\n'));
    expect(runs((await calls()).log)).toBe(4); // a failed row never counts
    expect(runs((await calls(['--force'])).log)).toBe(5); // --force runs anyway
  });

  it('does not reuse when the base moved', async () => {
    commit({ 'packages/a/index.test.ts': spec('does x') });
    await calls();
    const runs = (log: string): number => log.split('\n').filter((l) => l.includes('vitest')).length;
    // the same head, a later base: another merge-base, another scope
    expect(runs((await calls([], {}, sh(repo, 'git rev-parse HEAD~1'))).log)).toBe(2);
  });

  it('checks the runner image package and runs the tests that name a changed shell script', async () => {
    commit({
      'images/runner/entrypoint.sh': 'echo hi\n',
      // stands in for the real assembler: writes a Dockerfile into the directory it is given
      'scripts/runner-context.mjs':
        "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2] + '/Dockerfile', 'FROM scratch\\n');\n",
      'scripts/entry.test.ts': "it('drives it', () => { run('entrypoint.sh'); });\n",
    });
    const { log } = await calls();
    expect(log).toContain('pnpm --filter @agentdesk/runner lint');
    expect(log).toContain('pnpm exec vitest run --root scripts entry.test.ts');
    expect(log).toContain('pnpm exec tsc -p scripts');
    expect(log).toMatch(/docker build -f \S+\/Dockerfile -t agentdesk-runner:verify \S+\n/);
    expect(log).not.toContain('docker build -f images/runner/Dockerfile');
  });

  it('picks only test files that name a changed script, and none from node_modules', async () => {
    commit({
      'scripts/tool.sh': 'echo hi\n',
      'scripts/tool.test.ts': "it('drives tool', () => { run('tool.sh'); });\n",
      'scripts/other.sh': '# not a test, but names tool.sh\n',
      'scripts/node_modules/dep/dep.test.ts': "it('dep', () => { run('tool.sh'); });\n",
    });
    const { log } = await calls();
    expect(log).toMatch(/pnpm exec vitest run --root scripts tool\.test\.ts -t drives tool\$\n/);
  });

  it('builds the web app only when web files change', async () => {
    expect((await calls()).log).not.toContain('vite build');
    commit({ 'apps/web/src/main.tsx': 'export {};\n' });
    expect((await calls()).log).toContain('pnpm --filter @agentdesk/web exec vite build');
  });

  it('runs e2e only with --e2e, and only the changed specs', async () => {
    commit({
      // a spec the picker can map to a case (it selects cases only, never a whole file)
      'apps/web/e2e/mock/run.spec.ts': "test('TC-1.1: runs', async () => {\n  await run();\n});\n",
    });
    expect((await calls()).log).not.toContain('playwright');
    const { log } = await calls(['--e2e']);
    expect(log).toContain('exec playwright test e2e/mock/run.spec.ts -g TC-1\\.1: runs$\n');
    expect(log).not.toContain('e2e/local');
  });

  it('runs the cases of one spec in one playwright command, so a serial group keeps its order', async () => {
    commit({
      'apps/web/e2e/mock/run.spec.ts':
        "test('TC-1.1: runs', async () => {});\ntest('TC-1.2: stops', async () => {});\n",
    });
    const { log } = await calls(['--e2e']);
    expect(log.split('\n').filter((l) => l.includes('playwright test'))).toEqual([
      'pnpm --filter @agentdesk/web exec playwright test e2e/mock/run.spec.ts -g (TC-1\\.1: runs|TC-1\\.2: stops)$',
    ]);
  });

  // e2e-changed.sh by itself, as `pr-gates.sh --e2e` calls it in a runner pod (third argument yes).
  const e2eChanged = resolve(__dirname, '..', '.agent', 'skills', 'create-pr', 'scripts', 'e2e-changed.sh');
  const fakePod = (): NodeJS.ProcessEnv => {
    const cg = join(dir, 'cgroup');
    mkdirSync(cg);
    writeFileSync(join(cg, 'memory.max'), `${4096 * 1048576}\n`);
    writeFileSync(join(cg, 'memory.current'), `${2100 * 1048576}\n`);
    return {
      MEM_GUARD: 'on',
      MEM_GUARD_CGROUP_DIR: cg,
      MEM_GUARD_PROC_DIR: join(dir, 'no-proc'),
      MEM_GUARD_INTERVAL: '1',
      MEM_GUARD_STALL: '0',
      MEM_GUARD_GRACE: '1',
    };
  };

  it('in a runner pod, runs the mock build and each Playwright run under the memory guard with --workers=1', async () => {
    commit({ 'apps/web/e2e/mock/run.spec.ts': "test('TC-1.1: runs', async () => {\n  await run();\n});\n" });
    await calls(); // writes the stubs
    rmSync(join(state, 'calls'));
    const r = spawnSync('bash', [e2eChanged, repo, base, 'yes'], { env: env(fakePod()), encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(readFileSync(join(state, 'calls'), 'utf8').split('\n').filter(Boolean)).toEqual([
      'pnpm --filter @agentdesk/web exec vite build --mode mock',
      'pnpm --filter @agentdesk/web exec playwright test e2e/mock/run.spec.ts -g TC-1\\.1: runs$ --workers=1',
    ]);
    const samples = readFileSync(join(repo, '.git', 'dev-build', 'mem.tsv'), 'utf8');
    expect(samples).toContain('\tstart\tvite-build\t');
    expect(samples).toContain('\tstart\tplaywright\t');
  });

  it('exits 75 with a MEMGUARD line, not a failure, when the guard stops an e2e step twice', async () => {
    commit({ 'apps/web/e2e/mock/run.spec.ts': "test('TC-1.1: runs', async () => {\n  await run();\n});\n" });
    const pod = fakePod();
    const current = join(String(pod['MEM_GUARD_CGROUP_DIR']), 'memory.current');
    writeFileSync(
      join(bin, 'pnpm'),
      `#!/bin/sh
case "$*" in *playwright*)
  trap 'echo ${2100 * 1048576} > "${current}"; exit 143' TERM
  echo ${3900 * 1048576} > "${current}"; sleep 30 & wait ;;
esac
exit 0
`,
    );
    chmodSync(join(bin, 'pnpm'), 0o755);
    const r = spawnSync('bash', [e2eChanged, repo, base, 'yes'], { env: env(pod), encoding: 'utf8' });
    expect(r.status).toBe(75);
    expect(r.stdout).toContain(
      'MEMGUARD: an e2e step was stopped for memory twice: no result (memory), not a test failure',
    );
  });

  it('refuses to test local specs against a stack it did not start', async () => {
    commit({
      // a spec the picker can map to a case (it selects cases only, never a whole file)
      'apps/web/e2e/local/run.spec.ts': "test('TC-1.1: runs', async () => {\n  await run();\n});\n",
    });
    await calls(); // writes the stubs
    writeFileSync(join(bin, 'curl'), '#!/bin/sh\nexit 0\n');
    const code = await new Promise<number | null>((done) => {
      spawn('bash', [gates, repo, base, '--e2e'], { env: env(), stdio: 'ignore' }).on('close', done);
    });
    expect(code).toBe(1);
    expect(readFileSync(join(state, 'calls'), 'utf8')).not.toContain('playwright test e2e/local');
  });
});
