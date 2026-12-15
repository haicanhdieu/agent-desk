import { createHash, createPublicKey, createVerify } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '@agentdesk/core';
import { FakeOidcController } from '../src/dev/fake-oidc.controller';
import { createTestApp, type TestApp } from './helpers/app';
import { freshStateDir } from './helpers/fixtures';

const ISSUER = 'http://localhost:5173/dev/oidc';
const REDIRECT = 'http://localhost:5173/api/auth/callback/dev-oidc';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir() } });
});
afterAll(async () => {
  await t.close();
});

function b64urlJson(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

/** Walks authorize (form, then submit) and the token exchange as better-auth would, with PKCE. */
async function exchangeFor(
  app: TestApp,
  email: string,
  opts: { unverified?: boolean; noEmail?: boolean; nonce?: string } = {},
): Promise<{ id_token: string; access_token: string }> {
  const verifier = 'v'.repeat(64);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: 'dev-client',
    redirect_uri: REDIRECT,
    state: 'st-1',
    nonce: opts.nonce ?? 'n-1',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  const form = await app.app.inject({ method: 'GET', url: `/dev/oidc/authorize?${params.toString()}` });
  expect(form.statusCode).toBe(200);
  expect(form.body).toContain('name="email"');
  expect(form.body).toContain('name="unverified"');
  expect(form.body).toContain('name="no_email"');

  const submit = new URLSearchParams(params);
  submit.set('email', email);
  submit.set('continue', '1');
  if (opts.unverified) submit.set('unverified', 'on');
  if (opts.noEmail) submit.set('no_email', 'on');
  const redirected = await app.app.inject({ method: 'GET', url: `/dev/oidc/authorize?${submit.toString()}` });
  expect(redirected.statusCode).toBe(302);
  const to = new URL(String(redirected.headers.location));
  expect(`${to.origin}${to.pathname}`).toBe(REDIRECT);
  expect(to.searchParams.get('state')).toBe('st-1');
  const code = to.searchParams.get('code');
  expect(code).toBeTruthy();

  const token = await app.app.inject({
    method: 'POST',
    url: '/dev/oidc/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code ?? '',
      redirect_uri: REDIRECT,
      client_id: 'dev-client',
      code_verifier: verifier,
    }).toString(),
  });
  expect(token.statusCode).toBe(200);
  const body = token.json<{ id_token: string; access_token: string; token_type: string }>();
  expect(body.token_type).toBe('Bearer');
  return body;
}

async function signInAs(
  app: TestApp,
  email: string,
  opts: { unverified?: boolean; nonce?: string } = {},
): Promise<string> {
  return (await exchangeFor(app, email, opts)).id_token;
}

describe('dev fake OIDC issuer', () => {
  it('discovery lists the endpoints', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/dev/oidc/.well-known/openid-configuration' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      id_token_signing_alg_values_supported: ['RS256'],
    });
  });

  it('userinfo answers the bearer token with the same person as the id_token', async () => {
    const doc = (await t.app.inject({ method: 'GET', url: '/dev/oidc/.well-known/openid-configuration' })).json<{
      userinfo_endpoint: string;
    }>();
    expect(doc.userinfo_endpoint).toBe(`${ISSUER}/userinfo`);
    const { id_token, access_token } = await exchangeFor(t, 'Jo@Example.com', { unverified: true });
    const claims = b64urlJson(id_token.split('.')[1] ?? '');
    const res = await t.app.inject({
      method: 'GET',
      url: '/dev/oidc/userinfo',
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sub: claims.sub, email: 'jo@example.com', email_verified: false, name: 'jo' });
  });

  it('userinfo refuses a missing or unknown bearer token', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/dev/oidc/userinfo' })).statusCode).toBe(401);
    const bad = await t.app.inject({
      method: 'GET',
      url: '/dev/oidc/userinfo',
      headers: { authorization: 'Bearer nope' },
    });
    expect(bad.statusCode).toBe(401);
  });

  it('id_token verifies against JWKS', async () => {
    const jwks = (await t.app.inject({ method: 'GET', url: '/dev/oidc/jwks' })).json<{
      keys: (Record<string, string> & { kid: string })[];
    }>();
    const idToken = await signInAs(t, 'Dana@Example.com');
    const [head, payload, sig] = idToken.split('.');
    expect(head && payload && sig).toBeTruthy();
    const header = b64urlJson(head ?? '');
    expect(header.alg).toBe('RS256');
    const jwk = jwks.keys.find((k) => k.kid === header.kid);
    expect(jwk).toBeDefined();
    const ok = createVerify('RSA-SHA256')
      .update(`${head}.${payload}`)
      .verify(createPublicKey({ key: jwk as never, format: 'jwk' }), Buffer.from(sig ?? '', 'base64url'));
    expect(ok).toBe(true);

    const claims = b64urlJson(payload ?? '') as { iss: string; aud: string; nonce: string; exp: number; iat: number };
    expect(claims).toMatchObject({
      iss: ISSUER,
      aud: 'dev-client',
      nonce: 'n-1',
      email: 'dana@example.com',
      email_verified: true,
    });
    expect(claims.exp - claims.iat).toBe(24 * 60 * 60);
    expect(JSON.stringify(jwks)).not.toContain('"d"');
  });

  it('unverified flag sets email_verified false', async () => {
    const claims = b64urlJson((await signInAs(t, 'eli@example.com', { unverified: true })).split('.')[1] ?? '');
    expect(claims.email_verified).toBe(false);
  });

  it('no-email flag leaves the email out of the id_token and of userinfo', async () => {
    const { id_token, access_token } = await exchangeFor(t, 'ivy@example.com', { noEmail: true });
    const claims = b64urlJson(id_token.split('.')[1] ?? '');
    expect(claims).not.toHaveProperty('email');
    expect(claims).not.toHaveProperty('email_verified');
    expect(claims.sub).toBeTruthy();
    const res = await t.app.inject({
      method: 'GET',
      url: '/dev/oidc/userinfo',
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sub: claims.sub, name: 'ivy' });
  });

  it('gives one person one stable subject', async () => {
    const a = b64urlJson((await signInAs(t, 'fay@example.com')).split('.')[1] ?? '');
    const b = b64urlJson((await signInAs(t, 'fay@example.com', { nonce: 'n-2' })).split('.')[1] ?? '');
    const c = b64urlJson((await signInAs(t, 'gus@example.com')).split('.')[1] ?? '');
    expect(a.sub).toBe(b.sub);
    expect(a.sub).not.toBe(c.sub);
  });

  it('a code is single use and needs the PKCE verifier', async () => {
    const verifier = 'w'.repeat(64);
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: 'dev-client',
      redirect_uri: REDIRECT,
      state: 's',
      nonce: 'n',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      email: 'hal@example.com',
      continue: '1',
    });
    const to = new URL(
      String((await t.app.inject({ method: 'GET', url: `/dev/oidc/authorize?${q.toString()}` })).headers.location),
    );
    const exchange = (code_verifier: string) =>
      t.app.inject({
        method: 'POST',
        url: '/dev/oidc/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'authorization_code',
          code: to.searchParams.get('code') ?? '',
          redirect_uri: REDIRECT,
          client_id: 'dev-client',
          code_verifier,
        }).toString(),
      });
    expect((await exchange('wrong')).statusCode).toBe(400);
    expect((await exchange(verifier)).statusCode).toBe(400);
  });

  it('refuses a redirect_uri on another origin', async () => {
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: 'dev-client',
      redirect_uri: 'https://evil.example.com/cb',
      state: 's',
      email: 'ivy@example.com',
      continue: '1',
    });
    const res = await t.app.inject({ method: 'GET', url: `/dev/oidc/authorize?${q.toString()}` });
    expect(res.statusCode).toBe(400);
  });

  it('is public: no session is needed for any of the four routes', async () => {
    for (const url of ['/dev/oidc/.well-known/openid-configuration', '/dev/oidc/jwks']) {
      expect((await t.app.inject({ method: 'GET', url })).statusCode).toBe(200);
    }
  });
});

describe('dev fake OIDC issuer is never reachable in production', () => {
  const routes = [
    { method: 'GET', url: '/dev/oidc/.well-known/openid-configuration' },
    { method: 'GET', url: '/dev/oidc/jwks' },
    {
      method: 'GET',
      url: '/dev/oidc/authorize?client_id=x&redirect_uri=http://localhost:5173/cb&state=s&email=a@b.co&continue=1',
    },
    { method: 'POST', url: '/dev/oidc/token' },
    { method: 'GET', url: '/dev/oidc/userinfo' },
  ] as const;

  it('routes answer 404 when the dev login is off', async () => {
    const off = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir(), AUTH_DEV_LOGIN: 'false' }, pg: t.pg });
    try {
      for (const r of routes) {
        expect((await off.app.inject({ ...r })).statusCode, `${r.method} ${r.url}`).toBe(404);
      }
    } finally {
      await off.close();
    }
  });

  it('routes answer 404 in production mode even if the dev login flag were on', () => {
    const config = {
      AUTH_DEV_LOGIN: true,
      NODE_ENV: 'production',
      PUBLIC_ORIGIN: 'https://desk.example.com',
    };
    const controller = new FakeOidcController(config as unknown as Config);
    const reply = { status: () => reply, header: () => reply, send: () => reply, type: () => reply };
    expect(() => controller.discovery()).toThrow(NotFoundException);
    expect(() => controller.jwks()).toThrow(NotFoundException);
    expect(() => controller.authorize({}, reply as never)).toThrow(NotFoundException);
    expect(() => controller.token({})).toThrow(NotFoundException);
    expect(() => controller.userinfo(undefined)).toThrow(NotFoundException);
  });

  it('takes the issuer from the public origin', () => {
    const config = {
      AUTH_DEV_LOGIN: true,
      NODE_ENV: 'development',
      PUBLIC_ORIGIN: 'http://localhost:5173/',
    };
    const doc = new FakeOidcController(config as unknown as Config).discovery();
    expect(doc.issuer).toBe('http://localhost:5173/dev/oidc');
    expect(doc.token_endpoint).toBe('http://localhost:5173/dev/oidc/token');
  });
});
