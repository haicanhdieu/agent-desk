import { createServer, type Server } from 'node:net';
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
    expect(cloneCalls(r)).toHaveLength(1);
    expect(r.stdout.join('\n')).not.toContain('s3cret-pass');
  });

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
    expect(r.exitCode).not.toBe(0);
    expect(cloneCalls(r)).toHaveLength(0);
    const out = r.stdout.join('\n');
    expect(out).toContain(`agentdesk: broker unreachable at 127.0.0.1:${port}`);
    expect(out).not.toContain('s3cret-pass');
    expect(out).not.toContain('grant');
  });

  it('changes nothing when no proxy is set', async () => {
    const r = await runEntrypoint({ AGENT: 'claude' }, {}, { signalAfterLine: 'agentdesk: session started' });
    expect(cloneCalls(r)).toHaveLength(1);
    expect(r.stdout.join('\n')).not.toContain('broker');
  });
});
