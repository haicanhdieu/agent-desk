import { readFileSync } from 'node:fs';
import type { IdentityPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';
const OAUTH = 'https://gitlab.com/oauth/token';
const REDIRECT = 'https://desk.test/api/link/gitlab/callback';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

function identityOf(exchanges: RecordedExchange[], config: Record<string, unknown> = {}): IdentityPart {
  const t = recordedTransport(exchanges);
  const deps: PluginDeps = {
    config: { GITLAB_CLIENT_ID: 'cid', GITLAB_CLIENT_SECRET: 'csecret', ...config },
    fetch: t.fetch,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const identity = gitlabProvider.create(deps).identity;
  if (!identity) throw new Error('gitlab has no identity part');
  return identity;
}

describe('startLink', () => {
  it('sends the person to GitLab authorization with the redirect, state and a read-only scope', async () => {
    const { url } = await identityOf([]).startLink({ state: 'S1', redirectUri: REDIRECT });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://gitlab.com/oauth/authorize');
    expect(u.searchParams.get('client_id')).toBe('cid');
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(u.searchParams.get('state')).toBe('S1');
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('scope')).toBe('read_user');
  });

  it('is unavailable when the deployment has no OAuth client', async () => {
    await expect(
      identityOf([], { GITLAB_CLIENT_ID: undefined }).startLink({ state: 'S', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('completeLink', () => {
  const oauth: RecordedExchange = { method: 'POST', url: OAUTH, status: 200, body: fixture('oauth.token.json') };

  it('completeLink returns id and username', async () => {
    const part = identityOf([oauth, { method: 'GET', url: `${API}/user`, status: 200, body: fixture('user.json') }]);
    await expect(part.completeLink({ params: { code: 'c' }, redirectUri: REDIRECT })).resolves.toEqual({
      externalId: '1',
      login: 'john_smith',
    });
  });

  it('refuses a callback with no code, and a code GitLab does not accept', async () => {
    await expect(identityOf([oauth]).completeLink({ params: {}, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'reauth',
    });
    const refused = identityOf([{ method: 'POST', url: OAUTH, status: 400, body: { error: 'invalid_grant' } }]);
    await expect(refused.completeLink({ params: { code: 'old' }, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'reauth',
      message: 'reauth',
    });
  });

  it('reports a GitLab outage as unavailable', async () => {
    const part = identityOf([{ method: 'POST', url: OAUTH, status: 503, body: 'upstream-text' }]);
    await expect(part.completeLink({ params: { code: 'c' }, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'unavailable',
      message: 'unavailable',
    });
  });
});
