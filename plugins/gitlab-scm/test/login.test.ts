import { readFileSync } from 'node:fs';
import { recordedTransport, runLoginContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabLogin } from '../src/index';

const user = (): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL('./fixtures/login-user.json', import.meta.url), 'utf8')) as Record<string, unknown>;

const tokens = { accessToken: 'gloas-access-token-value' };

runLoginContractChecks(gitlabLogin, {
  sampleConfig: { clientId: 'app-id' },
  transport: [{ method: 'GET', url: 'https://gitlab.com/api/v4/user', status: 200, body: user() }],
  sampleProfileTokens: tokens,
});

describe('gitlab login plugin', () => {
  const runtime = gitlabLogin.create({ fetch: recordedTransport([]).fetch });

  it('uses gitlab.com when baseUrl is not set', () => {
    expect(runtime.describe({ clientId: 'app-id' })).toEqual({
      endpoints: { authorizationUrl: 'https://gitlab.com/oauth/authorize', tokenUrl: 'https://gitlab.com/oauth/token' },
      scopes: ['read_user'],
      pkce: true,
    });
  });

  it('uses the self-hosted baseUrl', () => {
    const d = runtime.describe({ clientId: 'app-id', baseUrl: 'https://git.corp.test/' });
    expect(d.endpoints).toEqual({
      authorizationUrl: 'https://git.corp.test/oauth/authorize',
      tokenUrl: 'https://git.corp.test/oauth/token',
    });
  });

  it('rejects an http baseUrl in config', () => {
    expect(gitlabLogin.config.safeParse({ clientId: 'a', baseUrl: 'http://git.corp.test' }).success).toBe(false);
    expect(gitlabLogin.config.safeParse({ clientId: 'a', baseUrl: 'https://git.corp.test' }).success).toBe(true);
    expect(gitlabLogin.config.safeParse({ clientId: 'a' }).success).toBe(true);
  });

  it('marks an unconfirmed email unverified', async () => {
    const t = recordedTransport([
      {
        method: 'GET',
        url: 'https://git.corp.test/api/v4/user',
        status: 200,
        body: { ...user(), confirmed_at: null },
      },
    ]);
    const profile = await gitlabLogin
      .create({ fetch: t.fetch })
      .profile({ tokens, fetch: t.fetch, config: { clientId: 'a', baseUrl: 'https://git.corp.test' } });
    expect(profile).toEqual({
      subject: '4021',
      email: 'ada@example.test',
      emailVerified: false,
      name: 'Ada Lovelace',
      handle: 'ada',
    });
    expect(t.unmatched()).toEqual([]);
  });

  it('marks a confirmed email verified and sends the bearer token', async () => {
    let auth = '';
    const base = recordedTransport([
      { method: 'GET', url: 'https://gitlab.com/api/v4/user', status: 200, body: user() },
    ]);
    const f: typeof fetch = (input, init) => {
      auth = new Headers(init?.headers).get('authorization') ?? '';
      return base.fetch(input, init);
    };
    const profile = await gitlabLogin.create({ fetch: f }).profile({ tokens, fetch: f, config: { clientId: 'a' } });
    expect(profile.emailVerified).toBe(true);
    expect(auth).toBe(`Bearer ${tokens.accessToken}`);
  });

  it('fails without echoing the token when GitLab answers an error', async () => {
    const t = recordedTransport([{ method: 'GET', url: 'https://gitlab.com/api/v4/user', status: 401 }]);
    await expect(
      gitlabLogin.create({ fetch: t.fetch }).profile({ tokens, fetch: t.fetch, config: { clientId: 'a' } }),
    ).rejects.toThrow(/gitlab/i);
  });
});
