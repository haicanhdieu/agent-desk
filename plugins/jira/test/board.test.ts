import { readFileSync } from 'node:fs';
import type { BoardPart, ConnectionContext, PluginDeps, PollResult } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { JiraClient, isForbidden, type Target } from '../src/client';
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

function boardOf(
  exchanges: RecordedExchange[],
  respond?: (call: Call, n: number) => Response | undefined,
): { board: BoardPart; calls: Call[] } {
  const t = recordedTransport(exchanges);
  const calls: Call[] = [];
  const spy: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: (init?.method ?? 'GET').toUpperCase(),
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      authorization: headers.get('authorization') ?? undefined,
    };
    calls.push(call);
    const scripted = respond?.(call, calls.length);
    return scripted ? Promise.resolve(scripted) : t.fetch(input, init);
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

describe('client failures', () => {
  const NOW = new Date('2026-11-12T10:00:00Z');
  const target: Target = { apiBase: SITE, authorization: 'Basic abc' };
  const clientOf = (
    exchanges: RecordedExchange[],
    random: () => number = () => 0,
  ): { client: JiraClient; calls: string[] } => {
    const t = recordedTransport(exchanges);
    const calls: string[] = [];
    const deps: PluginDeps = {
      config: {},
      fetch: (input, init) => {
        calls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        return t.fetch(input, init);
      },
      now: () => NOW,
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    return { client: new JiraClient(deps, {}, { random }), calls };
  };
  const myselfWith = (status: number, headers?: Record<string, string>): RecordedExchange[] => [
    { method: 'GET', url: `${SITE}/rest/api/3/myself`, status, ...(headers ? { headers } : {}) },
  ];
  const retryAfterOf = async (client: JiraClient): Promise<number> => {
    const err: unknown = await client.myself(target).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'rate_limited' });
    const at = (err as { retryAfter: string }).retryAfter;
    return (new Date(at).getTime() - NOW.getTime()) / 1000;
  };

  it('a CAPTCHA lockout is not reauth', async () => {
    const { client } = clientOf(
      myselfWith(401, { 'x-seraph-loginreason': 'AUTHENTICATION_DENIED, CAPTCHA_CHALLENGE' }),
    );
    const err: unknown = await client.myself(target).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'unavailable' });
    expect(isForbidden(err)).toBe(true);
  });

  it('a runtime 403 is unavailable, not reauth', async () => {
    const { client } = clientOf(myselfWith(403, { 'content-type': 'application/json' }));
    const err: unknown = await client.myself(target).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'unavailable', upstreamStatus: 403 });
    expect(isForbidden(err)).toBe(true);
  });

  it('a runtime 401 is reauth', async () => {
    const { client } = clientOf(myselfWith(401));
    const err: unknown = await client.myself(target).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'reauth' });
    expect(isForbidden(err)).toBe(false);
  });

  it('503 with Retry-After waits that long', async () => {
    const { client } = clientOf(myselfWith(503, { 'retry-after': '45' }));
    expect(await retryAfterOf(client)).toBe(45);
  });

  it('a 503 without Retry-After is unavailable', async () => {
    const { client } = clientOf(myselfWith(503));
    await expect(client.myself(target)).rejects.toMatchObject({ code: 'unavailable', upstreamStatus: 503 });
  });

  it('429 waits the named time plus jitter within 0 to 10% and at most 10 s, never less than the wait', async () => {
    const none = clientOf(myselfWith(429, { 'retry-after': '30' }), () => 0);
    expect(await retryAfterOf(none.client)).toBe(30);
    const top = clientOf(myselfWith(429, { 'retry-after': '30' }), () => 0.999999);
    const topWait = await retryAfterOf(top.client);
    expect(topWait).toBeGreaterThanOrEqual(30);
    expect(topWait).toBeLessThanOrEqual(33);
    const big = clientOf(myselfWith(429, { 'retry-after': '600' }), () => 0.999999);
    const bigWait = await retryAfterOf(big.client);
    expect(bigWait).toBeGreaterThanOrEqual(600);
    expect(bigWait).toBeLessThanOrEqual(610);
  });

  it('Retry-After missing, zero or non-numeric falls back to a bounded default', async () => {
    for (const headers of [undefined, { 'retry-after': '0' }, { 'retry-after': 'soon' }, { 'retry-after': '-5' }]) {
      const { client } = clientOf(myselfWith(429, headers));
      const wait = await retryAfterOf(client);
      expect(wait).toBeGreaterThanOrEqual(1);
      expect(wait).toBeLessThanOrEqual(70);
    }
  });

  it('other 5xx and network errors are unavailable', async () => {
    const down = clientOf(myselfWith(502));
    await expect(down.client.myself(target)).rejects.toMatchObject({ code: 'unavailable' });
    const deps: PluginDeps = {
      config: {},
      fetch: () => Promise.reject(new Error('socket hang up')),
      now: () => NOW,
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    const offline = new JiraClient(deps, {});
    await expect(offline.myself(target)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('tenantCloudId returns the id and null on 404', async () => {
    const found = clientOf([
      { method: 'GET', url: `${SITE}/_edge/tenant_info`, status: 200, body: fixture('tenant_info.json') },
    ]);
    expect(await found.client.tenantCloudId(SITE)).toBe('7d1f0c5e-3b2a-4c8e-9a61-2f4b8d0e1a35');
    const missing = clientOf([{ method: 'GET', url: `${SITE}/_edge/tenant_info`, status: 404 }]);
    expect(await missing.client.tenantCloudId(SITE)).toBeNull();
    const noId = clientOf([{ method: 'GET', url: `${SITE}/_edge/tenant_info`, status: 200, body: {} }]);
    expect(await noId.client.tenantCloudId(SITE)).toBeNull();
  });

  it('tenantCloudId refuses a site that is not an Atlassian host before any request', async () => {
    const { client, calls } = clientOf([]);
    expect(await client.tenantCloudId('https://evil.example.com')).toBeNull();
    expect(calls).toEqual([]);
  });

  it('tenantCloudId sends no credential', async () => {
    const t = recordedTransport([
      { method: 'GET', url: `${SITE}/_edge/tenant_info`, status: 200, body: fixture('tenant_info.json') },
    ]);
    const seen: Array<string | null> = [];
    const deps: PluginDeps = {
      config: {},
      fetch: (input, init) => {
        seen.push(new Headers(init?.headers).get('authorization'));
        return t.fetch(input, init);
      },
      now: () => NOW,
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    await new JiraClient(deps, {}).tenantCloudId(SITE);
    expect(seen).toEqual([null]);
  });

  it('the token never appears in a thrown error', async () => {
    const secret = `ATATT3${'z'.repeat(30)}`;
    const authorization = `Basic ${Buffer.from(`mia@example.com:${secret}`).toString('base64')}`;
    for (const status of [401, 403, 429, 500]) {
      const { client } = clientOf(myselfWith(status, { 'retry-after': '5' }));
      const err: unknown = await client.myself({ apiBase: SITE, authorization }).catch((e: unknown) => e);
      const text = JSON.stringify(err) + String((err as Error).stack) + (err as Error).message;
      expect(text).not.toContain(secret);
      expect(text).not.toContain(authorization);
    }
  });

  it('a stored connection with only a Bearer token has to reconnect', () => {
    const { client } = clientOf([]);
    expect(() => client.targetFor({ ...ctx, credential: { token: 'abc' } })).toThrowError(
      expect.objectContaining({ code: 'reauth' }),
    );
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
    expect(sent.jql).toBe(
      `project = "ABC" AND updated >= ${Date.parse(cursor.since) - 5 * 60_000} ORDER BY updated ASC`,
    );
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

  const json = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
    new Response(JSON.stringify(body), { status, ...(headers ? { headers } : {}) });
  const SEARCH = `${SITE}/rest/api/3/search/jql`;
  const issueWith = (key: string, updated: string, comments: { id: string; created: string }[]): unknown => ({
    key,
    fields: {
      updated,
      comment: {
        total: comments.length,
        comments: comments.map((c) => ({
          id: c.id,
          author: { accountId: 'a1', displayName: 'Mia Krystof', accountType: 'atlassian' },
          body: `comment ${c.id}`,
          created: c.created,
        })),
      },
    },
  });
  const pagesOf = (pages: Record<string, unknown>) => (call: Call) => {
    if (call.url !== SEARCH) return undefined;
    const token = (call.body as { nextPageToken?: string }).nextPageToken ?? 'first';
    return json(pages[token] ?? { issues: [] });
  };
  const idsOf = (r: PollResult): string[] => (r.kind === 'events' ? r.events.map((e) => e.deliveryId) : []);

  it('a comment created before the cursor on a newly updated issue is delivered', async () => {
    const { board } = boardOf([{ method: 'POST', url: SEARCH, status: 200, body: fixture('search.comments.json') }]);
    // Comment 10100 was created at 09:00; the cursor is 09:03, so only the overlap reaches it.
    const result = await board.pollEvents(ctx, {
      boardPath: 'ABC',
      cursor: { since: '2026-11-12T09:03:00.000Z', etag: null },
    });
    expect(idsOf(result)).toEqual(['poll-10100']);
  });

  it('a second search page is read', async () => {
    const { board, calls } = boardOf(
      [],
      pagesOf({ first: fixture('search.page1.json'), 'invented-page-token-2': fixture('search.page2.json') }),
    );
    const result = await board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    expect(idsOf(result)).toEqual(['poll-20001', 'poll-20002', 'poll-20003']);
    expect(calls.map((c) => (c.body as { nextPageToken?: string }).nextPageToken)).toEqual([
      undefined,
      'invented-page-token-2',
    ]);
    expect(result.kind === 'events' && result.cursor.since).toBe('2026-11-12T09:03:00.000Z');
  });

  it('a cursor overlap does not deliver the same comment twice', async () => {
    const pages = { first: fixture('search.page1.json'), 'invented-page-token-2': fixture('search.page2.json') };
    const first = boardOf([], pagesOf(pages));
    const one = await first.board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    const next = one.kind === 'events' ? one.cursor : cursor;
    const second = boardOf([], pagesOf(pages));
    const two = await second.board.pollEvents(ctx, { boardPath: 'ABC', cursor: next });
    // The overlap reads the comments again with the same delivery ids, which the intake de-duplicates.
    expect(idsOf(two)).toEqual(idsOf(one));
    expect(new Set(idsOf(two)).size).toBe(idsOf(two).length);
  });

  it('an issue that shows up on two pages delivers each comment once', async () => {
    const issue = issueWith('ABC-1', '2026-11-12T09:01:00.000+0000', [
      { id: '1', created: '2026-11-12T09:00:30.000+0000' },
    ]);
    const { board } = boardOf(
      [],
      pagesOf({ first: { issues: [issue], nextPageToken: 'p2' }, p2: { issues: [issue] } }),
    );
    const result = await board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    expect(idsOf(result)).toEqual(['poll-1']);
  });

  it('the page cap keeps the cursor at the last fully read issue', async () => {
    const pages: Record<string, unknown> = {};
    for (let n = 1; n <= 12; n++) {
      const minute = String(n).padStart(2, '0');
      pages[n === 1 ? 'first' : `p${n}`] = {
        issues: [
          issueWith(`ABC-${n}`, `2026-11-12T09:${minute}:00.000+0000`, [
            { id: String(n), created: `2026-11-12T09:${minute}:10.000+0000` },
          ]),
        ],
        nextPageToken: `p${n + 1}`,
      };
    }
    const { board, calls } = boardOf([], pagesOf(pages));
    const result = await board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    expect(calls).toHaveLength(10);
    expect(idsOf(result)).toHaveLength(10);
    expect(result.kind === 'events' && result.cursor.since).toBe('2026-11-12T09:10:00.000Z');
    expect(result.kind === 'events' && result.cursor.etag).not.toBeNull();
  });

  it('after a capped poll the next poll skips the overlap and reaches the issues past the cap', async () => {
    const jqlSince = (c: Call): number => Number(/updated >= (\d+)/.exec((c.body as { jql: string }).jql)?.[1]);
    const page = (from: number, to: number, next?: string): unknown => ({
      issues: Array.from({ length: to - from + 1 }, (_, i) => {
        const n = from + i;
        const minute = String(n).padStart(2, '0');
        return issueWith(`ABC-${n}`, `2026-11-12T09:${minute}:00.000+0000`, [
          { id: String(n), created: `2026-11-12T09:${minute}:10.000+0000` },
        ]);
      }),
      ...(next ? { nextPageToken: next } : {}),
    });
    // Ten full pages of issues updated inside the five-minute overlap of the cursor.
    const burst: Record<string, unknown> = { first: page(1, 1, 'p2') };
    for (let n = 2; n <= 12; n++) burst[`p${n}`] = page(n, n, `p${n + 1}`);
    const first = boardOf([], pagesOf(burst));
    const one = await first.board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    if (one.kind !== 'events') throw new Error('expected events');
    expect(one.cursor.since).toBe('2026-11-12T09:10:00.000Z');

    const second = boardOf([], pagesOf({ first: page(10, 12) }));
    const two = await second.board.pollEvents(ctx, { boardPath: 'ABC', cursor: one.cursor });
    expect(jqlSince(second.calls[0] as Call)).toBe(Date.parse('2026-11-12T09:10:00.000Z'));
    expect(idsOf(two)).toEqual(['poll-10', 'poll-11', 'poll-12']);
    expect(two.kind === 'events' && two.cursor).toEqual({ since: '2026-11-12T09:12:00.000Z', etag: null });
  });

  it('after a capped poll a comment made before the cursor on an issue past the cap is still delivered', async () => {
    const cappedCursor = { since: '2026-11-12T09:10:00.000Z', etag: 'page-cap' };
    const { board } = boardOf(
      [],
      pagesOf({
        first: {
          issues: [
            issueWith('ABC-12', '2026-11-12T09:12:00.000+0000', [
              { id: 'old', created: '2026-11-12T09:08:00.000+0000' },
            ]),
          ],
        },
      }),
    );
    const res = await board.pollEvents(ctx, { boardPath: 'ABC', cursor: cappedCursor });
    expect(idsOf(res)).toEqual(['poll-old']);
  });

  it('a comment exactly at the overlapped cursor is kept, one second earlier is dropped', async () => {
    const since = '2026-11-12T09:30:00.000Z';
    const edge = '2026-11-12T09:25:00.000+0000';
    const early = '2026-11-12T09:24:59.000+0000';
    const { board } = boardOf(
      [],
      pagesOf({
        first: {
          issues: [
            issueWith('ABC-1', '2026-11-12T09:31:00.000+0000', [
              { id: 'early', created: early },
              { id: 'edge', created: edge },
            ]),
          ],
        },
      }),
    );
    const result = await board.pollEvents(ctx, { boardPath: 'ABC', cursor: { since, etag: null } });
    expect(idsOf(result)).toEqual(['poll-edge']);
  });

  it('an empty page keeps the cursor', async () => {
    const { board } = boardOf([], pagesOf({ first: { issues: [] } }));
    const result = await board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    expect(result).toEqual({ kind: 'events', events: [], cursor });
  });

  it('429 pauses polling with the named wait and loses no comment on the next poll', async () => {
    const pages = { first: fixture('search.page1.json'), 'invented-page-token-2': fixture('search.page2.json') };
    const serve = pagesOf(pages);
    let limit = true;
    const { board } = boardOf([], (call, n) => {
      if (limit && n === 2) return json({}, 429, { 'retry-after': '30' });
      return serve(call);
    });
    const err: unknown = await board.pollEvents(ctx, { boardPath: 'ABC', cursor }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'rate_limited' });
    const waited = new Date((err as { retryAfter: string }).retryAfter).getTime() - Date.parse('2026-11-12T10:00:00Z');
    expect(waited).toBeGreaterThanOrEqual(30_000);
    expect(waited).toBeLessThanOrEqual(33_000);
    limit = false;
    // The failed poll returned no cursor, so the same cursor is polled again and every comment arrives.
    const again = await board.pollEvents(ctx, { boardPath: 'ABC', cursor });
    expect(idsOf(again)).toEqual(['poll-20001', 'poll-20002', 'poll-20003']);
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
    const err: unknown = await limited.board.pollEvents(ctx, { boardPath: 'ABC', cursor }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'rate_limited' });
    const waited = new Date((err as { retryAfter: string }).retryAfter).getTime() - Date.parse('2026-11-12T10:00:00Z');
    expect(waited).toBeGreaterThanOrEqual(30_000);
    expect(waited).toBeLessThanOrEqual(33_000);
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
