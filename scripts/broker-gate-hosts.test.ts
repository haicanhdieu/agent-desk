import { X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { zstdCompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunCa } from '../packages/core/src/broker/ca';
import type { BrokerGateSpec } from '../packages/plugin-sdk/src/testkit/broker-gate';
import type { Recorded } from './broker-gate/check';
import { createGateCa, startHosts } from './broker-gate/hosts';

const TOKEN = 'invented-host-token-0123456789';
const spec: BrokerGateSpec = {
  kind: 'board',
  hosts: [
    {
      host: 'api.example.test',
      handle: (req, secrets) => {
        if (req.path === '/ok') return { status: 200, body: `yes ${req.query.page ?? ''}` };
        if (req.path === '/stream') {
          return {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            chunks: ['data: 1\n\n', 'data: 2\n\n'],
          };
        }
        if (req.path === '/echo') return { status: 200, body: req.body };
        if (req.path !== '/private') return null;
        return req.headers.authorization === `Bearer ${secrets.token}`
          ? { status: 200, body: 'private' }
          : { status: 401, verdict: 'missing' };
      },
    },
  ],
  repos: [
    {
      host: 'git.example.test',
      path: 'acme/widgets',
      credentialKey: 'token',
      username: 'bot',
      files: { 'a.txt': 'a' },
    },
    { host: 'git.example.test', path: 'acme/public-lib', credentialKey: null, username: 'bot' },
  ],
  cases: [],
};

let upstream: Awaited<ReturnType<typeof createGateCa>>;
let hosts: { port: number; close(): Promise<void> };
const records: [string, Recorded][] = [];

beforeAll(async () => {
  upstream = await createGateCa();
  hosts = await startHosts({
    specs: [spec],
    upstream,
    current: () => ({ case: 'board--key', secrets: { token: TOKEN } }),
    record: (id, r) => records.push([id, r]),
    port: 0,
  });
});
afterAll(async () => {
  await hosts.close();
});

function get(
  host: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: hosts.port,
        servername: host,
        path,
        headers: { host, ...headers },
        ca: upstream.ca.certPem,
      },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString('utf8')));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}
const last = () => records.at(-1)?.[1];
const basic = (value: string) => ({ authorization: `Basic ${Buffer.from(`bot:${value}`).toString('base64')}` });
const REFS = '/acme/widgets.git/info/refs?service=git-upload-pack';

describe('broker gate fake hosts', () => {
  // A pod trusts both; git cannot tell two authorities of one name apart and refuses the fake host.
  it('names its authority unlike the run CA', async () => {
    const run = await createRunCa({ clock: { now: () => new Date() }, validForMs: 60_000 });
    expect(new X509Certificate(upstream.ca.certPem).subject).not.toBe(new X509Certificate(run.certPem).subject);
  });

  it('records a handled request as ok, under the current case', async () => {
    expect(await get('api.example.test', '/ok?page=2')).toEqual({ status: 200, body: 'yes 2' });
    expect(records.at(-1)?.[0]).toBe('board--key');
    expect(last()).toMatchObject({ method: 'GET', host: 'api.example.test', url: '/ok?page=2', verdict: 'ok' });
  });

  // A model API streams its answer: the front must not turn chunks into one body of a set length.
  it('sends chunks as a stream of events', async () => {
    const res = await new Promise<{ headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const o = { host: '127.0.0.1', port: hosts.port, servername: 'api.example.test', path: '/stream' };
      request({ ...o, headers: { host: 'api.example.test' }, ca: upstream.ca.certPem }, (r) => {
        let body = '';
        r.on('data', (c: Buffer) => (body += c.toString('utf8')));
        r.on('end', () => resolve({ headers: r.headers, body }));
      })
        .on('error', reject)
        .end();
    });
    expect(res.headers).toMatchObject({ 'content-type': 'text/event-stream', 'transfer-encoding': 'chunked' });
    expect(res.headers).not.toHaveProperty('content-length');
    expect(res.body).toBe('data: 1\n\ndata: 2\n\n');
  });

  // Codex with a sign-in file compresses what it sends the model.
  it('unpacks a zstd request body for the handler and the record', async () => {
    const res = await new Promise<string>((resolve, reject) => {
      const o = { host: '127.0.0.1', port: hosts.port, servername: 'api.example.test', path: '/echo', method: 'POST' };
      const headers = { host: 'api.example.test', 'content-encoding': 'zstd' };
      request({ ...o, headers, ca: upstream.ca.certPem }, (r) => {
        let body = '';
        r.on('data', (c: Buffer) => (body += c.toString('utf8')));
        r.on('end', () => resolve(body));
      })
        .on('error', reject)
        .end(zstdCompressSync(Buffer.from('{"input":"plain"}')));
    });
    expect(res).toBe('{"input":"plain"}');
    expect(last()?.body).toBe('{"input":"plain"}');
  });

  it('answers 501 to a request no handler knows and records it as unknown', async () => {
    expect((await get('api.example.test', '/surprise')).status).toBe(501);
    expect(last()?.verdict).toBe('unknown');
  });

  it('records a refusal the handler reports as missing', async () => {
    expect((await get('api.example.test', '/private')).status).toBe(401);
    expect(last()?.verdict).toBe('missing');
    expect((await get('api.example.test', '/private', { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
  });

  it('challenges an anonymous git request on a private repository', async () => {
    expect((await get('git.example.test', REFS)).status).toBe(401);
    expect(last()?.verdict).toBe('challenge');
  });

  it('serves git for the real value and records a wrong one as missing', async () => {
    const ok = await get('git.example.test', REFS, basic(TOKEN));
    expect(ok.status).toBe(200);
    expect(ok.body).toContain('refs/heads/main');
    expect((await get('git.example.test', REFS, basic('something-else'))).status).toBe(401);
    expect(last()?.verdict).toBe('missing');
  });

  it('serves a public repository without a credential', async () => {
    const res = await get('git.example.test', '/acme/public-lib.git/info/refs?service=git-upload-pack');
    expect(res.status).toBe(200);
    expect(last()?.verdict).toBe('ok');
  });
});
