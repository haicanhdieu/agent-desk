import type { ConnectionContext, DirectoryPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { trelloProvider } from '../src/index';

const API = 'https://api.trello.com/1';
const B1 = '5f1a2b3c4d5e6f7a8b9c0d1e';
const B2 = '5f1a2b3c4d5e6f7a8b9c0d1f';

interface Seen {
  url: string;
  authorization: string;
}

function directoryOf(exchanges: RecordedExchange[]): { part: DirectoryPart; seen: Seen[] } {
  const t = recordedTransport(exchanges);
  const seen: Seen[] = [];
  const deps: PluginDeps = {
    config: {},
    fetch: (input, init) => {
      seen.push({
        url: String(input),
        authorization: ((init?.headers ?? {}) as Record<string, string>).authorization ?? '',
      });
      return t.fetch(input, init);
    },
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = trelloProvider.create(deps).directory;
  if (!part) throw new Error('trello has no directory part');
  return { part, seen };
}

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '5e1a2b3c4d5e6f7a8b9c0001',
  config: {},
  credential: { apiKey: 'k'.repeat(32), token: `ATTA${'a'.repeat(64)}` },
};

const jane = { id: '5e1a2b3c4d5e6f7a8b9c0001', username: 'jdoe', fullName: 'Jane Doe' };
const alex = { id: '5e1a2b3c4d5e6f7a8b9c0002', username: 'asmith', fullName: 'Alex Smith' };
const nameless = { id: '5e1a2b3c4d5e6f7a8b9c0003', username: 'quiet', fullName: '' };

const get = (url: string | RegExp, body: unknown, status = 200): RecordedExchange => ({
  method: 'GET',
  url,
  status,
  body,
});
const boards = get(/^https:\/\/api\.trello\.com\/1\/members\/me\/boards\?/, [{ id: B1 }, { id: B2 }]);
const members = (board: string, body: unknown): RecordedExchange =>
  get(new RegExp(`^${API}/boards/${board}/members\\?`), body);

describe('listUsers', () => {
  it('lists the members of every open board the token reaches, once each', async () => {
    const { part } = directoryOf([boards, members(B1, [jane, alex]), members(B2, [alex, nameless])]);
    await expect(part.listUsers(ctx, { scope: '', limit: 10 })).resolves.toEqual([
      { providerUserId: jane.id, login: 'jdoe', displayName: 'Jane Doe' },
      { providerUserId: alex.id, login: 'asmith', displayName: 'Alex Smith' },
      { providerUserId: nameless.id, login: 'quiet', displayName: 'quiet' },
    ]);
  });

  it('lists only the named board when a scope is given', async () => {
    const { part, seen } = directoryOf([members(B2, [alex])]);
    await expect(part.listUsers(ctx, { scope: B2, limit: 10 })).resolves.toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toContain(`/boards/${B2}/members?`);
  });

  it('is bounded by the limit and stops asking once it is reached', async () => {
    const { part, seen } = directoryOf([boards, members(B1, [jane, alex])]);
    await expect(part.listUsers(ctx, { scope: '', limit: 1 })).resolves.toHaveLength(1);
    expect(seen).toHaveLength(2);
  });

  it('filters by the search text on username and full name, ignoring case', async () => {
    const { part } = directoryOf([boards, members(B1, [jane, alex]), members(B2, [])]);
    await expect(part.listUsers(ctx, { scope: '', search: 'SMITH', limit: 10 })).resolves.toEqual([
      { providerUserId: alex.id, login: 'asmith', displayName: 'Alex Smith' },
    ]);
  });

  it('sends the credential in a header, never in the URL', async () => {
    const { part, seen } = directoryOf([boards, members(B1, []), members(B2, [])]);
    await part.listUsers(ctx, { scope: '', limit: 5 });
    expect(seen.every((s) => !s.url.includes('ATTA'))).toBe(true);
    expect(seen[0]?.authorization).toContain('oauth_token="ATTA');
  });

  it('refuses a scope that is not a board id without calling Trello', async () => {
    const { part, seen } = directoryOf([]);
    await expect(part.listUsers(ctx, { scope: '../x', limit: 5 })).rejects.toMatchObject({ code: 'not_found' });
    expect(seen).toEqual([]);
  });

  it('asks the owner to reconnect when Trello refuses the credential', async () => {
    const { part } = directoryOf([get(/\/members\/me\/boards\?/, 'invalid token', 401)]);
    await expect(part.listUsers(ctx, { scope: '', limit: 5 })).rejects.toMatchObject({ code: 'reauth' });
  });
});

describe('lookupUser', () => {
  it('finds a member by username', async () => {
    const { part } = directoryOf([get(new RegExp(`^${API}/members/jdoe\\?`), jane)]);
    await expect(part.lookupUser(ctx, { ref: 'jdoe' })).resolves.toEqual({
      providerUserId: jane.id,
      login: 'jdoe',
      displayName: 'Jane Doe',
    });
  });

  it('finds a member by id', async () => {
    const { part, seen } = directoryOf([get(new RegExp(`^${API}/members/${alex.id}\\?`), alex)]);
    await expect(part.lookupUser(ctx, { ref: alex.id })).resolves.toMatchObject({ login: 'asmith' });
    expect(seen[0]?.url).toContain(`/members/${alex.id}?`);
  });

  it('returns null when Trello does not know the member', async () => {
    const { part } = directoryOf([get(/\/members\/nobody\?/, 'not found', 404)]);
    await expect(part.lookupUser(ctx, { ref: 'nobody' })).resolves.toBeNull();
  });

  it('never sends a reference that is not a username or an id', async () => {
    const { part, seen } = directoryOf([]);
    await expect(part.lookupUser(ctx, { ref: '../members/me' })).resolves.toBeNull();
    await expect(part.lookupUser(ctx, { ref: 'me' })).resolves.toBeNull();
    expect(seen).toEqual([]);
  });
});
