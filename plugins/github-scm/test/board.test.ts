import { createVerify, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { BoardPart, ConnectionContext, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { githubProvider } from '../src/index';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NOW = new Date('2026-11-12T10:00:00Z');
const API = 'https://api.github.com';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

function spied(exchanges: RecordedExchange[]): { fetch: typeof fetch; seen: Seen[]; unmatched(): string[] } {
  const t = recordedTransport(exchanges);
  const seen: Seen[] = [];
  const spy: typeof fetch = (input, init) => {
    seen.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      url: input instanceof Request ? input.url : String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : null,
    });
    return t.fetch(input, init);
  };
  return { fetch: spy, seen, unmatched: t.unmatched };
}

function boardOf(fetchFn: typeof fetch, warnings: string[] = []): BoardPart {
  const deps: PluginDeps = {
    config: {},
    fetch: fetchFn,
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: (_fields, msg) => void warnings.push(msg) },
  };
  const board = githubProvider.create(deps).board;
  if (!board) throw new Error('github has no board part');
  return board;
}

const appConn: ConnectionContext = {
  connectionId: 'c1',
  externalId: '4242',
  config: { appId: '123' },
  credential: { privateKey: PEM },
};
const tokenConn: ConnectionContext = {
  connectionId: 'c2',
  externalId: '583231',
  config: {},
  credential: { token: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz' },
};

const mint: RecordedExchange = {
  method: 'POST',
  url: `${API}/app/installations/4242/access_tokens`,
  status: 201,
  body: fixture('installation.token.json'),
};
const INSTALL_AUTH = 'Bearer ghs_0123456789abcdefghijklmnopqrstuv';

const cursor = { since: '2026-11-12T10:00:00.000Z', etag: null };
const commentsUrl = /^https:\/\/api\.github\.com\/repos\/acme\/widgets\/issues\/comments\?/;

describe('board polling', () => {
  it('omits authorId for ghost, bot and app authors and keeps it for humans', async () => {
    const comment = (id: number, user: unknown): unknown => ({
      id,
      issue_url: `${API}/repos/acme/widgets/issues/5`,
      user,
      created_at: '2026-11-12T10:05:00Z',
      updated_at: '2026-11-12T10:05:00Z',
      author_association: 'MEMBER',
      body: '/fix',
    });
    const t = spied([
      mint,
      {
        method: 'GET',
        url: commentsUrl,
        status: 200,
        body: [
          comment(1, { login: 'bob', id: 12, type: 'User' }),
          comment(2, { login: 'ghost', id: 10137, type: 'User' }),
          comment(3, { login: 'dependabot[bot]', id: 49, type: 'Bot' }),
          comment(4, { login: 'my-app', id: 77, type: 'Organization' }),
          comment(5, null),
        ],
      },
    ]);
    const result = await boardOf(t.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor });
    if (result.kind !== 'events') throw new Error('expected events');
    expect(result.events.map((e) => [e.author, 'authorId' in e ? e.authorId : null])).toEqual([
      ['bob', '12'],
      ['ghost', null],
      ['dependabot[bot]', null],
      ['my-app', null],
      ['ghost', null],
    ]);
  });

  it('turns new comments into events with #N refs and authorTrusted, and advances the cursor', async () => {
    const t = spied([mint, { method: 'GET', url: commentsUrl, status: 200, body: fixture('comments.list.json') }]);
    const result = await boardOf(t.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor });
    expect(result).toEqual({
      kind: 'events',
      events: [
        {
          deliveryId: 'poll-1002',
          commentId: '1002',
          externalId: '4242',
          path: 'acme/widgets',
          ticketRef: '#5',
          body: '/fix the build',
          author: 'bob',
          authorId: '12',
          authorTrusted: true,
          createdAt: '2026-11-12T10:05:00Z',
        },
        {
          deliveryId: 'poll-1003',
          commentId: '1003',
          externalId: '4242',
          path: 'acme/widgets',
          ticketRef: '#5',
          body: 'thanks!',
          author: 'carol',
          authorId: '13',
          authorTrusted: false,
          createdAt: '2026-11-12T10:10:00Z',
        },
      ],
      cursor: { since: '2026-11-12T10:20:00Z', etag: null },
    });
    const poll = t.seen.find((s) => commentsUrl.test(s.url));
    expect(poll?.url).toContain('since=2026-11-12T10%3A00%3A00.000Z');
    expect(poll?.headers.authorization).toBe(INSTALL_AUTH);
  });

  it("names the ticket kind from the comment's link", async () => {
    const comment = (id: number, path: string): unknown => ({
      id,
      issue_url: `${API}/repos/acme/widgets/issues/${id}`,
      html_url: `https://github.com/acme/widgets/${path}/${id}#issuecomment-${id}`,
      user: { login: 'bob', id: 12 },
      created_at: '2026-11-12T10:05:00Z',
      updated_at: '2026-11-12T10:05:00Z',
      author_association: 'MEMBER',
      body: '/fix',
    });
    const t = spied([
      mint,
      { method: 'GET', url: commentsUrl, status: 200, body: [comment(5, 'pull'), comment(6, 'issues')] },
    ]);
    const result = await boardOf(t.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor });
    if (result.kind !== 'events') throw new Error('expected events');
    expect(result.events.map((e) => e.ticketKind)).toEqual(['pr', 'issue']);
  });

  it('keeps the etag while nothing moved the cursor', async () => {
    const t = spied([mint, { method: 'GET', url: commentsUrl, status: 200, body: [], headers: { etag: '"abc"' } }]);
    const result = await boardOf(t.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor });
    expect(result).toEqual({ kind: 'events', events: [], cursor: { since: cursor.since, etag: '"abc"' } });
  });

  it('pollEvents returns not_modified on 304', async () => {
    // The recorded transport cannot build a 304 (a Response with that status takes no body), so this one is hand-made.
    const base = spied([mint]);
    const seen: Seen[] = base.seen;
    const fetch304: typeof fetch = (input, init) => {
      if (!commentsUrl.test(String(input))) return base.fetch(input, init);
      seen.push({
        method: 'GET',
        url: String(input),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: null,
      });
      return Promise.resolve(new Response(null, { status: 304 }));
    };
    const t = { seen, fetch: fetch304 };
    const result = await boardOf(t.fetch).pollEvents(appConn, {
      boardPath: 'acme/widgets',
      cursor: { ...cursor, etag: '"abc"' },
    });
    expect(result).toEqual({ kind: 'not_modified' });
    expect(t.seen.find((s) => commentsUrl.test(s.url))?.headers['if-none-match']).toBe('"abc"');
  });

  it('follows a next link on the API origin only', async () => {
    const page2 = `${API}/repositories/99/issues/comments?page=2`;
    const t = spied([
      mint,
      {
        method: 'GET',
        url: commentsUrl,
        status: 200,
        body: [],
        headers: { link: `<${page2}>; rel="next"` },
      },
      { method: 'GET', url: page2, status: 200, body: fixture('comments.list.json') },
    ]);
    const result = await boardOf(t.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor });
    expect(result.kind === 'events' && result.events.map((e) => e.commentId)).toEqual(['1002', '1003']);

    const evil = spied([
      mint,
      {
        method: 'GET',
        url: commentsUrl,
        status: 200,
        body: [],
        headers: { link: '<https://evil.test/steal>; rel="next"' },
      },
    ]);
    await boardOf(evil.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor });
    expect(evil.seen.map((s) => s.url)).not.toContain('https://evil.test/steal');
  });

  it('a 401 throws PluginError reauth', async () => {
    const t = spied([mint, { method: 'GET', url: commentsUrl, status: 401, body: { message: 'Bad credentials' } }]);
    await expect(boardOf(t.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor })).rejects.toMatchObject({
      name: 'PluginError',
      code: 'reauth',
      message: 'reauth',
    });
  });

  it('a 403 rate limit throws rate_limited with retryAfter', async () => {
    const reset = Math.floor(NOW.getTime() / 1000) + 600;
    const t = spied([
      mint,
      {
        method: 'GET',
        url: commentsUrl,
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
      },
    ]);
    await expect(boardOf(t.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor })).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfter: new Date(reset * 1000).toISOString(),
      upstreamStatus: 403,
    });
  });

  it('a retry-after header and a bare 429 both throw rate_limited', async () => {
    const withHeader = spied([
      mint,
      { method: 'GET', url: commentsUrl, status: 403, headers: { 'retry-after': '30' } },
    ]);
    await expect(
      boardOf(withHeader.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor }),
    ).rejects.toMatchObject({ code: 'rate_limited', retryAfter: new Date(NOW.getTime() + 30_000).toISOString() });
    const bare = spied([mint, { method: 'GET', url: commentsUrl, status: 429 }]);
    await expect(boardOf(bare.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor })).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfter: new Date(NOW.getTime() + 60_000).toISOString(),
    });
  });

  it('a 403 that is not a rate limit, and a missing repository, mean the access is gone', async () => {
    for (const status of [403, 404]) {
      const t = spied([mint, { method: 'GET', url: commentsUrl, status }]);
      await expect(boardOf(t.fetch).pollEvents(appConn, { boardPath: 'acme/widgets', cursor })).rejects.toMatchObject({
        code: 'reauth',
      });
    }
  });

  it('a server error or a network failure is unavailable and carries no provider text', async () => {
    const t = spied([mint, { method: 'GET', url: commentsUrl, status: 502, body: 'secret-upstream-text' }]);
    const err: unknown = await boardOf(t.fetch)
      .pollEvents(appConn, { boardPath: 'acme/widgets', cursor })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'unavailable', message: 'unavailable', upstreamStatus: 502 });
    const down = boardOf(() => Promise.reject(new TypeError('connect ECONNREFUSED')));
    await expect(down.pollEvents(tokenConn, { boardPath: 'acme/widgets', cursor })).rejects.toMatchObject({
      code: 'unavailable',
      message: 'unavailable',
    });
  });

  it('refuses a board path that is not owner/name before any request', async () => {
    const t = spied([mint]);
    await expect(boardOf(t.fetch).pollEvents(appConn, { boardPath: '../etc/passwd', cursor })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(t.seen).toEqual([]);
  });
});

describe('board tickets', () => {
  const issueUrl = (n: number): string => `${API}/repos/acme/widgets/issues/${n}`;

  it('getTicket returns ref #N for an issue', async () => {
    const t = spied([mint, { method: 'GET', url: issueUrl(5), status: 200, body: fixture('issue.json') }]);
    const ticket = await boardOf(t.fetch).getTicket(appConn, { boardPath: 'acme/widgets', ref: '#5' });
    expect(ticket).toEqual({
      ref: '#5',
      kind: 'issue',
      title: 'Build is red',
      url: 'https://github.com/acme/widgets/issues/5',
      labels: [
        { name: 'bug', color: 'd73a4a' },
        { name: 'ci', color: '0e8a16' },
      ],
      linkedRefs: [],
    });
  });

  it('getTicket returns linked refs #N for a pull request, from its body and GitHub closing links', async () => {
    const t = spied([
      mint,
      { method: 'GET', url: issueUrl(7), status: 200, body: fixture('pull.closes.json') },
      { method: 'POST', url: `${API}/graphql`, status: 200, body: fixture('graphql.pr-closing-issues.json') },
    ]);
    const ticket = await boardOf(t.fetch).getTicket(appConn, { boardPath: 'acme/widgets', ref: '7' });
    expect(ticket.ref).toBe('#7');
    expect(ticket.kind).toBe('pr');
    expect(ticket.linkedRefs).toEqual(['#5', '#12', '#21']);
    const graphql = t.seen.find((s) => s.url === `${API}/graphql`);
    const sent: unknown = JSON.parse(graphql?.body ?? 'null');
    expect(sent).toMatchObject({ variables: { owner: 'acme', repo: 'widgets', number: 7 } });
  });

  it('getTicket caps linked refs at 10', async () => {
    const body = Array.from({ length: 12 }, (_, i) => `Closes #${i + 1}`).join('\n');
    const pr = { ...z.record(z.string(), z.unknown()).parse(fixture('pull.json')), body };
    const t = spied([
      mint,
      { method: 'GET', url: issueUrl(7), status: 200, body: pr },
      { method: 'POST', url: `${API}/graphql`, status: 200, body: fixture('graphql.pr-closing-issues.json') },
    ]);
    const ticket = await boardOf(t.fetch).getTicket(appConn, { boardPath: 'acme/widgets', ref: '#7' });
    expect(ticket.linkedRefs).toHaveLength(10);
    expect(ticket.linkedRefs[0]).toBe('#1');
    expect(ticket.linkedRefs[9]).toBe('#10');
  });

  it('getTicket keeps the body links and warns by error name when GitHub closing links fail', async () => {
    const warnings: string[] = [];
    const t = spied([
      mint,
      { method: 'GET', url: issueUrl(7), status: 200, body: fixture('pull.closes.json') },
      { method: 'POST', url: `${API}/graphql`, status: 502, body: 'upstream-text' },
    ]);
    const ticket = await boardOf(t.fetch, warnings).getTicket(appConn, { boardPath: 'acme/widgets', ref: '#7' });
    expect(ticket.linkedRefs).toEqual(['#5', '#12']);
    expect(warnings).toEqual(['ticket links unavailable']);
  });

  it('getTicket refuses a ref that is not a ticket number', async () => {
    const t = spied([mint]);
    await expect(boardOf(t.fetch).getTicket(appConn, { boardPath: 'acme/widgets', ref: 'abc' })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(t.seen).toEqual([]);
  });

  it('getTicket maps a missing ticket to not_found', async () => {
    const t = spied([mint, { method: 'GET', url: issueUrl(9), status: 404 }]);
    await expect(boardOf(t.fetch).getTicket(appConn, { boardPath: 'acme/widgets', ref: '#9' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it.each(['12', '#12'])('comment accepts both "12" and "#12" (%s)', async (ref) => {
    const t = spied([
      mint,
      { method: 'POST', url: `${API}/repos/acme/widgets/issues/12/comments`, status: 201, body: { id: 991 } },
    ]);
    const out = await boardOf(t.fetch).comment(appConn, { boardPath: 'acme/widgets', ref, text: 'On it' });
    expect(out).toEqual({ commentId: '991' });
    const sent: unknown = JSON.parse(t.seen.find((s) => s.url.endsWith('/comments'))?.body ?? 'null');
    expect(sent).toEqual({ body: 'On it' });
  });
});

describe('board listing and authentication', () => {
  const repos = {
    total_count: 1,
    repositories: [{ full_name: 'acme/widgets', open_issues_count: 4 }],
  };

  it('lists the repositories of an App installation as boards', async () => {
    const t = spied([
      mint,
      { method: 'GET', url: `${API}/installation/repositories?per_page=100`, status: 200, body: repos },
    ]);
    await expect(boardOf(t.fetch).listBoards(appConn)).resolves.toEqual([
      { path: 'acme/widgets', name: 'acme/widgets', openTickets: 4 },
    ]);
  });

  it('lists the repositories a token can see, with the token as bearer and no installation token', async () => {
    const t = spied([{ method: 'GET', url: `${API}/user/repos?per_page=100`, status: 200, body: repos.repositories }]);
    await expect(boardOf(t.fetch).listBoards(tokenConn)).resolves.toEqual([
      { path: 'acme/widgets', name: 'acme/widgets', openTickets: 4 },
    ]);
    expect(t.seen).toHaveLength(1);
    expect(t.seen[0]?.headers.authorization).toBe('Bearer ghp_0123456789abcdefghijklmnopqrstuvwxyz');
  });

  it('mints the installation token with an RS256 app JWT and reuses it until it nears expiry', async () => {
    const t = spied([
      mint,
      { method: 'GET', url: `${API}/installation/repositories?per_page=100`, status: 200, body: repos },
    ]);
    const board = boardOf(t.fetch);
    await board.listBoards(appConn);
    await board.listBoards(appConn);
    const mints = t.seen.filter((s) => s.url.endsWith('/access_tokens'));
    expect(mints).toHaveLength(1);
    const jwt = (mints[0]?.headers.authorization ?? '').replace('Bearer ', '');
    const [head = '', payload = '', sig = ''] = jwt.split('.');
    const verified = createVerify('RSA-SHA256')
      .update(`${head}.${payload}`)
      .verify(publicKey, Buffer.from(sig, 'base64url'));
    expect(verified).toBe(true);
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    expect(claims).toMatchObject({ iss: '123' });
    expect(JSON.parse(Buffer.from(head, 'base64url').toString('utf8'))).toEqual({ alg: 'RS256', typ: 'JWT' });
  });

  it('an installation that no longer exists means reauth', async () => {
    const t = spied([{ method: 'POST', url: `${API}/app/installations/4242/access_tokens`, status: 404 }]);
    await expect(boardOf(t.fetch).listBoards(appConn)).rejects.toMatchObject({ code: 'reauth' });
  });
});
