import { readFileSync } from 'node:fs';
import type { BoardPart, ConnectionContext, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';
const PROJECT = `${API}/projects/acme%2Fwidgets`;
const NOW = new Date('2026-11-12T10:00:00Z');

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '1',
  config: {},
  credential: { token: 'glpat-aaaaaaaaaaaaaaaaaaaa' },
};

interface Sent {
  method: string;
  url: string;
  body: unknown;
}

function boardOf(exchanges: RecordedExchange[]): { part: BoardPart; sent: Sent[]; unmatched: () => string[] } {
  const t = recordedTransport(exchanges);
  const sent: Sent[] = [];
  const deps: PluginDeps = {
    config: {},
    fetch: (input, init) => {
      sent.push({
        method: init?.method ?? 'GET',
        url: String(input),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return t.fetch(input, init);
    },
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const board = gitlabProvider.create(deps).board;
  if (!board) throw new Error('gitlab has no board part');
  return { part: board, sent, unmatched: t.unmatched };
}

const get = (url: string | RegExp, body: unknown, headers: Record<string, string> = {}): RecordedExchange => ({
  method: 'GET',
  url,
  status: 200,
  body,
  headers,
});

describe('listBoards', () => {
  it('listBoards lists projects with open issue counts', async () => {
    const { part } = boardOf([
      get(/^https:\/\/gitlab\.com\/api\/v4\/projects\?/, [
        { path_with_namespace: 'acme/widgets', open_issues_count: 2 },
        { path_with_namespace: 'acme/tools' },
      ]),
    ]);
    await expect(part.listBoards(ctx)).resolves.toEqual([
      { path: 'acme/widgets', name: 'acme/widgets', openTickets: 2 },
      { path: 'acme/tools', name: 'acme/tools', openTickets: null },
    ]);
  });

  it('follows the next page GitLab names', async () => {
    const { part, sent } = boardOf([
      get(/[?&]page=1(&|$)/, [{ path_with_namespace: 'a/one' }], { 'x-next-page': '2' }),
      get(/[?&]page=2(&|$)/, [{ path_with_namespace: 'a/two' }], { 'x-next-page': '' }),
    ]);
    const boards = await part.listBoards(ctx);
    expect(boards.map((b) => b.path)).toEqual(['a/one', 'a/two']);
    expect(sent[0]?.url).toContain('membership=true');
  });

  it('is a provider fault when the body is not a project list', async () => {
    const { part } = boardOf([get(/projects\?/, { nope: true })]);
    await expect(part.listBoards(ctx)).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('pollEvents', () => {
  const cursor = { since: '2026-11-12T08:30:00.000Z', etag: null };
  const note = (id: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id,
    body: `note ${id}`,
    author: { id: 2, username: 'raymond_smith' },
    created_at: '2026-11-12T09:40:00.000Z',
    updated_at: '2026-11-12T09:40:00.000Z',
    system: false,
    noteable_iid: 5,
    ...over,
  });

  it('leaves authorId out for a deleted account, the ghost user and bots', async () => {
    const { part } = boardOf([
      get(/\/issues\?/, [fixture('issue.json')]),
      get(/\/issues\/5\/notes\?/, [
        note(401, { author: null }),
        note(402, { author: { id: 3, username: 'ghost' } }),
        note(403, { author: { id: 4, username: 'project_3_bot_x' } }),
        note(404, { author: { id: 5, username: 'helper', bot: true } }),
        note(405),
      ]),
      get(/\/members\/all\?/, fixture('project.members.json')),
    ]);
    const result = await part.pollEvents(ctx, { boardPath: 'acme/widgets', cursor });
    if (result.kind !== 'events') throw new Error('expected events');
    const byId = new Map(result.events.map((e) => [e.commentId, e]));
    for (const id of ['401', '402', '403', '404']) {
      expect(byId.get(id)).toBeDefined();
      expect(byId.get(id)).not.toHaveProperty('authorId');
      expect(byId.get(id)?.authorTrusted).toBe(false);
    }
    expect(byId.get('405')).toMatchObject({ authorId: '2' });
  });

  it('marks a note as the desk only when its author is the connection user (by id), bots included', async () => {
    const { part } = boardOf([
      get(/\/issues\?/, [fixture('issue.json')]),
      get(/\/issues\/5\/notes\?/, [
        note(501, { author: { id: 2, username: 'agentdesk[bot]' } }),
        note(502, { author: { id: 1, username: 'desk_user' } }),
        note(503, { author: { id: 5, username: 'helper', bot: true } }),
        note(504, { author: null }),
      ]),
      get(/\/members\/all\?/, fixture('project.members.json')),
    ]);
    // ctx.externalId is '1': only user 1 is the desk, whatever the usernames say.
    const result = await part.pollEvents(ctx, { boardPath: 'acme/widgets', cursor });
    if (result.kind !== 'events') throw new Error('expected events');
    expect(result.events.map((e) => [e.commentId, e.authorIsDesk])).toEqual([
      ['501', false],
      ['502', true],
      ['503', false],
      ['504', false],
    ]);
  });

  it('a project token connection recognises its own bot in a notes list, which carries no bot field', async () => {
    const { part } = boardOf([
      get(/\/issues\?/, [fixture('issue.json')]),
      get(/\/issues\/5\/notes\?/, [
        note(601, { author: { id: 9, username: 'project_3_bot_abc123' } }),
        note(602, { author: { id: 8, username: 'project_4_bot_abc123' } }),
        note(603, { author: { id: 7, username: 'alice' } }),
        note(604, { author: { id: 6, username: 'project_3_bot_abc123' } }),
      ]),
      get(/\/members\/all\?/, fixture('project.members.json')),
    ]);
    const result = await part.pollEvents(
      { ...ctx, externalId: 'project:3', config: { userId: '9' } },
      { boardPath: 'acme/widgets', cursor },
    );
    if (result.kind !== 'events') throw new Error('expected events');
    // The desk is the saved user id; a person with the same bot-like name is not.
    expect(result.events.map((e) => [e.commentId, e.authorIsDesk])).toEqual([
      ['601', true],
      ['602', false],
      ['603', false],
      ['604', false],
    ]);
  });

  it('pollEvents pages notes since the cursor', async () => {
    const { part, sent } = boardOf([
      get(/\/issues\?/, [fixture('issue.json')]),
      get(/\/issues\/5\/notes\?.*[?&]page=1(&|$)/, fixture('issue.notes.json'), { 'x-next-page': '2' }),
      get(
        /\/issues\/5\/notes\?.*[?&]page=2(&|$)/,
        [note(307), note(308, { created_at: '2026-11-12T08:10:00.000Z', updated_at: '2026-11-12T08:10:00.000Z' })],
        { 'x-next-page': '' },
      ),
      get(/\/members\/all\?/, fixture('project.members.json')),
    ]);
    const result = await part.pollEvents(ctx, { boardPath: 'acme/widgets', cursor });
    expect(result).toEqual({
      kind: 'events',
      events: [
        {
          deliveryId: 'poll-305',
          commentId: '305',
          externalId: '1',
          path: 'acme/widgets',
          ticketRef: '#5',
          body: '/agent run please fix the retry logic',
          author: 'john_smith',
          authorId: '1',
          authorIsDesk: true,
          authorTrusted: true,
          createdAt: '2026-11-12T09:00:00.000Z',
        },
        {
          deliveryId: 'poll-306',
          commentId: '306',
          externalId: '1',
          path: 'acme/widgets',
          ticketRef: '#5',
          body: 'me too',
          author: 'passerby',
          authorId: '99',
          authorIsDesk: false,
          authorTrusted: false,
          createdAt: '2026-11-12T09:10:00.000Z',
        },
        {
          deliveryId: 'poll-307',
          commentId: '307',
          externalId: '1',
          path: 'acme/widgets',
          ticketRef: '#5',
          body: 'note 307',
          author: 'raymond_smith',
          authorId: '2',
          authorIsDesk: false,
          authorTrusted: false,
          createdAt: '2026-11-12T09:40:00.000Z',
        },
      ],
      cursor: { since: '2026-11-12T09:40:00.000Z', etag: null },
    });
    expect(sent[0]?.url).toContain(`${PROJECT}/issues?`);
    expect(sent[0]?.url).toContain(`updated_after=${encodeURIComponent(cursor.since)}`);
  });

  it('keeps the cursor and skips the member lookup when nothing changed', async () => {
    const { part, sent } = boardOf([get(/\/issues\?/, [])]);
    await expect(part.pollEvents(ctx, { boardPath: 'acme/widgets', cursor })).resolves.toEqual({
      kind: 'events',
      events: [],
      cursor,
    });
    expect(sent).toHaveLength(1);
  });

  it('treats a project the credential no longer sees as lost access', async () => {
    const { part } = boardOf([{ method: 'GET', url: /\/issues\?/, status: 404 }]);
    await expect(part.pollEvents(ctx, { boardPath: 'acme/widgets', cursor })).rejects.toMatchObject({
      code: 'reauth',
    });
  });

  it('401 → reauth', async () => {
    const { part } = boardOf([{ method: 'GET', url: /\/issues\?/, status: 401, body: 'upstream-text' }]);
    await expect(part.pollEvents(ctx, { boardPath: 'acme/widgets', cursor })).rejects.toMatchObject({
      code: 'reauth',
      message: 'reauth',
    });
  });

  it('429 → rate_limited', async () => {
    const { part } = boardOf([{ method: 'GET', url: /\/issues\?/, status: 429, headers: { 'retry-after': '30' } }]);
    await expect(part.pollEvents(ctx, { boardPath: 'acme/widgets', cursor })).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfter: '2026-11-12T10:00:30.000Z',
    });
  });

  it('refuses a board path that is not a project path', async () => {
    const { part, sent } = boardOf([]);
    for (const boardPath of ['', 'acme', '../x/y', 'acme/widg ets', 'acme//x']) {
      await expect(part.pollEvents(ctx, { boardPath, cursor })).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(sent).toHaveLength(0);
  });
});

describe('getTicket', () => {
  it('returns the issue with ref #N whether asked as 5 or #5', async () => {
    const { part } = boardOf([get(`${PROJECT}/issues/5?with_labels_details=true`, fixture('issue.json'))]);
    const expected = {
      ref: '#5',
      kind: 'issue',
      title: 'Ut commodi ullam eos dolores perferendis nihil sunt.',
      url: 'https://gitlab.com/acme/widgets/-/issues/5',
      labels: [
        { name: 'bug', color: 'd9534f' },
        { name: 'triage', color: '' },
      ],
      linkedRefs: [],
    };
    await expect(part.getTicket(ctx, { boardPath: 'acme/widgets', ref: '#5' })).resolves.toEqual(expected);
    await expect(part.getTicket(ctx, { boardPath: 'acme/widgets', ref: '5' })).resolves.toEqual(expected);
  });

  it('refuses a ref that is not an issue number', async () => {
    const { part } = boardOf([]);
    for (const ref of ['abc', '!3', '0', '5; rm -rf /']) {
      await expect(part.getTicket(ctx, { boardPath: 'acme/widgets', ref })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
  });
});

describe('comment', () => {
  it('posts the text as a note and returns its id', async () => {
    const { part, sent } = boardOf([
      { method: 'POST', url: `${PROJECT}/issues/5/notes`, status: 201, body: { id: 411 } },
    ]);
    await expect(part.comment(ctx, { boardPath: 'acme/widgets', ref: '#5', text: 'On it.' })).resolves.toEqual({
      commentId: '411',
    });
    expect(sent[0]?.body).toEqual({ body: 'On it.' });
  });
});
