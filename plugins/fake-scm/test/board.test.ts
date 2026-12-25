import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { BoardPart, ConnectionContext, PollResult } from '@agentdesk/plugin-sdk';
import { createBoardPart } from '../src/board';
import { FakeStore } from '../src/store';

let t = Date.parse('2026-11-12T10:00:00Z');
const now = () => new Date((t += 1000));
const ctx: ConnectionContext = { connectionId: 'c1', externalId: 'fake-org-a', config: {}, credential: {} };
const boardPath = 'dev/demo';
const base = { repoPath: boardPath, title: 'T', labels: [] };
let dir: string;
let store: FakeStore;
let board: BoardPart;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fake-board-'));
  store = new FakeStore(dir, now);
  board = createBoardPart(store);
});

describe('fake board part: podEnv (#532)', () => {
  it('hands the pod the connection key, or the pasted token, as FAKE_BOARD_TOKEN', () => {
    expect(board.podEnv?.({ ...ctx, credential: { apiKey: 'fake-secret-k1' } })).toEqual({
      FAKE_BOARD_TOKEN: 'fake-secret-k1',
    });
    expect(board.podEnv?.({ ...ctx, credential: { token: 'fake-secret-t1' } })).toEqual({
      FAKE_BOARD_TOKEN: 'fake-secret-t1',
    });
  });

  it('hands the pod nothing when the connection holds no credential', () => {
    expect(board.podEnv?.(ctx)).toEqual({});
  });
});

function events(res: PollResult) {
  if (res.kind !== 'events') throw new Error('expected events');
  return res;
}

describe('fake board part: polling', () => {
  it('a comment appended by one store is polled through a second store on the same dir', async () => {
    const other = createBoardPart(new FakeStore(dir, now));
    await store.addTicket({ ...base, number: 1, kind: 'issue' });
    const since = new Date(t).toISOString();
    await store.addComment({ repoPath: boardPath, ticketRef: '#1', body: '/fix', author: 'me', authorId: 'me' });
    const res = events(await other.pollEvents(ctx, { boardPath, cursor: { since, etag: null } }));
    expect(res.events).toHaveLength(1);
    expect(res.events[0]).toMatchObject({
      body: '/fix',
      ticketRef: '#1',
      ticketKind: 'issue',
      path: boardPath,
      authorId: 'me',
      authorTrusted: true,
      externalId: 'fake-org-a',
    });
    const again = events(await other.pollEvents(ctx, { boardPath, cursor: res.cursor }));
    expect(again.events).toHaveLength(0);
  });

  it('a comment stored untrusted parses with authorTrusted false', async () => {
    await store.addTicket({ ...base, number: 1, kind: 'issue' });
    const since = new Date(t).toISOString();
    await store.addComment({ repoPath: boardPath, ticketRef: '#1', body: '/fix', author: 'eve', trusted: false });
    const res = events(await board.pollEvents(ctx, { boardPath, cursor: { since, etag: null } }));
    expect(res.events.map((e) => e.authorTrusted)).toEqual([false]);
  });

  it('leaves out comments from other repos and on PR tickets (the code side polls those)', async () => {
    await store.addTicket({ ...base, number: 1, kind: 'issue' });
    await store.addTicket({ ...base, number: 2, kind: 'pr' });
    const since = new Date(t).toISOString();
    await store.addComment({ repoPath: boardPath, ticketRef: '#1', body: 'a', author: 'me' });
    await store.addComment({ repoPath: boardPath, ticketRef: '#2', body: 'b', author: 'me' });
    await store.addComment({ repoPath: 'other/repo', ticketRef: '#1', body: 'c', author: 'me' });
    const res = events(await board.pollEvents(ctx, { boardPath, cursor: { since, etag: null } }));
    expect(res.events.map((e) => e.body)).toEqual(['a']);
  });

  it('a board that also hosts change requests polls the PR comments too, as one GitHub connection does', async () => {
    const both = createBoardPart(store, { includeChangeRequests: true });
    await store.addTicket({ ...base, number: 1, kind: 'issue' });
    await store.addTicket({ ...base, number: 2, kind: 'pr' });
    const since = new Date(t).toISOString();
    await store.addComment({ repoPath: boardPath, ticketRef: '#1', body: 'a', author: 'me' });
    await store.addComment({ repoPath: boardPath, ticketRef: '#2', body: 'b', author: 'me' });
    const res = events(await both.pollEvents(ctx, { boardPath, cursor: { since, etag: null } }));
    expect(res.events.map((e) => e.body)).toEqual(['a', 'b']);
  });

  it('a revoked connection throws reauth on poll', async () => {
    await store.setRevoked('fake-org-a', true);
    await expect(
      board.pollEvents(ctx, { boardPath, cursor: { since: new Date(0).toISOString(), etag: null } }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });
});

describe('fake board part: comments', () => {
  it('comment accepts 12 and #12 and stores the same ticket ref', async () => {
    await store.addTicket({ ...base, number: 12, kind: 'issue' });
    const a = await board.comment(ctx, { boardPath, ref: '12', text: 'one' });
    const b = await board.comment(ctx, { boardPath, ref: '#12', text: 'two' });
    expect(a.commentId).not.toBe(b.commentId);
    expect((await store.listPosted()).map((p) => [p.ticketRef, p.body])).toEqual([
      ['#12', 'one'],
      ['#12', 'two'],
    ]);
  });

  it('a revoked connection throws reauth on comment', async () => {
    await store.setRevoked('fake-org-a', true);
    await expect(board.comment(ctx, { boardPath, ref: '1', text: 'x' })).rejects.toMatchObject({ code: 'reauth' });
    expect(await store.listPosted()).toEqual([]);
  });
});

describe('fake board part: tickets and boards', () => {
  it('getTicket returns the stored ticket for 12 and #12', async () => {
    await store.addTicket({ ...base, number: 12, kind: 'pr', title: 'P', labels: [{ name: 'x', color: 'fff' }] });
    for (const ref of ['12', '#12']) {
      expect(await board.getTicket(ctx, { boardPath, ref })).toEqual({
        ref: '#12',
        kind: 'pr',
        title: 'P',
        url: 'https://localhost:3443/fake/dev/demo/pulls/12',
        labels: [{ name: 'x', color: 'fff' }],
        linkedRefs: [],
      });
    }
  });

  it('a key style ticket is shown as given', async () => {
    await store.addTicket({ ...base, number: 12, kind: 'issue', refStyle: 'key' });
    expect((await board.getTicket(ctx, { boardPath, ref: 'FB-12' })).ref).toBe('FB-12');
    expect((await board.getTicket(ctx, { boardPath, ref: '12' })).ref).toBe('FB-12');
  });

  it('an unknown ticket is not_found', async () => {
    await expect(board.getTicket(ctx, { boardPath, ref: '#99' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(board.getTicket(ctx, { boardPath, ref: 'junk' })).rejects.toMatchObject({ code: 'not_found' });
  });

  describe('linkedRefs', () => {
    it("a PR's linkedRefs is its own linked plus the issues whose linked lists it", async () => {
      await store.addTicket({ ...base, number: 10, kind: 'pr', linked: [3] });
      await store.addTicket({ ...base, number: 4, kind: 'issue', linked: [10] });
      await store.addTicket({ ...base, number: 5, kind: 'issue', linked: [99] });
      expect((await board.getTicket(ctx, { boardPath, ref: '#10' })).linkedRefs).toEqual(['#3', '#4']);
    });

    it("an issue's linkedRefs is [] even with linked", async () => {
      await store.addTicket({ ...base, number: 4, kind: 'issue', linked: [10] });
      await store.addTicket({ ...base, number: 10, kind: 'pr', linked: [4] });
      expect((await board.getTicket(ctx, { boardPath, ref: '#4' })).linkedRefs).toEqual([]);
    });

    it('an issue in another repo never links', async () => {
      await store.addTicket({ ...base, number: 10, kind: 'pr' });
      await store.addTicket({ ...base, repoPath: 'other/repo', number: 4, kind: 'issue', linked: [10] });
      expect((await board.getTicket(ctx, { boardPath, ref: '#10' })).linkedRefs).toEqual([]);
    });
  });

  it('listBoards lists the demo repos with their open issue counts', async () => {
    await store.addTicket({ ...base, number: 1, kind: 'issue' });
    await store.addTicket({ ...base, number: 2, kind: 'issue' });
    await store.addTicket({ ...base, number: 3, kind: 'pr' });
    expect(await board.listBoards(ctx)).toEqual([
      { path: 'dev/demo', name: 'dev/demo', openTickets: 2 },
      { path: 'dev/demo-2', name: 'dev/demo-2', openTickets: 0 },
      { path: 'dev/demo-3', name: 'dev/demo-3', openTickets: 0 },
    ]);
  });
});

describe('fake board part: a pull request ticket link', () => {
  it('getTicket gives a PR an https link on the fake hosts port', async () => {
    await store.addTicket({ ...base, number: 12, kind: 'pr', title: 'P' });
    const https = createBoardPart(store, { hostsPort: 3555 });
    expect((await https.getTicket(ctx, { boardPath, ref: '12' })).url).toBe(
      'https://localhost:3555/fake/dev/demo/pulls/12',
    );
  });
});
