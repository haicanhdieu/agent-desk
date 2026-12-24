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
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/dev-build/scripts/watchdog.mjs: kills the run's hung shells and reports idle subagents and progress.
const watchdog = resolve(__dirname, 'watchdog.mjs');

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
  env: NodeJS.ProcessEnv = {},
): { code: number | null; out: string; err: string } => {
  const r = spawnSync('node', [watchdog, mode, ledger, ...extra, '--tasks', tasks], {
    encoding: 'utf8',
    env: {
      ...process.env,
      TMPDIR: dir,
      WATCHDOG_MIN_SECONDS: minSeconds,
      WATCHDOG_GRACE_MS: '300',
      // No real guard in a test unless it says so: it would read this machine's memory.
      MEM_GUARD: join(dir, 'no-mem-guard.sh'),
      ...env,
    },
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

// A subagent as the harness keeps it: <id>.output links to its transcript, with a .meta.json beside it.
const harnessAgent = (id: string, text: string, stopReason: string, parentAgentId?: string): void => {
  const content = [{ type: 'text', text }];
  writeFileSync(
    join(dir, `agent-${id}.jsonl`),
    `${JSON.stringify({ message: { role: 'assistant', stop_reason: stopReason, content } })}\n`,
  );
  writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ description: `Job of ${id}`, parentAgentId }));
  symlinkSync(join(dir, `agent-${id}.jsonl`), join(tasks, `${id}.output`));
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

  it('appends the mem-guard tick to every start and tick', () => {
    const guard = join(dir, 'mem-guard.sh');
    writeFileSync(
      guard,
      'echo "$1" >> "$(dirname "$0")/guard.calls"\necho "used 2100MiB / max 4096MiB, peak 3900MiB"\necho "1234 node 1400MiB"\n',
    );
    const started = run('start', '0', [], { MEM_GUARD: guard }).out;
    expect(started).toMatch(/^MEMORY: used 2100MiB \/ max 4096MiB, peak 3900MiB\n {2}1234 node 1400MiB$/m);
    expect(run('tick', '0', [], { MEM_GUARD: guard }).out).toMatch(/^MEMORY: used 2100MiB/m);
    expect(readFileSync(join(dir, 'guard.calls'), 'utf8')).toBe('tick\ntick\n');
  });

  it('says why there is no memory line when mem-guard is missing or fails, and still reports', () => {
    const missing = run('tick');
    expect(missing.code).toBe(0);
    expect(missing.out).toMatch(/^MEMORY: unavailable \(shared-scripts\/mem-guard\.sh not found\)$/m);
    expect(missing.out).toMatch(/^DO NOW: /m);
    const guard = join(dir, 'mem-guard.sh');
    writeFileSync(guard, 'exit 9\n');
    const failed = run('tick', '0', [], { MEM_GUARD: guard });
    expect(failed.code).toBe(0);
    expect(failed.out).toMatch(/^MEMORY: unavailable \(mem-guard\.sh tick exit 9\)$/m);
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

  it('a restart keeps the history: an agent that went quiet before it is still listed', async () => {
    run('start');
    agent('adead', 'I will report later.');
    await pause(1200);
    expect(run('start').out).toMatch(/^IDLE: adead /m);
    expect(run('tick').out).toMatch(/^IDLE: adead /m);
  }, 30_000);

  it('status: lists what is alive, kills nothing and keeps the state', async () => {
    run('start');
    agent('aidle', 'I will report later.');
    agent('adone', 'LEDGER: read, no rules\nSTATUS: done');
    const hung = shell('bhung', HANG);
    await pause(300);
    const state = readFileSync(`${ledger}.watchdog.json`, 'utf8');
    const r = run('status');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^SHELL: bhung \(.*tail.*\)$/m);
    expect(r.out).toMatch(/^AGENT: aidle .*last output \d+ min ago, idle$/m);
    expect(r.out).toMatch(/^AGENT: adone .*last output \d+ min ago, finished$/m);
    expect(readFileSync(`${ledger}.watchdog.json`, 'utf8')).toBe(state);
    expect(isAlive(hung)).toBe(true);
  }, 30_000);

  it('says STALLED when the run is open and nothing works, and only then', async () => {
    writeFileSync(ledger, '# Ledger\n\n## Now\nPhase verify\nNext: gates\n');
    run('start');
    const stalled = run('tick').out;
    expect(stalled).toMatch(/^STALLED: /m);
    expect(stalled).toMatch(/^DO NOW: .*do the ledger's next step/m);
    expect(run('status').out).toMatch(/^STALLED: /m);
    const busy = shell('bbusy', GROW);
    await pause(300);
    expect(run('tick').out).not.toMatch(/STALLED/);
    if (busy.pid) process.kill(-busy.pid, 'SIGKILL');
    await exited(busy);
    writeFileSync(ledger, '# Ledger\n\n## Now\nPhase done\nNext: -\n');
    expect(run('tick').out).not.toMatch(/STALLED/);
  }, 30_000);

  it('an agent that ended its turn with its final reply is finished at once, and so is the agent it spawned', () => {
    writeFileSync(ledger, '# Ledger\n\n## Now\nPhase 2b receive 1\nNext: Receiver round 1\n');
    run('start', '600');
    harnessAgent('aouter', 'agentId: ainner\nLEDGER: read, no rules\nSTATUS: done', 'end_turn');
    harnessAgent('ainner', '### Strengths\nReady to merge: Yes', 'end_turn', 'aouter');
    const status = run('status', '600').out;
    expect(status).toMatch(/^AGENT: aouter "Job of aouter", last output 0 min ago, finished$/m);
    expect(status).toMatch(/^AGENT: ainner "Job of ainner" \(spawned by aouter\), last output 0 min ago, finished$/m);
    expect(status).toMatch(/^STALLED: /m);
    expect(run('check', '600', ['ainner']).out).toMatch(/^ainner: FINISHED$/m);
    const tick = run('tick', '600').out;
    expect(tick).toMatch(/^AGENTS: 0 working, 0 waiting, 2 finished, 0 idle$/m);
    expect(tick).toMatch(/^STALLED: /m);
    expect(run('tick').out).not.toMatch(/^IDLE:/m);
  });

  it('an agent in the middle of its turn, or that ended it without its final reply, is not finished', () => {
    run('start', '600');
    harnessAgent('amid', 'LEDGER: read, no rules', 'tool_use');
    harnessAgent('achild', 'I will read the diff.', 'tool_use', 'amid');
    harnessAgent('ainterim', 'CI still runs, I will report later.', 'end_turn');
    expect(run('tick', '600').out).toMatch(/^AGENTS: 3 working, 0 waiting, 0 finished, 0 idle$/m);
  });

  it('a finished agent whose own shell still runs is waiting, not finished', async () => {
    run('start', '600');
    harnessAgent('aleft', 'ID: bbusy\nLEDGER: read, no rules', 'end_turn');
    shell('bbusy', GROW);
    await pause(300);
    expect(run('check', '600', ['aleft']).out).toMatch(/^aleft: WAITING/);
  }, 30_000);

  it('dismiss: an agent that is gone is not listed again, also after a restart', async () => {
    run('start');
    agent('agone', 'I will report later.');
    await pause(1200);
    expect(run('tick').out).toMatch(/^IDLE: agone /m);
    expect(run('dismiss', '0', ['agone']).code).toBe(0);
    expect(run('tick').out).not.toMatch(/agone/);
    expect(run('start').out).not.toMatch(/agone/);
    expect(run('dismiss').code).toBe(2);
  }, 30_000);

  it('stop-hook: blocks only the session of an open run that has no watchdog job', () => {
    const runs = join(dir, 'runs');
    ledger = join(runs, 'o-r', 'issue-1.md');
    mkdirSync(join(runs, 'o-r'), { recursive: true });
    writeFileSync(ledger, '# Ledger\n\n## Now\nPhase build\nNext: task 2\n');
    run('start');
    const hook = (input: Record<string, unknown>): string => {
      const r = spawnSync('node', [watchdog, 'stop-hook'], {
        encoding: 'utf8',
        input: JSON.stringify({ session_id: basename(dir), session_crons: [], background_tasks: [], ...input }),
        env: { ...process.env, DEV_RUN_STATE_DIR: runs },
      });
      expect(r.status).toBe(0);
      return r.stdout;
    };
    const blocked = JSON.parse(hook({})) as { decision: string; reason: string };
    expect(blocked.decision).toBe('block');
    expect(blocked.reason).toContain(ledger);
    expect(hook({ session_crons: [{ prompt: 'node watchdog.mjs tick x' }] })).toBe('');
    expect(hook({ background_tasks: [{ command: 'sleep 900; node watchdog.mjs tick x' }] })).toBe('');
    expect(hook({ stop_hook_active: true })).toBe('');
    expect(hook({ session_id: 'another-session' })).toBe('');
    writeFileSync(ledger, '# Ledger\n\n## Now\nPhase done\nNext: -\n');
    expect(hook({})).toBe('');
  });
});
