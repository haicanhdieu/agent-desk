import { readFileSync } from 'node:fs';
import type { IdentityPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { jiraProvider } from '../src/index';

const OAUTH = 'https://auth.atlassian.com/oauth/token';
const ME = 'https://api.atlassian.com/me';
const REDIRECT = 'https://desk.test/api/link/jira/callback';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

function identityOf(exchanges: RecordedExchange[], config: Record<string, unknown> = {}): IdentityPart {
  const t = recordedTransport(exchanges);
  const deps: PluginDeps = {
    config: { JIRA_CLIENT_ID: 'cid', JIRA_CLIENT_SECRET: 'csecret', ...config },
    fetch: t.fetch,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const identity = jiraProvider.create(deps).identity;
  if (!identity) throw new Error('jira has no identity part');
  return identity;
}

describe('startLink', () => {
  it('sends the person to Atlassian authorization with a read-only profile scope', async () => {
    const { url } = await identityOf([]).startLink({ state: 'S1', redirectUri: REDIRECT });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://auth.atlassian.com/authorize');
    expect(u.searchParams.get('client_id')).toBe('cid');
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(u.searchParams.get('state')).toBe('S1');
    expect(u.searchParams.get('scope')).toBe('read:me');
    expect(u.searchParams.get('audience')).toBe('api.atlassian.com');
  });

  it('is unavailable when the deployment has no OAuth client', async () => {
    await expect(
      identityOf([], { JIRA_CLIENT_ID: undefined }).startLink({ state: 'S', redirectUri: REDIRECT }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('completeLink', () => {
  const oauth: RecordedExchange = { method: 'POST', url: OAUTH, status: 200, body: fixture('oauth.token.json') };
  const me: RecordedExchange = {
    method: 'GET',
    url: ME,
    status: 200,
    body: { account_id: '5b10a2844c20165700ede21g', name: 'Mia Krystof', email: 'mia@example.com' },
  };

  it('completeLink returns accountId and display name', async () => {
    await expect(
      identityOf([oauth, me]).completeLink({ params: { code: 'c' }, redirectUri: REDIRECT }),
    ).resolves.toEqual({ externalId: '5b10a2844c20165700ede21g', login: 'Mia Krystof' });
  });

  it('refuses a callback with no code, and a code Atlassian does not accept', async () => {
    await expect(identityOf([oauth]).completeLink({ params: {}, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'reauth',
    });
    const refused = identityOf([{ method: 'POST', url: OAUTH, status: 403, body: { error: 'invalid_grant' } }]);
    await expect(refused.completeLink({ params: { code: 'old' }, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'reauth',
      message: 'reauth',
    });
  });

  it('reports an Atlassian outage as unavailable', async () => {
    const part = identityOf([{ method: 'POST', url: OAUTH, status: 503, body: 'upstream-text' }]);
    await expect(part.completeLink({ params: { code: 'c' }, redirectUri: REDIRECT })).rejects.toMatchObject({
      code: 'unavailable',
      message: 'unavailable',
    });
  });
});
