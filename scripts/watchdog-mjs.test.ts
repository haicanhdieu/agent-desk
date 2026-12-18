import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/dev-build/scripts/watchdog.mjs: kills the run's hung shells and reports idle subagents and progress.
const watchdog = resolve(__dirname, '..', '.agent', 'skills', 'dev-build', 'scripts', 'watchdog.mjs');

let dir: string;
let tasks: string;
let ledger: string;
let children: ChildProcess[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'watchdog-')));
  tasks = join(dir, 'tasks');
  mkdirSync(tasks);
  ledger = join(dir, 'issue-1.md');
  children = [];
});
afterEach(() => {
  for (const c of children) {
    try {
      if (c.pid) process.kill(-c.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const run = (
  mode: string,
  minSeconds = '0',
  extra: string[] = [],
): { code: number | null; out: string; err: string } => {
  const r = spawnSync('node', [watchdog, mode, ledger, ...extra, '--tasks', tasks], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: dir, WATCHDOG_MIN_SECONDS: minSeconds, WATCHDOG_GRACE_MS: '300' },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

// A background shell as the harness starts it: stdout and stderr go to <tasks>/<id>.output.
const shell = (id: string, script: string): ChildProcess => {
  const fd = openSync(join(tasks, `${id}.output`), 'w');
  const c = spawn('bash', ['-c', script], { cwd: dir, detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  children.push(c);
  return c;
};
const exited = async (c: ChildProcess): Promise<void> => {
  if (c.exitCode === null && c.signalCode === null) await new Promise((done) => c.once('exit', done));
};
const isAlive = (c: ChildProcess): boolean => c.exitCode === null && c.signalCode === null;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const agent = (id: string, text: string): string => {
  const file = join(tasks, `${id}.output`);
  const line = JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text }] } });
  writeFileSync(file, `${line}\n`);
  return file;
};

// Quiet but not a pure wait loop: tail is neither a shell nor sleep.
const HANG = 'tail -f /dev/null; :';
const GROW = 'while :; do echo x; sleep 0.1; done';

describe('watchdog.mjs', () => {
  it('kills a shell whose log did not grow, its children too, and leaves a growing one', async () => {
    const hung = shell('bhung', HANG);
    const busy = shell('bbusy', GROW);
    await pause(300);
    expect(run('start').code).toBe(0);
    await pause(300);
    const r = run('tick');
    expect(r.out).toMatch(/^KILLED: bhung /m);
    expect(r.out).not.toMatch(/KILLED: bbusy/);
    await exited(hung);
    expect(isAlive(busy)).toBe(true);
    const group = spawnSync('pgrep', ['-g', String(hung.pid)], { encoding: 'utf8' });
    expect(group.stdout.trim()).toBe('');
  }, 30_000);

  it('counts a log the shell redirects to', async () => {
    const c = shell('bredir', `(${GROW}) > verify.log 2>&1`);
    await pause(300);
    run('start');
    await pause(300);
    expect(run('tick').out).not.toMatch(/KILLED/);
    expect(isAlive(c)).toBe(true);
  }, 30_000);

  it('never kills on the first sight of a shell, or sooner than the minimum time', async () => {
    run('start');
    const c = shell('bnew', HANG);
    await pause(300);
    expect(run('tick', '600').out).not.toMatch(/KILLED/);
    expect(run('tick', '600').out).not.toMatch(/KILLED/);
    expect(isAlive(c)).toBe(true);
    expect(run('tick').out).toMatch(/KILLED: bnew/);
  }, 30_000);

  it('keeps a wait loop while another shell works, and kills it once nothing does', async () => {
    const wait = shell('bwait', 'while :; do sleep 0.2; done');
    const busy = shell('bbusy', GROW);
    await pause(300);
    run('start');
    await pause(300);
    expect(run('tick').out).not.toMatch(/KILLED/);
    if (busy.pid) process.kill(-busy.pid, 'SIGKILL');
    await exited(busy);
    expect(run('tick').out).toMatch(/KILLED: bwait/);
    await exited(wait);
  }, 30_000);

  it('keeps a shell that waits for the machine lock', async () => {
    mkdirSync(join(dir, 'agentdesk-verify.lock'));
    writeFileSync(join(dir, 'agentdesk-verify.lock', 'pid'), String(process.pid));
    writeFileSync(join(dir, 'pod-lock.sh'), 'tail -f /dev/null; :');
    const c = shell('block', 'bash pod-lock.sh pnpm test; :');
    await pause(300);
    run('start');
    expect(run('tick').out).not.toMatch(/KILLED/);
    rmSync(join(dir, 'agentdesk-verify.lock'), { recursive: true });
    expect(run('tick').out).toMatch(/KILLED: block/);
    await exited(c);
  }, 30_000);

  it('lists a quiet agent as idle, but not a growing, finished or waiting one', async () => {
    run('start');
    agent('aidle', 'I will report later.');
    const grow = agent('agrow', 'working');
    agent('adone', 'LEDGER: read, no rules\nSTATUS: done');
    agent('await', 'running in background with ID: bbusy');
    shell('bbusy', GROW);
    await pause(300);
    run('tick');
    appendFileSync(grow, '{}\n');
    const r = run('tick');
    expect(r.out).toMatch(/^IDLE: aidle /m);
    expect(r.out.match(/^IDLE:/gm)).toHaveLength(1);
    expect(r.out).toMatch(/^AGENTS: 1 working, 1 waiting, 1 finished, 1 idle$/m);
  }, 30_000);

  it('keeps an agent alive on every tick while its background shell still logs', async () => {
    run('start');
    agent('await', 'running in background with ID: bbusy');
    const c = shell('bbusy', GROW);
    for (let i = 0; i < 4; i++) {
      await pause(300);
      const r = run('tick');
      expect(r.out).not.toMatch(/^(IDLE|KILLED):/m);
      expect(run('check', '0', ['await']).out).not.toMatch(/IDLE/);
    }
    expect(isAlive(c)).toBe(true);
  }, 30_000);

  it('keeps an agent that waits for an agent that waits for a shell', async () => {
    run('start');
    agent('aouter', 'agentId: ainner');
    agent('ainner', 'running in background with ID: bbusy');
    shell('bbusy', GROW);
    await pause(300);
    run('tick');
    await pause(300);
    const r = run('tick');
    expect(r.out).not.toMatch(/^IDLE:/m);
    expect(r.out).toMatch(/^AGENTS: 0 working, 2 waiting/m);
  }, 30_000);

  it('keeps an agent that waits for a detached job with its own growing log', async () => {
    run('start');
    agent('await', 'nohup pnpm test > verify-9.log 2>&1 &');
    const c = spawn('bash', ['-c', `(${GROW}) > verify-9.log`], { cwd: dir, detached: true, stdio: 'ignore' });
    children.push(c);
    await pause(300);
    run('tick');
    await pause(300);
    expect(run('tick').out).not.toMatch(/^IDLE:/m);
    expect(run('check', '0', ['await']).out).toMatch(/^await: WAITING/);
    if (c.pid) process.kill(-c.pid, 'SIGKILL');
    await exited(c);
    run('tick');
    expect(run('tick').out).toMatch(/^IDLE: await /m);
  }, 30_000);

  it('check: says whether one agent is still idle now, kills nothing and keeps the state', async () => {
    run('start');
    const file = agent('aidle', 'I will report later.');
    const hung = shell('bhung', HANG);
    await pause(300);
    run('tick', '600');
    const state = readFileSync(`${ledger}.watchdog.json`, 'utf8');
    expect(run('check', '0', ['aidle']).out).toMatch(/^aidle: IDLE/);
    appendFileSync(file, '{}\n');
    expect(run('check', '0', ['aidle']).out).toMatch(/^aidle: WORKING/);
    expect(run('check', '0', ['anone']).out).toMatch(/^anone: UNKNOWN/);
    expect(run('check').code).toBe(2);
    expect(readFileSync(`${ledger}.watchdog.json`, 'utf8')).toBe(state);
    expect(isAlive(hung)).toBe(true);
  }, 30_000);

  it('does not call an agent idle in the tick that kills its shell', async () => {
    run('start');
    agent('await', 'running in background with ID: bhung');
    const c = shell('bhung', HANG);
    await pause(300);
    run('tick');
    const r = run('tick');
    expect(r.out).toMatch(/KILLED: bhung/);
    expect(r.out).not.toMatch(/^IDLE:/m);
    await exited(c);
    expect(run('tick').out).toMatch(/^IDLE: await /m);
  }, 30_000);

  it('ignores agents from before the run', () => {
    const old = agent('aold', 'hello');
    utimesSync(old, new Date(0), new Date(0));
    run('start');
    run('tick');
    expect(run('tick').out).not.toMatch(/IDLE/);
  });

  it('prints progress from the ledger', () => {
    writeFileSync(
      ledger,
      '# Ledger\n\n## Now\nPhase 3 wave 2\nNext: task 3\n\n## Tasks (x)\n- [x] 1 abc1234 One\n- [!] 2 - Two · why\n- [ ] 3 - Three\n\n## Checks\n- [x] gates: green\n- [ ] PR opened\n',
    );
    const out = run('start').out;
    expect(out).toMatch(/^NOW: Phase 3 wave 2 · Next: task 3$/m);
    expect(out).toMatch(/^DONE: 1$/m);
    expect(out).toMatch(/^NOT DONE: 3$/m);
    expect(out).toMatch(/^BLOCKED: 2$/m);
    expect(out).toMatch(/^CHECKS: gates: green \(ok\), PR opened \(open\)$/m);
  });

  // The memory look is read-only: fake cgroup and /proc folders, the same seams scripts/mem-guard.sh reads.
  const memRun = (cg: string, proc: string): string => {
    const r = spawnSync('node', [watchdog, 'tick', ledger, '--tasks', tasks], {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: dir, MEM_GUARD_CGROUP_DIR: cg, MEM_GUARD_PROC_DIR: proc },
    });
    expect(r.status).toBe(0);
    return r.stdout;
  };
  const fakeProc = (proc: string, pid: number, rssMib: number, argv: string[]): void => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), 'status'), `Name:\tx\nPPid:\t1\nVmRSS:\t${rssMib * 1024} kB\n`);
    writeFileSync(join(proc, String(pid), 'cmdline'), argv.join('\0'));
  };

  it('reports the pod memory and the 5 largest processes, with program names only', () => {
    const cg = join(dir, 'cgroup');
    const proc = join(dir, 'proc');
    const mib = 1048576;
    mkdirSync(cg);
    writeFileSync(join(cg, 'memory.max'), `${4096 * mib}\n`);
    writeFileSync(join(cg, 'memory.current'), `${3300 * mib}\n`);
    writeFileSync(join(cg, 'memory.peak'), `${3900 * mib}\n`);
    writeFileSync(join(cg, 'memory.stat'), `anon 5\ninactive_file ${300 * mib}\nactive_file 7\n`);
    writeFileSync(join(cg, 'memory.events'), 'low 0\nhigh 0\nmax 12\noom 1\noom_kill 3\noom_group_kill 1\n');
    fakeProc(proc, 11, 1400, ['node', '--max-old-space-size=3072', '/x/tsserver.js', '--secret=hunter2']);
    fakeProc(proc, 12, 500, ['/usr/local/bin/claude', '--token', 'hunter2']);
    fakeProc(proc, 13, 300, ['/home/runner/.local/bin/serena', 'start-mcp-server']);
    fakeProc(proc, 14, 90, ['postgres']);
    fakeProc(proc, 15, 80, ['bash', '-c', 'x']);
    fakeProc(proc, 16, 10, ['sleep', '5']);
    mkdirSync(join(proc, 'self')); // not a process
    const out = memRun(cg, proc);
    expect(out).toContain('MEM: 3000/4096 MiB used (73%), peak 3900 MiB, memory.events max=12 oom_kill=3\n');
    expect(out).toContain(
      'TOP: node(tsserver.js) 1400 MiB (pid 11), claude 500 MiB (pid 12), serena 300 MiB (pid 13), ' +
        'postgres 90 MiB (pid 14), bash 80 MiB (pid 15)\n',
    );
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('sleep');
    // the progress lines are still there, and the memory lines come before the last one
    expect(out.indexOf('CHECKS:')).toBeLessThan(out.indexOf('MEM:'));
    expect(out.indexOf('TOP:')).toBeLessThan(out.indexOf('DO NOW:'));
  });

  it('leaves the memory lines out with no cgroup files, and fills what is missing with n/a', () => {
    const cg = join(dir, 'cgroup');
    const none = memRun(cg, join(dir, 'proc'));
    expect(none).not.toContain('MEM:');
    expect(none).not.toContain('TOP:');
    expect(none).toContain('DO NOW:');

    mkdirSync(cg);
    writeFileSync(join(cg, 'memory.max'), 'max\n');
    writeFileSync(join(cg, 'memory.current'), `${200 * 1048576}\n`);
    const partial = memRun(cg, join(dir, 'proc'));
    expect(partial).toContain('MEM: 200/no limit MiB used, peak n/a MiB, memory.events max=n/a oom_kill=n/a\n');
    expect(partial).not.toContain('TOP:');
  });

  it('refuses bad arguments and a missing tasks folder', () => {
    expect(run('nope').code).toBe(2);
    rmSync(tasks, { recursive: true });
    expect(run('tick').code).toBe(3);
  });

  it('a start after a run began sets a new baseline', () => {
    run('start');
    expect(existsSync(`${ledger}.watchdog.json`)).toBe(true);
    run('tick');
    run('start');
    expect(JSON.parse(readFileSync(`${ledger}.watchdog.json`, 'utf8'))).toMatchObject({ ticks: 0 });
  });
});
