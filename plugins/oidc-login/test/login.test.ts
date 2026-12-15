import { readFileSync } from 'node:fs';
import { recordedTransport, runLoginContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { oidcLogin } from '../src/index';

const ISSUER = 'https://idp.example.test';
const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
const USERINFO_URL = `${ISSUER}/oauth2/userinfo`;

const userinfo = (): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL('./fixtures/userinfo.json', import.meta.url), 'utf8')) as Record<string, unknown>;

const discovery = { issuer: ISSUER, userinfo_endpoint: USERINFO_URL };
const config = { issuer: ISSUER, clientId: 'agent-desk' };
const tokens = { accessToken: 'oidc-access-token-value' };

runLoginContractChecks(oidcLogin, {
  sampleConfig: config,
  transport: [
    { method: 'GET', url: DISCOVERY_URL, status: 200, body: discovery },
    { method: 'GET', url: USERINFO_URL, status: 200, body: userinfo() },
  ],
  sampleProfileTokens: tokens,
});

const profileFor = async (body: Record<string, unknown>) => {
  const t = recordedTransport([
    { method: 'GET', url: DISCOVERY_URL, status: 200, body: discovery },
    { method: 'GET', url: USERINFO_URL, status: 200, body },
  ]);
  const profile = await oidcLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config });
  expect(t.unmatched()).toEqual([]);
  return profile;
};

describe('oidc login plugin', () => {
  it('rejects an http issuer', () => {
    expect(oidcLogin.config.safeParse({ issuer: 'http://idp.example.test', clientId: 'c' }).success).toBe(false);
  });

  it('configFor gives an http-friendly config only when allowed', () => {
    const http = { issuer: 'http://idp.example.test', clientId: 'c' };
    expect(oidcLogin.configFor?.(true).safeParse(http).success).toBe(true);
    expect(oidcLogin.configFor?.(false).safeParse(http).success).toBe(false);
    expect(oidcLogin.configFor?.(true).safeParse({ issuer: 'ftp://x.test', clientId: 'c' }).success).toBe(false);
  });

  it('refuses to describe an http issuer without allowInsecureHttp', () => {
    const runtime = oidcLogin.create({ fetch: recordedTransport([]).fetch });
    expect(() => runtime.describe({ issuer: 'http://idp.example.test', clientId: 'c' })).toThrow();
  });

  it('describes an http issuer with allowInsecureHttp', () => {
    const runtime = oidcLogin.create({ fetch: recordedTransport([]).fetch, allowInsecureHttp: true });
    expect(runtime.describe({ issuer: 'http://idp.example.test', clientId: 'c' }).endpoints).toEqual({
      discoveryUrl: 'http://idp.example.test/.well-known/openid-configuration',
    });
  });

  it('builds discovery from the issuer', () => {
    const runtime = oidcLogin.create({ fetch: recordedTransport([]).fetch });
    expect(runtime.describe(config)).toEqual({
      endpoints: { discoveryUrl: DISCOVERY_URL },
      scopes: ['openid', 'email', 'profile'],
      pkce: true,
    });
  });

  it('trims trailing slashes from the issuer', () => {
    const runtime = oidcLogin.create({ fetch: recordedTransport([]).fetch });
    expect(runtime.describe({ ...config, issuer: `${ISSUER}//` }).endpoints).toEqual({ discoveryUrl: DISCOVERY_URL });
  });

  it('maps userinfo to a profile', async () => {
    expect(await profileFor(userinfo())).toEqual({
      subject: '8f3c1d2e-7a64-4b0e-9c55-2d1f0a9b6e11',
      email: 'ada@example.test',
      emailVerified: true,
      name: 'Ada Lovelace',
      handle: 'ada',
    });
  });

  it('treats a missing email_verified as unverified', async () => {
    const { email_verified: _omit, ...rest } = userinfo();
    expect((await profileFor(rest)).emailVerified).toBe(false);
  });

  it('treats a non-boolean email_verified as unverified instead of failing the sign-in', async () => {
    const profile = await profileFor({ ...userinfo(), email_verified: 'true' });
    expect(profile.emailVerified).toBe(false);
    expect(profile.email).toBe('ada@example.test');
  });

  it('refuses an http userinfo endpoint and does not echo the token', async () => {
    const http = 'http://idp.example.test/oauth2/userinfo';
    const t = recordedTransport([
      { method: 'GET', url: DISCOVERY_URL, status: 200, body: { issuer: ISSUER, userinfo_endpoint: http } },
      { method: 'GET', url: http, status: 200, body: userinfo() },
    ]);
    const run = oidcLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config });
    await expect(run).rejects.toThrow(/userinfo.*https/i);
    await expect(run).rejects.not.toThrow(tokens.accessToken);
  });

  it('accepts an http userinfo endpoint with allowInsecureHttp', async () => {
    const http = 'http://idp.example.test/oauth2/userinfo';
    const httpIssuer = { issuer: 'http://idp.example.test', clientId: 'agent-desk' };
    const t = recordedTransport([
      {
        method: 'GET',
        url: 'http://idp.example.test/.well-known/openid-configuration',
        status: 200,
        body: { issuer: httpIssuer.issuer, userinfo_endpoint: http },
      },
      { method: 'GET', url: http, status: 200, body: userinfo() },
    ]);
    const profile = await oidcLogin
      .create({ fetch: t.fetch, allowInsecureHttp: true })
      .profile({ tokens, fetch: t.fetch, config: httpIssuer });
    expect(profile.email).toBe('ada@example.test');
  });

  it('fails without echoing the token when userinfo answers an error', async () => {
    const t = recordedTransport([
      { method: 'GET', url: DISCOVERY_URL, status: 200, body: discovery },
      { method: 'GET', url: USERINFO_URL, status: 401 },
    ]);
    const run = oidcLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config });
    await expect(run).rejects.toThrow(/oidc/i);
    await expect(run).rejects.not.toThrow(tokens.accessToken);
  });

  it('fails when discovery has no userinfo endpoint', async () => {
    const t = recordedTransport([{ method: 'GET', url: DISCOVERY_URL, status: 200, body: { issuer: ISSUER } }]);
    await expect(oidcLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config })).rejects.toThrow(
      /userinfo/i,
    );
  });
});
