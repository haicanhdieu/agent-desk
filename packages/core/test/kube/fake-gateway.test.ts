import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeProvider } from '@agentdesk/plugin-fake-scm';
import { FAKE_WORKSPACE_TOKEN, FakeStore, fakeHostHandler } from '@agentdesk/plugin-fake-scm/dev';
import { createRunCa, issueLeaf } from '../../src/broker/ca';
import { systemClock } from '../../src/clock';
import { findWorkspaceRoot } from '../../src/config';
import type { NetworkPolicy, ProfilePolicy } from '../../src/gateway/policy';
import { FakeKubeGateway, commandLine } from '../../src/kube/fake-gateway';
import {
  BROKER_CA_KEY,
  BROKER_PROXY_URL_KEY,
  NETWORK_POLICY_KEY,
  SETUP_CONTAINER,
  WORKSPACE_TOKEN_KEY,
  buildRunJob,
  buildSetupTestJob,
  type LockedPodInput,
  type ProjectEnvInput,
} from '../../src/kube/job-spec';
import { GATEWAY_CONTAINER, type ExecSession } from '../../src/kube/gateway';

const ORG = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
let dir: string;
let gw: FakeKubeGateway;
let n = 0;
const sessions: ExecSession[] = [];

const runId = (): string => `11111111-1111-4111-8111-${String(++n).padStart(12, '0')}`;
const job = (id: string, prompt: string, extraEnv: Record<string, string> = {}) => {
  const j = jobFor(id, prompt);
  const container = j.spec?.template.spec?.containers[0];
  for (const [name, value] of Object.entries(extraEnv)) container?.env?.push({ name, value });
  return j;
};
const jobFor = (
  id: string,
  prompt: string,
  resume = false,
  author = { name: 'bot', email: 'bot@x.invalid', authorizedBy: 'bot' },
  projectEnv?: ProjectEnvInput,
  broker?: { placeholderEnv: { name: string; value: string }[] },
  pluginsInSetup = false,
) =>
  buildRunJob({
    pluginsInSetup,
    ...(broker ? { broker } : {}),
    runId: id,
    orgId: ORG,
    projectId: PROJECT,
    image: 'fake',
    prompt,
    checkoutRef: 'main',
    credentialEnvKeys: ['TOKEN'],
    gitUsername: 'x-access-token',
    gitHost: 'fake.invalid',
    cliTokenEnvName: 'GH_TOKEN',
    maxTurns: null,
    agentEnv: [{ name: 'AGENT_MODEL', value: 'claude-opus-4-1' }],
    deadlineSeconds: 60,
    resume,
    botName: 'bot',
    botEmail: 'bot@x.invalid',
    author,
    setupTimeoutSeconds: 600,
    setupScript: null,
    projectEnv,
    pod: {
      cpuRequest: '1',
      cpuLimit: '1',
      memoryRequest: '1Gi',
      memoryLimit: '1Gi',
      ephemeralStorageLimit: '1Gi',
      workspaceSizeLimit: '1Gi',
    },
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(25);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Collects streamed lines in the background. */
function collect(name: string) {
  const ac = new AbortController();
  const lines: string[] = [];
  const done = (async () => {
    for await (const l of gw.streamLogs(name, ac.signal)) lines.push(l);
  })();
  return { lines, ac, done };
}

/** Waits until the pod's screen, read through an attach session, shows `text`. */
async function paneShows(name: string, text: string): Promise<void> {
  const s = await gw.exec(name, ['tmux', 'attach', '-t', 'agent'], { tty: true });
  sessions.push(s);
  let screen = '';
  s.onData((d) => (screen += decoder.decode(d)));
  await until(async () => screen.includes(text));
  s.close();
}

const decoder = new TextDecoder();
const b64 = (t: string): string => Buffer.from(t, 'utf8').toString('base64');
const NEEDS = `agentdesk: state needs_input declared ${b64('Fake agent is waiting')}`;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fake-kube-'));
  gw = new FakeKubeGateway(dir, { turnMs: 150 });
});

afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
});

afterAll(async () => {
  await gw.killAll();
  await rm(dir, { recursive: true, force: true });
});

describe('FakeKubeGateway', () => {
  it('setJobDeadline records the call', async () => {
    await gw.setJobDeadline('run-deadline', 7320);
    expect(gw.jobDeadlines).toEqual([{ jobName: 'run-deadline', seconds: 7320 }]);
  });

  it('ensureJob twice starts one process; streamLogs yields session started then the state protocol', async () => {
    const id = runId();
    const name = `run-${id}`;
    await Promise.all([gw.ensureJob(job(id, 'do it')), gw.ensureJob(job(id, 'do it'))]);
    await gw.ensureJob(job(id, 'do it'));
    const pids = await gw.processIds();
    expect(pids.filter((p) => p.jobName === name)).toHaveLength(1);

    const pod = await until(async () => {
      const p = await gw.getRunPod(name);
      return p?.phase === 'Running' ? p : null;
    });
    expect(pod.name).toBe(name);
    const c = collect(pod.name);
    await until(async () => c.lines.length >= 9);
    expect(c.lines.slice(0, 9)).toEqual([
      'agentdesk: agent claude model claude-opus-4-1 effort default endpoint default',
      'agentdesk: git identity bot bot@x.invalid',
      `agentdesk: checkout ${'0'.repeat(40)}`,
      'agentdesk: plugins begin',
      'agentdesk: plugins end',
      'agentdesk: setup skipped (no script)',
      'agentdesk: session started',
      'agentdesk: state working',
      `agentdesk: state needs_input declared ${b64('Fake agent is waiting')}`,
    ]);
    c.ac.abort();
    await c.done;
    await gw.deleteJob(name);
    expect(await gw.getRunPod(name)).toBeNull();
  });

  it('logs the git identity the Job gives the run, so the trigger person can be seen reaching the pod', async () => {
    const id = runId();
    const name = `run-${id}`;
    const author = { name: 'alice', email: 'alice@users.noreply.fake.invalid', authorizedBy: 'alice' };
    await gw.ensureJob(jobFor(id, 'do it', false, author));
    const c = collect(name);
    await until(async () => c.lines.includes('agentdesk: session started'));
    expect(c.lines).toContain('agentdesk: git identity alice alice@users.noreply.fake.invalid');
    expect(c.lines.join('\n')).not.toContain('bot@x.invalid');
    c.ac.abort();
    await c.done;
    await gw.deleteJob(name);
  });

  it('a resumed Job on the same volume continues the conversation; with the volume deleted it exits 79', async () => {
    const id = runId();
    const name = `run-${id}`;
    const labels = { 'agentdesk/run-id': id };
    await gw.ensureVolumeClaim(name, { size: '1Gi' }, labels);
    await gw.ensureJob(job(id, 'remember this'));
    await until(async () => (await gw.getRunPod(name))?.phase === 'Running');
    await paneShows(name, 'remember this');
    await gw.deleteJob(name); // the idle stop: the pod is gone, the volume stays

    await gw.ensureJob(jobFor(id, '', true));
    const c = collect(name);
    await until(async () => c.lines.includes('agentdesk: session started'));
    expect(c.lines.slice(0, 4)).toEqual([
      'agentdesk: agent claude model claude-opus-4-1 effort default endpoint default',
      'agentdesk: git identity bot bot@x.invalid',
      'agentdesk: session resumed',
      'agentdesk: session started',
    ]);
    await paneShows(name, 'remember this');
    c.ac.abort();
    await c.done;
    await gw.deleteJob(name);

    await gw.deleteVolumeClaim(name);
    await gw.ensureJob(jobFor(id, '', true));
    const pod = await until(async () => {
      const p = await gw.getRunPod(name);
      return p?.phase === 'Failed' || p?.phase === 'Succeeded' ? p : null;
    });
    expect(pod.exitCode).toBe(79);
    await gw.deleteJob(name);
  });

  it('exec attach streams the pane, echoes input lines; kill-session exits 0 with the scrollback', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'hello prompt'));
    await until(async () => (await gw.getRunPod(name))?.phase === 'Running');

    const s = await gw.exec(name, ['tmux', 'attach', '-t', 'agent'], { tty: true });
    sessions.push(s);
    let screen = '';
    s.onData((d) => {
      screen += decoder.decode(d);
    });
    await until(async () => screen.includes('hello prompt'));
    expect(screen).toContain('Fake Claude Code');
    s.write(new TextEncoder().encode('hello\r'));
    await until(async () => /\r?\nhello\r?\n/.test(screen) || screen.endsWith('hello\r\n'));
    s.resize(120, 40);

    const c = collect(name);
    // Session started, first turn, and the turn after `hello`.
    await until(async () => c.lines.filter((l) => l === NEEDS).length >= 2);
    // A typed line starts a turn (state working) between the two ends.
    const firstEnd = c.lines.indexOf(NEEDS);
    const working = c.lines.indexOf('agentdesk: state working', firstEnd);
    expect(working).toBeGreaterThan(firstEnd);
    expect(working).toBeLessThan(c.lines.lastIndexOf(NEEDS));

    const kill = await gw.exec(name, ['tmux', 'kill-session', '-t', 'agent'], { tty: false });
    const code = await new Promise<number>((r) => kill.onClose(r));
    expect(code).toBe(0);
    await c.done; // the stream ends when the pod exits
    const begin = c.lines.indexOf('agentdesk: final scrollback begin');
    const end = c.lines.indexOf('agentdesk: final scrollback end');
    expect(begin).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(begin);
    const scrollback = c.lines.slice(begin + 1, end).join('\n');
    expect(scrollback).toContain('hello prompt');
    expect(scrollback).toContain('hello');
    const pod = await gw.getRunPod(name);
    expect(pod).toMatchObject({ phase: 'Succeeded', exitCode: 0 });
    await gw.deleteJob(name);
  });

  it('agentdesk-end exits 0 and the pod ends with the scrollback and reason=stop_request', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'end me'));
    await until(async () => (await gw.getRunPod(name))?.phase === 'Running');
    const c = collect(name);
    const end = await gw.exec(name, ['agentdesk-end'], { tty: false });
    expect(await new Promise<number>((r) => end.onClose(r))).toBe(0);
    await c.done; // the stream ends when the pod exits
    expect(c.lines.at(-1)).toBe('agentdesk: session ended reason=stop_request code=0');
    expect(c.lines.at(-2)).toBe('agentdesk: final scrollback end');
    expect(await gw.getRunPod(name)).toMatchObject({ phase: 'Succeeded', exitCode: 0 });
    await gw.deleteJob(name);
  });

  it('agentdesk-end takes no arguments', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'x'));
    await expect(gw.exec(name, ['agentdesk-end', 'now'], { tty: false })).rejects.toThrow(/not supported/);
    await gw.deleteJob(name);
  });

  it('agentdesk-attach streams like tmux attach; agentdesk-detach records the id and exits 0', async () => {
    const id = runId();
    const name = `run-${id}`;
    const conn = '123e4567-e89b-42d3-a456-426614174000';
    await gw.ensureJob(job(id, 'hello prompt'));
    await until(async () => (await gw.getRunPod(name))?.phase === 'Running');
    const s = await gw.exec(name, ['agentdesk-attach', conn], { tty: true });
    sessions.push(s);
    let screen = '';
    s.onData((d) => {
      screen += decoder.decode(d);
    });
    await until(async () => screen.includes('hello prompt'));
    const detach = await gw.exec(name, ['agentdesk-detach', conn], { tty: false });
    expect(await new Promise<number>((r) => detach.onClose(r))).toBe(0);
    expect(gw.detachedIds).toEqual([conn]);
    await gw.deleteJob(name);
  });

  it('agentdesk-attach on a pod that already exited closes with 3 (no session)', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'x'));
    await until(async () => (await gw.getRunPod(name))?.phase === 'Running');
    const kill = await gw.exec(name, ['tmux', 'kill-session', '-t', 'agent'], { tty: false });
    await new Promise<number>((r) => kill.onClose(r));
    await until(async () => (await gw.getRunPod(name))?.phase === 'Succeeded');
    const s = await gw.exec(name, ['agentdesk-attach', '123e4567-e89b-42d3-a456-426614174000'], { tty: true });
    expect(await new Promise<number>((r) => s.onClose(r))).toBe(3);
    await gw.deleteJob(name);
  });

  it('rejects an agentdesk-attach or -detach with a bad id', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'x'));
    await expect(gw.exec(name, ['agentdesk-attach', 'x; rm -rf /'], { tty: true })).rejects.toThrow(/not supported/);
    await expect(gw.exec(name, ['agentdesk-detach', 'nope'], { tty: false })).rejects.toThrow(/not supported/);
    await gw.deleteJob(name);
  });

  it('rejects any other exec command', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'x'));
    await expect(gw.exec(name, ['sh', '-c', 'id'], { tty: false })).rejects.toThrow(/not supported/);
    await gw.deleteJob(name);
  });

  it('--fake-fail exits 3 after the first turn, after printing the scrollback', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'Arguments from the user: --fake-fail'));
    const pod = await until(async () => {
      const p = await gw.getRunPod(name);
      return p?.phase === 'Failed' ? p : null;
    });
    expect(pod.exitCode).toBe(3);
    const c = collect(name);
    await c.done;
    expect(c.lines).toContain(NEEDS);
    expect(c.lines).toContain('agentdesk: final scrollback end');
    await gw.deleteJob(name);
  });

  it('--fake-done ends the turn with state done', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'Arguments from the user: --fake-done'));
    const c = collect(name);
    await until(async () => c.lines.includes(`agentdesk: state done declared ${b64('Fake agent finished')}`));
    expect(c.lines).not.toContain(NEEDS);
    c.ac.abort();
    await c.done;
    await gw.deleteJob(name);
  });

  it('--fake-background emits state waiting background, then wakes up and ends the turn', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'Arguments from the user: --fake-background'));
    const c = collect(name);
    await until(async () => c.lines.includes(NEEDS));
    const waiting = c.lines.indexOf('agentdesk: state waiting background');
    expect(waiting).toBeGreaterThan(c.lines.indexOf('agentdesk: session started'));
    expect(c.lines.indexOf('agentdesk: state working', waiting)).toBeGreaterThan(waiting);
    expect(c.lines.indexOf(NEEDS)).toBeGreaterThan(waiting);
    c.ac.abort();
    await c.done;
    await gw.deleteJob(name);
  });

  describe('setup phase', () => {
    it('real mode with --fake-setup-fail exits 78 before session started', async () => {
      const id = runId();
      const name = `run-${id}`;
      await gw.ensureJob(job(id, 'go', { SETUP_SCRIPT: 'exit 1 # --fake-setup-fail' }));
      const pod = await until(async () => {
        const p = await gw.getRunPod(name);
        return p?.phase === 'Failed' ? p : null;
      });
      expect(pod.exitCode).toBe(78);
      const c = collect(name);
      await c.done;
      expect(c.lines).toContain('agentdesk: setup begin');
      expect(c.lines).toContain('agentdesk: setup failed exit=1');
      expect(c.lines).not.toContain('agentdesk: session started');
      await gw.deleteJob(name);
    });

    it('real mode with a script passes without running it', async () => {
      const id = runId();
      const name = `run-${id}`;
      const marker = join(dir, `ran-${id}`);
      await gw.ensureJob(job(id, 'go', { SETUP_SCRIPT: `touch ${marker}` }));
      await until(async () => (await gw.getRunPod(name))?.phase === 'Running');
      const c = collect(name);
      await until(async () => c.lines.includes('agentdesk: session started'));
      expect(c.lines).toContain('agentdesk: setup passed');
      await expect(readFile(marker)).rejects.toThrow();
      c.ac.abort();
      await c.done;
      await gw.deleteJob(name);
    });

    it('setup_test mode starts a shell pane that echoes input, with no turn markers', async () => {
      const id = runId();
      const name = `run-${id}`;
      await gw.ensureJob(job(id, 'ignored', { RUN_MODE: 'setup_test', SETUP_SCRIPT: 'x --fake-setup-fail' }));
      await until(async () => (await gw.getRunPod(name))?.phase === 'Running');
      const c = collect(name);
      await until(async () => c.lines.includes('agentdesk: session started'));
      expect(c.lines).toContain('agentdesk: setup failed exit=1');
      const s = await gw.exec(name, ['tmux', 'attach', '-t', 'agent'], { tty: true });
      sessions.push(s);
      let screen = '';
      s.onData((d) => {
        screen += decoder.decode(d);
      });
      s.write(new TextEncoder().encode('echo hi\r'));
      await until(async () => screen.includes('echo hi'));
      await sleep(400); // longer than turnMs: a turn marker would have appeared by now
      expect(c.lines.some((l) => l.startsWith('agentdesk: turn') || l.startsWith('agentdesk: state'))).toBe(false);
      const kill = await gw.exec(name, ['tmux', 'kill-session', '-t', 'agent'], { tty: false });
      await new Promise<number>((r) => kill.onClose(r));
      await c.done;
      await gw.deleteJob(name);
    });

    it('setup_test mode passes unless the script has --fake-setup-fail', async () => {
      const id = runId();
      const name = `run-${id}`;
      await gw.ensureJob(job(id, 'ignored', { RUN_MODE: 'setup_test', SETUP_SCRIPT: 'make' }));
      await until(async () => (await gw.getRunPod(name))?.phase === 'Running');
      const c = collect(name);
      await until(async () => c.lines.includes('agentdesk: session started'));
      expect(c.lines).toContain('agentdesk: setup passed');
      c.ac.abort();
      await c.done;
      await gw.deleteJob(name);
    });
  });

  it('--fake-pending stays Pending with a pendingSince; deleteJob kills the process', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(job(id, 'please --fake-pending'));
    await sleep(400);
    const pod = await gw.getRunPod(name);
    expect(pod?.phase).toBe('Pending');
    expect(pod?.pendingSince).toBeInstanceOf(Date);
    expect(pod?.reason).toBeTruthy();
    const pid = (await gw.processIds()).find((p) => p.jobName === name)?.pid;
    expect(pid && isAlive(pid)).toBe(true);
    await gw.deleteJob(name);
    await gw.deleteJob(name); // idempotent
    await until(async () => (pid ? !isAlive(pid) : true));
    expect(await gw.getRunPod(name)).toBeNull();
  });

  it('passes the prompt to the pod as data (never through a shell)', async () => {
    const id = runId();
    const name = `run-${id}`;
    const marker = join(dir, 'pwned');
    await gw.ensureJob(job(id, `$(touch ${marker}); \`touch ${marker}\`; touch ${marker}`));
    await until(async () => (await gw.getRunPod(name))?.phase === 'Running');
    await sleep(200);
    await expect(readFile(marker)).rejects.toThrow();
    await gw.deleteJob(name);
  });

  it('hands the pod the original env values, unescaping $$ like the kubelet', async () => {
    const id = runId();
    const name = `run-${id}`;
    const values: Record<string, string> = {
      E2E_A: 'pa$word',
      E2E_B: '$(HOME)',
      E2E_C: '$$',
      E2E_D: 'a$',
    };
    const plain = Object.entries(values).map(([n, value]) => ({ name: n, value }));
    await gw.ensureJob(jobFor(id, 'p', false, undefined, { plain, secretNames: [] }));
    const hash = (v: string): string => createHash('sha256').update(v).digest('hex').slice(0, 12);
    const c = collect(name);
    await until(async () => c.lines.some((l) => l.startsWith('agentdesk: session started')));
    const podEnv = await gw.podEnv(name);
    for (const [n, v] of Object.entries(values)) {
      expect(podEnv?.[n]).toBe(v);
      expect(c.lines).toContain(`agentdesk: env ${n} ${hash(v)}`);
    }
    c.ac.abort();
    await c.done;
    await gw.deleteJob(name);
  });

  describe('FAKE_AGENT_RUNNER_DIR', () => {
    // The pod process env is not exposed by the gateway, so read it from /proc like the commandLine case does.
    const podProcessEnv = async (name: string): Promise<Record<string, string>> => {
      const pid = await until(async () => {
        const text = await readFile(join(dir, name, 'pid'), 'utf8').catch(() => '');
        return text === '' ? undefined : text;
      });
      // /proc exists only on Linux; elsewhere (macOS) `ps eww` prints the command followed by NAME=value pairs.
      const procRaw = await readFile(`/proc/${pid}/environ`, 'utf8').catch(() => null);
      const entries =
        procRaw !== null
          ? procRaw.split('\0')
          : spawnSync('ps', ['eww', '-p', pid.trim(), '-o', 'command='], { encoding: 'utf8' }).stdout.split(/\s+/);
      return Object.fromEntries(
        entries
          .filter((e) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(e))
          .map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]),
      );
    };

    it('forwards FAKE_AGENT_RUNNER_DIR to the pod when the process env sets it, and nothing else of it', async () => {
      vi.stubEnv('FAKE_AGENT_RUNNER_DIR', '/runner-dir-from-test');
      vi.stubEnv('AGENTDESK_LEAK_CHECK', 'leaked');
      const id = runId();
      const name = `run-${id}`;
      try {
        await gw.ensureJob(job(id, 'p'));
        const env = await podProcessEnv(name);
        expect(env.FAKE_AGENT_RUNNER_DIR).toBe('/runner-dir-from-test');
        expect(env.AGENTDESK_LEAK_CHECK).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        await gw.deleteJob(name);
      }
    });

    it('resolves a relative FAKE_AGENT_RUNNER_DIR against the workspace root, whatever the cwd', async () => {
      vi.stubEnv('FAKE_AGENT_RUNNER_DIR', 'plugins/claude-agent/runner');
      const root = findWorkspaceRoot(process.cwd());
      const id = runId();
      const name = `run-${id}`;
      try {
        await gw.ensureJob(job(id, 'p'));
        const env = await podProcessEnv(name);
        expect(root).not.toBeNull();
        expect(env.FAKE_AGENT_RUNNER_DIR).toBe(join(root ?? '', 'plugins/claude-agent/runner'));
      } finally {
        vi.unstubAllEnvs();
        await gw.deleteJob(name);
      }
    });

    it('omits FAKE_AGENT_RUNNER_DIR from the pod when the process env does not set it', async () => {
      vi.stubEnv('FAKE_AGENT_RUNNER_DIR', undefined);
      const id = runId();
      const name = `run-${id}`;
      try {
        await gw.ensureJob(job(id, 'p'));
        const env = await podProcessEnv(name);
        expect('FAKE_AGENT_RUNNER_DIR' in env).toBe(false);
      } finally {
        vi.unstubAllEnvs();
        await gw.deleteJob(name);
      }
    });

    it('lets the Job env win over the forwarded FAKE_AGENT_RUNNER_DIR', async () => {
      vi.stubEnv('FAKE_AGENT_RUNNER_DIR', '/from-process');
      const id = runId();
      const name = `run-${id}`;
      try {
        await gw.ensureJob(job(id, 'p', { FAKE_AGENT_RUNNER_DIR: '/from-job' }));
        const env = await podProcessEnv(name);
        expect(env.FAKE_AGENT_RUNNER_DIR).toBe('/from-job');
      } finally {
        vi.unstubAllEnvs();
        await gw.deleteJob(name);
      }
    });
  });

  it('a literal and a secretKeyRef E2E_ env var each make the pod log a hash line', async () => {
    const id = runId();
    const name = `run-${id}`;
    const secretName = `org-${ORG}-env-e1`;
    await gw.ensureSecret(secretName, { value: 'secret-v' }, {});
    const j = job(id, 'p', { E2E_P: 'plain-v' });
    j.spec?.template.spec?.containers[0]?.env?.push({
      name: 'E2E_S',
      valueFrom: { secretKeyRef: { name: secretName, key: 'value' } },
    });
    await gw.ensureJob(j);
    const hash = (v: string): string => createHash('sha256').update(v).digest('hex').slice(0, 12);
    const c = collect(name);
    await until(async () => c.lines.some((l) => l.startsWith('agentdesk: session started')));
    expect(c.lines).toContain(`agentdesk: env E2E_P ${hash('plain-v')}`);
    expect(c.lines).toContain(`agentdesk: env E2E_S ${hash('secret-v')}`);
    expect(c.lines.join('\n')).not.toContain('secret-v');
    c.ac.abort();
    await c.done;
    await gw.deleteJob(name);
    await gw.deleteSecret(secretName);
  });

  it('replaceSecretData merges keys into an existing Secret and keeps its labels', async () => {
    const name = `run-${runId()}`;
    const labels = { 'agentdesk/run-id': 'x' };
    await gw.ensureSecret(name, { REPO_CLONE_URL: 'u', 'workspace-token': 'old' }, labels);
    await gw.replaceSecretData(name, { 'workspace-token': 'new' });
    expect(await gw.readSecret(name)).toEqual({ REPO_CLONE_URL: 'u', 'workspace-token': 'new' });
    const file = JSON.parse(await readFile(join(dir, '.secrets', `${name}.json`), 'utf8')) as { labels: unknown };
    expect(file.labels).toEqual(labels);
  });

  it('replaceSecretData fails when the Secret does not exist (a refresh must not create one)', async () => {
    await expect(gw.replaceSecretData(`run-${runId()}`, { 'workspace-token': 'x' })).rejects.toThrow();
  });

  it('the pod env gets secretKeyRef values but never the workspace token key', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureSecret(name, { REPO_CLONE_URL: 'https://x.invalid/r.git', 'workspace-token': 'tok-secret' }, {});
    await gw.ensureJob(jobFor(id, 'p'));
    const env = (gw as unknown as { envs: Map<string, Record<string, string>> }).envs.get(name);
    expect(env?.REPO_CLONE_URL).toBe('https://x.invalid/r.git');
    expect(JSON.stringify(env)).not.toContain('tok-secret');
  });

  it('a broker run pod gets BROKER_CA_PATH pointing at a file holding the run CA from the Secret', async () => {
    const id = runId();
    const name = `run-${id}`;
    const pem = '-----BEGIN CERTIFICATE-----\nRUNCA\n-----END CERTIFICATE-----';
    await gw.ensureSecret(name, { 'workspace-token': 'tok-secret', 'broker-ca': pem }, {});
    await gw.ensureJob(jobFor(id, 'p', false, undefined, undefined, { placeholderEnv: [] }));
    const env = (gw as unknown as { envs: Map<string, Record<string, string>> }).envs.get(name);
    expect(env?.BROKER_CA_PATH).toBeTruthy();
    expect(await readFile(env?.BROKER_CA_PATH ?? '', 'utf8')).toBe(pem);
  });

  // A gateway of its own with state dir `<temp>/kube`, so the dev hosts' CA beside it is not shared with other cases.
  describe('dev hosts CA for direct calls', () => {
    let temp: string;
    let own: FakeKubeGateway;
    beforeEach(async () => {
      temp = await mkdtemp(join(tmpdir(), 'fake-kube-direct-'));
      own = new FakeKubeGateway(join(temp, 'kube'), { turnMs: 150 });
    });
    afterEach(async () => {
      await own.killAll();
      await rm(temp, { recursive: true, force: true });
    });

    const podEnv = async (broker?: { placeholderEnv: [] }) => {
      const id = runId();
      const name = `run-${id}`;
      await own.ensureSecret(name, { 'workspace-token': 'tok-secret', 'broker-ca': 'RUNCA' }, {});
      await own.ensureJob(jobFor(id, 'p', false, undefined, undefined, broker));
      return (own as unknown as { envs: Map<string, Record<string, string>> }).envs.get(name);
    };
    const writeDevCa = async (pem: string) => {
      await mkdir(join(temp, 'dev-hosts'), { recursive: true });
      await writeFile(join(temp, 'dev-hosts', 'ca.crt'), pem);
    };

    it("a broker pod gets the dev hosts' CA for direct calls", async () => {
      const pem = '-----BEGIN CERTIFICATE-----\nDEVCA\n-----END CERTIFICATE-----';
      await writeDevCa(pem);
      const env = await podEnv({ placeholderEnv: [] });
      expect(env?.FAKE_DIRECT_CA_PATH).toBeTruthy();
      expect(await readFile(env?.FAKE_DIRECT_CA_PATH ?? '', 'utf8')).toBe(pem);
    });

    it('a pod gets no direct CA without that file, or without the broker', async () => {
      expect((await podEnv({ placeholderEnv: [] }))?.FAKE_DIRECT_CA_PATH).toBeUndefined();
      await writeDevCa('DEVCA');
      expect((await podEnv())?.FAKE_DIRECT_CA_PATH).toBeUndefined();
    });
  });

  it('the pod gets AGENTDESK_TOKEN_FILE inside its Job dir holding the Secret token, never the host path', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureSecret(name, { 'workspace-token': 'tok-secret' }, {});
    await gw.ensureJob(job(id, 'p'));
    const env = (gw as unknown as { envs: Map<string, Record<string, string>> }).envs.get(name);
    expect(env?.AGENTDESK_TOKEN_FILE?.startsWith(join(dir, name))).toBe(true);
    expect(await readFile(env?.AGENTDESK_TOKEN_FILE ?? '', 'utf8')).toBe('tok-secret');
    await gw.deleteJob(name);
  });

  it('a pod whose Secret has no workspace token gets no AGENTDESK_TOKEN_FILE', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureSecret(name, { REPO_CLONE_URL: 'https://x.invalid/r.git' }, {});
    await gw.ensureJob(job(id, 'p'));
    const env = (gw as unknown as { envs: Map<string, Record<string, string>> }).envs.get(name);
    expect(env?.AGENTDESK_TOKEN_FILE).toBeUndefined();
    await gw.deleteJob(name);
  });

  it('a run pod without the broker gets no BROKER_CA_PATH', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureSecret(name, { 'workspace-token': 'tok-secret' }, {});
    await gw.ensureJob(jobFor(id, 'p'));
    const env = (gw as unknown as { envs: Map<string, Record<string, string>> }).envs.get(name);
    expect(env?.BROKER_CA_PATH).toBeUndefined();
  });

  it('secrets: ensure/read/delete are idempotent; the Secret reaches the pod env; listRunJobs reads labels', async () => {
    const id = runId();
    const name = `run-${id}`;
    const labels = { 'agentdesk/run-id': id, 'agentdesk/org-id': ORG, 'agentdesk/project-id': PROJECT };
    await gw.ensureSecret(name, { REPO_CLONE_URL: 'https://t@x.invalid/r.git', TOKEN: 's3cr3t' }, labels);
    await gw.ensureSecret(name, { REPO_CLONE_URL: 'other' }, {}); // already exists → success, unchanged
    expect(await gw.readSecret(name)).toEqual({ REPO_CLONE_URL: 'https://t@x.invalid/r.git', TOKEN: 's3cr3t' });
    await gw.ensureJob(job(id, 'x'));
    expect(await gw.listRunJobs()).toContainEqual({ jobName: name, runId: id, orgId: ORG, projectId: PROJECT });
    expect(await gw.podEnv(name)).toMatchObject({ TOKEN: 's3cr3t', PROMPT: 'x' });
    expect(await gw.listRunSecrets()).toContainEqual({ secretName: name, runId: id, orgId: ORG, projectId: PROJECT });
    await gw.deleteSecret(name);
    await gw.deleteSecret(name);
    expect(await gw.readSecret(name)).toBeNull();
    expect((await gw.listRunSecrets()).map((x) => x.secretName)).not.toContain(name);
    await gw.deleteJob(name);
    expect((await gw.listRunJobs()).map((j) => j.jobName)).not.toContain(name);
  });

  it('listSetupTestSecrets lists only setup-test labelled Secrets, with or without a Job', async () => {
    const id = runId();
    const name = `setup-test-${id}`;
    const labels = {
      'agentdesk/kind': 'setup-test',
      'agentdesk/setup-test-id': id,
      'agentdesk/org-id': ORG,
      'agentdesk/project-id': PROJECT,
    };
    await gw.ensureSecret(name, { REPO_CLONE_URL: 'x' }, labels);
    const runName = `run-${runId()}`;
    await gw.ensureSecret(
      runName,
      { A: 'b' },
      { 'agentdesk/run-id': runName, 'agentdesk/org-id': ORG, 'agentdesk/project-id': PROJECT },
    );
    expect(await gw.listSetupTestSecrets()).toContainEqual({
      secretName: name,
      setupTestId: id,
      orgId: ORG,
      projectId: PROJECT,
    });
    expect((await gw.listSetupTestSecrets()).map((x) => x.secretName)).not.toContain(runName);
    expect((await gw.listRunSecrets()).map((x) => x.secretName)).not.toContain(name);
    await gw.deleteSecret(name);
    await gw.deleteSecret(runName);
    expect((await gw.listSetupTestSecrets()).map((x) => x.secretName)).not.toContain(name);
  });

  it('never signals a pid it does not own: exit written, or a pid file pointing at another process', async () => {
    const kill = vi.spyOn(process, 'kill');
    try {
      for (const withExit of [true, false]) {
        const name = `run-${runId()}`;
        const d = join(dir, name);
        await mkdir(d);
        await writeFile(join(d, 'job.json'), JSON.stringify({ labels: {}, createdAt: new Date().toISOString() }));
        await writeFile(join(d, 'pid'), String(process.pid)); // a reused pid: this very test process
        if (withExit) await writeFile(join(d, 'exit'), '0');
        else await writeFile(join(d, 'started'), '');
        const pod = await gw.getRunPod(name);
        expect(pod?.phase).toBe(withExit ? 'Succeeded' : 'Failed'); // not ours → treated as dead, not Running
        await gw.deleteJob(name);
        await gw.killAll();
        expect(
          kill.mock.calls.filter(([pid, sig]) => sig === 'SIGKILL' && Math.abs(Number(pid)) === process.pid),
        ).toEqual([]);
        expect(await gw.getRunPod(name)).toBeNull();
      }
    } finally {
      kill.mockRestore();
    }
  });

  it('reports the exit code the pod wrote when it dies between the exit read and the liveness check', async () => {
    const name = `run-${runId()}`;
    const d = join(dir, name);
    await mkdir(d);
    await writeFile(join(d, 'job.json'), JSON.stringify({ labels: {}, createdAt: new Date().toISOString() }));
    await writeFile(join(d, 'pid'), String(process.pid)); // not a fake-pod process, so the liveness check says "dead"
    // The race: getRunPod has already read `exit` (absent); now the pod writes it and exits before the pid check.
    // ownedPid is private; spying on it is the only way to land the write at exactly that moment.
    const owned = vi
      .spyOn(gw as unknown as { ownedPid: () => Promise<number | null> }, 'ownedPid')
      .mockImplementation(async () => {
        await writeFile(join(d, 'exit'), '3');
        return null;
      });
    try {
      expect(await gw.getRunPod(name)).toMatchObject({ phase: 'Failed', exitCode: 3 });
    } finally {
      owned.mockRestore();
      await gw.deleteJob(name);
    }
  });

  it('--fake-pending with a setup container keeps that container pending, as a cluster does', async () => {
    const id = runId();
    const name = `run-${id}`;
    await gw.ensureJob(jobFor(id, 'please --fake-pending', false, undefined, undefined, undefined, true));
    expect(await gw.getRunPod(name)).toMatchObject({ phase: 'Pending', setup: 'pending' });
    await gw.deleteJob(name);
  });

  it('streamLogs serves each container of a pod with a setup container: setup until the agent starts, then agent', async () => {
    const name = `run-${runId()}`;
    const d = join(dir, name);
    await mkdir(d);
    await writeFile(
      join(d, 'job.json'),
      JSON.stringify({ labels: {}, createdAt: new Date().toISOString(), setup: true }),
    );
    await writeFile(join(d, 'setup-log'), 'setup one\nsetup two\n');
    await writeFile(join(d, 'log'), 'agent one\n');
    expect(await gw.getRunPod(name)).toMatchObject({ phase: 'Pending', setup: 'started' });
    await writeFile(join(d, 'started'), '');
    expect(await gw.getRunPod(name)).toMatchObject({ phase: 'Running', setup: 'started' });
    await writeFile(join(d, 'exit'), '0');
    const read = async (container?: string): Promise<string[]> => {
      const out: string[] = [];
      for await (const l of gw.streamLogs(name, new AbortController().signal, container)) out.push(l);
      return out;
    };
    expect(await read('setup')).toEqual(['setup one', 'setup two']);
    expect(await read('agent')).toEqual(['agent one']);
    expect(await read()).toEqual(['agent one']);
    await gw.deleteJob(name);
  });

  it('a Setup only E2E_ env var on the setup init container logs a setup-env hash line to the setup log, not the agent log', async () => {
    const id = runId();
    const name = `run-${id}`;
    const secretName = `org-${ORG}-env-setup-only`;
    await gw.ensureSecret(secretName, { value: 'setup-secret-v' }, {});
    const j = job(id, 'do it');
    const pod = j.spec?.template.spec;
    if (!pod) throw new Error('no pod spec');
    pod.initContainers = [
      {
        name: 'setup',
        image: 'fake',
        env: [
          { name: 'E2E_SETUP_L', value: 'setup-plain-v' },
          { name: 'E2E_SETUP_S', valueFrom: { secretKeyRef: { name: secretName, key: 'value' } } },
          { name: 'NOT_E2E', value: 'ignored-v' },
        ],
      },
    ];
    await gw.ensureJob(j);
    const hash = (v: string): string => createHash('sha256').update(v).digest('hex').slice(0, 12);
    const agent = collect(name);
    await until(async () => agent.lines.some((l) => l.startsWith('agentdesk: session started')));
    const setup: string[] = [];
    for await (const l of gw.streamLogs(name, new AbortController().signal, 'setup')) setup.push(l);
    expect(setup).toContain(`agentdesk: setup-env E2E_SETUP_L ${hash('setup-plain-v')}`);
    expect(setup).toContain(`agentdesk: setup-env E2E_SETUP_S ${hash('setup-secret-v')}`);
    expect(setup.join('\n')).not.toContain('setup-secret-v');
    expect(setup.join('\n')).not.toContain('NOT_E2E');
    expect(agent.lines.join('\n')).not.toContain('E2E_SETUP');
    agent.ac.abort();
    await agent.done;
    await gw.deleteJob(name);
    await gw.deleteSecret(secretName);
  });

  it('a pod without a setup container reports no setup', async () => {
    const name = `run-${runId()}`;
    const d = join(dir, name);
    await mkdir(d);
    await writeFile(join(d, 'job.json'), JSON.stringify({ labels: {}, createdAt: new Date().toISOString() }));
    expect((await gw.getRunPod(name))?.setup).toBeUndefined();
    await gw.deleteJob(name);
  });

  it('ensureJob records a setup init container so the pod reports setup', async () => {
    const id = runId();
    const name = `run-${id}`;
    const j = job(id, 'do it');
    const pod = j.spec?.template.spec;
    if (!pod) throw new Error('no pod spec');
    pod.initContainers = [{ name: 'setup', image: 'fake' }];
    await gw.ensureJob(j);
    expect((await gw.getRunPod(name))?.setup).toBe('started');
    await gw.deleteJob(name);
  });

  it('streams a multi-byte character split across reads intact', async () => {
    const name = `run-${runId()}`;
    const d = join(dir, name);
    await mkdir(d);
    await writeFile(join(d, 'job.json'), JSON.stringify({ labels: {}, createdAt: new Date().toISOString() }));
    const bytes = Buffer.from('héllo ✓\n', 'utf8');
    const c = collect(name);
    await appendFile(join(d, 'log'), bytes.subarray(0, 2)); // ends inside 'é'
    await sleep(150);
    await appendFile(join(d, 'log'), bytes.subarray(2));
    await writeFile(join(d, 'exit'), '0');
    await c.done;
    expect(c.lines).toEqual(['héllo ✓']);
    await gw.deleteJob(name);
  });

  it('runs a setup-test job to session started; listSetupTestJobs returns it and listRunJobs does not', async () => {
    const id = runId();
    const name = `setup-test-${id}`;
    const spec = buildSetupTestJob({
      setupTestId: id,
      orgId: ORG,
      projectId: PROJECT,
      image: 'fake',
      checkoutRef: 'main',
      script: 'echo hi',
      setupTimeoutSeconds: 600,
      botName: 'bot',
      botEmail: 'bot@x.invalid',
      gitUsername: 'x-access-token',
      gitHost: 'fake.invalid',
      cliTokenEnvName: 'GH_TOKEN',
      pod: {
        cpuRequest: '1',
        cpuLimit: '1',
        memoryRequest: '1Gi',
        memoryLimit: '1Gi',
        ephemeralStorageLimit: '1Gi',
        workspaceSizeLimit: '1Gi',
      },
    });
    await gw.ensureJob(spec);
    await until(async () => (await gw.getRunPod(name))?.phase === 'Running');
    const c = collect(name);
    await until(async () => c.lines.includes('agentdesk: session started'));
    c.ac.abort();
    await c.done;
    const setupLines: string[] = [];
    for await (const l of gw.streamLogs(name, new AbortController().signal, SETUP_CONTAINER)) setupLines.push(l);
    expect(setupLines).toContain('agentdesk: setup begin');
    expect(await gw.listSetupTestJobs()).toContainEqual({
      jobName: name,
      setupTestId: id,
      orgId: ORG,
      projectId: PROJECT,
    });
    expect((await gw.listRunJobs()).map((j) => j.jobName)).not.toContain(name);
    await gw.deleteJob(name);
    expect((await gw.listSetupTestJobs()).map((j) => j.jobName)).not.toContain(name);
  });

  it('listRunJobs keeps returning only run jobs, and job names outside run-/setup-test- are rejected', async () => {
    const id = runId();
    await gw.ensureJob(job(id, 'p'));
    const names = (await gw.listRunJobs()).map((j) => j.jobName);
    expect(names.every((n) => n.startsWith('run-'))).toBe(true);
    expect(names).toContain(`run-${id}`);
    await expect(gw.getRunPod('other-x')).rejects.toThrow(/invalid job name/);
    await gw.deleteJob(`run-${id}`);
  });

  it('volume claims: ensure twice keeps one claim, list returns labelled claims, delete is idempotent', async () => {
    const id = runId();
    const name = `run-${id}`;
    const labels = { 'agentdesk/run-id': id, 'agentdesk/org-id': ORG, 'agentdesk/project-id': PROJECT };
    await gw.ensureVolumeClaim(name, { size: '4Gi' }, labels);
    await gw.ensureVolumeClaim(name, { size: '4Gi' }, labels);
    const mine = (await gw.listRunVolumeClaims()).filter((c) => c.name === name);
    expect(mine).toEqual([{ name, runId: id, orgId: ORG, projectId: PROJECT }]);
    const bare = `run-${runId()}`;
    await gw.ensureVolumeClaim(bare, { size: '4Gi' }, { other: 'x' });
    expect((await gw.listRunVolumeClaims()).map((c) => c.name)).not.toContain(bare);
    await gw.deleteVolumeClaim(name);
    await gw.deleteVolumeClaim(name);
    await gw.deleteVolumeClaim(bare);
    expect((await gw.listRunVolumeClaims()).map((c) => c.name)).not.toContain(name);
  });

  it('lists no volume claims before any was created', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'fake-kube-empty-'));
    try {
      expect(await new FakeKubeGateway(empty).listRunVolumeClaims()).toEqual([]);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it('volume claim names are validated', async () => {
    await expect(gw.ensureVolumeClaim('../x', { size: '1Gi' }, {})).rejects.toThrow(/invalid/);
    await expect(gw.deleteVolumeClaim('../x')).rejects.toThrow(/invalid/);
  });
});

describe('FakeKubeGateway cluster outage switch', () => {
  it('with .outage present getRunPod, readSecret, ensureSecret, ensureJob, exec, deleteJob and streamLogs throw fetch failed; removing it restores them', async () => {
    const id = runId();
    await gw.ensureJob(job(id, 'x'));
    const name = `run-${id}`;
    const outage = join(dir, '.outage');
    const refused = { message: 'fetch failed', cause: { code: 'ECONNREFUSED' } };
    await writeFile(outage, '');
    try {
      const calls: Array<() => Promise<unknown>> = [
        () => gw.getRunPod(name),
        () => gw.readSecret('anything'),
        () => gw.deleteJob(name),
        () => gw.exec(name, ['tmux', 'kill-session'], { tty: false }),
        () => gw.ensureJob(job(runId(), 'y')),
        () => gw.ensureSecret('some-secret', { A: 'b' }, {}),
        async () => {
          for await (const l of gw.streamLogs(name, new AbortController().signal)) void l;
        },
      ];
      for (const call of calls) await expect(call()).rejects.toMatchObject(refused);
    } finally {
      await rm(outage, { force: true });
    }
    expect((await gw.getRunPod(name))?.name).toBe(name);
    await gw.deleteJob(name);
    expect(await gw.getRunPod(name)).toBeNull();
  });

  it('a log stream that is already running fails on its next tick when the outage starts', async () => {
    const id = runId();
    await gw.ensureJob(job(id, 'x'));
    const name = `run-${id}`;
    const outage = join(dir, '.outage');
    // Reads on past any line the pod logs first. The rejection is expected from the start: it can come while the outage
    // file is still being written, and a promise nobody listens to yet fails the whole test run.
    const failed = expect(
      (async () => {
        for await (const line of gw.streamLogs(name, new AbortController().signal)) void line;
      })(),
    ).rejects.toMatchObject({ message: 'fetch failed' });
    try {
      await writeFile(outage, '');
      await failed;
    } finally {
      await rm(outage, { force: true });
      await gw.deleteJob(name);
    }
  });
});

describe('commandLine', () => {
  // The runner image has no procps (`ps`), so on Linux the fake pod's owner check reads /proc instead.
  it('reads the command line from /proc when the proc dir exists', async () => {
    const proc = await mkdtemp(join(tmpdir(), 'proc-'));
    await mkdir(join(proc, '123'));
    await writeFile(join(proc, '123', 'cmdline'), 'node\0/x/fake-pod.mjs\0/state/job-1\0');
    try {
      expect(await commandLine(123, proc)).toBe('node /x/fake-pod.mjs /state/job-1');
      expect(await commandLine(456, proc)).toBeNull();
    } finally {
      await rm(proc, { recursive: true, force: true });
    }
  });

  // Skipped where ps itself is missing (the runner image); macOS and CI have it.
  const hasPs = spawnSync('ps', ['-p', String(process.pid)]).status === 0;
  it.skipIf(!hasPs)('falls back to ps where there is no proc dir (macOS)', async () => {
    expect(await commandLine(process.pid, join(tmpdir(), 'no-such-proc-dir'))).toContain('node');
  });
});

describe('FakeKubeGateway with a locked pod', () => {
  interface Call {
    name: string;
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: string;
    session?: string;
  }
  let base: string;
  let state: string;
  let locked: FakeKubeGateway;
  let hosts: HttpsServer;
  let hostsPort: number;
  let gatewayHost: HttpsServer;
  let gatewayHostPort: number;
  let caPem: string;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'fake-locked-'));
    state = join(base, 'kube');
    const ca = await createRunCa({ clock: systemClock, validForMs: 3_600_000 });
    caPem = ca.certPem;
    await mkdir(join(base, 'dev-hosts'), { recursive: true });
    await writeFile(join(base, 'dev-hosts', 'ca.crt'), ca.certPem);
    const leaf = await issueLeaf(ca, 'localhost', { clock: systemClock });
    const store = new FakeStore(join(base, 'store'), () => new Date());
    hosts = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, fakeHostHandler(store));
    await new Promise<void>((r) => hosts.listen(0, '127.0.0.1', r));
    hostsPort = (hosts.address() as AddressInfo).port;
    gatewayHost = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => {
      res.writeHead(401).end();
    });
    await new Promise<void>((r) => gatewayHost.listen(0, '127.0.0.1', r));
    gatewayHostPort = (gatewayHost.address() as AddressInfo).port;
    locked = new FakeKubeGateway(state, { turnMs: 150, hostsPort, gatewayHostPort });
  });

  afterAll(async () => {
    await locked.killAll();
    hosts.closeAllConnections();
    gatewayHost.closeAllConnections();
    await new Promise<void>((r) => void gatewayHost.close(() => r()));
    await new Promise<void>((r) => void hosts.close(() => r()));
    await rm(base, { recursive: true, force: true });
  });

  interface LockedOptions {
    /** What the agent profile allows, over `allowed.e2e.test`. */
    policy?: Partial<ProfilePolicy>;
    /** What the setup profile allows, over `setup.e2e.test`. */
    setupPolicy?: Partial<ProfilePolicy>;
    profiles?: LockedPodInput['profiles'];
    setupScript?: string;
    brokerUrl?: string;
    /** The job's credential hosts; unset sends every call of a Full phase to the broker. */
    brokerHosts?: string[];
    isLocked?: boolean;
    allowCidrs?: string;
  }

  const podSizes = {
    cpuRequest: '250m',
    cpuLimit: '2',
    memoryRequest: '256Mi',
    memoryLimit: '3Gi',
    ephemeralStorageLimit: '1Gi',
    workspaceSizeLimit: '1Gi',
  };
  const jobBase = {
    orgId: ORG,
    projectId: PROJECT,
    image: 'fake',
    checkoutRef: 'main',
    gitUsername: 'x-access-token',
    gitHost: 'fake.invalid',
    cliTokenEnvName: 'GH_TOKEN',
    botName: 'bot',
    botEmail: 'bot@x.invalid',
    setupTimeoutSeconds: 600,
    pod: podSizes,
  };
  const lockOf = (o: LockedOptions) =>
    (o.isLocked ?? true)
      ? { locked: { allowCidrs: o.allowCidrs ?? '', profiles: o.profiles ?? { agent: 'agent' as const } } }
      : {};

  const lockedJob = (id: string, calls: Call[], o: LockedOptions) =>
    buildRunJob({
      ...jobBase,
      broker: { placeholderEnv: [], ...(o.brokerHosts ? { hosts: o.brokerHosts } : {}) },
      ...lockOf(o),
      runId: id,
      prompt: `--fake-broker-calls=${b64(JSON.stringify(calls))}`,
      credentialEnvKeys: [],
      maxTurns: null,
      agentEnv: [],
      deadlineSeconds: 60,
      resume: false,
      author: { name: 'bot', email: 'bot@x.invalid', authorizedBy: 'bot' },
      setupScript: o.setupScript ?? null,
    });

  /** The pod's run Secret, its policy holding one entry per locked profile in use. */
  async function podSecret(name: string, o: LockedOptions) {
    const inUse = new Set(Object.values(o.profiles ?? { agent: 'agent' }));
    const all = {
      setup: { rules: ['setup.e2e.test'], always: [], ...o.setupPolicy },
      agent: { rules: ['allowed.e2e.test'], always: [], ...o.policy },
    };
    const policy: NetworkPolicy = {
      version: 2,
      profiles: Object.fromEntries(Object.entries(all).filter(([profile]) => inUse.has(profile as keyof typeof all))),
    };
    await locked.ensureSecret(
      name,
      {
        REPO_CLONE_URL: 'https://fake.invalid/a/b.git',
        [WORKSPACE_TOKEN_KEY]: FAKE_WORKSPACE_TOKEN,
        [BROKER_PROXY_URL_KEY]: o.brokerUrl ?? 'http://run:key@127.0.0.1:1',
        [BROKER_CA_KEY]: caPem,
        [NETWORK_POLICY_KEY]: JSON.stringify(policy),
      },
      {},
    );
  }

  async function start(calls: Call[], o: LockedOptions = {}) {
    const id = runId();
    const name = `run-${id}`;
    await podSecret(name, o);
    await locked.ensureJob(lockedJob(id, calls, o));
    return { name };
  }

  /** The route of the pod's setup phase, as the fake pod gets it. */
  const setupRoute = async (name: string) =>
    JSON.parse((await locked.podEnv(name))?.FAKE_SETUP_ROUTE ?? 'null') as {
      HTTPS_PROXY?: string;
      BROKER_CA_PATH?: string;
      AGENTDESK_BROKER_HOSTS?: string;
    };

  /** Calls made while the pod runs, as a test queues them. */
  const queue = (name: string, calls: Call[]) =>
    writeFile(join(state, name, 'broker-calls'), b64(JSON.stringify(calls)));
  const releaseSetup = (name: string) => writeFile(join(state, name, 'release-setup'), '');
  const blockedLines = async (name: string) =>
    (await readFile(join(state, name, 'gateway-log'), 'utf8'))
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as unknown);
  const blocked = (host: string, profile: string) => ({ blocked: { host, kind: 'site', profile } });

  /** After this, calls take the agent's route. */
  const sessionStarted = (name: string) =>
    until(async () =>
      (await readFile(join(state, name, 'log'), 'utf8').catch(() => '')).includes('agentdesk: session started'),
    );

  /** A broker that refuses every tunnel and records what was asked of it. */
  async function brokerDouble() {
    const asked: string[] = [];
    const server = createHttpServer();
    server.on('connect', (req, socket) => {
      asked.push(req.url ?? '');
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return {
      asked,
      url: `http://run:key@127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () => new Promise<void>((r) => void server.close(() => r())),
    };
  }

  /** The `broker-call <name> <status> <body>` lines of the pod, once `count` are there. */
  async function results(name: string, count: number) {
    return until(async () => {
      const log = await readFile(join(state, name, 'log'), 'utf8').catch(() => '');
      const found = [...log.matchAll(/^agentdesk: broker-call (\S+) (\S+) (\S*)$/gm)].map((m) => ({
        name: m[1],
        status: m[2],
        body: Buffer.from(m[3] ?? '', 'base64').toString('utf8'),
      }));
      return found.length >= count ? Object.fromEntries(found.map((r) => [r.name, r])) : null;
    });
  }

  const get = (name: string, url: string, extra: Partial<Call> = {}): Call => ({ name, method: 'GET', url, ...extra });

  const proxyPort = async (name: string) => Number(new URL((await locked.podEnv(name))?.HTTPS_PROXY ?? '').port);
  const accepts = (port: number) =>
    new Promise<boolean>((done) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        done(true);
      });
      socket.once('error', () => done(false));
    });

  it('a locked fake pod calls through the real gateway', async () => {
    const { name } = await start([
      get('a', 'https://allowed.e2e.test/'),
      get('b', 'https://other.e2e.test/private?token=x'),
    ]);
    const got = await results(name, 2);
    expect(got.a).toMatchObject({ status: '200', body: JSON.stringify({ host: 'allowed.e2e.test' }) });
    expect(got.b).toMatchObject({ status: '403', body: 'Network access blocked: other.e2e.test\n' });
    await locked.deleteJob(name);
  });

  it('a locked fake pod reaches the dev gateway host, trusting the dev CA', async () => {
    const { name } = await start([get('gw', `https://localhost:${gatewayHostPort}/`)], {
      // The local stack opens loopback, so only the TLS trust stands between the pod and the dev host.
      allowCidrs: '127.0.0.0/8,::1/128',
      policy: { rules: [], always: [{ host: 'localhost', port: gatewayHostPort, paths: ['/**'], via: 'direct' }] },
    });
    expect((await results(name, 1)).gw?.status).toBe('401');
    await locked.deleteJob(name);
  });

  it('a locked fake pod reaches gw.e2e.test, called directly, on the dev gateway host', async () => {
    const { name } = await start([get('gw', 'https://gw.e2e.test/')], {
      allowCidrs: '127.0.0.0/8,::1/128',
      policy: { always: [{ host: 'gw.e2e.test', port: 443, paths: ['/**'], via: 'direct' }] },
    });
    expect((await results(name, 1)).gw?.status).toBe('401');
    await locked.deleteJob(name);
  });

  it('logs one line for a blocked site on the gateway container', async () => {
    const { name } = await start([get('a', 'https://other.e2e.test/'), get('b', 'https://other.e2e.test/two')]);
    await results(name, 2);
    const kill = await locked.exec(name, ['tmux', 'kill-session', '-t', 'agent'], { tty: false });
    await new Promise<number>((r) => kill.onClose(r));
    const lines: string[] = [];
    for await (const line of locked.streamLogs(name, new AbortController().signal, GATEWAY_CONTAINER)) lines.push(line);
    expect(lines).toEqual([JSON.stringify({ blocked: { host: 'other.e2e.test', kind: 'site', profile: 'agent' } })]);
    await locked.deleteJob(name);
  });

  it('two calls of one session share a connection', async () => {
    const sockets = new Set<unknown>();
    const urls: string[] = [];
    const onRequest = (message: unknown) => {
      const { request, socket, server } = message as {
        request: { headers: { host?: string }; url?: string };
        socket: unknown;
        server: unknown;
      };
      // The requests the gateway receives, not those it sends on to the fake host.
      if (server === hosts || request.headers.host !== 'allowed.e2e.test') return;
      sockets.add(socket);
      urls.push(request.url ?? '');
    };
    subscribe('http.server.request.start', onRequest);
    try {
      const { name } = await start(
        [
          get('first', 'https://allowed.e2e.test/status', { session: 's' }),
          get('second', 'https://allowed.e2e.test/secret', { session: 's' }),
        ],
        { policy: { rules: ['allowed.e2e.test/status'] } },
      );
      const got = await results(name, 2);
      expect(got.first?.status).toBe('200');
      expect(got.second?.status).toBe('403');
      expect(urls).toEqual(['/status', '/secret']);
      expect(sockets.size).toBe(1);
      await locked.deleteJob(name);
    } finally {
      unsubscribe('http.server.request.start', onRequest);
    }
  });

  it('sends a Host header as given', async () => {
    const headers = { Host: 'other.e2e.test' };
    const { name } = await start([
      get('a', 'https://allowed.e2e.test/', { headers }),
      get('s', 'https://allowed.e2e.test/', { headers, session: 's' }),
    ]);
    const got = await results(name, 2);
    const refused = 'Network access blocked: other.e2e.test (this connection is for allowed.e2e.test)\n';
    expect(got.a).toMatchObject({ status: '421', body: refused });
    expect(got.s).toMatchObject({ status: '421', body: refused });
    await locked.deleteJob(name);
  });

  it('a host of the grant goes through the broker of the Secret', async () => {
    const asked: string[] = [];
    const broker = createHttpServer();
    broker.on('connect', (req, socket) => {
      asked.push(`${req.url} ${req.headers['proxy-authorization']}`);
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    });
    await new Promise<void>((r) => broker.listen(0, '127.0.0.1', r));
    const { name } = await start([get('a', 'https://code.e2e.test/x')], {
      brokerUrl: `http://run:key@127.0.0.1:${(broker.address() as AddressInfo).port}`,
      policy: { rules: [], always: [{ host: 'code.e2e.test', port: 443, paths: ['/**'], via: 'broker' }] },
    });
    expect((await results(name, 1)).a?.status).toBe('502');
    expect(asked).toEqual([`code.e2e.test:443 Basic ${b64('run:key')}`]);
    await locked.deleteJob(name);
    await new Promise<void>((r) => void broker.close(() => r()));
  });

  it('the fake hosts answer the GraphQL call of the workspace token', async () => {
    const { name } = await start([
      {
        name: 'q',
        method: 'POST',
        url: 'https://allowed.e2e.test/scm/graphql',
        headers: { authorization: `Bearer ${FAKE_WORKSPACE_TOKEN}` },
        body: '{"query":"{ viewer { login } }"}',
      },
      { name: 'none', method: 'POST', url: 'https://allowed.e2e.test/scm/graphql' },
      { name: 'post', method: 'POST', url: 'https://allowed.e2e.test/other' },
    ]);
    const got = await results(name, 3);
    expect(got.q).toMatchObject({ status: '200', body: '{"data":{}}' });
    expect(got.none?.status).toBe('401');
    expect(got.post?.status).toBe('404');
    await locked.deleteJob(name);
  });

  it('the fake code host declares the GraphQL route', async () => {
    const provider = fakeProvider.create({
      config: { FAKE_STATE_DIR: join(base, 'store'), FAKE_HOSTS_PORT: '3443' },
      fetch,
      now: () => new Date(),
      publicOrigin: 'http://localhost:3000',
      log: { warn: () => undefined },
    });
    const access = await provider.code?.podAccess?.(
      { connectionId: 'c1', externalId: 'fake:1', config: {}, credential: {} },
      { run: { repoPath: 'a/b', boardPath: null, ticketRef: null }, workspaceToken: 'w' },
    );
    expect(access?.routes).toContainEqual({
      credentialId: 'workspace',
      hosts: ['localhost:3443'],
      methods: ['POST'],
      paths: ['/scm/graphql'],
      attach: { kind: 'header', name: 'Authorization', prefix: 'Bearer ' },
    });
  });

  it('a Full fake pod is as before', async () => {
    const brokerUrl = 'http://run:key@127.0.0.1:1';
    const { name } = await start([], { isLocked: false, brokerUrl });
    await until(async () => (await locked.getRunPod(name))?.phase === 'Running');
    expect((await locked.podEnv(name))?.HTTPS_PROXY).toBe(brokerUrl);
    await expect(stat(join(state, name, 'gateway-log'))).rejects.toThrow(/ENOENT/);
    await expect(stat(join(state, name, 'gateway.json'))).rejects.toThrow(/ENOENT/);
    await locked.deleteJob(name);
  });

  it('the pod limits come from spec.resources', async () => {
    const { name } = await start([]);
    const job: unknown = JSON.parse(await readFile(join(state, name, 'job.json'), 'utf8'));
    expect(job).toMatchObject({ limits: { cpuMillicores: 2000, memoryMiB: 3072 } });
    await locked.deleteJob(name);
  });

  it('the gateway ends with its pod', async () => {
    const { name } = await start([]);
    const port = await proxyPort(name);
    expect(await accepts(port)).toBe(true);
    await locked.deleteJob(name);
    expect(await accepts(port)).toBe(false);
  });

  it('a pod that outlives the worker gets its gateway again on the first read', async () => {
    const next = new FakeKubeGateway(state, { turnMs: 150, hostsPort });
    const { name } = await start([]);
    const port = await proxyPort(name);
    await locked.closeGateways(); // the worker stops; its detached pod lives on
    expect(await accepts(port)).toBe(false);
    expect((await next.getRunPod(name))?.name).toBe(name);
    expect(await accepts(port)).toBe(true);
    // The same port and CA: the pod's proxy and trust still hold.
    await writeFile(join(state, name, 'broker-calls'), b64(JSON.stringify([get('a', 'https://allowed.e2e.test/')])));
    expect((await results(name, 1)).a?.status).toBe('200');
    await next.deleteJob(name);
    expect(await accepts(port)).toBe(false);
  });

  const twoProfiles = { setup: 'setup', agent: 'agent' } as const;
  const both = (prefix: string) => [
    get(`${prefix}-s`, 'https://setup.e2e.test/'),
    get(`${prefix}-a`, 'https://allowed.e2e.test/'),
  ];

  it('a pod with two profiles has a route per phase', async () => {
    const { name } = await start(both('later'), { profiles: twoProfiles, setupScript: 'x --fake-setup-hold' });
    const setup = await setupRoute(name);
    const env = await locked.podEnv(name);
    expect(setup.HTTPS_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(setup.HTTPS_PROXY).not.toBe(env?.HTTPS_PROXY);
    expect(await readFile(setup.BROKER_CA_PATH ?? '', 'utf8')).toBe(await readFile(env?.BROKER_CA_PATH ?? '', 'utf8'));
    await queue(name, both('held'));
    await results(name, 2);
    await releaseSetup(name);
    const got = await results(name, 4);
    expect([got['held-s']?.status, got['held-a']?.status]).toEqual(['200', '403']);
    expect([got['later-s']?.status, got['later-a']?.status]).toEqual(['403', '200']);
    const lines = await blockedLines(name);
    expect(lines).toHaveLength(2);
    expect(lines).toEqual(
      expect.arrayContaining([blocked('allowed.e2e.test', 'setup'), blocked('setup.e2e.test', 'agent')]),
    );
    const port = Number(new URL(setup.HTTPS_PROXY ?? '').port);
    await locked.deleteJob(name);
    expect(await accepts(port)).toBe(false);
  });

  it('a mixed pod: the Full phase goes the direct way, when setup is Full', async () => {
    const broker = await brokerDouble();
    const { name } = await start([get('later', 'https://allowed.e2e.test/')], {
      profiles: { agent: 'agent' },
      setupScript: 'x --fake-setup-hold',
      brokerUrl: broker.url,
      brokerHosts: ['allowed.e2e.test:443'],
    });
    expect((await setupRoute(name)).HTTPS_PROXY).toBe(broker.url);
    expect((await locked.podEnv(name))?.HTTPS_PROXY).not.toBe(broker.url);
    await queue(name, [get('held', 'https://allowed.e2e.test/'), get('direct', 'https://other.e2e.test/')]);
    const got = await results(name, 2);
    expect([got.held?.status, got.direct?.status]).toEqual(['error', '200']);
    await releaseSetup(name);
    expect((await results(name, 3)).later?.status).toBe('200');
    expect(broker.asked).toEqual(['allowed.e2e.test:443']);
    await locked.deleteJob(name);
    await broker.close();
  });

  it('a mixed pod: the Full phase goes the direct way, when the agent is Full', async () => {
    const broker = await brokerDouble();
    const { name } = await start([get('later', 'https://setup.e2e.test/'), get('direct', 'https://other.e2e.test/')], {
      profiles: { setup: 'setup' },
      setupScript: 'x --fake-setup-hold',
      brokerUrl: broker.url,
      brokerHosts: ['setup.e2e.test:443'],
    });
    expect((await locked.podEnv(name))?.HTTPS_PROXY).toBe(broker.url);
    await queue(name, [get('held', 'https://setup.e2e.test/')]);
    expect((await results(name, 1)).held?.status).toBe('200');
    await releaseSetup(name);
    const got = await results(name, 3);
    expect([got.later?.status, got.direct?.status]).toEqual(['error', '200']);
    expect(broker.asked).toEqual(['setup.e2e.test:443']);
    await locked.deleteJob(name);
    await broker.close();
  });

  it('a setup test uses Setup in both containers', async () => {
    const id = runId();
    const name = `setup-test-${id}`;
    const o: LockedOptions = { profiles: { setup: 'setup', agent: 'setup' } };
    await podSecret(name, o);
    await locked.ensureJob(
      buildSetupTestJob({
        ...jobBase,
        setupTestId: id,
        script: 'x --fake-setup-hold',
        broker: { placeholderEnv: [] },
        ...lockOf(o),
      }),
    );
    expect((await setupRoute(name)).HTTPS_PROXY).toBe((await locked.podEnv(name))?.HTTPS_PROXY);
    await queue(name, both('held'));
    await results(name, 2);
    await releaseSetup(name);
    await sessionStarted(name);
    await queue(name, both('later'));
    const got = await results(name, 4);
    expect([got['held-s']?.status, got['held-a']?.status]).toEqual(['200', '403']);
    expect([got['later-s']?.status, got['later-a']?.status]).toEqual(['200', '403']);
    expect(await blockedLines(name)).toEqual([blocked('allowed.e2e.test', 'setup')]);
    await locked.deleteJob(name);
  });

  const portOf = (url: string | undefined) => Number(new URL(url ?? '').port);

  it('a pod gets both gateways back after a restart, on the same ports', async () => {
    const next = new FakeKubeGateway(state, { turnMs: 150, hostsPort });
    const { name } = await start([], { profiles: twoProfiles, setupScript: 'x --fake-setup-hold' });
    const ports = [portOf((await setupRoute(name)).HTTPS_PROXY), await proxyPort(name)];
    await locked.closeGateways();
    expect(await Promise.all(ports.map(accepts))).toEqual([false, false]);
    expect((await next.getRunPod(name))?.name).toBe(name);
    expect(await Promise.all(ports.map(accepts))).toEqual([true, true]);
    await queue(name, both('held'));
    expect((await results(name, 2))['held-s']?.status).toBe('200');
    await releaseSetup(name);
    await sessionStarted(name);
    await queue(name, both('later'));
    expect((await results(name, 4))['later-a']?.status).toBe('200');
    await next.deleteJob(name);
    expect(await Promise.all(ports.map(accepts))).toEqual([false, false]);
  });

  it('a gateway that cannot start closes the others of its pod', async () => {
    const next = new FakeKubeGateway(state, { turnMs: 150, hostsPort });
    const { name } = await start([], { profiles: twoProfiles, setupScript: 'x --fake-setup-hold' });
    const setupPort = portOf((await setupRoute(name)).HTTPS_PROXY);
    const agentPort = await proxyPort(name);
    await locked.closeGateways();
    const taken = createHttpServer();
    await new Promise<void>((r) => taken.listen(agentPort, '127.0.0.1', r));
    // Another process serving the pod is not an error: a later read tries again.
    expect((await next.getRunPod(name))?.name).toBe(name);
    expect(await accepts(setupPort)).toBe(false);
    await new Promise<void>((r) => void taken.close(() => r()));
    await next.getRunPod(name);
    expect(await Promise.all([setupPort, agentPort].map(accepts))).toEqual([true, true]);
    await next.deleteJob(name);
  });
});
