import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

// A run pod has a 2 GiB memory limit and the repo's own tools size their pools from the host CPU count, so an
// uncapped `pnpm test` or `pnpm typecheck` can OOM the pod (the kernel kills it with exit 137 and the run shows as
// paused). runner-env.sh caps what one pod runs at once; these tests pin that.
const root = resolve(__dirname, '..');
const envScript = resolve(__dirname, 'runner-env.sh');

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'runner-env-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const KEYS = [
  'VITEST_MAX_WORKERS',
  'E2E_WORKERS',
  'NODE_OPTIONS',
  'CHECK_CONCURRENCY',
  'UV_THREADPOOL_SIZE',
  'npm_config_workspace_concurrency',
  'npm_config_child_concurrency',
];

/** Sources runner-env.sh in a clean shell and returns the variables the caps are made of. */
function sourced(env: Record<string, string> = {}): Record<string, string> {
  const r = spawnSync(
    'bash',
    ['-c', `. "${envScript}"; printf '%s\\n' ${KEYS.map((k) => `"${k}=\${${k}-}"`).join(' ')}`],
    // An empty fake cgroup by default, so the result never depends on the machine the test runs on.
    {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', HOME: home, MEM_GUARD_CGROUP_DIR: join(home, 'cg'), ...env },
    },
  );
  expect(r.status).toBe(0);
  return Object.fromEntries(
    r.stdout
      .trim()
      .split('\n')
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
}

describe('runner-env.sh memory caps', () => {
  it('limits vitest to 2 workers and Playwright to 1', () => {
    const v = sourced();
    expect(v['VITEST_MAX_WORKERS']).toBe('2');
    expect(v['E2E_WORKERS']).toBe('1');
  });

  it('runs one turbo task at a time, because a whole-repo typecheck starts two ~700 MB tsc processes at once', () => {
    expect(sourced()['CHECK_CONCURRENCY']).toBe('1');
  });

  it('caps the Node heap so garbage collection runs well before the pod limit', () => {
    expect(sourced()['NODE_OPTIONS']).toBe('--max-old-space-size=2560');
  });

  it('keeps NODE_OPTIONS the caller already set and adds the cap once', () => {
    expect(sourced({ NODE_OPTIONS: '--no-warnings' })['NODE_OPTIONS']).toBe('--no-warnings --max-old-space-size=2560');
    expect(sourced({ NODE_OPTIONS: '--max-old-space-size=3072' })['NODE_OPTIONS']).toBe('--max-old-space-size=3072');
  });

  it('keeps a worker count the caller already set', () => {
    expect(sourced({ VITEST_MAX_WORKERS: '4', E2E_WORKERS: '3', CHECK_CONCURRENCY: '2' })).toMatchObject({
      VITEST_MAX_WORKERS: '4',
      E2E_WORKERS: '3',
      CHECK_CONCURRENCY: '2',
    });
  });

  it('is safe to source twice', () => {
    const r = spawnSync('bash', ['-c', `. "${envScript}"; . "${envScript}"; printf %s "$NODE_OPTIONS"`], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', HOME: home, MEM_GUARD_CGROUP_DIR: join(home, 'cg') },
    });
    expect(r.stdout).toBe('--max-old-space-size=2560');
  });
});

describe('runner-env.sh caps from the cgroup', () => {
  const MiB = 1048576;
  /** A fake cgroup v2 folder with a memory limit in MiB and a CPU limit in whole CPUs ('max' for none). */
  const cgroup = (mib: number | 'max', cpus: number | 'max'): string => {
    const cg = join(home, 'cg');
    mkdirSync(cg, { recursive: true });
    writeFileSync(join(cg, 'memory.max'), mib === 'max' ? 'max\n' : `${mib * MiB}\n`);
    writeFileSync(join(cg, 'cpu.max'), cpus === 'max' ? 'max 100000\n' : `${cpus * 100000} 100000\n`);
    return cg;
  };
  const caps = (mib: number | 'max', cpus: number | 'max', env: Record<string, string> = {}) =>
    sourced({ MEM_GUARD_CGROUP_DIR: cgroup(mib, cpus), ...env });

  it('a 4 GiB pod with 2 CPUs (run 300) gets one of everything and a 2560 MiB heap', () => {
    expect(caps(4096, 2)).toEqual({
      VITEST_MAX_WORKERS: '1',
      E2E_WORKERS: '1',
      CHECK_CONCURRENCY: '1',
      NODE_OPTIONS: '--max-old-space-size=2560',
      UV_THREADPOOL_SIZE: '2',
      npm_config_workspace_concurrency: '1',
      npm_config_child_concurrency: '2',
    });
  });

  it('a 2 GiB pod gets the smallest heap that still runs tsc (1024)', () => {
    expect(caps(2048, 2)['NODE_OPTIONS']).toBe('--max-old-space-size=1024');
  });

  it('a 16 GiB pod with 8 CPUs gets more workers, capped heap', () => {
    expect(caps(16384, 8)).toMatchObject({
      VITEST_MAX_WORKERS: '4',
      E2E_WORKERS: '2',
      CHECK_CONCURRENCY: '2',
      NODE_OPTIONS: '--max-old-space-size=4096',
      UV_THREADPOOL_SIZE: '4',
      npm_config_child_concurrency: '4',
    });
  });

  it('counts the CPU limit (cpu.max), not the host CPUs: 1 CPU means 1 worker', () => {
    expect(caps(16384, 1)).toMatchObject({
      VITEST_MAX_WORKERS: '1',
      E2E_WORKERS: '1',
      CHECK_CONCURRENCY: '1',
      UV_THREADPOOL_SIZE: '2',
    });
  });

  it('a pod with a memory limit but no CPU limit keeps the memory-based counts', () => {
    expect(caps(8192, 'max')).toMatchObject({ VITEST_MAX_WORKERS: '2', E2E_WORKERS: '1', UV_THREADPOOL_SIZE: '' });
  });

  it('memory.max "max" means no limit: the fixed defaults', () => {
    expect(caps('max', 'max')).toMatchObject({
      VITEST_MAX_WORKERS: '2',
      NODE_OPTIONS: '--max-old-space-size=2560',
      npm_config_child_concurrency: '',
    });
  });

  it('reads cgroup v1 when there is no v2 file', () => {
    const cg = join(home, 'v1');
    mkdirSync(join(cg, 'memory'), { recursive: true });
    mkdirSync(join(cg, 'cpu'), { recursive: true });
    writeFileSync(join(cg, 'memory', 'memory.limit_in_bytes'), `${4096 * MiB}\n`);
    writeFileSync(join(cg, 'cpu', 'cpu.cfs_quota_us'), '200000\n');
    writeFileSync(join(cg, 'cpu', 'cpu.cfs_period_us'), '100000\n');
    expect(sourced({ MEM_GUARD_CGROUP_DIR: cg })).toMatchObject({ VITEST_MAX_WORKERS: '1', UV_THREADPOOL_SIZE: '2' });
    writeFileSync(join(cg, 'memory', 'memory.limit_in_bytes'), '9223372036854771712\n');
    writeFileSync(join(cg, 'cpu', 'cpu.cfs_quota_us'), '-1\n');
    expect(sourced({ MEM_GUARD_CGROUP_DIR: cg })).toMatchObject({ VITEST_MAX_WORKERS: '2', UV_THREADPOOL_SIZE: '' });
  });

  it('MEM_GUARD_LIMIT_MB overrides the cgroup limit', () => {
    expect(caps(16384, 8, { MEM_GUARD_LIMIT_MB: '4096' })['VITEST_MAX_WORKERS']).toBe('1');
  });

  it('a caller value still wins over a derived one', () => {
    expect(caps(4096, 2, { VITEST_MAX_WORKERS: '3', UV_THREADPOOL_SIZE: '8' })).toMatchObject({
      VITEST_MAX_WORKERS: '3',
      UV_THREADPOOL_SIZE: '8',
    });
  });

  it('MEM_GUARD_LOW=1 (the guard retry) forces one worker everywhere and a heap 512 MiB smaller', () => {
    const low = caps(4096, 2, {
      MEM_GUARD_LOW: '1',
      VITEST_MAX_WORKERS: '4',
      E2E_WORKERS: '3',
      CHECK_CONCURRENCY: '2',
      NODE_OPTIONS: '--no-warnings --max-old-space-size=3072',
    });
    expect(low).toEqual({
      VITEST_MAX_WORKERS: '1',
      E2E_WORKERS: '1',
      CHECK_CONCURRENCY: '1',
      NODE_OPTIONS: '--no-warnings --max-old-space-size=2048',
      UV_THREADPOOL_SIZE: '2',
      npm_config_workspace_concurrency: '1',
      npm_config_child_concurrency: '1',
    });
  });

  it('MEM_GUARD_LOW=1 never takes the heap under 1024 MiB', () => {
    expect(caps(2048, 2, { MEM_GUARD_LOW: '1' })['NODE_OPTIONS']).toBe('--max-old-space-size=1024');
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
