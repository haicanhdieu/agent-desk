import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ConnectionContext, DirectoryPart } from '@agentdesk/plugin-sdk';
import { createBoardPart } from '../src/board';
import { createDirectoryPart } from '../src/directory';
import { fakeBoardProvider, fakeProvider } from '../src/index';
import { FakeStore } from '../src/store';
import { createWebhookPart } from '../src/webhook';

const ctx: ConnectionContext = { connectionId: 'c1', externalId: 'fake-1', config: {}, credential: {} };
const MEMBERS = [
  { providerUserId: 'u-1', login: 'alice', displayName: 'Alice Archer', kind: 'user' as const },
  { providerUserId: 'u-2', login: 'bob', displayName: 'Bob Baker', kind: 'user' as const },
  { providerUserId: 'u-3', login: 'carol', displayName: 'Carol Archer', kind: 'user' as const },
  { providerUserId: 'b-1', login: 'build-bot', displayName: 'Build Bot', kind: 'bot' as const },
  { providerUserId: 'a-1', login: 'some-app', displayName: 'Some App', kind: 'app' as const },
  { providerUserId: 'g-1', login: 'ghost', displayName: 'Deleted user', kind: 'ghost' as const },
];

let store: FakeStore;
let dir: string;
let directory: DirectoryPart;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fake-directory-'));
  store = new FakeStore(dir, () => new Date('2026-11-12T10:00:00Z'));
  await store.setMembers(MEMBERS);
  directory = createDirectoryPart(store);
});

describe('fake directory part', () => {
  it('lists only people, never bots, apps or ghosts, as provider users without a kind', async () => {
    const users = await directory.listUsers(ctx, { scope: '', limit: 50 });
    expect(users).toEqual([
      { providerUserId: 'u-1', login: 'alice', displayName: 'Alice Archer' },
      { providerUserId: 'u-2', login: 'bob', displayName: 'Bob Baker' },
      { providerUserId: 'u-3', login: 'carol', displayName: 'Carol Archer' },
    ]);
  });

  it('bounds the list at the limit', async () => {
    expect(await directory.listUsers(ctx, { scope: '', limit: 2 })).toHaveLength(2);
    expect(await directory.listUsers(ctx, { scope: '', limit: 0 })).toEqual([]);
  });

  it('search narrows by login or display name, ignoring case', async () => {
    const byName = await directory.listUsers(ctx, { scope: '', search: 'ARCHER', limit: 50 });
    expect(byName.map((u) => u.login)).toEqual(['alice', 'carol']);
    const byLogin = await directory.listUsers(ctx, { scope: '', search: 'bo', limit: 50 });
    expect(byLogin.map((u) => u.login)).toEqual(['bob']);
    expect(await directory.listUsers(ctx, { scope: '', search: 'zzz', limit: 50 })).toEqual([]);
  });

  it('a forced failure surfaces as reauthorization or unavailable, and clears', async () => {
    await store.setDirectoryFailure('reauth');
    await expect(directory.listUsers(ctx, { scope: '', limit: 5 })).rejects.toMatchObject({ code: 'reauth' });
    await expect(directory.lookupUser(ctx, { ref: 'alice' })).rejects.toMatchObject({ code: 'reauth' });
    await store.setDirectoryFailure('unavailable');
    await expect(directory.listUsers(ctx, { scope: '', limit: 5 })).rejects.toMatchObject({ code: 'unavailable' });
    await store.setDirectoryFailure(null);
    expect(await directory.listUsers(ctx, { scope: '', limit: 5 })).toHaveLength(3);
  });

  it('the failure switch is seen by a second store on the same dir', async () => {
    await new FakeStore(dir).setDirectoryFailure('unavailable');
    await expect(directory.listUsers(ctx, { scope: '', limit: 5 })).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('looks a person up by provider id or login', async () => {
    const want = { providerUserId: 'u-2', login: 'bob', displayName: 'Bob Baker' };
    expect(await directory.lookupUser(ctx, { ref: 'u-2' })).toEqual(want);
    expect(await directory.lookupUser(ctx, { ref: 'bob' })).toEqual(want);
  });

  it('lookup is null for a bot, an app, a ghost and an unknown ref', async () => {
    for (const ref of ['b-1', 'build-bot', 'a-1', 'g-1', 'ghost', 'nobody']) {
      expect(await directory.lookupUser(ctx, { ref })).toBeNull();
    }
  });

  it('has a default roster of people when none was set', async () => {
    const fresh = createDirectoryPart(new FakeStore(await mkdtemp(join(tmpdir(), 'fake-directory-'))));
    const users = await fresh.listUsers(ctx, { scope: '', limit: 50 });
    expect(users.length).toBeGreaterThan(0);
  });
});

describe('fake providers offer the directory and not identity', () => {
  it.each([
    ['fake', fakeProvider],
    ['fake-board', fakeBoardProvider],
  ])('%s', async (_id, pkg) => {
    expect(pkg.manifest.offers.directory).toBe(true);
    expect(pkg.manifest.offers).not.toHaveProperty('identity');
    const rt = pkg.create({
      config: { FAKE_STATE_DIR: dir },
      fetch: () => Promise.reject(new Error('no network in tests')),
      now: () => new Date('2026-11-12T10:00:00Z'),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    });
    expect(rt.directory).toBeDefined();
    expect(rt).not.toHaveProperty('identity');
  });
});

describe('explicit comment author id', () => {
  const base = { repoPath: 'dev/demo', ticketRef: '#1', body: '/fix' };

  beforeEach(async () => {
    await store.addTicket({ repoPath: 'dev/demo', number: 1, kind: 'issue', title: 'T', labels: [] });
  });

  async function polled() {
    const res = await createBoardPart(store).pollEvents(ctx, {
      boardPath: 'dev/demo',
      cursor: { since: '2000-01-01T00:00:00.000Z', etag: null },
    });
    if (res.kind !== 'events') throw new Error('expected events');
    return res.events;
  }

  it('a polled event carries the explicit authorId, not the author name', async () => {
    await store.addComment({ ...base, author: 'alice', authorId: 'u-1' });
    expect(await polled()).toMatchObject([{ author: 'alice', authorId: 'u-1' }]);
  });

  it('a comment with no authorId yields an event without authorId', async () => {
    await store.addComment({ ...base, author: 'alice' });
    const [event] = await polled();
    expect(event).not.toHaveProperty('authorId');
  });

  it.each(['bot', 'app', 'ghost'] as const)('a %s author yields an event without authorId', async (authorKind) => {
    await store.addComment({ ...base, author: 'x', authorId: 'x-1', authorKind });
    const [event] = await polled();
    expect(event).toMatchObject({ author: 'x' });
    expect(event).not.toHaveProperty('authorId');
  });

  it('the webhook passes authorId through and drops it for a non-user author', async () => {
    const part = createWebhookPart('dev', () => new Date('2026-11-12T10:00:00Z'));
    const raw = (extra: object) =>
      JSON.stringify({
        deliveryId: 'd',
        commentId: 'c',
        repoPath: 'dev/demo',
        ticketRef: '1',
        body: '/fix',
        author: 'alice',
        ...extra,
      });
    const user = await part.parseWebhook({ headers: {}, rawBody: raw({ authorId: 'u-1' }) });
    expect(user?.event.authorId).toBe('u-1');
    const none = await part.parseWebhook({ headers: {}, rawBody: raw({}) });
    expect(none?.event).not.toHaveProperty('authorId');
    const ghost = await part.parseWebhook({ headers: {}, rawBody: raw({ authorId: 'g-1', authorKind: 'ghost' }) });
    expect(ghost?.event).not.toHaveProperty('authorId');
  });
});
