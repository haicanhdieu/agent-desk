import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// .agent/skills/dev-build/scripts/pod-lock.sh: in a runner pod, one install, fix or test run at a time.
const podLock = resolve(__dirname, '..', '.agent', 'skills', 'dev-build', 'scripts', 'pod-lock.sh');

let dir: string;
let lock: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pod-lock-'));
  lock = join(dir, 'lock');
  mkdirSync(join(dir, 'scripts'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const setMode = (mode: string): void => {
  writeFileSync(join(dir, 'scripts', 'detect-env.sh'), `echo mode=${mode}\n`);
};

const env = (): NodeJS.ProcessEnv => {
  const inherited = { ...process.env };
  delete inherited['AGENTDESK_LOCK_HELD'];
  return { ...inherited, VERIFY_LOCK_DIR: lock };
};

const run = (args: string[]): Promise<number | null> =>
  new Promise((done) => {
    spawn('bash', [podLock, ...args], { cwd: dir, env: env(), stdio: 'ignore' }).on('close', done);
  });

/** Runs two commands at once and returns the highest number of them that were running together. */
const peakOfTwo = async (): Promise<number> => {
  const body = 'mkdir "run.$$"; ls | grep -c "^run\\." >> peaks; sleep 0.5; rmdir "run.$$"';
  expect(await Promise.all([run(['sh', '-c', body]), run(['sh', '-c', body])])).toEqual([0, 0]);
  return Math.max(...readFileSync(join(dir, 'peaks'), 'utf8').split('\n').filter(Boolean).map(Number));
};

describe('pod-lock.sh', () => {
  it('in a pod, a second command waits for the first', async () => {
    setMode('runner-pod');
    expect(await peakOfTwo()).toBe(1);
  }, 30_000);

  it('outside a pod, commands run together', async () => {
    setMode('human-devbox');
    expect(await peakOfTwo()).toBe(2);
  });

  it('passes the exit code through and frees the lock', async () => {
    setMode('runner-pod');
    expect(await run(['sh', '-c', 'exit 7'])).toBe(7);
    expect(existsSync(lock)).toBe(false);
  });

  it('frees the lock when terminated', async () => {
    setMode('runner-pod');
    const child = spawn('bash', [podLock, 'sleep', '1'], { cwd: dir, env: env(), stdio: 'ignore' });
    const closed = new Promise<number | null>((done) => child.on('close', done));
    while (!existsSync(join(lock, 'pid'))) await new Promise((done) => setTimeout(done, 20));
    child.kill('SIGTERM');
    expect(await closed).toBe(143);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it('takes over a lock whose holder is gone', async () => {
    setMode('runner-pod');
    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), '999999\n');
    expect(await run(['true'])).toBe(0);
  });

  it('a nested call does not deadlock', async () => {
    setMode('runner-pod');
    expect(await run(['bash', podLock, 'true'])).toBe(0);
  });

  it('keeps the lock until a terminated command has really stopped', async () => {
    setMode('runner-pod');
    const body = 'trap "" TERM; touch started; sleep 1; touch finished';
    const child = spawn('bash', [podLock, 'sh', '-c', body], { cwd: dir, env: env(), stdio: 'ignore' });
    const closed = new Promise<number | null>((done) => child.on('close', done));
    while (!existsSync(join(dir, 'started'))) await new Promise((done) => setTimeout(done, 20));
    child.kill('SIGTERM');
    expect(await closed).toBe(143);
    expect(existsSync(join(dir, 'finished'))).toBe(true);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it('--hold keeps the lock across commands until --release', async () => {
    setMode('runner-pod');
    expect(await run(['--hold'])).toBe(0);
    let ran = false;
    const waiting = run(['true']).then((code) => {
      ran = true;
      return code;
    });
    await new Promise((done) => setTimeout(done, 800));
    expect(ran).toBe(false);
    expect(await run(['--release'])).toBe(0);
    expect(await waiting).toBe(0);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it('--release leaves a running command its lock', async () => {
    setMode('runner-pod');
    const running = run(['sleep', '1']);
    while (!existsSync(join(lock, 'pid'))) await new Promise((done) => setTimeout(done, 20));
    expect(await run(['--release'])).toBe(0);
    expect(existsSync(lock)).toBe(true);
    expect(await running).toBe(0);
  }, 30_000);

  it('--hold outside a pod takes no lock', async () => {
    setMode('human-devbox');
    expect(await run(['--hold'])).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it('needs a command', () => {
    expect(spawnSync('bash', [podLock], { cwd: dir, env: env() }).status).toBe(2);
  });

  // A builder's shell resets between tool calls, so pnpm (in ~/.local/bin) is not on its PATH in a runner pod; the
  // pod simulation's commit-task.sh failed its formatter step with "issues remain" because pnpm was not found.
  const loadsRunnerEnv = async (mode: string): Promise<string> => {
    setMode(mode);
    writeFileSync(join(dir, 'scripts', 'runner-env.sh'), 'export POD_LOCK_ENV_PROBE=loaded\n');
    expect(await run(['sh', '-c', 'printf "%s" "${POD_LOCK_ENV_PROBE:-}" > probe'])).toBe(0);
    return readFileSync(join(dir, 'probe'), 'utf8');
  };

  it('in a pod, loads scripts/runner-env.sh before the command', async () => {
    expect(await loadsRunnerEnv('runner-pod')).toBe('loaded');
  });

  it('outside a pod, leaves the environment alone', async () => {
    expect(await loadsRunnerEnv('human-devbox')).toBe('');
  });

  // A heavy command takes the lock and runs under scripts/mem-guard.sh: `pod-lock.sh bash mem-guard.sh run … -- cmd`.
  // The guard's stop (76, retryable) passes through, and the lock is freed.
  it('runs a held command under the memory guard and passes its stop through', async () => {
    setMode('runner-pod');
    const memGuard = resolve(__dirname, 'mem-guard.sh');
    const cg = join(dir, 'cg');
    mkdirSync(cg);
    writeFileSync(join(cg, 'memory.max'), `${1000 * 1048576}\n`);
    writeFileSync(join(cg, 'memory.current'), `${100 * 1048576}\n`);
    const overflow = `echo ${990 * 1048576} > "${cg}/memory.current"; sleep 30`;
    const code = await new Promise<number | null>((done) => {
      spawn('bash', [podLock, 'bash', memGuard, 'run', '--label', 'heavy', '--', 'sh', '-c', overflow], {
        cwd: dir,
        env: {
          ...env(),
          MEM_GUARD_CGROUP_DIR: cg,
          MEM_GUARD_MEMINFO: join(dir, 'none'),
          MEM_GUARD_DIR: join(dir, 'mem'),
          MEM_GUARD_INTERVAL: '0.2',
          MEM_GUARD_GRACE: '1',
          MEM_GUARD_ENV: 'none',
        },
        stdio: 'ignore',
      }).on('close', done);
    });
    expect(code).toBe(76);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);
});

// lock.sh itself: a second named lock (LOCK_NAME=git) next to the default one.
const lockSh = resolve(__dirname, '..', '.agent', 'skills', 'dev-build', 'scripts', 'lock.sh');

describe('lock.sh LOCK_NAME', () => {
  const lockEnv = (name?: string): NodeJS.ProcessEnv => {
    const inherited: NodeJS.ProcessEnv = { ...process.env, TMPDIR: dir };
    for (const key of ['AGENTDESK_LOCK_HELD', 'AGENTDESK_LOCK_HELD_GIT', 'VERIFY_LOCK_DIR', 'LOCK_NAME'])
      delete inherited[key];
    return name === undefined ? inherited : { ...inherited, LOCK_NAME: name };
  };
  /** Sources lock.sh, takes the lock, runs the body, releases. */
  const withLock = (name: string | undefined, body: string): Promise<number | null> =>
    new Promise((done) => {
      const script = `. "${lockSh}"; lock_acquire; ${body}; lock_release`;
      spawn('bash', ['-c', script], { cwd: dir, env: lockEnv(name), stdio: 'ignore' }).on('close', done);
    });
  const gitDir = (): string => join(dir, 'agentdesk-git.lock');
  const peak = 'mkdir "run.$$"; ls | grep -c "^run\\." >> peaks; sleep 0.5; rmdir "run.$$"';
  const peakOf = (): number =>
    Math.max(...readFileSync(join(dir, 'peaks'), 'utf8').split('\n').filter(Boolean).map(Number));

  it('a git lock and the default lock are held at once', async () => {
    expect(await Promise.all([withLock('git', peak), withLock(undefined, peak)])).toEqual([0, 0]);
    expect(peakOf()).toBe(2);
  }, 30_000);

  it('two git holders take turns', async () => {
    expect(await Promise.all([withLock('git', peak), withLock('git', peak)])).toEqual([0, 0]);
    expect(peakOf()).toBe(1);
  }, 30_000);

  it('takes over a dead holder of the git lock', async () => {
    mkdirSync(gitDir());
    writeFileSync(join(gitDir(), 'pid'), '999999\n');
    expect(await withLock('git', 'true')).toBe(0);
    expect(existsSync(gitDir())).toBe(false);
  });

  it('a default holder that takes git, and the reverse, neither waits nor deadlocks', async () => {
    const inner = (name: string): string =>
      `LOCK_NAME=${name} bash -c '. "${lockSh}"; lock_acquire; touch inner-${name}; lock_release'`;
    expect(await withLock(undefined, inner('git'))).toBe(0);
    expect(await withLock('git', inner('verify'))).toBe(0);
    expect(existsSync(join(dir, 'inner-git'))).toBe(true);
    expect(existsSync(join(dir, 'inner-verify'))).toBe(true);
  }, 30_000);

  it.each(['../../evil', 'Git', 'a/b', 'x y', '*'])(
    'falls back to the default lock for a LOCK_NAME outside [a-z0-9-] (%s)',
    async (name) => {
      expect(await withLock(name, 'echo "$_lock_dir" > seen')).toBe(0);
      expect(readFileSync(join(dir, 'seen'), 'utf8')).toBe(`${join(dir, 'agentdesk-verify.lock')}\n`);
    },
  );

  it('keeps a LOCK_NAME made of [a-z0-9-]', async () => {
    expect(await withLock('git-2', 'echo "$_lock_dir" > seen')).toBe(0);
    expect(readFileSync(join(dir, 'seen'), 'utf8')).toBe(`${join(dir, 'agentdesk-git-2.lock')}\n`);
  });

  it('a nested call of the same name does not wait for itself', async () => {
    const nested = `LOCK_NAME=git bash -c '. "${lockSh}"; lock_acquire; touch nested; lock_release'`;
    expect(await withLock('git', nested)).toBe(0);
    expect(existsSync(join(dir, 'nested'))).toBe(true);
  }, 30_000);
});
