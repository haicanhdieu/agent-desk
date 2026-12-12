import { readFileSync } from 'node:fs';
import type { BoardPart, ConnectionContext, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { jiraProvider } from '../src/index';

const SITE = 'https://acme.atlassian.net';
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '5b10a2844c20165700ede21g',
  config: { apiBase: SITE, siteUrl: SITE },
  credential: { email: 'mia@example.com', apiToken: `ATATT3${'a'.repeat(30)}` },
};

interface Call {
  method: string;
  url: string;
  body: unknown;
  authorization: string | undefined;
}

function boardOf(exchanges: RecordedExchange[]): { board: BoardPart; calls: Call[] } {
  const t = recordedTransport(exchanges);
  const calls: Call[] = [];
  const spy: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      authorization: headers.get('authorization') ?? undefined,
    });
    return t.fetch(input, init);
  };
  const deps: PluginDeps = {
    config: {},
    fetch: spy,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const board = jiraProvider.create(deps).board;
  if (!board) throw new Error('jira has no board part');
  return { board, calls };
}

describe('listBoards', () => {
  it('listBoards lists projects with open counts', async () => {
    const { board, calls } = boardOf([
      { method: 'GET', url: /\/rest\/api\/3\/project\/search\?/, status: 200, body: fixture('projects.json') },
      { method: 'POST', url: `${SITE}/rest/api/3/search/approximate-count`, status: 200, body: { count: 4 } },
    ]);
    await expect(board.listBoards(ctx)).resolves.toEqual([
      { path: 'EX', name: 'Example', openTickets: 4 },
      { path: 'ABC', name: 'Alpha Beta Core', openTickets: 4 },
    ]);
    const counts = calls.filter((c) => c.method === 'POST').map((c) => (c.body as { jql: string }).jql);
    expect(counts).toEqual(['project = "EX" AND statusCategory != Done', 'project = "ABC" AND statusCategory != Done']);
    expect(calls[0]?.authorization).toBe(
      `Basic ${Buffer.from(`mia@example.com:${ctx.credential.apiToken}`).toString('base64')}`,
    );
  });

  const manyProjects = (n: number): unknown => ({
    isLast: true,
    values: Array.from({ length: n }, (_, i) => ({ key: `P${i}`, name: `Project ${i}` })),
  });

  it('counts at most 25 projects and leaves the rest with an unknown count', async () => {
    const { board, calls } = boardOf([
      { method: 'GET', url: /\/rest\/api\/3\/project\/search\?/, status: 200, body: manyProjects(60) },
      { method: 'POST', url: `${SITE}/rest/api/3/search/approximate-count`, status: 200, body: { count: 1 } },
    ]);
    const boards = await board.listBoards(ctx);
    expect(boards).toHaveLength(60);
    expect(boards.filter((b) => b.openTickets === 1)).toHaveLength(25);
    expect(boards.slice(25).every((b) => b.openTickets === null)).toBe(true);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(25);
  });

  it('stops counting once Jira rate limits, but still lists every project', async () => {
    const { board, calls } = boardOf([
      { method: 'GET', url: /\/rest\/api\/3\/project\/search\?/, status: 200, body: manyProjects(25) },
      { method: 'POST', url: `${SITE}/rest/api/3/search/approximate-count`, status: 429 },
    ]);
    const boards = await board.listBoards(ctx);
    expect(boards).toHaveLength(25);
    expect(boards.every((b) => b.openTickets === null)).toBe(true);
    expect(calls.filter((c) => c.method === 'POST').length).toBeLessThanOrEqual(5);
  });

  it('keeps a project listed with an unknown count when counting fails', async () => {
    const { board } = boardOf([
      { method: 'GET', url: /\/rest\/api\/3\/project\/search\?/, status: 200, body: fixture('projects.json') },
      { method: 'POST', url: `${SITE}/rest/api/3/search/approximate-count`, status: 500 },
    ]);
    const boards = await board.listBoards(ctx);
    expect(boards.map((b) => b.openTickets)).toEqual([null, null]);
  });
});

describe('pollEvents', () => {
  const cursor = { since: '2026-11-10T00:00:00.000Z', etag: null };

  it('pollEvents uses JQL updated since cursor and returns only newer comments', async () => {
    const { board, calls } = boardOf([
      { method: 'POST', url: `${SITE}/rest/api/3/search/jql`, status: 200, body: fixture('search.comments.json') },
    ]);
    const result = await board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    const sent = calls[0]?.body as { jql: string; fields: string[] };
    expect(sent.jql).toBe(`project = "ABC" AND updated >= ${Date.parse(cursor.since)} ORDER BY updated ASC`);
    expect(sent.fields).toContain('comment');
    expect(result).toEqual({
      kind: 'events',
      events: [
        {
          deliveryId: 'poll-10100',
          commentId: '10100',
          externalId: ctx.externalId,
          path: 'ABC',
          ticketRef: 'ABC-12',
          ticketKind: 'issue',
          body: 'Please look at this',
          author: 'Mia Krystof',
          authorId: '5b10a2844c20165700ede21g',
          authorIsDesk: true,
          authorTrusted: true,
          createdAt: '2026-11-12T09:00:00.000Z',
        },
      ],
      cursor: { since: '2026-11-12T09:05:00.000Z', etag: null },
    });
  });

  it('reads the issue comments when the search result carries fewer than its total (Jira truncates busy issues)', async () => {
    const search = fixture('search.comments.json') as {
      issues: { fields: { comment: { total: number; comments: unknown[] } } }[];
    };
    const truncated = search.issues[0]!.fields.comment;
    truncated.total = 3;
    truncated.comments = truncated.comments.slice(0, 1);
    const { board, calls } = boardOf([
      { method: 'POST', url: `${SITE}/rest/api/3/search/jql`, status: 200, body: search },
      {
        method: 'GET',
        url: /\/rest\/api\/3\/issue\/ABC-12\/comment\?/,
        status: 200,
        body: {
          comments: [
            {
              id: '10100',
              author: { accountId: 'a1', displayName: 'Mia Krystof', accountType: 'atlassian' },
              body: 'Newest, missing from the search result',
              created: '2026-11-12T09:00:00.000+0000',
            },
          ],
        },
      },
    ]);
    const result = await board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    expect(result.kind === 'events' && result.events.map((e) => e.commentId)).toEqual(['10100']);
    const fetched = calls.find((c) => c.method === 'GET');
    expect(fetched?.url).toContain('orderBy=-created');
  });

  it('a commenter named like the bot but with another account id is not the desk; the connection account is', async () => {
    const search = fixture('search.comments.json') as {
      issues: { fields: { comment: { comments: { author: unknown }[] } } }[];
    };
    const [older, newer] = search.issues[0]!.fields.comment.comments;
    older!.author = { accountId: 'impostor', displayName: 'agentdesk[bot]', accountType: 'atlassian' };
    newer!.author = { accountId: 'bot-account-1', displayName: 'Desk', accountType: 'app' };
    const { board } = boardOf([{ method: 'POST', url: `${SITE}/rest/api/3/search/jql`, status: 200, body: search }]);
    const result = await board.pollEvents(
      { ...ctx, externalId: 'acme.atlassian.net:bot-account-1' },
      { boardPath: 'ABC', cursor: { since: '2026-10-01T00:00:00.000Z', etag: null } },
    );
    const events = result.kind === 'events' ? result.events : [];
    expect(events.map((e) => [e.author, e.authorIsDesk])).toEqual([
      ['agentdesk[bot]', false],
      ['Desk', true],
    ]);
  });

  it('gives an app or customer author no authorId', async () => {
    const search = fixture('search.comments.json') as {
      issues: { fields: { comment: { comments: { author: unknown }[] } } }[];
    };
    const [older, newer] = search.issues[0]!.fields.comment.comments;
    older!.author = { accountId: 'app-1', displayName: 'Slack for Jira', accountType: 'app' };
    newer!.author = { accountId: 'cust-1', displayName: 'Help Seeker', accountType: 'customer' };
    const { board } = boardOf([{ method: 'POST', url: `${SITE}/rest/api/3/search/jql`, status: 200, body: search }]);
    const result = await board.pollEvents(ctx, {
      boardPath: 'ABC',
      cursor: { since: '2026-10-01T00:00:00.000Z', etag: null },
    });
    const events = result.kind === 'events' ? result.events : [];
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(e).not.toHaveProperty('authorId');
  });

  it('does not fetch the comments again when the search result is complete', async () => {
    const { board, calls } = boardOf([
      { method: 'POST', url: `${SITE}/rest/api/3/search/jql`, status: 200, body: fixture('search.comments.json') },
    ]);
    await board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    expect(calls.filter((c) => c.method === 'GET')).toEqual([]);
  });

  it('401 → reauth', async () => {
    const { board } = boardOf([{ method: 'POST', url: `${SITE}/rest/api/3/search/jql`, status: 401 }]);
    await expect(board.pollEvents(ctx, { boardPath: 'ABC', cursor })).rejects.toMatchObject({ code: 'reauth' });
  });

  it('a 400 is unavailable without provider text, and a 429 carries Retry-After', async () => {
    const gone = boardOf([{ method: 'POST', url: `${SITE}/rest/api/3/search/jql`, status: 400 }]);
    await expect(gone.board.pollEvents(ctx, { boardPath: 'ABC', cursor })).rejects.toMatchObject({
      code: 'unavailable',
      message: 'unavailable',
    });
    const limited = boardOf([
      { method: 'POST', url: `${SITE}/rest/api/3/search/jql`, status: 429, headers: { 'retry-after': '30' } },
    ]);
    await expect(limited.board.pollEvents(ctx, { boardPath: 'ABC', cursor })).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfter: '2026-11-12T10:00:30.000Z',
    });
  });

  it('refuses a board path that is not a project key before any request', async () => {
    const { board, calls } = boardOf([]);
    await expect(board.pollEvents(ctx, { boardPath: 'A" OR 1=1', cursor })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(calls).toEqual([]);
  });
});

describe('getTicket and comment', () => {
  it('reads the summary, labels and browse url of an issue', async () => {
    const { board } = boardOf([
      { method: 'GET', url: /\/rest\/api\/3\/issue\/ABC-12\?/, status: 200, body: fixture('issue.json') },
    ]);
    await expect(board.getTicket(ctx, { boardPath: 'ABC', ref: 'ABC-12' })).resolves.toEqual({
      ref: 'ABC-12',
      kind: 'issue',
      title: 'Login page returns 500',
      url: `${SITE}/browse/ABC-12`,
      labels: [
        { name: 'backend', color: '' },
        { name: 'urgent', color: '' },
      ],
      linkedRefs: [],
    });
  });

  it('posts a comment as ADF built from plain text', async () => {
    const { board, calls } = boardOf([
      { method: 'POST', url: `${SITE}/rest/api/3/issue/ABC-12/comment`, status: 201, body: { id: '10200' } },
    ]);
    await expect(board.comment(ctx, { boardPath: 'ABC', ref: 'ABC-12', text: 'Done' })).resolves.toEqual({
      commentId: '10200',
    });
    expect(calls[0]?.body).toEqual({
      body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Done' }] }] },
    });
  });

  it('refuses a ref that is not an issue key before any request', async () => {
    const { board, calls } = boardOf([]);
    await expect(board.getTicket(ctx, { boardPath: 'ABC', ref: '../../myself' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(board.comment(ctx, { boardPath: 'ABC', ref: 'abc-1', text: 'x' })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(calls).toEqual([]);
  });

  it('a connection with no stored credential has to reconnect', async () => {
    const { board } = boardOf([]);
    await expect(board.listBoards({ ...ctx, credential: {} })).rejects.toMatchObject({ code: 'reauth' });
  });

  it('a connection whose stored site is not an Atlassian host is refused', async () => {
    const { board } = boardOf([]);
    await expect(
      board.listBoards({ ...ctx, config: { apiBase: 'https://evil.test', siteUrl: 'https://evil.test' } }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});
