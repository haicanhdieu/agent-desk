import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runEntrypoint } from './harness.js';

// With a broker proxy set (HTTPS_PROXY), the pod's first connection to the broker can be refused: the network rule that
// lets the pod reach it is applied a moment after the pod starts. The entrypoint waits for the broker's port before the
// clone, the first network step. AGENTDESK_BROKER_WAIT_SECONDS is a test seam (default 30).
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A free local port with nothing listening on it. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      s.close(() => (port > 0 ? resolve(port) : reject(new Error('no port'))));
    });
  });

const listenLater = (port: number, ms: number): void => {
  setTimeout(() => {
    const s = createServer((sock) => sock.destroy());
    servers.push(s);
    s.listen(port, '127.0.0.1');
  }, ms);
};

const sleepPolls = (r: Awaited<ReturnType<typeof runEntrypoint>>) =>
  r.calls.filter((c) => c.cmd === 'sleep' && c.argv[0] === '0.25');

const cloneCalls = (r: Awaited<ReturnType<typeof runEntrypoint>>) =>
  r.calls.filter((c) => c.cmd === 'git' && c.argv[0] === 'clone');

describe('entrypoint broker wait', () => {
  it('waits for a broker that refuses the first connections, then clones', async () => {
    const port = await freePort();
    listenLater(port, 1200);
    const r = await runEntrypoint(
      {
        HTTPS_PROXY: `http://grant:s3cret-pass@127.0.0.1:${port}`,
        AGENTDESK_BROKER_WAIT_SECONDS: '20',
        AGENT: 'claude',
      },
      {},
      { signalAfterLine: 'agentdesk: session started' },
    );
    expect(sleepPolls(r).length).toBeGreaterThan(0);
    expect(cloneCalls(r)).toHaveLength(1);
    expect(r.stdout.join('\n')).not.toContain('s3cret-pass');
  }, 15_000);

  it('waits when only the lowercase https_proxy is set', async () => {
    const port = await freePort();
    listenLater(port, 800);
    const r = await runEntrypoint(
      { https_proxy: `http://127.0.0.1:${port}`, AGENTDESK_BROKER_WAIT_SECONDS: '20', AGENT: 'claude' },
      {},
      { signalAfterLine: 'agentdesk: session started' },
    );
    expect(sleepPolls(r).length).toBeGreaterThan(0);
    expect(cloneCalls(r)).toHaveLength(1);
  }, 15_000);

  it('falls back to 30 s when the wait value is 0, so a late broker is still waited for', async () => {
    const port = await freePort();
    listenLater(port, 800);
    const r = await runEntrypoint(
      { HTTPS_PROXY: `http://127.0.0.1:${port}`, AGENTDESK_BROKER_WAIT_SECONDS: '0', AGENT: 'claude' },
      {},
      { signalAfterLine: 'agentdesk: session started' },
    );
    expect(r.exitCode).not.toBe(82);
    expect(cloneCalls(r)).toHaveLength(1);
  }, 15_000);

  it('does not wait for a proxy value it cannot parse (bracketed IPv6 host), and clones', async () => {
    const r = await runEntrypoint(
      { HTTPS_PROXY: 'http://[::1]:3128', AGENTDESK_BROKER_WAIT_SECONDS: '2', AGENT: 'claude' },
      {},
      { signalAfterLine: 'agentdesk: session started' },
    );
    expect(sleepPolls(r)).toHaveLength(0);
    expect(r.stdout.join('\n')).not.toContain('broker unreachable');
    expect(cloneCalls(r)).toHaveLength(1);
  }, 15_000);

  it('does not wait or probe on a resume, and does not clone', async () => {
    const port = await freePort();
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    mkdirSync(join(home, '.agentdesk'));
    writeFileSync(join(home, '.agentdesk', 'session-started'), '');
    const repo = mkdtempSync(join(tmpdir(), 'repo-'));
    mkdirSync(join(repo, '.git'));
    const r = await runEntrypoint(
      {
        HTTPS_PROXY: `http://127.0.0.1:${port}`,
        AGENTDESK_BROKER_WAIT_SECONDS: '2',
        RUN_MODE: 'resume',
        HOME: home,
        AGENTDESK_REPO_DIR: repo,
        AGENT: 'claude',
      },
      {},
    );
    expect(sleepPolls(r)).toHaveLength(0);
    expect(cloneCalls(r)).toHaveLength(0);
    expect(r.stdout.join('\n')).not.toContain('broker unreachable');
    expect(r.stdout.join('\n')).toContain('agentdesk: session resumed');
  }, 15_000);

  it('fails with a message that names the broker when it never answers, and does not clone', async () => {
    const port = await freePort();
    const r = await runEntrypoint(
      {
        HTTPS_PROXY: `http://grant:s3cret-pass@127.0.0.1:${port}`,
        AGENTDESK_BROKER_WAIT_SECONDS: '2',
        AGENT: 'claude',
      },
      {},
    );
    expect(r.exitCode).toBe(82);
    expect(cloneCalls(r)).toHaveLength(0);
    const out = r.stdout.join('\n');
    expect(out).toContain(`agentdesk: broker unreachable at 127.0.0.1:${port}`);
    expect(out).not.toContain('s3cret-pass');
    expect(out).not.toContain('grant');
  }, 15_000);

  it('probes port 443 for an https proxy URL without a port', async () => {
    const r = await runEntrypoint(
      { HTTPS_PROXY: 'https://127.0.0.1', AGENTDESK_BROKER_WAIT_SECONDS: '2', AGENT: 'claude' },
      {},
    );
    expect(r.exitCode).toBe(82);
    expect(cloneCalls(r)).toHaveLength(0);
    expect(r.stdout.join('\n')).toContain('agentdesk: broker unreachable at 127.0.0.1:443 after 2s');
  }, 15_000);

  // AGENTDESK_BROKER_WAIT_MAX_SECONDS only lowers the 300 s cap, so a test can see the clamp without waiting 300 s.
  it.each(['99999999999999999999', '500'])(
    'caps a wait of %s seconds at the maximum',
    async (wait) => {
      const port = await freePort();
      const r = await runEntrypoint(
        {
          HTTPS_PROXY: `http://127.0.0.1:${port}`,
          AGENTDESK_BROKER_WAIT_SECONDS: wait,
          AGENTDESK_BROKER_WAIT_MAX_SECONDS: '2',
          AGENT: 'claude',
        },
        {},
      );
      expect(r.exitCode).toBe(82);
      expect(r.stdout.join('\n')).toContain(`agentdesk: broker unreachable at 127.0.0.1:${port} after 2s`);
    },
    15_000,
  );

  it('changes nothing when no proxy is set', async () => {
    const r = await runEntrypoint({ AGENT: 'claude' }, {}, { signalAfterLine: 'agentdesk: session started' });
    expect(cloneCalls(r)).toHaveLength(1);
    expect(r.stdout.join('\n')).not.toContain('broker');
  });
});
