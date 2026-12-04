import { readFileSync } from 'node:fs';
import type { IdentityPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { githubProvider } from '../src/index';

const API = 'https://api.github.com';
const OAUTH = 'https://github.com/login/oauth/access_token';
const REDIRECT = 'https://desk.test/api/link/github/callback';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

function identityOf(exchanges: RecordedExchange[], config: Record<string, unknown> = {}): IdentityPart {
  const t = recordedTransport(exchanges);
  const deps: PluginDeps = {
    config: { GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csecret', ...config },
    fetch: t.fetch,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const identity = githubProvider.create(deps).identity;
  if (!identity) throw new Error('github has no identity part');
  return identity;
}

describe('startLink', () => {
  it('sends the person to GitHub authorization with the redirect and state', async () => {
    const { url } = await identityOf([]).startLink({ state: 'S1', redirectUri: REDIRECT });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://github.com/login/oauth/authorize');
    expect(u.searchParams.get('client_id')).toBe('cid');
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(u.searchParams.get('state')).toBe('S1');
    expect(u.searchParams.has('prompt')).toBe(false);
  });

  it('startLink sets prompt=select_account when selectAccount', async () => {
    const { url } = await identityOf([]).startLink({ state: 'S1', redirectUri: REDIRECT, selectAccount: true });
    expect(new URL(url).searchParams.get('prompt')).toBe('select_account');
  });

  it('is unavailable when the deployment has no OAuth client', async () => {
    await expect(
      identityOf([], { GITHUB_CLIENT_ID: undefined }).startLink({ state: 'S', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('completeLink', () => {
  const oauth: RecordedExchange = { method: 'POST', url: OAUTH, status: 200, body: fixture('oauth.token.json') };

  it('completeLink returns id and login', async () => {
    const part = identityOf([oauth, { method: 'GET', url: `${API}/user`, status: 200, body: fixture('user.json') }]);
    await expect(part.completeLink({ params: { code: 'c' }, redirectUri: REDIRECT })).resolves.toEqual({
      externalId: '583231',
      login: 'octocat',
    });
  });

  it('refuses a callback with no code, and a code GitHub does not accept', async () => {
    await expect(identityOf([oauth]).completeLink({ params: {}, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'reauth',
    });
    const refused = identityOf([{ method: 'POST', url: OAUTH, status: 200, body: { error: 'bad_verification_code' } }]);
    await expect(refused.completeLink({ params: { code: 'old' }, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'reauth',
      message: 'reauth',
    });
  });

  it('reports a GitHub outage as unavailable', async () => {
    const part = identityOf([{ method: 'POST', url: OAUTH, status: 503, body: 'upstream-text' }]);
    await expect(part.completeLink({ params: { code: 'c' }, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'unavailable',
      message: 'unavailable',
    });
  });
});
