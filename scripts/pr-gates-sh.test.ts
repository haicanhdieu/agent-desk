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

  /** Runs verify.sh with stubs that record their arguments; returns one line per call. */
  const calls = async (
    args: string[] = [],
    extra: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number | null; log: string }> => {
    for (const name of ['pnpm', 'docker', 'curl']) {
      const body = name === 'curl' ? 'exit 7' : 'exit 0';
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "$STUB_STATE/calls"\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const code = await new Promise<number | null>((done) => {
      spawn('bash', [gates, repo, base, ...args], { env: env(extra), stdio: 'ignore' }).on('close', done);
    });
    return { code, log: readFileSync(join(state, 'calls'), 'utf8') };
  };

  it('runs only the tests the change reaches, shared packages included, and gates changed-line coverage', async () => {
    commit({ 'coverage-thresholds.json': '{}' });
    const { code, log } = await calls();
    expect(code).toBe(0);
    expect(log).toContain(`pnpm --filter @agentdesk/a exec vitest run --changed ${base}`);
    expect(log).not.toMatch(/test:unit|test:scripts|pnpm typecheck/);
    expect(log).toContain('--coverage.enabled');
    expect(log).toMatch(/patch-coverage\.ts .*coverage-thresholds\.json/);
  });

  it('checks the runner image package and runs the tests that name a changed shell script', async () => {
    commit({
      'images/runner/entrypoint.sh': 'echo hi\n',
      'scripts/entry.test.ts': '// drives entrypoint.sh\n',
    });
    const { log } = await calls();
    expect(log).toContain('pnpm --filter @agentdesk/runner lint');
    expect(log).toContain('pnpm exec vitest run --root scripts entry.test.ts');
    expect(log).toContain('pnpm exec tsc -p scripts');
    expect(log).toContain('docker build -f images/runner/Dockerfile');
  });

  it('picks only test files that name a changed script, and none from node_modules', async () => {
    commit({
      'scripts/tool.sh': 'echo hi\n',
      'scripts/tool.test.ts': '// drives tool.sh\n',
      'scripts/other.sh': '# not a test, but names tool.sh\n',
      'scripts/node_modules/dep/dep.test.ts': '// names tool.sh\n',
    });
    const { log } = await calls();
    expect(log).toMatch(/pnpm exec vitest run --root scripts tool\.test\.ts\n/);
  });

  it('builds the web app only when web files change', async () => {
    expect((await calls()).log).not.toContain('vite build');
    commit({ 'apps/web/src/main.tsx': 'export {};\n' });
    expect((await calls()).log).toContain('pnpm --filter @agentdesk/web exec vite build');
  });

  it('runs e2e only with --e2e, and only the changed specs', async () => {
    commit({ 'apps/web/e2e/mock/run.spec.ts': 'export {};\n' });
    expect((await calls()).log).not.toContain('playwright');
    const { log } = await calls(['--e2e']);
    expect(log).toContain('exec playwright test e2e/mock/run.spec.ts');
    expect(log).not.toContain('e2e/local');
  });

  it('refuses to test local specs against a stack it did not start', async () => {
    commit({ 'apps/web/e2e/local/run.spec.ts': 'export {};\n' });
    await calls(); // writes the stubs
    writeFileSync(join(bin, 'curl'), '#!/bin/sh\nexit 0\n');
    const code = await new Promise<number | null>((done) => {
      spawn('bash', [gates, repo, base, '--e2e'], { env: env(), stdio: 'ignore' }).on('close', done);
    });
    expect(code).toBe(1);
    expect(readFileSync(join(state, 'calls'), 'utf8')).not.toContain('playwright test e2e/local');
  });
});
