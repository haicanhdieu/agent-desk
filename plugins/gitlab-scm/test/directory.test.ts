import { readFileSync } from 'node:fs';
import type { ConnectionContext, DirectoryPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { deskUserIdOf, isDeskUser } from '../src/directory';
import { gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '1',
  config: {},
  credential: { token: 'glpat-aaaaaaaaaaaaaaaaaaaa' },
};

function directoryOf(exchanges: RecordedExchange[]): { part: DirectoryPart; sent: string[] } {
  const t = recordedTransport(exchanges);
  const sent: string[] = [];
  const deps: PluginDeps = {
    config: {},
    fetch: (input, init) => {
      sent.push(String(input));
      return t.fetch(input, init);
    },
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = gitlabProvider.create(deps).directory;
  if (!part) throw new Error('gitlab has no directory part');
  return { part, sent };
}

const get = (url: string | RegExp, body: unknown, status = 200): RecordedExchange => ({
  method: 'GET',
  url,
  status,
  body,
});

const member = (id: number, username: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  username,
  name: `Name ${username}`,
  state: 'active',
  access_level: 30,
  ...over,
});

const john = { providerUserId: '1', login: 'john_smith', displayName: 'John Smith' };
const raymond = { providerUserId: '2', login: 'raymond_smith', displayName: 'Raymond Smith' };

describe('listUsers', () => {
  it('lists the members of the groups and projects the token reaches, each person once', async () => {
    const { part } = directoryOf([
      get(/\/groups\?/, [{ id: 10 }]),
      get(/\/projects\?/, [{ id: 3 }]),
      get(/\/groups\/10\/members\/all\?/, fixture('project.members.json')),
      get(/\/projects\/3\/members\/all\?/, [member(2, 'raymond_smith', { name: 'Raymond Smith' }), member(4, 'ada')]),
    ]);
    await expect(part.listUsers(ctx, { scope: '', limit: 10 })).resolves.toEqual([
      john,
      raymond,
      { providerUserId: '4', login: 'ada', displayName: 'Name ada' },
    ]);
  });

  it('returns at most the limit', async () => {
    const { part } = directoryOf([
      get(/\/groups\?/, [{ id: 10 }]),
      get(/\/projects\?/, []),
      get(/\/groups\/10\/members\/all\?/, fixture('project.members.json')),
    ]);
    await expect(part.listUsers(ctx, { scope: '', limit: 1 })).resolves.toEqual([john]);
  });

  it('leaves out bots, ghosts and people who cannot sign in', async () => {
    const { part } = directoryOf([
      get(/\/groups\?/, []),
      get(/\/projects\?/, [{ id: 3 }]),
      get(/\/projects\/3\/members\/all\?/, [
        member(1, 'john_smith', { name: 'John Smith' }),
        member(5, 'project_3_bot_abc123'),
        member(6, 'group_10_bot_abc123'),
        member(7, 'ghost'),
        member(8, 'blocked_one', { state: 'blocked' }),
        member(9, 'flagged_bot', { bot: true }),
      ]),
    ]);
    await expect(part.listUsers(ctx, { scope: '', limit: 10 })).resolves.toEqual([john]);
  });

  it('sends the search text URL-encoded, never as part of the path', async () => {
    const { part, sent } = directoryOf([
      get(/\/groups\?/, []),
      get(/\/projects\?/, [{ id: 3 }]),
      get(/\/projects\/3\/members\/all\?/, []),
    ]);
    await part.listUsers(ctx, { scope: '', search: 'a"b%c&x=1', limit: 5 });
    const request = sent.find((u) => u.includes('/members/all'));
    expect(request).toContain('query=a%22b%25c%26x%3D1');
    expect(new URL(request ?? '').searchParams.get('query')).toBe('a"b%c&x=1');
  });

  it('asks the token owner to reconnect when GitLab refuses the token', async () => {
    const { part } = directoryOf([get(/\/groups\?/, { message: '401 Unauthorized' }, 401)]);
    await expect(part.listUsers(ctx, { scope: '', limit: 5 })).rejects.toMatchObject({ code: 'reauth' });
  });
});

describe('lookupUser', () => {
  const user = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 1,
    username: 'john_smith',
    name: 'John Smith',
    state: 'active',
    ...over,
  });

  it('finds a person by username', async () => {
    const { part, sent } = directoryOf([get(/\/users\?/, [user()])]);
    await expect(part.lookupUser(ctx, { ref: 'john_smith' })).resolves.toEqual(john);
    expect(new URL(sent[0] ?? '').searchParams.get('username')).toBe('john_smith');
  });

  it('finds a person by numeric id', async () => {
    const { part } = directoryOf([get(`${API}/users/1`, user())]);
    await expect(part.lookupUser(ctx, { ref: '1' })).resolves.toEqual(john);
  });

  it('encodes the typed text, so it cannot change the request path', async () => {
    const { part, sent } = directoryOf([get(/\/users\?/, [])]);
    await expect(part.lookupUser(ctx, { ref: '../x?y=1&admin=true' })).resolves.toBeNull();
    expect(new URL(sent[0] ?? '').pathname).toBe('/api/v4/users');
    expect(new URL(sent[0] ?? '').searchParams.get('username')).toBe('../x?y=1&admin=true');
  });

  it('is null for a missing user, a ghost, a bot and a blocked person', async () => {
    await expect(directoryOf([get(/\/users\?/, [])]).part.lookupUser(ctx, { ref: 'nobody' })).resolves.toBeNull();
    await expect(
      directoryOf([get(`${API}/users/404`, {}, 404)]).part.lookupUser(ctx, { ref: '404' }),
    ).resolves.toBeNull();
    await expect(
      directoryOf([get(`${API}/users/7`, user({ id: 7, username: 'ghost' }))]).part.lookupUser(ctx, { ref: '7' }),
    ).resolves.toBeNull();
    await expect(
      directoryOf([get(/\/users\?/, [user({ id: 5, username: 'project_3_bot_x', bot: true })])]).part.lookupUser(ctx, {
        ref: 'project_3_bot_x',
      }),
    ).resolves.toBeNull();
    await expect(
      directoryOf([get(`${API}/users/8`, user({ id: 8, state: 'blocked' }))]).part.lookupUser(ctx, { ref: '8' }),
    ).resolves.toBeNull();
  });

  it('is a provider fault when the body is not a user', async () => {
    const { part } = directoryOf([get(`${API}/users/1`, { nope: true })]);
    await expect(part.lookupUser(ctx, { ref: '1' })).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('isDeskUser', () => {
  it('matches the connection account by user id', () => {
    expect(isDeskUser({ id: 7, username: 'desk' }, '7')).toBe(true);
    expect(isDeskUser({ id: 8, username: 'desk' }, '7')).toBe(false);
    expect(isDeskUser(null, '7')).toBe(false);
    expect(isDeskUser({ id: 7, username: 'desk' }, undefined)).toBe(false);
  });
});

describe('deskUserIdOf', () => {
  it('is the externalId for a personal or service account', () => {
    expect(deskUserIdOf({ externalId: '7', config: {} })).toBe('7');
  });

  it('is the saved user id for a project or group token, and none when absent', () => {
    expect(deskUserIdOf({ externalId: 'project:42', config: { userId: '99' } })).toBe('99');
    expect(deskUserIdOf({ externalId: 'group:5', config: { userId: '98' } })).toBe('98');
    expect(deskUserIdOf({ externalId: 'project:42', config: {} })).toBeUndefined();
    expect(deskUserIdOf({ externalId: 'project:42' })).toBeUndefined();
    expect(deskUserIdOf({ externalId: 'project:42', config: { userId: 99 } })).toBeUndefined();
  });

  it('never matches a person named like the bot', () => {
    const id = deskUserIdOf({ externalId: 'project:42', config: { userId: '99' } });
    expect(isDeskUser({ id: 99, username: 'project_42_bot_abc' }, id)).toBe(true);
    expect(isDeskUser({ id: 5, username: 'project_42_bot_abc' }, id)).toBe(false);
    const missing = deskUserIdOf({ externalId: 'project:42', config: {} });
    expect(isDeskUser({ id: 5, username: 'project_42_bot_abc', bot: true }, missing)).toBe(false);
  });
});
