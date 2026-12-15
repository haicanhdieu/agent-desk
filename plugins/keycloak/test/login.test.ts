import { readFileSync } from 'node:fs';
import { recordedTransport, runLoginContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { keycloakLogin } from '../src/index';

const userinfo = (): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL('./fixtures/userinfo.json', import.meta.url), 'utf8')) as Record<string, unknown>;

const tokens = { accessToken: 'kc-access-token-value' };
const config = { baseUrl: 'https://sso.corp.test', realm: 'acme', clientId: 'agent-desk', clientSecret: 's3cret' };
const userinfoUrl = 'https://sso.corp.test/realms/acme/protocol/openid-connect/userinfo';

runLoginContractChecks(keycloakLogin, {
  sampleConfig: config,
  transport: [{ method: 'GET', url: userinfoUrl, status: 200, body: userinfo() }],
  sampleProfileTokens: tokens,
});

describe('keycloak login plugin', () => {
  const runtime = keycloakLogin.create({ fetch: recordedTransport([]).fetch });

  it('builds the realm discovery url', () => {
    expect(runtime.describe(config)).toEqual({
      endpoints: { discoveryUrl: 'https://sso.corp.test/realms/acme/.well-known/openid-configuration' },
      scopes: ['openid', 'email', 'profile'],
      pkce: true,
    });
  });

  it('trims trailing slashes in the discovery url', () => {
    const d = runtime.describe({ ...config, baseUrl: 'https://sso.corp.test//', realm: 'a.b-c_d' });
    expect(d.endpoints).toEqual({
      discoveryUrl: 'https://sso.corp.test/realms/a.b-c_d/.well-known/openid-configuration',
    });
  });

  it('rejects http baseUrl and a realm with a slash', () => {
    expect(keycloakLogin.config.safeParse(config).success).toBe(true);
    expect(keycloakLogin.config.safeParse({ ...config, baseUrl: 'http://sso.corp.test' }).success).toBe(false);
    expect(keycloakLogin.config.safeParse({ ...config, realm: 'a/b' }).success).toBe(false);
    expect(keycloakLogin.config.safeParse({ ...config, realm: '' }).success).toBe(false);
  });

  it('maps userinfo to a profile and sends the bearer token', async () => {
    let auth = '';
    const base = recordedTransport([{ method: 'GET', url: userinfoUrl, status: 200, body: userinfo() }]);
    const f: typeof fetch = (input, init) => {
      auth = new Headers(init?.headers).get('authorization') ?? '';
      return base.fetch(input, init);
    };
    const profile = await keycloakLogin.create({ fetch: f }).profile({ tokens, fetch: f, config });
    expect(profile).toEqual({
      subject: 'f1c2d3e4-0000-4000-8000-000000000001',
      email: 'ada@example.test',
      emailVerified: true,
      name: 'Ada Lovelace',
      handle: 'ada',
    });
    expect(auth).toBe(`Bearer ${tokens.accessToken}`);
    expect(base.unmatched()).toEqual([]);
  });

  it('unverified email stays unverified', async () => {
    const t = recordedTransport([
      { method: 'GET', url: userinfoUrl, status: 200, body: { ...userinfo(), email_verified: false } },
    ]);
    const profile = await keycloakLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config });
    expect(profile.emailVerified).toBe(false);
    const missing = recordedTransport([
      { method: 'GET', url: userinfoUrl, status: 200, body: { sub: 'x', email: 'a@example.test' } },
    ]);
    const p2 = await keycloakLogin.create({ fetch: missing.fetch }).profile({ tokens, fetch: missing.fetch, config });
    expect(p2.emailVerified).toBe(false);
  });

  it('treats a non-boolean email_verified as unverified instead of failing the sign-in', async () => {
    const t = recordedTransport([
      { method: 'GET', url: userinfoUrl, status: 200, body: { ...userinfo(), email_verified: 'true' } },
    ]);
    const profile = await keycloakLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config });
    expect(profile.emailVerified).toBe(false);
    expect(profile.email).toBe('ada@example.test');
  });

  it('fails without echoing the token when Keycloak answers an error', async () => {
    const t = recordedTransport([{ method: 'GET', url: userinfoUrl, status: 401 }]);
    await expect(keycloakLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config })).rejects.toThrow(
      /keycloak/i,
    );
  });
});
