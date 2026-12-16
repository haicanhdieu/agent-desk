import { readFileSync } from 'node:fs';
import { recordedTransport, runLoginContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { googleLogin } from '../src/index';

const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';

const userinfo = (): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL('./fixtures/userinfo.json', import.meta.url), 'utf8')) as Record<string, unknown>;

const tokens = { accessToken: 'ya29.access-token-value' };

runLoginContractChecks(googleLogin, {
  sampleConfig: { clientId: 'client-id.apps.googleusercontent.com' },
  transport: [{ method: 'GET', url: USERINFO_URL, status: 200, body: userinfo() }],
  sampleProfileTokens: tokens,
});

const profileFor = async (body: Record<string, unknown>) => {
  const t = recordedTransport([{ method: 'GET', url: USERINFO_URL, status: 200, body }]);
  const profile = await googleLogin
    .create({ fetch: t.fetch })
    .profile({ tokens, fetch: t.fetch, config: { clientId: 'c' } });
  expect(t.unmatched()).toEqual([]);
  return profile;
};

describe('google login plugin', () => {
  it('describes the discovery endpoint, scopes and pkce', () => {
    const runtime = googleLogin.create({ fetch: recordedTransport([]).fetch });
    expect(runtime.describe({ clientId: 'c' })).toEqual({
      endpoints: { discoveryUrl: 'https://accounts.google.com/.well-known/openid-configuration' },
      scopes: ['openid', 'email', 'profile'],
      pkce: true,
    });
  });

  it('maps userinfo to a profile', async () => {
    expect(await profileFor(userinfo())).toEqual({
      subject: '110248495921238986420',
      email: 'ada@example.test',
      emailVerified: true,
      name: 'Ada Lovelace',
      handle: null,
    });
  });

  it('sends the bearer token to the userinfo endpoint', async () => {
    let auth = '';
    const base = recordedTransport([{ method: 'GET', url: USERINFO_URL, status: 200, body: userinfo() }]);
    const f: typeof fetch = (input, init) => {
      auth = new Headers(init?.headers).get('authorization') ?? '';
      return base.fetch(input, init);
    };
    await googleLogin.create({ fetch: f }).profile({ tokens, fetch: f, config: { clientId: 'c' } });
    expect(auth).toBe(`Bearer ${tokens.accessToken}`);
  });

  it('treats a missing email_verified as unverified', async () => {
    const { email_verified: _omit, ...rest } = userinfo();
    expect((await profileFor(rest)).emailVerified).toBe(false);
  });

  it('treats a non-boolean email_verified as unverified', async () => {
    expect((await profileFor({ ...userinfo(), email_verified: 'true' })).emailVerified).toBe(false);
  });

  it('returns email null when absent', async () => {
    const { email: _email, email_verified: _verified, ...rest } = userinfo();
    const profile = await profileFor(rest);
    expect(profile.email).toBeNull();
    expect(profile.emailVerified).toBe(false);
  });

  it('fails without echoing the token when Google answers an error', async () => {
    const t = recordedTransport([{ method: 'GET', url: USERINFO_URL, status: 401 }]);
    const run = googleLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config: { clientId: 'c' } });
    await expect(run).rejects.toThrow(/google/i);
    await expect(run).rejects.not.toThrow(tokens.accessToken);
  });
});
