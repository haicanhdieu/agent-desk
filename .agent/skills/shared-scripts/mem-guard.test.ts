import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/shared-scripts/mem-guard.sh: waits for room, runs a heavy command as its own process group and stops it (exit 76) before
// the pod's cgroup OOM-kills everything. The cgroup is a fake folder (MEM_GUARD_CGROUP_DIR); no real limit is needed.
const guard = resolve(__dirname, 'mem-guard.sh');
const envScript = resolve(__dirname, '..', '..', '..', 'scripts', 'runner-env.sh');
const MiB = 1048576;

let dir: string;
let cg: string;
let logDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mem-guard-'));
  cg = join(dir, 'cg');
  logDir = join(dir, 'log');
  mkdirSync(cg);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes a cgroup v2 folder: limit, current and inactive_file in MiB. */
const cgroup = (limit: number | 'max', current: number, inactive = 0, peak?: number): void => {
  writeFileSync(join(cg, 'memory.max'), limit === 'max' ? 'max\n' : `${limit * MiB}\n`);
  writeFileSync(join(cg, 'memory.current'), `${current * MiB}\n`);
  writeFileSync(join(cg, 'memory.stat'), `anon 1\ninactive_file ${inactive * MiB}\nactive_file 0\n`);
  if (peak !== undefined) writeFileSync(join(cg, 'memory.peak'), `${peak * MiB}\n`);
};
const setCurrent = (mib: number): void => writeFileSync(join(cg, 'memory.current'), `${mib * MiB}\n`);

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const inherited = { ...process.env };
  for (const key of Object.keys(inherited)) if (key.startsWith('MEM_GUARD_')) delete inherited[key];
  return {
    ...inherited,
    HOME: dir,
    MEM_GUARD_CGROUP_DIR: cg,
    MEM_GUARD_MEMINFO: join(dir, 'no-meminfo'),
    MEM_GUARD_DIR: logDir,
    MEM_GUARD_INTERVAL: '0.2',
    MEM_GUARD_GRACE: '1',
    MEM_GUARD_ENV: 'none',
    ...extra,
  };
};

const sync = (args: string[], extra: Record<string, string> = {}) =>
  spawnSync('bash', [guard, ...args], { cwd: dir, env: env(extra), encoding: 'utf8', timeout: 30_000 });

/** Runs a shell line (the "caller" of the guard) and resolves with its exit code and output. */
const shell = (
  line: string,
  extra: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> =>
  new Promise((done) => {
    const child = spawn('bash', ['-c', line], { cwd: dir, env: env({ GUARD: guard, CG: cg, ...extra }) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('close', (code) => done({ code, stdout, stderr }));
  });

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('mem-guard.sh limit and used', () => {
  it('reads cgroup v2 and takes inactive_file off the current usage (the k8s working set)', () => {
    cgroup(4096, 2600, 500);
    expect(sync(['limit']).stdout).toBe('4096\n');
    expect(sync(['used']).stdout).toBe('2100\n');
  });

  it('MEM_GUARD_LIMIT_MB overrides the limit', () => {
    cgroup(4096, 100);
    expect(sync(['limit'], { MEM_GUARD_LIMIT_MB: '1234' }).stdout).toBe('1234\n');
  });

  it('falls back to cgroup v1, then to /proc/meminfo when v1 has no limit', () => {
    mkdirSync(join(cg, 'memory'));
    writeFileSync(join(cg, 'memory', 'memory.limit_in_bytes'), `${2048 * MiB}\n`);
    writeFileSync(join(cg, 'memory', 'memory.usage_in_bytes'), `${1500 * MiB}\n`);
    writeFileSync(join(cg, 'memory', 'memory.stat'), `total_inactive_file ${500 * MiB}\n`);
    expect(sync(['limit']).stdout).toBe('2048\n');
    expect(sync(['used']).stdout).toBe('1000\n');

    writeFileSync(join(cg, 'memory', 'memory.limit_in_bytes'), '9223372036854771712\n');
    const meminfo = join(dir, 'meminfo');
    writeFileSync(meminfo, 'MemTotal:       8388608 kB\nMemFree: 1 kB\nMemAvailable:   6291456 kB\n');
    expect(sync(['limit'], { MEM_GUARD_MEMINFO: meminfo }).stdout).toBe('8192\n');
  });

  it('uses /proc/meminfo for used memory when there is no cgroup', () => {
    const meminfo = join(dir, 'meminfo');
    writeFileSync(meminfo, 'MemTotal:       8388608 kB\nMemAvailable:   6291456 kB\n');
    expect(sync(['used'], { MEM_GUARD_MEMINFO: meminfo }).stdout).toBe('2048\n');
  });

  it('exits 1 when there is nothing to read', () => {
    const r = sync(['limit']);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(sync(['used']).status).toBe(1);
  });
});

describe('mem-guard.sh status and tick', () => {
  it('status prints used, limit, peak and up to 5 processes by name, never their arguments', async () => {
    cgroup(4096, 2100, 100, 3900);
    // A process whose command line holds a "secret": status lists process names only, so it is safe to log.
    const holder = spawn('sleep', ['30', 'secret-token-abc'], { stdio: 'ignore' });
    try {
      const r = sync(['status']);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('limit: 4096 MiB');
      expect(r.stdout).toContain('used:  2000 MiB (48%), free 2096 MiB');
      expect(r.stdout).toContain('peak:  3900 MiB');
      const top = r.stdout.split('top processes by RSS (MiB):\n')[1] ?? '';
      const rows = top.split('\n').filter(Boolean);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThanOrEqual(5);
      for (const row of rows) expect(row).toMatch(/^ +\d+ {2}[A-Za-z0-9._:-]+$/);
      expect(r.stdout).not.toContain('secret-token-abc');
    } finally {
      holder.kill();
    }
  });

  it('status says unknown where there is no reading', () => {
    const r = sync(['status']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('limit: unknown');
    expect(r.stdout).toContain('peak:  n/a');
  });

  it('tick is one line for the watchdog', () => {
    cgroup(4096, 2100, 100, 3900);
    const r = sync(['tick']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^mem used=2000 max=4096 peak=3900 top: ([A-Za-z0-9._:-]+:\d+ ?){1,5}\n$/);
  });

  it('tick prints ? for what it cannot read', () => {
    expect(sync(['tick']).stdout).toMatch(/^mem used=\? max=\? peak=\? top: /);
  });
});

describe('mem-guard.sh wait-headroom', () => {
  it('returns 0 at once when there is room', () => {
    cgroup(4096, 1000);
    expect(sync(['wait-headroom', '2000', '--timeout', '1']).status).toBe(0);
  });

  it('exits 75 after the timeout when there is no room', () => {
    cgroup(1000, 900);
    const started = Date.now();
    const r = sync(['wait-headroom', '500', '--timeout', '1']);
    expect(r.status).toBe(75);
    expect(r.stderr).toMatch(/mem-guard: no 500 MiB free after \d+s/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('gives up early when used memory stops dropping', () => {
    cgroup(1000, 900);
    const started = Date.now();
    const r = sync(['wait-headroom', '500', '--timeout', '20', '--stall', '1']);
    expect(r.status).toBe(75);
    expect(r.stderr).toContain('mem-guard: no 500 MiB free');
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it('returns 0 once memory is given back', async () => {
    cgroup(1000, 900);
    const waiting = shell('bash "$GUARD" wait-headroom 500 --timeout 20');
    await new Promise((done) => setTimeout(done, 500));
    setCurrent(200);
    expect((await waiting).code).toBe(0);
  }, 30_000);

  it('passes with no memory reading (nothing to wait for)', () => {
    expect(sync(['wait-headroom', '500', '--timeout', '1']).status).toBe(0);
  });

  it('rejects a bad size', () => {
    expect(sync(['wait-headroom', 'lots']).status).toBe(2);
  });
});

describe('mem-guard.sh run', () => {
  it('passes the exit code through and logs start and end to the persistent folder', () => {
    cgroup(4096, 1000);
    const r = sync(['run', '--label', 'unit', '--', 'sh', '-c', 'echo out; exit 7']);
    expect(r.status).toBe(7);
    expect(r.stdout).toBe('out\n');
    const log = readFileSync(join(logDir, 'mem.log'), 'utf8');
    expect(log).toMatch(/\tunit\tstart\tused=1000\tlimit=4096\n/);
    expect(log).toMatch(/\tunit\tend:7\tused=1000\tlimit=4096\n/);
  });

  it('appends to the log and never writes the command line into it', () => {
    cgroup(4096, 1000);
    sync(['run', '--label', 'a', '--', 'sh', '-c', 'true # secret-token-abc']);
    sync(['run', '--label', 'b', '--', 'true']);
    const log = readFileSync(join(logDir, 'mem.log'), 'utf8');
    expect(log).toContain('\ta\tstart');
    expect(log).toContain('\tb\tend:0');
    expect(log).not.toContain('secret-token-abc');
  });

  it('defaults the log folder to <git common dir>/dev-build/mem, not /tmp', () => {
    cgroup(4096, 1000);
    expect(spawnSync('git', ['init', '-q'], { cwd: dir }).status).toBe(0);
    const extra = env();
    delete extra['MEM_GUARD_DIR'];
    const r = spawnSync('bash', [guard, 'run', '--label', 'g', '--', 'true'], { cwd: dir, env: extra });
    expect(r.status).toBe(0);
    expect(existsSync(join(dir, '.git', 'dev-build', 'mem', 'mem.log'))).toBe(true);
  });

  it('runs the command unguarded when there is no memory reading', () => {
    const r = sync(['run', '--', 'sh', '-c', 'exit 3']);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('running sh unguarded');
  });

  it('stops a memory-hungry command at the stop share and exits 76 (retryable)', async () => {
    // The allocator holds 64 MiB and reports its resident size as the pod's usage, as the kernel would account it.
    cgroup(80, 10);
    const alloc =
      "const b = Buffer.alloc(64 * 1048576, 1); require('fs').writeFileSync(process.env.CG + '/memory.current', " +
      'String(process.memoryUsage().rss)); setInterval(() => b[0]++, 1000);';
    writeFileSync(join(dir, 'alloc.js'), alloc);
    const started = Date.now();
    const r = await shell('bash "$GUARD" run --label hog --headroom 0 -- node alloc.js');
    expect(r.code).toBe(76);
    expect(r.stderr).toMatch(/mem-guard: stopped hog at \d+% \(retryable\)/);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(readFileSync(join(logDir, 'mem.log'), 'utf8')).toMatch(/\thog\tstop\t/);
  }, 30_000);

  it('stops the whole process group of the job but never its caller or another job', async () => {
    cgroup(1000, 100);
    const line = [
      'sleep 30 & other=$!',
      'echo "other=$other"',
      // the job starts a grandchild, then pushes the pod over the limit
      'bash "$GUARD" run --label grp -- sh -c \'sleep 31 & echo "grand=$!"; echo 990000000 > "$CG/memory.current"; sleep 30\'',
      'echo "rc=$?"',
      'kill -0 "$other" && echo other-alive',
      'kill "$other"',
      'echo caller-alive',
    ].join('\n');
    const r = await shell(line);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('rc=76');
    expect(r.stdout).toContain('other-alive');
    expect(r.stdout).toContain('caller-alive');
    const grand = Number(/grand=(\d+)/.exec(r.stdout)?.[1]);
    expect(grand).toBeGreaterThan(0);
    expect(alive(grand)).toBe(false);
  }, 30_000);

  it('--retry-low tries once more with MEM_GUARD_LOW=1, which runner-env.sh maps to one worker', async () => {
    cgroup(4096, 1000);
    // A stopped job gives its memory back, as the kernel would account it. Were it left to the second try, that try could
    // be sampled, and stopped, before its first line ran.
    const job =
      'if [ "${MEM_GUARD_LOW:-}" = 1 ]; then ' +
      'echo "low workers=$VITEST_MAX_WORKERS e2e=$E2E_WORKERS opts=$NODE_OPTIONS"; exit 0; fi; ' +
      'trap "echo 1000000000 > \\"$CG/memory.current\\"; exit 143" TERM; ' +
      'echo 4000000000 > "$CG/memory.current"; sleep 30 & wait';
    const r = await shell(`bash "$GUARD" run --label vt --retry-low -- sh -c '${job}'`, {
      MEM_GUARD_ENV: envScript,
      MEM_GUARD_WAIT_TIMEOUT: '1',
      MEM_GUARD_STALL: '1',
      VITEST_MAX_WORKERS: '4',
      NODE_OPTIONS: '',
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/mem-guard: stopped vt at \d+% \(retryable\)/);
    expect(r.stderr).toContain('mem-guard: retrying vt once with MEM_GUARD_LOW=1');
    expect(r.stdout).toContain('low workers=1 e2e=1 opts=--max-old-space-size=2048');
  }, 30_000);

  it('without --retry-low a stop is final', async () => {
    cgroup(1000, 100);
    const r = await shell(
      'bash "$GUARD" run --label once -- sh -c \'echo 990000000 > "$CG/memory.current"; sleep 30\'',
    );
    expect(r.code).toBe(76);
    expect(r.stderr).not.toContain('retrying');
  }, 30_000);

  it('a second stop after --retry-low still exits 76', async () => {
    cgroup(1000, 100);
    const r = await shell(
      'bash "$GUARD" run --label twice --retry-low -- sh -c \'echo 990000000 > "$CG/memory.current"; sleep 30\'',
      { MEM_GUARD_WAIT_TIMEOUT: '1', MEM_GUARD_STALL: '1' },
    );
    expect(r.code).toBe(76);
    expect(r.stderr.match(/stopped twice at/g)?.length).toBe(2);
  }, 30_000);

  it('waits for headroom before it starts the command', async () => {
    cgroup(1000, 900);
    const running = shell('bash "$GUARD" run --label w --headroom 500 -- sh -c \'echo started\'');
    await new Promise((done) => setTimeout(done, 600));
    expect(existsSync(join(logDir, 'mem.log'))).toBe(false);
    setCurrent(100);
    const r = await running;
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('mem-guard: waiting for 500 MiB free');
    expect(r.stdout).toBe('started\n');
  }, 30_000);

  it('stops the job when the guard itself is terminated', async () => {
    cgroup(4096, 100);
    const child = spawn('bash', [guard, 'run', '--label', 't', '--', 'sh', '-c', 'echo $$ > job.pid; sleep 30'], {
      cwd: dir,
      env: env(),
      stdio: 'ignore',
    });
    const closed = new Promise<number | null>((done) => child.on('close', done));
    while (!existsSync(join(dir, 'job.pid'))) await new Promise((done) => setTimeout(done, 20));
    child.kill('SIGTERM');
    expect(await closed).toBe(143);
    expect(alive(Number(readFileSync(join(dir, 'job.pid'), 'utf8')))).toBe(false);
  }, 30_000);

  it('inside a guarded command a nested run just runs (the outer guard watches)', () => {
    cgroup(1000, 990);
    const r = sync(['run', '--headroom', '900', '--', 'sh', '-c', 'exit 4'], { MEM_GUARD_ACTIVE: '1' });
    expect(r.status).toBe(4);
    expect(r.stderr).toBe('');
  });

  it.each([
    [['run', 'true']],
    [['run', '--']],
    [['run', '--stop-pct', '0', '--', 'true']],
    [['run', '--headroom', 'x', '--', 'true']],
    [['nope']],
  ])('rejects bad usage %j with exit 2', (args) => {
    expect(sync(args).status).toBe(2);
  });
});
