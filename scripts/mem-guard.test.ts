import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// scripts/mem-guard.sh: in a pod with a fixed memory limit, a heavy command waits for room, is watched while it runs
// and is stopped (exit 75, a MEMGUARD line) before the kernel kills the whole pod. Everything here is faked: the cgroup
// and /proc are folders, the "heavy" commands are shell scripts that write a number into the fake memory.current.
vi.setConfig({ testTimeout: 30_000 });
const guard = resolve(__dirname, 'mem-guard.sh');
const MIB = 1048576;

let dir: string;
let cg: string;
let proc: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mem-guard-'));
  cg = join(dir, 'cgroup');
  proc = join(dir, 'proc');
  mkdirSync(cg);
  mkdirSync(proc);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A fake pod: limit and used memory in MiB, and cold page cache (inactive_file) on top of the used memory. */
const pod = (limitMib: number | 'max', usedMib: number, coldMib = 0): void => {
  writeFileSync(join(cg, 'memory.max'), limitMib === 'max' ? 'max\n' : `${limitMib * MIB}\n`);
  writeFileSync(join(cg, 'memory.current'), `${(usedMib + coldMib) * MIB}\n`);
  writeFileSync(join(cg, 'memory.stat'), `anon 1\ninactive_file ${coldMib * MIB}\nactive_file 0\n`);
};

/** A fake process: resident memory in MiB and its command line. */
const process_ = (pid: number, ppid: number, rssMib: number, ...cmd: string[]): void => {
  mkdirSync(join(proc, String(pid)));
  writeFileSync(join(proc, String(pid), 'status'), `Name:\tx\nPPid:\t${ppid}\nVmRSS:\t${rssMib * 1024} kB\n`);
  writeFileSync(join(proc, String(pid), 'cmdline'), cmd.join('\0'));
};

/** An executable script in the test folder; returns its path. */
const script = (name: string, body: string): string => {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

/**
 * A command that is too big the first time it runs (it sets the pod's used memory to `highMib` and hangs; stopped, it
 * goes back to `lowMib`) and fine every time after. Each run adds "<VITEST_MAX_WORKERS> <args>" to calls.
 */
const tooBigOnce = (name: string, highMib: number, lowMib: number): string =>
  script(
    name,
    `echo "\${VITEST_MAX_WORKERS-} $*" >>"${dir}/calls"
if [ ! -e "${dir}/ran" ]; then
  : >"${dir}/ran"
  trap 'echo ${lowMib * MIB} >"${cg}/memory.current"; exit 143' TERM
  echo ${highMib * MIB} >"${cg}/memory.current"
  sleep 30 &
  wait
fi
exit 0`,
  );

const sh = (code: string, args: string[] = [], env: Record<string, string> = {}) => {
  const inherited = { ...process.env };
  for (const key of Object.keys(inherited)) if (key.startsWith('MEM_GUARD')) delete inherited[key];
  const r = spawnSync('bash', ['-c', `. "${guard}"; ${code}`, 'bash', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...inherited,
      MEM_GUARD_CGROUP_DIR: cg,
      MEM_GUARD_PROC_DIR: proc,
      MEM_GUARD_LOG: join(dir, 'mem.tsv'),
      MEM_GUARD_SERENA_POWER: join(dir, 'no-such-power.sh'),
      MEM_GUARD_INTERVAL: '1',
      MEM_GUARD_STALL: '0',
      MEM_GUARD_GRACE: '1',
      ...env,
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const run = (args: string[], env: Record<string, string> = {}) => sh('mem_guard_run "$@"', args, env);
const retry = (args: string[], env: Record<string, string> = {}) => sh('mem_guard_retry "$@"', args, env);
const rows = (): string[][] =>
  readFileSync(join(dir, 'mem.tsv'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split('\t'));
const events = (): string[] => rows().map((row) => row[1] ?? '');
const calls = (): string[] => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');

describe('mem-guard.sh without a memory limit', () => {
  it('runs the command as it is when there are no cgroup files, and logs nothing', () => {
    const r = run(['auto', 'sh', '-c', 'echo hi; exit 3'], { MEM_GUARD_CGROUP_DIR: join(dir, 'absent') });
    expect(r).toMatchObject({ code: 3, out: 'hi\n', err: '' });
    expect(existsSync(join(dir, 'mem.tsv'))).toBe(false);
  });

  it('runs the command as it is when the limit is "max" or MEM_GUARD=off', () => {
    pod('max', 100);
    expect(run(['auto', 'sh', '-c', 'exit 4']).code).toBe(4);
    pod(4096, 4000);
    expect(run(['auto', 'sh', '-c', 'exit 5'], { MEM_GUARD: 'off' })).toMatchObject({ code: 5, err: '' });
    expect(existsSync(join(dir, 'mem.tsv'))).toBe(false);
  });

  it('status says there is no limit', () => {
    expect(sh('mem_guard_status', [], { MEM_GUARD_CGROUP_DIR: join(dir, 'absent') }).out).toContain('no memory limit');
  });
});

describe('mem-guard.sh in a capped pod', () => {
  it('passes the exit code and stdin through and logs start and end rows', () => {
    pod(4096, 2100);
    const r = spawnSync('bash', ['-c', `. "${guard}"; mem_guard_run 100 sh -c 'cat; exit 7'`], {
      cwd: dir,
      encoding: 'utf8',
      input: 'from stdin',
      env: { ...process.env, MEM_GUARD_CGROUP_DIR: cg, MEM_GUARD_LOG: join(dir, 'mem.tsv') },
    });
    expect(r.status).toBe(7);
    expect(r.stdout).toBe('from stdin');
    expect(rows()[0]).toEqual(['time', 'event', 'step', 'used_mib', 'limit_mib', 'need_mib']);
    expect(events()).toEqual(expect.arrayContaining(['start', 'end:7']));
    expect(rows()[1]?.slice(2)).toEqual(['other', '2100', '4096', '100']);
  });

  it('counts used memory without cold page cache (inactive_file)', () => {
    pod(4096, 2000, 1500);
    expect(sh('mem_guard_used_mib; mem_guard_limit_mib; mem_guard_status').out).toBe(
      '2000\n4096\nMEM: 2000/4096 MiB used (48%), free 2096 MiB, commands are stopped at 92%\n',
    );
  });

  it('keeps the sample log under the git dir by default, where it is never committed', () => {
    pod(4096, 1000);
    spawnSync('git', ['init', '-q'], { cwd: dir });
    expect(run(['auto', 'true'], { MEM_GUARD_LOG: '' }).code).toBe(0);
    expect(readFileSync(join(dir, '.git', 'dev-build', 'mem.tsv'), 'utf8')).toContain('\tstart\tother\t1000\t4096\t');
    expect(spawnSync('git', ['status', '--porcelain', '--', '.git'], { cwd: dir, encoding: 'utf8' }).stdout).toBe('');
  });

  it('stops a command, and everything it started, when the pod passes the kill share: exit 75 and a MEMGUARD line', () => {
    pod(4096, 2100);
    const hog = script(
      'hog',
      `echo ${3900 * MIB} >"${cg}/memory.current"; (sleep 30; echo late >"${dir}/late") & echo $! >"${dir}/child"; sleep 30; echo late >"${dir}/late"`,
    );
    const t0 = Date.now();
    const r = run(['100', hog]);
    expect(r.code).toBe(75);
    expect(r.err).toMatch(/^MEMGUARD: stopped other at 3900\/4096 MiB \(95% of the pod, limit 92%\): no result/m);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(events()).toContain('kill');
    expect(existsSync(join(dir, 'late'))).toBe(false);
    // its group is gone: the process the hog started is not left to write the file later
    expect(() => process.kill(Number(readFileSync(join(dir, 'child'), 'utf8')), 0)).toThrow();
  });

  it('follows MEM_GUARD_KILL_PCT', () => {
    pod(4096, 2100);
    const r = run(['100', 'sh', '-c', 'sleep 30'], { MEM_GUARD_KILL_PCT: '50' });
    expect(r.code).toBe(75);
    expect(r.err).toContain('limit 50%');
  });

  it('waits for room before it starts, and starts once memory is free', () => {
    pod(4096, 3500);
    script('free-later', `sleep 2; echo ${2000 * MIB} >"${cg}/memory.current"`);
    const r = sh(
      `"${dir}/free-later" & mem_guard_run 1500 sh -c 'cat "${cg}/memory.current"'; echo "rc=$?"; wait`,
      [],
      { MEM_GUARD_STALL: '20' },
    );
    expect(r.out).toBe(`${2000 * MIB}\nrc=0\n`);
    expect(r.err).toBe('');
    expect(events().indexOf('wait')).toBeLessThan(events().indexOf('start'));
  });

  it('gives up waiting when nothing frees memory, says so, and still runs the command', () => {
    pod(4096, 3500);
    const r = run(['1500', 'sh', '-c', 'echo ran'], { MEM_GUARD_STALL: '1' });
    expect(r).toMatchObject({ code: 0, out: 'ran\n' });
    expect(r.err).toMatch(/^MEMGUARD: other starts with 596 MiB free, under its 1500 MiB estimate/);
  });

  it('never waits longer than MEM_GUARD_MAX_WAIT', () => {
    pod(4096, 3500);
    const t0 = Date.now();
    expect(run(['1500', 'true'], { MEM_GUARD_STALL: '300', MEM_GUARD_MAX_WAIT: '1' }).code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('a guarded command inside a guarded command is not watched twice', () => {
    pod(4096, 2100);
    const r = run(['100', 'bash', '-c', `. "${guard}"; mem_guard_run 100 sh -c 'echo inner'`]);
    expect(r).toMatchObject({ code: 0, out: 'inner\n' });
    expect(events().filter((e) => e === 'start')).toHaveLength(1);
  });

  it('is stopped with its command when the caller is terminated', () => {
    pod(4096, 2100);
    const r = sh(
      `mem_guard_run 100 sh -c 'echo $$ >"${dir}/pid"; sleep 30' & g=$!
       until [ -s "${dir}/pid" ]; do sleep 0.1; done
       kill -TERM "$g"; wait "$g"; echo "rc=$?"; sleep 3
       kill -0 "$(cat "${dir}/pid")" 2>/dev/null && echo alive || echo gone`,
    );
    expect(r.out).toBe('rc=143\ngone\n');
  });

  it('knows the budget of each step, and reads only the words before the step name', () => {
    const need = (...cmd: string[]) => sh('mem_guard_need "$@"', cmd).out.trim();
    expect(need('pnpm', '--filter', '@agentdesk/web', 'typecheck')).toBe('2200');
    expect(need('pnpm', 'exec', 'tsc', '-p', 'scripts')).toBe('2200');
    expect(need('pnpm', '--filter', '@agentdesk/web', 'lint')).toBe('1200');
    expect(need('pnpm', 'exec', 'vitest', 'run', 'a.test.ts', '-t', 'typecheck')).toBe('900');
    expect(need('pnpm', '--filter', '@agentdesk/web', 'exec', 'vite', 'build', '--mode', 'mock')).toBe('1200');
    expect(need('pnpm', '--filter', '@agentdesk/web', 'exec', 'playwright', 'test', 'a.spec.ts')).toBe('1200');
    expect(need('bash', 'scripts/runner-stack.sh', 'up')).toBe('1000');
    expect(need('pnpm', 'install')).toBe('300');
    expect(sh('mem_guard_need pnpm typecheck', [], { MEM_GUARD_NEED_TYPECHECK: '1800' }).out.trim()).toBe('1800');
  });
});

describe('mem_guard_retry', () => {
  it('tries a stopped vitest run once more with one worker and --pool=forks', () => {
    pod(4096, 2100);
    const vitest = tooBigOnce('vitest', 3900, 2100);
    const r = retry(['auto', vitest, 'run', 'a.test.ts', '-t', 'a case'], { VITEST_MAX_WORKERS: '2' });
    expect(r.code).toBe(0);
    expect(calls()).toEqual(['2 run a.test.ts -t a case', '1 run a.test.ts -t a case --pool=forks']);
    expect(r.err).toContain('MEMGUARD: stopped vitest at');
    expect(r.err).toContain('MEMGUARD: trying vitest once more with one worker');
  });

  it('tries a stopped Playwright run once more with --workers=1', () => {
    pod(4096, 2100);
    const playwright = tooBigOnce('playwright', 3900, 2100);
    expect(retry(['auto', playwright, 'test', 'a.spec.ts', '-g', 'x']).code).toBe(0);
    expect(calls()[1]).toBe('1 test a.spec.ts -g x --workers=1');
  });

  it('reports MEMGUARD with exit 75, not a test failure, when the second try is stopped too', () => {
    pod(4096, 2100);
    const hog = script('vitest', `echo ${3900 * MIB} >"${cg}/memory.current"; sleep 30`);
    const r = retry(['auto', hog, 'run', 'a.test.ts', '-t', 'x']);
    expect(r.code).toBe(75);
    expect(r.err).toContain('MEMGUARD: vitest was stopped for memory twice: no result (memory), not a test failure');
  });

  it('does not retry a command that failed by itself', () => {
    pod(4096, 2100);
    const failing = script('vitest', `echo run >>"${dir}/calls"; exit 1`);
    expect(retry(['auto', failing, 'run']).code).toBe(1);
    expect(calls()).toEqual(['run']);
  });

  it('the command form runs the same retry', () => {
    pod(4096, 2100);
    const vitest = tooBigOnce('vitest', 3900, 2100);
    const r = spawnSync('bash', [guard, 'run', 'auto', vitest, 'run', 'a.test.ts', '-t', 'x'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: dir,
        MEM_GUARD_CGROUP_DIR: cg,
        MEM_GUARD_PROC_DIR: proc,
        MEM_GUARD_LOG: join(dir, 'mem.tsv'),
        MEM_GUARD_INTERVAL: '1',
        MEM_GUARD_STALL: '0',
        MEM_GUARD_GRACE: '1',
        VITEST_MAX_WORKERS: '',
      },
    });
    expect(r.status).toBe(0);
    expect(calls()).toHaveLength(2);
    expect(spawnSync('bash', [guard], { encoding: 'utf8' }).status).toBe(2);
  });
});

describe('mem-guard.sh and Serena (restart as the last resort, never a shutdown)', () => {
  // The fake restart: logs the call and gives 1000 MiB back.
  const power = (): string =>
    script('power', `echo "$*" >>"${dir}/power.log"; echo ${2000 * MIB} >"${cg}/memory.current"`);
  const serena = (rssMib: number, otherMib = 500): void => {
    process_(10, 1, otherMib, 'claude');
    process_(20, 10, 20, 'node', 'serena-mcp-proxy.mjs', '/home/runner/.local/bin/serena', 'start-mcp-server');
    process_(21, 20, 300, '/home/runner/.local/bin/serena', 'start-mcp-server', '--project-from-cwd');
    process_(22, 21, rssMib - 320, 'node', 'tsserver.js');
  };
  const powerLog = (): string[] =>
    existsSync(join(dir, 'power.log')) ? readFileSync(join(dir, 'power.log'), 'utf8').trim().split('\n') : [];

  it('adds up Serena with everything it started, and finds the largest other process', () => {
    serena(1800);
    expect(sh('mem_guard_serena_rss_mib').out).toBe('1800 500\n');
  });

  it('restarts Serena once, on the second try only, when it holds the most and a restart would make room', () => {
    pod(4096, 3000);
    serena(1800);
    const tsc = tooBigOnce('tsc', 3900, 3000);
    const r = retry(['auto', tsc, '-p', '.'], { MEM_GUARD_SERENA_POWER: power() });
    expect(r.code).toBe(0);
    expect(calls()).toHaveLength(2);
    expect(powerLog()).toEqual(['restart']);
    expect(r.err).toContain('MEMGUARD: restarted Serena (freed ~1000 MiB)');
    expect(r.err.indexOf('MEMGUARD: stopped typecheck')).toBeLessThan(r.err.indexOf('MEMGUARD: restarted Serena'));
    const row = rows().find((x) => x[1] === 'serena-restart');
    expect(row?.slice(2)).toEqual(['serena', '2000', '4096', '1000']);
  });

  it('never restarts Serena on a first try, however short the room is', () => {
    pod(4096, 3000);
    serena(1800);
    const r = run(['2200', 'true'], { MEM_GUARD_SERENA_POWER: power() });
    expect(r.code).toBe(0);
    expect(r.err).toContain('MEMGUARD: other starts with 1096 MiB free');
    expect(powerLog()).toEqual([]);
  });

  it('leaves Serena alone when another process holds more', () => {
    pod(4096, 3000);
    serena(1800, 2500);
    expect(retry(['auto', tooBigOnce('tsc', 3900, 3000)], { MEM_GUARD_SERENA_POWER: power() }).code).toBe(0);
    expect(powerLog()).toEqual([]);
  });

  it('leaves Serena alone when a restart would not make enough room for the step', () => {
    pod(4096, 3000);
    serena(900);
    expect(retry(['auto', tooBigOnce('tsc', 3900, 3000)], { MEM_GUARD_SERENA_POWER: power() }).code).toBe(0);
    expect(powerLog()).toEqual([]);
  });

  it('leaves Serena alone when the step already has room', () => {
    pod(4096, 1000);
    serena(1800);
    expect(retry(['auto', tooBigOnce('tsc', 3900, 1000)], { MEM_GUARD_SERENA_POWER: power() }).code).toBe(0);
    expect(powerLog()).toEqual([]);
  });

  it('does not restart again within the cooldown, and never with MEM_GUARD_SERENA=off', () => {
    pod(4096, 3000);
    serena(1800);
    writeFileSync(join(dir, 'serena-restart.at'), `${Math.floor(Date.now() / 1000) - 60}\n`);
    expect(retry(['auto', tooBigOnce('tsc', 3900, 3000)], { MEM_GUARD_SERENA_POWER: power() }).code).toBe(0);
    expect(powerLog()).toEqual([]);

    rmSync(join(dir, 'ran'));
    rmSync(join(dir, 'serena-restart.at'));
    const env = { MEM_GUARD_SERENA_POWER: power(), MEM_GUARD_SERENA: 'off' };
    expect(retry(['auto', join(dir, 'tsc')], env).code).toBe(0);
    expect(powerLog()).toEqual([]);
  });

  it('says nothing and carries on when no Serena runs here (the restart script fails)', () => {
    pod(4096, 3000);
    serena(1800);
    const failing = script('power', `echo "$*" >>"${dir}/power.log"; exit 1`);
    const r = retry(['auto', tooBigOnce('tsc', 3900, 3000)], { MEM_GUARD_SERENA_POWER: failing });
    expect(r.code).toBe(0);
    expect(r.err).not.toContain('restarted Serena');
  });
});
