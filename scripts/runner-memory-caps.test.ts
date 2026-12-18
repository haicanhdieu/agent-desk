import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

// A run pod has a fixed memory limit and the repo's own tools size their pools from the host CPU count, so an
// uncapped `pnpm test` or `pnpm typecheck` can OOM the pod (the kernel kills it with exit 137 and the run shows as
// paused). runner-env.sh caps what one pod runs at once, from the pod's cgroup; these tests pin that.
const root = resolve(__dirname, '..');
const envScript = resolve(__dirname, 'runner-env.sh');

const agentEnv = resolve(__dirname, 'runner-agent-env.mjs');
const MIB = 1048576;

let home: string;
let cg: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'runner-env-'));
  cg = join(home, 'cgroup'); // absent until pod() makes it: no limit, as on a laptop
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** A fake pod cgroup: the memory limit in MiB and the cpu.max line. */
const pod = (limitMib: number | 'max', cpuMax = 'max 100000'): void => {
  mkdirSync(cg, { recursive: true });
  writeFileSync(join(cg, 'memory.max'), limitMib === 'max' ? 'max\n' : `${limitMib * MIB}\n`);
  writeFileSync(join(cg, 'cpu.max'), `${cpuMax}\n`);
};

const CAPS = ['VITEST_MAX_WORKERS', 'E2E_WORKERS', 'NODE_OPTIONS', 'CHECK_CONCURRENCY', 'AGENTDESK_CAPS'];
const cleanEnv = (env: Record<string, string>): Record<string, string> => ({
  PATH: process.env['PATH'] ?? '',
  HOME: home,
  MEM_GUARD_CGROUP_DIR: cg,
  ...env,
});

/** Sources runner-env.sh in a clean shell and returns the variables the caps are made of. */
function sourced(env: Record<string, string> = {}): Record<string, string> {
  const r = spawnSync(
    'bash',
    ['-c', `set -u; . "${envScript}"; ${CAPS.map((k) => `printf '%s\\n' "${k}=\${${k}-}"`).join('; ')}`],
    { encoding: 'utf8', env: cleanEnv(env) },
  );
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  return Object.fromEntries(
    r.stdout
      .trim()
      .split('\n')
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
}

describe('runner-env.sh memory caps', () => {
  it('with no limit: vitest 2 workers, Playwright 1, heap 2560', () => {
    const v = sourced();
    expect(v['VITEST_MAX_WORKERS']).toBe('2');
    expect(v['E2E_WORKERS']).toBe('1');
    expect(v['NODE_OPTIONS']).toBe('--max-old-space-size=2560');
    pod('max');
    expect(sourced()).toEqual(v);
  });

  it('runs one turbo task at a time, because a whole-repo typecheck starts two tsc processes at once', () => {
    expect(sourced()['CHECK_CONCURRENCY']).toBe('1');
  });

  it.each([
    [2048, '1024', '1'],
    [3072, '1272', '1'],
    [4096, '2296', '1'],
    [6143, '2560', '1'],
    [6144, '2560', '2'],
    [8192, '2560', '2'],
  ])('a %i MiB pod: heap %s (limit - 1800, between 1024 and 2560) and %s vitest worker(s)', (limit, heap, workers) => {
    pod(limit);
    const v = sourced();
    expect(v['NODE_OPTIONS']).toBe(`--max-old-space-size=${heap}`);
    expect(v['VITEST_MAX_WORKERS']).toBe(workers);
    expect(v['E2E_WORKERS']).toBe('1');
    expect(v['AGENTDESK_CAPS']).toBe(`${limit}:${heap}`);
  });

  it('never more workers than the pod has CPUs (the cgroup quota, not nproc)', () => {
    pod(8192, '100000 100000');
    expect(sourced()['VITEST_MAX_WORKERS']).toBe('1');
    pod(8192, '150000 100000');
    expect(sourced()['VITEST_MAX_WORKERS']).toBe('2');
    pod(8192, '50000 100000');
    expect(sourced()['VITEST_MAX_WORKERS']).toBe('1');
  });

  it('keeps NODE_OPTIONS the caller already set and adds the cap once', () => {
    expect(sourced({ NODE_OPTIONS: '--no-warnings' })['NODE_OPTIONS']).toBe('--no-warnings --max-old-space-size=2560');
    expect(sourced({ NODE_OPTIONS: '--max-old-space-size=3072' })['NODE_OPTIONS']).toBe('--max-old-space-size=3072');
  });

  it('keeps a worker count the caller already set', () => {
    pod(4096);
    expect(sourced({ VITEST_MAX_WORKERS: '4', E2E_WORKERS: '3', CHECK_CONCURRENCY: '2' })).toMatchObject({
      VITEST_MAX_WORKERS: '4',
      E2E_WORKERS: '3',
      CHECK_CONCURRENCY: '2',
    });
  });

  it('keeps its own caps when sourced again on the same pod, a lowered worker count included', () => {
    pod(8192);
    const again = { ...sourced(), VITEST_MAX_WORKERS: '1' };
    expect(sourced(again)).toEqual(again);
  });

  it('derives the caps again when the pod was resized since they were written', () => {
    pod(8192);
    const big = sourced({ NODE_OPTIONS: '--no-warnings' });
    expect(big['NODE_OPTIONS']).toBe('--no-warnings --max-old-space-size=2560');
    pod(4096);
    expect(sourced(big)).toMatchObject({
      NODE_OPTIONS: '--no-warnings --max-old-space-size=2296',
      VITEST_MAX_WORKERS: '1',
      AGENTDESK_CAPS: '4096:2296',
    });
  });

  it('is safe to source twice', () => {
    const r = spawnSync('bash', ['-c', `. "${envScript}"; . "${envScript}"; printf %s "$NODE_OPTIONS"`], {
      encoding: 'utf8',
      env: cleanEnv({}),
    });
    expect(r.stdout).toBe('--max-old-space-size=2560');
  });
});

describe('runner-agent-env.mjs (the caps in every agent shell)', () => {
  const Settings = z.object({ env: z.record(z.string(), z.string()), hooks: z.unknown().optional() });
  const write = (file: string, env: Record<string, string> = {}) =>
    spawnSync('bash', ['-c', `. "${envScript}" && node "${agentEnv}" "${file}"`], {
      encoding: 'utf8',
      env: cleanEnv(env),
    });
  const read = (file: string) => Settings.parse(JSON.parse(readFileSync(file, 'utf8')));

  it('writes the derived caps into the env of the settings file and keeps what else is there', () => {
    pod(4096);
    const file = join(home, '.claude', 'settings.local.json');
    mkdirSync(join(home, '.claude'));
    writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [] }, env: { ENABLE_TOOL_SEARCH: 'false' } }));
    expect(write(file).status).toBe(0);
    expect(read(file)).toEqual({
      hooks: { PreToolUse: [] },
      env: {
        ENABLE_TOOL_SEARCH: 'false',
        NODE_OPTIONS: '--max-old-space-size=2296',
        VITEST_MAX_WORKERS: '1',
        E2E_WORKERS: '1',
        CHECK_CONCURRENCY: '1',
        AGENTDESK_CAPS: '4096:2296',
      },
    });
  });

  it('creates the file, replaces its own older caps and keeps a value a person set', () => {
    const file = join(home, 'new', 'settings.local.json');
    pod(8192);
    expect(write(file).status).toBe(0);
    expect(read(file).env['VITEST_MAX_WORKERS']).toBe('2');
    pod(4096);
    expect(write(file).status).toBe(0);
    expect(read(file).env).toMatchObject({ VITEST_MAX_WORKERS: '1', AGENTDESK_CAPS: '4096:2296' });

    const byHand = join(home, 'hand.json');
    writeFileSync(byHand, JSON.stringify({ env: { VITEST_MAX_WORKERS: '3' } }));
    expect(write(byHand).status).toBe(0);
    expect(read(byHand).env).toMatchObject({ VITEST_MAX_WORKERS: '3', E2E_WORKERS: '1' });
  });

  it('leaves a file that is not a JSON object untouched and fails', () => {
    const file = join(home, 'bad.json');
    writeFileSync(file, '[1]');
    const r = write(file);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('left unchanged');
    expect(readFileSync(file, 'utf8')).toBe('[1]');
  });

  it('refuses to run before runner-env.sh was sourced', () => {
    const r = spawnSync('node', [agentEnv, join(home, 'x.json')], { encoding: 'utf8', env: cleanEnv({}) });
    expect(r.status).toBe(1);
    expect(existsSync(join(home, 'x.json'))).toBe(false);
  });

  it('runner-setup.sh writes them on a pod, after sourcing runner-env.sh in a subshell', () => {
    const setup = readFileSync(join(root, 'scripts', 'runner-setup.sh'), 'utf8');
    expect(setup).toMatch(
      /\(\n\s+# shellcheck[^\n]*\n\s+\. scripts\/runner-env\.sh\n\s+node scripts\/runner-agent-env\.mjs\n\s+\)/,
    );
  });
});

const PackageJson = z.object({ scripts: z.record(z.string(), z.string()) });
const TurboJson = z.object({ globalPassThroughEnv: z.array(z.string()).optional() });
const readJson = (file: string): unknown => JSON.parse(readFileSync(join(root, file), 'utf8'));

describe('root scripts and turbo', () => {
  it('every root turbo run that fans out across packages sets --concurrency', () => {
    const { scripts } = PackageJson.parse(readJson('package.json'));
    const unbounded = Object.entries(scripts)
      .filter(([, cmd]) => /turbo run (?!dev\b|build\b)/.test(cmd))
      .flatMap(([name, cmd]) =>
        cmd
          .split('&&')
          .map((part) => part.trim())
          .filter(
            (part) => part.startsWith('turbo run') && !/--concurrency=(\d+|\$\{CHECK_CONCURRENCY:-\d+\})/.test(part),
          )
          .map((part) => `${name}: ${part}`),
      );
    expect(unbounded).toEqual([]);
  });

  it('lets a run pod lower the turbo concurrency of every check script, defaulting to 2 elsewhere', () => {
    const { scripts } = PackageJson.parse(readJson('package.json'));
    for (const name of ['typecheck', 'test', 'lint', 'test:unit', 'test:unit:coverage']) {
      const parts = (scripts[name] ?? '').split('&&').filter((part) => part.trim().startsWith('turbo run'));
      expect(parts.length, name).toBeGreaterThan(0);
      for (const part of parts) expect(part, name).toContain('--concurrency=${CHECK_CONCURRENCY:-2}');
    }
  });

  it('lets the caps through turbo to every task (strict env mode drops anything not listed)', () => {
    const { globalPassThroughEnv = [] } = TurboJson.parse(readJson('turbo.json'));
    expect(globalPassThroughEnv).toEqual(expect.arrayContaining(['NODE_OPTIONS', 'VITEST_MAX_WORKERS']));
  });
});
