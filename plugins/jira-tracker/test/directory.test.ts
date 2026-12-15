import type { ConnectionContext, DirectoryPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { jiraProvider } from '../src/index';

const SITE = 'https://acme.atlassian.net';
const API_TOKEN = `ATATT3${'a'.repeat(30)}`;

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: 'acme.atlassian.net:5b10a2844c20165700ede21g',
  config: { apiBase: SITE, siteUrl: SITE },
  credential: { email: 'mia@example.com', apiToken: API_TOKEN },
};

function directoryOf(exchanges: RecordedExchange[]): { part: DirectoryPart; urls: string[] } {
  const t = recordedTransport(exchanges);
  const urls: string[] = [];
  const spy: typeof fetch = (input, init) => {
    urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return t.fetch(input, init);
  };
  const deps: PluginDeps = {
    config: {},
    fetch: spy,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = jiraProvider.create(deps).directory;
  if (!part) throw new Error('jira has no directory part');
  return { part, urls };
}

const person = (
  accountId: string,
  displayName: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  accountId,
  displayName,
  accountType: 'atlassian',
  active: true,
  ...extra,
});
const mia = person('5b10a2844c20165700ede21g', 'Mia Krystof');
const raj = person('6c21b3955d31276811fef32h', 'Raj Patel');
const appUser = person('app-1', 'Slack for Jira', { accountType: 'app' });
const customer = person('cust-1', 'Help Seeker', { accountType: 'customer' });
const gone = person('gone-1', 'Left Company', { active: false });

const search = (body: unknown, status = 200, query = ''): RecordedExchange => ({
  method: 'GET',
  url: `${SITE}/rest/api/3/users/search?maxResults=100${query}`,
  status,
  body,
});

describe('listUsers', () => {
  it('lists Atlassian people only: no apps, customers or deactivated accounts', async () => {
    const { part } = directoryOf([search([mia, appUser, customer, gone, raj])]);
    await expect(part.listUsers(ctx, { scope: '', limit: 10 })).resolves.toEqual([
      { providerUserId: '5b10a2844c20165700ede21g', login: 'Mia Krystof', displayName: 'Mia Krystof' },
      { providerUserId: '6c21b3955d31276811fef32h', login: 'Raj Patel', displayName: 'Raj Patel' },
    ]);
  });

  it('is bounded by the limit', async () => {
    const { part } = directoryOf([search([mia, raj])]);
    await expect(part.listUsers(ctx, { scope: '', limit: 1 })).resolves.toHaveLength(1);
  });

  it('searches by the typed text, URL-encoded', async () => {
    const { part, urls } = directoryOf([
      {
        method: 'GET',
        url: `${SITE}/rest/api/3/user/search?query=a%22b%25+c&maxResults=100`,
        status: 200,
        body: [mia],
      },
    ]);
    await expect(part.listUsers(ctx, { scope: '', search: 'a"b% c', limit: 10 })).resolves.toHaveLength(1);
    expect(urls).toEqual([`${SITE}/rest/api/3/user/search?query=a%22b%25+c&maxResults=100`]);
  });

  it('a missing "Browse users and groups" permission (403) is reported as unavailable', async () => {
    const { part } = directoryOf([search({ errorMessages: ['forbidden'] }, 403)]);
    await expect(part.listUsers(ctx, { scope: '', limit: 10 })).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('a rate limit is reported as rate limited', async () => {
    const { part } = directoryOf([search({}, 429)]);
    await expect(part.listUsers(ctx, { scope: '', limit: 10 })).rejects.toMatchObject({ code: 'rate_limited' });
  });
});

describe('lookupUser', () => {
  const user = (id: string): string => `${SITE}/rest/api/3/user?accountId=${id}`;

  it('finds a person by account id', async () => {
    const { part } = directoryOf([{ method: 'GET', url: user('5b10a2844c20165700ede21g'), status: 200, body: mia }]);
    await expect(part.lookupUser(ctx, { ref: '5b10a2844c20165700ede21g' })).resolves.toEqual({
      providerUserId: '5b10a2844c20165700ede21g',
      login: 'Mia Krystof',
      displayName: 'Mia Krystof',
    });
  });

  it('is null for an unknown id, an app, a customer and a deactivated account', async () => {
    const { part: missing } = directoryOf([{ method: 'GET', url: user('nobody'), status: 404 }]);
    await expect(missing.lookupUser(ctx, { ref: 'nobody' })).resolves.toBeNull();
    for (const other of [appUser, customer, gone]) {
      const id = String(other.accountId);
      const { part } = directoryOf([{ method: 'GET', url: user(id), status: 200, body: other }]);
      await expect(part.lookupUser(ctx, { ref: id })).resolves.toBeNull();
    }
  });

  it('never sends a ref that is not an account id', async () => {
    const { part, urls } = directoryOf([]);
    await expect(part.lookupUser(ctx, { ref: 'a"b&c=d' })).resolves.toBeNull();
    await expect(part.lookupUser(ctx, { ref: '' })).resolves.toBeNull();
    expect(urls).toEqual([]);
  });

  it('a refused lookup (403) is reported as unavailable', async () => {
    const { part } = directoryOf([{ method: 'GET', url: user('x1'), status: 403 }]);
    await expect(part.lookupUser(ctx, { ref: 'x1' })).rejects.toMatchObject({ code: 'unavailable' });
  });
});
