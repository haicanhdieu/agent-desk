import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActivityWireLine } from '@agentdesk/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunCa, issueLeaf } from '../../src/broker';

// fake-pod.mjs is a script the FakeKubeGateway spawns; fake-gateway.test.ts covers it end to end as a subprocess. Here
// it is imported in-process (a fresh module per boot) with fake timers, so each branch is exercised and measured fast.
const FAKE_POD = fileURLToPath(new URL('../../src/kube/fake-pod.mjs', import.meta.url));
const TURN_MS = 1000;
const TICK_MS = 50;

class PodExit extends Error {
  constructor(readonly code: number | string | null | undefined) {
    super(`process.exit(${String(code)})`);
  }
}

const POD_ENV = [
  'RUN_AUTHOR_NAME',
  'RUN_AUTHOR_EMAIL',
  'FAKE_VOLUME_DIR',
  'FAKE_MAX_LIFE_MS',
  'FAKE_TRANSCRIPT_ADAPTER',
  'FAKE_AGENT_RUNNER_DIR',
  'AGENT_MODEL',
  'AGENT_EFFORT',
  'ANTHROPIC_BASE_URL',
  'AGENT',
  'AGENTDESK_PLUGINS_IN_SETUP',
  'OPENCODE_CONFIG_CONTENT',
  'AGENTDESK_LLM_API_KEY',
  'RESUME_NOTE',
  'RUN_CONTINUE',
  'AGENTDESK_CREDENTIAL_ENV',
  'AGENTDESK_TOKEN_FILE',
  'HTTPS_PROXY',
  'NO_PROXY',
  'BROKER_CA_PATH',
  'AGENTDESK_BROKER_HOSTS',
  'FAKE_DIRECT_CA_PATH',
  'FAKE_DEV_HOSTS_PORT',
  'FAKE_SETUP_ROUTE',
  'AGENTDESK_AGENT_ENDPOINT',
];

let dir: string;
const argv = process.argv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fake-pod-test-'));
  vi.useFakeTimers();
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new PodExit(code);
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.argv = argv;
  rmSync(dir, { recursive: true, force: true });
});

async function boot(env: Record<string, string> = {}, stateDir: string | null = dir): Promise<void> {
  vi.resetModules();
  // The pod reads these (and logs every E2E_* name); drop whatever the test runner exported (E2E_WORKERS, AGENT_MODEL,
  // ANTHROPIC_BASE_URL, ...) so only what a test passes in is visible.
  for (const k of [...Object.keys(process.env).filter((n) => n.startsWith('E2E_')), ...POD_ENV]) {
    vi.stubEnv(k, undefined);
  }
  for (const [k, v] of Object.entries({
    PROMPT: '',
    SETUP_SCRIPT: '',
    RUN_MODE: '',
    RUN_PHASE: '',
    // The launch line reads these; a shell that sets them must not leak in.
    AGENT_MODEL: '',
    AGENT_EFFORT: '',
    ANTHROPIC_BASE_URL: '',
    AGENT: '',
    OPENCODE_CONFIG_CONTENT: '',
    AGENTDESK_LLM_API_KEY: '',
    RUN_AUTHOR_NAME: '',
    RUN_AUTHOR_EMAIL: '',
    RESUME_NOTE: '',
    FAKE_VOLUME_DIR: '',
    FAKE_TURN_MS: String(TURN_MS),
    ...env,
  })) {
    vi.stubEnv(k, v);
  }
  process.argv = stateDir === null ? [argv[0] ?? 'node', FAKE_POD] : [argv[0] ?? 'node', FAKE_POD, stateDir];
  await import(FAKE_POD);
}

const read = (name: string): string => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
const logLines = (): string[] =>
  read('log')
    .split('\n')
    .filter((l) => l.length > 0);
const b64 = (t: string): string => Buffer.from(t, 'utf8').toString('base64');
const advance = (ms: number): void => {
  vi.advanceTimersByTime(ms);
};
const exitCodeOf = (fn: () => void): number | string | null | undefined => {
  try {
    fn();
  } catch (err) {
    if (err instanceof PodExit) return err.code;
    throw err;
  }
  throw new Error('the pod did not exit');
};
const stateLines = (): string[] => logLines().filter((l) => l.startsWith('agentdesk: state '));
const NEEDS_INPUT = `agentdesk: state needs_input declared ${b64('Fake agent is waiting')}`;
const DONE = `agentdesk: state done declared ${b64('Fake agent finished')}`;

describe('fake-pod.mjs', () => {
  it('exits 64 without a state dir', async () => {
    await expect(boot({}, null)).rejects.toMatchObject({ code: 64 });
  });

  describe('env lines', () => {
    const hash = (v: string): string => createHash('sha256').update(v).digest('hex').slice(0, 12);

    it('logs the first 12 hex of the value hash for each E2E_ name, empty value included', async () => {
      await boot({ E2E_A: 'hello', E2E_EMPTY: '' });
      expect(logLines()).toContain(`agentdesk: env E2E_A ${hash('hello')}`);
      expect(logLines()).toContain(`agentdesk: env E2E_EMPTY ${hash('')}`);
    });

    it('logs nothing for a name without the E2E_ prefix', async () => {
      await boot({ OTHER_A: 'hello' });
      expect(logLines().filter((l) => l.includes('OTHER_A'))).toEqual([]);
    });

    it('prints the raw value to the pane and log only under --fake-echo-env=<NAME>', async () => {
      await boot({ E2E_A: 'hello-raw', PROMPT: '--fake-echo-env=E2E_A' });
      expect(read('pane')).toContain('hello-raw');
      expect(read('log')).toContain('hello-raw');
    });

    it('echoes on a fresh start with a volume: raw value in pane and volume copy, hash line logged, no crash', async () => {
      const vol = join(dir, 'fresh-volume'); // not created: the pod makes it on a fresh start
      await boot({ E2E_X: 'hello-raw', PROMPT: '--fake-echo-env=E2E_X', FAKE_VOLUME_DIR: vol });
      expect(read('exit')).not.toBe('137');
      expect(logLines()).toContain(`agentdesk: env E2E_X ${hash('hello-raw')}`);
      expect(read('pane')).toContain('hello-raw');
      expect(readFileSync(join(vol, 'pane'), 'utf8')).toContain('hello-raw');
    });

    it('logs no per-pod proxy placeholder line for any env var', async () => {
      await boot({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-agentdesk-credential-proxy', OTHER: 'sk-ant-real-token' });
      expect(logLines().filter((l) => l.includes('proxy placeholder'))).toEqual([]);
    });

    it('keeps the raw value out of the log and pane without the flag', async () => {
      await boot({ E2E_A: 'hello-raw' });
      advance(TURN_MS * 2);
      expect(read('pane')).not.toContain('hello-raw');
      expect(read('log')).not.toContain('hello-raw');
    });
  });

  describe('broker calls and credential hash lines', () => {
    const hash = (v: string): string => createHash('sha256').update(v).digest('hex').slice(0, 12);
    const closers: Array<() => void> = [];
    afterEach(() => {
      for (const close of closers.splice(0)) close();
    });

    interface SeenRequest {
      connect: string;
      proxyAuth: string | undefined;
      method: string;
      url: string;
      headers: IncomingHttpHeaders;
      body: string;
    }

    // A loopback HTTP CONNECT proxy double that terminates TLS itself with a leaf from a run CA, so the pod must
    // trust BROKER_CA_PATH and reach it through HTTPS_PROXY for the call to succeed.
    async function proxyDouble(
      caName = 'broker-ca.crt',
    ): Promise<{ port: number; caPath: string; seen: SeenRequest[] }> {
      const clock = { now: () => new Date(Date.now() - 60_000) };
      const ca = await createRunCa({ clock, validForMs: 3_600_000 });
      const leaf = await issueLeaf(ca, 'localhost', { clock });
      const caPath = join(dir, caName);
      writeFileSync(caPath, ca.certPem);
      const seen: SeenRequest[] = [];
      let connect = '';
      let proxyAuth: string | undefined;
      const tls = createTlsServer({ key: leaf.keyPem, cert: leaf.certPem }, (socket) => {
        let raw = '';
        socket.on('data', (d) => {
          raw += d.toString('utf8');
          const end = raw.indexOf('\r\n\r\n');
          if (end < 0) return;
          const [first = '', ...headerLines] = raw.slice(0, end).split('\r\n');
          const headers: IncomingHttpHeaders = {};
          for (const l of headerLines) {
            headers[l.slice(0, l.indexOf(':')).toLowerCase()] = l.slice(l.indexOf(':') + 1).trim();
          }
          const body = raw.slice(end + 4);
          if (body.length < Number(headers['content-length'] ?? 0)) return;
          const [method = '', url = ''] = first.split(' ');
          seen.push({ connect, proxyAuth, method, url, headers, body });
          const reply = `reply to ${url}`;
          socket.end(`HTTP/1.1 201 Created\r\nContent-Length: ${reply.length}\r\nConnection: close\r\n\r\n${reply}`);
        });
      });
      const proxy = createHttpServer();
      proxy.on('connect', (req, clientSocket) => {
        connect = req.url ?? '';
        proxyAuth = req.headers['proxy-authorization'];
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        tls.emit('connection', clientSocket);
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      closers.push(() => {
        proxy.close();
        proxy.closeAllConnections();
        tls.close();
      });
      return { port: (proxy.address() as AddressInfo).port, caPath, seen };
    }
    // A loopback TLS server standing in for a public host: its leaf comes from its own CA (the dev hosts' CA), it
    // answers 401 and counts the requests that reach it.
    async function directDouble(): Promise<{ port: number; caPath: string; requests: () => number }> {
      const clock = { now: () => new Date(Date.now() - 60_000) };
      const ca = await createRunCa({ clock, validForMs: 3_600_000 });
      const leaf = await issueLeaf(ca, 'localhost', { clock });
      const caPath = join(dir, 'direct-ca.crt');
      writeFileSync(caPath, ca.certPem);
      let requests = 0;
      const server = createTlsServer({ key: leaf.keyPem, cert: leaf.certPem }, (socket) => {
        socket.once('data', () => {
          requests += 1;
          socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      closers.push(() => server.close());
      return { port: (server.address() as AddressInfo).port, caPath, requests: () => requests };
    }
    const gwCall = (port: number) => [{ name: 'gw', method: 'GET', url: `https://localhost:${port}/` }];
    async function bothDoubles() {
      const proxy = await proxyDouble();
      const direct = await directDouble();
      const env = {
        HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
        BROKER_CA_PATH: proxy.caPath,
        FAKE_DIRECT_CA_PATH: direct.caPath,
      };
      return { proxy, direct, env };
    }
    const callsArg = (calls: unknown): string => `--fake-broker-calls=${b64(JSON.stringify(calls))}`;
    const brokerLines = (): string[] => logLines().filter((l) => l.startsWith('agentdesk: broker-call '));

    it('makes a call from the prompt through the proxy and logs its status and body', async () => {
      const p = await proxyDouble();
      await boot({
        HTTPS_PROXY: `http://127.0.0.1:${p.port}`,
        BROKER_CA_PATH: p.caPath,
        PROMPT: callsArg([
          { name: 'push', method: 'POST', url: 'https://localhost:3443/scm/push', headers: { 'x-a': 'b' }, body: 'hi' },
        ]),
      });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      expect(brokerLines()[0]).toBe(`agentdesk: broker-call push 201 ${b64('reply to /scm/push')}`);
      expect(p.seen).toHaveLength(1);
      expect(p.seen[0]).toMatchObject({ connect: 'localhost:3443', method: 'POST', url: '/scm/push', body: 'hi' });
      expect(p.seen[0]?.headers['x-a']).toBe('b');
    });

    it('sends the proxy credentials from HTTPS_PROXY in the CONNECT as Basic Proxy-Authorization', async () => {
      const p = await proxyDouble();
      await boot({
        HTTPS_PROXY: `http://grant%2Fname:k%3Ay%40z@127.0.0.1:${p.port}`,
        BROKER_CA_PATH: p.caPath,
        PROMPT: callsArg([{ name: 'card', method: 'GET', url: 'https://localhost:3443/board/card' }]),
      });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      expect(p.seen[0]?.proxyAuth).toBe(`Basic ${Buffer.from('grant/name:k:y@z').toString('base64')}`);
    });

    it('goes through the proxy for localhost even when NO_PROXY holds localhost', async () => {
      const p = await proxyDouble();
      await boot({
        HTTPS_PROXY: `http://127.0.0.1:${p.port}`,
        NO_PROXY: 'localhost,127.0.0.1',
        BROKER_CA_PATH: p.caPath,
        PROMPT: callsArg([{ name: 'card', method: 'GET', url: 'https://localhost:3443/board/card' }]),
      });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      expect(p.seen.map((s) => s.connect)).toEqual(['localhost:3443']);
    });

    it('makes a later call read from the broker-calls state file, once', async () => {
      const p = await proxyDouble();
      await boot({ HTTPS_PROXY: `http://127.0.0.1:${p.port}`, BROKER_CA_PATH: p.caPath });
      expect(brokerLines()).toEqual([]);
      writeFileSync(
        join(dir, 'broker-calls'),
        b64(JSON.stringify([{ name: 'later', method: 'GET', url: 'https://localhost:3443/scm/later' }])),
      );
      advance(TICK_MS * 2);
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      advance(TICK_MS * 4);
      expect(brokerLines()[0]).toContain('broker-call later 201');
      expect(p.seen).toHaveLength(1);
    });

    it('sends a listed host through the proxy (BR-1)', async () => {
      const { proxy, direct, env } = await bothDoubles();
      await boot({ ...env, AGENTDESK_BROKER_HOSTS: 'localhost:3443', PROMPT: callsArg(gwCall(3443)) });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      expect(proxy.seen.map((s) => s.connect)).toEqual(['localhost:3443']);
      expect(direct.requests()).toBe(0);
    });

    it("sends a host that is not listed direct, trusting the dev hosts' CA (BR-2)", async () => {
      const { proxy, direct, env } = await bothDoubles();
      await boot({ ...env, AGENTDESK_BROKER_HOSTS: 'localhost:3443', PROMPT: callsArg(gwCall(direct.port)) });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      expect(brokerLines()[0]).toBe('agentdesk: broker-call gw 401 ');
      expect(proxy.seen).toEqual([]);
      expect(direct.requests()).toBe(1);
    });

    it('treats another port of a listed host as direct (BR-2)', async () => {
      const { proxy, direct, env } = await bothDoubles();
      // localhost is listed on 443 only, which must not cover the direct double's port.
      await boot({ ...env, AGENTDESK_BROKER_HOSTS: 'localhost:443', PROMPT: callsArg(gwCall(direct.port)) });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      expect(proxy.seen).toEqual([]);
      expect(direct.requests()).toBe(1);
    });

    it('an empty list sends every call direct (BR-2)', async () => {
      const { proxy, direct, env } = await bothDoubles();
      await boot({ ...env, AGENTDESK_BROKER_HOSTS: '', PROMPT: callsArg(gwCall(direct.port)) });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      expect(brokerLines()[0]).toBe('agentdesk: broker-call gw 401 ');
      expect(proxy.seen).toEqual([]);
      expect(direct.requests()).toBe(1);
    });

    it('dials an unlisted *.e2e.test host on the dev hosts, keeping its Host, when the pod has their port', async () => {
      const { proxy, direct, env } = await bothDoubles();
      const seen: (string | undefined)[] = [];
      const clock = { now: () => new Date() };
      const ca = await createRunCa({ clock, validForMs: 3_600_000 });
      const leaf = await issueLeaf(ca, 'localhost', { clock });
      writeFileSync(join(dir, 'dev-ca.crt'), ca.certPem);
      const hosts = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
        seen.push(req.headers.host);
        res.writeHead(200, { connection: 'close' }).end();
      });
      await new Promise<void>((resolve) => hosts.listen(0, '127.0.0.1', resolve));
      closers.push(() => hosts.close());
      const get = (name: string, extra: { session?: string } = {}) => ({
        name,
        method: 'GET',
        url: `https://${name}.e2e.test/`,
        ...extra,
      });
      await boot({
        ...env,
        FAKE_DIRECT_CA_PATH: join(dir, 'dev-ca.crt'),
        FAKE_DEV_HOSTS_PORT: String((hosts.address() as AddressInfo).port),
        AGENTDESK_BROKER_HOSTS: 'localhost:3443',
        PROMPT: callsArg([get('one'), get('two', { session: 's' })]),
      });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(2));
      expect(brokerLines().sort()).toEqual(['agentdesk: broker-call one 200 ', 'agentdesk: broker-call two 200 ']);
      expect(seen.sort()).toEqual(['one.e2e.test', 'two.e2e.test']);
      expect(proxy.seen).toEqual([]);
      expect(direct.requests()).toBe(0);
    });

    it("a setup test shows each call's result in its setup output (BR-4)", async () => {
      const { direct, env } = await bothDoubles();
      await boot({
        ...env,
        AGENTDESK_BROKER_HOSTS: '',
        RUN_MODE: 'setup_test',
        RUN_PHASE: 'agent',
        SETUP_SCRIPT: '--fake-setup-hold',
      });
      writeFileSync(join(dir, 'broker-calls'), b64(JSON.stringify(gwCall(direct.port))));
      advance(TICK_MS * 2);
      await vi.waitFor(() => expect(read('setup-log').split('\n')).toContain('setup| broker-call gw 401'));
    });

    it('logs a failure status when the call cannot be made, without throwing', async () => {
      await boot({
        HTTPS_PROXY: 'http://127.0.0.1:1',
        PROMPT: callsArg([{ name: 'dead', method: 'GET', url: 'https://localhost:3443/x' }]),
      });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      expect(brokerLines()[0]).toMatch(/^agentdesk: broker-call dead error /);
    });

    describe('a route per phase', () => {
      const call = (name: string, extra: { session?: string } = {}) => ({
        name,
        method: 'GET',
        url: `https://localhost:3443/${name}`,
        ...extra,
      });
      const paths = (seen: SeenRequest[]) => seen.map((r) => r.url);
      const queue = (calls: unknown[]) => writeFileSync(join(dir, 'broker-calls'), b64(JSON.stringify(calls)));
      const release = () => {
        writeFileSync(join(dir, 'release-setup'), '');
        advance(TICK_MS);
      };
      /** A two-container pod: setup's route in FAKE_SETUP_ROUTE, the agent's in the env. */
      async function phases(env: Record<string, string>) {
        const setup = await proxyDouble('setup-ca.crt');
        const agent = await proxyDouble('agent-ca.crt');
        await boot({
          HTTPS_PROXY: `http://127.0.0.1:${agent.port}`,
          BROKER_CA_PATH: agent.caPath,
          FAKE_SETUP_ROUTE: JSON.stringify({
            HTTPS_PROXY: `http://127.0.0.1:${setup.port}`,
            BROKER_CA_PATH: setup.caPath,
          }),
          RUN_PHASE: 'agent',
          ...env,
        });
        return { setup, agent };
      }

      it('prompt calls wait for the agent phase', async () => {
        const { setup, agent } = await phases({
          SETUP_SCRIPT: 'x --fake-setup-hold',
          PROMPT: callsArg([call('prompt')]),
        });
        // A queued call that is answered shows that a prompt call had time to arrive.
        queue([call('queued')]);
        advance(TICK_MS);
        await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
        expect(paths(setup.seen)).toEqual(['/queued']);
        expect(agent.seen).toEqual([]);
        release();
        await vi.waitFor(() => expect(brokerLines()).toHaveLength(2));
        expect(paths(agent.seen)).toEqual(['/prompt']);
        expect(paths(setup.seen)).toEqual(['/queued']);
      });

      it('a resume sends its prompt calls at once', async () => {
        const p = await proxyDouble();
        const volume = join(dir, 'volume');
        mkdirSync(volume);
        writeFileSync(join(volume, 'session-started'), '');
        await boot({
          HTTPS_PROXY: `http://127.0.0.1:${p.port}`,
          BROKER_CA_PATH: p.caPath,
          RUN_MODE: 'resume',
          FAKE_VOLUME_DIR: volume,
          SETUP_SCRIPT: 'x --fake-setup-hold',
          PROMPT: callsArg([call('prompt')]),
        });
        await vi.waitFor(() => expect(paths(p.seen)).toEqual(['/prompt']));
      });

      it("a call queued while setup is held uses Setup's route, a later one the agent's", async () => {
        const { setup, agent } = await phases({ SETUP_SCRIPT: 'x --fake-setup-hold' });
        queue([call('held')]);
        advance(TICK_MS);
        await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
        release();
        queue([call('later')]);
        advance(TICK_MS);
        await vi.waitFor(() => expect(brokerLines()).toHaveLength(2));
        expect(paths(setup.seen)).toEqual(['/held']);
        expect(paths(agent.seen)).toEqual(['/later']);
        expect(read('log')).not.toContain('127.0.0.1');
      });

      it('a named session opened in setup is closed at the switch', async () => {
        const clock = { now: () => new Date(Date.now() - 60_000) };
        const ca = await createRunCa({ clock, validForMs: 3_600_000 });
        const leaf = await issueLeaf(ca, 'localhost', { clock });
        const caPath = join(dir, 'session-ca.crt');
        writeFileSync(caPath, ca.certPem);
        const seen: string[] = [];
        let answerFirst = (): void => {};
        const tls = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
          seen.push(req.url ?? '');
          if (req.url === '/first') answerFirst = () => res.end('late');
          else res.end('ok');
        });
        const proxy = createHttpServer();
        proxy.on('connect', (_req, clientSocket) => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          clientSocket.on('error', () => {});
          tls.emit('connection', clientSocket);
        });
        await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
        closers.push(() => {
          proxy.close();
          proxy.closeAllConnections();
          tls.closeAllConnections();
        });
        await boot({
          FAKE_SETUP_ROUTE: JSON.stringify({
            HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
            BROKER_CA_PATH: caPath,
          }),
          RUN_PHASE: 'agent',
          SETUP_SCRIPT: 'x --fake-setup-hold',
        });
        queue([call('first', { session: 's' }), call('second', { session: 's' })]);
        advance(TICK_MS);
        await vi.waitFor(() => expect(seen).toEqual(['/first']));
        release();
        answerFirst();
        await vi.waitFor(() => expect(brokerLines()).toHaveLength(2));
        expect(brokerLines()[1]).toMatch(/^agentdesk: broker-call second error /);
        expect(seen).toEqual(['/first']);
      });

      it('a failed setup sends no prompt call', async () => {
        const p = await proxyDouble();
        await expect(
          boot({
            HTTPS_PROXY: `http://127.0.0.1:${p.port}`,
            BROKER_CA_PATH: p.caPath,
            RUN_PHASE: 'agent',
            SETUP_SCRIPT: 'x --fake-setup-fail',
            PROMPT: callsArg([call('prompt')]),
          }),
        ).rejects.toMatchObject({ code: 78 });
        vi.useRealTimers();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(brokerLines()).toEqual([]);
        expect(p.seen).toEqual([]);
      });
    });

    it('logs a hash line for each listed credential name, the E2E_ names and no unlisted name', async () => {
      await boot({
        AGENTDESK_CREDENTIAL_ENV: 'GH_TOKEN,TRELLO_KEY',
        GH_TOKEN: 'placeholder-gh',
        TRELLO_KEY: 'placeholder-trello',
        UNLISTED_TOKEN: 'secret-unlisted',
        E2E_A: 'hello',
      });
      expect(logLines()).toContain(`agentdesk: env GH_TOKEN ${hash('placeholder-gh')}`);
      expect(logLines()).toContain(`agentdesk: env TRELLO_KEY ${hash('placeholder-trello')}`);
      expect(logLines()).toContain(`agentdesk: env E2E_A ${hash('hello')}`);
      expect(logLines().filter((l) => l.includes('UNLISTED_TOKEN'))).toEqual([]);
      expect(read('log')).not.toContain('placeholder-gh');
    });

    it('the final scrollback block carries the env hash lines, so it shows', async () => {
      await boot({
        AGENTDESK_CREDENTIAL_ENV: 'GH_TOKEN',
        GH_TOKEN: 'placeholder-gh',
        E2E_A: 'hello',
        PROMPT: 'hi',
      });
      writeFileSync(join(dir, 'kill'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);
      const lines = logLines();
      const block = lines.slice(lines.indexOf('agentdesk: final scrollback begin'), -1);
      expect(block).toContain(`agentdesk: env GH_TOKEN ${hash('placeholder-gh')}`);
      expect(block).toContain(`agentdesk: env E2E_A ${hash('hello')}`);
    });

    describe('--fake-echo-env for credential names', () => {
      const PLACEHOLDER = `agentdesk-placeholder-${'0123456789abcdef'.repeat(2)}`;

      it('echoes a listed credential name whose value is a placeholder', async () => {
        await boot({ AGENTDESK_CREDENTIAL_ENV: 'GH_TOKEN', GH_TOKEN: PLACEHOLDER, PROMPT: '--fake-echo-env=GH_TOKEN' });
        expect(read('log')).toContain(PLACEHOLDER);
        expect(read('pane')).toContain(PLACEHOLDER);
      });

      it('echoes a listed credential name whose value is a prefix and a placeholder', async () => {
        await boot({
          AGENTDESK_CREDENTIAL_ENV: 'FAKE_BOARD_TOKEN',
          FAKE_BOARD_TOKEN: `ghp_${PLACEHOLDER}`,
          PROMPT: '--fake-echo-env=FAKE_BOARD_TOKEN',
        });
        expect(read('log')).toContain(`ghp_${PLACEHOLDER}`);
      });

      it('refuses a listed credential name whose value is not a placeholder', async () => {
        await boot({
          AGENTDESK_CREDENTIAL_ENV: 'GH_TOKEN',
          GH_TOKEN: 'ghp_real-secret-value',
          PROMPT: '--fake-echo-env=GH_TOKEN',
        });
        expect(read('log')).not.toContain('ghp_real-secret-value');
        expect(read('pane')).not.toContain('ghp_real-secret-value');
      });

      it('refuses an unlisted name that is not E2E_, even with a placeholder value', async () => {
        await boot({ UNLISTED_TOKEN: PLACEHOLDER, PROMPT: '--fake-echo-env=UNLISTED_TOKEN' });
        expect(read('log')).not.toContain(PLACEHOLDER);
        expect(read('pane')).not.toContain(PLACEHOLDER);
      });

      it('still echoes an E2E_ name with any value', async () => {
        await boot({ AGENTDESK_CREDENTIAL_ENV: 'GH_TOKEN', E2E_B: 'plain-value', PROMPT: '--fake-echo-env=E2E_B' });
        expect(read('log')).toContain('plain-value');
      });
    });

    it('logs the hash of the workspace token file, never its content', async () => {
      const tokenFile = join(dir, 'token');
      writeFileSync(tokenFile, 'ws-token-value');
      await boot({ AGENTDESK_TOKEN_FILE: tokenFile });
      expect(logLines()).toContain(`agentdesk: file workspace-token ${hash('ws-token-value')}`);
      expect(read('log')).not.toContain('ws-token-value');
    });

    it('never executes the prompt: a command in a call name only reaches the log as data', async () => {
      const marker = join(dir, 'pwned');
      await boot({
        HTTPS_PROXY: 'http://127.0.0.1:1',
        PROMPT: `$(touch ${marker}) ${callsArg([{ name: `n;touch ${marker}`, method: 'GET', url: 'https://localhost:1/' }])}`,
      });
      await vi.waitFor(() => expect(brokerLines()).toHaveLength(1));
      expect(existsSync(marker)).toBe(false);
    });
  });

  describe('launch line', () => {
    it('logs the launch line first, with the address origin', async () => {
      await boot({
        AGENT_MODEL: 'haiku',
        ANTHROPIC_BASE_URL: 'https://gateway.harbor-labs.com/v1/anthropic',
      });
      expect(logLines()[0]).toBe(
        'agentdesk: agent claude model haiku effort default endpoint https://gateway.harbor-labs.com',
      );
    });

    it('ignores a stray AGENTDESK_AGENT_ENDPOINT and shows the agent own address', async () => {
      await boot({
        ANTHROPIC_BASE_URL: 'https://llm.example.com/v1',
        AGENTDESK_AGENT_ENDPOINT: 'https://other.example.com',
      });
      expect(logLines()[0]).toBe(
        'agentdesk: agent claude model default effort default endpoint https://llm.example.com',
      );
    });

    it('shows the effort between the model and the endpoint', async () => {
      await boot({ AGENT_MODEL: 'haiku', AGENT_EFFORT: 'high' });
      expect(logLines()[0]).toBe('agentdesk: agent claude model haiku effort high endpoint default');
    });

    it('sanitises the effort like the model', async () => {
      await boot({ AGENT_EFFORT: 'a\nagentdesk: state running' });
      expect(logLines().filter((l) => l.includes('agentdesk: agent '))).toEqual([
        'agentdesk: agent claude model default effort a?agentdesk:?state?running endpoint default',
      ]);
    });

    it('logs endpoint default without an address', async () => {
      await boot({ AGENT_MODEL: 'haiku' });
      expect(logLines()[0]).toBe('agentdesk: agent claude model haiku effort default endpoint default');
    });

    it('logs endpoint default for an address that does not parse', async () => {
      await boot({ AGENT_MODEL: 'haiku', ANTHROPIC_BASE_URL: 'not a url' });
      expect(logLines()[0]).toBe('agentdesk: agent claude model haiku effort default endpoint default');
    });

    it('logs model default without a model', async () => {
      await boot({});
      expect(logLines()[0]).toBe('agentdesk: agent claude model default effort default endpoint default');
    });

    it.each([
      ['a host and a port', 'https://gw.example.com:8443/p', 'https://gw.example.com:8443'],
      ['a default port, kept as typed', 'https://GW.example.com:443/x', 'https://GW.example.com:443'],
      ['userinfo with a port (never printed)', 'https://u:secret@gw.example.com:8443/p', 'default'],
      ['userinfo before a scheme', 'k:sec@https://h.example.com', 'default'],
      ['an odd scheme', '1ttp://h.example.com', 'default'],
      ['a scheme with odd characters', 'ht tp://h.example.com', 'default'],
      ['a slash inside the userinfo', 'https://u:pa/ss@h.example.com', 'default'],
      ['an empty host', 'https:///p', 'default'],
      ['@ in the path', 'https://h.example.com/a@b', 'https://h.example.com'],
      ['@ in the query', 'https://h.example.com?x@y', 'https://h.example.com'],
      ['@ in the fragment', 'https://h.example.com#x@y', 'https://h.example.com'],
      ['IPv6 brackets with a port', 'https://[::1]:8443/x', 'https://[::1]:8443'],
      ['uppercase scheme and host', 'HTTPS://Gw.Example.com/p', 'HTTPS://Gw.Example.com'],
      ['no ://', 'gw.example.com/v1', 'default'],
      ['an underscore in the host', 'https://gw_1.example.com/p', 'https://gw_1.example.com'],
    ])('prints the address like the runner does: %s', async (_n, url, endpoint) => {
      await boot({ ANTHROPIC_BASE_URL: url });
      expect(logLines()[0]).toBe(`agentdesk: agent claude model default effort default endpoint ${endpoint}`);
    });

    it('replaces control characters in the model with ?, so it cannot forge a marker line', async () => {
      await boot({ AGENT_MODEL: 'a\rb\nagentdesk: state running\x1b[31mx' });
      expect(logLines().filter((l) => l.includes('agentdesk: agent '))).toEqual([
        'agentdesk: agent claude model a?b?agentdesk:?state?running?[31mx effort default endpoint default',
      ]);
      expect(stateLines()).not.toContain('agentdesk: state running');
    });

    it('replaces C1 control characters and other characters outside the model id alphabet', async () => {
      await boot({ AGENT_MODEL: 'a\u009bb c d' });
      expect(logLines()[0]).toMatch(/^agentdesk: agent claude model a\?+b\?+c\?d effort default endpoint default$/);
    });

    it('never prints credentials from the address or the API key', async () => {
      await boot({
        ANTHROPIC_BASE_URL: 'https://u:secret@gw.example.com:8443/p?k=secret',
        ANTHROPIC_API_KEY: 'sk-ant-xyz',
      });
      const line = logLines()[0];
      expect(line).toBe('agentdesk: agent claude model default effort default endpoint default');
      expect(read('log')).not.toContain('secret');
      expect(read('log')).not.toContain('sk-ant-xyz');
    });

    it('prints a model with $() neutralised, never evaluated', async () => {
      await boot({ AGENT_MODEL: '$(touch pwned) y' });
      expect(logLines()[0]).toBe('agentdesk: agent claude model ??touch?pwned??y effort default endpoint default');
    });

    it.each(['sonnet[1m]', 'vendor/model', 'arn:aws:bedrock:us-east-1:1:model/x.y_z+1@2-3'])(
      'prints the model id %s unchanged',
      async (model) => {
        await boot({ AGENT_MODEL: model });
        expect(logLines()[0]).toBe(`agentdesk: agent claude model ${model} effort default endpoint default`);
      },
    );

    describe('per agent kind', () => {
      const inline = (baseURL: string): string =>
        JSON.stringify({ provider: { agentdesk: { options: { baseURL }, env: ['AGENTDESK_LLM_API_KEY'] } } });

      it.each([
        ['claude', 'haiku'],
        ['codex', 'gpt-6-sol'],
        ['opencode', 'opencode/big-pickle'],
        ['gemini-cli', 'gemini-2.5-pro'],
        ['github-copilot-cli', 'gpt-6.2-sol'],
      ])('prints the launch line for %s', async (kind, model) => {
        await boot({ AGENT: kind, AGENT_MODEL: model });
        expect(logLines()[0]).toBe(`agentdesk: agent ${kind} model ${model} effort default endpoint default`);
      });

      it('codex ignores an Anthropic address: it has no address field', async () => {
        await boot({ AGENT: 'codex', ANTHROPIC_BASE_URL: 'https://gw.example.com/v1' });
        expect(logLines()[0]).toBe('agentdesk: agent codex model default effort default endpoint default');
      });

      it('github-copilot-cli with an own provider prints its origin and never the key', async () => {
        await boot({
          AGENT: 'github-copilot-cli',
          AGENTDESK_COPILOT_BASE_URL: 'https://llm.example.com:8443/v1/path?x=1',
          COPILOT_PROVIDER_API_KEY: 'sk-canary-copilot-provider-key',
        });
        expect(logLines()[0]).toBe(
          'agentdesk: agent github-copilot-cli model default effort default endpoint https://llm.example.com:8443',
        );
        expect(read('log')).not.toContain('sk-canary-copilot-provider-key');
      });

      it('opencode with an own endpoint prints its origin and never the key', async () => {
        await boot({
          AGENT: 'opencode',
          AGENT_MODEL: 'agentdesk/m1',
          OPENCODE_CONFIG_CONTENT: inline('https://llm.example.com:8443/v1/path?x=1'),
          AGENTDESK_LLM_API_KEY: 'sk-canary-own-endpoint-key',
        });
        expect(logLines()[0]).toBe(
          'agentdesk: agent opencode model m1 effort default endpoint https://llm.example.com:8443',
        );
        expect(read('log')).not.toContain('sk-canary-own-endpoint-key');
      });

      it.each([
        ['no inline config', ''],
        ['a config that is not JSON', 'not json'],
        ['a config without the provider', '{"provider":{}}'],
        ['an address with userinfo', inline('https://u:p@llm.example.com/v1')],
      ])('opencode prints endpoint default for %s', async (_n, cfg) => {
        await boot({ AGENT: 'opencode', OPENCODE_CONFIG_CONTENT: cfg });
        expect(logLines()[0]).toBe('agentdesk: agent opencode model default effort default endpoint default');
      });

      it.each(['antigravity', 'nope', '$(id)'])('an unknown AGENT value is refused: %s', async (bad) => {
        await expect(boot({ AGENT: bad })).rejects.toMatchObject({ code: 2 });
        expect(logLines().filter((l) => l.startsWith('agentdesk: agent '))).toEqual([]);
        expect(read('log')).toContain('agentdesk: unsupported agent');
        expect(read('log')).not.toContain(bad);
      });
    });

    it('prints no launch line in setup_test mode, where no agent starts', async () => {
      await boot({ RUN_MODE: 'setup_test', AGENT_MODEL: 'opus' });
      expect(logLines().filter((l) => l.startsWith('agentdesk: agent '))).toEqual([]);
    });

    it('a resumed pod logs the launch line first too', async () => {
      const vol = join(dir, 'vol');
      mkdirSync(vol);
      writeFileSync(join(vol, 'session-started'), 'x');
      await boot({
        RUN_MODE: 'resume',
        FAKE_VOLUME_DIR: vol,
        AGENT_MODEL: 'opus',
        ANTHROPIC_BASE_URL: 'https://gateway.harbor-labs.com/v1/anthropic',
      });
      expect(logLines()[0]).toBe(
        'agentdesk: agent claude model opus effort default endpoint https://gateway.harbor-labs.com',
      );
    });
  });

  describe('start-up', () => {
    it('logs checkout, plugins, a skipped setup and the session start, then the first turn working', async () => {
      await boot({ PROMPT: 'do the thing' });
      expect(logLines()).toEqual([
        'agentdesk: agent claude model default effort default endpoint default',
        `agentdesk: checkout ${'0'.repeat(40)}`,
        'agentdesk: plugins begin',
        'agentdesk: plugins end',
        'agentdesk: setup skipped (no script)',
        'agentdesk: session started',
        'agentdesk: state working',
      ]);
      expect(read('started')).not.toBe('');
      expect(read('pane')).toContain('Fake Claude Code');
      expect(read('pane')).toContain('do the thing');
    });

    it('writes a multi-line prompt to the pane with terminal line breaks', async () => {
      await boot({ PROMPT: 'line one\nline two' });
      expect(read('pane')).toContain('line one\r\nline two\r\n');
    });

    it('logs setup passed for a script', async () => {
      await boot({ SETUP_SCRIPT: 'npm ci' });
      expect(logLines()).toEqual(expect.arrayContaining(['agentdesk: setup begin', 'agentdesk: setup passed']));
    });

    it('logs the plugins the script asks for between plugins begin and end', async () => {
      await boot({
        RUN_MODE: 'setup_test',
        SETUP_SCRIPT:
          '# --fake-plugin-installed=superpowers@claude-plugins-official\n# --fake-plugin-failed=acme-lint@acme-tools',
      });
      const lines = logLines();
      expect(lines.slice(lines.indexOf('agentdesk: plugins begin'), lines.indexOf('agentdesk: plugins end'))).toEqual([
        'agentdesk: plugins begin',
        'agentdesk: plugin installed superpowers@claude-plugins-official',
        'agentdesk: plugin failed acme-lint@acme-tools',
      ]);
    });

    it('exits 78 before the session when the setup script fails in a real run', async () => {
      await expect(boot({ SETUP_SCRIPT: 'x --fake-setup-fail' })).rejects.toMatchObject({ code: 78 });
      expect(read('exit')).toBe('78');
      expect(logLines()).toContain('agentdesk: setup failed exit=1');
      expect(logLines()).not.toContain('agentdesk: session started');
    });

    it('starts a setup-test session after a failed setup, with a shell pane and no turn markers', async () => {
      await boot({ RUN_MODE: 'setup_test', SETUP_SCRIPT: 'x --fake-setup-fail' });
      expect(logLines()).toEqual(
        expect.arrayContaining(['agentdesk: setup failed exit=1', 'agentdesk: session started']),
      );
      expect(read('pane')).toBe('$ ');
      advance(TURN_MS * 5);
      expect(stateLines()).toEqual([]);
    });

    it('holds the setup result of a setup test until release-setup', async () => {
      await boot({ RUN_MODE: 'setup_test', SETUP_SCRIPT: 'x --fake-setup-hold' });
      advance(TICK_MS * 4);
      expect(logLines()).toContain('agentdesk: setup begin');
      expect(logLines()).not.toContain('agentdesk: setup passed');
      expect(logLines()).not.toContain('agentdesk: session started');
      writeFileSync(join(dir, 'release-setup'), '');
      advance(TICK_MS);
      expect(logLines()).toEqual(expect.arrayContaining(['agentdesk: setup passed', 'agentdesk: session started']));
    });

    it('with --fake-pending never starts, and ends when killed', async () => {
      await boot({ PROMPT: '--fake-pending' });
      expect(existsSync(join(dir, 'started'))).toBe(false);
      expect(logLines()).toEqual([]);
      advance(TICK_MS * 4); // alive
      writeFileSync(join(dir, 'kill'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);
    });

    it('with --fake-pending ends after the max lifetime', async () => {
      await boot({ PROMPT: '--fake-pending', FAKE_MAX_LIFE_MS: '500' });
      expect(exitCodeOf(() => advance(1000))).toBe(0);
    });
  });

  describe('resume', () => {
    let volume: string;
    beforeEach(() => {
      volume = mkdtempSync(join(tmpdir(), 'fake-pod-volume-'));
    });
    afterEach(() => rmSync(volume, { recursive: true, force: true }));
    const readVolume = (name: string): string =>
      existsSync(join(volume, name)) ? readFileSync(join(volume, name), 'utf8') : '';

    it('a fresh start on a volume saves the session marker and keeps a copy of the conversation', async () => {
      await boot({ PROMPT: 'first question', FAKE_VOLUME_DIR: volume });
      expect(readVolume('session-started')).not.toBe('');
      expect(readVolume('pane')).toBe(read('pane'));
      expect(readVolume('pane')).toContain('first question');
    });

    it('exits 79 with no saved session', async () => {
      await expect(boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume })).rejects.toMatchObject({ code: 79 });
      expect(read('exit')).toBe('79');
      expect(logLines()).toEqual([
        'agentdesk: agent claude model default effort default endpoint default',
        'agentdesk: resume failed (no saved session)',
      ]);
    });

    it('exits 79 when the pod has no volume at all', async () => {
      await expect(boot({ RUN_MODE: 'resume' })).rejects.toMatchObject({ code: 79 });
    });

    describe('RESUME_NOTE', () => {
      const saveSession = async (prompt = 'first question'): Promise<string> => {
        await boot({ PROMPT: prompt, FAKE_VOLUME_DIR: volume });
        advance(TURN_MS);
        const saved = readVolume('pane');
        writeFileSync(join(dir, 'kill'), '');
        expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir);
        vi.clearAllTimers();
        return saved;
      };

      it('a resume with a note ends the pane with the note after the replayed content', async () => {
        const saved = await saveSession();
        await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume, RESUME_NOTE: 'Agent Desk: note 1' });
        expect(read('pane')).toBe(`${saved}Agent Desk: note 1\r\n`);
      });

      it('a resume without a note leaves the pane equal to the saved pane', async () => {
        const saved = await saveSession();
        await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume });
        expect(read('pane')).toBe(saved);
      });

      it('a resume with a ticket answer runs a turn (working, then waiting again); another note runs none', async () => {
        const answer = 'Agent Desk: octo answered on the ticket:\nUse Postgres';
        await saveSession();
        await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume, RESUME_NOTE: answer });
        const before = read('log');
        advance(TURN_MS);
        const lines = read('log').slice(before.length);
        expect(lines).toContain('agentdesk: state needs_input declared');

        await saveSession();
        await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume, RESUME_NOTE: 'Agent Desk: note 1' });
        advance(TURN_MS);
        expect(read('log')).not.toContain('agentdesk: state needs_input declared');
      });

      it('a resume with RUN_CONTINUE=1 starts a turn without input', async () => {
        await saveSession();
        await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume, RUN_CONTINUE: '1' });
        const before = read('log');
        advance(TURN_MS);
        expect(read('log').slice(before.length)).toContain('agentdesk: state needs_input declared');
      });

      it("a resume with RUN_CONTINUE=1 writes the runner's continue prompt from commands.sh to the pane", async () => {
        const saved = await saveSession();
        const runner = join(dir, 'runner');
        mkdirSync(runner);
        writeFileSync(
          join(runner, 'commands.sh'),
          `AGENT_RESUME_CMD='exec agent --continue \${RUN_CONTINUE:+"Agent Desk: carry on. /tmp is gone."}'\n`,
        );
        await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume, RUN_CONTINUE: '1', FAKE_AGENT_RUNNER_DIR: runner });
        expect(read('pane')).toBe(`${saved}Agent Desk: carry on. /tmp is gone.\r\n`);
      });

      it('writes the continue prompt when commands.sh passes it behind the -i flag, as Gemini does', async () => {
        const saved = await saveSession();
        const runner = join(dir, 'runner');
        mkdirSync(runner);
        writeFileSync(
          join(runner, 'commands.sh'),
          `AGENT_RESUME_CMD='exec agent --resume x \${RUN_CONTINUE:+-i "Agent Desk: carry on with Gemini."}'\n`,
        );
        await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume, RUN_CONTINUE: '1', FAKE_AGENT_RUNNER_DIR: runner });
        expect(read('pane')).toBe(`${saved}Agent Desk: carry on with Gemini.\r\n`);
      });

      it('a ticket-reply resume of a --fake-long-turn run keeps its turn open, with no prompt', async () => {
        await saveSession('--fake-long-turn');
        const answer = 'Agent Desk: octo answered on the ticket:\nUse Postgres';
        await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume, RESUME_NOTE: answer });
        advance(TURN_MS * 5);
        expect(stateLines()).toEqual(['agentdesk: state working']);
      });

      it('a requeued resume of a --fake-long-turn run ends its turn by itself', async () => {
        await saveSession('--fake-long-turn');
        await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume, RUN_CONTINUE: '1' });
        advance(TURN_MS);
        expect(stateLines()).toEqual(['agentdesk: state working', NEEDS_INPUT]);
      });

      it('a resume with no saved session writes no note', async () => {
        await expect(
          boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume, RESUME_NOTE: 'Agent Desk: note 1' }),
        ).rejects.toMatchObject({ code: 79 });
        expect(read('pane')).toBe('');
      });
    });

    it('resumes the saved conversation: no checkout, no turn, typed input starts one', async () => {
      await boot({ PROMPT: 'first question', FAKE_VOLUME_DIR: volume });
      advance(TURN_MS);
      writeFileSync(join(dir, 'kill'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);

      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir); // a new pod, a new state dir; only the volume carries over
      // The first pod is gone: its input timer must not stand in for the resumed pod's (it watches the same path here).
      vi.clearAllTimers();
      await boot({ RUN_MODE: 'resume', FAKE_VOLUME_DIR: volume });
      expect(logLines()).toEqual([
        'agentdesk: agent claude model default effort default endpoint default',
        'agentdesk: session resumed',
        'agentdesk: session started',
      ]);
      expect(read('pane')).toContain('first question');
      advance(TURN_MS * 3);
      expect(stateLines()).toEqual([]);

      appendFileSync(join(dir, 'input'), 'and now\r');
      advance(TICK_MS);
      expect(read('pane')).toContain('and now');
      expect(stateLines()).toEqual(['agentdesk: state working']);
      advance(TURN_MS);
      expect(stateLines()).toEqual(['agentdesk: state working', NEEDS_INPUT]);
    });
  });

  describe('turns', () => {
    it('ends the first turn with needs_input after FAKE_TURN_MS', async () => {
      await boot();
      advance(TURN_MS - 1);
      expect(stateLines()).toEqual(['agentdesk: state working']);
      advance(1);
      expect(stateLines()).toEqual(['agentdesk: state working', NEEDS_INPUT]);
    });

    it('--fake-long-turn keeps the turn open until a release-turn file exists', async () => {
      await boot({ PROMPT: '--fake-long-turn' });
      advance(TURN_MS * 5);
      expect(stateLines()).toEqual(['agentdesk: state working']);
      writeFileSync(join(dir, 'release-turn'), '');
      advance(TICK_MS);
      expect(stateLines()).toEqual(['agentdesk: state working', NEEDS_INPUT]);
    });

    it('ends with done declared when the prompt asks for --fake-done', async () => {
      await boot({ PROMPT: '--fake-done' });
      advance(TURN_MS);
      expect(stateLines()).toEqual(['agentdesk: state working', DONE]);
    });

    it('waits on background tasks first with --fake-background', async () => {
      await boot({ PROMPT: '--fake-background' });
      expect(stateLines()).toEqual(['agentdesk: state working', 'agentdesk: state waiting background']);
      advance(TURN_MS);
      expect(stateLines()).toEqual([
        'agentdesk: state working',
        'agentdesk: state waiting background',
        'agentdesk: state working',
      ]);
      advance(TURN_MS);
      expect(stateLines().at(-1)).toBe(NEEDS_INPUT);
    });

    it('exits 3 with the scrollback after the first turn with --fake-fail', async () => {
      await boot({ PROMPT: '--fake-fail' });
      expect(exitCodeOf(() => advance(TURN_MS))).toBe(3);
      expect(read('exit')).toBe('3');
      const lines = logLines();
      expect(lines).toContain(NEEDS_INPUT);
      expect(lines.indexOf('agentdesk: final scrollback begin')).toBeGreaterThan(lines.indexOf(NEEDS_INPUT));
      // The runner's end line follows the scrollback: a crashed agent, not a lost pod.
      expect(lines.slice(-2)).toEqual([
        'agentdesk: final scrollback end',
        'agentdesk: session ended reason=agent_exit code=3',
      ]);
    });
  });

  describe('typed input', () => {
    it('echoes a typed line to the pane and runs another turn', async () => {
      await boot();
      advance(TURN_MS); // first turn over
      appendFileSync(join(dir, 'input'), 'hello\r');
      advance(TICK_MS);
      expect(read('pane')).toContain('hello\r\n');
      expect(stateLines()).toEqual(['agentdesk: state working', NEEDS_INPUT, 'agentdesk: state working']);
      advance(TURN_MS);
      expect(stateLines().at(-1)).toBe(NEEDS_INPUT);
    });

    it('queues a line typed during a turn and runs it right after', async () => {
      await boot();
      appendFileSync(join(dir, 'input'), 'one\rtwo\r');
      advance(TICK_MS);
      expect(stateLines()).toEqual(['agentdesk: state working']); // both queued behind the running turn
      advance(TURN_MS);
      expect(stateLines()).toEqual(['agentdesk: state working', NEEDS_INPUT, 'agentdesk: state working']);
      advance(TURN_MS);
      expect(stateLines()).toEqual([
        'agentdesk: state working',
        NEEDS_INPUT,
        'agentdesk: state working',
        NEEDS_INPUT,
        'agentdesk: state working',
      ]);
      advance(TURN_MS);
      expect(stateLines().filter((l) => l === NEEDS_INPUT)).toHaveLength(3);
      advance(TURN_MS * 3);
      expect(stateLines().filter((l) => l === NEEDS_INPUT)).toHaveLength(3); // nothing left queued
    });

    it('keeps a partial line until its carriage return arrives, and decodes split multi-byte characters', async () => {
      await boot();
      advance(TURN_MS);
      const bytes = Buffer.from('héllo', 'utf8');
      appendFileSync(join(dir, 'input'), bytes.subarray(0, 2)); // splits the two-byte é
      advance(TICK_MS);
      expect(read('pane')).not.toContain('h');
      appendFileSync(join(dir, 'input'), Buffer.concat([bytes.subarray(2), Buffer.from('\r')]));
      advance(TICK_MS);
      expect(read('pane')).toContain('héllo\r\n');
    });

    it('drops newlines inside a line', async () => {
      await boot();
      appendFileSync(join(dir, 'input'), 'a\nb\r');
      advance(TICK_MS);
      expect(read('pane')).toContain('ab\r\n');
    });

    it('does nothing when the input file has not grown', async () => {
      await boot();
      appendFileSync(join(dir, 'input'), 'x\r');
      advance(TICK_MS);
      const pane = read('pane');
      advance(TICK_MS * 3);
      expect(read('pane')).toBe(pane);
    });

    it('echoes at a shell prompt and starts no turn in a setup-test session', async () => {
      await boot({ RUN_MODE: 'setup_test' });
      appendFileSync(join(dir, 'input'), 'ls\r');
      advance(TICK_MS);
      expect(read('pane')).toBe('$ ls\r\n$ ');
      advance(TURN_MS * 3);
      expect(stateLines()).toEqual([]);
    });
  });

  describe('shutdown', () => {
    it('logs the scrollback and exits 0 on kill', async () => {
      await boot({ PROMPT: 'hi' });
      writeFileSync(join(dir, 'kill'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);
      expect(read('exit')).toBe('0');
      const lines = logLines();
      const begin = lines.indexOf('agentdesk: final scrollback begin');
      expect(begin).toBeGreaterThan(0);
      expect(lines.slice(begin, -1)).toEqual(
        expect.arrayContaining([
          'agentdesk: final scrollback begin',
          expect.stringContaining('Fake Claude Code'),
          '> hi',
        ]),
      );
      expect(lines.at(-1)).toBe('agentdesk: final scrollback end');
    });

    it('a stop marker logs the scrollback, then the runner end line reason=stop_request code=0, and exits 0', async () => {
      await boot({ PROMPT: 'hi' });
      writeFileSync(join(dir, 'stop'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);
      expect(read('exit')).toBe('0');
      const lines = logLines();
      expect(lines.at(-1)).toBe('agentdesk: session ended reason=stop_request code=0');
      expect(lines.at(-2)).toBe('agentdesk: final scrollback end');
      expect(lines).toContain('> hi');
    });

    it('exits 0 after the max lifetime', async () => {
      await boot({ FAKE_MAX_LIFE_MS: '500' });
      expect(exitCodeOf(() => advance(1000))).toBe(0);
      expect(read('exit')).toBe('0');
    });

    it('survives a kill that arrives with no pane written', async () => {
      await boot({ RUN_MODE: 'setup_test' });
      rmSync(join(dir, 'pane'));
      writeFileSync(join(dir, 'kill'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);
      expect(logLines().slice(-2)).toEqual(['agentdesk: final scrollback begin', 'agentdesk: final scrollback end']);
    });
  });
  describe('activity flags', () => {
    type Wire = ReturnType<typeof ActivityWireLine.parse>;
    type Op = Wire['ops'][number];
    const wiresOf = (): Wire[] =>
      logLines()
        .filter((l) => l.startsWith('agentdesk: activity '))
        .map((l) =>
          ActivityWireLine.parse(
            JSON.parse(Buffer.from(l.slice('agentdesk: activity '.length), 'base64').toString('utf8')),
          ),
        );
    const ops = (): Op[] => wiresOf().flatMap((w) => w.ops);
    // The last op written for an item is its state.
    const last = (id: string): Op | undefined =>
      ops()
        .filter((o) => o.id === id)
        .at(-1);
    const openIds = (): string[] => [...new Set(ops().map((o) => o.id))].filter((id) => last(id)?.status === 'running');
    const run = async (flag: string): Promise<void> => boot({ PROMPT: `work ${flag}` });

    it('--fake-activity emits parseable lines with every capability reported and rising seq', async () => {
      await run('--fake-activity');
      const [first] = wiresOf();
      expect(first?.caps).toEqual({ tasks: 'reported', subagents: 'reported', background: 'reported' });
      const seqs = ops().map((o) => o.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
    });

    it('--fake-activity runs one task, three subagents and a background job, two subagents end mid-turn', async () => {
      await run('--fake-activity');
      expect(ops().filter((o) => o.kind === 'task' && o.status === 'running')).toHaveLength(1);
      expect(ops().filter((o) => o.kind === 'subagent')).toHaveLength(3);
      expect(ops().filter((o) => o.kind === 'background' && o.status === 'running')).toHaveLength(1);
      advance(TURN_MS / 2);
      const subs = [
        ...new Set(
          ops()
            .filter((o) => o.kind === 'subagent')
            .map((o) => o.id),
        ),
      ];
      expect(subs.map((id) => last(id)?.status).sort()).toEqual(['completed', 'completed', 'running']);
    });

    it('--fake-activity reports the background job as observed, like the real mappers', async () => {
      await run('--fake-activity');
      expect(ops().find((o) => o.kind === 'background')?.source).toBe('observed');
    });

    it('--fake-activity closes every item before the turn-end state line', async () => {
      await run('--fake-activity');
      advance(TURN_MS);
      expect(openIds()).toEqual([]);
      const lines = logLines();
      const lastActivity = lines
        .map((l, i) => (l.startsWith('agentdesk: activity ') ? i : -1))
        .reduce((a, b) => Math.max(a, b));
      expect(lastActivity).toBeLessThan(lines.indexOf(NEEDS_INPUT));
    });

    it('--fake-activity-background keeps a helper running past the turn end and never closes it', async () => {
      await run('--fake-activity-background');
      advance(TURN_MS);
      // ADR-0108: the turn ends with a helper still working, so the run stays running (waiting maps to running).
      expect(logLines().at(-1)).toBe('agentdesk: state waiting background');
      expect(logLines()).not.toContain(NEEDS_INPUT);
      expect(last('fake-helper')).toMatchObject({ kind: 'subagent', text: 'ABC', status: 'running' });
      expect(ops().some((o) => o.id === 'fake-helper' && o.status !== 'running')).toBe(false);
      expect(
        ops()
          .filter((o) => o.kind === 'task')
          .at(-1)?.status,
      ).toBe('completed');
    });

    it('--fake-activity-no-subagents reports the capability but starts no subagent', async () => {
      await run('--fake-activity-no-subagents');
      expect(wiresOf()[0]?.caps?.subagents).toBe('reported');
      expect(ops().filter((o) => o.kind === 'subagent')).toEqual([]);
      expect(ops().filter((o) => o.kind === 'task').length).toBeGreaterThan(0);
    });

    it('--fake-question ends the turn on a question with no helper running', async () => {
      await run('--fake-question');
      advance(TURN_MS);
      expect(logLines()).toContain(NEEDS_INPUT);
      expect(openIds()).toEqual([]);
    });

    it('--fake-question-helper ends the turn on a question while a helper still runs', async () => {
      await run('--fake-question-helper');
      advance(TURN_MS);
      expect(logLines()).toContain(NEEDS_INPUT);
      expect(last('fake-helper')?.status).toBe('running');
    });

    it('no activity flag writes no activity line', async () => {
      await boot({ PROMPT: 'plain' });
      advance(TURN_MS);
      expect(wiresOf()).toEqual([]);
    });

    it('a resumed pod writes no activity line of its own', async () => {
      const env = { PROMPT: 'work --fake-activity', FAKE_VOLUME_DIR: join(dir, 'vol') };
      await boot(env);
      advance(TURN_MS);
      const before = wiresOf().length;
      vi.clearAllTimers();
      await boot({ ...env, RUN_MODE: 'resume' });
      advance(TURN_MS);
      expect(wiresOf()).toHaveLength(before);
    });
  });

  describe('transcript through the real adapter', () => {
    const RUNNER_DIR = fileURLToPath(new URL('../../../../plugins/claude-agent/runner', import.meta.url));
    const PROMPT = 'Write the report';
    const vol = (): string => join(dir, 'vol');
    const tEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
      FAKE_VOLUME_DIR: vol(),
      FAKE_AGENT_RUNNER_DIR: RUNNER_DIR,
      PROMPT,
      ...extra,
    });
    type Wire = {
      id: string;
      kind: string;
      text: string;
      tool?: string;
      truncated?: boolean;
      call?: string;
      parent?: string;
      failed?: boolean;
      moreLines?: number;
    };
    const decode = (l: string): Wire =>
      JSON.parse(Buffer.from(l.slice('agentdesk: transcript '.length), 'base64').toString('utf8')) as Wire;
    const wires = (): Wire[] =>
      logLines()
        .filter((l) => l.startsWith('agentdesk: transcript '))
        .map(decode);
    const pair = (w: Wire): [string, string] => [w.kind, w.text];
    const sessionFile = (): string => {
      const proj = join(vol(), 'home', '.claude', 'projects');
      const sub = readdirSync(proj)[0] ?? '';
      const f = readdirSync(join(proj, sub)).find((n) => n.endsWith('.jsonl')) ?? '';
      return join(proj, sub, f);
    };

    it('a fresh run sends the prompt and the first reply as transcript lines', async () => {
      await boot(tEnv());
      advance(TURN_MS);
      expect(wires().map(pair)).toEqual([
        ['user', PROMPT],
        ['agent', 'Fake agent reply 1'],
      ]);
    });

    it('a resumed pod continues the same session file and sends only new entries', async () => {
      await boot(tEnv());
      advance(TURN_MS);
      const before = wires().length;
      const file = sessionFile();
      vi.clearAllTimers(); // the first pod is gone
      await boot(tEnv({ RUN_MODE: 'resume' }));
      expect(wires()).toHaveLength(before);
      appendFileSync(join(dir, 'input'), 'again\r');
      advance(TICK_MS);
      advance(TURN_MS);
      expect(sessionFile()).toBe(file);
      expect(wires().slice(before).map(pair)).toEqual([
        ['user', 'again'],
        ['agent', 'Fake agent reply 2'],
      ]);
    });

    it('stop runs the end flush before the scrollback', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-unflushed` }));
      advance(TURN_MS);
      appendFileSync(join(dir, 'input'), 'again\r');
      advance(TICK_MS);
      expect(wires().map((w) => w.text)).not.toContain('UNFLUSHED-MARKER');
      writeFileSync(join(dir, 'stop'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);
      const lines = logLines();
      expect(wires().map((w) => w.text)).toContain('UNFLUSHED-MARKER');
      const lastWire = lines
        .map((l, i) => (l.startsWith('agentdesk: transcript ') ? i : -1))
        .reduce((a, b) => Math.max(a, b));
      expect(lastWire).toBeLessThan(lines.indexOf('agentdesk: final scrollback begin'));
    });

    it('no runner dir sends nothing: there is no default path into the image', async () => {
      await boot(tEnv({ FAKE_AGENT_RUNNER_DIR: '' }));
      advance(TURN_MS);
      expect(wires()).toEqual([]);
      expect(existsSync(join(vol(), 'home'))).toBe(false);
    });

    it('no adapter file, an empty variable or --fake-no-transcript sends nothing', async () => {
      await boot(tEnv({ FAKE_TRANSCRIPT_ADAPTER: join(dir, 'missing.mjs') }));
      advance(TURN_MS);
      expect(wires()).toEqual([]);
      expect(existsSync(join(vol(), 'home'))).toBe(false);
      rmSync(vol(), { recursive: true, force: true });
      rmSync(join(dir, 'log'), { force: true });
      await boot(tEnv({ FAKE_TRANSCRIPT_ADAPTER: '' }));
      advance(TURN_MS);
      expect(wires()).toEqual([]);
      expect(existsSync(join(vol(), 'home'))).toBe(false);
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-no-transcript` }));
      advance(TURN_MS);
      expect(wires()).toEqual([]);
    });

    it('--fake-thinking keeps the thinking block out of the transcript', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-thinking` }));
      advance(TURN_MS);
      expect(readFileSync(sessionFile(), 'utf8')).toContain('THINKING-MARKER');
      expect(JSON.stringify(wires())).not.toContain('THINKING-MARKER');
      expect(wires().map((w) => w.text)).toContain('Fake agent reply 1');
    });

    it('--fake-tools sends tool steps with their summaries and the start of what each gave back', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-tools` }));
      advance(TURN_MS);
      const tools = wires().filter((w) => w.kind === 'tool');
      expect(tools.map((w) => w.tool)).toEqual(['Bash', 'Update', 'Write', 'Read', 'Search', 'Search', 'Bash']);
      expect(tools[0]?.text).toBe('dotnet test');
      expect(tools.slice(4, 6).map((w) => w.text.length)).toEqual([200, 200]);
      const results = wires().filter((w) => w.kind === 'result');
      expect(results.map((w) => w.call)).toEqual([
        'toolu_bash',
        'toolu_edit',
        'toolu_write',
        'toolu_read',
        'toolu_failed',
      ]);
      expect(results[0]?.text).toMatch(/^OUTPUT-MARKER\noutput line 1\n/);
      expect(results[0]?.moreLines).toBeGreaterThan(600);
      expect(results.at(-1)).toMatchObject({ failed: true, text: 'Error: Exit code 2\nno such folder' });
      // What was read is counted, never sent.
      expect(readFileSync(sessionFile(), 'utf8')).toContain('READ-MARKER');
      expect(JSON.stringify(wires())).not.toContain('READ-MARKER');
    });

    it('--fake-subagent sends the subagent thread under its call and a notice that it finished', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-subagent` }));
      advance(TURN_MS);
      const child = wires().filter((w) => w.parent === 'toolu_agent');
      expect(child.map((w) => w.text)).toEqual([
        'SUBAGENT-TASK',
        'Searching.',
        'grep -rn total src',
        'src/a.cs:3',
        'SUBAGENT-ANSWER',
      ]);
      const main = wires().filter((w) => w.parent === undefined);
      expect(main.map(pair)).toContainEqual(['notice', '● Agent "Find callers" finished']);
      expect(main.find((w) => w.kind === 'tool')).toMatchObject({ tool: 'Agent', call: 'toolu_agent' });
    });

    it('--fake-long-replies sends an 8,000-byte reply whole and cuts the 8,001-byte one', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-long-replies` }));
      advance(TURN_MS);
      const long = wires().filter((w) => w.kind === 'agent' && w.text.length >= 7999);
      expect(long.map((w) => [Buffer.byteLength(w.text), w.truncated === true])).toEqual([
        [8000, false],
        [8000, true],
      ]);
    });

    it('--fake-api-error sends the error as a notice and ends like --fake-fail', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-api-error` }));
      expect(exitCodeOf(() => advance(TURN_MS))).toBe(3);
      expect(wires().map(pair)).toContainEqual(['notice', 'API Error: 401 invalid credential']);
      expect(logLines().at(-1)).toBe('agentdesk: session ended reason=agent_exit code=3');
    });

    it('--fake-transcript-bulk=<n> sends exactly n entries in one flush at the first turn end', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-transcript-bulk=25` }));
      expect(wires()).toEqual([]);
      advance(TURN_MS);
      const all = wires();
      expect(all).toHaveLength(25);
      expect(all[0]?.text).toContain(PROMPT);
      expect(all[24]?.text).toBe('bulk reply 24');
    });

    it('--fake-unflushed appends its reply after the typed line is sent, unflushed', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-unflushed` }));
      advance(TURN_MS);
      expect(readFileSync(sessionFile(), 'utf8')).not.toContain('UNFLUSHED-MARKER');
      appendFileSync(join(dir, 'input'), 'MID-TURN\r');
      advance(TICK_MS);
      expect(readFileSync(sessionFile(), 'utf8')).toContain('UNFLUSHED-MARKER');
      expect(wires().map((w) => w.text)).toContain('MID-TURN');
      expect(wires().map((w) => w.text)).not.toContain('UNFLUSHED-MARKER');
    });

    it('--fake-unflushed holds the turn of the typed line open until release-turn, so no flush sends the marker', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-unflushed` }));
      advance(TURN_MS);
      appendFileSync(join(dir, 'input'), 'MID-TURN\r');
      advance(TICK_MS);
      advance(TURN_MS * 3);
      expect(wires().map((w) => w.text)).not.toContain('UNFLUSHED-MARKER');
      writeFileSync(join(dir, 'release-turn'), '');
      advance(TURN_MS);
      expect(wires().map((w) => w.text)).toContain('UNFLUSHED-MARKER');
    });

    type UsageWire = {
      id: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      cacheWriteLongTokens: number;
    };
    const usages = (): UsageWire[] =>
      logLines()
        .filter((l) => l.startsWith('agentdesk: usage '))
        .map(
          (l) => JSON.parse(Buffer.from(l.slice('agentdesk: usage '.length), 'base64').toString('utf8')) as UsageWire,
        );
    const total = (u: UsageWire): number =>
      u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.cacheWriteLongTokens;
    // The store's rule: one row per id, the largest counts win.
    const deduped = (list: UsageWire[]): Map<string, UsageWire> => {
      const byId = new Map<string, UsageWire>();
      for (const u of list) {
        const seen = byId.get(u.id);
        if (!seen || u.outputTokens >= seen.outputTokens) byId.set(u.id, u);
      }
      return byId;
    };
    const perModel = (list: UsageWire[]): Record<string, number> => {
      const sums: Record<string, number> = {};
      for (const u of deduped(list).values()) sums[u.model] = (sums[u.model] ?? 0) + total(u);
      return sums;
    };

    it('--fake-usage first turn prints usage lines that sum to 3050 over two models', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-usage` }));
      advance(TURN_MS);
      expect(perModel(usages())).toEqual({ 'fake-model-a': 2500, 'fake-model-b': 550 });
      expect(deduped(usages()).size).toBe(4);
    });

    it('--fake-usage writes the placeholder and the final row under one id', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-usage` }));
      advance(TURN_MS);
      // The adapter keeps one row per id per pass, so read both rows from the session file.
      const rows = readFileSync(sessionFile(), 'utf8')
        .split('\n')
        .filter((l) => l.includes('"msg_fake_1"'))
        .map((l) => JSON.parse(l) as { requestId: string; message: { usage: { output_tokens: number } } });
      expect(rows.map((r) => r.message.usage.output_tokens)).toEqual([1, 200]);
      expect(new Set(rows.map((r) => r.requestId))).toEqual(new Set(['req_fake_1']));
      expect(usages().filter((u) => u.id.startsWith('msg_fake_1:'))).toHaveLength(1);
    });

    it('--fake-usage adds one 240-token call with a new id for a typed line', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-usage` }));
      advance(TURN_MS);
      const before = new Set(usages().map((u) => u.id));
      appendFileSync(join(dir, 'input'), 'again\r');
      advance(TICK_MS);
      advance(TURN_MS);
      const added = usages().filter((u) => !before.has(u.id));
      expect(added.map((u) => [u.model, total(u)])).toEqual([['fake-model-a', 240]]);
    });

    it('--fake-usage on a resumed pod prints no id it has not printed before its first new turn', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-usage` }));
      advance(TURN_MS);
      const before = new Set(usages().map((u) => u.id));
      vi.clearAllTimers();
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-usage`, RUN_MODE: 'resume' }));
      expect(usages().every((u) => before.has(u.id))).toBe(true);
      appendFileSync(join(dir, 'input'), 'again\r');
      advance(TICK_MS);
      advance(TURN_MS);
      expect(
        usages()
          .filter((u) => !before.has(u.id))
          .map(total),
      ).toEqual([240]);
    });

    it('--fake-usage keeps counting on a resumed pod that gets no prompt, like the real job spec', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-usage` }));
      advance(TURN_MS);
      const before = new Set(usages().map((u) => u.id));
      vi.clearAllTimers();
      await boot(tEnv({ PROMPT: '', RUN_MODE: 'resume' }));
      appendFileSync(join(dir, 'input'), 'again\r');
      advance(TICK_MS);
      advance(TURN_MS);
      expect(
        usages()
          .filter((u) => !before.has(u.id))
          .map(total),
      ).toEqual([240]);
    });

    it('--fake-usage-unpriced swaps the second model for fake-model-unpriced', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-usage-unpriced` }));
      advance(TURN_MS);
      expect(perModel(usages())).toEqual({ 'fake-model-a': 2500, 'fake-model-unpriced': 550 });
    });

    it('prints no usage line without the flag', async () => {
      await boot(tEnv());
      advance(TURN_MS);
      expect(usages()).toEqual([]);
    });

    it('--fake-bad-transcript-lines logs three malformed lines to the log and the pane', async () => {
      await boot(tEnv({ PROMPT: `${PROMPT} --fake-bad-transcript-lines` }));
      const bodies = logLines()
        .filter((l) => l.startsWith('agentdesk: transcript '))
        .map((l) => l.slice('agentdesk: transcript '.length));
      expect(bodies.map((b) => b.length)).toContain(12001);
      expect(bodies).toContain('!!!');
      expect(bodies).toContain(b64('{"id":"a b","kind":"agent","text":"x"}'));
      expect(read('pane')).toContain('agentdesk: transcript !!!');
    });
  });

  describe('lifecycle controls', () => {
    it('hold-start logs session started only after release-start', async () => {
      await boot({ PROMPT: 'p --fake-hold-start' });
      advance(TURN_MS * 3);
      expect(logLines()).toContain('agentdesk: setup skipped (no script)');
      expect(logLines()).not.toContain('agentdesk: session started');
      expect(stateLines()).toEqual([]);
      writeFileSync(join(dir, 'release-start'), '');
      advance(TICK_MS);
      expect(logLines()).toContain('agentdesk: session started');
      advance(TURN_MS);
      expect(stateLines()).toContain(NEEDS_INPUT);
    });

    it('slow-end ends only after release-end', async () => {
      await boot({ PROMPT: 'p --fake-slow-end' });
      writeFileSync(join(dir, 'stop'), '');
      advance(TURN_MS * 3);
      expect(existsSync(join(dir, 'exit'))).toBe(false);
      expect(read('log')).not.toContain('final scrollback');
      writeFileSync(join(dir, 'release-end'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);
      expect(logLines().at(-1)).toBe('agentdesk: session ended reason=stop_request code=0');
    });

    it('hang-on-stop ignores stop and ends on kill', async () => {
      await boot({ PROMPT: 'p --fake-hang-on-stop' });
      writeFileSync(join(dir, 'stop'), '');
      advance(TURN_MS * 3);
      expect(existsSync(join(dir, 'exit'))).toBe(false);
      writeFileSync(join(dir, 'kill'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(0);
      expect(read('log')).not.toContain('session ended');
    });

    it('exit-ok ends with session ended reason=agent_exit code=0', async () => {
      await boot({ PROMPT: 'p --fake-exit-ok' });
      expect(exitCodeOf(() => advance(TURN_MS))).toBe(0);
      expect(logLines().at(-1)).toBe('agentdesk: session ended reason=agent_exit code=0');
      expect(read('exit')).toBe('0');
    });

    it('hardkill exits 137 with no end flush, no scrollback and no end line', async () => {
      await boot({ PROMPT: 'p' });
      writeFileSync(join(dir, 'hardkill'), '');
      expect(exitCodeOf(() => advance(TICK_MS))).toBe(137);
      expect(read('exit')).toBe('137');
      expect(read('log')).not.toContain('final scrollback');
      expect(read('log')).not.toContain('session ended');
      expect(read('log')).not.toContain('agentdesk: transcript');
    });
  });

  describe('prepare and agent phases', () => {
    const hash12 = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 12);
    const setupLogLines = (): string[] =>
      read('setup-log')
        .split('\n')
        .filter((l) => l.length > 0);

    it('RUN_PHASE=agent writes the prepare lines to setup-log, then creates started and logs the agent lines', async () => {
      await boot({
        RUN_PHASE: 'agent',
        SETUP_SCRIPT: 'npm ci',
        RUN_AUTHOR_NAME: 'Ada',
        RUN_AUTHOR_EMAIL: 'ada@example.test',
        E2E_TOKEN: 'secret-value',
      });
      expect(setupLogLines()).toEqual([
        'agentdesk: git identity Ada ada@example.test',
        `agentdesk: setup-env E2E_TOKEN ${hash12('secret-value')}`,
        `agentdesk: checkout ${'0'.repeat(40)}`,
        'agentdesk: setup begin',
        'agentdesk: setup passed',
      ]);
      expect(logLines()).toEqual([
        'agentdesk: agent claude model default effort default endpoint default',
        `agentdesk: env E2E_TOKEN ${hash12('secret-value')}`,
        'agentdesk: plugins begin',
        'agentdesk: plugins end',
        'agentdesk: session started',
        'agentdesk: state working',
      ]);
      expect(read('started')).not.toBe('');
    });

    it('RUN_PHASE=agent creates started only after the setup result (a held setup leaves the pod not started)', async () => {
      await boot({ RUN_PHASE: 'agent', SETUP_SCRIPT: 'x --fake-setup-hold' });
      advance(TICK_MS * 4);
      expect(setupLogLines()).toContain('agentdesk: setup begin');
      expect(existsSync(join(dir, 'started'))).toBe(false);
      writeFileSync(join(dir, 'release-setup'), '');
      advance(TICK_MS * 2);
      expect(setupLogLines()).toContain('agentdesk: setup passed');
      expect(existsSync(join(dir, 'started'))).toBe(true);
      expect(logLines()).toContain('agentdesk: session started');
    });

    it('RUN_PHASE=agent exits 78 on a failed setup, with the failure in setup-log and no started file', async () => {
      await expect(boot({ RUN_PHASE: 'agent', SETUP_SCRIPT: 'x --fake-setup-fail' })).rejects.toMatchObject({
        code: 78,
      });
      expect(setupLogLines()).toContain('agentdesk: setup failed exit=1');
      expect(read('exit')).toBe('78');
      expect(existsSync(join(dir, 'started'))).toBe(false);
      expect(logLines()).not.toContain('agentdesk: session started');
    });

    it('RUN_PHASE=prepare logs only the setup lines (hashes for E2E_ names), no launch line, and exits 0', async () => {
      await expect(boot({ RUN_PHASE: 'prepare', SETUP_SCRIPT: 'npm ci', E2E_KEY: 'v' })).rejects.toMatchObject({
        code: 0,
      });
      expect(setupLogLines()).toContain(`agentdesk: setup-env E2E_KEY ${hash12('v')}`);
      expect(setupLogLines()).toContain('agentdesk: setup passed');
      expect(read('log')).toBe('');
      expect(read('exit')).toBe('0');
    });

    it('plugins in setup: the plugin step is in setup-log before the setup markers, not in the agent log (#743)', async () => {
      await boot({ RUN_PHASE: 'agent', AGENTDESK_PLUGINS_IN_SETUP: '1' });
      expect(setupLogLines()).toEqual([
        `agentdesk: checkout ${'0'.repeat(40)}`,
        'agentdesk: plugins begin',
        'agentdesk: plugins end',
        'agentdesk: setup skipped (no script)',
      ]);
      expect(logLines()).not.toContain('agentdesk: plugins begin');
      expect(logLines()).toContain('agentdesk: session started');
    });

    it('an unset RUN_PHASE keeps every line in log and writes no setup-log', async () => {
      await boot({ SETUP_SCRIPT: 'npm ci', E2E_KEY: 'v' });
      expect(logLines()).toContain('agentdesk: setup passed');
      expect(logLines().some((l) => l.startsWith('agentdesk: setup-env'))).toBe(false);
      expect(existsSync(join(dir, 'setup-log'))).toBe(false);
    });
  });
});
