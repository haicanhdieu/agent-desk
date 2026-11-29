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
});
