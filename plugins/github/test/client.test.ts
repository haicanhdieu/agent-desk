import { createVerify, generateKeyPairSync } from 'node:crypto';
import type { ConnectionContext, PluginDeps } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { GithubClient } from '../src/client';

const NOW = new Date('2026-11-12T10:00:00Z');
const API = 'https://api.github.com';

function keyPair(type: 'pkcs1' | 'pkcs8'): {
  pem: string;
  publicKey: ReturnType<typeof generateKeyPairSync>['publicKey'];
} {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { pem: privateKey.export({ type, format: 'pem' }).toString(), publicKey };
}

interface Call {
  method: string;
  url: string;
  authorization: string;
}

function clientWith(): { client: GithubClient; calls: Call[]; mints: () => Call[] } {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url, authorization: new Headers(init?.headers).get('authorization') ?? '' });
    if (method === 'POST' && url.endsWith('/access_tokens')) {
      const token = `ghs_${'a'.repeat(30)}${calls.length}`;
      return Promise.resolve(
        new Response(JSON.stringify({ token, expires_at: '2026-11-12T11:00:00Z' }), { status: 201 }),
      );
    }
    return Promise.resolve(new Response(JSON.stringify({ id: 1 }), { status: 200 }));
  };
  const deps: PluginDeps = {
    config: {},
    fetch: fetchFn,
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  return {
    client: new GithubClient(deps),
    calls,
    mints: () => calls.filter((c) => c.url.endsWith('/access_tokens')),
  };
}

const jwtOf = (call: Call | undefined): string => (call?.authorization ?? '').replace('Bearer ', '');
const payloadOf = (jwt: string): { iss: string; iat: number; exp: number } =>
  JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));
const ctxOf = (appId: string, privateKey: string, externalId = '4242'): ConnectionContext => ({
  connectionId: `c-${appId}`,
  externalId,
  config: { appId },
  credential: { privateKey },
});

describe('GithubClient App auth', () => {
  const pkcs1 = keyPair('pkcs1');
  const pkcs8 = keyPair('pkcs8');

  it.each([
    ['a PKCS#1 key', pkcs1, (pem: string) => pem],
    ['a PKCS#8 key', pkcs8, (pem: string) => pem],
    ['a key with CRLF line ends', pkcs8, (pem: string) => pem.replace(/\n/g, '\r\n')],
    ['a key with no trailing newline', pkcs8, (pem: string) => pem.trimEnd()],
    ['a key with extra trailing newlines', pkcs1, (pem: string) => `${pem}\n\n`],
  ])('signs with %s', async (_name, pair, shape) => {
    const { client, calls } = clientWith();
    await client.request({ kind: 'app', appId: '77', privateKey: shape(pair.pem) }, 'GET', '/app');
    const jwt = jwtOf(calls[0]);
    const [head = '', body = '', sig = ''] = jwt.split('.');
    const ok = createVerify('RSA-SHA256')
      .update(`${head}.${body}`)
      .verify(pair.publicKey, Buffer.from(sig, 'base64url'));
    expect(ok).toBe(true);
    const iat = Math.floor(NOW.getTime() / 1000);
    expect(payloadOf(jwt)).toEqual({ iat: iat - 60, exp: iat + 540, iss: '77' });
  });

  it('a key that cannot sign needs reauth and never leaves in the error', async () => {
    const { client, calls } = clientWith();
    const err: unknown = await client
      .request(
        { kind: 'app', appId: '77', privateKey: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----' },
        'GET',
        '/app',
      )
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'reauth' });
    expect(calls).toEqual([]);
  });

  it('authOf: a stored token is bearer, an App connection carries its own App and key', () => {
    const { client } = clientWith();
    expect(client.authOf({ connectionId: 'c', externalId: '1', config: {}, credential: { token: 'ghp_x' } })).toEqual({
      kind: 'bearer',
      token: 'ghp_x',
    });
    expect(client.authOf(ctxOf('123', pkcs8.pem))).toEqual({
      kind: 'installation',
      id: '4242',
      appId: '123',
      privateKey: pkcs8.pem,
    });
  });

  it.each([
    ['no App id', { connectionId: 'c', externalId: '1', config: {}, credential: { privateKey: 'k' } }],
    ['no key', { connectionId: 'c', externalId: '1', config: { appId: '1' }, credential: {} }],
  ])('authOf: an App connection with %s needs reauth', (_name, ctx) => {
    const { client } = clientWith();
    expect(() => client.authOf(ctx)).toThrowError(expect.objectContaining({ code: 'reauth' }));
  });

  it('two connections with different Apps get tokens from their own App', async () => {
    const { client, mints } = clientWith();
    const a = ctxOf('111', pkcs1.pem, '1');
    const b = ctxOf('222', pkcs8.pem, '2');
    await client.request(client.authOf(a), 'GET', '/installation/repositories');
    await client.request(client.authOf(b), 'GET', '/installation/repositories');
    const [first, second] = mints();
    expect(first?.url).toBe(`${API}/app/installations/1/access_tokens`);
    expect(payloadOf(jwtOf(first)).iss).toBe('111');
    expect(second?.url).toBe(`${API}/app/installations/2/access_tokens`);
    expect(payloadOf(jwtOf(second)).iss).toBe('222');
  });

  it('the token cache does not cross Apps for one installation id', async () => {
    const { client, mints } = clientWith();
    const a = ctxOf('111', pkcs1.pem);
    const b = ctxOf('222', pkcs8.pem);
    await client.request(client.authOf(a), 'GET', '/installation/repositories');
    await client.request(client.authOf(b), 'GET', '/installation/repositories');
    expect(mints().map((m) => payloadOf(jwtOf(m)).iss)).toEqual(['111', '222']);
    // The same App and installation reuses its cached token.
    await client.request(client.authOf(a), 'GET', '/installation/repositories');
    expect(mints()).toHaveLength(2);
  });
});
